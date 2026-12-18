import { expect, it } from 'vitest';
import { b64urlEncode } from '@parley/protocol/remote';
import type { GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { newBridgeKeys } from './keys.js';
import { createGuestBridge } from './guest-link.js';
import type { GuestBrowserBus } from './guest-browser.js';

it('returns a fragment invitation only after relay registration acknowledgement', async () => {
  const calls: { method: string; params: unknown }[] = [];
  let accept!: (ok: boolean) => void;
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { ok: true };
    },
  };
  const bridge = createGuestBridge({
    host,
    access: {
      keys: () => newBridgeKeys(),
      relay: 'relay.example',
      relayState: 'connected',
      guestSupport: 'supported',
      registerGuest: () =>
        new Promise<boolean>((resolve) => {
          accept = resolve;
        }),
      unregisterGuest: async () => true,
      acceptGuest: () => {
        throw new Error('unused');
      },
    },
  });
  const event = {
    requestId: 'request',
    routeId: b64urlEncode(new Uint8Array(16)),
    admissionId: 'admission',
    generation: 1,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
  };
  const pending = bridge.handleEvent('guest.route.register', event);
  expect(calls).toEqual([]);
  accept(true);
  await pending;
  expect(calls[0]?.method).toBe('guest.route.registered');
  const result = calls[0]?.params as { url: string };
  expect(new URL(result.url).origin).toBe(event.webOrigin);
  expect(new URL(result.url).pathname).toBe('/');
  expect(new URL(result.url).search).toBe('');
  expect(new URL(result.url).hash.length).toBeGreaterThan(1);
  bridge.invalidate();
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { afterEach, vi } from 'vitest';
import { createRelay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import {
  connectGuest,
  consumeGuestInvitation,
  type GuestKeyStore,
  type GuestRecord,
} from '../../remote-client/src/guest-client.js';
import { nodePlatform } from '../../remote-client/test/node-platform.js';
import { openRemoteAccess } from './access.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(
  options: { browser?: GuestBrowserBus; active?: boolean; deferRegistrationReply?: boolean; loseFailureReply?: boolean; application?: (message: GuestClientMessage, guestKey: string) => Promise<GuestServerMessage> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'guest-noise-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const relay = createRelay({ store: new Store(null), guest: { mode: 'external', origins: ['https://guest.example'] }, log: () => {} });
  await new Promise<void>((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => relay.close());
  const address = `127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  // Callback is installed before the manager is constructed.
  // eslint-disable-next-line prefer-const
  let manager: ReturnType<typeof createGuestBridge>;
  let issued = '';
  let finishRegistration!: () => void;
  const registrationGate = new Promise<void>((resolve) => {
    finishRegistration = resolve;
  });
  let failureLost = options.loseFailureReply;
  let key: string | undefined;
  let revoked = false;
  let lost = false;
  let checksPaused: Promise<void> | undefined;
  const calls: string[] = [];
  const details: {method:string;params:unknown}[] = [];
  let browserEnabled = true;
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string, params: unknown) => {
      calls.push(method);
      details.push({method,params});
      const p = params as {
        guestKey: string;
        admissionId: string;
        generation: number;
        url: string;
      };
      if (method === 'guest.route.registered') {
        issued = p.url;
        if (options.deferRegistrationReply) {
          await registrationGate;
          throw new HostCallError('timeout');
        }
        return { ok: true };
      }
      if (method === 'guest.route.failed' && failureLost) {
        failureLost = false;
        throw new HostCallError('timeout');
      }
      if (method === 'guest.bridge.status') return { routes: [] };
      if (method === 'guest.browser.grant' && !browserEnabled) return { ok: false, code: 'unavailable' };
      if (method === 'guest.browser.grant') return { ok: true, grant: { admissionId: p.admissionId, generation: p.generation, channelId: (params as {channelId:string}).channelId, grantId: 'grant', expiresAt: Date.now() + 60000 } };
      if (method === 'guest.chat.request' && options.application) {
        expect(p.guestKey).toBe(key);
        expect(params).not.toHaveProperty('ref');
        return options.application((params as { message: GuestClientMessage }).message, p.guestKey);
      }
      if (method === 'guest.admission.bind' || method === 'guest.admission.check') {
        await checksPaused;
        if (revoked || (key && key !== p.guestKey) || (method === 'guest.admission.check' && !key))
          return { ok: false, code: 'unavailable' };
        const firstBinding = !key;
        if (method === 'guest.admission.bind') key = p.guestKey;
        if (lost && method === 'guest.admission.bind') {
          lost = false;
          throw new Error('lost response');
        }
        return {
          ok: true,
          admissionId: p.admissionId,
          generation: p.generation,
          guestKey: p.guestKey,
          firstBinding,
          state: options.active ? 'active' : 'pending',
        };
      }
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
  manager = createGuestBridge({
    host,
    access,
    retryMs: 10,
    browser: options.browser,
    ...(options.application ? {} : { onFrame: async (_route: string, bytes: Uint8Array, send: (bytes: Uint8Array) => Promise<void>) => send(bytes) }),
  });
  cleanup.push(async () => manager.close());
  access.start();
  await vi.waitFor(() => expect(access.guestSupport).toBe('supported'));
  const event = {
    requestId: 'request',
    routeId: b64urlEncode(new Uint8Array(16).fill(7)),
    admissionId: 'admission',
    generation: 1,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
  };
  const issuing = manager.handleEvent('guest.route.register', event);
  await vi.waitFor(() => expect(issued).not.toBe(''));
  if (!options.deferRegistrationReply) await issuing;
  const invitation = consumeGuestInvitation(
    { href: issued, origin: event.webOrigin, replaceUrl() {} },
    event.webOrigin,
    Date.now(),
  );
  const records = new Map<string, GuestRecord>();
  const store: GuestKeyStore = {
    get: async (id) => records.get(id) ?? null,
    put: async (record) => {
      records.set(record.routeId, record);
    },
    remove: async (id) => {
      records.delete(id);
    },
  };
  class GuestSocket extends WebSocket {
    constructor(url: string) {
      super(url.replace('wss:', 'ws:'), { origin: event.webOrigin });
    }
  }
  const platform = nodePlatform({ WebSocket: GuestSocket });
  return {
    manager,
    access,
    invitation,
    store,
    platform,
    records,
    calls,
    details,
    disableBrowser: () => { browserEnabled = false; },
    event,
    issuing,
    finishRegistration,
    revoke: () => {
      revoked = true;
    },
    loseBindReply: () => {
      lost = true;
    },
    pauseChecks: () => {
      let release!: () => void;
      checksPaused = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        checksPaused = undefined;
        release();
      };
    },
  };
}
it('dispatches strict chat over Noise and preserves a client id after reconnect while rejecting a second key', async () => {
  const requests: GuestClientMessage[] = [];
  const accepted = new Map<string, GuestServerMessage>();
  const f = await fixture({ application: async message => {
    requests.push(message);
    if (message.type === 'guest.hello') return { type: 'guest.capabilities', protocol: 1, features: ['chat'] };
    if (message.type === 'guest.enter' || message.type === 'guest.resume') return { type: 'guest.state', admissionId: 'admission', generation: 1, state: 'pending', guestName: 'Synthetic', expiresAt: Date.now() + 60000 };
    if (message.type === 'chat.send') {
      if (!accepted.has(message.clientMsgId)) accepted.set(message.clientMsgId, { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'durable1', seq: 1 });
      return accepted.get(message.clientMsgId)!;
    }
    return { type: 'guest.error', code: 'unavailable' };
  } });
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  const exchange = async (connection: typeof channel, message: GuestClientMessage) => {
    connection.send(new TextEncoder().encode(JSON.stringify(message)));
    return JSON.parse(new TextDecoder().decode(await connection.receive()));
  };
  expect(await exchange(channel, { type: 'guest.hello', protocol: 1 })).toEqual({ type: 'guest.capabilities', protocol: 1, features: ['chat'] });
  expect(await exchange(channel, { type: 'guest.enter' })).toMatchObject({ state: 'pending' });
  const message = { type: 'chat.send' as const, clientMsgId: 'stable1', text: 'Synthetic encrypted chat', attachmentIds: [] };
  channel.sendMessage(message);
  await vi.waitFor(() => expect(accepted.has(message.clientMsgId)).toBe(true));
  const acknowledgement = accepted.get(message.clientMsgId)!;
  // Drop the transport without consuming its acknowledgement.
  channel.close();
  const resumed = await connectGuest(f.platform, f.store, f.records.get(f.event.routeId)!, f.event.webOrigin);
  expect(await exchange(resumed, { type: 'guest.resume', afterSeq: 0 })).toMatchObject({ state: 'pending' });
  expect(await exchange(resumed, message)).toEqual(acknowledgement);
  expect(accepted.size).toBe(1);
  expect(await exchange(resumed, { type: 'attachment.start', attachmentId: 'a1', mime: 'text/plain', size: 1 })).toEqual({ type: 'guest.error', code: 'unavailable' });
  await expect(connectGuest(f.platform, { get: async () => null, put: async () => {}, remove: async () => {} }, f.invitation, f.event.webOrigin)).rejects.toThrow('guest');
  const before = requests.length;
  resumed.send(new TextEncoder().encode(JSON.stringify({ ...message, author: { kind: 'owner', name: 'Forged' } })));
  await expect(resumed.receive()).rejects.toThrow('guest');
  expect(requests).toHaveLength(before);
  resumed.close();
});
it('binds once, transports encrypted markers and resumes only the saved key', async () => {
  const f = await fixture();
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  const marker = new TextEncoder().encode('synthetic-chat-and-frame-marker');
  channel.send(marker);
  expect(await channel.receive()).toEqual(marker);
  channel.close();
  const record = f.records.get(f.event.routeId)!;
  expect(record).not.toHaveProperty('psk');
  const resumed = await connectGuest(f.platform, f.store, record, f.event.webOrigin);
  resumed.send(marker);
  expect(await resumed.receive()).toEqual(marker);
  resumed.close();
  expect(f.access.devices.list()).toEqual([]);
  const other: GuestKeyStore = {
    get: async () => null,
    put: async () => {},
    remove: async () => {},
  };
  await expect(connectGuest(f.platform, other, f.invitation, f.event.webOrigin)).rejects.toThrow(
    'guest',
  );
});
it('denies delivery after revocation while the chat response was pending at Host', async () => {
  let deliver!: (message: GuestServerMessage) => void;
  let requested = false;
  const f = await fixture({ application: () => new Promise<GuestServerMessage>(resolve => { requested = true; deliver = resolve; }) });
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  channel.sendMessage({ type: 'chat.history', afterSeq: 0, limit: 100 });
  await vi.waitFor(() => expect(requested).toBe(true));
  f.revoke();
  deliver({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
  await expect(channel.receiveMessage()).rejects.toThrow('guest');
  channel.close();
});
it('recovers the same persisted key after a lost bind response without reusing PSK', async () => {
  const f = await fixture();
  f.loseBindReply();
  await expect(connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin)).rejects.toThrow(
    'guest',
  );
  const record = f.records.get(f.event.routeId)!;
  const resumed = await connectGuest(f.platform, f.store, record, f.event.webOrigin);
  resumed.close();
  expect(f.calls.filter((method) => method === 'guest.admission.bind')).toHaveLength(2);
});
it('checks revocation on inbound and closes the encrypted channel', async () => {
  const f = await fixture();
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  f.revoke();
  channel.send(new Uint8Array([1, 2, 3]));
  await expect(channel.receive()).rejects.toThrow('guest');
  channel.close();
});

it('does not bind or persist a key on a connection failure before ready, then retries the invitation', async () => {
  const f = await fixture();
  await expect(
    connectGuest(
      {
        ...f.platform,
        openSocket() {
          throw new Error('offline');
        },
      },
      f.store,
      f.invitation,
      f.event.webOrigin,
    ),
  ).rejects.toThrow('guest');
  expect(f.records.size).toBe(0);
  expect(f.calls).not.toContain('guest.admission.bind');
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  channel.close();
});
it('recovers with IK when the saved confirm was lost before Host bind; replay cannot bind', async () => {
  const f = await fixture();
  const captured: Uint8Array[] = [];
  const platform = {
    ...f.platform,
    openSocket(url: string) {
      const socket = f.platform.openSocket(url);
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        if (data instanceof Uint8Array) {
          captured.push(data.slice());
          if (captured.length === 2) {
            socket.close();
            return;
          }
        }
        send(data);
      };
      return socket;
    },
  };
  await expect(connectGuest(platform, f.store, f.invitation, f.event.webOrigin)).rejects.toThrow(
    'guest',
  );
  expect(f.calls).not.toContain('guest.admission.bind');
  const { RelayLink } = await import('../../remote-client/src/relay-client.js');
  const replay = RelayLink.open(f.platform, `wss://${f.invitation.relay}`, {
    v: 1,
    t: 'guest.connect',
    route: f.invitation.routeId,
  });
  await replay.ready;
  replay.send(captured[0]!);
  await replay.receive(1000);
  replay.send(captured[1]!);
  await expect(replay.receive(1000)).rejects.toThrow();
  replay.close();
  expect(f.calls).not.toContain('guest.admission.bind');
  const resumed = await connectGuest(
    f.platform,
    f.store,
    f.records.get(f.event.routeId)!,
    f.event.webOrigin,
  );
  resumed.close();
});
it('rejects a different Noise pin and stale generation without binding', async () => {
  const f = await fixture();
  for (const invitation of [
    { ...f.invitation, bridgeKey: b64urlEncode(newBridgeKeys().hsPub) },
    { ...f.invitation, generation: 2 },
  ]) {
    await expect(connectGuest(f.platform, f.store, invitation, f.event.webOrigin)).rejects.toThrow(
      'guest',
    );
  }
  expect(f.calls).not.toContain('guest.admission.bind');
  expect(f.records.size).toBe(0);
});
it('rejects revocation during the handshake before binding', async () => {
  const f = await fixture();
  const platform = {
    ...f.platform,
    openSocket(url: string) {
      const socket = f.platform.openSocket(url);
      const send = socket.send.bind(socket);
      let binary = 0;
      socket.send = (data) => {
        if (data instanceof Uint8Array && ++binary === 2) f.revoke();
        send(data);
      };
      return socket;
    },
  };
  await expect(connectGuest(platform, f.store, f.invitation, f.event.webOrigin)).rejects.toThrow(
    'guest',
  );
});
it('closes active channels and removes Relay routes when the private Host connection is lost', async () => {
  const f = await fixture();
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  f.manager.invalidate();
  await expect(channel.receive()).rejects.toThrow('guest');
  channel.close();
  await vi.waitFor(() => expect(f.access.relayState).toBe('connected'));
  // Relay has no guest route; an old link cannot re-admit even the previously confirmed key.
  await expect(
    connectGuest(f.platform, f.store, f.records.get(f.event.routeId)!, f.event.webOrigin),
  ).rejects.toThrow('guest');
});

