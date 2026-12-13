import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARLEY_AGENT_BUILDER_MODES, PARLEY_AGENT_BUILDER_TASK } from '@parley/core/parley-agent-templates';
import { refKey, type AgentSummary } from '@parley/protocol';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useProvidersStore } from '../store/providers.js';
import { useWorksStore } from '../store/works.js';
import { makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { makeProposal, makeRun, makeSchedule } from './fixtures.js';
import { builderHiddenKey, resetParleyAgents, useParleyAgentsStore, waitForBuilderProposal } from './agents-store.js';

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

const builderRef = { projectPath: '/tmp/proj', workId: 'w-1', sessionId: 's-7' };
const builderSession = makeSession(builderRef.sessionId, 'Agent builder');
const found = makeProposal('found');
const listSession = (patch: Partial<typeof builderSession> = {}): void => {
  useWorksStore.setState({ entries: [makeWork(builderRef.workId, { sessions: [{ ...builderSession, ...patch }] })] });
};

describe('waitForBuilderProposal', () => {
  const ref = builderRef;
  const proposalsCalls = (bridge: ReturnType<typeof createFakeBridge>) =>
    bridge.calls.filter(call => call.method === 'agents.proposals');
  const start = (rows: ReturnType<typeof makeProposal>[] = []) => {
    const bridge = createFakeBridge();
    const state: { rows: ReturnType<typeof makeProposal>[]; result?: unknown } = { rows };
    bridge.setHandler('agents.proposals', () => ({ proposals: state.rows }));
    const waiting = waitForBuilderProposal(bridge, ref, new AbortController().signal).then(value => { state.result = value; return value; });
    return { bridge, state, waiting };
  };

  beforeEach(() => { vi.useFakeTimers(); listSession(); });
  afterEach(() => { vi.useRealTimers(); useWorksStore.setState({ entries: [] }); });

  it('готово, когда есть предложение этой сессии и её result стал done', async () => {
    const { state, waiting } = start([found]);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.result).toBeUndefined();
    listSession({ result: 'done' });
    await expect(waiting).resolves.toEqual(found);
  });

  it('отчёт done раньше, чем окно увидело предложение: перечитывает ещё раз', async () => {
    const { state, waiting } = start();
    await vi.advanceTimersByTimeAsync(0);
    state.rows = [found];
    listSession({ result: 'done' });
    await expect(waiting).resolves.toEqual(found);
  });

  it('отчёта нет 30 с после предложения — дальше не ждёт', async () => {
    const { bridge, state, waiting } = start();
    await vi.advanceTimersByTimeAsync(0);
    state.rows = [found];
    bridge.emit('activity.changed', makeActivity(ref, 'idle'));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toEqual(found);
  });

  it('предела по времени нет: без предложения ждёт и читает раз в 10 с', async () => {
    const { bridge, state } = start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.result).toBeUndefined();
    expect(proposalsCalls(bridge).length).toBeGreaterThan(300);
  });

  it.each([
    ['отчёт done без предложения', { result: 'done' as const }],
    ['result failed', { result: 'failed' as const }],
    ['процесс вышел', { lifecycle: 'sleeping' as const }],
    ['сессия закрыта', { lifecycle: 'closed' as const }],
  ])('%s — неудача', async (_name, patch) => {
    const { waiting } = start();
    await vi.advanceTimersByTimeAsync(0);
    listSession(patch);
    await expect(waiting).resolves.toBeNull();
  });

  it('result failed не принимает предложение само', async () => {
    const { waiting } = start([found]);
    await vi.advanceTimersByTimeAsync(0);
    listSession({ result: 'failed' });
    await expect(waiting).resolves.toBeNull();
  });

  it('процесс вышел после предложения: отчёта уже не будет, берёт предложение', async () => {
    const { waiting } = start([found]);
    await vi.advanceTimersByTimeAsync(0);
    listSession({ lifecycle: 'sleeping' });
    await expect(waiting).resolves.toEqual(found);
  });

  it('сессия пропала из карты после того, как была в ней, — неудача', async () => {
    const { waiting } = start();
    await vi.advanceTimersByTimeAsync(0);
    useWorksStore.setState({ entries: [makeWork(ref.workId, { sessions: [] })] });
    await expect(waiting).resolves.toBeNull();
  });

  it('игнорирует предложения без автора, другой сессии и другого пространства', async () => {
    const other = [
      makeProposal('unknown', { by: null }),
      makeProposal('wrong-session', { by: { workId: ref.workId, sessionId: 's-8' } }),
      makeProposal('wrong-work', { by: { workId: 'w-2', sessionId: ref.sessionId } }),
    ];
    const { state, waiting } = start(other);
    await vi.advanceTimersByTimeAsync(0);
    state.rows = [...other, found];
    listSession({ result: 'done' });
    await expect(waiting).resolves.toEqual(found);
  });
});

