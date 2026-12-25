/**
 * Файлы новой задачи: копируются в её папку до записи в базу. Ключ команды задаёт и ID задачи, и папку, поэтому повтор после
 * сбоя убирает за собой прежнюю неполную копию, а не заводит вторую.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isTaskCommandDone, taskFilesDir } from '@parley/core';
import type { TaskCommand } from '@parley/core';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';

const MAX_FILE_BYTES = 100 * 1024 * 1024;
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

async function copyInto(source: string, target: string): Promise<void> {
  const name = path.basename(source);
  // Сначала вид: канал или устройство `copyFile` читал бы бесконечно.
  const info = await stat(source).catch(() => null);
  if (!info?.isFile()) throw new HostError('bad_request', hostText('taskFileUnreadable', { name }));
  if (info.size > MAX_FILE_BYTES) throw new HostError('bad_request', hostText('taskFileTooLarge', { name, max: MAX_FILE_BYTES / 1024 / 1024 }));
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(target, 0o600);
  } catch (error) {
    throw Object.assign(new HostError('bad_request', hostText('taskFileUnreadable', { name })), { cause: error });
  }
}

const running = new Map<string, Promise<unknown>>();

/** Копирует файлы и зовёт `create` с ID задачи и путями копий. Задачи не вышло — копий тоже нет. Выполненную команду лишь повторяет. */
export async function withTaskFiles<T>(db: DatabaseSync, command: TaskCommand, sources: readonly string[],
  create: (id: string, files: string[]) => Promise<T>): Promise<T> {
  const id = taskIdOf(command);
  const dir = taskFilesDir(id);
  const files = copyNames(sources).map((name) => path.join(dir, name));
  const work = async (): Promise<T> => {
    if (isTaskCommandDone(db, command)) return create(id, files);
    try {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      for (const [index, source] of sources.entries()) await copyInto(source, files[index]!);
      return await create(id, files);
    } catch (error) {
      if (!isTaskCommandDone(db, command)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };
  // Второе нажатие с тем же ключом ждёт первое: иначе оно стёрло бы его копии.
  const next = (running.get(id) ?? Promise.resolve()).then(work, work);
  running.set(id, next);
  try {
    return await next;
  } finally {
    if (running.get(id) === next) running.delete(id);
  }
}

/**
 * Копия вложения к уже существующей задаче. Имя задаёт ключ команды: повтор не заводит вторую, а отказ записи убирает
 * свою. Зовёт `add` с путём копии.
 */
export async function withTaskDocument<T>(db: DatabaseSync, command: TaskCommand, taskId: string, source: string,
  add: (file: string) => Promise<T>): Promise<T> {
  // `taskId` пришёл от окна: папка строится только по настоящему идентификатору.
  if (!/^[0-9a-f-]{36}$/.test(taskId)) return add(source);
  const dir = taskFilesDir(taskId);
  const file = path.join(dir, `${createHash('sha256').update(command.commandId).digest('hex').slice(0, 8)}-${copyNames([source])[0]!}`);
  if (isTaskCommandDone(db, command)) return add(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rm(file, { force: true });
  await copyInto(source, file);
  try {
    return await add(file);
  } catch (error) {
    if (!isTaskCommandDone(db, command)) await rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}
