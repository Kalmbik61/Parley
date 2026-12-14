/**
 * Хранилище расписаний автономных запусков (план агентов, задача 4.1): одна строка `agent_schedules` на расписание. Тонкий
 * слой над SQLite без таймеров и правил; правила — в `schedule-rules.ts`, обход по срокам — планировщик (задача 4.3).
 * Строки запусков (`agent_runs`) хранилище не трогает никогда: суточный расход считается по ним, и удаление расписания
 * не должно его обнулять.
 *
 * Строка с неизвестным `state` или `pause_reason` (не из `SCHEDULE_STATES` и `PAUSE_REASONS`: запись новой версии, порча
 * базы) хост не роняет: расписание читается как `paused`, а неизвестная причина паузы — как `null`. Такое расписание не
 * запустится, пока человек не возобновит его («Resume» перепишет оба поля).
 * Так же читается строка с числами, с которыми правила не справятся: `every_minutes` не целое в пределах
 * `SCHEDULE_EVERY_MIN…SCHEDULE_EVERY_MAX` (0 и 1 гнали бы запуск каждый тик, дробное и нечисловое роняли бы `nextDue` на каждом тике) или
 * `max_minutes` не целое в `1…RUN_MINUTES_MAX` (`submit` бросал бы раз в период без слова человеку). Сами значения отдаются как записаны:
 * окно их показывает, а починить строку может только правка, которая их проверяет.
 */

import { ensureAgentScheduleSchema } from '@parley/core';
import { scheduleWhenSchema, type ScheduleExpiryDays, type ScheduleKind, type ScheduleWhen } from '@parley/protocol';
import type { DatabaseSync } from 'node:sqlite';
import { RUN_MINUTES_MAX } from './runs.js';
import { PAUSE_REASONS, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_STATES, type AgentSchedule, type PauseReason, type ScheduleState } from './schedule-rules.js';

type SchedulePatch = Partial<Omit<AgentSchedule, 'sessionAccess'>> & { sessionAccess?: 'full' | null };

export interface ScheduleStore {
  /** Все расписания по порядку создания. */
  list(): AgentSchedule[];
  get(id: string): AgentSchedule | null;
  /** Статус работы по составному ключу проекта и работы, не только по её номеру. */
  workStatus(projectPath: string, workId: string): string | null;
  /** Бросает, если расписание с таким `id` уже есть. */
  insert(schedule: AgentSchedule): void;
  /** Меняет только названные поля (кроме `id`); `sessionAccess: null` сбрасывает согласие. `updatedAt` по умолчанию берётся из часов хранилища. */
  update(id: string, patch: SchedulePatch): void;
  /** Удаляет только строку расписания; запуски остаются. */
  delete(id: string): void;
}

interface Raw {
  id: string;
  agent: string;
  agent_hash: string;
  project_path: string;
  task: string;
  provider: string;
  model: string | null;
  every_minutes: number;
  when_json: string | null;
  name: string | null;
  kind: ScheduleKind;
  column_key: string | null;
  work_id: string | null;
  expires_days: ScheduleExpiryDays;
  start_without_me: number;
  session_access: string | null;
  max_minutes: number;
  state: string;
  pause_reason: string | null;
  next_due_at: string;
  expires_at: string;
  failures: number;
  created_at: string;
  updated_at: string;
}

