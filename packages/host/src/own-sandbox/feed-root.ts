/**
 * Лента CLI общей песочницы `own` лежит в `state` (Р4 спеки, задача 12.5), а `state` пишет агент. Хост читает оттуда
 * только обычные файлы внутри корня: ссылка в любом звене пути увела бы чтение хоста наружу, а огромный файл занял бы его
 * память и диск. До удаления `state` лента переносится в папку работы (12.5б).
 */

import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, realpath, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { readWorksIndex, workPaths } from '@parley/core';
import { AGENT_COPIES_DIR, STATE_DIR } from '../agents-copy/own-copy.js';

/** Больше этого журнал запуска (предел времени — час) не читается. */
export const OWN_FEED_FILE_MAX = 256 * 1024 * 1024;
/**
 * Флаги открытия файла из `state`. `O_NOFOLLOW` закрывает только последнее звено пути: папку агент подменял бы ссылкой к
 * `open` и к `lstat`, а к `realpath` возвращал настоящую, и проверки ниже сходились бы на чужом файле. На macOS ядро само
 * отказывает (ELOOP) при ссылке в любом звене: `O_NOFOLLOW_ANY` из `<sys/fcntl.h>`, в `fs.constants` его нет. Вместе с
 * `O_NOFOLLOW` он даёт EINVAL. На других системах общей песочницы нет. Путь к файлу обязан быть настоящим целиком.
 */
export const OWN_FEED_OPEN = constants.O_RDONLY | constants.O_NONBLOCK | (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW);
/** Пределы переноса ленты одного запуска: файлы, их общий размер и просмотренные имена. */
export const OWN_FEED_LIMITS = { files: 200, bytes: OWN_FEED_FILE_MAX, entries: 10_000 } as const;

/**
 * Сведения о файле ленты: внутри корня, обычный, с одним именем, в пределе размера; иначе `null`. Путь обязан быть настоящим
 * целиком, вместе с корнем: папку над корнем (`state/claude`) агент тоже может заменить ссылкой.
 */
async function ownFeedStat(root: string, file: string): Promise<Stats | null> {
  const relative = path.relative(root, file);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try {
    if (await realpath(file) !== file) return null;
    const info = await lstat(file);
    return info.isFile() && info.nlink === 1 && info.size <= OWN_FEED_FILE_MAX ? info : null;
  } catch {
    return null;
  }
}

const LIVE_FEED = new RegExp(`^(.+/${AGENT_COPIES_DIR}/[^/]+/[^/]+/${STATE_DIR}/(?:codex/sessions|qwen/projects))/`);

/** Папка лент внутри перенесённой ленты Kimi (`<own-feed>/<сессия>/sessions`): её читает `createKimiWire`, а не индекс логов. */
export const KIMI_OWN_SESSIONS = 'sessions';

/** Корень живой ленты Codex или Qwen запуска `own`, в котором лежит файл, или `null`: это лента человека либо уже перенесённая хостом. */
export const ownLiveFeedRoot = (file: string): string | null => LIVE_FEED.exec(file)?.[1] ?? null;

/**
 * Открывает файл ленты на чтение: сначала дескриптор без перехода по ссылкам (`OWN_FEED_OPEN`), потом путь — открыт
 * должен быть тот же файл внутри корня. `null` — читать нельзя. `opened` — точка для теста подмены.
 */
export async function openOwnFeed(root: string, file: string, options: { opened?: () => Promise<void> } = {}): Promise<FileHandle | null> {
  const handle = await open(file, OWN_FEED_OPEN).catch(() => null);
  if (handle === null) return null;
  try {
    await options.opened?.();
    const held = await handle.stat();
    const known = await ownFeedStat(root, file);
    if (known !== null && known.ino === held.ino && known.dev === held.dev && held.isFile() && held.nlink === 1) return handle;
  } catch { /* ниже */ }
  await handle.close();
  return null;
}

