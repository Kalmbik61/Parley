import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useHostStore } from '../store/host.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import type { FakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsSync } from './AgentsSync.js';
import { makeRun, makeSchedule } from './fixtures.js';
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

  const schedCalls = (bridge: FakeBridge): number => bridge.calls.filter(call => call.method === 'agents.schedules').length;
  function schedFixture(): FakeBridge {
    const bridge = runsFixture();
    bridge.setHandler('agents.schedules', () => ({ schedules: [makeSchedule('s1')], budget: { spentMinutes: 5, reservedMinutes: 0, limitMinutes: 180 } }));
    return bridge;
  }
  const SCHED = ['agents.list', 'agents.runs', 'agents.schedules'];

  it('хост с agents.schedules: расписания читаются при подключении, по schedules и runs, при переподключении; по agents — нет', async () => {
    connect(SCHED, 1);
    const bridge = schedFixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().schedules.map(row => row.id)).toEqual(['s1']));
    expect(useParleyAgentsStore.getState().budget).toEqual({ spentMinutes: 5, reservedMinutes: 0, limitMinutes: 180 });
    expect(schedCalls(bridge)).toBe(1);
    act(() => { bridge.emit('agents.changed', { what: 'agents' }); });
    expect(schedCalls(bridge)).toBe(1);
    act(() => { bridge.emit('agents.changed', { what: 'schedules' }); });
    await waitFor(() => expect(schedCalls(bridge)).toBe(2));
    act(() => { bridge.emit('agents.changed', { what: 'runs' }); });
    await waitFor(() => expect(schedCalls(bridge)).toBe(3));
    act(() => connect(SCHED, 2));
    await waitFor(() => expect(schedCalls(bridge)).toBe(4));
  });

  it('хост без agents.schedules: ни одного вызова расписаний, события их не читают', async () => {
    connect(['agents.list', 'agents.runs']);
    const bridge = schedFixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(listCalls(bridge)).toBe(1));
    act(() => { bridge.emit('agents.changed', { what: 'schedules' }); bridge.emit('agents.changed', { what: 'runs' }); });
    await act(async () => { await Promise.resolve(); });
    expect(schedCalls(bridge)).toBe(0);
  });

  it('хост потерял agents.schedules: расписания и расход очищаются, ответ в пути их не возвращает', async () => {
    connect(SCHED);
    const bridge = fixture();
    bridge.setHandler('agents.runs', () => ({ runs: [] }));
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    bridge.setHandler('agents.schedules', async () => { await gate; return { schedules: [makeSchedule('s1')], budget: { spentMinutes: 1, reservedMinutes: 0, limitMinutes: 180 } }; });
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(schedCalls(bridge)).toBe(1));
    act(() => connect(['agents.list', 'agents.runs']));
    release();
    await act(async () => { await gate; await Promise.resolve(); });
    expect(useParleyAgentsStore.getState().schedules).toEqual([]);
    expect(useParleyAgentsStore.getState().budget).toBeNull();
  });

  it('сбой чтения расписаний по событию: прежний список остаётся, помечен schedulesFailed', async () => {
    connect(SCHED);
    const bridge = schedFixture();
    render(<AgentsSync bridge={bridge} />);
    await waitFor(() => expect(useParleyAgentsStore.getState().schedules.length).toBe(1));
    bridge.setHandler('agents.schedules', () => { throw Object.assign(new Error('x'), { code: 'internal' }); });
    act(() => { bridge.emit('agents.changed', { what: 'schedules' }); });
    await waitFor(() => expect(useParleyAgentsStore.getState().schedulesFailed).toBe(true));
    expect(useParleyAgentsStore.getState().schedules.map(row => row.id)).toEqual(['s1']);
  });
});
