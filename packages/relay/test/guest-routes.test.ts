import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64urlEncode, guestRouteSeed } from '@parley/protocol/remote';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_GUEST_STREAMS_PER_ROUTE } from '../src/routes.js';
import { createLogger } from '../src/log.js';
import { createRelay, type Relay, type RelayOptions } from '../src/server.js';
import { Store } from '../src/store.js';

const id = (n: number): string => b64urlEncode(randomBytes(n));
const sha = (b64: string): string => b64urlEncode(createHash('sha256').update(Buffer.from(b64, 'base64url')).digest());
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Клиент с очередью сообщений. */
class Client {
  readonly ws: WebSocket;
  private queue: { data: Buffer; binary: boolean }[] = [];
  private waiters: ((m: { data: Buffer; binary: boolean }) => void)[] = [];
  closed: Promise<number>;
  constructor(url: string, opts?: ConstructorParameters<typeof WebSocket>[2]) {
    this.ws = new WebSocket(url, opts);
    this.ws.on('message', (data, binary) => {
      const m = { data: data as Buffer, binary };
      const w = this.waiters.shift();
      if (w) w(m);
      else this.queue.push(m);
    });
    this.ws.on('error', () => {});
    this.closed = new Promise((r) => this.ws.on('close', (c) => r(c)));
  }
  opened(): Promise<this> {
    return new Promise((res, rej) => {
      this.ws.once('open', () => res(this));
      this.ws.once('error', rej);
    });
  }
  next(timeout = 2000): Promise<{ data: Buffer; binary: boolean }> {
    const q = this.queue.shift();
    if (q) return Promise.resolve(q);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting for a message')), timeout);
      this.waiters.push((m) => {
        clearTimeout(t);
        res(m);
      });
    });
  }
  async json(): Promise<Record<string, unknown>> {
    return JSON.parse((await this.next()).data.toString('utf8'));
  }
  send(v: unknown): void {
    this.ws.send(typeof v === 'string' ? v : JSON.stringify(v));
  }
}

interface Env {
  relay: Relay;
  base: string;
  logs: string[];
  dir: string;
  store: Store;
}

let dir: string;
let relays: Relay[] = [];
let clients: Client[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
});
afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  for (const r of relays) await r.close();
  relays = [];
  rmSync(dir, { recursive: true, force: true });
});

async function start(extra: Partial<RelayOptions> = {}, file: string | null = join(dir, 'relay.json')): Promise<Env> {
  const logs: string[] = [];
  const store = extra.store ?? new Store(file);
  const relay = createRelay({ store, log: createLogger((l) => logs.push(l)), guest: { mode: 'external', origins: [origin, `${origin}:8443`] }, ...extra });
  await new Promise<void>((r) => relay.server.listen(0, '127.0.0.1', r));
  relays.push(relay);
  const port = (relay.server.address() as AddressInfo).port;
  return { relay, base: `ws://127.0.0.1:${port}`, logs, dir, store };
}

async function connectTo(base: string, path: string, opts?: ConstructorParameters<typeof WebSocket>[2]): Promise<Client> {
  const c = new Client(`${base}${path}`, opts);
  clients.push(c);
  return c.opened();
}

interface Bridge {
  host: Client;
  route: string;
  secret: string;
}

async function bridge(env: Env, route = id(16), secret = id(32)): Promise<Bridge> {
  const host = await connectTo(env.base, '/v1/host', { headers: { 'X-Parley-Guest-Protocol': '2' } });
  host.send({ v: 1, t: 'hello', route, secret });
  expect(await host.json()).toEqual({ v: 1, t: 'ok' });
  return { host, route, secret };
}

async function setDevices(env: Env, b: Bridge, list: { device: string; token: string }[]): Promise<void> {
  b.host.send({ v: 1, t: 'devices', list: list.map((d) => ({ device: d.device, tokenHash: sha(d.token) })) });
  for (let i = 0; i < 100 && env.store.devicesOf(b.route).length !== list.length; i++) await sleep(5);
  expect(env.store.devicesOf(b.route)).toHaveLength(list.length);
}


const origin = 'https://guest.example.test';
let requestNumber = 0;
const guestRoute = (hostRoute: string, salt: string): string =>
  b64urlEncode(createHash('sha256').update(guestRouteSeed(hostRoute, salt)).digest().subarray(0, 16));
