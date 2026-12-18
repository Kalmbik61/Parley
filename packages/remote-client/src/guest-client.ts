import { z } from 'zod';
import { initiator, noblePrimitives, type TransportCiphers } from '@parley/noise';
import {
  b64urlDecode,
  b64urlEncode,
  routeIdSchema,
  routeSecretSchema,
  relayUrlFor,
  guestOpaqueIdSchema,
  guestGenerationSchema,
  guestExpirySchema,
  guestWebOriginSchema,
  guestServerMessageSchema,
  guestClientMessageSchema,
  GUEST_PAYLOAD_MAX_BYTES,
  createGuestFrameReceiver,
  type GuestReceivedFrame,
  type GuestClientMessage,
  type GuestServerMessage,
} from '@parley/protocol/remote';
import type { GuestStorage, Platform, TimerHandle } from './platform.js';
import { RelayLink } from './relay-client.js';

const enc = new TextEncoder();
const empty = new Uint8Array();
const invitationSchema = z.strictObject({
  v: z.literal(1),
  relay: z
    .string()
    .max(255)
    .refine((value) => {
      try {
        relayUrlFor(value, { allowLocal: true });
        return true;
      } catch {
        return false;
      }
    }),
  routeId: routeIdSchema,
  admissionId: guestOpaqueIdSchema,
  generation: guestGenerationSchema,
  expiresAt: guestExpirySchema,
  webOrigin: guestWebOriginSchema,
  bridgeKey: routeSecretSchema,
  psk: routeSecretSchema,
});
const recordSchema = invitationSchema.omit({ psk: true }).extend({ privateKey: routeSecretSchema });
export type GuestInvitation = z.infer<typeof invitationSchema>;
export type GuestRecord = Omit<GuestInvitation, 'psk'> & { privateKey: string };
export interface GuestKeyStore {
  get(routeId: string): Promise<GuestRecord | null>;
  put(record: GuestRecord): Promise<void>;
  remove(routeId: string): Promise<void>;
}
export interface GuestLocation {
  href: string;
  origin: string;
  /** Browser adapter uses history.replaceState(null, '', url). Must succeed before any network. */
  replaceUrl(url: string): void;
}
export class GuestError extends Error {
  constructor() {
    super('guest connection unavailable');
    this.name = 'GuestError';
  }
}
/** Pass the trusted page's sessionStorage; no DOM or credentials are accessed at module load. */
export function createGuestKeyStore(
  storage: GuestStorage,
  trustedOrigin: string,
  clock: Pick<Platform, 'now' | 'setTimeout' | 'clearTimeout'>,
): GuestKeyStore {
  if (!guestWebOriginSchema.safeParse(trustedOrigin).success) throw new GuestError();
  const timers = new Map<string, TimerHandle>();
  const key = (route: string) => `parley-guest/1:${trustedOrigin}:${routeIdSchema.parse(route)}`;
  const remove = (route: string) => {
    const name = key(route);
    clock.clearTimeout(timers.get(route));
    timers.delete(route);
    storage.removeItem(name);
  };
  const arm = (record: GuestRecord, raw: string) => {
    clock.clearTimeout(timers.get(record.routeId));
    const expire = () => {
      timers.delete(record.routeId);
      try {
        if (storage.getItem(key(record.routeId)) !== raw) return;
        const remaining = record.expiresAt - clock.now();
        if (remaining <= 0) remove(record.routeId);
        else timers.set(record.routeId, clock.setTimeout(expire, Math.min(remaining, 2147483647)));
      } catch {
        /* Reads still fail closed if browser storage becomes unavailable. */
      }
    };
    timers.set(
      record.routeId,
      clock.setTimeout(expire, Math.min(Math.max(1, record.expiresAt - clock.now()), 2147483647)),
    );
  };
  return {
    async get(route) {
      try {
        const raw = storage.getItem(key(route));
        if (raw === null) return null;
        let record: GuestRecord;
        try {
          record = recordSchema.parse(JSON.parse(raw));
          if (record.webOrigin !== trustedOrigin || record.routeId !== route)
            throw new GuestError();
        } catch {
          remove(route);
          throw new GuestError();
        }
        if (record.expiresAt <= clock.now()) {
          remove(route);
          return null;
        }
        arm(record, raw);
        return record;
      } catch {
        throw new GuestError();
      }
    },
    async put(value) {
      try {
        const record = recordSchema.parse(value);
        if (record.webOrigin !== trustedOrigin || record.expiresAt <= clock.now())
          throw new GuestError();
        const raw = JSON.stringify(record);
        storage.setItem(key(record.routeId), raw);
        arm(record, raw);
      } catch {
        throw new GuestError();
      }
    },
    async remove(route) {
      try {
        remove(route);
      } catch {
        throw new GuestError();
      }
    },
  };
}
export function consumeGuestInvitation(
  location: GuestLocation,
  trustedOrigin: string,
  now: number,
): GuestInvitation {
  try {
    const href = location.href;
    location.replaceUrl(href.split('#')[0]!);
    const url = new URL(href);
    if (
      !guestWebOriginSchema.safeParse(trustedOrigin).success ||
      location.origin !== trustedOrigin ||
      url.origin !== trustedOrigin ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      href !== url.href ||
      url.hash.length > 8192
    )
      throw new GuestError();
    const value = invitationSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(url.hash.slice(1)))),
    );
    if (value.webOrigin !== trustedOrigin || value.expiresAt <= now) throw new GuestError();
    return value;
  } catch {
    throw new GuestError();
  }
}
export interface GuestChannel {
  send(bytes: Uint8Array): void;
  receive(timeoutMs?: number): Promise<Uint8Array>;
  /** Decode binary parts in the same reader that dispatches JSON events. */
  receiveFrame?(bytes: Uint8Array): GuestReceivedFrame | null;
  /** Keep clientMsgId unchanged when retrying an unacknowledged chat.send after reconnect. */
  sendMessage(message: GuestClientMessage): void;
  receiveMessage(timeoutMs?: number): Promise<GuestServerMessage>;
  close(): void;
}
/** No PSK is written to storage. A saved key always retries IK, including uncertain activation. */
export async function connectGuest(
  platform: Platform,
  store: GuestKeyStore,
  invitation: GuestInvitation | GuestRecord,
  trustedOrigin: string,
): Promise<GuestChannel> {
  let link: RelayLink | undefined;
  let expiry: unknown;
  try {
    const isInvite = 'psk' in invitation;
    const fields = isInvite ? invitationSchema.parse(invitation) : recordSchema.parse(invitation);
    if (
      !guestWebOriginSchema.safeParse(trustedOrigin).success ||
      fields.webOrigin !== trustedOrigin
    )
      throw new GuestError();
    const stored = await store.get(fields.routeId);
    const previous = stored ? recordSchema.parse(stored) : null;
    if (
      previous &&
      (previous.webOrigin !== trustedOrigin || previous.expiresAt <= platform.now())
    ) {
      await store.remove(fields.routeId);
      throw new GuestError();
    }
    if (fields.expiresAt <= platform.now()) throw new GuestError();
    if (
      previous &&
      (previous.routeId !== fields.routeId ||
        previous.bridgeKey !== fields.bridgeKey ||
        previous.admissionId !== fields.admissionId ||
        previous.generation !== fields.generation ||
        previous.expiresAt !== fields.expiresAt ||
        previous.relay !== fields.relay)
    )
      throw new GuestError();
    const withoutSecret = invitationSchema
      .omit({ psk: true })
      .parse({
        v: fields.v,
        relay: fields.relay,
        routeId: fields.routeId,
        admissionId: fields.admissionId,
        generation: fields.generation,
        expiresAt: fields.expiresAt,
        webOrigin: fields.webOrigin,
        bridgeKey: fields.bridgeKey,
      });
    const record: GuestRecord = previous ?? {
      ...withoutSecret,
      privateKey:
        'privateKey' in fields ? String(fields.privateKey) : b64urlEncode(platform.random(32)),
    };
    routeSecretSchema.parse(record.privateKey);
    const mode = previous || !isInvite ? 'IK' : 'IKpsk0';
    const privateKey = b64urlDecode(record.privateKey);
    const hs = initiator({
      pattern: mode,
      prologue: enc.encode(
        JSON.stringify([
          'parley-guest/1',
          mode,
          fields.routeId,
          fields.admissionId,
          fields.generation,
        ]),
      ),
      s: { privateKey, publicKey: noblePrimitives.publicKey(privateKey) },
      rs: b64urlDecode(fields.bridgeKey),
      ...(mode === 'IKpsk0' && isInvite ? { psk: b64urlDecode(invitation.psk) } : {}),
    });
    link = RelayLink.open(
      platform,
      relayUrlFor(fields.relay, { allowLocal: platform.allowLocalRelay }),
      { v: 1, t: 'guest.connect', route: fields.routeId },
    );
    const current = link;
    const armExpiry = () => {
      const remaining = fields.expiresAt - platform.now();
      if (remaining <= 0) current.close();
      else expiry = platform.setTimeout(armExpiry, Math.min(2147483647, remaining));
    };
    armExpiry();
    current.onClose(() => platform.clearTimeout(expiry));
    await link.ready;
    // The public mode byte selects a distinct authenticated Noise context, never a phone handshake.
    const msg1 = hs.writeMessage(enc.encode('{"type":"guest.hello","protocol":1}'));
    link.send(new Uint8Array([mode === 'IK' ? 1 : 0, ...msg1]));
    const reply = hs.readMessage(await link.receive(10000));
    if (new TextDecoder().decode(reply) !== '{"type":"guest.challenge","protocol":1}')
      throw new GuestError();
    const ciphers: TransportCiphers = hs.split();
    // Persist before confirm: Host may bind even if the response is lost.
    await store.put(record);
    link.send(
      ciphers.send.encryptWithAd(empty, enc.encode('{"type":"guest.confirm","protocol":1}')),
    );
    const bound = guestServerMessageSchema.parse(
      JSON.parse(
        new TextDecoder().decode(ciphers.receive.decryptWithAd(empty, await link.receive(10000))),
      ),
    );
    if (
      bound.type !== 'guest.bound' ||
      bound.generation !== fields.generation ||
      bound.admissionId !== fields.admissionId
    )
      throw new GuestError();
    const valid = () => {
      if (fields.expiresAt <= platform.now() || current.closed) {
        current.close();
        throw new GuestError();
      }
    };
    valid();
    const send = (bytes: Uint8Array) => {
      try {
        valid();
        if (bytes.length > GUEST_PAYLOAD_MAX_BYTES) throw new GuestError();
        current.send(ciphers.send.encryptWithAd(empty, bytes));
      } catch {
        current.close();
        throw new GuestError();
      }
    };
    const receive = async (timeoutMs = 10000) => {
      try {
        valid();
        const bytes = ciphers.receive.decryptWithAd(empty, await current.receive(timeoutMs));
        if (bytes.length > GUEST_PAYLOAD_MAX_BYTES) throw new GuestError();
        valid();
        return bytes;
      } catch {
        current.close();
        throw new GuestError();
      }
    };
    const receiveFrame = createGuestFrameReceiver();
    return {
      send,
      receive,
      receiveFrame(bytes) {
        try { valid(); return receiveFrame(bytes); }
        catch { current.close(); throw new GuestError(); }
      },
      sendMessage(message) {
        try { send(enc.encode(JSON.stringify(guestClientMessageSchema.parse(message)))); }
        catch { current.close(); throw new GuestError(); }
      },
      async receiveMessage(timeoutMs) {
        try { return guestServerMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await receive(timeoutMs)))); }
        catch { current.close(); throw new GuestError(); }
      },
      close() {
        platform.clearTimeout(expiry);
        current.close();
      },
    };
  } catch {
    if (expiry !== undefined) platform.clearTimeout(expiry);
    link?.close();
    throw new GuestError();
  }
}
