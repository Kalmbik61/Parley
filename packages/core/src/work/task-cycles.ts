/**
 * Состав цикла (этап 8, задача 8.0а). `cycle_id` задачи меняется только здесь: рядом с каждой сменой в журнале стоят выход и
 * вход, по которым считается отчёт. Колонку, место, исполнителя и `lastWorkAt` цикл не трогает.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import { realDate, requireHuman, runTaskCommand, type TaskCommand, type TaskCommandTx } from './task-commands.js';
import type { Task } from './task-model.js';
import { TaskStoreError, readTask, saveTask } from './task-store.js';

export type CycleState = 'planned' | 'active' | 'closed';
/** Почему сменился цикл: правка человека; задачу закрытого цикла открыли снова; отмена вернула прежнюю связь. */
export type CycleChangeReason = 'edit' | 'reopened' | 'undo';
type CycleTx = Pick<TaskCommandTx, 'event' | 'at'>;

const stateOf = (db: DatabaseSync, projectId: string, cycleId: string): CycleState | undefined =>
  sql(db, 'SELECT state FROM cycles WHERE project_id = ? AND id = ?').get(projectId, cycleId)?.['state'] as CycleState | undefined;

/** Войти можно в запланированный или идущий цикл своего проекта. */
export function requireOpenCycle(db: DatabaseSync, projectId: string, cycleId: string): void {
  const state = stateOf(db, projectId, cycleId);
  if (state === undefined) throw new TaskStoreError('task-not-found');
  if (state === 'closed') throw new TaskStoreError('task-conflict');
}

export function requireGoal(db: DatabaseSync, projectId: string, goalId: string): void {
  if (!sql(db, 'SELECT 1 FROM goals WHERE project_id = ? AND id = ?').get(projectId, goalId)) throw new TaskStoreError('task-not-found');
}

/**
 * Пишет выход из прежнего цикла и вход в новый и возвращает карточку с новым циклом. Записывает её и поднимает версию
 * вызывающий: одна команда — одна версия.
 */
export function changeCycle<T extends Task>(tx: CycleTx, task: T, cycleId: string | null, reason: CycleChangeReason, data: Record<string, unknown> = {}): T {
  if (cycleId === task.cycleId) return task;
  if (task.cycleId !== null) tx.event({ kind: 'cycle-left', taskId: task.id, cycleId: task.cycleId, data: { reason, enteredAt: task.cycleEnteredAt, ...data } });
  if (cycleId !== null) tx.event({ kind: 'cycle-entered', taskId: task.id, cycleId, data: { reason, ...data } });
  return { ...task, cycleId, cycleEnteredAt: cycleId === null ? null : tx.at };
}

/**
 * Задача, которая уходит из Done, не остаётся в завершённом цикле: его отчёт уже закрыт. В идущем цикле она просто снова
 * открыта. `from` — карточка до ухода; зовут все пути, которые меняют колонку.
 */
export function leaveClosedCycle(db: DatabaseSync, tx: CycleTx, from: Task, next: Task, data?: Record<string, unknown>): Task {
  if (from.column !== 'done' || next.column === 'done' || next.cycleId === null || stateOf(db, next.projectId, next.cycleId) !== 'closed') return next;
  return changeCycle(tx, next, null, 'reopened', data);
}

export interface Cycle {
  id: string;
  name: string;
  purpose: string;
  goalId: string | null;
  startDate: string;
  endDate: string;
  state: CycleState;
  startedAt: string | null;
  finishedAt: string | null;
  version: number;
}
export interface CycleResult { projectId: string; seq: number; cycles: Cycle[] }
export interface CycleFields { name: string; purpose: string; goalId: string | null; startDate: string; endDate: string }

export function readCycles(db: DatabaseSync, projectId: string): Cycle[] {
  return sql(db, 'SELECT * FROM cycles WHERE project_id = ? ORDER BY start_date, created_at, id').all(projectId).map((row) => ({
    id: row['id'] as string, name: row['name'] as string, purpose: row['purpose'] as string, goalId: row['goal_id'] as string | null,
    startDate: row['start_date'] as string, endDate: row['end_date'] as string, state: row['state'] as CycleState,
    startedAt: row['started_at'] as string | null, finishedAt: row['finished_at'] as string | null, version: Number(row['version']),
  }));
}

const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');

function cleanLine(value: string, required: boolean): string {
  const trimmed = value.trim();
  if ((required && trimmed === '') || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) throw invalid();
  return trimmed;
}

