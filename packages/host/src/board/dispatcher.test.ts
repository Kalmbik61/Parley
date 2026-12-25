import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_ATTEMPTS_MAX, BOARD_BUDGET_RECHECK_MS, BOARD_FINISHED_PER_CARD, BOARD_LEASE_IDLE_MS, BOARD_READ_FAILURES_MAX, BOARD_REPORT_GRACE_MS, BOARD_RETRIES_MAX, BOARD_RETURN_TRIES_MAX,
  BOARD_START_DELAY_MS, BOARD_START_SPACING_MS, BOARD_STARTS_PER_HOUR, BOARD_TICK_MS, BOARD_WAIT_MAX_MS, BOARD_WAKE_DELAY_MS,
  DEFAULT_RESOURCE_LIMITS, ResourceDeniedError, RoleChoiceError, SharedStateError, addRoom, addSession, aliveRunsList, isRoomArchived, openMemoryDb,
  plannedWorktree, roleFromId, startText, transitionSession,
} from '@parley/core';
import type { BoardItem, DispatchRow, ParsedAgent, ResourceLimits, WorkMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { hostText, storedHostText, type HostText } from '../host-text.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import { scheduleFingerprint } from '../parley-agents/schedule-fingerprint.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import type { SessionLive } from '../activity/activity-service.js';
import type { CreateSessionInput, CreatedSession, LaunchOutcome } from '../sessions/sessions-service.js';
import type { StartRecipeInput, StartRecipeResult } from '../recipes/start-recipe.js';
import { createDispatchStore } from './dispatch-store.js';
import { createBoardDispatcher } from './dispatcher.js';

const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const CARD_PROJECT = '/projects/app';
const WORK_PROJECT = '/projects/app';
const WORK = 'w-0042';

/** Отказ бюджета в `launch` — форма из задачи 1.5 (`refuseLaunch` в sessions-service.ts). */
const budgetRefusal = (): HostError =>
  new HostError('conflict', 'session limit reached', { code: 'resource-budget', reason: 'concurrent', scope: 'work', limit: 24, used: 24 });

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

function setup(options: {
  limits?: Partial<ResourceLimits>; scheduling?: boolean; lean?: boolean;
  removeOwnCopy?: import('./dispatcher.js').OwnCopyIo['remove'];
} = {}) {
  let clock = T0;
  const db = openMemoryDb();
  const store = createDispatchStore(db, () => clock);
  const schedules = createScheduleStore(db, () => clock);
  const readAgent = vi.fn<() => Promise<ParsedAgent | null>>(async () => null);
  const runModel = vi.fn<(role: string, provider: string, choice: string | null) => Promise<string | null>>(async (_role, _provider, choice) => choice);
  const events: string[] = [];
  const cards: BoardItem[] = [
    { id: 'b-012', title: 'Update zod', details: 'Fix the types.', checked: false, section: null, state: 'backlog' },
  ];
  const card = (): BoardItem => cards[0]!;
  let next = 900;
  let limits: ResourceLimits = { ...DEFAULT_RESOURCE_LIMITS, ...options.limits };
  // Одна карта работы на тест: create, launch и close меняют её функциями ядра — строки сессий настоящей формы.
  const work: WorkMap = {
    schemaVersion: 2,
    work: { id: WORK, title: 'w', goal: '', status: 'active', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() },
    sessions: [],
    rooms: [],
  };
  const map = (): WorkMap => ({
    ...structuredClone(work),
    ...(recent > 0 ? { resources: { seq: 0, spawned: 0, spawnedByRoom: {}, attempts: [], recent: Array.from({ length: recent }, () => ({ kind: 'session' as const, at: new Date(clock).toISOString(), room: null })) } } : {}),
  });
  let recent = 0;
  const hooks = {
    create: async (input: CreateSessionInput): Promise<void> => { void input; },
    launch: async (): Promise<LaunchOutcome> => 'started',
    take: async (): Promise<void> => undefined,
    move: async (): Promise<void> => undefined,
    readFails: 0,
    onReadMap: (): void => undefined,
    /** Чтение карты ждёт этого обещания: тик задерживается посреди разбора сроков. */
    mapGate: null as Promise<void> | null,
    onReadCards: (): void => undefined,
  };
  const created: CreateSessionInput[] = [];
  const closed: SessionRef[] = [];
  const notices: { cardId: string; text: string; ru: string }[] = [];
  const sessions = {
    create: vi.fn(async (input: CreateSessionInput): Promise<CreatedSession> => {
      events.push('create');
      created.push(input);
      await hooks.create(input);
      const session = addSession(work, {
        provider: input.provider, label: input.label, task: input.task, origin: 'board',
        ...(input.role === undefined ? {} : { role: input.role }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.scheduledAgent === undefined ? {} : { scheduledAgent: input.scheduledAgent }),
      });
      session.id = `s-${next++}`;
      return { projectPath: input.projectPath, workId: input.workId!, sessionId: session.id };
    }),
    launch: vi.fn(async (ref: SessionRef): Promise<LaunchOutcome> => {
      events.push(`launch ${ref.sessionId}`);
      const outcome = await hooks.launch();
      if (outcome === 'started') transitionSession(work, ref.sessionId, 'active');
      return outcome;
    }),
    close: vi.fn(async (ref: SessionRef): Promise<void> => {
      events.push(`close ${ref.sessionId}`);
      closed.push(ref);
      transitionSession(work, ref.sessionId, 'closed');
    }),
  };
  const take = vi.fn(async (input: Parameters<typeof import('../backlog/take-card.js').takeCard>[0]) => {
    events.push('take');
    await hooks.take();
    const target = input.target as { workId: string; sessionId?: string; roomId?: string };
    const item = cards.find((candidate) => candidate.id === input.id)!;
    item.taken = `${target.workId}/${target.sessionId ?? target.roomId}`;
    item.state = 'in-progress';
    return [];
  });
  const moveCard = vi.fn(async (_path: string, id: string, to: 'backlog') => {
    // Р12: карточка возвращается ДО записи итога — запись в этот момент ещё `starting`.
    events.push(`move ${id} ${to} (row ${store.listProject(CARD_PROJECT)[0]?.state})`);
    await hooks.move();
    delete card().taken;
    card().state = 'backlog';
  });
  /** Форма `returnTakenCard`: чужую, закрытую или пропавшую карточку не трогает; `moveCard` — сам перенос. */
  const returnCard = vi.fn(async (path: string, id: string, runRef: string): Promise<boolean> => {
    const item = cards.find((candidate) => candidate.id === id);
    if (item === undefined || item.checked || item.taken !== runRef) return true;
    await moveCard(path, id, 'backlog');
    return true;
  });
  const markReview = vi.fn(async (_path: string, ids: string[]) => {
    for (const id of ids) if (id === card().id) card().state = 'review';
  });
  const activity = new Map<string, SessionLive>();
  const letters = new Map<string, number>();
  const held = new Set<string>();
  /** Команда ключа: живые сессии с `recipeStart.key` берутся на свои строки, недостающие создаются (как sg-98, 5.6). */
  const teamFor = (key: string, rows: number): string[] => {
    const ids: string[] = [];
    for (let row = 0; row < rows; row += 1) {
      const alive = work.sessions.find((one) => one.recipeStart?.key === key && one.recipeStart.row === row && one.lifecycle !== 'closed');
      if (alive !== undefined) {
        ids.push(alive.id);
        continue;
      }
      const session = addSession(work, { provider: 'claude', label: '', task: 'member', recipeStart: { key, row, at: new Date(clock).toISOString() } });
      session.id = `s-${next++}`;
      ids.push(session.id);
    }
    return ids;
  };
  const recipeHooks = {
    start: async (input: StartRecipeInput): Promise<void> => { void input; },
    archive: async (): Promise<void> => undefined,
  };
  const startRecipe = vi.fn(async (input: StartRecipeInput): Promise<StartRecipeResult> => {
    events.push('start');
    await recipeHooks.start(input);
    const key = input.key!;
    const answer = (roomId: string, members: string[], existing: boolean): StartRecipeResult => ({
      workId: WORK, roomId, leadSessionId: members[0]!, sessionIds: members, recipeId: input.recipeId, mode: 'verified', existing,
    });
    const ready = work.rooms.find((room) => room.start?.key === key && !isRoomArchived(room));
    if (ready !== undefined) return answer(ready.id, [...ready.members], true);
    const members = teamFor(key, 4);
    const room = addRoom(work, { title: input.title ?? 'room', creator: 'human', ownerId: null, members, lead: members[0]! });
    room.start = { by: 'board', key };
    return answer(room.id, members, false);
  });
  const archiveRoom = vi.fn(async (_path: string, _workId: string, roomId: string): Promise<void> => {
    events.push(`archive ${roomId}`);
    await recipeHooks.archive();
    work.rooms.find((room) => room.id === roomId)!.archivedAt = new Date(clock).toISOString();
  });
  const dispatcher = createBoardDispatcher({
    store,
    ...(options.scheduling ? { rules: { schedules, readAgent, changed: vi.fn() } } : {}),
    ...(options.removeOwnCopy === undefined ? {} : { ownCopy: { remove: options.removeOwnCopy } }),
    sessions,
    take,
    readCards: async () => {
      hooks.onReadCards();
      return cards.map((item) => ({ ...item }));
    },
    returnCard,
    heldOf: (ref) => held.has(ref.sessionId),
    runModel,
    agentName: (stem) => (stem === 'reviewer' ? 'Code reviewer' : null),
    readMap: async () => {
      hooks.onReadMap();
      if (hooks.mapGate !== null) await hooks.mapGate;
      if (hooks.readFails > 0) {
        hooks.readFails -= 1;
        throw new Error('database is locked');
      }
      return map();
    },
    limits: async () => limits,
    roleTitle: async (_path, role) => (role === 'builtin:executor' ? 'Executor' : role === 'parley:reviewer' ? 'Reviewer' : null),
    startRecipe,
    recipeName: async (_path, recipeId) => (recipeId === 'builtin:plan-build' ? 'Plan and build' : recipeId === 'project:long' ? 'L'.repeat(200) : null),
    archiveRoom,
    leanAgents: async () => options.lean ?? false,
    markReview,
    activityOf: (ref) => activity.get(ref.sessionId),
    lastLetterFrom: (ref) => letters.get(ref.sessionId) ?? null,
    notify: (notice: { cardId: string; text: HostText }) => notices.push({ cardId: notice.cardId, text: notice.text.english, ru: notice.text.in('ru') }),
    now: () => clock,
  });
  const delegate = (options: Partial<Parameters<typeof dispatcher.delegate>[0]> = {}) => dispatcher.delegate({
    cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-012', workId: WORK,
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, ...options,
  });
  const delegateRecipe = (recipeId = 'builtin:plan-build', worktree = false) => dispatcher.delegate({
    cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-012', workId: WORK,
    target: { kind: 'recipe', recipeId }, provider: 'claude', model: null, worktree,
  });
  const row = (id: string): DispatchRow => store.get(id)!;
  return {
    runModel, db, store, schedules, readAgent, dispatcher, sessions, take, moveCard, markReview, cards, card, events, created, closed, notices, hooks, delegate, row,
    work, activity, letters, held, returnCard, startRecipe, archiveRoom, recipeHooks, delegateRecipe, teamFor,
    session: (id: string) => work.sessions.find((candidate) => candidate.id === id)!,
    advance(ms: number) { clock += ms; },
    now: () => clock,
    setLimits(patch: Partial<ResourceLimits>) { limits = { ...DEFAULT_RESOURCE_LIMITS, ...patch }; },
    setRecentCreations(n: number) { recent = n; },
  };
}

function scheduledSetup(overrides: Partial<AgentSchedule> = {}, options: { legacy?: boolean; lean?: boolean } = {}) {
  const t = setup({ ...options, scheduling: true });
  const agent = {
    stem: 'reviewer', id: 'parley:reviewer', name: 'Reviewer', description: 'Reviews changes', tools: [],
    instructions: 'Review.', mode: 'session', color: 'slate', hash: 'saved-hash',
  } as const;
  const at = new Date(T0).toISOString();
  const schedule: AgentSchedule = {
    id: 'sc-1', name: 'Daily review', agent: agent.stem, agentHash: agent.hash, projectPath: WORK_PROJECT,
    task: 'Fix the types.\r\nThen review the changes.', provider: 'claude', model: null, workId: WORK,
    kind: 'timer', columnKey: null, everyMinutes: 1440, when: { every: 1440 }, expiresDays: 7,
    state: 'active', pauseReason: null, startWithoutMe: false, maxMinutes: 10, failures: 0,
    nextDueAt: at, expiresAt: new Date(T0 + 86_400_000).toISOString(), createdAt: at, updatedAt: at,
    ...(options.legacy ? {} : { sessionAccess: 'full' }), ...overrides,
  };
  t.readAgent.mockResolvedValue({ status: 'valid', agent: { ...agent, tools: [] } });
  t.schedules.insert(schedule);
  Object.assign(t.card(), { title: 'Fix the types.', details: 'Fix the types.\nThen review the changes.' });
  const enqueue = (worktree = false) => t.delegate({
    trigger: 'schedule', scheduleId: schedule.id, target: { kind: 'role', role: agent.id }, start: 'countdown', worktree,
  });
  return { ...t, agent, schedule, enqueue };
}

function savedStart(t: ReturnType<typeof setup>, row: DispatchRow) {
  if (row.target.kind !== 'role') throw new Error('Expected a session dispatch');
  const name = row.scheduleId === null ? undefined : t.store.scheduleName(row.scheduleId) ?? row.scheduleId;
  return {
    provider: row.provider, label: 'Recovered session', origin: 'board' as const, role: roleFromId(row.target.role),
    task: startText({ ...t.card(), project: 'app' }, 1, row.id, row.trigger, name),
  };
}

it('a schedule without its own model starts with the model of the agent and stays allowed after the agent model changes', async () => {
  const t = scheduledSetup();
  try {
    t.runModel.mockImplementation(async (_role, _provider, choice) => choice ?? 'my-own-model');
    const queued = await t.enqueue();
    expect(queued.model).toBe('my-own-model');
    t.runModel.mockImplementation(async (_role, _provider, choice) => choice ?? 'other-model');
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(queued.id)).toMatchObject({ state: 'running', model: 'my-own-model' });
    expect(t.sessions.create.mock.calls.at(-1)![0]).toMatchObject({ model: 'my-own-model' });
    expect(await t.dispatcher.scheduledStartAllowed(t.sessions.launch.mock.calls[0]![0])).toBe(true);
    expect(t.runModel).toHaveBeenCalledTimes(1);
  } finally {
    t.dispatcher.stop();
    t.db.close();
  }
});

