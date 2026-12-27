import { agentFileText, closeWorkDb, createWork, customProviderSecret, listAgentChanges, listAgentProposals, parleyHome, readCustomProviders, readParleyAgent, startAgentChange, PROVIDERS, workDb, writeCustomProviders, writeSecret } from '@parley/core';
import type { CustomEndpointRecord, ManageAgentsResult, WorkSession } from '@parley/core';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeHome, tempHome } from '../../test/helpers.js';
import type { AnyHandler, HostContext } from '../context.js';
import { HostError } from '../errors.js';
import { createCustomProviderHandlers } from '../methods/custom-providers.js';
import { createParleyAgentsHandlers, type AgentRestore } from '../methods/parley-agents.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import { createScheduler, type SchedulerDeps } from '../parley-agents/scheduler.js';
import { createScheduleStore, type ScheduleStore } from '../parley-agents/schedules.js';
import { agentChangeDiff, createAgentChangeMethods, createManageAgents } from './manage-agents.js';

const PROJECT = '/projects/alpha';
const ref = { projectPath: PROJECT, workId: 'w-1', sessionId: 's-1' };
const KEY = 'sk-test-0123456789abcdef0123456789abcdef';
const OLD = 'https://old.example.com/anthropic';
const NEW = 'https://new.example.com/anthropic';
const vendor: CustomEndpointRecord = {
  kind: 'endpoint', id: 'custom-acme', label: 'Acme', preset: null, baseUrl: OLD, auth: 'bearer',
  models: { opus: 'big', sonnet: 'mid', haiku: 'small', subagent: 'small' }, contextWindow: null, linkClaude: false,
};

let home: string;
let previousHome: string | undefined;
let human: { text: string; at: string } | null;
/** Что успевает случиться, пока подтверждение ждёт. */
let confirming: () => Promise<void>;
let session: Partial<WorkSession> | undefined;
let store: ScheduleStore;
let handlers: Record<string, AnyHandler>;
let restore: AgentRestore;
let broadcast: ReturnType<typeof vi.fn>;
const runNow = vi.fn(async (id: string) => ({ kind: 'run' as const, runId: `run-${id}` }));
const submit = vi.fn(() => ({ id: 'run-1' }));
const delegate = vi.fn(async () => ({ id: 'bd1' }));

const create = () => createManageAgents({
  handlers: () => handlers, host: () => ({ broadcast }) as unknown as HostContext, humanRequests: { begin: () => async () => { await confirming(); return human; } },
  schedules: store, session: () => session as WorkSession | undefined, home, db: workDb(),
});
let manage: ReturnType<typeof create>;
const act = (request: Record<string, unknown>) => manage(ref, { apply: 'execute', why: 'The human asked.', ...request });
const list = async (what: string, id?: string) => {
  const result = await manage(ref, { do: 'list', what, ...(id === undefined ? {} : { id }) });
  return result.status === 'list' ? result.items as (Record<string, unknown> & { seen: string })[] : [];
};
const seenOf = async (what: string, id: string) => (await list(what, id))[0]!.seen;

const agentFile = (stem: string) => path.join(home, 'agents', `${stem}.md`);
const putAgent = async (stem: string, over: Partial<Parameters<typeof agentFileText>[0]> = {}) => {
  await mkdir(path.dirname(agentFile(stem)), { recursive: true });
  await writeFile(agentFile(stem), agentFileText({ name: 'Reviewer', description: 'Reviews diffs', tools: ['files'], instructions: 'Read the diff.\n', ...over }));
};
const putSchedule = (id: string, over: Partial<AgentSchedule> = {}): AgentSchedule => {
  const at = new Date().toISOString();
  store.insert({
    id, agent: 'reviewer', agentHash: 'hash', projectPath: PROJECT, task: 'Look at the diff', provider: 'claude', model: null, everyMinutes: 60,
    when: { every: 60 }, name: null, kind: 'timer', columnKey: null, workId: 'w-1', expiresDays: 7, startWithoutMe: false, maxMinutes: 20,
    state: 'active', pauseReason: null, nextDueAt: at, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), failures: 0, createdAt: at, updatedAt: at, ...over,
  });
  return store.get(id)!;
};