/** Поле расписания → колонка. `id` сюда не входит: `update` его не меняет. */
const COLUMNS = {
  agent: 'agent',
  agentHash: 'agent_hash',
  projectPath: 'project_path',
  task: 'task',
  provider: 'provider',
  model: 'model',
  everyMinutes: 'every_minutes',
  when: 'when_json',
  name: 'name',
  kind: 'kind',
  columnKey: 'column_key',
  workId: 'work_id',
  expiresDays: 'expires_days',
  startWithoutMe: 'start_without_me',
  sessionAccess: 'session_access',
  maxMinutes: 'max_minutes',
  state: 'state',
  pauseReason: 'pause_reason',
  nextDueAt: 'next_due_at',
  expiresAt: 'expires_at',
  failures: 'failures',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const satisfies Record<Exclude<keyof AgentSchedule, 'id'>, string>;

const isState = (value: string): value is ScheduleState => (SCHEDULE_STATES as readonly string[]).includes(value);
const isPauseReason = (value: string): value is PauseReason => (PAUSE_REASONS as readonly string[]).includes(value);

const isWithin = (value: unknown, min: number, max: number): boolean => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** Числа расписания, с которыми правила справятся; строка с другими читается как `paused` (см. шапку), а возобновление такой строки отказывает. */
export const hasUsableNumbers = (kind: ScheduleKind, everyMinutes: unknown, maxMinutes: unknown): boolean =>
  (kind === 'column' ? everyMinutes === 0 : isWithin(everyMinutes, SCHEDULE_EVERY_MIN, SCHEDULE_EVERY_MAX))
  && isWithin(maxMinutes, 1, RUN_MINUTES_MAX);

function whenFromRaw(row: Raw): ScheduleWhen | null {
  if (row.kind === 'column') return null;
  if (row.when_json === null) return { every: row.every_minutes };
  try {
    const parsed = scheduleWhenSchema.safeParse(JSON.parse(row.when_json));
    if (!parsed.success || ('every' in parsed.data && parsed.data.every !== row.every_minutes)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function fromRaw(row: Raw): AgentSchedule {
  const knownState = isState(row.state);
  const knownReason = row.pause_reason === null || isPauseReason(row.pause_reason);
  const when = whenFromRaw(row);
  const usableNumbers = hasUsableNumbers(row.kind, row.every_minutes, row.max_minutes);
  const usableTiming = row.kind === 'column' || (row.kind === 'timer' && when !== null);
  return {
    id: row.id,
    agent: row.agent,
    agentHash: row.agent_hash,
    projectPath: row.project_path,
    task: row.task,
    provider: row.provider,
    model: row.model,
    everyMinutes: row.every_minutes,
    when,
    name: row.name,
    kind: row.kind,
    columnKey: row.column_key,
    workId: row.work_id,
    expiresDays: row.expires_days,
    startWithoutMe: row.start_without_me === 1,
    ...(row.kind === 'timer' && row.session_access === 'full' ? { sessionAccess: 'full' } : {}),
    maxMinutes: row.max_minutes,
    // неизвестное значение или числа, негодные правилам, — расписание на паузе, а не падение хоста
    state: knownState && knownReason && usableNumbers && usableTiming ? (row.state as ScheduleState) : 'paused',
    pauseReason: row.pause_reason !== null && isPauseReason(row.pause_reason) ? row.pause_reason : null,
    nextDueAt: row.next_due_at,
    expiresAt: row.expires_at,
    failures: row.failures,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createScheduleStore(db: DatabaseSync, now: () => number = Date.now): ScheduleStore {
  // база с уже поднятым `user_version`, но без столбцов (шаг пропущен другой веткой): досоздаём
  ensureAgentScheduleSchema(db);
  const get = (id: string): AgentSchedule | null => {
    const row = db.prepare('SELECT * FROM agent_schedules WHERE id = ?').get(id) as unknown as Raw | undefined;
    return row === undefined ? null : fromRaw(row);
  };
  return {
    list() {
      const rows = db.prepare('SELECT * FROM agent_schedules ORDER BY created_at, rowid').all() as unknown as Raw[];
      return rows.map(fromRaw);
    },
    get,
    workStatus(projectPath, workId) {
      const row = db.prepare('SELECT status FROM works WHERE project_path = ? AND id = ?').get(projectPath, workId);
      return typeof row?.['status'] === 'string' ? row['status'] : null;
    },
    insert(schedule) {
      db.prepare(
        `INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, model, every_minutes, max_minutes, state, pause_reason, next_due_at, expires_at, failures, created_at, updated_at, when_json, name, kind, column_key, work_id, expires_days, start_without_me, session_access) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        schedule.id,
        schedule.agent,
        schedule.agentHash,
        schedule.projectPath,
        schedule.task,
        schedule.provider,
        schedule.model,
        schedule.everyMinutes,
        schedule.maxMinutes,
        schedule.state,
        schedule.pauseReason,
        schedule.nextDueAt,
        schedule.expiresAt,
        schedule.failures,
        schedule.createdAt,
        schedule.updatedAt,
        schedule.when === null ? null : JSON.stringify(schedule.when),
        schedule.name,
        schedule.kind,
        schedule.columnKey,
        schedule.workId,
        schedule.expiresDays,
        Number(schedule.startWithoutMe),
        schedule.sessionAccess ?? null,
      );
    },
    update(id, patch) {
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      for (const field of Object.keys(COLUMNS) as Array<keyof typeof COLUMNS>) {
        const value = patch[field];
        if (value === undefined || field === 'updatedAt') continue;
        sets.push(`${COLUMNS[field]} = ?`);
        values.push(typeof value === 'object' && value !== null ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value);
      }
      sets.push('updated_at = ?');
      values.push(patch.updatedAt ?? new Date(now()).toISOString());
      db.prepare(`UPDATE agent_schedules SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    },
    delete(id) {
      db.prepare('DELETE FROM agent_schedules WHERE id = ?').run(id);
    },
  };
}
