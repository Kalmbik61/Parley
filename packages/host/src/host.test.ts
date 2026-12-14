import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { connect } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../test/helpers.js';
import { agentColor, agentFileText, agentsDir, closeWorkDb, createRunStepsStore, processStartedAt, readGlobalParleyMd, workDb } from '@parley/core';
import type { Params, SessionRef } from '@parley/protocol';
import * as activityService from './activity/activity-service.js';
import { createDispatchStore } from './board/dispatch-store.js';
import { HostAlreadyRunning, SocketPathTooLong, startHost } from './host.js';
import type { RunningHost } from './host.js';
import { OWN_SANDBOX_DEFAULT_GATE } from './own-sandbox/run.js';
import { hostPaths } from './paths.js';

const require = createRequire(import.meta.url);
const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
const mainScript = fileURLToPath(new URL('./main.ts', import.meta.url));
const endlessHistory = new URL('../test/endless-history.mjs', import.meta.url).href;

let hosts: RunningHost[] = [];
let homes: string[] = [];

async function tempTrackedHome(): Promise<string> {
  const home = await tempHome();
  homes.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(hosts.map((h) => h.context.shutdown('test-cleanup').catch(() => {})));
  hosts = [];
  await Promise.all(homes.map((home) => removeHome(home)));
  homes = [];
});