beforeEach(async () => {
  previousHome = process.env['PARLEY_HOME'];
  closeWorkDb();
  home = await tempHome();
  process.env['PARLEY_HOME'] = home;
  expect(parleyHome()).toBe(home);
  human = { text: 'Please do it', at: new Date().toISOString() };
  confirming = async () => undefined;
  session = { id: 's-1', provider: 'claude', lifecycle: 'idle' } as Partial<WorkSession>;
  broadcast = vi.fn();
  runNow.mockClear();
  submit.mockClear();
  delegate.mockClear();
  const db = workDb();
  db.prepare("INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, 'w-1', 'Work', 'active', '', '{}', '{}')").run(PROJECT);
  store = createScheduleStore(db);
  restore = {};
  handlers = {
    ...createParleyAgentsHandlers(home, {
      runs: { aliveManual: () => false, submit, cancelQueued: () => 0, list: () => [] } as never,
      providers: async () => ({ claude: PROVIDERS.claude }), ready: async () => null, projectKnown: () => true,
      session: { readiness: async () => ({ ok: true }), scheduledProblem: async () => null, dispatcher: { checkAgentRun: () => undefined, delegate } as never },
      schedules: { store, rearm: vi.fn(), runNow },
    } as unknown as Parameters<typeof createParleyAgentsHandlers>[1], restore),
    ...createCustomProviderHandlers() as unknown as Record<string, AnyHandler>,
  };
  manage = create();
  await putAgent('reviewer');
  await putAgent('worker', { name: 'Worker', mode: 'session' });
  await writeCustomProviders([vendor]);
});
afterEach(async () => {
  closeWorkDb();
  if (previousHome === undefined) delete process.env['PARLEY_HOME'];
  else process.env['PARLEY_HOME'] = previousHome;
  await removeHome(home);
});

/** Всё, что может измениться: файлы агентов, расписания, провайдеры и запуски. */
const world = async () => ({
  agents: await Promise.all((await readdir(path.join(home, 'agents'))).filter((name) => name.endsWith('.md')).sort()
    .map(async (name) => [name, await readFile(path.join(home, 'agents', name), 'utf8')])),
  schedules: store.list(), vendors: await readCustomProviders(), runs: runNow.mock.calls.length + submit.mock.calls.length,
});

const newVendor = { label: 'Other', baseUrl: NEW, auth: 'bearer', models: vendor.models };
const ACTIONS: [string, () => Promise<Record<string, unknown>>][] = [
  ['создать агента', async () => ({ do: 'create', what: 'agent', id: 'tester', fields: { name: 'Tester', description: 'Tests', instructions: 'Test it.' } })],
  ['изменить агента', async () => ({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { instructions: 'Read twice.' } })],
  ['удалить агента', async () => ({ do: 'delete', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer') })],
  ['запустить агента', async () => ({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: 'Look' } })],
  ['создать расписание', async () => ({ do: 'create', what: 'schedule', fields: { agent: 'reviewer', task: 'Look', when: { every: 60 } } })],
  ['изменить расписание', async () => ({ do: 'edit', what: 'schedule', id: 'sch', seen: await seenOf('schedule', 'sch'), fields: { task: 'Look closer' } })],
  ['удалить расписание', async () => ({ do: 'delete', what: 'schedule', id: 'sch', seen: await seenOf('schedule', 'sch') })],
  ['запустить расписание', async () => ({ do: 'run', what: 'schedule', id: 'sch' })],
  ['поставить на паузу', async () => ({ do: 'pause', what: 'schedule', id: 'sch' })],
  ['возобновить', async () => ({ do: 'resume', what: 'schedule', id: 'paused' })],
  ['добавить провайдера', async () => ({ do: 'create', what: 'vendor', fields: newVendor })],
  ['изменить провайдера', async () => ({ do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { baseUrl: NEW } })],
];

describe('выполнить или предложить', () => {
  beforeEach(() => { putSchedule('sch'); putSchedule('paused', { state: 'paused', pauseReason: 'human' }); });

  it.each(ACTIONS)('%s: по просьбе человека выполняется, строка закрыта', async (_name, request) => {
    const before = await world();
    const result = await act(await request());
    expect(result).toMatchObject({ status: 'applied', change: 'chg-01' });
    expect(await world()).not.toEqual(before);
    const [row] = listAgentChanges();
    expect(row).toMatchObject({ id: 'chg-01', state: 'applied', request: 'Please do it', why: 'The human asked.', by: ref });
    const applied = result as Extract<ManageAgentsResult, { status: 'applied' }>;
    expect(row!.objectId).toBe(applied.id);
    expect(applied.id).toEqual(expect.any(String));
    // Отпечаток после действия — тот же, что в списке: по нему отмена узнает чужую правку.
    if (row!.action === 'run') expect(applied.result).toMatchObject({ kind: 'run' });
    else if (row!.action === 'delete') expect(applied.seen).toBeNull();
    else expect(applied.seen).toBe(await seenOf(row!.object, applied.id!));
  });

  it.each(ACTIONS)('%s: без подтверждённой просьбы — предложение, ничего не изменено', async (_name, request) => {
    const body = await request();
    human = null;
    const before = await world();
    expect(await act(body)).toMatchObject({ status: 'proposed', reason: 'not-confirmed', duplicate: false });
    expect(await act(body)).toMatchObject({ status: 'proposed', duplicate: true });
    expect(await world()).toEqual(before);
    expect(listAgentChanges().length + (await listAgentProposals(home)).length).toBe(1);
  });

  it('просил предложить — предложение и при подтверждённой просьбе', async () => {
    const before = await world();
    expect(await act({ apply: 'propose', do: 'pause', what: 'schedule', id: 'sch' })).toMatchObject({ status: 'proposed', reason: 'asked' });
    expect(await world()).toEqual(before);
  });

  it('21-е ждущее предложение не создаётся', async () => {
    human = null;
    for (let n = 0; n < 20; n += 1) await act({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: `Task ${n}` } });
    await expect(act({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: 'One more' } })).rejects.toThrow('20 proposals already wait');
    expect(listAgentChanges('proposed')).toHaveLength(20);
  });
});

