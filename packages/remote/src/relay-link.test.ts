// Critic M1 on A7: the bridge's control socket checks the relay is alive, and a silent relay is cut and redialled.
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BridgeLog } from './log.js';
import { createRelayLink, type RelayLink, type RelayState } from './relay-link.js';
import { guestRoute as ownRoute } from './session-link.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until<T>(probe: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

/** A relay stub: answers `hello` with `ok`, and answers pings only while `answering`. */
async function stubRelay(supported = false) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: false });
  if (supported) server.on('headers', headers => headers.push('X-Parley-Guest-Protocol: 2'));
  await new Promise<void>((r) => server.once('listening', () => r()));
  const stub = {
    server,
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    frames: [] as Record<string, unknown>[],
    hellos: 0,
    pings: 0,
    answering: true,
    sockets: [] as WebSocket[],
  };
  server.on('connection', (ws) => {
    stub.sockets.push(ws);
    ws.on('ping', (data) => {
      stub.pings += 1;
      if (stub.answering) ws.pong(data);
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>;
      stub.frames.push(frame);
      if (frame.t === 'hello') {
        stub.hellos += 1;
        ws.send(JSON.stringify({ v: 1, t: 'ok' }));
      }
    });
  });
  return stub;
}

let link: RelayLink | null = null;
let relay: Awaited<ReturnType<typeof stubRelay>> | null = null;

afterEach(async () => {
  await link?.stop();
  link = null;
  for (const ws of relay?.sockets ?? []) ws.terminate();
  await new Promise<void>((r) => (relay ? relay.server.close(() => r()) : r()));
  relay = null;
});

describe('relay link liveness', () => {
  it('pings the relay; no pong within the timeout → cut, back to connecting, reconnected', async () => {
    relay = await stubRelay();
    const states: RelayState[] = [];
    const warnings: string[] = [];
    link = createRelayLink({
      relayUrl: relay.url,
      route: () => ({ routeId: 'A'.repeat(22), routeSecret: 'B'.repeat(43) }),
      devices: () => [],
      onIncoming: () => {},
      onState: (s) => states.push(s),
      log: {
        info() {},
        warn: (e: string) => warnings.push(e),
        error() {},
        addSecret() {},
      } as BridgeLog,
      backoff: { initialMs: 20, maxMs: 50 },
      pingIntervalMs: 40,
      pongTimeoutMs: 200,
    });
    link.start();
    await until(() => link!.state === 'connected');

    // A live relay keeps the link up well past the pong timeout.
    await sleep(400);
    expect(relay.pings).toBeGreaterThan(3);
    expect(relay.hellos).toBe(1);
    expect(link.state).toBe('connected');

    // The relay goes silent, as after a Mac sleep: the bridge notices on its own and dials again.
    relay.answering = false;
    await until(() => warnings.includes('relay.pong-timeout'), 2000);
    relay.answering = true;
    await until(() => relay!.hellos === 2 && link!.state === 'connected', 2000);
    expect(states).toEqual(['connecting', 'connected', 'connecting', 'connected']);
  });
});

const quietLog: BridgeLog = { info() {}, warn() {}, error() {}, addSecret() {} } as BridgeLog;

function makeLink(url: string): RelayLink {
  return createRelayLink({ relayUrl: url,
    route: () => ({ routeId: 'A'.repeat(22), routeSecret: 'B'.repeat(43) }),
    devices: () => [], onIncoming() {}, log: quietLog, helloTimeoutMs: 150,
    backoff: { initialMs: 20, maxMs: 50 } });
}

it('keeps the phone connected to an old relay and exposes unsupported before issuing a route', async () => {
  relay = await stubRelay();
  link = makeLink(relay.url);
  link.start();
  await until(() => link!.state === 'connected');
  expect(link.guestSupport).toBe('unsupported');
  expect(await link.registerGuest({ route: 'A'.repeat(22), salt: 'A'.repeat(22), expiresAt: Date.now() + 1000, webOrigin: 'https://guest.example.test' })).toBe(false);
  expect(link.state).toBe('connected');
});

const guestRoute = () => ({ route: 'A'.repeat(22), salt: 'A'.repeat(22), expiresAt: Date.now() + 60_000, webOrigin: 'https://guest.example.test' });

it('requires a matching ACK, routes guest incoming separately and cancels stale ACKs on unregister', async () => {
  relay = await stubRelay(true);
  const guests: unknown[] = [], phones: unknown[] = [];
  link = createRelayLink({ relayUrl: relay.url,
    route: () => ({ routeId: 'A'.repeat(22), routeSecret: 'B'.repeat(43) }),
    devices: () => [], onIncoming: value => phones.push(value), onGuestIncoming: value => guests.push(value),
    log: quietLog, helloTimeoutMs: 1000 });
  link.start();
  await until(() => link!.state === 'connected');
  expect(link.guestSupport).toBe('supported');
  let settled = false;
  const pending = link.registerGuest(guestRoute()).then(value => { settled = true; return value; });
  const frame = await until(() => relay!.frames.find(f => f.t === 'guest.register'));
  const socket = relay.sockets[0]!;
  socket.send(JSON.stringify({ v: 1, t: 'guest.registered', requestId: 'wrong', route: frame.route }));
  await sleep(20);
  expect(settled).toBe(false);
  socket.send(JSON.stringify({ v: 1, t: 'guest.registered', requestId: frame.requestId, route: frame.route }));
  expect(await pending).toBe(true);
  socket.send(JSON.stringify({ v: 1, t: 'incoming', kind: 'guest', stream: 's1', route: frame.route }));
  await until(() => guests.length === 1);
  expect(phones).toEqual([]);
  const removing = link.unregisterGuest(String(frame.route));
  const remove = await until(() => relay!.frames.find(f => f.t === 'guest.unregister'));
  socket.send(JSON.stringify({ v: 1, t: 'incoming', kind: 'guest', stream: 's2', route: frame.route }));
  socket.send(JSON.stringify({ v: 1, t: 'guest.unregistered', requestId: remove.requestId, route: frame.route }));
  expect(await removing).toBe(true);
  const registering = link.registerGuest(guestRoute());
  await until(() => relay!.frames.filter(f => f.t === 'guest.register').length === 2);
  const old = relay.frames.filter(f => f.t === 'guest.register')[1]!;
  const cancelled = link.unregisterGuest(String(frame.route));
  expect(await registering).toBe(false);
  await until(() => relay!.frames.filter(f => f.t === 'guest.unregister').length === 2);
  socket.send(JSON.stringify({ v: 1, t: 'guest.registered', requestId: old.requestId, route: frame.route }));
  const final = relay.frames.filter(f => f.t === 'guest.unregister')[1]!;
  socket.send(JSON.stringify({ v: 1, t: 'guest.unregistered', requestId: final.requestId, route: frame.route }));
  expect(await cancelled).toBe(true);
  socket.send(JSON.stringify({ v: 1, t: 'incoming', kind: 'guest', stream: 's3', route: frame.route }));
  await sleep(20);
  expect(guests).toHaveLength(1);
});

