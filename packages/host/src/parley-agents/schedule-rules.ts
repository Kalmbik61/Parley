/**
 * Правила расписаний автономных запусков агентов (план агентов, задача 4.1): когда расписание запускается, пропускается
 * или встаёт на паузу и что делает с ним конец запуска. Чистые функции своих аргументов: ни часов, ни случайности, ни чтения
 * чего-либо, ни таймеров. Время приходит числом (`now`, мс), расход и давление памяти — готовыми значениями. Планировщик
 * (задача 4.3) собирает входные данные, зовёт правила и сам применяет решение; хранилище лежит в `schedules.ts`.
 */

import type { MemoryPressure, ProviderLimits } from '@parley/core';
import type { ScheduleExpiryDays, ScheduleKind, ScheduleWhen } from '@parley/protocol';
import type { RunFailure } from './run-executor.js';
import type { RunState } from './runs.js';

export const SCHEDULE_EVERY_MIN = 15;
/** 7 дней в минутах. */
export const SCHEDULE_EVERY_MAX = 10_080;
export const SCHEDULES_MAX = 20;
export const SCHEDULE_EXPIRY_DAYS = 7;
export const SCHEDULE_FAILURES_MAX = 3;
/** Минут автономных запусков на машину за последние 24 часа (решение П12). Окно расхода — `RUN_SPENT_WINDOW_MS` из `runs.ts`. */
export const RUN_MINUTES_PER_DAY = 180;
/** Окно лимита подписки, занятое на столько процентов или больше, даёт пропуск. */
export const LIMIT_NEAR_PERCENT = 90;
/** Данные лимитов старше этого числа миллисекунд (по `ProviderLimits.at`) в расчёт не идут: слепой пропуск хуже запуска. */
export const LIMITS_FRESH_MS = 30 * 60_000;

const MINUTE_MS = 60_000;

/** Допустимые состояния расписания; массив нужен хранилищу, чтобы отличить значение из базы от мусора. */
export const SCHEDULE_STATES = ['active', 'paused'] as const;
export type ScheduleState = (typeof SCHEDULE_STATES)[number];

