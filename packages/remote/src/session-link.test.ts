import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { b64urlEncode } from '@parley/protocol/remote';
import type { GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { createRelay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { connectLink, consumeLink, linkStoreId, type LinkRecord, type LinkStore } from '../../remote-client/src/session-link.js';
import { RelayLink } from '../../remote-client/src/relay-client.js';
import { nodePlatform } from '../../remote-client/test/node-platform.js';
import { openRemoteAccess } from './access.js';
import type { GuestBrowserBus } from './guest-browser.js';
import { HostCallError } from './host-link.js';
import { newBridgeKeys } from './keys.js';
import { createSessionLinkBridge, guestRoute, linkSecret } from './session-link.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const memoryStore = () => {
  const records = new Map<string, LinkRecord>();
  const store: LinkStore = { get: id => records.get(id) ?? null, put: record => { records.set(linkStoreId(record), record); }, remove: id => { records.delete(id); } };
  return { records, store };
};
const route = { requestId: 'request', routeId: b64urlEncode(new Uint8Array(16).fill(7)), linkId: 'link', webOrigin: 'https://guest.example' };
const history: GuestClientMessage = { type: 'chat.history', afterSeq: 0, limit: 100 };
const empty: GuestServerMessage = { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false };

/** A real Relay, Bridge and guest; Host is a stand-in that counts places the way the store does. */
async function fixture(options: { browser?: GuestBrowserBus; active?: boolean; places?: number; application?: (message: GuestClientMessage, guestKey: string) => Promise<GuestServerMessage> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'session-link-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const relay = createRelay({ store: new Store(null), guest: { mode: 'external', origins: ['https://guest.example'] }, log: () => {} });
  await new Promise<void>((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => relay.close());
  const address = `127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  // Callback is installed before the manager is constructed.
  // eslint-disable-next-line prefer-const
  let manager: ReturnType<typeof createSessionLinkBridge>;
  let url = '';
  let closed = false;
  let enterReplyLost = false;
  let browserEnabled = options.active !== false;
  let checksPaused: Promise<void> | undefined;
  const people = new Map<string, { name: string; removed: boolean }>();
  const calls: string[] = [];
  const details: { method: string; params: unknown }[] = [];
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string, params: unknown) => {
      calls.push(method);
      details.push({ method, params });
      const p = params as { guestKey: string; name: string; url: string; channelId: string; message: GuestClientMessage };
      if (method === 'link.route.opened') { url = p.url; return { ok: true }; }
      if (method === 'link.bridge.status') return { routes: closed ? [] : [route] };
      if (method === 'link.browser.grant') return browserEnabled
        ? { ok: true, grant: { admissionId: 'person', generation: 1, channelId: p.channelId, grantId: 'grant', expiresAt: Date.now() + 60000 } } : { ok: false, code: 'unavailable' };
      if (method === 'link.enter' || method === 'link.check') {
        await checksPaused;
        if (closed) return { ok: false, code: 'expired' };
        const known = people.get(p.guestKey);
        if (known?.removed) return { ok: false, code: 'revoked' };
        if (!known && method === 'link.check') return { ok: false, code: 'unavailable' };
        if (!known && people.size >= (options.places ?? 1)) return { ok: false, code: 'full' };
        if (!known) people.set(p.guestKey, { name: p.name, removed: false });
        if (enterReplyLost && method === 'link.enter') { enterReplyLost = false; throw new Error('lost response'); }
        return { ok: true, name: people.get(p.guestKey)!.name, rights: 'write' };
      }
      if (method === 'link.request') return options.application ? options.application(p.message, p.guestKey) : empty;
      return { ok: true };
    },
  };
  const access = await openRemoteAccess({
    keysFile: join(dir, 'keys.json'),
    devicesFile: join(dir, 'devices.json'),
    relay: address,
    hostName: 'test',
    audit: { append: () => {} },
    log: { info() {}, warn() {}, error() {}, addSecret() {} },
    emit() {},
    resolveRelayUrl: () => `ws://${address}`,
    onGuestIncoming: (incoming) => manager.handleIncoming(incoming),
  });
  cleanup.push(() => access.stop());
  manager = createSessionLinkBridge({ host, access, retryMs: 10, ...(options.browser ? { browser: options.browser } : {}) });
  cleanup.push(async () => manager.close());
  access.start();
  await vi.waitFor(() => expect(access.guestSupport).toBe('supported'));
  await manager.handleEvent('link.route.open', route);
  const invitation = consumeLink({ href: url, origin: route.webOrigin, replaceUrl() {} }, route.webOrigin);
  class GuestSocket extends WebSocket {
    constructor(target: string) {
      super(target.replace('wss:', 'ws:'), { origin: route.webOrigin });
    }
  }
  const platform = nodePlatform({ WebSocket: GuestSocket });
  const mine = memoryStore();
  return {
    manager, access, invitation, platform, people, calls, details, ...mine,
    url: () => url,
    enter: async (store: LinkStore = mine.store, name = 'Alex') => {
      const channel = await connectLink(platform, store, invitation, name, route.webOrigin);
      cleanup.push(async () => channel.close());
      return channel;
    },
    disableBrowser: () => { browserEnabled = false; },
    revoke: () => { closed = true; },
    remove: () => { for (const person of people.values()) person.removed = true; },
    loseEnterReply: () => { enterReplyLost = true; },
    pauseChecks: () => {
      let release!: () => void;
      checksPaused = new Promise<void>((resolve) => { release = resolve; });
      return () => { checksPaused = undefined; release(); };
    },
  };
}

it('replaces a link when the Relay carries no more of them', async () => {
  const f = await fixture();
  const id = (byte: number) => b64urlEncode(new Uint8Array(16).fill(byte));
  for (let i = 1; i < 16; i += 1) await f.manager.handleEvent('link.route.open', { ...route, routeId: id(100 + i), linkId: `link-${i}` });
  const outcomes = () => f.calls.filter(method => method === 'link.route.opened' || method === 'link.route.failed');
  expect(outcomes()).toEqual(Array(16).fill('link.route.opened'));
  // Host sends both at once.
  await Promise.all([
    f.manager.handleEvent('link.route.close', { linkId: 'link' }),
    f.manager.handleEvent('link.route.open', { ...route, routeId: id(200), linkId: 'next' }),
  ]);
  expect(outcomes().at(-1)).toBe('link.route.opened');
  await f.manager.handleEvent('link.route.open', { ...route, routeId: id(201), linkId: 'one-too-many' });
  expect(outcomes().at(-1)).toBe('link.route.failed');
});
it('gives Host an address with the secret in the fragment, after the Relay took the route', async () => {
  const calls: { method: string; params: unknown }[] = [];
  let accept!: (ok: boolean) => void;
  const keys = newBridgeKeys();
  const bridge = createSessionLinkBridge({
    host: { status: 'online', subscribe: () => () => {}, call: async (method: string, params: unknown) => { calls.push({ method, params }); return { ok: true }; } },
    access: { keys: () => keys, relay: 'relay.example', relayState: 'connected', guestSupport: 'supported', registerGuest: () => new Promise<boolean>(resolve => { accept = resolve; }),
      unregisterGuest: async () => true, acceptGuest: () => { throw new Error('unused'); } },
  });
  const pending = bridge.handleEvent('link.route.open', route);
  expect(calls).toEqual([]);
  accept(true);
  await pending;
  expect(calls).toMatchObject([{ method: 'link.route.opened', params: { requestId: 'request', linkId: 'link' } }]);
  const url = new URL((calls[0]!.params as { url: string }).url);
  expect([url.origin, url.pathname, url.search]).toEqual([route.webOrigin, '/', '']);
  expect(JSON.parse(Buffer.from(url.hash.slice(1), 'base64url').toString())).toMatchObject({ v: 2, linkId: 'link', psk: b64urlEncode(linkSecret(keys.hsPriv, 'link')) });
  bridge.invalidate();
});

it('lets several people in by one link, each with their own key, and refuses the one too many', async () => {
  const seen: string[] = [];
  const f = await fixture({ places: 2, application: async (_message, guestKey) => { seen.push(guestKey); return empty; } });
  const first = await f.enter();
  const second = await f.enter(memoryStore().store, 'Sam');
  expect([first.name, second.name]).toEqual(['Alex', 'Sam']);
  for (const channel of [first, second, first]) { channel.sendMessage(history); expect(await channel.receiveMessage()).toEqual(empty); }
  expect(new Set(seen).size).toBe(2);
  expect(seen[0]).toBe(seen[2]);
  await expect(f.enter(memoryStore().store, 'Third')).rejects.toMatchObject({ refused: 'full' });
  first.sendMessage(history);
  expect(await first.receiveMessage()).toEqual(empty);
  expect(f.access.devices.list()).toEqual([]);
});

it('knows a person who comes back, and closes the connection they left behind', async () => {
  const f = await fixture();
  const first = await f.enter();
  const again = await f.enter(f.store, 'Another name');
  expect(again.name).toBe('Alex');
  await expect(first.receive()).rejects.toThrow('guest');
  again.sendMessage(history);
  expect(await again.receiveMessage()).toEqual(empty);
  expect(f.people.size).toBe(1);
});

it('keeps the place of a person whose entry was answered into a lost connection', async () => {
  const f = await fixture();
  f.loseEnterReply();
  await expect(f.enter()).rejects.toMatchObject({ refused: undefined });
  expect((await f.enter()).name).toBe('Alex');
  expect(f.people.size).toBe(1);
});

it('does not give a place to a replayed entry', async () => {
  const f = await fixture();
  const captured: Uint8Array[] = [];
  const platform = { ...f.platform, openSocket(url: string) {
    const socket = f.platform.openSocket(url);
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      if (data instanceof Uint8Array) { captured.push(data.slice()); if (captured.length === 2) { socket.close(); return; } }
      send(data);
    };
    return socket;
  } };
  await expect(connectLink(platform, f.store, f.invitation, 'Alex', route.webOrigin)).rejects.toThrow('guest');
  const replay = RelayLink.open(f.platform, `wss://${f.invitation.relay}`, { v: 1, t: 'guest.connect', route: f.invitation.routeId });
  await replay.ready;
  replay.send(captured[0]!);
  await replay.receive(1000);
  replay.send(captured[1]!);
  await expect(replay.receive(1000)).rejects.toThrow();
  replay.close();
  expect(f.calls).not.toContain('link.enter');
  expect((await f.enter()).name).toBe('Alex');
});

