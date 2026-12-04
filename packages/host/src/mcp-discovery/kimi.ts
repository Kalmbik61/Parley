/**
 * Читатель Kimi Code (план 2026-12-04, §4.6, задачи T3.5 и T3.7): два слоя `mcp.json`.
 *
 * Дом — тот же путь, что открывают CLI и регистрация Parley: `kimiHome` из
 * `providers/kimi-env.js` (`KIMI_CODE_HOME`, иначе `<home>/.kimi-code`) — область `user`. Слой
 * проекта — `<проект>/.kimi-code/mcp.json` (область `project`): `resolveMcpJsonPaths` из бинарника
 * kimi 2.8.1 (см. `docs/research/2026-12-04-kimi-grok-mcp.md`). Запись верхнего слоя с тем же именем
 * заменяет нижнюю целиком, а не полями, поэтому читатель держит одну запись на имя и верхний слой
 * перекрывает нижний: переносить нужно то, что Kimi действительно запускает.
 *
 * Третий слой — корневой `.mcp.json` проекта (совместимость с Claude) — здесь не разбирается: его
 * находит читатель Claude (T3.1), а сводка T3.7 связывает находки по `fingerprint`.
 *
 * Формат — `mcpServers` в стиле Claude (`type`, `command`, `args`, `env`, `url`, `headers`); запись
 * `parley`, которую кладёт туда сам Parley (`kimi/registration.ts`), пропускается. Значения `env` и
 * `headers` наружу не выходят: в транспорте — пустые карты, имена ключей — в `envKeys` и `headerKeys`.
 * Kimi читает слой проекта только в доверенной папке; читатель на доверие не смотрит — его задача
 * показать, что настроено, а экран переноса решает, что предлагать (§4.8).
 */

import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fingerprint, type DiscoveredScope, type DiscoveredServer, type McpTransport } from '@parley/core';
import { kimiHome } from '../providers/kimi-env.js';
import { authOf, stringValues, withoutValues } from './values.js';
import type {
  DiscoveryDiagnostic,
  DiscoveryReader,
  DiscoveryResult,
  EntryOptions,
  EntryValues,
} from './types.js';

type Json = Record<string, unknown>;

/** Подпапка конфига и имя файла — и в доме, и в проекте одинаковые. */
const KIMI_DIR = '.kimi-code';
const MCP_FILE = 'mcp.json';

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

interface ParsedServer {
  /** Транспорт со значениями `env`/`headers`: наружу уходит обнулённым (`withoutValues`), переносу — как есть. */
  transport: McpTransport;
  envKeys: string[];
  headerKeys: string[];
}

/**
 * Разбор одной записи `mcpServers`. `null` — запись не годится, причина добавлена в `diagnostics`:
 * битая запись не роняет чтение, остальные серверы файла всё равно находятся.
 */
function parseEntry(name: string, raw: unknown, file: string, diagnostics: DiscoveryDiagnostic[]): ParsedServer | null {
  const skip = (why: string): null => {
    diagnostics.push({ file, message: `Kimi MCP server "${name}" was skipped: ${why}.` });
    return null;
  };
  if (!isRecord(raw)) return skip('the entry is not an object');
  const command = raw.command;
  const url = raw.url;
  const args = raw.args;
  const env = raw.env;
  const headers = raw.headers;
  if (command !== undefined && (typeof command !== 'string' || command === ''))
    return skip('"command" is not a non-empty string');
  if (url !== undefined && (typeof url !== 'string' || url === '')) return skip('"url" is not a non-empty string');
  if (args !== undefined && !(Array.isArray(args) && args.every((arg): arg is string => typeof arg === 'string')))
    return skip('"args" is not an array of strings');
  if (env !== undefined && !isRecord(env)) return skip('"env" is not an object');
  if (headers !== undefined && !isRecord(headers)) return skip('"headers" is not an object');
  const declared = raw.type;
  if (declared !== undefined && typeof declared !== 'string') return skip('"type" is not a string');
  // `streamable_http` и `streamable-http` — тот же HTTP-транспорт в написании других CLI.
  const normalized = declared?.toLowerCase().replace(/[_-]/g, '');
  let kind: 'stdio' | 'http' | 'sse';
  if (normalized === undefined) {
    // Без `type` в стиле Claude: команда — stdio, адрес — HTTP.
    if (typeof command === 'string') kind = 'stdio';
    else if (typeof url === 'string') kind = 'http';
    else return skip('neither "command" nor "url" is set');
  } else if (normalized === 'stdio') {
    if (typeof command !== 'string') return skip('a stdio entry has no "command"');
    kind = 'stdio';
  } else if (normalized === 'http' || normalized === 'streamablehttp') {
    if (typeof url !== 'string') return skip('an http entry has no "url"');
    kind = 'http';
  } else if (normalized === 'sse') {
    if (typeof url !== 'string') return skip('an sse entry has no "url"');
    kind = 'sse';
  } else return skip(`unsupported "type" ${JSON.stringify(declared)}`);
  // Значения env/headers в транспорт записи кладываются здесь: наружу они уходят обнулёнными (§4.6),
  // а перенос (T4.1) читает их этим же разбором.
  const transport: McpTransport =
    kind === 'stdio'
      ? { kind, command: command as string, args: args === undefined ? [] : (args as string[]), env: stringValues(env) }
      : { kind, url: url as string, headers: stringValues(headers) };
  return {
    transport,
    envKeys: env === undefined ? [] : Object.keys(env),
    headerKeys: headers === undefined ? [] : Object.keys(headers),
  };
}

