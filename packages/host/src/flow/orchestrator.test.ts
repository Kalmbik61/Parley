/** Кого предложить Оркестратору и что из его ответа принять (7.4б). */
import { readFileSync } from 'node:fs';
import type { FlowProposalContent, FlowStagePlan, ParleyAgent } from '@parley/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostText } from '../host-text.js';
import { FLOW_ORCHESTRATOR, createFlowOrchestrator } from './orchestrator.js';
import type { FlowAgentChoice, FlowAgentProblem } from './ready.js';

const agent = (stem: string, provider?: string, extra: Partial<ParleyAgent> = {}): ParleyAgent =>
  ({ stem, id: `parley:${stem}`, name: stem, description: `does ${stem}`, tools: [], instructions: `Work as ${stem}.`, mode: 'reads', hash: `hash-${stem}`, ...(provider === undefined ? {} : { provider }), ...extra }) as ParleyAgent;

let library: ParleyAgent[] = [];
let busy: Record<string, FlowAgentProblem> = {};
const ready = vi.fn(async (_project: string, { provider, model }: FlowAgentChoice) => busy[model ?? provider] ?? null);
const orchestrator = createFlowOrchestrator({
  ready, listAgents: async () => ({ agents: library }),
  readAgent: async (stem) => {
    const found = library.find((one) => one.stem === stem);
    return found ? { status: 'valid', agent: found } : null;
  },
});
const stage = (name: FlowStagePlan['stage'], extra: Partial<FlowStagePlan> = {}): FlowStagePlan => ({ stage: name, agent: 'dev', spares: [], why: 'fits', namedByHuman: false, ...extra });
const proposal = (extra: Partial<FlowProposalContent> = {}): FlowProposalContent =>
  ({ title: 'Keep filters', route: 'change', criteria: [{ text: 'Filters stay', author: 'human' }], stages: [stage('develop'), stage('test', { agent: 'tester' }), stage('review', { agent: 'tester' })], ...extra });
const problems = (extra: Partial<FlowProposalContent> = {}, kept: string[] = []) => orchestrator.problems('/project', proposal(extra), kept);

beforeEach(() => {
  library = [agent('dev', 'one'), agent('tester', 'two', { model: 'large' }), agent('idea')];
  busy = {};
  ready.mockClear();
});

describe('кто ведёт разбор', () => {
  it('встроенный Оркестратор берёт у первого готового агента только вендора и модель', async () => {
    busy = { one: { reason: 'limit', text: hostText('flowAgentLimit', { provider: 'One' }), resetAt: null } };
    const lead = await orchestrator.lead('/project', null);
    expect(lead).toMatchObject({ agent: { stem: FLOW_ORCHESTRATOR, hash: null, instructions: '', provider: 'two', model: 'large' } });
    expect('roster' in lead && lead.roster).toEqual([
      { id: 'dev', name: 'dev', description: 'does dev', vendor: 'one', unavailable: expect.stringContaining('One') },
      { id: 'tester', name: 'tester', description: 'does tester', vendor: 'two', unavailable: null },
      { id: 'idea', name: 'idea', description: 'does idea', vendor: '', unavailable: 'Choose a provider for the agent idea.' },
    ]);
  });

  it('роль агента доходит до списка, а агент без роли в нём остаётся (2.2б)', async () => {
    library = [agent('dev', 'one', { role: 'builder' }), agent('tester', 'two')];
    const lead = await orchestrator.lead('/project', null);
    expect('roster' in lead && lead.roster.map(({ id, role }) => [id, role])).toEqual([['dev', 'builder'], ['tester', undefined]]);
    expect(await problems()).toEqual([]);
  });

  it('названный агент ведёт со своей инструкцией; не готов — его причина, другого вместо него не берём', async () => {
    expect(await orchestrator.lead('/project', 'dev')).toMatchObject({ agent: { stem: 'dev', hash: 'hash-dev', instructions: 'Work as dev.' } });
    busy = { one: { reason: 'setup', text: 'Sign in first' } };
    expect(await orchestrator.lead('/project', 'dev')).toEqual({ problem: 'Sign in first' });
    expect(await orchestrator.lead('/project', 'nobody')).toMatchObject({ problem: { stored: { key: 'flowAgentMissing' } } });
  });

  it('готовых нет — причина первого с провайдером; нет и таких — «создайте агента»', async () => {
    busy = { one: { reason: 'setup', text: 'Sign in first' }, large: { reason: 'setup', text: 'No model' } };
    library.unshift(library.pop()!);
    expect(await orchestrator.lead('/project', null)).toEqual({ problem: 'Sign in first' });
    library = [agent('idea')];
    expect(await orchestrator.lead('/project', null)).toMatchObject({ problem: { stored: { key: 'flowNoAgents' } } });
  });

  it('вендора с одной моделью спрашивает один раз, с другой — отдельно', async () => {
    library = [agent('a', 'one'), agent('b', 'one'), agent('c', 'one', { model: 'small' })];
    await orchestrator.lead('/project', null);
    expect(ready.mock.calls.map(([, { model }]) => model)).toEqual([null, 'small']);
  });
});

