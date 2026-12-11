import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useWorksStore } from '../store/works.js';
import { makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { makeProposal, makeRun, makeSchedule } from './fixtures.js';
import { resetParleyAgents, useParleyAgentsStore, waitForBuilderProposal } from './agents-store.js';

const agent = (stem: string): AgentSummary => ({ stem, id: `parley:${stem}`, name: stem, description: `d ${stem}`, tools: ['files'], hash: 'h' });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => { resetParleyAgents(); useParleyAgentsStore.setState({ supported: false }); });

describe('agents-store', () => {
  it('load кладёт каталог, агентов и неверные файлы и ставит ready', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('a')], invalid: [{ file: 'x.md', code: 'invalid-yaml' }] }));
    await useParleyAgentsStore.getState().load(bridge);
    const state = useParleyAgentsStore.getState();
    expect(state.status).toBe('ready');
    expect(state.dir).toBe('/home/agents');
    expect(state.agents.map(row => row.stem)).toEqual(['a']);
    expect(state.invalid).toEqual([{ file: 'x.md', code: 'invalid-yaml' }]);
  });

  it('отказ хоста даёт error, а прежний список остаётся', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.list', () => ({ dir: '/d', agents: [agent('a')], invalid: [] }));
    await useParleyAgentsStore.getState().load(bridge);
    bridge.setHandler('agents.list', () => { throw new Error('boom'); });
    await useParleyAgentsStore.getState().load(bridge);
    const state = useParleyAgentsStore.getState();
    expect(state.status).toBe('error');
    expect(state.agents.map(row => row.stem)).toEqual(['a']);
  });

  it('поздний ответ старого запроса не затирает новый', async () => {
    const bridge = createFakeBridge();
    const first = deferred<{ dir: string; agents: AgentSummary[]; invalid: [] }>();
    const second = deferred<{ dir: string; agents: AgentSummary[]; invalid: [] }>();
    const answers = [first, second];
    bridge.setHandler('agents.list', () => answers.shift()!.promise);
    const slow = useParleyAgentsStore.getState().load(bridge);
    const fast = useParleyAgentsStore.getState().load(bridge);
    second.resolve({ dir: '/d', agents: [agent('new')], invalid: [] });
    await fast;
    first.resolve({ dir: '/d', agents: [agent('old')], invalid: [] });
    await slow;
    expect(useParleyAgentsStore.getState().agents.map(row => row.stem)).toEqual(['new']);
  });

  it('сброс отбрасывает ответ, пришедший после него', async () => {
    const bridge = createFakeBridge();
    const pending = deferred<{ dir: string; agents: AgentSummary[]; invalid: [] }>();
    bridge.setHandler('agents.list', () => pending.promise);
    const loading = useParleyAgentsStore.getState().load(bridge);
    resetParleyAgents();
    pending.resolve({ dir: '/d', agents: [agent('late')], invalid: [] });
    await loading;
    const state = useParleyAgentsStore.getState();
    expect(state.status).toBe('idle');
    expect(state.agents).toEqual([]);
  });

  it('loadRuns кладёт запуски; отказ хоста оставляет прежние', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.runs', () => ({ runs: [makeRun('r1'), makeRun('r2')] }));
    await useParleyAgentsStore.getState().loadRuns(bridge);
    expect(useParleyAgentsStore.getState().runs.map(run => run.id)).toEqual(['r1', 'r2']);
    bridge.setHandler('agents.runs', () => { throw new Error('boom'); });
    await useParleyAgentsStore.getState().loadRuns(bridge);
    expect(useParleyAgentsStore.getState().runs.map(run => run.id)).toEqual(['r1', 'r2']);
  });

  it('поздний ответ agents.runs не затирает новый, а сброс очищает запуски', async () => {
    const bridge = createFakeBridge();
    const first = deferred<{ runs: ReturnType<typeof makeRun>[] }>();
    const second = deferred<{ runs: ReturnType<typeof makeRun>[] }>();
    const answers = [first, second];
    bridge.setHandler('agents.runs', () => answers.shift()!.promise);
    const slow = useParleyAgentsStore.getState().loadRuns(bridge);
    const fast = useParleyAgentsStore.getState().loadRuns(bridge);
    second.resolve({ runs: [makeRun('new')] });
    await fast;
    first.resolve({ runs: [makeRun('old')] });
    await slow;
    expect(useParleyAgentsStore.getState().runs.map(run => run.id)).toEqual(['new']);
    resetParleyAgents();
    expect(useParleyAgentsStore.getState().runs).toEqual([]);
  });

  it('чтение запусков: сбой ставит runsFailed, успех снимает, список при сбое остаётся', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.runs', () => ({ runs: [makeRun('r1')] }));
    await useParleyAgentsStore.getState().loadRuns(bridge);
    expect(useParleyAgentsStore.getState().runsFailed).toBe(false);
    bridge.setHandler('agents.runs', () => { throw Object.assign(new Error('x'), { code: 'internal' }); });
    await useParleyAgentsStore.getState().loadRuns(bridge);
    expect(useParleyAgentsStore.getState().runsFailed).toBe(true);
    expect(useParleyAgentsStore.getState().runs.map(run => run.id)).toEqual(['r1']);
    bridge.setHandler('agents.runs', () => ({ runs: [] }));
    await useParleyAgentsStore.getState().loadRuns(bridge);
    expect(useParleyAgentsStore.getState().runsFailed).toBe(false);
  });

  it('loadSchedules кладёт расписания и расход; сбой оставляет прежние и ставит schedulesFailed, успех снимает', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.schedules', () => ({ schedules: [makeSchedule('s1')], budget: { spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 } }));
    await useParleyAgentsStore.getState().loadSchedules(bridge);
    expect(useParleyAgentsStore.getState().schedules.map(row => row.id)).toEqual(['s1']);
    expect(useParleyAgentsStore.getState().budget).toEqual({ spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 });
    bridge.setHandler('agents.schedules', () => { throw Object.assign(new Error('x'), { code: 'internal' }); });
    await useParleyAgentsStore.getState().loadSchedules(bridge);
    expect(useParleyAgentsStore.getState().schedulesFailed).toBe(true);
    expect(useParleyAgentsStore.getState().schedules.map(row => row.id)).toEqual(['s1']);
    bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
    await useParleyAgentsStore.getState().loadSchedules(bridge);
    expect(useParleyAgentsStore.getState().schedulesFailed).toBe(false);
    expect(useParleyAgentsStore.getState().schedules).toEqual([]);
  });

  it('поздний ответ agents.schedules не затирает новый; сброс и clearSchedules очищают и отбрасывают ответ в пути', async () => {
    const bridge = createFakeBridge();
    type Answer = { schedules: ReturnType<typeof makeSchedule>[]; budget: { spentMinutes: number; reservedMinutes: number; limitMinutes: number } };
    const first = deferred<Answer>();
    const second = deferred<Answer>();
    const answers = [first, second];
    bridge.setHandler('agents.schedules', () => answers.shift()!.promise);
    const slow = useParleyAgentsStore.getState().loadSchedules(bridge);
    const fast = useParleyAgentsStore.getState().loadSchedules(bridge);
    second.resolve({ schedules: [makeSchedule('new')], budget: { spentMinutes: 1, reservedMinutes: 0, limitMinutes: 180 } });
    await fast;
    first.resolve({ schedules: [makeSchedule('old')], budget: { spentMinutes: 2, reservedMinutes: 0, limitMinutes: 180 } });
    await slow;
    expect(useParleyAgentsStore.getState().schedules.map(row => row.id)).toEqual(['new']);
    expect(useParleyAgentsStore.getState().budget?.spentMinutes).toBe(1);

    const pending = deferred<Answer>();
    bridge.setHandler('agents.schedules', () => pending.promise);
    const loading = useParleyAgentsStore.getState().loadSchedules(bridge);
    useParleyAgentsStore.getState().clearSchedules();
    pending.resolve({ schedules: [makeSchedule('late')], budget: { spentMinutes: 3, reservedMinutes: 0, limitMinutes: 180 } });
    await loading;
    expect(useParleyAgentsStore.getState().schedules).toEqual([]);
    expect(useParleyAgentsStore.getState().budget).toBeNull();
    useParleyAgentsStore.setState({ schedules: [makeSchedule('x')] });
    resetParleyAgents();
    expect(useParleyAgentsStore.getState().schedules).toEqual([]);
  });
});

