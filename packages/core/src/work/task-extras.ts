/** Команды меток, подзадач, связей и документов (доска, Х6–Х9): все — человека, с ключом, версией и событием. */
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { taskFilesDir } from './task-attachments.js';
import { AGENT_COLORS } from '../parley-agents/file.js';
import { sql } from './sql-statements.js';
import { addLabel, labelKey, readDocuments, readItems, readLabels, readLinks, readTaskLabelIds, touchTask, writeTaskLabelIds, type DocumentOwner, type TaskDocumentKind, type TaskItem, type TaskLabel, type TaskLinkKind } from './task-extras-store.js';
import { requireHuman, requireTask, runTaskCommand, type TaskChange, type TaskCommand, type TaskCommandTx, type TaskResult } from './task-commands.js';
import type { Task } from './task-model.js';
import { TaskStoreError, readTask, saveTask } from './task-store.js';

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
    const before = readTaskLabelIds(db, task.id);
    if (before.join() === wanted.join()) return null;
    writeTaskLabelIds(db, tx.project.id, task.id, wanted);
    return { before: { labelIds: before }, after: { labelIds: wanted } };
  });
}

/** Подзадач на карточке не больше этого: список читается целиком. */
const ITEMS_MAX = 200;

function itemText(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) throw invalid();
  return trimmed;
}

function requireItem(items: readonly TaskItem[], itemId: string): TaskItem {
  const item = items.find((other) => other.id === itemId);
  if (!item) throw new TaskStoreError('task-not-found');
  return item;
}

export async function addTaskItem(db: DatabaseSync, command: TaskCommand, change: TaskChange, text: string): Promise<TaskResult> {
  const value = itemText(text);
  return editTask(db, command, change, { op: 'item-add', text: value }, (tx, task) => {
    if (readItems(db, task.id).length >= ITEMS_MAX) throw invalid();
    const id = randomUUID();
    sql(db, `INSERT INTO task_items (id, project_id, task_id, text, position, created_at, updated_at)
      SELECT ?, ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ? FROM task_items WHERE task_id = ?`)
      .run(id, tx.project.id, task.id, value, tx.at, tx.at, task.id);
    return { after: { item: { id, text: value, done: false } } };
  });
}

/** Текст или отметка выполнения. */
export async function updateTaskItem(db: DatabaseSync, command: TaskCommand, change: TaskChange, itemId: string,
  patch: { text?: string | undefined; done?: boolean | undefined }): Promise<TaskResult> {
  const text = patch.text === undefined ? undefined : itemText(patch.text);
  if (text === undefined && patch.done === undefined) throw invalid();
  return editTask(db, command, change, { op: 'item-update', itemId, text, done: patch.done }, (tx, task) => {
    const before = requireItem(readItems(db, task.id), itemId);
    const after = { ...before, text: text ?? before.text, done: patch.done ?? before.done };
    if (after.text === before.text && after.done === before.done) return null;
    sql(db, 'UPDATE task_items SET text = ?, done = ?, updated_at = ? WHERE id = ?').run(after.text, after.done ? 1 : 0, tx.at, itemId);
    return { before: { item: before }, after: { item: after } };
  });
}

/** Ставит пункт сразу после `afterItemId`; null — в начало. */
export async function moveTaskItem(db: DatabaseSync, command: TaskCommand, change: TaskChange, itemId: string, afterItemId: string | null): Promise<TaskResult> {
  if (itemId === afterItemId) throw invalid();
  return editTask(db, command, change, { op: 'item-move', itemId, afterItemId }, (tx, task) => {
    const items = readItems(db, task.id);
    requireItem(items, itemId);
    if (afterItemId !== null) requireItem(items, afterItemId);
    const before = items.map((item) => item.id);
    const after = before.filter((id) => id !== itemId);
    after.splice(afterItemId === null ? 0 : after.indexOf(afterItemId) + 1, 0, itemId);
    if (before.join() === after.join()) return null;
    for (const [index, id] of after.entries()) sql(db, 'UPDATE task_items SET position = ? WHERE id = ?').run(index + 1, id);
    return { before: { itemIds: before }, after: { itemIds: after } };
  });
}

export async function removeTaskItem(db: DatabaseSync, command: TaskCommand, change: TaskChange, itemId: string): Promise<TaskResult> {
  return editTask(db, command, change, { op: 'item-remove', itemId }, (_tx, task) => {
    const item = requireItem(readItems(db, task.id), itemId);
    sql(db, 'DELETE FROM task_items WHERE id = ?').run(itemId);
    return { removed: { item } };
  });
}

