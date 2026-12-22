import { guestBridgeMethodSchemas, guestOwnerMethodSchemas } from '@parley/protocol';
import type { Client } from '../client.js';
import type { GuestAccess } from '../guest/access.js';
import { HostError } from '../errors.js';

/** Guest sessions gave way to session links: nothing that creates, shares or continues one is offered. */
export const GUEST_OWNER_METHODS: readonly string[] = ['guest.sessions.status', 'guest.sessions.finish', 'guest.chat.request',
  'guest.turns.dismiss', 'guest.browser.verify'];

/** Private dictionaries are deliberately separate from the ordinary and phone methods. */
export function handleGuestMessage(raw: unknown, client: Client, access: GuestAccess | undefined, closed: () => boolean): boolean {
  const frame = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const method = frame?.method;
  if (client.role !== 'guest' && !(typeof method === 'string' && method.startsWith('guest.'))) return false;
  const id = frame?.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return true;
  const schemas = client.role === 'guest' ? guestBridgeMethodSchemas : client.role === undefined ? guestOwnerMethodSchemas : {};
  if (!access || typeof method !== 'string' || !Object.hasOwn(schemas, method)
    || client.role === undefined && !GUEST_OWNER_METHODS.includes(method)) {
    client.send({ id, error: { code: 'unknown_method', message: 'Unknown method' } });
    return true;
  }
  const result = client.role === 'guest'
    ? access.bridge(method as keyof typeof guestBridgeMethodSchemas, frame?.params, client)
    : access.owner(method as keyof typeof guestOwnerMethodSchemas, frame?.params);
  const failed = (error: unknown) => {
    if (closed()) return;
    if (method === 'guest.browser.grant' || method === 'guest.browser.verify') {
      client.send({ id, result: { ok: false, code: error instanceof HostError && error.code === 'bad_request' ? 'bad_request' : 'unavailable' } });
      return;
    }
    client.send({ id, error: { code: error instanceof HostError ? error.code : 'conflict', message: 'Guest request failed', ...(error instanceof HostError && error.data ? { data: error.data } : {}) } });
  };
  void result.then(async value => {
    if (closed()) return;
    try {
      await access.validateDelivery(method, frame?.params, value, client);
      if (closed()) return;
      access.validateDeliveryNow(method, frame?.params, value, client);
      client.send({ id, result: value });
    }
    catch (error) { failed(error); }
  }, failed);
  return true;
}
