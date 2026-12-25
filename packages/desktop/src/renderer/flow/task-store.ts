/**
 * Стор задач одного проекта: все страницы `tasks.list`, подписка и перечитывание по `tasks.changed`. Один проект —
 * один стор: закрытый стор ничего не меняет, поэтому запоздавшие ответы прежнего проекта отбрасываются сами.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { TaskColumn } from '@parley/core';
import type { TaskEvents, TaskMethodName, TaskMethodParams, TaskMethodResults } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { mergeTasks, type FlowTask } from './task-model.js';

/** Мост в объёме задач: `tasks.*` появятся в общем мосту окна вместе с обработчиками хоста (5.3д.3). */
export interface FlowBridge {
  call<M extends TaskMethodName>(method: M, params: TaskMethodParams<M>): Promise<TaskMethodResults[M]>;
  on(event: 'tasks.changed', handler: (payload: TaskEvents['tasks.changed']) => void): () => void;
}

/** `files` — проект ещё хранит карточки в файлах: окно показывает прежнюю доску. */
export type FlowStatus = 'loading' | 'ready' | 'stale' | 'error' | 'files';
export interface FlowState {
  status: FlowStatus;
  projectId: string | null;
  seq: number;
  tasks: FlowTask[];
  orderVersions: Record<TaskColumn, number>;
  /** Подписка стоит. */
  live: boolean;
  /** Подписаться не вышло: список меняется только по Refresh, и доска об этом говорит. */
  offline: boolean;
}

export interface TaskStore extends Pick<StoreApi<FlowState>, 'getState' | 'subscribe'> {
  refresh(): Promise<void>;
  /** Связь с хостом восстановлена: прежняя подписка и идущее чтение ушли вместе с ней. */
  reconnect(): Promise<void>;
  close(): void;
}

/** Сколько раз подряд список читается сначала, если журнал ушёл вперёд посреди страниц. */
export const STALE_READS_MAX = 3;
/** События, пришедшие подряд, дают одно чтение. */
export const CHANGE_DELAY_MS = 50;

const errorCode = (error: unknown): unknown => decodeIpcError(error).data?.['code'];

export function createTaskStore(bridge: FlowBridge, projectPath: string): TaskStore {
  const store = createStore<FlowState>(() => ({
    status: 'loading', projectId: null, seq: 0, tasks: [], live: false, offline: false,
    orderVersions: { backlog: 0, 'in-progress': 0, review: 0, done: 0 },
  }));
  let closed = false;
  /** Растёт при переподключении: ответы прежнего соединения не применяются. */
  let generation = 0;
  let reading: Promise<void> | null = null;
  let again = false;
  let subscribing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function readPages(): Promise<Partial<FlowState> | 'stale'> {
    for (let attempt = 0; attempt < STALE_READS_MAX; attempt++) {
      try {
        const tasks: FlowTask[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await bridge.call('tasks.list', { projectPath, ...(cursor === undefined ? {} : { cursor }) });
          tasks.push(...page.tasks);
          if (page.nextCursor === null) {
            return { status: 'ready', projectId: page.projectId, seq: page.seq, orderVersions: page.orderVersions, tasks };
          }
          cursor = page.nextCursor;
        }
      } catch (error) {
        if (errorCode(error) !== 'task-cursor-stale') throw error;
      }
    }
    return 'stale';
  }

  async function readOnce(mine: number): Promise<void> {
    let next: Partial<FlowState> | 'stale';
    try {
      next = await readPages();
    } catch (error) {
      if (closed || mine !== generation) return;
      store.setState({ status: errorCode(error) === 'task-project-files' ? 'files' : 'error' });
      return;
    }
    if (closed || mine !== generation) return;
    if (next === 'stale') { store.setState({ status: 'stale' }); return; }
    store.setState({ ...next, tasks: mergeTasks(store.getState().tasks, next.tasks ?? []) });
    void subscribeOnce(mine);
  }

  async function subscribeOnce(mine: number): Promise<void> {
    const { projectId, live } = store.getState();
    if (projectId === null || live || subscribing) return;
    subscribing = true;
    try {
      await bridge.call('tasks.subscribe', { projectId });
      if (closed) { void bridge.call('tasks.unsubscribe', { projectId }).catch(() => {}); return; }
      if (mine !== generation) return;
      store.setState({ live: true, offline: false });
      // Изменения между чтением и подпиской событием не придут.
      schedule();
    } catch {
      // Без подписки список остаётся прежним; Refresh читает заново и подписывается ещё раз.
      if (!closed && mine === generation) store.setState({ offline: true });
    } finally {
      if (mine === generation) subscribing = false;
    }
  }

  function refresh(): Promise<void> {
    if (closed) return Promise.resolve();
    if (reading !== null) { again = true; return reading; }
    const mine = generation;
    reading = (async () => {
      do {
        again = false;
        await readOnce(mine);
      } while (again && !closed && mine === generation);
      if (mine === generation) reading = null;
    })();
    return reading;
  }

  function schedule(): void {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void refresh(); }, CHANGE_DELAY_MS);
  }

  const off = bridge.on('tasks.changed', event => {
    const { projectId, seq } = store.getState();
    // До первого ответа проект ещё неизвестен: читаем заново после него.
    if (projectId === null ? reading !== null : event.projectId === projectId && event.seq > seq) schedule();
  });
  void refresh();

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    refresh,
    reconnect: () => {
      generation += 1;
      reading = null;
      subscribing = false;
      store.setState({ live: false, offline: false });
      return refresh();
    },
    close: () => {
      if (closed) return;
      closed = true;
      off();
      if (timer !== undefined) clearTimeout(timer);
      const { projectId, live } = store.getState();
      if (live && projectId !== null) void bridge.call('tasks.unsubscribe', { projectId }).catch(() => {});
    },
  };
}
