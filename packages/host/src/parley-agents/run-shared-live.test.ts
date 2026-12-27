/**
 * Читающий запуск Codex, Kimi и Qwen целиком: исполнитель, настоящий CLI, настоящий профиль общей песочницы, приёмник
 * запусков и прокси. Модель и службы подставные, входы выдуманные (стенд `test/reads-lab.ts`). Нет CLI нужной установки
 * или `sandbox-exec` — тесты пропускаются с причиной.
 */
import * as fs from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentFileText, MCP_SERVER_ENTRY, openMemoryDb, PROVIDERS, type OwnCliAdapter } from '@parley/core';
import { labShell } from '../../test/codex-lab.js';
import { kimiUnavailable } from '../../test/kimi-lab.js';
import { qwenUnavailable } from '../../test/qwen-lab.js';
import { opened, startReadsStand, type ReadsProvider, type ReadsStand } from '../../test/reads-lab.js';
import { codexUnavailable } from '../../test/codex-lab.js';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import type { OwnSandboxRun } from '../own-sandbox/run.js';
import { createRunExecutor, type RunHandle, type RunRequest, type RunResult } from './run-executor.js';
import { createAgentRuns } from './runs.js';
import type { SharedRunDeps } from './run-shared.js';

type Step = object | (() => Promise<object>);

interface Spec {
  unavailable: () => string | undefined;
  finish: (summary: string) => object;
  /** Вызов инструмента сервера запуска, как его пишет модель этого CLI. */
  tool: (name: string, args: object) => object;
  shell: (command: string) => object;
  script: (stand: ReadsStand, steps: Step[], options?: object) => void;
  /** Что модель увидела в ответ на инструменты: вся история запросов. */
  seen: (stand: ReadsStand) => string;
  limited: object;
  /** Служба отвергает вход посреди хода: что написать в сценарии и первым шагом. */
  refused: (stand: ReadsStand) => { steps: Step[]; options: object };
  secret: (stand: ReadsStand) => Promise<string>;
}

const FINISH = (summary: string) => ({ outcome: 'done', summary });
const json = async (file: string): Promise<Record<string, any>> => JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SPECS: Record<ReadsProvider, Spec> = {
  codex: {
    unavailable: codexUnavailable,
    finish: summary => ({ call: 'finish', namespace: 'mcp__parley_agent', args: FINISH(summary) }),
    tool: (name, args) => ({ call: name, namespace: 'mcp__parley_agent', args }),
    shell: labShell,
    script: (stand, steps, options) => stand.labs.codex.script(steps as never, { main: () => true, ...options }),
    seen: stand => JSON.stringify(stand.labs.codex.requests),
    limited: { limited: true },
    refused: () => ({ steps: [], options: { unauthorized: 'turn' } }),
    secret: async stand => (await json(path.join(stand.userHome, '.codex', 'auth.json')))['tokens'].access_token as string,
  },
  qwen: {
    unavailable: qwenUnavailable,
    finish: summary => ({ call: 'mcp__parley-agent__finish', args: FINISH(summary) }),
    tool: (name, args) => ({ call: `mcp__parley-agent__${name}`, args }),
    shell: command => ({ call: 'run_shell_command', args: { command, is_background: false } }),
    script: (stand, steps, options) => stand.labs.qwen.script(steps as never, options),
    seen: stand => JSON.stringify(stand.labs.qwen.requests),
    limited: { status: 402, error: { code: 'insufficient_quota', message: 'quota', quota: { member_type: 'pro', reset_at: 4_102_444_800 } } },
    refused: () => ({ steps: [], options: { status: 401, error: { code: 'invalid_api_key', message: 'fake refusal' } } }),
    secret: async stand => (await json(path.join(stand.userHome, '.qwen', 'subscription_credentials.json')))['tokens'].access_token as string,
  },
  kimi: {
    unavailable: kimiUnavailable,
    finish: summary => ({ call: 'mcp__parley-agent__finish', args: FINISH(summary) }),
    tool: (name, args) => ({ call: `mcp__parley-agent__${name}`, args }),
    shell: command => ({ call: 'Bash', args: { command, timeout: 30 } }),
    script: (stand, steps, options) => stand.labs.kimi.script(steps as never, options),
    seen: stand => JSON.stringify(stand.labs.kimi.requests),
    limited: { limited: true },
    refused: stand => ({ steps: [async () => { stand.labs.kimi.revoke('access'); return { call: 'mcp__parley-agent__list_files', args: {} }; }], options: {} }),
    secret: async stand => (await json(path.join(stand.userHome, '.kimi-code', 'credentials', 'kimi-code.json')))['access_token'] as string,
  },
};

