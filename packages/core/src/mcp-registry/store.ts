/**
 * Файл реестра: `<дом>/mcp/registry.json` (план 2026-12-04, задача T1.2, §4.1).
 * Чтение — с проверкой схемы: повреждённый файл даёт ошибку с путём, а не пустой реестр, и никогда
 * не перезаписывается. Запись — под файловым замком `registry.lock` (тот же протокол, что у общих
 * файлов проекта в `work/store.ts`: `wx` + pid хозяина, перехват осиротевшего замка, тайм-аут
 * ожидания), временный файл с правами 0600 и `rename`: читатель всегда видит целое.
 * `updateRegistry(fn)` выполняет `чтение → fn → запись` под замком целиком, поэтому конкурентные
 * обновления не теряют записей.
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { parleyHome } from '../home.js';
import { isAlive } from '../work/pid-alive.js';
import { MCP_TIMEOUT_MAX_SEC, REGISTRY_ID_PATTERN } from './types.js';
import type { McpPolicy, McpRegistryFile, McpServerRecord, McpTransport, McpValueMap, StdioTransport } from './types.js';

/** Путь файла реестра. */
export function registryPath(): string {
  return path.join(parleyHome(), 'mcp', 'registry.json');
}

/** Коды отказа: файл повреждён, результат обновления не проходит схему, замок не дождались. */
export class McpRegistryError extends Error {
  constructor(
    readonly code: 'corrupt' | 'invalid' | 'lock-timeout',
    message: string,
  ) {
    super(message);
    this.name = 'McpRegistryError';
  }
}

export interface RegistryWriteOptions {
  /** Замок, не снятый за это время, — ошибка вызова, как у общих файлов проекта. */
  lockTimeoutMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 3000;
const RETRY_MS = 20;
/** Замок без pid старше этого возраста остался от упавшего процесса: свежий пустой файл — чужой писатель. */
const STALE_UNOWNED_LOCK_MS = 10_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const errCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Осиротел ли замок: pid хозяина мёртв; файл без pid — старше 10 с. Ошибка чтения — не осиротел. */
async function isOrphanedLock(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (!info.isFile()) return false;
    const pid = /^(\d+)\n$/.exec(await readFile(file, 'utf8'))?.[1];
    return pid !== undefined ? !isAlive(Number(pid)) : Date.now() - info.mtimeMs > STALE_UNOWNED_LOCK_MS;
  } catch {
    return false;
  }
}

/** Guard перехвата судим только по возрасту: подброшенный живой файл не должен выключать перехват навсегда. */
async function staleGuard(file: string): Promise<boolean> {
  try {
    return Date.now() - (await lstat(file)).mtimeMs > STALE_UNOWNED_LOCK_MS;
  } catch {
    return false;
  }
}

/** Снимает замок, чей хозяин мёртв; перепроверка и снятие — под guard-файлом, как в `work/store.ts`. */
async function removeOrphanedLock(lockFile: string): Promise<boolean> {
  if (!(await isOrphanedLock(lockFile))) return false;
  const guard = `${lockFile}.steal`;
  let handle: FileHandle;
  try {
    handle = await open(guard, 'wx', 0o600);
  } catch (error) {
    if (errCode(error) === 'EEXIST' && (await staleGuard(guard))) await rm(guard, { force: true }).catch(() => {});
    return false;
  }
  try {
    if (!(await isOrphanedLock(lockFile))) return false;
    await rm(lockFile, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
    await rm(guard, { force: true }).catch(() => {});
  }
}

async function acquireLock(lockFile: string, timeoutMs: number): Promise<FileHandle> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let handle: FileHandle;
    try {
      handle = await open(lockFile, 'wx', 0o600);
    } catch (error) {
      if (errCode(error) !== 'EEXIST') throw error;
      if (await removeOrphanedLock(lockFile)) continue;
      if (Date.now() >= deadline)
        throw new McpRegistryError('lock-timeout', `MCP registry lock ${lockFile} was not released within ${timeoutMs} ms`);
      await delay(RETRY_MS);
      continue;
    }
    try {
      await handle.writeFile(`${process.pid}\n`);
    } catch (error) {
      await handle.close();
      await rm(lockFile, { force: true });
      throw error;
    }
    return handle;
  }
}

