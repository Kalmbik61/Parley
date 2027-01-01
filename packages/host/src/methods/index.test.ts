import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildRoleCatalog } from '@parley/core';
import { WORKS_SYNC_FEATURE } from '@parley/protocol';
import type { RequestInfo } from '../context.js';
import type { AssistantService } from '../assistant/assistant-service.js';
import type { ConsentsService } from '../consents/consents-service.js';
import type { FeedService } from '../feed/feed-service.js';
import { WorksSyncHost, resolvePreparedWorksSyncReply } from '../works/works-sync.js';
import { createHostHandlers, WORKS_GATED_METHODS, WORKS_GATED_NOTIFICATIONS } from './index.js';
import type { MethodDeps } from './index.js';

/**
 * Методы, которым нужен снимок работ хоста, ждут его первого чтения (раунд lane-r4, п. 4):
 * пока `worksReady` не разрешён, ни один из них не доходит до сервисов.
 */
function fakeDeps(worksReady: Promise<void>): { deps: MethodDeps; touched: () => number } {
  let calls = 0;
  // Любой метод любого сервиса — счётчик вызова и пустой ответ.
  const service = (): unknown =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'then' || key === 'sync') return undefined;
          return () => {
            calls += 1;
            return key === 'on' ? () => {} : undefined;
          };
        },
      },
    );
  const deps = {
    works: service(),
    activity: service(),
    pty: service(),
    sessions: service(),
    wake: { ...(service() as object), enterDelayMs: 0 },
    worktrees: service(),
    planEffects: service(),
    worksReady,
  } as unknown as MethodDeps;
  return { deps, touched: () => calls };
}

it('registers the window-only decisions list and room history actions', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const handlers = createHostHandlers(deps);
  for (const name of ['decisions.list', 'rooms.history.get', 'rooms.history.share', 'rooms.history.unshare'] as const)
    expect(handlers.methods[name]).toBeTypeOf('function');
});

it('registers the optional worktrees.version and changes.version', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const handlers = createHostHandlers(deps);
  for (const name of ['worktrees.version', 'changes.version'] as const) expect(handlers.methods[name]).toBeTypeOf('function');
});

it('registers opt-in works.sync behind readiness and releases its client on disconnect', async () => {
  let ready!: () => void;
  const { deps } = fakeDeps(new Promise<void>(resolve => { ready = resolve; }));
  expect(createHostHandlers(deps).methods['works.sync']).toBeUndefined();
  expect(createHostHandlers(deps).methods['works.mailState']).toBeUndefined();
  const sync = new WorksSyncHost();
  const pull = vi.spyOn(sync, 'pull');
  const drop = vi.spyOn(sync, 'dropClient');
  const handlers = createHostHandlers({ ...deps, works: { ...deps.works, sync } });
  expect(handlers.methods['works.mailState']).toBeTypeOf('function');
  const client = { id: 'fixture', features: new Set([WORKS_SYNC_FEATURE]), writableLength: () => 0 } as RequestInfo['client'];
  let settled = false;
  try {
    const pending = handlers.methods['works.sync']!({ base: 0 } as never, { client } as RequestInfo).then(value => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(pull).not.toHaveBeenCalled();
    ready();
    const token = await pending;
    expect(pull).not.toHaveBeenCalled();
    expect((await resolvePreparedWorksSyncReply(token, 42))?.result.kind).toBe('page');
    expect(pull).toHaveBeenCalledWith(client, { base: 0 }, 42);
    handlers.dropClient(client);
    expect(drop).toHaveBeenCalledWith(client.id);
  } finally { sync.stop(); }
});

it('capacity.get регистрируется, только если лента ёмкости передана', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const capacityFeed = { snapshot: vi.fn() };
  expect(createHostHandlers({ ...deps, capacityFeed }).methods['capacity.get']).toBeTypeOf('function');
  expect(createHostHandlers(deps).methods['capacity.get']).toBeUndefined();
});

