import { beforeEach, describe, expect, it } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { makeRun } from './fixtures.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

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
});