/**
 * Карта `mcpServers` одного файла и диагностики чтения и разбора; отсутствующий файл — пусто без
 * диагностики (контракт читателей). Одна и та же дорога для читателя и для переноса (T4.1).
 */
async function readServersMap(file: string): Promise<{ servers: Json | null; diagnostics: DiscoveryDiagnostic[] }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Отсутствующий файл — не ошибка и не диагностика: Kimi без MCP-конфига просто не имеет серверов.
    if (code === 'ENOENT') return { servers: null, diagnostics: [] };
    return { servers: null, diagnostics: [{ file, message: `Kimi mcp.json could not be read (${code ?? 'error'}).` }] };
  }
  let document: unknown;
  try {
    document = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return { servers: null, diagnostics: [{ file, message: 'Kimi mcp.json is not valid JSON and was skipped.' }] };
  }
  if (!isRecord(document))
    return { servers: null, diagnostics: [{ file, message: 'Kimi mcp.json is not a JSON object and was skipped.' }] };
  if (document.mcpServers === undefined) return { servers: null, diagnostics: [] };
  if (!isRecord(document.mcpServers))
    return {
      servers: null,
      diagnostics: [{ file, message: 'Kimi mcp.json "mcpServers" is not an object and was skipped.' }],
    };
  return { servers: document.mcpServers, diagnostics: [] };
}

/** Один слой `mcp.json`: его серверы и диагностики; нет файла — пусто и без диагностики. */
async function readLayer(file: string, scope: DiscoveredScope, userHome: string): Promise<DiscoveryResult> {
  const { servers: entries, diagnostics } = await readServersMap(file);
  const servers: DiscoveredServer[] = [];
  if (entries === null) return { servers, diagnostics };
  for (const [name, entry] of Object.entries(entries)) {
    // Запись `parley` кладёт в файл сам Parley (kimi/registration.ts) — в поиске она не нужна.
    if (name === 'parley') continue;
    const parsed = parseEntry(name, entry, file, diagnostics);
    if (parsed === null) continue;
    const transport = withoutValues(parsed.transport);
    servers.push({
      provider: 'kimi',
      file,
      scope,
      name,
      transport,
      envKeys: parsed.envKeys,
      headerKeys: parsed.headerKeys,
      auth: transport.kind !== 'stdio' && parsed.headerKeys.length > 0 ? 'headers' : 'none',
      fingerprint: fingerprint(transport, { userHome }),
    });
  }
  return { servers, diagnostics };
}

/**
 * Значения одной записи `mcpServers` конфига Kimi для переноса (план 2026-12-04, §4.6, задача T4.1):
 * тот же `parseEntry`, что у читателя, но транспорт остаётся со значениями `env` и `headers`.
 * `null` — записи нет, файл не читается, или это сервер `parley`, который кладёт сам Parley.
 */
export async function readEntryValues(options: EntryOptions): Promise<EntryValues | null> {
  if (options.name === 'parley') return null;
  const { servers } = await readServersMap(options.file);
  if (servers === null) return null;
  const parsed = parseEntry(options.name, servers[options.name], options.file, []);
  if (parsed === null) return null;
  return { transport: parsed.transport, auth: authOf(parsed.transport), hints: {} };
}

/** Путь слоя проекта: `<проект>/.kimi-code/mcp.json`; симлинки раскрываем, как `kimiHome`. */
async function projectFile(project: string): Promise<string> {
  const dir = path.join(project, KIMI_DIR);
  return path.join(await realpath(dir).catch(() => dir), MCP_FILE);
}

export const readKimiMcp: DiscoveryReader = async (options) => {
  const env = options.env ?? process.env;
  // Дом — как у CLI и регистрации; `HOME` подменяется данным `userHome`, чтобы тесты не читали настоящий `~`.
  const home = await kimiHome({ ...env, HOME: env.HOME || options.userHome }, options.project ?? options.userHome);
  const user = path.join(home, MCP_FILE);
  const targets: { file: string; scope: DiscoveredScope }[] = [{ file: user, scope: 'user' }];
  if (options.project !== undefined) {
    const project = await projectFile(options.project);
    // Тот же файл под двумя именами (`KIMI_CODE_HOME` = `<проект>/.kimi-code`) читается один раз.
    if (path.resolve(project) !== path.resolve(user)) targets.push({ file: project, scope: 'project' });
  }
  const reads = await Promise.all(targets.map((target) => readLayer(target.file, target.scope, options.userHome)));
  const servers = new Map<string, DiscoveredServer>();
  const diagnostics: DiscoveryDiagnostic[] = [];
  for (const read of reads) {
    diagnostics.push(...read.diagnostics);
    // Порядок слоёв — снизу вверх: верхняя запись с тем же именем заменяет нижнюю целиком.
    for (const server of read.servers) servers.set(server.name, server);
  }
  return { servers: [...servers.values()], diagnostics };
};
