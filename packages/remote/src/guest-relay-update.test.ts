import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { HostStore, Supervisor, pair, type HostRecord, type Platform, type WebSocketLike } from '@parley/remote-client';
import { createRelay, type Relay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { startBridge, type RunningBridge } from './bridge.js';
import { newBridgeKeys } from './keys.js';
import { createRelayLink, type RelayLink } from './relay-link.js';
import { guestRoute as ownRoute } from './session-link.js';

const origin = 'https://guest.example.test';
let root: string;
let relay: Relay | undefined;
let bridge: RunningBridge | undefined;
let phone: Supervisor | undefined;
let guestHost: RelayLink | undefined;
const sockets: WebSocket[] = [];
const controls: Socket[] = [];

afterEach(async () => {
  phone?.stop(); phone = undefined;
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const socket of controls.splice(0)) socket.destroy();
  await guestHost?.stop(); guestHost = undefined;
  await bridge?.stop(); bridge = undefined;
  await relay?.close(); relay = undefined;
  if (root) await rm(root, { recursive: true, force: true });
});

it('keeps the previously paired phone keys and route across hosted enablement and guest shutdown', async () => {
  root = await mkdtemp('/tmp/guest-update-');
  const home = path.join(root, 'home');
  const webRoot = path.join(root, 'guest');
  const phoneFile = path.join(root, 'phone.json');
  const relayFile = path.join(root, 'relay.json');
  await mkdir(path.join(home, 'remote'), { recursive: true });
  await mkdir(path.join(webRoot, 'assets'), { recursive: true });
  await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-Ab12Cd34.js"></script><link rel="stylesheet" href="/assets/index-Ef56Gh78.css"></head><body><div id="root"></div></body></html>');
  await writeFile(path.join(webRoot, 'assets/index-Ab12Cd34.js'), 'export {};');
  await writeFile(path.join(webRoot, 'assets/index-Ef56Gh78.css'), 'body { margin: 0; }');
  await writeFile(phoneFile, '[]');

  const keyStore: Platform['keyStore'] = {
    list: async () => JSON.parse(await readFile(phoneFile, 'utf8')) as HostRecord[],
    put: async record => { await writeFile(phoneFile, JSON.stringify([record])); },
    remove: async () => { throw new Error('The paired phone must not be removed'); },
  };
  const opened: string[] = [];
  const still = <T>(value: T) => ({ get: () => value, subscribe: () => () => {} });
  const platform: Platform = {
    keyStore,
    openSocket(url) {
      expect(new URL(url).hostname).toBe('127.0.0.1');
      opened.push(new URL(url).pathname);
      const socket = new WebSocket(url.replace('wss:', 'ws:'));
      sockets.push(socket);
      return socket as unknown as WebSocketLike;
    },
    random: n => new Uint8Array(randomBytes(n)), now: Date.now,
    appState: still('active' as const), network: still({ online: true, kind: 'wifi' }),
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout),
    allowLocalRelay: true,
  };
  let port = 0;
  async function start(hosted: boolean) {
    relay = createRelay({ store: new Store(relayFile), log() {},
      ...(hosted ? { guest: { mode: 'hosted' as const, origins: [origin], root: webRoot } } : {}) });
    await new Promise<void>((resolve, reject) => {
      relay!.server.once('error', reject);
      relay!.server.listen(port, '127.0.0.1', resolve);
    });
    port = (relay.server.address() as AddressInfo).port;
    await writeFile(path.join(home, 'remote/remote.json'), JSON.stringify({ v: 1, relay: `127.0.0.1:${port}` }));
    bridge = await startBridge({ home, hostName: 'Synthetic Mac', allowLoopbackRelay: true,
      host: { socketPath: path.join(root, 'absent-host.sock'), tokenPath: path.join(root, 'absent-host.token') } });
    await vi.waitFor(() => expect(relay!.registry.hostCount()).toBe(1), { timeout: 5000 });
  }
  async function stop() {
    phone?.stop(); phone = undefined;
    for (const socket of controls.splice(0)) socket.destroy();
    await guestHost?.stop(); guestHost = undefined;
    await bridge!.stop(); bridge = undefined;
    await relay!.close(); relay = undefined;
  }

  await start(false);
  const control = createConnection(bridge!.paths.controlSocket);
  controls.push(control);
  const lines = createInterface({ input: control });
  const frames: Array<{ id?: number; result?: unknown; error?: unknown; event?: string; data?: { requestId: string; sas: string } }> = [];
  lines.on('line', line => frames.push(JSON.parse(line)));
  await once(control, 'connect');
  let seq = 0;
  async function call(method: string, params?: unknown) {
    const id = ++seq;
    control.write(`${JSON.stringify({ id, method, params })}\n`);
    await vi.waitFor(() => expect(frames.some(frame => frame.id === id)).toBe(true));
    const frame = frames.find(frame => frame.id === id)!;
    expect(frame.error).toBeUndefined();
    return frame.result;
  }
  await call('hello', { token: await readFile(bridge!.paths.controlToken, 'utf8') });
  const { qr } = await call('pair.start') as { qr: string };
  await vi.waitFor(() => expect(relay!.registry.offerCount()).toBe(1));
  let sas: string | undefined;
  const pairing = pair(platform, new HostStore(keyStore), qr, {
    deviceName: 'Synthetic phone', platformName: 'ios', app: 'parley-mobile/1.0.0', onSas: code => { sas = code; },
  });
  // Attach rejection handling while the real pairing waits for the owner's approval.
  void pairing.catch(() => {});
  await vi.waitFor(() => expect(frames.some(frame => frame.event === 'pair.request')).toBe(true));
  const request = frames.find(frame => frame.event === 'pair.request')!.data!;
  await vi.waitFor(() => expect(sas).toBe(request.sas));
  await call('pair.answer', { requestId: request.requestId, allow: true });
  const paired = await pairing;
  await vi.waitFor(() => expect(frames.some(frame => frame.event === 'pair.done')).toBe(true));
  const keysFile = path.join(home, 'remote/keys.json');
  const devicesFile = path.join(home, 'remote/devices.json');
  const keysBefore = await readFile(keysFile, 'utf8');
  const deviceBefore = JSON.parse(await readFile(devicesFile, 'utf8')).devices[0];
  expect(deviceBefore).toMatchObject({ state: 'active', dsPub: paired.dsPub });
  expect(paired.routeId).toBe(JSON.parse(keysBefore).routeId);

  async function reconnectPhone() {
    const store = new HostStore(keyStore);
    const saved = (await store.list())[0]!;
    expect(saved).toEqual({ ...paired, lastTs: saved.lastTs });
    phone = new Supervisor(platform, store, { hostId: paired.hostId,
      client: { app: 'parley-mobile', version: '1.0.0', platform: 'ios' } });
    phone.start();
    await vi.waitFor(() => expect(phone!.status).toMatchObject({ state: 'ready' }), { timeout: 5000 });
    expect(await phone.call('ping', {}, 2000)).toEqual({});
    expect(phone.status.hello?.hostId).toBe(paired.hostId);
    expect(relay!.registry.offerCount()).toBe(0);
    expect(await readFile(keysFile, 'utf8')).toBe(keysBefore);
    const device = JSON.parse(await readFile(devicesFile, 'utf8')).devices;
    expect(device).toHaveLength(1);
    expect(device[0]).toEqual({ ...deviceBefore, lastTs: device[0].lastTs, lastSeen: device[0].lastSeen });
    return saved.lastTs;
  }
  const firstTs = await reconnectPhone();
  await stop();
  const persistedDevices = new Store(relayFile).devicesOf(paired.routeId);
  expect(persistedDevices).toEqual([{ device: paired.deviceId, tokenHash: deviceBefore.relayTokenHash }]);

  await start(true);
  const hostedTs = await reconnectPhone();
  expect(hostedTs).toBeGreaterThan(firstTs);
  const index = await fetch(`http://127.0.0.1:${port}/`);
  expect(index.status).toBe(200);
  expect(await index.text()).toContain('/assets/index-Ab12Cd34.js');
  const guestKeys = newBridgeKeys();
  let incoming = 0;
  async function connectGuestHost() {
    guestHost = createRelayLink({ relayUrl: `ws://127.0.0.1:${port}`, route: () => guestKeys,
      devices: () => [], onIncoming() { throw new Error('Guest used the phone route'); },
      onGuestIncoming({ stream }) {
        incoming++;
        sockets.push(guestHost!.accept(stream));
      },
      log: { info() {}, warn() {}, error() {}, addSecret() {} } });
    guestHost.start();
    await vi.waitFor(() => expect(guestHost!.state).toBe('connected'));
  }
  await connectGuestHost();
  const salt = randomBytes(16).toString('base64url');
  const guestRoute = { route: ownRoute(guestKeys.routeId, salt), salt, expiresAt: Date.now() + 60_000, webOrigin: origin };
  expect(await guestHost.registerGuest(guestRoute)).toBe(true);
  const guest = new WebSocket(`ws://127.0.0.1:${port}/v1/guest`, { origin });
  sockets.push(guest);
  const ready = once(guest, 'message');
  await once(guest, 'open');
  guest.send(JSON.stringify({ v: 1, t: 'guest.connect', route: guestRoute.route }));
  expect(JSON.parse(String((await ready)[0]))).toEqual({ v: 1, t: 'ready' });
  expect(incoming).toBe(1);
  guest.terminate();
  await stop();

  await start(false);
  expect(new Store(relayFile).devicesOf(paired.routeId)).toEqual(persistedDevices);
  expect(await reconnectPhone()).toBeGreaterThan(hostedTs);
  await connectGuestHost();
  expect(guestHost!.guestSupport).toBe('unsupported');
  expect(await guestHost!.registerGuest(guestRoute)).toBe(false);
  expect(relay!.registry.guest(guestRoute.route, Date.now())).toBeUndefined();
  expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
  const denied = new WebSocket(`ws://127.0.0.1:${port}/v1/guest`, { origin });
  sockets.push(denied);
  const response = new Promise<number>((resolve, reject) => {
    denied.once('unexpected-response', (_request, reply) => { reply.resume(); resolve(reply.statusCode!); });
    denied.once('open', () => reject(new Error('Disabled guest endpoint accepted a WebSocket')));
    denied.once('error', reject);
  });
  expect(await response).toBe(404);
  expect(await phone!.call('ping', {}, 2000)).toEqual({});
  expect(incoming).toBe(1);
  expect(new Store(relayFile).devicesOf(paired.routeId)).toEqual(persistedDevices);
  expect(opened).toEqual(Array(4).fill('/v1/connect'));
  const audit = (await readFile(bridge!.paths.audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { kind: string });
  expect(audit.filter(record => record.kind === 'pair-offer')).toHaveLength(1);
  expect(audit.filter(record => record.kind === 'pair-allowed')).toHaveLength(1);
}, 20000);
