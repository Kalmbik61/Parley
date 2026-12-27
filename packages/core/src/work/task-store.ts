/**
 * Хранилище задач в базе (спецификация 2026-12-25, §1–§2; этап 5, задача 5.3б). Записи синхронные, принимают базу
 * вызывающего и живут внутри его транзакции. Просмотр и регистрация проекта не меняют режим: карточки остаются в файлах,
 * пока проект не переведут явно.
 */
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { boardInboxPath } from './board.js';
import type { ProjectContextOptions } from './project-context.js';
import { sql } from './sql-statements.js';
import { SharedStateError, readTransaction, writeLocked } from './store.js';
import { ensureTaskProject, taskProjectPath } from './task-events.js';
import type { Task, TaskCloseKind, TaskColumn, TaskPriority } from './task-model.js';
import type { TaskSlot } from './task-move.js';

export type TaskStoreErrorCode = 'task-conflict' | 'task-not-found' | 'task-invalid' | 'task-forbidden' | 'task-project-files' | 'task-project-unavailable';

export class TaskStoreError extends Error {
  /**
   * `projectPath` есть у `task-project-files` (этот проект ещё хранит карточки в файлах) и у `task-project-unavailable`
   * (его папки нет). `owner` — у конфликта с занятой карточкой: кто её держит (`w-NN/s-NN`, `w-NN/r-NN`), `null` — она
   * в очереди на запуск.
   */
  constructor(readonly code: TaskStoreErrorCode, readonly projectPath?: string, readonly owner?: string | null,
    /** Номер карточки, из-за которой отказан весь набор плана. */
    readonly number?: string,
    /** Что с тех пор удалили: без него отмена прежнее не вернёт. */
    readonly gone?: 'goal' | 'cycle' | 'label') {
    super(code);
    this.name = 'TaskStoreError';
  }
}

export interface TaskProject {
  id: string;
  /** Общая папка проекта. */
  path: string;
  kind: 'project' | 'inbox';
  mode: 'files' | 'db';
  /** Поколение записи: команда со старым поколением отклоняется. */
  generation: number;
  /** Номер последнего события журнала. */
  seq: number;
}

type Row = Record<string, unknown>;
const nullable = (value: unknown): string | null => (value === null ? null : String(value));

const projectOf = (row: Row): TaskProject => ({
  id: String(row['id']), path: String(row['path']), kind: row['kind'] as TaskProject['kind'], mode: row['mode'] as TaskProject['mode'],
  generation: Number(row['generation']), seq: Number(row['journal_seq']),
});

export function readTaskProject(db: DatabaseSync, projectId: string): TaskProject {
  const row = sql(db, 'SELECT * FROM task_projects WHERE id = ?').get(projectId);
  if (!row) throw new TaskStoreError('task-not-found');
  return projectOf(row);
}

/** Проект, который уже открывали под этой папкой, без обращения к диску. */
export function knownTaskProject(db: DatabaseSync, projectPath: string): TaskProject | null {
  const row = sql(db, `SELECT p.* FROM task_project_paths known JOIN task_projects p ON p.id = known.project_id
    WHERE known.path = ?`).get(projectPath);
  return row ? projectOf(row) : null;
}

/**
 * Проект задач по папке; первое обращение регистрирует его в режиме файлов. Папка исчезла — `available: false` и прежний
 * проект, чтобы его задачи можно было прочитать.
 */
export async function openTaskProject(db: DatabaseSync, projectPath: string, options: ProjectContextOptions = {}):
  Promise<TaskProject & { available: boolean }> {
  let shared: string;
  try {
    shared = await taskProjectPath(projectPath, options);
  } catch (error) {
    const known = error instanceof SharedStateError ? knownTaskProject(db, projectPath) : null;
    if (!known) throw error;
    return { ...known, available: false };
  }
  const known = knownTaskProject(db, projectPath);
  if (known?.path === shared) return { ...known, available: true };
  const inbox = await realpath(boardInboxPath(options.env)).catch(() => null);
  return writeLocked(db, () => {
    const id = ensureTaskProject(db, shared);
    if (shared === inbox) sql(db, "UPDATE task_projects SET kind = 'inbox' WHERE id = ?").run(id);
    for (const path of new Set([projectPath, shared])) {
      sql(db, `INSERT INTO task_project_paths (path, project_id) VALUES (?, ?)
        ON CONFLICT (path) DO UPDATE SET project_id = excluded.project_id`).run(path, id);
    }
    return { ...readTaskProject(db, id), available: true };
  });
}

