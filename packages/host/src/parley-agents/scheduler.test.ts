import { afterEach, describe, expect, it, vi } from 'vitest';
import { openMemoryDb, type AgentMode, type MemoryPressure, type ParsedAgent, type ProviderLimits } from '@parley/core';
import { createAgentRuns, RUN_SPENT_WINDOW_MS, type AgentRuns, type RunInput } from './runs.js';
import type { RunEnd, RunHandle, RunRequest, RunResult } from './run-executor.js';
import { nextDue, RUN_MINUTES_PER_DAY, SCHEDULE_FAILURES_MAX, type AgentSchedule, type PauseReason } from './schedule-rules.js';
import { createScheduleStore, type ScheduleStore } from './schedules.js';
import { createScheduler, SCHEDULE_JITTER_MS, SCHEDULE_TICK_MS, SCHEDULE_WAKE_DELAY_MS, type SchedulerDeps } from './scheduler.js';
import { scheduleFingerprint } from './schedule-fingerprint.js';

// Тесты идут на настоящем хранилище расписаний и настоящей очереди запусков (`createAgentRuns` на `openMemoryDb()`) с подставным
// исполнителем: так видно, что в очередь и в базу уходит на самом деле и что очередь отдаёт слушателю в конце запуска.
// Исключения очереди и хранилища подставляются обёртками над настоящими объектами.

const HOME = '/home/parley-test';
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number): string => new Date(ms).toISOString();

const agentFile = (stem: string, hash: string, name = 'Build watcher'): ParsedAgent => ({
  status: 'valid',
  agent: { stem, id: `parley:${stem}`, name, description: 'Watches the build', tools: [], instructions: 'Watch it.', mode: 'reads', color: 'clay', hash },
});

const baseSchedule = (patch: Partial<AgentSchedule> = {}): AgentSchedule => ({
  id: 'sch-1',
  agent: 'watcher',
  agentHash: 'hash-1',
  projectPath: '/work/project',
  task: 'Check the build',
  provider: 'claude',
  model: null,
  everyMinutes: 15,
  when: { every: patch.everyMinutes ?? 15 },
  name: null,
  kind: 'timer',
  columnKey: null,
  workId: null,
  expiresDays: 7,
  startWithoutMe: false,
  maxMinutes: 10,
  state: 'active',
  pauseReason: null,
  nextDueAt: iso(T0),
  expiresAt: iso(T0 + 7 * 24 * HOUR),
  failures: 0,
  createdAt: iso(T0 - HOUR),
  updatedAt: iso(T0 - HOUR),
  ...patch,
});

const ended = (end: RunEnd): RunResult => ({ end, agentHash: 'hash-1', calls: 0, toolRefs: [], usage: null, providerSessionId: null });
const failedWith = (reason: Extract<RunEnd, { state: 'failed' }>['reason']): RunResult => ended({ state: 'failed', reason, summary: `failed: ${reason}` });
const doneRun = (): RunResult => ended({ state: 'done', summary: 'all good' });

interface Fake {
  request: RunRequest;
  end(result: RunResult): void;
}

function setup() {
  const db = openMemoryDb();
  const clock = { at: T0 };
  // по умолчанию первый тик после start() далеко (0.9 разброса): тест, которому нужен тик сразу, ставит 0
  const rnd = { value: 0.9 };
  const store = createScheduleStore(db, () => clock.at);

  // исполнитель запуска: запись идёт, пока тест не завершит её
  const fakes: Fake[] = [];
  const execute = vi.fn((request: RunRequest): RunHandle => {
    let resolve: (result: RunResult) => void = () => {};
    fakes.push({ request, end: (result) => resolve(result) });
    return { cancel: () => resolve(ended({ state: 'interrupted', summary: 'cancelled' })), done: new Promise<RunResult>((res) => (resolve = res)) };
  });
  const log = vi.fn();
  const real = createAgentRuns({ db, home: HOME, execute, now: () => clock.at, log });

  // что ломается и что удерживается по требованию теста
  const fail = { submit: false, skip: false, update: 0, family: false };
  const hold: { readAgent: Promise<void> | null; family: Promise<void> | null } = { readAgent: null, family: null };
  const submitted: string[] = [];
  const dueAtSubmit: Array<string | undefined> = [];
  const runs: AgentRuns = {
    ...real,
    submit: (input: RunInput) => {
      submitted.push(input.scheduleId ?? '');
      dueAtSubmit.push(store.get(input.scheduleId ?? '')?.nextDueAt);
      if (fail.submit) throw new Error('queue is broken');
      return real.submit(input);
    },
    skip: (input: RunInput, reason: string, summary?: string) => {
      dueAtSubmit.push(store.get(input.scheduleId ?? '')?.nextDueAt);
      if (fail.skip) throw new Error('queue is broken');
      return real.skip(input, reason, summary);
    },
    spentMinutes: vi.fn((since: number) => real.spentMinutes(since)),
  };
  const guardedStore: ScheduleStore = {
    ...store,
    update: (id, patch) => {
      if (fail.update > 0) {
        fail.update -= 1;
        throw new Error('database is locked');
      }
      store.update(id, patch);
    },
  };

  const agents = new Map<string, ParsedAgent | null | Error>([['watcher', agentFile('watcher', 'hash-1')]]);
  const readAgent = vi.fn(async (stem: string): Promise<ParsedAgent | null> => {
    if (hold.readAgent !== null) await hold.readAgent;
    const found = agents.get(stem);
    if (found instanceof Error) throw found;
    return found ?? null;
  });
  const families = new Map<string, string | null>([['claude', 'claude']]);
  const family = vi.fn(async (provider: string): Promise<string | null> => {
    if (hold.family !== null) await hold.family;
    if (fail.family) throw new Error('no provider registry');
    return families.get(provider) ?? null;
  });
  const runModel = vi.fn<SchedulerDeps['runModel']>(async (_agent, _provider, choice) => choice);
  const limitsNow: { value: ProviderLimits | null } = { value: null };
  const limits = { get: vi.fn<(provider: string) => ProviderLimits | null>(() => limitsNow.value) };
  const pressure: { level: MemoryPressure } = { level: 'normal' };
  const notify = vi.fn();
  const changed = vi.fn();

  const ready = vi.fn<(schedule: AgentSchedule, mode: AgentMode) => Promise<{ reason: PauseReason; text: string } | null>>(async () => null);
  const cards = {
    alive: vi.fn<(id: string) => boolean>(() => false),
    last: vi.fn<() => { id: string; createdAt: string } | undefined>(() => undefined),
    start: vi.fn<SchedulerDeps['cards']['start']>(async (_schedule, _agentId, beforeInsert) => {
      beforeInsert();
      return { kind: 'card' as const, cardId: 'b-1', dispatchId: 'bd1' };
    }),
  };
  const scheduler = createScheduler({
    cards,
    ready,
    store: guardedStore,
    runs,
    readAgent,
    runModel,
    family,
    limits,
    pressure: { current: () => ({ level: pressure.level }) },
    notify,
    changed,
    now: () => clock.at,
    random: () => rnd.value,
    log,
  });

  return {
    runModel, db, clock, rnd, store, runs, real, scheduler, cards, ready, fakes, execute, log, fail, hold, submitted, dueAtSubmit, agents, readAgent, families, family, limitsNow, limits, pressure, notify, changed,
    add: (patch: Partial<AgentSchedule> = {}): AgentSchedule => {
      const schedule = baseSchedule(patch);
      store.insert(schedule);
      return schedule;
    },
  };
}

it('не запускает и не просрочивает даже правило колонки со старой датой', async () => {
  const t = setup();
  t.add({ kind: 'column', when: null, everyMinutes: 0, columnKey: 'review', nextDueAt: iso(T0 - HOUR), expiresAt: iso(T0 - HOUR) });
  await t.scheduler.tick();
  expect(t.store.get('sch-1')).toMatchObject({ state: 'active', nextDueAt: iso(T0 - HOUR) });
  expect(t.readAgent).not.toHaveBeenCalled();
  expect(t.submitted).toEqual([]);
  expect(t.notify).not.toHaveBeenCalled();
});

it('ставит таймер и правило колонки на паузу после архивирования их работы', async () => {
  const t = setup();
  const projectPath = '/work/project';
  t.db.prepare(`INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json)
    VALUES (?, 'w-1', 'Work', 'active', ?, '{}', '{}')`).run(projectPath, iso(T0));
  t.add({ id: 'timer', workId: 'w-1' });
  t.add({ id: 'rule', workId: 'w-1', kind: 'column', when: null, everyMinutes: 0, columnKey: 'review' });
  t.db.prepare("UPDATE works SET status = 'archived' WHERE project_path = ? AND id = 'w-1'").run(projectPath);
  await t.scheduler.tick();
  expect(t.store.list().map(({ state, pauseReason }) => ({ state, pauseReason }))).toEqual([
    { state: 'paused', pauseReason: 'workspace-archived' },
    { state: 'paused', pauseReason: 'workspace-archived' },
  ]);
  expect(t.submitted).toEqual([]);
});

