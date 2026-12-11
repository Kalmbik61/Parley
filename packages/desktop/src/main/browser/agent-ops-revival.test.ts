/**
 * Оживление страницы в исполнителе (план 2026-12-11-browser-service-pages, задача 1.6a): страница без гостя поднимается
 * внутри операции через `revival`. Реестр, оживление и гость — подставные.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import type { BrowserAgentOpEvent } from '@parley/protocol';
import type { AgentActivity } from '../../shared/browser-types.js';
import { workKey } from '../../shared/work-keys.js';
import { accessiblePage, type PageRecord, type PageRegistry } from './agent-pages.js';
import { createAgentWindow } from './agent-window.js';
import { AgentOpError, createAgentOps, createPageRunner, PAGE_RELOADED_NOTE, type PageRevival, type PagesPort, type PageUse } from './agent-ops.js';

const REF = { projectPath: '/proj', workId: 'w-1', sessionId: 's-02' };
const WORK = workKey(REF.projectPath, REF.workId);
const OWN = { kind: 'session', sessionId: 's-02' } as const;
const AGENTS_OFF = expect.stringContaining('Let agents use the browser');

const request = (op = 'console', args: unknown = {}): BrowserAgentOpEvent => ({ opId: 'op-1', ref: REF, label: 'S02', owners: [OWN], op: op as BrowserAgentOpEvent['op'], args });

type Answer = { tab: string; notes?: string[] };

/** Одна страница `t1` без гостя. `ensureLive` по умолчанию создаёт его и взводит «загружена заново», у живой — ничего. */
function setup(options: { opTimeoutMs?: number; waits?: (contents: WebContents) => string | null } = {}) {
  const record: PageRecord = { agentId: 't1', webContentsId: null, workKey: WORK, owner: OWN, pageId: 'bp-aaaaaa', visible: false, lastUrl: 'http://localhost:5173/', lastTitle: '', humanBusy: false, seen: true };
  const state = { guest: null as WebContents | null, crashed: false, paused: false, reloaded: false, allowed: true };
  const guest = { id: 7, isDestroyed: () => false, isCrashed: () => state.crashed } as unknown as WebContents;
  /** Порядок событий: что исполнитель делал и когда. */
  const log: string[] = [];
  const registry: PageRegistry = {
    agentIdFor: () => record.agentId,
    register: () => undefined,
    pageOf: (event, agentId) => accessiblePage(event, agentId, agentId === record.agentId ? record : undefined, () => state.paused),
    live: () => state.guest,
    fresh: () => record,
    isPaused: () => state.paused,
    pauseFor: () => null,
    listed: () => ({ records: [record], known: true }),
  };
  const load = (): void => {
    if (state.guest !== null) return;
    state.guest = guest;
    state.reloaded = true;
  };
  const revival = {
    ensureLive: vi.fn<PageRevival['ensureLive']>(async () => {
      log.push('ensureLive');
      load();
    }),
    takeReloaded: vi.fn<(record: PageRecord) => boolean>(() => {
      const was = state.reloaded;
      state.reloaded = false;
      return was;
    }),
    touch: vi.fn<(record: PageRecord) => void>(() => {
      log.push('touch');
    }),
    finished: vi.fn<(record: PageRecord) => void>(() => {
      log.push('finished');
    }),
  };
  const begin = vi.fn(() => {
    log.push('window begin');
    return (): void => {
      log.push('window end');
    };
  });
  const runner = createPageRunner({
    registry,
    revival,
    agentsAllowed: async () => state.allowed,
    activity: (e: AgentActivity) => log.push(`activity ${e.phase} ${e.webContentsId}`),
    window: { begin },
    ...(options.waits === undefined ? {} : { waits: options.waits }),
    ...(options.opTimeoutMs === undefined ? {} : { opTimeoutMs: options.opTimeoutMs }),
  });
  const task = vi.fn<(contents: WebContents) => Promise<Answer>>(async () => {
    log.push('task');
    return { tab: 't1' };
  });
  const run = (use: PageUse = {}, work: (contents: WebContents) => Promise<Answer> = task, agentId = 't1'): Promise<Answer> => runner.run(request(), agentId, work, use);
  /** Следующее оживление не отвечает, пока тест не решит; его сигнал запоминается. */
  const holdRevival = () => {
    const held = { signal: null as AbortSignal | null, resolve: (): void => undefined, reject: null as unknown as (error: Error) => void };
    revival.ensureLive.mockImplementationOnce((_record, signal) => {
      held.signal = signal;
      log.push('ensureLive');
      return new Promise<void>((resolve, reject) => {
        held.resolve = () => {
          load();
          resolve();
        };
        held.reject = reject;
      });
    });
    return held;
  };
  return { record, state, guest, log, registry, revival, begin, runner, task, run, holdRevival };
}

