import { randomBytes, randomUUID } from 'node:crypto';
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
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import { startHost, type RunningHost } from '@parley/host';
import { PROTOCOL_VERSION } from '@parley/protocol';
import { consumeGuestInvitation, connectGuest, type GuestChannel, type GuestKeyStore, type GuestRecord, type Platform, type WebSocketLike } from '@parley/remote-client';
import { createRelay, type Relay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { startBridge, type RunningBridge } from './bridge.js';

const origin = 'https://guest.example.test';
const enc = new TextEncoder();
let root: string;
let home: string;
let host: RunningHost | undefined;
let bridge: RunningBridge | undefined;
let relay: Relay | undefined;
let ref: GuestSessionRef;
const sessionRef = () => ({ projectPath: ref.projectPath, workId: ref.workId, sessionId: ref.sessionId });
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
function guestStore() {
  const records = new Map<string, GuestRecord>();
  const store: GuestKeyStore = {
    get: async id => records.get(id) ?? null,
    put: async record => { records.set(record.routeId, structuredClone(record)); },
    remove: async id => { records.delete(id); },
  };
  return { records, store };
}
async function startActualBridge() {
  bridge = await startBridge({ home, host: { socketPath: host!.paths.socket, tokenPath: host!.paths.token }, allowLoopbackRelay: true });
  await vi.waitFor(() => expect(relay!.registry.hostCount()).toBe(1), { timeout: 5000 });
}
async function issue(method: 'guest.invite.create' | 'guest.invite.replace' = 'guest.invite.create') {
  // Startup is asynchronous: retry only while Host says no Bridge is ready, before issuance.
  let result: unknown;
  let failure: unknown;
  await vi.waitFor(async () => {
    try {
      result = await rpc(method, { ref: sessionRef(), guestName: 'Synthetic guest', expiresAt: Date.now() + 60000, webOrigin: origin });
    } catch (error) {
      const detail = JSON.parse((error as Error).message) as { code?: string; data?: { reason?: string } };
      if (detail.code === 'conflict' && detail.data?.reason === 'unavailable' && !createGuestStore(ref).currentAdmission()) throw error;
      failure = error;
    }
  }, { timeout: 5000 });
  if (failure) throw failure;
  const invitationResult = result as { url: string; admissionId: string; generation: number };
  const replaced: string[] = [];
  const invitation = consumeGuestInvitation({ href: invitationResult.url, origin, replaceUrl: url => { replaced.push(url); } }, origin, Date.now());
  expect(replaced).toEqual([`${origin}/`]);
  // The owner response follows actual Relay registration and private Host acknowledgement.
  expect(relay!.registry.guest(invitation.routeId, Date.now())).toBeDefined();
  expect(invitationResult).toMatchObject({ admissionId: invitation.admissionId, generation: invitation.generation });
  expect(createGuestStore(ref).currentAdmission()).toMatchObject({ state: 'issued', guestKey: null });
  return invitation;
}
async function capabilities(channel: GuestChannel) {
  channel.send(enc.encode('{"type":"guest.hello","protocol":1}'));
  expect(JSON.parse(new TextDecoder().decode(await channel.receive()))).toEqual({ type: 'guest.capabilities', protocol: 1, features: [] });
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
  // G07 verifies transport only; this synthetic row does not prove a G09 agent profile.
  host = await startHost({ home, guestPreparedFixture: { verify: () => {} }, limits: { codexRoot: path.join(root, 'codex/sessions') }, ownSandbox: { userHome: root } });
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const work = await createWork(projectPath, { title: 'Synthetic guest integration' });
  let sessionId = '';
  await updateMap(projectPath, work.work.id, map => {
    const session = addSession(map, { provider: 'codex', label: 'Synthetic', task: '' });
    sessionId = session.id;
    // Revoke also stops the preview, which needs the Host-assigned copy metadata; no files are read.
    const copyId = `guest-${randomUUID()}`;
    const base = '0'.repeat(40);
    session.guest = { state: 'prepared' };
    session.guestLaunch = { version: 1, copyId, base };
    session.workspace = { kind: 'clone', sha: base, branch: `parley/guest/${copyId}`,
      path: path.join(workPaths(projectPath, work.work.id).dir, 'agent-copies', copyId, '1', 'clone') };
  });
  ref = registerPreparedGuestSession({ projectPath, workId: work.work.id, sessionId });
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
it('registers through owner RPC, binds one guest, resumes only its key and revokes durably', async () => {
  const phoneFile = path.join(home, 'remote/devices.json');
  const phoneBefore = await readFile(phoneFile, 'utf8');
  const originalInvitation = await issue();
  const invitation = await issue('guest.invite.replace');
  expect(invitation.generation).toBe(originalInvitation.generation + 1);
  expect(invitation.routeId).not.toBe(originalInvitation.routeId);
  await vi.waitFor(() => expect(relay!.registry.guest(originalInvitation.routeId, Date.now())).toBeUndefined());
  await expect(connectGuest(platform(), guestStore().store, originalInvitation, origin)).rejects.toThrow('guest');
  const first = guestStore();
  const second = guestStore();
  const client = platform();
  const channel = await connectGuest(client, first.store, invitation, origin);
  channels.push(channel);
  await capabilities(channel);
  const record = first.records.get(invitation.routeId)!;
  expect(record).not.toHaveProperty('psk');
  const bound = createGuestStore(ref).currentAdmission()!;
  expect(bound.guestKey).toBeTruthy();
  expect(await rpc('guest.invite.status', { ref: sessionRef() })).toMatchObject({ state: 'pending' });
  channel.close();
  // A second browser cannot consume the used invitation or impersonate an IK return.
  await expect(connectGuest(platform(), second.store, invitation, origin)).rejects.toThrow('guest');
  await expect(connectGuest(platform(), second.store, { ...record, privateKey: randomBytes(32).toString('base64url') }, origin)).rejects.toThrow('guest');
  expect(createGuestStore(ref).currentAdmission()?.guestKey).toBe(bound.guestKey);
  const resumed = await connectGuest(client, first.store, record, origin);
  channels.push(resumed);
  await capabilities(resumed);
  // G08 is absent: test transport confidentiality, without claiming application delivery.
  const chat = 'synthetic-chat-control-8f3d710a';
  const site = 'https://synthetic-site.example.test/private';
  const frame = randomBytes(128);
  resumed.send(enc.encode(JSON.stringify({ chat, site, frame: frame.toString('base64') })));
  await expect(resumed.receive(1000)).rejects.toThrow('guest');
  const returned = await connectGuest(client, first.store, record, origin);
  channels.push(returned);
  await capabilities(returned);
  await bridge!.stop(); bridge = undefined;
  await expect(returned.receive(2000)).rejects.toThrow('guest');
  await startActualBridge();
  await vi.waitFor(() => expect(relay!.registry.guest(record.routeId, Date.now())).toBeDefined(), { timeout: 5000 });
  const afterRestart = await connectGuest(client, first.store, record, origin);
  channels.push(afterRestart);
  await capabilities(afterRestart);
  expect(await rpc('guest.invite.revoke', { ref: sessionRef() })).toEqual({ ok: true });
  expect(await afterRestart.receiveMessage(2000)).toEqual({ type: 'guest.error', code: 'revoked' });
  await expect(afterRestart.receive(2000)).rejects.toThrow('guest');
  await expect(connectGuest(client, first.store, record, origin)).rejects.toThrow('guest');
  expect(await rpc('guest.invite.status', { ref: sessionRef() })).toMatchObject({ state: 'revoked' });
  expect(await readFile(phoneFile, 'utf8')).toBe(phoneBefore);
  const observed = Buffer.concat([...wire, Buffer.from(JSON.stringify(logs))]);
  expect(wire.some(bytes => bytes.includes(Buffer.from('guest.register')))).toBe(true);
  expect(wire.filter(bytes => bytes.length > 100).length).toBeGreaterThan(5);
  const keys = JSON.parse(await readFile(path.join(home, 'remote/keys.json'), 'utf8')) as { hsPriv: string };
  for (const secret of [chat, site, frame.toString('base64'), originalInvitation.psk, invitation.psk, record.privateKey, keys.hsPriv, bound.guestKey!]) {
    expect(observed.includes(Buffer.from(secret))).toBe(false);
  }
  for (const secret of [originalInvitation.psk, invitation.psk, record.privateKey, keys.hsPriv, bound.guestKey!]) {
    expect(observed.includes(Buffer.from(secret, 'base64url'))).toBe(false);
  }
}, 20000);
it('does not revive a bound key after Remote access is disabled while Bridge is lost', async () => {
  const invitation = await issue();
  const first = guestStore();
  const client = platform();
  const channel = await connectGuest(client, first.store, invitation, origin);
  channels.push(channel);
  await capabilities(channel);
  const record = first.records.get(invitation.routeId)!;
  await bridge!.stop(); bridge = undefined;
  await expect(channel.receive(2000)).rejects.toThrow('guest');
  expect(createGuestStore(ref).currentAdmission()).toMatchObject({ state: 'bound' });
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: false, remoteAccessEpoch: 'disabled-in-test' }));
  // The link ends and the round stays open: no live link is left to show, and the bound row is revoked.
  await vi.waitFor(() => expect(createGuestStore(ref).currentAdmission()).toMatchObject({ admissionId: invitation.admissionId, state: 'revoked' }), { timeout: 5000 });
  expect(await rpc('guest.invite.status', { ref: sessionRef() })).toMatchObject({ state: 'none' });
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: 'disabled-in-test' }));
  await startActualBridge();
  await expect(connectGuest(client, first.store, record, origin)).rejects.toThrow('guest');
  expect(createGuestStore(ref).currentAdmission()).toMatchObject({ admissionId: invitation.admissionId, state: 'revoked' });
}, 20000);

