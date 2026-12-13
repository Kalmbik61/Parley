/**
 * Вход человека для запуска общей песочницы `own` (Р4 спеки, задача 12.7): файл читает хост вне песочницы, только на чтение
 * и строго. Что из него попадёт в копию, решает адаптер (`OwnLoginFile.prepare`).
 */

import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { OwnLoginError, type OwnCliAdapter, type OwnHeldLogin, type OwnLoginAccount, type OwnLoginFile } from '@parley/core';
import type { HeldLogin } from './login-keeper.js';

/** Файлы входа CLI — единицы килобайт; больше этого — не он. */
export const OWN_LOGIN_FILE_MAX = 256 * 1024;

export interface OwnLoginContext {
  /** Дом настоящего пользователя. Явный: тест не должен случайно прочитать настоящий вход. */
  home: string;
  /** Окружение хоста: переменная дома CLI (`login.homeEnv`). */
  env: NodeJS.ProcessEnv;
  now?: number;
}

/** Обычный файл с одним именем, по пути без ссылок ниже дома, в пределах размера. Открыт и проверен один и тот же файл. */
async function readStrict(file: string, home: string): Promise<string> {
  const base = path.basename(file);
  let handle;
  try {
    const expected = path.join(await realpath(home), path.relative(home, file));
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new OwnLoginError('unsafe', `${base} is not a regular file with a single name`);
    if (info.size > OWN_LOGIN_FILE_MAX) throw new OwnLoginError('unsafe', `${base} is too large for a sign-in file`);
    if (await realpath(file) !== expected) throw new OwnLoginError('unsafe', `the path of ${base} goes through a link`);
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if (error instanceof OwnLoginError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    if (code === 'ENOENT') throw new OwnLoginError('missing', `${base} is missing`);
    throw new OwnLoginError('unsafe', `${base} could not be read (${code})`);
  } finally {
    await handle?.close();
  }
}

/** Дом CLI перенесён переменной: вход лежал бы в другом месте. */
function assertDefaultHome(adapter: OwnCliAdapter, folder: string, context: OwnLoginContext): void {
  const moved = adapter.login.homeEnv === undefined ? undefined : context.env[adapter.login.homeEnv];
  if (moved !== undefined && moved !== '' && path.resolve(moved) !== folder) {
    throw new OwnLoginError('missing', `${adapter.login.homeEnv} moves the CLI home; Parley only reads the sign-in from the default one`);
  }
}

/** Текст копии одного файла входа; не годится — `OwnLoginError`. */
export async function ownLoginText(adapter: OwnCliAdapter, file: OwnLoginFile & { prepare: NonNullable<OwnLoginFile['prepare']> }, context: OwnLoginContext): Promise<string> {
  assertDefaultHome(adapter, path.dirname(file.from), context);
  return file.prepare(await readStrict(file.from, context.home), context.now ?? Date.now());
}

/**
 * Вход, который держит хост (12.8): учётная запись по файлам рядом и то, что из файла входа получит запуск. `expected` —
 * файл, с которым запуск начался: человек сменил учётную запись — её токен чужому запуску не отдаётся.
 */
export async function readHeldLogin(adapter: OwnCliAdapter, held: OwnHeldLogin, context: OwnLoginContext, expected?: string): Promise<{ account: OwnLoginAccount; login: HeldLogin }> {
  const folder = path.join(context.home, held.folder);
  assertDefaultHome(adapter, folder, context);
  const side: Record<string, string | undefined> = {};
  for (const name of held.side) {
    side[name] = await readStrict(path.join(folder, name), context.home).catch((error: unknown) => {
      if (error instanceof OwnLoginError && error.problem === 'missing') return undefined;
      throw error;
    });
  }
  const present = new Set<string>();
  for (const name of held.logins) {
    const problem = await readStrict(path.join(folder, name), context.home).then(held.prepare).then(() => null, (error: unknown) => {
      if (error instanceof OwnLoginError) return error.problem;
      throw error;
    });
    // Негодный по другой причине файл — всё же вход: выберут его — откажет чтение ниже.
    if (problem !== 'missing') present.add(name);
  }
  const account = held.account(side, context.env, present);
  if (expected !== undefined && account.file !== expected) throw new OwnLoginError('missing', 'the signed-in account has changed');
  const token = held.prepare(await readStrict(path.join(folder, account.file), context.home));
  return { account, login: { ...token, secrets: account.secrets } };
}

/** Годится ли вход запуску: до создания копии проекта. Ничего не пишет. */
export async function checkOwnLogin(adapter: OwnCliAdapter, context: OwnLoginContext): Promise<void> {
  for (const file of adapter.login.files(context.home)) {
    if (file.prepare !== undefined) await ownLoginText(adapter, { ...file, prepare: file.prepare }, context);
  }
  if (adapter.login.held !== undefined) await readHeldLogin(adapter, adapter.login.held, context);
}
