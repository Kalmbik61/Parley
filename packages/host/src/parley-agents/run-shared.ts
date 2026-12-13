/**
 * Читающий запуск Codex, Kimi и Qwen (этап 13.2): всё, чем он отличается от запуска Claude, — общая песочница без
 * терминала, разбор потока, причины сбоя и конец процессов. Агент, токен, пределы, `finish`, итог и папка запуска —
 * в `run-executor.ts`.
 */

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_RUN_MCP_NAME,
  agentReadAdapter,
  OwnLoginError,
  parseAgentReadLine,
  type AgentReadFailure,
  type AgentReadProvider,
  type AssistantStreamEvent,
  type ProviderEntry,
  type RunUsage,
} from '@parley/core';
import { KILL_GRACE_MS, type TurnSpec } from '../assistant/turn.js';
import type { AppLocale } from '@parley/core/i18n';
import { hostText, type HostText } from '../host-text.js';
import type { HeldLogins } from '../own-sandbox/held-login.js';
import { watchKimiRun } from '../own-sandbox/kimi-run.js';
import { qwenExitFault, qwenToolsFault, qwenWaitFault } from '../own-sandbox/qwen-run.js';
import { cliErrorLine, cliLine, OWN_OUTPUT_TAIL, type OwnRunFault } from '../own-sandbox/run-fault.js';
import { parleyServerRoots, prepareOwnSandboxRun } from '../own-sandbox/run.js';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import { ownLoginProblemText } from './agent-modes.js';
import type { RunFailure } from './run-executor.js';

export interface SharedRunDeps {
  /** Допуск общей песочницы и вход человека — до папки запуска; причина отказа на языке клиента или `null`. */
  admit(entry: ProviderEntry): Promise<string | null>;
  logins?: HeldLogins;
  /** Умеет ли Codex отдать инструменты модели сразу (`codex-tools.ts`). */
  directTools?(binary: string, version: string | null): Promise<boolean>;
  locale?(): AppLocale | undefined;
  /** Подмены для тестов. */
  prepare?: typeof prepareOwnSandboxRun;
  reap?: typeof reapOwnSandbox;
}

export interface SharedRunInput {
  entry: ProviderEntry;
  /** `<дом>/agents/runs/<runId>`: в ней уже есть пустая `work` и `state/tmp`. */
  runDir: string;
  projectPath: string;
  /** Адрес маршрута запуска на сервере хуков и токен канала. */
  url: string;
  token: string;
  system: string;
  prompt: string;
  model: string | null;
  binary: string;
  version: string | null;
  env: NodeJS.ProcessEnv;
}

export interface SharedRunEnd {
  usage: RunUsage | null;
  turnLimit: boolean;
  /** Почему CLI не сдал работу; `null` — своей причины нет. */
  failure: { reason: RunFailure; summary: string } | null;
  /** Процессы запуска не добили: причина. Папку запуска тогда не удалять. */
  survived: string | null;
}

export interface SharedRun {
  spec: Pick<TurnSpec, 'command' | 'args' | 'env' | 'cwd' | 'parse' | 'group' | 'stderr' | 'exit'>;
  /** Живой запуск, которому нечего ждать (лимит, вход, инструменты), — причина остановить. */
  liveFault(): OwnRunFault | null;
  /** Строки входа и токен канала — для вырезания из текстов. */
  secrets(): readonly string[];
  /** Дочитать журнал, добить процессы, закрыть прокси, отпустить вход. Повторный вызов — тот же ответ. */
  close(spawned: boolean): Promise<SharedRunEnd>;
}

const TURN_LIMIT = /Reached max session turns/;
/** Строка Qwen после повтора: она закрыла бы собой строку с номером попытки, которую читает `qwenWaitFault`. */
const RETRY_NOTE = /^Retrying provider attempt .*\n?/gm;