it('closes a guest that floods frames while Host admission checks are delayed', async () => {
  const f = await fixture();
  let closed = false;
  const open = f.platform.openSocket;
  f.platform.openSocket = (address) => {
    const socket = open(address);
    (socket as unknown as WebSocket).once('close', () => {
      closed = true;
    });
    return socket;
  };
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  const release = f.pauseChecks();
  try {
    for (let i = 0; i < 32; i++) channel.send(new Uint8Array([i]));
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
  } finally {
    release();
    channel.close();
  }
});

import { HostCallError } from './host-link.js';
it('retries a timed out initial status while the same private connection stays online', async () => {
  let statuses = 0;
  const route = {
    routeId: b64urlEncode(new Uint8Array(16).fill(8)),
    admissionId: 'bound',
    generation: 1,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
    guestKey: b64urlEncode(newBridgeKeys().hsPub),
  };
  const registerGuest = vi.fn(async () => true);
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string) => {
      if (method === 'guest.bridge.status') {
        if (++statuses === 1) throw new HostCallError('timeout');
        return { routes: [route] };
      }
      return {
        ok: true,
        admissionId: route.admissionId,
        generation: route.generation,
        guestKey: route.guestKey,
        state: 'pending',
        firstBinding: false,
      };
    },
  };
  const manager = createGuestBridge({
    host,
    retryMs: 10,
    access: {
      keys: () => newBridgeKeys(),
      relay: 'relay.example',
      relayState: 'connected',
      guestSupport: 'supported',
      registerGuest,
      unregisterGuest: async () => true,
      acceptGuest: () => {
        throw new Error('unused');
      },
    },
  });
  try {
    await manager.sync().catch(() => {});
    await vi.waitFor(() => expect(registerGuest).toHaveBeenCalledTimes(1), { timeout: 300 });
    expect(statuses).toBe(2);
  } finally {
    manager.close();
  }
});
it('retries one timed out restored route without re-registering the healthy route', async () => {
  const routes = [8, 9].map((n) => ({
    routeId: b64urlEncode(new Uint8Array(16).fill(n)),
    admissionId: `bound-${n}`,
    generation: 1,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
    guestKey: b64urlEncode(newBridgeKeys().hsPub),
  }));
  let failed = false;
  const registerGuest = vi.fn(async () => true);
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string, params: unknown) => {
      if (method === 'guest.bridge.status') return { routes };
      const proof = params as { admissionId: string; generation: number; guestKey: string };
      if (proof.admissionId === 'bound-9' && !failed) {
        failed = true;
        throw new HostCallError('timeout');
      }
      return { ok: true, ...proof, state: 'pending', firstBinding: false };
    },
  };
  const manager = createGuestBridge({
    host,
    retryMs: 10,
    access: {
      keys: () => newBridgeKeys(),
      relay: 'relay.example',
      relayState: 'connected',
      guestSupport: 'supported',
      registerGuest,
      unregisterGuest: async () => true,
      acceptGuest: () => {
        throw new Error('unused');
      },
    },
  });
  try {
    await manager.sync();
    await vi.waitFor(() => expect(registerGuest).toHaveBeenCalledTimes(2), { timeout: 300 });
    expect(registerGuest.mock.calls.map((call) => call[0]?.route)).toEqual(
      routes.map((route) => route.routeId),
    );
  } finally {
    manager.close();
  }
});
it('keeps a successfully bound route when the owner registration acknowledgement is lost', async () => {
  const f = await fixture({ deferRegistrationReply: true });
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  f.finishRegistration();
  await f.issuing;
  channel.send(new Uint8Array([7]));
  expect(await channel.receive()).toEqual(new Uint8Array([7]));
  channel.close();
  const resumed = await connectGuest(
    f.platform,
    f.store,
    f.records.get(f.event.routeId)!,
    f.event.webOrigin,
  );
  resumed.close();
  expect(f.calls).not.toContain('guest.route.failed');
});
it('retries a lost route.failed reply without resetting the private connection', async () => {
  const f = await fixture({ deferRegistrationReply: true, loseFailureReply: true });
  f.finishRegistration();
  await f.issuing;
  await vi.waitFor(
    () => expect(f.calls.filter((method) => method === 'guest.route.failed')).toHaveLength(2),
    { timeout: 300 },
  );
});

