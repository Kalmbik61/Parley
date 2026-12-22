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

function fakeClock(f: ReturnType<typeof fixture>) {
  vi.useFakeTimers();
  const step = async () => { const pending = tick(); await vi.advanceTimersByTimeAsync(0); await pending; };
  const push = async (message: GuestServerMessage) => { const pending = f.push(message); await step(); await pending; };
  const ready = async () => {
    const opening = f.adapter.connect();
    await step();
    await push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    await opening;
  };
  return { step, push, ready };
}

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

  it('recovers from a strict legacy peer closing the channel on the first extended read without a loop', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    expect(f.adapter.getState().extendedInput).toBe(false);
    await clock.ready();
    const probe = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    const rejected = expect(probe).rejects.toThrow('guest connection unavailable');
    f.readers.shift()!.reject(new Error('strict legacy parser closed the channel'));
    await clock.step();
    await rejected;
    expect(f.adapter.getState()).toMatchObject({ status: 'reconnecting', extendedInput: false });
    expect(f.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1050);
    await clock.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await clock.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.adapter.getState()).toMatchObject({ status: 'connected', extendedInput: false });

    const legacy = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100 });
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    expect((await legacy).type).toBe('chat.history');
    expect(() => f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: 'true' } as unknown as Parameters<typeof f.adapter.exchange>[0])).toThrow();
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.adapter.getState().extendedInput).toBe(false);
    f.adapter.dispose();
  });

  it('gives up includeActivity alone first, then every extension, as older Hosts close the channel', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    const full = { type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true, includeAgent: true, includeParticipant: true, includeActivity: true } as const;
    const older = { type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true, includeAgent: true, includeParticipant: true };
    const bare = { type: 'chat.history', afterSeq: 0, limit: 100 };
    const closeOn = async (sent: object) => {
      const probe = f.adapter.exchange(full);
      await clock.step();
      expect(f.sent.at(-1)).toEqual(sent);
      const rejected = expect(probe).rejects.toThrow('guest connection unavailable');
      f.readers.shift()!.reject(new Error('strict legacy parser closed the channel'));
      await clock.step();
      await rejected;
      await vi.advanceTimersByTimeAsync(15_000);
      await clock.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
      await clock.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    };
    const answered = async (sent: object) => {
      const read = f.adapter.exchange(full);
      await clock.step();
      expect(f.sent.at(-1)).toEqual(sent);
      await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
      await read;
    };
    await closeOn(full);
    await closeOn(older);
    await answered(bare);
    expect(f.adapter.getState().extendedInput).toBe(false);
    f.adapter.dispose();

    // A Host that knows everything but the activity keeps its other extensions.
    const g = fixture();
    const other = fakeClock(g);
    await other.ready();
    const probe = g.adapter.exchange(full);
    await other.step();
    const rejected = expect(probe).rejects.toThrow('guest connection unavailable');
    g.readers.shift()!.reject(new Error('strict legacy parser closed the channel'));
    await other.step();
    await rejected;
    await vi.advanceTimersByTimeAsync(1050);
    await other.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await other.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    const read = g.adapter.exchange(full);
    await other.step();
    expect(g.sent.at(-1)).toEqual(older);
    await other.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await read;
    expect(g.adapter.getState().extendedInput).toBe(true);
    g.adapter.dispose();
  });

  it.each(['bad_request', 'unsupported_version'] as const)('takes a %s answer to includeActivity as a refusal of that field only', async code => {
    const f = fixture();
    await f.ready();
    const full = { type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true, includeActivity: true } as const;
    const probe = f.adapter.exchange(full);
    await tick();
    await f.push({ type: 'guest.error', code });
    await probe;
    const read = f.adapter.exchange(full);
    await tick();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true });
    await f.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await read;
    expect(f.adapter.getState().extendedInput).toBe(true);
    f.adapter.dispose();
  });

  it('keeps includeActivity after a lost connection once the Host has answered it', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    const full = { type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true, includeActivity: true } as const;
    const first = f.adapter.exchange(full);
    await clock.step();
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false, activity: [] });
    await first;
    const lost = expect(f.adapter.exchange(full)).rejects.toThrow('guest connection unavailable');
    await clock.step();
    f.readers.shift()!.reject(new Error('offline'));
    await clock.step();
    await lost;
    await vi.advanceTimersByTimeAsync(1050);
    await clock.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await clock.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    const again = f.adapter.exchange(full);
    await clock.step();
    expect(f.sent.at(-1)).toEqual(full);
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await again;
    f.adapter.dispose();
  });

  it('confirms extended input on a successful extended history read and keeps it across reconnects', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    const listener = vi.fn(); f.adapter.subscribeState(listener);
    expect(f.adapter.getState().extendedInput).toBe(false);
    const probe = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false, preview: { replyTo: 'question', text: 'Streaming' } });
    expect((await probe).type).toBe('chat.history');
    expect(f.adapter.getState()).toMatchObject({ status: 'connected', extendedInput: true });
    expect(listener).toHaveBeenCalled();

    f.readers.shift()!.reject(new Error('offline')); await clock.step();
    await vi.advanceTimersByTimeAsync(1050);
    await clock.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await clock.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    expect(f.adapter.getState()).toMatchObject({ status: 'connected', extendedInput: true });
    const again = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await again;
    f.adapter.dispose();
  });

  it.each(['bad_request', 'unsupported_version'] as const)('remembers explicit %s refusal, returns the error to chat and keeps legacy reads strict', async code => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    const probe = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.push({ type: 'guest.error', code });
    expect(await probe).toEqual({ type: 'guest.error', code });
    expect(f.adapter.getState()).toMatchObject({ status: 'connected', extendedInput: false });
    expect(f.channel.close).not.toHaveBeenCalled();

    const legacy = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100 });
    expect(() => f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: false } as unknown as Parameters<typeof f.adapter.exchange>[0])).toThrow();
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    expect((await legacy).type).toBe('chat.history');
    f.adapter.dispose();
  });

  it('strips an agent-state read for a peer that refused it', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    const probe = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true });
    await clock.step();
    await clock.push({ type: 'guest.error', code: 'bad_request' });
    await probe;
    const legacy = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100 });
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await legacy;
    f.adapter.dispose();
  });

  it('downgrades extended reads already queued when the first probe is refused', async () => {
    const f = fixture(); await f.ready();
    const clock = fakeClock(f);
    const first = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    const second = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.push({ type: 'guest.error', code: 'bad_request' });
    expect(await first).toEqual({ type: 'guest.error', code: 'bad_request' });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100 });
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    expect((await second).type).toBe('chat.history');
    expect(f.adapter.getState().extendedInput).toBe(false);
    f.adapter.dispose();
  });

  it('does not downgrade on an unrelated disconnect, keeps sessions independent and stops on terminal revocation', async () => {
    const f = fixture();
    const clock = fakeClock(f);
    await clock.ready();
    f.readers.shift()!.reject(new Error('network drop')); await clock.step();
    await vi.advanceTimersByTimeAsync(1050);
    await clock.push({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] });
    await clock.push({ type: 'guest.bound', admissionId: 'admission', generation: 1, state: 'active' });
    const probe = f.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.step();
    expect(f.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await clock.push({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
    await probe;
    expect(f.adapter.getState().extendedInput).toBe(true);
    f.adapter.dispose();

    const g = fixture();
    const other = fakeClock(g);
    await other.ready();
    expect(g.adapter.getState().extendedInput).toBe(false);
    const pending = g.adapter.exchange({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    await other.step();
    expect(g.sent.at(-1)).toEqual({ type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true });
    const rejected = expect(pending).rejects.toThrow();
    await other.push({ type: 'guest.error', code: 'revoked' });
    await rejected;
    expect(g.adapter.getState().status).toBe('revoked');
    expect(g.store.remove).toHaveBeenCalledWith(invitation.routeId);
    await vi.advanceTimersByTimeAsync(1100);
    expect(g.connect).toHaveBeenCalledTimes(1);
    g.adapter.dispose();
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