it.each(['disconnect', 'reconnect', 'stop', 'timeout'] as const)('fails outstanding guest operations on %s without replaying registrations', async mode => {
  relay = await stubRelay(true);
  link = makeLink(relay.url);
  link.start();
  await until(() => link!.state === 'connected');
  const pending = link.registerGuest(guestRoute());
  await until(() => relay!.frames.some(f => f.t === 'guest.register'));
  if (mode === 'disconnect') relay.sockets[0]!.terminate();
  else if (mode === 'reconnect') link.reconnect();
  else if (mode === 'stop') await link.stop();
  expect(await pending).toBe(false);
  if (mode !== 'stop') await until(() => relay!.hellos === 2 && link!.state === 'connected');
  expect(relay.frames.filter(f => f.t === 'guest.register')).toHaveLength(1);
});

it('reports registration rejection without disconnecting phone control', async () => {
  relay = await stubRelay(true);
  link = makeLink(relay.url);
  link.start();
  await until(() => link!.state === 'connected');
  const pending = link.registerGuest(guestRoute());
  const frame = await until(() => relay!.frames.find(f => f.t === 'guest.register'));
  relay.sockets[0]!.send(JSON.stringify({ v: 1, t: 'guest.registration_error', requestId: frame.requestId, route: frame.route, code: 'capacity' }));
  expect(await pending).toBe(false);
  expect(link.state).toBe('connected');
});

it('integrates accepted guest routes and streams with the real Relay and G03 schema', async () => {
  const { createRelay } = await import('../../relay/src/server.js');
  const { Store } = await import('../../relay/src/store.js');
  const actual = createRelay({ store: new Store(null), guest: { mode: 'external', origins: ['https://guest.example.test'] }, log() {} });
  await new Promise<void>(resolve => actual.server.listen(0, '127.0.0.1', resolve));
  const base = `ws://127.0.0.1:${(actual.server.address() as AddressInfo).port}`;
  let accepted: WebSocket | undefined;
  const { WebSocket: Socket } = await import('ws');
  const browser = new Socket(`${base}/v1/guest`, { origin: 'https://guest.example.test' });
  browser.on('error', () => {});
  const incoming: unknown[] = [];
  link = createRelayLink({ relayUrl: base,
    route: () => ({ routeId: Buffer.alloc(16, 2).toString('base64url'), routeSecret: Buffer.alloc(32, 1).toString('base64url') }),
    devices: () => [], onIncoming() { throw new Error('guest leaked into phone dispatch'); },
    onGuestIncoming(value) { incoming.push(value); accepted = link!.accept(value.stream); }, log: quietLog });
  try {
    link.start();
    await until(() => link!.state === 'connected');
    expect(link.guestSupport).toBe('supported');
    const salt = Buffer.alloc(16, 3).toString('base64url');
    const route = { ...guestRoute(), salt, route: ownRoute(Buffer.alloc(16, 2).toString('base64url'), salt) };
    expect(await link.registerGuest(route)).toBe(true);
    if (browser.readyState !== Socket.OPEN) await new Promise<void>(resolve => browser.once('open', resolve));
    const ready = new Promise(resolve => browser.once('message', data => resolve(JSON.parse(String(data)))));
    browser.send(JSON.stringify({ v: 1, t: 'guest.connect', route: route.route }));
    expect(await ready).toMatchObject({ t: 'ready' });
    expect(incoming).toHaveLength(1);
    const closed = new Promise<void>(resolve => browser.once('close', () => resolve()));
    expect(await link.unregisterGuest(route.route)).toBe(true);
    await closed;
  } finally {
    browser.terminate();
    accepted?.terminate();
    await link.stop();
    await actual.close();
  }
});

it('does not accept a registration ACK that arrives after its issuance has expired', async () => {
  relay = await stubRelay(true);
  link = makeLink(relay.url);
  link.start();
  await until(() => link!.state === 'connected');
  const pending = link.registerGuest({ ...guestRoute(), expiresAt: Date.now() + 30 });
  const frame = await until(() => relay!.frames.find(f => f.t === 'guest.register'));
  await sleep(40);
  relay.sockets[0]!.send(JSON.stringify({ v: 1, t: 'guest.registered', requestId: frame.requestId, route: frame.route }));
  expect(await pending).toBe(false);
});
