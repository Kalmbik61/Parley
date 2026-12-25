/**
 * Кто из окон может менять задачи в базе: только заявившее `flowTasksV1`. Прежнее окно не знает версий, резерва и
 * последствий переноса, поэтому переведённый проект ему открыт на чтение. Нет запроса — нет и права.
 */
import { SharedStateError, dbTaskProject, sharedProjectPaths, workDb } from '@parley/core';
import type { TaskProject } from '@parley/core';
import { FLOW_TASKS_FEATURE } from '@parley/protocol';
import type { RequestInfo } from '../context.js';

export const writesTasks = (request: RequestInfo | undefined): boolean => request?.client?.features?.has(FLOW_TASKS_FEATURE) === true;

/** Проект, чьи карточки в базе; null — в файлах. Окну без признака переведённый проект отвечает отказом `backlog-moved`. */
export async function storedProject(projectPath: string, request: RequestInfo | undefined): Promise<TaskProject | null> {
  const project = dbTaskProject(workDb(), (await sharedProjectPaths(projectPath)).context.projectPath);
  if (project && !writesTasks(request)) throw new SharedStateError('backlog-moved');
  return project;
}

/** Есть ли карточка с таким номером хотя бы в одном переведённом проекте. */
export const storedCardNumber = (number: string): boolean => workDb().prepare(
  "SELECT 1 FROM tasks t JOIN task_projects p ON p.id = t.project_id WHERE p.mode = 'db' AND t.number = ? LIMIT 1").get(number) !== undefined;