it('a schedule with a model on a vendor without a model choice starts with an empty model', async () => {
  const t = scheduledSetup();
  try {
    t.schedules.update(t.schedules.list()[0]!.id, { model: 'picked-model' });
    t.runModel.mockResolvedValue(null);
    const queued = await t.enqueue();
    expect(queued.model).toBeNull();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(queued.id)).toMatchObject({ state: 'running', model: null });
    expect(await t.dispatcher.scheduledStartAllowed(t.sessions.launch.mock.calls[0]![0])).toBe(true);
  } finally {
    t.dispatcher.stop();
    t.db.close();
  }
});

it.each(['starting', 'running'] as const)('finishes a refused schedule in %s without losing the reason', async phase => {
  const t = scheduledSetup();
  try {
    const queued = await t.enqueue();
    const entered = deferred<void>();
    const launch = deferred<LaunchOutcome>();
    if (phase === 'starting') t.hooks.launch = () => {
      entered.resolve();
      return launch.promise;
    };
    t.advance(BOARD_START_DELAY_MS);
    const tick = t.dispatcher.tick();
    if (phase === 'starting') await entered.promise;
    else await tick;
    const ref = t.sessions.launch.mock.calls[0]![0];
    expect(t.row(queued.id).state).toBe(phase);

    expect(t.dispatcher.refuseScheduledPrompt({ ...ref, projectPath: '/projects/neighbor' }, 'approval')).toBe(false);
    expect(t.dispatcher.refuseScheduledPrompt(ref, 'approval')).toBe(true);
    expect(t.dispatcher.refuseScheduledPrompt(ref, 'question')).toBe(true);
    // An early native request can arrive before sessions.launch has returned.
    launch.resolve('queued');
    await tick;
    await vi.waitFor(() => expect(t.row(queued.id)).toMatchObject({
      state: 'failed', reason: 'asked-approval', detail: 'The scheduled agent’s permission request was denied.',
    }));
    expect(t.sessions.close.mock.calls).toEqual([[ref]]);
    expect(t.card()).toMatchObject({ state: 'backlog' });
    expect(t.notices).toEqual([]);
  } finally {
    t.dispatcher.stop();
    t.db.close();
  }
});

it.each(['starting', 'running'] as const)('fails a timed-out Session in %s after the process exits', async phase => {
  const t = scheduledSetup();
  const entered = deferred<void>();
  const launched = deferred<LaunchOutcome>();
  const exited = deferred<void>();
  try {
    const queued = await t.enqueue();
    if (phase === 'starting') t.hooks.launch = () => {
      entered.resolve();
      return launched.promise;
    };
    t.advance(BOARD_START_DELAY_MS);
    const tick = t.dispatcher.tick();
    if (phase === 'starting') await entered.promise;
    else await tick;
    const ref = t.sessions.launch.mock.calls[0]![0];
    const close = t.sessions.close.getMockImplementation()!;
    t.sessions.close.mockImplementationOnce(async (candidate) => {
      await exited.promise;
      await close(candidate);
    });

    const timeout = hostText('boardScheduledStartupTimeout', { seconds: 20 });
    expect(t.dispatcher.failScheduledStartup({ ...ref, projectPath: '/projects/neighbor' }, timeout)).toBe(false);
    expect(t.row(queued.id).state).toBe(phase);
    expect(t.dispatcher.failScheduledStartup(ref, timeout)).toBe(true);
    expect(t.dispatcher.refuseScheduledPrompt(ref, 'approval')).toBe(true);
    await vi.waitFor(() => expect(t.sessions.close).toHaveBeenCalledTimes(1));
    expect(t.card()).toMatchObject({ state: 'in-progress' });
    expect(t.row(queued.id)).toMatchObject({ state: 'returning', reason: 'start-failed' });

    launched.resolve('queued');
    await tick;
    exited.resolve();
    await vi.waitFor(() => expect(t.row(queued.id)).toMatchObject({
      state: 'failed', reason: 'start-failed',
      detail: 'The scheduled session showed no sign of readiness or work within 20 seconds after launch.',
    }));
    expect(storedHostText(t.row(queued.id).detailText)?.in('ru')).toContain('за 20 с');
    expect(t.sessions.close.mock.calls).toEqual([[ref]]);
    expect(t.card()).toMatchObject({ state: 'backlog' });
    expect(t.notices).toEqual([]);
  } finally {
    launched.resolve('queued');
    exited.resolve();
    t.dispatcher.stop();
    t.db.close();
  }
});

it('refuses a scheduled own session without the session marker and waits for exit before removing the copy', async () => {
  const remove = vi.fn(async () => undefined);
  const t = setup({ removeOwnCopy: remove });
  const exited = deferred<void>();
  try {
    const run = await t.delegate({ trigger: 'run', target: { kind: 'role', role: 'parley:reviewer' } });
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const ref = t.sessions.launch.mock.calls[0]![0];
    t.store.update(run.id, { copyPath: '/copies/own-test' });
    expect(t.dispatcher.refuseScheduledPrompt(ref, 'question')).toBe(false); // Ordinary own run.
    t.store.update(run.id, { trigger: 'schedule', scheduleId: 'removed-timer' });
    expect(t.dispatcher.failScheduledStartup(ref, hostText('boardScheduledStartupTimeout', { seconds: 20 }))).toBe(false);
    t.sessions.close.mockImplementationOnce(() => exited.promise);

    expect(t.dispatcher.refuseScheduledPrompt(ref, 'question')).toBe(true);
    expect(t.dispatcher.refuseScheduledPrompt(ref, 'approval')).toBe(true);
    await vi.waitFor(() => expect(t.sessions.close).toHaveBeenCalledTimes(1));
    expect(remove).not.toHaveBeenCalled();
    exited.resolve();
    await vi.waitFor(() => expect(t.row(run.id)).toMatchObject({ state: 'failed', reason: 'asked-question' }));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(t.notices).toEqual([]);
  } finally {
    exited.resolve();
    t.dispatcher.stop();
    t.db.close();
  }
});

