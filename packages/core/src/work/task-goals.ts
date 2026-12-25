/**
 * Цели проекта (этап 8, задача 8.2а): создать, изменить, оценить, удалить. Достижение результата отмечает только человек:
 * закрытие задач оценку не трогает. Каждая команда пишет событие в журнал, чтобы другие окна перечитали список.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import { readDocuments, type TaskDocument } from './task-extras-store.js';
import { documentName, dropDocument, insertDocument, relinkDocument, reorderDocument, type DocumentList } from './task-extras.js';
import { realDate, requireHuman, runTaskCommand, type TaskCommand, type TaskCommandTx } from './task-commands.js';
import { dayInZone } from './task-metrics.js';
import { TaskStoreError } from './task-store.js';

export type GoalAssessment = 'reached' | 'not-reached';
export interface Goal {
  id: string;
  name: string;
  result: string;
  startDate: string;
  dueDate: string;
  assessment: GoalAssessment | null;
  version: number;
  documents: TaskDocument[];
}
export interface GoalResult { projectId: string; seq: number; goals: Goal[] }

const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');

/** Пояс проекта; пока он не задан — пояс машины, где идёт хост. */
export function projectZone(db: DatabaseSync, projectId: string): string {
  const row = sql(db, 'SELECT time_zone FROM task_projects WHERE id = ?').get(projectId);
  return (row?.['time_zone'] as string | null | undefined) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function readGoals(db: DatabaseSync, projectId: string): Goal[] {
  return sql(db, 'SELECT * FROM goals WHERE project_id = ? ORDER BY created_at, id').all(projectId).map((row) => ({
    id: row['id'] as string, name: row['name'] as string, result: row['result'] as string, startDate: row['start_date'] as string,
    dueDate: row['due_date'] as string, assessment: row['assessment'] as GoalAssessment | null, version: Number(row['version']),
    documents: readDocuments(db, row['id'] as string, 'goal_id'),
  }));
}

function requireGoalVersion(db: DatabaseSync, projectId: string, goalId: string, version: number): Goal {
  const goal = readGoals(db, projectId).find((one) => one.id === goalId);
  if (!goal) throw new TaskStoreError('task-not-found');
  if (goal.version !== version) throw new TaskStoreError('task-conflict');
  return goal;
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) throw invalid();
  return trimmed;
}

function cleanResult(result: string): string {
  const trimmed = result.replace(/\r\n|\r/g, '\n').trim();
  if (trimmed === '' || trimmed.length > 4096 || trimmed.includes('\0')) throw invalid();
  return trimmed;
}

async function goalCommand(db: DatabaseSync, command: TaskCommand, input: object, body: (tx: TaskCommandTx) => void): Promise<GoalResult> {
  requireHuman(command);
  return runTaskCommand(db, command, input, (tx) => {
    body(tx);
    const projectId = tx.project.id;
    const seq = tx.event({ kind: 'updated', data: input as Record<string, unknown> });
    return { projectId, seq, goals: readGoals(db, projectId) };
  });
}

