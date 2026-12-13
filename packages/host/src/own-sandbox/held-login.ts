/** Входы, которые держит хост (задача 12.8): чтение файла человека, служебное обновление и раздача запускам — вместе. */

import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { OwnLoginError, type OwnCliAdapter, type OwnLoginAccount } from '@parley/core';
import type { Log } from '../log.js';
import { readHeldLogin, type OwnLoginContext } from './login.js';
import { createLoginKeeper, type HeldLogin, type LoginKeeperOptions, type LoginSource } from './login-keeper.js';
import { renewLogin, sweepLoginHomes } from './login-renew.js';

export interface HeldLogins {
  /** Вход годится и свеж; нужно — обновляет. Вызывается до создания копии проекта. Не годится — `OwnLoginError`. */
  ensure(adapter: OwnCliAdapter, cli: string): Promise<void>;
  /** Вход для запуска и слежение до `release`. */
  hold(adapter: OwnCliAdapter, cli: string, deliver: (login: HeldLogin) => Promise<void>): Promise<{ login: HeldLogin; account: OwnLoginAccount; release(): void }>;
  stop(): void;
}

export interface HeldLoginsOptions extends Omit<LoginKeeperOptions, 'now'> {
  /** Папка служебных домов: в папке состояния хоста. */
  root: string;
  context: OwnLoginContext;
  log: Log;
  /** Сеть и корни подставного сервера в тестах. */
  extraEnv?: () => Readonly<Record<string, string>>;
  extraProfile?: string;
}

/**
 * Та ли установка CLI, на которую рассчитаны профили: сама программа стоит по пути `install` или команда — короткий сценарий
 * установщика, который зовёт её по полному пути.
 */
async function knownInstall(cli: string, install: string): Promise<boolean> {
  const program = await realpath(cli);
  if (program.endsWith(install)) return true;
  return (await stat(program)).size <= 4096 && (await readFile(program, 'utf8')).split(/['"\s]/).some(word => word.endsWith(install));
}

export function createHeldLogins(options: HeldLoginsOptions): HeldLogins {
  const { root, context, log, extraEnv, extraProfile } = options;
  const keeper = createLoginKeeper(options);
  // Остатки прошлых хостов: до первого обновления.
  const swept = sweepLoginHomes(root, log).catch((error: unknown) => log.warn('sign-in helper homes were not swept', { error: String(error) }));

  async function sourceOf(adapter: OwnCliAdapter, cli: string): Promise<{ source: LoginSource; account: OwnLoginAccount }> {
    const held = adapter.login.held;
    if (held === undefined) throw new Error(`own sandbox: ${adapter.provider} has no held sign-in`);
    const { account } = await readHeldLogin(adapter, held, context);
    return {
      account,
      source: {
        key: `${adapter.provider}:${path.basename(account.file)}`,
        read: async () => (await readHeldLogin(adapter, held, context, account.file)).login,
        renew: async () => {
          await swept;
          await renewLogin({ root, userHome: await realpath(context.home), held, account, cli, log, ...(extraEnv === undefined ? {} : { extraEnv: extraEnv() }), ...(extraProfile === undefined ? {} : { extraProfile }) });
        },
      },
    };
  }

  return {
    async ensure(adapter, cli) {
      const install = adapter.login.held?.install;
      if (install !== undefined && !await knownInstall(cli, install)) throw new OwnLoginError('install', `${cli} is not the supported installation`);
      await keeper.ensure((await sourceOf(adapter, cli)).source);
    },
    async hold(adapter, cli, deliver) {
      const { source, account } = await sourceOf(adapter, cli);
      return { ...await keeper.hold(source, deliver), account };
    },
    stop: () => keeper.stop(),
  };
}