it('capacity.get до worksReady не трогает ленту; после — отдаёт её снимок', async () => {
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const { deps } = fakeDeps(ready);
  const snapshot = vi.fn(async () => ({ machine: { live: 1, limit: null, queued: 0, pressure: 'normal', swapGb: null, sleepMinutes: null }, queue: [] }));
  const handlers = createHostHandlers({ ...deps, capacityFeed: { snapshot } as unknown as MethodDeps['capacityFeed'] });
  const pending = handlers.methods['capacity.get']!({} as never, {} as RequestInfo);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(snapshot).not.toHaveBeenCalled();
  markReady();
  await expect(pending).resolves.toMatchObject({ machine: { live: 1 } });
});

it('assistant.* регистрируются, только если сервис помощника передан', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const assistant = {} as unknown as AssistantService;
  expect(createHostHandlers({ ...deps, assistant }).methods['assistant.ask']).toBeTypeOf('function');
  expect(createHostHandlers(deps).methods['assistant.ask']).toBeUndefined();
});

it('roles.list and recipes.list take the role catalog from deps.roleCatalog: the same cache the agents tools use', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'parley-methods-roles-'));
  try {
    const { deps } = fakeDeps(Promise.resolve());
    const roleCatalog = vi.fn(async () => buildRoleCatalog());
    const { methods } = createHostHandlers({ ...deps, roleCatalog });
    await methods['roles.list']!({ projectPath: project } as never, {} as RequestInfo);
    await methods['recipes.list']!({ projectPath: project } as never, {} as RequestInfo);
    expect(roleCatalog).toHaveBeenCalledTimes(2);
    expect(roleCatalog).toHaveBeenNthCalledWith(1, project, { codex: true });
    expect(roleCatalog).toHaveBeenNthCalledWith(2, project, { codex: true });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it('providers.deleteCustom спрашивает живые PTY хоста: папку провайдера с живой сессией не удаляют (спека подписок 10)', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'parley-methods-'));
  const previous = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try {
    const record = {
      kind: 'endpoint', id: 'custom-kimi', label: 'Kimi', preset: null, baseUrl: 'https://api.example.com/anthropic', auth: 'bearer',
      models: { opus: 'm', sonnet: 'm', haiku: 'm', subagent: 'm' }, contextWindow: null, linkClaude: false,
    };
    await writeFile(path.join(home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [record] }));
    await mkdir(path.join(home, 'providers', 'custom-kimi'), { recursive: true });
    let provider: string | null = 'custom-kimi';
    const pty = { on: () => () => {}, list: () => [{ provider: 'custom-claude-2' }, { provider }] };
    const { deps } = fakeDeps(Promise.resolve());
    const remove = createHostHandlers({ ...deps, pty } as unknown as MethodDeps).methods['providers.deleteCustom'] as unknown as (
      params: { id: string; removeFolder: boolean },
      request: unknown,
    ) => Promise<unknown>;
    const request = { host: { broadcast: () => {} } };

    await expect(remove({ id: 'custom-kimi', removeFolder: true }, request)).rejects.toMatchObject({ code: 'conflict' });
    // Сессия закончилась (или идёт у другого провайдера): папка удаляется.
    provider = null;
    await expect(remove({ id: 'custom-kimi', removeFolder: true }, request)).resolves.toEqual({ ok: true });
  } finally {
    if (previous === undefined) delete process.env['PARLEY_HOME'];
    else process.env['PARLEY_HOME'] = previous;
    await rm(home, { recursive: true, force: true });
  }
});

it('registers the window-only project memory and history search methods', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const handlers = createHostHandlers(deps);
  for (const name of ['memory.get', 'memory.add', 'memory.update', 'memory.accept', 'memory.dismiss', 'memory.undo', 'history.search'] as const)
    expect(handlers.methods[name]).toBeTypeOf('function');
});

it('registers sessions.rename, which reads and writes the map on disk and does not wait for the works snapshot', () => {
  const { deps } = fakeDeps(Promise.resolve());
  expect(createHostHandlers(deps).methods['sessions.rename']).toBeTypeOf('function');
  expect(WORKS_GATED_METHODS as readonly string[]).not.toContain('sessions.rename');
});