it('refuses another secret, Bridge key or link id before Host hears of the person', async () => {
  const f = await fixture();
  const other = b64urlEncode(newBridgeKeys().hsPub);
  for (const wrong of [{ psk: other }, { bridgeKey: other }, { linkId: 'another' }]) {
    await expect(connectLink(f.platform, memoryStore().store, { ...f.invitation, ...wrong }, 'Alex', route.webOrigin)).rejects.toMatchObject({ refused: undefined });
  }
  expect(f.calls).not.toContain('link.enter');
});

it('says goodbye to a removed person only, and to everyone when the link is closed', async () => {
  const f = await fixture({ places: 2 });
  const first = await f.enter();
  const second = await f.enter(memoryStore().store, 'Sam');
  const [firstKey] = [...f.people.keys()];
  await f.manager.handleEvent('link.person.drop', { linkId: 'link', guestKey: firstKey });
  expect(await first.receiveMessage()).toEqual({ type: 'guest.error', code: 'revoked' });
  second.sendMessage(history);
  expect(await second.receiveMessage()).toEqual(empty);
  await f.manager.handleEvent('link.route.close', { linkId: 'link' });
  expect(await second.receiveMessage()).toEqual({ type: 'guest.error', code: 'expired' });
  await expect(f.enter()).rejects.toThrow('guest');
});