type Setup = ReturnType<typeof setup>;

/** Макрозадача: очередь и слушатель успевают дойти до конца цепочки обещаний. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
/** Запуск расписания закончился: итог исполнителя, затем слушатель. */
async function endRun(t: Setup, index: number, result: RunResult): Promise<void> {
  t.fakes[index]!.end(result);
  await flush();
}
const gate = (): { promise: Promise<void>; open(): void } => {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};
const runsOf = (t: Setup, scheduleId = 'sch-1') => t.runs.list({ scheduleId, limit: 100 });

afterEach(() => {
  // Сначала шпионы, потом настоящие таймеры: шпион на setTimeout под подставными часами оборачивает подставной setTimeout, и
  // `useRealTimers` до `restoreAllMocks` оставил бы его глобальным для следующих тестов.
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('тик полной сессии', () => {
  function session(mode: 'session' | 'own' = 'session') {
    const t = setup();
    const parsed = agentFile('watcher', 'hash-1');
    if (parsed.status !== 'valid') throw new Error('Invalid fixture');
    t.agents.set('watcher', { ...parsed, agent: { ...parsed.agent, mode } });
    t.db.prepare(`INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json)
      VALUES ('/work/project', 'w-1', 'Work', 'active', ?, '{}', '{}')`).run(iso(T0));
    t.add({ workId: 'w-1', everyMinutes: 1440, startWithoutMe: true, ...(mode === 'session' && { sessionAccess: 'full' }) });
    return t;
  }

  it('пропускает живую карточку, а без живой записи начинает новый отсчёт независимо от расхода минут', async () => {
    const t = session();
    vi.mocked(t.runs.spentMinutes).mockReturnValue(RUN_MINUTES_PER_DAY);
    t.cards.alive.mockReturnValueOnce(true);
    await t.scheduler.tick();
    expect(runsOf(t)).toMatchObject([{ state: 'skipped', reason: 'previous-card-open' }]);
    expect(t.cards.start).not.toHaveBeenCalled();
    t.clock.at += 24 * HOUR;
    await t.scheduler.tick();
    expect(t.cards.start).toHaveBeenCalledWith(expect.objectContaining({ workId: 'w-1', id: 'sch-1', mode: 'session' }), 'parley:watcher', expect.any(Function), 'countdown');
    expect(t.runs.spentMinutes).not.toHaveBeenCalled();
    expect(t.submitted).toEqual([]);
  });

  it('ставит расписание на паузу после первого отказа диспетчера', async () => {
    const t = session();
    t.cards.start.mockRejectedValueOnce(new Error('Refused'));
    await t.scheduler.tick();
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'dispatch-failed', failures: 1 });
  });

  it.each(['failed', 'needs-you'] as const)('сразу применяет %s только к своему расписанию', state => {
    const t = session();
    t.add({ id: 'other' });
    const previous = scheduleFingerprint(t.store.get('sch-1')!);
    t.store.update('sch-1', { task: 'Different task' });
    t.scheduler.dispatchChanged({ trigger: 'schedule', scheduleId: 'sch-1', state, prompt: previous });
    expect(t.store.get('sch-1')?.state).toBe('active');
    const prompt = scheduleFingerprint(t.store.get('sch-1')!);
    t.store.update('sch-1', { nextDueAt: iso(T0 + HOUR) });
    t.scheduler.dispatchChanged({ trigger: 'schedule', scheduleId: 'sch-1', state, prompt });
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: state === 'failed' ? 'dispatch-failed' : state });
    expect(t.store.get('other')?.state).toBe('active');
  });

  it('notifies once when a refused scheduled request pauses its schedule', () => {
    const t = session();
    const prompt = scheduleFingerprint(t.store.get('sch-1')!);
    const dispatch = { trigger: 'schedule', scheduleId: 'sch-1', prompt } as const;
    t.scheduler.dispatchChanged({ ...dispatch, state: 'returning' });
    expect(t.notify).not.toHaveBeenCalled();
    const failed = { ...dispatch, state: 'failed' } as const;
    t.scheduler.dispatchChanged(failed);
    t.scheduler.dispatchChanged(failed);
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'dispatch-failed' });
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'sch-1' }), 'dispatch-failed', 'watcher');
  });

  it('агент own готов (задача 11.5): тик создаёт карточку, как у session; провайдер проверяется в режиме own', async () => {
    const t = session('own');
    await t.scheduler.tick();
    expect(t.ready).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude' }), 'own');
    expect(t.cards.start).toHaveBeenCalledWith(expect.objectContaining({ workId: 'w-1', id: 'sch-1', mode: 'own' }), 'parley:watcher', expect.any(Function), 'countdown');
    expect(t.submitted).toEqual([]);
  });

  it('провайдер не может запустить агента own: плановый запуск записан с причиной, расписание на паузе, не удалено; ручной — отказ без записи', async () => {
    const t = session('own');
    t.ready.mockResolvedValue({ reason: 'dispatch-failed', text: 'needs an agent token' });
    await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('needs an agent token');
    expect(runsOf(t)).toEqual([]);
    t.store.update('sch-1', { state: 'active', pauseReason: null });
    await t.scheduler.tick();
    expect(runsOf(t)).toMatchObject([{ state: 'skipped', reason: 'provider-not-ready', summary: 'needs an agent token' }]);
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'dispatch-failed' });
    expect(t.cards.start).not.toHaveBeenCalled();
  });

  it.each([15, 30, 60])('тикает с интервалом %i минут при полном согласии независимо от старой галочки', async everyMinutes => {
    const t = session();
    t.store.update('sch-1', { when: { every: everyMinutes }, everyMinutes, startWithoutMe: false });
    await t.scheduler.tick();
    expect(t.cards.start).toHaveBeenCalledOnce();
    expect(t.store.get('sch-1')).toMatchObject({ state: 'active', nextDueAt: iso(T0 + everyMinutes * MINUTE) });
  });

  it.each(['tick', 'runNow'] as const)('старый session-таймер блокирует %s до проверки провайдера, даже если изменился хеш агента', async start => {
    const t = session();
    t.store.update('sch-1', { sessionAccess: null, agentHash: 'old-read-hash' });
    if (start === 'tick') await t.scheduler.tick();
    else await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('Save the schedule again');
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'resave-required', nextDueAt: iso(T0) });
    expect(t.ready).not.toHaveBeenCalled();
    expect(t.cards.start).not.toHaveBeenCalled();
    expect(t.submitted).toEqual([]);
  });

  it('Run now ставит Reads в очередь по сохранённым полям и не переносит будущий срок', async () => {
    const t = setup();
    const schedule = t.add({ nextDueAt: iso(T0 + HOUR), model: 'haiku', maxMinutes: 7 });
    const result = await t.scheduler.runNow(schedule.id);
    expect(result).toEqual({ kind: 'run', runId: expect.any(String) });
    expect(runsOf(t)).toMatchObject([{ scheduleId: schedule.id, trigger: 'schedule', agentHash: schedule.agentHash, task: schedule.task, projectPath: schedule.projectPath, provider: schedule.provider, model: schedule.model, maxMinutes: schedule.maxMinutes }]);
    expect(t.store.get(schedule.id)).toEqual(schedule);
  });

  it.each([
    ['click', 'tick'],
    ['tick', 'click'],
    ['click', 'click'],
  ] as const)('Reads: %s ждёт, пока %s запускает и завершает единственный запуск', async (waiting, winner) => {
    const t = setup();
    const schedule = t.add();
    const entered = gate();
    const release = gate();
    t.ready.mockImplementationOnce(async () => {
      entered.open();
      await release.promise;
      return null;
    });
    const start = {
      click: () => t.scheduler.runNow(schedule.id),
      tick: () => t.scheduler.tick(),
    };

    const pending = start[waiting]();
    await entered.promise;
    await start[winner]();
    await endRun(t, 0, doneRun());
    expect(t.runs.alive(schedule.id)).toBe(false);
    release.open();
    const [outcome] = await Promise.allSettled([pending]);

    expect(t.submitted).toEqual([schedule.id]);
    expect(outcome).toMatchObject(waiting === 'click'
      ? { status: 'rejected', reason: { code: 'conflict' } }
      : { status: 'fulfilled' });
    expect(runsOf(t).map(run => run.state)).toEqual(waiting === 'tick' ? ['skipped', 'done'] : ['done']);
    const due = waiting === 'tick' || winner === 'tick' ? nextDue(schedule.when!, T0) : schedule.nextDueAt;
    expect(t.store.get(schedule.id)?.nextDueAt).toBe(due);

    await expect(t.scheduler.runNow(schedule.id)).resolves.toMatchObject({ kind: 'run' });
    expect(t.submitted).toEqual([schedule.id, schedule.id]);
    expect(t.store.get(schedule.id)?.nextDueAt).toBe(due);
  });

  it('пропускает ожидающий таймер, если его ручной запуск успел завершиться', async () => {
    const t = setup();
    const first = t.add({ id: 'first', nextDueAt: iso(T0 - MINUTE) });
    const second = t.add({ id: 'second' });
    const entered = gate();
    const release = gate();
    t.ready.mockImplementationOnce(async () => {
      entered.open();
      await release.promise;
      return null;
    });

    const tick = t.scheduler.tick();
    await entered.promise;
    await expect(t.scheduler.runNow(second.id)).resolves.toMatchObject({ kind: 'run' });
    await endRun(t, 0, doneRun());
    expect(t.runs.alive(second.id)).toBe(false);
    release.open();
    await tick;

    expect(t.submitted).toEqual([second.id, first.id]);
    expect(t.store.get(second.id)?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
    await expect(t.scheduler.runNow(second.id)).resolves.toMatchObject({ kind: 'run' });
    expect(t.submitted).toEqual([second.id, first.id, second.id]);
    expect(t.store.get(second.id)?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
  });

  it.each(['session', 'own'] as const)('Run now у %s передаёт сохранённую цель и запускает карточку сразу', async mode => {
    const t = session(mode);
    t.store.update('sch-1', { task: 'Saved task', model: 'sonnet', nextDueAt: iso(T0 + HOUR) });
    const before = t.store.get('sch-1');
    await expect(t.scheduler.runNow('sch-1')).resolves.toEqual({ kind: 'card', cardId: 'b-1', dispatchId: 'bd1' });
    expect(t.cards.start).toHaveBeenCalledWith({ ...before, mode }, 'parley:watcher', expect.any(Function), 'now');
    expect(t.store.get('sch-1')).toEqual(before);
  });

  it.each(['pause', 'edit', 'delete', 'archive', 'revoke access'] as const)('Run now перепроверяет таймер перед записью карточки после %s', async action => {
    const t = session();
    const inserted = vi.fn();
    t.cards.start.mockImplementationOnce(async (_schedule, _agent, beforeInsert) => {
      if (action === 'pause') t.store.update('sch-1', { state: 'paused', pauseReason: 'human' });
      if (action === 'edit') t.store.update('sch-1', { task: 'Edited task' });
      if (action === 'delete') t.store.delete('sch-1');
      if (action === 'archive') t.db.prepare("UPDATE works SET status = 'archived' WHERE id = 'w-1'").run();
      if (action === 'revoke access') t.store.update('sch-1', { sessionAccess: null });
      beforeInsert();
      inserted();
      return { kind: 'card', cardId: 'b-1', dispatchId: 'bd1' };
    });
    await expect(t.scheduler.runNow('sch-1')).rejects.toMatchObject({ code: 'conflict' });
    expect(inserted).not.toHaveBeenCalled();
    if (action === 'archive') expect(t.store.get('sch-1')?.pauseReason).toBe('workspace-archived');
  });

  it('при гонке клика и тика на записи карточки выигрывает один', async () => {
    const t = session();
    let open = false;
    let waiting = 0;
    let release = () => {};
    const bothReady = new Promise<void>(resolve => { release = resolve; });
    const inserted = vi.fn();
    t.cards.alive.mockImplementation(() => open);
    t.cards.start.mockImplementation(async (_schedule, _agent, beforeInsert, start) => {
      if (++waiting === 2) release();
      await bothReady;
      beforeInsert();
      open = true;
      inserted(start);
      return { kind: 'card', cardId: 'b-1', dispatchId: 'bd1' };
    });
    // Оба запроса прошли первоначальную проверку; запись разрешается только одному.
    const outcomes = await Promise.allSettled([t.scheduler.tick(), t.scheduler.runNow('sch-1')]);
    expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: { code: 'conflict', message: expect.stringContaining('already active') } });
    expect(inserted.mock.calls).toEqual([['countdown']]);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(iso(T0 + 24 * HOUR));
  });

  it('отказывает ожидающему записи клику, если карточка тика уже закончилась', async () => {
    const t = session();
    const entered = gate();
    const release = gate();
    const inserted = vi.fn();
    t.cards.start.mockImplementation(async (_schedule, _agent, beforeInsert, start) => {
      if (start === 'now') {
        entered.open();
        await release.promise;
      }
      beforeInsert();
      inserted(start);
      return { kind: 'card', cardId: 'b-1', dispatchId: 'bd1' };
    });
    const pending = t.scheduler.runNow('sch-1');
    await entered.promise;
    await t.scheduler.tick();
    release.open();
    await expect(pending).rejects.toMatchObject({ code: 'conflict' });
    expect(inserted.mock.calls).toEqual([['countdown']]);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(iso(T0 + 24 * HOUR));
  });

  it('живой Reads после смены режима блокирует Run now и тик session', async () => {
    const t = session();
    const run = t.runs.submit({
      scheduleId: 'sch-1', agent: 'watcher', expectedHash: 'old-read-hash', projectPath: '/work/project',
      provider: 'claude', model: null, task: 'Old Reads task', trigger: 'schedule', maxMinutes: 10,
    });
    await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('already active');
    expect(t.store.get('sch-1')?.nextDueAt).toBe(iso(T0));
    await t.scheduler.tick();
    expect(runsOf(t)).toMatchObject([{ state: 'skipped', reason: 'previous-run-alive' }, { id: run.id }]);
    expect(t.cards.start).not.toHaveBeenCalled();
  });

  it('живой запуск карточки после смены режима блокирует Run now и тик Reads', async () => {
    const t = setup();
    t.add();
    t.cards.alive.mockReturnValue(true);
    await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('already active');
    await t.scheduler.tick();
    expect(runsOf(t)).toMatchObject([{ state: 'skipped', reason: 'previous-card-open' }]);
    expect(t.submitted).toEqual([]);
  });

  it('карточка разрывает серию одинаковых пропусков', async () => {
    const t = session();
    t.pressure.level = 'critical';
    await t.scheduler.tick();
    t.clock.at += MINUTE;
    t.pressure.level = 'normal';
    await t.scheduler.runNow('sch-1');
    t.cards.last.mockReturnValue({ id: 'bd1', createdAt: iso(t.clock.at) });
    t.pressure.level = 'critical';
    t.clock.at = T0 + 24 * HOUR;
    await t.scheduler.tick();
    t.clock.at += 24 * HOUR;
    await t.scheduler.tick();
    expect(runsOf(t).map(run => run.reason)).toEqual(['memory', 'memory']);
  });

  it.each(['provider', 'hash', 'work'] as const)('проверяет перед запуском: %s', async invalid => {
    const t = session();
    if (invalid === 'provider') t.ready.mockResolvedValue({ reason: 'session-unavailable', text: 'Scheduled session unavailable' });
    if (invalid === 'hash') t.store.update('sch-1', { agentHash: 'old' });
    if (invalid === 'work') t.store.update('sch-1', { workId: 'w-2' });
    await t.scheduler.tick();
    expect(t.store.get('sch-1')?.state).toBe('paused');
    expect(t.cards.start).not.toHaveBeenCalled();
    expect(t.submitted).toEqual([]);
  });

  it('пауза между созданием карточки и записью диспетчера отзывает запуск', async () => {
    const t = session();
    const inserted = vi.fn();
    t.cards.start.mockImplementationOnce(async (_schedule, _agent, beforeInsert) => {
      t.store.update('sch-1', { state: 'paused', pauseReason: 'human' });
      beforeInsert();
      inserted();
      return { kind: 'card', cardId: 'b-1', dispatchId: 'bd1' };
    });
    await t.scheduler.tick();
    expect(t.cards.start).toHaveBeenCalledOnce();
    expect(t.store.get('sch-1')?.pauseReason).toBe('human');
    expect(inserted).not.toHaveBeenCalled();
  });
});

