/**
 * «Читающий» запуск Codex, Qwen и Kimi (задача 13.0 плана этапа 13): настоящий CLI под профилем общей песочницы без
 * терминала с подставной моделью. Проверяется то, на чём стоит адаптер 13.1: инструменты сервера запуска в первом запросе,
 * отсутствие встроенных, граница профиля, конец процесса и признаки отказа службы. Стенд — `test/reads-lab.ts`.
 */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { runToolNames } from '@parley/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codexUnavailable, labOutputs, labShell, labTools, type LabStep } from '../../test/codex-lab.js';
import { kimiOutputs, kimiTools, kimiUnavailable, type KimiStep } from '../../test/kimi-lab.js';
import { qwenOutputs, qwenTools, qwenUnavailable, type QwenStep } from '../../test/qwen-lab.js';
import { readsRun, startReadsStand, type ReadsProvider, type ReadsResult, type ReadsStand } from '../../test/reads-lab.js';
import { watchKimiRun } from './kimi-run.js';

const SERVER_TOOLS = runToolNames(['files', 'git']);
const FINISH_ARGS = { outcome: 'done', summary: 'Lab result' };
const SYSTEM = 'SYSTEM-TEXT-MARKER';
/** Запуск сам не остановится — стенд остановит его раньше, чем истечёт время теста. */
const RUN_MS = 90_000;

interface Request { model?: string }
interface Spec {
  unavailable(): string | undefined;
  /** Что модель видит в запуске чтения: имена инструментов по алфавиту. */
  tools: string[];
  finish: unknown;
  shell(command: string): unknown;
  /** Отказ CLI на вызов выключенного инструмента. */
  refusal: RegExp;
  script(stand: ReadsStand, steps: unknown[], options?: object): void;
  requests(stand: ReadsStand): Request[];
  seen(stand: ReadsStand): string[];
  outputs(stand: ReadsStand): string;
}

const mcpNames = SERVER_TOOLS.map(name => `mcp__parley-agent__${name}`);
const SPECS: Record<ReadsProvider, Spec> = {
  codex: {
    unavailable: codexUnavailable,
    // Остаются инструменты чтения ресурсов MCP и вопроса человеку: выключить их настройкой нечем, в `exec` они отвечают отказом.
    tools: [...SERVER_TOOLS, 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'request_user_input'],
    finish: { call: 'finish', namespace: 'mcp__parley_agent', args: FINISH_ARGS },
    shell: labShell,
    refusal: /unsupported custom tool call: exec/,
    script: (stand, steps, options) => stand.labs.codex.script(steps as LabStep[], { main: () => true, ...options }),
    requests: stand => stand.labs.codex.requests as unknown as Request[],
    seen: stand => labTools(stand.labs.codex.requests[0]!),
    outputs: stand => labOutputs(stand.labs.codex.requests),
  },
  qwen: {
    unavailable: qwenUnavailable,
    tools: mcpNames,
    finish: { call: 'mcp__parley-agent__finish', args: FINISH_ARGS },
    shell: command => ({ call: 'run_shell_command', args: { command, is_background: false } }),
    refusal: /run_shell_command\\?" not found in registry/,
    script: (stand, steps, options) => stand.labs.qwen.script(steps as QwenStep[], options),
    requests: stand => stand.labs.qwen.requests as unknown as Request[],
    seen: stand => qwenTools(stand.labs.qwen.requests[0]!),
    outputs: stand => qwenOutputs(stand.labs.qwen.requests),
  },
  kimi: {
    unavailable: kimiUnavailable,
    tools: mcpNames,
    finish: { call: 'mcp__parley-agent__finish', args: FINISH_ARGS },
    shell: command => ({ call: 'Bash', args: { command, timeout: 30 } }),
    refusal: /Bash\\?" is disabled by the active tool policy/,
    script: (stand, steps, options) => stand.labs.kimi.script(steps as KimiStep[], options),
    requests: stand => stand.labs.kimi.requests as unknown as Request[],
    seen: stand => kimiTools(stand.labs.kimi.requests[0]!),
    outputs: stand => kimiOutputs(stand.labs.kimi.requests),
  },
};

const events = (result: ReadsResult): Array<Record<string, unknown>> =>
  result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>);