it('withholds an answer that was on its way when access ended', async () => {
  let deliver!: (message: GuestServerMessage) => void;
  let requested = false;
  const f = await fixture({ application: () => new Promise<GuestServerMessage>(resolve => { requested = true; deliver = resolve; }) });
  const channel = await f.enter();
  channel.sendMessage(history);
  await vi.waitFor(() => expect(requested).toBe(true));
  f.remove();
  deliver(empty);
  await expect(channel.receiveMessage()).rejects.toThrow('guest');
});

it('asks Host before every request', async () => {
  const f = await fixture();
  const channel = await f.enter();
  f.remove();
  channel.sendMessage(history);
  await expect(channel.receive()).rejects.toThrow('guest');
  expect(f.calls).not.toContain('link.request');
});

it('works by the same address after the Bridge lost Host and found it again', async () => {
  const f = await fixture();
  const channel = await f.enter();
  const address = f.url();
  f.manager.invalidate();
  await expect(channel.receive()).rejects.toThrow('guest');
  await f.manager.sync();
  expect(f.url()).toBe(address);
  expect((await f.enter()).name).toBe('Alex');
  f.revoke();
  await f.manager.sync();
  await expect(f.enter()).rejects.toThrow('guest');
});

it('closes a guest that floods frames while Host checks are delayed', async () => {
  const f = await fixture();
  let closed = false;
  const open = f.platform.openSocket;
  f.platform.openSocket = (address) => {
    const socket = open(address);
    (socket as unknown as WebSocket).once('close', () => { closed = true; });
    return socket;
  };
  const channel = await f.enter();
  const release = f.pauseChecks();
  try {
    for (let i = 0; i < 32; i++) channel.send(new Uint8Array([i]));
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
  } finally { release(); }
});

