import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARD_START_DELAY_MS, BOARD_ATTEMPTS_MAX, BOARD_WAITING_MAX, PROVIDERS, agentFileText, agentsDir, createWork, openMemoryDb, readBoardItems, updateBacklogItem } from '@parley/core';
import { METHODS, dispatchView } from '@parley/protocol';
import type { BoardDispatchMethodName, BoardDispatchMethodResults, Params, Result } from '@parley/protocol';
import { isRemoteForbidden } from '@parley/protocol/remote';
import { createDispatchStore } from '../board/dispatch-store.js';
import { remoteMayReceive } from '../client.js';
import { createBoardDispatcher } from '../board/dispatcher.js';
import type { BoardDispatcher } from '../board/dispatcher.js';
import { createParleyAgentsHandlers, dispatchAgentCard } from './parley-agents.js';
import type { AgentModeStatus } from '../parley-agents/agent-modes.js';
import { createAgentRuns } from '../parley-agents/runs.js';
import { createBacklogHandlers } from './backlog.js';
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
  const store = createDispatchStore(openMemoryDb());
  const dispatcher = createBoardDispatcher({
    store,
    sessions: { create: vi.fn(), launch: vi.fn(), close: vi.fn() } as never,
    take: vi.fn(),
    readCards: async (p) => (await readBoardItems(p)).items,
    returnCard: async () => true,
    readMap: vi.fn(),
    markReview: vi.fn(),
    limits: vi.fn(),
    roleTitle: async () => 'Executor',
    recipeName: async (_p: string, id: string) => (id === 'builtin:plan-build' ? 'Plan and build' : null),
    leanAgents: async () => false,
    notify: () => {},
  } as never);
  const changed: string[] = [];
  dispatcher.onChanged((p) => changed.push(p));
  const base = dispatcher.cardChanged.bind(dispatcher);
  const guarded: BoardDispatcher = {
    ...dispatcher,
    cardChanged: (p, id) => { if (cardChangedThrows) throw new Error('boom'); base(p, id); },
  };
  const methods = createBoardDispatchHandlers({ dispatcher, get: (id) => store.get(id) }) as DispatchHandlers;
  const backlog = createBacklogHandlers(undefined, guarded);
  return { store, dispatcher, methods, backlog, changed };
}

/** Handlers of the method table, each with its real result type; `[]` access stays `| undefined` for the tests' `!`. */
type DispatchHandlers = { [K in BoardDispatchMethodName]: (params: unknown) => Promise<BoardDispatchMethodResults[K]> } & Record<string, ((params: unknown) => Promise<never>) | undefined>;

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

  it('list skips a record that does not fit the schema and keeps the rest', async () => {
    const env = await setup();
    const lines: string[] = [];
    const methods = createBoardDispatchHandlers({ dispatcher: env.dispatcher, get: (id) => env.store.get(id), log: (l) => lines.push(l) }) as DispatchHandlers;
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

  it('a failing cardChanged never changes the answer of the backlog method', async () => {
    const { backlog, params } = await setup(build(true));
    const snapshot = await backlog['backlog.move']({ projectPath: project, id: params.cardId, to: 'done', version: (await backlog['backlog.get']({ projectPath: project })).version });
    expect(snapshot.items.find((item) => item.id === params.cardId)?.state).toBe('done');
  });

  it('the phone gets neither the methods nor the change event', () => {
    for (const name of ['board.dispatch.list', 'board.dispatch.delegate', 'board.dispatch.cancel', 'board.dispatch.startNow', 'board.dispatch.retry', 'board.dispatch.keepWaiting', 'board.dispatch.clear']) expect(isRemoteForbidden(name), name).toBe(true);
    expect(remoteMayReceive({ event: 'board.dispatch.changed', data: { projectPath: project } })).toBe(false);
  });
});

describe('agents.runNow session cards', () => {
  async function sessionRun() {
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
      providers: async () => ({ claude: PROVIDERS.claude }), ready, projectKnown: p => p === project,
      session: { readiness, dispatcher: board.dispatcher },
    });
    const params: Params<'agents.runNow'> = {
      stem: 'reviewer', workId: work.work.id, projectPath: project, provider: 'claude', model: 'sonnet',
      accept: ['run', 'card'], task: 'x'.repeat(125) + '\nReview the change.',
    };
    const run = (over: Partial<typeof params> = {}) => {
      const input = METHODS['agents.runNow'].parse({ ...params, ...over });
      return (handlers['agents.runNow'] as unknown as (p: Params<'agents.runNow'>) => Promise<Result<'agents.runNow'>>)(input);
    };
    const snapshot = () => board.backlog['backlog.get']({ projectPath: project });
    return { ...board, params, ready, readiness, run, snapshot };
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
    expect(conflict?.reason).toMatchObject({ code: 'conflict', message: expect.stringContaining(card.cardId) });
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
    const before = Date.now();
    const card = await dispatchAgentCard(t.dispatcher, {
      projectPath: project, workId: t.params.workId, agentId: 'parley:reviewer', task: 'Scheduled review', provider: 'claude',
    }, { trigger: 'schedule', scheduleId: 'daily', start: 'countdown', beforeInsert: () => {} });
    const row = t.store.get(card.dispatchId);
    expect(row).toMatchObject({ trigger: 'schedule', scheduleId: 'daily', workId: t.params.workId, state: 'waiting', cardId: card.cardId });
    expect(Date.parse(row!.startAt)).toBeGreaterThanOrEqual(before + BOARD_START_DELAY_MS);
    expect((await t.snapshot()).items).toMatchObject([{ id: card.cardId, state: 'backlog', details: 'Scheduled review' }]);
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
