/**
 * Обновление короткого входа самим CLI человека, снаружи песочницы (задача 12.8): служебный запуск в своём доме, где папки
 * входа и блокировки — ссылки на настоящие. Блокировка у него общая с обычным CLI человека, а настройки человека он не
 * видит и не меняет.
 *
 * Qwen по ссылкам не ходит и обновляет вход в настоящем доме (задача 12.9, `renewInPlace`): писать туда ему даёт только
 * профиль, и пишет он один файл входа с блокировкой.
 *
 * Служебный дом — `<папка состояния хоста>/own-login/<случайное имя>/`: `home` (дом CLI со ссылками), `cwd` (пустая рабочая
 * папка), `links` (имена ссылок), `pid`, `output`. Агент его не видит: он вне проекта и папки попытки.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { SANDBOX_EXEC, type OwnHeldLogin, type OwnInPlaceRenewal, type OwnLinkedRenewal, type OwnLoginAccount } from '@parley/core';
import type { Log } from '../log.js';

/** После этого срока — предупреждение. Процесс не прерывается: обновление могло уйти на сервер, а новый вход — ещё не записаться. */
export const LOGIN_RENEW_WARN_MS = 4 * 60_000;
/** Дом без `pid` моложе этого на старте хоста не трогаем: служебный процесс мог только что начаться. */
export const LOGIN_HOME_GRACE_MS = 10 * 60_000;
const OUTPUT_POLL_MS = 200;
const OUTPUT_MAX = 64 * 1024;

export interface LoginRenewInput {
  /** Папка служебных домов. */
  root: string;
  /** Настоящий дом человека. */
  userHome: string;
  held: OwnHeldLogin;
  account: OwnLoginAccount;
  /** Программа CLI, абсолютный путь. */
  cli: string;
  log: Log;
  warnMs?: number;
  /** Сеть и корни подставного сервера в тестах. */
  extraEnv?: Readonly<Record<string, string>>;
  /** Ещё запреты профиля `renewInPlace` в тестах: наружу тест не ходит. */
  extraProfile?: string;
}

/**
 * Удаляет служебный дом: сначала снимает ссылки по именам и только потом папку — иначе удаление ушло бы в папки человека.
 * На месте ссылки оказалась папка — CLI мог записать новый вход в неё: дом остаётся. `false` — не удалён.
 */
export async function removeLoginHome(dir: string): Promise<boolean> {
  const names = await fs.readFile(path.join(dir, 'links'), 'utf8').then(text => JSON.parse(text) as string[], (error: NodeJS.ErrnoException) => {
    // Список пишется раньше ссылок: нет его — нет и их.
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    const link = path.join(dir, 'home', name);
    const info = await fs.lstat(link).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (info === null) continue;
    if (!info.isSymbolicLink()) return false;
    await fs.unlink(link);
  }
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

/** Остатки прошлых хостов. Служебный процесс, который ещё идёт, держит вход человека: его дом ждёт следующего раза. */
export async function sweepLoginHomes(root: string, log: Log, now = Date.now()): Promise<void> {
  const names = await fs.readdir(root).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      const info = await fs.lstat(dir);
      if (!info.isDirectory()) continue;
      const pid = Number(await fs.readFile(path.join(dir, 'pid'), 'utf8').catch(() => ''));
      if (pid > 0 ? alive(pid) : now - info.mtimeMs < LOGIN_HOME_GRACE_MS) continue;
      if (!await removeLoginHome(dir)) log.warn('a leftover sign-in helper home was kept: a folder stands in place of a link', { dir });
    } catch (error) {
      log.warn('a leftover sign-in helper home was not removed', { dir, error: String(error) });
    }
  }
}

