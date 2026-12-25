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
import { knownTaskProject, readTaskList, type TaskProject } from './task-store.js';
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

// `taken` появится вместе с резервом исполнения (5.3г.1): до него назначения в базе нет.
const itemOf = (task: Task, submittedAt: string | undefined): BoardItem => ({
  id: task.number, title: task.title, details: task.description, checked: task.column === 'done', section: task.section,
  state: task.column,
  ...(task.author === null ? {} : { by: task.author }),
  ...(task.closed === null ? {} : { done: task.closed.at.slice(0, 10) }),
  ...(task.createdAt === null ? {} : { created: task.createdAt }),
  ...(submittedAt === undefined ? {} : { review: submittedAt }),
});

/** Карточки по номерам (в файле новые тоже дописывались в конец) и ждущие предложения, с одного снимка базы. */
export function readTaskBacklog(db: DatabaseSync, projectId: string): TaskBacklog {
  return readTransaction(db, () => {
    const submitted = readSubmittedAt(db, projectId);
    const items = readTaskList(db, projectId).tasks
      .sort((a, b) => Number(a.number.slice(2)) - Number(b.number.slice(2)))
      .map((task) => itemOf(task, submitted.get(task.id)));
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
