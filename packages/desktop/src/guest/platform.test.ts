import { createGuestFrameReceiver, encodeGuestFrame } from '@parley/protocol/remote';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuestChannel, GuestInvitation, GuestKeyStore, GuestRecord, GuestServerMessage } from '@parley/remote-client/guest';
import { createGuestAdapter, createBrowserPlatform, readGuestEntry, GuestEntryError } from './platform.js';

const invitation: GuestInvitation = {
  v: 1, webOrigin: 'https://guest.example', relay: 'relay.example', routeId: 'AAAAAAAAAAAAAAAAAAAAAA',
  admissionId: 'admission', generation: 1, expiresAt: Date.now() + 60000,
  bridgeKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE', psk: 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI',
};
function fixture() {
  const readers: { resolve: (message: Uint8Array) => void; reject: (error: Error) => void }[] = [];
  const sent: unknown[] = [];
  const channel: GuestChannel & { receiveFrame?: (bytes: Uint8Array) => { frame: Extract<GuestServerMessage, {type: 'browser.frame'}>; payload: Uint8Array } | null } = {
    send: vi.fn(), sendMessage: message => { sent.push(message); },
    receive: () => new Promise((resolve, reject) => readers.push({ resolve, reject })),
    receiveMessage: vi.fn(), close: vi.fn(),
  };
  let record: GuestRecord | null = null;
  const store: GuestKeyStore = { get: vi.fn(async () => record), put: vi.fn(async value => { record = value; }), remove: vi.fn(async () => { record = null; }) };
  const connect = vi.fn(async () => {
    const { psk, ...fields } = invitation;
    await store.put({ ...fields, privateKey: psk });
    return channel;
  });
  const adapter = createGuestAdapter({ platform: createBrowserPlatform(), store, entry: invitation, origin: invitation.webOrigin, connect });
  const push = async (message: GuestServerMessage) => {
    expect(readers).toHaveLength(1);
    readers.shift()!.resolve(new TextEncoder().encode(JSON.stringify(message)));
    await tick();
  };
  async function ready() {
    const pending = adapter.connect();
    await tick();
    await push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    await pending;
  }
  return { adapter, store, sent, readers, connect, channel, push, ready };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => vi.useRealTimers());

describe('guest adapter', () => {
  it('waits for consent and multiplexes requests around asynchronous events with one reader', async () => {
    const f = fixture();
    expect(f.connect).not.toHaveBeenCalled();
    await f.ready();
    const events: GuestServerMessage[] = [];
    f.adapter.subscribe(message => events.push(message));
    const chat = f.adapter.exchange({ type: 'chat.send', clientMsgId: 'prompt', text: 'Synthetic', attachmentIds: [] });
    const attachment = f.adapter.exchange({ type: 'attachment.get', attachmentId: 'file', index: 0 });
    await tick();
    await f.push({ type: 'chat.message', seq: 1, id: 'answer', author: { kind: 'agent', name: 'Agent' }, text: 'Reply', attachmentIds: [] });
    await f.push({ type: 'chat.ack', clientMsgId: 'prompt', seq: 2, id: 'message' });
    expect((await chat).type).toBe('chat.ack');
    await tick();
    await f.push({ type: 'attachment.chunk', attachmentId: 'file', index: 0, mime: 'text/plain', size: 1, data: 'YQ==' });
    expect((await attachment).type).toBe('attachment.chunk');
    expect(events.some(event => event.type === 'chat.message')).toBe(true);
    expect(f.channel.receiveMessage).not.toHaveBeenCalled();
    f.adapter.dispose();
  });

  it('clears credentials, subscriptions and pending work after authenticated revocation', async () => {
    const f = fixture(); await f.ready();
    const listener = vi.fn(); f.adapter.subscribe(listener);
    const pending = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100 });
    const rejected = expect(pending).rejects.toThrow();
    await tick(); await f.push({ type: 'guest.error', code: 'revoked' });
    await rejected;
    expect(f.adapter.getState().status).toBe('revoked');
    expect(f.store.remove).toHaveBeenCalledWith(invitation.routeId);
    expect(f.channel.close).toHaveBeenCalled();
    f.adapter.dispose();
  });

  it('refreshes capabilities after private preparation completes', async () => {
    const f = fixture();
    const opening = f.adapter.connect(); await tick();
    await f.push({ type: 'guest.capabilities', protocol: 1, features: ['chat'] });
    await f.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'pending' });
    await opening;
    expect(f.adapter.getState().status).toBe('preparing');
    await new Promise(resolve => setTimeout(resolve, 1050));
    await f.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    expect(f.sent.at(-1)).toEqual({ type: 'guest.hello', protocol: 1 });
    await f.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'browser'] });
    expect(f.adapter.getState()).toMatchObject({ status: 'connected', browser: true });
    f.adapter.dispose();
  });

  it('automatically reconnects after transport loss without consuming a new invitation', async () => {
    const f = fixture(); await f.ready();
    f.readers.shift()!.reject(new Error('disconnected')); await tick();
    expect(f.adapter.getState().status).toBe('reconnecting');
    await new Promise(resolve => setTimeout(resolve, 1050));
    await f.push({ type: 'guest.capabilities', protocol: 1, features: ['chat'] });
    await f.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.store.get).toHaveBeenCalled();
    expect(f.adapter.getState().status).toBe('connected');
    f.adapter.dispose();
  });


  it('routes fragmented binary browser frames without another reader or blocking chat', async () => {
    const f = fixture(); await f.ready();
    const frame = { type: 'browser.frame' as const, pageId: 'page', geometryId: 'geometry', seq: 1, width: 100, height: 100, mime: 'image/jpeg' as const, byteLength: 65000 };
    const payload = new Uint8Array(65000).fill(7);
    const packets = [...encodeGuestFrame(frame, payload)];
    f.channel.receiveFrame = createGuestFrameReceiver();
    const listener = vi.fn(); f.adapter.subscribeFrame(listener);
    const response = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100 });
    await tick();
    f.readers.shift()!.resolve(packets[0]!); await tick();
    await f.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    expect((await response).type).toBe('chat.history');
    f.readers.shift()!.resolve(packets[1]!); await tick();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ frame, payload });
    expect(f.channel.receiveMessage).not.toHaveBeenCalled();
    f.adapter.dispose();
  });

  it('lets the guest erase local credentials while the server is unavailable', async () => {
    const f = fixture(); await f.ready();
    f.readers.shift()!.reject(new Error('offline')); await tick();
    f.adapter.leave();
    expect(f.store.remove).toHaveBeenCalledWith(invitation.routeId);
    expect(f.adapter.getState().status).toBe('left');
    expect(f.channel.close).toHaveBeenCalled();
    f.adapter.dispose();
  });
});

