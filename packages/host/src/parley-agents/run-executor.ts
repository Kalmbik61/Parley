/**
 * Исполнитель автономного запуска агента (план агентов, задача 3.2): один агент, один раз, без человека у терминала.
 * Читает файл агента, проверяет провайдера, выдаёт токен с неизменяемым допуском, пишет конфиг MCP в закрытую папку
 * запуска, стартует CLI с доказанным списком аргументов и очищенным окружением в нейтральной папке, читает поток
 * построчно и всегда за собой убирает: токен отозван, записи забраны, папка запуска удалена.
 *
 * Codex, Kimi и Qwen идут в общей песочнице (`run-shared.ts`); условия ниже — про Claude, у них границу держит песочница.
 *
 * Условия аудита этапа 0 (docs/audits/2026-12-07/agent-run-confinement.md, «Условия, при которых вердикт верен»),
 * каждое — правило здесь и тест рядом:
 * 1. аргументы дает только `agentRunCommand`, исполнитель ничего не добавляет;
 * 2. окружение — `agentRunEnv(...)`, применённое последним над тем, что дал `launchEnv`;
 * 3. рабочая папка `<дом>/agents/workdir`: ни у неё, ни у предков нет `.git`;
 * 4. стартовое событие потока обязано прийти раньше первого события модели, иначе запуск отменяется как `tool-escape`;
 * 5. `{prompt}` — `Task: ` и текст задачи (ведущий дефис задания не станет флагом).
 * Итог решает хост (`finish` в записи токена), а не то, что модель напечатала.
 */

import { chmod, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  agentRunBlock,
  agentRunCommand,
  agentRunEnv,
  agentRunMcpJson,
  agentRunPrompt,
  ownCopyKind,
  parseAgentFile,
  parseClaudeLine,
  readParleyAgent,
  runToolNames,
  runUsage,
  streamAlarm,
  streamStart,
  turnLimitHit,
  type AgentRunFamily,
  type AssistantStreamEvent,
  type ProviderEntry,
  type RunUsage,
} from '@parley/core';
import { runTurn, type TurnHandle, type TurnSpec } from '../assistant/turn.js';
import { agentRunBlockText } from './run-ready.js';
import { startSharedRun, type SharedRun, type SharedRunDeps, type SharedRunEnd } from './run-shared.js';
import type { RunRecord, RunTokens } from './run-tokens.js';
import type { RunJournal } from './runs.js';

export const RUN_MINUTES_DEFAULT = 10;
/** Как часто настенные часы сверяются с пределом минут. */
export const RUN_WATCH_MS = 30_000;
/** Сколько процесс может жить после записанного `finish`: потом он отменяется (итог остаётся записанным `finish`). */
export const RUN_FINISH_GRACE_MS = 15_000;
/** Как часто смотрим, есть ли чего ждать от CLI под песочницей. */
const SHARED_WATCH_MS = 500;
/** Сколько знаков текста модели хранится (только как запасной итог). */
const TEXT_KEEP = 8000;
/** Сколько знаков хвоста текста модели попадает в итог `no-result`. */
const TAIL_KEEP = 500;
const MESSAGE_KEEP = 500;
const RUN_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** Единственное допущенное семейство (задача 2.6 с Codex отложена). */
const FAMILY: AgentRunFamily = 'claude';
/** Постоянное начало задания: значение с ведущим дефисом `agentRunCommand` отвергает, а задание человека может так начинаться. */
const TASK_PREFIX = 'Task: ';
/** Имя только для парсера: ключ `~draft` не является допустимым stem файла. */
export const DRAFT_AGENT_FILE = 'draft.md';

export type RunFailure =
  | 'agent-missing' | 'agent-invalid' | 'agent-changed' | 'provider-not-ready'
  | 'start' | 'limit' | 'timeout' | 'turn-limit' | 'tool-escape' | 'unknown-event' | 'no-result' | 'other';

export interface RunRequest {
  runId: string;
  agent: string;
  draftText?: string;
  /** `null` — «Run now»: хеш не сверяется. */
  expectedHash: string | null;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  maxMinutes: number;
}

export type RunEnd =
  | { state: 'done' | 'nothing' | 'needs_human'; summary: string }
  | { state: 'failed'; reason: RunFailure; summary: string }
  | { state: 'interrupted'; summary: string };