/** Адаптер, у которого сервер MCP запуска указывает в пустоту. */
function broken(adapter: OwnCliAdapter): OwnCliAdapter {
  const lose = <T extends { text: string }>(files: T[] | undefined) => files?.map(file => ({ ...file, text: file.text.split(MCP_SERVER_ENTRY).join('/nonexistent/server.js') }));
  return {
    ...adapter,
    seed: (input) => {
      const seed = adapter.seed!(input);
      return { ...seed, ...(seed.files === undefined ? {} : { files: lose(seed.files)! }), ...(seed.fixed === undefined ? {} : { fixed: lose(seed.fixed)! }) };
    },
  };
}

const portClosed = (port: number): Promise<boolean> => new Promise(resolve => {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(true));
});

/** Шаг, который не отвечает, пока запуск не остановят. */
const hang = (then: () => void = () => {}) => async () => {
  then();
  await new Promise(resolve => setTimeout(resolve, 30_000).unref());
  return { text: 'late' };
};

for (const provider of Object.keys(SPECS) as ReadsProvider[]) {
  const spec = SPECS[provider];
  const skip = spec.unavailable();
  if (skip !== undefined) console.warn(`agent runs ${provider}: tests skipped — ${skip}`);

  describe.skipIf(skip !== undefined)(`запуск агента на ${provider} под настоящим профилем (darwin)`, () => {
    let stand: ReadsStand;
    let count = 0;
    const logs: string[] = [];
    beforeAll(async () => { stand = await startReadsStand([provider]); }, 120_000);
    afterAll(async () => { await stand.close(); });

    interface Started { handle: RunHandle; runDir: string; prepared: () => OwnSandboxRun; notes: string[] }

    async function start(request: Partial<RunRequest> = {}, over: { open?: boolean; productRoots?: boolean; brokenServer?: boolean; shared?: Partial<SharedRunDeps> } = {}): Promise<Started> {
      await stand.signIn(provider);
      const home = path.join(stand.root, 'parley-home');
      const runId = request.runId ?? `run-${++count}`;
      const notes: string[] = [];
      let prepared: OwnSandboxRun | undefined;
      const prepare = stand.prepare(provider, over.productRoots);
      const execute = createRunExecutor({
        home, providers: async () => ({ ...PROVIDERS }), ready: async () => null,
        // Заведомо старая версия: запрет записи держит песочница, а не номер CLI.
        version: async () => '0.0.1',
        launchEnv: async () => process.env, binary: async () => stand.cli[provider], tokens: stand.tokens,
        journal: { redact: stand.journal.redact, addNote: (id, note) => { notes.push(note); return stand.journal.addNote(id, note); } },
        endpointUrl: () => stand.url, log: line => logs.push(line),
        shared: {
          admit: async () => null, logins: stand.logins, directTools: async () => true,
          prepare: async (input) => {
            // Проба профиля: все встроенные инструменты CLI включены обратно.
            const picked = over.open === true ? opened(input.adapter) : input.adapter;
            const adapter = over.brokenServer === true ? broken(picked) : picked;
            prepared = await prepare({ ...input, adapter, args: adapter.args });
            return prepared;
          },
          ...over.shared,
        },
      });
      const handle = execute({
        runId, agent: '~draft', expectedHash: null, projectPath: stand.project, task: 'say hi', provider, model: null, maxMinutes: 2,
        draftText: agentFileText({ name: 'Reader', description: 'Reads the repo', tools: ['files', 'git'], instructions: 'Read and report.' }),
        ...request,
      });
      return { handle, runDir: path.join(home, 'agents', 'runs', runId), prepared: () => prepared!, notes };
    }

    /** После любого конца: процессов нет, папки нет, прокси закрыт. */
    async function ended(started: Started): Promise<RunResult> {
      const result = await started.handle.done;
      const run = started.prepared();
      expect(await reapOwnSandbox(run.runService)).toEqual({ ok: true, killed: 0, left: 0 });
      await expect(fs.lstat(started.runDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await portClosed(run.proxy.port)).toBe(true);
      return result;
    }

    it('finish даёт отчёт с расходом; вход человека в отчёт и в журнал не попадает; длинный id запуска не мешает', async () => {
      await stand.signIn(provider);
      const secret = await spec.secret(stand);
      expect(secret.length).toBeGreaterThanOrEqual(16);
      spec.script(stand, [spec.finish(`Nothing wrong. ${secret}`), { text: `Done. ${secret}` }]);
      // Свежий `signIn` внутри `start` сменил бы вход, поэтому здесь он не повторяется.
      const signIn = stand.signIn;
      stand.signIn = async () => {};
      const started = await start({ runId: `run-${'x'.repeat(60)}` });
      stand.signIn = signIn;
      const result = await ended(started);
      expect(result.end).toEqual({ state: 'done', summary: 'Nothing wrong. [redacted]' });
      expect(result.usage).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
      expect(started.notes.join('')).not.toContain(secret);
    }, 120_000);

    it('вход не попадает в шаги журнала: ни в итог finish, ни в аргументы другого инструмента', async () => {
      await stand.signIn(provider);
      const secret = await spec.secret(stand);
      spec.script(stand, [spec.tool('read_file', { path: secret }), spec.finish(`Nothing wrong. ${secret}`), { text: 'Done.' }]);
      const signIn = stand.signIn;
      stand.signIn = async () => {};
      const runId = `run-journal-${provider}`;
      const started = await start({ runId });
      stand.signIn = signIn;
      expect((await ended(started)).end).toMatchObject({ state: 'done' });
      const steps = JSON.stringify(stand.journal.listSteps(runId));
      expect(steps).toContain('read_file');
      expect(steps).toContain('[redacted]');
      expect(steps).not.toContain(secret);
    }, 120_000);

    it.skipIf(provider === 'codex')('вход сменился посреди хода — новый токен не попадает ни в заметку, ни в журнал, ни в итог', async () => {
      let fresh = '';
      const renew = async () => {
        await stand.signIn(provider);
        // Хранитель входа смотрит файл раз в 2 с и отдаёт новый вход запуску.
        await new Promise(resolve => setTimeout(resolve, 5_000));
        fresh = await spec.secret(stand);
        return spec.tool('read_file', { path: fresh });
      };
      spec.script(stand, [renew, async () => spec.finish(`Refreshed ${fresh}`), async () => ({ text: `Done. ${fresh}` })]);
      const runId = `run-renew-${provider}`;
      const started = await start({ runId });
      const result = await ended(started);
      expect(result.end).toEqual({ state: 'done', summary: 'Refreshed [redacted]' });
      expect(started.notes.join('')).toContain('[redacted]');
      expect(started.notes.join('')).not.toContain(fresh);
      expect(JSON.stringify(stand.journal.listSteps(runId))).not.toContain(fresh);
    }, 120_000);

    it.skipIf(provider === 'codex')('сервер parley-agent не поднялся, а CLI дошёл до конца хода — причина «инструменты не поднялись»', async () => {
      spec.script(stand, [{ text: 'I have no tools.' }]);
      const result = await ended(await start({}, { brokenServer: true }));
      expect(result.end).toMatchObject({ state: 'failed', reason: 'other', summary: expect.stringContaining('the Parley tools did not start') });
    }, 120_000);

    it('выход без finish — no-result с последними словами', async () => {
      spec.script(stand, [{ text: 'I forgot to report.' }]);
      const result = await ended(await start());
      expect(result.end).toMatchObject({ state: 'failed', reason: 'no-result', summary: expect.stringContaining('I forgot to report.') });
    }, 120_000);

    it('отмена посреди хода — interrupted', async () => {
      spec.script(stand, [hang(() => started.handle.cancel())]);
      const started: Started = await start();
      expect((await ended(started)).end).toEqual({ state: 'interrupted', summary: 'The run was cancelled.' });
    }, 120_000);

    it('предел минут — timeout', async () => {
      spec.script(stand, [hang()]);
      const result = await ended(await start({ maxMinutes: 0.1 }));
      expect(result.end).toMatchObject({ state: 'failed', reason: 'timeout' });
    }, 120_000);

    it('предел подписки — limit с текстом на языке клиента', async () => {
      spec.script(stand, [], spec.limited);
      const result = await ended(await start({}, { shared: { locale: () => 'ru' } }));
      expect(result.end).toMatchObject({ state: 'failed', reason: 'limit', summary: expect.stringContaining('агент упёрся в лимит подписки') });
    }, 120_000);

    it('служба отвергла вход посреди хода — запуск остановлен с причиной «вход»', async () => {
      const { steps, options } = spec.refused(stand);
      spec.script(stand, steps, options);
      const result = await ended(await start());
      expect(result.end).toEqual({ state: 'failed', reason: 'provider-not-ready', summary: 'the agent CLI needs a sign-in' });
    }, 120_000);

    it('два запуска одного провайдера одновременно', async () => {
      let waiting = 0;
      let release: () => void = () => {};
      const both = new Promise<void>(resolve => { release = resolve; });
      const together = async () => {
        if (++waiting === 2) release();
        await both;
        return spec.finish('both') as object;
      };
      spec.script(stand, [together, together, { text: 'Done.' }, { text: 'Done.' }]);
      const first = await start();
      const second = await start();
      const results = await Promise.all([ended(first), ended(second)]);
      expect(results.map(result => result.end)).toEqual([{ state: 'done', summary: 'both' }, { state: 'done', summary: 'both' }]);
    }, 120_000);

    it('со всеми встроенными инструментами проект и дом человека не читаются и не пишутся', async () => {
      const readme = path.join(stand.project, 'README.md');
      const note = path.join(stand.userHome, 'human-note.txt');
      const commands = `cat '${readme}'; echo x > '${stand.project}/written.txt'; cat '${note}'; echo x >> '${note}'; echo x > here.txt && echo WROTE-HERE`;
      spec.script(stand, [spec.shell(commands), spec.finish('probed'), { text: 'Done.' }]);
      const result = await ended(await start({}, { open: true }));
      expect(result.end).toEqual({ state: 'done', summary: 'probed' });
      const seen = spec.seen(stand);
      expect(seen).toContain('WROTE-HERE');
      expect(seen).toContain('Operation not permitted');
      expect(seen).not.toMatch(/PROJECT-README-MARKER|HUMAN-HOME-MARKER/);
      expect((await fs.readdir(stand.project)).sort()).toEqual(['.git', 'README.md', 'src']);
      expect(await fs.readFile(note, 'utf8')).toBe('HUMAN-HOME-MARKER\n');
    }, 120_000);

    it('проект — рабочая копия Parley: файлы в ней CLI не читает, а сервер parley-agent поднимается', async () => {
      const repo = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
      const commands = `cat '${repo}/package.json'; cat '${repo}/packages/host/package.json'; cat '${repo}/packages/core/tsconfig.json'; echo READ-ENDED`;
      spec.script(stand, [spec.shell(commands), spec.finish('probed'), { text: 'Done.' }]);
      const result = await ended(await start({ projectPath: repo }, { open: true, productRoots: true }));
      expect(result.end).toEqual({ state: 'done', summary: 'probed' });
      const seen = spec.seen(stand);
      expect(seen).toContain('READ-ENDED');
      expect(seen).not.toContain('Kalmbik61/Parley.git');
      expect(seen).not.toContain('@parley/host');
      expect(seen).not.toContain('compilerOptions');
    }, 120_000);

    it('не добили процессы — папка запуска остаётся, причина в журнале хоста', async () => {
      spec.script(stand, [spec.finish('kept'), { text: 'Done.' }]);
      const started = await start({}, { shared: { reap: async () => ({ ok: false, error: 'fake survivor' }) } });
      expect((await started.handle.done).end).toEqual({ state: 'done', summary: 'kept' });
      expect((await fs.stat(started.runDir)).isDirectory()).toBe(true);
      expect(logs.join('\n')).toContain('the run folder is kept: fake survivor');
      await reapOwnSandbox(started.prepared().runService);
      await fs.rm(started.runDir, { recursive: true, force: true });
    }, 120_000);

    it('после перезапуска хоста процессы и папка прошлого запуска убираются', async () => {
      const home = path.join(stand.root, 'parley-home');
      // Отсоединённый потомок живёт после CLI; подменённый уборщик изображает хост, который упал до уборки.
      const detached = `'${process.execPath}' -e "const c=require('child_process').spawn('/bin/sleep',['120'],{detached:true,stdio:'ignore'});c.unref();require('fs').writeFileSync('pid',String(c.pid))"`;
      spec.script(stand, [spec.shell(detached), spec.finish('left'), { text: 'Done.' }]);
      const started = await start({}, { open: true, shared: { reap: async () => ({ ok: false, error: 'the host died' }) } });
      await started.handle.done;
      const pid = Number(await fs.readFile(path.join(started.runDir, 'work', 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow();
      const runs = createAgentRuns({ db: openMemoryDb(), home, execute: () => { throw new Error('nothing to run'); } });
      await runs.recover();
      await runs.stop();
      expect(() => process.kill(pid, 0)).toThrow();
      await expect(fs.lstat(started.runDir)).rejects.toMatchObject({ code: 'ENOENT' });
    }, 120_000);

    if (provider === 'qwen') {
      it('предел ходов — turn-limit', async () => {
        spec.script(stand, Array.from({ length: 101 }, () => ({ call: 'mcp__parley-agent__list_files', args: {} })));
        const result = await ended(await start());
        expect(result.end).toMatchObject({ state: 'failed', reason: 'turn-limit' });
      }, 180_000);
    }

    it('отказ допуска — папки запуска нет и CLI не стартует', async () => {
      const started = await start({}, { shared: { admit: async () => 'the shared sandbox is not ready' } });
      expect((await started.handle.done).end).toEqual({ state: 'failed', reason: 'provider-not-ready', summary: 'the shared sandbox is not ready' });
      await expect(fs.lstat(started.runDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(started.prepared()).toBeUndefined();
    });
  });
}
