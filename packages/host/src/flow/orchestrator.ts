/**
 * Оркестратор (спецификация движка 2026-12-25, §3, §5.4; план 2026-12-24, §7.2, §7.9; задача 7.4б): кого ему предложить и
 * что из его ответа принять. Модель только предлагает, права на выбор остаются у хоста: агент — из библиотеки и готов к
 * работе, тесты и ревью на месте, условия человека целы. Имён вендоров здесь нет, они приходят из реестра.
 */
import {
  DEFAULT_FLOW_SETTINGS, FLOW_CHANGE_STAGES, loadProviders, parseFlowSubmission, type FlowBriefAgent, type FlowProposalContent, type ParleyAgent, type ParsedAgent, type TaskFlowSettings,
} from '@parley/core';
import { hostText, type HostText } from '../host-text.js';
import type { FlowAgentChoice, FlowAgentProblem } from './ready.js';

/** Встроенный Оркестратор: он есть всегда, а от агента библиотеки берёт только вендора и модель. */
export const FLOW_ORCHESTRATOR = 'Orchestrator';

export interface FlowOrchestratorDeps {
  ready(projectPath: string, choice: FlowAgentChoice): Promise<FlowAgentProblem | null>;
  readAgent(stem: string): Promise<ParsedAgent | null>;
  listAgents(): Promise<{ agents: ParleyAgent[] }>;
}
export type FlowAgent = Omit<ParleyAgent, 'hash' | 'provider'> & { hash: string | null; provider: string };
type Problem = { problem: HostText | string };

export const english = (text: HostText | string): string => (typeof text === 'string' ? text : text.english);

