/**
 * Состав цикла (этап 8, задача 8.0а). `cycle_id` задачи меняется только здесь: рядом с каждой сменой в журнале стоят выход и
 * вход, по которым считается отчёт. Колонку, место, исполнителя и `lastWorkAt` цикл не трогает.
 */
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import type { TaskCommandTx } from './task-commands.js';
import type { Task } from './task-model.js';
import { TaskStoreError } from './task-store.js';

export type CycleState = 'planned' | 'active' | 'closed';
/** Почему сменился цикл: правка человека; цикл завершили; задачу закрытого цикла открыли снова; отмена вернула прежнюю связь. */
export type CycleChangeReason = 'edit' | 'finished' | 'reopened' | 'undo';
type CycleTx = Pick<TaskCommandTx, 'event' | 'at'>;

const stateOf = (db: DatabaseSync, projectId: string, cycleId: string): CycleState | undefined =>
  sql(db, 'SELECT state FROM cycles WHERE project_id = ? AND id = ?').get(projectId, cycleId)?.['state'] as CycleState | undefined;

/** Войти можно в запланированный или идущий цикл своего проекта. */
export function requireOpenCycle(db: DatabaseSync, projectId: string, cycleId: string): void {
  const state = stateOf(db, projectId, cycleId);
  if (state === undefined) throw new TaskStoreError('task-not-found');
  if (state === 'closed') throw new TaskStoreError('task-conflict');
}

export const goalExists = (db: DatabaseSync, projectId: string, goalId: string): boolean =>
  sql(db, 'SELECT 1 FROM goals WHERE project_id = ? AND id = ?').get(projectId, goalId) !== undefined;

export function requireGoal(db: DatabaseSync, projectId: string, goalId: string): void {
  if (!goalExists(db, projectId, goalId)) throw new TaskStoreError('task-not-found');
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
