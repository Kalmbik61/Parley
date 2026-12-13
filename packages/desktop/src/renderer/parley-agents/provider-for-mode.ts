/** Какой провайдер получает агент выбранного режима: правило формы агента и принятия предложения после Describe it. */
import type { AgentMode } from '@parley/protocol';
import { defaultProvider } from '../lib/default-provider.js';
import type { ProviderInfo } from '../store/providers.js';

/** Старый хост без `agentModes` разрешал только `reads` через `agentRuns`. */
function modeOk(provider: ProviderInfo, mode: AgentMode): boolean {
  if (provider.agentModes !== undefined) return provider.agentModes[mode].ok;
  if (mode === 'reads') return provider.agentRuns === true;
  return false;
}

export function okProviders(providers: ProviderInfo[], mode: AgentMode): ProviderInfo[] {
  return providers.filter((provider) => modeOk(provider, mode));
}

/** Провайдер для выбранного режима: сохранённый, если подходит; иначе умолчание окна; иначе первый подходящий. */
export function providerForMode(
  providers: ProviderInfo[],
  mode: AgentMode,
  savedProvider: string | undefined,
  lastProvider: string | null,
): string | undefined {
  const ok = okProviders(providers, mode);
  if (savedProvider !== undefined && ok.some((provider) => provider.id === savedProvider)) return savedProvider;
  const optionOk = ok.map((provider) => ({ id: provider.id, label: provider.label, available: provider.available }));
  const windowDefault = defaultProvider(optionOk, lastProvider);
  if (windowDefault !== null) return windowDefault;
  return ok[0]?.id;
}