async function register(b: Bridge, salt = id(16), expiresAt = Date.now() + 60_000, webOrigin = origin, route = guestRoute(b.route, salt)) {
  const requestId = `request-${++requestNumber}`;
  b.host.send({ v: 1, t: 'guest.register', requestId, route, salt, expiresAt, webOrigin });
  return { route, reply: await b.host.json() };
}
async function guest(env: Env, route: string, from: string | undefined = origin) {
  const c = await connectTo(env.base, '/v1/guest', from === undefined ? {} : { origin: from });
  c.send({ v: 1, t: 'guest.connect', route });
  return c;
}
async function accept(env: Env, b: Bridge, stream: unknown) {
  const c = await connectTo(env.base, '/v1/accept');
  c.send({ v: 1, t: 'accept', route: b.route, secret: b.secret, stream });
  return c;
}

describe('guest routes', () => {
  it('acknowledges a temporary route without disconnecting the phone control socket', async () => {
    const env = await start();
    const b = await bridge(env);
    const salt = id(16);
    const route = guestRoute(b.route, salt);
    b.host.send({ v: 1, t: 'guest.register', requestId: 'request-1', route, salt, expiresAt: Date.now() + 60_000, webOrigin: 'https://guest.example.test' });
    expect(await b.host.json()).toMatchObject({ v: 1, t: 'guest.registered', requestId: 'request-1', route });
    expect(b.host.ws.readyState).toBe(WebSocket.OPEN);
  });
});

it('keeps two invitations and a paired phone independent, including binary forwarding and private logs', async () => {
  const env = await start();
  const b = await bridge(env);
  const first = await register(b);
  const second = await register(b);
  const device = id(16), token = id(32);
  await setDevices(env, b, [{ device, token }]);
  const one = await guest(env, first.route);
  const incomingOne = await b.host.json();
  expect(incomingOne).toMatchObject({ kind: 'guest', route: first.route });
  const pipe = await accept(env, b, incomingOne.stream);
  expect(await one.json()).toMatchObject({ t: 'ready' });
  const two = await guest(env, second.route);
  expect(await b.host.json()).toMatchObject({ kind: 'guest', route: second.route });
  const phone = await connectTo(env.base, '/v1/connect');
  phone.send({ v: 1, t: 'connect', route: b.route, device, token });
  const phoneIncoming = await b.host.json();
  expect(phoneIncoming).toMatchObject({ kind: 'connect', device });
  await accept(env, b, phoneIncoming.stream);
  expect(await phone.json()).toMatchObject({ t: 'ready' });
  const marker = Buffer.from('synthetic-encrypted-data');
  pipe.ws.send(marker);
  expect((await one.next()).data).toEqual(marker);
  one.ws.send(marker);
  expect((await pipe.next()).data).toEqual(marker);
  const logged = env.logs.join('');
  for (const value of [origin, first.route, second.route, token, b.secret, marker.toString()]) expect(logged).not.toContain(value);
  expect(two.ws.readyState).toBe(WebSocket.OPEN);
});

it.each([null, 'null', 'https://guest.example.test.evil.test', 'http://guest.example.test', 'https://guest.example.test:444', 'https://guest.example.test/'])('rejects the full mismatched Origin %s', async from => {
  const env = await start();
  const b = await bridge(env);
  const { route } = await register(b);
  const c = await connectTo(env.base, '/v1/guest', from === null ? {} : { origin: from });
  c.send({ v: 1, t: 'guest.connect', route });
  expect(await c.json()).toMatchObject({ code: 'bad_request' });
  await c.closed;
});

it('rejects guest entry on the phone path and phone entry on the guest path', async () => {
  const env = await start();
  const b = await bridge(env);
  const { route } = await register(b);
  const c = await connectTo(env.base, '/v1/connect', { origin });
  c.send({ v: 1, t: 'guest.connect', route });
  expect(await c.json()).toMatchObject({ code: 'bad_request' });
  const d = await connectTo(env.base, '/v1/guest', { origin });
  d.send({ v: 1, t: 'pair', lookup: route });
  expect(await d.json()).toMatchObject({ code: 'bad_request' });
  const e = await connectTo(env.base, '/v1/connect');
  e.send({ v: 1, t: 'connect', route, device: id(16), token: id(32) });
  expect(await e.json()).toMatchObject({ code: 'unknown_route' });
});