describe('scheduled board cards', () => {
  it('rejects a Session timer without saved consent even if startWithoutMe was enabled', async () => {
    const t = scheduledSetup({ startWithoutMe: true }, { legacy: true });
    await expect(t.enqueue()).rejects.toMatchObject({ code: 'conflict' });
    expect(t.store.listByState(['waiting'])).toEqual([]);
  });

  it('still accepts an Own timer without Session consent', async () => {
    const t = scheduledSetup({}, { legacy: true });
    t.readAgent.mockResolvedValue({ status: 'valid', agent: { ...t.agent, mode: 'own', tools: [] } });
    await expect(t.enqueue()).resolves.toMatchObject({ state: 'waiting' });
  });

  it.each(['waiting', 'retry', 'queued', 'starting', 'unbound'] as const)(
    'rejects a legacy %s dispatch with or without later consent', async (phase) => {
      for (const resaved of [false, true]) {
        const t = scheduledSetup();
        const row = await t.enqueue();
        t.schedules.update(t.schedule.id, { sessionAccess: null });
        const prompt = scheduleFingerprint(t.schedules.get(t.schedule.id)!);
        if (resaved) t.schedules.update(t.schedule.id, { sessionAccess: 'full' });
        const attempts = phase === 'waiting' ? 0 : 1;
        if (phase === 'waiting' || phase === 'retry') {
          t.store.update(row.id, { prompt, attempts, retries: attempts });
          t.advance(BOARD_START_DELAY_MS);
          await t.dispatcher.tick();
          await expect(t.dispatcher.retry(row.id)).rejects.toThrow('Use Run now');
        } else {
          const session = addSession(t.work, { ...savedStart(t, row), scheduledAgent: true });
          const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
          const runRef = `${WORK}/${session.id}`;
          t.store.update(row.id, {
            prompt, attempts, state: phase === 'queued' ? 'running' : 'starting', runRef: phase === 'unbound' ? null : runRef,
          });
          Object.assign(t.card(), { state: 'in-progress', taken: runRef });
          if (phase === 'queued') {
            await expect(t.dispatcher.scheduledStartAllowed(ref, {
              agent: t.agent.stem, agentHash: t.agent.hash, provider: row.provider, model: row.model,
            })).resolves.toBe(false);
            await t.dispatcher.cancelScheduledStart(ref);
          } else {
            await t.dispatcher.recover();
          }
          expect(t.closed).toEqual([ref]);
        }
        expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: 'start-failed' });
        expect(t.sessions.create).not.toHaveBeenCalled();
        expect(t.sessions.launch).not.toHaveBeenCalled();
      }
    },
  );

  it('does not launch or close a human session even if a saved timer row links to it', async () => {
    const t = scheduledSetup();
    const row = await t.enqueue();
    const session = addSession(t.work, { ...savedStart(t, row), origin: 'human' });
    const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
    const runRef = `${WORK}/${session.id}`;
    t.store.update(row.id, { state: 'starting', attempts: 1, runRef });
    Object.assign(t.card(), { state: 'in-progress', taken: runRef });

    await expect(t.dispatcher.scheduledStartAllowed(ref)).resolves.toBe(false);
    await t.dispatcher.recover();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('keeps an ordinary Run of the same Parley role outside the saved timer consent', async () => {
    const t = scheduledSetup({}, { lean: true });
    const row = await t.delegate({ trigger: 'run', target: { kind: 'role', role: t.agent.id } });
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();

    expect(t.row(row.id).state).toBe('running');
    expect(t.created[0]).toMatchObject({ lean: true });
    expect(t.created[0]).not.toHaveProperty('scheduledAgent');
    const ref = t.sessions.launch.mock.calls[0]![0];
    await expect(t.dispatcher.scheduledStartAllowed(ref)).resolves.toBe(false);
  });

  it('keeps a queue refusal while a tick runs between returning the card and closing the session', async () => {
    const t = scheduledSetup();
    const closing = deferred<void>();
    const release = deferred<void>();
    const close = t.sessions.close.getMockImplementation()!;
    t.sessions.close.mockImplementationOnce(async (ref) => {
      closing.resolve();
      await release.promise;
      await close(ref);
    });
    try {
      t.hooks.launch = async () => 'queued';
      const row = await t.enqueue();
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
      expect(t.row(row.id).state).toBe('running');
      const ref = t.sessions.launch.mock.calls[0]![0];
      const problem = hostText('scheduledSessionTrust');
      const refuse = () => t.dispatcher.cancelScheduledStart(ref, problem);
      const refused = refuse();
      let repeated: Promise<void> | undefined;
      try {
        await closing.promise;
        expect(t.card()).toMatchObject({ state: 'backlog' });
        expect(t.card().taken).toBeUndefined();
        await t.dispatcher.tick();
        repeated = refuse();
      } finally {
        release.resolve();
        await refused;
        await repeated;
      }
      expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'start-failed', detail: problem.english });
      await refuse();
      expect(t.sessions.close).toHaveBeenCalledTimes(1);
      expect(t.returnCard).toHaveBeenCalledTimes(1);
      expect(t.notices).toHaveLength(1);
      expect(t.notices[0]?.text).toContain(problem.english);
    } finally {
      t.dispatcher.stop();
      t.db.close();
    }
  });

  it('retries returning a refused card without closing or notifying twice', async () => {
    const t = scheduledSetup();
    try {
      t.hooks.launch = async () => 'queued';
      const row = await t.enqueue();
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
      const ref = t.sessions.launch.mock.calls[0]![0];
      const problem = hostText('scheduledSessionTrust');
      t.hooks.move = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Board is busy'));

      await t.dispatcher.cancelScheduledStart(ref, problem);
      expect(t.row(row.id)).toMatchObject({ state: 'returning', returnTries: 1, detail: problem.english });
      expect(t.card().taken).toBe(`${ref.workId}/${ref.sessionId}`);
      await t.dispatcher.tick();

      expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'start-failed', detail: problem.english });
      expect(t.card().taken).toBeUndefined();
      expect(t.sessions.close.mock.calls).toEqual([[ref]]);
      expect(t.notices).toHaveLength(1);
    } finally {
      t.dispatcher.stop();
      t.db.close();
    }
  });

  it.each([
    { leanAgents: false, name: 'Daily review', header: 'Daily review' },
    { leanAgents: true, name: null, header: 'sc-1' },
    { leanAgents: true, name: '  ', header: 'sc-1' },
  ])('launches a full session after bookkeeping changes (name $name, leanAgents $leanAgents)', async ({ leanAgents, name, header }) => {
    const t = scheduledSetup({ name }, { lean: leanAgents });
    const row = await t.enqueue();
    expect(row.prompt).not.toBe('');
    t.advance(BOARD_START_DELAY_MS);
    t.schedules.update(t.schedule.id, { nextDueAt: new Date(t.now() + 86_400_000).toISOString(), failures: 1 });
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
    expect(t.created[0]!.task).toBe(startText({ ...t.card(), project: 'app' }, 1, row.id, 'schedule', header));
    expect(t.created[0]).toMatchObject({ scheduledAgent: true, lean: false });
    expect(t.created[0]!.task).toContain(t.card().details);
    expect(t.created[0]!.task).not.toContain(row.prompt);
  });

  it.each(['task edit', 'timer rename', 'timer deletion', 'pause', 'expiry', 'mode change', 'edited card', 'legacy row'] as const)(
    'cancels before create after %s and refuses Retry on the same card', async change => {
      const t = scheduledSetup(change === 'expiry' ? { expiresAt: new Date(T0 + BOARD_START_DELAY_MS).toISOString() } : {});
      const row = await t.enqueue();
      if (change === 'task edit') t.schedules.update(t.schedule.id, { task: 'Start a different task.' });
      if (change === 'timer rename') t.schedules.update(t.schedule.id, { name: 'New name' });
      if (change === 'timer deletion') t.schedules.delete(t.schedule.id);
      if (change === 'pause') t.schedules.update(t.schedule.id, { state: 'paused' });
      if (change === 'mode change') t.readAgent.mockResolvedValue({ status: 'valid', agent: { ...t.agent, mode: 'own', hash: 'new-hash', tools: [] } });
      if (change === 'edited card') t.card().details = 'Different board task.';
      if (change === 'legacy row') t.store.update(row.id, { prompt: '' });
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
      expect(t.row(row.id).state).toBe('cancelled');
      expect(t.sessions.create).not.toHaveBeenCalled();
      await expect(t.dispatcher.retry(row.id)).rejects.toThrow('Use Run now');
      expect(t.store.listProject(CARD_PROJECT)).toMatchObject([{ id: row.id, state: 'cancelled' }]);
    },
  );

  it('does not launch if the model changes while taking the card', async () => {
    const t = scheduledSetup();
    const row = await t.enqueue();
    t.hooks.take = async () => { t.schedules.update(t.schedule.id, { model: 'different-model' }); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledOnce();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.sessions.close).toHaveBeenCalledOnce();
    expect(t.card()).toMatchObject({ state: 'backlog' });
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('closes the persisted legacy session and retries returning its card after a write conflict', async () => {
    const t = scheduledSetup();
    const row = await t.enqueue();
    const session = addSession(t.work, savedStart(t, row));
    const runRef = `${WORK}/${session.id}`;
    const human = addSession(t.work, { ...savedStart(t, row), origin: 'human' });
    t.store.update(row.id, { state: 'starting', attempts: 1, runRef });
    Object.assign(t.card(), { state: 'in-progress', taken: runRef });
    t.returnCard.mockRejectedValueOnce(new Error('Board changed'));
    t.advance(Date.parse(t.schedule.expiresAt) - t.now());
    await t.dispatcher.recover();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.closed).toEqual([{ projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id }]);
    expect(t.session(human.id).lifecycle).toBe('pending');
    expect(t.row(row.id)).toMatchObject({ state: 'returning', runRef });
    await t.dispatcher.tick();
    expect(t.card()).toMatchObject({ state: 'backlog' });
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it.each(['human quote', 'legacy profile', 'wrong provider', 'wrong role', 'wrong model', 'ambiguous'] as const)(
    'does not adopt or close an unbound scheduled start with %s', async kind => {
      const t = scheduledSetup();
      const row = await t.enqueue();
      const init = { ...savedStart(t, row), scheduledAgent: true as const };
      if (kind === 'human quote') addSession(t.work, { ...savedStart(t, row), origin: 'human' });
      if (kind === 'legacy profile') addSession(t.work, savedStart(t, row));
      if (kind === 'wrong provider') addSession(t.work, { ...init, provider: 'codex' });
      if (kind === 'wrong role') addSession(t.work, { ...init, role: roleFromId('parley:other') });
      if (kind === 'wrong model') addSession(t.work, { ...init, model: 'different-model' });
      if (kind === 'ambiguous') {
        addSession(t.work, init);
        addSession(t.work, init);
      }
      t.store.update(row.id, { state: 'starting', attempts: 1 });
      t.schedules.update(t.schedule.id, { task: 'Start a different task.' });
      await t.dispatcher.recover();
      expect(t.sessions.launch).not.toHaveBeenCalled();
      expect(t.sessions.close).not.toHaveBeenCalled();
      expect(t.row(row.id)).toMatchObject({ state: 'cancelled', runRef: null });
    },
  );

  it.each([
    { action: 'launches', name: 'Daily review' },
    { action: 'launches', name: null },
    { action: 'closes', name: 'Daily review' },
  ] as const)('$action only the confirmed unbound board session with schedule name $name', async ({ action, name }) => {
    const t = scheduledSetup({ name });
    const row = await t.enqueue();
    const init = { ...savedStart(t, row), scheduledAgent: true as const };
    const session = addSession(t.work, init);
    addSession(t.work, { ...savedStart(t, row), origin: 'human' });
    const other = savedStart(t, { ...row, id: 'bd99' });
    addSession(t.work, { ...other, scheduledAgent: true, task: `${other.task}\n\n${init.task}` });
    t.store.update(row.id, { state: 'starting', attempts: 1 });
    if (action === 'closes') t.schedules.update(t.schedule.id, { task: 'Start a different task.' });
    await t.dispatcher.recover();
    const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
    expect(t.sessions.create).not.toHaveBeenCalled();
    if (action === 'closes') {
      expect(t.closed).toEqual([ref]);
      expect(t.sessions.launch).not.toHaveBeenCalled();
    } else {
      expect(t.sessions.close).not.toHaveBeenCalled();
      expect(t.sessions.launch).toHaveBeenCalledOnce();
      expect(t.sessions.launch).toHaveBeenCalledWith(ref, 'launch', { by: 'board' });
    }
    expect(t.row(row.id)).toMatchObject({
      state: action === 'closes' ? 'cancelled' : 'running', runRef: `${WORK}/${session.id}`,
    });
  });

  describe.each(['queue', 'bound recovery', 'unbound recovery'] as const)('scheduled task validation at %s', phase => {
    it.each(['header substitution', 'instruction before the first blank line'] as const)('rejects %s', async change => {
      const t = scheduledSetup();
      const row = await t.enqueue();
      const init = savedStart(t, row);
      const task = change === 'header substitution' ? init.task.replace('Daily review', 'Different schedule')
        : init.task.replace('\n\n', '\nUnapproved instructions.\n\n');
      const session = addSession(t.work, { ...init, task, scheduledAgent: true });
      const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
      const runRef = phase === 'unbound recovery' ? null : `${WORK}/${session.id}`;
      t.store.update(row.id, { state: 'starting', attempts: 1, runRef });
      if (runRef !== null) Object.assign(t.card(), { state: 'in-progress', taken: runRef });

      if (phase === 'queue') {
        await expect(t.dispatcher.scheduledStartAllowed(ref)).resolves.toBe(false);
      } else {
        transitionSession(t.work, session.id, 'active');
        await t.dispatcher.recover();
        expect(t.row(row.id)).toMatchObject({ state: 'cancelled', runRef });
        expect(t.sessions.launch).not.toHaveBeenCalled();
        expect(t.sessions.close).not.toHaveBeenCalled();
      }
    });
  });

  describe.each(['queue', 'bound recovery', 'unbound recovery'] as const)('scheduled worktree validation at %s', phase => {
    it.each([
      { name: 'allows a worktree plan before the directory exists', worktree: true, saved: 'plan', allowed: true },
      { name: 'allows the project directory when selected', worktree: false, saved: 'null', allowed: true },
      { name: 'rejects a deleted worktree field', worktree: true, saved: 'missing', allowed: false },
      { name: 'rejects a worktree replaced with null', worktree: true, saved: 'null', allowed: false },
      { name: 'rejects a worktree added to a project-directory run', worktree: false, saved: 'plan', allowed: false },
    ])('$name', async ({ worktree, saved, allowed }) => {
      const t = scheduledSetup();
      const row = await t.enqueue(worktree);
      const session = addSession(t.work, { ...savedStart(t, row), scheduledAgent: true });
      if (saved === 'plan') session.worktree = plannedWorktree(WORK_PROJECT, WORK, session.id, 'main', '/worktrees');
      if (saved === 'missing') Reflect.deleteProperty(session, 'worktree');
      const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
      const sessionKey = `${WORK}/${session.id}`;
      const runRef = phase === 'unbound recovery' ? null : sessionKey;
      t.store.update(row.id, { state: phase === 'queue' ? 'running' : 'starting', attempts: 1, runRef });
      if (runRef !== null) Object.assign(t.card(), { state: 'in-progress', taken: runRef });

      if (phase === 'queue') {
        await expect(t.dispatcher.scheduledStartAllowed(ref)).resolves.toBe(allowed);
      } else {
        await t.dispatcher.recover();
        expect(t.row(row.id)).toMatchObject({ state: allowed ? 'running' : 'cancelled', runRef: allowed ? sessionKey : runRef });
        expect(t.sessions.launch).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(t.sessions.close).not.toHaveBeenCalled();
      }
    });
  });

  it.each(['unchanged', 'task edit', 'session task edit', 'released ownership', 'review'] as const)(
    'checks the card at launch after reading the agent with %s', async change => {
      const t = scheduledSetup();
      const row = await t.enqueue();
      const session = addSession(t.work, { ...savedStart(t, row), scheduledAgent: true });
      const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: session.id };
      const runRef = `${WORK}/${session.id}`;
      t.store.update(row.id, { state: 'running', attempts: 1, runRef });
      Object.assign(t.card(), { state: 'in-progress', taken: runRef });

      const entered = deferred<void>();
      const agentRead = deferred<ParsedAgent>();
      t.readAgent.mockImplementationOnce(() => {
        entered.resolve();
        return agentRead.promise;
      });
      const allowed = t.dispatcher.scheduledStartAllowed(ref);
      await entered.promise;
      if (change === 'task edit') t.card().details = 'Different board task.';
      if (change === 'session task edit') t.session(session.id).task += '\nUnapproved instructions.';
      if (change === 'released ownership') delete t.card().taken;
      if (change === 'review') t.card().state = 'review';
      agentRead.resolve({ status: 'valid', agent: { ...t.agent, tools: [] } });
      await expect(allowed).resolves.toBe(change === 'unchanged');
    },
  );
});

describe('column review lifecycle', () => {
  it('keeps the review waiting through reconcile, launches without taking and leaves the card when the reviewer closes', async () => {
    const t = setup();
    Object.assign(t.card(), { state: 'review', taken: WORK + '/s-014' });
    const row = await t.delegate({ trigger: 'rule:review', scheduleId: 'review', prompt: 'Review the diff' });
    t.dispatcher.cardChanged(CARD_PROJECT, row.cardId);
    await new Promise(resolve => setImmediate(resolve));
    expect(t.row(row.id).state).toBe('waiting');
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.created[0]?.task).toContain('Review the diff');
    expect(t.row(row.id).state).toBe('running');
    t.dispatcher.cardChanged(CARD_PROJECT, row.cardId);
    await new Promise(resolve => setImmediate(resolve));
    expect(t.row(row.id).state).toBe('running');
    transitionSession(t.work, 's-900', 'closed');
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'session-closed' });
    expect(t.card()).toMatchObject({ state: 'review', taken: WORK + '/s-014' });
    expect(t.take).not.toHaveBeenCalled();
    expect(t.returnCard).not.toHaveBeenCalled();
  });

  it.each(['countdown', 'create', 'pre-launch'])('cancels a review when the card leaves during %s', async phase => {
    const t = setup();
    Object.assign(t.card(), { state: 'review', taken: WORK + '/s-014' });
    const row = await t.delegate({ trigger: 'rule:review', scheduleId: 'review' });
    if (phase === 'countdown') t.card().state = 'in-progress';
    if (phase === 'create') t.hooks.create = async () => { t.card().state = 'in-progress'; };
    if (phase === 'pre-launch') t.hooks.onReadMap = () => {
      if (t.created.length) t.card().state = 'in-progress';
    };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('cancelled');
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.take).not.toHaveBeenCalled();
    expect(t.returnCard).not.toHaveBeenCalled();
  });
});

