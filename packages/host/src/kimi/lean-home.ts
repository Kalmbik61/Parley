/**
 * Дом-надстройка Kimi Code для lean-запусков (план 2026-12-17 «Lean для всех провайдеров», решения 2 и 3).
 *
 * Постоянная папка в доме Parley — `<parleyHome()>/kimi-lean/<sha256 настоящего дома, 16 знаков>`, права 0700.
 * Постоянная, потому что её путь попадает в индекс сессий Kimi (`session_index.jsonl`). На каждый запуск:
 * на каждую запись настоящего дома, кроме `mcp.json`, `projects.json`, бэкапов, временных файлов и
 * файлов-блокировок, ставится ссылка; устаревшая ссылка или подменённый файл заменяются; `mcp.json` пишется
 * атомарно с единственной записью `parley`. Удалять можно только саму запись внутри надстройки, никогда не
 * содержимое по ссылке: за ссылками лежат вход и беседы человека. Каталоги `sessions`, `credentials` и
 * `oauth` на месте ссылки — отказ запуска: за ними вход и беседы, а создать их Kimi в надстройке может
 * до их появления в настоящем доме. Остальные каталоги на месте ссылки не трогаем.
 *
 * В надстройку идёт только `KIMI_CODE_HOME` процесса; привязка сессии и заявка остаются на настоящем доме.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parleyHome } from '@parley/core';
import { HostError } from '../errors.js';
import { KIMI_MCP_REGISTRATION } from './registration.js';

/** Путь надстройки для настоящего дома `home`. */
export function kimiLeanHomePath(home: string): string {
  const hash = createHash('sha256').update(home).digest('hex').slice(0, 16);
  return path.join(parleyHome(), 'kimi-lean', hash);
}

/** Kimi заменяет эти записи своими (раздел 2 плана): в надстройке они свои, а не ссылки. */
const OWNED = new Set(['mcp.json', 'projects.json']);
// Блокировка записи проектов у Kimi называется `.projects-write-lock`: ловим и суффикс `-lock`, не только `.lock`.
const skipped = (name: string): boolean =>
  OWNED.has(name) || name.includes('.bak') || name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('-lock');

/** За этими каталогами — вход и беседы: каталог на их месте в надстройке — отказ, а не молчаливый обход. */
const GUARDED_DIRS = new Set(['sessions', 'credentials', 'oauth']);

async function linkEntry(source: string, overlay: string, name: string): Promise<void> {
  const from = path.join(source, name);
  const to = path.join(overlay, name);
  const existing = await lstat(to).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (existing !== undefined) {
    if (existing.isSymbolicLink() && await readlink(to).catch(() => undefined) === from) return;
    // Каталог, которого Kimi мог создать в надстройке до его появления в настоящем доме: не удаляем и
    // не считаем ошибкой, кроме охраняемых — за ними вход и беседы человека.
    if (existing.isDirectory() && !GUARDED_DIRS.has(name)) return;
    if (existing.isDirectory()) {
      throw new HostError('conflict',
        `The lean Kimi home has a directory where a link to the real home belongs (${to}). Move it away and retry.`);
    }
    // Только запись внутри надстройки; содержимое настоящего дома по ссылке не трогаем.
    await unlink(to);
  }
  await symlink(from, to);
}

async function writeMcpConfig(overlay: string): Promise<void> {
  const file = path.join(overlay, 'mcp.json');
  const next = JSON.stringify({ mcpServers: { parley: KIMI_MCP_REGISTRATION } }, null, 2) + '\n';
  const before = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (before === next) return;
  const tmp = path.join(overlay, `.parley-mcp-${randomUUID()}.tmp`);
  await writeFile(tmp, next, { flag: 'wx', mode: 0o600 });
  try {
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function prepare(home: string): Promise<string> {
  const source = await realpath(home).catch(() => home);
  const overlay = kimiLeanHomePath(source);
  await mkdir(overlay, { recursive: true, mode: 0o700 });
  await chmod(overlay, 0o700);
  // Без `sessions` в настоящем доме Kimi создал бы её внутри надстройки, а ленту Parley читает из
  // настоящего дома и беседу не увидела бы.
  await mkdir(path.join(source, 'sessions'), { recursive: true, mode: 0o700 });
  for (const name of await readdir(source)) {
    if (skipped(name)) continue;
    await linkEntry(source, overlay, name);
  }
  await writeMcpConfig(overlay);
  return overlay;
}

const preparing = new Map<string, Promise<string>>();

/**
 * Готовит надстройку и возвращает её путь для `KIMI_CODE_HOME` процесса. Одновременные запуски на один
 * дом сериализуются: две гонящиеся перезаписи ссылок закончились бы ошибкой `EEXIST`.
 */
export async function prepareKimiLeanHome(home: string): Promise<string> {
  // Запускатель сессий подаёт сюда уже разрешённый (`realpath`) дом, поэтому ключем служит сама строка.
  const previous = preparing.get(home);
  const task = (previous === undefined ? Promise.resolve() : previous.catch(() => {})).then(() => prepare(home));
  preparing.set(home, task);
  try {
    return await task;
  } finally {
    if (preparing.get(home) === task) preparing.delete(home);
  }
}