it('rejects malformed, expired, duplicate and foreign route changes without cutting control', async () => {
  const env = await start();
  const b = await bridge(env);
  const other = await bridge(env);
  const salt = id(16);
  const { route } = await register(b, salt);
  expect((await register(b, salt)).reply).toMatchObject({ t: 'guest.registration_error', code: 'conflict' });
  other.host.send({ v: 1, t: 'guest.unregister', requestId: 'remove', route });
  expect(await other.host.json()).toMatchObject({ t: 'guest.registration_error', code: 'conflict' });
  expect((await register(b, id(16), Date.now() - 1)).reply).toMatchObject({ code: 'expired' });
  for (const webOrigin of ['*', 'https://*.example.test', 'https://guest.example.test/path', 'http://guest.example.test']) {
    expect((await register(b, id(16), Date.now() + 60_000, webOrigin)).reply).toMatchObject({ t: 'guest.registration_error' });
  }
  const c = await guest(env, route);
  expect(await b.host.json()).toMatchObject({ kind: 'guest', route });
  expect(c.ws.readyState).toBe(WebSocket.OPEN);
});

it.each(['unregister', 'expire', 'replace', 'disconnect'] as const)('closes waiting and active guest streams on %s', async mode => {
  const env = await start();
  const b = await bridge(env);
  const { route } = await register(b, id(16), Date.now() + (mode === 'expire' ? 250 : 60_000));
  const active = await guest(env, route);
  const incoming = await b.host.json();
  const bridgePipe = await accept(env, b, incoming.stream);
  expect(await active.json()).toMatchObject({ t: 'ready' });
  const waiting = await guest(env, route);
  const pending = await b.host.json();
  if (mode === 'unregister') {
    b.host.send({ v: 1, t: 'guest.unregister', requestId: 'remove', route });
    expect(await b.host.json()).toMatchObject({ t: 'guest.unregistered' });
  } else if (mode === 'replace') await bridge(env, b.route, b.secret);
  else if (mode === 'disconnect') b.host.ws.terminate();
  await Promise.all([active.closed, waiting.closed, bridgePipe.closed]);
  const late = await accept(env, b, pending.stream);
  expect(await late.json()).toMatchObject({ t: 'error' });
  const stale = await guest(env, route);
  expect(await stale.json()).toMatchObject({ code: 'unknown_route' });
});

it('retains old hello/ok and rejects unnegotiated guest registration without cutting the phone', async () => {
  const env = await start();
  const host = await connectTo(env.base, '/v1/host');
  const b = { host, route: id(16), secret: id(32) };
  host.send({ v: 1, t: 'hello', route: b.route, secret: b.secret });
  expect(await host.json()).toEqual({ v: 1, t: 'ok' });
  expect((await register(b)).reply).toMatchObject({ code: 'unsupported_version' });
  expect(host.ws.readyState).toBe(WebSocket.OPEN);
});

it('bounds guest streams separately and leaves the phone stream budget available', async () => {
  const env = await start({ maxConnectionsPerIp: 128 });
  const b = await bridge(env);
  const { route } = await register(b);
  for (let i = 0; i < MAX_GUEST_STREAMS_PER_ROUTE; i++) {
    await guest(env, route);
    expect(await b.host.json()).toMatchObject({ kind: 'guest' });
  }
  const rejected = await guest(env, route);
  expect(await rejected.json()).toMatchObject({ code: 'rate_limited' });
  expect(env.relay.registry.streams(b.route)).toBe(0);
  b.host.send({ v: 1, t: 'offer', lookup: id(16), exp: Date.now() + 60_000 });
  const device = id(16), token = id(32);
  await setDevices(env, b, [{ device, token }]);
  const phone = await connectTo(env.base, '/v1/connect');
  phone.send({ v: 1, t: 'connect', route: b.route, device, token });
  expect(await b.host.json()).toMatchObject({ kind: 'connect' });
});