describe('board dispatcher: delegate and start', () => {
  it('Delegate → через 120 с create с launchBy и deferLaunch, затем взятие, затем launch; запись running', async () => {
    const t = setup();
    const row = await t.delegate();
    expect(row).toMatchObject({ state: 'waiting', attempts: 0, startAt: new Date(T0 + BOARD_START_DELAY_MS).toISOString() });

    t.advance(BOARD_START_DELAY_MS - 1);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();

    t.advance(1);
    await t.dispatcher.tick();
    expect(t.events).toEqual(['create', 'take', 'launch s-900']);
    expect(t.created[0]).toMatchObject({
      projectPath: WORK_PROJECT, workId: WORK, provider: 'claude', label: `b-012 · Executor · ${row.id}-1`, parent: null,
      launchBy: 'board', deferLaunch: true, role: { source: 'builtin', name: 'executor' }, worktree: false, lean: false,
    });
    expect(t.created[0]).not.toHaveProperty('model');
    expect(t.created[0]!.task).toContain(`board record ${row.id}-1`);
    expect(t.created[0]!.task).toContain('Board card b-012 (app): Update zod');
    expect(t.take).toHaveBeenCalledWith({
      projectPath: CARD_PROJECT, id: 'b-012', target: { projectPath: WORK_PROJECT, workId: WORK, sessionId: 's-900' },
    });
    expect(t.row(row.id)).toMatchObject({ state: 'running', attempts: 1, retries: 0, runRef: `${WORK}/s-900`, lastSeenAt: new Date(t.now()).toISOString() });
    expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(1);
  });

  it('Run с start: now готов к ближайшему тику без отсчёта', async () => {
    const t = setup();
    const row = await t.delegate({ trigger: 'run', start: 'now', target: { kind: 'role', role: 'parley:reviewer' } });
    expect(row).toMatchObject({ trigger: 'run', scheduleId: null, startAt: new Date(T0).toISOString() });
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
    expect(t.created[0]).toMatchObject({ role: { source: 'parley', name: 'reviewer' }, worktree: false });
    expect(t.created[0]!.task).toContain('Started from the Agents tab');
  });

  it('Start now снимает паузу', async () => {
    const t = setup();
    const row = await t.delegate();
    expect(t.dispatcher.startNow(row.id)?.startAt).toBe(new Date(T0).toISOString());
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
  });

  it('Cancel до срока — create не зовётся', async () => {
    const t = setup();
    const row = await t.delegate();
    expect(t.dispatcher.cancel(row.id)?.state).toBe('cancelled');
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
  });

  it('Delegate отказывает: карточка взята, уже есть живая запись', async () => {
    const t = setup();
    await t.delegate();
    await expect(t.delegate()).rejects.toMatchObject({ code: 'conflict' });
    const u = setup();
    u.card().taken = `${WORK}/s-1`;
    u.card().state = 'in-progress';
    await expect(u.delegate()).rejects.toMatchObject({ code: 'conflict' });
  });

  it('B1: launch бросает resource-budget — карточка в Backlog до записи итога, сессия закрыта, waiting: limit-work, attempts прежний, retries = 1', async () => {
    const t = setup();
    t.hooks.launch = async () => { throw budgetRefusal(); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.events).toEqual(['create', 'take', 'launch s-900', 'move b-012 backlog (row starting)', 'close s-900']);
    expect(t.card().taken).toBeUndefined();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0, retries: 1 });
    expect(t.notices).toEqual([]);
  });

  it('N2: пять отказов resource-budget подряд — пять create, затем failed: retries-used и одно уведомление; шестого create нет', async () => {
    const t = setup();
    t.hooks.launch = async () => { throw budgetRefusal(); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    const attemptsAfter: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      await t.dispatcher.tick();
      attemptsAfter.push(t.row(row.id).attempts);
      t.advance(BOARD_TICK_MS);
    }
    expect(t.sessions.create).toHaveBeenCalledTimes(BOARD_RETRIES_MAX);
    expect(t.closed).toHaveLength(BOARD_RETRIES_MAX);
    // Попытка возвращена только после первого отказа; дальше — та же попытка 1, метка та же.
    expect(attemptsAfter.slice(0, 5)).toEqual([0, 1, 1, 1, 1]);
    expect(new Set(t.created.map((input) => input.label))).toEqual(new Set([`b-012 · Executor · ${row.id}-1`]));
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'retries-used', detail: 'limit-work', retries: BOARD_RETRIES_MAX, attempts: 1 });
    expect(t.notices).toEqual([{
      cardId: 'b-012', text: 'Card b-012 stopped: Failed after 5 tries: the workspace launch budget stayed full.',
      ru: 'Карточка b-012 остановлена: Не удалось за 5 попыток: бюджет запусков работы так и не освободился.',
    }]);
    expect(t.card().taken).toBeUndefined();
    // Каждый create — строка часового предела.
    expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(BOARD_RETRIES_MAX);
  });

  it('предпроверка бюджета не проходит — create не зовётся, причина limit-work', async () => {
    const t = setup({ limits: { workConcurrent: 0 } });
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0 });
  });

  it('бюджет перед подъёмом не проходит — карточка возвращена, сессия закрыта, launch не зван, попытка возвращена', async () => {
    const t = setup();
    t.hooks.take = async () => { t.setLimits({ workConcurrent: 0 }); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.events).toEqual(['create', 'take', 'move b-012 backlog (row starting)', 'close s-900']);
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0, retries: 1 });
  });

  it('create отказывает порогом работы (ResourceDeniedError) — waiting: limit-work, попытка возвращена', async () => {
    const t = setup();
    t.hooks.create = async () => { throw new ResourceDeniedError('new-sessions', 'work', 50, 50); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0, retries: 0 });
    expect(t.take).not.toHaveBeenCalled();
  });

  it('moveCard бросает — запись returning с returnTo waiting/limit-work, не waiting', async () => {
    const t = setup();
    t.hooks.launch = async () => { throw budgetRefusal(); };
    t.hooks.move = async () => { throw new SharedStateError('backlog-lock-timeout'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({
      state: 'returning', reason: 'limit-work', returnTo: { state: 'waiting', reason: 'limit-work' }, returnTries: 1, attempts: 0, retries: 1,
    });
    expect(t.closed).toHaveLength(1);
  });

  it('returning после исчерпанных повторов сам говорит причину: reason retries-used, detail — код limit-work', async () => {
    const t = setup();
    t.hooks.launch = async () => { throw budgetRefusal(); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    for (let i = 0; i < BOARD_RETRIES_MAX; i += 1) {
      if (i === BOARD_RETRIES_MAX - 1) t.hooks.move = async () => { throw new Error('disk'); };
      await t.dispatcher.tick();
      t.advance(BOARD_TICK_MS);
    }
    expect(t.row(row.id)).toMatchObject({
      state: 'returning', reason: 'retries-used', detail: 'limit-work', returnTo: { state: 'failed', reason: 'retries-used' },
    });
    expect(t.notices).toHaveLength(1);
  });

  it('I8: cancel во время await create — созданная сессия закрыта, launch не зван, запись cancelled', async () => {
    const t = setup();
    const gate = deferred<void>();
    t.hooks.create = () => gate.promise;
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    const ticking = t.dispatcher.tick();
    await vi.waitFor(() => expect(t.sessions.create).toHaveBeenCalled());
    expect(t.dispatcher.cancel(row.id)?.state).toBe('cancelled');
    gate.resolve();
    await ticking;
    expect(t.closed.map((ref) => ref.sessionId)).toEqual(['s-900']);
    expect(t.take).not.toHaveBeenCalled();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', runRef: null });
  });

  it('I8: cancel во время await launch — карточка возвращена, сессия закрыта, запись cancelled', async () => {
    const t = setup();
    const gate = deferred<LaunchOutcome>();
    t.hooks.launch = () => gate.promise;
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    const ticking = t.dispatcher.tick();
    await vi.waitFor(() => expect(t.sessions.launch).toHaveBeenCalled());
    expect(t.dispatcher.cancel(row.id)?.state).toBe('cancelled');
    gate.resolve('started');
    await ticking;
    expect(t.events.slice(-2)).toEqual(['move b-012 backlog (row cancelled)', 'close s-900']);
    expect(t.card().taken).toBeUndefined();
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('cancel во время launch и возврат не удался — returning с returnTo cancelled, а не cancelled при взятой карточке', async () => {
    const t = setup();
    const gate = deferred<LaunchOutcome>();
    t.hooks.launch = () => gate.promise;
    t.hooks.move = async () => { throw new Error('disk'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    const ticking = t.dispatcher.tick();
    await vi.waitFor(() => expect(t.sessions.launch).toHaveBeenCalled());
    t.dispatcher.cancel(row.id);
    gate.resolve('queued');
    await ticking;
    expect(t.row(row.id)).toMatchObject({ state: 'returning', returnTo: { state: 'cancelled', reason: null }, returnTries: 1 });
  });

  it('гонка: take бросает конфликт — close зван, launch нет, failed: taken-elsewhere', async () => {
    const t = setup();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.closed.map((ref) => ref.sessionId)).toEqual(['s-900']);
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.moveCard).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'taken-elsewhere' });
  });

  it('карточку взяли во время create — сессия закрыта, failed: taken-elsewhere, карточка не тронута', async () => {
    const t = setup();
    t.hooks.create = async () => { t.card().taken = `${WORK}/s-7`; t.card().state = 'in-progress'; };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.take).not.toHaveBeenCalled();
    expect(t.moveCard).not.toHaveBeenCalled();
    expect(t.card().taken).toBe(`${WORK}/s-7`);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'taken-elsewhere' });
  });
});

describe('board dispatcher: limits', () => {
  it(`седьмая попытка за час — limit-hour (${BOARD_STARTS_PER_HOUR} строк starts, три — от одной записи)`, async () => {
    const t = setup();
    const row = await t.delegate();
    const at = new Date(T0 - 40 * 60_000).toISOString();
    for (const attempt of [1, 2, 3]) t.store.noteStart('bd90', WORK, attempt, at);
    for (const id of ['bd91', 'bd92', 'bd93']) t.store.noteStart(id, WORK, 1, at);
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-hour', attempts: 0 });
  });

  it('четвёртый живой — limit-alive, текст называет три карточки и помечает needs-you', async () => {
    const t = setup();
    const base = { ...(await t.delegate()) } as Partial<DispatchRow>;
    const ownId = base.id!;
    delete base.id; delete base.createdAt; delete base.updatedAt;
    const others = [['b-004', 'running'], ['b-007', 'needs-you'], ['b-011', 'running']] as const;
    for (const [cardId, state] of others) {
      // Живой запуск настоящий: сессия в карте и карточка, взятая ею, — иначе тик аренды снял бы запись.
      const session = addSession(t.work, { provider: 'claude', label: cardId, task: 't' });
      transitionSession(t.work, session.id, 'active');
      const runRef = `${WORK}/${session.id}`;
      t.cards.push({ id: cardId, title: cardId, details: '', checked: false, section: null, state: 'in-progress', taken: runRef });
      t.store.insert({
        ...(base as Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>), cardId, state, runRef, lastSeenAt: new Date(T0).toISOString(),
        startAt: new Date(T0 - 1).toISOString(),
      });
    }
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(ownId)).toMatchObject({ state: 'waiting', reason: 'limit-alive' });
    // C6: в detail — только список; фразу вокруг собирает окно.
    expect(t.row(ownId).detail).toBe(aliveRunsList([
      { cardId: 'b-004', needsYou: false }, { cardId: 'b-007', needsYou: true }, { cardId: 'b-011', needsYou: false },
    ]));
    expect(t.row(ownId).detail).toBe('b-004, b-007 (waits for you), b-011');
  });

  it('spacing: прошлый старт хоста 10 с назад — ждёт', async () => {
    const t = setup();
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    t.store.noteStart('bd77', 'w-other', 1, new Date(t.now() - 10_000).toISOString());
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'spacing' });
  });

  it('ожидание дольше суток — expired: waited-too-long', async () => {
    const t = setup({ limits: { workConcurrent: 0 } });
    const row = await t.delegate();
    t.advance(BOARD_WAIT_MAX_MS + 1);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'expired', reason: 'waited-too-long' });
    expect(t.sessions.create).not.toHaveBeenCalled();
  });

  it(`сбой провайдера в одной попытке: на ${BOARD_RETRIES_MAX}-м — failed: retries-used, одно уведомление, больше create нет`, async () => {
    const t = setup();
    t.hooks.create = async () => { throw new Error('provider is not ready\nsecond line'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'provider-unavailable', retries: 1, attempts: 1, detail: 'provider is not ready' });
    expect(t.row(row.id).startAt).toBe(new Date(t.now() + BOARD_START_DELAY_MS).toISOString());
    for (let i = 0; i < 10; i += 1) {
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
    }
    expect(t.sessions.create).toHaveBeenCalledTimes(BOARD_RETRIES_MAX);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'retries-used', detail: 'provider-unavailable', attempts: 1, retries: BOARD_RETRIES_MAX });
    expect(t.notices).toMatchObject([{ cardId: 'b-012', text: 'Card b-012 stopped: Failed after 5 tries: provider is not ready.' }]);
  });

  it(`попыток на запись не больше ${BOARD_ATTEMPTS_MAX}: retry после третьей отказывает`, async () => {
    const t = setup();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    const row = await t.delegate();
    for (let attempt = 1; attempt <= BOARD_ATTEMPTS_MAX; attempt += 1) {
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
      expect(t.row(row.id)).toMatchObject({ state: 'failed', attempts: attempt });
      await t.dispatcher.retry(row.id);
    }
    expect(t.row(row.id).state).toBe('failed');
    expect(await t.dispatcher.retry(row.id)).toBeNull();
    expect(t.sessions.create).toHaveBeenCalledTimes(BOARD_ATTEMPTS_MAX);
  });

  it('retry ставит startAt = now + 120 с и обнуляет retries', async () => {
    const t = setup();
    const row = await t.delegate();
    t.dispatcher.cancel(row.id);
    t.advance(5_000);
    expect(await t.dispatcher.retry(row.id)).toMatchObject({ state: 'waiting', retries: 0, startAt: new Date(t.now() + BOARD_START_DELAY_MS).toISOString() });
  });

  it('битая строка (SQL-состояние waiting, битая цель) не стартует и гасится в cancelled: start-failed', async () => {
    const t = setup();
    const row = await t.delegate();
    t.db.prepare('UPDATE board_dispatch SET target_json = ? WHERE id = ?').run('{', row.id);
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    const raw = t.db.prepare('SELECT state, reason FROM board_dispatch WHERE id = ?').get(row.id) as { state: string; reason: string };
    expect(raw).toEqual({ state: 'cancelled', reason: 'start-failed' });
    expect(t.store.aliveFor(CARD_PROJECT, 'b-012', 'delegate')).toBeNull();
  });

  it('роли нет — failed: role-missing с уведомлением, create не зван', async () => {
    const t = setup();
    const row = await t.dispatcher.delegate({
      cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-012', workId: WORK,
      target: { kind: 'role', role: 'parley:gone' }, provider: 'claude', model: null, worktree: false,
    });
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'role-missing' });
    expect(t.notices).toHaveLength(1);
  });
});

describe('board dispatcher: cardChanged', () => {
  it('running, чью карточку переотправили, — cancelled, moveCard не зван', async () => {
    const t = setup();
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
    t.card().taken = `${WORK}/s-555`;
    t.dispatcher.cardChanged(CARD_PROJECT, 'b-012');
    await vi.waitFor(() => expect(t.row(row.id).state).toBe('cancelled'));
    expect(t.moveCard).not.toHaveBeenCalled();
  });

  it('waiting, чью карточку отправили человеком, — снимается', async () => {
    const t = setup();
    const row = await t.delegate();
    t.card().taken = `${WORK}/s-1`;
    t.card().state = 'in-progress';
    t.dispatcher.cardChanged(CARD_PROJECT, 'b-012');
    // C5: ход человека — без причины.
    await vi.waitFor(() => expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: null }));
  });
});

