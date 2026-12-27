/**
 * Файлы новой задачи: копируются в её папку до записи в базу. Ключ команды задаёт и ID задачи, и папку, поэтому повтор после
 * сбоя убирает за собой прежнюю неполную копию, а не заводит вторую.
 */
import { createHash } from 'node:crypto';
import { constants, createWriteStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DatabaseSync } from 'node:sqlite';
import { TaskStoreError, isTaskCommandDone, isTaskFilesLinked, readTask, taskFilesDir, taskFilesRoot } from '@parley/core';
import type { TaskCommand } from '@parley/core';
import type { TaskAttachment, TaskFileErrorCode } from '@parley/protocol';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_NAME_BYTES = 200;

function taskIdOf({ projectId, actor, commandId }: TaskCommand): string {
  const hex = createHash('sha256').update(JSON.stringify([projectId, actor, commandId])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Имена копий: без знаков, которые ломают упоминание `@"путь"`, и без совпадений, в том числе по регистру. */
function copyNames(sources: readonly string[]): string[] {
  const taken = new Set<string>();
  return sources.map((source) => {
    // eslint-disable-next-line no-control-regex
    const { name, ext } = path.parse(path.basename(source).replace(/["#\u0000-\u001f\u007f]/g, '_'));
    let short = name;
    while (Buffer.byteLength(short + ext) > MAX_NAME_BYTES && short !== '') short = [...short].slice(0, -1).join('');
    for (let number = 1; ; number += 1) {
      const file = `${short}${number === 1 ? '' : `-${number}`}${ext}`;
      const key = file.normalize('NFC').toLowerCase();
      if (taken.has(key)) continue;
      taken.add(key);
      return file;
    }
  });
}

const refusal = (code: TaskFileErrorCode, file: string): HostError => {
  const name = path.basename(file);
  return new HostError('bad_request', code === 'task-file-changed' ? hostText('taskFileChanged', { name })
    : code === 'task-file-unreadable' ? hostText('taskFileUnreadable', { name })
      : hostText('taskFileTooLarge', { name, max: MAX_FILE_BYTES / 1024 / 1024 }), { code, file });
};

/** Копирует ровно тот файл, который выбрал человек: по ссылке не ходит, а вид, размер и время сверяет у уже открытого. */
async function copyInto(chosen: TaskAttachment, target: string): Promise<void> {
  const same = ({ size, mtimeMs }: { size: number; mtimeMs: number }): boolean => size === chosen.size && mtimeMs === chosen.mtimeMs;
  let source: FileHandle | undefined;
  try {
    // Без `O_NONBLOCK` открытие канала ждало бы писателя вечно.
    source = await open(chosen.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await source.stat();
    // `O_NOFOLLOW` смотрит только на последнее имя: ссылкой могла стать папка выше.
    if (!info.isFile() || !same(info) || await realpath(chosen.path) !== chosen.path) throw refusal('task-file-changed', chosen.path);
    if (info.size > MAX_FILE_BYTES) throw refusal('task-file-too-large', chosen.path);
    // Один лишний байт выдаёт файл, который дописывают прямо сейчас, и не даёт читать его без конца.
    await pipeline(source.createReadStream({ start: 0, end: info.size, autoClose: false }), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
    if (!same(await source.stat()) || (await stat(target)).size !== info.size) throw refusal('task-file-changed', chosen.path);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw Object.assign(refusal((error as NodeJS.ErrnoException).code === 'ELOOP' ? 'task-file-changed' : 'task-file-unreadable', chosen.path), { cause: error });
  } finally {
    await source?.close();
  }
}

const running = new Map<string, Promise<unknown>>();
/** Второе нажатие с тем же ключом ждёт первое, а уборка — их обоих: иначе они стёрли бы чужие копии. */
async function alone<T>(id: string, work: () => Promise<T>): Promise<T> {
  const next = (running.get(id) ?? Promise.resolve()).then(work, work);
  running.set(id, next);
  try {
    return await next;
  } finally {
    if (running.get(id) === next) running.delete(id);
  }
}

/** Отметка рядом с папкой: копирование начато, а задачи ещё нет. */
const MARK = '.unfinished';
const markOf = (id: string): string => taskFilesDir(id) + MARK;

/** Копирует файлы и зовёт `create` с ID задачи и путями копий. Задачи не вышло — копий тоже нет. Выполненную команду лишь повторяет. */
export async function withTaskFiles<T>(db: DatabaseSync, command: TaskCommand, sources: readonly TaskAttachment[],
  create: (id: string, files: string[]) => Promise<T>): Promise<T> {
  const id = taskIdOf(command);
  const dir = taskFilesDir(id);
  const files = copyNames(sources.map((source) => source.path)).map((name) => path.join(dir, name));
  return alone(id, async () => {
    if (isTaskCommandDone(db, command)) return create(id, files);
    try {
      await mkdir(taskFilesRoot(), { recursive: true, mode: 0o700 });
      await writeFile(markOf(id), '', { mode: 0o600 });
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { mode: 0o700 });
      for (const [index, source] of sources.entries()) await copyInto(source, files[index]!);
      return await create(id, files);
    } finally {
      await settle(db, id).catch(() => undefined);
    }
  });
}

/** Конец операции: папка без задачи удаляется, потом отметка. Не удалилась папка — отметка ждёт следующего старта хоста. */
async function settle(db: DatabaseSync, id: string): Promise<void> {
  if (!isTaskFilesLinked(db, id)) await rm(taskFilesDir(id), { recursive: true, force: true });
  await rm(markOf(id), { force: true });
}

/** При старте хоста: копии, которые прежний хост не довёл до создания задачи. Папки без отметки не трогает. */
export async function dropUnfinishedCopies(db: DatabaseSync): Promise<void> {
  const names = await readdir(taskFilesRoot()).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names) {
    const id = name.slice(0, -MARK.length);
    if (name !== id + MARK || !/^[0-9a-f-]{36}$/.test(id)) continue;
    await alone(id, async () => { if (existsSync(markOf(id))) await settle(db, id); });
  }
}

/**
 * Копия вложения к уже существующей задаче. Имя задаёт ключ команды вместе с её проектом и автором, поэтому чужая команда
 * сюда не попадёт, а повтор не заводит вторую. Файл пишется рядом и встаёт на место целиком; отказ записи убирает только
 * его. Зовёт `add` с путём копии.
 */
export async function withTaskDocument<T>(db: DatabaseSync, command: TaskCommand, taskId: string, source: string,
  add: (file: string) => Promise<T>): Promise<T> {
  const dir = taskFilesDir(taskId);
  const key = taskIdOf(command);
  const file = path.join(dir, `${key.slice(0, 8)}-${copyNames([source])[0]!}`);
  return alone(key, async () => {
    if (isTaskCommandDone(db, command)) return add(file);
    // До любого касания диска: `taskId` пришёл от окна, и папка может принадлежать задаче другого проекта.
    if (!readTask(db, command.projectId, taskId)) throw new TaskStoreError('task-not-found');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Выбран файл по ссылке — копируется тот, на который она ведёт. Нет его — отказ даст само копирование.
    const real = await realpath(source).catch(() => source);
    const info = await stat(real).catch(() => null);
    const fresh = path.join(dir, `.${key}`);
    try {
      // Остаток этой же команды, если прежний хост погиб посреди копирования.
      await rm(fresh, { force: true });
      await copyInto({ path: real, size: info?.size ?? -1, mtimeMs: info?.mtimeMs ?? -1 }, fresh);
      await rename(fresh, file);
    } catch (error) {
      await rm(fresh, { force: true }).catch(() => undefined);
      throw error;
    }
    try {
      return await add(file);
    } catch (error) {
      if (!isTaskCommandDone(db, command)) await rm(file, { force: true }).catch(() => undefined);
      throw error;
    }
  });
}