function requireCycle(db: DatabaseSync, projectId: string, cycleId: string, version: number): Cycle {
  const cycle = readCycles(db, projectId).find((one) => one.id === cycleId);
  if (!cycle) throw new TaskStoreError('task-not-found');
  if (cycle.version !== version || cycle.state === 'closed') throw new TaskStoreError('task-conflict');
  return cycle;
}

async function cycleCommand(db: DatabaseSync, command: TaskCommand, input: object, body: (tx: TaskCommandTx) => string): Promise<CycleResult> {
  requireHuman(command);
  return runTaskCommand(db, command, input, (tx) => {
    const cycleId = body(tx);
    const projectId = tx.project.id;
    const seq = tx.event({ kind: 'updated', cycleId, data: input as Record<string, unknown> });
    return { projectId, seq, cycles: readCycles(db, projectId) };
  });
}

/** Даты проверяются по отдельности и вместе: конец не раньше начала. */
function requireDates(startDate: string, endDate: string): void {
  if (!realDate(startDate) || !realDate(endDate) || endDate < startDate) throw invalid();
}

/** Новый цикл всегда запланированный: даты его сами не запускают. */
export async function createCycle(db: DatabaseSync, command: TaskCommand, fields: CycleFields): Promise<CycleResult> {
  const clean = { ...fields, name: cleanLine(fields.name, true), purpose: cleanLine(fields.purpose, false) };
  requireDates(clean.startDate, clean.endDate);
  return cycleCommand(db, command, { op: 'cycle-create', ...clean }, (tx) => {
    if (clean.goalId !== null) requireGoal(db, tx.project.id, clean.goalId);
    const id = randomUUID();
    sql(db, `INSERT INTO cycles (id, project_id, name, purpose, goal_id, start_date, end_date, state, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', 1, ?, ?)`)
      .run(id, tx.project.id, clean.name, clean.purpose, clean.goalId, clean.startDate, clean.endDate, tx.at, tx.at);
    return id;
  });
}

export type CyclePatch = { [K in keyof CycleFields]?: CycleFields[K] | undefined };

/** У идущего меняются только название и цель периода: от дат зависит темп за прошедшие дни. */
export async function updateCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version }: { cycleId: string; version: number }, patch: CyclePatch): Promise<CycleResult> {
  const name = patch.name === undefined ? undefined : cleanLine(patch.name, true);
  const purpose = patch.purpose === undefined ? undefined : cleanLine(patch.purpose, false);
  const { goalId, startDate, endDate } = patch;
  if ([name, purpose, goalId, startDate, endDate].every((value) => value === undefined)) throw invalid();
  return cycleCommand(db, command, { op: 'cycle-update', cycleId, version, name, purpose, goalId, startDate, endDate }, (tx) => {
    const before = requireCycle(db, tx.project.id, cycleId, version);
    if (before.state === 'active' && [goalId, startDate, endDate].some((value) => value !== undefined)) throw new TaskStoreError('task-conflict');
    if (goalId != null) requireGoal(db, tx.project.id, goalId);
    requireDates(startDate ?? before.startDate, endDate ?? before.endDate);
    sql(db, 'UPDATE cycles SET name = ?, purpose = ?, goal_id = ?, start_date = ?, end_date = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(name ?? before.name, purpose ?? before.purpose, goalId === undefined ? before.goalId : goalId,
        startDate ?? before.startDate, endDate ?? before.endDate, version + 1, tx.at, cycleId);
    return cycleId;
  });
}

/** Удалить можно только запланированный: задачи выходят из него, оставаясь в своих колонках. */
export async function removeCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version }: { cycleId: string; version: number }): Promise<CycleResult> {
  return cycleCommand(db, command, { op: 'cycle-remove', cycleId, version }, (tx) => {
    const projectId = tx.project.id;
    if (requireCycle(db, projectId, cycleId, version).state !== 'planned') throw new TaskStoreError('task-conflict');
    for (const row of sql(db, 'SELECT id FROM tasks WHERE project_id = ? AND cycle_id = ? ORDER BY id').all(projectId, cycleId)) {
      const task = readTask(db, projectId, row['id'] as string)!;
      saveTask(db, changeCycle(tx, { ...task, version: task.version + 1, updatedAt: tx.at }, null, 'edit'));
    }
    sql(db, 'DELETE FROM cycles WHERE project_id = ? AND id = ?').run(projectId, cycleId);
    return cycleId;
  });
}