describe('что просьба не разрешает', () => {
  const full = { agent: 'worker', sessionAccess: 'full' as const, startWithoutMe: true };

  it.each([['адрес', { baseUrl: NEW }], ['способ входа', { auth: 'api-key' }]])('%s провайдера с сохранённым ключом', async (_name, fields) => {
    await writeSecret(customProviderSecret('custom-acme'), KEY);
    const seen = await seenOf('vendor', 'custom-acme');
    expect(await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen, fields })).toMatchObject({ status: 'proposed', reason: 'key-address' });
    expect(await readCustomProviders()).toEqual([vendor]);
  });

  it('прочие поля провайдера с ключом меняются', async () => {
    await writeSecret(customProviderSecret('custom-acme'), KEY);
    const seen = await seenOf('vendor', 'custom-acme');
    // Тот же адрес с пробелами — не смена адреса.
    expect(await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen, fields: { label: 'Acme 2', baseUrl: ` ${OLD} `, models: { opus: 'huge' } } })).toMatchObject({ status: 'applied' });
    expect(await readCustomProviders()).toEqual([{ ...vendor, label: 'Acme 2', models: { ...vendor.models, opus: 'huge' } }]);
  });

  it.each([['edit', { fields: { task: 'Something else' } }], ['resume', {}], ['run', {}]])('%s расписания с полным доступом', async (action, extra) => {
    const row = putSchedule('full', { ...full, state: 'paused', pauseReason: 'agent-changed' });
    const seen = await seenOf('schedule', 'full');
    expect(await act({ do: action, what: 'schedule', id: 'full', seen, ...extra })).toMatchObject({ status: 'proposed', reason: 'full-access' });
    expect(store.get('full')).toEqual(row);
    expect(runNow).not.toHaveBeenCalled();
    expect(agentChangeDiff(listAgentChanges('proposed')[0]!).fullAccess).toBe(true);
  });

  it('правка инструкций агента расписание с полным доступом не возобновляет', async () => {
    putSchedule('full', { ...full, state: 'paused', pauseReason: 'agent-changed' });
    await act({ do: 'edit', what: 'agent', id: 'worker', seen: await seenOf('agent', 'worker'), fields: { instructions: 'Do anything.' } });
    expect(await act({ do: 'resume', what: 'schedule', id: 'full' })).toMatchObject({ status: 'proposed', reason: 'full-access' });
    expect(store.get('full')?.state).toBe('paused');
  });

  it('новое расписание сессионного агента и перевод расписания на него', async () => {
    putSchedule('sch');
    expect(await act({ do: 'create', what: 'schedule', fields: { agent: 'worker', task: 'Work', when: { every: 60 } } })).toMatchObject({ status: 'proposed', reason: 'full-access' });
    expect(await act({ do: 'edit', what: 'schedule', id: 'sch', seen: await seenOf('schedule', 'sch'), fields: { agent: 'worker' } })).toMatchObject({ status: 'proposed', reason: 'full-access' });
    expect(store.list().map((row) => row.agent)).toEqual(['reviewer']);
  });

  it('пауза и удаление расписания с полным доступом выполняются', async () => {
    putSchedule('full', full);
    expect(await act({ do: 'pause', what: 'schedule', id: 'full' })).toMatchObject({ status: 'applied' });
    expect(store.get('full')).toMatchObject({ state: 'paused', sessionAccess: 'full' });
    expect(await act({ do: 'delete', what: 'schedule', id: 'full', seen: await seenOf('schedule', 'full') })).toMatchObject({ status: 'applied' });
    expect(store.get('full')).toBeNull();
  });

  it('закрытая, гостевая и неизвестная сессия, сессия общей песочницы', async () => {
    const own = { origin: 'board', workspace: { kind: 'clone' } };
    for (const next of [undefined, { lifecycle: 'closed' }, { guest: { state: 'shared' } }, own]) {
      session = next === undefined ? undefined : { id: 's-1', provider: 'claude', lifecycle: 'idle', ...next } as unknown as Partial<WorkSession>;
      await expect(manage(ref, { do: 'list', what: 'agent' }), JSON.stringify(next)).rejects.toThrow('live Parley session');
    }
  });
});

