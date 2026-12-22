import { expect, it } from 'vitest';
import { applyAgentSwitch, PREVIOUS_AGENTS_MAX, type ProviderEntry, type WorkMap, type WorkSession } from '@parley/core';
import { conversationKeys, conversationProviders } from './secrets.js';

const entry = (id: string): ProviderEntry => ({
  id, title: id, family: 'claude', runner: { command: 'claude', secret: id, env: { ANTHROPIC_AUTH_TOKEN: '{secret}' } },
} as unknown as ProviderEntry);
const keys: Record<string, string> = { first: 'synthetic-key-of-first', second: 'synthetic-key-of-second' };

it('names the keys of every provider whose answers are in the conversation', async () => {
  const providers = { first: entry('first'), second: entry('second'), unrelated: entry('unrelated') };
  const secretOf = async ({ id }: ProviderEntry) => { if (keys[id] === undefined) throw new Error('unreadable'); return keys[id]; };
  // Nothing of the earlier launches is in memory after a restart of Host: only the map tells whose keys to look for.
  const found = await conversationKeys(['second', 'first', 'second', 'removed'], providers, secretOf);
  expect(found).toEqual(expect.arrayContaining([keys['first'], keys['second']]));
  await expect(conversationKeys(['second', 'unrelated'], providers, secretOf)).rejects.toThrow('unreadable');
});

it('refuses without the key of the provider now, and goes on without a deleted earlier one', async () => {
  const providers = { first: entry('first'), second: entry('second') };
  const secretOf = async ({ id }: ProviderEntry) => id === 'second' ? keys['second']! : null;
  await expect(conversationKeys(['first'], providers, secretOf)).rejects.toThrow('launch key unavailable');
  await expect(conversationKeys(['gone'], providers, secretOf)).rejects.toThrow('unknown provider');
  expect(await conversationKeys(['second', 'first'], providers, secretOf)).toContain(keys['second']);
});

it('remembers a provider the short list of earlier agents has dropped: its answers are still in the history', () => {
  const session = { id: 's-01', provider: 'first', providerSessionId: 'conversation-0', startedAt: '2026-01-01T00:00:00.000Z' } as WorkSession;
  let map = { sessions: [session] } as WorkMap;
  for (let turn = 1; turn <= PREVIOUS_AGENTS_MAX + 1; turn++) {
    const now = map.sessions[0]!;
    map = applyAgentSwitch(map, 's-01', { provider: turn % 2 === 0 ? 'third' : 'second' }, {
      provider: now.provider, model: null, effort: null, providerSessionId: now.providerSessionId, startedAt: null,
      endedAt: `2026-01-01T00:${String(turn).padStart(2, '0')}:00.000Z`, reason: 'manual', requestedBy: 'human', carried: 'handover',
    }, `rev-${turn}`);
    map.sessions[0]!.providerSessionId = `conversation-${turn}`;
  }
  const switched = map.sessions[0]!;
  expect(switched.previousAgents!.map(({ provider }) => provider)).not.toContain('first');
  const ids = conversationProviders(switched);
  expect(ids[0]).toBe(switched.provider);
  expect(ids).toContain('first');
});
