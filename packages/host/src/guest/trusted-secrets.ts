import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OWN_SECRETS_FILE } from '../agents-copy/own-copy.js';
import { OWN_SECRET_MIN_LENGTH, secretLines } from '../own-sandbox/run.js';

const SECRET_NAME = /(API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|_TOKEN|SECRET|PASSWORD|CAPABILITY)$/i;

/** The values of the launch environment that must never reach a published branch: provider keys and the hook token. */
export function trustedSecrets(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env).filter(([name, value]) => SECRET_NAME.test(name) && value !== undefined)
    .flatMap(([, value]) => secretLines(value!))
    .filter(value => value.length >= OWN_SECRET_MIN_LENGTH && !/[\r\n\0]/.test(value));
  return [...new Set(values)];
}

/**
 * The secrets file of a trusted guest attempt, in the format the publish scan reads (`own-secrets`, one value per line).
 * The sandboxed run writes the same file; a trusted guest has no sandbox, so the launch writes it from its environment.
 */
export async function writeTrustedSecrets(attempt: string, env: NodeJS.ProcessEnv): Promise<void> {
  const file = path.join(attempt, OWN_SECRETS_FILE);
  const secrets = trustedSecrets(env);
  await rm(file, { force: true });
  await writeFile(file, secrets.length === 0 ? '' : `${secrets.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
}