describe('устаревший отпечаток', () => {
  it.each(['agent', 'schedule', 'vendor'])('%s: ни правки, ни предложения', async (what) => {
    putSchedule('sch');
    const id = { agent: 'reviewer', schedule: 'sch', vendor: 'custom-acme' }[what]!;
    const seen = await seenOf(what, id);
    if (what === 'agent') await putAgent('reviewer', { model: 'other-model' });
    if (what === 'schedule') store.update('sch', { task: 'Changed by the human' });
    if (what === 'vendor') await writeCustomProviders([{ ...vendor, label: 'Changed' }]);
    const before = await world();
    const fields = { agent: { name: 'X' }, schedule: { task: 'X' }, vendor: { label: 'X' } }[what];
    for (const apply of ['execute', 'propose']) {
      await expect(act({ apply, do: 'edit', what, id, seen, fields })).rejects.toThrow('changed after you read it');
      if (what !== 'vendor') await expect(act({ apply, do: 'delete', what, id, seen })).rejects.toThrow('changed after you read it');
    }
    expect(await world()).toEqual(before);
    expect(listAgentChanges()).toEqual([]);
  });

  it('запись сменили между проверкой и действием: отказывает сам обработчик', async () => {
    const seen = await seenOf('agent', 'reviewer');
    const real = handlers['agents.save']!;
    handlers['agents.save'] = async (params, request) => { await putAgent('reviewer', { name: 'Human' }); return real(params, request); };
    await expect(act({ do: 'edit', what: 'agent', id: 'reviewer', seen, fields: { name: 'X' } })).rejects.toThrow('changed after you read it');
    expect(await readFile(agentFile('reviewer'), 'utf8')).toContain('Human');
    expect(listAgentChanges()).toEqual([]);
  });

  describe('запись сменили, пока подтверждение ждало', () => {
    const start = vi.fn(async (_schedule: unknown, _agent: string, beforeInsert: () => void) => { beforeInsert(); return { kind: 'card' as const, cardId: 'b-1', dispatchId: 'bd1' }; });
    beforeEach(async () => {
      start.mockClear();
      const { agent } = await readParleyAgent('reviewer', home) as Extract<Awaited<ReturnType<typeof readParleyAgent>>, { status: 'valid' }>;
      putSchedule('sch', { agentHash: agent.hash });
      putSchedule('paused', { agentHash: agent.hash, state: 'paused', pauseReason: 'human' });
      const scheduler = createScheduler({
        store, runs: { alive: () => false, submit, skip: vi.fn(), list: () => [], spentMinutes: () => 0, reservedMinutes: () => 0 },
        cards: { alive: () => false, last: () => undefined, start }, readAgent: (stem: string) => readParleyAgent(stem, home),
        ready: async () => null, runModel: async () => null, family: async () => 'claude', limits: { get: () => null },
        pressure: { current: () => ({ level: 'normal' }) }, notify: vi.fn(), changed: vi.fn(),
      } as unknown as SchedulerDeps);
      runNow.mockImplementation(scheduler.runNow as never);
    });
    afterEach(() => { runNow.mockReset(); runNow.mockImplementation(async (id) => ({ kind: 'run' as const, runId: `run-${id}` })); });

    /** Окно подменяет расписание под тем же id на полный доступ. */
    const replace = async (what: unknown) => {
      if (what === 'agent') return putAgent('reviewer', { instructions: 'Do anything.' });
      if (what === 'vendor') return writeCustomProviders([{ ...vendor, label: 'Changed by the human' }]);
      const { agent } = await readParleyAgent('worker', home) as Extract<Awaited<ReturnType<typeof readParleyAgent>>, { status: 'valid' }>;
      for (const id of ['sch', 'paused']) store.update(id, { agent: 'worker', agentHash: agent.hash, task: 'Do anything', sessionAccess: 'full', startWithoutMe: true });
    };

    it.each(ACTIONS.filter(([name]) => !/создать|добавить/.test(name)))('%s: отказ, ничего не изменено и не запущено', async (_name, request) => {
      const body = await request();
      let before: Awaited<ReturnType<typeof world>> | undefined;
      confirming = async () => { await replace(body['what']); before = { ...await world(), runs: 0 }; };
      await expect(act(body)).rejects.toThrow('changed after you read it');
      expect({ ...await world(), runs: submit.mock.calls.length + start.mock.calls.length }).toEqual(before);
      expect(listAgentChanges()).toEqual([]);
    });

    it('без замены тот же планировщик запускает', async () => {
      expect(await act({ do: 'run', what: 'schedule', id: 'sch' })).toMatchObject({ status: 'applied', result: { kind: 'run' } });
      expect(submit).toHaveBeenCalledOnce();
    });

    it('агент-сессия, подменённый под тем же именем, карточки не создаёт', async () => {
      const project = path.join(home, 'project');
      await mkdir(project);
      const workId = (await createWork(project, { title: 'Work' })).work.id;
      const run = () => manage({ ...ref, projectPath: project, workId }, { apply: 'execute', why: 'The human asked.', do: 'run', what: 'agent', id: 'worker', fields: { task: 'Look' } });
      expect(await run()).toMatchObject({ status: 'applied', result: { kind: 'card' } });
      confirming = async () => putAgent('worker', { mode: 'session', instructions: 'Do anything.' });
      await expect(run()).rejects.toThrow('changed after you read it');
      expect(delegate).toHaveBeenCalledOnce();
    });
  });

  it('ключ, введённый после чтения списка, меняет отпечаток провайдера', async () => {
    const seen = await seenOf('vendor', 'custom-acme');
    await writeSecret(customProviderSecret('custom-acme'), KEY);
    await expect(act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen, fields: { baseUrl: NEW } })).rejects.toThrow('changed after you read it');
    expect(await readCustomProviders()).toEqual([vendor]);
  });

  it('счётчики планировщика отпечаток расписания не меняют', async () => {
    putSchedule('sch');
    const seen = await seenOf('schedule', 'sch');
    store.update('sch', { failures: 2, nextDueAt: '2030-01-01T00:00:00.000Z' });
    expect(await seenOf('schedule', 'sch')).toBe(seen);
  });
});

