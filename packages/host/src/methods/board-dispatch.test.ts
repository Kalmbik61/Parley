import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARD_START_DELAY_MS, BOARD_ATTEMPTS_MAX, BOARD_WAITING_MAX, PROVIDERS, agentFileText, agentsDir, boardTake, clearSecret, closeWorkDb, createTask, createWork, customProviderEntry, markBoardReview, openMemoryDb, openTaskProject, readBoardItems, readParleyAgent, updateBacklogItem, workDb, writeClaudeToken } from '@parley/core';
import { FLOW_TASKS_FEATURE, METHODS, dispatchView } from '@parley/protocol';
import type { ProviderEntry } from '@parley/core';
import type { BoardDispatchMethodName, BoardDispatchMethodResults, Params, Result } from '@parley/protocol';
import { isRemoteForbidden } from '@parley/protocol/remote';
import { createDispatchStore } from '../board/dispatch-store.js';
import { remoteMayReceive } from '../client.js';
import { createBoardDispatcher } from '../board/dispatcher.js';
import type { BoardDispatcher } from '../board/dispatcher.js';
import { createParleyAgentsHandlers, dispatchAgentCard } from './parley-agents.js';
import { agentModesFor, type AgentModeStatus } from '../parley-agents/agent-modes.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import { createAgentRuns } from '../parley-agents/runs.js';
import { createBacklogHandlers } from './backlog.js';
import type { AnyHandler, RequestInfo } from '../context.js';
import { hostText } from '../host-text.js';
import { createBoardDispatchHandlers } from './board-dispatch.js';

let root: string;
let project: string;
let previous: string | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-board-dispatch-')));
  project = root;
  previous = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = path.join(root, 'home');
});
afterEach(async () => {
  if (previous === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = previous;
  await rm(root, { recursive: true, force: true });
});

function build(cardChangedThrows = false) {
  const db = openMemoryDb();
  const store = createDispatchStore(db);
  const schedules = createScheduleStore(db);
  const readAgent = (stem: string) => readParleyAgent(stem, process.env['PARLEY_HOME']);
  const rules = { schedules, readAgent, changed: vi.fn() };
  const readMap = vi.fn();
  const notices: { cardId: string; text: string }[] = [];
  const lines: string[] = [];
  const cardChanges: string[] = [];
  const dispatcher = createBoardDispatcher({
    store, rules,
    sessions: { create: vi.fn(), launch: vi.fn(), close: vi.fn() } as never,
    take: vi.fn(),
    readCards: async (p) => (await readBoardItems(p)).items,
    returnCard: async () => true,
    readMap,
    markReview: vi.fn(),
    limits: vi.fn(),
    roleTitle: async () => 'Executor',
    recipeName: async (_p: string, id: string) => (id === 'builtin:plan-build' ? 'Plan and build' : null),
    leanAgents: async () => false,
    notify: (notice: { cardId: string; text: { english: string } }) => notices.push({ cardId: notice.cardId, text: notice.text.english }),
    log: (line: string) => lines.push(line),
  } as never);
  const changed: string[] = [];
  dispatcher.onChanged((p) => changed.push(p));
  const base = dispatcher.cardChanged.bind(dispatcher);
  const guarded: BoardDispatcher = {
    ...dispatcher,
    cardChanged: (p, id) => { cardChanges.push(id); if (cardChangedThrows) throw new Error('boom'); base(p, id); },
  };
  const methods = withRequest(createBoardDispatchHandlers({ dispatcher, get: (id) => store.get(id) }));
  const backlog = createBacklogHandlers(undefined, guarded);
  return { db, store, dispatcher, methods, backlog, changed, schedules, rules, readMap, notices, lines, cardChanges };
}

/** Handlers of the method table, each with its real result type; `[]` access stays `| undefined` for the tests' `!`. */
type DispatchHandlers = { [K in BoardDispatchMethodName]: (params: unknown) => Promise<BoardDispatchMethodResults[K]> } & Record<string, ((params: unknown) => Promise<never>) | undefined>;

/** Клиент окна на языке `locale`; без него — клиент без имени, ему отвечают по-английски. */
const requestOf = (locale?: 'en' | 'ru') => (locale === undefined ? {} : { client: { name: 'desktop' }, host: { locale: () => locale } }) as unknown as RequestInfo;
const withRequest = (handlers: Record<string, AnyHandler>, request = requestOf()) =>
  Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, (params: unknown) => handler(params as never, request)])) as unknown as DispatchHandlers;

async function setup(env = build()) {
  const work = await createWork(project, { title: 'Work' });
  const added = await env.backlog['backlog.add']({ projectPath: project, title: 'Update zod' });
  const cardId = added.items[0]!.id!;
  const params = {
    projectPath: project, workProjectPath: project, cardId, workId: work.work.id,
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
  };
  return { ...env, workId: work.work.id, cardId, params };
}