/** Снимает замок, только если это всё ещё наш файл: перехват мог отдать путь новому хозяину. */
async function releaseLock(handle: FileHandle, lockFile: string): Promise<void> {
  try {
    const own = await handle.stat();
    const current = await lstat(lockFile);
    if (current.dev === own.dev && current.ino === own.ino) await rm(lockFile);
  } catch (error) {
    if (errCode(error) !== 'ENOENT') throw error;
  } finally {
    await handle.close();
  }
}

/** Атомарная замена файла: временный файл с 0600 (против umask — явный chmod) и rename. */
async function writeAtomic(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, file);
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

const corrupt = (file: string, detail: string): McpRegistryError =>
  new McpRegistryError('corrupt', `MCP registry ${file}: ${detail}`);

const isString = (value: unknown): value is string => typeof value === 'string';

/** Значение env/headers: открытая строка или ровно `{ secret: '<.SecretId>' }`. */
function parseValue(value: unknown, file: string, where: string): string | { secret: string } {
  if (isString(value)) return value;
  if (isRecord(value) && Object.keys(value).length === 1 && isString(value.secret) && value.secret.length > 0)
    return { secret: value.secret };
  throw corrupt(file, `${where}: value must be a string or { secret: "<SecretId>" }`);
}

function parseValueMap(value: unknown, file: string, where: string): McpValueMap {
  if (!isRecord(value)) throw corrupt(file, `${where}: expected an object of values`);
  const result: McpValueMap = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!key) throw corrupt(file, `${where}: empty key`);
    result[key] = parseValue(raw, file, `${where}.${key}`);
  }
  return result;
}

function parseTransport(value: unknown, file: string): McpTransport {
  if (!isRecord(value) || !isString(value.kind)) throw corrupt(file, 'transport: expected an object with kind');
  if (value.kind === 'stdio') {
    if (!isString(value.command) || value.command.length === 0)
      throw corrupt(file, 'transport.command: expected a non-empty string');
    if (!Array.isArray(value.args) || !value.args.every(isString))
      throw corrupt(file, 'transport.args: expected an array of strings');
    const transport: StdioTransport = { kind: 'stdio', command: value.command, args: [...value.args], env: parseValueMap(value.env ?? {}, file, 'transport.env') };
    if (value.cwd !== undefined) {
      if (!isString(value.cwd)) throw corrupt(file, 'transport.cwd: expected a string');
      transport.cwd = value.cwd;
    }
    return transport;
  }
  if (value.kind === 'http' || value.kind === 'sse') {
    if (!isString(value.url) || value.url.length === 0)
      throw corrupt(file, `transport.url: expected a non-empty string for ${value.kind}`);
    return { kind: value.kind, url: value.url, headers: parseValueMap(value.headers ?? {}, file, 'transport.headers') };
  }
  throw corrupt(file, `transport.kind: unknown transport "${value.kind}"`);
}

const ONE_OF =
  <T extends string>(values: readonly T[], value: unknown, file: string, where: string): T => {
    if (typeof value === 'string' && (values as readonly string[]).includes(value)) return value as T;
    throw corrupt(file, `${where}: expected one of ${values.map((v) => `"${v}"`).join(' | ')}`);
  };

function parsePolicy(value: unknown, file: string): McpPolicy {
  if (value === 'ask' || value === 'allow') return value;
  if (isRecord(value) && Array.isArray(value.allow) && value.allow.every(isString)) {
    if (value.others === undefined) return { allow: [...value.allow] };
    return { allow: [...value.allow], others: ONE_OF(['deny', 'ask'] as const, value.others, file, 'policy.others') };
  }
  throw corrupt(file, 'policy: expected "ask", "allow" or { allow: string[], others?: "deny" | "ask" }');
}

