import { expect, it } from 'vitest';
import { PROVIDERS } from '@parley/core';
import { guestSandboxAdapter } from './adapters.js';

it('keeps a selected Codex API-key connection on its API host without converting it to a subscription', () => {
  const adapter = guestSandboxAdapter(PROVIDERS.codex, null)!;
  const copied = JSON.parse(adapter.login.files('/synthetic-home')[0]!.prepare!('{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic-codex-key"}', Date.now()));
  expect(copied).toEqual({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic-codex-key' });
  expect(adapter.proxy.domains).toEqual(['api.openai.com']);
});

it('copies only the selected OpenCode integration and removes refresh authority', () => {
  const adapter = guestSandboxAdapter(PROVIDERS.opencode, 'openai/synthetic-model')!;
  const file = adapter.login.files('/synthetic-home')[0]!;
  const copied = JSON.parse(file.prepare!(JSON.stringify({ openai: { type: 'oauth', access: 'synthetic-access', refresh: 'synthetic-refresh' },
    unrelated: { key: 'synthetic-other-secret' } }), Date.now()));
  expect(copied).toEqual({ openai: { type: 'oauth', access: 'synthetic-access', refresh: '' } });
  expect(adapter.proxy.domains).toEqual(['api.openai.com', 'chatgpt.com']);
  expect(adapter.env({ state: '/synthetic-state', home: '/synthetic-state/home' }).XDG_DATA_HOME).toBe('/synthetic-state/data');
  expect(adapter.secretEnv).toEqual(['OPENCODE_PASSWORD']);
  const env = adapter.env({ state: '/synthetic-state', home: '/synthetic-state/home' });
  expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
  expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({ provider: { openai: {} } });
  expect(env.OPENCODE_PASSWORD).toBeUndefined();
});

it('does not guess an OpenCode account or allow a private endpoint', () => {
  expect(() => guestSandboxAdapter(PROVIDERS.opencode, null)).toThrow('provider/model');
  const entry = { ...PROVIDERS.opencode, runner: { ...PROVIDERS.opencode.runner, env: {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { synthetic: { options: { baseURL: 'http://127.0.0.1:3456' } } } }),
  } } };
  expect(() => guestSandboxAdapter(entry, 'synthetic/model')).toThrow('public HTTPS');
});

it('isolates the Grok profile and excludes refresh tokens', () => {
  const adapter = guestSandboxAdapter(PROVIDERS.grok, null)!;
  expect(adapter.env({ state: '/synthetic-state', home: '/synthetic-state/home' }).GROK_HOME).toBe('/synthetic-state/grok');
  const copied = adapter.login.files('/synthetic-home')[0]!.prepare!('{"access_token":"synthetic-access","refresh_token":"synthetic-refresh"}', Date.now());
  expect(copied).not.toContain('synthetic-refresh');
  expect(adapter.proxy.domains).toContain('cli-chat-proxy.grok.com');
  expect(adapter.proxy.domains).not.toContain('auth.x.ai');
});
