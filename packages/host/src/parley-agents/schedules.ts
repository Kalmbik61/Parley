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

import type { DatabaseSync } from 'node:sqlite';
import { RUN_MINUTES_MAX } from './runs.js';
import { PAUSE_REASONS, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_STATES, type AgentSchedule, type PauseReason, type ScheduleState } from './schedule-rules.js';

export interface ScheduleStore {
  /** Все расписания по порядку создания. */
  list(): AgentSchedule[];
  get(id: string): AgentSchedule | null;
  /** Бросает, если расписание с таким `id` уже есть. */
  insert(schedule: AgentSchedule): void;
  /** Меняет только названные поля (кроме `id`); `updatedAt` без явного значения ставится по часам хранилища. Расписания нет — ничего не делает. */
  update(id: string, patch: Partial<AgentSchedule>): void;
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
export const hasUsableNumbers = (everyMinutes: unknown, maxMinutes: unknown): boolean =>
  isWithin(everyMinutes, SCHEDULE_EVERY_MIN, SCHEDULE_EVERY_MAX) && isWithin(maxMinutes, 1, RUN_MINUTES_MAX);

function fromRaw(row: Raw): AgentSchedule {
  const knownState = isState(row.state);
  const knownReason = row.pause_reason === null || isPauseReason(row.pause_reason);
  const usableNumbers = hasUsableNumbers(row.every_minutes, row.max_minutes);
  return {
    id: row.id,
    agent: row.agent,
    agentHash: row.agent_hash,
    projectPath: row.project_path,
    task: row.task,
    provider: row.provider,
    model: row.model,
    everyMinutes: row.every_minutes,
    maxMinutes: row.max_minutes,
    // неизвестное значение или числа, негодные правилам, — расписание на паузе, а не падение хоста
    state: knownState && knownReason && usableNumbers ? (row.state as ScheduleState) : 'paused',
    pauseReason: row.pause_reason !== null && isPauseReason(row.pause_reason) ? row.pause_reason : null,
    nextDueAt: row.next_due_at,
    expiresAt: row.expires_at,
    failures: row.failures,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createScheduleStore(db: DatabaseSync, now: () => number = Date.now): ScheduleStore {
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
    insert(schedule) {
      db.prepare(
        `INSERT INTO agent_schedules (id, agent, agent_hash, project_path, task, provider, model, every_minutes, max_minutes, state, pause_reason, next_due_at, expires_at, failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    },
    update(id, patch) {
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      for (const [field, column] of Object.entries(COLUMNS)) {
        const value = (patch as Record<string, string | number | null | undefined>)[field];
        if (value === undefined || field === 'updatedAt') continue;
        sets.push(`${column} = ?`);
        values.push(value);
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
