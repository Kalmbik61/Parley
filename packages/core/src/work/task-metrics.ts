/**
 * Числа Overview, состояние цели и темп цикла (этап 8, задача 8.0б). Чистые расчёты: время и пояс приходят параметрами,
 * базы и часов здесь нет — окно и хост считают одним кодом, и число совпадает со списком по построению.
 */
import type { Task } from './task-model.js';
import { wallClock, zoneClock } from './zone.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` момента в поясе проекта. */
export function dayInZone(at: number | string, timeZone: string): string {
  const clock = zoneClock(timeZone);
  if (clock === null) throw new RangeError(`Unknown time zone: ${timeZone}`);
  return new Date(wallClock(clock, typeof at === 'number' ? at : Date.parse(at))).toISOString().slice(0, 10);
}

/** Первый момент дня в поясе проекта: поиск, а не смещение, — полуночи в день перевода часов может не быть. */
export function dayStart(day: string, timeZone: string): number {
  let before = Date.parse(day) - DAY_MS;
  let at = Date.parse(day) + DAY_MS;
  while (at - before > 1) {
    const middle = Math.floor((before + at) / 2);
    if (dayInZone(middle, timeZone) < day) before = middle;
    else at = middle;
  }
  return at;
}

/** Полных дней от `from` до `to`; назад — отрицательное число. */
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/** День закрытия: у загруженной из файла карточки это уже дата проекта, а не момент — из UTC её не переводят. */
export const closedDay = (at: string, timeZone: string): string => (DATE.test(at) ? at : dayInZone(at, timeZone));

/** Застряла: в работе или на проверке строго дольше порога без рабочего события. */
export function isStalled(task: Pick<Task, 'column' | 'lastWorkAt'>, now: number, stallHours: number): boolean {
  if (task.column !== 'in-progress' && task.column !== 'review') return false;
  return task.lastWorkAt !== null && now - Date.parse(task.lastWorkAt) > stallHours * HOUR_MS;
}

/** В Done, и день закрытия — сегодня или шесть предыдущих. */
export function isDoneThisWeek(task: Pick<Task, 'column' | 'closed'>, today: string, timeZone: string): boolean {
  if (task.column !== 'done' || task.closed === null) return false;
  const ago = daysBetween(closedDay(task.closed.at, timeZone), today);
  return ago >= 0 && ago < 7;
}

/** История решений по задаче из журнала: возвраты, повторные открытия и видно ли её с самого создания. */
export interface TaskAcceptance { returned: boolean; reopened: boolean; complete: boolean }
export type MetricTask = Pick<Task, 'column' | 'closed' | 'lastWorkAt'> & { acceptance?: TaskAcceptance | undefined };

export interface TaskMetrics<T> {
  inProgress: T[];
  stalled: T[];
  review: T[];
  doneWeek: T[];
  /** «Принято с первого раза»: числитель, знаменатель и кто из сделанного за неделю в долю не вошёл. */
  firstTime: { first: T[]; accepted: T[]; incomplete: T[]; notAccepted: T[] };
}

/** Списки за числами: по ним же фильтруется доска. */
export function taskMetrics<T extends MetricTask>(tasks: readonly T[], { now, timeZone, stallHours }: { now: number; timeZone: string; stallHours: number }): TaskMetrics<T> {
  const today = dayInZone(now, timeZone);
  const doneWeek = tasks.filter((task) => isDoneThisWeek(task, today, timeZone));
  const byAgents = doneWeek.filter((task) => task.closed!.kind === 'accepted');
  const accepted = byAgents.filter((task) => task.acceptance?.complete === true);
  return {
    inProgress: tasks.filter((task) => task.column === 'in-progress'),
    stalled: tasks.filter((task) => isStalled(task, now, stallHours)),
    review: tasks.filter((task) => task.column === 'review'),
    doneWeek,
    firstTime: {
      first: accepted.filter((task) => !task.acceptance!.returned && !task.acceptance!.reopened),
      accepted,
      incomplete: byAgents.filter((task) => task.acceptance?.complete !== true),
      notAccepted: doneWeek.filter((task) => task.closed!.kind !== 'accepted'),
    },
  };
}

export type GoalState = 'reached' | 'not-reached' | 'empty' | 'unknown' | 'check' | 'on-track' | 'at-risk' | 'behind';
export interface GoalPace {
  state: GoalState;
  total: number;
  done: number;
  /** Закрытые без приёмки входят в долю, но показаны отдельно. */
  unaccepted: number;
  /** Прошедшие дни и дни до срока; без дат — `null`. */
  time: { gone: number; all: number } | null;
}

/**
 * Состояние цели: отставание — доля прошедшего срока минус доля закрытых задач. До 10 пунктов включительно — по плану,
 * до 25 включительно — риск. Сравнение в целых: деление с плавающей точкой ошибается ровно на границах.
 */
export function goalPace(
  goal: { startDate: string | null; dueDate: string | null; assessment: 'reached' | 'not-reached' | null },
  tasks: readonly Pick<Task, 'column' | 'closed'>[], today: string,
): GoalPace {
  const total = tasks.length;
  const done = tasks.filter((task) => task.column === 'done').length;
  const unaccepted = tasks.filter((task) => task.column === 'done' && task.closed?.kind === 'unaccepted').length;
  const all = goal.startDate === null || goal.dueDate === null ? 0 : Math.max(1, daysBetween(goal.startDate, goal.dueDate));
  const time = all === 0 ? null : { gone: Math.min(all, Math.max(0, daysBetween(goal.startDate!, today))), all };
  const of = (state: GoalState): GoalPace => ({ state, total, done, unaccepted, time });
  if (goal.assessment !== null) return of(goal.assessment);
  if (total === 0) return of('empty');
  if (done === total) return of('check');
  if (time === null) return of('unknown');
  const lag = 100 * (time.gone * total - done * time.all);
  const scale = time.all * total;
  return of(lag <= 10 * scale ? 'on-track' : lag <= 25 * scale ? 'at-risk' : 'behind');
}

/**
 * Сколько задач должно быть сделано к утру дня `day` при ровном темпе: состав × полных дней от планового начала ÷ длина
 * с обеими датами. Та же функция рисует пунктир.
 */
export function cyclePace(size: number, { startDate, endDate }: { startDate: string; endDate: string }, day: string): number {
  const length = daysBetween(startDate, endDate) + 1;
  return Math.round((size * Math.min(length, Math.max(0, daysBetween(startDate, day)))) / length);
}
