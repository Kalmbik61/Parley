/**
 * «Скопировать в Parley» (план 2026-12-04, §4.6, §4.7, задача T4.1): одна запись конфига провайдера
 * становится записью реестра, а исходник остаётся на месте («Перенести» с удалением — T4.2).
 *
 * Дорога одна:
 * 1. читатель этого формата перечитывает запись со значениями (`readEntryValues` того же модуля);
 * 2. `${VAR}`, `env_vars`, `bearer_token_env_var` и `env_http_headers` раскрываются из окружения
 *    хоста; нет переменной — отказ по её имени, значение не печатается (§4.6);
 * 3. `command` у stdio становится абсолютным путём: `~` раскрывается, имя ищется в `PATH` хоста,
 *    не найдено — отказ по имени команды (§4.1);
 * 4. каждое значение env и headers уходит в `writeRecordSecret`, в записи остаётся только `{ secret }`
 *    (§4.1, T1.3);
 * 5. `id` — slug из имени (или переданный), свободный: занят — суффиксы `-2`, `-3` (§4.1);
 * 6. до записи в реестр выполняется проверка подключения (§4.7): `failed` — записи нет, секреты этой
 *    записи удалены; `auth-required` — запись сохраняется, OAuth-токены провайдера не переносятся
 *    (§4.5); `ok` — сохраняется с числами каталогов в ответе.
 *
 * Значения секретов не попадают ни в ответ, ни в журнал, ни в текст отказа: там только имена
 * переменных, команд и ключей.
 */

import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import {
  MCP_TIMEOUT_MAX_SEC,
  fingerprint,
  recordDefaults,
  readRegistry,
  readMcpSecret,
  removeRecordSecrets,
  updateRegistry,
  writeRecordSecret,
  type McpServerOrigin,
  type McpServerRecord,
  type StdioTransport,
  type McpTransport,
  type McpValueMap,
} from '@parley/core';
import type { McpImportResult, McpProbeResult } from '@parley/protocol';
import { secretValues } from '../capabilities/redact.js';
import { scrubErrorText } from '../mcp-broker/connection.js';
import { probeRecord } from '../mcp-broker/probe.js';
import { readEntryValues as readClaudeEntry } from './claude.js';
import { readEntryValues as readCodexEntry } from './codex.js';
import { readEntryValues as readGrokEntry } from './grok.js';
import { readEntryValues as readKimiEntry } from './kimi.js';
import { readEntryValues as readOpenCodeEntry } from './opencode.js';
import { readEntryValues as readQwenEntry } from './qwen.js';
import { registryIndexes } from './index.js';
import type { EntryOptions, EntryReader, EntryValues } from './types.js';

/** Длина `id`-slug (§4.1): суффикс уникальности учитывается в этих пределах. */
const ID_MAX_LENGTH = 40;

/** Потолок заголовка записи: `store.ts` не принимает длиннее (§4.1). */
const TITLE_MAX_LENGTH = 200;

/** Потолок значения в хранилище секретов (`MCP_SECRET_MAX_BYTES` в core, T1.3): длиннее — отказ. */
const SECRET_MAX_BYTES = 64 * 1024;

/** Отказ переноса: `code` — код ответа хоста, `message` и `data` — без значений секретов. */
export class McpImportError extends Error {
  constructor(
    readonly code: 'bad_request' | 'not_found' | 'conflict',
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpImportError';
  }
}

/** Читатели значений по провайдерам таблицы §4.6. Карта, а не объект: имя провайдера приходит из окна. */
const ENTRY_READERS = new Map<string, EntryReader>([
  ['claude', readClaudeEntry],
  ['codex', readCodexEntry],
  ['qwen', readQwenEntry],
  ['opencode', readOpenCodeEntry],
  ['kimi', readKimiEntry],
  ['grok', readGrokEntry],
]);

/** Свои провайдеры (`custom:<id>`) хранят серверы в том же Claude-формате (§4.6). */
function readerFor(provider: string): EntryReader | null {
  if (provider.startsWith('custom:')) return ENTRY_READERS.get('claude') ?? null;
  return ENTRY_READERS.get(provider) ?? null;
}