function faultEnd(fault: OwnRunFault): { reason: RunFailure; text: HostText } | null {
  switch (fault.kind) {
    case 'limit':
      return { reason: 'limit', text: fault.line === undefined ? hostText('ownLimit') : hostText('ownLimitLine', { line: fault.line }) };
    case 'sign-in':
      return { reason: 'provider-not-ready', text: hostText('ownSignIn') };
    case 'tools':
      return { reason: 'other', text: fault.line === '' ? hostText('ownCliToolsSilent') : hostText('ownCliTools', { line: fault.line }) };
    case 'exited':
      return { reason: 'other', text: fault.line === null ? hostText('ownCliExited', { code: fault.code }) : hostText('ownCliExitedLine', { code: fault.code, line: fault.line }) };
    // Ход кончился без `finish` — общий итог `no-result`, как у Claude.
    case 'unreported':
    case 'stalled':
      return null;
  }
}

export async function startSharedRun(deps: SharedRunDeps, input: SharedRunInput): Promise<SharedRun> {
  const provider = input.entry.id as AgentReadProvider;
  const runDir = await realpath(input.runDir);
  const state = path.join(runDir, 'state');
  const adapter = agentReadAdapter(input.entry, {
    url: input.url, token: input.token, system: input.system, prompt: input.prompt, model: input.model, state,
  });
  if (adapter === null) throw new Error(`${input.entry.label} can't run agents without a person.`);
  const directTools = provider === 'codex' ? await deps.directTools?.(input.binary, input.version) : undefined;
  // Вход приходит из подготовки и при каждом обновлении — раньше, чем его увидит CLI.
  const secrets = new Set([input.token]);
  const clean = (text: string): string => [...secrets].reduce((result, secret) => result.split(secret).join('[redacted]'), text);
  const prepared = await (deps.prepare ?? prepareOwnSandboxRun)({
    adapter, clonePath: path.join(runDir, 'work'), projectPath: input.projectPath, hostPort: Number(new URL(input.url).port),
    inherited: input.env, planEnv: { TMPDIR: path.join(state, 'tmp') }, cli: input.binary, args: adapter.args, headless: true,
    ...(directTools === undefined ? {} : { directTools }),
    ...(deps.logins === undefined ? {} : { logins: deps.logins }),
    onSecrets: (lines) => { for (const line of lines) if (line !== '') secrets.add(line); },
    extraRead: parleyServerRoots(),
  }).catch((error: unknown) => {
    // Вход мог перестать годиться уже после допуска: текст тот же, что у `own`.
    throw error instanceof OwnLoginError ? new Error(ownLoginProblemText(input.entry, adapter, error.problem).in(deps.locale?.())) : error;
  });

  let tail = '';
  let turnLimit = false;
  let done = false;
  let said: AgentReadFailure | null = null;
  let usage: RunUsage | null = null;
  let stopped: OwnRunFault | null = null;
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let exit: () => void = () => {};
  const exited = new Promise<void>((resolve) => { exit = resolve; });
  let reaped: Promise<string | null> | undefined;
  const reap = (): Promise<string | null> => (reaped ??= (deps.reap ?? reapOwnSandbox)(prepared.runService)
    .then((result) => (result.ok ? null : result.error)));

  const signInRefused = (): boolean => prepared.signIn !== undefined && prepared.proxy.refusals().some(({ target }) => target === `${prepared.signIn}:443`);
  const kimi = provider !== 'kimi' ? undefined : watchKimiRun({
    home: path.dirname(adapter.feedRoot({ state: prepared.state, home: path.join(prepared.state, 'home') })),
    cwd: prepared.cwd,
    bound: async () => {},
    event: () => {},
    clean,
    server: AGENT_RUN_MCP_NAME,
    row(row) {
      // Расход Kimi есть только в журнале: по записи на шаг.
      if (row.type !== 'usage.record' || row.usageScope !== 'turn') return;
      const used = (row.usage ?? {}) as Record<string, unknown>;
      const sum = (...names: string[]) => names.reduce((total, name) => total + (typeof used[name] === 'number' ? (used[name] as number) : 0), 0);
      usage = {
        inputTokens: (usage?.inputTokens ?? 0) + sum('inputOther', 'inputCacheRead', 'inputCacheCreation'),
        outputTokens: (usage?.outputTokens ?? 0) + sum('output'),
        costUsd: null,
      };
    },
  });

  const parse = (line: string): AssistantStreamEvent[] => {
    const read = parseAgentReadLine(provider, line);
    said ??= read.failure;
    if (read.usage !== null) usage = read.usage;
    // `done` у Kimi — приглашение продолжить разговор: CLI ещё дописывает журнал и выходит сам.
    const events = provider === 'kimi' ? read.events.filter(event => event.type !== 'done') : read.events;
    done ||= events.some(event => event.type === 'done');
    return events;
  };

  const liveFault = (): OwnRunFault | null => {
    if (provider === 'kimi') stopped ??= kimi!.fault();
    // Qwen после отказа службы повторяет запрос без конца.
    if (provider === 'qwen') stopped ??= qwenToolsFault(tail) ?? qwenWaitFault(tail.replace(RETRY_NOTE, '')) ?? (signInRefused() ? { kind: 'sign-in' } : null);
    return stopped;
  };

  const fault = (): OwnRunFault | null => {
    if (stopped !== null) return stopped;
    if (said !== null) {
      if (said.kind === 'limit') return { kind: 'limit', line: cliLine(clean(said.message)) };
      return said.kind === 'sign-in' || signInRefused() ? { kind: 'sign-in' } : null;
    }
    // Без инструментов агент не сдаст работу, даже если CLI закончил ход успехом.
    const journal = kimi?.fault() ?? (provider === 'qwen' ? qwenToolsFault(tail) : null);
    if (journal !== null) return journal;
    if (done || code === null) return null;
    if (provider === 'qwen') return qwenExitFault(code, tail, signInRefused());
    if (code === 0) return null;
    return signInRefused() ? { kind: 'sign-in' } : { kind: 'exited', code, line: cliErrorLine(tail) };
  };

  const end = async (spawned: boolean): Promise<SharedRunEnd> => {
    // Процесс уже вышел или получил сигнал от `runTurn`; не вышел в срок — добьёт уборщик.
    if (spawned) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, KILL_GRACE_MS + 1000); })]);
      clearTimeout(timer);
    }
    await kimi?.finish();
    const survived = await reap();
    const refused = await prepared.finish({ exitCode: code ?? -1 });
    const found = fault();
    const known = found === null ? null : faultEnd(found);
    const failure = refused !== null ? { reason: 'start' as const, summary: refused }
      : known !== null ? { reason: known.reason, summary: known.text.in(deps.locale?.()) }
        : said !== null ? { reason: 'other' as const, summary: `The CLI reported an error: ${clean(said.message)}` }
          // Свои остановки исполнитель называет сам раньше: сюда доходит только чужой сигнал.
          : signal !== null && !done ? { reason: 'other' as const, summary: hostText('ownCliSignal', { signal }).in(deps.locale?.()) }
            : null;
    return { usage, turnLimit, failure, survived };
  };
  let closing: Promise<SharedRunEnd> | undefined;

  return {
    spec: {
      command: prepared.command, args: prepared.args, env: prepared.env, cwd: prepared.cwd, parse, group: true,
      stderr(chunk) {
        // Сначала вырезать: строки причин берутся из хвоста и режутся.
        tail = clean(`${tail}${chunk}`).slice(-OWN_OUTPUT_TAIL);
        turnLimit ||= provider === 'qwen' && TURN_LIMIT.test(tail);
      },
      exit(value, killedBy) {
        code ??= value;
        signal ??= killedBy ?? null;
        exit();
        // Потомок, переживший CLI, держал бы трубы открытыми до предела минут.
        void reap();
      },
    },
    liveFault,
    secrets: () => [...secrets],
    close: (spawned) => (closing ??= end(spawned)),
  };
}
