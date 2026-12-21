import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OWN_SECRETS_FILE } from '../agents-copy/own-copy.js';
import { OWN_SECRET_MIN_LENGTH, secretLines } from '../own-sandbox/run.js';

// Names that hold a secret anywhere in them (a cloud `AWS_SECRET_ACCESS_KEY`, a `STRIPE_SECRET_KEY`, a `DEPLOY_PRIVATE_KEY`), and
// the connection strings that carry a password. Over-matching costs only an answer withheld or a branch held for a look.
const SECRET_NAME = /(API_?KEY|ACCESS_?KEY|SECRET|PRIVATE_?KEY|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CAPABILITY|SIGNING_?KEY|ENCRYPTION_?KEY|(^|_)(DATABASE|DB|REDIS|MONGO\w*|POSTGRES\w*|MYSQL|AMQP|BROKER|SENTRY)_(URL|URI|DSN)$|_DSN$)/i;
// A value that is a secret whatever its variable is called: a URL with a password, a well-known key prefix.
const SECRET_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@|^(sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,})$/;

/** The values of the launch environment that must never reach a published branch: provider keys and the hook token. */
export function trustedSecrets(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env).filter(([name, value]) => value !== undefined && (SECRET_NAME.test(name) || SECRET_VALUE.test(value)))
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