describe('board dispatcher: corrections C1–C8', () => {
  it('C1: пять кругов, где предпроверка проходит, а проверка перед подъёмом нет, — пять create, затем failed, шестого нет', async () => {
    const t = setup();
    t.hooks.take = async () => { t.setLimits({ workConcurrent: 0 }); };
    t.hooks.move = async () => { t.setLimits({}); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    for (let i = 0; i < 10; i += 1) {
      await t.dispatcher.tick();
      t.advance(BOARD_TICK_MS);
    }
    expect(t.sessions.create).toHaveBeenCalledTimes(BOARD_RETRIES_MAX);
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'retries-used', detail: 'limit-work', attempts: 1 });
    expect(t.notices).toHaveLength(1);
  });

  it('C2: дневной порог созданий исчерпан — waiting: limit-work, без строки starts и без create', async () => {
    const t = setup({ limits: { workNewSessions: 3 } });
    t.setRecentCreations(3);
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(0);
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0 });
  });

  it('C3: create с bad_request — сразу failed: start-failed, detail — первая строка, одно уведомление, без повтора', async () => {
    const t = setup();
    t.hooks.create = async () => { throw new HostError('bad_request', 'The workspace is archived.\nmore'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledTimes(1);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'start-failed', detail: 'The workspace is archived.', retries: 0 });
    expect(t.notices).toMatchObject([{ text: 'Card b-012 stopped: Failed: The workspace is archived..' }]);
  });

  it.each(['create', 'launch'] as const)('отказ роли при %s завершает первую попытку с причиной', async stage => {
    const t = setup();
    t.hooks[stage] = async () => { throw new RoleChoiceError('role-permissions-unavailable'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledTimes(1);
    expect(t.row(row.id)).toMatchObject({
      state: 'failed', reason: 'start-failed', detail: 'This role needs permissions (such as read-only) that this provider cannot enforce yet', attempts: 1, retries: 0,
    });
    expect(t.notices).toMatchObject([{
      text: 'Card b-012 stopped: Failed: This role needs permissions (such as read-only) that this provider cannot enforce yet.',
      ru: 'Карточка b-012 остановлена: Не удалось: Роли нужны ограничения прав (например, «только для чтения»), которые этот провайдер пока не умеет соблюдать.',
    }]);
  });

  it.each([
    ['reviewer', 'Code reviewer'],
    ['unlisted', 'unlisted'],
  ])('второй Run агента %s называет его и карточку на языке клиента', async (stem, name) => {
    const t = setup();
    const role = `parley:${stem}`;
    t.store.insert({
      ...t.row((await t.delegate()).id), id: undefined as never, cardId: 'b-031', trigger: 'run', target: { kind: 'role', role },
    });
    let refusal: unknown;
    try { t.dispatcher.checkAgentRun(WORK, role); } catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ code: 'conflict', message: `${name} is already working on b-031` });
    expect((refusal as HostError).displayMessage('ru')).toBe(`Агент ${name} уже работает над карточкой b-031`);
  });

  it('C4: clear снимает причину и detail', async () => {
    const t = setup();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id).reason).toBe('taken-elsewhere');
    expect(t.dispatcher.clear(row.id)).toMatchObject({ state: 'cancelled', reason: null, detail: '' });
  });

  it('C5: тик, заметив карточку взятой сам, пишет card-gone', async () => {
    const t = setup();
    const row = await t.delegate();
    t.card().taken = `${WORK}/s-3`;
    t.card().state = 'in-progress';
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: 'card-gone' });
  });

  it('C7: итоговые состояния ставят doneAt, retry его снимает', async () => {
    const t = setup();
    const row = await t.delegate();
    expect(t.row(row.id).doneAt).toBeNull();
    t.advance(1_000);
    expect(t.dispatcher.cancel(row.id)?.doneAt).toBe(new Date(t.now()).toISOString());
    expect((await t.dispatcher.retry(row.id))?.doneAt).toBeNull();
    t.card().taken = `${WORK}/s-3`;
    t.card().state = 'in-progress';
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', doneAt: new Date(t.now()).toISOString() });
    const u = setup();
    const expired = await u.delegate();
    u.advance(BOARD_WAIT_MAX_MS + 1);
    await u.dispatcher.tick();
    expect(u.row(expired.id)).toMatchObject({ state: 'expired', doneAt: new Date(u.now()).toISOString() });
  });

  it('C8: отказы Delegate и уведомления — тексты хоста на обоих языках', async () => {
    const t = setup();
    await t.delegate();
    const error = await t.delegate().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).message).toBe('This card already waits to start or runs.');
    expect((error as HostError).displayMessage('ru')).toBe('Эта карточка уже ждёт старта или в работе.');
  });
});

/** Запуск, доведённый до running обычным путём; возвращает запись и id сессии. */
async function running(t: ReturnType<typeof setup>) {
  const row = await t.delegate();
  t.advance(BOARD_START_DELAY_MS);
  await t.dispatcher.tick();
  const current = t.row(row.id);
  expect(current.state).toBe('running');
  return { id: row.id, sessionId: current.runRef!.split('/')[1]! };
}

describe('board dispatcher: lease (1.7)', () => {
  it('сессию закрыли — карточка в Backlog, затем failed, одно уведомление', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    transitionSession(t.work, sessionId, 'closed');
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.events.at(-1)).toBe('move b-012 backlog (row running)');
    expect(t.row(id)).toMatchObject({ state: 'failed', reason: 'session-closed', attempts: 1 });
    expect(t.row(id).doneAt).not.toBeNull();
    expect(t.notices).toMatchObject([{ text: 'Card b-012 stopped: the session was closed before it handed in the card.' }]);
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.notices).toHaveLength(1);
  });

  it('сессию закрыли, а карточку не вернуть — returning, затем пять неудач — failed: return-failed, detail — код, retries прежний', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    t.hooks.move = async () => { throw new Error('disk'); };
    transitionSession(t.work, sessionId, 'closed');
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'returning', reason: 'session-closed', returnTo: { state: 'failed', reason: 'session-closed' }, returnTries: 1 });
    for (let i = 0; i < 10; i += 1) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    expect(t.moveCard).toHaveBeenCalledTimes(BOARD_RETURN_TRIES_MAX);
    expect(t.row(id)).toMatchObject({ state: 'failed', reason: 'return-failed', detail: 'session-closed', retries: 0, returnTries: BOARD_RETURN_TRIES_MAX });
    expect(t.notices.map((notice) => notice.text)).toEqual([
      'Card b-012 stopped: the session was closed before it handed in the card.',
      'Card b-012 could not be returned to Backlog; move it back by hand.',
    ]);
  });

  it('returning с returnTo cancelled после удачного возврата — cancelled', async () => {
    const t = setup();
    const { id } = await running(t);
    t.store.update(id, { state: 'returning', returnTo: { state: 'cancelled', reason: null }, returnTries: 1 });
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.card().taken).toBeUndefined();
    expect(t.row(id)).toMatchObject({ state: 'cancelled', returnTo: null });
  });

  it('report(failed) — needs-you, карточка In progress, taken прежний; Keep waiting — running, тот же failed больше не переводит', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const session = t.session(sessionId);
    session.result = 'failed';
    session.resultAt = new Date(t.now()).toISOString();
    session.summary = 'tests do not build\nmore';
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'reported-failed', detail: 'tests do not build' });
    expect(t.card()).toMatchObject({ state: 'in-progress', taken: `${WORK}/${sessionId}` });
    expect(t.moveCard).not.toHaveBeenCalled();
    expect(t.notices).toEqual([]);
    expect(t.dispatcher.keepWaiting(id)?.state).toBe('running');
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(id).state).toBe('running');
  });

  it('отказ вендора — needs-you с его текстом; удачный ход возвращает running', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const see = (activity: object): void => void t.activity.set(sessionId, { activity } as unknown as SessionLive);
    const step = async (): Promise<void> => { t.advance(BOARD_TICK_MS); await t.dispatcher.tick(); };
    const text = `API Error: 404 ${'x'.repeat(400)}`;
    see({ activity: 'unseen', turnEndedAt: new Date(t.now()).toISOString(), failure: { since: new Date(t.now()).toISOString(), error: 'not_found', text, turnId: null } });
    await step();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'vendor-error', detail: text });
    expect(t.card()).toMatchObject({ state: 'in-progress', taken: `${WORK}/${sessionId}` });
    // Ошибка пропала вместе с памятью хоста — это ещё не работа.
    t.activity.delete(sessionId);
    await step();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', detail: text });
    see({ activity: 'working', turnEndedAt: null });
    await step();
    expect(t.row(id)).toMatchObject({ state: 'running', reason: null, detail: '' });
  });

  it('отказ вендора, retry — прежняя сессия закрыта, карточка вернулась, новая попытка той же записи', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const since = new Date(t.now()).toISOString();
    t.activity.set(sessionId, { activity: { activity: 'unseen', turnEndedAt: since, failure: { since, error: null, text: 'boom', turnId: null } } } as unknown as SessionLive);
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(await t.dispatcher.retry(id)).toMatchObject({ state: 'waiting', reason: null, detail: '', returnTo: null, startAt: new Date(t.now() + BOARD_START_DELAY_MS).toISOString() });
    expect(t.sessions.close).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
    expect(t.card().state).toBe('backlog');
    expect(t.card().taken).toBeUndefined();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'running', attempts: 2 });
    expect(t.row(id).runRef).not.toBe(`${WORK}/${sessionId}`);
  });

  it('отказ вендора, retry при незакрывшейся сессии — отказ, запись и карточка прежние', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    t.store.update(id, { state: 'needs-you', reason: 'vendor-error', detail: 'boom' });
    t.sessions.close.mockRejectedValueOnce(new Error('busy'));
    await expect(t.dispatcher.retry(id)).rejects.toThrow('still closing');
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'vendor-error', detail: 'boom' });
    expect(t.card().taken).toBe(`${WORK}/${sessionId}`);
  });

  it('решение 5: needs-you сам не лечится — активность вернулась, запись ждёт человека', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const session = t.session(sessionId);
    session.result = 'failed';
    session.resultAt = new Date(t.now()).toISOString();
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    t.dispatcher.sign({ projectPath: WORK_PROJECT, workId: WORK, sessionId }, t.now());
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(id).state).toBe('needs-you');
  });

  it('2 часа тишины при работе других сессий — needs-you: silent; признак этой сессии продлевает аренду', async () => {
    const t = setup();
    const { id } = await running(t);
    const other = addSession(t.work, { provider: 'claude', label: 'busy', task: 't' });
    transitionSession(t.work, other.id, 'active');
    for (let minute = 0; minute < 100; minute += 20) {
      t.advance(20 * 60_000);
      t.session(other.id).summary = `step ${minute}`; // карта пишется другой сессией — не признак
      await t.dispatcher.tick();
    }
    expect(t.row(id).state).toBe('running');
    t.dispatcher.sign({ projectPath: WORK_PROJECT, workId: WORK, sessionId: other.id }, t.now()); // чужой признак
    t.advance(BOARD_LEASE_IDLE_MS - 100 * 60_000 + 1);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'silent' });
    expect(t.notices).toEqual([]);

    const u = setup();
    const run = await running(u);
    u.advance(BOARD_LEASE_IDLE_MS - 60_000);
    u.dispatcher.sign({ projectPath: WORK_PROJECT, workId: WORK, sessionId: run.sessionId }, u.now());
    u.advance(2 * 60_000);
    await u.dispatcher.tick();
    expect(u.row(run.id).state).toBe('running');
  });

  it('письмо от сессии и новый summary без активности — признаки жизни', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    t.advance(BOARD_LEASE_IDLE_MS - 60_000);
    t.letters.set(sessionId, t.now());
    t.advance(2 * 60_000);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'running', lastSeenAt: new Date(t.now() - 2 * 60_000).toISOString() });

    const u = setup();
    const run = await running(u);
    u.advance(BOARD_LEASE_IDLE_MS - 60_000);
    u.session(run.sessionId).summary = 'halfway there';
    await u.dispatcher.tick();
    expect(u.row(run.id)).toMatchObject({ state: 'running', lastSeenAt: new Date(u.now()).toISOString() });
    u.advance(2 * 60_000);
    await u.dispatcher.tick();
    expect(u.row(run.id).state).toBe('running');
  });

  it('сдал done без карточки — через 10 минут карточка в Review, запись done с пояснением', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const session = t.session(sessionId);
    session.result = 'done';
    session.resultAt = new Date(t.now()).toISOString();
    t.advance(BOARD_REPORT_GRACE_MS - 1);
    await t.dispatcher.tick();
    expect(t.markReview).not.toHaveBeenCalled();
    t.advance(1);
    await t.dispatcher.tick();
    expect(t.markReview).toHaveBeenCalledWith(CARD_PROJECT, ['b-012'], [`${WORK}/${sessionId}`]);
    expect(t.row(id)).toMatchObject({ state: 'done', detail: 'Reported done without naming the card' });
  });

  it('карточка в Review — done', async () => {
    const t = setup();
    const { id } = await running(t);
    t.card().state = 'review';
    await t.dispatcher.tick();
    expect(t.row(id).state).toBe('done');
  });

  it('rule:review с закрытым проверяющим — failed, карточка в Review не двигается', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    t.store.update(id, { trigger: 'rule:review' });
    t.card().state = 'review';
    transitionSession(t.work, sessionId, 'closed');
    await t.dispatcher.tick();
    expect(t.moveCard).not.toHaveBeenCalled();
    expect(t.card().state).toBe('review');
    expect(t.row(id)).toMatchObject({ state: 'failed', reason: 'session-closed' });
  });

  it(`сбой чтения работы запись не завершает; ${BOARD_READ_FAILURES_MAX} подряд — needs-you: silent с пояснением`, async () => {
    const t = setup();
    const { id } = await running(t);
    t.hooks.readFails = BOARD_READ_FAILURES_MAX - 1;
    for (let i = 0; i < BOARD_READ_FAILURES_MAX - 1; i += 1) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    expect(t.row(id).state).toBe('running');
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick(); // чтение удалось — счёт сброшен
    t.hooks.readFails = BOARD_READ_FAILURES_MAX;
    for (let i = 0; i < BOARD_READ_FAILURES_MAX; i += 1) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'silent', detail: 'workspace-unreadable' });
    expect(t.moveCard).not.toHaveBeenCalled();
  });

  it('карточку вернул человек — cancelled без движения карточки', async () => {
    const t = setup();
    const { id } = await running(t);
    delete t.card().taken;
    t.card().state = 'backlog';
    await t.dispatcher.tick();
    expect(t.row(id).state).toBe('cancelled');
    expect(t.moveCard).not.toHaveBeenCalled();
  });

  it('watched — сессии running и needs-you', async () => {
    const t = setup();
    const { sessionId } = await running(t);
    expect(t.dispatcher.watched()).toEqual([{ projectPath: WORK_PROJECT, workId: WORK, sessionId }]);
  });
});

