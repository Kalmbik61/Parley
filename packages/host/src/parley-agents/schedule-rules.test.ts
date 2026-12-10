import { describe, expect, it, vi } from 'vitest';
import type { MemoryPressure, ProviderLimits } from '@parley/core';
import {
  LIMIT_NEAR_PERCENT,
  LIMITS_FRESH_MS,
  RUN_MINUTES_PER_DAY,
  SCHEDULE_FAILURES_MAX,
  afterRun,
  nextDue,
  nextRuns,
  tickDecision,
  type AgentSchedule,
  type TickInput,
} from './schedule-rules.js';
import type { RunFailure } from './run-executor.js';
import type { RunState } from './runs.js';

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const schedule = (patch: Partial<AgentSchedule> = {}): AgentSchedule => ({
  id: 'sch-1',
  agent: 'watcher',
  agentHash: 'hash-1',
  projectPath: '/work/project',
  task: 'Check the build',
  provider: 'claude',
  model: null,
  everyMinutes: 60,
  when: { every: patch.everyMinutes ?? 60 },
  name: null,
  kind: 'timer',
  columnKey: null,
  workId: null,
  expiresDays: 7,
  startWithoutMe: false,
  maxMinutes: 10,
  state: 'active',
  pauseReason: null,
  nextDueAt: iso(NOW - MINUTE),
  expiresAt: iso(NOW + 24 * 60 * MINUTE),
  failures: 0,
  createdAt: iso(NOW - 5 * 24 * 60 * MINUTE),
  updatedAt: iso(NOW - 5 * 24 * 60 * MINUTE),
  ...patch,
});

const limits = (patch: Partial<ProviderLimits> = {}): ProviderLimits => ({
  fiveHour: { usedPercent: 10, resetsAt: null },
  week: { usedPercent: 10, resetsAt: null },
  at: iso(NOW),
  ...patch,
});

const tick = (patch: Partial<TickInput> = {}) =>
  tickDecision({
    schedule: schedule(),
    now: NOW,
    agentHash: 'hash-1',
    alive: false,
    spentMinutes: 0,
    limits: null,
    pressure: 'normal',
    ...patch,
  });

