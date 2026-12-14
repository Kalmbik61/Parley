/**
 * Слова о расписании и границы его формы. Границы — копия `host/src/parley-agents/schedule-rules.ts` и `methods/parley-agents.ts`
 * (окно код хоста не импортирует, как `AgentForm` не импортирует пределы core): они нужны только затем, чтобы не отправлять
 * заведомый отказ; решает хост, и его слова показываются как есть. Совпадение с хостом закреплено тестом `schedule-text.test.ts`
 * на тех же числах из плана этапа 4 (задачи 4.1 и 4.4).
 */
import type { ParleyAgentsMethodResults, ScheduleView, ScheduleWhen } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { isoMs } from '../lib/iso-time.js';
import { formatDuration } from '../lib/metrics-line.js';
import { runStateText } from './run-text.js';

/** `SCHEDULE_EVERY_MIN` хоста, минуты. */
export const SCHEDULE_EVERY_MIN = 15;
/** `SCHEDULE_EVERY_MAX` хоста, минуты (7 дней). */
export const SCHEDULE_EVERY_MAX = 10_080;
/** `SCHEDULE_EXPIRY_DAYS` хоста. */
export const SCHEDULE_EXPIRY_DAYS = 7;
/** `AGENT_RUN_TASK_MAX` хоста: задание 1–2000 знаков после обрезки пробелов. */
export const SCHEDULE_TASK_MAX = 2000;

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * 60;

/** «every 30m», «every 2h», «every 1d»: крупнейшая единица, в которую интервал укладывается нацело. */
export function everyText(minutes: number): string {
  const E = S.parleyAgents.schedules.every;
  if (minutes >= MINUTES_PER_DAY && minutes % MINUTES_PER_DAY === 0) return E.days(minutes / MINUTES_PER_DAY);
  if (minutes >= MINUTES_PER_HOUR && minutes % MINUTES_PER_HOUR === 0) return E.hours(minutes / MINUTES_PER_HOUR);
  return E.minutes(minutes);
}

/** Запусков в сутки при таком интервале, округлённо; меньше половины — 0. */
export function runsPerDay(everyMinutes: number): number {
  return Math.round(MINUTES_PER_DAY / everyMinutes);
}

/** Пауза не по слову человека: расписание не идёт, и человеку надо взглянуть. */
export function isWaiting(schedule: Pick<ScheduleView, 'state' | 'pauseReason'>): boolean {
  return schedule.state === 'paused' && schedule.pauseReason !== 'human';
}

/** Сколько расписаний ждут человека. */
export function waitingCount(schedules: readonly ScheduleView[]): number {
  return schedules.filter(isWaiting).length;
}

/** Идущие записи считает хост; к его ожиданиям добавляем паузы расписаний. */
export function agentNavCounts(
  schedules: readonly ScheduleView[],
  counters?: ParleyAgentsMethodResults['agents.activity']['counters'],
): { running: number; waits: number } {
  return { running: counters?.running ?? 0, waits: (counters?.waits ?? 0) + waitingCount(schedules) };
}

/**
 * Состояние расписания словами: «running», «next run in 12m», «paused · the agent file changed…»; пауза с идущим запуском
 * начинается словами «paused · a run is still going». Пауза никогда не
 * показывает «next run in…»; код причины, которого нет в каталоге, показывается как есть. Активное расписание с вышедшим
 * сроком действия названо истёкшим: хост поставит его на паузу на ближайшем тике.
 */
export function scheduleStateText(schedule: ScheduleView, now: number): string {
  const T = S.parleyAgents.schedules.state;
  if (schedule.state === 'paused') {
    const reason = schedule.pauseReason;
    const text = reason === null ? T.paused : T.pause[reason] ?? `${T.paused} · ${reason}`;
    if (!schedule.running) return text;
    // Запуск ещё идёт: слово «paused» заменено фразой о нём, причина паузы остаётся после неё.
    const rest = text.startsWith(`${T.paused} · `) ? text.slice(T.paused.length + 3) : text === T.paused ? '' : text;
    return rest === '' ? T.pausedRunning : `${T.pausedRunning} · ${rest}`;
  }
  if (scheduleExpired(schedule, now)) return T.pause['expired'] ?? '';
  if (schedule.running) {
    if (schedule.aliveDispatchId !== undefined && schedule.lastDispatch !== undefined) {
      return S.parleyAgents.schedules.dispatchStates[schedule.lastDispatch.state];
    }
    return schedule.lastRun?.state === 'running' ? T.running : T.waiting;
  }
  if (schedule.kind === 'column') return S.parleyAgents.schedules.nextCard;
  const due = isoMs(schedule.nextDueAt);
  if (due === null) return T.due;
  return due <= now ? T.due : T.next(formatDuration(due - now));
}

