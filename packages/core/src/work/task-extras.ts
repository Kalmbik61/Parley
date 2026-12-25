/** Команды меток, подзадач, связей и документов (доска, Х6–Х9): все — человека, с ключом, версией и событием. */
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_COLORS } from '../parley-agents/file.js';
import { sql } from './sql-statements.js';
import { addLabel, labelKey, readLabels, type TaskLabel } from './task-extras-store.js';
import { requireHuman, requireTask, runTaskCommand, type TaskChange, type TaskCommand, type TaskCommandTx, type TaskResult } from './task-commands.js';
import type { Task } from './task-model.js';
import { TaskStoreError, saveTask } from './task-store.js';

export interface TaskLabelResult { projectId: string; seq: number; labels: TaskLabel[] }

const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');

/**
 * Правка дополнений поднимает версию карточки. `edit` возвращает данные события или null, если менять нечего: тогда ни
 * версии, ни события.
 */
async function editTask(db: DatabaseSync, command: TaskCommand, { taskId, version }: TaskChange, input: object,
  edit: (tx: TaskCommandTx, task: Task) => Record<string, unknown> | null): Promise<TaskResult> {
  requireHuman(command);
  return runTaskCommand(db, command, { ...input, taskId, version }, (tx) => {
    const projectId = tx.project.id;
    const task = requireTask(db, projectId, { taskId, version });
    const data = edit(tx, task);
    if (data === null) return { projectId, seq: tx.project.seq, task };
    const next: Task = { ...task, version: task.version + 1, updatedAt: tx.at };
    saveTask(db, next);
    return { projectId, seq: tx.event({ kind: 'updated', taskId, data }), task: next };
  });
}

/** Правка самих меток проекта; карточки с ней не связаны версией, но журнал двигается, и окно перечитывает. */
async function editLabels(db: DatabaseSync, command: TaskCommand, input: object,
  edit: (tx: TaskCommandTx) => Record<string, unknown>): Promise<TaskLabelResult> {
  requireHuman(command);
  return runTaskCommand(db, command, input, (tx) => {
    const projectId = tx.project.id;
    const seq = tx.event({ kind: 'updated', data: edit(tx) });
    return { projectId, seq, labels: readLabels(db, projectId) };
  });
}

function labelName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > 64 || /[\r\n\0]/.test(trimmed)) throw invalid();
  return trimmed;
}

function labelColor(color: string): string {
  if (!(AGENT_COLORS as readonly string[]).includes(color)) throw invalid();
  return color;
}

/** Имя в проекте уникально без учёта регистра. */
function requireFreeName(db: DatabaseSync, projectId: string, name: string, labelId = ''): void {
  if (sql(db, 'SELECT 1 FROM labels WHERE project_id = ? AND name_key = ? AND id <> ?').get(projectId, labelKey(name), labelId)) {
    throw new TaskStoreError('task-conflict');
  }
}

function requireLabel(db: DatabaseSync, projectId: string, labelId: string, version: number): TaskLabel {
  const label = readLabels(db, projectId).find((item) => item.id === labelId);
  if (!label) throw new TaskStoreError('task-not-found');
  if (label.version !== version) throw new TaskStoreError('task-conflict');
  return label;
}

export async function createLabel(db: DatabaseSync, command: TaskCommand, fields: { name: string; color: string }): Promise<TaskLabelResult> {
  const name = labelName(fields.name);
  const color = labelColor(fields.color);
  return editLabels(db, command, { op: 'label-create', name, color }, (tx) => {
    requireFreeName(db, tx.project.id, name);
    return { label: addLabel(db, tx.project.id, name, color, tx.at) };
  });
}

export async function updateLabel(db: DatabaseSync, command: TaskCommand, { labelId, version }: { labelId: string; version: number },
  patch: { name?: string | undefined; color?: string | undefined }): Promise<TaskLabelResult> {
  const name = patch.name === undefined ? undefined : labelName(patch.name);
  const color = patch.color === undefined ? undefined : labelColor(patch.color);
  if (name === undefined && color === undefined) throw invalid();
  return editLabels(db, command, { op: 'label-update', labelId, version, name, color }, (tx) => {
    const before = requireLabel(db, tx.project.id, labelId, version);
    const after = { ...before, name: name ?? before.name, color: color ?? before.color, version: version + 1 };
    requireFreeName(db, tx.project.id, after.name, labelId);
    sql(db, 'UPDATE labels SET name = ?, name_key = ?, color = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(after.name, labelKey(after.name), after.color, after.version, tx.at, labelId);
    return { before: { label: before }, after: { label: after } };
  });
}

/** Метка уходит со всех карточек: у них меняется версия. */
export async function removeLabel(db: DatabaseSync, command: TaskCommand, { labelId, version }: { labelId: string; version: number }): Promise<TaskLabelResult> {
  return editLabels(db, command, { op: 'label-remove', labelId, version }, (tx) => {
    const label = requireLabel(db, tx.project.id, labelId, version);
    sql(db, 'UPDATE tasks SET version = version + 1, updated_at = ? WHERE id IN (SELECT task_id FROM task_labels WHERE label_id = ?)')
      .run(tx.at, labelId);
    sql(db, 'DELETE FROM labels WHERE id = ?').run(labelId);
    return { removed: { label } };
  });
}

/** Набор меток карточки целиком. */
export async function setTaskLabels(db: DatabaseSync, command: TaskCommand, change: TaskChange, labelIds: readonly string[]): Promise<TaskResult> {
  const wanted = [...new Set(labelIds)].sort();
  return editTask(db, command, change, { op: 'labels-set', labelIds: wanted }, (tx, task) => {
    const known = new Set(readLabels(db, tx.project.id).map((label) => label.id));
    if (wanted.some((id) => !known.has(id))) throw new TaskStoreError('task-not-found');
    const before = sql(db, 'SELECT label_id FROM task_labels WHERE task_id = ? ORDER BY label_id').all(task.id).map((row) => String(row['label_id']));
    if (before.join() === wanted.join()) return null;
    sql(db, 'DELETE FROM task_labels WHERE task_id = ?').run(task.id);
    for (const id of wanted) sql(db, 'INSERT INTO task_labels (project_id, task_id, label_id) VALUES (?, ?, ?)').run(tx.project.id, task.id, id);
    return { before: { labelIds: before }, after: { labelIds: wanted } };
  });
}
