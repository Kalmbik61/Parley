/**
 * Сводка поиска MCP-серверов у провайдеров (план 2026-12-04, §4.6 и §4.8, задача T3.7).
 *
 * `discoverAll` запускает всех читателей этапа 3 параллельно, собирает их диагностики и группирует
 * находки по `fingerprint`: одна строка — один сервер, а места, где он найден, — `sources`. Так экран
 * переноса показывает сервер один раз, даже если он лежит и в `~/.claude.json`, и в `config.toml`
 * Codex (§4.8: при запуске сессии копия провайдера отключается одна, по записи реестра).
 *
 * `inRegistry` — совпадение с записью реестра (`readRegistry` из `@parley/core`): по `fingerprint`
 * либо по `origin` `{ provider, file, name }` любого источника. Второе нужно, когда транспорт записи
 * в Parley уже поправили и отпечаток разошёлся: сервер всё равно перенесён, и вторично предлагать его
 * не надо.
 *
 * Серверы включённых Claude-плагинов добавляются только по готовому выводу `claude plugin list --json`
 * (`pluginJson`): запускать CLI в поиске нечем, и `claudePluginServers` без JSON не вызывается.
 *
 * Значений `env` и `headers` здесь не появляется: сводка складывает объекты читателей как есть, а те
 * по контракту (`types.ts`) отдают пустые карты транспорта и только имена ключей.
 */

import path from 'node:path';
import { fingerprint, McpRegistryError, readRegistry, registryPath } from '@parley/core';
import type { DiscoveredServer, McpServerRecord } from '@parley/core';
import type { McpDiscoveryRow } from '@parley/protocol';
import { claudePluginServers, readClaude } from './claude.js';
import { discoverCodex } from './codex.js';
import { discoverGrok } from './grok.js';
import { readKimiMcp } from './kimi.js';
import { readOpenCode } from './opencode.js';
import { discoverQwen } from './qwen.js';
import type { DiscoveryDiagnostic, DiscoveryOptions, DiscoveryResult } from './types.js';

export { claudePluginServers, readClaude } from './claude.js';
export { discoverCodex } from './codex.js';
export { discoverGrok } from './grok.js';
export { readKimiMcp } from './kimi.js';
export { readOpenCode } from './opencode.js';
export { discoverQwen } from './qwen.js';
export type { CodexDiscoveredServer, CodexServerHints, CodexDiscoveryResult } from './codex.js';
export type { GrokDiscoveredServer, GrokDiscoveryResult } from './grok.js';
export type { OpenCodeDiscoveredServer, OpenCodeDiscoveryResult } from './opencode.js';
export type { QwenDiscoveredServer, QwenServerExtension, QwenDiscoveryResult } from './qwen.js';
export type { DiscoveryDiagnostic, DiscoveryOptions, DiscoveryReader, DiscoveryResult } from './types.js';

/** Вход сводки: те же поля, что у читателей (`types.ts`), плюс два необязательных источника. */
export interface DiscoverAllOptions extends DiscoveryOptions {
  /**
   * Готовый JSON вывода `claude plugin list --json`: серверы включённых плагинов добавляются только
   * по нему (CLI в поиске не запускается).
   */
  pluginJson?: unknown;
  /**
   * Записи реестра для `inRegistry`. Без поля читается `readRegistry()` — файл `~/.parley/mcp/registry.json`.
   */
  registry?: McpServerRecord[];
}

/** Ответ `discoverAll`: строки сводки и диагностики всех читателей. */
export interface DiscoverAllResult {
  rows: McpDiscoveryRow[];
  diagnostics: DiscoveryDiagnostic[];
}

/** Ключ совпадения по origin: провайдер, файл конфига и имя записи в нём (§4.8). */
export function originKey(server: { provider: string; file: string; name: string }): string {
  return [server.provider, path.resolve(server.file), server.name].join('\u0000');
}

/** Отпечаток stdio-записи с абсолютной командой, где команда заменена на базовое имя; иначе `undefined`. */
function baseNameFingerprint(record: McpServerRecord): string | undefined {
  const transport = record.transport;
  if (transport.kind !== 'stdio') return undefined;
  const command = transport.command;
  if (!command.includes('/') && !command.includes(path.sep)) return undefined;
  const base = path.basename(command);
  if (base === '' || base === '.' || base === '..') return undefined;
  return fingerprint({ ...transport, command: base });
}

