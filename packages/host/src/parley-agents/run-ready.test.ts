import { describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_MIN_VERSIONS, PROVIDERS } from '@parley/core';
import type { ProviderEntry } from '@parley/core';
import { agentRunBlockText, agentRunReason, createAgentRunReady } from './run-ready.js';

const claude: ProviderEntry = PROVIDERS.claude;
const opencode: ProviderEntry = PROVIDERS.opencode;
const custom: ProviderEntry = { ...PROVIDERS.claude, runner: { ...PROVIDERS.claude.runner, command: 'my-claude' } };
const MIN = AGENT_RUN_MIN_VERSIONS['claude'] as string;

function setup(over: { ready?: string | null; cached?: string | null; probed?: string | null } = {}) {
  const ready = vi.fn(async () => over.ready ?? null);
  const probe = vi.fn(async () => over.probed ?? null);
  const version = vi.fn(() => over.cached ?? null);
  return { ready, probe, version, check: createAgentRunReady({ ready, probe, version }) };
}

describe('agentRunReady', () => {
  it('поддерживаемый провайдер не готов: причина обычной готовности как есть, ни кэш версии, ни проба не спрашиваются', async () => {
    const { check, version, probe } = setup({ ready: 'Add a key first', cached: MIN });
    expect(await check(claude)).toBe('Add a key first');
    expect(version).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it('unsupported и custom-command отвечают сразу: готовность и проба не зовутся, кэш пуст или нет', async () => {
    for (const [entry, block] of [[opencode, 'unsupported'], [custom, 'custom-command']] as const) {
      for (const cached of [null, MIN]) {
        const { check, ready, probe } = setup({ cached, ready: 'Add a key first' });
        expect(await check(entry), `${entry.id} ${String(cached)}`).toBe(agentRunBlockText(entry, block));
        expect(ready).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
      }
    }
  });

  it('версия не ниже минимума из core — запуск разрешён', async () => {
    expect(await setup({ cached: MIN }).check(claude)).toBeNull();
    expect(await setup({ cached: '9.9.9' }).check(claude)).toBeNull();
  });

  it('каждая причина agentRunBlock — свой английский текст, который говорит, что делать', async () => {
    expect(await setup({ cached: MIN }).check(opencode)).toBe(agentRunBlockText(opencode, 'unsupported'));
    expect(agentRunBlockText(opencode, 'unsupported')).toContain('cannot run agents without a person');
    expect(await setup({ cached: MIN }).check(custom)).toBe(agentRunBlockText(custom, 'custom-command'));
    expect(agentRunBlockText(custom, 'custom-command')).toContain('Use the built-in provider');
    const old = await setup({ cached: '2.0.0' }).check(claude);
    expect(old).toBe(`Update the ${claude.label} CLI to ${MIN} or newer to run agents without a person.`);
    const unknown = await setup().check(claude);
    expect(unknown).toBe(agentRunBlockText(claude, 'version-unknown'));
    expect(unknown).toContain('could not read');
    for (const text of [old, unknown, agentRunBlockText(opencode, 'unsupported'), agentRunBlockText(custom, 'custom-command')]) {
      expect(text).not.toMatch(/[А-Яа-яЁё]/);
    }
  });

  it('пустой кэш версии: один раз спрашивается проба; её ответ решает', async () => {
    const good = setup({ probed: MIN });
    expect(await good.check(claude)).toBeNull();
    expect(good.probe).toHaveBeenCalledTimes(1);
    expect(good.probe).toHaveBeenCalledWith('claude');
    const old = setup({ probed: '1.0.0' });
    expect(await old.check(claude)).toContain('Update the');
    expect(old.probe).toHaveBeenCalledTimes(1);
  });

  it('версия в кэше есть — пробу не зовут', async () => {
    const { check, probe } = setup({ cached: MIN, probed: '0.0.1' });
    await check(claude);
    expect(probe).not.toHaveBeenCalled();
  });

  it('проба не дала версии — отказ «version-unknown», а не пропуск', async () => {
    const { check, probe } = setup({ probed: null });
    expect(await check(claude)).toBe(agentRunBlockText(claude, 'version-unknown'));
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('agentRunReason (чистое решение по трём входам)', () => {
  it('разрешено: готов и версия не ниже минимума', () => {
    expect(agentRunReason(claude, null, MIN)).toBeNull();
    expect(agentRunReason(claude, null, '9.9.9')).toBeNull();
  });

  it('unsupported и custom-command — свои тексты, что бы ни пришло в готовности и версии', () => {
    for (const [entry, block] of [[opencode, 'unsupported'], [custom, 'custom-command']] as const) {
      for (const [notReady, version] of [[null, MIN], ['Add a key first', MIN], ['Add a key first', null], [null, null]] as const) {
        expect(agentRunReason(entry, notReady, version), `${entry.id} ${String(notReady)} ${String(version)}`).toBe(agentRunBlockText(entry, block));
      }
    }
  });

  it('готовность как есть, раньше версии: старая и неизвестная версия её не перекрывают', () => {
    for (const version of [MIN, '2.0.0', null]) expect(agentRunReason(claude, 'Add a key first', version)).toBe('Add a key first');
  });

  it('версия: неизвестная и старая — свои тексты', () => {
    expect(agentRunReason(claude, null, null)).toBe(agentRunBlockText(claude, 'version-unknown'));
    expect(agentRunReason(claude, null, '2.0.0')).toBe(agentRunBlockText(claude, 'version-old'));
  });

  it('createAgentRunReady отвечает тем же, что и чистая функция, на тех же входах', async () => {
    for (const entry of [claude, opencode, custom]) {
      for (const [ready, cached] of [[null, MIN], [null, '2.0.0'], [null, null], ['Add a key first', MIN]] as const) {
        const { check } = setup({ ready, cached });
        expect(await check(entry), `${entry.id} ${String(ready)} ${String(cached)}`).toBe(agentRunReason(entry, ready, cached));
      }
    }
  });
});
