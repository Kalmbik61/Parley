import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useHostStore } from '../store/host.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import type { FakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsSync } from './AgentsSync.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const connect = (methods: string[], connections = 1): void => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods }, connections });
};
const listCalls = (bridge: FakeBridge): number => bridge.calls.filter(call => call.method === 'agents.list').length;
function fixture(): FakeBridge {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [], invalid: [] }));
  return bridge;
}

beforeEach(() => { resetParleyAgents(); useParleyAgentsStore.setState({ supported: false }); });
afterEach(cleanup);

describe('AgentsSync', () => {
  it('хост с agents.list: supported и одно чтение списка', async () => {
    connect(['agents.list']);
    const bridge = fixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().status).toBe('ready'));
    expect(useParleyAgentsStore.getState().supported).toBe(true);
    expect(listCalls(bridge)).toBe(1);
  });

  it('хост без agents.list: ни одного вызова, supported false', async () => {
    connect(['rooms.send']);
    const bridge = fixture();
    render(<AgentsSync bridge={bridge} />);
    await act(async () => { await Promise.resolve(); });
    expect(useParleyAgentsStore.getState().supported).toBe(false);
    expect(listCalls(bridge)).toBe(0);
  });

  it('agents.changed с what agents перечитывает, с runs и schedules — нет', async () => {
    connect(['agents.list']);
    const bridge = fixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(listCalls(bridge)).toBe(1));
    act(() => { bridge.emit('agents.changed', { what: 'runs' }); bridge.emit('agents.changed', { what: 'schedules' }); });
    expect(listCalls(bridge)).toBe(1);
    act(() => { bridge.emit('agents.changed', { what: 'agents' }); });
    await waitFor(() => expect(listCalls(bridge)).toBe(2));
  });

  it('переподключение хоста перечитывает список', async () => {
    connect(['agents.list'], 1);
    const bridge = fixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(listCalls(bridge)).toBe(1));
    act(() => connect(['agents.list'], 2));
    await waitFor(() => expect(listCalls(bridge)).toBe(2));
  });

  it('хост потерял метод: список очищается', async () => {
    connect(['agents.list']);
    const bridge = createFakeBridge();
    bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [{ stem: 'a', id: 'parley:a', name: 'a', description: 'd', tools: [], hash: 'h' }], invalid: [] }));
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().agents.length).toBe(1));
    act(() => connect(['rooms.send']));
    await waitFor(() => expect(useParleyAgentsStore.getState().agents).toEqual([]));
    expect(useParleyAgentsStore.getState().supported).toBe(false);
  });
});
