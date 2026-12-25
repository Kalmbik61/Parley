/**
 * Задачи переведённого проекта в прежнем виде бэклога (этап 5, задача 5.3д.2): один вид для снимка `backlog.*` старому
 * окну и для поиска по прошлому. Markdown и board.json здесь не читаются.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BacklogSuggestion, SuggestionKind } from './backlog.js';
import type { BoardItem } from './board-meta.js';
import { readSubmittedAt } from './task-events.js';
import { sql } from './sql-statements.js';
import { readTransaction } from './store.js';
import { ownerOf } from './task-files.js';
import { readLastRun, type LastRun } from './task-transfers.js';
import { TASK_HUMAN, runTaskCommand, type TaskCommand } from './task-commands.js';
import { TaskStoreError, knownTaskProject, readTaskList, type TaskProject } from './task-store.js';
import type { Task } from './task-model.js';

/** Проект, чьи карточки уже в базе; `null` — он ещё в файлах. `projectPath` — общая папка или уже открывавшаяся. */
export function dbTaskProject(db: DatabaseSync, projectPath: string): TaskProject | null {
  const project = knownTaskProject(db, projectPath);
  return project?.mode === 'db' ? project : null;
}

export interface TaskBacklog {
  /** Меняется вместе с любыми показанными данными. */
  version: string;
  items: BoardItem[];
  suggestions: BacklogSuggestion[];
}

const itemOf = (task: Task, submittedAt: string | undefined, run: LastRun | null, owner: string | null): BoardItem => ({
  id: task.number, title: task.title, details: task.description, checked: task.column === 'done', section: task.section,
  state: task.column,
  ...(task.author === null ? {} : { by: task.author }),
  ...(task.closed === null ? {} : { done: task.closed.at.slice(0, 10) }),
  ...(task.createdAt === null ? {} : { created: task.createdAt }),
  ...(owner === null || run === null ? {} : { taken: owner, sent: run.createdAt }),
  ...(submittedAt === undefined ? {} : { review: submittedAt }),
});

/** Карточки по номерам (в файле новые тоже дописывались в конец) и ждущие предложения, с одного снимка базы. */
export function readTaskBacklog(db: DatabaseSync, projectId: string): TaskBacklog {
  return readTransaction(db, () => {
    const submitted = readSubmittedAt(db, projectId);
    const items = readTaskList(db, projectId).tasks
      .sort((a, b) => Number(a.number.slice(2)) - Number(b.number.slice(2)))
      .map((task) => {
        const run = task.column === 'backlog' ? null : readLastRun(db, task.id);
        // Карточка флоу занята, хотя сессии-владельца у неё нет: прежнему виду достаточно слова `flow`.
        const owner = run?.open && run.kind === 'flow' ? run.kind : ownerOf(db, task, run);
        return itemOf(task, submitted.get(task.id), run, owner);
      });
    const suggestions = sql(db, "SELECT * FROM task_suggestions WHERE project_id = ? AND status = 'pending' ORDER BY created_at, id")
      .all(projectId).map((row): BacklogSuggestion => ({
        id: String(row['id']), kind: row['kind'] as SuggestionKind, title: String(row['title']), details: String(row['details']),
        why: String(row['why']), workId: String(row['work_id']), sessionId: String(row['session_id']),
        createdAt: String(row['created_at']), status: 'pending',
      }));
    const version = `db-${createHash('sha256').update(JSON.stringify([items, suggestions])).digest('hex')}`;
    return { version, items, suggestions };
  });
}

/**
 * Меняется, когда снимок проекта пора перечитать: проект перевели или вернули, в журнале новое событие, прибавилось или
 * решено предложение (их журнал не пишет). У проекта в файлах не меняется: за ними следит наблюдатель папки.
 */
export function taskBacklogSignal(db: DatabaseSync, projectPath: string): string {
  const row = sql(db, `SELECT mode, generation, journal_seq, suggestion_seq,
      (SELECT COUNT(*) FROM task_suggestions s WHERE s.project_id = p.id AND s.status = 'pending') AS pending
    FROM task_projects p WHERE path = ?`).get(projectPath);
  return row?.['mode'] === 'db' ? JSON.stringify(Object.values(row)) : 'files';
}

/** Отклоняет ждущее предложение; повтор ничего не меняет, принятое отклонить нельзя. */
export function dismissTaskSuggestion(db: DatabaseSync, command: TaskCommand, suggestionId: string): Promise<{ projectId: string; seq: number }> {
  return runTaskCommand(db, command, { op: 'dismiss', suggestionId }, ({ project }) => {
    if (command.actor !== TASK_HUMAN) throw new TaskStoreError('task-forbidden');
    const row = sql(db, 'SELECT status FROM task_suggestions WHERE project_id = ? AND id = ?').get(project.id, suggestionId);
    if (!row) throw new TaskStoreError('task-not-found');
    if (row['status'] === 'accepted') throw new TaskStoreError('task-conflict');
    sql(db, "UPDATE task_suggestions SET status = 'dismissed' WHERE project_id = ? AND id = ?").run(project.id, suggestionId);
    return { projectId: project.id, seq: project.seq };
  });
}
