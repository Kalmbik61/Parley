import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useHostStore } from '../store/host.js';
import { useWorksStore } from '../store/works.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import type { FakeBridge } from '../test-utils/fake-bridge.js';
import { makeActivity, makeWork } from '../test-utils/work-fixtures.js';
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

describe('agents.activity', () => {
  it('читает при подключении, при изменениях запуска и доски, при фокусе и переподключении', async () => {
    connect(['agents.list', 'agents.activity']);
    const bridge = fixture();
    let running = 1;
    bridge.setHandler('agents.activity', () => ({ items: [], counters: { running, waits: 0, failed: 0 } }));
    render(<AgentsSync bridge={bridge} />);
    const count = () => useParleyAgentsStore.getState().activity?.counters.running;
    await waitFor(() => expect(count()).toBe(1));
    expect(bridge.calls).toContainEqual({ method: 'agents.activity', params: { limit: 200 } });

    running = 2;
    act(() => bridge.emit('agents.changed', { what: 'run-steps', runId: 'r1' }));
    expect(bridge.calls.filter(c => c.method === 'agents.activity')).toHaveLength(1);
    act(() => bridge.emit('agents.changed', { what: 'runs' }));
    await waitFor(() => expect(count()).toBe(2));

    running = 3;
    act(() => bridge.emit('board.dispatch.changed', { projectPath: '/p' }));
    await waitFor(() => expect(count()).toBe(3));

    running = 4;
    act(() => bridge.emit('backlog.changed', { projectPath: '/p' }));
    await waitFor(() => expect(count()).toBe(4));

    running = 5;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(count()).toBe(5));

    running = 6;
    act(() => connect(['agents.list', 'agents.activity'], 2));
    await waitFor(() => expect(count()).toBe(6));
  });

  it('не читает на старом хосте и отбрасывает ответ, начатый до потери метода', async () => {
    connect(['agents.list']);
    const bridge = fixture();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    bridge.setHandler('agents.activity', async () => {
      await pending;
      return { items: [], counters: { running: 1, waits: 1, failed: 0 } };
    });
    render(<AgentsSync bridge={bridge} />);
    act(() => bridge.emit('agents.changed', { what: 'runs' }));
    expect(bridge.calls.some(c => c.method === 'agents.activity')).toBe(false);
    act(() => connect(['agents.list', 'agents.activity'], 2));
    expect(bridge.calls.filter(c => c.method === 'agents.activity')).toHaveLength(1);

    act(() => connect(['agents.list'], 3));
    await act(async () => { finish(); });
    act(() => bridge.emit('board.dispatch.changed', { projectPath: '/p' }));
    expect(useParleyAgentsStore.getState().activity).toBeNull();
    expect(bridge.calls.filter(c => c.method === 'agents.activity')).toHaveLength(1);
  });

  it('освежает счётчики без открытой вкладки по вопросу, очереди и согласию', async () => {
    connect(['agents.list', 'agents.activity']);
    const bridge = fixture();
    let waits = 0;
    bridge.setHandler('agents.activity', () => ({ items: [], counters: { running: 0, waits, failed: 0 } }));
    const { unmount } = render(<AgentsSync bridge={bridge} />);
    const count = () => useParleyAgentsStore.getState().activity?.counters.waits;
    const calls = () => bridge.calls.filter(call => call.method === 'agents.activity').length;
    await waitFor(() => expect(count()).toBe(0));

    const ref = { projectPath: '/p', workId: 'w-1', sessionId: 's-1' };
    waits = 1;
    act(() => bridge.emit('activity.changed', makeActivity(ref, 'blocked')));
    await waitFor(() => expect(count()).toBe(1));
    const afterQuestion = calls();
    act(() => bridge.emit('activity.changed', makeActivity(ref, 'blocked', { lastEventAt: '2026-12-13T12:01:00.000Z' })));
    expect(calls()).toBe(afterQuestion);

    const entries = useWorksStore.getState().entries;
    try {
      waits = 2;
      act(() => useWorksStore.setState({ entries: [...entries, makeWork(ref.workId, { projectPath: ref.projectPath })] }));
      await waitFor(() => expect(count()).toBe(2));
      waits = 3;
      act(() => bridge.emit('consents.changed', { upsert: [], removed: ['c-1'] }));
      await waitFor(() => expect(count()).toBe(3));
    } finally {
      unmount();
      useWorksStore.setState({ entries });
    }
  });
});