/** Папка человека, на которую встанет ссылка: настоящая, без ссылок в пути. Папку блокировки CLI создаёт сам — нет её, создаём так же. */
async function linkTarget(userHome: string, folder: string, name: string): Promise<string> {
  const base = path.join(await fs.realpath(userHome), folder);
  const target = path.join(base, name);
  if (await fs.realpath(base) !== base) throw new Error('the CLI home goes through a link');
  await fs.mkdir(target, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
  if (!(await fs.lstat(target)).isDirectory()) throw new Error(`${name} is not a folder`);
  return target;
}

/** Один служебный запуск. Завершается, когда процесс вышел; вывод CLI в журнал не идёт: в нём бывают код устройства и адрес. */
export function renewLogin(input: LoginRenewInput): Promise<void> {
  const { renew } = input.held;
  return renew.writes === undefined ? renewInOwnHome(input, renew) : renewInPlace(input, renew);
}

async function renewInOwnHome(input: LoginRenewInput, renew: OwnLinkedRenewal): Promise<void> {
  const { held, account, log } = input;
  await fs.mkdir(input.root, { recursive: true, mode: 0o700 });
  const dir = await fs.realpath(await fs.mkdtemp(path.join(input.root, 'run-')));
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'cwd');
  const outputFile = path.join(dir, 'output');
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(cwd, { mode: 0o700 });
    for (const file of [...renew.files, ...account.files]) await fs.writeFile(path.join(home, file.to), file.text, { flag: 'wx', mode: 0o600 });
    const targets = await Promise.all(account.links.map(name => linkTarget(input.userHome, held.folder, name)));
    await fs.writeFile(path.join(dir, 'links'), JSON.stringify(account.links), { flag: 'wx', mode: 0o600 });
    for (const [index, name] of account.links.entries()) await fs.symlink(targets[index]!, path.join(home, name));

    // Вывод — в файл, а не в трубу: хост может уйти раньше процесса, и запись в закрытую трубу оборвала бы обновление.
    const output = await fs.open(outputFile, 'wx', 0o600);
    const child = spawn(input.cli, [...held.renew.args], {
      cwd, detached: true, stdio: ['ignore', output.fd, output.fd],
      // Пустой `PATH`: браузер CLI открывает программой оттуда.
      env: { ...renew.env(home), PATH: '', ...input.extraEnv },
    });
    // Слушатели — сразу: незапустившийся процесс сообщает об этом в следующем такте.
    const ended = new Promise<string>((resolve) => {
      child.once('error', error => resolve(`not started: ${(error as NodeJS.ErrnoException).code ?? 'error'}`));
      child.once('exit', (code, signal) => resolve(signal === null ? `exit ${code}` : `signal ${signal}`));
    });
    child.unref();
    await output.close();
    const { pid } = child;
    if (pid !== undefined) await fs.writeFile(path.join(dir, 'pid'), String(pid), { flag: 'wx', mode: 0o600 });
    let stopped = false;
    const watch = setInterval(() => {
      void fs.readFile(outputFile, 'utf8').then((text) => {
        if (stopped || pid === undefined || !text.slice(0, OUTPUT_MAX).includes(renew.stopOn)) return;
        stopped = true;
        process.kill(-pid, 'SIGKILL');
      }).catch(() => {});
    }, OUTPUT_POLL_MS);
    watch.unref();
    const warn = setTimeout(() => log.warn('the sign-in renewal takes too long; it is left to finish', { pid }), input.warnMs ?? LOGIN_RENEW_WARN_MS);
    warn.unref();
    const result = await ended.finally(() => { clearInterval(watch); clearTimeout(warn); });
    log.info('the sign-in helper ended', { result: stopped ? 'the sign-in was refused' : result });
  } finally {
    if (!await removeLoginHome(dir).catch(() => false)) log.warn('the sign-in helper home was kept', { dir });
  }
}

/** Сколько ждать ответа CLI. Вход процессу закрывают только после него: иначе CLI вышел бы, а обновление могло уже уйти на сервер. */
const IN_PLACE_ANSWER_TICKS = 10 * 60 * 5;

/**
 * Процесс живёт без хоста: оболочка держит его вход открытым, пока нет ответа, и сама его закрывает. Вывод — в файл.
 * `$1` ввод, `$2` вывод, `$3` код выхода, `$4` строка ответа, `$5` профиль; дальше — программа и её аргументы.
 */
const IN_PLACE_SCRIPT = `in=$1; out=$2; done=$3; answer=$4; profile=$5; shift 5
{ /bin/cat "$in"; i=0; while [ $i -lt ${IN_PLACE_ANSWER_TICKS} ] && [ ! -e "$done" ] && ! /usr/bin/grep -qF "$answer" "$out"; do /bin/sleep 0.2; i=$((i+1)); done; } |
{ ${SANDBOX_EXEC} -f "$profile" "$@" >"$out" 2>/dev/null; echo $? >"$done"; }`;

