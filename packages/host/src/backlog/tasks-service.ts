import { readTaskProject, taskFilesSignal, workDb } from '@parley/core';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

type Subscriber = Pick<Client, 'id' | 'send'>;
export interface TasksService {
  /** Сразу сообщает текущую позицию журнала: изменение между чтением списка и подпиской не потеряется. */
  subscribe(projectId: string, client: Subscriber): void;
  unsubscribe(projectId: string, clientId: string): void;
  removeClient(clientId: string): void;
  close(): void;
}

const MAX_SUBSCRIPTIONS = 128;

/**
 * Подписки `tasks.changed`. Источник — номер последнего события журнала, а не ответы методов: так видны и записи
 * диспетчера, и других процессов, и только после фиксации. Событие говорит «прочитай заново», поэтому пропуск не страшен.
 */
export function createTasksService({ pollMs = 250 }: { pollMs?: number } = {}): TasksService {
  const projects = new Map<string, { position: string; clients: Map<string, Subscriber> }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  // Поколение растёт при переводе проекта туда и обратно: список тоже надо перечитать. Файлы проекта в базе правят только
  // мимо Parley, и об этом окно узнаёт из `tasks.transition.get`.
  const read = (projectId: string): { seq: number; position: string } => {
    const { seq, generation, mode } = readTaskProject(workDb(), projectId);
    return { seq, position: `${generation}:${seq}:${mode === 'db' ? taskFilesSignal(workDb(), projectId) : ''}` };
  };
  const poll = (): void => {
    for (const [projectId, entry] of projects) {
      try {
        const { seq, position } = read(projectId);
        if (position === entry.position) continue;
        entry.position = position;
        for (const client of entry.clients.values()) client.send({ event: 'tasks.changed', data: { projectId, seq } });
      } catch { /* база занята: позиция прежняя, следующий опрос повторит */ }
    }
  };
  const stopIdle = (): void => {
    if (projects.size === 0 && timer !== null) { clearInterval(timer); timer = null; }
  };
  const unsubscribe = (projectId: string, clientId: string): void => {
    const entry = projects.get(projectId);
    entry?.clients.delete(clientId);
    if (entry?.clients.size === 0) projects.delete(projectId);
    stopIdle();
  };
  return {
    subscribe(projectId, client) {
      const { seq, position } = read(projectId);
      const entry = projects.get(projectId) ?? { position, clients: new Map<string, Subscriber>() };
      const count = [...projects.values()].reduce((sum, row) => sum + row.clients.size, 0);
      if (!entry.clients.has(client.id) && count >= MAX_SUBSCRIPTIONS) throw new HostError('internal', hostText('backlogWatchUnavailable'), { code: 'backlog-watch-unavailable' });
      entry.clients.set(client.id, client);
      projects.set(projectId, entry);
      client.send({ event: 'tasks.changed', data: { projectId, seq } });
      if (timer === null) { timer = setInterval(poll, pollMs); timer.unref(); }
    },
    unsubscribe,
    removeClient(clientId) { for (const projectId of [...projects.keys()]) unsubscribe(projectId, clientId); },
    close() { projects.clear(); stopIdle(); },
  };
}