export const PAUSE_REASONS = ['human', 'failures', 'needs-human', 'expired', 'agent-changed', 'agent-missing', 'tool-escape', 'workspace-archived', 'dispatch-failed', 'needs-you', 'session-unavailable', 'target-unavailable', 'resave-required'] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export const SKIP_REASONS = ['previous-card-open', 'previous-run-alive', 'memory', 'daily-budget', 'limit-near'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface AgentSchedule {
  id: string;
  /** Имя файла агента (stem). */
  agent: string;
  /** Хеш файла агента на момент сохранения или возобновления: другой хеш — пауза `agent-changed`. */
  agentHash: string;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  everyMinutes: number;
  when: ScheduleWhen | null;
  name: string | null;
  kind: ScheduleKind;
  columnKey: string | null;
  workId: string | null;
  expiresDays: ScheduleExpiryDays;
  startWithoutMe: boolean;
  /** Явное согласие на полные права сессионного таймера. */
  sessionAccess?: 'full';
  maxMinutes: number;
  state: ScheduleState;
  pauseReason: PauseReason | null;
  /** ISO 8601, пусто у правила колонки. */
  nextDueAt: string;
  /** ISO 8601, пусто у правила колонки. */
  expiresAt: string;
  failures: number;
  createdAt: string;
  updatedAt: string;
}

export type TickDecision =
  | { kind: 'wait' }
  | { kind: 'pause'; reason: PauseReason }
  | { kind: 'skip'; reason: SkipReason }
  | { kind: 'run' };

type ScheduleRevision = Omit<AgentSchedule, 'nextDueAt' | 'updatedAt' | 'state' | 'pauseReason' | 'failures'>;

/** Поля запуска и срок согласия. Тик, пауза и результаты не меняют сохранённое задание. */
export function scheduleRevision(schedule: AgentSchedule): ScheduleRevision {
  const saved: ScheduleRevision & Partial<AgentSchedule> = { ...schedule };
  delete saved.nextDueAt;
  delete saved.updatedAt;
  delete saved.state;
  delete saved.pauseReason;
  delete saved.failures;
  return saved;
}

export interface TickInput {
  schedule: AgentSchedule;
  /** Настенные часы, мс. */
  now: number;
  runNow?: boolean;
  /** Хеш файла агента сейчас; `null` — файла нет или он неверный. */
  agentHash: string | null;
  /** У расписания есть запуск `queued` или `running`. */
  alive: boolean;
  card?: boolean;
  cardAlive?: boolean;
  blocked?: PauseReason | null;
  /** `runs.spentMinutes(now - RUN_SPENT_WINDOW_MS)`. */
  spentMinutes: number;
  /** Лимиты провайдера расписания (`LimitsService.get`); `null` — данных нет. */
  limits: ProviderLimits | null;
  pressure: MemoryPressure;
}

/**
 * Решение на тике, строго по порядку плана: сработавший пункт останавливает разбор.
 * Граничные случаи: `now` ровно в `nextDueAt` — срок настал; `now` ровно в `expiresAt` — расписание истекло; `spentMinutes`
 * ровно `RUN_MINUTES_PER_DAY` и окно лимита ровно `LIMIT_NEAR_PERCENT` дают пропуск; данные лимитов ровно `LIMITS_FRESH_MS`
 * давности ещё свежие. Срок или дата данных, которые не читаются как время, считаются так, чтобы не запускать вслепую:
 * срок запуска не настал, расписание истекло, данные лимитов устарели.
 */
export function tickDecision(input: TickInput): TickDecision {
  const { schedule, now } = input;
  // 1. не активно или срок не настал; сравнение с отрицанием, чтобы нечитаемая дата тоже давала `wait`
  if (schedule.kind === 'column' || schedule.state !== 'active' || (!input.runNow && !(Date.parse(schedule.nextDueAt) <= now))) return { kind: 'wait' };
  // 2. срок действия вышел (отрицание: нечитаемая дата — тоже «вышел»); раньше пропусков, поэтому истёкшее расписание с живым запуском встаёт на паузу
  if (!(now < Date.parse(schedule.expiresAt))) return { kind: 'pause', reason: 'expired' };
  // 3. файл агента пропал или изменился
  if (input.agentHash === null || input.agentHash === '') return { kind: 'pause', reason: 'agent-missing' };
  if (input.agentHash !== schedule.agentHash) return { kind: 'pause', reason: 'agent-changed' };
  // 4. прошлый запуск ещё жив
  if (input.blocked) return { kind: 'pause', reason: input.blocked };
  if (input.cardAlive) return { kind: 'skip', reason: 'previous-card-open' };
  if (input.alive) return { kind: 'skip', reason: 'previous-run-alive' };
  // 5. память машины под давлением
  if (input.pressure === 'critical') return { kind: 'skip', reason: 'memory' };
  // 6. суточный предел минут
  if (!input.card && input.spentMinutes >= RUN_MINUTES_PER_DAY) return { kind: 'skip', reason: 'daily-budget' };
  // 7. лимит подписки близок; устаревшие данные пропуска не дают
  if (limitsNear(input.limits, now)) return { kind: 'skip', reason: 'limit-near' };
  // 8.
  return { kind: 'run' };
}

/** Данные свежие (`at` не старше `LIMITS_FRESH_MS`) и любое из окон занято на `LIMIT_NEAR_PERCENT` или больше. */
function limitsNear(limits: ProviderLimits | null, now: number): boolean {
  if (limits === null) return false;
  const at = Date.parse(limits.at);
  if (!(now - at <= LIMITS_FRESH_MS)) return false;
  return [limits.fiveHour, limits.week].some((window) => window !== null && window.usedPercent >= LIMIT_NEAR_PERCENT);
}

/** Следующий срок строго после now. Пропущенные интервалы не догоняем. */
export function nextDue(when: ScheduleWhen, now: number): string {
  if ('every' in when) return new Date(now + when.every * MINUTE_MS).toISOString();

  const hours = Number(when.at.slice(0, 2));
  const minutes = Number(when.at.slice(3));
  const local = new Date(now);
  // UTC здесь только календарный счётчик дней, чтобы местный переход не пропустил дату.
  const day = new Date(0);
  day.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate());
  for (let i = 0; i <= 7; i += 1) {
    if (when.days.includes(day.getUTCDay() || 7)) {
      // Date выбирает первое вхождение при повторе и сдвигает время вперёд на длину разрыва.
      const due = new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hours, minutes);
      if (due.getDate() !== day.getUTCDate() || due.getHours() !== hours || due.getMinutes() !== minutes) {
        // При разрыве нам нужна граница перевода, а не сдвинутая на размер разрыва минута.
        const offset = due.getTimezoneOffset();
        while (new Date(due.getTime() - MINUTE_MS).getTimezoneOffset() === offset) {
          due.setTime(due.getTime() - MINUTE_MS);
        }
      }
      if (due.getTime() > now) return due.toISOString();
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  throw new RangeError('No next date for this schedule');
}

export function nextRuns(when: ScheduleWhen | null, now: number, count = 3): string[] {
  if (when === null) return [];
  const runs: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const due = nextDue(when, now);
    runs.push(due);
    now = Date.parse(due);
  }
  return runs;
}

