/** Методы `tasks.transition.*`: перевод задач проекта между файлами и базой, только по команде человека из окна. */
import type { TaskTransitionMethodName, TaskTransitionMethodParams, TaskTransitionMethodResults } from '@parley/protocol';
import type { TaskTransitions } from '../backlog/task-transition.js';
import type { RequestInfo } from '../context.js';
import { guardTaskHandlers } from './tasks.js';

export type TaskTransitionHandlers = {
  [M in TaskTransitionMethodName]: (params: TaskTransitionMethodParams<M>, request?: RequestInfo) => Promise<TaskTransitionMethodResults[M]>
};
export const createTaskTransitionHandlers = (transitions: TaskTransitions): TaskTransitionHandlers => guardTaskHandlers({
  'tasks.transition.get': ({ projectPath }) => transitions.get(projectPath),
  'tasks.transition.check': (params) => transitions.check(params),
  'tasks.transition.run': ({ projectId, checkId }) => transitions.run(projectId, checkId),
} satisfies TaskTransitionHandlers);
