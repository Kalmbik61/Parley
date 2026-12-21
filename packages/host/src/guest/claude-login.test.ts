import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

it('reads the keychain item of the default folder before the credentials file, as Claude Code does on macOS', async () => {
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await writeFile(path.join(home, '.claude', '.credentials.json'), item('synthetic-stale-file', 1));
  const keychain = vi.fn(async () => item('synthetic-keychain-access'));
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, keychain, {})).toBe('synthetic-keychain-access');
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials');
  // No item: the file answers, here with its own expiry.
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, async () => null, {})).rejects.toThrow('expired');
});

it('follows CLAUDE_CONFIG_DIR of the default entry to its hashed item and folder', async () => {
  const keychain = vi.fn(async () => null);
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, keychain, { CLAUDE_CONFIG_DIR: '/synthetic/claude-config' })).toBeNull();
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials-ec0cdc61');
});

it('treats an empty CLAUDE_CONFIG_DIR as unset and falls back to the file when the keychain fails', async () => {
  const keychain = vi.fn(async () => null);
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, keychain, { CLAUDE_CONFIG_DIR: '' })).toBeNull();
  expect(keychain).toHaveBeenCalledWith('Claude Code-credentials');
  const locked = async () => { throw new Error('synthetic keychain timeout'); };
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, locked, {})).rejects.toThrow('synthetic keychain timeout');
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await writeFile(path.join(home, '.claude', '.credentials.json'), item('synthetic-file-access'));
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, locked, {})).toBe('synthetic-file-access');
});

it.each([false, true])('reads the item of the account folder by the first 8 hex digits of its SHA-256, never the main one (link %s)', async link => {
  const entry = accountProviderEntry({ kind: 'claude-account', id: 'custom-synthetic-account', label: 'Synthetic account', link }, PROVIDERS, '/synthetic');
  expect(entry.runner.configDir).toBe('/synthetic/providers/custom-synthetic-account');
  const keychain = vi.fn(async () => item('synthetic-account-access'));
  expect(await guestClaudeFileToken(entry, home, keychain, { CLAUDE_CONFIG_DIR: '/synthetic/other' })).toBe('synthetic-account-access');
  expect(keychain.mock.calls).toEqual([['Claude Code-credentials-69967a85']]);
});

it('keeps the absent, signed-out and expired keychain answers apart', async () => {
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, async () => null, {})).toBeNull();
  expect(await guestClaudeFileToken(PROVIDERS.claude, home, async () => JSON.stringify({}), {})).toBeNull();
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, async () => item('synthetic-old', 1), {})).rejects.toThrow('expired');
  await expect(guestClaudeFileToken(PROVIDERS.claude, home, async () => 'not json', {})).rejects.toThrow('invalid');
});

// The machine's login keychain: only in the live run (a locked keychain would wait for its unlock prompt).
it.runIf(process.platform === 'darwin' && process.env.PARLEY_GUEST_CLI_LIVE === '1')('reads no item for a service that does not exist (macOS security exit 44)', async () => {
  expect(await readClaudeKeychain(`Parley synthetic absent ${process.pid}-${Date.now()}`)).toBeNull();
});