describe('планировщик агентов: тик', () => {
  it('Run now учитывает тот же бюджет Reads и не сдвигает срок при отказе', async () => {
    const t = setup();
    const before = t.add();
    vi.mocked(t.runs.spentMinutes).mockReturnValue(RUN_MINUTES_PER_DAY);
    await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('daily Reads budget');
    expect(t.store.get('sch-1')).toEqual(before);
    expect(t.submitted).toEqual([]);
  });

  it('Run now ставит истёкший таймер на паузу до его следующего срока', async () => {
    const t = setup();
    t.add({ expiresAt: iso(T0), nextDueAt: iso(T0 + HOUR) });
    await expect(t.scheduler.runNow('sch-1')).rejects.toThrow('has expired');
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'expired', nextDueAt: iso(T0 + HOUR) });
    expect(t.submitted).toEqual([]);
  });

  it.each([
    ['claude', 'haiku'],
    ['codex', 'gpt-6-astra'],
    ['qwen', 'qwen3-coder-plus'],
    ['kimi', 'kimi-k2.5'],
  ])('тик Reads на %s передаёт сохранённую цель в очередь и переносит срок', async (provider, model) => {
    const t = setup();
    const schedule = t.add({ everyMinutes: 30, maxMinutes: 7, provider, model });
    await t.scheduler.tick();
    expect(t.ready.mock.calls).toEqual([[schedule, 'reads']]);
    expect(runsOf(t)).toMatchObject([{ scheduleId: schedule.id, trigger: 'schedule', agent: 'watcher', agentHash: 'hash-1', maxMinutes: 7, provider, model, projectPath: '/work/project', task: 'Check the build', state: 'running' }]);
    expect(t.fakes[0]!.request).toMatchObject({ agent: 'watcher', expectedHash: 'hash-1', maxMinutes: 7, provider, model });
    expect(t.store.get(schedule.id)?.nextDueAt).toBe(nextDue({ every: 30 }, T0));
    expect(t.cards.start).not.toHaveBeenCalled();
    expect(t.changed).toHaveBeenCalled();
  });

  it.each(['tick', 'click'])('Reads ставит таймер на паузу при недоступности провайдера (%s)', async action => {
    const t = setup();
    const schedule = t.add({ provider: 'kimi', model: 'kimi-k2.5' });
    const text = 'Sign in to Kimi Code first';
    t.ready.mockResolvedValue({ reason: 'target-unavailable', text });

    if (action === 'tick') await t.scheduler.tick();
    else await expect(t.scheduler.runNow(schedule.id)).rejects.toMatchObject({ code: 'conflict', message: text });

    expect(t.ready.mock.calls).toEqual([[schedule, 'reads']]);
    expect(t.store.get(schedule.id)).toMatchObject({ state: 'paused', pauseReason: 'target-unavailable', nextDueAt: schedule.nextDueAt });
    expect(t.submitted).toEqual([]);
    expect(t.cards.start).not.toHaveBeenCalled();
  });

  it('расписание, чей срок не настал, не трогается и файл агента не читается', async () => {
    const t = setup();
    t.add({ nextDueAt: iso(T0 + 1) });
    await t.scheduler.tick();
    expect(t.readAgent).not.toHaveBeenCalled();
    expect(runsOf(t)).toHaveLength(0);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(iso(T0 + 1));
  });

  it('два расписания со сроком идут по порядку сроков, а не по порядку создания', async () => {
    const t = setup();
    t.add({ id: 'late', nextDueAt: iso(T0 - MINUTE) });
    t.add({ id: 'early', nextDueAt: iso(T0 - 5 * MINUTE) });
    await t.scheduler.tick();
    expect(t.submitted).toEqual(['early', 'late']);
  });

  it('входные данные правил: хеш файла, лимиты провайдера расписания, давление памяти и расход за окно от now()', async () => {
    const t = setup();
    t.add({ provider: 'glm' });
    t.limitsNow.value = { fiveHour: { usedPercent: 95, resetsAt: null }, week: null, at: iso(T0) };
    await t.scheduler.tick();
    expect(t.limits.get).toHaveBeenCalledWith('glm');
    expect(t.runs.spentMinutes).toHaveBeenCalledWith(T0 - RUN_SPENT_WINDOW_MS);
    expect(runsOf(t).map((run) => [run.state, run.reason])).toEqual([['skipped', 'limit-near']]);
  });

  it('критическое давление памяти даёт запись skipped и перенос срока без запуска', async () => {
    const t = setup();
    t.add({ everyMinutes: 20 });
    t.pressure.level = 'critical';
    await t.scheduler.tick();
    expect(t.execute).not.toHaveBeenCalled();
    const [skipped] = runsOf(t);
    expect(skipped).toMatchObject({ state: 'skipped', reason: 'memory', trigger: 'schedule', scheduleId: 'sch-1', agentHash: 'hash-1' });
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 20 }, T0));
    expect(t.changed).toHaveBeenCalled();
  });

  it('исчерпанный суточный предел даёт пропуск daily-budget', async () => {
    const t = setup();
    t.add();
    for (let i = 0; i < 3; i += 1) {
      const started = iso(T0 - (5 - i) * HOUR);
      t.db
        .prepare(
          `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, model, "trigger", state, max_minutes, created_at, started_at, ended_at) VALUES (?, NULL, 'other', '', '/p', 't', 'claude', NULL, 'manual', 'done', 60, ?, ?, ?)`,
        )
        .run(`seed-${i}`, started, started, iso(T0 - (4 - i) * HOUR));
    }
    expect(t.real.spentMinutes(T0 - RUN_SPENT_WINDOW_MS)).toBe(RUN_MINUTES_PER_DAY);
    await t.scheduler.tick();
    expect(t.execute).not.toHaveBeenCalled();
    expect(runsOf(t).map((run) => [run.state, run.reason])).toEqual([['skipped', 'daily-budget']]);
  });

  it('суточный предел считает и обещанное: идущий запуск по своему пределу, ждущие целиком; расписания одного тика уходят в очередь, пока начатое и обещанное не дойдут до предела, остальные — пропуск daily-budget', async () => {
    const t = setup();
    const maxMinutes = 10;
    // Расход за сутки на два запуска меньше предела: нарезан записями не длиннее часа, чтобы не упереться в maxMinutes записи.
    const seeded = RUN_MINUTES_PER_DAY - 2 * maxMinutes;
    let left = seeded;
    for (let i = 0; left > 0; i += 1) {
      const minutes = Math.min(left, 60);
      const started = T0 - 10 * HOUR + i * HOUR;
      t.db
        .prepare(
          `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, model, "trigger", state, max_minutes, created_at, started_at, ended_at) VALUES (?, NULL, 'other', '', '/p', 't', 'claude', NULL, 'manual', 'done', 60, ?, ?, ?)`,
        )
        .run(`seed-${i}`, iso(started), iso(started), iso(started + minutes * MINUTE));
      left -= minutes;
    }
    expect(t.real.spentMinutes(T0 - RUN_SPENT_WINDOW_MS)).toBe(seeded);
    for (let i = 0; i < 5; i += 1) t.add({ id: `s${i}`, maxMinutes, nextDueAt: iso(T0 - (5 - i) * MINUTE) });
    await t.scheduler.tick();
    // Первый запуск встаёт сразу и обещает весь предел (идущий в расход ещё не вошёл), второй ждёт и обещает свой: предел достигнут, остальные пропущены.
    const promised = Math.ceil((RUN_MINUTES_PER_DAY - seeded) / maxMinutes);
    expect(t.submitted).toEqual(['s0', 's1']);
    expect(t.submitted).toHaveLength(promised);
    expect(t.runs.reservedMinutes()).toBe(promised * maxMinutes);
    for (const id of ['s2', 's3', 's4']) expect(runsOf(t, id).map((run) => [run.state, run.reason])).toEqual([['skipped', 'daily-budget']]);
    expect(t.execute).toHaveBeenCalledOnce();
  });

  it('идущий запуск считается по пределу целиком: 178 минут расхода и идущий минуту из десяти не пускают ещё один запуск, перебор не больше одного', async () => {
    const t = setup();
    const maxMinutes = 10;
    // 178 минут за сутки, как в сценарии ревью: записями по часу и остаток.
    let left = RUN_MINUTES_PER_DAY - 2;
    for (let i = 0; left > 0; i += 1) {
      const minutes = Math.min(left, 60);
      const started = T0 - 12 * HOUR + i * HOUR;
      t.db
        .prepare(
          `INSERT INTO agent_runs (id, schedule_id, agent, agent_hash, project_path, task, provider, model, "trigger", state, max_minutes, created_at, started_at, ended_at) VALUES (?, NULL, 'other', '', '/p', 't', 'claude', NULL, 'manual', 'done', 60, ?, ?, ?)`,
        )
        .run(`seed-${i}`, iso(started), iso(started), iso(started + minutes * MINUTE));
      left -= minutes;
    }
    t.add({ id: 'first', maxMinutes, nextDueAt: iso(T0 - MINUTE) });
    await t.scheduler.tick(); // 178 < 180: первый запуск идёт
    expect(t.submitted).toEqual(['first']);
    t.clock.at = T0 + MINUTE; // идёт минуту из десяти: spentMinutes = 179, но 9 минут уже обещаны
    t.add({ id: 'second', maxMinutes, nextDueAt: iso(T0 + MINUTE - 1) });
    expect(t.real.spentMinutes(t.clock.at - RUN_SPENT_WINDOW_MS)).toBe(RUN_MINUTES_PER_DAY - 2 + 1);
    await t.scheduler.tick();
    expect(t.submitted).toEqual(['first']);
    expect(runsOf(t, 'second').map((run) => [run.state, run.reason])).toEqual([['skipped', 'daily-budget']]);
  });

  it('серия одинаковых пропусков пишется один раз, срок при этом переносится каждый раз; другая причина пишется снова', async () => {
    const t = setup();
    t.add({ everyMinutes: 15 });
    t.pressure.level = 'critical';
    await t.scheduler.tick();
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    expect(runsOf(t).map((run) => run.reason)).toEqual(['memory']);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 15 }, t.clock.at));
    // давление спало, но предел лимита близок: причина другая — запись нужна
    t.pressure.level = 'normal';
    t.limitsNow.value = { fiveHour: null, week: { usedPercent: 90, resetsAt: null }, at: iso(t.clock.at) };
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    expect(runsOf(t).map((run) => run.reason)).toEqual(['limit-near', 'memory']);
  });

  it('пропуск из-за живого запуска: один запуск и одна запись пропуска, дальше тишина', async () => {
    const t = setup();
    t.add({ everyMinutes: 15 });
    await t.scheduler.tick();
    for (let i = 0; i < 3; i += 1) {
      t.clock.at += 15 * MINUTE;
      await t.scheduler.tick();
    }
    expect(t.execute).toHaveBeenCalledOnce();
    expect(runsOf(t).map((run) => run.state)).toEqual(['skipped', 'running']);
    expect(runsOf(t)[0]?.reason).toBe('previous-run-alive');
  });
});

