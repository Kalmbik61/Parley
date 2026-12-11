import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowWorkEntry } from '@parley/core';
import { BOARD_DISPATCH_FEATURE } from '@parley/protocol';
import { BoardSync } from './BoardSync.js';
import { useBoardStore } from './board-store.js';
import type { BoardBridge } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';
import { useHostStore } from '../store/host.js';
import { useWorksStore } from '../store/works.js';

const REQUIRED = [
  'backlog.get', 'backlog.subscribe', 'backlog.unsubscribe', 'backlog.add', 'backlog.update', 'backlog.remove',
  'backlog.prepareTake', 'backlog.take', 'backlog.move', 'backlog.transfer', 'backlog.inbox',
  'backlog.suggestions.accept', 'backlog.suggestions.dismiss', 'backlog.preferences.set', 'backlog.file.set', 'rooms.send',
];
const entry = (projectPath: string): WindowWorkEntry =>
  ({ projectPath, map: { work: { id: 'w-01', status: 'active' }, sessions: [], rooms: [] } }) as unknown as WindowWorkEntry;
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

function setup(features: string[]) {
  const listeners = new Map<string, (event: unknown) => void>();
  const call = vi.fn(async (method: string, params: { projectPath?: string }) => {
    if (method === 'backlog.inbox') return { projectPath: '/inbox' };
    if (method === 'board.dispatch.list') return [{ id: 'bd1', cardProjectPath: '/canonical/main', projectPath: params.projectPath }];
    if (method === 'backlog.unsubscribe') return { ok: true };
    return { projectPath: params.projectPath, sharedProjectPath: params.projectPath, version: 'v1', items: [], suggestions: [], diagnostics: [] };
  });
  const bridge = { call, on: vi.fn((event: string, listener: (event: unknown) => void) => { listeners.set(event, listener); return vi.fn(); }) } as unknown as BoardBridge;
  useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: [...REQUIRED, 'board.dispatch.list'], features }, connections: 1 });
  return { bridge, call, emit: (event: string, data: unknown) => listeners.get(event)?.(data) };
}
const listCalls = (call: ReturnType<typeof setup>['call']): unknown[] => call.mock.calls.filter(row => row[0] === 'board.dispatch.list').map(row => row[1]);

beforeEach(() => {
  useBoardStore.setState({ supported: false, slots: new Map(), inboxPath: null, filter: { kind: 'all' } });
  useDispatchStore.setState({ supported: false, rows: new Map() });
  useWorksStore.setState({ entries: [entry('/sidebar/a'), entry('/sidebar/b')] });
});
afterEach(cleanup);

describe('BoardSync · диспетчер', () => {
  it('без флага хоста записей не читают', async () => {
    const { bridge, call } = setup([]);
    render(<BoardSync bridge={bridge} />);
    await flush(); await flush();
    expect(listCalls(call)).toEqual([]);
    expect(useDispatchStore.getState().supported).toBe(false);
  });

  it('событие с путём хоста перечитывает все наблюдаемые проекты; строки лежат под путями сайдбара', async () => {
    const { bridge, call, emit } = setup([BOARD_DISPATCH_FEATURE]);
    render(<BoardSync bridge={bridge} />);
    await flush(); await flush();
    expect(useDispatchStore.getState().supported).toBe(true);
    call.mockClear();
    await act(async () => { emit('board.dispatch.changed', { projectPath: '/canonical/main' }); await Promise.resolve(); await Promise.resolve(); });
    expect(listCalls(call)).toEqual(expect.arrayContaining([{ projectPath: '/sidebar/a' }, { projectPath: '/sidebar/b' }]));
    expect(listCalls(call)).toHaveLength(2);
    expect([...useDispatchStore.getState().rows.keys()].sort()).toEqual(['/sidebar/a', '/sidebar/b']);
  });

  it('правка агентов перечитывает записи (имя и цвет), запуски и расписания — нет', async () => {
    const { bridge, call, emit } = setup([BOARD_DISPATCH_FEATURE]);
    render(<BoardSync bridge={bridge} />);
    await flush(); await flush();
    call.mockClear();
    await act(async () => { emit('agents.changed', { what: 'runs' }); emit('agents.changed', { what: 'schedules' }); });
    expect(listCalls(call)).toEqual([]);
    await act(async () => { emit('agents.changed', { what: 'agents' }); });
    expect(listCalls(call)).toEqual([{ projectPath: '/sidebar/a' }, { projectPath: '/sidebar/b' }]);
  });
});