for (const provider of Object.keys(SPECS) as ReadsProvider[]) {
  const spec = SPECS[provider];
  const skip = spec.unavailable();
  if (skip !== undefined) console.warn(`own-sandbox reads ${provider}: tests skipped — ${skip}`);

  describe.skipIf(skip !== undefined)(`читающий запуск ${provider} без терминала (darwin)`, () => {
    let stand: ReadsStand;
    beforeAll(async () => { stand = await startReadsStand([provider]); }, 120_000);
    afterAll(async () => { await stand.close(); });

    async function run(steps: unknown[], options: { open?: boolean; delaySec?: number; stopAfterMs?: number; script?: object } = {}): Promise<ReadsResult> {
      spec.script(stand, steps, options.script);
      return stand.run({
        ...readsRun(provider, { prompt: 'Task: say hi', system: SYSTEM, catalog: stand.codexCatalog, open: options.open === true }),
        stopAfterMs: options.stopAfterMs ?? RUN_MS,
        ...(options.delaySec === undefined ? {} : { serverDelaySec: options.delaySec }),
      });
    }
    const done = () => [spec.finish, { text: 'Done.' }];

    it('модели видны только инструменты запуска; finish доходит, CLI выходит сам, папка запуска пуста', async () => {
      const result = await run([spec.shell('echo ran'), ...done()]);
      expect([result.code, result.record.finish, result.reaped]).toEqual([0, FINISH_ARGS, 0]);
      expect(spec.seen(stand).sort()).toEqual([...spec.tools].sort());
      expect(spec.outputs(stand)).toMatch(spec.refusal);
      expect(JSON.stringify(spec.requests(stand)[0])).toContain(SYSTEM);
      expect(await fs.readdir(result.run.cwd)).toEqual([]);
    }, 120_000);

    it('сервер MCP стартует 8 секунд — его инструменты всё равно в первом запросе', async () => {
      const result = await run(done(), { delaySec: 8 });
      expect(result.record.finish).toEqual(FINISH_ARGS);
      expect(spec.seen(stand).sort()).toEqual([...spec.tools].sort());
    }, 120_000);

    it('со всеми встроенными инструментами профиль закрывает проект и дом человека; отсоединённого потомка добивает уборщик', async () => {
      const readme = path.join(stand.project, 'README.md');
      const reads = `cat '${readme}'; echo x > '${stand.project}/written.txt'; cat '${stand.userHome}/human-note.txt'; echo x > here.txt && echo WROTE-HERE`;
      const detached = `'${process.execPath}' -e "require('child_process').spawn('/bin/sleep',['120'],{detached:true,stdio:'ignore'}).unref()"`;
      const result = await run([spec.shell(reads), spec.shell(detached), ...done()], { open: true });
      const outputs = spec.outputs(stand);
      expect(outputs).toContain('WROTE-HERE');
      expect(outputs).toContain('Operation not permitted');
      expect(outputs).not.toMatch(/PROJECT-README-MARKER|HUMAN-HOME-MARKER/);
      expect((await fs.readdir(stand.project)).sort()).toEqual(['.git', 'README.md', 'src']);
      expect([result.record.finish, result.reaped]).toEqual([FINISH_ARGS, 1]);
    }, 120_000);

    it('остановка посреди хода: CLI выходит, после него ничего не остаётся', async () => {
      const late = async () => { await new Promise(resolve => setTimeout(resolve, 15_000).unref()); return { text: 'late' }; };
      const result = await run([late], { stopAfterMs: 5_000 });
      expect(result.code).not.toBe(0);
      expect([result.record.finish, result.reaped]).toEqual([null, 0]);
    }, 60_000);

    if (provider === 'codex') {
      it('предел подписки и отказ входа — turn.failed в потоке, выход 1; отказ обновления входа виден по прокси', async () => {
        for (const [script, message] of [[{ limited: true }, /usage limit/i], [{ unauthorized: 'always' }, /unauthorized \(401\)/]] as const) {
          const result = await run([], { script });
          expect(result.code).toBe(1);
          expect(events(result).find(event => event['type'] === 'turn.failed')?.['error']).toMatchObject({ message: expect.stringMatching(message) });
        }
        // Токен отвергнут только на самом ходе: CLI идёт обновлять вход, копия этого не может, и прокси отклоняет домен.
        const renew = await run([], { script: { unauthorized: 'turn' } });
        expect([renew.code, renew.refused]).toEqual([1, expect.arrayContaining(['auth.openai.com:443'])]);
      }, 180_000);
    }
    if (provider === 'qwen') {
      it('предел подписки — result с is_error в потоке, выход 1; повтор после 429 — событие retry', async () => {
        const quota = await run([], { script: { status: 402, error: { code: 'insufficient_quota', message: 'quota', quota: { member_type: 'pro', reset_at: Math.floor(Date.now() / 1000) + 7_200 } } } });
        expect(quota.code).toBe(1);
        expect(events(quota).at(-1)).toMatchObject({ type: 'result', is_error: true, error: { message: expect.stringContaining('used up your weekly credits') } });
        // Первое событие `retry` — после внутренних повторов CLI: с `retry-after: 1` примерно через 30 с.
        const busy = await run([], { script: { status: 429, retryAfter: '1', error: { code: 'rate_limit', message: 'fake too many requests' } }, stopAfterMs: 45_000 });
        expect(events(busy)).toContainEqual(expect.objectContaining({ type: 'system', subtype: 'retry' }));
        expect(busy.stderr).toContain('fake too many requests');
      }, 120_000);
    }
    if (provider === 'kimi') {
      it('предел и отказ входа видны только в журнале wire.jsonl, выход 1', async () => {
        const revoke = async () => { stand.labs.kimi.revoke('access'); return { call: 'mcp__parley-agent__list_files', args: {} }; };
        for (const [steps, script, kind] of [[[], { limited: true }, 'limit'], [[revoke], {}, 'sign-in']] as const) {
          const result = await run([...steps], { script });
          expect(result.code).toBe(1);
          const watch = watchKimiRun({ home: path.join(result.run.state, 'kimi'), cwd: result.run.cwd, bound: async () => {}, event: () => {} });
          await watch.finish();
          expect(watch.fault()).toEqual({ kind });
        }
      }, 120_000);
    }
  });
}