/**
 * Профиль обновления в настоящем доме CLI: запись — в служебную папку и в файлы `writes`; программы — сам CLI и оболочка
 * его запуска, поэтому ни браузер, ни команды из настроек человека не стартуют. Метки запусков `own` закрыты: уборщик
 * узнаёт по ним процессы запуска и убил бы обновление вместе с остановленным запуском.
 */
export function inPlaceProfile(input: { renew: OwnInPlaceRenewal; cliHome: string; service: string; cli: readonly string[] }): string {
  const { renew, cliHome, service, cli } = input;
  for (const value of [cliHome, service, ...cli]) if (/["\\\n]/.test(value)) throw new Error('the path does not fit the sandbox profile');
  return `(version 1)(allow default)
(deny file-write*)
(allow file-write* (subpath "${service}") (literal "/dev/null") (literal "/dev/tty") (regex #"^${cliHome.replace(/[.*+?^${}()|[\]]/g, '\\$&')}${renew.writes}"))
(deny process-exec)
(allow process-exec ${cli.map(file => `(literal "${file}")`).join(' ')} (regex #"${renew.programs}") (literal "/bin/sh") (literal "/bin/bash") (literal "/usr/bin/env") (literal "/usr/bin/dirname"))
(deny lsopen)
(deny mach-lookup (global-name-regex #"^com\\.apple\\.(lsd|coreservices)\\.") (global-name-regex #"^dev\\.parley\\.own\\."))
`;
}

/** Обновление в настоящем доме. Профиль не встал — программа не запускается вовсе, и вход остаётся прежним. */
async function renewInPlace(input: LoginRenewInput, renew: OwnInPlaceRenewal): Promise<void> {
  const { log } = input;
  const cliHome = path.join(input.userHome, input.held.folder);
  if (await fs.realpath(cliHome) !== cliHome) throw new Error('the CLI home goes through a link');
  await fs.mkdir(input.root, { recursive: true, mode: 0o700 });
  const dir = await fs.realpath(await fs.mkdtemp(path.join(input.root, 'run-')));
  const at = (name: string): string => path.join(dir, name);
  const put = (name: string, text: string): Promise<void> => fs.writeFile(at(name), text, { flag: 'wx', mode: 0o600 });
  try {
    const service = at('home');
    await fs.mkdir(service, { mode: 0o700 });
    await fs.mkdir(at('cwd'), { mode: 0o700 });
    for (const file of renew.files) await put(path.join('home', file.to), file.text);
    await put('profile.sb', `${inPlaceProfile({ renew, cliHome, service, cli: [...new Set([input.cli, await fs.realpath(input.cli)])] })}${input.extraProfile ?? ''}`);
    await put('input', renew.input(at('cwd')));
    await put('output', '');
    const child = spawn('/bin/sh', ['-c', IN_PLACE_SCRIPT, 'sh', at('input'), at('output'), at('done'), renew.answer, at('profile.sb'), input.cli, ...renew.args], {
      cwd: at('cwd'), detached: true, stdio: 'ignore',
      env: { ...renew.env({ cliHome, service }), PATH: '/usr/bin:/bin', ...input.extraEnv },
    });
    const ended = new Promise<void>((resolve) => { child.once('error', () => resolve()); child.once('exit', () => resolve()); });
    child.unref();
    const { pid } = child;
    if (pid !== undefined) await put('pid', String(pid));
    const warn = setTimeout(() => log.warn('the sign-in renewal takes too long; it is left to finish', { pid }), input.warnMs ?? LOGIN_RENEW_WARN_MS);
    warn.unref();
    await ended.finally(() => clearTimeout(warn));
    const answer = (await fs.readFile(at('output'), 'utf8')).split('\n').find(line => line.includes(renew.answer));
    const code = (await fs.readFile(at('done'), 'utf8').catch(() => '')).trim();
    log.info('the sign-in helper ended', { result: answer === undefined ? 'no answer' : answer.includes('"error":') ? 'an error answer' : 'answered', code });
  } finally {
    if (!await removeLoginHome(dir).catch(() => false)) log.warn('the sign-in helper home was kept', { dir });
  }
}