describe('планировщик агентов: паузы по правилам', () => {
  it.each<[string, (t: Setup) => void, PauseReason, string]>([
    ['срок действия вышел', (t) => t.store.update('sch-1', { expiresAt: iso(T0 - MINUTE) }), 'expired', 'Build watcher'],
    ['файл агента пропал', (t) => t.agents.delete('watcher'), 'agent-missing', 'watcher'],
    ['файл агента стал неверным', (t) => t.agents.set('watcher', { status: 'invalid', stem: 'watcher', file: 'watcher.md', code: 'invalid-yaml' }), 'agent-missing', 'watcher'],
    ['файл агента изменён', (t) => t.agents.set('watcher', agentFile('watcher', 'hash-2', 'Build watcher v2')), 'agent-changed', 'Build watcher v2'],
  ])('%s: пауза с причиной и одно уведомление с именем агента', async (_name, change, reason, agentName) => {
    const t = setup();
    t.add();
    change(t);
    await t.scheduler.tick();
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: reason });
    expect(t.notify).toHaveBeenCalledOnce();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'sch-1', state: 'paused', pauseReason: reason }), reason, agentName);
    expect(t.changed).toHaveBeenCalled();
    // следующие тики паузу не повторяют
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    expect(t.notify).toHaveBeenCalledOnce();
    expect(runsOf(t)).toHaveLength(0);
  });
});

