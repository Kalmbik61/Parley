/**
 * Читатель MCP-серверов Codex (план 2026-12-04, §4.6, задача T3.2) — `DiscoveryReader` формата TOML.
 *
 * Файлы: `$CODEX_HOME/config.toml` (по умолчанию `~/.codex`; `CODEX_HOME` берётся из `options.env`)
 * в области `user` и `<проект>/.codex/config.toml` в области `project`. Серверы — таблицы
 * `[mcp_servers.<имя>]` с полями `command`, `args`, `env`, `env_vars`, `cwd`, `url`,
 * `bearer_token_env_var`, `http_headers`, `env_http_headers`, `enabled`, `enabled_tools`,
 * `disabled_tools`, `startup_timeout_sec`, `tool_timeout_sec`.
 *
 * Правила контракта (`types.ts`):
 * - значения `env` и заголовков наружу не выходят: `transport.env` и `transport.headers` пустые,
 *   имена ключей — в `envKeys` и `headerKeys`; значения читает перенос (T4.1);
 * - запись `parley` пропускается;
 * - отсутствующий файл — ни ошибки, ни диагностики; битый TOML — диагностика с путём;
 * - `fingerprint` считается `fingerprint()` из `@parley/core` с тем же `userHome`.
 *
 * Оба файла читаются как есть, без слияния слоёв: у одноимённых серверов из пользовательского и
 * проектного конфигов разные `file` и `scope`, поэтому следующий этап видит, откуда именно
 * переносить каждую запись.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  MCP_SERVER_NAME,
  fingerprint,
  type DiscoveredScope,
  type DiscoveredServer,
  type McpAuth,
  type McpTransport,
  type StdioTransport,
} from '@parley/core';
import { parse as parseToml } from 'smol-toml';
import type { DiscoveryDiagnostic, DiscoveryOptions, DiscoveryResult } from './types.js';

/** Подпапка конфига и имя файла — дома и в проекте одинаковые. */
const CONFIG_DIR = '.codex';
const CONFIG_FILE = 'config.toml';

/**
 * Поля Codex, которых нет в общей форме `DiscoveredServer`, но которые нужны переносу (T4.1),
 * чтобы не потерять настройку сервера:
 * - `enabled` — в поле `enabled` записи реестра (сервер выключен у провайдера, остаётся выключенным);
 * - `enabledTools` / `disabledTools` — в `policy` (§4.6): `disabledTools` даёт `{ allow }` из
 *   остальных инструментов, `enabledTools` — белый список;
 * - `startupTimeoutSec` / `toolTimeoutSec` — в `timeoutSec` (потолок `MCP_TIMEOUT_MAX_SEC`).
 *
 * Тип не меняется в core: поле добавлено здесь, в host, и оно необязательное — читатели других
 * провайдеров выносят свои поля своими типами. Пустых значений не держим: ключ появляется только
 * если он был в конфиге, пустой список инструментов не переносится.
 */
export interface CodexServerHints {
  enabled?: boolean;
  enabledTools?: string[];
  disabledTools?: string[];
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
}

/** Сервер, найденный в конфиге Codex: общая форма плюс подсказки переносу. */
export interface CodexDiscoveredServer extends DiscoveredServer {
  provider: 'codex';
  /** Прочитанные, но не вошедшие в общую форму поля Codex; ни одного такого поля — поля нет. */
  hints?: CodexServerHints;
}

/** Результат читателя Codex: тот же `DiscoveryResult`, только серверы с `hints`. */
export interface CodexDiscoveryResult extends DiscoveryResult {
  servers: CodexDiscoveredServer[];
}

/** Конфиг, который читатель открывает, и область, к которой он относится. */
interface ConfigTarget {
  file: string;
  scope: DiscoveredScope;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Непустая строка; всё остальное — отсутствие поля. */
function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Список строк: чужой конфиг бывает любого качества, не-строки пропускаем. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}

/** Имена ключей таблицы (значения не читаем — они наружу не выходят). */
function names(value: unknown): string[] {
  return record(value) ? Object.keys(value) : [];
}

/** `env_vars` у Codex — список имён переменных; таблица `{ ИМЯ = значение }` тоже подходит. */
function envVars(value: unknown): string[] {
  return Array.isArray(value) ? strings(value) : names(value);
}

/** Уникальные имена в порядке первого вхождения. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Положительное число секунд; `0`, строка или `NaN` — отсутствие значения. */
function seconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

interface TomlErrorLike {
  message?: unknown;
  line?: unknown;
  column?: unknown;
}

/** Сообщение об ошибке разбора: первая строка `smol-toml` плюс позиция, без блока с фрагментом файла. */
function tomlMessage(error: unknown): string {
  const e = error as TomlErrorLike;
  const head = typeof e?.message === 'string' ? (e.message.split('\n', 1)[0] ?? '').trim() : String(error);
  const line = typeof e?.line === 'number' ? e.line : undefined;
  const column = typeof e?.column === 'number' ? e.column : undefined;
  const where = line === undefined ? '' : ` (строка ${line}${column === undefined ? '' : `, столбец ${column}`})`;
  return `${head}${where}`;
}

/** Сообщение об ошибке чтения файла. */
function ioMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === undefined ? String(error) : code;
}

/**
 * Дом Codex: `CODEX_HOME` из окружения (относительный путь считаем от папки проекта, как `launch.ts`),
 * иначе `<userHome>/.codex`.
 */