/** `${ИМЯ}` — обращение к переменной окружения хоста; раскрывается только при переносе (§4.6). */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Подстановка `${VAR}` из окружения хоста. Переменной нет или она пуста — отказ по имени: значение
 * не известно, а пустая переменная для сервера равна отсутствующей. Имя переменной — не секрет; её
 * значение в текст отказа не попадает.
 */
function expandRefs(text: string, env: NodeJS.ProcessEnv, where: string): string {
  return text.replace(ENV_REFERENCE, (_whole, variable: string) => {
    const value = env[variable];
    if (value === undefined || value === '')
      throw new McpImportError('bad_request', `environment variable ${variable} is not set (${where})`);
    return value;
  });
}

/** `~` и `~/…` — домашний каталог (тот же смысл, что в `fingerprint()`); остальное без изменений. */
function expandHome(value: string, userHome: string): string {
  if (value === '~') return userHome;
  if (value.startsWith('~/') || (path.sep === '\\' && value.startsWith('~\\')))
    return path.join(userHome, value.slice(2));
  return value;
}

/**
 * Карта значений из конфига: `${VAR}` раскрыты, пустые строки убраны (`writeRecordSecret` пустое
 * значение не хранит). Ссылки `{ secret }` в конфиге провайдера быть не может — читатели отдают
 * строки, не-строковые значения формата (число, объект) в запись не кладутся.
 */
function expandValues(map: McpValueMap, env: NodeJS.ProcessEnv, where: string): McpValueMap {
  const out: McpValueMap = {};
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== 'string') continue;
    const expanded = expandRefs(value, env, `${where} ${key}`);
    if (expanded === '') continue;
    // Хранилище секретов держит значение до 64 КиB включительно: длиннее — отказ по имени ключа.
    if (Buffer.byteLength(expanded, 'utf8') > SECRET_MAX_BYTES)
      throw new McpImportError('bad_request', `value of ${where} ${key} is longer than ${SECRET_MAX_BYTES} bytes`);
    out[key] = expanded;
  }
  return out;
}

/**
 * Транспорт со значениями из окружения хоста (§4.6): `url`, `command`, `cwd`, `args` и все значения
 * env и headers проходят через одну подстановку `${VAR}`.
 */
function expandTransport(transport: McpTransport, env: NodeJS.ProcessEnv, userHome: string): McpTransport {
  if (transport.kind === 'stdio') {
    const stdio: StdioTransport = {
      kind: 'stdio',
      command: expandHome(expandRefs(transport.command, env, 'command'), userHome),
      args: transport.args.map((arg) => expandRefs(arg, env, 'args')),
      env: expandValues(transport.env, env, 'env'),
    };
    if (transport.cwd !== undefined) stdio.cwd = expandHome(expandRefs(transport.cwd, env, 'cwd'), userHome);
    return stdio;
  }
  return {
    kind: transport.kind,
    url: expandRefs(transport.url, env, 'url'),
    headers: expandValues(transport.headers, env, 'header'),
  };
}

/**
 * Абсолютный путь команды stdio (§4.1: `command` хранится абсолютным). Имя ищется в `PATH` хоста;
 * относительный путь с разделителем не угадывается — отказ по имени команды.
 */
export async function absoluteCommand(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (path.isAbsolute(command)) return command;
  if (command.includes('/') || command.includes(path.sep)) {
    throw new McpImportError(
      'bad_request',
      `command "${command}" was not found in PATH (relative paths are not resolved)`,
    );
  }
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Не этот каталог: пробуем следующий.
    }
  }
  throw new McpImportError('bad_request', `command "${command}" was not found in PATH`);
}

/** Slug из имени сервера (§4.1: `[a-z0-9-]{1,40}`); пустой после чистки — общий корень. */
export function slugFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, ID_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug === '' ? 'mcp-server' : slug;
}

/**
 * Свободный `id`: занят — суффиксы `-2`, `-3`, …, где надо урезанная основа, чтобы влезть в 40
 * символов (§4.1). `taken` конечен, поэтому перебор всегда кончается; потолок — размер реестра плюс
 * два шага.
 */