it('repeats a report Host did not answer in time, and asks again for its links', async () => {
  let opened = 0;
  let statuses = 0;
  const register = vi.fn(async () => true);
  const keys = newBridgeKeys();
  const manager = createSessionLinkBridge({
    retryMs: 5,
    host: { status: 'online', subscribe: () => () => {}, call: async (method: string) => {
      if (method === 'link.bridge.status') { if (++statuses === 1) throw new HostCallError('timeout'); return { routes: [route] }; }
      if (method === 'link.route.opened' && ++opened === 1) throw new HostCallError('timeout');
      return { ok: true };
    } },
    access: { keys: () => keys, relay: 'relay.example', relayState: 'connected', guestSupport: 'supported', registerGuest: register, unregisterGuest: async () => true,
      acceptGuest: () => { throw new Error('unused'); } },
  });
  await manager.sync();
  await vi.waitFor(() => expect([statuses, opened]).toEqual([2, 2]));
  expect(register).toHaveBeenCalledOnce();
  manager.close();
});

it('waits for the Relay to take a route before removing it', async () => {
  let acknowledge!: (ok: boolean) => void;
  const unregisterGuest = vi.fn(async () => true);
  const keys = newBridgeKeys();
  const manager = createSessionLinkBridge({
    host: { status: 'online', subscribe: () => () => {}, call: async () => ({ ok: true }) },
    access: { keys: () => keys, relay: 'relay.example', relayState: 'connected', guestSupport: 'supported', registerGuest: () => new Promise<boolean>(resolve => { acknowledge = resolve; }),
      unregisterGuest, acceptGuest: () => { throw new Error('unused'); } },
  });
  const opening = manager.handleEvent('link.route.open', route);
  manager.invalidate();
  expect(unregisterGuest).not.toHaveBeenCalled();
  acknowledge(true);
  await opening;
  await vi.waitFor(() => expect(unregisterGuest).toHaveBeenCalledWith(guestRoute(keys.routeId, route.routeId)));
  manager.close();
});