const taskOf = (row: Row): Task => ({
  id: String(row['id']), projectId: String(row['project_id']), number: String(row['number']),
  title: String(row['title']), description: String(row['description']), section: nullable(row['section']),
  author: nullable(row['author']), workId: nullable(row['work_id']), dueDate: nullable(row['due_date']),
  priority: row['priority'] as TaskPriority, column: row['board_column'] as TaskColumn, position: Number(row['position']),
  goalId: nullable(row['goal_id']), cycleId: nullable(row['cycle_id']), cycleEnteredAt: nullable(row['cycle_entered_at']),
  criteriaVersion: Number(row['criteria_version']), lastWorkAt: nullable(row['last_work_at']),
  closed: row['closed_at'] === null ? null : { at: String(row['closed_at']), kind: row['closed_kind'] as TaskCloseKind },
  archivedAt: nullable(row['archived_at']), version: Number(row['version']),
  createdAt: nullable(row['created_at']), updatedAt: String(row['updated_at']),
});

const toRow = (task: Task): Record<string, SQLInputValue> => ({
  id: task.id, project_id: task.projectId, number: task.number, title: task.title, description: task.description,
  section: task.section, author: task.author, work_id: task.workId, due_date: task.dueDate, priority: task.priority,
  board_column: task.column, position: task.position, goal_id: task.goalId, cycle_id: task.cycleId,
  cycle_entered_at: task.cycleEnteredAt, criteria_version: task.criteriaVersion, last_work_at: task.lastWorkAt,
  closed_at: task.closed?.at ?? null, closed_kind: task.closed?.kind ?? null, archived_at: task.archivedAt,
  version: task.version, created_at: task.createdAt, updated_at: task.updatedAt,
});

export function readTask(db: DatabaseSync, projectId: string, taskId: string): Task | null {
  const row = sql(db, 'SELECT * FROM tasks WHERE project_id = ? AND id = ?').get(projectId, taskId);
  return row ? taskOf(row) : null;
}

/** Карточка по номеру `b-NNN`. */
export function readTaskByNumber(db: DatabaseSync, projectId: string, number: string): Task | null {
  const row = sql(db, 'SELECT * FROM tasks WHERE project_id = ? AND number = ?').get(projectId, number);
  return row ? taskOf(row) : null;
}

/** Состав цикла в порядке доски: страница, предпросмотр и завершение читают его одним запросом. */
export const readCycleTasks = (db: DatabaseSync, projectId: string, cycleId: string): Task[] =>
  sql(db, 'SELECT * FROM tasks WHERE project_id = ? AND cycle_id = ? ORDER BY board_column, position, id').all(projectId, cycleId).map(taskOf);

/** Назначение карточки: пока `releasedAt` пуст, другого исполнителя у неё быть не может. */
export interface TaskRun {
  id: string;
  taskId: string;
  /**
   * `agent` — запуск, выделенный под карточку диспетчером: его останавливают вместе с ней. `flow` — карточку ведёт команда:
   * владельца-сессии у неё нет, а отдать карточку может только сам флоу. `plan` — карточку ведёт принятый план комнаты.
   * Прочие только отдают карточку.
   */
  kind: 'session' | 'room' | 'agent' | 'flow' | 'plan';
  /** Кто назначил; у `plan` — ID плана. */
  initiator: string;
  /** Папка работы исполнителя: у связанной копии она отличается от папки проекта карточки. */
  workProjectPath: string | null;
  /** `w-NN/s-NN` или `w-NN/r-NN`; null — в очереди, сессии ещё нет, или карточку ведёт флоу. */
  owner: string | null;
  round: number;
  generation: number;
  /** `waiting`, `paused`, `stopping` и `review` бывают только у флоу. */
  state: 'queued' | 'working' | 'waiting' | 'paused' | 'stopping' | 'review';
  createdAt: string;
  releasedAt: string | null;
}

const runOf = (row: Row): TaskRun => ({
  id: String(row['id']), taskId: String(row['task_id']), kind: row['kind'] as TaskRun['kind'], initiator: String(row['initiator']),
  workProjectPath: nullable(row['work_project_path']), owner: nullable(row['owner']), round: Number(row['round']),
  generation: Number(row['generation']), state: row['state'] as TaskRun['state'], createdAt: String(row['created_at']),
  releasedAt: nullable(row['released_at']),
});

export function readOpenRun(db: DatabaseSync, taskId: string): TaskRun | null {
  const row = sql(db, 'SELECT * FROM task_runs WHERE task_id = ? AND released_at IS NULL').get(taskId);
  return row ? runOf(row) : null;
}