describe('настройки Flow (§7.8)', () => {
  it('выключенного вендора Оркестратору не предлагают, а свой вендор и модель Оркестратора заменяют модель агента', async () => {
    const lead = await orchestrator.lead('/project', null, { provider: null, model: null, vendors: ['two'] });
    expect(lead).toMatchObject({ agent: { provider: 'two', model: 'large' } });
    expect('roster' in lead && lead.roster[0]!.unavailable).toContain('switched off');
    const own = await orchestrator.lead('/project', null, { provider: 'three', model: null, vendors: null });
    expect('agent' in own && [own.agent.provider, own.agent.model]).toEqual(['three', undefined]);
    busy = { three: { reason: 'setup', text: 'Sign in first' } };
    expect(await orchestrator.lead('/project', null, { provider: 'three', model: null, vendors: null })).toEqual({ problem: 'Sign in first' });
    expect(await orchestrator.problems('/project', proposal(), [], { vendors: ['two'] })).toEqual([expect.stringContaining('switched off')]);
  });
});

describe('что принять', () => {
  it('верное предложение проходит', async () => {
    expect(await problems()).toEqual([]);
    expect(await problems({ stages: [stage('develop', { spares: ['tester'] }), stage('test', { agent: 'tester' }), stage('review')] }, [' Filters stay '])).toEqual([]);
  });

  it('пропуск тестов или ревью отклонён, даже если Оркестратор ссылается на человека', async () => {
    expect(await problems({ stages: [stage('develop', { why: 'the person asked for no tests', namedByHuman: true })] })).toEqual([
      expect.stringContaining('must include "test". Only the person'), expect.stringContaining('must include "review". Only the person'),
    ]);
  });

  it('анализу тесты и ревью не нужны, а агенты проверяются те же; решённое человеком изменение анализом не станет', async () => {
    const analysis = { route: 'analysis' as const, criteria: [], stages: [stage('discuss'), stage('discuss', { agent: 'tester' })] };
    expect(await problems(analysis)).toEqual([]);
    // Утверждают план изменения: у анализа плана нет.
    expect(await orchestrator.problems('/project', proposal(analysis), [], { approvePlan: true })).toEqual([]);
    expect(await problems({ ...analysis, stages: [stage('discuss'), stage('discuss', { agent: 'ghost' })] })).toEqual([expect.stringContaining('output.stages[1].agent "ghost"')]);
    expect(await orchestrator.problems('/project', proposal(analysis), [], { implement: true })).toEqual([expect.stringContaining('output.route must be "change"')]);
  });

  it('обсудить перед планом: включено — изменение только с разговором и планом, выключено — без разговора; вопрос остаётся анализом', async () => {
    const both = { route: 'analysis-change' as const, stages: [stage('discuss'), stage('discuss', { agent: 'tester' }), stage('plan'), ...proposal().stages] };
    const asked = (extra: Partial<FlowProposalContent>) => orchestrator.problems('/project', proposal(extra), [], { discussBeforePlan: true });
    expect(await asked(both)).toEqual([]);
    expect(await asked({ ...both, stages: both.stages.filter((one) => one.stage !== 'plan') })).toEqual([expect.stringContaining('must include "plan"')]);
    expect(await asked({ stages: [stage('plan'), ...proposal().stages] })).toEqual([expect.stringContaining('must be "analysis-change"')]);
    expect(await asked({ route: 'analysis', criteria: [], stages: [stage('discuss'), stage('discuss')] })).toEqual([]);
    expect(await problems(both)).toEqual([expect.stringContaining('did not ask to discuss')]);
  });

  it('агент и запасной не из списка, без провайдера, не готовый или с негодной моделью отклонены', async () => {
    library.push(agent('Named', 'one'));
    busy = { large: { reason: 'setup', text: 'The model name is wrong.' } };
    const found = await problems({ stages: [stage('develop', { agent: 'Developer', spares: ['idea', 'dev', 'dev', '../dev'] }), stage('test', { agent: 'tester' }), stage('review', { spares: ['dev'] })] });
    expect(found).toEqual([
      'output.stages[0].agent "Developer" is not an id from the list of agents.',
      'output.stages[0].spares[0] "idea" is not available: Choose a provider for the agent idea.',
      'output.stages[0].spares[2] repeats "dev".',
      'output.stages[0].spares[3] "../dev" is not an id from the list of agents.',
      'output.stages[1].agent "tester" is not available: The model name is wrong.',
      'output.stages[2].spares[0] repeats "dev".',
    ]);
  });

  it('названного человеком, но не готового оставляет: решит человек; выдуманного не примет и от его имени', async () => {
    busy = { large: { reason: 'setup', text: 'Sign in first' } };
    const stages = (extra: Partial<FlowStagePlan>) => [stage('develop'), stage('test'), stage('review', { agent: 'tester', namedByHuman: true, ...extra })];
    expect(await problems({ stages: stages({}) })).toEqual([]);
    expect(await problems({ stages: stages({ agent: 'ghost' }) })).toEqual([expect.stringContaining('"ghost" is not an id')]);
    expect(await problems({ stages: stages({ agent: 'dev', spares: ['tester'] }) })).toEqual([expect.stringContaining('spares[0] "tester" is not available')]);
  });

  it('условие человека нельзя выбросить, пересказать или выдать за своё', async () => {
    const lost = (text: string) => [expect.stringContaining(`word for word, with "author": "human": "${text}"`)];
    expect(await problems({}, ['Filters stay', 'Only for authors'])).toEqual(lost('Only for authors'));
    expect(await problems({ criteria: [{ text: 'Filters are kept', author: 'human' }] }, ['Filters stay'])).toEqual(lost('Filters stay'));
    expect(await problems({ criteria: [{ text: 'Filters stay', author: 'team' }] }, ['Filters stay'])).toEqual(lost('Filters stay'));
  });

  it('неверную форму называет сама сдача: здесь на ней не падаем', async () => {
    for (const output of [undefined, null, 'text', { title: 1 }, { ...proposal(), stages: [{}] }]) expect(await orchestrator.problems('/project', output, ['x'])).toEqual([]);
    expect(ready).not.toHaveBeenCalled();
  });
});