export async function createGoal(db: DatabaseSync, command: TaskCommand, fields: { name: string; result: string; dueDate: string }): Promise<GoalResult> {
  const name = cleanName(fields.name);
  const result = cleanResult(fields.result);
  const { dueDate } = fields;
  if (!realDate(dueDate)) throw invalid();
  return goalCommand(db, command, { op: 'goal-create', name, result, dueDate }, (tx) => {
    const startDate = dayInZone(tx.at, projectZone(db, tx.project.id));
    if (dueDate <= startDate) throw invalid();
    sql(db, 'INSERT INTO goals (id, project_id, name, result, start_date, due_date, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
      .run(randomUUID(), tx.project.id, name, result, startDate, dueDate, tx.at, tx.at);
  });
}

export interface GoalPatch { name?: string | undefined; result?: string | undefined; dueDate?: string | undefined; assessment?: GoalAssessment | null | undefined }

export async function updateGoal(db: DatabaseSync, command: TaskCommand, { goalId, version }: { goalId: string; version: number }, patch: GoalPatch): Promise<GoalResult> {
  const name = patch.name === undefined ? undefined : cleanName(patch.name);
  const result = patch.result === undefined ? undefined : cleanResult(patch.result);
  const { dueDate, assessment } = patch;
  if (name === undefined && result === undefined && dueDate === undefined && assessment === undefined) throw invalid();
  if (dueDate !== undefined && !realDate(dueDate)) throw invalid();
  return goalCommand(db, command, { op: 'goal-update', goalId, version, name, result, dueDate, assessment }, (tx) => {
    const before = requireGoalVersion(db, tx.project.id, goalId, version);
    if (dueDate !== undefined && dueDate <= before.startDate) throw invalid();
    sql(db, 'UPDATE goals SET name = ?, result = ?, due_date = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(name ?? before.name, result ?? before.result, dueDate ?? before.dueDate, version + 1, tx.at, goalId);
    if (assessment !== undefined) {
      sql(db, 'UPDATE goals SET assessment = ?, assessed_by = ?, assessed_at = ? WHERE id = ?')
        .run(assessment, assessment === null ? null : tx.actor, assessment === null ? null : tx.at, goalId);
    }
  });
}

/** Задачи и циклы остаются, теряя только цель; документы цели уходят с ней, сами файлы — нет. */
export async function removeGoal(db: DatabaseSync, command: TaskCommand, { goalId, version }: { goalId: string; version: number }): Promise<GoalResult> {
  return goalCommand(db, command, { op: 'goal-remove', goalId, version }, (tx) => {
    const projectId = tx.project.id;
    requireGoalVersion(db, projectId, goalId, version);
    const tasks = sql(db, 'SELECT id FROM tasks WHERE project_id = ? AND goal_id = ? ORDER BY id').all(projectId, goalId);
    sql(db, 'UPDATE tasks SET goal_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ? AND goal_id = ?').run(tx.at, projectId, goalId);
    for (const row of tasks) tx.event({ kind: 'updated', taskId: row['id'] as string, data: { before: { goalId }, after: { goalId: null } } });
    sql(db, 'UPDATE cycles SET goal_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ? AND goal_id = ?').run(tx.at, projectId, goalId);
    sql(db, 'DELETE FROM goals WHERE project_id = ? AND id = ?').run(projectId, goalId);
  });
}

// Документы цели (8.2б): только Markdown-файлы проекта, без вложений.

const markdown = (source: string): string => {
  if (!source.toLowerCase().endsWith('.md')) throw invalid();
  return source;
};

/** Правка списка документов поднимает версию цели; ничего не изменилось — версия прежняя. */
async function documentCommand(db: DatabaseSync, command: TaskCommand, { goalId, version }: { goalId: string; version: number }, input: object,
  edit: (list: DocumentList, tx: TaskCommandTx) => Record<string, unknown> | null): Promise<GoalResult> {
  return goalCommand(db, command, { ...input, goalId, version }, (tx) => {
    requireGoalVersion(db, tx.project.id, goalId, version);
    if (edit({ column: 'goal_id', id: goalId, projectId: tx.project.id }, tx) === null) return;
    sql(db, 'UPDATE goals SET version = ?, updated_at = ? WHERE id = ?').run(version + 1, tx.at, goalId);
  });
}

export async function addGoalDocument(db: DatabaseSync, command: TaskCommand, change: { goalId: string; version: number },
  { source, label }: { source: string; label?: string | undefined }): Promise<GoalResult> {
  const name = documentName(label);
  markdown(source);
  return documentCommand(db, command, change, { op: 'goal-document-add', source, label: name }, (list, tx) =>
    insertDocument(db, list, tx.project.path, { kind: 'project', source, label: name }, tx.at));
}

export async function relinkGoalDocument(db: DatabaseSync, command: TaskCommand, change: { goalId: string; version: number }, documentId: string, source: string): Promise<GoalResult> {
  markdown(source);
  return documentCommand(db, command, change, { op: 'goal-document-relink', documentId, source }, (list, tx) =>
    relinkDocument(db, list, tx.project.path, documentId, source));
}

export async function moveGoalDocument(db: DatabaseSync, command: TaskCommand, change: { goalId: string; version: number }, documentId: string, afterDocumentId: string | null): Promise<GoalResult> {
  return documentCommand(db, command, change, { op: 'goal-document-move', documentId, afterDocumentId }, (list) => reorderDocument(db, list, documentId, afterDocumentId));
}

export async function removeGoalDocument(db: DatabaseSync, command: TaskCommand, change: { goalId: string; version: number }, documentId: string): Promise<GoalResult> {
  return documentCommand(db, command, change, { op: 'goal-document-remove', documentId }, (list) => dropDocument(db, list, documentId));
}