it('registers rooms.archive and rooms.reopen, which read the live processes and the map on disk and do not wait for the works snapshot', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const { methods } = createHostHandlers(deps);
  for (const name of ['rooms.archive', 'rooms.reopen'] as const) {
    expect(methods[name]).toBeTypeOf('function');
    expect(WORKS_GATED_METHODS as readonly string[]).not.toContain(name);
  }
});

it('методы диагностики есть только при health и profiler', () => {
  const names = ['host.diagnostics', 'host.profile.start', 'host.profile.status'] as const;
  const { deps } = fakeDeps(Promise.resolve());
  const without = createHostHandlers(deps).methods;
  for (const name of names) expect(without).not.toHaveProperty(name);

  const withBoth = createHostHandlers({
    ...deps,
    health: { sample: () => ({}) },
    profiler: { status: () => ({ state: 'idle' }), files: async () => [], start: () => ({ state: 'idle' }), stop: async () => {} },
  } as never).methods;
  for (const name of names) expect(withBoth[name]).toBeTypeOf('function');
});

it('consents.* и trust.* регистрируются, только если сервис согласий передан, и снимка работ не ждут', () => {
  const names = ['consents.list', 'consents.decide', 'trust.list', 'trust.check', 'trust.grant', 'trust.revoke'] as const;
  const { deps } = fakeDeps(Promise.resolve());
  for (const name of names) expect(createHostHandlers(deps).methods).not.toHaveProperty(name);

  const { methods } = createHostHandlers({ ...deps, consents: {} as unknown as ConsentsService });
  for (const name of names) {
    expect(methods[name]).toBeTypeOf('function');
    expect(WORKS_GATED_METHODS as readonly string[]).not.toContain(name);
  }
});

it('registers both explicit native skill sharing actions', () => {
  const { deps } = fakeDeps(Promise.resolve());
  const handlers = createHostHandlers(deps);
  expect(handlers.methods['capabilities.skills.share']).toBeTypeOf('function');
  expect(handlers.methods['capabilities.skills.unshare']).toBeTypeOf('function');
});

const request = { client: {} } as unknown as RequestInfo;
const ref = { projectPath: '/p', workId: 'w-1', sessionId: 's-01' };