/** Что конец запуска делает с расписанием: новый счётчик сбоев подряд и пауза (или `null`). */
export interface AfterRun {
  failures: number;
  pause: PauseReason | null;
}

/**
 * Что делает с расписанием причина сбоя. `Record` по `RunFailure` вместо `switch` с запасной веткой: код причины, добавленный в
 * `RunFailure` позже, перестанет собираться, а не молча сочтётся сбоем или пустым местом.
 * - `count` — сбой, счётчик растёт, на `SCHEDULE_FAILURES_MAX` пауза `failures`;
 * - `tool-escape` — пауза `tool-escape` (все расписания того же семейства CLI ставит на паузу планировщик, 4.3).
 */
const FAILURE_EFFECT: Record<RunFailure, 'count' | 'tool-escape'> = {
  'agent-missing': 'count',
  'agent-invalid': 'count',
  'agent-changed': 'count',
  'provider-not-ready': 'count',
  start: 'count',
  // Лимит подписки считается сбоем: без свежих данных лимитов пропуск `limit-near` молчит, и расписание каждый период запускало бы CLI,
  // который тут же отказывает. Три таких подряд — пауза с уведомлением, человек возобновляет, когда лимит вернётся.
  limit: 'count',
  timeout: 'count',
  'turn-limit': 'count',
  'tool-escape': 'tool-escape',
  'unknown-event': 'count',
  'no-result': 'count',
  other: 'count',
};

/**
 * Что конец запуска делает с расписанием. Состояния:
 * - `done`, `nothing` — счётчик в ноль;
 * - `needs_human` — пауза `needs-human`, счётчик как был;
 * - `failed` — по `FAILURE_EFFECT`; причина, которой нет в `RunFailure` (старая строка базы, `null`), считается обычным сбоем;
 * - `interrupted`, `skipped` — ничего не меняется (отмена и пропуск не вина расписания);
 * - `queued`, `running` — запуск не кончился, ничего не меняется.
 * Сумма на `SCHEDULE_FAILURES_MAX` даёт паузу `failures`; сам счётчик при этом хранит достигнутое число.
 */
export function afterRun(schedule: AgentSchedule, run: { state: RunState; reason: string | null }): AfterRun {
  const keep: AfterRun = { failures: schedule.failures, pause: null };
  const { state } = run;
  switch (state) {
    case 'done':
    case 'nothing':
      return { failures: 0, pause: null };
    case 'needs_human':
      return { failures: schedule.failures, pause: 'needs-human' };
    case 'failed': {
      const effect = Object.hasOwn(FAILURE_EFFECT, run.reason ?? '') ? FAILURE_EFFECT[run.reason as RunFailure] : 'count';
      if (effect === 'tool-escape') return { failures: schedule.failures, pause: 'tool-escape' };
      const failures = schedule.failures + 1;
      return { failures, pause: failures >= SCHEDULE_FAILURES_MAX ? 'failures' : null };
    }
    case 'interrupted':
    case 'skipped':
    case 'queued':
    case 'running':
      return keep;
    default: {
      // Новое состояние в `RunState` перестанет собираться здесь; значение мусора из базы ничего не меняет.
      const unreachable: never = state;
      void unreachable;
      return keep;
    }
  }
}
