/**
 * Метки, подзадачи, связи и документы карточки (спецификация 2026-12-25, §2.1; доска, Х6–Х9): чтение и переезд в другой
 * проект. Записи синхронные и живут внутри транзакции вызывающего.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import type { Task } from './task-model.js';

export interface TaskLabel { id: string; name: string; color: string; version: number }
export interface TaskItem { id: string; text: string; done: boolean }
/** Что о карточке надо знать доске помимо неё самой. */
export interface TaskCardExtras { labelIds: string[]; items: { done: number; total: number } }
/** Что показывает открытая карточка сверх того. */
export interface TaskDetails { items: TaskItem[] }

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
  return extras;
}

export const noExtras = (): TaskCardExtras => ({ labelIds: [], items: { done: 0, total: 0 } });

/** Подзадачи карточки сверху вниз. */
export const readItems = (db: DatabaseSync, taskId: string): TaskItem[] =>
  sql(db, 'SELECT id, text, done FROM task_items WHERE task_id = ? ORDER BY position, id').all(taskId)
    .map((row) => ({ id: String(row['id']), text: String(row['text']), done: row['done'] === 1 }));

export const readTaskDetails = (db: DatabaseSync, taskId: string): TaskDetails => ({ items: readItems(db, taskId) });

export function addLabel(db: DatabaseSync, projectId: string, name: string, color: string, at: string): TaskLabel {
  const label = { id: randomUUID(), name, color, version: 1 };
  sql(db, 'INSERT INTO labels (id, project_id, name, name_key, color, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
    .run(label.id, projectId, name, labelKey(name), color, at, at);
  return label;
}

/**
 * Карточка переезжает в другой проект под новым ID: вызывается, пока прежняя ещё на месте. Метки идут по имени и
 * создаются там, где их нет.
 */
export function moveTaskExtras(db: DatabaseSync, source: Task, target: Task, at: string): void {
  const labels = sql(db, `SELECT l.name, l.name_key, l.color FROM task_labels t JOIN labels l ON l.id = t.label_id WHERE t.task_id = ?`)
    .all(source.id);
  for (const label of labels) {
    const found = sql(db, 'SELECT id FROM labels WHERE project_id = ? AND name_key = ?').get(target.projectId, String(label['name_key']));
    const labelId = found ? String(found['id']) : addLabel(db, target.projectId, String(label['name']), String(label['color']), at).id;
    sql(db, 'INSERT INTO task_labels (project_id, task_id, label_id) VALUES (?, ?, ?)').run(target.projectId, target.id, labelId);
  }
  sql(db, 'UPDATE task_items SET project_id = ?, task_id = ? WHERE task_id = ?').run(target.projectId, target.id, source.id);
}
