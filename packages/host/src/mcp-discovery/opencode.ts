/**
 * Читатель MCP-конфигов OpenCode (план 2026-12-04, §4.6, T3.4).
 *
 * Файлы: `<XDG_CONFIG_HOME>/opencode/opencode.json` и `opencode.jsonc` (scope `user`;
 * `XDG_CONFIG_HOME` берётся из `options.env`, иначе `userHome/.config`) и `opencode.json` /
 * `opencode.jsonc` в папке проекта (scope `project`). Формат: `mcp.<имя>` =
 * `{type:'local', command:[…], environment, enabled}` (первый элемент `command` — команда,
 * остальные — аргументы → stdio) или `{type:'remote', url, headers, enabled}` (→ http).
 *
 * По контракту (`types.ts`): значения `environment` и `headers` наружу не выходят — в транспорте
 * пустая карта, имена идут в `envKeys`/`headerKeys`; сервер `parley` пропущен; отсутствующий файл —
 * не ошибка; битый файл — диагностика с путём; `fingerprint` считается `fingerprint()` из
 * `@parley/core` с тем же `userHome`. `enabled` — поле расширения на стороне хоста (тип
 * `DiscoveredServer` в core не меняется): в конфиге его может не быть, тогда сервер включён.
 *
 * Разбор JSONC общий с читателем Qwen — `jsonc.ts` (`parseJsonc`): комментарии и висячие запятые
 * снимаются пробелами, поэтому позиция ошибки из сообщения `JSON.parse` — позиция в файле.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { MCP_SERVER_NAME, fingerprint } from '@parley/core';
import type {
  DiscoveredScope,
  DiscoveredServer,
  HttpTransport,
  StdioTransport,
} from '@parley/core';
import { jsoncErrorPosition, parseJsonc } from './jsonc.js';
import type { DiscoveryDiagnostic, DiscoveryOptions, DiscoveryResult } from './types.js';

/** Сервер OpenCode: `DiscoveredServer` плюс расширение хоста — поле `enabled` из конфига. */
export interface OpenCodeDiscoveredServer extends DiscoveredServer {
  /** Значение `enabled` из конфига; отсутствующее читатель считает включённым (по умолчанию OpenCode). */
  enabled?: boolean;
}

/** Результат читателя: те же поля, что `DiscoveryResult`, но серверы с расширением `enabled`. */
export interface OpenCodeDiscoveryResult extends DiscoveryResult {
  servers: OpenCodeDiscoveredServer[];
}

/** Оба имени конфига, в порядке чтения; в папке `opencode` (user) и в корне проекта (project). */
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Текст диагностики о разборе. `err.message` наружу не идёт: V8 вставляет в него фрагмент файла
 * («while parsing near …»), а рядом с местом ошибки лежат значения `headers` и `environment`.
 * Наружу — только общий текст и позиция из `jsoncErrorPosition`.
 */
function parseDiagnostic(text: string, err: unknown): string {
  const generic = 'Cannot parse the config: syntax error';
  const position = jsoncErrorPosition(text, err);
  return position === null
    ? generic
    : `${generic} at line ${position.line}, column ${position.column}`;
}

type FileRead =
  | { status: 'missing' }
  | { status: 'invalid'; diagnostic: DiscoveryDiagnostic }
  | { status: 'valid'; data: Record<string, unknown> };

/** Чтение и разбор одного конфиг-файла; нет файла — не ошибка, битый — диагностика с путём. */
async function readConfigFile(file: string): Promise<FileRead> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    // только код errno: сообщение OS может тащить путь и детали, человек читает file + code
    return {
      status: 'invalid',
      diagnostic: { file, message: `Cannot read the file: ${code ?? 'unknown error'}` },
    };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch (err) {
    return { status: 'invalid', diagnostic: { file, message: parseDiagnostic(text, err) } };
  }
  if (!isRecord(parsed)) {
    return { status: 'invalid', diagnostic: { file, message: 'The config root is not an object' } };
  }
  return { status: 'valid', data: parsed };
}

/** Имена ключей карты (`environment`, `headers`) без значений; `null` — карта есть, но не объект. */
function keyNames(value: unknown): string[] | null {
  if (value === undefined) return [];
  return isRecord(value) ? Object.keys(value) : null;
}

type EntryResult = { server: OpenCodeDiscoveredServer } | { problem: string };