describe('методы на старте хоста ждут первого чтения работ (lane-r4, п. 4)', () => {
  it('registers feed.progress with the real startup gate and forwards the client only after readiness', async () => {
    let ready!: () => void;
    const { deps } = fakeDeps(new Promise<void>((resolve) => { ready = resolve; }));
    const result = { revision: 0, availability: 'available', current: null, recent: [], truncated: false };
    const progress = vi.fn().mockResolvedValue(result);
    const { methods } = createHostHandlers({ ...deps, feed: { progress } as unknown as FeedService });
    const pending = methods['feed.progress']!({ ref } as never, request);
    await Promise.resolve();
    expect(progress).not.toHaveBeenCalled();
    ready();
    expect(await pending).toEqual(result);
    expect(progress).toHaveBeenCalledWith(ref, request.client);
  });

  it('методы правки расписаний регистрируются только со хранилищем и ждут первого чтения работ, agents.schedules — нет', async () => {
    let ready!: () => void;
    const { deps } = fakeDeps(new Promise<void>((resolve) => { ready = resolve; }));
    const mutating = ['agents.saveSchedule', 'agents.setSchedule', 'agents.deleteSchedule', 'agents.runScheduleNow'] as const;
    const all = [...mutating, 'agents.schedules'] as const;
    for (const name of all) expect(createHostHandlers(deps).methods).not.toHaveProperty(name);

    const get = vi.fn(() => null);
    const rearm = vi.fn();
    const runNow = vi.fn(async () => ({ kind: 'run', runId: 'run-1' }));
    const agentRuns = { runs: {}, providers: async () => ({}), ready: async () => null, schedules: { store: { get, list: () => [], insert: () => {}, update: () => {}, delete: () => {} }, rearm, runNow } };
    const { methods } = createHostHandlers({ ...deps, agentRuns } as unknown as MethodDeps);
    for (const name of all) expect(methods[name]).toBeTypeOf('function');
    for (const name of mutating) expect(WORKS_GATED_METHODS as readonly string[]).toContain(name);
    expect(WORKS_GATED_METHODS as readonly string[]).not.toContain('agents.schedules');

    // Удаление несуществующего расписания читает только хранилище: до чтения работ метод его не трогает.
    const pending = methods['agents.deleteSchedule']!({ id: 'ghost' } as never, request);
    const run = methods['agents.runScheduleNow']!({ id: 'timer' } as never, request);
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();
    expect(runNow).not.toHaveBeenCalled();
    ready();
    expect(await pending).toEqual({ ok: true });
    expect(get).toHaveBeenCalledWith('ghost');
    expect(await run).toEqual({ kind: 'run', runId: 'run-1' });
    expect(runNow).toHaveBeenCalledWith('timer', undefined);
  });

  it('перечень: планы, работы, запуски и правки расписаний, сессии, pty, feed и activity.seen', () => {
    expect([...WORKS_GATED_METHODS].sort()).toEqual(
      [
        'rooms.resolveProposal',
        'rooms.setMode',
        'plans.update',
        'plans.submit',
        'plans.verify',
        'plans.cancel',
        'plans.retryEffects',
        'works.list',
        'works.sync',
        'works.mailState',
        // Запуск агента сверяет проект со снимком работ; расписания — тоже (сохранение), а планировщик стартует после чтения работ.
        'agents.runNow',
        'agents.runScheduleNow',
        'agents.saveSchedule',
        'agents.setSchedule',
        'agents.deleteSchedule',
        'capacity.get',
        'decisions.list',
        'sessions.create',
        'sessions.launchPlanStep',
        'sessions.resume',
        'sessions.stop',
        'sessions.close',
        'sessions.delete',
        'sessions.interrupted',
        'sessions.setMode',
        'sessions.setEffort',
        'sessions.compact',
        'sessions.cancelCompact',
        'sessions.setModel',
        'sessions.switchOptions',
        'sessions.switchAgent',
        'sessions.resumeInterrupted',
        'pty.attach',
        'pty.detach',
        'pty.send',
        // Лента вида «Chat» сверяет сессию со снимком работ.
        'feed.snapshot',
        'feed.history',
        'feed.historyPage',
        'feed.progress',
        'feed.subscribe',
        'feed.unsubscribe',
        'feed.decide',
        'feed.interrupt',
        'grok.getState',
        'grok.setMode',
        'grok.setConfigOption',
        'grok.setOwner',
        'grok.interrupt',
        'grok.roomActions',
        'grok.decideRoomAction',
        'kimi.getState',
        'kimi.setConfig',
        'kimi.getControl',
        'kimi.setControl',
      ].sort(),
    );
    expect([...WORKS_GATED_NOTIFICATIONS]).toEqual(['activity.seen']);
  });

  it('pty.screenText зарегистрирован и не входит в перечень ждущих работ (экран не зависит от снимка работ)', () => {
    const { deps } = fakeDeps(new Promise<void>(() => {}));
    const handlers = createHostHandlers(deps);
    expect(handlers.methods['pty.screenText']).toBeTypeOf('function');
    expect(WORKS_GATED_METHODS).not.toContain('pty.screenText');
  });

  it('до worksReady ни один из них не трогает сервисы; после — трогает', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const { deps, touched } = fakeDeps(ready);
    const handlers = createHostHandlers(deps);
    for (const name of ['rooms.setMode', 'plans.update', 'plans.submit', 'plans.verify', 'plans.cancel', 'plans.retryEffects'] as const)
      expect(handlers.methods[name]).toBeDefined();
    const baseline = touched();
    const params = { ref, refs: [ref], text: 'x', cols: 80, rows: 24, projectPath: '/p', workId: 'w-1' } as never;

    const pending = WORKS_GATED_METHODS.map((name) => handlers.methods[name]?.(params, request).catch(() => undefined));
    for (const name of WORKS_GATED_NOTIFICATIONS) handlers.notifications[name]?.(params, request);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(touched()).toBe(baseline);

    markReady();
    await Promise.all(pending);
    await vi.waitFor(() => expect(touched()).toBeGreaterThan(baseline));
  });
});

