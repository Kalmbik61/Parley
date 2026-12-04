/**
 * Читатель MCP-серверов Qwen Code (план 2026-12-04, §4.6, задача T3.3).
 *
 * Файлы: `$QWEN_HOME/settings.json` (по умолчанию `~/.qwen`) — область пользователя,
 * `<проект>/.qwen/settings.json` — область проекта и системный файл настроек
 * (`qwenSystemSettingsPath` в core, `QWEN_CODE_SYSTEM_SETTINGS_PATH`) — тоже область пользователя:
 * отдельной административной области в `DiscoveredServer` нет. Ключ — `mcpServers`, одна запись на
 * сервер; записи `parley` пропускаются (его кладёт Parley).
 *
 * Транспорт выбирается по полям записи в том же порядке, что и сам qwen 0.27.2 (`summarize`,
 * `buildMcpInfo`): `httpUrl` — streamable HTTP, `url` — SSE, `command` — stdio. Файлы Qwen читаются
 * как JSON с комментариями (`jsonc.ts`), значения `env` и `headers` наружу не выходят. `timeout`
 * (миллисекунды), `trust`, `includeTools` и `excludeTools` в модель реестра не входят и возвращаются
 * отдельным необязательным полем `qwen`.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { MCP_SERVER_NAME, fingerprint, qwenSystemSettingsPath } from '@parley/core';
import type { DiscoveredScope, DiscoveredServer, McpAuth, McpTransport } from '@parley/core';
import { UNTERMINATED_BLOCK_COMMENT, parseJsonc } from './jsonc.js';
import type {
  DiscoveryDiagnostic,
  DiscoveryOptions,
  DiscoveryReader,
  DiscoveryResult,
} from './types.js';

/** Значение `provider` у всех найденных записей. */
const PROVIDER = 'qwen';

/** Поля записи Qwen, которых нет в `DiscoveredServer`: переносятся в `policy`, `timeoutSec` и списки инструментов (§4.6). */
export interface QwenServerExtension {
  /** `timeout` записи, миллисекунды (у Qwen тайм-аут вызова именно в мс). */
  timeoutMs?: number;
  /** `trust`: инструменты сервера работают без вопроса человеку. */
  trust?: boolean;
  /** `includeTools`: белый список инструментов. */
  includeTools?: string[];
  /** `excludeTools`: чёрный список инструментов. */
  excludeTools?: string[];
}

/** Сервер из конфига Qwen: `DiscoveredServer` плюс необязательное поле расширения. */
export interface QwenDiscoveredServer extends DiscoveredServer {
  qwen?: QwenServerExtension;
}

