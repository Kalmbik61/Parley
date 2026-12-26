/**
 * Изменения, которые агент внёс или предложил в Agents: агенты, расписания, провайдеры (таблица `agent_changes`).
 * Строка пишется до действия (`running`) и закрывается после него: по ней человек видит, что сделано, и отменяет.
 */
import type { DatabaseSync } from 'node:sqlite';
import { workDb } from '../work/db.js';

export const AGENT_CHANGE_PROPOSALS_MAX = 20;
export const AGENT_CHANGE_REQUEST_MAX = 300;

/** `unknown` — хост остановился посреди действия или запись сорвалась: сделано ли оно, неизвестно, само оно не повторяется. */
export type AgentChangeState = 'running' | 'unknown' | 'proposed' | 'applied' | 'undone' | 'dismissed';
export type AgentChangeObject = 'agent' | 'schedule' | 'vendor';
export type AgentChangeAction = 'create' | 'edit' | 'delete' | 'run' | 'pause' | 'resume';
/** Почему вместо действия предложение: так просил агент; просьба человека не подтверждена; два запрета, которые просьба не снимает. */
export type AgentChangeReason = 'asked' | 'not-confirmed' | 'key-address' | 'full-access';

export interface AgentChange {
  /** `chg-NN` */
  id: string;
  state: AgentChangeState;
  action: AgentChangeAction;
  object: AgentChangeObject;
  /** `null` — новой записи номер ещё не выдан. */
  objectId: string | null;
  /** Метод хоста и его параметры: ровно ими действие и выполняется. */
  method: string;
  params: Record<string, unknown>;
  /** Запись до действия; `null` — её не было. */
  before: Record<string, unknown> | null;
  /** Отпечаток записи после действия; `null` — записи нет или действие не выполнено. */
  afterSeen: string | null;
  /** Номер запуска у `run`. */
  result: Record<string, unknown> | null;
  reason: AgentChangeReason | null;
  why: string;
  /** Слова человека, по которым действие выполнено. */
  request: string | null;
  by: { projectPath: string; workId: string; sessionId: string };
  createdAt: string;
  updatedAt: string;
}

export type NewAgentChange = Pick<AgentChange, 'action' | 'object' | 'objectId' | 'method' | 'params' | 'before' | 'why' | 'by'>;

const rowId = (id: string): number => (/^chg-\d+$/.test(id) ? Number(id.slice(4)) : -1);
const json = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));
const parsed = (value: unknown): Record<string, unknown> | null => (value === null ? null : JSON.parse(value as string) as Record<string, unknown>);

function changeOf(row: Record<string, unknown>): AgentChange {
  return {
    id: `chg-${String(row['id']).padStart(2, '0')}`, state: row['state'] as AgentChangeState,
    action: row['action'] as AgentChangeAction, object: row['object'] as AgentChangeObject, objectId: row['object_id'] as string | null,
    method: row['method'] as string, params: parsed(row['params_json'])!, before: parsed(row['before_json']),
    afterSeen: row['after_seen'] as string | null, result: parsed(row['result_json']),
    reason: row['reason'] as AgentChangeReason | null, why: row['why'] as string, request: row['request'] as string | null,
    by: { projectPath: row['project_path'] as string, workId: row['work_id'] as string, sessionId: row['session_id'] as string },
    createdAt: row['created_at'] as string, updatedAt: row['updated_at'] as string,
  };
}

// shortcut: строки не чистятся — это десятки действий в день по несколько килобайт; предел нужен, если таблица станет заметной в базе.
function insert(change: NewAgentChange, state: 'running' | 'proposed', extra: { reason?: AgentChangeReason; request?: string }, db: DatabaseSync): AgentChange {
  const at = new Date().toISOString();
  return changeOf(db.prepare(`INSERT INTO agent_changes
    (state, action, object, object_id, method, params_json, before_json, reason, why, request, project_path, work_id, session_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
    state, change.action, change.object, change.objectId, change.method, JSON.stringify(change.params), json(change.before),
    extra.reason ?? null, change.why, extra.request ?? null, change.by.projectPath, change.by.workId, change.by.sessionId, at, at,
  )!);
}

/** Строка до действия. */
export const startAgentChange = (change: NewAgentChange, request: string, db = workDb()): AgentChange =>
  insert(change, 'running', { request }, db);

/** Действие выполнено. `objectId` нужен новой записи: номер ей выдал обработчик. */
export function finishAgentChange(id: string, done: { objectId: string | null; afterSeen: string | null; result: Record<string, unknown> | null }, db = workDb()): void {
  db.prepare(`UPDATE agent_changes SET state = 'applied', object_id = ?, after_seen = ?, result_json = ?, updated_at = ? WHERE id = ? AND state = 'running'`)
    .run(done.objectId, done.afterSeen, json(done.result), new Date().toISOString(), rowId(id));
}

/** Обработчик отказал, запись не изменилась: строки о несделанном нет. */
export function dropAgentChange(id: string, db = workDb()): void {
  db.prepare(`DELETE FROM agent_changes WHERE id = ? AND state = 'running'`).run(rowId(id));
}

/** Исход неизвестен. Без `id` — все действия, оборванные прошлым хостом: зовётся при его старте. */
export function loseAgentChange(id?: string, db = workDb()): void {
  db.prepare(`UPDATE agent_changes SET state = 'unknown', updated_at = ? WHERE state = 'running' AND (? IS NULL OR id = ?)`)
    .run(new Date().toISOString(), id ?? null, id === undefined ? null : rowId(id));
}

/** Предложение человеку. Такое же ждущее второй раз не создаётся; `null` — ждущих уже `AGENT_CHANGE_PROPOSALS_MAX`. */
export function proposeAgentChange(change: NewAgentChange, reason: AgentChangeReason, db = workDb()): { change: AgentChange; duplicate: boolean } | null {
  const waiting = listAgentChanges('proposed', db);
  const same = waiting.find((row) => row.action === change.action && row.object === change.object && row.objectId === change.objectId
    && JSON.stringify(row.params) === JSON.stringify(change.params));
  if (same !== undefined) return { change: same, duplicate: true };
  if (waiting.length >= AGENT_CHANGE_PROPOSALS_MAX) return null;
  return { change: insert(change, 'proposed', { reason }, db), duplicate: false };
}

/** Новые сверху. */
export const listAgentChanges = (state?: AgentChangeState, db = workDb()): AgentChange[] =>
  db.prepare('SELECT * FROM agent_changes WHERE ? IS NULL OR state = ? ORDER BY id DESC').all(state ?? null, state ?? null).map(changeOf);

export function getAgentChange(id: string, db = workDb()): AgentChange | null {
  const row = db.prepare('SELECT * FROM agent_changes WHERE id = ?').get(rowId(id));
  return row === undefined ? null : changeOf(row);
}

/** Смена состояния по решению человека; `false` — строка уже не в `from`. */
export const moveAgentChange = (id: string, from: AgentChangeState, to: AgentChangeState, db = workDb()): boolean =>
  db.prepare('UPDATE agent_changes SET state = ?, updated_at = ? WHERE id = ? AND state = ?')
    .run(to, new Date().toISOString(), rowId(id), from).changes === 1;