it('attaches browser only after active hello and reports channel presence', async () => {
  const attach = vi.fn(() => ({ command: vi.fn(), close: vi.fn() }));
  const f = await fixture({ active: true, browser: { available: () => true, attach }, application: async () => ({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] }) });
  const channel = await f.enter();
  cleanup.push(async () => channel.close());
  channel.sendMessage({ type: 'guest.hello', protocol: 1 });
  expect(await channel.receiveMessage()).toEqual({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments', 'browser'] });
  expect(attach).toHaveBeenCalledOnce();
  expect(f.calls).toContain('link.presence');
});


function syntheticJpeg() {
  // One synthetic white pixel plus two valid JPEG comment segments, over the JSON/Noise limit.
  const base = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A/fyiiigD/9k=', 'base64');
  const comment = Buffer.alloc(60004, 65);
  comment.set([0xff, 0xfe, 0xea, 0x62]); // segment length = 60002, including the length bytes
  return new Uint8Array(Buffer.concat([base.subarray(0, 2), comment, comment, base.subarray(2)]));
}
const jpeg = syntheticJpeg();
const descriptor = { type: 'browser.frame' as const, pageId: 'page', geometryId: 'geometry', seq: 1, width: 1, height: 1, mime: 'image/jpeg' as const, byteLength: jpeg.byteLength };
async function browserFixture(active = true) {
  const sinks: Parameters<GuestBrowserBus['attach']>[1][] = [];
  const command = vi.fn();
  const close = vi.fn();
  const attach = vi.fn((_grant, sink) => { sinks.push(sink); return { command, close }; });
  const f = await fixture({ active, browser: { available: () => true, attach }, application: async message => message.type === 'guest.hello'
    ? { type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] }
    : { type: 'chat.ack', clientMsgId: 'chat', id: 'answer', seq: 1 } });
  const channel = await f.enter();
  cleanup.push(async () => channel.close());
  channel.sendMessage({ type: 'guest.hello', protocol: 1 });
  const capabilities = await channel.receiveMessage();
  return { ...f, channel, capabilities, sinks, command, close, attach };
}
it('transfers a real JPEG above 60000 bytes, prioritizes chat and coalesces pending frames', async () => {
  const f = await browserFixture();
  const sink = f.sinks[0]!;
  expect(jpeg.byteLength).toBeGreaterThan(60000);
  sink.frame(descriptor, jpeg);
  sink.frame({ ...descriptor, seq: 2 }, jpeg);
  sink.frame({ ...descriptor, seq: 3 }, jpeg);
  sink.event({ type: 'browser.state', pages: [], activePageId: null });
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic chat', attachmentIds: [] });
  let chat = false;
  let event = false;
  while (true) {
    const bytes = await f.channel.receive();
    if (bytes[0] === 0) {
      const received = f.channel.receiveFrame!(bytes);
      if (!received) continue;
      expect(chat).toBe(true);
      expect(event).toBe(true);
      expect(received).toEqual({ frame: descriptor, payload: jpeg });
      break;
    }
    const message = JSON.parse(new TextDecoder().decode(bytes));
    if (message.type === 'chat.ack') chat = true;
    if (message.type === 'browser.state') event = true;
  }
  f.channel.sendMessage({ type: 'browser.ack', pageId: descriptor.pageId, geometryId: descriptor.geometryId, seq: 1 });
  while (true) {
    const received = f.channel.receiveFrame!(await f.channel.receive());
    if (!received) continue;
    expect(received.frame.seq).toBe(3);
    expect(received.payload).toEqual(jpeg);
    break;
  }
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledWith({ type: 'browser.ack', pageId: 'page', geometryId: 'geometry', seq: 1 }));
});
it('keeps chat available without a browser grant', async () => {
  const f = await browserFixture(false);
  expect(f.capabilities).toMatchObject({ features: ['chat', 'attachments'] });
  expect(f.attach).not.toHaveBeenCalled();
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  expect(await f.channel.receiveMessage()).toMatchObject({ type: 'chat.ack' });
});
it('says that the link is over and drops queued frames when Host removes the route', async () => {
  const f = await browserFixture();
  const release = f.pauseChecks();
  f.sinks[0]!.frame(descriptor, jpeg);
  f.sinks[0]!.frame({ ...descriptor, seq: 2 }, jpeg);
  f.revoke();
  const removal = f.manager.handleEvent('link.route.close', { linkId: 'link' });
  release();
  await removal;
  expect(await f.channel.receiveMessage()).toEqual({ type: 'guest.error', code: 'expired' });
  await expect(f.channel.receive()).rejects.toThrow('guest');
  expect(f.close).toHaveBeenCalledOnce();
});
it('reports fresh presence on reconnect and does not replay browser commands or frames', async () => {
  const f = await browserFixture();
  f.channel.sendMessage({ type: 'browser.open', url: 'https://site.example/' });
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledOnce());
  f.channel.close();
  const next = await f.enter();
  next.sendMessage({ type: 'guest.hello', protocol: 1 });
  expect(await next.receiveMessage()).toMatchObject({ features: ['chat', 'attachments', 'browser'] });
  expect(f.attach).toHaveBeenCalledTimes(2);
  const connected = f.details.filter(call => call.method === 'link.presence' && (call.params as {connected:boolean}).connected);
  expect(connected).toHaveLength(2);
  expect((connected[0]!.params as {channelId:string}).channelId).not.toBe((connected[1]!.params as {channelId:string}).channelId);
  f.sinks[0]!.frame(descriptor, jpeg);
  next.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  expect(await next.receiveMessage()).toMatchObject({ type: 'chat.ack' });
  expect(f.command).toHaveBeenCalledOnce();
});
it('drops a queued JPEG after browser permission is disabled and keeps chat alive', async () => {
  const f = await browserFixture();
  const release = f.pauseChecks();
  f.sinks[0]!.frame(descriptor, jpeg);
  f.disableBrowser();
  release();
  expect(await f.channel.receiveMessage()).toEqual({ type: 'browser.error', code: 'unavailable' });
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  expect(await f.channel.receiveMessage()).toMatchObject({ type: 'chat.ack' });
  expect(f.close).toHaveBeenCalledOnce();
});

