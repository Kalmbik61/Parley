/**
 * Читатель MCP-конфига Grok Build (план 2026-12-04, §4.6, T3.6).
 *
 * Grok держит серверы в TOML: `[mcp_servers.<имя>]` в `<дом>/config.toml` (`GROK_HOME`, по умолчанию
 * `~/.grok`) и в `<проект>/.grok/config.toml`; форма одна — `command`/`args`/`env`/`cwd` для stdio,
 * `url` + `headers` для HTTP и `url` + `type = "sse"` для SSE (исследование:
 * `docs/research/2026-12-04-kimi-grok-mcp.md`). Запись проекта с тем же именем заменяет пользовательскую
 * целиком; выключенные серверы — `enabled = false` в записи или имя в `disabled_mcp_servers`, и наружу
 * они уходят с `grok.enabled = false`, а решение о показе принимает экран переноса.
 *
 * Совместимые источники Grok — `~/.claude.json`, `.mcp.json`, `.cursor/mcp.json` и `.mcp.json`
 * подключаемых плагинов — разбирает читатель Claude (T3.1), здесь они не повторяются.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fingerprint } from '@parley/core';
import type { DiscoveredServer, McpAuth, McpTransport, McpValueMap } from '@parley/core';
import { parse as parseToml } from 'smol-toml';
import { envRef, stringValues, withoutValues } from './values.js';
import type { DiscoveryOptions, DiscoveryResult, EntryOptions, EntryValues } from './types.js';

/** Сервер Grok: к общей форме добавлено состояние `enabled` (§4.8 — дубликаты). */
export type GrokDiscoveredServer = DiscoveredServer & { grok: { enabled: boolean } };

export interface GrokDiscoveryResult extends Omit<DiscoveryResult, 'servers'> {
  servers: GrokDiscoveredServer[];
}

/** Читатель подходит и под общий `DiscoveryReader`: `servers` уже, остальное без изменений. */
export type GrokDiscoveryReader = (options: DiscoveryOptions) => Promise<GrokDiscoveryResult>;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

interface TomlErrorLike {
  message?: unknown;
  line?: unknown;
  column?: unknown;
}

/** Сообщение об ошибке разбора: первая строка `smol-toml` плюс позиция, без блока с фрагментом файла. */
function tomlMessage(error: unknown): string {
  const e = error as TomlErrorLike;
  const head =
    typeof e?.message === 'string' ? (e.message.split('\n', 1)[0] ?? '').trim() : String(error);
  const line = typeof e?.line === 'number' ? e.line : undefined;
  const column = typeof e?.column === 'number' ? e.column : undefined;
  const where =
    line === undefined
      ? ''
      : ` (строка ${line}${column === undefined ? '' : `, столбец ${column}`})`;
  return `${head}${where}`;
}

/** Каталог конфига Grok: `$GROK_HOME` или `~/.grok` (README Grok, таблица переменных окружения). */
function grokHome(userHome: string, env: NodeJS.ProcessEnv): string {
  const custom = text(env.GROK_HOME);
  return custom === undefined || custom === ''
    ? path.join(userHome, '.grok')
    : path.resolve(userHome, custom);
}

/**
 * Транспорт и способ входа одной записи `[mcp_servers.<имя>]` со значениями `env` и `headers`: один
 * разбор для читателя (он обнуляет карты) и для переноса (T4.1). `bearer_token_env_var` называет
 * переменную с токеном — она уходит в заголовок `Authorization` шаблоном `${VAR}`, который раскрывает
 * перенос; `bearer_token_file` — путь к файлу провайдера, его Parley не читает (§4.5).
 */
function transportOf(entry: Json): { transport: McpTransport; auth: McpAuth } | null {
  const url = text(entry.url);
  if (url !== undefined) {
    const kind = text(entry.type) === 'sse' ? 'sse' : 'http';
    const headerKeys = isRecord(entry.headers) ? Object.keys(entry.headers) : [];
    const headers: McpValueMap = { ...stringValues(entry.headers) };
    const bearer = text(entry.bearer_token_env_var);
    if (bearer !== undefined && headers.Authorization === undefined)
      headers.Authorization = `Bearer ${envRef(bearer)}`;
    const oauth = entry.oauth !== undefined || text(entry.auth) === 'oauth';
    const auth: McpAuth = oauth
      ? 'oauth'
      : headerKeys.length > 0 ||
          entry.bearer_token_env_var !== undefined ||
          entry.bearer_token_file !== undefined
        ? 'headers'
        : 'none';
    return { transport: { kind, url, headers }, auth };
  }
  const command = text(entry.command);
  if (command === undefined) return null;
  const cwd = text(entry.cwd);
  const transport: McpTransport = {
    kind: 'stdio',
    command,
    args: strings(entry.args),
    env: stringValues(entry.env),
    ...(cwd === undefined ? {} : { cwd }),
  };
  return { transport, auth: 'none' };
}