describe('board dispatcher: sleep (1.7)', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Таймеры подделаны, а время диспетчера — свои часы теста: сон — шаг часов без срабатывания таймеров. */
  async function fire(t: ReturnType<typeof setup>, ms: number) {
    for (let left = ms; left > 0; left -= 1_000) {
      const step = Math.min(1_000, left);
      t.advance(step);
      await vi.advanceTimersByTimeAsync(step);
    }
  }

  it('сон 2 часа: waiting, чей срок пришёлся на сон, — expired, create не зван; running — не silent', async () => {
    vi.useFakeTimers();
    const t = setup();
    const run = await running(t);
    const waiting = await t.dispatcher.delegate({
      cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-013', workId: WORK,
      target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
    }).catch(() => null);
    expect(waiting).toBeNull(); // карточки b-013 нет — заведём её
    t.cards.push({ id: 'b-013', title: 'second', details: '', checked: false, section: null, state: 'backlog' });
    const second = await t.dispatcher.delegate({
      cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-013', workId: WORK,
      target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
    });
    t.dispatcher.start();
    t.advance(2 * 60 * 60_000); // сон: часы ушли, таймер не шёл
    await fire(t, BOARD_TICK_MS);
    expect(t.row(second.id).state).toBe('waiting'); // первый тик после сна ничего не разбирает
    await fire(t, BOARD_WAKE_DELAY_MS);
    expect(t.row(second.id)).toMatchObject({ state: 'expired', reason: 'overdue' });
    expect(t.sessions.create).toHaveBeenCalledTimes(1);
    expect(t.row(run.id).state).toBe('running');
    await fire(t, BOARD_TICK_MS);
    expect(t.row(run.id).state).toBe('running');
    t.dispatcher.stop();
  });

  it('сон 20 минут: созревшая waiting получает новый срок через 120 с, второй — ещё через 30 с; в тике догонки старта нет', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.cards.push({ id: 'b-013', title: 'second', details: '', checked: false, section: null, state: 'backlog' });
    const first = await t.delegate();
    const second = await t.dispatcher.delegate({
      cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-013', workId: WORK,
      target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
    });
    t.dispatcher.start();
    t.advance(20 * 60_000);
    await fire(t, BOARD_TICK_MS);
    await fire(t, BOARD_WAKE_DELAY_MS);
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.row(first.id).startAt).toBe(new Date(t.now() + BOARD_START_DELAY_MS).toISOString());
    expect(t.row(second.id).startAt).toBe(new Date(t.now() + BOARD_START_DELAY_MS + BOARD_START_SPACING_MS).toISOString());
    await fire(t, BOARD_START_DELAY_MS);
    expect(t.sessions.create).toHaveBeenCalledTimes(1); // первая — в свой срок
    await fire(t, BOARD_TICK_MS);
    expect(t.sessions.create).toHaveBeenCalledTimes(2); // вторая — не раньше чем через 30 с после первой
    t.dispatcher.stop();
  });
});

describe('board dispatcher: recover (1.7)', () => {
  /** Запись `starting` прошлого экземпляра хоста: попытка 1, метка своя. */
  async function starting(t: ReturnType<typeof setup>) {
    const row = await t.delegate();
    t.store.update(row.id, { state: 'starting', attempts: 1, label: `b-012 · Executor · ${row.id}-1` });
    return row.id;
  }

  it('starting без сессии — waiting, попытка возвращена', async () => {
    const t = setup();
    const id = await starting(t);
    await t.dispatcher.recover();
    expect(t.row(id)).toMatchObject({ state: 'waiting', attempts: 0 });
    expect(t.sessions.create).not.toHaveBeenCalled();
  });

  it('starting с pending-сессией своей метки — без второго create: взятие, подъём, running', async () => {
    const t = setup();
    const id = await starting(t);
    const session = addSession(t.work, savedStart(t, t.row(id)));
    await t.dispatcher.recover();
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.events).toEqual(['take', `launch ${session.id}`]);
    expect(t.row(id)).toMatchObject({ state: 'running', runRef: `${WORK}/${session.id}` });
  });

  it('pending-сессия уже взяла карточку — шаги 5–7 без второго взятия', async () => {
    const t = setup();
    const id = await starting(t);
    const session = addSession(t.work, savedStart(t, t.row(id)));
    t.card().taken = `${WORK}/${session.id}`;
    t.card().state = 'in-progress';
    await t.dispatcher.recover();
    expect(t.take).not.toHaveBeenCalled();
    expect(t.row(id).state).toBe('running');
  });

  it('сессия прошлого Delegate (другая запись) не связывается; переименованная своя находится по задаче', async () => {
    const t = setup();
    const id = await starting(t);
    addSession(t.work, { ...savedStart(t, { ...t.row(id), id: 'bd99' }), label: `b-012 · Executor · ${id}-1` });
    await t.dispatcher.recover();
    expect(t.row(id)).toMatchObject({ state: 'waiting', attempts: 0 });

    const u = setup();
    const own = await starting(u);
    const renamed = addSession(u.work, { ...savedStart(u, u.row(own)), label: 'my favourite session' });
    transitionSession(u.work, renamed.id, 'active');
    await u.dispatcher.recover();
    expect(u.sessions.create).not.toHaveBeenCalled();
    expect(u.row(own)).toMatchObject({ state: 'running', runRef: `${WORK}/${renamed.id}` });
  });

  it('решение 2: закрытая сессия того же ключа не считается — найдена не закрытая', async () => {
    const t = setup();
    const id = await starting(t);
    const old = addSession(t.work, savedStart(t, t.row(id)));
    transitionSession(t.work, old.id, 'closed');
    const fresh = addSession(t.work, savedStart(t, t.row(id)));
    transitionSession(t.work, fresh.id, 'active');
    await t.dispatcher.recover();
    expect(t.row(id)).toMatchObject({ state: 'running', runRef: `${WORK}/${fresh.id}` });
  });

  it('простой хоста 31 минута со сроком внутри — expired; ждавшая предела час после простоя 5 минут — не expired', async () => {
    const t = setup();
    const row = await t.delegate();
    t.store.markTick(new Date(t.now()).toISOString());
    t.advance(31 * 60_000);
    await t.dispatcher.recover();
    expect(t.row(row.id)).toMatchObject({ state: 'expired', reason: 'overdue' });

    const u = setup();
    const limited = await u.delegate();
    u.advance(60 * 60_000);
    u.store.update(limited.id, { reason: 'limit-hour' });
    u.store.markTick(new Date(u.now()).toISOString());
    u.advance(5 * 60_000);
    await u.dispatcher.recover();
    expect(u.row(limited.id)).toMatchObject({ state: 'waiting', reason: 'limit-hour', startAt: limited.startAt });
  });

  it('первый тик после recover() ничего не стартует, следующий — стартует', async () => {
    const t = setup();
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS + 1); // срок прошёл до простоя: догонка его не переносит
    await t.dispatcher.recover();
    await t.dispatcher.tick();
    expect(t.sessions.create).not.toHaveBeenCalled();
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
  });
});

describe('board dispatcher: start now on a live timer (Д2)', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fire(t: ReturnType<typeof setup>, ms: number) {
    for (let left = ms; left > 0; left -= 1_000) {
      const step = Math.min(1_000, left);
      t.advance(step);
      await vi.advanceTimersByTimeAsync(step);
    }
  }

  it('Run с start: now сразу после recover() стартует за секунду, а не через тик', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.dispatcher.recover();
    t.dispatcher.start();
    await fire(t, 5_000);
    const row = await t.delegate({ trigger: 'run', start: 'now', target: { kind: 'role', role: 'parley:reviewer' } });
    await fire(t, 1_000);
    expect(t.row(row.id).state).toBe('running');
    t.dispatcher.stop();
  });

  /** Первая карточка в работе с этой секунды, вторая просит старт сейчас. */
  async function pair(t: ReturnType<typeof setup>) {
    t.cards.push({ id: 'b-013', title: 'second', details: '', checked: false, section: null, state: 'backlog' });
    t.dispatcher.start();
    const role = { kind: 'role', role: 'parley:reviewer' } as const;
    const first = await t.delegate({ start: 'now' });
    await fire(t, 1_000);
    expect(t.row(first.id).state).toBe('running');
    return { first: first.id, second: () => t.delegate({ cardId: 'b-013', trigger: 'run', start: 'now', target: role }) };
  }

  it('первая карточка сдана — вторая стартует сразу, паузы между стартами нет', async () => {
    vi.useFakeTimers();
    const t = setup();
    const { first, second } = await pair(t);
    t.card().state = 'review';
    await t.dispatcher.tick();
    expect(t.row(first).state).toBe('done');
    const { id } = await second();
    await fire(t, 1_000);
    expect(t.row(id).state).toBe('running');
    t.dispatcher.stop();
  });

  it('первая ещё работает — вторая стартует, как только кончится пауза, а не на минутном шаге', async () => {
    vi.useFakeTimers();
    const t = setup();
    const { id } = await (await pair(t)).second();
    await fire(t, 1_000);
    expect(t.row(id)).toMatchObject({ state: 'waiting', reason: 'spacing' });
    await fire(t, BOARD_START_SPACING_MS - 3_000);
    expect(t.row(id).state).toBe('waiting');
    await fire(t, 3_000);
    expect(t.row(id).state).toBe('running');
    t.dispatcher.stop();
  });

  it('место освободилось — ждавшая предела запусков карточка стартует сразу', async () => {
    vi.useFakeTimers();
    const t = setup();
    const { first, second } = await pair(t);
    for (const cardId of ['b-020', 'b-021']) t.store.insert({ ...t.row(first), cardId, state: 'starting', runRef: null });
    await fire(t, BOARD_START_SPACING_MS);
    const { id } = await second();
    await fire(t, 1_000);
    expect(t.row(id)).toMatchObject({ state: 'waiting', reason: 'limit-alive' });
    // Человек вернул первую карточку.
    delete t.card().taken;
    t.card().state = 'backlog';
    t.dispatcher.cardChanged(CARD_PROJECT, 'b-012');
    await fire(t, 2_000);
    expect(t.row(first).state).toBe('cancelled');
    expect(t.row(id).state).toBe('running');
    t.dispatcher.stop();
  });

  it('отказ вендора виден сразу: и у работающей сессии, и пришедший во время подъёма', async () => {
    vi.useFakeTimers();
    const t = setup();
    const { first } = await pair(t);
    const refuse = (sessionId: string): void => {
      const since = new Date(t.now()).toISOString();
      t.activity.set(sessionId, { activity: { activity: 'unseen', turnEndedAt: since, failure: { since, error: null, text: 'boom', turnId: null } } } as unknown as SessionLive);
    };
    refuse(t.row(first).runRef!.split('/')[1]!);
    t.dispatcher.recheck();
    await fire(t, 1_000);
    expect(t.row(first)).toMatchObject({ state: 'needs-you', reason: 'vendor-error', detail: 'boom' });
    await fire(t, BOARD_START_SPACING_MS);
    t.sessions.launch.mockImplementationOnce(async (ref: SessionRef) => { refuse(ref.sessionId); return undefined as never; });
    const next = await t.delegate({ cardId: 'b-013', trigger: 'run', start: 'now', target: { kind: 'role', role: 'parley:reviewer' } });
    await fire(t, 2_000);
    expect(t.row(next.id)).toMatchObject({ state: 'needs-you', reason: 'vendor-error' });
    t.dispatcher.stop();
  });

  it('событие сразу после сна машины паузу и догонку сроков не обходит', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.delegate();
    t.dispatcher.start();
    t.advance(2 * 60 * 60_000);
    t.dispatcher.recheck(); // таймер ещё не проснулся
    await fire(t, BOARD_TICK_MS);
    t.dispatcher.recheck(); // идёт пауза после сна
    await fire(t, 1_000);
    expect(t.store.tickedAt()).toBeNull();
    await fire(t, BOARD_WAKE_DELAY_MS);
    expect(t.sessions.create).not.toHaveBeenCalled();
    t.dispatcher.stop();
  });

  it('Start now во время тика, после разбора списка сроков, — следующий тик сразу', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.cards.push({ id: 'b-013', title: 'second', details: '', checked: false, section: null, state: 'backlog' });
    const first = await t.delegate();
    t.dispatcher.start();
    const gate = deferred<void>();
    t.hooks.mapGate = gate.promise;
    await fire(t, BOARD_START_DELAY_MS); // тик дошёл до первой записи и ждёт карту
    const second = await t.dispatcher.delegate({
      cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-013', workId: WORK,
      target: { kind: 'role', role: 'parley:reviewer' }, provider: 'claude', model: null, worktree: false, trigger: 'run', start: 'now',
    });
    t.hooks.readFails = 2; // первая запись не стартует ни в этом тике, ни в следующем
    t.hooks.mapGate = null;
    gate.resolve();
    await fire(t, 1_000);
    expect(t.row(first.id).state).toBe('waiting');
    expect(t.row(second.id).state).toBe('running');
    t.dispatcher.stop();
  });
});

