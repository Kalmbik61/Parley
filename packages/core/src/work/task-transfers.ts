/**
 * Общее у переноса бэклога в базу и обратной выгрузки (этап 5, задачи 5.3е.2 и 5.3ж): строгое чтение файлов проекта,
 * хранение снимков в `task_transfers` и причины остановки.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { BoardMeta } from './board-meta.js';
import { sql } from './sql-statements.js';
import { SharedStateError, readSharedFile } from './store.js';
import type { SharedFileSnapshot } from './store.js';
import type { TaskRun } from './task-store.js';

export type TaskTransferProblemCode =
  /** Карточки лежат в нескольких файлах, а выбора человека нет или он не различает их. */
  | 'source-ambiguous'
  | 'source-missing' | 'source-invalid' | 'source-changed'
  | 'card-invalid' | 'date-invalid' | 'number-duplicate' | 'number-overflow'
  /** На номер ссылаются, а карточки нет и удаление ничем не подтверждено. */
  | 'card-missing'
  | 'operation-conflict' | 'owner-unknown' | 'card-busy' | 'verification-failed'
  /** Только обратная выгрузка: колонка без назначения в файле непредставима и ждёт решения человека. */
  | 'column-without-owner' | 'card-unrepresentable';

export interface TaskTransferProblem {
  code: TaskTransferProblemCode;
  number?: string;
  path?: string;
  /** Уточнение для человека: название карточки, код ошибки чтения, владелец. */
  detail?: string;
  /** Где лежит прежняя версия файла, который выгрузка заменяла. */
  saved?: string;
}

export type TransferRole = 'backlog' | 'preferences' | 'board' | 'suggestions';
export interface TransferFile { role: TransferRole; path: string; before: string | null; after: string | null }

/** Перевод остановлен: причины уходят человеку, данные прежние. */
export class Blocked extends Error {
  constructor(readonly problems: TaskTransferProblem[]) { super('Task transfer blocked'); }
}

const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Строгое чтение: пустой файл, отсутствие и ошибка — разные исходы. */
export async function readSource(file: string): Promise<SharedFileSnapshot> {
  try {
    return await readSharedFile(file);
  } catch (error) {
    if (error instanceof SharedStateError) throw new Blocked([{ code: 'source-invalid', path: file, detail: error.code }]);
    throw error;
  }
}

/** Разбирает файл проекта; ошибка прежнего парсера становится причиной остановки. */
export function strict<T>(file: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SharedStateError || error instanceof SyntaxError) {
      throw new Blocked([{ code: 'source-invalid', path: file, detail: error instanceof SharedStateError ? error.code : 'invalid-json' }]);
    }
    throw error;
  }
}

/** `board.json` без снисхождения `readBoardMeta`, которое превращает повреждённый файл в пустой. */
export function parseBoardStrict(text: string, missing: boolean): BoardMeta {
  if (missing) return { version: 1, items: {} };
  const data: unknown = JSON.parse(text);
  if (!isObject(data) || data['version'] !== 1 || !isObject(data['items'])) throw new SyntaxError('board.json');
  for (const [id, row] of Object.entries(data['items'])) {
    if (!/^b-\d{3,}$/.test(id) || !isObject(row) ||
        (['created', 'sent', 'review'] as const).some((name) => row[name] !== undefined && !isTime(row[name]))) throw new SyntaxError('board.json');
  }
  return data as unknown as BoardMeta;
}

/** Настройки проекта: неизвестное значение — порча, а не умолчание. */
export function checkPreferences(text: string, missing: boolean): void {
  if (missing) return;
  const data: unknown = JSON.parse(text);
  if (!isObject(data) || data['version'] !== 1 || !['ask', 'problems', 'everything', undefined].includes(data['backlogRule'] as string | undefined) ||
      !['state', 'todos', undefined].includes(data['backlogFile'] as string | undefined)) throw new SyntaxError('preferences.json');
}

