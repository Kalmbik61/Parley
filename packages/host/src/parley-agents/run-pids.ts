/**
 * Связь pid с записью запуска (план агентов, задача 3.4). Очередь отдаёт колбэк `started` на каждый запуск вместе с
 * `execute`, а исполнитель сообщает pid через свои зависимости как `started(runId, pid)`. Маршрутизатор держит колбэки по
 * id запуска, пока запуск идёт, так что pid попадает ровно в строку своего запуска.
 */

import type { RunHandle, RunRequest } from './run-executor.js';

export interface RunPidRouter {
  /** Для `RunExecutorDeps.started`. Запуск, которого нет в таблице, ничего не меняет. */
  started(runId: string, pid: number | null): void;
  /** Для `AgentRunsDeps.execute`: запоминает колбэк очереди на время запуска. */
  execute(executor: (request: RunRequest) => RunHandle): (request: RunRequest, started: (pid: number | null) => void) => RunHandle;
}

export function createRunPidRouter(): RunPidRouter {
  const pending = new Map<string, (pid: number | null) => void>();
  return {
    started(runId, pid) {
      pending.get(runId)?.(pid);
    },
    execute(executor) {
      return (request, started) => {
        const id = request.runId;
        pending.set(id, started);
        let handle: RunHandle;
        try {
          handle = executor(request);
        } catch (error) {
          pending.delete(id);
          throw error;
        }
        const forget = (): void => {
          if (pending.get(id) === started) pending.delete(id);
        };
        void handle.done.then(forget, forget);
        return handle;
      };
    },
  };
}
