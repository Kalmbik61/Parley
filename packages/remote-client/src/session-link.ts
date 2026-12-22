import { z } from 'zod';
import { initiator, noblePrimitives, type TransportCiphers } from '@parley/noise';
import {
  b64urlDecode, b64urlEncode, createGuestFrameReceiver, guestClientMessageSchema, guestOpaqueIdSchema, guestServerMessageSchema, guestWebOriginSchema,
  linkEnteredSchema, linkPrologue, relayUrlFor, routeIdSchema, routeSecretSchema, GUEST_PAYLOAD_MAX_BYTES, LINK_PROTOCOL,
  type GuestClientMessage, type GuestErrorCode, type GuestReceivedFrame, type GuestServerMessage,
} from '@parley/protocol/remote';
import type { GuestStorage, Platform } from './platform.js';
import { RelayLink } from './relay-client.js';

const enc = new TextEncoder();
const empty = new Uint8Array();
const fields = {
  v: z.literal(LINK_PROTOCOL),
  relay: z.string().max(255).refine(value => {
    try { relayUrlFor(value, { allowLocal: true }); return true; } catch { return false; }
  }),
  routeId: routeIdSchema,
  linkId: guestOpaqueIdSchema,
  webOrigin: guestWebOriginSchema,
  bridgeKey: routeSecretSchema,
  psk: routeSecretSchema,
};
const invitationSchema = z.strictObject(fields);
const recordSchema = z.strictObject({ ...fields, privateKey: routeSecretSchema, name: z.string().min(1).max(256) });
export type LinkInvitation = z.infer<typeof invitationSchema>;
/** What the browser of a person keeps to come back as the same person. */
export type LinkRecord = z.infer<typeof recordSchema>;
export interface LinkStore { get(id: string): LinkRecord | null; put(record: LinkRecord): void; remove(id: string): void }
/** Names a link in the store. With the key of the Bridge in it, a link made by somebody else for the same route cannot replace this one. */
export const linkStoreId = ({ routeId, linkId, bridgeKey }: Pick<LinkInvitation, 'routeId' | 'linkId' | 'bridgeKey'>): string => `${routeId}:${linkId}:${bridgeKey}`;
export interface GuestLocation {
  href: string;
  origin: string;
  /** Browser adapter uses history.replaceState(null, '', url). Must succeed before any network. */
  replaceUrl(url: string): void;
}
export class GuestError extends Error {
  /** `refused` — Host answered and said why; without it the connection itself did not work. */
  constructor(readonly refused?: GuestErrorCode) { super('guest connection unavailable'); this.name = 'GuestError'; }
}
/** Pass the page's localStorage: a key lost with its tab would leave the person's place taken for good. */
export function createLinkStore(storage: GuestStorage, trustedOrigin: string): LinkStore {
  if (!guestWebOriginSchema.safeParse(trustedOrigin).success) throw new GuestError();
  const key = (id: string) => `parley-link/1:${trustedOrigin}:${id}`;
  return {
    get(id) {
      const raw = storage.getItem(key(id));
      if (raw === null) return null;
      try {
        const record = recordSchema.parse(JSON.parse(raw));
        if (record.webOrigin === trustedOrigin && linkStoreId(record) === id) return record;
      } catch { /* A damaged record is dropped below. */ }
      storage.removeItem(key(id));
      return null;
    },
    put(record) { storage.setItem(key(linkStoreId(record)), JSON.stringify(recordSchema.parse(record))); },
    remove(id) { storage.removeItem(key(id)); },
  };
}
/** Takes the link out of the address bar before anything else runs. */
export function consumeLink(location: GuestLocation, trustedOrigin: string): LinkInvitation {
  try {
    const href = location.href;
    location.replaceUrl(href.split('#')[0]!);
    const url = new URL(href);
    if (!guestWebOriginSchema.safeParse(trustedOrigin).success || location.origin !== trustedOrigin || url.origin !== trustedOrigin || url.username || url.password
      || url.pathname !== '/' || url.search || href !== url.href || url.hash.length > 8192) throw new GuestError();
    const value = invitationSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(url.hash.slice(1)))));
    if (value.webOrigin !== trustedOrigin) throw new GuestError();
    return value;
  } catch { throw new GuestError(); }
}
export interface GuestChannel {
  /** As Host knows the person: a name already taken gets a number. */
  name: string;
  rights: 'write' | 'view';
  send(bytes: Uint8Array): void;
  receive(timeoutMs?: number): Promise<Uint8Array>;
  /** Decode binary parts in the same reader that dispatches JSON events. */
  receiveFrame?(bytes: Uint8Array): GuestReceivedFrame | null;
  /** Keep clientMsgId unchanged when retrying an unacknowledged chat.send after reconnect. */
  sendMessage(message: GuestClientMessage): void;
  receiveMessage(timeoutMs?: number): Promise<GuestServerMessage>;
  close(): void;
}
/** The first entry and every return are one handshake: the link secret and the key of this browser. */
export async function connectLink(platform: Platform, store: LinkStore, invitation: LinkInvitation, name: string, trustedOrigin: string): Promise<GuestChannel> {
  let link: RelayLink | undefined;
  try {
    const { v, relay, routeId, linkId, webOrigin, bridgeKey, psk } = invitation;
    const value = invitationSchema.parse({ v, relay, routeId, linkId, webOrigin, bridgeKey, psk });
    if (webOrigin !== trustedOrigin) throw new GuestError();
    const saved = store.get(linkStoreId(value));
    const record: LinkRecord = saved ? { ...value, privateKey: saved.privateKey, name: saved.name }
      : { ...value, privateKey: b64urlEncode(platform.random(32)), name };
    const privateKey = b64urlDecode(record.privateKey);
    const hs = initiator({
      pattern: 'IKpsk0',
      prologue: enc.encode(linkPrologue(routeId, linkId)),
      s: { privateKey, publicKey: noblePrimitives.publicKey(privateKey) },
      rs: b64urlDecode(bridgeKey),
      psk: b64urlDecode(psk),
    });
    link = RelayLink.open(platform, relayUrlFor(relay, { allowLocal: platform.allowLocalRelay }), { v: 1, t: 'guest.connect', route: routeId });
    const current = link;
    await link.ready;
    link.send(hs.writeMessage(empty));
    hs.readMessage(await link.receive(10000));
    const ciphers: TransportCiphers = hs.split();
    // Saved before the confirmation: Host may give the place even if its answer is lost.
    store.put(record);
    link.send(ciphers.send.encryptWithAd(empty, enc.encode(JSON.stringify({ type: 'link.confirm', protocol: LINK_PROTOCOL, name: record.name }))));
    const entered = linkEnteredSchema.parse(JSON.parse(new TextDecoder().decode(ciphers.receive.decryptWithAd(empty, await link.receive(10000)))));
    if (entered.type === 'guest.error') throw new GuestError(entered.code);
    const guarded = <T>(body: () => T): T => {
      try {
        if (current.closed) throw new GuestError();
        return body();
      } catch { current.close(); throw new GuestError(); }
    };
    const send = (bytes: Uint8Array) => guarded(() => {
      if (bytes.length > GUEST_PAYLOAD_MAX_BYTES) throw new GuestError();
      current.send(ciphers.send.encryptWithAd(empty, bytes));
    });
    const receive = async (timeoutMs = 10000) => {
      try {
        const bytes = ciphers.receive.decryptWithAd(empty, await current.receive(timeoutMs));
        if (bytes.length > GUEST_PAYLOAD_MAX_BYTES) throw new GuestError();
        return bytes;
      } catch { current.close(); throw new GuestError(); }
    };
    const receiveFrame = createGuestFrameReceiver();
    return {
      name: entered.name,
      rights: entered.rights,
      send,
      receive,
      receiveFrame: bytes => guarded(() => receiveFrame(bytes)),
      sendMessage: message => guarded(() => send(enc.encode(JSON.stringify(guestClientMessageSchema.parse(message))))),
      async receiveMessage(timeoutMs) {
        const bytes = await receive(timeoutMs);
        return guarded(() => guestServerMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))));
      },
      close: () => current.close(),
    };
  } catch (error) {
    link?.close();
    throw error instanceof GuestError ? error : new GuestError();
  }
}
