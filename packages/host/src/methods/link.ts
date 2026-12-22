import { linkBridgeMethodSchemas, linkOwnerMethodSchemas } from '@parley/protocol';
import type { LinkBridgeMethodName, LinkOwnerMethodName } from '@parley/protocol';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';
import type { LinkAccess } from '../link/access.js';

/**
 * The private dictionaries of session links, separate from the ordinary and the phone methods: the Bridge connection
 * knows nothing else, the window only the owner's half, a phone none of it.
 */
export function handleLinkMessage(raw: unknown, client: Client, access: LinkAccess | undefined, closed: () => boolean): boolean {
  const frame = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const method = frame?.method;
  if (client.role !== 'guest' && !(typeof method === 'string' && method.startsWith('link.'))) return false;
  const id = frame?.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return true;
  const schemas = client.role === 'guest' ? linkBridgeMethodSchemas : client.role === undefined ? linkOwnerMethodSchemas : {};
  if (!access || typeof method !== 'string' || !Object.hasOwn(schemas, method)) {
    client.send({ id, error: { code: 'unknown_method', message: 'Unknown method' } });
    return true;
  }
  const result: Promise<unknown> = client.role === 'guest'
    ? access.bridge(method as LinkBridgeMethodName, frame?.params, client)
    : access.owner(method as LinkOwnerMethodName, frame?.params);
  void result.then(value => { if (!closed()) client.send({ id, result: value } as never); }, (error: unknown) => {
    if (closed()) return;
    client.send({ id, error: { code: error instanceof HostError ? error.code : 'conflict', message: 'Session link request failed', ...(error instanceof HostError && error.data ? { data: error.data } : {}) } });
  });
  return true;
}