/** Задача, которую заканчивает тест. */
function heldTask() {
  const held = { started: false, finish: (): void => undefined };
  const work = (): Promise<Answer> => {
    held.started = true;
    return new Promise<Answer>((resolve) => {
      held.finish = () => resolve({ tab: 't1' });
    });
  };
  return { held, work };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('страница без гостя поднимается внутри операции', () => {
  it('ensureLive один раз, затем задача получает гостя; в ответе без notes появляется заметка; вторая операция — без неё', async () => {
    const ctx = setup();
    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(1);
    expect(ctx.revival.ensureLive).toHaveBeenCalledWith(ctx.record, expect.any(AbortSignal));
    expect(ctx.task).toHaveBeenCalledWith(ctx.guest, ctx.record, expect.anything());

    await expect(ctx.run()).resolves.toEqual({ tab: 't1' });
  });

  it('переход передаёт оживлению свой restart; прочие операции — без третьего аргумента', async () => {
    const ctx = setup();
    await ctx.run({ restart: 'blank' });
    expect(ctx.revival.ensureLive.mock.lastCall).toEqual([ctx.record, expect.any(AbortSignal), 'blank']);
    await ctx.run({ restart: 'address' });
    expect(ctx.revival.ensureLive.mock.lastCall).toEqual([ctx.record, expect.any(AbortSignal), 'address']);
    await ctx.run({ changes: true });
    expect(ctx.revival.ensureLive.mock.lastCall).toHaveLength(2);
  });

  it('заметка идёт первой, прежние заметки ответа — следом', async () => {
    const ctx = setup();
    await expect(ctx.run({}, async () => ({ tab: 't1', notes: ['first', 'second'] }))).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE, 'first', 'second'] });
  });

  it('touch — до оживления, finished — после задачи; окно операции и activity — только после того, как гость есть', async () => {
    const ctx = setup();
    await ctx.run({ window: true });
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'window begin', 'activity start 7', 'task', 'window end', 'activity end 7', 'finished']);
    expect(ctx.revival.touch.mock.calls).toEqual([[ctx.record]]);
    expect(ctx.revival.finished.mock.calls).toEqual([[ctx.record]]);
  });

  it('задача отказала — finished всё равно после неё', async () => {
    const ctx = setup();
    await expect(ctx.run({}, async () => { ctx.log.push('task'); throw new AgentOpError('stale_ref', 'Stale.'); })).rejects.toMatchObject({ code: 'stale_ref' });
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'activity start 7', 'task', 'activity end 7', 'finished']);
  });

  it('created: заметки нет, а признак забран', async () => {
    const ctx = setup();
    await expect(ctx.run({ created: true })).resolves.toEqual({ tab: 't1' });
    expect(ctx.revival.takeReloaded).toHaveBeenCalledTimes(1);
    expect(ctx.state.reloaded).toBe(false);
    await expect(ctx.run()).resolves.toEqual({ tab: 't1' });
  });

  it('упавшая задача признак не забирает: заметку несёт следующая успешная операция', async () => {
    const ctx = setup();
    await expect(ctx.run({}, async () => { throw new AgentOpError('stale_ref', 'Stale.'); })).rejects.toMatchObject({ code: 'stale_ref' });
    expect(ctx.revival.takeReloaded).not.toHaveBeenCalled();
    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
  });

  it('задача кончилась после срока операции: агент получил timeout, признак достаётся следующему ответу', async () => {
    vi.useFakeTimers();
    const ctx = setup({ opTimeoutMs: 5_000 });
    const { held, work } = heldTask();
    const answer = expect(ctx.run({}, work)).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(5_000);
    await answer;
    expect(held.started).toBe(true);
    held.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.revival.takeReloaded).not.toHaveBeenCalled();
    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
  });
});