/** Последнее назначение карточки, снятое или открытое. */
export interface LastRun { id: string; kind: TaskRun['kind']; owner: string | null; workPath: string | null; round: number; generation: number; createdAt: string; open: boolean }
export function readLastRun(db: DatabaseSync, taskId: string): LastRun | null {
  const row = sql(db, 'SELECT * FROM task_runs WHERE task_id = ? ORDER BY generation DESC LIMIT 1').get(taskId);
  const text = (value: unknown): string | null => (value === null ? null : String(value));
  return row ? { id: String(row['id']), kind: row['kind'] as TaskRun['kind'], owner: text(row['owner']), workPath: text(row['work_project_path']), round: Number(row['round']),
    generation: Number(row['generation']), createdAt: String(row['created_at']), open: row['released_at'] === null } : null;
}

export interface TaskTransfer {
  id: string; projectId: string; kind: 'import' | 'export'; state: string; generation: number; digest: string;
  /** Когда перевод вступил в силу. */
  finishedAt: string | null;
  data: unknown;
}
const transferOf = (row: Record<string, unknown> | undefined): TaskTransfer | null => (row ? {
  id: String(row['id']), projectId: String(row['project_id']), kind: row['kind'] as TaskTransfer['kind'], state: String(row['state']), generation: Number(row['generation']),
  digest: String(row['digest']), finishedAt: row['finished_at'] === null ? null : String(row['finished_at']), data: JSON.parse(String(row['data_json'])),
} : null);
export const readTransfer = (db: DatabaseSync, id: string): TaskTransfer | null => transferOf(sql(db, 'SELECT * FROM task_transfers WHERE id = ?').get(id));
/** Последний перевод проекта в этом состоянии. */
export const lastTransfer = (db: DatabaseSync, projectId: string, kind: 'import' | 'export', state: string): TaskTransfer | null =>
  transferOf(sql(db, 'SELECT * FROM task_transfers WHERE project_id = ? AND kind = ? AND state = ? ORDER BY generation DESC, rowid DESC LIMIT 1').get(projectId, kind, state));

/** Переводы, начатые и не законченные: сейчас или прежним процессом. */
export const runningTransfers = (db: DatabaseSync): TaskTransfer[] =>
  sql(db, "SELECT * FROM task_transfers WHERE state = 'running' ORDER BY rowid").all().map((row) => transferOf(row)!);

const textOf = (bytes: unknown): string | null => (bytes === null ? null : Buffer.from(bytes as Uint8Array).toString('utf8'));
export function transferFiles(db: DatabaseSync, transferId: string): Record<TransferRole, TransferFile> {
  const rows = sql(db, 'SELECT * FROM task_transfer_files WHERE transfer_id = ?').all(transferId).map((row): [string, TransferFile] => [String(row['role']), {
    role: row['role'] as TransferRole, path: String(row['path']), before: textOf(row['before_bytes']), after: textOf(row['after_bytes']),
  }]);
  return Object.fromEntries(rows) as Record<TransferRole, TransferFile>;
}

/** Сохраняет подготовленный перевод вместо прежнего неначатого. */
export function saveTransfer(db: DatabaseSync, row: { id: string; projectId: string; kind: 'import' | 'export'; state: string; generation: number; digest: string; data: unknown },
  files: readonly TransferFile[]): void {
  sql(db, 'DELETE FROM task_transfers WHERE project_id = ? AND kind = ? AND state = ?').run(row.projectId, row.kind, row.state);
  sql(db, 'INSERT INTO task_transfers (id, project_id, kind, state, generation, digest, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.projectId, row.kind, row.state, row.generation, row.digest, JSON.stringify(row.data), new Date().toISOString());
  const bytes = (text: string | null): Buffer | null => (text === null ? null : Buffer.from(text, 'utf8'));
  for (const file of files) {
    sql(db, 'INSERT INTO task_transfer_files (transfer_id, role, path, before_bytes, after_bytes) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, file.role, file.path, bytes(file.before), bytes(file.after));
  }
}