describe('agents-store: предложения', () => {
  it('loadProposals кладёт список', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.proposals', () => ({ proposals: [makeProposal('p1')] }));
    await useParleyAgentsStore.getState().loadProposals(bridge);
    expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['p1']);
  });

  it('отказ хоста даёт пустой список и не трогает status', async () => {
    const bridge = createFakeBridge();
    useParleyAgentsStore.setState({ status: 'ready', proposals: [makeProposal('p1')] });
    bridge.setHandler('agents.proposals', () => { throw new Error('no method'); });
    await useParleyAgentsStore.getState().loadProposals(bridge);
    expect(useParleyAgentsStore.getState().proposals).toEqual([]);
    expect(useParleyAgentsStore.getState().status).toBe('ready');
  });

  it('поздний ответ не затирает более новый', async () => {
    const bridge = createFakeBridge();
    const first = deferred<{ proposals: ReturnType<typeof makeProposal>[] }>();
    bridge.setHandler('agents.proposals', () => first.promise);
    const slow = useParleyAgentsStore.getState().loadProposals(bridge);
    bridge.setHandler('agents.proposals', () => ({ proposals: [makeProposal('new')] }));
    await useParleyAgentsStore.getState().loadProposals(bridge);
    first.resolve({ proposals: [makeProposal('old')] });
    await slow;
    expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['new']);
  });
});