/** Два индекса реестра: по отпечатку и по origin. Первая встреча имени держит id — дубликаты не перебивают. */
export function registryIndexes(records: readonly McpServerRecord[]): {
  byFingerprint: Map<string, string>;
  byOrigin: Map<string, string>;
} {
  const byFingerprint = new Map<string, string>();
  const byOrigin = new Map<string, string>();
  for (const record of records) {
    if (!byFingerprint.has(record.fingerprint)) byFingerprint.set(record.fingerprint, record.id);
    // Импорт делает команду абсолютной (`/opt/homebrew/bin/npx`), а провайдер хранит её как имя из PATH (`npx`):
    // запись находят и по отпечатку с базовым именем команды. Сам `fingerprint()` не меняется.
    const alias = baseNameFingerprint(record);
    if (alias !== undefined && !byFingerprint.has(alias)) byFingerprint.set(alias, record.id);
    const origin = record.origin;
    if (origin !== undefined && !byOrigin.has(originKey(origin))) byOrigin.set(originKey(origin), record.id);
  }
  return { byFingerprint, byOrigin };
}

/**
 * Записи реестра для пометки. Битый `registry.json` — не причина терять сводку: читатель реестра
 * бросает `McpRegistryError`, а здесь это одна диагностика и пустой список совпадений.
 */
async function registryRecords(options: DiscoverAllOptions, diagnostics: DiscoveryDiagnostic[]): Promise<McpServerRecord[]> {
  if (options.registry !== undefined) return options.registry;
  try {
    return await readRegistry();
  } catch (error) {
    const code = error instanceof McpRegistryError ? error.code : 'error';
    diagnostics.push({
      file: registryPath(),
      message: `MCP registry could not be read (${code}); rows are shown without the "already in registry" mark`,
    });
    return [];
  }
}

/**
 * Сводка поиска: все читатели параллельно, группировка по `fingerprint` и пометка того, что уже в
 * реестре. `userHome` задаёт и дом провайдеров, и базу для `fingerprint` — сводка сходится с записями
 * реестра, только посчитанными одинаково.
 */
export async function discoverAll(options: DiscoverAllOptions): Promise<DiscoverAllResult> {
  const reader: DiscoveryOptions = {
    userHome: options.userHome,
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  // Порядок читателей фиксированный (как таблица §4.6): он задаёт и порядок строк, и первый источник.
  const [claude, codex, qwen, opencode, kimi, grok] = await Promise.all([
    readClaude(reader),
    discoverCodex(reader),
    discoverQwen(reader),
    readOpenCode(reader),
    readKimiMcp(reader),
    discoverGrok(reader),
  ]);
  const parts: DiscoveryResult[] = [claude, codex, qwen, opencode, kimi, grok];
  const diagnostics = parts.flatMap((part) => part.diagnostics);
  // Серверы включённых Claude-плагинов — тот же провайдер, сразу за его конфигами.
  const pluginServers =
    options.pluginJson === undefined ? [] : claudePluginServers(options.pluginJson, { userHome: options.userHome });
  const servers: DiscoveredServer[] = [
    ...claude.servers,
    ...pluginServers,
    ...codex.servers,
    ...qwen.servers,
    ...opencode.servers,
    ...kimi.servers,
    ...grok.servers,
  ];

  const rows = new Map<string, McpDiscoveryRow>();
  for (const server of servers) {
    const source = server.provider === 'kimi' || server.provider === 'grok'
      ? { ...server, launchDisable: false as const } : server;
    const row = rows.get(server.fingerprint);
    if (row !== undefined) {
      row.sources.push(source);
      continue;
    }
    // Объекты источников не пересобираются: поля расширения читателей (`hints`, `enabled`, `grok`,
    // `qwen`) доживают до окна.
    rows.set(server.fingerprint, {
      fingerprint: server.fingerprint,
      title: server.name,
      transport: server.transport,
      sources: [source],
      inRegistry: null,
    });
  }

  const { byFingerprint, byOrigin } = registryIndexes(await registryRecords(options, diagnostics));
  for (const row of rows.values()) {
    const byTransport = byFingerprint.get(row.fingerprint);
    if (byTransport !== undefined) {
      row.inRegistry = { id: byTransport };
      continue;
    }
    for (const source of row.sources) {
      const id = byOrigin.get(originKey(source));
      if (id !== undefined) {
        row.inRegistry = { id };
        break;
      }
    }
  }
  return { rows: [...rows.values()], diagnostics };
}