function codexHome(options: DiscoveryOptions): string {
  const env = options.env ?? process.env;
  const fromEnv = string(env['CODEX_HOME']);
  if (fromEnv === undefined) return path.join(options.userHome, CONFIG_DIR);
  return path.resolve(options.project ?? options.userHome, fromEnv);
}

/** Какие конфиги читаем: пользовательский всегда, проектный — если задана папка проекта. */
function configTargets(options: DiscoveryOptions): ConfigTarget[] {
  const targets: ConfigTarget[] = [{ file: path.join(codexHome(options), CONFIG_FILE), scope: 'user' }];
  if (options.project !== undefined) {
    targets.push({ file: path.join(options.project, CONFIG_DIR, CONFIG_FILE), scope: 'project' });
  }
  return targets;
}

/** Одна таблица `[mcp_servers.<имя>]`: сервер либо причина, по которой запись не годится. */
type ParsedEntry = { server: CodexDiscoveredServer } | { problem: string };

/** Сборка сервера из таблицы: транспорт по `url`/`command`, имена ключей, `auth` и подсказки. */
function parseEntry(name: string, file: string, scope: DiscoveredScope, entry: Record<string, unknown>, userHome: string): ParsedEntry {
  const url = string(entry['url']);
  const command = string(entry['command']);
  let transport: McpTransport;
  if (url !== undefined) {
    // `url` — удалённый сервер; если задан и `command`, Codex всё равно считает сервер HTTP.
    transport = { kind: 'http', url, headers: {} };
  } else if (command !== undefined) {
    const stdio: StdioTransport = { kind: 'stdio', command, args: strings(entry['args']), env: {} };
    const cwd = string(entry['cwd']);
    if (cwd !== undefined) stdio.cwd = cwd;
    transport = stdio;
  } else {
    return { problem: 'нет ни command, ни url' };
  }

  const envKeys = unique([...names(entry['env']), ...envVars(entry['env_vars'])]);
  const headerNames = [...names(entry['http_headers']), ...names(entry['env_http_headers'])];
  // `bearer_token_env_var` называет переменную с токеном, а сервер шлёт заголовок `Authorization`.
  if (string(entry['bearer_token_env_var']) !== undefined) headerNames.push('Authorization');
  const headerKeys = unique(headerNames);
  const auth: McpAuth = transport.kind === 'http' && headerKeys.length > 0 ? 'headers' : 'none';

  const server: CodexDiscoveredServer = {
    provider: 'codex',
    file,
    scope,
    name,
    transport,
    envKeys,
    headerKeys,
    auth,
    fingerprint: fingerprint(transport, { userHome }),
  };

  const hints: CodexServerHints = {};
  const enabled = entry['enabled'];
  if (typeof enabled === 'boolean') hints.enabled = enabled;
  const enabledTools = strings(entry['enabled_tools']);
  if (enabledTools.length > 0) hints.enabledTools = enabledTools;
  const disabledTools = strings(entry['disabled_tools']);
  if (disabledTools.length > 0) hints.disabledTools = disabledTools;
  const startupTimeoutSec = seconds(entry['startup_timeout_sec']);
  if (startupTimeoutSec !== undefined) hints.startupTimeoutSec = startupTimeoutSec;
  const toolTimeoutSec = seconds(entry['tool_timeout_sec']);
  if (toolTimeoutSec !== undefined) hints.toolTimeoutSec = toolTimeoutSec;
  if (Object.keys(hints).length > 0) server.hints = hints;

  return { server };
}

/**
 * Читатель конфигов Codex: `DiscoveryReader` с богатее на `hints` результатом.
 * `project` не задан — читается только пользовательский конфиг; файлов нет — список пуст без диагностик.
 */
export async function discoverCodex(options: DiscoveryOptions): Promise<CodexDiscoveryResult> {
  const servers: CodexDiscoveredServer[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];

  for (const target of configTargets(options)) {
    let text: string;
    try {
      text = await readFile(target.file, 'utf8');
    } catch (error) {
      // Отсутствующий конфиг — норма (Codex создаёт его при первом запуске), а не находка.
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        diagnostics.push({ file: target.file, message: `файл не читается: ${ioMessage(error)}` });
      }
      continue;
    }

    let document: unknown;
    try {
      document = parseToml(text);
    } catch (error) {
      diagnostics.push({ file: target.file, message: `TOML не разбирается: ${tomlMessage(error)}` });
      continue;
    }

    const section = record(document) ? document['mcp_servers'] : undefined;
    if (section === undefined) continue;
    if (!record(section)) {
      diagnostics.push({ file: target.file, message: 'секция mcp_servers разобрана не как таблица' });
      continue;
    }

    for (const [name, raw] of Object.entries(section)) {
      // Свой сервер человеку не предлагается: он уже в Parley (§4.6).
      if (name === MCP_SERVER_NAME) continue;
      if (!record(raw)) {
        diagnostics.push({ file: target.file, message: `сервер ${name} разобран не как таблица` });
        continue;
      }
      const parsed = parseEntry(name, target.file, target.scope, raw, options.userHome);
      if ('server' in parsed) servers.push(parsed.server);
      else diagnostics.push({ file: target.file, message: `сервер ${name}: ${parsed.problem}` });
    }
  }

  return { servers, diagnostics };
}