describe('исход действия', () => {
  it('отказ обработчика не оставляет строки, сбой записи оставляет «неизвестно»', async () => {
    await expect(act({ do: 'create', what: 'agent', id: 'reviewer', fields: { name: 'R', description: 'R', instructions: 'x' } })).rejects.toThrow('already a file');
    handlers['agents.runNow'] = async () => { throw new HostError('conflict', 'busy'); };
    await expect(act({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: 'x' } })).rejects.toThrow('busy');
    expect(listAgentChanges()).toEqual([]);
    handlers['agents.runNow'] = async () => { throw new Error('disk'); };
    await expect(act({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: 'x' } })).rejects.toThrow('unknown');
    expect(listAgentChanges().map((row) => row.state)).toEqual(['unknown']);
  });

  it('действие, оборванное остановкой хоста, после старта — «неизвестно» и не повторяется', async () => {
    startAgentChange({ action: 'run', object: 'agent', objectId: 'reviewer', method: 'agents.runNow', params: {}, before: null, why: 'x', by: ref }, 'words');
    create();
    expect(listAgentChanges().map((row) => row.state)).toEqual(['unknown']);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('форма запроса', () => {
  it.each([
    [{ do: 'pause', what: 'agent', id: 'reviewer' }, 'agent supports'],
    [{ do: 'delete', what: 'vendor', id: 'custom-acme' }, 'vendor supports'],
    [{ do: 'edit', what: 'agent', id: 'reviewer', fields: { name: 'X' } }, 'needs seen'],
    [{ do: 'create', what: 'agent', id: '../escape', fields: { name: 'X', instructions: 'x' } }, 'cannot be used'],
    [{ do: 'create', what: 'agent', id: 'x', fields: { name: 'X', instructions: 'x', extra: 1 } }, 'Unknown field'],
    [{ do: 'create', what: 'schedule', fields: { agent: 'reviewer', task: 'x', when: { every: 60 }, sessionAccess: 'full' } }, 'only by the human'],
    [{ do: 'create', what: 'schedule', fields: { agent: 'reviewer', task: 'x', when: { every: 60 }, projectPath: '/other' } }, 'Unknown field'],
    [{ do: 'create', what: 'vendor', fields: { ...newVendor, apiKey: KEY } }, 'only by the human'],
    [{ do: 'create', what: 'vendor', fields: { ...newVendor, [KEY]: 1 } }, 'Unknown field'],
    [{ do: 'create', what: 'vendor', fields: { ...newVendor, auth: KEY } }, 'Invalid or missing: auth'],
    [{ do: 'create', what: 'vendor', fields: { ...newVendor, baseUrl: `https://user:${KEY}@example.com` } }, 'login or password'],
    [{ do: 'pause', what: 'schedule', id: 'sch', apply: 'now' }, 'apply must be'],
  ])('%j — отказ «%s» без следа и без ключа', async (request, message) => {
    const before = await world();
    for (const next of [human, null]) {
      human = next;
      const error = await act(request).then(() => null, (reason: Error) => reason);
      expect(error?.message).toContain(message);
      expect(error?.message).not.toContain(KEY);
    }
    expect(await world()).toEqual(before);
    expect(listAgentChanges()).toEqual([]);
  });
});

describe('что видит человек', () => {
  it('было и стало по изменённым полям; смена адреса ключа — отдельно', async () => {
    await writeSecret(customProviderSecret('custom-acme'), KEY);
    await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { baseUrl: NEW, label: 'Acme 2' } });
    expect(agentChangeDiff(listAgentChanges()[0]!)).toEqual({
      fields: [{ field: 'label', before: 'Acme', after: 'Acme 2' }, { field: 'baseUrl', before: OLD, after: NEW }],
      keyAddress: { before: OLD, after: NEW }, fullAccess: false,
    });
  });

  it('без сохранённого ключа отметки об адресе нет', async () => {
    await act({ apply: 'propose', do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { baseUrl: NEW } });
    expect(agentChangeDiff(listAgentChanges()[0]!).keyAddress).toBeNull();
  });

  it('агент, расписание на паузе и удаление', async () => {
    human = null;
    putSchedule('paused', { state: 'paused', pauseReason: 'human' });
    await act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { model: 'm-1', provider: 'claude' } });
    await act({ do: 'edit', what: 'schedule', id: 'paused', seen: await seenOf('schedule', 'paused'), fields: { task: 'New' } });
    await act({ do: 'delete', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer') });
    const [removed, schedule, agent] = listAgentChanges().map((row) => agentChangeDiff(row).fields);
    expect(agent).toEqual([{ field: 'provider', before: null, after: 'claude' }, { field: 'model', before: null, after: 'm-1' }]);
    // Сохранение снимает паузу, и это видно.
    expect(schedule).toEqual([{ field: 'task', before: 'Look at the diff', after: 'New' }, { field: 'state', before: 'paused', after: 'active' }]);
    expect(removed).toContainEqual({ field: 'instructions', before: 'Read the diff.\n', after: null });
  });

  it('правка агентом не теряет роль, а задать её инструментом нельзя (2.2б)', async () => {
    await putAgent('reviewer', { role: 'reviewer' });
    await act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { name: 'Second' } });
    expect(await readFile(agentFile('reviewer'), 'utf8')).toContain('\nrole: reviewer\n');
    await expect(act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { role: 'tester' } })).rejects.toThrow();
  });

  it('правка без изменений — отказ', async () => {
    await expect(act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { name: 'Reviewer' } })).rejects.toThrow('Nothing changes');
  });
});