export const SCHEDULE_DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const WORKDAYS = [1, 2, 3, 4, 5] as const;

export function scheduleColumnText(key: string | null): string {
  if (key === 'in-progress') return S.board.columns.inProgress;
  if (key === 'review') return S.board.columns.review;
  return key ?? '—';
}

export function scheduleWhenText(schedule: ScheduleView): string {
  const L = S.parleyAgents.schedules;
  if (schedule.kind === 'column') return L.entersColumn(scheduleColumnText(schedule.columnKey));
  const when = schedule.when ?? { every: schedule.everyMinutes };
  if ('every' in when) return everyText(when.every);
  const days = new Set(when.days);
  const { presets, weekdays } = L.form;
  const label = days.size === 7 ? presets.daily
    : days.size === 5 && WORKDAYS.every(day => days.has(day)) ? presets.weekdays
      : days.size === 1 && days.has(1) ? presets.mondays
        : SCHEDULE_DAYS.filter(day => days.has(day)).map(day => weekdays[day - 1]).join(', ');
  return L.atTime(label, when.at);
}

/** Local preview only. The host remains authoritative for the actual next due date. */
export function nextRuns(when: ScheduleWhen, now: number): Date[] {
  const minute = 60_000;
  const runs: Date[] = [];
  if ('every' in when) return [1, 2, 3].map(i => new Date(now + i * when.every * minute));

  const [hours = 0, minutes = 0] = when.at.split(':').map(Number);
  const local = new Date(now);
  const day = new Date(0);
  day.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate());
  for (let i = 0; i <= 21 && runs.length < 3; i += 1) {
    if (when.days.includes(day.getUTCDay() || 7)) {
      const due = new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hours, minutes);
      // Match the scheduler at DST gaps: use the transition boundary, not the shifted minute.
      if (due.getDate() !== day.getUTCDate() || due.getHours() !== hours || due.getMinutes() !== minutes) {
        const offset = due.getTimezoneOffset();
        while (new Date(due.getTime() - minute).getTimezoneOffset() === offset) due.setTime(due.getTime() - minute);
      }
      if (due.getTime() > now) runs.push(due);
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return runs;
}

export function scheduleExpiry(now: number, days: number): number {
  return now + days * MINUTES_PER_DAY * 60_000;
}

export function scheduleExpired(schedule: ScheduleView, now: number): boolean {
  const expiry = isoMs(schedule.expiresAt);
  return schedule.kind === 'timer' && expiry !== null && expiry <= now;
}

export function scheduleRunBlocked(schedule: ScheduleView, now: number): string | null {
  return schedule.state === 'paused' || scheduleExpired(schedule, now) || schedule.running
    ? scheduleStateText(schedule, now) : null;
}

export function localScheduleDate(date: Date): string {
  return date.toLocaleString(displayLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

export function localScheduleTime(date: Date): string {
  return date.toLocaleString(displayLocale(), { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

export function scheduleResultEntries(history: ParleyAgentsMethodResults['agents.scheduleHistory']) {
  const L = S.parleyAgents.schedules;
  return [
    ...history.runs.map(run => ({
      key: `run:${run.id}`, source: L.runEntry, at: run.createdAt, state: runStateText(run), detail: run.summary,
    })),
    ...history.dispatches.map(row => ({
      key: `card:${row.id}`, source: `${L.dispatchEntry} ${row.cardId}`, at: row.createdAt,
      state: L.dispatchStates[row.state], detail: row.detail,
    })),
  ].sort((a, b) => (isoMs(b.at) ?? 0) - (isoMs(a.at) ?? 0));
}
