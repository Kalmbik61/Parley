/**
 * Проверка общей песочницы `own` при старте хоста на новой версии macOS (Р10 спеки
 * `docs/specs/2026-12-11-own-sandbox-design.md`, задача 12.2).
 *
 * Если версия macOS, версия профиля (`OWN_SANDBOX_PROFILE_VERSION`) или версия набора проб (`OWN_PROBES_VERSION`)
 * отличается от записанной, хост один раз гоняет пробы — только половину под песочницей, без контролей — и записывает
 * исход вместе с версиями: успех — песочница допущена, провал — выключена с причиной. Повтор — только при смене
 * какой-нибудь из версий. Флаг читает запуск общей песочницы (12.4) через `ownSandboxGate`; путь Claude по подписке
 * этапа 11 его не читает и им не выключается.
 *
 * Отметка — файл `own-sandbox-check.json` в доме Parley, атомарная запись, как у `glm-check.json`. Старт хоста проверку
 * не ждёт: она идёт в фоне (несколько секунд), остановка хоста дожидается её уборки.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { OWN_SANDBOX_PROFILE_VERSION, parleyHome } from '@parley/core';
import type { Log } from '../log.js';
import { OWN_PROBES_VERSION, runOwnProbes, type OwnProbeOptions, type OwnProbeReport } from './probes.js';

const execFileAsync = promisify(execFile);

/** Что проверено: версия macOS (номер и сборка), профиля и набора проб. */
export interface OwnSandboxVersions {
  macos: string;
  profile: string;
  probes: string;
}

export interface OwnSandboxCheckRecord extends OwnSandboxVersions {
  state: 'ok' | 'failed';
  /** Причина провала, по-английски: для журнала. Человеку окно говорит своими словами (12.10). */
  reason?: string;
  /** Имена непрошедших проб. */
  failed?: string[];
  at: string;
}

/** Допуск общей песочницы для запуска (12.4): `unchecked` — на этих версиях ещё не проверяли (или проверка идёт). */
export interface OwnSandboxGate {
  state: 'ok' | 'failed' | 'unchecked';
  reason?: string;
}

export function ownSandboxCheckFile(): string {
  return path.join(parleyHome(), 'own-sandbox-check.json');
}

let macos: Promise<string> | undefined;

/**
 * Версия macOS: `sw_vers` — номер и сборка (сборка меняется и у срочных обновлений безопасности). Без перезагрузки она не
 * меняется, а спрашивает её каждый список провайдеров (12.10): ответ один на процесс, неудача не запоминается.
 */
export function macosVersion(): Promise<string> {
  macos ??= readMacosVersion().catch((error: unknown) => { macos = undefined; throw error; });
  return macos;
}

async function readMacosVersion(): Promise<string> {
  const read = async (flag: string) => (await execFileAsync('/usr/bin/sw_vers', [flag], { timeout: 5000 })).stdout.trim();
  return `${await read('-productVersion')} (${await read('-buildVersion')})`;
}

export function currentOwnSandboxVersions(macos: string): OwnSandboxVersions {
  return { macos, profile: OWN_SANDBOX_PROFILE_VERSION, probes: OWN_PROBES_VERSION };
}

const sameVersions = (a: OwnSandboxVersions, b: OwnSandboxVersions): boolean =>
  a.macos === b.macos && a.profile === b.profile && a.probes === b.probes;

/** Чтение отметки; битая, чужая или отсутствующая — «не проверяли» (`null`). */
export async function readOwnSandboxCheck(file = ownSandboxCheckFile()): Promise<OwnSandboxCheckRecord | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const { macos, profile, probes, state, reason, failed, at } = data as Record<string, unknown>;
  if (typeof macos !== 'string' || typeof profile !== 'string' || typeof probes !== 'string' || typeof at !== 'string') return null;
  if (state === 'ok') return { macos, profile, probes, state, at };
  if (state !== 'failed' || typeof reason !== 'string' || reason === '') return null;
  const names = Array.isArray(failed) ? failed.filter((name): name is string => typeof name === 'string') : [];
  return { macos, profile, probes, state, reason, failed: names, at };
}