/** Назван ли агент в тексте: ID или имя целым словом. */
const names = (text: string, { stem, name }: Pick<ParleyAgent, 'stem' | 'name'>): boolean => [stem, name]
  .some((word) => new RegExp(`(?<![\\p{L}\\p{N}_-])${word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'iu').test(text));

export function createFlowOrchestrator(deps: FlowOrchestratorDeps) {
  const settle = async (projectPath: string, agent: ParleyAgent, ready: FlowOrchestratorDeps['ready']): Promise<{ agent: FlowAgent } | Problem> => {
    if (agent.provider === undefined) return { problem: hostText('flowAgentProvider', { agent: agent.name }) };
    const problem = await ready(projectPath, { provider: agent.provider, model: agent.model ?? null, permissionMode: 'ask' });
    return problem === null ? { agent: { ...agent, provider: agent.provider } } : { problem: problem.text };
  };
  /** Агент из файла: чем его запускать или почему нельзя. */
  async function choose(projectPath: string, stem: string): Promise<{ agent: FlowAgent } | Problem> {
    const parsed = await deps.readAgent(stem);
    return parsed?.status === 'valid' ? settle(projectPath, parsed.agent, deps.ready) : { problem: hostText('flowAgentMissing', { agent: stem }) };
  }
  /** Вся библиотека с готовностью. Вендора с одной моделью спрашиваем один раз: проверка запускает его CLI. */
  async function library(projectPath: string, vendors: readonly string[] | null = null): Promise<{ agent: ParleyAgent; problem: HostText | string | null }[]> {
    const asked = new Map<string, Promise<FlowAgentProblem | null>>();
    const ready: FlowOrchestratorDeps['ready'] = (at, choice) => {
      const key = JSON.stringify([choice.provider, choice.model]);
      const answer = asked.get(key) ?? deps.ready(at, choice);
      asked.set(key, answer);
      return answer;
    };
    const { agents } = await deps.listAgents();
    return Promise.all(agents.map(async (agent) => {
      // Вендора, которого человек исключил в настройках Flow, не предлагаем и не проверяем.
      if (agent.provider !== undefined && vendors !== null && !vendors.includes(agent.provider)) return { agent, problem: hostText('flowVendorOff', { agent: agent.name }) };
      const found = await settle(projectPath, agent, ready);
      return { agent, problem: 'problem' in found ? found.problem : null };
    }));
  }

  return {
    choose,
    /** Чем запустить разбор и из кого Оркестратору выбирать; `stem` — разбор поручили этому агенту. */
    async lead(projectPath: string, stem: string | null, settings: Pick<TaskFlowSettings, 'provider' | 'model' | 'vendors'> = DEFAULT_FLOW_SETTINGS): Promise<Problem | { agent: FlowAgent; roster: FlowBriefAgent[] }> {
      const all = await library(projectPath, settings.vendors);
      const registry = await loadProviders();
      const roster = all.map(({ agent: { stem: id, name, description, provider = '', role }, problem }): FlowBriefAgent => ({
        id, name, description, vendor: Object.hasOwn(registry, provider) ? registry[provider]!.label : provider, ...(role === undefined ? {} : { role }), unavailable: problem && english(problem),
      }));
      if (stem !== null) {
        const chosen = await choose(projectPath, stem);
        return 'problem' in chosen ? chosen : { ...chosen, roster };
      }
      const free = all.find(({ problem }) => problem === null);
      if (free === undefined) return { problem: all.find(({ agent }) => agent.provider !== undefined)?.problem ?? hostText('flowNoAgents') };
      const own = settings.provider === null ? null : { provider: settings.provider, ...(settings.model === null ? {} : { model: settings.model }) };
      if (own !== null) {
        const problem = await deps.ready(projectPath, { provider: own.provider, model: own.model ?? null, permissionMode: 'ask' });
        if (problem !== null) return { problem: problem.text };
      }
      // Роль у Оркестратора своя: чужая инструкция («ты пишешь код») ему мешала бы.
      // Модель агента к чужому вендору не относится.
      const { model, ...base } = free.agent as FlowAgent;
      return { agent: { ...base, ...(own ?? (model === undefined ? {} : { model })), stem: FLOW_ORCHESTRATOR, hash: null, instructions: '' }, roster };
    },
    /**
     * Почему предложение принять нельзя — словами для его автора, он и исправит. Неверную форму называет сама сдача.
     * `kept` — условия, которые дал человек; `implement` — человек уже решил менять проект.
     */
    async problems(projectPath: string, output: unknown, kept: readonly string[],
      { vendors = null, approvePlan = false, discussBeforePlan = false, implement = false }: { vendors?: readonly string[] | null; approvePlan?: boolean; discussBeforePlan?: boolean; implement?: boolean } = {}): Promise<string[]> {
      if (!parseFlowSubmission({ stage: 'parse', output, criteria: [] }).ok) return [];
      const { route, criteria, stages } = output as FlowProposalContent;
      const errors = kept.filter((text) => !criteria.some((one) => one.author === 'human' && one.text.trim() === text.trim()))
        .map((text) => `output.criteria must keep the person's criterion word for word, with "author": "human": ${JSON.stringify(text)}.`);
      if (implement && route !== 'change') errors.push('output.route must be "change": the person has read the findings and asked to carry them out.');
      else if (route === (discussBeforePlan ? 'change' : 'analysis-change')) {
        errors.push(discussBeforePlan ? 'output.route must be "analysis-change", with "discuss" two or three times before the other stages: the person wants the change discussed before it is planned.'
          : 'output.route must be "change" or "analysis": the person did not ask to discuss the change before the plan.');
      }
      // `split` и `report` выбирает Оркестратор; без `plan` обойтись нельзя, только если его утверждают или перед ним обсуждают.
      for (const stage of (route === 'analysis' ? [] : FLOW_CHANGE_STAGES).filter((one) => one !== 'split' && one !== 'report' && (one !== 'plan' || approvePlan || discussBeforePlan))) {
        if (!stages.some((one) => one.stage === stage)) errors.push(`output.stages must include "${stage}". Only the person can remove a stage, and they do it before the start.`);
      }
      const all = new Map((await library(projectPath, vendors)).map(({ agent, problem }) => [agent.stem, problem]));
      stages.forEach(({ agent, spares, namedByHuman }, i) => {
        [agent, ...spares].forEach((id, j) => {
          const at = `output.stages[${i}].${j === 0 ? 'agent' : `spares[${j - 1}]`}`;
          const problem = all.get(id);
          if (problem === undefined) errors.push(`${at} "${id}" is not an id from the list of agents.`);
          // Названного человеком не подменяем и не отвергаем: почему он не готов, человек увидит до Start.
          else if (problem !== null && !(j === 0 && namedByHuman)) errors.push(`${at} "${id}" is not available: ${english(problem)}`);
          if (j > 0 && [agent, ...spares].indexOf(id) < j) errors.push(`${at} repeats "${id}".`);
        });
      });
      return errors;
    },
    /**
     * Почему вопрос разбора не для человека: он предлагает выбрать агента, а выбирает сам разбор. Спросить можно, если агент
     * не готов или человек сам назвал его в `said`.
     */
    async questionProblems(projectPath: string, question: string, said: string): Promise<string[]> {
      const asked = (await deps.listAgents()).agents.filter((agent) => names(question, agent));
      if (asked.length === 0 || asked.some((agent) => names(said, agent))) return [];
      if ((await Promise.all(asked.map(({ stem }) => choose(projectPath, stem)))).some((one) => 'problem' in one)) return [];
      return ['The person does not choose between the agents, you do. Take the one whose description fits best, say in `why` what is not ideal about it, for example the same vendor as the developer, and hand in your proposal. If your question is about something else, send it again and it will reach the person.'];
    },
  };
}
