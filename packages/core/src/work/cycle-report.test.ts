/** Свёртка журнала цикла (8.3а): случаи из плана и сверка с простым пересчётом на случайных журналах. */
import { describe, expect, it } from 'vitest';
import { foldCycle, type CycleEvent, type CycleFoldInput } from './cycle-report.js';
import type { TaskColumn } from './task-model.js';

type Step = [day: string, taskId: string, what: 'in' | 'out' | 'removed' | 'start' | TaskColumn, from?: TaskColumn];
const C = 'cycle';
function events(steps: readonly Step[]): { events: CycleEvent[]; startedSeq: number | null } {
  let startedSeq: number | null = null;
  const made = steps.map(([day, taskId, what, from], index): CycleEvent => {
    const base = { seq: index + 1, at: `${day.length === 10 ? `${day}T12:00:00.000Z` : day}`, taskId, fromColumn: null, toColumn: null, cycleId: null };
    if (what === 'start') {
      startedSeq = index + 1;
      return { ...base, taskId: null, kind: 'updated', cycleId: C };
    }
    if (what === 'in') return { ...base, kind: 'cycle-entered', cycleId: C };
    if (what === 'out') return { ...base, kind: 'cycle-left', cycleId: C };
    if (what === 'removed') return { ...base, kind: 'removed' };
    return { ...base, kind: what === 'done' ? 'closed' : 'column', fromColumn: from ?? null, toColumn: what };
  });
  return { events: made, startedSeq };
}
const fold = (steps: readonly Step[], patch: Partial<CycleFoldInput> = {}) => {
  const log = events(steps);
  return foldCycle({ cycleId: C, startDate: '2026-12-21', timeZone: 'UTC', finishedSeq: null, until: '2026-12-23T18:00:00.000Z', columns: new Map(), ...log, ...patch });
};

describe('свёртка цикла', () => {
  it('состав на старте, добавленный в день старта после него, выбывшие и повторный вход без дубля', () => {
    const report = fold([
      ['2026-12-20', 'a', 'in'], ['2026-12-20', 'b', 'in'], ['2026-12-20', 'gone', 'in'],
      ['2026-12-21', '', 'start'],
      ['2026-12-21', 'c', 'in'],
      ['2026-12-22', 'b', 'out'], ['2026-12-22', 'c', 'out'], ['2026-12-22', 'c', 'in'],
      ['2026-12-22', 'd', 'in'], ['2026-12-22', 'd', 'out'],
      ['2026-12-23', 'gone', 'removed'],
    ]);
    expect(report.members).toEqual(['a', 'c']);
    expect(report.added).toEqual(['c', 'd']);
    expect(report.left).toEqual([{ taskId: 'b', day: '2026-12-22' }, { taskId: 'd', day: '2026-12-22' }, { taskId: 'gone', day: '2026-12-23' }]);
    expect(report.days.map(({ day, scope }) => [day, scope])).toEqual([['2026-12-21', 3], ['2026-12-22', 4], ['2026-12-23', 3]]);
    expect(report.end).toEqual({ scope: 2, done: 0 });
  });

  it('закрытая до старта, Return и Undo закрытия; колонка без событий — нынешняя', () => {
    const report = fold([
      ['2026-12-19', 'a', 'done', 'review'], ['2026-12-20', 'a', 'in'], ['2026-12-20', 'b', 'in'], ['2026-12-20', 'quiet', 'in'],
      ['2026-12-21', '', 'start'],
      ['2026-12-21', 'b', 'done', 'review'], ['2026-12-22', 'a', 'in-progress', 'done'], ['2026-12-22', 'b', 'review', 'done'],
    ], { columns: new Map<string, TaskColumn>([['quiet', 'done']]) });
    expect(report.done).toEqual(['quiet']);
    expect(report.days.map((day) => day.done)).toEqual([2, 3, 1]);
  });

  it('завершение раньше срока обрывает ряд и не берёт события после него; поздний отчёт идёт дальше конца', () => {
    const steps: Step[] = [['2026-12-20', 'a', 'in'], ['2026-12-21', '', 'start'], ['2026-12-21', 'a', 'done', 'review'], ['2026-12-22', 'b', 'in']];
    const early = fold(steps, { finishedSeq: 3, until: '2026-12-21T20:00:00.000Z' });
    expect([early.days.length, early.end, early.members]).toEqual([1, { scope: 1, done: 1 }, ['a']]);
    expect(fold(steps, { until: '2026-12-30T00:00:00.000Z' }).days).toHaveLength(10);
    expect(fold(steps, { until: '2026-12-20T00:00:00.000Z', startedSeq: null }).days).toEqual([]);
  });

  it('границы дней — в поясе цикла', () => {
    const report = fold([['2026-12-21T21:30:00.000Z', 'a', 'in']], { timeZone: 'Europe/Moscow', startedSeq: null });
    expect(report.days.map((day) => day.scope)).toEqual([0, 0, 1]);
  });

  it('на 200 случайных журналах ряды и итог равны простому пересчёту по каждой задаче', () => {
    let seed = 7;
    const random = (limit: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit; };
    const columns: TaskColumn[] = ['backlog', 'in-progress', 'review', 'done'];
    for (let run = 0; run < 200; run += 1) {
      const held = new Map<string, TaskColumn>();
      const steps: Step[] = [];
      let day = 18;
      for (let index = 0; index < 30; index += 1) {
        if (random(3) === 0 && day < 27) day += 1;
        const id = `t${random(5)}`;
        const at = `2026-12-${day}`;
        const kind = random(8);
        if (index === 8) steps.push([at, '', 'start']);
        else if (kind < 3) steps.push([at, id, 'in']);
        else if (kind === 3) steps.push([at, id, 'out']);
        else if (kind === 4) steps.push([at, id, 'removed']);
        else {
          const to = columns[random(4)]!;
          steps.push([at, id, to, held.get(id) ?? 'backlog']);
          held.set(id, to);
        }
      }
      const report = fold(steps, { until: '2026-12-28T00:00:00.000Z' });
      const count = (before: string): { scope: number; done: number } => {
        const rows = ['t0', 't1', 't2', 't3', 't4'].map((id) => {
          const mine = steps.filter(([at, taskId]) => taskId === id && at < before);
          const membership = mine.filter(([, , what]) => what === 'in' || what === 'out' || what === 'removed').at(-1)?.[2];
          const column = mine.filter(([, , what]) => columns.includes(what as TaskColumn)).at(-1)?.[2] ?? 'backlog';
          return { member: membership === 'in', done: column === 'done' };
        }).filter((row) => row.member);
        return { scope: rows.length, done: rows.filter((row) => row.done).length };
      };
      for (const point of report.days) expect({ scope: point.scope, done: point.done }, `run ${run} ${point.day}`).toEqual(count(point.day));
      expect(report.end, `run ${run}`).toEqual(count('2026-12-99'));
    }
  });
});
