import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
// @ts-expect-error ws exports Receiver at runtime; @types/ws omits it.
import { Receiver } from 'ws';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Integration fixture intentionally uses the real temporary SQLite store.
import { addSession, closeWorkDb, createWork, LINK_NO_EXPIRY, updateMap } from '@parley/core';
import { startHost, type RunningHost } from '@parley/host';
import { PROTOCOL_VERSION, type SessionLinkStatus, type SessionRef } from '@parley/protocol';
import { connectLink, consumeLink, linkStoreId, type GuestChannel, type LinkInvitation, type LinkRecord, type LinkStore, type Platform, type WebSocketLike } from '@parley/remote-client';
import { createRelay, type Relay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { startBridge, type RunningBridge } from './bridge.js';

const origin = 'https://guest.example.test';
let root: string;
let home: string;
let host: RunningHost | undefined;
let bridge: RunningBridge | undefined;
let relay: Relay | undefined;
let ref: SessionRef;
let owner: Socket | undefined;
let rpc: (method: string, params: unknown) => Promise<unknown>;
let wire: Buffer[];
let logs: unknown[];
let channels: GuestChannel[];
const still = <T>(value: T) => ({ get: () => value, subscribe: () => () => {} });
function platform(): Platform {
  return {
    keyStore: { list: async () => [], put: async () => { throw new Error('Phone storage touched'); }, remove: async () => { throw new Error('Phone storage touched'); } },
    openSocket(url) {
      expect(new URL(url).hostname).toBe('127.0.0.1');
      return new WebSocket(url.replace('wss:', 'ws:'), { origin }) as unknown as WebSocketLike;
    },
    random: n => randomBytes(n), now: Date.now,
    appState: still('active' as const), network: still({ online: true, kind: 'wifi' }),
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout),
    allowLocalRelay: true,
  };
}
function browserOf() {
  const records = new Map<string, LinkRecord>();
  const store: LinkStore = { get: id => records.get(id) ?? null, put: record => { records.set(linkStoreId(record), structuredClone(record)); }, remove: id => { records.delete(id); } };
  return { records, store };
}
const enter = async (link: LinkInvitation, browser = browserOf(), name = 'Alex') => {
  const channel = await connectLink(platform(), browser.store, link, name, origin);
  channels.push(channel);
  return channel;
};
async function startActualBridge() {
  bridge = await startBridge({ home, host: { socketPath: host!.paths.socket, tokenPath: host!.paths.token }, allowLoopbackRelay: true });
  await vi.waitFor(() => expect(relay!.registry.hostCount()).toBe(1), { timeout: 5000 });
}
type On = Extract<SessionLinkStatus, { state: 'on' }>;
const status = async () => await rpc('link.status', { ref }) as On;
async function share(maxPeople = 1): Promise<LinkInvitation> {
  // Startup is asynchronous: Host answers `unavailable` until its Bridge is there.
  const result = await vi.waitFor(() => rpc('link.create', { ref, rights: 'write', maxPeople, expiresAt: LINK_NO_EXPIRY, showHistory: false, webOrigin: origin }), { timeout: 5000 }) as On;
  const replaced: string[] = [];
  const link = consumeLink({ href: result.url!, origin, replaceUrl: url => { replaced.push(url); } }, origin);
  expect(replaced).toEqual([`${origin}/`]);
  expect(relay!.registry.guest(link.routeId, Date.now())).toBeDefined();
  return link;
}
async function answers(channel: GuestChannel) {
  channel.sendMessage({ type: 'guest.hello', protocol: 1 });
  expect(await channel.receiveMessage()).toMatchObject({ type: 'guest.capabilities', protocol: 1 });
}
async function connectOwner() {
  owner = createConnection(host!.paths.socket);
  const lines = createInterface({ input: owner });
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let id = 0;
  lines.on('line', line => {
    const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { code: string } };
    const pending = message.id === undefined ? undefined : waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id!);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error))); else pending.resolve(message.result);
  });
  rpc = async (method, params) => {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(requestId); reject(new Error(`RPC timeout: ${method}`)); }, 12000);
      waiting.set(requestId, { resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
      owner!.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    });
  };
  await once(owner, 'connect');
  await rpc('hello', { token: await readFile(host!.paths.token, 'utf8'), protocol: PROTOCOL_VERSION, client: 'desktop' });
}
beforeEach(async () => {
  root = await mkdtemp('/tmp/guest-i-');
  home = path.join(root, 'home');
  wire = []; logs = []; channels = [];
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEX_HOME', path.join(root, 'codex'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  // Transport fixture must not start the installed Grok CLI's background profile probe.
  vi.stubEnv('PARLEY_GROK_BIN', path.join(root, 'missing-grok'));
  await mkdir(path.join(home, 'desktop'), { recursive: true });
  await mkdir(path.join(home, 'remote'), { recursive: true });
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: '' }));
  await writeFile(path.join(home, 'remote/devices.json'), '{"v":1,"devices":[]}\n');
  relay = createRelay({ store: new Store(null), guest: { mode: 'external', origins: [origin] }, log: (...args) => { logs.push(args); } });
  // A second ws Receiver observes unmasked ingress at Relay without replacing its handlers.
  relay.server.on('upgrade', (request, socket, head) => {
    wire.push(Buffer.from(request.url ?? ''));
    const receiver = new Receiver({ isServer: true });
    receiver.on('error', () => {});
    receiver.on('message', (bytes: Buffer) => { wire.push(Buffer.from(bytes as Buffer)); });
    if (head.length) receiver.write(Buffer.from(head));
    socket.prependListener('data', bytes => { if (!receiver.destroyed) receiver.write(Buffer.from(bytes)); });
    socket.once('close', () => receiver.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    relay!.server.once('error', reject);
    relay!.server.listen(0, '127.0.0.1', resolve);
  });
  const address = relay.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
  await writeFile(path.join(home, 'remote/remote.json'), JSON.stringify({ v: 1, relay: `127.0.0.1:${address.port}` }));
  host = await startHost({ home, limits: { codexRoot: path.join(root, 'codex/sessions') }, ownSandbox: { userHome: root } });
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const work = await createWork(projectPath, { title: 'Synthetic guest integration' });
  let sessionId = '';
  await updateMap(projectPath, work.work.id, map => { sessionId = addSession(map, { provider: 'codex', label: 'Synthetic', task: '' }).id; });
  ref = { projectPath, workId: work.work.id, sessionId };
  await connectOwner();
  await startActualBridge();
}, 20000);
afterEach(async () => {
  for (const channel of channels ?? []) channel.close();
  await bridge?.stop(); bridge = undefined;
  owner?.destroy(); owner = undefined;
  await host?.context.shutdown('test-cleanup'); host = undefined;
  await relay?.close(); relay = undefined;
  closeWorkDb();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});
