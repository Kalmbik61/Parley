/**
 * Слова о расписании и границы его формы. Границы — копия `host/src/parley-agents/schedule-rules.ts` и `methods/parley-agents.ts`
 * (окно код хоста не импортирует, как `AgentForm` не импортирует пределы core): они нужны только затем, чтобы не отправлять
 * заведомый отказ; решает хост, и его слова показываются как есть. Совпадение с хостом закреплено тестом `schedule-text.test.ts`
 * на тех же числах из плана этапа 4 (задачи 4.1 и 4.4).
 */
import type { ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { isoMs } from '../lib/iso-time.js';
import { formatDuration } from '../lib/metrics-line.js';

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
  const expires = isoMs(schedule.expiresAt);
  if (expires !== null && now >= expires) return T.pause['expired'] ?? '';
  if (schedule.running) return schedule.lastRun?.state === 'running' ? T.running : T.waiting;
  const due = isoMs(schedule.nextDueAt);
  if (due === null) return T.due;
  return due <= now ? T.due : T.next(formatDuration(due - now));
}