describe('tickDecision', () => {
  it('пункт 8: всё в порядке — запуск', () => {
    expect(tick()).toEqual({ kind: 'run' });
  });

  it('пункт 1: на паузе ждёт, даже если срок настал', () => {
    expect(tick({ schedule: schedule({ state: 'paused', pauseReason: 'human' }) })).toEqual({ kind: 'wait' });
  });

  it('пункт 1: срок не настал — ждёт; ровно в срок — уже запуск', () => {
    expect(tick({ schedule: schedule({ nextDueAt: iso(NOW + 1) }) })).toEqual({ kind: 'wait' });
    expect(tick({ schedule: schedule({ nextDueAt: iso(NOW) }) })).toEqual({ kind: 'run' });
  });

  it('пункт 1: срок, который не читается как время, ждёт', () => {
    expect(tick({ schedule: schedule({ nextDueAt: 'garbage' }) })).toEqual({ kind: 'wait' });
  });

  it('пункт 2: now ровно в expiresAt — пауза expired; на миллисекунду раньше — запуск', () => {
    expect(tick({ schedule: schedule({ expiresAt: iso(NOW) }) })).toEqual({ kind: 'pause', reason: 'expired' });
    expect(tick({ schedule: schedule({ expiresAt: iso(NOW + 1) }) })).toEqual({ kind: 'run' });
  });

  it('пункт 2: дата истечения не читается — пауза expired', () => {
    expect(tick({ schedule: schedule({ expiresAt: 'garbage' }) })).toEqual({ kind: 'pause', reason: 'expired' });
  });

  it('порядок: истёкшее расписание с живым запуском — пауза, а не пропуск', () => {
    const decision = tick({ schedule: schedule({ expiresAt: iso(NOW - MINUTE) }), alive: true, pressure: 'critical', spentMinutes: 999 });
    expect(decision).toEqual({ kind: 'pause', reason: 'expired' });
  });

  it('порядок: расписание на паузе с живым запуском ждёт, а не пропускает', () => {
    expect(tick({ schedule: schedule({ state: 'paused', pauseReason: 'human' }), alive: true })).toEqual({ kind: 'wait' });
  });

  it('пункт 3: файла агента нет или хеш пуст — pause agent-missing', () => {
    expect(tick({ agentHash: null })).toEqual({ kind: 'pause', reason: 'agent-missing' });
    expect(tick({ agentHash: '' })).toEqual({ kind: 'pause', reason: 'agent-missing' });
  });

  it('пункт 3: хеш другой — pause agent-changed', () => {
    expect(tick({ agentHash: 'hash-2' })).toEqual({ kind: 'pause', reason: 'agent-changed' });
  });

  it('порядок: пропавший файл агента с живым запуском — пауза раньше пропуска', () => {
    expect(tick({ agentHash: null, alive: true })).toEqual({ kind: 'pause', reason: 'agent-missing' });
  });

  it('пункт 4: прошлый запуск жив — skip previous-run-alive', () => {
    expect(tick({ alive: true })).toEqual({ kind: 'skip', reason: 'previous-run-alive' });
  });

  it('порядок: живой запуск идёт раньше памяти, расхода и лимитов', () => {
    const decision = tick({ alive: true, pressure: 'critical', spentMinutes: 999, limits: limits({ fiveHour: { usedPercent: 99, resetsAt: null } }) });
    expect(decision).toEqual({ kind: 'skip', reason: 'previous-run-alive' });
  });

  it('пункт 5: давление памяти critical — skip memory; warn и unknown не мешают', () => {
    expect(tick({ pressure: 'critical' })).toEqual({ kind: 'skip', reason: 'memory' });
    for (const pressure of ['normal', 'warn', 'unknown'] satisfies MemoryPressure[]) {
      expect(tick({ pressure })).toEqual({ kind: 'run' });
    }
  });

  it('порядок: память идёт раньше суточного предела', () => {
    expect(tick({ pressure: 'critical', spentMinutes: 999 })).toEqual({ kind: 'skip', reason: 'memory' });
  });

  it('пункт 6: ровно RUN_MINUTES_PER_DAY минут — skip daily-budget; на минуту меньше — запуск', () => {
    expect(tick({ spentMinutes: RUN_MINUTES_PER_DAY })).toEqual({ kind: 'skip', reason: 'daily-budget' });
    expect(tick({ spentMinutes: RUN_MINUTES_PER_DAY - 1 })).toEqual({ kind: 'run' });
  });

  it('порядок: суточный предел идёт раньше лимитов подписки', () => {
    const near = limits({ fiveHour: { usedPercent: 99, resetsAt: null } });
    expect(tick({ spentMinutes: RUN_MINUTES_PER_DAY, limits: near })).toEqual({ kind: 'skip', reason: 'daily-budget' });
  });

  it('пункт 7: окно ровно на LIMIT_NEAR_PERCENT — skip limit-near; чуть меньше — запуск', () => {
    expect(tick({ limits: limits({ fiveHour: { usedPercent: LIMIT_NEAR_PERCENT, resetsAt: null } }) })).toEqual({ kind: 'skip', reason: 'limit-near' });
    expect(tick({ limits: limits({ fiveHour: { usedPercent: LIMIT_NEAR_PERCENT - 0.1, resetsAt: null } }) })).toEqual({ kind: 'run' });
  });

  it('пункт 7: недельное окно считается так же, как пятичасовое; отсутствующее окно не мешает', () => {
    expect(tick({ limits: limits({ fiveHour: null, week: { usedPercent: 95, resetsAt: null } }) })).toEqual({ kind: 'skip', reason: 'limit-near' });
    expect(tick({ limits: limits({ fiveHour: null, week: null }) })).toEqual({ kind: 'run' });
  });

  it('пункт 7: данные ровно LIMITS_FRESH_MS давности свежие, на миллисекунду старше — устарели и пропуска не дают', () => {
    const full = { fiveHour: { usedPercent: 100, resetsAt: null }, week: null };
    expect(tick({ limits: limits({ ...full, at: iso(NOW - LIMITS_FRESH_MS) }) })).toEqual({ kind: 'skip', reason: 'limit-near' });
    expect(tick({ limits: limits({ ...full, at: iso(NOW - LIMITS_FRESH_MS - 1) }) })).toEqual({ kind: 'run' });
  });

  it('пункт 7: время данных не читается — данные устарели', () => {
    expect(tick({ limits: limits({ fiveHour: { usedPercent: 100, resetsAt: null }, at: 'garbage' }) })).toEqual({ kind: 'run' });
  });

  it('устаревшие лимиты пропуска не дают, а суточный предел при этом действует', () => {
    const stale = limits({ fiveHour: { usedPercent: 100, resetsAt: null }, at: iso(NOW - LIMITS_FRESH_MS - MINUTE) });
    expect(tick({ limits: stale })).toEqual({ kind: 'run' });
    expect(tick({ limits: stale, spentMinutes: RUN_MINUTES_PER_DAY })).toEqual({ kind: 'skip', reason: 'daily-budget' });
  });
});