export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let index = 2; index <= taken.size + 2; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, ID_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new McpImportError('conflict', `MCP id "${base}" is already taken`);
}

// Значения записываются до probe. Два импорта одного id не должны делить секреты:
// проигравший перенос удаляет только секреты своей попытки.
const importingIds = new Set<string>();

/** Ручные правки и перенос используют один namespace секретов. */
export function reserveMcpMutationId(id: string): (() => void) | null {
  if (importingIds.has(id)) return null;
  importingIds.add(id);
  return () => { importingIds.delete(id); };
}

async function reserveImportId(base: string): Promise<string> {
  const taken = new Set<string>();
  for (;;) {
    const id = uniqueId(base, new Set([...taken, ...importingIds]));
    importingIds.add(id);
    let available = false;
    try {
      for (const record of await readRegistry()) taken.add(record.id);
      available = !taken.has(id);
      if (available) return id;
    } finally {
      if (!available) importingIds.delete(id);
    }
  }
}

/** Каждое значение записи в общий storage (§4.1): в карте остаются только ссылки `{ secret }`. */
async function storeValues(serverId: string, map: McpValueMap): Promise<McpValueMap> {
  const stored: McpValueMap = {};
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== 'string') continue;
    stored[key] = await writeRecordSecret(serverId, key, value);
  }
  return stored;
}

/** Запись реестра из значения источника: секреты, подсказки переноса, scope и отпечаток (§4.1, §4.6). */
async function buildRecord(
  source: McpServerOrigin,
  values: EntryValues,
  transport: McpTransport,
  id: string,
  title: string,
  userHome: string,
): Promise<McpServerRecord> {
  const defaults = recordDefaults(transport);
  const stored: McpTransport =
    transport.kind === 'stdio'
      ? { ...transport, env: await storeValues(id, transport.env) }
      : { ...transport, headers: await storeValues(id, transport.headers) };
  // §4.6: белый список инструментов и тайм-аут с потолком `MCP_TIMEOUT_MAX_SEC`.
  const allowTools = values.hints.allowTools;
  const timeoutSec = Math.max(
    1,
    Math.min(values.hints.timeoutSec ?? defaults.timeoutSec, MCP_TIMEOUT_MAX_SEC),
  );
  return {
    id,
    title,
    transport: stored,
    auth: values.auth,
    ...defaults,
    policy: allowTools === undefined || allowTools.length === 0 ? defaults.policy : { allow: allowTools },
    timeoutSec,
    origin: source,
    fingerprint: fingerprint(stored, { userHome }),
  };
}

/**
 * Команда stdio становится абсолютной (§4.1); для HTTP и SSE транспорта делать нечего.
 */
async function absolutize(transport: McpTransport, env: NodeJS.ProcessEnv): Promise<McpTransport> {
  if (transport.kind !== 'stdio') return transport;
  return { ...transport, command: await absoluteCommand(transport.command, env) };
}

/**
 * Одна запись в конец реестра под замком `updateRegistry`. Занятый id — `conflict` без изменений:
 * гонка двух переносов одного имени редка, а перезаписать чужую запись опаснее, чем отказать.
 */
