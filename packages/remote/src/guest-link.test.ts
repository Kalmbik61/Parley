import { expect, it } from 'vitest';
import { b64urlEncode } from '@parley/protocol/remote';
import type { GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { newBridgeKeys } from './keys.js';
import { createGuestBridge } from './guest-link.js';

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
import { createRelay } from '@parley/relay/dist/server.js';
import { Store } from '@parley/relay/dist/store.js';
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
  options: { deferRegistrationReply?: boolean; loseFailureReply?: boolean; application?: (message: GuestClientMessage, guestKey: string) => Promise<GuestServerMessage> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'guest-noise-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const relay = createRelay({ store: new Store(null), log: () => {} });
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
  const host = {
    status: 'online' as const,
    subscribe: () => () => {},
    call: async (method: string, params: unknown) => {
      calls.push(method);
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
          state: 'pending',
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