it('counts every guest stream once across pending to active and reclaims closed slots', async () => {
  const env = await start({ maxConnectionsPerIp: 128 });
  const b = await bridge(env);
  const { route } = await register(b);
  const streams: Client[] = [];
  for (let i = 0; i < MAX_GUEST_STREAMS_PER_ROUTE; i++) {
    const c = await guest(env, route);
    const incoming = await b.host.json();
    await accept(env, b, incoming.stream);
    expect(await c.json()).toMatchObject({ t: 'ready' });
    streams.push(c);
  }
  const over = await guest(env, route);
  expect(await over.json()).toMatchObject({ code: 'rate_limited' });
  streams[0]!.ws.terminate();
  await streams[0]!.closed;
  await sleep(20);
  const replacement = await guest(env, route);
  expect(await b.host.json()).toMatchObject({ kind: 'guest' });
  expect(replacement.ws.readyState).toBe(WebSocket.OPEN);
});

it('accepts an exact HTTPS Origin with a port and rejects a different port', async () => {
  const env = await start();
  const b = await bridge(env);
  const { route, reply } = await register(b, id(16), Date.now() + 60_000, `${origin}:8443`);
  expect(reply).toMatchObject({ t: 'guest.registered' });
  const wrong = await guest(env, route);
  expect(await wrong.json()).toMatchObject({ code: 'bad_request' });
  await guest(env, route, `${origin}:8443`);
  expect(await b.host.json()).toMatchObject({ kind: 'guest' });
});

it('applies a guest Upgrade budget before first frame without consuming phone capacity', async () => {
  const env = await start({ maxConnections: 12, maxConnectionsPerIp: 12 });
  const b = await bridge(env);
  for (let i = 0; i < 3; i++) await connectTo(env.base, '/v1/guest', { origin });
  const rejected = new Client(`${env.base}/v1/guest`, { origin });
  clients.push(rejected);
  const status = await new Promise<number>(resolve => rejected.ws.once('unexpected-response', (_req, res) => {
    resolve(res.statusCode!);
    res.resume();
    rejected.ws.terminate();
  }));
  expect(status).toBe(429);
  const phone = await connectTo(env.base, '/v1/connect');
  expect(phone.ws.readyState).toBe(WebSocket.OPEN);
  expect(b.host.ws.readyState).toBe(WebSocket.OPEN);
});

it('times out first frames and pending guest accepts and rejects early data', async () => {
  const env = await start({ timing: { firstFrameMs: 60, acceptWaitMs: 60 } });
  const b = await bridge(env);
  const { route } = await register(b);
  const empty = await connectTo(env.base, '/v1/guest', { origin });
  expect(await empty.json()).toMatchObject({ code: 'bad_request' });
  const pending = await guest(env, route);
  await b.host.json();
  expect(await pending.json()).toMatchObject({ code: 'host_offline' });
  const early = await guest(env, route);
  await b.host.json();
  early.ws.send(Buffer.from('synthetic'));
  expect(await early.closed).toBe(1008);
});

it('bounds temporary registrations per host without evicting existing routes or phone state', async () => {
  const env = await start();
  const b = await bridge(env);
  let first = '';
  for (let i = 0; i < 16; i++) {
    const registered = await register(b);
    if (i === 0) first = registered.route;
    expect(registered.reply).toMatchObject({ t: 'guest.registered' });
  }
  expect((await register(b)).reply).toMatchObject({ t: 'guest.registration_error', code: 'capacity' });
  expect(b.host.ws.readyState).toBe(WebSocket.OPEN);
  await guest(env, first);
  expect(await b.host.json()).toMatchObject({ kind: 'guest', route: first });
});

it('keeps guest Upgrade rate limiting separate from the paired phone', async () => {
  const env = await start();
  const b = await bridge(env);
  for (let i = 0; i < 30; i++) {
    const c = await guest(env, id(16));
    expect(await c.json()).toMatchObject({ code: 'unknown_route' });
    await c.closed;
  }
  const rejected = new Client(`${env.base}/v1/guest`, { origin });
  clients.push(rejected);
  const status = await new Promise<number>(resolve => rejected.ws.once('unexpected-response', (_req, res) => {
    resolve(res.statusCode!);
    res.resume();
    rejected.ws.terminate();
  }));
  expect(status).toBe(429);
  const device = id(16), token = id(32);
  await setDevices(env, b, [{ device, token }]);
  const phone = await connectTo(env.base, '/v1/connect');
  phone.send({ v: 1, t: 'connect', route: b.route, device, token });
  expect(await b.host.json()).toMatchObject({ kind: 'connect' });
});