const MIRRORED: Record<TaskLinkKind, TaskLinkKind> = { blocks: 'blocked-by', 'blocked-by': 'blocks', related: 'related' };

/** Строка связи: у `blocks` направление значит, у `related` пара упорядочена, чтобы не задвоиться. */
function linkRow(taskId: string, otherId: string, kind: TaskLinkKind): [string, string, 'blocks' | 'related'] {
  if (kind === 'blocks') return [taskId, otherId, 'blocks'];
  if (kind === 'blocked-by') return [otherId, taskId, 'blocks'];
  return taskId < otherId ? [taskId, otherId, 'related'] : [otherId, taskId, 'related'];
}

/** Связь видна с обеих сторон, поэтому меняются обе карточки; версия сверяется у той, что правит человек. */
async function editLink(db: DatabaseSync, command: TaskCommand, change: TaskChange, otherTaskId: string, kind: TaskLinkKind, add: boolean): Promise<TaskResult> {
  if (change.taskId === otherTaskId) throw invalid();
  return editTask(db, command, change, { op: add ? 'link-add' : 'link-remove', otherTaskId, kind }, (tx, task) => {
    const other = readTask(db, tx.project.id, otherTaskId);
    if (!other) throw new TaskStoreError('task-not-found');
    const exists = readLinks(db, task.id).some((link) => link.taskId === other.id && link.kind === kind);
    if (add === exists) return null;
    const row = linkRow(task.id, other.id, kind);
    if (add) sql(db, 'INSERT INTO task_links (project_id, from_task_id, to_task_id, kind, created_at) VALUES (?, ?, ?, ?, ?)').run(tx.project.id, ...row, tx.at);
    else sql(db, 'DELETE FROM task_links WHERE from_task_id = ? AND to_task_id = ? AND kind = ?').run(...row);
    const key = add ? 'after' : 'removed';
    touchTask(db, tx, other.id, { [key]: { link: { number: task.number, kind: MIRRORED[kind] } } });
    return { [key]: { link: { number: other.number, kind } } };
  });
}

export const addTaskLink = (db: DatabaseSync, command: TaskCommand, change: TaskChange, otherTaskId: string, kind: TaskLinkKind): Promise<TaskResult> =>
  editLink(db, command, change, otherTaskId, kind, true);
export const removeTaskLink = (db: DatabaseSync, command: TaskCommand, change: TaskChange, otherTaskId: string, kind: TaskLinkKind): Promise<TaskResult> =>
  editLink(db, command, change, otherTaskId, kind, false);

const DOCUMENTS_MAX = 100;

/** Настоящий путь существующего файла внутри `root` относительно него; ссылка наружу не проходит. */
function fileInside(root: string, file: string): string {
  let relative: string;
  try {
    const real = realpathSync(file);
    if (!statSync(real).isFile()) throw invalid();
    relative = path.relative(realpathSync(root), real);
  } catch {
    throw invalid();
  }
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid();
  return relative;
}

/** Владелец списка документов и его проект. */
export interface DocumentList { column: DocumentOwner; id: string; projectId: string }

export const documentName = (label: string | undefined): string | null => {
  const name = label?.trim() || null;
  if (name !== null && (name.length > 256 || /[\r\n\0]/.test(name))) throw invalid();
  return name;
};

/**
 * Проверка пути одна на всех: настоящий файл внутри `root`. У `project` хранится путь внутри него, у копии — полный.
 * `extension` сверяется с настоящим путём после ссылок: ссылка `.md` на другой файл не проходит.
 */
function storedDocument(root: string, kind: TaskDocumentKind, source: string, extension = ''): string {
  if (!path.isAbsolute(source)) throw invalid();
  const relative = fileInside(root, source);
  if (!relative.toLowerCase().endsWith(extension)) throw invalid();
  return kind === 'project' ? relative.split(path.sep).join('/') : path.join(root, relative);
}

