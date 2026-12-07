import { describe, expect, it, vi } from 'vitest';
import {
  BOARD_ATTEMPTS_MAX, BOARD_RETRIES_MAX, BOARD_START_DELAY_MS, BOARD_STARTS_PER_HOUR, BOARD_TICK_MS, BOARD_WAIT_MAX_MS,
  DEFAULT_RESOURCE_LIMITS, ResourceDeniedError, SharedStateError, aliveRunsList, openMemoryDb,
} from '@parley/core';
import type { BoardItem, DispatchRow, ResourceLimits, WorkMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import type { HostText } from '../host-text.js';
import type { CreateSessionInput, CreatedSession, LaunchOutcome } from '../sessions/sessions-service.js';
import { createDispatchStore } from './dispatch-store.js';
import { createBoardDispatcher } from './dispatcher.js';

const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const CARD_PROJECT = '/projects/app';
const WORK_PROJECT = '/projects/app';
const WORK = 'w-0054';

/** Отказ бюджета в `launch` — форма из задачи 1.5 (`refuseLaunch` в sessions-service.ts). */
const budgetRefusal = (): HostError =>
  new HostError('conflict', 'session limit reached', { code: 'resource-budget', reason: 'concurrent', scope: 'work', limit: 24, used: 24 });

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

function setup(options: { limits?: Partial<ResourceLimits> } = {}) {
  let clock = T0;
  const db = openMemoryDb();
  const store = createDispatchStore(db, () => clock);
  const events: string[] = [];
  const cards: BoardItem[] = [
    { id: 'b-012', title: 'Update zod', details: 'Fix the types.', checked: false, section: null, state: 'backlog' },
  ];
  const card = (): BoardItem => cards[0]!;
  let next = 900;
  let limits: ResourceLimits = { ...DEFAULT_RESOURCE_LIMITS, ...options.limits };
  const map = (): WorkMap => ({
    schemaVersion: 2,
    work: { id: WORK, title: 'w', goal: '', status: 'active', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() },
    sessions: [],
    rooms: [],
    ...(recent > 0 ? { resources: { seq: 0, spawned: 0, spawnedByRoom: {}, attempts: [], recent: Array.from({ length: recent }, () => ({ kind: 'session' as const, at: new Date(clock).toISOString(), room: null })) } } : {}),
  });
  let recent = 0;
  const hooks = {
    create: async (input: CreateSessionInput): Promise<void> => { void input; },
    launch: async (): Promise<LaunchOutcome> => 'started',
    take: async (): Promise<void> => undefined,
    move: async (): Promise<void> => undefined,
  };
  const created: CreateSessionInput[] = [];
  const closed: SessionRef[] = [];
  const notices: { cardId: string; text: string; ru: string }[] = [];
  const sessions = {
    create: vi.fn(async (input: CreateSessionInput): Promise<CreatedSession> => {
      events.push('create');
      created.push(input);
      await hooks.create(input);
      return { projectPath: input.projectPath, workId: input.workId!, sessionId: `s-${next++}` };
    }),
    launch: vi.fn(async (ref: SessionRef): Promise<LaunchOutcome> => {
      events.push(`launch ${ref.sessionId}`);
      return hooks.launch();
    }),
    close: vi.fn(async (ref: SessionRef): Promise<void> => {
      events.push(`close ${ref.sessionId}`);
      closed.push(ref);
    }),
  };
  const take = vi.fn(async (input: Parameters<typeof import('../backlog/take-card.js').takeCard>[0]) => {
    events.push('take');
    await hooks.take();
    const target = input.target as { workId: string; sessionId: string };
    card().taken = `${target.workId}/${target.sessionId}`;
    card().state = 'in-progress';
    return [];
  });
  const moveCard = vi.fn(async (_path: string, id: string, to: 'backlog') => {
    // Р12: карточка возвращается ДО записи итога — запись в этот момент ещё `starting`.
    events.push(`move ${id} ${to} (row ${store.listProject(CARD_PROJECT)[0]?.state})`);
    await hooks.move();
    delete card().taken;
    card().state = 'backlog';
  });
  const dispatcher = createBoardDispatcher({
    store,
    sessions,
    take,
    readCards: async () => cards.map((item) => ({ ...item })),
    moveCard,
    readMap: async () => map(),
    limits: async () => limits,
    roleTitle: async (_path, role) => (role === 'builtin:executor' ? 'Executor' : null),
    leanAgents: async () => false,
    notify: (notice: { cardId: string; text: HostText }) => notices.push({ cardId: notice.cardId, text: notice.text.english, ru: notice.text.in('ru') }),
    now: () => clock,
  });
  const delegate = () => dispatcher.delegate({
    cardProjectPath: CARD_PROJECT, workProjectPath: WORK_PROJECT, cardId: 'b-012', workId: WORK,
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
  });
  const row = (id: string): DispatchRow => store.get(id)!;
  return {
    db, store, dispatcher, sessions, take, moveCard, cards, card, events, created, closed, notices, hooks, delegate, row,
    advance(ms: number) { clock += ms; },
    now: () => clock,
    setLimits(patch: Partial<ResourceLimits>) { limits = { ...DEFAULT_RESOURCE_LIMITS, ...patch }; },
    setRecentCreations(n: number) { recent = n; },
  };
}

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
      t.store.insert({ ...(base as Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt'>), cardId, state, startAt: new Date(T0 - 1).toISOString() });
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
      t.dispatcher.retry(row.id);
    }
    expect(t.row(row.id).state).toBe('failed');
    expect(t.dispatcher.retry(row.id)).toBeNull();
    expect(t.sessions.create).toHaveBeenCalledTimes(BOARD_ATTEMPTS_MAX);
  });

  it('retry ставит startAt = now + 120 с и обнуляет retries', async () => {
    const t = setup();
    const row = await t.delegate();
    t.dispatcher.cancel(row.id);
    t.advance(5_000);
    expect(t.dispatcher.retry(row.id)).toMatchObject({ state: 'waiting', retries: 0, startAt: new Date(t.now() + BOARD_START_DELAY_MS).toISOString() });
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
    expect(t.dispatcher.retry(row.id)?.doneAt).toBeNull();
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