describe('agents-store: builder', () => {
  const input = { words: 'Watch the deploys.', mode: 'reads' as const, provider: 'codex', terminal: true, projectPath: builderRef.projectPath, workId: builderRef.workId };
  const calls = (bridge: ReturnType<typeof createFakeBridge>, method: string) => bridge.calls.filter(call => call.method === method);
  function fake(options: { proposals?: ReturnType<typeof makeProposal>[] } = {}) {
    const bridge = createFakeBridge();
    const state = { rows: options.proposals ?? [found] };
    bridge.setHandler('sessions.create', () => ({ ref: builderRef }));
    bridge.setHandler('sessions.close', () => { listSession({ lifecycle: 'closed', result: 'done' }); return { ok: true as const }; });
    bridge.setHandler('agents.proposals', () => ({ proposals: state.rows }));
    bridge.setHandler('agents.acceptProposal', () => ({ status: 'saved' as const, id: 'parley:stem-found' }));
    bridge.setHandler('agents.dismissProposal', () => ({ ok: true as const }));
    bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('stem-found')], invalid: [] }));
    return { bridge, state };
  }
  const builder = () => useParleyAgentsStore.getState().builder;
  const startBuilder = (bridge: ReturnType<typeof createFakeBridge>) => useParleyAgentsStore.getState().startBuilder(bridge, input);

  beforeEach(() => {
    vi.useFakeTimers();
    listSession();
    useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude', available: true, agentRuns: true }], loaded: true });
  });
  afterEach(() => { resetParleyAgents(); vi.useRealTimers(); useWorksStore.setState({ entries: [] }); useProvidersStore.setState({ providers: [], loaded: false }); });

  it('после отчёта принимает один раз с режимом и провайдером, закрывает сессию и читает список', async () => {
    const { bridge } = fake();
    await startBuilder(bridge);
    expect(calls(bridge, 'sessions.create')[0]?.params).toMatchObject({ provider: 'codex', label: 'Agent builder', parent: null });
    await vi.advanceTimersByTimeAsync(0);
    listSession({ result: 'done' });
    bridge.emit('activity.changed', makeActivity(builderRef, 'idle'));
    bridge.emit('activity.changed', makeActivity(builderRef, 'idle'));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls(bridge, 'agents.acceptProposal').map(call => call.params)).toEqual([{ id: 'found', edit: { mode: 'reads', provider: 'claude' } }]);
    expect(calls(bridge, 'sessions.close').map(call => call.params)).toEqual([{ ref: builderRef }]);
    expect(useParleyAgentsStore.getState().agents.map(row => row.stem)).toEqual(['stem-found']);
    expect(builder()).toBeNull();
  });

  it.each(['reads', 'session', 'own'] as const)('задание режима %s несёт строку этого режима, слова человека — последними и дословно', async (mode) => {
    const { bridge } = fake({ proposals: [] });
    const words = 'Watch the "deploys".\n\n  Report only failures — nothing else.';
    await useParleyAgentsStore.getState().startBuilder(bridge, { ...input, mode, words });
    const { task } = calls(bridge, 'sessions.create')[0]?.params as { task: string };
    expect(task).toBe(`${PARLEY_AGENT_BUILDER_TASK}\n\n${PARLEY_AGENT_BUILDER_MODES[mode]}\n\nHuman's description:\n${words}`);
  });

  it('второй Write, пока идёт первый, ничего не создаёт', async () => {
    const { bridge } = fake({ proposals: [] });
    await startBuilder(bridge);
    await startBuilder(bridge);
    expect(calls(bridge, 'sessions.create')).toHaveLength(1);
  });

  it('отказ принятия: предложение и сессия остаются, ошибка видна', async () => {
    const { bridge } = fake();
    bridge.setHandler('agents.acceptProposal', () => { throw new Error('disk full'); });
    useParleyAgentsStore.setState({ proposals: [found] });
    await startBuilder(bridge);
    listSession({ result: 'done' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(builder()?.status).toBe('failed');
    expect(builder()?.error).toBeTruthy();
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
    expect(useParleyAgentsStore.getState().proposals).toEqual([found]);
  });

  it('сессия закрылась без предложения: failed, принятия нет; Close session убирает состояние', async () => {
    const { bridge } = fake({ proposals: [] });
    await startBuilder(bridge);
    await vi.advanceTimersByTimeAsync(0);
    listSession({ lifecycle: 'closed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(builder()?.status).toBe('failed');
    expect(builder()?.error).toBeUndefined();
    expect(calls(bridge, 'agents.acceptProposal')).toHaveLength(0);
    await useParleyAgentsStore.getState().closeBuilder(bridge);
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
    expect(builder()).toBeNull();
  });

  it('Cancel закрывает сессию и снимает успевшее предложение, не принимая его', async () => {
    const { bridge } = fake();
    await startBuilder(bridge);
    await vi.advanceTimersByTimeAsync(0);
    await useParleyAgentsStore.getState().cancelBuilder(bridge);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls(bridge, 'sessions.close').map(call => call.params)).toEqual([{ ref: builderRef }]);
    expect(calls(bridge, 'agents.dismissProposal').map(call => call.params)).toEqual([{ id: 'found' }]);
    expect(calls(bridge, 'agents.acceptProposal')).toHaveLength(0);
    expect(builder()).toBeNull();
  });

  it('Cancel не удался: сессия остаётся под наблюдением', async () => {
    const { bridge } = fake();
    bridge.setHandler('sessions.close', () => { throw new Error('busy'); });
    await startBuilder(bridge);
    await vi.advanceTimersByTimeAsync(0);
    await useParleyAgentsStore.getState().cancelBuilder(bridge);
    expect(builder()?.status).toBe('working');
    listSession({ result: 'done' });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls(bridge, 'agents.acceptProposal')).toHaveLength(1);
  });

  it('сессия не запустилась: failed с текстом и без ref', async () => {
    const { bridge } = fake();
    bridge.setHandler('sessions.create', () => { throw new Error('no capacity'); });
    await startBuilder(bridge);
    expect(builder()).toMatchObject({ status: 'failed', ref: null, words: input.words });
    expect(builder()?.error).toBeTruthy();
  });

  it('скрывает только сессию с терминалом, пока builder в сторе', async () => {
    const { bridge } = fake({ proposals: [] });
    expect(builderHiddenKey(useParleyAgentsStore.getState())).toBeNull();
    await startBuilder(bridge);
    expect(builderHiddenKey(useParleyAgentsStore.getState())).toBe(refKey(builderRef));
    useParleyAgentsStore.getState().clearBuilder();
    expect(builderHiddenKey(useParleyAgentsStore.getState())).toBeNull();
    await useParleyAgentsStore.getState().startBuilder(bridge, { ...input, terminal: false });
    expect(builderHiddenKey(useParleyAgentsStore.getState())).toBeNull();
  });
});