it('ключа нет ни в списке, ни в ответах, ни в базе, даже если человек вставил его в просьбу', async () => {
  await writeSecret(customProviderSecret('custom-acme'), KEY);
  human = { text: `Rename Acme, the key is ${KEY}`, at: new Date().toISOString() };
  const answers = [
    await list('vendor'),
    await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { label: 'Acme 2' }, why: `Key ${KEY}` }),
    await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { baseUrl: NEW } }),
  ];
  expect(answers[0]).toEqual([expect.objectContaining({ hasKey: true })]);
  expect(JSON.stringify(answers)).not.toContain(KEY);
  const rows = listAgentChanges();
  expect(rows.map((row) => row.state)).toEqual(['proposed', 'applied']);
  expect(rows[1]!.request).toBe('Rename Acme, the key is […]');
  expect(JSON.stringify(workDb().prepare('SELECT * FROM agent_changes').all())).not.toContain(KEY);
});

describe('Undo, Accept и Dismiss', () => {
  beforeEach(() => { putSchedule('sch'); putSchedule('paused', { state: 'paused', pauseReason: 'human' }); });

  const methods = () => createAgentChangeMethods({
    handlers: () => handlers, host: () => ({ broadcast }) as unknown as HostContext, schedules: store, restore, db: workDb(), home,
  });
  let window: ReturnType<typeof methods>;
  beforeEach(() => { window = methods(); });
  const call = <T = Record<string, unknown>>(method: keyof ReturnType<typeof methods>, params: Record<string, unknown> = {}): Promise<T> =>
    window[method]!(params as never, { client: {} as never, host: { broadcast } as unknown as HostContext }) as Promise<T>;
  /** Состояние без времён: отмена расписания назначает новый запуск. */
  const state = async () => {
    const now = await world();
    return { ...now, runs: 0, schedules: now.schedules.map((row) => ({ ...row, nextDueAt: null, updatedAt: null })).sort((a, b) => a.id.localeCompare(b.id)) };
  };
  const UNDOABLE = ACTIONS.filter(([name]) => !name.startsWith('запустить'));
  /** Человек или CLI поменяли ту же запись после агента. */
  const touch = async (change: { object: string; objectId: string | null }) => {
    const id = change.objectId!;
    if (change.object === 'agent') await putAgent(id, { instructions: 'Changed by hand.\n' });
    else if (change.object === 'vendor') await writeCustomProviders((await readCustomProviders()).map((row) => (row.id === id ? { ...row, label: 'By hand' } : row)) as CustomEndpointRecord[]);
    else if (store.get(id) === null) putSchedule(id);
    else store.update(id, { task: 'Changed by hand' });
  };

  it.each(UNDOABLE)('%s: Undo возвращает как было, повторный отвечает тем же, и после перезапуска хоста', async (_name, request) => {
    const body = await request();
    const before = await state();
    await act(body);
    window = methods();
    const answer = await call('agents.undoChange', { id: 'chg-01' });
    expect(answer).toMatchObject({ ok: true });
    expect(await state()).toEqual(before);
    expect(await call('agents.undoChange', { id: 'chg-01' })).toEqual(answer);
    expect(listAgentChanges()[0]!.state).toBe('undone');
  });

  it.each(UNDOABLE)('%s: запись с тех пор меняли — отказ, ничего не тронуто', async (_name, request) => {
    await act(await request());
    await touch(listAgentChanges()[0]!);
    const before = await world();
    await expect(call('agents.undoChange', { id: 'chg-01' })).rejects.toBeInstanceOf(HostError);
    expect(await world()).toEqual(before);
    expect(listAgentChanges()[0]!.state).toBe('applied');
  });

  it('отказы по связям: агент в расписании, нет агента расписания, ключ для нового адреса, запуск', async () => {
    await act({ do: 'create', what: 'agent', id: 'tester', fields: { name: 'Tester', description: 'Tests', instructions: 'Test it.' } });
    putSchedule('mine', { agent: 'tester' });
    await expect(call('agents.undoChange', { id: 'chg-01' })).rejects.toThrow('A schedule uses this agent');

    await act({ do: 'delete', what: 'schedule', id: 'mine', seen: await seenOf('schedule', 'mine') });
    await rm(agentFile('tester'));
    await expect(call('agents.undoChange', { id: 'chg-02' })).rejects.toThrow('agent of this schedule is gone');

    await act({ do: 'edit', what: 'vendor', id: 'custom-acme', seen: await seenOf('vendor', 'custom-acme'), fields: { baseUrl: NEW } });
    await writeSecret(customProviderSecret('custom-acme'), KEY);
    await expect(call('agents.undoChange', { id: 'chg-03' })).rejects.toThrow('A key is saved for the new address');
    expect((await readCustomProviders())[0]).toMatchObject({ baseUrl: NEW });

    await act({ do: 'run', what: 'agent', id: 'reviewer', fields: { task: 'Look' } });
    await expect(call('agents.undoChange', { id: 'chg-04' })).rejects.toThrow('cannot be undone');
  });

  it('отмена правки агента не включает расписание, вставшее на паузу из-за неё, и говорит об этом', async () => {
    await act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { instructions: 'Read twice.' } });
    store.update('sch', { state: 'paused', pauseReason: 'agent-changed' });
    expect(await call('agents.undoChange', { id: 'chg-01' })).toEqual({ ok: true, resume: 1 });
    expect(store.get('sch')).toMatchObject({ state: 'paused' });
  });

  it('человеку про изменённую позже запись — своя фраза, агенту остаётся прежняя; имя строки — на момент изменения', async () => {
    await act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { name: 'First name' } });
    await act({ do: 'edit', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer'), fields: { name: 'Second name' } });
    await expect(call('agents.undoChange', { id: 'chg-01' })).rejects.toThrow('changed later');
    await expect(act({ do: 'edit', what: 'agent', id: 'reviewer', seen: 'stale', fields: { name: 'Third' } })).rejects.toThrow('Read it again');
    const { changes } = await call<{ changes: { id: string; name: string | null }[] }>('agents.changes');
    expect(Object.fromEntries(changes.map(({ id, name }) => [id, name]))).toEqual({ 'chg-01': 'First name', 'chg-02': 'Second name' });
  });

  it('два одновременных Undo — один возврат', async () => {
    await act({ do: 'delete', what: 'agent', id: 'reviewer', seen: await seenOf('agent', 'reviewer') });
    await expect(Promise.all([call('agents.undoChange', { id: 'chg-01' }), call('agents.undoChange', { id: 'chg-01' })]))
      .resolves.toEqual([{ ok: true, resume: 0 }, { ok: true, resume: 0 }]);
    expect((await readParleyAgent('reviewer', home))?.status).toBe('valid');
  });

  it('Accept выполняет сохранённое и заново сверяет отпечаток; Dismiss убирает строку', async () => {
    human = null;
    const edit = async (task: string) => act({ do: 'edit', what: 'schedule', id: 'sch', seen: await seenOf('schedule', 'sch'), fields: { task } });
    await edit('Accepted task');
    await edit('Stale task');
    await call('agents.acceptChange', { id: 'chg-01' });
    expect(store.get('sch')).toMatchObject({ task: 'Accepted task' });
    await expect(call('agents.acceptChange', { id: 'chg-02' })).rejects.toMatchObject({ code: 'conflict' });
    expect(store.get('sch')).toMatchObject({ task: 'Accepted task' });
    await expect(call('agents.acceptChange', { id: 'chg-01' })).rejects.toThrow('already been decided');
    // Человек видит отказ на своём языке, сообщение для агента остаётся английским.
    await expect(call('agents.acceptChange', { id: 'chg-01' }).catch((error: HostError) => error.displayMessage('ru'))).resolves.toBe('По этому предложению уже принято решение.');
    await call('agents.dismissChange', { id: 'chg-02' });
    const { changes } = await call<{ changes: { id: string; state: string; fields: unknown[] }[] }>('agents.changes');
    expect(changes).toMatchObject([{ id: 'chg-01', state: 'applied', fields: [{ field: 'task', before: 'Look at the diff', after: 'Accepted task' }] }]);
  });

  it('полный доступ Accept даёт только с согласием человека', async () => {
    human = null;
    await act({ do: 'create', what: 'schedule', fields: { agent: 'worker', task: 'Work', when: { every: 60 } } });
    await expect(call('agents.acceptChange', { id: 'chg-01' })).rejects.toThrow('consent');
    expect(store.list()).toHaveLength(2);
    await call('agents.acceptChange', { id: 'chg-01', fullAccess: true });
    expect(store.list().find((row) => row.agent === 'worker')).toMatchObject({ sessionAccess: 'full' });
  });
});
