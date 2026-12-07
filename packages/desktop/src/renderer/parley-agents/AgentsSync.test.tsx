import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useHostStore } from '../store/host.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import type { FakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsSync } from './AgentsSync.js';
import { makeRun } from './fixtures.js';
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

  it('agents.changed с what agents перечитывает список, с runs и schedules — нет', async () => {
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

  const runsCalls = (bridge: FakeBridge): number => bridge.calls.filter(call => call.method === 'agents.runs').length;
  function runsFixture(): FakeBridge {
    const bridge = fixture();
    bridge.setHandler('agents.runs', () => ({ runs: [makeRun('r1')] }));
    return bridge;
  }

  it('хост с agents.runs: запуски читаются при подключении, по agents.changed с runs и при переподключении; с agents и schedules — нет', async () => {
    connect(['agents.list', 'agents.runs'], 1);
    const bridge = runsFixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().runs.map(run => run.id)).toEqual(['r1']));
    expect(runsCalls(bridge)).toBe(1);
    act(() => { bridge.emit('agents.changed', { what: 'agents' }); bridge.emit('agents.changed', { what: 'schedules' }); });
    expect(runsCalls(bridge)).toBe(1);
    act(() => { bridge.emit('agents.changed', { what: 'runs' }); });
    await waitFor(() => expect(runsCalls(bridge)).toBe(2));
    act(() => connect(['agents.list', 'agents.runs'], 2));
    await waitFor(() => expect(runsCalls(bridge)).toBe(3));
  });

  it('хост без agents.runs: ни одного вызова запусков, событие runs их не читает', async () => {
    connect(['agents.list']);
    const bridge = runsFixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(listCalls(bridge)).toBe(1));
    act(() => { bridge.emit('agents.changed', { what: 'runs' }); });
    expect(runsCalls(bridge)).toBe(0);
  });

  it('хост потерял agents.runs: запуски очищаются', async () => {
    connect(['agents.list', 'agents.runs']);
    render(<AgentsSync bridge={runsFixture()} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().runs.length).toBe(1));
    act(() => connect(['agents.list']));
    await waitFor(() => expect(useParleyAgentsStore.getState().runs).toEqual([]));
  });

  it('запуски очищены из-за потери метода: ответ, уже бывший в пути, их не возвращает', async () => {
    connect(['agents.list', 'agents.runs']);
    const bridge = fixture();
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    bridge.setHandler('agents.runs', async () => { await gate; return { runs: [makeRun('r1')] }; });
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(runsCalls(bridge)).toBe(1));
    act(() => connect(['agents.list']));
    release();
    await act(async () => { await gate; await Promise.resolve(); });
    expect(useParleyAgentsStore.getState().runs).toEqual([]);
  });
});