async function saveRecord(record: McpServerRecord): Promise<void> {
  try {
    await updateRegistry((servers) => {
      if (servers.some((server) => server.id === record.id))
        throw new McpImportError('conflict', `MCP id "${record.id}" was taken while copying`);
      return [...servers, record];
    });
  } catch (error) {
    if (error instanceof McpImportError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new McpImportError('conflict', `MCP registry could not be updated: ${detail}`);
  }
}

export interface ImportServerOptions {
  /** Откуда брать запись: провайдер, файл конфига и имя сервера в нём (§4.6). */
  source: McpServerOrigin;
  /** `id` новой записи; без него — slug из имени. */
  id?: string;
  /** Заголовок; без него — имя сервера у провайдера. */
  title?: string;
  /** Дом пользователя: база для `~` и для `fingerprint`. */
  userHome: string;
  /** Окружение хоста для `${VAR}` и поиска команды в PATH; по умолчанию окружение процесса. */
  env?: NodeJS.ProcessEnv;
  /** Тайм-аут проверки до записи (§4.7); тест укорачивает его. */
  probeTimeoutMs?: number;
  /** Перенос проверяет снимок источника после probe, до записи в реестр. */
  beforeSave?: () => void;
}

/**
 * Копирует одну запись конфига провайдера в реестр. Отказ — `McpImportError` (`bad_request` на
 * нераскрытую переменную, ненайденную команду или битую запись, `not_found` на отсутствующую запись,
 * `conflict` на гонку id). При отказе проверки подключения реестр не меняется, а секреты этой записи
 * удалены (§4.7).
 */
export async function importServer(options: ImportServerOptions): Promise<McpImportResult> {
  const { source } = options;
  const reader = readerFor(source.provider);
  if (reader === null)
    throw new McpImportError('bad_request', `provider "${source.provider}" has no MCP config reader`);
  if (!path.isAbsolute(source.file))
    throw new McpImportError('bad_request', 'the source config file must be an absolute path');

  const entryOptions: EntryOptions = {
    file: source.file,
    name: source.name,
    userHome: options.userHome,
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  const entry = await reader(entryOptions);
  if (entry === null)
    throw new McpImportError('not_found', `MCP server "${source.name}" was not found in ${source.file}`);

  const env = options.env ?? process.env;
  const expanded = expandTransport(entry.transport, env, options.userHome);
  const transport = await absolutize(expanded, env);
  const records = await readRegistry();
  const { byFingerprint } = registryIndexes(records);
  const existingId = byFingerprint.get(fingerprint(transport, { userHome: options.userHome }))
    ?? byFingerprint.get(fingerprint(expanded, { userHome: options.userHome }));
  const existing = records.find((record) => record.id === existingId);
  if (existing !== undefined) {
    const previous = existing.transport;
    const stored = previous.kind === 'stdio' ? previous.env : previous.headers;
    const incoming = transport.kind === 'stdio' ? transport.env : transport.headers;
    let equal = Object.keys(stored).length === Object.keys(incoming).length;
    for (const [key, value] of Object.entries(stored)) {
      const secretId = `mcp:${existing.id}:${key}` as const;
      const resolved = typeof value === 'string' ? value : value.secret === secretId ? await readMcpSecret(secretId) : null;
      if (resolved === null || resolved !== incoming[key]) equal = false;
    }
    if (previous.kind !== 'stdio' && transport.kind !== 'stdio' &&
        new URL(previous.url).search !== new URL(transport.url).search) equal = false;
    if (!equal) throw new McpImportError('conflict', 'MCP server already exists with different values.', { reason: 'different-values' });
    options.beforeSave?.();
    return { id: existing.id, status: 'existing' };
  }

  const id = await reserveImportId(options.id ?? slugFromName(source.name));
  try {
    const title = (options.title ?? source.name).trim().slice(0, TITLE_MAX_LENGTH) || id;
    let record: McpServerRecord;
    let probe: McpProbeResult;
    try {
      record = await buildRecord(source, entry, transport, id, title, options.userHome);
      probe = await probeRecord(
        record,
        options.probeTimeoutMs === undefined ? {} : { timeoutMs: options.probeTimeoutMs },
      );
      options.beforeSave?.();
    } catch (error) {
      // Всё, что упало до записи в реестр, не оставляет сиротских секретов: id ещё свободен.
      await removeRecordSecrets(id);
      throw error;
    }
    // §4.7: отказ проверки — запись не сохраняется, её секреты удалены.
    if (probe.status === 'failed') {
      await removeRecordSecrets(id);
      // Сервер мог повторить в stderr или теле ответа значения, которые импорт раскрыл из конфига.
      const secrets = secretValues(transport);
      throw new McpImportError('bad_request', scrubErrorText(probe.message, secrets) ?? 'MCP connection check failed.', {
        stderrTail: scrubErrorText(probe.stderrTail, secrets) ?? '',
      });
    }
    await saveRecord(record);
    if (probe.status === 'auth-required') return { id, status: 'auth-required' };
    return { id, status: 'ok', tools: probe.tools, resources: probe.resources, prompts: probe.prompts };
  } finally {
    importingIds.delete(id);
  }
}
