import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import { claudeTokenAdapter, type ProviderEntry } from '@parley/core';
import { ownLoginText } from '../own-sandbox/login.js';
import { OwnLoginError } from '@parley/core';

const exec = promisify(execFile);

/** Claude Code's keychain item text for `service`, or `null` when there is none (macOS only). */
export type ClaudeKeychain = (service: string) => Promise<string | null>;

/** Reads the item the way Claude Code itself does: account = the macOS user, password printed by `security -w`. */
export const readClaudeKeychain: ClaudeKeychain = async service => {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-a', userInfo().username, '-s', service, '-w'], { timeout: 30_000 });
    return stdout.trim();
  } catch (error) {
    // 44 — errSecItemNotFound: this folder was never signed in on this Mac.
    if ((error as { code?: unknown }).code === 44) return null;
    throw new OwnLoginError('unsupported', 'Parley could not read the Claude sign-in from the macOS keychain');
  }
};

/**
 * Read only the selected sign-in: its file or, when there is none, the keychain item Claude Code keeps on macOS for the same
 * folder. Only the access token leaves; refresh credentials never enter the guest sandbox.
 */
export async function guestClaudeFileToken(entry: ProviderEntry, home = userInfo().homedir, keychain: ClaudeKeychain = async () => null): Promise<string | null> {
  const separate = entry.account?.link === false;
  const folder = separate ? entry.runner.configDir : path.join(home, '.claude');
  if (!folder) return null;
  const prepare = (text: string, now: number): string => {
    let value: { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
    try { value = JSON.parse(text); } catch { throw new OwnLoginError('unsupported', 'The selected Claude sign-in is invalid'); }
    const login = value?.claudeAiOauth;
    if (typeof login?.accessToken !== 'string' || login.accessToken === '') throw new OwnLoginError('missing', 'The selected Claude account is signed out');
    if (typeof login.expiresAt !== 'number' || login.expiresAt <= now) throw new OwnLoginError('expired', 'The selected Claude sign-in token has expired; sign in again locally');
    return login.accessToken;
  };
  try {
    return await ownLoginText(claudeTokenAdapter, { from: path.join(folder, '.credentials.json'), to: 'unused', prepare }, { home, env: {} });
  } catch (error) {
    if (!(error instanceof OwnLoginError && error.problem === 'missing')) throw error;
  }
  // Claude Code names the item after its config folder: a separate folder adds the first 8 hex digits of its SHA-256.
  const text = await keychain(`Claude Code-credentials${separate ? `-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}` : ''}`);
  if (text === null) return null;
  try { return prepare(text, Date.now()); } catch (error) {
    if (error instanceof OwnLoginError && error.problem === 'missing') return null;
    throw error;
  }
}