/** Результат читателя: те же серверы, что и в контракте, но типизированные. */
export interface QwenDiscoveryResult extends DiscoveryResult {
  servers: QwenDiscoveredServer[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Непустая строка с полями, как сама Qwen (`command.trim()`, `url.trim()`): `url: ""` — это отсутствие транспорта. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** Имена ключей строковой карты; нестроковые значения Qwen отбрасывает, их среди имён нет. */
const keys = (value: unknown): string[] =>
  isObject(value) ? Object.keys(value).filter((key) => typeof value[key] === 'string') : [];

/** Строковый массив, если он строковый; всё остальное — как будто поля нет. */
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined;

/** Каталог настроек пользователя: абсолютный `$QWEN_HOME`, иначе `<дом>/.qwen` (как `qwenHome()` в core). */
function qwenUserDir(userHome: string, env: NodeJS.ProcessEnv): string {
  const override = env['QWEN_HOME'];
  return override && path.isAbsolute(override) ? override : path.join(userHome, '.qwen');
}

/** Поля расширения из записи; `undefined`, когда в записи нет ни одного из них. */
function qwenExtension(raw: Json): QwenServerExtension | undefined {
  const out: QwenServerExtension = {};
  const timeout = raw['timeout'];
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0)
    out.timeoutMs = timeout;
  if (typeof raw['trust'] === 'boolean') out.trust = raw['trust'];
  const includeTools = strings(raw['includeTools']);
  if (includeTools !== undefined) out.includeTools = includeTools;
  const excludeTools = strings(raw['excludeTools']);
  if (excludeTools !== undefined) out.excludeTools = excludeTools;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Разбор одной записи `mcpServers`: сервер, либо причина, по которой её не удалось разобрать. */
function parseServer(
  name: string,
  raw: unknown,
  file: string,
  scope: DiscoveredScope,
  userHome: string,
): { server?: QwenDiscoveredServer; problem?: string } {
  if (!isObject(raw)) return { problem: `mcpServers.${name} is not an object` };
  const httpUrl = text(raw['httpUrl']);
  const url = text(raw['url']);
  const command = text(raw['command']);
  const headerKeys = keys(raw['headers']);
  let transport: McpTransport;
  let envKeys: string[] = [];
  if (httpUrl !== undefined) {
    transport = { kind: 'http', url: httpUrl, headers: {} };
  } else if (url !== undefined) {
    transport = { kind: 'sse', url, headers: {} };
  } else if (command !== undefined) {
    envKeys = keys(raw['env']);
    const cwd = text(raw['cwd']);
    transport = {
      kind: 'stdio',
      command,
      args: strings(raw['args']) ?? [],
      env: {},
      ...(cwd === undefined ? {} : { cwd }),
    };
  } else {
    return { problem: `mcpServers.${name} has none of httpUrl, url, command` };
  }
  const headerNames = transport.kind === 'stdio' ? [] : headerKeys;
  const oauth = isObject(raw['oauth']) && raw['oauth']['enabled'] === true;
  const auth: McpAuth = oauth ? 'oauth' : headerNames.length > 0 ? 'headers' : 'none';
  const qwen = qwenExtension(raw);
  return {
    server: {
      provider: PROVIDER,
      file,
      scope,
      name,
      transport,
      envKeys,
      headerKeys: headerNames,
      auth,
      fingerprint: fingerprint(transport, { userHome }),
      ...(qwen === undefined ? {} : { qwen }),
    },
  };
}

/**
 * Позиция разбора из сообщения `JSON.parse`. V8 дописывает к части сообщений фрагмент текста вокруг
 * позиции — `Unexpected token ']', ..."-XYZ\"},\"b\":]}}" is not valid JSON`, — и в нём лежат значения
 * `env` и `headers`. В диагностику уходит только «line, column», не сообщение целиком.
 */
function jsonPosition(error: unknown): string {
  const found = /line (\d+) column (\d+)/.exec(error instanceof Error ? error.message : '');
  return found === null ? '' : ` at line ${found[1]}, column ${found[2]}`;
}

/** Файл настроек: значение, отсутствие (не ошибка) или причина, по которой файл не читается. */
async function readSettings(file: string): Promise<{ json?: Json; problem?: string }> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    return { problem: `cannot be read (${code ?? 'error'})` };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(content);
  } catch (error) {
    const comment = error instanceof SyntaxError && error.message === UNTERMINATED_BLOCK_COMMENT;
    return {
      problem: comment
        ? 'is not valid JSON (unterminated block comment)'
        : `is not valid JSON${jsonPosition(error)}`,
    };
  }
  if (!isObject(parsed)) return { problem: 'is not a JSON object' };
  return { json: parsed };
}

/**
 * Читатель конфигов Qwen Code. Отсутствующий файл — пустой результат без диагностики; битый файл или
 * битая запись — диагностика с путём; исключений не бывает.
 */
export async function discoverQwen(options: DiscoveryOptions): Promise<QwenDiscoveryResult> {
  const env = options.env ?? process.env;
  const files: Array<{ file: string; scope: DiscoveredScope }> = [
    { file: path.join(qwenUserDir(options.userHome, env), 'settings.json'), scope: 'user' },
    ...(options.project === undefined
      ? []
      : [
          { file: path.join(options.project, '.qwen', 'settings.json'), scope: 'project' as const },
        ]),
    { file: qwenSystemSettingsPath(env), scope: 'user' },
  ];
  const servers: QwenDiscoveredServer[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];
  const seen = new Set<string>();
  for (const target of files) {
    // Один и тот же файл под двумя именами (например, `$QWEN_HOME` внутри проекта) читается один раз.
    const key = path.resolve(target.file);
    if (seen.has(key)) continue;
    seen.add(key);
    const read = await readSettings(target.file);
    if (read.problem !== undefined) {
      diagnostics.push({ file: target.file, message: read.problem });
      continue;
    }
    const json = read.json;
    if (json === undefined) continue;
    const raw = json['mcpServers'];
    if (raw === undefined) continue;
    if (!isObject(raw)) {
      diagnostics.push({ file: target.file, message: 'mcpServers is not an object' });
      continue;
    }
    for (const [name, value] of Object.entries(raw)) {
      if (name === MCP_SERVER_NAME) continue;
      const parsed = parseServer(name, value, target.file, target.scope, options.userHome);
      if (parsed.server !== undefined) servers.push(parsed.server);
      else
        diagnostics.push({
          file: target.file,
          message: parsed.problem ?? 'invalid mcpServers entry',
        });
    }
  }
  return { servers, diagnostics };
}

/** Тот же читатель в общем виде контракта (для сводки T3.7). */
export const readQwenMcpServers: DiscoveryReader = discoverQwen;