describe('отказы до очереди и очередь страницы', () => {
  it('выключатель, чужой id и пауза отказывают сразу, не дожидаясь очереди; ensureLive не зовётся', async () => {
    const ctx = setup();
    const { held, work } = heldTask();
    const busy = ctx.run({}, work);
    await vi.waitFor(() => expect(held.started).toBe(true));

    await expect(ctx.run({}, ctx.task, 't9')).rejects.toMatchObject({ code: 'no_tab', message: 'There is no page t9 in your browsers: call browser_tabs.' });
    ctx.state.paused = true;
    await expect(ctx.run()).rejects.toMatchObject({ code: 'access_denied', message: expect.stringContaining('paused by the human') });
    ctx.state.paused = false;
    held.finish();
    await busy;

    ctx.runner.accessChanged(false);
    await expect(ctx.run()).rejects.toMatchObject({ code: 'access_denied', message: AGENTS_OFF });
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(1);
    expect(ctx.task).not.toHaveBeenCalled();
  });

  it('пока операция ждала очереди, панель поставили на паузу — отказ без ensureLive', async () => {
    const ctx = setup();
    const { held, work } = heldTask();
    const busy = ctx.run({}, work);
    await vi.waitFor(() => expect(held.started).toBe(true));
    const queued = expect(ctx.run()).rejects.toMatchObject({ code: 'access_denied' });
    ctx.state.paused = true;
    held.finish();
    await busy;
    await queued;
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(1);
  });

  it('вторая операция той же страницы зовёт ensureLive только после конца первой', async () => {
    const ctx = setup();
    const { held, work } = heldTask();
    const first = ctx.run({}, work);
    await vi.waitFor(() => expect(held.started).toBe(true));
    const second = ctx.run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(1);
    held.finish();
    await first;
    await second;
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(2);
  });
});

describe('обрыв и отказы во время оживления', () => {
  it('stopPanel во время ensureLive: сигнал оборван, ответ — причина Stop, ни окна, ни activity; следующая операция работает', async () => {
    const ctx = setup();
    const revival = ctx.holdRevival();
    const reason = new AgentOpError('access_denied', 'Stopped by the human.');
    const answer = expect(ctx.run({ window: true })).rejects.toBe(reason);
    await vi.waitFor(() => expect(revival.signal).not.toBeNull());
    ctx.runner.stopPanel(WORK, OWN, reason);
    await answer;
    expect(revival.signal?.aborted).toBe(true);
    expect(revival.signal?.reason).toBe(reason);
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'finished']);
    expect(ctx.revival.takeReloaded).not.toHaveBeenCalled();
    expect(ctx.task).not.toHaveBeenCalled();
    // Поздний отказ брошенного оживления не становится необработанным (vitest уронил бы прогон).
    revival.reject(new Error('late'));

    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
  });

  it('accessChanged(false) во время ensureLive — access_denied, задача не запускается; после включения — работает', async () => {
    const ctx = setup();
    const revival = ctx.holdRevival();
    const answer = expect(ctx.run()).rejects.toMatchObject({ code: 'access_denied', message: AGENTS_OFF });
    await vi.waitFor(() => expect(revival.signal).not.toBeNull());
    ctx.runner.accessChanged(false);
    await answer;
    expect(revival.signal?.aborted).toBe(true);
    expect(ctx.task).not.toHaveBeenCalled();
    ctx.runner.accessChanged(true);
    await expect(ctx.run()).resolves.toBeDefined();
  });

  it('Stop между концом оживления и стартом задачи: задача не запускается', async () => {
    const ctx = setup();
    const revival = ctx.holdRevival();
    const reason = new AgentOpError('access_denied', 'Stopped by the human.');
    const answer = expect(ctx.run()).rejects.toBe(reason);
    await vi.waitFor(() => expect(revival.signal).not.toBeNull());
    revival.resolve();
    // Оживление уже ответило, а исполнитель до своего продолжения ещё не дошёл.
    ctx.runner.stopPanel(WORK, OWN, reason);
    await answer;
    expect(ctx.task).not.toHaveBeenCalled();
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'finished']);
  });

  it('ensureLive не отвечает — timeout по сроку операции; очередь страницы свободна', async () => {
    vi.useFakeTimers();
    const ctx = setup({ opTimeoutMs: 5_000 });
    const revival = ctx.holdRevival();
    const answer = expect(ctx.run()).rejects.toMatchObject({ code: 'timeout', message: 'The operation took longer than 5 s.' });
    await vi.advanceTimersByTimeAsync(5_000);
    await answer;
    expect(revival.signal?.aborted).toBe(true);
    expect(ctx.task).not.toHaveBeenCalled();

    // Оживление так и не ответило, а следующая операция идёт.
    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
    revival.reject(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('отказ ensureLive с AgentOpError доходит как есть; touch — до оживления, finished — после отказа, признак не трогается', async () => {
    const ctx = setup();
    const error = new AgentOpError('tab_not_loaded', 'All browser pages are in use.');
    ctx.revival.ensureLive.mockImplementationOnce(async () => {
      ctx.log.push('ensureLive');
      throw error;
    });
    await expect(ctx.run({ window: true })).rejects.toBe(error);
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'finished']);
    expect(ctx.revival.takeReloaded).not.toHaveBeenCalled();
    await expect(ctx.run()).resolves.toBeDefined();
  });

  it('после ensureLive гостя нет — tab_not_loaded с прежним текстом', async () => {
    const ctx = setup();
    ctx.revival.ensureLive.mockResolvedValueOnce(undefined);
    await expect(ctx.run()).rejects.toMatchObject({ code: 'tab_not_loaded', message: 'Page t1 is not loaded: its panel or workspace is not open in the window.' });
    expect(ctx.task).not.toHaveBeenCalled();
    expect(ctx.log).toEqual(['touch', 'finished']);
  });

  it('после ensureLive гость упал — tab_not_loaded с прежним текстом', async () => {
    const ctx = setup();
    ctx.state.crashed = true;
    await expect(ctx.run()).rejects.toMatchObject({ code: 'tab_not_loaded', message: 'The page t1 crashed.' });
    expect(ctx.task).not.toHaveBeenCalled();
  });

  it('проверки seen и humanBusy — после оживления', async () => {
    const ctx = setup();
    ctx.record.seen = false;
    await expect(ctx.run({ seen: true })).rejects.toMatchObject({ code: 'tab_hidden' });
    ctx.record.seen = true;
    ctx.record.humanBusy = true;
    await expect(ctx.run({ changes: true })).rejects.toMatchObject({ code: 'human_busy' });
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(2);
    expect(ctx.task).not.toHaveBeenCalled();
  });
});

