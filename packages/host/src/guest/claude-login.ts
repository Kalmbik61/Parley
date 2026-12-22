import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import { claudeConfigDirFor, claudeTokenAdapter, type ProviderEntry } from '@parley/core';
import { ownLoginText } from '../own-sandbox/login.js';
import { OwnLoginError } from '@parley/core';

const exec = promisify(execFile);

/** Claude Code's keychain item text for `service`, or `null` when there is none (macOS only). */
export type ClaudeKeychain = (service: string) => Promise<string | null>;

/** Reads the item the way Claude Code does: account `$USER`, password printed by `security -w`. */
export const readClaudeKeychain: ClaudeKeychain = async service => {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-a', process.env.USER || userInfo().username, '-s', service, '-w'], { timeout: 10_000, killSignal: 'SIGKILL' });
    return stdout.trim();
  } catch (error) {
    // Only the exit code is reported: stdout and stderr of `security` may carry the secret.
    const { code, killed } = error as { code?: unknown; killed?: unknown };
    // 44 — errSecItemNotFound: this folder was never signed in on this Mac.
    if (code === 44) return null;
    if (killed === true) throw new OwnLoginError('unsupported', 'The macOS keychain did not answer within 10 seconds; unlock it or allow access to the Claude sign-in');
    throw new OwnLoginError('unsupported', `Parley could not read the Claude sign-in from the macOS keychain (security exit ${typeof code === 'number' ? code : 'unknown'})`);
  }
};

/**
 * Read only the selected sign-in, where Claude Code keeps it for the folder the ordinary launch gives it (`CLAUDE_CONFIG_DIR`):
 * on macOS the keychain item first, then the credentials file. Only the access token leaves; refresh credentials never enter
 * the guest sandbox.
 */
export async function guestClaudeFileToken(
  entry: ProviderEntry, home = userInfo().homedir, keychain: ClaudeKeychain = async () => null, env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  // An empty CLAUDE_CONFIG_DIR is unset for Claude Code too.
  const configDir = claudeConfigDirFor(entry, env) || undefined;
  const prepare = (text: string, now: number): string => {
    let value: { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
    try { value = JSON.parse(text); } catch { throw new OwnLoginError('unsupported', 'The selected Claude sign-in is invalid'); }
    const login = value?.claudeAiOauth;
    if (typeof login?.accessToken !== 'string' || login.accessToken === '') throw new OwnLoginError('missing', 'The selected Claude account is signed out');
    if (typeof login.expiresAt !== 'number' || login.expiresAt <= now) throw new OwnLoginError('expired', 'The selected Claude sign-in token has expired; sign in again locally');
    return login.accessToken;
  };
  const missing = (error: unknown): null => {
    if (error instanceof OwnLoginError && error.problem === 'missing') return null;
    throw error;
  };
  // Claude Code names the item after CLAUDE_CONFIG_DIR: the first 8 hex digits of its SHA-256; none without the variable.
  let failure: unknown;
  const item = await keychain(`Claude Code-credentials${configDir === undefined ? '' : `-${createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`}`)
    .catch((error: unknown) => { failure = error; return null; });
  if (item !== null) {
    const token = (() => { try { return prepare(item, Date.now()); } catch (error) { return missing(error); } })();
    if (token !== null) return token;
  }
  const from = path.join(configDir ?? path.join(home, '.claude'), '.credentials.json');
  const token = await ownLoginText(claudeTokenAdapter, { from, to: 'unused', prepare }, { home, env: {} }).catch(missing);
  // A keychain that did not answer, like Claude Code, falls back to the file; without one its reason is the answer.
  if (token === null && failure !== undefined) throw failure;
  return token;
}
