/**
 * Метки, подзадачи, связи и документы карточки (спецификация 2026-12-25, §2.1; доска, Х6–Х9): чтение и переезд в другой
 * проект. Записи синхронные и живут внутри транзакции вызывающего.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import type { TaskCommandTx } from './task-commands.js';
import type { Task, TaskColumn } from './task-model.js';

export interface TaskLabel { id: string; name: string; color: string; version: number }
export interface TaskItem { id: string; text: string; done: boolean }
/** Связь глазами одной из карточек: `blocks` — эта держит ту, `blocked-by` — та держит эту. */
export type TaskLinkKind = 'blocks' | 'blocked-by' | 'related';
export interface TaskLink { taskId: string; number: string; title: string; column: TaskColumn; kind: TaskLinkKind }
/** Что о карточке надо знать доске помимо неё самой. `blockedBy` — номера ещё не закрытых блокирующих. */
export interface TaskCardExtras { labelIds: string[]; items: { done: number; total: number }; blockedBy: string[] }
/** Что показывает открытая карточка сверх того. */
/** `project` — файл проекта, путь внутри него; `attachment` — копия в доме Parley, путь полный. */
export type TaskDocumentKind = 'project' | 'attachment';
export interface TaskDocument { id: string; kind: TaskDocumentKind; path: string; label: string | null }
export interface TaskDetails { items: TaskItem[]; links: TaskLink[]; documents: TaskDocument[] }

export const labelKey = (name: string): string => name.trim().normalize('NFC').toLowerCase();

export const readLabels = (db: DatabaseSync, projectId: string): TaskLabel[] =>
  sql(db, 'SELECT id, name, color, version FROM labels WHERE project_id = ? ORDER BY name_key').all(projectId)
    .map((row) => ({ id: String(row['id']), name: String(row['name']), color: String(row['color']), version: Number(row['version']) }));

/** Дополнения всех карточек проекта; карточки без них в ответе нет. */
export function readTaskExtras(db: DatabaseSync, projectId: string): Map<string, TaskCardExtras> {
  const extras = new Map<string, TaskCardExtras>();
  const of = (taskId: string): TaskCardExtras => extras.get(taskId) ?? extras.set(taskId, noExtras()).get(taskId)!;
  for (const row of sql(db, `SELECT t.task_id, t.label_id FROM task_labels t JOIN labels l ON l.id = t.label_id
    WHERE t.project_id = ? ORDER BY l.name_key`).all(projectId)) of(String(row['task_id'])).labelIds.push(String(row['label_id']));
  for (const row of sql(db, 'SELECT task_id, SUM(done) AS done, COUNT(*) AS total FROM task_items WHERE project_id = ? GROUP BY task_id')
    .all(projectId)) of(String(row['task_id'])).items = { done: Number(row['done']), total: Number(row['total']) };
  for (const row of sql(db, `SELECT l.to_task_id AS task_id, b.number FROM task_links l JOIN tasks b ON b.id = l.from_task_id
    WHERE l.project_id = ? AND l.kind = 'blocks' AND b.board_column <> 'done' ORDER BY b.number`).all(projectId)) {
    of(String(row['task_id'])).blockedBy.push(String(row['number']));
  }
  return extras;
}

export const readTaskLabelIds = (db: DatabaseSync, taskId: string): string[] =>
  sql(db, 'SELECT label_id FROM task_labels WHERE task_id = ? ORDER BY label_id').all(taskId).map((row) => String(row['label_id']));

export function writeTaskLabelIds(db: DatabaseSync, projectId: string, taskId: string, labelIds: readonly string[]): void {
  sql(db, 'DELETE FROM task_labels WHERE task_id = ?').run(taskId);
  for (const id of labelIds) sql(db, 'INSERT INTO task_labels (project_id, task_id, label_id) VALUES (?, ?, ?)').run(projectId, taskId, id);
}

export const noExtras = (): TaskCardExtras => ({ labelIds: [], items: { done: 0, total: 0 }, blockedBy: [] });