export interface RunResult {
  end: RunEnd;
  agentHash: string | null;
  calls: number;
  toolRefs: RunRecord['toolRefs'];
  usage: RunUsage | null;
  providerSessionId: string | null;
}

export interface RunHandle {
  cancel(): void;
  done: Promise<RunResult>;
}

export interface RunExecutorDeps {
  /** Дом Parley: в нём `agents/` (файлы агентов), `agents/runs/<runId>/` и `agents/workdir/`. */
  home: string;
  providers(): Promise<Record<string, ProviderEntry>>;
  /** Причина отказа или `null`; включает `agentRunBlock` (подключение — задача 3.4). */
  ready(entry: ProviderEntry): Promise<string | null>;
  /**
   * Версия CLI команды (та же проба, что у `binary`); `null` — не узнали. Условие аудита «не старше минимума» держит сам
   * исполнитель через `agentRunBlock`, а не то, что подключено в `ready`: ошибка подключения не обходит условие.
   */
  version(command: string): Promise<string | null>;
  launchEnv(entry: ProviderEntry): Promise<NodeJS.ProcessEnv>;
  binary(command: string): Promise<string>;
  tokens: RunTokens;
  journal?: Pick<RunJournal, 'addNote'> & Partial<Pick<RunJournal, 'redact'>>;
  /** База маршрута запуска (`<origin>/agent-run`); `null` — сервер хуков ещё не поднят. */
  endpointUrl(): string | null;
  /** Очередь запоминает pid; зовётся один раз после старта процесса. */
  started?(runId: string, pid: number | null): void;
  /** Codex, Kimi и Qwen; без него их запуски не идут. */
  shared?: SharedRunDeps;
  run?(spec: TurnSpec, onEvent: Parameters<typeof runTurn>[1]): TurnHandle;
  now?(): number;
  log?(line: string): void;
}

/** Что остановило запуск изнутри. Первая причина остаётся: поздние ничего не меняют. */
type Stop =
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  /** У CLI под песочницей ждать нечего: причину назовёт `run-shared.ts`. */
  | { kind: 'provider' }
  | { kind: 'tool-escape' | 'unknown-event'; detail: string };

/** Ошибка подготовки с текстом для человека: итог `start`. */
class StartError extends Error {}