describe('nextDue', () => {
  it('срок — now плюс интервал в формате ISO', () => {
    expect(nextDue({ every: 15 }, NOW)).toBe(iso(NOW + 15 * MINUTE));
    expect(nextDue({ every: 10_080 }, NOW)).toBe(iso(NOW + 7 * 24 * 60 * MINUTE));
  });

  it('пропущенные периоды сливаются: срок от текущего момента, а не от прошлого срока', () => {
    // расписание проспало три интервала: следующий срок один, через интервал от now
    const overdue = schedule({ everyMinutes: 30, nextDueAt: iso(NOW - 3 * 30 * MINUTE) });
    expect(nextDue({ every: overdue.everyMinutes }, NOW)).toBe(iso(NOW + 30 * MINUTE));
  });

  function inZone(zone: string, check: () => void): void {
    vi.stubEnv('TZ', zone);
    try { check(); } finally { vi.unstubAllEnvs(); }
  }

  it('ISO-дни: будни пропускают выходные, понедельники — всю оставшуюся неделю', () => {
    inZone('Europe/Berlin', () => {
      const friday = Date.parse('2026-12-04T08:30:00Z');
      expect(nextRuns({ at: '09:00', days: [1, 2, 3, 4, 5] }, friday, 3)).toEqual([
        '2026-12-07T08:00:00.000Z', '2026-12-08T08:00:00.000Z', '2026-12-09T08:00:00.000Z',
      ]);
      const monday = Date.parse('2026-12-07T08:00:00Z');
      expect(nextRuns({ at: '09:00', days: [1] }, monday, 3)).toEqual([
        '2026-12-14T08:00:00.000Z', '2026-12-21T08:00:00.000Z', '2026-12-28T08:00:00.000Z',
      ]);
    });
  });

  it('полночь относится к новому местному дню, а не к дате UTC', () => {
    inZone('Europe/Berlin', () => {
      expect(nextDue({ at: '00:00', days: [1] }, Date.parse('2026-12-06T22:59:00Z'))).toBe('2026-12-06T23:00:00.000Z');
    });
  });

  it('при переводе вперёд выбирает первую минуту после разрыва, а не 03:30', () => {
    inZone('America/New_York', () => {
      expect(nextRuns({ at: '02:30', days: [7] }, Date.parse('2026-03-08T06:59:00Z'), 3)).toEqual([
        '2026-03-08T07:00:00.000Z', '2026-03-15T06:30:00.000Z', '2026-03-22T06:30:00.000Z',
      ]);
    });
  });

  it('при переводе назад выбирает первое вхождение и не возвращает второе', () => {
    inZone('America/New_York', () => {
      const when = { at: '01:30', days: [7] };
      expect(nextDue(when, Date.parse('2026-11-01T05:29:00Z'))).toBe('2026-11-01T05:30:00.000Z');
      expect(nextDue(when, Date.parse('2026-11-01T06:00:00Z'))).toBe('2026-11-08T06:30:00.000Z');
    });
  });

  it('у правила колонки нет предстоящих запусков по времени', () => {
    expect(nextRuns(null, NOW, 3)).toEqual([]);
  });
});

