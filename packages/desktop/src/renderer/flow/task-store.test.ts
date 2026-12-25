/** Стор задач (этап 6, 6.2б): порядок ответов, устаревший курсор, обрыв подписки, смена проекта во время чтения. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskMethodResults } from '@parley/protocol';
import { FLOW_PROJECT, createFlowFixtureBridge, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { CHANGE_DELAY_MS, applyingBridge, createTaskStore, type FlowBridge } from './task-store.js';
import { tasksByColumn } from './task-model.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(CHANGE_DELAY_MS * 3); };
const lists = (calls: { method: string }[]): number => calls.filter(call => call.method === 'tasks.list').length;
const many = (count: number) => Array.from({ length: count }, (_, i) => makeTask(i + 1));
const stale = { code: 'conflict', message: 'stale', data: { code: 'task-cursor-stale' } };

/** Мост, ответы которого тест отпускает сам. */
function manualBridge() {
  const pending: { method: string; resolve(value: unknown): void; reject(error: unknown): void }[] = [];
  const bridge = {
    call: vi.fn((method: string) => new Promise((resolve, reject) => { pending.push({ method, resolve, reject }); })),
    on: () => () => {},
  } as unknown as FlowBridge;
  return { bridge, pending };
}
const page = (title: string): TaskMethodResults['tasks.list'] => ({
  projectId: 'p', seq: 1, tasks: [makeTask(1, { title })], nextCursor: null,
  orderVersions: { backlog: 1, 'in-progress': 0, review: 0, done: 0 },
});

describe('task store', () => {
  it('читает все страницы, подписывается и сохраняет неизменившиеся задачи теми же объектами', async () => {
    const bridge = createFlowFixtureBridge(many(450));
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    expect(store.getState()).toMatchObject({ status: 'ready', live: true });
    expect(store.getState().tasks).toHaveLength(450);
    const before = store.getState().tasks;
    bridge.change(tasks => tasks.map((task, i) => (i === 0 ? { ...task, title: 'Renamed', version: 2 } : task)));
    await settle();
    const after = store.getState().tasks;
    expect(after[0]!.title).toBe('Renamed');
    expect(after[1]).toBe(before[1]);
    store.close();
    expect(bridge.calls.at(-1)!.method).toBe('tasks.unsubscribe');
  });

  it('несколько событий подряд дают одно чтение', async () => {
    const bridge = createFlowFixtureBridge(many(1));
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    const before = lists(bridge.calls);
    for (let i = 0; i < 5; i++) bridge.change(tasks => tasks);
    await settle();
    expect(lists(bridge.calls) - before).toBe(1);
    store.close();
  });

  it('устаревший курсор: читает сначала, после трёх раз подряд оставляет прежние данные', async () => {
    const bridge = createFlowFixtureBridge(many(1));
    const real = bridge.call.bind(bridge);
    let failures = 2;
    const call = vi.fn((method: never, params: never) => (failures-- > 0 ? Promise.reject(stale) : real(method, params)));
    bridge.call = call as unknown as FlowBridge['call'];
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    expect(store.getState().status).toBe('ready');

    failures = 100;
    call.mockClear();
    await store.refresh();
    expect(call).toHaveBeenCalledTimes(3);
    expect(store.getState().status).toBe('stale');
    expect(store.getState().tasks).toHaveLength(1);
    store.close();
  });

  it('проект на файлах и ошибка чтения различаются', async () => {
    for (const [data, status] of [[{ code: 'task-project-files' }, 'files'], [{}, 'error']] as const) {
      const bridge = { call: vi.fn(() => Promise.reject({ code: 'conflict', message: 'no', data })), on: () => () => {} };
      const store = createTaskStore(bridge as unknown as FlowBridge, FLOW_PROJECT);
      await settle();
      expect(store.getState().status).toBe(status);
      store.close();
    }
  });

  it('обрыв подписки: без неё live=false; после переподключения запоздавший ответ прежнего соединения не применяется', async () => {
    const { bridge, pending } = manualBridge();
    const store = createTaskStore(bridge, FLOW_PROJECT);
    pending[0]!.resolve(page('first'));
    await settle();
    expect(pending[1]!.method).toBe('tasks.subscribe');
    pending[1]!.reject(new Error('lost'));
    await settle();
    expect(store.getState()).toMatchObject({ live: false, offline: true });

    void store.refresh();
    void store.reconnect();
    pending[3]!.resolve(page('new connection'));
    pending[2]!.resolve(page('old connection'));
    await settle();
    expect(store.getState().tasks[0]!.title).toBe('new connection');
    store.close();
  });

  it('отказ подписки лечится: Refresh читает и подписывается заново', async () => {
    const bridge = createFlowFixtureBridge(many(1));
    const real = bridge.call.bind(bridge);
    let refuse = true;
    bridge.call = ((method: never, params: never) =>
      (refuse && method === 'tasks.subscribe' ? Promise.reject(new Error('lost')) : real(method, params))) as FlowBridge['call'];
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    expect(store.getState().offline).toBe(true);
    refuse = false;
    await store.refresh();
    await settle();
    expect(store.getState()).toMatchObject({ live: true, offline: false });
    store.close();
  });

  it('ответ на свою запись виден сразу; старый ответ не затирает новый, чужой проект не попадает', async () => {
    const bridge = createFlowFixtureBridge(many(1));
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    const task = store.getState().tasks[0]!;
    const writer = applyingBridge(bridge, store);
    await writer.call('tasks.update', { projectId: task.projectId, commandId: 'c-1', taskId: task.id, version: task.version, patch: { title: 'Mine' } });
    expect(store.getState().tasks[0]).toMatchObject({ title: 'Mine', version: task.version + 1 });
    store.apply(task);
    expect(store.getState().tasks[0]!.title).toBe('Mine');
    store.apply({ ...task, id: 'foreign', projectId: 'p-other' });
    expect(store.getState().tasks).toHaveLength(1);
    store.close();
  });

  it('смена проекта во время чтения: ответ закрытого стора ничего не меняет и не подписывает', async () => {
    const { bridge, pending } = manualBridge();
    const store = createTaskStore(bridge, FLOW_PROJECT);
    store.close();
    pending[0]!.resolve(page('late'));
    await settle();
    expect(store.getState().tasks).toEqual([]);
    expect(pending).toHaveLength(1);
  });

  it('колонки идут по месту, архивные задачи не показаны', () => {
    const columns = tasksByColumn([makeTask(2, { position: 2 }), makeTask(1, { position: 5 }), makeTask(3, { archivedAt: 'x' }), makeTask(4, { column: 'done' })]);
    expect(columns.backlog.map(task => task.number)).toEqual(['b-002', 'b-001']);
    expect(columns.done).toHaveLength(1);
  });
});
