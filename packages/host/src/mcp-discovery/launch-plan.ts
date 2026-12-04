import path from 'node:path';
import {
  claudeConfigDirFor, MCP_SERVER_NAME, readRegistry, type DiscoveredServer, type McpServerRecord,
  type ProviderEntry, type ProviderMcpLaunchPlan,
} from '@parley/core';
import type { ApprovedProjectMcpServer } from '../consents/project-mcp.js';
import { readClaudeLaunchServers } from './claude.js';
import { discoverCodex, discoverQwen, originKey, readOpenCode, registryIndexes } from './index.js';
import type { DiscoveryOptions } from './types.js';

type ProviderServer = Pick<DiscoveredServer, 'provider' | 'file' | 'name' | 'fingerprint'> & {
  config?: Record<string, unknown>;
};
type LaunchKind = NonNullable<ProviderEntry['family']> | 'kimi';

/** Сравнивает только действующую запись каждого имени: последний слой читателя имеет приоритет. */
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
    const kept = [...effective.values()].flatMap((server) =>
      server.config === undefined || duplicate(server) ? [] : [[server.name, server.config] as const]);
    return { kind, servers: Object.fromEntries(kept) };
  }
  const disabled = [...effective.values()].filter(duplicate).map((server) => server.name);
  return disabled.length === 0 ? undefined : { kind, disabled };
}

/** Читает только конфиг провайдера запуска, и только если в реестре есть записи. */
export async function readProviderMcpPlan(
  entry: ProviderEntry,
  options: DiscoveryOptions & { approvedProject?: readonly ApprovedProjectMcpServer[] },
): Promise<ProviderMcpLaunchPlan | undefined> {
  const kind = entry.family;
  if (kind === undefined || kind === 'grok') return undefined;
  const registry = await readRegistry();
  if (registry.length === 0) return undefined;
  const env = { ...(options.env ?? process.env), ...entry.runner.env };
  const discovery = { ...options, env };
  if (kind === 'claude') {
    const configDir = claudeConfigDirFor(entry, env);
    const dir = configDir === undefined ? options.userHome : path.resolve(options.project ?? options.userHome, configDir);
    const file = path.join(dir, '.claude.json');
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