describe('afterRun', () => {
  const run = (state: RunState, reason: string | null = null) => ({ state, reason });

  it('done и nothing обнуляют счётчик', () => {
    expect(afterRun(schedule({ failures: 2 }), run('done'))).toEqual({ failures: 0, pause: null });
    expect(afterRun(schedule({ failures: 2 }), run('nothing'))).toEqual({ failures: 0, pause: null });
  });

  it('needs_human — пауза needs-human, счётчик как был', () => {
    expect(afterRun(schedule({ failures: 1 }), run('needs_human'))).toEqual({ failures: 1, pause: 'needs-human' });
  });

  it('failed с tool-escape — пауза tool-escape, счётчик как был', () => {
    expect(afterRun(schedule({ failures: 1 }), run('failed', 'tool-escape'))).toEqual({ failures: 1, pause: 'tool-escape' });
  });

  it('failed с limit — обычный сбой: счётчик растёт, третий подряд даёт паузу failures', () => {
    expect(afterRun(schedule({ failures: 0 }), run('failed', 'limit'))).toEqual({ failures: 1, pause: null });
    expect(afterRun(schedule({ failures: SCHEDULE_FAILURES_MAX - 1 }), run('failed', 'limit'))).toEqual({ failures: SCHEDULE_FAILURES_MAX, pause: 'failures' });
  });

  // Все коды причин из объединения `RunFailure`; `satisfies` не даст пропустить новый код.
  const COUNTED = {
    'agent-missing': true, 'agent-invalid': true, 'agent-changed': true, 'provider-not-ready': true, start: true,
    limit: true, timeout: true, 'turn-limit': true, 'tool-escape': false, 'unknown-event': true, 'no-result': true, other: true,
  } satisfies Record<RunFailure, boolean>;

  for (const [reason, counted] of Object.entries(COUNTED)) {
    if (!counted) continue;
    it(`failed с причиной ${reason} прибавляет единицу`, () => {
      expect(afterRun(schedule({ failures: 0 }), run('failed', reason))).toEqual({ failures: 1, pause: null });
    });
  }

  it('failed без причины и с неизвестной причиной — обычный сбой', () => {
    expect(afterRun(schedule({ failures: 0 }), run('failed', null))).toEqual({ failures: 1, pause: null });
    expect(afterRun(schedule({ failures: 0 }), run('failed', 'from-the-future'))).toEqual({ failures: 1, pause: null });
    // имя свойства прототипа не считается кодом причины
    expect(afterRun(schedule({ failures: 0 }), run('failed', 'constructor'))).toEqual({ failures: 1, pause: null });
  });

  it('третий сбой подряд даёт паузу failures; второй — ещё нет', () => {
    expect(afterRun(schedule({ failures: SCHEDULE_FAILURES_MAX - 2 }), run('failed', 'timeout'))).toEqual({ failures: 2, pause: null });
    expect(afterRun(schedule({ failures: SCHEDULE_FAILURES_MAX - 1 }), run('failed', 'timeout'))).toEqual({ failures: 3, pause: 'failures' });
  });

  it('успех между сбоями обнуляет счёт: сбой, сбой, успех, сбой — паузы нет', () => {
    let s = schedule();
    for (const next of [run('failed', 'other'), run('failed', 'other'), run('done'), run('failed', 'other')]) {
      const result = afterRun(s, next);
      expect(result.pause).toBeNull();
      s = { ...s, failures: result.failures };
    }
    expect(s.failures).toBe(1);
  });

  it('interrupted, skipped, queued и running ничего не меняют', () => {
    for (const state of ['interrupted', 'skipped', 'queued', 'running'] satisfies RunState[]) {
      expect(afterRun(schedule({ failures: 2 }), run(state, 'cancelled'))).toEqual({ failures: 2, pause: null });
    }
  });

  it('состояние вне RunState (мусор из базы) ничего не меняет и не бросает', () => {
    expect(afterRun(schedule({ failures: 2 }), { state: 'weird' as RunState, reason: null })).toEqual({ failures: 2, pause: null });
  });
});
