import type { ProviderEntry, WorkSession } from '@parley/core';
import { trustedSecrets } from '../guest/trusted-secrets.js';
import { providerLaunchEnv } from '../sessions/provider-env.js';

/**
 * The provider keys the conversation of a session may hold: of its provider now and of those it ran under before, whose
 * answers are still in the history. Rejects when a key cannot be read; a provider since removed has left none to look for.
 */
export async function conversationKeys(session: Pick<WorkSession, 'provider' | 'previousAgents'>,
  providers: Readonly<Record<string, ProviderEntry>>, secretOf: (entry: ProviderEntry) => Promise<string | null>): Promise<string[]> {
  const values: string[] = [];
  for (const id of new Set([session.provider, ...(session.previousAgents ?? []).map(agent => agent.provider)])) {
    const now = id === session.provider;
    const entry = providers[id];
    if (entry === undefined) { if (now) throw new Error('unknown provider'); continue; }
    const key = await secretOf(entry);
    if (now && key === null && entry.runner.secret !== undefined && entry.runner.keyOptional !== true) throw new Error('launch key unavailable');
    values.push(...trustedSecrets(providerLaunchEnv(entry, process.env, {}, key)));
  }
  return values;
}