describe('startHost', () => {
  it('serves the run step cursor through the local RPC connection', async () => {
    const running = await startHost({ home: await tempTrackedHome() });
    hosts.push(running);
    const client = connectRaw(running.paths.socket);
    try {
      await waitConnected(client.socket);
      await hello(client, await readFile(running.paths.token, 'utf8'));
      const db = workDb();
      db.prepare(`INSERT INTO agent_runs
        (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at)
        VALUES ('cursor-run', 'reader', '', '/project', 'read', 'claude', 'manual', 'running', 10, ?)`).run(new Date().toISOString());
      const journal = createRunStepsStore(db);
      const cursor = journal.addNote('cursor-run', 'Reading');
      const seq = journal.beginTool('cursor-run', 'read_file', { path: 'file' });
      client.send({ id: 101, method: 'agents.runSteps', params: { runId: 'cursor-run', afterSeq: cursor } });
      let response = await client.next();
      while (response.id !== 101) response = await client.next();
      expect(response.result).toMatchObject({ steps: [{ seq, tool: 'read_file', ok: null, input: '{"path":"file"}' }] });
    } finally {
      client.close();
    }
  });

  /** База нового дома со всеми шагами схемы, испорченная до запуска хоста. */
  async function homeWithDb(sql: string): Promise<string> {
    const home = await tempTrackedHome();
    vi.stubEnv('PARLEY_HOME', home);
    try {
      workDb().exec(sql);
      closeWorkDb();
    } finally {
      vi.unstubAllEnvs();
    }
    return home;
  }

  async function runSteps(running: RunningHost, runId: string): Promise<unknown> {
    const client = connectRaw(running.paths.socket);
    try {
      await waitConnected(client.socket);
      await hello(client, await readFile(running.paths.token, 'utf8'));
      client.send({ id: 101, method: 'agents.runSteps', params: { runId } });
      let response = await client.next();
      while (response.id !== 101) response = await client.next();
      return response.result;
    } finally {
      client.close();
    }
  }

  it('creates the missing run step table in a database already at schema 22', async () => {
    const home = await homeWithDb('DROP TABLE agent_run_steps');
    const running = await startHost({ home });
    hosts.push(running);

    expect(workDb().prepare(`SELECT name FROM sqlite_master WHERE name = 'agent_run_steps'`).all()).toHaveLength(1);
    workDb().prepare(`INSERT INTO agent_runs
      (id, agent, agent_hash, project_path, task, provider, trigger, state, max_minutes, created_at)
      VALUES ('gap-run', 'reader', '', '/project', 'read', 'claude', 'manual', 'running', 10, ?)`).run(new Date().toISOString());
    createRunStepsStore(workDb()).addNote('gap-run', 'Reading');
    expect(await runSteps(running, 'gap-run')).toMatchObject({ steps: [{ output: 'Reading' }] });
  });

  it('starts without the run step journal when it cannot be opened', async () => {
    const home = await homeWithDb('DROP TABLE agent_run_steps; CREATE TABLE agent_run_steps (unrelated TEXT)');
    const running = await startHost({ home });
    hosts.push(running);

    expect(await runSteps(running, 'any-run')).toEqual({ steps: [] });
    expect(await readFile(running.paths.log, 'utf8')).toContain('Could not open the agent run step journal');
  });

  it('does not advertise Grok Chat or register its RPC methods', async () => {
    const home = await tempTrackedHome();
    hosts.push(await startHost({ home }));
    const paths = hostPaths(home);
    const client = connectRaw(paths.socket);
    try {
      await waitConnected(client.socket);
      const response = await hello(client, await readFile(paths.token, 'utf8'));
      expect(response.result).toMatchObject({
        features: expect.not.arrayContaining(['grok-chat']),
        methods: expect.not.arrayContaining(['grok.getState']),
      });
      expect((response.result as { features: string[] }).features.includes('grok-shared-terminal'))
        .toBe(process.platform !== 'win32');
    } finally {
      client.close();
    }
  });

  it('loads dispatch agent metadata at startup and refreshes it before broadcasting catalog changes', async () => {
    const home = await tempTrackedHome();
    const projectPath = await realpath(home);
    const dir = agentsDir(home);
    const file = path.join(dir, 'reviewer.md');
    const agent = { stem: 'reviewer', name: 'Reviewer', description: 'Reviews changes',
      instructions: 'Review the changes.', tools: [], mode: 'session', color: agentColor('reviewer') === 'teal' ? 'plum' : 'teal' } satisfies Omit<Params<'agents.save'>, 'replace'>;
    await mkdir(dir, { recursive: true });
    await writeFile(file, agentFileText(agent));
    await writeFile(path.join(dir, 'invalid.md'), 'not an agent document');

    const running = await startHost({ home });
    hosts.push(running);
    const store = createDispatchStore(workDb());
    const at = new Date().toISOString();
    const rows = ['parley:reviewer', 'parley:missing', 'parley:invalid', 'builtin:executor'].map((role, index) =>
      store.insert({
        cardProjectPath: projectPath, workProjectPath: projectPath, cardId: `b-00${index + 1}`, workId: 'w-0001',
        trigger: 'delegate', target: { kind: 'role', role }, provider: 'claude', model: null, worktree: false,
        prompt: '', state: 'done', reason: null, detail: '', startAt: at, attempts: 0, retries: 0, returnTo: null,
        returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: at,
      }));
    const client = connectRaw(running.paths.socket);
    try {
      await waitConnected(client.socket);
      await hello(client, await readFile(running.paths.token, 'utf8'));
      let id = 100;
      const rpc = async (method: string, params: object, waitForChange = false) => {
        const requestId = id++;
        client.send({ id: requestId, method, params });
        let response;
        let changed = false;
        while (response === undefined || (waitForChange && !changed)) {
          const message = await client.next();
          if (message.id === requestId) {
            expect(message.error).toBeUndefined();
            response = message;
          }
          if (message.event === 'agents.changed' && (message.data as { what: string }).what === 'agents') changed = true;
        }
        return response.result;
      };
      const list = async () => {
        const result = (await rpc('board.dispatch.list', { projectPath })) as Array<{ id: string; agent?: unknown }>;
        expect(result.map(({ id }) => id)).toEqual(expect.arrayContaining(rows.map(row => row.id)));
        return rows.map(row => result.find(({ id }) => id === row.id)!);
      };
      const initial = await list();
      const metadata = { stem: agent.stem, name: agent.name, mode: agent.mode, color: agent.color };
      expect(initial[0]!.agent).toEqual(metadata);
      expect(initial[1]!.agent).toBeNull();
      expect(initial[2]!.agent).toBeNull();
      expect(initial[3]).not.toHaveProperty('agent');

      expect(await rpc('agents.save', { ...agent, name: 'New reviewer', replace: true }, true)).toMatchObject({ status: 'saved' });
      expect((await list())[0]!.agent).toEqual({ ...metadata, name: 'New reviewer' });

      await rename(file, path.join(dir, 'missing.md'));
      expect((await list())[0]!.agent).toEqual({ ...metadata, name: 'New reviewer' });
      running.context.broadcast('agents.changed', { what: 'agents' });
      let event = await client.next();
      while (event.event !== 'agents.changed' || (event.data as { what: string }).what !== 'agents') event = await client.next();
      const renamed = await list();
      expect(renamed[0]!.agent).toBeNull();
      expect(renamed[1]!.agent).toEqual({ ...metadata, stem: 'missing', name: 'New reviewer' });
    } finally {
      client.close();
    }
  });

  it('refuses early Qwen sign-in only for the exact starting Session timer before the work snapshot arrives', async () => {
    const activityFactory = vi.spyOn(activityService, 'createActivityService');
    try {
      const home = await tempTrackedHome();
      const running = await startHost({ home });
      hosts.push(running);
      const activity = activityFactory.mock.results[0]!.value as activityService.ActivityService;
      const store = createDispatchStore(workDb());
      const ref = { projectPath: await realpath(home), workId: 'w-0001', sessionId: 's-01' };
      const at = new Date().toISOString();
      const insert = (sessionId: string, trigger: 'schedule' | 'run', copyPath: string | null) => store.insert({
        cardProjectPath: ref.projectPath, workProjectPath: ref.projectPath, cardId: `b-${sessionId}`,
        workId: ref.workId, runRef: `${ref.workId}/${sessionId}`, trigger, copyPath,
        target: { kind: 'role', role: 'parley:reviewer' }, provider: 'qwen', model: null, worktree: false,
        prompt: '', state: 'starting', reason: null, detail: '', startAt: at, attempts: 1, retries: 0,
        returnTo: null, returnTries: 0, seenResult: null, seenSummaryHash: null, label: null,
        lastSeenAt: null, ackAt: null, doneAt: null,
      });
      const scheduled = insert(ref.sessionId, 'schedule', null);
      const manual = insert('s-02', 'run', null);
      const own = insert('s-03', 'schedule', path.join(home, 'own-copy'));
      const signIn = (candidate: SessionRef) => {
        activity.processStarted(candidate);
        activity.qwenStatus(candidate, { state: 'blocked', kind: 'auth', msg: 'Authentication required' });
        return activity.qwenBlocked(candidate);
      };

      for (const candidate of [
        { ...ref, projectPath: path.join(home, 'other-project') },
        { ...ref, workId: 'w-0002' },
        { ...ref, sessionId: 's-02' },
        { ...ref, sessionId: 's-03' },
      ]) expect(signIn(candidate)).toBe(true);
      expect(store.get(manual.id)?.state).toBe('starting');
      expect(store.get(own.id)?.state).toBe('starting');
      expect(store.get(scheduled.id)?.state).toBe('starting');

      expect(signIn(ref)).toBe(false);
      expect(store.get(scheduled.id)).toMatchObject({ state: 'returning', reason: 'asked-question' });
    } finally {
      activityFactory.mockRestore();
    }
  });

  it('creates a private global PARLEY.md template on the first launch', async () => {
    const home = path.join(await tempTrackedHome(), 'parley');
    const running = await startHost({ home });
    hosts.push(running);

    const rulesPath = path.join(home, 'PARLEY.md');
    expect(await readFile(rulesPath, 'utf8')).toMatch(/^# PARLEY\.md\n\n<!--/);
    expect((await stat(rulesPath)).mode & 0o077).toBe(0);
    expect((await readGlobalParleyMd(home)).text).toBe('');
  });

  it('preserves edits to global PARLEY.md across host restarts', async () => {
    const home = await tempTrackedHome();
    const first = await startHost({ home });
    hosts.push(first);
    const rulesPath = path.join(home, 'PARLEY.md');
    const rules = '# My rules\n\nUse the surrounding language.\n';
    await writeFile(rulesPath, rules);
    await first.context.shutdown('test');
    await first.closed;

    hosts.push(await startHost({ home }));
    expect(await readFile(rulesPath, 'utf8')).toBe(rules);
    expect((await readGlobalParleyMd(home)).text).toContain('Use the surrounding language.');
  });

  it('создаёт каталог 0700, сокет 0600, токен 0600, pid с process.pid', async () => {
    const home = await tempTrackedHome();
    const running = await startHost({ home });
    hosts.push(running);
    const paths = hostPaths(home);

    const dirStat = await stat(paths.dir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const sockStat = await stat(paths.socket);
    expect(sockStat.mode & 0o777).toBe(0o600);
    const tokenStat = await stat(paths.token);
    expect(tokenStat.mode & 0o777).toBe(0o600);
    const pid = await readFile(paths.pid, 'utf8');
    expect(lockPid(pid)).toBe(process.pid);
  });

  it('дом уходит в окружение под обоими именами (R3), а на остановке окружение возвращается прежним', async () => {
    const before = { parley: process.env.PARLEY_HOME, harnas: process.env.HARNAS_HOME };
    delete process.env.PARLEY_HOME;
    process.env.HARNAS_HOME = '/прежний/дом';
    try {
      const home = await tempTrackedHome();
      const running = await startHost({ home });
      hosts.push(running);

      // Агенты и скрипты, которых хост запускает, наследуют его окружение: новые читают PARLEY_HOME, старые — HARNAS_HOME.
      expect(process.env.PARLEY_HOME).toBe(home);
      expect(process.env.HARNAS_HOME).toBe(home);

      await running.context.shutdown('test');
      await running.closed;
      expect(process.env.PARLEY_HOME).toBeUndefined();
      expect(process.env.HARNAS_HOME).toBe('/прежний/дом');
    } finally {
      for (const [name, value] of [
        ['PARLEY_HOME', before.parley],
        ['HARNAS_HOME', before.harnas],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('отказ второго хоста (HostAlreadyRunning) оставляет окружение первого нетронутым', async () => {
    const home = await tempTrackedHome();
    const running = await startHost({ home });
    hosts.push(running);

    await expect(startHost({ home })).rejects.toBeInstanceOf(HostAlreadyRunning);

    expect(process.env.PARLEY_HOME).toBe(home);
    expect(process.env.HARNAS_HOME).toBe(home);
  });

  // Строка статуса окна — `Host <версия из hello>`: без явной версии хост называет ту, что в его package.json.
  it('hello без заданной версии отдаёт version из package.json хоста; заданная — как есть', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    const versions: string[] = [];
    for (const options of [{}, { version: '9.8.7' }]) {
      const home = await tempTrackedHome();
      const running = await startHost({ home, ...options });
      hosts.push(running);
      const paths = hostPaths(home);
      const client = connectRaw(paths.socket);
      await waitConnected(client.socket);
      const response = await hello(client, await readFile(paths.token, 'utf8'));
      client.close();
      versions.push((response.result as { hostVersion: string }).hostVersion);
    }

    expect(versions).toEqual([pkg.version, '9.8.7']);
  });

  it('второй startHost с тем же домом — HostAlreadyRunning, первый продолжает отвечать', async () => {
    const home = await tempTrackedHome();
    const running = await startHost({ home });
    hosts.push(running);

    const refused = await startHost({ home }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(HostAlreadyRunning);
    expect((refused as Error).message).toBe('a host is already running for this Parley home');

    const paths = hostPaths(home);
    const token = await readFile(paths.token, 'utf8');
    const client = connectRaw(paths.socket);
    await waitConnected(client.socket);
    const response = await hello(client, token);
    expect(response.result).toMatchObject({ protocol: 1 });
    client.close();
  });

  it('остатки упавшего хоста: файл сокета без слушателя — новый хост стартует и отвечает', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    // Как после SIGKILL: файлы остались, слушателя за ними уже нет.
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.socket, '');
    await writeFile(paths.pid, '999999');

    const running = await startHost({ home });
    hosts.push(running);

    const token = await readFile(paths.token, 'utf8');
    const client = connectRaw(paths.socket);
    await waitConnected(client.socket);
    const response = await hello(client, token);
    expect(response.result).toMatchObject({ protocol: 1 });
    client.close();
  });

  it('два одновременных старта в одном доме — работает ровно один, второй HostAlreadyRunning, файлы первого нетронуты (lane-r4, п. 2)', async () => {
    const home = await tempTrackedHome();
    const results = await Promise.allSettled([startHost({ home }), startHost({ home })]);
    const started = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const refused = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    hosts.push(...started);
    expect(started).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(HostAlreadyRunning);

    const paths = hostPaths(home);
    const token = await readFile(paths.token, 'utf8');
    const client = connectRaw(paths.socket);
    await waitConnected(client.socket);
    const response = await hello(client, token);
    expect(response.result).toMatchObject({ protocol: 1 });
    client.close();
    expect(lockPid(await readFile(paths.pid, 'utf8'))).toBe(process.pid);
  });

  it('замок живого pid без сокета (медленный старт первого) — HostAlreadyRunning, ничего не удалено (lane-r4, п. 2)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    // Первый хост взял замок и ещё не дошёл до listen: сокета нет, токен уже лежит.
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid, String(process.ppid));
    await writeFile(paths.token, 'first-token');

    await expect(startHost({ home })).rejects.toBeInstanceOf(HostAlreadyRunning);

    expect(await readFile(paths.pid, 'utf8')).toBe(String(process.ppid));
    expect(await readFile(paths.token, 'utf8')).toBe('first-token');
  });

  it('осколок замка мёртвого pid — старт проходит, в замке свой pid (lane-r4, п. 2)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid, '999999');

    const running = await startHost({ home });
    hosts.push(running);
    expect(lockPid(await readFile(paths.pid, 'utf8'))).toBe(process.pid);
  });

  it('замок, записанный до перезагрузки системы, — осколок, даже если pid снова занят (lane-r4, п. 2)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid, String(process.ppid));
    const beforeBoot = new Date(Date.now() - (uptime() + 3600) * 1000);
    await utimes(paths.pid, beforeBoot, beforeBoot);

    const running = await startHost({ home });
    hosts.push(running);
    expect(lockPid(await readFile(paths.pid, 'utf8'))).toBe(process.pid);
  });

  it('замок живого pid с другим временем старта — осколок (pid занял чужой процесс), старт проходит (lane-r5, п. 3)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    // Хост упал по SIGKILL, его pid до следующего старта достался другому процессу (здесь — живой
    // родитель тестов): pid жив, но время старта не то, что записал хост.
    await writeFile(paths.pid, `${process.ppid}\n2000-01-01T00:00:00.000Z\n`);

    const running = await startHost({ home });
    hosts.push(running);
    expect(lockPid(await readFile(paths.pid, 'utf8'))).toBe(process.pid);
  });

  it('замок живого pid со своим временем старта — HostAlreadyRunning, замок не тронут (lane-r5, п. 3)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    const started = await processStartedAt(process.ppid);
    const lock = `${process.ppid}\n${started ?? ''}\n`;
    await writeFile(paths.pid, lock);

    await expect(startHost({ home })).rejects.toBeInstanceOf(HostAlreadyRunning);
    expect(await readFile(paths.pid, 'utf8')).toBe(lock);
  });

  it('замок хранит pid и время старта процесса хоста (lane-r5, п. 3)', async () => {
    const home = await tempTrackedHome();
    const running = await startHost({ home });
    hosts.push(running);
    const [pid, startedAt] = (await readFile(hostPaths(home).pid, 'utf8')).split('\n');
    expect(pid).toBe(String(process.pid));
    expect(startedAt).toBe((await processStartedAt(process.pid)) ?? '');
  });

  it('остановка снимает замок; чужой замок не трогает (lane-r4, п. 2)', async () => {
    const home = await tempTrackedHome();
    const paths = hostPaths(home);
    const running = await startHost({ home });
    await running.context.shutdown('test');
    expect(existsSync(paths.pid)).toBe(false);

    const second = await startHost({ home });
    // Замок подменён (так не бывает у живого хоста, но остановка не должна удалять чужой pid).
    await writeFile(paths.pid, String(process.ppid));
    await second.context.shutdown('test');
    expect(await readFile(paths.pid, 'utf8')).toBe(String(process.ppid));
  });

  it('путь сокета длиннее 103 байт — SocketPathTooLong, каталог не создан', async () => {
    const longHome = `/tmp/hh-${'x'.repeat(150)}`;
    const refused = await startHost({ home: longHome }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(SocketPathTooLong);
    expect((refused as Error).message).toMatch(/^socket path is longer than 103 bytes: /);
    expect(existsSync(longHome)).toBe(false);
  });
});