/** Журналы (`*.jsonl`) под корнем по записям папок: в папку-ссылку обход не идёт. `null` — просмотрено слишком много имён. */
async function* feedFiles(root: string, limit: number): AsyncGenerator<string | null> {
  let seen = 0;
  const folders = [root];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const dir = await opendir(folder).catch(() => null);
    if (dir === null) continue;
    for await (const entry of dir) {
      seen += 1;
      if (seen > limit) { yield null; return; }
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
      else if (entry.name.endsWith('.jsonl')) yield path.join(folder, entry.name);
    }
  }
}

export interface OwnFeedCarried {
  files: number;
  /** Не перенесены: не прошли проверку, не прочитались или не вошли в пределы. */
  skipped: number;
}

/**
 * Переносит ленту запуска из `state` в `target` (папку создаёт хост заново). Файл сначала открывается без перехода по
 * ссылкам (`OWN_FEED_OPEN`), и только потом проверяется путь: открытый дескриптор обязан быть тем самым файлом внутри
 * корня. Поэтому подмена файла или папки ссылкой в любой момент даёт отказ, а не чужое содержимое. Читается не больше размера на момент
 * открытия: живой процесс может дописывать. `opened` — точка для теста подмены.
 */
export async function carryOwnFeed(
  root: string, target: string, options: { limits?: { files: number; bytes: number; entries: number }; opened?: (file: string) => Promise<void> } = {},
): Promise<OwnFeedCarried> {
  const limits = options.limits ?? OWN_FEED_LIMITS;
  const result: OwnFeedCarried = { files: 0, skipped: 0 };
  let bytes = 0;
  await rm(target, { recursive: true, force: true });
  // Нет корня — CLI ленты не писал; путь к корню со ссылкой — подмена, обхода нет.
  const real = await realpath(root).catch(() => null);
  if (real !== root) return { files: 0, skipped: real === null ? 0 : 1 };
  for await (const file of feedFiles(root, limits.entries)) {
    if (file === null || result.files >= limits.files) { result.skipped += 1; break; }
    const source = await open(file, OWN_FEED_OPEN).catch(() => null);
    if (source === null) { result.skipped += 1; continue; }
    const copy = path.join(target, path.relative(root, file));
    try {
      await options.opened?.(file);
      const held = await source.stat();
      const known = await ownFeedStat(root, file);
      if (known === null || known.ino !== held.ino || known.dev !== held.dev || !held.isFile() || held.nlink !== 1
        || held.size > OWN_FEED_FILE_MAX || bytes + held.size > limits.bytes) { result.skipped += 1; continue; }
      await mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
      const out = await open(copy, 'wx', 0o600);
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (let at = 0; at < held.size;) {
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, held.size - at), at);
          if (bytesRead === 0) break;
          await out.writeFile(buffer.subarray(0, bytesRead));
          at += bytesRead;
        }
      } finally {
        await out.close();
      }
      bytes += held.size;
      result.files += 1;
    } catch {
      await rm(copy, { force: true }).catch(() => {});
      result.skipped += 1;
    } finally {
      await source.close();
    }
  }
  return result;
}

/** Папки перенесённых лент всех работ для индекса логов: `<папка работы>/own-feed/<сессия>`, кроме лент Kimi. */
export async function ownFeedRoots(): Promise<string[]> {
  const { works } = await readWorksIndex();
  // Настоящие пути: `openOwnFeed` ссылок в пути не допускает, а папка проекта может лежать за ссылкой.
  const roots = await Promise.all(works.map(async (work) => {
    const dir = await realpath(workPaths(work.projectPath, work.id).ownFeed).catch(() => null);
    if (dir === null) return [];
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
    const kimi = await Promise.all(folders.map((folder) => lstat(path.join(folder, KIMI_OWN_SESSIONS)).then(() => true, () => false)));
    return folders.filter((_, index) => !kimi[index]);
  }));
  return roots.flat();
}