it('bounds queued browser events under a delayed Host without breaking chat', async () => {
  const f = await browserFixture();
  const release = f.pauseChecks();
  for (let i = 0; i < 19; i++) f.sinks[0]!.event({ type: 'browser.state', pages: [], activePageId: null });
  await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
  release();
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  // The in-flight browser event is invalidated with its old epoch before output.
  expect(await f.channel.receiveMessage()).toMatchObject({ type: 'chat.ack' });
});
it('rechecks browser permission while idle and closes the profile while preserving chat', async () => {
  const f = await browserFixture();
  f.disableBrowser();
  expect(await f.channel.receiveMessage(2000)).toEqual({ type: 'browser.error', code: 'unavailable' });
  expect(f.close).toHaveBeenCalledOnce();
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  expect(await f.channel.receiveMessage()).toMatchObject({ type: 'chat.ack' });
});
it('does not block a new geometry forever when the old frame was not acknowledged', async () => {
  const f = await browserFixture();
  f.sinks[0]!.frame(descriptor, jpeg);
  while (!f.channel.receiveFrame!(await f.channel.receive())) { /* Assemble without acknowledging display. */ }
  f.sinks[0]!.frame({ ...descriptor, geometryId: 'new_geometry', seq: 2 }, jpeg);
  while (true) {
    const received = f.channel.receiveFrame!(await f.channel.receive(500));
    if (received) { expect(received.frame.geometryId).toBe('new_geometry'); break; }
  }
});
async function nextFrame(f: Awaited<ReturnType<typeof browserFixture>>) {
  while (true) { const received = f.channel.receiveFrame!(await f.channel.receive(1000)); if (received) return received.frame.seq; }
}
const target = { pageId: 'page', geometryId: 'geometry' };
const click = { type: 'browser.input' as const, ...target, action: { kind: 'pointer' as const, phase: 'down' as const, x: 1, y: 1, button: 0 as const } };
const wheel = { type: 'browser.input' as const, ...target, action: { kind: 'wheel' as const, x: 1, y: 1, deltaX: 0, deltaY: 10 } };

