import { describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { agentRunBlockText, agentRunReason, createAgentRunReady } from './run-ready.js';

const claude: ProviderEntry = PROVIDERS.claude;
const opencode: ProviderEntry = PROVIDERS.opencode;
const custom: ProviderEntry = { ...PROVIDERS.claude, runner: { ...PROVIDERS.claude.runner, command: 'my-claude' } };

function setup(notReady: string | null = null) {
  const ready = vi.fn(async () => notReady);
  return { ready, check: createAgentRunReady({ ready }) };
}

describe('agentRunReady', () => {
  it('готовый поддерживаемый провайдер разрешён; версию никто не спрашивает', async () => {
    for (const entry of [claude, PROVIDERS.codex, PROVIDERS.kimi, PROVIDERS.qwen, PROVIDERS.glm]) {
      expect(await setup().check(entry), entry.id).toBeNull();
    }
  });

  it('причина обычной готовности — как есть', async () => {
    expect(await setup('Add a key first').check(claude)).toBe('Add a key first');
  });

  it('unsupported и custom-command отвечают сразу, без вопроса о готовности', async () => {
    for (const [entry, block] of [[opencode, 'unsupported'], [custom, 'custom-command']] as const) {
      const { check, ready } = setup('Add a key first');
      expect(await check(entry), entry.id).toBe(agentRunBlockText(entry, block));
      expect(agentRunReason(entry, null)).toBe(agentRunBlockText(entry, block));
      expect(ready).not.toHaveBeenCalled();
      expect(agentRunBlockText(entry, block)).not.toMatch(/[А-Яа-яЁё]/);
    }
  });
});
