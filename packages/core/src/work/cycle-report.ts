/**
 * Свёртка журнала в отчёт цикла (этап 8, задача 8.3а): состав, сделанное, добавленные после старта, выбывшие и дневные
 * ряды. Чистая функция на готовых событиях. Порядок событий задаёт их номер, границы дней — время события в поясе цикла;
 * утро — 00:00.
 */
import type { TaskColumn } from './task-model.js';
import type { TaskEvent } from './task-events.js';
import { dayInZone } from './task-metrics.js';

export type CycleEvent = Pick<TaskEvent, 'seq' | 'at' | 'kind' | 'taskId' | 'fromColumn' | 'toColumn' | 'cycleId'>;

export interface CycleFoldInput {
  cycleId: string;
  startDate: string;
  timeZone: string;
  /** Номера событий старта и завершения; `null` — ещё не было. */
  startedSeq: number | null;
  finishedSeq: number | null;
  /** Момент, на который строится отчёт: завершение или «сейчас». */
  until: string;
  /** Журнал проекта, по порядку номеров или без него. */
  events: readonly CycleEvent[];
  /** Нынешняя колонка задач, про колонку которых журнал молчит. */
  columns: ReadonlyMap<string, TaskColumn>;
}

export interface CyclePoint { scope: number; done: number }

export interface CycleFold {
  members: string[];
  done: string[];
  /** Вне состава на старте, вошли после него; кто потом вышел, тоже здесь. */
  added: string[];
  /** Были в цикле после старта, к концу — нет; с днём последнего выхода. */
  left: { taskId: string; day: string }[];
  /** Состав и сделанное на утро каждого дня от планового начала до дня `until`. */
  days: (CyclePoint & { day: string })[];
  end: CyclePoint;
}

interface State { member: boolean; column: TaskColumn | undefined }

const nextDay = (day: string): string => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);

export function foldCycle({ cycleId, startDate, timeZone, startedSeq, finishedSeq, until, events, columns }: CycleFoldInput): CycleFold {
  const log = events
    .filter((event): event is CycleEvent & { taskId: string } => event.taskId !== null && (finishedSeq === null || event.seq <= finishedSeq))
    .sort((a, b) => a.seq - b.seq)
    .map((event) => ({ ...event, day: dayInZone(event.at, timeZone) }));
  // Колонка до первого её изменения в журнале — та, из которой оно увело; нет изменений — нынешняя.
  const initial = new Map<string, TaskColumn | undefined>();
  for (const { taskId, fromColumn, toColumn } of log) {
    if (toColumn !== null && !initial.has(taskId)) initial.set(taskId, fromColumn ?? toColumn);
  }
  const apply = (states: Map<string, State>, event: (typeof log)[number]): State => {
    let state = states.get(event.taskId);
    if (state === undefined) {
      state = { member: false, column: initial.has(event.taskId) ? initial.get(event.taskId) : columns.get(event.taskId) };
      states.set(event.taskId, state);
    }
    if (event.toColumn !== null) state.column = event.toColumn;
    if (event.cycleId === cycleId && event.kind === 'cycle-entered') state.member = true;
    if ((event.cycleId === cycleId && event.kind === 'cycle-left') || event.kind === 'removed') state.member = false;
    return state;
  };
  const point = (states: Map<string, State>): CyclePoint => {
    const members = [...states.values()].filter((state) => state.member);
    return { scope: members.length, done: members.filter((state) => state.column === 'done').length };
  };

  const states = new Map<string, State>();
  const atStart = new Set<string>();
  const added = new Set<string>();
  const exits = new Map<string, string>();
  let started = false;
  const markStart = (): void => {
    started = true;
    for (const [id, state] of states) if (state.member) atStart.add(id);
  };
  for (const event of log) {
    if (startedSeq !== null && !started && event.seq > startedSeq) markStart();
    const was = states.get(event.taskId)?.member === true;
    const { member } = apply(states, event);
    if (!started) continue;
    if (member && !was && !atStart.has(event.taskId)) added.add(event.taskId);
    if (was && !member) exits.set(event.taskId, event.day);
  }
  if (startedSeq !== null && !started) markStart();

  const days: CycleFold['days'] = [];
  const last = dayInZone(until, timeZone);
  for (let day = startDate; day <= last; day = nextDay(day)) {
    const morning = new Map<string, State>();
    for (const event of log) if (event.day < day) apply(morning, event);
    days.push({ day, ...point(morning) });
  }

  const members = [...states].filter(([, state]) => state.member).map(([id]) => id);
  return {
    members,
    done: members.filter((id) => states.get(id)!.column === 'done'),
    added: [...added],
    left: [...exits].filter(([id]) => !states.get(id)!.member).map(([taskId, day]) => ({ taskId, day })),
    days,
    end: point(states),
  };
}