/** Один слой конфига: его записи, имена из `disabled_mcp_servers` и диагноз битого файла. */
async function readLayer(
  file: string,
): Promise<{ entries: [string, Json][]; disabled: string[]; diagnostic?: string }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Отсутствующий файл — не ошибка и не диагностика (контракт читателей).
    if (code === 'ENOENT') return { entries: [], disabled: [] };
    return {
      entries: [],
      disabled: [],
      diagnostic: `Не удалось прочитать файл: ${String(code ?? error)}`,
    };
  }
  let document: unknown;
  try {
    document = parseToml(raw);
  } catch (error) {
    return { entries: [], disabled: [], diagnostic: `TOML не разбирается: ${tomlMessage(error)}` };
  }
  if (!isRecord(document))
    return { entries: [], disabled: [], diagnostic: 'Файл не является таблицей конфигурации' };
  const servers = document.mcp_servers;
  if (servers !== undefined && !isRecord(servers)) {
    return { entries: [], disabled: [], diagnostic: 'Секция [mcp_servers] не является таблицей' };
  }
  return {
    entries: Object.entries(servers ?? {}).filter(([, entry]) => isRecord(entry)) as [
      string,
      Json,
    ][],
    disabled: strings(document.disabled_mcp_servers),
  };
}

/** Поиск MCP-серверов Grok: пользовательский `config.toml` и `.grok/config.toml` проекта. */
export const discoverGrok: GrokDiscoveryReader = async (options) => {
  const env = options.env ?? process.env;
  const layers: { file: string; scope: 'user' | 'project' }[] = [
    { file: path.join(grokHome(options.userHome, env), 'config.toml'), scope: 'user' },
    ...(options.project === undefined
      ? []
      : [{ file: path.join(options.project, '.grok', 'config.toml'), scope: 'project' as const }]),
  ];
  const found = new Map<string, { file: string; scope: 'user' | 'project'; entry: Json }>();
  const disabled = new Set<string>();
  const diagnostics: GrokDiscoveryResult['diagnostics'] = [];
  for (const layer of layers) {
    const read = await readLayer(layer.file);
    if (read.diagnostic !== undefined)
      diagnostics.push({ file: layer.file, message: read.diagnostic });
    // `disabled_mcp_servers` Grok читает только из пользовательского файла (проверено в T3.6).
    if (layer.scope === 'user') for (const name of read.disabled) disabled.add(name);
    for (const [name, entry] of read.entries)
      found.set(name, { file: layer.file, scope: layer.scope, entry });
  }
  const servers: GrokDiscoveredServer[] = [];
  for (const [name, source] of found) {
    if (name === 'parley') continue;
    const shape = transportOf(source.entry);
    if (shape === null) continue;
    const transport = withoutValues(shape.transport);
    servers.push({
      provider: 'grok',
      file: source.file,
      scope: source.scope,
      name,
      transport,
      envKeys:
        transport.kind === 'stdio' && isRecord(source.entry.env)
          ? Object.keys(source.entry.env)
          : [],
      headerKeys: 'headers' in transport && isRecord(source.entry.headers) ? Object.keys(source.entry.headers) : [],
      auth: shape.auth,
      fingerprint: fingerprint(transport, { userHome: options.userHome }),
      grok: { enabled: source.entry.enabled !== false && !disabled.has(name) },
    });
  }
  return { servers, diagnostics };
};

/**
 * Значения одной записи `[mcp_servers.<имя>]` конфига Grok для переноса (план 2026-12-04, §4.6,
 * задача T4.1): тот же `readLayer` и `transportOf`, но транспорт остаётся со значениями. `null` —
 * записи нет, файл не читается, или это сервер `parley`. Подсказок формата нет.
 */
export async function readEntryValues(options: EntryOptions): Promise<EntryValues | null> {
  if (options.name === 'parley') return null;
  const read = await readLayer(options.file);
  const entry = read.entries.find(([name]) => name === options.name)?.[1];
  if (entry === undefined) return null;
  const shape = transportOf(entry);
  if (shape === null) return null;
  return { transport: shape.transport, auth: shape.auth, hints: {} };
}