it('takes frames, ACK and wheel on a verdict no older than 250 ms and checks every discrete command', async () => {
  const f = await browserFixture();
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const checks = () => f.calls.filter(method => method === 'link.check').length;
  f.sinks[0]!.frame(descriptor, jpeg);
  expect(await nextFrame(f)).toBe(1);
  const before = checks();
  f.channel.sendMessage({ type: 'browser.ack', ...target, seq: 1 });
  f.channel.sendMessage(wheel);
  f.sinks[0]!.frame({ ...descriptor, seq: 2 }, jpeg);
  expect(await nextFrame(f)).toBe(2);
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledTimes(2));
  // Эхо движения идёт по тому же свежему разрешению, что и само движение.
  f.sinks[0]!.event({ type: 'browser.moved', ...target, seq: 7, rect: null });
  while (true) {
    const bytes = await f.channel.receive(1000);
    if (bytes[0] !== 0 && JSON.parse(new TextDecoder().decode(bytes)).type === 'browser.moved') break;
  }
  expect(checks()).toBe(before);
  f.channel.sendMessage(click);
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledTimes(3));
  expect(checks()).toBeGreaterThan(before);
  const after = checks();
  clock += 250;
  f.channel.sendMessage(wheel);
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledTimes(4));
  expect(checks()).toBeGreaterThan(after);
  vi.mocked(Date.now).mockRestore();
});

it('stops a running stream 250 ms after a revocation that sends no route removal', async () => {
  const f = await browserFixture();
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  f.sinks[0]!.frame(descriptor, jpeg);
  expect(await nextFrame(f)).toBe(1);
  f.revoke();
  clock += 249;
  f.sinks[0]!.frame({ ...descriptor, seq: 2 }, jpeg);
  expect(await nextFrame(f)).toBe(2);
  clock += 1;
  f.sinks[0]!.frame({ ...descriptor, seq: 3 }, jpeg);
  await expect(nextFrame(f)).rejects.toThrow('guest');
  expect(f.close).toHaveBeenCalledOnce();
  vi.mocked(Date.now).mockRestore();
});

it('rejects a click right after a revocation although the frame verdict is still fresh', async () => {
  const f = await browserFixture();
  f.sinks[0]!.frame(descriptor, jpeg);
  expect(await nextFrame(f)).toBe(1);
  f.revoke();
  f.channel.sendMessage(click);
  await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
  expect(f.command).not.toHaveBeenCalled();
});

it('does not publish connected presence after a transport closes during delayed binding', async () => {
  const f = await fixture();
  const release = f.pauseChecks();
  let bridgeSocket!: WebSocket;
  const accept = f.access.acceptGuest.bind(f.access);
  vi.spyOn(f.access, 'acceptGuest').mockImplementation(stream => { bridgeSocket = accept(stream); return bridgeSocket; });
  let socket!: ReturnType<typeof f.platform.openSocket>;
  const platform = { ...f.platform, openSocket(url: string) { socket = f.platform.openSocket(url); return socket; } };
  const pending = connectLink(platform, f.store, f.invitation, 'Alex', route.webOrigin);
  const rejected = expect(pending).rejects.toThrow('guest');
  await vi.waitFor(() => expect(f.calls).toContain('link.enter'));
  socket.close(1000);
  await rejected;
  await vi.waitFor(() => expect(bridgeSocket.readyState).toBe(WebSocket.CLOSED));
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.details.filter(call => call.method === 'link.presence' && (call.params as {connected:boolean}).connected)).toEqual([]);
});

