import { randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isValidCustomProviderId, removeRecord, type McpServerOrigin } from '@parley/core';
import { mcpReturnRequest, type McpMoveResult, type McpReturnParams, type McpReturnResult } from '@parley/protocol';
import { HostError } from '../errors.js';
import { removeProviderEntry } from './config-edit.js';
import { importServer, McpImportError, type ImportServerOptions } from './import.js';

const MAX_CONFIG_BYTES = 1024 * 1024;
const PROVIDERS = new Set(['claude', 'codex', 'qwen', 'opencode', 'kimi']);
type Snapshot = { bytes: Buffer; mode: number; dev: number; ino: number };

function configPath({ provider, file, name }: McpServerOrigin): string {
  if (!PROVIDERS.has(provider) && !(provider.startsWith('custom:') && isValidCustomProviderId(provider.slice(7))))
    throw new HostError('bad_request', 'This provider does not support moving MCP entries.');
  if (!path.isAbsolute(file)) throw new HostError('bad_request', 'The provider config path must be absolute.');
  if (name === 'parley') throw new HostError('bad_request', 'The managed Parley entry cannot be moved.');
  return path.resolve(file);
}

function readSnapshot(file: string): Snapshot {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new HostError('not_found', 'Provider config or backup was not found.');
    throw new HostError('conflict', 'Provider config or backup could not be opened safely.');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error();
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_CONFIG_BYTES) throw new Error();
    return { bytes, mode: info.mode & 0o777, dev: info.dev, ino: info.ino };
  } catch {
    throw new HostError('conflict', 'Provider config or backup is not a readable regular file within the size limit.');
  } finally {
    closeSync(fd);
  }
}

function withoutEntry(snapshot: Snapshot, source: McpServerOrigin): Buffer {
  try {
    // BOM и переводы строк сохраняются. Некорректный UTF-8 не переписываем с заменой символов.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes);
    return Buffer.from(removeProviderEntry(text, source));
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('conflict', 'Provider config is not valid UTF-8.');
  }
}

function verifyUnchanged(file: string, before: Snapshot): void {
  try {
    const current = readSnapshot(file);
    if (current.dev === before.dev && current.ino === before.ino &&
        current.mode === before.mode && current.bytes.equals(before.bytes)) return;
  } catch {
    // Удаление файла или подмена симлинком тоже считаются изменением.
  }
  throw new HostError('conflict', 'Provider config changed before it could be updated.');
}

/** Записывает новый файл с заданными правами, не перезаписывая существующие пути. */
async function createFile(file: string, bytes: Buffer, mode: number): Promise<void> {
  const fd = await open(file, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(bytes);
      await fd.chmod(mode);
      await fd.sync();
    } finally {
      await fd.close();
    }
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  }
}

async function replaceConfig(file: string, before: Snapshot, bytes: Buffer, backup?: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.parley-mcp-${randomUUID()}.tmp`);
  let tempCreated = false;
  let backupCreated = false;
  try {
    verifyUnchanged(file, before);
    await createFile(temp, bytes, before.mode);
    tempCreated = true;
    if (backup !== undefined) {
      verifyUnchanged(file, before);
      await createFile(backup, before.bytes, 0o600);
      backupCreated = true;
    }
    // В одном синхронном участке: другой запрос хоста не вклинится между проверкой и rename.
    verifyUnchanged(file, before);
    renameSync(temp, file);
    tempCreated = false;
  } catch (error) {
    if (backupCreated && backup !== undefined) await unlink(backup).catch(() => {});
    if (error instanceof HostError) throw error;
    throw new HostError('conflict', 'Provider config could not be updated safely.');
  } finally {
    if (tempCreated) await unlink(temp).catch(() => {});
  }
}

export async function moveServer(options: ImportServerOptions): Promise<McpMoveResult> {
  const file = configPath(options.source);
  const before = readSnapshot(file);
  const next = withoutEntry(before, options.source);
  let copied;
  try {
    copied = await importServer({
      ...options,
      source: { ...options.source, file },
      beforeSave: () => verifyUnchanged(file, before),
    });
  } catch (error) {
    verifyUnchanged(file, before);
    if (error instanceof HostError) throw error;
    // Проверяемый процесс/HTTP-сервер может отразить секреты в stderr или в ответе.
    if (error instanceof McpImportError)
      throw new HostError(error.code, 'MCP server could not be copied from the provider config.', error.data?.reason === 'different-values' ? { reason: 'different-values' } : undefined);
    throw new HostError('internal', 'MCP server could not be copied from the provider config.');
  }

  const backupId = `${Date.now()}-${randomUUID()}`;
  try {
    await replaceConfig(file, before, next, `${file}.parley-bak-${backupId}`);
  } catch (error) {
    try {
      if (copied.status !== 'existing') await removeRecord(copied.id);
    } catch {
      throw new HostError('internal', 'Provider config was not updated and the Parley copy could not be rolled back.');
    }
    throw error;
  }
  return { ...copied, backupId };
}

export async function returnServer({ source, backupId }: McpReturnParams): Promise<McpReturnResult> {
  const file = configPath(source);
  if (!mcpReturnRequest.shape.backupId.safeParse(backupId).success) throw new HostError('bad_request', 'Invalid MCP backup id.');
  const before = readSnapshot(file);
  const backup = readSnapshot(`${file}.parley-bak-${backupId}`);
  // Нельзя накатывать снимок целого файла поверх более новых настроек.
  if (!before.bytes.equals(withoutEntry(backup, source)))
    throw new HostError('conflict', 'Provider config no longer matches the moved backup.');
  await replaceConfig(file, before, backup.bytes);
  return { restored: true };
}
