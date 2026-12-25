/** Задачи так, как их видит окно: типы, порядок колонок, склейка повторного чтения и просрочка. Чистые функции. */
import type { TaskColumn } from '@parley/core';
import type { TaskMethodResults } from '@parley/protocol';

export type TaskView = TaskMethodResults['tasks.get']['task'];
/**
 * `taken` (`w-01/s-02` или `w-01/r-01`) — владелец задачи из сводки исполнения. Методы 5.3 её ещё не отдают (Х1
 * разбивки этапа 6), поэтому поле необязательное: без него карточка про цель молчит.
 * `submittedAt` — когда задача перешла в Review; хост отдаёт его отдельным полем, `updatedAt` его не заменяет: правка
 * названия сдвинула бы время сдачи, и отчёт перестал бы находиться.
 */
export type FlowTask = TaskView & { taken?: string | undefined; submittedAt?: string | null | undefined };

export const FLOW_COLUMNS: readonly TaskColumn[] = ['backlog', 'in-progress', 'review', 'done'];

export type TasksByColumn = Record<TaskColumn, FlowTask[]>;

/** Сверху вниз по месту в колонке; равные места — по ID, как их читает хост. */
export function tasksByColumn(tasks: readonly FlowTask[]): TasksByColumn {
  const columns: TasksByColumn = { backlog: [], 'in-progress': [], review: [], done: [] };
  for (const task of tasks) if (task.archivedAt === null) columns[task.column].push(task);
  for (const list of Object.values(columns)) list.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  return columns;
}

/** Неизменившиеся задачи остаются теми же объектами: карточки без изменений не перерисовываются. */
export function mergeTasks(previous: readonly FlowTask[], next: readonly FlowTask[]): FlowTask[] {
  const old = new Map(previous.map(task => [task.id, task]));
  return next.map(task => {
    const same = old.get(task.id);
    return same !== undefined && JSON.stringify(same) === JSON.stringify(task) ? same : task;
  });
}

/** `today` — `YYYY-MM-DD`; закрытая задача не просрочена. */
export const isOverdue = (task: FlowTask, today: string): boolean =>
  task.dueDate !== null && task.column !== 'done' && task.dueDate < today;
