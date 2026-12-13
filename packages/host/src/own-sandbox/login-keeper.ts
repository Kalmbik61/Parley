/**
 * Короткий вход, который держит хост (задача 12.8): срок токена меньше запуска, поэтому хост следит за входом человека,
 * вовремя просит обновить его снаружи и раздаёт свежий токен всем запускам этой учётной записи. Чей это вход и чем он
 * обновляется, модуль не знает (`LoginSource`).
 *
 * Обновление — одно на вход, а не на запуск, и одновременно не больше одного. Нет живых запусков — нет ни слежения, ни
 * обновлений. После неудачи — пауза с ростом; запуски доживают на текущем токене.
 *
 * `stop()` окончательный: ждущие `ensure` и `hold` сразу получают отказ, новых чтений, раздач и обновлений нет. Обновление,
 * которое уже идёт, не прерывается: оно могло уйти на сервер, и оборвать его — потерять вход человека.
 */

import { OwnLoginError } from '@parley/core';
import type { Log } from '../log.js';

/** Вход на этот миг: что отдать запуску, до какого времени токен живёт, когда его пора обновить и секреты учётной записи помимо него. */
export interface HeldLogin { text: string; expiresAt: number; renewAt: number; secrets: readonly string[] }

export interface LoginSource {
  /** Одна учётная запись — один ключ: по нему запуски делят слежение и обновление. */
  key: string;
  /** Прочесть вход человека; не годится — `OwnLoginError`. */
  read(): Promise<HeldLogin>;
  /** Обновить вход снаружи. Завершается, когда обновление точно кончилось; удалось ли оно, видно по `read`. */
  renew(): Promise<void>;
}

export interface LoginKeeper {
  /** Свежий вход или `OwnLoginError`. Обновляет, только если до срока меньше порога. */
  ensure(source: LoginSource): Promise<HeldLogin>;
  /** То же и слежение: каждый следующий вход приходит в `deliver`, пока не вызвана `release`. */
  hold(source: LoginSource, deliver: (login: HeldLogin) => Promise<void>): Promise<{ login: HeldLogin; release(): void }>;
  /** Хост останавливается: ничего нового больше не начинается. */
  stop(): void;
}

export interface LoginKeeperOptions {
  log: Log;
  now?: () => number;
  /** Как часто смотреть на файл входа, пока есть живые запуски: его может обновить и сам человек. */
  pollMs?: number;
  /** Пауза после неудачного обновления: первая и предел роста. */
  backoffMs?: readonly [number, number];
  /** Сколько запуск ждёт обновления до отказа. Само обновление этим не прерывается. */
  waitMs?: number;
}

export const LOGIN_POLL_MS = 2_000;
export const LOGIN_BACKOFF_MS: readonly [number, number] = [30_000, 10 * 60_000];
/** CLI ждёт чужую блокировку входа до двух минут, затем идёт само обновление. */
export const LOGIN_RENEW_WAIT_MS = 4 * 60_000;

interface Holder { text: string; deliver(login: HeldLogin): Promise<void> }
interface Entry {
  source: LoginSource;
  holders: Set<Holder>;
  renewing?: Promise<void>;
  failures: number;
  retryAt: number;
  timer?: NodeJS.Timeout;
  ticking: boolean;
  /** Последняя причина, по которой вход не прочёлся: в журнал она идёт один раз. */
  problem?: string;
}

export function createLoginKeeper(options: LoginKeeperOptions): LoginKeeper {
  const now = options.now ?? Date.now;
  const [first, most] = options.backoffMs ?? LOGIN_BACKOFF_MS;
  const entries = new Map<string, Entry>();
  let stopped = false;
  let halt = (): void => {};
  const halted = new Promise<void>((resolve) => { halt = resolve; });
  /** После каждого ожидания: `stop()` мог прийти, пока оно шло. */
  const refuseStopped = (): void => { if (stopped) throw new Error('the host is shutting down'); };

  function entryOf(source: LoginSource): Entry {
    const known = entries.get(source.key);
    if (known !== undefined) return known;
    const entry: Entry = { source, holders: new Set(), failures: 0, retryAt: 0, ticking: false };
    entries.set(source.key, entry);
    return entry;
  }

  function renew(entry: Entry): Promise<void> {
    entry.renewing ??= (async () => {
      let renewed = false;
      try {
        await entry.source.renew();
        renewed = now() < (await entry.source.read()).renewAt;
      } catch (error) {
        options.log.warn('the sign-in renewal failed', { login: entry.source.key, error: error instanceof OwnLoginError ? error.problem : String(error) });
      }
      entry.failures = renewed ? 0 : entry.failures + 1;
      entry.retryAt = renewed ? 0 : now() + Math.min(most, first * 2 ** (entry.failures - 1));
      options.log.info('the sign-in renewal ended', { login: entry.source.key, renewed, failures: entry.failures });
    })().finally(() => { delete entry.renewing; });
    return entry.renewing;
  }

  async function ensure(source: LoginSource): Promise<HeldLogin> {
    refuseStopped();
    const entry = entryOf(source);
    // Вход пуст или отозван — отказ сразу, без вызова CLI.
    const current = await source.read();
    refuseStopped();
    if (now() < current.renewAt) return current;
    if (entry.renewing !== undefined || now() >= entry.retryAt) {
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, options.waitMs ?? LOGIN_RENEW_WAIT_MS); });
      await Promise.race([renew(entry), waited, halted]).finally(() => clearTimeout(timer));
      refuseStopped();
    }
    const next = await source.read();
    refuseStopped();
    if (now() >= next.renewAt) throw new OwnLoginError('expired', 'the sign-in could not be renewed');
    return next;
  }

  async function tick(entry: Entry): Promise<void> {
    if (entry.ticking) return;
    entry.ticking = true;
    try {
      const login = await entry.source.read();
      delete entry.problem;
      for (const holder of [...entry.holders]) {
        // Пока вход читался или раздавался, запуск мог кончиться, а хост — остановиться.
        if (!entry.holders.has(holder) || holder.text === login.text) continue;
        try {
          await holder.deliver(login);
          holder.text = login.text;
        } catch (error) {
          options.log.warn('a renewed sign-in did not reach its run', { login: entry.source.key, error: String(error) });
        }
      }
      if (now() >= login.renewAt && now() >= entry.retryAt && entry.renewing === undefined && entry.holders.size > 0) void renew(entry);
    } catch (error) {
      const problem = error instanceof OwnLoginError ? error.problem : String(error);
      if (entry.problem !== problem) options.log.warn('the sign-in of live runs cannot be read', { login: entry.source.key, problem });
      entry.problem = problem;
    } finally {
      entry.ticking = false;
    }
  }

  return {
    ensure,
    async hold(source, deliver) {
      const login = await ensure(source);
      refuseStopped();
      const entry = entryOf(source);
      const holder: Holder = { text: login.text, deliver };
      entry.holders.add(holder);
      entry.timer ??= setInterval(() => void tick(entry), options.pollMs ?? LOGIN_POLL_MS);
      entry.timer.unref();
      return {
        login,
        release() {
          entry.holders.delete(holder);
          if (entry.holders.size > 0) return;
          clearInterval(entry.timer);
          delete entry.timer;
        },
      };
    },
    stop() {
      stopped = true;
      halt();
      for (const entry of entries.values()) {
        clearInterval(entry.timer);
        delete entry.timer;
        entry.holders.clear();
      }
    },
  };
}