describe('board.dispatch methods', () => {
  it('delegate writes a waiting record without internal fields and sends the change event', async () => {
    const { methods, params, changed } = await setup();
    const view = await methods['board.dispatch.delegate']!(params);
    expect(view).toMatchObject({ state: 'waiting', cardId: params.cardId, attempts: 0 });
    expect(dispatchView.safeParse(view).success).toBe(true);
    for (const key of ['retries', 'ackAt', 'returnTo', 'returnTries', 'seenResult', 'seenSummaryHash']) expect(view).not.toHaveProperty(key);
    expect(changed).toEqual([project]);
    expect(await methods['board.dispatch.list']!({ projectPath: project })).toHaveLength(1);
  });

  it('причина — на языке окна; слова CLI — как есть; старая запись без ключа не показывает русскому окну английскую фразу (12.10)', async () => {
    const env = await setup();
    const good = await env.methods['board.dispatch.delegate']!(env.params);
    const detailIn = async (locale: 'en' | 'ru') => (await withRequest(
      createBoardDispatchHandlers({ dispatcher: env.dispatcher, get: (id) => env.store.get(id) }), requestOf(locale),
    )['board.dispatch.list']!({ projectPath: project }))[0]!.detail;
    const set = (over: object) => env.store.update(good.id, { state: 'failed', ...over });
    const exited = hostText('ownCliExitedLine', { code: 3, line: 'boom {code} <b>x</b>' });
    set({ reason: 'start-failed', detail: exited.english, detailText: exited.stored });
    expect(await detailIn('ru')).toBe('CLI агента вышел с кодом 3, не сдав работу: boom {code} <b>x</b>');
    expect(await detailIn('en')).toBe('the agent CLI stopped with exit code 3 before it handed in the work: boom {code} <b>x</b>');
    // Новая строка без своего ключа не наследует прежний.
    for (const reason of ['start-failed', 'limit', 'capture-failed']) {
      set({ reason, detail: 'the agent CLI needs something' });
      expect([await detailIn('ru'), await detailIn('en')], reason).toEqual(['', 'the agent CLI needs something']);
    }
    set({ reason: 'retries-used', detail: 'provider-unavailable' });
    expect(await detailIn('ru')).toBe('provider-unavailable');
  });

  it('list skips a record that does not fit the schema and keeps the rest', async () => {
    const env = await setup();
    const lines: string[] = [];
    const methods = withRequest(createBoardDispatchHandlers({ dispatcher: env.dispatcher, get: (id) => env.store.get(id), log: (l) => lines.push(l) }));
    const good = await methods['board.dispatch.delegate']!(env.params);
    const bad = env.store.insert({ ...env.store.get(good.id)!, id: undefined, cardId: 'card-x', state: 'cancelled' } as never);
    const listed = await methods['board.dispatch.list']!({ projectPath: project });
    expect(listed.map((v: { id: string }) => v.id)).toEqual([good.id]);
    expect(lines).toEqual([expect.stringContaining(bad.id)]);
  });

  it('answers not_found for an unknown record', async () => {
    const { methods } = await setup();
    for (const name of ['cancel', 'startNow', 'retry', 'keepWaiting', 'clear']) {
      await expect(methods[`board.dispatch.${name}`]!({ rowId: 'bd99' }), name).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('delegate takes a recipe from the host catalog (Own worktree off) and refuses an unknown one before writing', async () => {
    const { methods, params, store } = await setup();
    await expect(methods['board.dispatch.delegate']!({ ...params, target: { kind: 'recipe', recipeId: 'project:nope' } }))
      .rejects.toMatchObject({ code: 'bad_request', message: 'Unknown recipe: project:nope' });
    expect(store.listByState(['waiting'])).toHaveLength(0);
    const view = await methods['board.dispatch.delegate']!({ ...params, target: { kind: 'recipe', recipeId: 'builtin:plan-build' }, worktree: true });
    expect(view).toMatchObject({ state: 'waiting', target: { kind: 'recipe', recipeId: 'builtin:plan-build' }, worktree: false });
  });

  it('refuses an unknown work and a work of another project', async () => {
    const { methods, params } = await setup();
    await expect(methods['board.dispatch.delegate']!({ ...params, workId: 'w-9999' })).rejects.toMatchObject({ code: 'not_found' });
    const other = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-board-other-')));
    try {
      const foreign = await createWork(other, { title: 'Other' });
      await expect(methods['board.dispatch.delegate']!({ ...params, workProjectPath: other, workId: foreign.work.id }))
        .rejects.toMatchObject({ code: 'bad_request' });
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  it('retry after all attempts are used is a conflict with the fixed sentence', async () => {
    const { methods, params, store } = await setup();
    const row = store.insert({
      cardProjectPath: project, workProjectPath: project, cardId: params.cardId, workId: params.workId, trigger: 'delegate',
      target: params.target as never, provider: 'claude', model: null, worktree: false, prompt: '', state: 'failed', reason: 'retries-used',
      detail: '', startAt: new Date().toISOString(), attempts: BOARD_ATTEMPTS_MAX, retries: 0, returnTo: null, returnTries: 0,
      seenResult: null, seenSummaryHash: null, label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: null,
    });
    await expect(methods['board.dispatch.retry']!({ rowId: row.id })).rejects.toMatchObject({
      code: 'conflict', message: 'All 3 attempts are used. Clear Delegate to start over.',
    });
  });

  it('backlog.move of a waiting card to Done cancels the record', async () => {
    const { methods, params, backlog, store } = await setup();
    const view = await methods['board.dispatch.delegate']!(params);
    await backlog['backlog.move']({ projectPath: project, id: params.cardId, to: 'done', version: (await backlog['backlog.get']({ projectPath: project })).version });
    await vi.waitFor(() => expect(store.get(view.id)?.state).toBe('cancelled'));
  });

  async function columnRule(column: 'in-progress' | 'review', mode: 'session' | 'own' = 'session') {
    const t = await setup();
    const home = process.env['PARLEY_HOME']!;
    const file = path.join(agentsDir(home), 'reviewer.md');
    await mkdir(agentsDir(home), { recursive: true });
    const source = agentFileText({ name: 'Reviewer', description: 'Reviews', instructions: 'Review.', tools: [], mode });
    await writeFile(file, source);
    const parsed = await t.rules.readAgent('reviewer');
    if (parsed?.status !== 'valid') throw new Error('invalid fixture');
    const at = new Date().toISOString();
    t.db.prepare("INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, ?, 'Work', 'active', ?, '{}', '{}')")
      .run(project, t.workId, at);
    t.schedules.insert({
      id: 'rule', kind: 'column', columnKey: column, workId: t.workId, projectPath: project,
      agent: 'reviewer', agentHash: parsed.agent.hash, task: 'Inspect the diff.', provider: 'claude', model: null,
      state: 'active', pauseReason: null, when: null, name: null, nextDueAt: '', expiresAt: '', expiresDays: 7,
      everyMinutes: 0, startWithoutMe: false, maxMinutes: 10, failures: 0, createdAt: at, updatedAt: at,
    });
    const taken = 'w-9999/s-01';
    t.readMap.mockResolvedValue({ sessions: [{ id: 's-01', label: 'Author', summary: 'Fixed the parser.' }] });
    if (column === 'review') await boardTake(project, t.cardId, taken);
    const version = (await t.backlog['backlog.get']({ projectPath: project })).version;
    const move = (to: 'review' | 'in-progress') => t.backlog['backlog.move']({ projectPath: project, id: t.cardId, version, to });
    const report = () => markBoardReview(project, [t.cardId], [taken]);
    return { ...t, file, source, move, report };
  }

  it.each(['human first', 'report first', 'concurrent'])('creates one review record for the human move and report (%s)', async order => {
    const t = await columnRule('review');
    if (order === 'concurrent') await Promise.all([t.report(), t.move('review')]);
    if (order === 'human first') { await t.move('review'); await t.report(); }
    if (order === 'report first') {
      await t.report();
      t.dispatcher.cardChanged(project, t.cardId);
      expect(t.store.listProject(project)).toEqual([]);
      await t.move('review');
    }
    await t.move('review');
    expect(t.store.listSchedule('rule', 10)).toMatchObject([{
      workId: t.workId, trigger: 'rule:review', state: 'waiting', prompt: expect.stringContaining('Handed in by Author: Fixed the parser.'),
    }]);
    expect(t.readMap).toHaveBeenCalledWith(project, 'w-9999');
    await t.move('in-progress');
    await vi.waitFor(() => expect(t.store.listSchedule('rule', 10)).toMatchObject([{ state: 'cancelled' }]));
  });

  it.each(['in-progress', 'review'] as const)('starts the configured %s rule by card id and retains its workspace', async column => {
    const t = await columnRule(column);
    if (column === 'review') await t.report();
    const row = await t.methods['board.dispatch.startRule']!({ cardId: t.cardId });
    expect(row).toMatchObject({ cardId: t.cardId, workId: t.workId, trigger: 'rule:' + column, state: 'waiting' });
    const home = process.env['PARLEY_HOME']!;
    const methods = createParleyAgentsHandlers(home, {
      runs: createAgentRuns({ db: t.db, home, execute: vi.fn() }), providers: async () => ({}), ready: async () => null,
      projectKnown: p => p === project, activity: { db: t.db, dispatch: t.store }, schedules: { store: t.schedules, rearm: vi.fn() },
    });
    const history = methods['agents.scheduleHistory'] as unknown as (params: Params<'agents.scheduleHistory'>, request: RequestInfo) => Promise<Result<'agents.scheduleHistory'>>;
    expect(await history({ scheduleId: 'rule' }, requestOf())).toMatchObject({ dispatches: [{ id: row.id, trigger: 'rule:' + column }] });
    expect(t.store.listSchedule('rule', 2)).toMatchObject([{ id: row.id, scheduleId: 'rule' }]);
    await expect(t.methods['board.dispatch.startRule']!({ cardId: t.cardId })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('a refused Review rule keeps the written move: answer, cardChanged, host log and notice', async () => {
    const t = await columnRule('review');
    t.db.prepare("UPDATE works SET status = 'archived' WHERE id = ?").run(t.workId);
    const snapshot = await t.move('review');
    expect(snapshot.items.find((item) => item.id === t.cardId)?.state).toBe('review');
    expect(t.cardChanges).toEqual([t.cardId]);
    expect(t.lines).toEqual([expect.stringContaining(`the column rule of card ${t.cardId} did not start`)]);
    expect(t.notices).toEqual([{ cardId: t.cardId, text: expect.stringContaining(`The column rule did not start on card ${t.cardId}`) }]);
    expect(t.store.listSchedule('rule', 10)).toEqual([]);
  });

  it('finds the Review rule and its one-per-column check under another path of the same project', async () => {
    const t = await columnRule('review');
    const links = await mkdtemp(path.join(tmpdir(), 'parley-board-alias-'));
    try {
      const alias = path.join(links, 'app');
      await symlink(project, alias);
      // Работа правила записана под тем путём, где правило сохранили.
      t.db.prepare("INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, ?, 'Work', 'active', ?, '{}', '{}')")
        .run(alias, t.workId, new Date().toISOString());
      t.schedules.update('rule', { projectPath: alias });
      const home = process.env['PARLEY_HOME']!;
      const methods = createParleyAgentsHandlers(home, {
        runs: createAgentRuns({ db: t.db, home, execute: vi.fn() }), providers: async () => ({ claude: PROVIDERS.claude }), ready: async () => null,
        projectKnown: p => p === project || p === alias, session: { readiness: async () => ({ ok: true }), dispatcher: t.dispatcher },
        schedules: { store: t.schedules, rearm: vi.fn() },
      });
      const save = methods['agents.saveSchedule'] as unknown as (params: Params<'agents.saveSchedule'>, request: unknown) => Promise<Result<'agents.saveSchedule'>>;
      const second = METHODS['agents.saveSchedule'].parse({
        id: null, kind: 'column', columnKey: 'review', agent: 'reviewer', projectPath: project, workId: t.workId,
        task: 'Inspect again.', provider: 'claude', model: null,
      });
      await expect(save(second, { host: { broadcast: vi.fn() } })).rejects.toMatchObject({ code: 'conflict', message: 'This column already has a rule' });
      await t.move('review');
      expect(t.store.listSchedule('rule', 10)).toMatchObject([{ trigger: 'rule:review', cardId: t.cardId, workProjectPath: alias, state: 'waiting' }]);
    } finally { await rm(links, { recursive: true, force: true }); }
  });

  it('a return from Review never runs the In progress rule', async () => {
    const t = await columnRule('in-progress');
    await boardTake(project, t.cardId, 'w-9999/s-01');
    await t.report();
    const before = await t.backlog['backlog.get']({ projectPath: project });
    await t.backlog['backlog.move']({ projectPath: project, id: t.cardId, version: before.version, to: 'in-progress' });
    expect(t.store.listSchedule('rule', 10)).toEqual([]);
  });

  it('Р12 (11.5): an own agent starts the In progress rule, while an own Review rule pauses before enqueueing', async () => {
    const t = await columnRule('in-progress', 'own');
    const row = await t.methods['board.dispatch.startRule']!({ cardId: t.cardId });
    expect(row).toMatchObject({ cardId: t.cardId, trigger: 'rule:in-progress', state: 'waiting' });
    const review = await columnRule('review', 'own');
    await review.report();
    await expect(review.methods['board.dispatch.startRule']!({ cardId: review.cardId })).rejects.toMatchObject({ code: 'conflict' });
    expect(review.schedules.get('rule')).toMatchObject({ state: 'paused', pauseReason: 'agent-changed' });
    expect(review.store.listSchedule('rule', 2)).toEqual([]);
  });

  it('pauses a changed rule before enqueueing', async () => {
    const t = await columnRule('in-progress');
    await writeFile(t.file, t.source + '\nNew instructions.');
    await expect(t.methods['board.dispatch.startRule']!({ cardId: t.cardId })).rejects.toMatchObject({ code: 'conflict' });
    expect(t.schedules.get('rule')).toMatchObject({ state: 'paused', pauseReason: 'agent-changed' });
    expect(t.store.listSchedule('rule', 2)).toEqual([]);
    expect(t.rules.changed).toHaveBeenCalledOnce();
  });

  it('refuses the review button while an own run is capturing', async () => {
    const t = await columnRule('in-progress');
    const row = await t.methods['board.dispatch.delegate']!(t.params);
    t.db.prepare("UPDATE board_dispatch SET state = 'capturing' WHERE id = ?").run(row.id);
    t.schedules.update('rule', { columnKey: 'review' });
    await boardTake(project, t.cardId, 'w-9999/s-01');
    await t.report();
    await expect(t.methods['board.dispatch.startRule']!({ cardId: t.cardId })).rejects.toMatchObject({ code: 'conflict' });
    expect(t.store.listSchedule('rule', 2)).toEqual([]);
  });

  it('a failing cardChanged never changes the answer of the backlog method', async () => {
    const { backlog, params } = await setup(build(true));
    const snapshot = await backlog['backlog.move']({ projectPath: project, id: params.cardId, to: 'done', version: (await backlog['backlog.get']({ projectPath: project })).version });
    expect(snapshot.items.find((item) => item.id === params.cardId)?.state).toBe('done');
  });

  it('the phone gets neither the methods nor the change event', () => {
    for (const name of ['board.dispatch.list', 'board.dispatch.delegate', 'board.dispatch.cancel', 'board.dispatch.startRule', 'board.dispatch.startNow', 'board.dispatch.retry', 'board.dispatch.keepWaiting', 'board.dispatch.clear']) expect(isRemoteForbidden(name), name).toBe(true);
    expect(remoteMayReceive({ event: 'board.dispatch.changed', data: { projectPath: project } })).toBe(false);
  });
});

describe('agents.runNow session cards', () => {
  async function sessionRun(provider: 'claude' | 'kimi' = 'claude') {
    const board = build();
    const home = process.env['PARLEY_HOME']!;
    const work = await createWork(project, { title: 'Work' });
    await mkdir(agentsDir(home), { recursive: true });
    await writeFile(path.join(agentsDir(home), 'reviewer.md'), agentFileText({
      name: 'Reviewer', description: 'Reviews', instructions: 'Review changes.', tools: [], mode: 'session',
    }));
    const readiness = vi.fn(async (): Promise<AgentModeStatus> => ({ ok: true }));
    const ready = vi.fn(async () => 'Reads unavailable');
    const handlers = createParleyAgentsHandlers(home, {
      runs: createAgentRuns({ db: openMemoryDb(), home, execute: vi.fn() }),
      providers: async () => ({ [provider]: PROVIDERS[provider] }), ready, projectKnown: p => p === project,
      session: { readiness, dispatcher: board.dispatcher },
    });
    const params: Params<'agents.runNow'> = {
      stem: 'reviewer', workId: work.work.id, projectPath: project, provider,
      ...(provider === 'claude' ? { model: 'sonnet' } : {}),
      accept: ['run', 'card'], task: 'x'.repeat(125) + '\nReview the change.',
    };
    const run = (over: Partial<typeof params> = {}) => {
      const input = METHODS['agents.runNow'].parse({ ...params, ...over });
      return (handlers['agents.runNow'] as unknown as (p: Params<'agents.runNow'>) => Promise<Result<'agents.runNow'>>)(input);
    };
    const snapshot = () => board.backlog['backlog.get']({ projectPath: project });
    const schedule = async () => {
      const parsed = await readParleyAgent('reviewer', home);
      if (parsed?.status !== 'valid') throw new Error('Expected a valid reviewer');
      const at = new Date().toISOString();
      const timer: AgentSchedule & { mode: 'session' } = {
        id: 'daily', kind: 'timer', mode: 'session', columnKey: null, workId: work.work.id, projectPath: project,
        agent: 'reviewer', agentHash: parsed.agent.hash, task: 'Scheduled review', provider, model: null, sessionAccess: 'full',
        state: 'active', pauseReason: null, when: { every: 1440 }, name: null, nextDueAt: at,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(), expiresDays: 7, everyMinutes: 1440,
        startWithoutMe: false, maxMinutes: 10, failures: 0, createdAt: at, updatedAt: at,
      };
      board.schedules.insert(timer);
      return (beforeInsert: () => void = () => {}, start: 'countdown' | 'now' = 'countdown') => dispatchAgentCard(board.dispatcher, { ...timer, agentId: 'parley:reviewer' }, {
        trigger: 'schedule', scheduleId: timer.id, start, beforeInsert,
      });
    };
    return { ...board, params, ready, readiness, run, snapshot, schedule };
  }

  it('creates the first New task file and only one dispatch for simultaneous requests', async () => {
    const t = await sessionRun();
    const before = await t.snapshot();
    expect(before.file.exists).toBe(false);
    const outcomes = await Promise.allSettled([t.run(), t.run()]);
    const [success] = outcomes.filter(row => row.status === 'fulfilled');
    const [conflict] = outcomes.filter(row => row.status === 'rejected');
    const card = success?.value;
    if (card?.kind !== 'card') throw new Error('Expected a card');
    expect(conflict?.reason).toMatchObject({ code: 'conflict', message: `reviewer is already working on ${card.cardId}` });
    expect(t.store.get(card.dispatchId)).toMatchObject({
      cardId: card.cardId, trigger: 'run', state: 'waiting', target: { kind: 'role', role: 'parley:reviewer' },
      worktree: false, provider: 'claude', model: 'sonnet', workId: t.params.workId,
    });
    const after = await t.snapshot();
    expect(after.file).toMatchObject({ relativePath: before.file.relativePath, exists: true });
    expect(after.items).toMatchObject([{ id: card.cardId, title: 'x'.repeat(120), details: t.params.task, state: 'backlog' }]);
    expect(t.ready).not.toHaveBeenCalled();
    expect(t.store.listProject(project)).toHaveLength(1);
    t.dispatcher.cancel(card.dispatchId);
    const next = await t.run();
    if (next.kind !== 'card') throw new Error('Expected a new card');
    await expect(t.dispatcher.retry(card.dispatchId)).rejects.toThrow(next.cardId);
  });

  it('creates a scheduled card in the saved workspace with the full countdown', async () => {
    const t = await sessionRun();
    const dispatch = await t.schedule();
    const before = Date.now();
    const card = await dispatch();
    const row = t.store.get(card.dispatchId);
    expect(row).toMatchObject({ trigger: 'schedule', scheduleId: 'daily', workId: t.params.workId, state: 'waiting', cardId: card.cardId });
    expect(Date.parse(row!.startAt)).toBeGreaterThanOrEqual(before + BOARD_START_DELAY_MS);
    expect((await t.snapshot()).items).toMatchObject([{ id: card.cardId, state: 'backlog', details: 'Scheduled review' }]);
    expect(await t.methods['board.dispatch.list']({ projectPath: project })).toMatchObject([{ prompt: '' }]);
    t.dispatcher.cancel(card.dispatchId);
    await expect(t.methods['board.dispatch.retry']({ rowId: card.dispatchId })).rejects.toThrow('Use Run now');
  });

  it('a live manual Run of the same agent does not refuse its scheduled card', async () => {
    const t = await sessionRun();
    const manual = await t.run();
    if (manual.kind !== 'card') throw new Error('Expected a card');
    await expect(t.run()).rejects.toMatchObject({ code: 'conflict' });
    const dispatch = await t.schedule();
    const scheduled = await dispatch();
    expect(t.store.get(scheduled.dispatchId)).toMatchObject({ trigger: 'schedule', scheduleId: 'daily', state: 'waiting' });
    expect(t.store.get(manual.dispatchId)).toMatchObject({ trigger: 'run', state: 'waiting' });
  });

  it('a scheduled card checks the waiting limit before creating a file', async () => {
    const t = await sessionRun();
    const dispatch = await t.schedule();
    vi.spyOn(t.store, 'waiting').mockReturnValue(BOARD_WAITING_MAX);
    await expect(dispatch()).rejects.toMatchObject({ code: 'conflict' });
    expect((await t.snapshot()).file.exists).toBe(false);
  });

  it('a requested scheduled run has no countdown', async () => {
    const t = await sessionRun();
    const dispatch = await t.schedule();
    const before = Date.now();
    const card = await dispatch(undefined, 'now');
    const row = t.store.get(card.dispatchId);
    expect(row).toMatchObject({ trigger: 'schedule', scheduleId: 'daily', provider: 'claude', model: null });
    expect(Date.parse(row!.startAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(row!.startAt)).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    { provider: 'kimi', start: 'countdown', worktree: false },
    { provider: 'kimi', start: 'now', worktree: false },
    { provider: 'claude', start: 'countdown', worktree: true },
  ] as const)('stores the Git worktree choice for a $provider timer ($start, worktree=$worktree)', async ({ provider, start, worktree }) => {
    await promisify(execFile)('git', ['init', '-q', project]);
    const t = await sessionRun(provider);
    const dispatch = await t.schedule();
    const card = await dispatch(undefined, start);
    expect(t.store.get(card.dispatchId)).toMatchObject({ trigger: 'schedule', provider, workProjectPath: project, worktree });
  });

  it('keeps the worktree for a manual Kimi Session in Git', async () => {
    await promisify(execFile)('git', ['init', '-q', project]);
    const t = await sessionRun('kimi');
    const card = await t.run();
    if (card.kind !== 'card') throw new Error('Expected a card');
    expect(t.store.get(card.dispatchId)).toMatchObject({ trigger: 'run', provider: 'kimi', worktree: true });
  });

  it('rolls back the generated card when the timer changes at delegation', async () => {
    const t = await sessionRun();
    const dispatch = await t.schedule();
    const beforeInsert = vi.fn(() => {});
    beforeInsert.mockImplementationOnce(() => {}).mockImplementationOnce(() => { t.schedules.update('daily', { task: 'Edited task' }); });
    await expect(dispatch(beforeInsert)).rejects.toMatchObject({ code: 'conflict' });
    expect(beforeInsert).toHaveBeenCalledTimes(2);
    expect((await t.snapshot()).items).toEqual([]);
    expect(t.store.listProject(project)).toEqual([]);
  });

  it('checks the reply capability, session readiness, active workspace and queue before creating a file', async () => {
    const t = await sessionRun();
    for (const accept of [undefined, ['run'] as const, ['card'] as const]) {
      await expect(t.run({ accept: accept && [...accept] })).rejects.toThrow('Update Parley to run this agent');
    }
    expect(t.readiness).not.toHaveBeenCalled();
    t.readiness.mockResolvedValueOnce({ ok: false, reason: 'Provider cannot launch this role' });
    await expect(t.run()).rejects.toThrow('Provider cannot launch this role');
    await expect(t.run({ workId: undefined })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(t.run({ workId: 'w-99999' })).rejects.toMatchObject({ code: 'not_found' });
    vi.spyOn(t.store, 'waiting').mockReturnValue(BOARD_WAITING_MAX);
    await expect(t.run()).rejects.toMatchObject({ code: 'conflict' });
    expect((await t.snapshot()).file.exists).toBe(false);
    expect(t.store.listProject(project)).toEqual([]);
  });

  it.each([false, true])('rolls back a refused Delegate unless the card was edited (edited=%s)', async edited => {
    const t = await sessionRun();
    vi.spyOn(t.dispatcher, 'delegate').mockImplementationOnce(async input => {
      if (edited) await updateBacklogItem(project, input.cardId, { title: 'Human edit' });
      throw new Error('Delegate refused');
    });
    await expect(t.run()).rejects.toThrow('Delegate refused');
    const { items } = await t.snapshot();
    expect(items.map(item => item.title)).toEqual(edited ? ['Human edit'] : []);
    expect(t.store.listProject(project)).toEqual([]);
  });
});

describe('agents.runNow own cards (задача 11.2 плана agents v2)', () => {
  async function ownRun() {
    const board = build();
    const home = process.env['PARLEY_HOME']!;
    await writeClaudeToken(`sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`);
    const work = await createWork(project, { title: 'Work' });
    await promisify(execFile)('git', ['init', '-q', project]);
    await mkdir(agentsDir(home), { recursive: true });
    for (const [stem, mode] of [['fixer', 'own'], ['reviewer', 'session']] as const) {
      await writeFile(path.join(agentsDir(home), `${stem}.md`), agentFileText({ name: stem, description: stem, instructions: 'Do it.', tools: [], mode }));
    }
    const custom = { ...PROVIDERS.claude, id: 'custom-claude-2', label: 'Second account', runner: { ...PROVIDERS.claude.runner, configDir: '/x' } };
    // Свой провайдер с адресом, который прокси общей песочницы не пропустит (12.5).
    const local = customProviderEntry({
      id: 'custom-local', label: 'Local', preset: null, baseUrl: 'http://127.0.0.1:9999', auth: 'bearer',
      models: { opus: 'm', sonnet: 'm', haiku: 'm', subagent: 'm' }, contextWindow: null, linkClaude: false,
    });
    const registry: Record<string, ProviderEntry> = { claude: PROVIDERS.claude, glm: PROVIDERS.glm, 'custom-claude-2': custom, 'custom-local': local };
    const readiness = vi.fn(async (entry: ProviderEntry, mode: 'session' | 'own' = 'session') =>
      (await agentModesFor(entry, { ready: async () => null, sandbox: async () => null }))[mode]);
    const handlers = createParleyAgentsHandlers(home, {
      runs: createAgentRuns({ db: openMemoryDb(), home, execute: vi.fn() }),
      providers: async () => registry, ready: async () => null, projectKnown: p => p === project,
      session: { readiness, dispatcher: board.dispatcher },
    });
    const run = (over: Partial<Params<'agents.runNow'>> = {}) => {
      const input = METHODS['agents.runNow'].parse({
        stem: 'fixer', workId: work.work.id, projectPath: project, provider: 'claude', accept: ['run', 'card'], task: 'Fix the bug', ...over,
      });
      return (handlers['agents.runNow'] as unknown as (p: Params<'agents.runNow'>) => Promise<Result<'agents.runNow'>>)(input);
    };
    const snapshot = () => board.backlog['backlog.get']({ projectPath: project });
    return { ...board, readiness, run, snapshot };
  }

  it('Run агента own — карточка и запись диспетчера без worktree даже в хранилище git', async () => {
    const t = await ownRun();
    const card = await t.run();
    if (card.kind !== 'card') throw new Error('Expected a card');
    expect(t.readiness).toHaveBeenCalledWith(PROVIDERS.claude, 'own');
    expect(t.store.get(card.dispatchId)).toMatchObject({ target: { kind: 'role', role: 'parley:fixer' }, worktree: false, state: 'waiting' });
    // Агент session в том же проекте по-прежнему получает worktree: правило касается только own.
    const session = await t.run({ stem: 'reviewer' });
    if (session.kind !== 'card') throw new Error('Expected a card');
    expect(t.store.get(session.dispatchId)).toMatchObject({ worktree: true });
  });

  it('Claude по подписке без токена агентов — отказ с советом до карточки; агент session идёт как прежде', async () => {
    const t = await ownRun();
    await clearSecret('claude-token');
    await expect(t.run()).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('Run "claude setup-token" once') });
    expect((await t.snapshot()).file.exists).toBe(false);
    expect(t.store.listProject(project)).toEqual([]);
    expect(await t.run({ stem: 'reviewer' })).toMatchObject({ kind: 'card' });
  });

  it('GLM для агента own (12.5) — карточка и запись диспетчера без worktree', async () => {
    const t = await ownRun();
    await clearSecret('claude-token');
    const card = await t.run({ provider: 'glm' });
    if (card.kind !== 'card') throw new Error('Expected a card');
    expect(t.store.get(card.dispatchId)).toMatchObject({ provider: 'glm', worktree: false });
  });

  it.each(['custom-local', 'custom-claude-2'])('%s для агента own — отказ до карточки', async provider => {
    const t = await ownRun();
    await expect(t.run({ provider })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('cannot work in a separate copy') });
    expect((await t.snapshot()).file.exists).toBe(false);
    expect(t.store.listProject(project)).toEqual([]);
  });

  it('без accept run и card — отказ, как у session', async () => {
    const t = await ownRun();
    await expect(t.run({ accept: [] })).rejects.toMatchObject({ code: 'bad_request' });
    expect((await t.snapshot()).file.exists).toBe(false);
  });
});

describe('проект в базе и окно без flowTasksV1', () => {
  it('ни один записывающий метод доски не доходит до диспетчера, резерв не создаётся; новый метод закрыт сразу', async () => {
    const env = await setup();
    const row = await env.methods['board.dispatch.delegate']!(env.params);
    const { id } = await openTaskProject(workDb(), project);
    workDb().prepare("UPDATE task_projects SET mode = 'db', task_seq = 1, generation = generation + 1 WHERE id = ?").run(id);
    const { task } = await createTask(workDb(), { projectId: id, commandId: 'c-1', actor: 'human', generation: 1 }, { title: 'Stored' });
    const spy = Object.fromEntries(['delegate', 'startRule', 'cancel', 'startNow', 'retry', 'keepWaiting', 'clear'].map((name) => [name, vi.fn(() => null)]));
    const handlers = createBoardDispatchHandlers({ dispatcher: { ...env.dispatcher, ...spy } as never, get: (rowId) => env.store.get(rowId) });
    const writers = Object.keys(METHODS).filter((name) => name.startsWith('board.dispatch.') && !['board.dispatch.list', 'board.dispatch.resultDiff'].includes(name));
    const params = (name: string): object[] => name === 'board.dispatch.delegate' ? [{ ...env.params, cardId: task.number }]
      : name === 'board.dispatch.startRule' ? [{ projectPath: project, cardId: task.number }, { cardId: task.number }] : [{ rowId: row.id }];
    expect(writers).toHaveLength(7);
    for (const name of writers) for (const input of params(name)) for (const request of [requestOf(), { client: { features: new Set() } }, undefined]) {
      await expect((handlers as Record<string, AnyHandler>)[name]!(input as never, request as never), name).rejects.toMatchObject({ code: 'conflict', data: { code: 'backlog-moved' } });
    }
    for (const call of Object.values(spy)) expect(call).not.toHaveBeenCalled();
    expect(workDb().prepare('SELECT COUNT(*) AS n FROM task_runs').get()).toEqual({ n: 0 });
    expect(await (handlers['board.dispatch.list'] as AnyHandler)({ projectPath: project } as never, requestOf())).toHaveLength(1);
    // Окно с признаком до диспетчера доходит.
    await expect((handlers['board.dispatch.cancel'] as AnyHandler)({ rowId: row.id } as never, { client: { features: new Set([FLOW_TASKS_FEATURE]) } } as never)).rejects.toMatchObject({ code: 'not_found' });
    expect(spy['cancel']).toHaveBeenCalledOnce();
    closeWorkDb();
  });
});
