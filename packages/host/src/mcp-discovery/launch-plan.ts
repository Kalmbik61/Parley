import path from 'node:path';
import {
  claudeConfigDirFor, MCP_SERVER_NAME, readMcpSecret, readRegistry, type DiscoveredServer, type McpServerRecord,
  type ProviderEntry, type ProviderMcpLaunchPlan,
} from '@parley/core';
import type { ApprovedProjectMcpServer } from '../consents/project-mcp.js';
import { object, readJsonFile } from '../capabilities/redact.js';
import { readClaudeLaunchServers } from './claude.js';
import { discoverCodex, discoverQwen, originKey, readOpenCode, registryIndexes } from './index.js';
import type { DiscoveryOptions } from './types.js';

type ProviderServer = Pick<DiscoveredServer, 'provider' | 'file' | 'name' | 'fingerprint'> & {
  config?: Record<string, unknown>;
};
type LaunchKind = NonNullable<ProviderEntry['family']> | 'kimi';

/**
 * Сравнивает только действующую запись каждого имени: последний слой читателя имеет приоритет.
 * Запуск сессии этот план не применяет: отключение копии провайдера убирало сервер из поиска инструментов.
 */
export function planProviderMcp(
  kind: LaunchKind,
  registry: readonly McpServerRecord[],
  servers: readonly ProviderServer[],
): ProviderMcpLaunchPlan | undefined {
  if (registry.length === 0 || kind === 'kimi' || kind === 'grok') return undefined;
  const { byFingerprint, byOrigin } = registryIndexes(registry);
  const effective = new Map(servers.map((server) => [server.name, server]));
  effective.delete(MCP_SERVER_NAME);
  const duplicate = (server: ProviderServer): boolean =>
    byFingerprint.has(server.fingerprint) || byOrigin.has(originKey(server));

  if (kind === 'claude') {
    // Strict-режим нужен, только чтобы отключить настоящий дубликат: без него запуск Claude как до реестра.
    if (![...effective.values()].some(duplicate)) return undefined;
    const kept = [...effective.values()].flatMap((server) =>
      server.config === undefined || duplicate(server) ? [] : [[server.name, server.config] as const]);
    return { kind, servers: Object.fromEntries(kept) };
  }
  const disabled = [...effective.values()].filter(duplicate).map((server) => server.name);
  return disabled.length === 0 ? undefined : { kind, disabled };
}

/**
 * Записи, которые сессия проекта реально получит от брокера: включённые, видимые в проекте (то же правило, что
 * `visible()` в `mcp-broker/session-tools.ts`) и, для OAuth, с выполненным входом (секрет `mcp-oauth:<id>`).
 * Дубликат отключается у провайдера только если его заменяет рабочая запись.
 */
async function workingRecords(registry: readonly McpServerRecord[], projectRoot: string | undefined): Promise<McpServerRecord[]> {
  const root = projectRoot === undefined ? undefined : path.resolve(projectRoot);
  const working: McpServerRecord[] = [];
  for (const record of registry) {
    if (!record.enabled) continue;
    if (record.projects.length > 0 &&
      (root === undefined || !record.projects.some((project) => path.isAbsolute(project) && path.resolve(project) === root))) continue;
    if (record.auth === 'oauth' && (await readMcpSecret(`mcp-oauth:${record.id}`)) === null) continue;
    working.push(record);
  }
  return working;
}

/** Читает только конфиг провайдера запуска, и только если в реестре есть рабочие записи. */
export async function readProviderMcpPlan(
  entry: ProviderEntry,
  options: DiscoveryOptions & {
    approvedProject?: readonly ApprovedProjectMcpServer[];
    /** Корень проекта сессии: по нему проверяется `projects` записи. `project` — папка запуска, она может быть worktree. */
    projectRoot?: string;
    /** Журнал предупреждений хоста. */
    warn?: (message: string) => void;
  },
): Promise<ProviderMcpLaunchPlan | undefined> {
  const kind = entry.family;
  if (kind === undefined || kind === 'grok') return undefined;
  const registry = await workingRecords(await readRegistry(), options.projectRoot ?? options.project);
  if (registry.length === 0) return undefined;
  const env = { ...(options.env ?? process.env), ...entry.runner.env };
  const discovery = { ...options, env };
  if (kind === 'claude') {
    const configDir = claudeConfigDirFor(entry, env);
    const dir = configDir === undefined ? options.userHome : path.resolve(options.project ?? options.userHome, configDir);
    const file = path.join(dir, '.claude.json');
    // Файл есть, но не разобрался: список серверов Claude неизвестен, а strict-режим по пустому списку отключил бы
    // все его серверы. Плана нет — запуск как до реестра. Отсутствующий файл — пустой список, как раньше.
    const read = await readJsonFile(file);
    if (read.status === 'invalid' || (read.status === 'valid' && object(read.data) === null)) {
      options.warn?.(`Claude config ${file} could not be parsed; MCP registry launch plan skipped`);
      return undefined;
    }
    const servers = await readClaudeLaunchServers(discovery, {
      file,
      provider: entry.runner.configDir === undefined ? 'claude' : `custom:${entry.id}`,
      ...(options.approvedProject === undefined ? {} : { approved: options.approvedProject }),
    });
    return planProviderMcp(kind, registry, servers);
  }
  const reader = kind === 'codex' ? discoverCodex : kind === 'qwen' ? discoverQwen : readOpenCode;
  return planProviderMcp(kind, registry, (await reader(discovery)).servers);
}