describe('планировщик агентов: конец запуска', () => {
  it('три сбоя подряд ставят паузу failures с одним уведомлением; два сбоя паузы не дают', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    for (let i = 0; i < 3; i += 1) {
      await t.scheduler.tick();
      await endRun(t, i, failedWith('start'));
      expect(t.store.get('sch-1')?.failures).toBe(i + 1);
      if (i < 2) {
        expect(t.store.get('sch-1')?.state).toBe('active');
        expect(t.notify).not.toHaveBeenCalled();
      }
      t.clock.at += 15 * MINUTE;
    }
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'failures', failures: 3 });
    expect(t.notify).toHaveBeenCalledOnce();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ pauseReason: 'failures' }), 'failures', 'Build watcher');
    await t.scheduler.tick();
    expect(t.execute).toHaveBeenCalledTimes(3);
    t.scheduler.stop();
  });

  it('успех между сбоями обнуляет счёт; причина limit считается сбоем: счёт растёт, а не стоит на месте', async () => {
    const t = setup();
    t.add({ failures: 1 });
    t.scheduler.start();
    await t.scheduler.tick();
    await endRun(t, 0, failedWith('limit'));
    expect(t.store.get('sch-1')).toMatchObject({ failures: 2, state: 'active' });
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    await endRun(t, 1, doneRun());
    expect(t.store.get('sch-1')).toMatchObject({ failures: 0, state: 'active' });
    expect(t.notify).not.toHaveBeenCalled();
    t.scheduler.stop();
  });

  it('три отказа по лимиту подряд ставят паузу failures с одним уведомлением: расписание не стучится в CLI до конца срока', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    for (let i = 0; i < SCHEDULE_FAILURES_MAX; i += 1) {
      await t.scheduler.tick();
      await endRun(t, i, failedWith('limit'));
      t.clock.at += 15 * MINUTE;
    }
    expect(t.store.get('sch-1')).toMatchObject({ failures: SCHEDULE_FAILURES_MAX, state: 'paused', pauseReason: 'failures' });
    expect(t.notify).toHaveBeenCalledOnce();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'sch-1' }), 'failures', 'Build watcher');
    t.scheduler.stop();
  });

  it('needs_human ставит паузу needs-human и шлёт одно уведомление', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    await t.scheduler.tick();
    await endRun(t, 0, ended({ state: 'needs_human', summary: 'I need a decision' }));
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'needs-human', failures: 0 });
    expect(t.notify).toHaveBeenCalledOnce();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ pauseReason: 'needs-human' }), 'needs-human', 'Build watcher');
    t.scheduler.stop();
  });

  it('запуск без изменений для расписания (done при нуле сбоев) в хранилище не пишется и changed не зовёт', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    await t.scheduler.tick();
    const before = t.store.get('sch-1');
    const calls = t.changed.mock.calls.length;
    t.clock.at += 5 * MINUTE; // часы хранилища ушли бы вперёд при любой записи
    await endRun(t, 0, doneRun());
    expect(t.store.get('sch-1')).toEqual(before);
    expect(t.changed.mock.calls.length).toBe(calls);
    expect(t.notify).not.toHaveBeenCalled();
    t.scheduler.stop();
  });

  it('ручной запуск, закончившийся не тревогой потока (failed, done, needs_human), расписаниям ничего не меняет: ни записи, ни changed, ни уведомления', async () => {
    const t = setup();
    t.add({ nextDueAt: iso(T0 + HOUR) });
    t.scheduler.start();
    const calls = t.changed.mock.calls.length;
    const manual = (): void => {
      t.runs.submit({ scheduleId: null, agent: 'watcher', expectedHash: null, projectPath: '/p', task: 't', provider: 'claude', model: null, trigger: 'manual', maxMinutes: 5 });
    };
    manual();
    await endRun(t, 0, failedWith('start'));
    manual();
    await endRun(t, 1, doneRun());
    manual();
    await endRun(t, 2, ended({ state: 'needs_human', summary: 'look' }));
    expect(t.store.get('sch-1')).toMatchObject({ state: 'active', pauseReason: null, failures: 0 });
    expect(t.changed.mock.calls.length).toBe(calls);
    expect(t.notify).not.toHaveBeenCalled();
    t.scheduler.stop();
  });

  it('расписание уже на паузе к концу запуска: пишется только счётчик сбоев, причина и уведомление прежние', async () => {
    const t = setup();
    t.add({ failures: 2 });
    t.scheduler.start();
    await t.scheduler.tick();
    t.store.update('sch-1', { state: 'paused', pauseReason: 'human' }); // человек поставил паузу, пока запуск шёл
    await endRun(t, 0, failedWith('start'));
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'human', failures: 3 });
    expect(t.notify).not.toHaveBeenCalled();
    t.scheduler.stop();
  });

  it('расписание уже на паузе, а запуск дал tool-escape: причина заменяется и уведомление уходит', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    await t.scheduler.tick();
    t.store.update('sch-1', { state: 'paused', pauseReason: 'human' });
    await endRun(t, 0, failedWith('tool-escape'));
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
    expect(t.notify).toHaveBeenCalledOnce();
    expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ pauseReason: 'tool-escape' }), 'tool-escape', 'Build watcher');
    t.scheduler.stop();
  });

  it('запоздалый результат Reads не меняет новую редакцию расписания', async () => {
    const t = setup();
    t.add({ failures: 2 });
    t.scheduler.start();
    await t.scheduler.tick();
    t.store.update('sch-1', { task: 'Edited task', failures: 0 });
    await endRun(t, 0, ended({ state: 'needs_human', summary: 'Needs attention' }));
    expect(t.store.get('sch-1')).toMatchObject({ task: 'Edited task', state: 'active', pauseReason: null, failures: 0 });
    expect(t.notify).not.toHaveBeenCalled();
    t.scheduler.stop();
  });

  it('расписание удалено к концу запуска: ничего не делается, расписание не воскресает', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    await t.scheduler.tick();
    t.store.delete('sch-1');
    const calls = t.changed.mock.calls.length;
    await endRun(t, 0, failedWith('start'));
    expect(t.store.get('sch-1')).toBeNull();
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.changed.mock.calls.length).toBe(calls);
    expect(t.log).not.toHaveBeenCalled();
    expect(runsOf(t)).toHaveLength(1); // запись запуска осталась: по ней считается расход
    t.scheduler.stop();
  });

  describe('tool-escape', () => {
    it.each(['edited', 'deleted'] as const)('тревога после %s относится к провайдеру фактического запуска', async state => {
      const t = setup();
      t.families.set('glm', 'claude');
      t.families.set('codex', 'codex');
      t.add();
      t.add({ id: 'same-cli', provider: 'glm', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'other-cli', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
      t.scheduler.start();
      await t.scheduler.tick();
      if (state === 'edited') t.store.update('sch-1', { provider: 'codex' });
      else t.store.delete('sch-1');
      await endRun(t, 0, failedWith('tool-escape'));
      expect(t.store.get('same-cli')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
      expect(t.store.get('other-cli')?.state).toBe('active');
      expect(t.store.get('sch-1')?.state).toBe(state === 'edited' ? 'active' : undefined);
      t.scheduler.stop();
    });

    /** Три расписания: A идёт сейчас, B того же семейства (другой провайдер), C другого семейства. */
    function threeSchedules(t: Setup): void {
      t.families.set('glm', 'claude');
      t.families.set('codex', 'codex');
      t.add({ id: 'a', provider: 'claude' });
      t.add({ id: 'b', provider: 'glm', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'c', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
    }

    it('ставит на паузу все активные расписания того же семейства; уведомление одно, за расписание с тревогой', async () => {
      const t = setup();
      threeSchedules(t);
      t.scheduler.start();
      await t.scheduler.tick();
      await endRun(t, 0, failedWith('tool-escape'));
      expect(t.store.get('a')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
      expect(t.store.get('b')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
      expect(t.store.get('c')).toMatchObject({ state: 'active', pauseReason: null });
      expect(t.notify).toHaveBeenCalledOnce();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'tool-escape', 'Build watcher');
      t.scheduler.stop();
    });

    /** Четыре расписания со сроком сразу: a идёт, b, c (то же семейство) и d (другое) ждут в очереди; следом ручной запуск того же провайдера. */
    async function queuedScenario(t: Setup) {
      t.families.set('glm', 'claude');
      t.families.set('codex', 'codex');
      t.add({ id: 'a', provider: 'claude', nextDueAt: iso(T0 - 4 * MINUTE) });
      t.add({ id: 'b', provider: 'glm', nextDueAt: iso(T0 - 3 * MINUTE) });
      t.add({ id: 'c', provider: 'claude', nextDueAt: iso(T0 - 2 * MINUTE) });
      t.add({ id: 'd', provider: 'codex', nextDueAt: iso(T0 - MINUTE) });
      t.scheduler.start();
      await t.scheduler.tick();
      const manual = t.runs.submit({ scheduleId: null, agent: 'watcher', expectedHash: null, projectPath: '/p', task: 'by hand', provider: 'claude', model: null, trigger: 'manual', maxMinutes: 5 });
      expect(['a', 'b', 'c', 'd'].map((id) => runsOf(t, id)[0]?.state)).toEqual(['running', 'queued', 'queued', 'queued']);
      expect(manual.state).toBe('queued');
      return { manual };
    }

    it('запуски того же семейства, ждавшие в очереди, отменяются и не стартуют; уведомление одно, счётчики сбоев и причины паузы не меняются', async () => {
      const t = setup();
      await queuedScenario(t);
      t.fakes[0]!.end(failedWith('tool-escape'));
      await flush();
      for (const id of ['a', 'b', 'c']) expect(t.store.get(id)).toMatchObject({ state: 'paused', pauseReason: 'tool-escape', failures: 0 });
      for (const id of ['b', 'c']) expect(runsOf(t, id)).toEqual([expect.objectContaining({ state: 'interrupted', reason: 'cancelled', startedAt: null })]);
      // исполнитель звался для a и для d (другое семейство), но не для b и c
      expect(t.execute).toHaveBeenCalledTimes(2);
      expect(t.fakes[1]!.request.runId).toBe(runsOf(t, 'd')[0]!.id);
      expect(t.notify).toHaveBeenCalledOnce();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'tool-escape', 'Build watcher');
      t.scheduler.stop();
    });

    it('расписание другого семейства и ручной запуск того же провайдера не отменяются', async () => {
      const t = setup();
      const { manual } = await queuedScenario(t);
      t.fakes[0]!.end(failedWith('tool-escape'));
      await flush();
      expect(t.store.get('d')).toMatchObject({ state: 'active', pauseReason: null });
      expect(runsOf(t, 'd')[0]?.state).toBe('running'); // очередь дошла до неё и запустила
      expect(t.runs.get(manual.id)?.state).toBe('queued'); // ручной ждёт своей очереди, никто его не отменял
      t.scheduler.stop();
    });

    it('запуск расписания того же семейства, который очередь успела начать, пока семейство определялось, тоже отменяется', async () => {
      const t = setup();
      t.families.set('glm', 'claude');
      t.add({ id: 'a', provider: 'claude', nextDueAt: iso(T0 - 2 * MINUTE) });
      t.add({ id: 'b', provider: 'glm', nextDueAt: iso(T0 - MINUTE) });
      t.fail.family = true; // тик не узнал семейства: кэша нет, тревоге придётся ждать family()
      t.scheduler.start();
      await t.scheduler.tick();
      t.fail.family = false;
      expect(['a', 'b'].map((id) => runsOf(t, id)[0]?.state)).toEqual(['running', 'queued']);
      t.fakes[0]!.end(failedWith('tool-escape'));
      await flush();
      expect(t.execute).toHaveBeenCalledTimes(2); // b успела начаться, пока тревога ждала семейство
      expect(runsOf(t, 'b')[0]).toMatchObject({ state: 'interrupted', reason: 'cancelled' });
      expect(runsOf(t, 'b')[0]?.startedAt).not.toBeNull();
      expect(t.store.get('b')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape', failures: 0 });
      expect(t.notify).toHaveBeenCalledOnce();
      t.scheduler.stop();
    });

    /** Ручной запуск идёт, за ним в очереди ждут запуски расписаний: a и b одного семейства, c другого. */
    async function manualScenario(t: Setup) {
      t.families.set('glm', 'claude');
      t.families.set('codex', 'codex');
      const manualRun = (): void => {
        t.runs.submit({ scheduleId: null, agent: 'watcher', expectedHash: null, projectPath: '/p', task: 'by hand', provider: 'claude', model: null, trigger: 'manual', maxMinutes: 5 });
      };
      const scheduled = (id: string, provider: string): void => {
        t.runs.submit({ scheduleId: id, agent: 'watcher', expectedHash: 'hash-1', projectPath: '/work/project', task: 'Check the build', provider, model: null, trigger: 'schedule', maxMinutes: 10 });
      };
      t.add({ id: 'a', provider: 'claude', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'b', provider: 'glm', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'c', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
      t.scheduler.start();
      manualRun();
      scheduled('a', 'claude');
      scheduled('b', 'glm');
      scheduled('c', 'codex');
      manualRun();
      expect(['a', 'b', 'c'].map((id) => runsOf(t, id)[0]?.state)).toEqual(['queued', 'queued', 'queued']);
      return { second: t.runs.list({ limit: 10 }).find((entry) => entry.trigger === 'manual' && entry.state === 'queued') };
    }

    it('тревога ручного запуска ставит на паузу расписания его семейства и отменяет их ждущие запуски; другое семейство и другой ручной запуск идут; уведомление ровно одно, за первое расписание', async () => {
      const t = setup();
      const { second } = await manualScenario(t);
      t.fakes[0]!.end(failedWith('tool-escape'));
      await flush();
      for (const id of ['a', 'b']) expect(t.store.get(id)).toMatchObject({ state: 'paused', pauseReason: 'tool-escape', failures: 0 });
      expect(t.store.get('c')).toMatchObject({ state: 'active', pauseReason: null });
      // семейства провайдеров тику не встречались (кэша нет), поэтому очередь могла успеть начать a, пока тревога ждала family(): её отменяют так же
      for (const id of ['a', 'b']) expect(runsOf(t, id)).toEqual([expect.objectContaining({ state: 'interrupted', reason: 'cancelled' })]);
      // второй ручной запуск не отменяется: его начал человек (очередь дошла до запуска расписания c, он ждёт своей очереди)
      expect(second).toBeDefined();
      expect(t.runs.get(second!.id)?.state).toBe('queued');
      expect(runsOf(t, 'c')[0]?.state).toBe('running');
      expect(t.notify).toHaveBeenCalledOnce();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', state: 'paused', pauseReason: 'tool-escape' }), 'tool-escape', 'Build watcher');
      t.scheduler.stop();
    });

    it('тревога ручного запуска при отсутствии активных расписаний семейства ничего не пишет и не шлёт', async () => {
      const t = setup();
      t.families.set('codex', 'codex');
      t.add({ id: 'c', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'p', provider: 'claude', state: 'paused', pauseReason: 'human', nextDueAt: iso(T0 + HOUR) });
      t.scheduler.start();
      t.runs.submit({ scheduleId: null, agent: 'watcher', expectedHash: null, projectPath: '/p', task: 'by hand', provider: 'claude', model: null, trigger: 'manual', maxMinutes: 5 });
      const before = t.store.list();
      const calls = t.changed.mock.calls.length;
      await endRun(t, 0, failedWith('tool-escape'));
      expect(t.store.list()).toEqual(before);
      expect(t.changed.mock.calls.length).toBe(calls);
      expect(t.notify).not.toHaveBeenCalled();
      t.scheduler.stop();
    });

    it('тревога ручного запуска, когда семейство его провайдера неизвестно (null или family бросил), ставит на паузу активные расписания того же провайдера; расписание другого провайдера идёт', async () => {
      for (const mode of ['null', 'throws'] as const) {
        const t = setup();
        t.families.delete('claude');
        t.families.set('codex', 'codex');
        t.add({ id: 'q', provider: 'claude', nextDueAt: iso(T0 + HOUR) });
        t.add({ id: 'r', provider: 'claude', nextDueAt: iso(T0 + HOUR) });
        t.add({ id: 'o', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
        t.add({ id: 'h', provider: 'claude', state: 'paused', pauseReason: 'human', nextDueAt: iso(T0 + HOUR) });
        t.scheduler.start();
        t.runs.submit({ scheduleId: null, agent: 'watcher', expectedHash: null, projectPath: '/p', task: 'by hand', provider: 'claude', model: null, trigger: 'manual', maxMinutes: 5 });
        t.runs.submit({ scheduleId: 'q', agent: 'watcher', expectedHash: 'hash-1', projectPath: '/work/project', task: 'Check the build', provider: 'claude', model: null, trigger: 'schedule', maxMinutes: 10 });
        t.fail.family = mode === 'throws';
        await endRun(t, 0, failedWith('tool-escape'));
        for (const id of ['q', 'r']) expect(t.store.get(id), `${mode}: ${id}`).toMatchObject({ state: 'paused', pauseReason: 'tool-escape', failures: 0 });
        expect(t.store.get('o'), mode).toMatchObject({ state: 'active', pauseReason: null });
        expect(t.store.get('h'), mode).toMatchObject({ state: 'paused', pauseReason: 'human' });
        expect(runsOf(t, 'q'), mode).toEqual([expect.objectContaining({ state: 'interrupted', reason: 'cancelled' })]);
        expect(t.notify, mode).toHaveBeenCalledOnce();
        expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'q' }), 'tool-escape', 'Build watcher');
        t.scheduler.stop();
      }
    });

    it('семейство неизвестно: на паузу встают само расписание и активные расписания того же провайдера, их живые запуски отменяются; другой провайдер идёт, прежняя причина паузы остаётся', async () => {
      const t = setup();
      t.families.set('claude', null);
      t.families.set('codex', 'codex');
      t.add({ id: 'a', provider: 'claude' });
      t.add({ id: 'b', provider: 'claude', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'c', provider: 'codex', nextDueAt: iso(T0 + HOUR) });
      t.add({ id: 'h', provider: 'claude', state: 'paused', pauseReason: 'human', nextDueAt: iso(T0 + HOUR) });
      t.scheduler.start();
      await t.scheduler.tick();
      t.runs.submit({ scheduleId: 'b', agent: 'watcher', expectedHash: 'hash-1', projectPath: '/work/project', task: 'Check the build', provider: 'claude', model: null, trigger: 'schedule', maxMinutes: 10 });
      t.runs.submit({ scheduleId: 'c', agent: 'watcher', expectedHash: 'hash-1', projectPath: '/work/project', task: 'Check the build', provider: 'codex', model: null, trigger: 'schedule', maxMinutes: 10 });
      await endRun(t, 0, failedWith('tool-escape'));
      for (const id of ['a', 'b']) expect(t.store.get(id), id).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
      expect(t.store.get('c')).toMatchObject({ state: 'active', pauseReason: null });
      expect(t.store.get('h')).toMatchObject({ state: 'paused', pauseReason: 'human' });
      expect(runsOf(t, 'b')).toEqual([expect.objectContaining({ state: 'interrupted', reason: 'cancelled' })]);
      expect(['queued', 'running']).toContain(runsOf(t, 'c')[0]?.state);
      expect(t.notify).toHaveBeenCalledOnce();
      expect(t.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'tool-escape', 'Build watcher');
      t.scheduler.stop();
    });

    it('исключение из family не роняет обработчик: само расписание на паузе и с уведомлением, остальные идут', async () => {
      const t = setup();
      threeSchedules(t);
      t.scheduler.start();
      await t.scheduler.tick();
      t.fail.family = true;
      await endRun(t, 0, failedWith('tool-escape'));
      expect(t.store.get('a')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
      expect(t.store.get('b')?.state).toBe('active');
      expect(t.notify).toHaveBeenCalledOnce();
      expect(t.log).toHaveBeenCalled();
      t.scheduler.stop();
    });

    it('расписание, которое человек поставил на паузу, пока семейство определялось, причины не получает', async () => {
      const t = setup();
      threeSchedules(t);
      t.scheduler.start();
      await t.scheduler.tick();
      const pending = gate();
      t.hold.family = pending.promise;
      t.fakes[0]!.end(failedWith('tool-escape'));
      await flush();
      t.store.update('b', { state: 'paused', pauseReason: 'human' });
      pending.open();
      await flush();
      expect(t.store.get('b')).toMatchObject({ state: 'paused', pauseReason: 'human' });
      t.scheduler.stop();
    });
  });
});

describe('планировщик агентов: исключения внутри тика', () => {
  it('исключение из readAgent: строка в журнал, срок этого расписания уходит вперёд, тик идёт к следующему; наружу ничего не выходит', async () => {
    const t = setup();
    t.add({ id: 'broken', agent: 'broken', nextDueAt: iso(T0 - 5 * MINUTE) });
    t.add({ id: 'fine', nextDueAt: iso(T0 - MINUTE) });
    t.agents.set('broken', new Error('disk error'));
    await expect(t.scheduler.tick()).resolves.toBeUndefined();
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('disk error'));
    expect(t.store.get('broken')?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
    expect(runsOf(t, 'fine')).toHaveLength(1);
    // следующий тик через минуту больше не берёт сломанное расписание
    t.clock.at += MINUTE;
    t.log.mockClear();
    await t.scheduler.tick();
    expect(t.log).not.toHaveBeenCalled();
  });

  it('исключение из runs.submit: срок уже сдвинут до вызова очереди и остаётся сдвинутым', async () => {
    const t = setup();
    t.add();
    t.fail.submit = true;
    await expect(t.scheduler.tick()).resolves.toBeUndefined();
    expect(t.dueAtSubmit).toEqual([nextDue({ every: 15 }, T0)]); // на момент вызова очереди срок уже новый
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('queue is broken'));
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('исключение из runs.skip: срок сдвинут до вызова очереди', async () => {
    const t = setup();
    t.add();
    t.pressure.level = 'critical';
    t.fail.skip = true;
    await expect(t.scheduler.tick()).resolves.toBeUndefined();
    expect(t.dueAtSubmit).toEqual([nextDue({ every: 15 }, T0)]);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('queue is broken'));
  });

  it('первая запись в хранилище упала: очереди не касаются, срок сдвигается следующей записью', async () => {
    const t = setup();
    t.add();
    t.fail.update = 1;
    await expect(t.scheduler.tick()).resolves.toBeUndefined();
    expect(t.submitted).toEqual([]);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 15 }, T0));
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
  });

  it('тик не входит повторно: второй вызов во время первого ничего не делает', async () => {
    const t = setup();
    t.add();
    const pending = gate();
    t.hold.readAgent = pending.promise;
    const first = t.scheduler.tick();
    const second = t.scheduler.tick();
    await second;
    expect(t.readAgent).toHaveBeenCalledOnce();
    pending.open();
    await first;
    expect(t.submitted).toEqual(['sch-1']);
    // после конца тик снова работает
    t.hold.readAgent = null;
    t.clock.at += 15 * MINUTE;
    await t.scheduler.tick();
    expect(t.readAgent).toHaveBeenCalledTimes(2);
  });

  it('расписание, удалённое, пока читался файл агента, не запускается', async () => {
    const t = setup();
    t.add();
    const pending = gate();
    t.hold.readAgent = pending.promise;
    const running = t.scheduler.tick();
    t.store.delete('sch-1');
    pending.open();
    await running;
    expect(t.submitted).toEqual([]);
  });

  it('расписание, поставленное на паузу, пока читался файл агента, не запускается', async () => {
    const t = setup();
    t.add();
    const pending = gate();
    t.hold.readAgent = pending.promise;
    const running = t.scheduler.tick();
    t.store.update('sch-1', { state: 'paused', pauseReason: 'human' });
    pending.open();
    await running;
    expect(t.submitted).toEqual([]);
    expect(t.notify).not.toHaveBeenCalled();
  });
});

describe('планировщик агентов: снимок расписания после alive()', () => {
  it('alive(), который ставит расписание на паузу побочным эффектом (тревога семейства), не даёт запуска по старому снимку active', async () => {
    const t = setup();
    t.add();
    vi.spyOn(t.runs, 'alive').mockImplementation((scheduleId) => {
      t.store.update(scheduleId, { state: 'paused', pauseReason: 'tool-escape' });
      return false;
    });
    await t.scheduler.tick();
    expect(t.submitted).toEqual([]);
    expect(t.store.get('sch-1')).toMatchObject({ state: 'paused', pauseReason: 'tool-escape' });
    expect(t.runs.list({})).toEqual([]);
  });
});

describe('планировщик агентов: после stop()', () => {
  it('остановка посреди чтения файла агента: ни запуска, ни записи, ни уведомления, срок не тронут', async () => {
    const t = setup();
    t.add();
    const pending = gate();
    t.hold.readAgent = pending.promise;
    const running = t.scheduler.tick();
    t.scheduler.stop();
    pending.open();
    await running;
    expect(t.submitted).toEqual([]);
    expect(t.store.get('sch-1')?.nextDueAt).toBe(iso(T0));
    expect(t.notify).not.toHaveBeenCalled();
    expect(t.changed).not.toHaveBeenCalled();
    // и новые тики ничего не читают
    await t.scheduler.tick();
    expect(t.readAgent).toHaveBeenCalledOnce();
  });

  it('остановка посреди тика с двумя расписаниями: второе не берётся', async () => {
    const t = setup();
    t.add({ id: 'one', nextDueAt: iso(T0 - 2 * MINUTE) });
    t.add({ id: 'two', nextDueAt: iso(T0 - MINUTE) });
    const pending = gate();
    t.hold.readAgent = pending.promise;
    const running = t.scheduler.tick();
    t.scheduler.stop();
    pending.open();
    await running;
    expect(t.readAgent).toHaveBeenCalledOnce();
    expect(t.submitted).toEqual([]);

    t.hold.readAgent = null;
    t.scheduler.start();
    try {
      await t.scheduler.tick();
      expect(t.submitted).toEqual(['one', 'two']);
    } finally {
      t.scheduler.stop();
    }
  });

  it('конец запуска после stop() расписанию ничего не пишет: подписка снята', async () => {
    const t = setup();
    t.add();
    t.scheduler.start();
    await t.scheduler.tick();
    t.scheduler.stop();
    await endRun(t, 0, failedWith('tool-escape'));
    expect(t.store.get('sch-1')).toMatchObject({ failures: 0, state: 'active', pauseReason: null });
    expect(t.notify).not.toHaveBeenCalled();
  });

  it('остановка, пока определяется семейство: остальные расписания не ставятся на паузу и уведомления нет', async () => {
    const t = setup();
    t.families.set('glm', 'claude');
    t.add({ id: 'a' });
    t.add({ id: 'b', provider: 'glm', nextDueAt: iso(T0 + HOUR) });
    t.scheduler.start();
    await t.scheduler.tick();
    const pending = gate();
    t.hold.family = pending.promise;
    t.fakes[0]!.end(failedWith('tool-escape'));
    await flush();
    t.scheduler.stop();
    pending.open();
    await flush();
    expect(t.store.get('b')?.state).toBe('active');
    expect(t.notify).not.toHaveBeenCalled();
  });
});

describe('планировщик агентов: таймер', () => {
  it('start() ждёт случайную долю разброса, ничего не запуская до неё; повторный start() таймер не удваивает', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.rnd.value = 0.5;
    t.add();
    t.scheduler.start();
    t.scheduler.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(SCHEDULE_JITTER_MS * 0.5 - 1);
    expect(t.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.execute).toHaveBeenCalledOnce();
    t.scheduler.stop();
  });

  it('таймер не ждёт дольше минуты и не крутится вхолостую: срок через час — шаги ровно по SCHEDULE_TICK_MS', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const t = setup();
    t.rnd.value = 0;
    t.add({ nextDueAt: iso(T0 + HOUR) });
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3 * SCHEDULE_TICK_MS);
    const delays = spy.mock.calls.map((call) => call[1] as number);
    expect(delays.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...delays)).toBeLessThanOrEqual(SCHEDULE_TICK_MS);
    expect(delays.slice(1).every((delay) => delay === SCHEDULE_TICK_MS)).toBe(true);
    t.scheduler.stop();
  });

  it('до ближайшего срока короче минуты таймер ждёт ровно столько и запускает расписание в срок', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const t = setup();
    t.rnd.value = 0;
    t.add({ nextDueAt: iso(T0 + 30_000) });
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(spy.mock.calls.map((call) => call[1])).toContain(30_000);
    t.clock.at = T0 + 30_000;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(t.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.execute).toHaveBeenCalledOnce();
    t.scheduler.stop();
  });

  it('просроченное расписание, которое тик не смог сдвинуть, не гоняет таймер вхолостую: следующий тик через шаг', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const t = setup();
    t.rnd.value = 0;
    t.add();
    t.fail.update = 1000; // запись срока не удаётся никогда
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    const delays = spy.mock.calls.map((call) => call[1] as number);
    expect(delays.slice(1)).toEqual([SCHEDULE_TICK_MS]);
    t.scheduler.stop();
  });

  it('после сна в три интервала расписание запускается один раз и не раньше задержки простоя', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.rnd.value = 0;
    t.add({ everyMinutes: 15, nextDueAt: iso(T0 + 15 * MINUTE) });
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // первый тик: срок не настал
    // Mac спал: часы ушли на три интервала, таймер стоял
    t.clock.at = T0 + 45 * MINUTE;
    t.rnd.value = 0.5;
    await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS); // таймер сработал, разрыв больше двух шагов
    expect(t.execute).not.toHaveBeenCalled();
    const wake = SCHEDULE_WAKE_DELAY_MS + 0.5 * SCHEDULE_JITTER_MS;
    await vi.advanceTimersByTimeAsync(wake - 1);
    expect(t.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.execute).toHaveBeenCalledOnce();
    expect(runsOf(t)).toHaveLength(1);
    // за все пропущенные периоды — один запуск; срок считается от текущего момента
    expect(t.store.get('sch-1')?.nextDueAt).toBe(nextDue({ every: 15 }, t.clock.at));
    await vi.advanceTimersByTimeAsync(5 * SCHEDULE_TICK_MS);
    expect(runsOf(t)).toHaveLength(1);
    t.scheduler.stop();
  });

  it('задержка простоя не прерывается rearm(), даже если срок давно прошёл', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.rnd.value = 0;
    t.add({ nextDueAt: iso(T0 + 15 * MINUTE) });
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    t.clock.at = T0 + 45 * MINUTE;
    await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
    t.scheduler.rearm();
    await vi.advanceTimersByTimeAsync(SCHEDULE_WAKE_DELAY_MS - 1);
    expect(t.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.execute).toHaveBeenCalledOnce();
    t.scheduler.stop();
  });

  it('rearm() подтягивает таймер к новому, более близкому сроку', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const t = setup();
    t.rnd.value = 0;
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0); // расписаний нет: следующий шаг через минуту
    t.add({ id: 'new', nextDueAt: iso(T0 + 10_000) });
    t.scheduler.rearm();
    expect(spy.mock.calls.at(-1)?.[1]).toBe(10_000);
    t.clock.at = T0 + 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.submitted).toEqual(['new']);
    t.scheduler.stop();
  });

  it('rearm() не откладывает уже взведённый таймер и до start() ничего не взводит', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const t = setup();
    t.rnd.value = 0;
    t.add({ nextDueAt: iso(T0 + HOUR) });
    t.scheduler.rearm();
    expect(vi.getTimerCount()).toBe(0);
    t.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(40_000);
    const armed = spy.mock.calls.length;
    t.scheduler.rearm(); // новый таймер был бы не раньше уже взведённого: он остаётся
    expect(spy.mock.calls.length).toBe(armed);
    expect(vi.getTimerCount()).toBe(1);
    t.scheduler.stop();
  });

  it('stop() снимает таймер и подписку: после него ничего не срабатывает', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.add();
    t.scheduler.start();
    expect(vi.getTimerCount()).toBe(1);
    t.scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * SCHEDULE_TICK_MS);
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.readAgent).not.toHaveBeenCalled();
  });

  it('таймер не держит процесс: unref() вызывается', () => {
    vi.useRealTimers(); // прототип берётся у настоящего таймера, что бы ни шло раньше
    const t = setup(); // первый тик далеко (0.9 разброса), stop() его снимает
    const probe = setTimeout(() => {}, 0);
    clearTimeout(probe);
    const unref = vi.spyOn(Object.getPrototypeOf(probe) as { unref(): unknown }, 'unref');
    t.scheduler.start();
    expect(unref).toHaveBeenCalled();
    t.scheduler.stop();
  });
});

describe('модель агента у расписания', () => {
  it('расписание без своей модели ставит в очередь модель агента, своя модель сильнее', async () => {
    const t = setup();
    t.runModel.mockImplementation(async (_agent, _provider, choice) => choice ?? 'agent-model');
    t.add();
    t.add({ id: 'sch-2', agent: 'second', model: 'own-model' });
    t.agents.set('second', agentFile('second', 'hash-1'));
    await t.scheduler.runNow('sch-1');
    await t.scheduler.runNow('sch-2');
    expect(t.runs.list({ scheduleId: 'sch-1' })[0]?.model).toBe('agent-model');
    expect(t.runs.list({ scheduleId: 'sch-2' })[0]?.model).toBe('own-model');
  });
});