describe('сроки остановки хоста', () => {
  async function bootWith(options: { shutdownHookMs?: number; shutdownTotalMs?: number }): Promise<RunningHost> {
    const home = await tempTrackedHome();
    const running = await startHost({ home, ...options });
    hosts.push(running);
    return running;
  }

  it('хук, что не завершается, не держит остановку дольше своего срока', async () => {
    const running = await bootWith({ shutdownHookMs: 50 });
    running.context.onShutdown(() => new Promise<void>(() => {}));

    await running.context.shutdown('t');
    await running.closed;

    expect(existsSync(running.paths.socket)).toBe(false);
    expect(existsSync(running.paths.token)).toBe(false);
    expect(existsSync(running.paths.pid)).toBe(false);
    expect(await readFile(running.paths.log, 'utf8')).toContain('shutdown hook timed out');
  });

  it('общий срок обрывает остановку с несколькими зависшими хуками', async () => {
    const running = await bootWith({ shutdownHookMs: 100, shutdownTotalMs: 250 });
    for (let i = 0; i < 5; i += 1) running.context.onShutdown(() => new Promise<void>(() => {}));

    await running.context.shutdown('t');
    await running.closed;

    expect(await readFile(running.paths.log, 'utf8')).toContain('shutdown deadline exceeded');
    expect(existsSync(running.paths.pid)).toBe(false);
    expect(existsSync(running.paths.socket)).toBe(false);
    const outcome = await new Promise<string>((resolve) => {
      const probe = connect({ path: running.paths.socket });
      probe.once('connect', () => {
        probe.destroy();
        resolve('connect');
      });
      probe.once('error', () => resolve('error'));
    });
    expect(outcome).toBe('error');
  });

  it('зависший хук, что бросает после остановки, не оставляет необработанных отказов', async () => {
    const running = await bootWith({ shutdownHookMs: 100, shutdownTotalMs: 250 });
    // Отказывающий хук первым: хуки идут по очереди, и общий срок оборвёт остановку раньше, чем дойдёт до него, если он позади зависших.
    running.context.onShutdown(
      () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('поздний отказ')), 400)),
    );
    for (let i = 0; i < 5; i += 1) running.context.onShutdown(() => new Promise<void>(() => {}));
    const rejections: unknown[] = [];
    const spy = (reason: unknown): void => void rejections.push(reason);
    process.on('unhandledRejection', spy);
    try {
      await running.context.shutdown('t');
      await running.closed;
      await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      process.off('unhandledRejection', spy);
    }
    expect(rejections).toEqual([]);
  });

  it('клиент, не закрывающий свою сторону, не держит server.close', async () => {
    const running = await bootWith({});
    const token = await readFile(running.paths.token, 'utf8');
    const socket = connect({ path: running.paths.socket, allowHalfOpen: true });
    await waitConnected(socket);
    const client = { socket, send: (m: unknown) => void socket.write(`${JSON.stringify(m)}\n`) };
    const response = await hello(
      { ...client, next: () => new Promise((resolve) => socket.once('data', (d: Buffer) => resolve(JSON.parse(d.toString('utf8').split('\n')[0] ?? '{}')))), close: () => socket.end() },
      token,
    );
    expect(response.error).toBeUndefined();

    // Хост закрывает свою сторону уже во время остановки, за секунду до `closed`: слушатели ставим до неё.
    socket.resume();
    const released = new Promise<string>((resolve) => {
      for (const event of ['end', 'close', 'error']) socket.once(event, () => resolve(event));
    });

    await running.context.shutdown('t');
    await running.closed;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        released,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('хост не отпустил соединение вовремя')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    socket.destroy();
    expect(await released).toMatch(/end|close|error/);
  });
});