describe('waitForBuilderProposal', () => {
  const ref = { projectPath: '/tmp/proj', workId: 'w-1', sessionId: 's-7' };
  const active = makeSession(ref.sessionId, 'Agent builder');
  const found = makeProposal('found');
  const proposalsCalls = (bridge: ReturnType<typeof createFakeBridge>) =>
    bridge.calls.filter(call => call.method === 'agents.proposals');

  beforeEach(() => {
    vi.useFakeTimers();
    useWorksStore.setState({ entries: [makeWork(ref.workId, { sessions: [active] })] });
  });
  afterEach(() => { vi.useRealTimers(); useWorksStore.setState({ entries: [] }); });

  it('перечитывает по активности builder и возвращает его предложение', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.proposals', () => ({ proposals: [] }));
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    bridge.setHandler('agents.proposals', () => ({ proposals: [found] }));
    bridge.emit('activity.changed', makeActivity({ ...ref, sessionId: 's-8' }, 'idle'));
    expect(proposalsCalls(bridge)).toHaveLength(1);
    bridge.emit('activity.changed', makeActivity(ref, 'idle'));
    await expect(waiting).resolves.toEqual(found);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(proposalsCalls(bridge)).toHaveLength(2);
  });

  it('раз в 10 секунд перечитывает, а через 10 минут прекращает ждать', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.proposals', () => ({ proposals: [] }));
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(proposalsCalls(bridge)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(proposalsCalls(bridge)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(590_000);
    await expect(waiting).resolves.toBeNull();
    const total = proposalsCalls(bridge).length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(proposalsCalls(bridge)).toHaveLength(total);
  });

  it('после закрытия сессии проверяет предложения ещё раз и не ждёт таймаута', async () => {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.proposals', () => ({ proposals: [] }));
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    useWorksStore.setState({ entries: [makeWork(ref.workId, { sessions: [{ ...active, lifecycle: 'closed' }] })] });
    await expect(waiting).resolves.toBeNull();
    expect(proposalsCalls(bridge)).toHaveLength(2);
  });

  it('игнорирует предложения без автора, другой сессии и другого пространства', async () => {
    const bridge = createFakeBridge();
    const other = [
      makeProposal('unknown', { by: null }),
      makeProposal('wrong-session', { by: { workId: ref.workId, sessionId: 's-8' } }),
      makeProposal('wrong-work', { by: { workId: 'w-2', sessionId: ref.sessionId } }),
    ];
    bridge.setHandler('agents.proposals', () => ({ proposals: other }));
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    bridge.setHandler('agents.proposals', () => ({ proposals: [...other, found] }));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waiting).resolves.toEqual(found);
    expect(proposalsCalls(bridge)).toHaveLength(2);
  });

  it('не принимает запоздавшее предложение после таймаута', async () => {
    const bridge = createFakeBridge();
    const pending = deferred<{ proposals: ReturnType<typeof makeProposal>[] }>();
    bridge.setHandler('agents.proposals', () => pending.promise);
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(600_000);
    await expect(waiting).resolves.toBeNull();
    pending.resolve({ proposals: [found] });
  });
});