/** Последнее назначение карточки, в том числе уже снятое. */
export function readLastRun(db: DatabaseSync, taskId: string): TaskRun | null {
  const row = sql(db, 'SELECT * FROM task_runs WHERE task_id = ? ORDER BY generation DESC LIMIT 1').get(taskId);
  return row ? runOf(row) : null;
}

export function readRun(db: DatabaseSync, runId: string): TaskRun | null {
  const row = sql(db, 'SELECT * FROM task_runs WHERE id = ?').get(runId);
  return row ? runOf(row) : null;
}

/** Открытые назначения проекта или всех проектов сразу. */
export function readOpenRuns(db: DatabaseSync, projectId?: string): (TaskRun & { projectId: string })[] {
  const rows = projectId === undefined ? sql(db, 'SELECT * FROM task_runs WHERE released_at IS NULL').all()
    : sql(db, 'SELECT * FROM task_runs WHERE released_at IS NULL AND project_id = ?').all(projectId);
  return rows.map((row) => ({ projectId: String(row['project_id']), ...runOf(row) }));
}

export interface TaskList {
  project: TaskProject;
  /** Карточки колонки идут сверху вниз. */
  tasks: Task[];
  orderVersions: Record<TaskColumn, number>;
}

/** Все задачи проекта и версии порядка на одной позиции журнала (`project.seq`). */
export function readTaskList(db: DatabaseSync, projectId: string): TaskList {
  return readTransaction(db, () => {
    const orderVersions: Record<TaskColumn, number> = { backlog: 0, 'in-progress': 0, review: 0, done: 0 };
    for (const row of sql(db, 'SELECT board_column, order_version FROM task_columns WHERE project_id = ?').all(projectId)) {
      orderVersions[row['board_column'] as TaskColumn] = Number(row['order_version']);
    }
    return {
      project: readTaskProject(db, projectId),
      tasks: sql(db, 'SELECT * FROM tasks WHERE project_id = ? ORDER BY board_column, position, id').all(projectId).map(taskOf),
      orderVersions,
    };
  });
}

/** Записывает карточку целиком: новую добавляет, прежнюю заменяет. */
export function saveTask(db: DatabaseSync, task: Task): void {
  const row = toRow(task);
  const names = Object.keys(row);
  sql(db, `INSERT INTO tasks (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
    ON CONFLICT (id) DO UPDATE SET ${names.slice(1).map((name) => `${name} = excluded.${name}`).join(', ')}`).run(...Object.values(row));
}

/** Убирает карточку; её номер остаётся занятым, а история — в журнале. */
export function deleteTask(db: DatabaseSync, task: Task): void {
  sql(db, 'DELETE FROM tasks WHERE project_id = ? AND id = ?').run(task.projectId, task.id);
}

/** Следующий свободный `b-NNN` и постоянный ID задачи. Счётчик не ниже любого прежнего номера: это обязан обеспечить перенос. */
export function allocateTaskNumber(db: DatabaseSync, projectId: string, id: string = randomUUID()): { id: string; number: string } {
  const seq = Number(sql(db, 'UPDATE task_projects SET task_seq = task_seq + 1 WHERE id = ? RETURNING task_seq').get(projectId)!['task_seq']);
  const task = { id, number: `b-${String(seq).padStart(3, '0')}` };
  sql(db, 'INSERT INTO task_numbers (project_id, number, task_id) VALUES (?, ?, ?)').run(projectId, task.number, task.id);
  return task;
}

export function columnSlots(db: DatabaseSync, projectId: string, column: TaskColumn): TaskSlot[] {
  return sql(db, 'SELECT id, position FROM tasks WHERE project_id = ? AND board_column = ? ORDER BY position, id')
    .all(projectId, column).map((row) => ({ id: String(row['id']), position: Number(row['position']) }));
}

export function columnOrderVersion(db: DatabaseSync, projectId: string, column: TaskColumn): number {
  return Number(sql(db, 'SELECT order_version FROM task_columns WHERE project_id = ? AND board_column = ?').get(projectId, column)?.['order_version'] ?? 0);
}

/** Состав или порядок колонки изменился. */
export function bumpColumnOrder(db: DatabaseSync, projectId: string, column: TaskColumn): void {
  sql(db, `INSERT INTO task_columns (project_id, board_column, order_version) VALUES (?, ?, 1)
    ON CONFLICT (project_id, board_column) DO UPDATE SET order_version = order_version + 1`).run(projectId, column);
}
