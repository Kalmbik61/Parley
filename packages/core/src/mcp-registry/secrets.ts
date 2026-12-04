import { clearSecret, listMcpSecretIds, readMcpSecret, writeMcpSecret, type McpSecretId } from '../secrets.js';
import { updateRegistry } from './store.js';
import type { McpServerRecord } from './types.js';

/** Сохраняет значение в общем хранилище и возвращает только ссылку для registry.json. */
export async function writeRecordSecret(serverId: string, key: string, raw: string): Promise<{ secret: McpSecretId }> {
  const secret: McpSecretId = `mcp:${serverId}:${key}`;
  await writeMcpSecret(secret, raw);
  return { secret };
}

/** Подставляет секреты записи в env для stdio или headers для HTTP/SSE. */
export async function resolveValues(record: McpServerRecord): Promise<Record<string, string>> {
  const values = record.transport.kind === 'stdio' ? record.transport.env : record.transport.headers;
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') {
      resolved[key] = value;
      continue;
    }
    const secretId: McpSecretId = `mcp:${record.id}:${key}`;
    const secret = value.secret === secretId ? await readMcpSecret(secretId) : null;
    if (secret === null) throw new Error(`MCP secret for key "${key}" of server "${record.id}" was not found`);
    resolved[key] = secret;
  }
  return resolved;
}

/** Удаляет секреты env/headers и OAuth одной записи, не затрагивая остальные серверы. */
export async function removeRecordSecrets(serverId: string): Promise<void> {
  const prefix = `mcp:${serverId}:`;
  const oauthId: McpSecretId = `mcp-oauth:${serverId}`;
  const ids = (await listMcpSecretIds()).filter((id) => id.startsWith(prefix) || id === oauthId);
  for (const id of ids) await clearSecret(id);
}

/** Сначала убирает запись из реестра, затем её секреты: при ошибке очистки ссылок на них уже нет. */
export async function removeRecord(serverId: string): Promise<void> {
  await updateRegistry((servers) => servers.filter((server) => server.id !== serverId));
  await removeRecordSecrets(serverId);
}