describe('board dispatcher: corrections R1–R5', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('R1: голая pending-сессия тикает аренду и через 2 часа — needs-you: silent', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    t.session(sessionId).lifecycle = 'pending'; // подъём умер между launch и процессом
    t.advance(BOARD_LEASE_IDLE_MS + 1);
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'silent' });
  });

  it('R1: pending в очереди машины и pending, ждущая согласия, аренду не тикают', async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const session = t.session(sessionId);
    session.lifecycle = 'pending';
    session.queued = { class: 'agent', mode: 'launch', by: 'board', at: new Date(t.now()).toISOString(), reason: 'machine-limit', live: 18, limit: 18 };
    t.advance(BOARD_LEASE_IDLE_MS + 1);
    await t.dispatcher.tick();
    expect(t.row(id).state).toBe('running');

    const u = setup();
    const run = await running(u);
    u.session(run.sessionId).lifecycle = 'pending';
    u.held.add(run.sessionId);
    u.advance(BOARD_LEASE_IDLE_MS + 1);
    await u.dispatcher.tick();
    expect(u.row(run.id).state).toBe('running');
  });

  it(`R2: markReview падает — счёт общий с чтениями; ${BOARD_READ_FAILURES_MAX} подряд — needs-you: silent; успех сбрасывает`, async () => {
    const t = setup();
    const { id, sessionId } = await running(t);
    const session = t.session(sessionId);
    session.result = 'done';
    session.resultAt = new Date(t.now()).toISOString();
    t.markReview.mockRejectedValue(new Error('lock timeout'));
    t.advance(BOARD_REPORT_GRACE_MS);
    for (let i = 0; i < BOARD_READ_FAILURES_MAX - 1; i += 1) {
      await t.dispatcher.tick();
      t.advance(BOARD_TICK_MS);
    }
    expect(t.row(id).state).toBe('running');
    await t.dispatcher.tick();
    expect(t.row(id)).toMatchObject({ state: 'needs-you', reason: 'silent', detail: 'workspace-unreadable' });
    expect(t.markReview).toHaveBeenCalledTimes(BOARD_READ_FAILURES_MAX);

    const u = setup();
    const run = await running(u);
    const other = u.session(run.sessionId);
    other.result = 'done';
    other.resultAt = new Date(u.now()).toISOString();
    u.markReview.mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x'));
    u.advance(BOARD_REPORT_GRACE_MS);
    for (let i = 0; i < BOARD_READ_FAILURES_MAX; i += 1) {
      await u.dispatcher.tick();
      u.advance(BOARD_TICK_MS);
    }
    expect(u.row(run.id)).toMatchObject({ state: 'done', detail: 'Reported done without naming the card' });
  });

  it('R3: тик длиной три минуты — следующий тик через обычный шаг после его конца, не сон', async () => {
    vi.useFakeTimers();
    const t = setup();
    const row = await t.delegate();
    let endedAt = 0;
    t.hooks.create = () => new Promise<void>((resolve) => {
      setTimeout(() => { endedAt = t.now(); resolve(); }, 3 * 60_000);
    });
    t.advance(BOARD_START_DELAY_MS - BOARD_TICK_MS);
    t.dispatcher.start();
    const marks: number[] = [];
    for (let left = 6 * 60_000; left > 0; left -= 1_000) {
      t.advance(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      const mark = t.store.tickedAt();
      if (mark !== null && Date.parse(mark) !== marks.at(-1)) marks.push(Date.parse(mark));
    }
    expect(t.row(row.id).state).toBe('running');
    expect(endedAt).toBeGreaterThan(0);
    // Сон отложил бы следующий тик на BOARD_WAKE_DELAY_MS сверх шага; здесь он ровно через шаг после конца медленного.
    const next = marks.find((at) => at > endedAt)!;
    expect(next - endedAt).toBeLessThanOrEqual(BOARD_TICK_MS + 1_000);
    t.dispatcher.stop();
  });

  it('R3: таймер, сработавший на два часа позже, — сон: тик откладывается на BOARD_WAKE_DELAY_MS', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.dispatcher.start();
    t.advance(2 * 60 * 60_000);
    t.advance(BOARD_TICK_MS);
    await vi.advanceTimersByTimeAsync(BOARD_TICK_MS);
    expect(t.store.tickedAt()).toBeNull();
    t.advance(BOARD_WAKE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(BOARD_WAKE_DELAY_MS);
    expect(t.store.tickedAt()).toBe(new Date(t.now()).toISOString());
    t.dispatcher.stop();
  });

  it('R5: возврат идёт через returnCard с runRef; чужую карточку он не двигает', async () => {
    const t = setup();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.returnCard).toHaveBeenCalledWith(CARD_PROJECT, 'b-012', `${WORK}/s-900`);
    expect(t.moveCard).not.toHaveBeenCalled();
  });
});

describe('board dispatcher: S1 — one live session per card', () => {
  it('карточку забрали, сессия открыта: новый Delegate ждёт previous-run-open с меткой; сессию закрыли — стартует сам', async () => {
    const t = setup();
    const first = await running(t);
    const label = t.row(first.id).label!;
    delete t.card().taken; // человек вернул карточку в Backlog, сессию не закрыл
    t.card().state = 'backlog';
    await t.dispatcher.tick();
    expect(t.row(first.id).state).toBe('cancelled');
    const second = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledTimes(1);
    expect(t.row(second.id)).toMatchObject({ state: 'waiting', reason: 'previous-run-open', detail: label, attempts: 0 });
    expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(1);
    transitionSession(t.work, first.sessionId, 'closed');
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledTimes(2);
    expect(t.row(second.id).state).toBe('running');
  });

  it('своя прежняя попытка тоже считается: Start again при открытой сессии ждёт', async () => {
    const t = setup();
    const first = await running(t);
    delete t.card().taken;
    t.card().state = 'backlog';
    await t.dispatcher.tick();
    expect((await t.dispatcher.retry(first.id))?.state).toBe('waiting');
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.create).toHaveBeenCalledTimes(1);
    expect(t.row(first.id)).toMatchObject({ state: 'waiting', reason: 'previous-run-open' });
  });
});

describe('board dispatcher: scheduled recovery with unreadable data', () => {
  it.each(['legacy timer', 'deferred Session start'] as const)(
    'does not close or launch a human session linked by a %s', async kind => {
      const t = scheduledSetup();
      try {
        const row = await t.enqueue();
        if (kind === 'legacy timer') t.schedules.update(t.schedule.id, { sessionAccess: null });
        const human = addSession(t.work, { ...savedStart(t, row), origin: 'human' });
        const ref = { projectPath: WORK_PROJECT, workId: WORK, sessionId: human.id };
        const runRef = `${WORK}/${human.id}`;
        t.store.update(row.id, {
          state: 'starting', attempts: 1, runRef, prompt: scheduleFingerprint(t.schedules.get(t.schedule.id)!),
        });
        Object.assign(t.card(), { state: 'in-progress', taken: runRef });
        t.hooks.readFails = BOARD_READ_FAILURES_MAX + 1;

        await t.dispatcher.recover();
        expect(t.row(row.id).state).toBe('starting');
        for (let i = 0; i < BOARD_READ_FAILURES_MAX; i += 1) {
          t.advance(BOARD_TICK_MS);
          await t.dispatcher.tick();
        }

        expect(t.sessions.close).not.toHaveBeenCalled();
        expect(t.session(human.id).lifecycle).toBe('pending');
        expect(t.session(human.id).scheduledAgent).toBeUndefined();
        expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: 'start-failed' });
        t.hooks.readFails = 0;
        await expect(t.dispatcher.scheduledStartAllowed(ref)).resolves.toBe(false);
        t.advance(BOARD_TICK_MS);
        await t.dispatcher.tick();
        expect(t.sessions.launch).not.toHaveBeenCalled();
        expect(t.sessions.create).not.toHaveBeenCalled();
      } finally {
        t.dispatcher.stop();
        t.db.close();
      }
    },
  );

  it('closes a scheduled Own session before removing its saved copy', async () => {
    const remove = vi.fn(async () => undefined);
    const t = setup({ removeOwnCopy: remove });
    try {
      const row = await t.delegate();
      const session = addSession(t.work, savedStart(t, row));
      const runRef = `${WORK}/${session.id}`;
      t.store.update(row.id, { state: 'starting', trigger: 'schedule', attempts: 1, runRef, copyPath: '/copies/own-test' });
      Object.assign(t.card(), { state: 'in-progress', taken: runRef });
      t.hooks.readFails = BOARD_READ_FAILURES_MAX + 1;

      await t.dispatcher.recover();
      for (let i = 0; i < BOARD_READ_FAILURES_MAX; i += 1) await t.dispatcher.tick();

      expect(t.closed.map(ref => ref.sessionId)).toEqual([session.id]);
      expect(remove).toHaveBeenCalledOnce();
      expect(t.sessions.close.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]!);
      expect(t.card().taken).toBeUndefined();
      expect(t.row(row.id)).toMatchObject({ state: 'waiting', attempts: 0 });
    } finally {
      t.dispatcher.stop();
      t.db.close();
    }
  });
});

describe('board dispatcher: S2–S7', () => {
  it('S2: starting прошлого экземпляра, чью работу так и не прочитать, — сессия закрыта, карточка возвращена, waiting', async () => {
    const t = setup();
    const row = await t.delegate();
    const session = addSession(t.work, { provider: 'claude', label: 'x', task: `board record ${row.id}-1` });
    const runRef = `${WORK}/${session.id}`;
    t.store.update(row.id, { state: 'starting', attempts: 1, label: `b-012 · Executor · ${row.id}-1`, runRef });
    t.card().taken = runRef;
    t.card().state = 'in-progress';
    t.hooks.readFails = 100;
    await t.dispatcher.recover();
    for (let i = 0; i < BOARD_READ_FAILURES_MAX; i += 1) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    expect(t.closed.map((ref) => ref.sessionId)).toEqual([session.id]);
    expect(t.card().taken).toBeUndefined();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', attempts: 0 });
  });

  it('S3: Cancel и Start again во время подъёма, возврат не удался — returning с returnTo waiting, карточка не брошена', async () => {
    const t = setup();
    const gate = deferred<LaunchOutcome>();
    t.hooks.launch = () => gate.promise;
    t.hooks.move = async () => { throw new Error('disk'); };
    const row = await t.delegate();
    t.advance(BOARD_START_DELAY_MS);
    const ticking = t.dispatcher.tick();
    await vi.waitFor(() => expect(t.sessions.launch).toHaveBeenCalled());
    t.dispatcher.cancel(row.id);
    expect((await t.dispatcher.retry(row.id))?.state).toBe('waiting');
    gate.resolve('started');
    await ticking;
    expect(t.row(row.id)).toMatchObject({ state: 'returning', returnTo: { state: 'waiting', reason: null }, returnTries: 1 });
    t.hooks.move = async () => undefined;
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.card().taken).toBeUndefined();
    expect(t.row(row.id).state).toBe('waiting');
  });

  it('S4: Cancel после чтения бюджета и до подъёма — launch не зван, карточка возвращена, сессия закрыта', async () => {
    const t = setup();
    const row = await t.delegate();
    let reads = 0;
    t.hooks.onReadMap = () => {
      reads += 1;
      if (reads === 2) t.dispatcher.cancel(row.id); // второе чтение карты в тике — проверка бюджета перед подъёмом
    };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.sessions.launch).not.toHaveBeenCalled();
    expect(t.card().taken).toBeUndefined();
    expect(t.closed.map((ref) => ref.sessionId)).toEqual(['s-900']);
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('S5: Clear принимает cancelled с причиной и снимает её', async () => {
    const t = setup();
    const row = await t.delegate();
    t.card().taken = `${WORK}/s-3`;
    t.card().state = 'in-progress';
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: 'card-gone' });
    expect(t.dispatcher.clear(row.id)).toMatchObject({ state: 'cancelled', reason: null, detail: '' });
    expect(t.dispatcher.clear(row.id)).toBeNull();
  });

  it(`S7: recover() оставляет на карточку ${BOARD_FINISHED_PER_CARD} завершённых записей`, async () => {
    const t = setup();
    const base = { ...(await t.delegate()) } as Partial<DispatchRow>;
    delete base.id; delete base.createdAt; delete base.updatedAt;
    for (let i = 0; i < BOARD_FINISHED_PER_CARD + 5; i += 1) {
      t.store.insert({ ...(base as Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>), state: 'done' });
    }
    const count = () => (t.db.prepare("SELECT COUNT(*) AS n FROM board_dispatch WHERE state = 'done'").get() as { n: number }).n;
    expect(count()).toBe(BOARD_FINISHED_PER_CARD + 5);
    await t.dispatcher.recover();
    expect(count()).toBeLessThanOrEqual(BOARD_FINISHED_PER_CARD + 1); // запись с наибольшим номером prune не трогает
    expect(t.store.listByState(['waiting'])).toHaveLength(1);
  });
});

