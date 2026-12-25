/** Числа Overview, цель и темп (8.0б): границы недели, порога, поясов и процентов. */
import { describe, expect, it } from 'vitest';
import { closedDay, cyclePace, dayInZone, goalPace, isDoneThisWeek, isStalled, taskMetrics, type MetricTask } from './task-metrics.js';

const now = Date.parse('2026-12-26T12:00:00.000Z');
const task = (patch: Partial<MetricTask> = {}): MetricTask => ({ column: 'backlog', closed: null, lastWorkAt: null, ...patch });
const done = (at: string, kind: 'accepted' | 'manual' | 'unaccepted' = 'accepted', patch: Partial<MetricTask> = {}): MetricTask =>
  task({ column: 'done', closed: { at, kind }, ...patch });

describe('день и застой', () => {
  it('полночь и перевод часов в двух поясах', () => {
    expect(dayInZone('2026-12-25T20:59:59.000Z', 'Europe/Moscow')).toBe('2026-12-25');
    expect(dayInZone('2026-12-25T21:00:00.000Z', 'Europe/Moscow')).toBe('2026-12-26');
    // Берлин: до перевода UTC+1, после — UTC+2.
    expect(dayInZone('2026-03-28T22:59:00.000Z', 'Europe/Berlin')).toBe('2026-03-28');
    expect(dayInZone('2026-03-29T21:59:00.000Z', 'Europe/Berlin')).toBe('2026-03-29');
    expect(dayInZone('2026-03-29T22:00:00.000Z', 'Europe/Berlin')).toBe('2026-03-30');
    expect(() => dayInZone(now, 'Nowhere/City')).toThrow(RangeError);
  });

  it('ровно 72 часа — ещё нет, секундой дольше — застряла; только работа и проверка', () => {
    const at = (ms: number) => task({ column: 'review', lastWorkAt: new Date(now - ms).toISOString() });
    expect(isStalled(at(72 * 3_600_000), now, 72)).toBe(false);
    expect(isStalled(at(72 * 3_600_000 + 1000), now, 72)).toBe(true);
    expect(isStalled({ ...at(10 ** 9), column: 'backlog' }, now, 72)).toBe(false);
    expect(isStalled(task({ column: 'in-progress' }), now, 72)).toBe(false);
  });

  it('неделя — сегодня и шесть дней до него; дата без времени берётся как есть', () => {
    const week = (at: string) => isDoneThisWeek(done(at), '2026-12-26', 'America/New_York');
    expect([week('2026-12-26'), week('2026-12-20'), week('2026-12-19'), week('2026-12-27')]).toEqual([true, true, false, false]);
    expect(closedDay('2026-12-20', 'America/New_York')).toBe('2026-12-20');
    expect(closedDay('2026-12-20T03:00:00.000Z', 'America/New_York')).toBe('2026-12-19');
    expect(isDoneThisWeek(task({ column: 'review', closed: { at: '2026-12-26', kind: 'accepted' } }), '2026-12-26', 'UTC')).toBe(false);
  });

  it('списки за числами и кто не вошёл в долю принятых с первого раза', () => {
    const at = '2026-12-24T10:00:00.000Z';
    const history = (returned: boolean, reopened = false, complete = true) => ({ acceptance: { returned, reopened, complete } });
    const first = done(at, 'accepted', history(false));
    const returned = done(at, 'accepted', history(true));
    const reopened = done(at, 'accepted', history(false, true));
    const old = done(at, 'accepted', history(false, false, false));
    const manual = done(at, 'manual');
    const working = task({ column: 'in-progress', lastWorkAt: '2026-12-01T00:00:00.000Z' });
    const review = task({ column: 'review', lastWorkAt: at });
    const all = [first, returned, reopened, old, manual, working, review];
    expect(taskMetrics(all, { now, timeZone: 'UTC', stallHours: 72 })).toEqual({
      inProgress: [working], stalled: [working], review: [review], doneWeek: [first, returned, reopened, old, manual],
      firstTime: { first: [first], accepted: [first, returned, reopened], incomplete: [old], notAccepted: [manual] },
    });
  });
});

describe('цель и темп', () => {
  // 100 дней и 100 задач: пункт отставания — одна задача.
  const goal = { startDate: '2026-01-01', dueDate: '2026-04-11', assessment: null };
  const set = (total: number, closed: number) => Array.from({ length: total }, (_, index) => (index < closed ? done('2026-01-02') : task()));
  const state = (closed: number, day = '2026-02-20') => goalPace(goal, set(100, closed), day).state;

  it('ровно 10 и 25 пунктов — ещё по плану и риск, чуть больше — риск и отставание', () => {
    expect([state(40), state(39), state(25), state(24)]).toEqual(['on-track', 'at-risk', 'at-risk', 'behind']);
    // Треть не делится нацело: 1 из 3 к 43-му дню из 100 — ровно на 9,67 пункта.
    expect(goalPace(goal, set(3, 1), '2026-02-13').state).toBe('on-track');
  });

  it('без задач, всё закрыто, без дат, срок прошёл и оценка человека', () => {
    expect(goalPace(goal, [], '2026-02-20').state).toBe('empty');
    expect(goalPace(goal, set(2, 2), '2026-02-20').state).toBe('check');
    expect(goalPace({ ...goal, dueDate: null }, set(2, 1), '2026-02-20')).toMatchObject({ state: 'unknown', time: null });
    expect(goalPace(goal, set(10, 7), '2027-01-01')).toMatchObject({ state: 'behind', time: { gone: 100, all: 100 } });
    expect(goalPace({ ...goal, assessment: 'not-reached' }, set(2, 2), '2026-02-20').state).toBe('not-reached');
    expect(goalPace(goal, [done('2026-01-02', 'unaccepted'), task()], '2026-01-01')).toMatchObject({ done: 1, unaccepted: 1, time: { gone: 0 } });
  });

  it('14 задач с 21 по 27 декабря: на 25-е план 8; до начала ноль, после конца весь состав', () => {
    const cycle = { startDate: '2026-12-21', endDate: '2026-12-27' };
    expect(cyclePace(14, cycle, '2026-12-25')).toBe(8);
    expect([cyclePace(14, cycle, '2026-12-19'), cyclePace(14, cycle, '2026-12-21'), cyclePace(14, cycle, '2027-01-05')]).toEqual([0, 0, 14]);
  });
});
