import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountProviderEntry, PROVIDERS } from '@parley/core';
import { guestClaudeFileToken, readClaudeKeychain } from './claude-login.js';

let home = '';
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), 'parley-claude-login-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const item = (accessToken: string, expiresAt = Date.now() + 3600000) =>
  JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: 'synthetic-refresh-must-stay-local', expiresAt } });

it('reads the keychain item of the default folder when there is no credentials file', async () => {
  const keychain = vi.fn(async () => item('synthetic-keychain-access'));
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, keychain)).toBe('synthetic-keychain-access');
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials');
});

it('names the keychain item of a separate account folder by the first 8 hex digits of its SHA-256', async () => {
  const entry = accountProviderEntry({ kind: 'claude-account', id: 'custom-synthetic-account', label: 'Synthetic account', link: false }, PROVIDERS, '/synthetic');
  expect(entry.runner.configDir).toBe('/synthetic/providers/custom-synthetic-account');
  const keychain = vi.fn(async () => item('synthetic-account-access'));
  expect(await guestClaudeFileToken(entry, home, keychain)).toBe('synthetic-account-access');
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials-69967a85');
});

it('keeps the absent, signed-out and expired keychain answers apart', async () => {
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, async () => null)).toBeNull();
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, async () => JSON.stringify({}))).toBeNull();
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, async () => item('synthetic-old', 1))).rejects.toThrow('expired');
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, async () => 'not json')).rejects.toThrow('invalid');
});

it.runIf(process.platform === 'darwin')('reads no item for a service that does not exist (macOS security exit 44)', async () => {
  expect(await readClaudeKeychain(`Parley synthetic absent ${process.pid}-${Date.now()}`)).toBeNull();
});