it('disables negotiation, registration and guest Upgrade by default while retaining phone control', async () => {
  const env = await start({ guest: undefined });
  const host = new Client(`${env.base}/v1/host`, { headers: { 'X-Parley-Guest-Protocol': '2' } });
  clients.push(host);
  const headers = new Promise<http.IncomingHttpHeaders>(resolve => host.ws.once('upgrade', res => resolve(res.headers)));
  await host.opened();
  expect((await headers)['x-parley-guest-protocol']).toBeUndefined();
  const b = { host, route: id(16), secret: id(32) };
  host.send({ v: 1, t: 'hello', route: b.route, secret: b.secret });
  expect(await host.json()).toEqual({ v: 1, t: 'ok' });
  expect((await register(b)).reply).toMatchObject({ code: 'unsupported_version' });
  const rejected = new Client(`${env.base}/v1/guest`, { origin });
  clients.push(rejected);
  await expect(rejected.opened()).rejects.toThrow(/404/);
  const device = id(16), token = id(32);
  await setDevices(env, b, [{ device, token }]);
  const phone = await connectTo(env.base, '/v1/connect');
  phone.send({ v: 1, t: 'connect', route: b.route, device, token });
  expect(await host.json()).toMatchObject({ kind: 'connect' });
});

it('rejects an untrusted registration without exposing configuration or disrupting the phone', async () => {
  const env = await start();
  const b = await bridge(env);
  const registration = await register(b, id(16), Date.now() + 60_000, 'https://other.example.test');
  expect(registration.reply).toEqual({ v: 1, t: 'guest.registration_error', requestId: `request-${requestNumber}`, route: registration.route, code: 'origin_not_allowed' });
  expect(env.relay.registry.guest(registration.route, Date.now())).toBeUndefined();
  expect(b.host.ws.readyState).toBe(WebSocket.OPEN);
  expect(JSON.stringify(env.logs)).not.toContain(origin);
});

it('rejects unknown guest protocol versions without closing phone control', async () => {
  const env = await start();
  const host = new Client(`${env.base}/v1/host`, { headers: { 'X-Parley-Guest-Protocol': '1' } });
  clients.push(host);
  const headers = new Promise<http.IncomingHttpHeaders>(resolve => host.ws.once('upgrade', res => resolve(res.headers)));
  await host.opened();
  expect((await headers)['x-parley-guest-protocol']).toBeUndefined();
  const b = { host, route: id(16), secret: id(32) };
  host.send({ v: 1, t: 'hello', route: b.route, secret: b.secret });
  expect(await host.json()).toEqual({ v: 1, t: 'ok' });
  expect((await register(b)).reply).toMatchObject({ code: 'unsupported_version' });
  expect(host.ws.readyState).toBe(WebSocket.OPEN);
});

it('never gives the route of a sleeping computer to another one', async () => {
  const env = await start();
  const b = await bridge(env);
  const other = await bridge(env);
  const salt = id(16);
  const { route } = await register(b, salt);
  b.host.ws.terminate();
  for (let i = 0; i < 100 && env.relay.registry.host(b.route); i++) await sleep(5);
  // The other knows the route from the address of the link, and at worst the salt.
  for (const guess of [salt, id(16), route]) {
    expect((await register(other, guess, undefined, undefined, route)).reply).toMatchObject({ t: 'guest.registration_error', code: 'bad_request' });
  }
  // Nor does it help to call itself by that route: guests are looked up apart from the Bridges.
  const squatter = await bridge(env, route);
  const back = await bridge(env, b.route, b.secret);
  expect((await register(back, salt)).reply).toMatchObject({ t: 'guest.registered', route });
  const visitor = await guest(env, route);
  const { stream } = await back.host.json();
  await accept(env, back, stream);
  expect(await visitor.json()).toMatchObject({ t: 'ready' });
  squatter.host.ws.terminate();
  await sleep(20);
  expect(visitor.ws.readyState).toBe(WebSocket.OPEN);
});