/** Одна запись реестра целиком; отказ — ошибка с путём файла. */
function parseRecord(value: unknown, file: string, where: string): McpServerRecord {
  if (!isRecord(value)) throw corrupt(file, `${where}: expected an object`);
  if (!isString(value.id) || !REGISTRY_ID_PATTERN.test(value.id))
    throw corrupt(file, `${where}.id: expected a slug matching ${REGISTRY_ID_PATTERN}`);
  if (!isString(value.title) || value.title.length === 0 || value.title.length > 200)
    throw corrupt(file, `${where}.title: expected 1–200 characters`);
  if (typeof value.enabled !== 'boolean') throw corrupt(file, `${where}.enabled: expected a boolean`);
  if (!Array.isArray(value.projects) || !value.projects.every(isString))
    throw corrupt(file, `${where}.projects: expected an array of paths`);
  if (typeof value.timeoutSec !== 'number' || !Number.isFinite(value.timeoutSec) || value.timeoutSec <= 0 || value.timeoutSec > MCP_TIMEOUT_MAX_SEC)
    throw corrupt(file, `${where}.timeoutSec: expected 1–${MCP_TIMEOUT_MAX_SEC}`);
  if (!isString(value.fingerprint) || !/^[a-f0-9]{64}$/.test(value.fingerprint))
    throw corrupt(file, `${where}.fingerprint: expected a sha256 hex`);
  const record: McpServerRecord = {
    id: value.id,
    title: value.title,
    transport: parseTransport(value.transport, file),
    auth: ONE_OF(['none', 'headers', 'oauth'] as const, value.auth, file, `${where}.auth`),
    scope: ONE_OF(['session', 'project', 'shared'] as const, value.scope, file, `${where}.scope`),
    enabled: value.enabled,
    projects: [...value.projects],
    policy: parsePolicy(value.policy, file),
    sampling: ONE_OF(['off', 'ask', 'allow'] as const, value.sampling, file, `${where}.sampling`),
    timeoutSec: value.timeoutSec,
    fingerprint: value.fingerprint,
  };
  if (value.origin !== undefined) {
    if (!isRecord(value.origin) || !isString(value.origin.provider) || !isString(value.origin.file) || !isString(value.origin.name))
      throw corrupt(file, `${where}.origin: expected { provider, file, name } of strings`);
    record.origin = { provider: value.origin.provider, file: value.origin.file, name: value.origin.name };
  }
  return record;
}

/** Целый файл: `{ version: 1, servers: [...] }`, id уникальны. */
function parseRegistry(data: unknown, file: string): McpServerRecord[] {
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.servers))
    throw corrupt(file, 'expected { version: 1, servers: [...] }');
  const servers = data.servers.map((raw, index) => parseRecord(raw, file, `servers[${index}]`));
  const ids = new Set(servers.map((server) => server.id));
  if (ids.size !== servers.length) throw corrupt(file, 'duplicate server id');
  return servers;
}

/**
 * Читает реестр с проверкой схемы. Файла нет — пустой реестр; битый JSON или запись не по схеме —
 * `McpRegistryError('corrupt')` с путём файла, файл остаётся нетронутым.
 */
export async function readRegistry(): Promise<McpServerRecord[]> {
  const file = registryPath();
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (errCode(error) === 'ENOENT') return [];
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw corrupt(file, 'the file is not valid JSON');
  }
  return parseRegistry(data, file);
}

/**
 * `чтение → fn → запись` под одним замком: два обновления подряд не теряют записей.
 * Результат `fn` проходит ту же схему до записи; повреждённый исходный файл — ошибка без перезаписи.
 */
export async function updateRegistry(
  fn: (servers: McpServerRecord[]) => McpServerRecord[],
  options: RegistryWriteOptions = {},
): Promise<McpServerRecord[]> {
  const file = registryPath();
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, 'registry.lock');
  const timeout = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const handle = await acquireLock(lock, timeout);
  try {
    const current = await readRegistry();
    const next = fn(current);
    if (!Array.isArray(next)) throw new McpRegistryError('invalid', `MCP registry update for ${file} must return an array`);
    const servers = next.map((raw, index) => parseRecord(raw, file, `servers[${index}]`));
    if (new Set(servers.map((server) => server.id)).size !== servers.length)
      throw new McpRegistryError('invalid', `MCP registry update for ${file} has duplicate ids`);
    const body: McpRegistryFile = { version: 1, servers };
    await writeAtomic(file, JSON.stringify(body, null, 2) + '\n');
    return servers;
  } finally {
    await releaseLock(handle, lock);
  }
}