export function readLinks(db: DatabaseSync, taskId: string): TaskLink[] {
  return sql(db, `SELECT t.id, t.number, t.title, t.board_column, l.kind, l.from_task_id = ? AS outgoing
    FROM task_links l JOIN tasks t ON t.id = CASE WHEN l.from_task_id = ? THEN l.to_task_id ELSE l.from_task_id END
    WHERE l.from_task_id = ? OR l.to_task_id = ? ORDER BY t.number, l.kind, outgoing`).all(taskId, taskId, taskId, taskId)
    .map((row) => ({
      taskId: String(row['id']), number: String(row['number']), title: String(row['title']), column: row['board_column'] as TaskColumn,
      kind: row['kind'] === 'related' ? 'related' : row['outgoing'] === 1 ? 'blocks' : 'blocked-by',
    }));
}

/** Связь соседней карточки изменилась не её правкой: версия и событие всё равно двигаются. */
export function touchTask(db: DatabaseSync, tx: TaskCommandTx, taskId: string, data: Record<string, unknown>): void {
  sql(db, 'UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?').run(tx.at, taskId);
  tx.event({ kind: 'updated', taskId, data });
}

/** Подзадачи карточки сверху вниз. */
export const readItems = (db: DatabaseSync, taskId: string): TaskItem[] =>
  sql(db, 'SELECT id, text, done FROM task_items WHERE task_id = ? ORDER BY position, id').all(taskId)
    .map((row) => ({ id: String(row['id']), text: String(row['text']), done: row['done'] === 1 }));

/** Чей список документов: задачи или цели. */
export type DocumentOwner = 'task_id' | 'goal_id';

/** Документы задачи или цели в порядке человека. Есть ли ещё сам файл, проверяет хост. */
export const readDocuments = (db: DatabaseSync, ownerId: string, owner: DocumentOwner = 'task_id'): TaskDocument[] =>
  sql(db, `SELECT id, kind, path, label FROM document_links WHERE ${owner} = ? ORDER BY position, id`).all(ownerId)
    .map((row) => ({ id: String(row['id']), kind: row['kind'] as TaskDocumentKind, path: String(row['path']), label: row['label'] === null ? null : String(row['label']) }));

export const readTaskDetails = (db: DatabaseSync, taskId: string): TaskDetails =>
  ({ items: readItems(db, taskId), links: readLinks(db, taskId), documents: readDocuments(db, taskId) });

export function addLabel(db: DatabaseSync, projectId: string, name: string, color: string, at: string): TaskLabel {
  const label = { id: randomUUID(), name, color, version: 1 };
  sql(db, 'INSERT INTO labels (id, project_id, name, name_key, color, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
    .run(label.id, projectId, name, labelKey(name), color, at, at);
  return label;
}

/**
 * Карточка переезжает в другой проект под новым ID: вызывается, пока прежняя ещё на месте. Метки идут по имени и
 * создаются там, где их нет, пункты и вложения едут. Связи и файлы прежнего проекта снимаются: возвращает, что снято.
 */
export function moveTaskExtras(db: DatabaseSync, tx: TaskCommandTx, source: Task, target: Task): { links: TaskLink[]; documents: string[] } {
  const labels = sql(db, `SELECT l.name, l.name_key, l.color FROM task_labels t JOIN labels l ON l.id = t.label_id WHERE t.task_id = ?`)
    .all(source.id);
  for (const label of labels) {
    const found = sql(db, 'SELECT id FROM labels WHERE project_id = ? AND name_key = ?').get(target.projectId, String(label['name_key']));
    const labelId = found ? String(found['id']) : addLabel(db, target.projectId, String(label['name']), String(label['color']), tx.at).id;
    sql(db, 'INSERT INTO task_labels (project_id, task_id, label_id) VALUES (?, ?, ?)').run(target.projectId, target.id, labelId);
  }
  sql(db, 'UPDATE task_items SET project_id = ?, task_id = ? WHERE task_id = ?').run(target.projectId, target.id, source.id);
  const links = readLinks(db, source.id);
  for (const taskId of new Set(links.map((link) => link.taskId))) touchTask(db, tx, taskId, { removed: { linkTo: source.number } });
  const documents = readDocuments(db, source.id).filter((document) => document.kind === 'project').map((document) => document.path);
  sql(db, "UPDATE document_links SET project_id = ?, task_id = ? WHERE task_id = ? AND kind = 'attachment'").run(target.projectId, target.id, source.id);
  return { links, documents };
}
