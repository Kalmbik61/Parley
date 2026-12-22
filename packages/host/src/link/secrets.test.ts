import { expect, it } from 'vitest';
import type { AgentBinding, ProviderEntry } from '@parley/core';
import { conversationKeys } from './secrets.js';

const entry = (id: string): ProviderEntry => ({
  id, title: id, family: 'claude', runner: { command: 'claude', secret: id, env: { ANTHROPIC_AUTH_TOKEN: '{secret}' } },
} as unknown as ProviderEntry);
const ran = (provider: string) => ({ provider } as AgentBinding);
const keys: Record<string, string> = { first: 'synthetic-key-of-first', second: 'synthetic-key-of-second' };

it('names the keys of every provider whose answers are in the conversation', async () => {
  const providers = { first: entry('first'), second: entry('second'), unrelated: entry('unrelated') };
  const secretOf = async ({ id }: ProviderEntry) => { if (keys[id] === undefined) throw new Error('unreadable'); return keys[id]; };
  // Nothing of the earlier launches is in memory after a restart of Host: only the map tells whose keys to look for.
  const found = await conversationKeys({ provider: 'second', previousAgents: [ran('first'), ran('second'), ran('removed')] }, providers, secretOf);
  expect(found).toEqual(expect.arrayContaining([keys['first'], keys['second']]));
  await expect(conversationKeys({ provider: 'second', previousAgents: [ran('unrelated')] }, providers, secretOf)).rejects.toThrow('unreadable');
});

it('refuses without the key of the provider now, and goes on without a deleted earlier one', async () => {
  const providers = { first: entry('first'), second: entry('second') };
  const secretOf = async ({ id }: ProviderEntry) => id === 'second' ? keys['second']! : null;
  await expect(conversationKeys({ provider: 'first' }, providers, secretOf)).rejects.toThrow('launch key unavailable');
  await expect(conversationKeys({ provider: 'gone' }, providers, secretOf)).rejects.toThrow('unknown provider');
  expect(await conversationKeys({ provider: 'second', previousAgents: [ran('first')] }, providers, secretOf)).toContain(keys['second']);
});
