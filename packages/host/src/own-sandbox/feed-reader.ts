/**
 * Чтение живой ленты `own` индексом логов, шкалой расхода и чатом: только из дескриптора, который прошёл проверку
 * `openOwnFeed`. Проверить путь и открыть файл заново нельзя: между этими шагами агент заменит файл или папку ссылкой.
 */

import { Readable } from 'node:stream';
import type { FileHandle } from 'node:fs/promises';
import type { TimelineReader } from '@parley/core';
import { openOwnFeed, OWN_FEED_FILE_MAX } from './feed-root.js';

const CHUNK_BYTES = 1024 * 1024;

/** Байты открытой ленты с `start` до её размера на этот миг: живой процесс может дописывать без конца. Дескриптор закрывает вызывающий. */
export async function* ownFeedChunks(handle: FileHandle, start: number): AsyncGenerator<Buffer> {
  const end = Math.min((await handle.stat()).size, OWN_FEED_FILE_MAX);
  for (let at = start; at < end;) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - at));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
    at += bytesRead;
  }
}

/** Читатель для `createSessionIndexer` и `extendUsageTimeline`. Файл, который читать нельзя, для них отсутствует (ENOENT). */
export function createOwnFeedReader(rootOf: (file: string) => string | undefined): TimelineReader {
  async function open(file: string): Promise<FileHandle> {
    const root = rootOf(file);
    const handle = root === undefined ? null : await openOwnFeed(root, file);
    if (handle === null) throw Object.assign(new Error(`the own run transcript cannot be read: ${file}`), { code: 'ENOENT' });
    return handle;
  }
  async function* chunks(file: string, start: number): AsyncGenerator<Buffer> {
    const handle = await open(file);
    try { yield* ownFeedChunks(handle, start); } finally { await handle.close(); }
  }
  return {
    async stat(file) {
      const handle = await open(file);
      try {
        const { size, ino } = await handle.stat();
        return { size, ino };
      } finally { await handle.close(); }
    },
    open: (file, start) => Readable.from(chunks(file, start)),
  };
}