describe('createAgentOps', () => {
  it('берёт оживление из порта страниц', async () => {
    const ctx = setup();
    const close: PagesPort['close'] = (event, args, runner) =>
      runner.run(event, args.tab, async () => ({ tab: 't1', url: 'http://localhost:5173/', done: 'Closed t1.' }), { changes: true });
    const pages = {
      registry: ctx.registry,
      revival: ctx.revival,
      typing: null,
      focusReturned: null,
      ready: null,
      waits: null,
      close,
    } as unknown as PagesPort;
    const ops = createAgentOps({ pages, agentsAllowed: async () => true, activity: () => undefined, agentWindow: createAgentWindow(), inspector: {} as never } as unknown as Parameters<typeof createAgentOps>[0]);
    await expect(ops.run(request('close', { tab: 't1' }))).resolves.toEqual({ ok: true, result: { tab: 't1', url: 'http://localhost:5173/', done: 'Closed t1.', notes: [PAGE_RELOADED_NOTE] } });
    expect(ctx.revival.ensureLive).toHaveBeenCalledTimes(1);
  });
});

describe('страница, ждущая человека (доработка 1.7)', () => {
  const HINT = 'The page waits for the human.';

  it('операция без whileWaiting отказывает подсказкой сразу: ни задачи, ни окна операции, ни activity; finished зван, признак перезагрузки цел', async () => {
    const waits = vi.fn<(contents: WebContents) => string | null>(() => HINT);
    const ctx = setup({ waits });

    await expect(ctx.run({ window: true, changes: true })).rejects.toMatchObject({ code: 'tab_not_loaded', message: HINT });
    expect(waits).toHaveBeenCalledWith(ctx.guest);
    expect(ctx.task).not.toHaveBeenCalled();
    expect(ctx.log).toEqual(['touch', 'ensureLive', 'finished']);
    expect(ctx.revival.takeReloaded).not.toHaveBeenCalled();

    // Человек ответил: следующая операция идёт и несёт непрочитанную заметку о перезагрузке.
    waits.mockReturnValue(null);
    await expect(ctx.run()).resolves.toEqual({ tab: 't1', notes: [PAGE_RELOADED_NOTE] });
  });

  it('с whileWaiting задача идёт на ждущей странице', async () => {
    const ctx = setup({ waits: () => HINT });
    await expect(ctx.run({ whileWaiting: true })).resolves.toMatchObject({ tab: 't1' });
    expect(ctx.task).toHaveBeenCalledTimes(1);
  });
});