it('drops wheel and movement behind a delayed Host check instead of closing the socket', async () => {
  const f = await browserFixture();
  const release = f.pauseChecks();
  const target = { pageId: 'page', geometryId: 'geometry' };
  const wheel = { type: 'browser.input' as const, ...target, action: { kind: 'wheel' as const, x: 1, y: 1, deltaX: 0, deltaY: 10 } };
  const click = { type: 'browser.input' as const, ...target, action: { kind: 'pointer' as const, phase: 'down' as const, x: 1, y: 1, button: 0 } };
  for (let i = 0; i < 8; i++) f.channel.sendMessage(wheel);
  f.channel.sendMessage({ type: 'browser.move', ...target, seq: 7, x: 1, y: 1, inspect: false });
  for (let i = 0; i < 100; i++) f.channel.sendMessage(i % 2 ? wheel : { ...click, action: { ...click.action, phase: 'move' } });
  f.channel.sendMessage(click);
  // Let the Bridge take every frame in while its first check is still pending.
  await new Promise(resolve => setTimeout(resolve, 200));
  release();
  await vi.waitFor(() => expect(f.command).toHaveBeenLastCalledWith(click));
  expect(f.command).toHaveBeenCalledTimes(9);
  expect(await f.channel.receiveMessage()).toEqual({ type: 'browser.moved', ...target, seq: 7, rect: null });
  expect(f.close).not.toHaveBeenCalled();
});

/** Мост, чья первая проверка хоста висит: восемь колёс заполняют очередь до половины. */
async function backlog() {
  const f = await browserFixture();
  const release = f.pauseChecks();
  const wheel = { type: 'browser.input' as const, pageId: 'page', geometryId: 'geometry', action: { kind: 'wheel' as const, x: 1, y: 1, deltaX: 0, deltaY: 10 } };
  const click = { ...wheel, action: { kind: 'pointer' as const, phase: 'down' as const, x: 1, y: 1, button: 0 } };
  for (let i = 0; i < 8; i++) f.channel.sendMessage(wheel);
  return { f, release, wheel, click };
}

it('closes the socket after more than 512 dropped frames in a row, not after 300', async () => {
  const short = await backlog();
  for (let i = 0; i < 300; i++) short.f.channel.sendMessage(short.wheel);
  short.f.channel.sendMessage(short.click);
  // A kept frame ends the run: another 300 are still within the budget.
  for (let i = 0; i < 300; i++) short.f.channel.sendMessage(short.wheel);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(short.f.close).not.toHaveBeenCalled();
  short.release();
  await vi.waitFor(() => expect(short.f.command).toHaveBeenLastCalledWith(short.click));

  const long = await backlog();
  for (let i = 0; i < 600; i++) long.f.channel.sendMessage(long.wheel);
  await vi.waitFor(() => expect(long.f.close).toHaveBeenCalled(), 4000);
  long.release();
}, 20000);

it('does not drop a large continuous input frame: a full queue closes the socket', async () => {
  const { f, release, wheel } = await backlog();
  const large = new TextEncoder().encode(JSON.stringify(wheel) + ' '.repeat(3000));
  for (let i = 0; i < 9; i++) f.channel.send(large);
  await vi.waitFor(() => expect(f.close).toHaveBeenCalled(), 4000);
  release();
});

it('leaves the other links a way in when silent connections pile up on one', async () => {
  const keys = newBridgeKeys();
  const acceptGuest = vi.fn(() => ({ readyState: 1, on() {}, once() {}, off() {}, send() {}, close() {}, terminate() {} }) as unknown as WebSocket);
  const manager = createSessionLinkBridge({
    host: { status: 'online', subscribe: () => () => {}, call: async () => ({ ok: true }) },
    access: { keys: () => keys, relay: 'relay.example', relayState: 'connected', guestSupport: 'supported', registerGuest: async () => true, unregisterGuest: async () => true, acceptGuest },
  });
  const other = { ...route, routeId: b64urlEncode(new Uint8Array(16).fill(8)), linkId: 'other' };
  await manager.handleEvent('link.route.open', route);
  await manager.handleEvent('link.route.open', other);
  for (let i = 0; i < 12; i += 1) manager.handleIncoming({ stream: `s${i}`, route: guestRoute(keys.routeId, route.routeId) });
  expect(acceptGuest).toHaveBeenCalledTimes(8);
  manager.handleIncoming({ stream: 'next', route: guestRoute(keys.routeId, other.routeId) });
  expect(acceptGuest).toHaveBeenCalledTimes(9);
  manager.close();
});