it('restores only the bound key after a Host-only restart on the same Relay control connection', async () => {
  const invitation = await issue();
  const first = guestStore();
  const client = platform();
  const channel = await connectGuest(client, first.store, invitation, origin);
  channels.push(channel);
  await capabilities(channel);
  const record = first.records.get(invitation.routeId)!;
  const keys = JSON.parse(await readFile(path.join(home, 'remote/keys.json'), 'utf8')) as { routeId: string };
  const control = relay!.registry.host(keys.routeId)!.ws;
  const runningBridge = bridge;
  const previousRoute = relay!.registry.guest(record.routeId, Date.now());
  owner!.destroy(); owner = undefined;
  await host!.context.shutdown('test-host-restart'); host = undefined;
  await expect(channel.receive(2000)).rejects.toThrow('guest');
  // G07 verifies transport only; this synthetic row does not prove a G09 agent profile.
  host = await startHost({ home, guestPreparedFixture: { verify: () => {} }, limits: { codexRoot: path.join(root, 'codex/sessions') }, ownSandbox: { userHome: root } });
  await connectOwner();
  await vi.waitFor(() => {
    const route = relay!.registry.guest(record.routeId, Date.now());
    expect(route).toBeDefined();
    expect(route).not.toBe(previousRoute);
  }, { timeout: 5000 });
  expect(bridge).toBe(runningBridge);
  expect(relay!.registry.host(keys.routeId)!.ws).toBe(control);
  await expect(connectGuest(platform(), guestStore().store, { ...record, privateKey: randomBytes(32).toString('base64url') }, origin)).rejects.toThrow('guest');
  const resumed = await connectGuest(client, first.store, record, origin);
  channels.push(resumed);
  await capabilities(resumed);
  expect(await rpc('guest.invite.status', { ref: sessionRef() })).toMatchObject({ state: 'pending', admissionId: record.admissionId, generation: record.generation });
}, 20000);

it('production Host refuses the manually prepared G07 row without the explicit transport fixture', async () => {
  owner!.destroy(); owner = undefined;
  await host!.context.shutdown('test-production-gate'); host = undefined;
  host = await startHost({ home, limits: { codexRoot: path.join(root, 'codex/sessions') }, ownSandbox: { userHome: root } });
  await connectOwner();
  await expect(rpc('guest.invite.create', { ref: sessionRef(), guestName: 'Guest', expiresAt: Date.now() + 60000, webOrigin: origin })).rejects.toThrow('conflict');
  expect(createGuestStore(ref).currentAdmission()).toBeNull();
  expect(await rpc('guest.sessions.availability', { projectPath: ref.projectPath, workId: ref.workId, provider: 'codex' })).toMatchObject({ available: false });
}, 20000);