it('имён вендоров в файле нет', () => {
  expect(readFileSync(new URL('./orchestrator.ts', import.meta.url), 'utf8')).not.toMatch(/claude|codex|qwen|kimi|grok|opencode|\bglm\b|openai|anthropic|gemini/i);
});

describe('вопрос разбора', () => {
  const ask = (question: string, said = 'Keep the filters') => orchestrator.questionProblems('/project', question, said);

  it('выбирать готового агента человека не просят', async () => {
    library = [agent('builder', 'one', { name: 'Разработчик' }), agent('checker', 'one', { name: 'Проверяющий' })];
    const refused = [expect.stringContaining('you do')];
    expect(await ask('Можно назначить checker (One) на test, если builder того же вендора?')).toEqual(refused);
    expect(await ask('Кто проверит: проверяющий?')).toEqual(refused);
  });

  it('спросить можно о деле, о неготовом агенте и о том, кого назвал человек', async () => {
    expect(await ask('Which filters: all or only the saved ones?')).toEqual([]);
    expect(await ask('Should the device idle?')).toEqual([]);
    expect(await ask('May tester check it instead of dev?', 'Let dev check it')).toEqual([]);
    busy = { large: { reason: 'setup', text: 'Sign in first' } };
    expect(await ask('tester is not available. Take dev?')).toEqual([]);
  });
});