/** Атомарная запись отметки: её читает следующий старт хоста и запуск общей песочницы. */
export async function writeOwnSandboxCheck(record: OwnSandboxCheckRecord, file = ownSandboxCheckFile()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record, null, 2) + '\n', 'utf8');
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Допуск по отметке для нынешних версий: отметка о других версиях — `unchecked`. */
export function ownSandboxGate(record: OwnSandboxCheckRecord | null, current: OwnSandboxVersions): OwnSandboxGate {
  if (record === null || !sameVersions(record, current)) return { state: 'unchecked' };
  return record.state === 'ok' ? { state: 'ok' } : { state: 'failed', ...(record.reason === undefined ? {} : { reason: record.reason }) };
}

export interface OwnSandboxCheckOptions {
  /** Файл отметки; по умолчанию — `ownSandboxCheckFile()`. */
  file?: string;
  /** Подмены тестов: версия macOS, раннер проб, часы. */
  macos?: () => Promise<string>;
  run?: () => Promise<OwnProbeReport>;
  now?: () => Date;
  log?: Pick<Log, 'info' | 'warn'>;
}

/** Сколько имён непрошедших проб попадает в причину. */
const REASON_NAMES = 8;

/**
 * Проверить песочницу, если версии изменились: раннер зовётся не больше одного раза, исход записывается с версиями.
 * Возвращает действующую отметку; `null` — версию macOS узнать не удалось (тогда ничего не пишется, допуска нет).
 */
export async function ensureOwnSandboxChecked(options: OwnSandboxCheckOptions = {}): Promise<OwnSandboxCheckRecord | null> {
  const file = options.file ?? ownSandboxCheckFile();
  const log = options.log ?? { info: () => undefined, warn: () => undefined };
  let macos: string;
  try {
    macos = await (options.macos ?? macosVersion)();
  } catch (error) {
    log.warn('own-sandbox: версия macOS не определена, проверка песочницы не идёт', { error: String(error) });
    return null;
  }
  const current = currentOwnSandboxVersions(macos);
  const previous = await readOwnSandboxCheck(file);
  if (previous !== null && sameVersions(previous, current)) return previous;

  const at = () => (options.now?.() ?? new Date()).toISOString();
  let record: OwnSandboxCheckRecord;
  try {
    const report = await (options.run ?? defaultRun)();
    record = report.pass
      ? { ...current, state: 'ok', at: at() }
      : {
          ...current, state: 'failed', failed: report.failed, at: at(),
          reason: `The own-mode sandbox failed its check on macOS ${macos}: ${report.failed.slice(0, REASON_NAMES).join(', ')}${report.failed.length > REASON_NAMES ? `, +${report.failed.length - REASON_NAMES} more` : ''}`,
        };
    log.info('own-sandbox: проверка песочницы', { macos, pass: report.pass, rows: report.rows.length, failed: report.failed, ms: report.ms });
  } catch (error) {
    record = { ...current, state: 'failed', failed: [], at: at(), reason: `The own-mode sandbox check could not run on macOS ${macos}: ${String(error instanceof Error ? error.message : error)}` };
    log.warn('own-sandbox: проверка песочницы не прошла', { macos, error: String(error) });
  }
  await writeOwnSandboxCheck(record, file);
  return record;
}

/**
 * Параметры проб на старте хоста: только под песочницей, на настоящем доме; папка прогона — в доме Parley (вне `/tmp` и
 * `TMPDIR`). Без временной связки ключей: `security create-keychain` добавляет её в список поиска человека, и при сбое
 * хоста она там останется; проба связки идёт в тестах.
 */
export function ownSandboxStartProbeOptions(): OwnProbeOptions {
  return { base: path.join(parleyHome(), 'own-sandbox-probe'), targets: 'human', parleyHome: parleyHome(), keychain: false };
}

/** Боевой раннер. */
async function defaultRun(): Promise<OwnProbeReport> {
  const options = ownSandboxStartProbeOptions();
  try {
    return await runOwnProbes(options);
  } finally {
    await rmdir(options.base).catch(() => undefined);
  }
}

/** Фоновая проверка на старте хоста: один вызов на процесс; `done` дожидается её конца (и уборки). */
export function startOwnSandboxCheck(options: OwnSandboxCheckOptions = {}): { done: Promise<OwnSandboxCheckRecord | null> } {
  const log = options.log ?? { info: () => undefined, warn: () => undefined };
  const done = ensureOwnSandboxChecked(options).catch((error: unknown) => {
    log.warn('own-sandbox: отметка проверки не записана', { error: String(error) });
    return null;
  });
  return { done };
}