it('ignores a stale generation removal event without unregistering the current route', async () => {
  const unregisterGuest = vi.fn(async () => true);
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async () => ({ ok: true }),
  };
  const manager = createGuestBridge({
    host,
    access: {
      keys: () => newBridgeKeys(),
      relay: 'relay.example',
      relayState: 'connected',
      guestSupport: 'supported',
      registerGuest: async () => true,
      unregisterGuest,
      acceptGuest: () => {
        throw new Error('unused');
      },
    },
  });
  const route = {
    requestId: 'request',
    routeId: b64urlEncode(new Uint8Array(16)),
    admissionId: 'admission',
    generation: 2,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
  };
  try {
    await manager.handleEvent('guest.route.register', route);
    await manager.handleEvent('guest.route.remove', {
      requestId: 'stale',
      routeId: route.routeId,
      admissionId: route.admissionId,
      generation: 1,
    });
    expect(unregisterGuest).not.toHaveBeenCalled();
  } finally {
    manager.close();
  }
});
it('waits for an in-flight Relay registration before removing a lost-epoch route', async () => {
  let acknowledge!: (ok: boolean) => void;
  const unregisterGuest = vi.fn(async () => true);
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async () => ({ ok: true }),
  };
  const manager = createGuestBridge({
    host,
    access: {
      keys: () => newBridgeKeys(),
      relay: 'relay.example',
      relayState: 'connected',
      guestSupport: 'supported',
      registerGuest: () =>
        new Promise<boolean>((resolve) => {
          acknowledge = resolve;
        }),
      unregisterGuest,
      acceptGuest: () => {
        throw new Error('unused');
      },
    },
  });
  const route = {
    requestId: 'request',
    routeId: b64urlEncode(new Uint8Array(16)),
    admissionId: 'admission',
    generation: 1,
    expiresAt: Date.now() + 60000,
    webOrigin: 'https://guest.example',
  };
  const issued = manager.handleEvent('guest.route.register', route);
  manager.invalidate();
  expect(unregisterGuest).not.toHaveBeenCalled();
  acknowledge(true);
  await issued;
  await vi.waitFor(() => expect(unregisterGuest).toHaveBeenCalledWith(route.routeId));
  manager.close();
});