it('carries an ordinary session to several people by one address, and hides them from the Relay', async () => {
  const phoneFile = path.join(home, 'remote/devices.json');
  const phoneBefore = await readFile(phoneFile, 'utf8');
  const replaced = await share();
  const link = await share(2);
  await vi.waitFor(() => expect(relay!.registry.guest(replaced.routeId, Date.now())).toBeUndefined());
  await expect(enter(replaced)).rejects.toThrow('guest');
  const alex = browserOf();
  const first = await enter(link, alex, 'Synthetic Alex');
  const second = await enter(link, browserOf(), 'Synthetic Sam');
  await answers(first);
  await answers(second);
  await expect(enter(link)).rejects.toMatchObject({ refused: 'full' });
  expect((await status()).people).toMatchObject([{ name: 'Synthetic Alex', connected: true }, { name: 'Synthetic Sam', connected: true }]);

  await bridge!.stop(); bridge = undefined;
  await expect(first.receive(2000)).rejects.toThrow('guest');
  await startActualBridge();
  await vi.waitFor(async () => expect((await status()).url).not.toBeNull(), { timeout: 5000 });
  const { url, people } = await status();
  expect(consumeLink({ href: url!, origin, replaceUrl() {} }, origin)).toEqual(link);
  const returned = await enter(link, alex);
  expect(returned.name).toBe('Synthetic Alex');
  await answers(returned);

  await rpc('link.person.remove', { ref, personId: people[0]!.personId });
  expect(await returned.receiveMessage(2000)).toEqual({ type: 'guest.error', code: 'revoked' });
  await expect(enter(link, alex)).rejects.toMatchObject({ refused: 'revoked' });
  expect(await rpc('link.close', { ref })).toEqual({ state: 'none' });
  await expect(enter(link)).rejects.toThrow('guest');

  expect(await readFile(phoneFile, 'utf8')).toBe(phoneBefore);
  const observed = Buffer.concat([...wire, Buffer.from(JSON.stringify(logs))]);
  expect(wire.some(bytes => bytes.includes(Buffer.from('guest.register')))).toBe(true);
  const keys = JSON.parse(await readFile(path.join(home, 'remote/keys.json'), 'utf8')) as { hsPriv: string };
  expect(observed.includes(Buffer.from('Synthetic Alex'))).toBe(false);
  for (const secret of [replaced.psk, link.psk, alex.records.get(linkStoreId(link))!.privateKey, keys.hsPriv]) {
    expect(observed.includes(Buffer.from(secret))).toBe(false);
    expect(observed.includes(Buffer.from(secret, 'base64url'))).toBe(false);
  }
}, 20000);
it('does not revive a link after remote access was turned off while the Bridge was away', async () => {
  const link = await share();
  const alex = browserOf();
  const channel = await enter(link, alex);
  await bridge!.stop(); bridge = undefined;
  await expect(channel.receive(2000)).rejects.toThrow('guest');
  expect((await status()).state).toBe('on');
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: false, remoteAccessEpoch: 'disabled-in-test' }));
  await vi.waitFor(async () => expect(await status()).toEqual({ state: 'none' }), { timeout: 5000 });
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: 'disabled-in-test' }));
  await startActualBridge();
  await share();
  await expect(enter(link, alex)).rejects.toThrow('guest');
}, 20000);
it('goes on by the same address after a restart of Host alone', async () => {
  const link = await share();
  const alex = browserOf();
  const channel = await enter(link, alex);
  owner!.destroy(); owner = undefined;
  await host!.context.shutdown('test-host-restart'); host = undefined;
  await expect(channel.receive(2000)).rejects.toThrow('guest');
  host = await startHost({ home, limits: { codexRoot: path.join(root, 'codex/sessions') }, ownSandbox: { userHome: root } });
  await connectOwner();
  await vi.waitFor(async () => expect((await status()).url).not.toBeNull(), { timeout: 5000 });
  await answers(await enter(link, alex));
  await expect(enter(link)).rejects.toMatchObject({ refused: 'full' });
}, 20000);