describe('простой хоста', () => {
  it(
    'без клиентов хост уходит через idleMs',
    async () => {
      const home = await tempTrackedHome();
      const running = await startHost({ home, idleMs: 200 });
      hosts.push(running);

      const reason = await running.closed;
      expect(reason).toBe('idle');
      expect(existsSync(hostPaths(home).socket)).toBe(false);
    },
    5000,
  );

  it(
    'с подключённым клиентом хост живёт дольше idleMs',
    async () => {
      const home = await tempTrackedHome();
      const running = await startHost({ home, idleMs: 200 });
      hosts.push(running);
      const paths = hostPaths(home);
      const token = await readFile(paths.token, 'utf8');

      const client = connectRaw(paths.socket);
      await waitConnected(client.socket);
      await hello(client, token);

      let closed = false;
      void running.closed.then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(closed).toBe(false);
      client.close();
    },
    5000,
  );
});

describe('процесс main.ts', () => {
  it(
    'tsx main.ts поднимает хост; SIGTERM убирает файлы; второй запуск при живом первом — код 3',
    async () => {
      const home = await tempTrackedHome();
      const paths = hostPaths(home);

      const first = spawn(process.execPath, ['--import', tsxLoader, mainScript], {
        env: { ...process.env, PARLEY_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      try {
        await waitForFile(paths.pid, 10_000);

        const second = spawn(process.execPath, ['--import', tsxLoader, mainScript], {
          env: { ...process.env, PARLEY_HOME: home },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const [secondExit] = (await once(second, 'exit')) as [number | null];
        expect(secondExit).toBe(3);

        first.kill('SIGTERM');
        const [firstExit] = (await once(first, 'exit')) as [number | null];
        expect(firstExit).toBe(0);

        expect(existsSync(paths.socket)).toBe(false);
        expect(existsSync(paths.token)).toBe(false);
        expect(existsSync(paths.pid)).toBe(false);
      } finally {
        if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
      }
    },
    20_000,
  );

  it(
    'host.shutdown завершает процесс, даже пока индекс логов ещё читает историю (2026-10-06)',
    async () => {
      // У человека история — гигабайты, и индекс логов дочитывал её минутами уже после
      // «хост остановлен»: процесс не выходил. Здесь история бесконечна
      // (`test/endless-history.mjs`) — без отмены чтения процесс не вышел бы никогда.
      const home = await tempTrackedHome();
      const paths = hostPaths(home);
      const claudeRoot = path.join(home, 'claude-projects');
      const codexRoot = path.join(home, 'codex-sessions');
      await mkdir(path.join(claudeRoot, '-proj'), { recursive: true });
      await mkdir(codexRoot, { recursive: true });
      await writeFile(path.join(claudeRoot, '-proj', 's-01.jsonl'), '');

      const args = ['--import', tsxLoader, '--import', endlessHistory, mainScript];
      const child = spawn(process.execPath, args, {
        env: {
          ...process.env,
          PARLEY_HOME: home,
          PARLEY_CLAUDE_PROJECTS_DIR: claudeRoot,
          PARLEY_CODEX_SESSIONS_DIR: codexRoot,
          PARLEY_TEST_ENDLESS_HISTORY: claudeRoot,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        // Старт дошёл до конца — индекс логов уже запущен и читает историю.
        await waitFor(
          async () =>
            (await readFile(paths.log, 'utf8').catch(() => '')).includes('"msg":"хост запущен"'),
          10_000,
        );
        const token = await readFile(paths.token, 'utf8');
        const client = connectRaw(paths.socket);
        await waitConnected(client.socket);
        await hello(client, token);
        client.send({ id: 900, method: 'host.shutdown', params: {} });
        let response = await client.next();
        while (response.id !== 900) response = await client.next();
        expect(response.result).toEqual({ ok: true });

        const exit = await Promise.race([
          once(child, 'exit').then(([code]) => code as number | null),
          new Promise<string>((resolve) => setTimeout(() => resolve('процесс не вышел'), 5000)),
        ]);
        expect(exit).toBe(0);
        const log = await readFile(paths.log, 'utf8');
        expect(log).toContain('"msg":"хост остановлен"');
        // Чтение, прерванное остановкой, — не сбой индекса.
        expect(log).not.toContain('индекс логов провайдера не построился');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    30_000,
  );
});

describe('битый works-index.json на старте (lane-r5, п. 1)', () => {
  it(
    'методы снимка отвечают ошибкой с причиной works-unreadable, а не висят; SIGTERM гасит процесс чисто',
    async () => {
      const home = await tempTrackedHome();
      const paths = hostPaths(home);
      await writeFile(path.join(home, 'works-index.json'), '{ битый');

      const child = spawn(process.execPath, ['--import', tsxLoader, mainScript], {
        env: { ...process.env, PARLEY_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        await waitForFile(paths.socket, 10_000);
        const token = await readFile(paths.token, 'utf8');
        const client = connectRaw(paths.socket);
        await waitConnected(client.socket);
        await hello(client, token);
        client.send({ id: 1, method: 'works.list', params: {} });
        // Ответ ищется по id: до него могут прийти события. Висящий метод — отказ по сроку.
        const response = await Promise.race([
          (async () => {
            let message = await client.next();
            while (message.id !== 1) message = await client.next();
            return message;
          })(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('works.list не ответил')), 5000)),
        ]);
        expect(response.error).toMatchObject({ code: 'internal', data: { reason: 'works-unreadable' } });
        client.close();

        // Ответ с отказом уходит раньше, чем хост ставит обработчик SIGTERM (шаг 8): сигнал ждёт
        // строки «хост запущен» в журнале — старт дошёл до конца и после отказа первого чтения.
        await waitFor(async () => (await readFile(paths.log, 'utf8').catch(() => '')).includes('"msg":"хост запущен"'), 10_000);
        child.kill('SIGTERM');
        const [code] = (await once(child, 'exit')) as [number | null];
        expect(code).toBe(0);
        expect(existsSync(paths.socket)).toBe(false);
        expect(existsSync(paths.pid)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    20_000,
  );
});

describe('два процесса main.ts разом (lane-r4, п. 2)', () => {
  it(
    'одновременный запуск — один выходит с кодом 3, другой отвечает на hello',
    async () => {
      const home = await tempTrackedHome();
      const paths = hostPaths(home);
      const start = () =>
        spawn(process.execPath, ['--import', tsxLoader, mainScript], {
          env: { ...process.env, PARLEY_HOME: home },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      const children = [start(), start()];
      try {
        const loser = await Promise.race(
          children.map(async (child) => {
            const [code] = (await once(child, 'exit')) as [number | null];
            return { child, code };
          }),
        );
        expect(loser.code).toBe(3);
        const survivor = children.find((child) => child !== loser.child);
        expect(survivor?.exitCode).toBeNull();

        await waitForFile(paths.socket, 10_000);
        const token = await readFile(paths.token, 'utf8');
        const client = connectRaw(paths.socket);
        await waitConnected(client.socket);
        const response = await hello(client, token);
        expect(response.result).toMatchObject({ protocol: 1 });
        client.close();
        expect(lockPid(await readFile(paths.pid, 'utf8'))).toBe(survivor?.pid);
      } finally {
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
      }
    },
    20_000,
  );
});

/** pid держателя замка — первая строка `host.pid` (вторая — время старта процесса, lane-r5). */
function lockPid(text: string): number {
  return Number(text.split('\n')[0]);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('условие не наступило вовремя');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - start > timeoutMs) throw new Error(`файл не появился вовремя: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('startHost: проверка песочницы own на новой версии macOS (12.2)', () => {
  it('идёт в фоне один раз на версию; на той же версии второй старт раннер не зовёт', async () => {
    const home = await tempTrackedHome();
    const file = path.join(home, 'own-sandbox-check.json');
    const run = vi.fn(async () => ({ rows: [], pass: true, failed: [], ms: 1 }));
    const ownSandboxCheck = { file, macos: async () => '27.2.1 (26B131)', run };
    const first = await startHost({ home, ownSandboxCheck });
    hosts.push(first);
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
    await first.context.shutdown('test');
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ macos: '27.2.1 (26B131)', state: 'ok' });

    const second = await startHost({ home, ownSandboxCheck });
    hosts.push(second);
    await second.context.shutdown('test');
    expect(run).toHaveBeenCalledTimes(1);
  });

  // Допуск общей песочницы вне macOS кончается на платформе.
  it.skipIf(process.platform !== 'darwin')('пока проверка идёт, own у Codex закрыт со словами «ещё проверяет»; кончилась — событие providers.changed и новый ответ (12.10)', async () => {
    const home = await tempTrackedHome();
    const previous = process.env['PARLEY_CODEX_BIN'];
    process.env['PARLEY_CODEX_BIN'] = process.execPath;
    try {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const host = await startHost({
        home, probeVersion: async command => (command === 'codex' ? '0.177.1' : null),
        ownSandbox: { gate: { ...OWN_SANDBOX_DEFAULT_GATE, reaperReady: async () => true } },
        ownSandboxCheck: { run: async () => { await gate; return { rows: [], pass: true, failed: [], ms: 1 }; } },
      });
      hosts.push(host);
      const client = connectRaw(host.paths.socket);
      await waitConnected(client.socket);
      await hello(client, (await readFile(host.paths.token, 'utf8')).trim());
      let id = 100;
      const own = async (): Promise<unknown> => {
        const mine = ++id;
        client.send({ id: mine, method: 'providers.list', params: {} });
        for (;;) {
          const message = await client.next();
          if (message.id === mine) return (message.result as { providers: Array<{ id: string; agentModes?: { own: unknown } }> }).providers.find(row => row.id === 'codex')?.agentModes?.own;
        }
      };
      expect(await own()).toEqual({ ok: false, reason: expect.stringContaining('still checking its sandbox') });
      finish();
      for (;;) if ((await client.next()).event === 'providers.changed') break;
      await expect.poll(own).toEqual({ ok: true });
      client.close();
    } finally {
      if (previous === undefined) delete process.env['PARLEY_CODEX_BIN']; else process.env['PARLEY_CODEX_BIN'] = previous;
    }
  });
});