it('attaches browser only after active hello and reports channel presence', async () => {
  const attach = vi.fn(() => ({ command: vi.fn(), close: vi.fn() }));
  const f = await fixture({ active: true, browser: { available: () => true, attach }, application: async () => ({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments'] }) });
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
  cleanup.push(async () => channel.close());
  channel.sendMessage({ type: 'guest.hello', protocol: 1 });
  expect(await channel.receiveMessage()).toEqual({ type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments', 'browser'] });
  expect(attach).toHaveBeenCalledOnce();
  expect(f.calls).toContain('guest.peer.state');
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
  const channel = await connectGuest(f.platform, f.store, f.invitation, f.event.webOrigin);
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
it('keeps pending chat available without a browser grant', async () => {
  const f = await browserFixture(false);
  expect(f.capabilities).toMatchObject({ features: ['chat', 'attachments'] });
  expect(f.attach).not.toHaveBeenCalled();
  expect(f.calls).not.toContain('guest.browser.grant');
  f.channel.sendMessage({ type: 'chat.send', clientMsgId: 'chat', text: 'Synthetic', attachmentIds: [] });
  expect(await f.channel.receiveMessage()).toMatchObject({ type: 'chat.ack' });
});
it('sends authenticated revoked and drops queued frames when Host removes the route', async () => {
  const f = await browserFixture();
  const release = f.pauseChecks();
  f.sinks[0]!.frame(descriptor, jpeg);
  f.sinks[0]!.frame({ ...descriptor, seq: 2 }, jpeg);
  f.revoke();
  const removal = f.manager.handleEvent('guest.route.remove', { requestId: f.event.requestId, admissionId: f.event.admissionId, generation: f.event.generation, routeId: f.event.routeId });
  release();
  await removal;
  expect(await f.channel.receiveMessage()).toEqual({ type: 'guest.error', code: 'revoked' });
  await expect(f.channel.receive()).rejects.toThrow('guest');
  expect(f.close).toHaveBeenCalledOnce();
});
it('reports fresh presence on reconnect and does not replay browser commands or frames', async () => {
  const f = await browserFixture();
  f.channel.sendMessage({ type: 'browser.open', url: 'https://site.example/' });
  await vi.waitFor(() => expect(f.command).toHaveBeenCalledOnce());
  f.channel.close();
  const next = await connectGuest(f.platform, f.store, f.records.get(f.event.routeId)!, f.event.webOrigin);
  cleanup.push(async () => next.close());
  next.sendMessage({ type: 'guest.hello', protocol: 1 });
  expect(await next.receiveMessage()).toMatchObject({ features: ['chat', 'attachments', 'browser'] });
  expect(f.attach).toHaveBeenCalledTimes(2);
  const connected = f.details.filter(call => call.method === 'guest.peer.state' && (call.params as {connected:boolean}).connected);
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
  const checks = () => f.calls.filter(method => method === 'guest.admission.check').length;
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
  const pending = connectGuest(platform, f.store, f.invitation, f.event.webOrigin);
  const rejected = expect(pending).rejects.toThrow('guest');
  await vi.waitFor(() => expect(f.calls).toContain('guest.admission.bind'));
  socket.close(1000);
  await rejected;
  await vi.waitFor(() => expect(bridgeSocket.readyState).toBe(WebSocket.CLOSED));
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.details.filter(call => call.method === 'guest.peer.state' && (call.params as {connected:boolean}).connected)).toEqual([]);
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
