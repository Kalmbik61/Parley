import path from 'node:path';
import { userInfo } from 'node:os';
import { claudeTokenAdapter, type ProviderEntry } from '@parley/core';
import { ownLoginText } from '../own-sandbox/login.js';
import { OwnLoginError } from '@parley/core';

/** Read only the selected file-backed sign-in; refresh credentials never enter the guest sandbox. */
export async function guestClaudeFileToken(entry: ProviderEntry, home = userInfo().homedir): Promise<string | null> {
  const folder = entry.account?.link === false ? entry.runner.configDir : path.join(home, '.claude');
  if (!folder) return null;
  try {
    return await ownLoginText(claudeTokenAdapter, { from: path.join(folder, '.credentials.json'), to: 'unused',
      prepare(text, now) {
        let value: { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
        try { value = JSON.parse(text); } catch { throw new OwnLoginError('unsupported', 'The selected Claude sign-in file is invalid'); }
        const login = value?.claudeAiOauth;
        if (typeof login?.accessToken !== 'string' || login.accessToken === '') throw new OwnLoginError('missing', 'The selected Claude account is signed out');
        if (typeof login.expiresAt !== 'number' || login.expiresAt <= now) throw new OwnLoginError('expired', 'The selected Claude sign-in token has expired; sign in again locally');
        return login.accessToken;
      },
    }, { home, env: {} });
  } catch (error) {
    if (error instanceof OwnLoginError && error.problem === 'missing') return null;
    throw error;
  }
}
