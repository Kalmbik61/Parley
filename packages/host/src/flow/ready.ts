/**
 * Готов ли агент к этапу (спецификация движка 2026-12-25, §5.1, §8): спрашивается до Start и перед самим этапом. Причина —
 * для человека: что не так и что сделать. Имён вендоров здесь нет, всё решают запись реестра и ответы её адаптеров.
 */
import { flowLaunchProblem, loadProviders, type FlowPermissionMode, type FlowRunnerProblem, type ProviderEntry, type ProviderLimits } from '@parley/core';
import { hostText, type HostText } from '../host-text.js';
import { scheduledSessionProblem } from '../parley-agents/scheduled-session.js';

export interface FlowAgentChoice { provider: string; model: string | null; permissionMode: FlowPermissionMode }
/** `limit` кончится сам в `resetAt`, если время известно; `setup` исправляет человек. */
export type FlowAgentProblem = { reason: 'setup'; text: HostText | string } | { reason: 'limit'; text: HostText; resetAt: string | null };

export interface FlowReadyDeps {
  /** Обычная готовность провайдера: CLI на месте, ключ, вход. */
  ready(entry: ProviderEntry): Promise<string | null>;
  limits(provider: string): ProviderLimits | null;
  trust?: (entry: ProviderEntry, projectPath: string) => Promise<HostText | null>;
}

const RUNNER_TEXT: Record<FlowRunnerProblem, (provider: string, model: string) => HostText> = {
  prompt: (provider) => hostText('flowRunnerPrompt', { provider, slot: '{prompt}' }),
  mcp: (provider) => hostText('flowRunnerMcp', { provider, slot: '{mcpConfig}' }),
  model: (provider) => hostText('flowRunnerModel', { provider }),
  'model-name': (provider, model) => hostText('flowRunnerModelName', { provider, model }),
  mode: (provider) => hostText('flowRunnerMode', { provider }),
  settings: (provider) => hostText('flowRunnerSettings', { provider }),
};

export function createFlowReady({ ready, limits, trust = scheduledSessionProblem }: FlowReadyDeps) {
  return async (projectPath: string, choice: FlowAgentChoice): Promise<FlowAgentProblem | null> => {
    const setup = (text: HostText | string): FlowAgentProblem => ({ reason: 'setup', text });
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, choice.provider) ? registry[choice.provider] : undefined;
    if (entry === undefined) return setup(hostText('agentRunProviderUnknown', { provider: choice.provider }));
    const problem = await flowLaunchProblem(entry, choice, [projectPath]);
    if (problem !== null) return setup(RUNNER_TEXT[problem](entry.label, choice.model ?? ''));
    const notReady = await ready(entry);
    if (notReady !== null) return setup(notReady);
    if (await trust(entry, projectPath) !== null) return setup(hostText('flowSessionTrust', { provider: entry.label }));
    const known = limits(entry.id);
    const full = [known?.fiveHour, known?.week].filter((window) => window != null && window.usedPercent >= 100);
    if (full.length === 0) return null;
    // Свободно станет, когда сбросятся все занятые окна; хоть одно время неизвестно — неизвестно и общее.
    const resets = full.map((window) => window!.resetsAt);
    return { reason: 'limit', text: hostText('flowAgentLimit', { provider: entry.label }), resetAt: resets.some((at) => at === null) ? null : resets.sort().at(-1)! };
  };
}
