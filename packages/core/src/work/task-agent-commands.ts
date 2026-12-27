/** Команды задач, которыми пользуются агенты через инструменты Parley (этап 5, задача 5.3д.4). Выполняет их только хост. */
import type { DatabaseSync } from 'node:sqlite';
import type { BoardSkipReason } from './board.js';
import { checkSuggestion, type BacklogSuggestionInput } from './backlog-suggestions.js';
import type { BacklogRule } from './project-preferences.js';
import { sql } from './sql-statements.js';
import { addTask, checkedFields, normalizedTitle, runTaskCommand, submitTaskRun, type TaskCommand } from './task-commands.js';
import { TaskStoreError, readOpenRun, readTaskByNumber } from './task-store.js';

export interface TaskSuggested { projectId: string; seq: number; status: 'added' | 'pending' | 'duplicate'; id: string }
/** `repeated` — ответ по прежней квитанции: сообщать о предложении второй раз не нужно. */
export type TaskSuggestedOnce = TaskSuggested & { repeated: boolean }

const sameTitle = (title: string) => (other: Record<string, unknown>): boolean => normalizedTitle(String(other['title'])) === normalizedTitle(title);
/** Открытая карточка с тем же названием. */
const openTwin = (db: DatabaseSync, projectId: string, title: string): Record<string, unknown> | undefined =>
  sql(db, "SELECT id AS task_id, number AS id, title FROM tasks WHERE project_id = ? AND board_column <> 'done' ORDER BY number").all(projectId).find(sameTitle(title));

/**
 * Предложение агента по прежним правилам (`suggestBacklog`): открытая карточка или ждущее предложение с тем же названием
 * возвращает свой номер; `rule` решает, станет предложение карточкой сразу или подождёт человека. Агентов не запускает.
 */
export async function suggestTask(db: DatabaseSync, command: TaskCommand, input: BacklogSuggestionInput, rule: BacklogRule): Promise<TaskSuggestedOnce> {
  checkSuggestion(input);
  const { kind, why, workId, sessionId } = input;
  if (command.actor !== `${workId}/${sessionId}`) throw new TaskStoreError('task-forbidden');
  const { title, description } = checkedFields({ title: input.title, description: input.details ?? '' });
  // Правило в отпечаток не входит: повтор вызова после смены правила возвращает прежний ответ.
  let repeated = true;
  const result = await runTaskCommand(db, command, { op: 'suggest', kind, title, description, why }, (tx): TaskSuggested => {
    repeated = false;
    const projectId = tx.project.id;
    const known = openTwin(db, projectId, title)
      ?? sql(db, "SELECT id, title FROM task_suggestions WHERE project_id = ? AND status = 'pending' ORDER BY id").all(projectId).find(sameTitle(title));
    if (known) return { projectId, seq: tx.project.seq, status: 'duplicate', id: String(known['id']) };

    const counted = sql(db, 'UPDATE task_projects SET suggestion_seq = suggestion_seq + 1 WHERE id = ? RETURNING suggestion_seq').get(projectId)!;
    const id = `sg-${String(counted['suggestion_seq']).padStart(2, '0')}`;
    const added = rule === 'everything' || (rule === 'problems' && kind !== 'idea')
      ? addTask(db, tx, { title, description, author: sessionId }, { suggestionId: id }) : null;
    sql(db, `INSERT INTO task_suggestions (project_id, id, kind, title, details, why, work_id, session_id, created_at, status, task_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(projectId, id, kind, title, description, why, workId, sessionId, tx.at, added ? 'accepted' : 'pending', added?.task.id ?? null);
    return added ? { projectId, seq: added.seq, status: 'added', id: added.task.number } : { projectId, seq: tx.project.seq, status: 'pending', id };
  });
  return { ...result, repeated };
}

/**
 * Карточка, которую агент заводит по просьбе человека; была ли просьба, решает хост. Открытая карточка с тем же названием
 * возвращается вместо второй (`added: false`). Агентов не запускает.
 */
export async function addAskedTask(db: DatabaseSync, command: TaskCommand, fields: { title: string; details: string }): Promise<{ projectId: string; seq: number; taskId: string; added: boolean }> {
  const { title, description } = checkedFields({ title: fields.title, description: fields.details });
  return runTaskCommand(db, command, { op: 'add-asked', title, description }, (tx) => {
    const projectId = tx.project.id;
    const known = openTwin(db, projectId, title);
    if (known) return { projectId, seq: tx.project.seq, taskId: String(known['task_id']), added: false };
    const { seq, task } = addTask(db, tx, { title, description, author: tx.actor.split('/').at(-1)! });
    return { projectId, seq, taskId: task.id, added: true };
  });
}

export interface TasksSubmitted { review: string[]; skipped: { id: string; reason: BoardSkipReason }[]; reviewAt?: string }

/**
 * Сдача карточек по номерам, правила — как у `markBoardReview`: чужие, закрытые, уже сданные и те, что держит план,
 * пропускаются с причиной, остальные уходят в Review одной записью. `owners` — сессия и её комнаты.
 */
export function submitTasks(db: DatabaseSync, command: TaskCommand, numbers: readonly string[], owners: readonly string[]): Promise<TasksSubmitted> {
  // Комнаты в отпечаток не входят: повтор вызова после их изменения возвращает прежний ответ.
  return runTaskCommand(db, command, { op: 'submit-tasks', numbers }, (tx): TasksSubmitted => {
    const review: string[] = [];
    const skipped: TasksSubmitted['skipped'] = [];
    for (const number of numbers) {
      const task = readTaskByNumber(db, tx.project.id, number);
      const run = task && readOpenRun(db, task.id);
      if (!task) skipped.push({ id: number, reason: 'missing' });
      else if (task.column === 'done') skipped.push({ id: number, reason: 'done' });
      else if (run?.kind === 'plan') skipped.push({ id: number, reason: 'plan' });
      else if (!run || run.owner === null || !owners.includes(run.owner) || task.column === 'backlog') skipped.push({ id: number, reason: 'not-yours' });
      else if (task.column === 'review') skipped.push({ id: number, reason: 'already' });
      else { submitTaskRun(db, tx, run, owners); review.push(number); }
    }
    return { review, skipped, ...(review.length === 0 ? {} : { reviewAt: tx.at }) };
  });
}