/** Подготовка прервана остановкой (отмена или предел минут): не сбой, итог берётся из причины остановки. */
class Halted extends Error {}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Каталог или один из его предков содержит `.git` (или проверить не удалось): запуск в репозитории не доказан. */
async function repositoryAbove(dir: string): Promise<string | null> {
  let current = await realpath(dir);
  for (;;) {
    try {
      await lstat(path.join(current, '.git'));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

export function createRunExecutor(deps: RunExecutorDeps): (request: RunRequest) => RunHandle {
  const run = deps.run ?? runTurn;
  const now = deps.now ?? Date.now;
  return (request) => {
    let stop: Stop | null = null;
    let handle: TurnHandle | null = null;
    let token = '';
    let agentHash: string | null = null;
    // Сигнал остановки для гонки подготовки: любой await подготовки соревнуется с ним (см. `guard`).
    let signalStop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => { signalStop = resolve; });

    let shared: SharedRun | null = null;
    // Токен и вход нигде не печатаются; на случай, если CLI повторит их, из текстов они вырезаются.
    const scrub = (text: string): string =>
      [token, ...(shared?.secrets() ?? [])].reduce((result, secret) => (secret === '' ? result : result.split(secret).join('[redacted]')), text);
    let note = '';
    const flushNote = (): void => {
      if (note.trim()) deps.journal?.addNote(request.runId, scrub(note));
      note = '';
    };
    const setStop = (next: Stop): void => {
      if (stop !== null) return;
      stop = next;
      // Канал инструментов закрывается сразу: поздний `finish` процесса уже ничего не запишет.
      deps.tokens.revoke(request.runId);
      handle?.cancel();
      signalStop();
    };

    /** Чтение через функцию: TS не сужает `stop` после проверок, хотя его пишут замыкания. */
    const stopNow = (): Stop | null => stop;
    /** Остановка пришла (отмена или предел минут): подготовка прекращается, итог берётся из причины. */
    const halt = (): void => {
      if (stopNow() !== null) throw new Halted();
    };
    /**
     * Один await подготовки: ждёт ответ зависимости, но не дольше остановки. Поздний ответ зависшей зависимости
     * ничего не меняет: после гонки причина остановки проверяется, и при ней результат отбрасывается.
     */
    const guard = async <T>(work: Promise<T>): Promise<T> => {
      await Promise.race([work, stopped]);
      halt();
      return work;
    };
    // Последняя начатая файловая операция запуска (папки, конфиг): `guard` отпускает подготовку по остановке, а сама операция
    // идёт дальше и могла бы создать файл или папку уже после уборки. `finally` дожидается её (успеха или сбоя), прежде чем
    // удалять папку запуска. Внешние вызовы (провайдеры, ready, версия, бинарь, окружение) сюда не входят: они могут не ответить.
    let lastFile: Promise<void> = Promise.resolve();
    const guardFile = <T>(work: Promise<T>): Promise<T> => {
      lastFile = work.then(() => undefined, () => undefined);
      return guard(work);
    };
    const empty = { calls: 0, toolRefs: [] as RunRecord['toolRefs'], usage: null, providerSessionId: null };
    const failed = (reason: RunFailure, summary: string, extra: Partial<RunResult> = {}): RunResult => {
      deps.log?.(`Agent run ${request.runId} failed: ${reason}`);
      return { end: { state: 'failed', reason, summary: clip(scrub(summary), 2000) }, agentHash, ...empty, ...extra };
    };
    const interrupted = (): RunResult => ({ end: { state: 'interrupted', summary: 'The run was cancelled.' }, agentHash, ...empty });

    const execute = async (): Promise<RunResult> => {
      // Предел минут считается с первой строки запуска по тем же настенным часам, что и сторож процесса.
      const limitMs = (Number.isFinite(request.maxMinutes) && request.maxMinutes > 0 ? request.maxMinutes : RUN_MINUTES_DEFAULT) * 60_000;
      const limitText = `The run exceeded ${Math.round(limitMs / 60_000)} minutes and was stopped.`;
      const startedAt = now();
      const runDir = path.join(deps.home, 'agents', 'runs', request.runId);
      const mcpFile = path.join(runDir, 'mcp.json');
      const seen = {
        text: '',
        providerSessionId: null as string | null,
        usage: null as RunUsage | null,
        turnLimit: false,
        sawStart: false,
        error: null as string | null,
      };
      // Записанный хостом `finish` не заканчивает процесс: модель может продолжать, расходуя подписку. Хост видит запись
      // на каждой строке потока и на каждом шаге сторожа; с этого момента у процесса фиксированный срок дожить сам.
      const grace: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
      const noticeFinish = (): void => {
        if (grace.timer !== null || stop !== null || deps.tokens.peek(request.runId).finish === null) return;
        grace.timer = setTimeout(() => setStop({ kind: 'cancelled' }), RUN_FINISH_GRACE_MS);
        grace.timer.unref();
      };
      // Предел минут: у `runTurn` свой таймер, и отдельно настенные часы (спящий ноутбук не продлевает запуск).
      const watch = setInterval(() => {
        if (stop === null && now() - startedAt >= limitMs) setStop({ kind: 'timeout' });
        noticeFinish();
      }, RUN_WATCH_MS);
      watch.unref();
      // Папку запуска убирает только тот, кто её создал (id запуска сначала проверен).
      let owned = false;
      // Журнал шагов пишет маршрут инструментов: вход и токен он вырезает тем же `scrub`.
      const unredact = deps.journal?.redact?.(request.runId, scrub);
      try {
        // 1. Агент.
        const parsed = request.draftText === undefined
          ? await guard(readParleyAgent(request.agent, deps.home))
          : parseAgentFile(DRAFT_AGENT_FILE, request.draftText);
        if (parsed === null) return failed('agent-missing', `The agent file "${request.agent}" does not exist.`);
        if (parsed.status === 'invalid') return failed('agent-invalid', `The agent file "${request.agent}" is not valid (${parsed.code}).`);
        const agent = parsed.agent;
        agentHash = agent.hash;
        if (request.expectedHash !== null && agent.hash !== request.expectedHash) {
          return failed('agent-changed', `The agent "${request.agent}" was edited after the schedule was saved.`);
        }
        halt();

        // 2. Провайдер и команда. Команду собирает только `agentRunCommand`: путь конфига известен заранее, токен в аргументы не входит.
        if (!RUN_ID.test(request.runId)) return failed('start', 'The run id is not valid.');
        const registry = await guard(deps.providers());
        // Своё свойство: сохранённый id вроде `constructor` не должен найти функцию из прототипа.
        const entry = Object.hasOwn(registry, request.provider) ? registry[request.provider] : undefined;
        if (entry === undefined) return failed('provider-not-ready', `Unknown provider ${request.provider}.`);
        const tools = runToolNames(agent.tools);
        const systemPrompt = agentRunPrompt({
          name: agent.name, instructions: agent.instructions, task: request.task, project: request.projectPath, tools,
        });
        const prompt = `${TASK_PREFIX}${request.task}`;
        const sharedDeps = ownCopyKind(entry) === 'shared' ? deps.shared : undefined;
        // Команду Claude собирает только `agentRunCommand`; `null` при пути песочницы — аргументы даст её адаптер.
        let command: ReturnType<typeof agentRunCommand> = null;
        if (sharedDeps === undefined) {
          try {
            command = agentRunCommand(entry, {
              prompt,
              ...(request.model === null ? {} : { model: request.model }),
              mcpConfig: mcpFile,
              systemPrompt,
            });
          } catch (error) {
            return failed('start', (error as Error).message);
          }
          if (command === null) return failed('provider-not-ready', `${entry.label} can't run agents without a person.`);
        }
        const problem = await guard(deps.ready(entry));
        if (problem !== null) return failed('provider-not-ready', problem);
        // Запись исполнитель проверяет сам: ошибка подключения `ready` не обходит условие. Версия — только для пути песочницы.
        const version = await guard(deps.version(entry.runner.command));
        const block = agentRunBlock(entry);
        if (block !== null) return failed('provider-not-ready', `${agentRunBlockText(entry, block)} (${block})`);
        // Допуск песочницы и вход человека — до папки запуска.
        if (sharedDeps !== undefined) {
          const refusal = await guard(sharedDeps.admit(entry));
          if (refusal !== null) return failed('provider-not-ready', refusal);
        }
        const url = deps.endpointUrl();
        if (url === null) return failed('start', 'Parley is still starting — try again.');
        halt();

        // 3. Всё, что может ждать внешний мир, — до токена: папки, рабочая папка с проверкой репозитория, бинарь, окружение.
        owned = true;
        await guardFile(privateDir(path.join(deps.home, 'agents', 'runs')));
        await guardFile(privateDir(runDir));
        // Нейтральная рабочая папка вне репозиториев git: у Claude постоянная, под песочницей — своя у каждого запуска.
        const workdir = sharedDeps === undefined ? path.join(deps.home, 'agents', 'workdir') : path.join(runDir, 'work');
        await guardFile(privateDir(workdir));
        if (sharedDeps !== undefined) await guardFile(privateDir(path.join(runDir, 'state', 'tmp')));
        const repository = await guard(repositoryAbove(workdir));
        if (repository !== null) {
          throw new StartError(`The agent working folder sits inside a git repository (${repository}); an unattended run needs a folder outside any repository.`);
        }
        const binary = await guard(deps.binary(command?.command ?? entry.runner.command));
        // `agentRunEnv` — последним: переменные сессии не проходят ни из окружения хоста, ни из ответа `launchEnv`.
        const env = agentRunEnv(await guard(deps.launchEnv(entry)));
        halt();

        // 4. Токен с допуском выдаётся как можно позже: сразу перед записью конфига MCP (0600) в папку запуска (0700) и стартом процесса.
        // Промпт идёт в аргумент, файла для него нет.
        token = deps.tokens.issue({ runId: request.runId, agent: request.agent, projectPath: request.projectPath, tools }, flushNote);
        halt();
        if (sharedDeps !== undefined) {
          // Присваивание внутри цепочки: при остановке посреди подготовки `finally` всё равно закроет то, что поднялось.
          await guardFile(startSharedRun(sharedDeps, {
            entry, runDir, projectPath: request.projectPath, url, token, system: systemPrompt, prompt,
            model: request.model, binary, version, env,
          }).then((started) => { shared = started; }));
        } else {
          await guardFile(writeFile(mcpFile, agentRunMcpJson({ url, token }), { mode: 0o600 }));
          await guardFile(chmod(mcpFile, 0o600));
        }
        const sandboxed = shared as SharedRun | null;

        // 5. Разбор потока: сырая строка сначала идёт сторожу, потом обычному разборщику семейства.
        // Под песочницей поток разбирает `run-shared.ts`: чужой инструмент там не тревога.
        const parseShared = (line: string): AssistantStreamEvent[] => {
          noticeFinish();
          return stop === null ? sandboxed!.spec.parse(line) : [];
        };
        const parse = (line: string): AssistantStreamEvent[] => {
          noticeFinish();
          if (stop !== null) return [];
          const alarm = streamAlarm(FAMILY, line);
          if (alarm !== null) {
            setStop({ kind: alarm.kind === 'foreign-tool' ? 'tool-escape' : 'unknown-event', detail: alarm.name });
            return [];
          }
          if (streamStart(FAMILY, line)) seen.sawStart = true;
          if (turnLimitHit(FAMILY, line)) seen.turnLimit = true;
          const used = runUsage(FAMILY, line);
          if (used !== null) seen.usage = used;
          const events = parseClaudeLine(line);
          // Событие модели раньше стартового: витрина инструментов не проверена, запуск не доказан.
          if (!seen.sawStart && events.some((event) => event.type === 'text' || event.type === 'tool' || event.type === 'done')) {
            setStop({ kind: 'tool-escape', detail: 'no start event' });
            return [];
          }
          return events;
        };
        const onEvent = (event: AssistantStreamEvent): void => {
          if (stop !== null) return;
          if (event.type === 'session') seen.providerSessionId = event.id;
          else if (event.type === 'text') {
            // Сначала вырезать, потом обрезать: от разрезанного токена остаток уже не найти.
            seen.text = scrub(seen.text + event.delta).slice(-TEXT_KEEP);
            if (note.length < TEXT_KEEP) note = scrub(note + event.delta).slice(0, TEXT_KEEP);
          } else if (event.type === 'tool' || event.type === 'done' || event.type === 'error') {
            flushNote();
          }
          if (event.type === 'error' && seen.error === null) seen.error = event.message;
        };

        // 6. Старт. Остановка, пришедшая после последнего await, процесс не стартует.
        halt();
        handle = run(sandboxed === null
          ? { command: binary, args: command!.args, env, cwd: workdir, parse, timeoutMs: limitMs }
          : {
            ...sandboxed.spec, parse: parseShared, timeoutMs: limitMs,
            // CLI вышел, а трубы может держать его потомок: канал инструментов закрывается сразу, не дожидаясь их.
            exit: (code, signal) => {
              deps.tokens.revoke(request.runId);
              sandboxed.spec.exit!(code, signal);
            },
          }, onEvent);
        // Тревога, пришедшая, пока `run` ещё не вернул ручку, или отмена в этот момент.
        if (stopNow() !== null) handle.cancel();
        // 7. pid — очереди, которая убьёт сироту после перезапуска хоста.
        try {
          deps.started?.(request.runId, handle.pid ?? null);
        } catch (error) {
          deps.log?.(`Agent run ${request.runId}: could not record the process id: ${scrub((error as Error).message)}`);
        }
        const faults = sandboxed === null ? null : setInterval(() => {
          noticeFinish();
          if (stop === null && sandboxed.liveFault() !== null) setStop({ kind: 'provider' });
        }, SHARED_WATCH_MS);
        const end = await handle.done.finally(() => {
          if (faults !== null) clearInterval(faults);
          flushNote();
        });

        // Токен отзывается до чтения записей: итог после конца процесса уже не изменится.
        deps.tokens.revoke(request.runId);
        const record = deps.tokens.peek(request.runId);
        const closed: SharedRunEnd | null = sandboxed === null ? null : await sandboxed.close(handle.pid !== null);
        const extra = { calls: record.calls, toolRefs: record.toolRefs, usage: closed?.usage ?? seen.usage, providerSessionId: seen.providerSessionId };
        const tail = clip(scrub(seen.text).slice(-TAIL_KEEP), TAIL_KEEP);
        const stoppedBy = stopNow();

        // 10. Итог. Тревога сторожа сильнее всего: чужой инструмент — запуск не доказан, что бы ни записал `finish`.
        if (stoppedBy !== null && (stoppedBy.kind === 'tool-escape' || stoppedBy.kind === 'unknown-event')) {
          const what = stoppedBy.kind === 'tool-escape' ? 'A tool outside the agent channel was seen' : 'An unknown stream event was seen';
          return failed(stoppedBy.kind, `${what} (${clip(scrub(stoppedBy.detail), 80)}); the run was stopped.`, extra);
        }
        // Записанный хостом `finish` важнее любого позднего сбоя процесса: отмены, предела, кода выхода.
        if (record.finish !== null) return { end: { state: record.finish.outcome, summary: scrub(record.finish.summary) }, agentHash, ...extra };
        if (stoppedBy?.kind === 'cancelled') return { end: { state: 'interrupted', summary: 'The run was cancelled.' }, agentHash, ...extra };
        if (stoppedBy?.kind === 'timeout') return failed('timeout', limitText, extra);
        if (seen.turnLimit || closed?.turnLimit === true) return failed('turn-limit', 'The run reached its turn limit without calling finish.', extra);
        const noResult = (): RunResult => failed('no-result', `The agent ended without calling finish.${tail === '' ? '' : ` Its last words: ${tail}`}`, extra);
        // Ход кончился без `finish`, но причина под песочницей бывает уже установлена (инструменты не поднялись).
        if (end.ok) return closed?.failure ? failed(closed.failure.reason, closed.failure.summary, extra) : noResult();
        // Остановка по причине CLI (`provider`) отменой не считается: причину назовёт `run-shared.ts`.
        if (end.kind === 'cancelled' && stoppedBy?.kind !== 'provider') return { end: { state: 'interrupted', summary: 'The run was cancelled.' }, agentHash, ...extra };
        if (end.kind === 'timeout') return failed('timeout', limitText, extra);
        // Под песочницей причины называет только `run-shared.ts`: по тексту stderr предел или сбой не угадываются.
        if (closed !== null && end.kind !== 'start') return closed.failure === null ? noResult() : failed(closed.failure.reason, closed.failure.summary, extra);
        if (end.kind === 'limit') return failed('limit', `The provider's usage limit was reached: ${clip(scrub(end.message), MESSAGE_KEEP)}`, extra);
        if (end.kind === 'start') return failed('start', `The CLI did not start: ${clip(scrub(end.message), MESSAGE_KEEP)}`, extra);
        // Стартового события не было: CLI не принял флаг или упал на запуске — показываем его ответ.
        if (!seen.sawStart && end.kind === 'other') return failed('start', `The CLI did not start: ${clip(scrub(end.message), MESSAGE_KEEP)}`, extra);
        if (seen.error !== null) return failed('other', `The CLI reported an error: ${clip(scrub(seen.error), MESSAGE_KEEP)}`, extra);
        return noResult();
      } catch (error) {
        handle?.cancel();
        if (error instanceof Halted) {
          // Остановка во время подготовки: причина та же, что у остановки после старта.
          return stopNow()?.kind === 'timeout' ? failed('timeout', limitText) : interrupted();
        }
        const message = error instanceof StartError ? error.message : (error as Error).message;
        return failed(handle === null ? 'start' : 'other', message);
      } finally {
        // 9. Что бы ни случилось: токен отозван, записи забраны, папка запуска удалена.
        unredact?.();
        clearInterval(watch);
        if (grace.timer !== null) clearTimeout(grace.timer);
        if (owned) {
          deps.tokens.revoke(request.runId);
          deps.tokens.take(request.runId);
          // Незаконченная запись или создание папки не должны пережить уборку: ждём последнюю файловую операцию.
          await lastFile;
          // Под песочницей сначала добить процессы, закрыть прокси и отпустить вход; не добили — папку не трогать.
          const sandboxed = shared as SharedRun | null;
          const survived = sandboxed === null ? null
            : await sandboxed.close(handle !== null && handle.pid !== null).then((end) => end.survived, (error: unknown) => (error as Error).message);
          if (survived === null) await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
          else deps.log?.(`Agent run ${request.runId}: processes may be left, the run folder is kept: ${scrub(survived)}`);
        }
      }
    };

    const done = execute().catch((error: unknown): RunResult => failed('start', (error as Error).message));
    return { cancel: () => setStop({ kind: 'cancelled' }), done };
  };
}