it('removes the invitation fragment synchronously and restores only an origin-bound record', async () => {
  const storage = new Map<string, string>();
  const store: GuestKeyStore = { get: vi.fn(async () => ({ ...invitation, privateKey: invitation.psk })), put: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
  let href = `${invitation.webOrigin}/#${btoa(JSON.stringify(invitation)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
  const location = { get href() { return href; }, origin: invitation.webOrigin, replaceUrl: (url: string) => { href = url; } };
  const tab = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } };
  const first = readGuestEntry(location, tab, store, Date.now());
  expect(href).toBe(`${invitation.webOrigin}/`);
  expect((await first)?.routeId).toBe(invitation.routeId);
  expect([...storage.values()].join('')).not.toContain(invitation.psk);
  expect((await readGuestEntry(location, tab, store, Date.now()))?.routeId).toBe(invitation.routeId);
});

it('expires without opening a transport and refuses insecure browser sockets', async () => {
  const platform = createBrowserPlatform();
  expect(() => platform.openSocket('ws://relay.example')).toThrow('secure');
  const connect = vi.fn();
  const remove = vi.fn(async () => {});
  const adapter = createGuestAdapter({
    platform: { ...platform, now: () => invitation.expiresAt + 1 },
    store: { get: async () => null, put: async () => {}, remove },
    entry: invitation, origin: invitation.webOrigin, connect,
  });
  expect(adapter.getState().status).toBe('expired');
  expect(remove).toHaveBeenCalledWith(invitation.routeId);
  await adapter.connect();
  expect(connect).not.toHaveBeenCalled();
  adapter.dispose();
});

it('does not start a delayed connection after the guest leaves', async () => {
  let release!: (record: GuestRecord | null) => void;
  const waiting = new Promise<GuestRecord | null>(resolve => { release = resolve; });
  const connect = vi.fn();
  const adapter = createGuestAdapter({ platform: createBrowserPlatform(), entry: invitation, origin: invitation.webOrigin,
    store: { get: () => waiting, put: async () => {}, remove: async () => {} }, connect });
  const opening = adapter.connect();
  adapter.leave();
  release(null);
  await opening;
  expect(connect).not.toHaveBeenCalled();
  expect(adapter.getState().status).toBe('left');
  adapter.dispose();
});

it('removes a binding that completed after local erasure', async () => {
  const f = fixture();
  let complete!: () => void;
  const handshake = new Promise<void>(resolve => { complete = resolve; });
  f.connect.mockImplementation(async () => {
    await handshake;
    const { psk, ...fields } = invitation;
    await f.store.put({ ...fields, privateKey: psk });
    return f.channel;
  });
  const connecting = f.adapter.connect();
  await tick();
  f.adapter.leave();
  complete();
  await connecting;
  expect(await f.store.get(invitation.routeId)).toBeNull();
  expect(f.channel.close).toHaveBeenCalled();
  expect(f.adapter.getState().status).toBe('left');
  f.adapter.dispose();
});

it('labels an expired invitation without admitting it or retaining its fragment', async () => {
  const expired = { ...invitation, expiresAt: 1 };
  let href = `${invitation.webOrigin}/#${btoa(JSON.stringify(expired)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
  const store: GuestKeyStore = { get: vi.fn(), put: vi.fn(), remove: vi.fn() };
  const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
  const result = readGuestEntry({ get href() { return href; }, origin: invitation.webOrigin, replaceUrl: value => { href = value; } }, storage, store, Date.now());
  await expect(result).rejects.toBeInstanceOf(GuestEntryError);
  await expect(result).rejects.toMatchObject({ status: 'expired' });
  expect(href).toBe(`${invitation.webOrigin}/`);
  expect(store.get).not.toHaveBeenCalled();
  expect(storage.setItem).not.toHaveBeenCalled();
});