/** Одна запись `mcp.<имя>` → сервер или причина, по которой запись пропущена. */
function toServer(
  name: string,
  raw: unknown,
  file: string,
  scope: DiscoveredScope,
  userHome: string,
): EntryResult {
  if (!isRecord(raw)) return { problem: `Entry "mcp.${name}" is not an object` };
  const enabledValue = raw['enabled'];
  if (enabledValue !== undefined && typeof enabledValue !== 'boolean') {
    return { problem: `Field "mcp.${name}.enabled" is not true or false` };
  }
  const enabled = enabledValue === undefined ? true : enabledValue;
  const type = raw['type'];
  if (type === 'local') {
    const command = raw['command'];
    const [head, ...rest] = Array.isArray(command) ? command : [];
    if (typeof head !== 'string' || rest.some((arg) => typeof arg !== 'string')) {
      return { problem: `Field "mcp.${name}.command" is not a non-empty array of strings` };
    }
    const envKeys = keyNames(raw['environment']);
    if (envKeys === null) return { problem: `Field "mcp.${name}.environment" is not an object` };
    const transport: StdioTransport = {
      kind: 'stdio',
      command: head,
      args: rest as string[],
      env: {},
    };
    return {
      server: {
        provider: 'opencode',
        file,
        scope,
        name,
        transport,
        envKeys,
        headerKeys: [],
        auth: 'none',
        fingerprint: fingerprint(transport, { userHome }),
        enabled,
      },
    };
  }
  if (type === 'remote') {
    const url = raw['url'];
    if (typeof url !== 'string' || url === '')
      return { problem: `Field "mcp.${name}.url" is not a string` };
    const headerKeys = keyNames(raw['headers']);
    if (headerKeys === null) return { problem: `Field "mcp.${name}.headers" is not an object` };
    const transport: HttpTransport = { kind: 'http', url, headers: {} };
    return {
      server: {
        provider: 'opencode',
        file,
        scope,
        name,
        transport,
        envKeys: [],
        headerKeys,
        auth: headerKeys.length > 0 ? 'headers' : 'none',
        fingerprint: fingerprint(transport, { userHome }),
        enabled,
      },
    };
  }
  // значение type наружу не эхом: в нестандартном конфиге это может быть любое поле с секретом
  return { problem: `Field "mcp.${name}.type" must be "local" or "remote"` };
}

/** Список файлов, которые читатель обходит: сначала пользовательские (XDG), потом проектные. */
function configTargets(options: DiscoveryOptions): { file: string; scope: DiscoveredScope }[] {
  const env = options.env ?? process.env;
  const xdg = env['XDG_CONFIG_HOME'];
  const configRoot = xdg !== undefined && xdg !== '' ? xdg : path.join(options.userHome, '.config');
  const targets: { file: string; scope: DiscoveredScope }[] = CONFIG_FILES.map((name) => ({
    file: path.join(configRoot, 'opencode', name),
    scope: 'user' as const,
  }));
  if (options.project !== undefined) {
    for (const name of CONFIG_FILES) {
      targets.push({ file: path.join(options.project, name), scope: 'project' });
    }
  }
  return targets;
}

/**
 * Читатель конфигов OpenCode: контракт `DiscoveryReader` (см. `types.ts`) соблюдён —
 * `OpenCodeDiscoveredServer` расширяет `DiscoveredServer` полем `enabled`.
 */
export async function readOpenCode(options: DiscoveryOptions): Promise<OpenCodeDiscoveryResult> {
  const targets = configTargets(options);
  const reads = await Promise.all(targets.map((target) => readConfigFile(target.file)));
  const servers: OpenCodeDiscoveredServer[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];
  targets.forEach((target, index) => {
    const read = reads[index];
    if (read === undefined || read.status === 'missing') return;
    if (read.status === 'invalid') {
      diagnostics.push(read.diagnostic);
      return;
    }
    const mcp = read.data['mcp'];
    if (mcp === undefined) return;
    if (!isRecord(mcp)) {
      diagnostics.push({ file: target.file, message: 'The "mcp" section is not an object' });
      return;
    }
    for (const [name, raw] of Object.entries(mcp)) {
      if (name === MCP_SERVER_NAME) continue; // свой сервер Parley наружу не показывается (§4.6)
      const result = toServer(name, raw, target.file, target.scope, options.userHome);
      if ('problem' in result) {
        diagnostics.push({ file: target.file, message: result.problem });
        continue;
      }
      servers.push(result.server);
    }
  });
  return { servers, diagnostics };
}