/** Добавляет в конец списка; уже привязанный файл — `null`. */
export function insertDocument(db: DatabaseSync, list: DocumentList, root: string,
  { kind, source, label, extension }: { kind: TaskDocumentKind; source: string; label: string | null; extension?: string }, at: string): Record<string, unknown> | null {
  const stored = storedDocument(root, kind, source, extension);
  const documents = readDocuments(db, list.id, list.column);
  if (documents.some((document) => document.kind === kind && document.path === stored)) return null;
  if (documents.length >= DOCUMENTS_MAX) throw invalid();
  const id = randomUUID();
  sql(db, `INSERT INTO document_links (id, project_id, ${list.column}, position, label, kind, path, created_at)
    SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ? FROM document_links WHERE ${list.column} = ?`)
    .run(id, list.projectId, list.id, label, kind, stored, at, list.id);
  return { after: { document: { id, kind, path: stored, label } } };
}

/** «Указать файл»: путь меняется, место в списке и подпись остаются. */
export function relinkDocument(db: DatabaseSync, list: DocumentList, root: string, documentId: string, source: string, extension?: string): Record<string, unknown> | null {
  const document = readDocuments(db, list.id, list.column).find((item) => item.id === documentId);
  if (!document) throw new TaskStoreError('task-not-found');
  const stored = storedDocument(root, document.kind, source, extension);
  if (stored === document.path) return null;
  if (readDocuments(db, list.id, list.column).some((item) => item.kind === document.kind && item.path === stored)) throw new TaskStoreError('task-conflict');
  sql(db, 'UPDATE document_links SET path = ? WHERE id = ?').run(stored, documentId);
  return { before: { document }, after: { document: { ...document, path: stored } } };
}

/** Ставит документ сразу после `afterDocumentId`; null — в начало. */
export function reorderDocument(db: DatabaseSync, list: DocumentList, documentId: string, afterDocumentId: string | null): Record<string, unknown> | null {
  if (documentId === afterDocumentId) throw invalid();
  const before = readDocuments(db, list.id, list.column).map((document) => document.id);
  if (![documentId, ...(afterDocumentId === null ? [] : [afterDocumentId])].every((id) => before.includes(id))) throw new TaskStoreError('task-not-found');
  const after = before.filter((id) => id !== documentId);
  after.splice(afterDocumentId === null ? 0 : after.indexOf(afterDocumentId) + 1, 0, documentId);
  if (before.join() === after.join()) return null;
  for (const [index, id] of after.entries()) sql(db, 'UPDATE document_links SET position = ? WHERE id = ?').run(index + 1, id);
  return { before: { documentIds: before }, after: { documentIds: after } };
}

/** Снимает ссылку; сам файл остаётся. */
export function dropDocument(db: DatabaseSync, list: DocumentList, documentId: string): Record<string, unknown> {
  const document = readDocuments(db, list.id, list.column).find((item) => item.id === documentId);
  if (!document) throw new TaskStoreError('task-not-found');
  sql(db, 'DELETE FROM document_links WHERE id = ?').run(documentId);
  return { removed: { document } };
}

const taskList = (task: { id: string }, projectId: string): DocumentList => ({ column: 'task_id', id: task.id, projectId });

/**
 * `source` — полный путь. У `project` файл вне проекта отклоняется. У `attachment` это уже готовая копия в папке задачи:
 * её кладёт хост.
 */
export async function addTaskDocument(db: DatabaseSync, command: TaskCommand, change: TaskChange,
  { kind, source, label }: { kind: TaskDocumentKind; source: string; label?: string | undefined }): Promise<TaskResult> {
  const name = documentName(label);
  if (!path.isAbsolute(source)) throw invalid();
  return editTask(db, command, change, { op: 'document-add', kind, source, label: name }, (tx, task) =>
    insertDocument(db, taskList(task, tx.project.id), kind === 'project' ? tx.project.path : taskFilesDir(task.id), { kind, source, label: name }, tx.at));
}

export async function moveTaskDocument(db: DatabaseSync, command: TaskCommand, change: TaskChange, documentId: string, afterDocumentId: string | null): Promise<TaskResult> {
  if (documentId === afterDocumentId) throw invalid();
  return editTask(db, command, change, { op: 'document-move', documentId, afterDocumentId }, (tx, task) =>
    reorderDocument(db, taskList(task, tx.project.id), documentId, afterDocumentId));
}

export async function removeTaskDocument(db: DatabaseSync, command: TaskCommand, change: TaskChange, documentId: string): Promise<TaskResult> {
  return editTask(db, command, change, { op: 'document-remove', documentId }, (tx, task) => dropDocument(db, taskList(task, tx.project.id), documentId));
}