it('browser.agentResult: ответ окна уходит приёмнику агента вместе с клиентом-отправителем (спека браузера 3.7; этап B2)', async () => {
  const { deps } = fakeDeps(Promise.resolve());
  const resolve = vi.fn(() => true);
  const handlers = createHostHandlers({ ...deps, browserAgent: { resolve } });
  const client = { id: 'c-1' };
  const handler = handlers.methods['browser.agentResult'] as unknown as (params: unknown, request: unknown) => Promise<unknown>;
  const opened = { tab: 't1', url: 'http://localhost:5173/', reused: false, notes: [] };
  await expect(handler({ opId: 'op-1', ok: true, result: opened }, { client })).resolves.toEqual({ accepted: true });
  expect(resolve).toHaveBeenLastCalledWith('op-1', { ok: true, result: opened }, client);
  resolve.mockReturnValueOnce(false);
  await expect(handler({ opId: 'op-2', ok: false, error: { code: 'not_loopback', message: 'x' } }, { client })).resolves.toEqual({ accepted: false });
  expect(resolve).toHaveBeenLastCalledWith('op-2', { ok: false, error: { code: 'not_loopback', message: 'x' } }, client);
});

it('browser.agentResult: неизвестный код окна — агенту unsupported с текстом окна, не timeout', async () => {
  const { deps } = fakeDeps(Promise.resolve());
  const resolve = vi.fn(() => true);
  const handlers = createHostHandlers({ ...deps, browserAgent: { resolve } });
  const client = { id: 'c-1' };
  const handler = handlers.methods['browser.agentResult'] as unknown as (params: unknown, request: unknown) => Promise<unknown>;
  await handler({ opId: 'op-1', ok: false, error: { code: 'tab_crashed', message: 'The tab crashed.' } }, { client });
  expect(resolve).toHaveBeenLastCalledWith('op-1', { ok: false, error: { code: 'unsupported', message: 'The tab crashed.' } }, client);
});

it('browser.agentResult: сообщение 5000 знаков — агенту 2000', async () => {
  const { deps } = fakeDeps(Promise.resolve());
  const resolve = vi.fn(() => true);
  const handlers = createHostHandlers({ ...deps, browserAgent: { resolve } });
  const client = { id: 'c-1' };
  const handler = handlers.methods['browser.agentResult'] as unknown as (params: unknown, request: unknown) => Promise<unknown>;
  await handler({ opId: 'op-1', ok: false, error: { code: 'timeout', message: 'x'.repeat(5000) } }, { client });
  expect(resolve).toHaveBeenLastCalledWith('op-1', { ok: false, error: { code: 'timeout', message: 'x'.repeat(2000) } }, client);
});

it('без приёмника агента метода browser.agentResult нет', () => {
  const { deps } = fakeDeps(Promise.resolve());
  expect(createHostHandlers(deps).methods['browser.agentResult']).toBeUndefined();
});

it('processes.* регистрируются только при мониторе процессов, снимка работ не ждут, а dropClient снимает подписки клиента', async () => {
  const names = ['processes.subscribe', 'processes.unsubscribe', 'processes.stop'] as const;
  const { deps } = fakeDeps(Promise.resolve());
  for (const name of names) expect(createHostHandlers(deps).methods).not.toHaveProperty(name);

  const stop = vi.fn();
  const monitor = { subscribe: vi.fn(() => stop), refresh: vi.fn(async () => {}), stopCommand: vi.fn(async () => false) };
  const handlers = createHostHandlers({
    ...deps,
    pty: { ...deps.pty, get: () => ({}), on: () => () => {} } as never,
    processMonitor: monitor,
  });
  for (const name of names) {
    expect(handlers.methods[name]).toBeTypeOf('function');
    expect(WORKS_GATED_METHODS as readonly string[]).not.toContain(name);
  }
  const client = { send: () => true } as never;
  await handlers.methods['processes.subscribe']!({ ref } as never, { client } as unknown as RequestInfo);
  expect(monitor.subscribe).toHaveBeenCalledTimes(1);
  handlers.dropClient(client);
  expect(stop).toHaveBeenCalledTimes(1);
});