describe('board dispatcher: старт по рецепту (задача 2.3)', () => {
  const KEY = (id: string, attempt = 1) => `board:b-012:${id}-${attempt}`;
  const refused = (code: string) => new HostError('bad_request', `${code}: refused`, { code });
  const keySessions = (t: ReturnType<typeof setup>, key: string) => t.work.sessions.filter((one) => one.recipeStart?.key === key);

  it('успех: start с ключом попытки, названием = метка, целью и brief карточки; взятие комнатой; running с runRef комнаты', async () => {
    const t = setup();
    const row = await t.delegateRecipe('builtin:plan-build', true);
    expect(row.worktree).toBe(false); // решение 14
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const label = `b-012 · Plan and build · ${row.id}-1`;
    expect(t.startRecipe).toHaveBeenCalledWith({
      projectPath: WORK_PROJECT, workId: WORK, recipeId: 'builtin:plan-build', goal: 'Update zod',
      starter: { kind: 'board', cardId: 'b-012' }, key: KEY(row.id), brief: expect.stringContaining('Fix the types.'), title: label, provider: 'claude',
    });
    const room = t.work.rooms[0]!;
    expect(t.take).toHaveBeenCalledWith({ projectPath: CARD_PROJECT, id: 'b-012', target: { projectPath: WORK_PROJECT, workId: WORK, roomId: room.id } });
    expect(t.row(row.id)).toMatchObject({ state: 'running', attempts: 1, retries: 0, label, runRef: `${WORK}/${room.id}` });
    expect(t.card().taken).toBe(`${WORK}/${room.id}`);
    expect(t.sessions.create).not.toHaveBeenCalled();
    expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(1);
  });

  it('Delegate с неизвестным рецептом — bad_request до записи', async () => {
    const t = setup();
    await expect(t.delegateRecipe('project:nope')).rejects.toMatchObject({ code: 'bad_request' });
    expect(t.store.listProject(CARD_PROJECT)).toHaveLength(0);
  });

  it('длинное имя рецепта режется до 120 знаков названия комнаты, хвост метки цел', async () => {
    const t = setup();
    const row = await t.delegateRecipe('project:long');
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const label = t.row(row.id).label!;
    expect(label).toHaveLength(120);
    expect(label.startsWith('b-012 · LLLL')).toBe(true);
    expect(label.endsWith(` · ${row.id}-1`)).toBe(true);
    expect(t.startRecipe.mock.calls[0]![0].title).toBe(label);
  });

  for (const code of ['recipe-limit', 'fanout', 'new-sessions']) {
    it(`${code} — waiting: limit-work, попытка не тратится, строки starts нет`, async () => {
      const t = setup();
      t.recipeHooks.start = async () => { throw refused(code); };
      const row = await t.delegateRecipe();
      t.advance(BOARD_START_DELAY_MS);
      await t.dispatcher.tick();
      expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', attempts: 0 });
      expect(t.store.startsSince(WORK, new Date(T0).toISOString())).toBe(0);
    });
  }

  it('recipe-missing — failed: recipe-gone с уведомлением', async () => {
    const t = setup();
    t.recipeHooks.start = async () => { throw refused('recipe-missing'); };
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'recipe-gone' });
    expect(t.notices).toHaveLength(1);
  });

  it('workspace-archived — cancelled: work-unavailable', async () => {
    const t = setup();
    t.recipeHooks.start = async () => { throw refused('workspace-archived'); };
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', reason: 'work-unavailable' });
  });

  it('N3: взятие проиграно — 4 сессии ключа закрыты, комната в архиве, затем failed: taken-elsewhere', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const room = t.work.rooms[0]!;
    const team = keySessions(t, KEY(row.id));
    expect(team).toHaveLength(4);
    expect(team.every((one) => one.lifecycle === 'closed')).toBe(true);
    expect(isRoomArchived(room)).toBe(true);
    // Р12 для команды: сначала сессии, потом архив, итог — последним.
    expect(t.events).toEqual(['start', 'take', ...team.map((one) => `close ${one.id}`), `archive ${room.id}`]);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'taken-elsewhere', retries: 0 });
  });

  it('N3: partial пять раз с двумя созданными сессиями — обе закрыты, комнаты нет, failed: retries-used; новых сессий не прибавлялось', async () => {
    const t = setup();
    t.recipeHooks.start = async (input) => {
      t.teamFor(input.key!, 2);
      throw new HostError('internal', 'partial: created two; call start_recipe again', { code: 'partial' });
    };
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    for (let i = 0; i < BOARD_RETRIES_MAX; i += 1) {
      await t.dispatcher.tick();
      if (i < BOARD_RETRIES_MAX - 1) {
        expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'start-failed', detail: '', attempts: 1, retries: i + 1 });
        t.advance(BOARD_START_SPACING_MS);
      }
    }
    expect(t.startRecipe).toHaveBeenCalledTimes(BOARD_RETRIES_MAX);
    expect(new Set(t.startRecipe.mock.calls.map(([input]) => input.key))).toEqual(new Set([KEY(row.id)]));
    const team = keySessions(t, KEY(row.id));
    expect(team).toHaveLength(2);
    expect(team.every((one) => one.lifecycle === 'closed')).toBe(true);
    expect(t.work.rooms).toHaveLength(0);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'retries-used', detail: 'start-failed', retries: 0 });
  });

  it('Cancel во время start — созданное убрано, запись cancelled, карточка не взята', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.recipeHooks.start = async () => { t.dispatcher.cancel(row.id); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.take).not.toHaveBeenCalled();
    expect(keySessions(t, KEY(row.id)).every((one) => one.lifecycle === 'closed')).toBe(true);
    expect(isRoomArchived(t.work.rooms[0]!)).toBe(true);
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('решение 15: Cancel после start и до взятия — карточка не взята, созданное убрано, cancelled', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    let reads = 0;
    t.hooks.onReadCards = () => {
      reads += 1;
      if (reads === 2) t.dispatcher.cancel(row.id); // второе чтение карточек — перед взятием
    };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.take).not.toHaveBeenCalled();
    expect(keySessions(t, KEY(row.id)).every((one) => one.lifecycle === 'closed')).toBe(true);
    expect(isRoomArchived(t.work.rooms[0]!)).toBe(true);
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('уборка не удалась — отметка retries, следующий тик дочищает и снимает её', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    let fails = 1;
    t.recipeHooks.archive = async () => { if (fails-- > 0) throw new Error('disk'); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'taken-elsewhere', retries: 1 });
    expect(isRoomArchived(t.work.rooms[0]!)).toBe(false);
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(isRoomArchived(t.work.rooms[0]!)).toBe(true);
    expect(t.row(row.id)).toMatchObject({ state: 'failed', retries: 0 });
  });

  it('recover: starting с комнатой ключа — start тем же ключом, вторая комната не создана, running', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    const members = t.teamFor(KEY(row.id), 4);
    const room = addRoom(t.work, { title: 'r', creator: 'human', ownerId: null, members, lead: members[0]! });
    room.start = { by: 'board', key: KEY(row.id) };
    t.store.update(row.id, { state: 'starting', attempts: 1, label: `b-012 · Plan and build · ${row.id}-1`, runRef: null });
    await t.dispatcher.recover();
    expect(t.startRecipe).toHaveBeenCalledTimes(1);
    expect(t.startRecipe.mock.calls[0]![0].key).toBe(KEY(row.id));
    expect(t.work.rooms).toHaveLength(1);
    expect(t.row(row.id)).toMatchObject({ state: 'running', runRef: `${WORK}/${room.id}` });
    expect(t.card().taken).toBe(`${WORK}/${room.id}`);
  });

  it('recover: комната ключа в архиве — cancelled, start не зван', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    const members = t.teamFor(KEY(row.id), 2);
    const room = addRoom(t.work, { title: 'r', creator: 'human', ownerId: null, members, lead: members[0]! });
    room.start = { by: 'board', key: KEY(row.id) };
    room.archivedAt = new Date(T0).toISOString();
    t.store.update(row.id, { state: 'starting', attempts: 1, runRef: null });
    await t.dispatcher.recover();
    expect(t.startRecipe).not.toHaveBeenCalled();
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('решение 16 и 3: карточку забрали у живой комнаты — комната цела; новый Delegate ждёт previous-run-open, после архива стартует', async () => {
    const t = setup();
    const first = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const room = t.work.rooms[0]!;
    delete t.card().taken;
    t.card().state = 'backlog';
    await t.dispatcher.tick();
    expect(t.row(first.id).state).toBe('cancelled');
    expect(isRoomArchived(room)).toBe(false);
    expect(t.closed).toHaveLength(0);
    const second = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(second.id)).toMatchObject({ state: 'waiting', reason: 'previous-run-open', detail: t.row(first.id).label });
    room.archivedAt = new Date(t.now()).toISOString();
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.row(second.id).state).toBe('running');
  });

  it('решение 13: watched — все участники; признак не ведущего продлевает аренду; архив комнаты — failed: room-archived, карточка назад', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const room = t.work.rooms[0]!;
    for (const id of room.members) transitionSession(t.work, id, 'active');
    await t.dispatcher.tick();
    expect(t.dispatcher.watched().map((ref) => ref.sessionId)).toEqual(room.members);
    t.advance(BOARD_LEASE_IDLE_MS - 60_000);
    t.dispatcher.sign({ projectPath: WORK_PROJECT, workId: WORK, sessionId: room.members[3]! }, t.now());
    t.advance(120_000);
    await t.dispatcher.tick();
    expect(t.row(row.id).state).toBe('running');
    room.archivedAt = new Date(t.now()).toISOString();
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'room-archived' });
    expect(t.card().taken).toBeUndefined();
    expect(t.notices.at(-1)!.text).toContain('the room was archived');
  });
});

describe('board dispatcher: правки ревью этапа 2 (S1–S6)', () => {
  const KEY = (id: string, attempt = 1) => `board:b-012:${id}-${attempt}`;
  const refused = (code: string, text = `${code}: refused`) => new HostError('bad_request', text, { code });
  const keySessions = (t: ReturnType<typeof setup>, key: string) => t.work.sessions.filter((one) => one.recipeStart?.key === key);
  const partial = (t: ReturnType<typeof setup>) => async (input: StartRecipeInput) => {
    t.teamFor(input.key!, 2);
    throw new HostError('internal', 'partial: created two', { code: 'partial' });
  };

  it('S1: отказ бюджета у стартера — следующий тик start не зовёт; после паузы — зовёт; Start now — сразу', async () => {
    const t = setup();
    t.recipeHooks.start = async () => { throw refused('recipe-limit'); };
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.startRecipe).toHaveBeenCalledTimes(1);
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', reason: 'limit-work', startAt: new Date(t.now() + BOARD_BUDGET_RECHECK_MS).toISOString() });
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(t.startRecipe).toHaveBeenCalledTimes(1);
    t.advance(BOARD_BUDGET_RECHECK_MS);
    await t.dispatcher.tick();
    expect(t.startRecipe).toHaveBeenCalledTimes(2);
    t.dispatcher.startNow(row.id);
    await t.dispatcher.tick();
    expect(t.startRecipe).toHaveBeenCalledTimes(3);
    expect(t.row(row.id).reason).toBe('limit-work');
  });

  it('S1: за 24 часа отказов бюджета — не больше 144 вызовов start, запись expired: waited-too-long', async () => {
    const t = setup();
    t.recipeHooks.start = async () => { throw refused('new-sessions'); };
    const row = await t.delegateRecipe();
    for (let at = 0; at <= BOARD_WAIT_MAX_MS + BOARD_TICK_MS; at += BOARD_TICK_MS) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    expect(t.startRecipe.mock.calls.length).toBeLessThanOrEqual(BOARD_WAIT_MAX_MS / BOARD_BUDGET_RECHECK_MS);
    expect(t.startRecipe.mock.calls.length).toBeGreaterThan(100);
    expect(t.row(row.id)).toMatchObject({ state: 'expired', reason: 'waited-too-long' });
  });

  it('S2: Cancel перед running и сбой уборки — отметка есть, тик дочищает', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.hooks.take = async () => { t.dispatcher.cancel(row.id); };
    let fails = 1;
    t.recipeHooks.archive = async () => { if (fails-- > 0) throw new Error('disk'); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', retries: 1 });
    expect(t.card().taken).toBeUndefined();
    t.advance(BOARD_TICK_MS);
    await t.dispatcher.tick();
    expect(isRoomArchived(t.work.rooms[0]!)).toBe(true);
    expect(t.row(row.id).retries).toBe(0);
  });

  it('S3: Start again при отметке — сначала уборка прошлой попытки; не вышло — conflict, запись не меняется', async () => {
    const t = setup();
    t.recipeHooks.start = partial(t);
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'waiting', retries: 1 });
    t.dispatcher.cancel(row.id);
    const failClose = t.sessions.close.getMockImplementation()!;
    t.sessions.close.mockImplementationOnce(async () => { throw new Error('busy'); });
    await expect(t.dispatcher.retry(row.id)).rejects.toMatchObject({
      code: 'conflict', message: 'Parley is still closing the sessions of the previous attempt. Try again in a minute.',
    });
    expect(t.row(row.id)).toMatchObject({ state: 'cancelled', retries: 1 });
    t.sessions.close.mockImplementation(failClose);
    expect((await t.dispatcher.retry(row.id))?.state).toBe('waiting');
    expect(keySessions(t, KEY(row.id)).every((one) => one.lifecycle === 'closed')).toBe(true);
  });

  it('S4: recover, комната ключа в архиве — сессии ключа закрыты, cancelled, start не зван', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    const members = t.teamFor(KEY(row.id), 2);
    const room = addRoom(t.work, { title: 'r', creator: 'human', ownerId: null, members, lead: members[0]! });
    room.start = { by: 'board', key: KEY(row.id) };
    room.archivedAt = new Date(T0).toISOString();
    t.store.update(row.id, { state: 'starting', attempts: 1, runRef: null });
    await t.dispatcher.recover();
    expect(t.startRecipe).not.toHaveBeenCalled();
    expect(keySessions(t, KEY(row.id)).every((one) => one.lifecycle === 'closed')).toBe(true);
    expect(t.row(row.id).state).toBe('cancelled');
  });

  it('S5: уборка сдаётся после BOARD_RETRIES_MAX — одно уведомление человеку', async () => {
    const t = setup();
    const row = await t.delegateRecipe();
    t.hooks.take = async () => { throw new SharedStateError('backlog-conflict'); };
    t.recipeHooks.archive = async () => { throw new Error('disk'); };
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    const before = t.notices.length;
    for (let i = 0; i < BOARD_RETRIES_MAX + 2; i += 1) {
      t.advance(BOARD_TICK_MS);
      await t.dispatcher.tick();
    }
    const label = t.row(row.id).label!;
    expect(t.notices.slice(before)).toEqual([{
      cardId: 'b-012', text: `Card b-012: Parley could not close the sessions it started for ${label}. Close them in the sidebar.`, ru: expect.any(String),
    }]);
    expect(t.row(row.id).retries).toBe(0);
  });

  it('S6: recipe-not-ready — failed: role-missing без текста для агента, своё уведомление', async () => {
    const t = setup();
    t.recipeHooks.start = async () => { throw refused('recipe-not-ready', 'recipe-not-ready: row 2 (builtin:critic) is missing; fix the recipe or ask the human.'); };
    const row = await t.delegateRecipe();
    t.advance(BOARD_START_DELAY_MS);
    await t.dispatcher.tick();
    expect(t.row(row.id)).toMatchObject({ state: 'failed', reason: 'role-missing', detail: '' });
    expect(t.notices.map((n) => n.text)).toEqual(['Card b-012: a role of the recipe builtin:plan-build is not available']);
  });
});
