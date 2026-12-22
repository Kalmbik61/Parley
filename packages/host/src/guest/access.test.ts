import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, findGuestSession, registerPreparedGuestSession, updateMap } from '@parley/core';
import { guestBridgeMethodSchemas } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';
import { createGuestAccess, type GuestConversation } from './access.js';

let root: string;
let ref: SessionRef;
let access: ReturnType<typeof createGuestAccess>;
let bridge: Client;
let events: Array<{ event: string; data: Record<string, unknown> }>;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-host-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  await mkdir(path.join(root, 'home', 'desktop'), { recursive: true });
  await writeFile(path.join(root, 'home', 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: true }));
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, current => { sessionId = addSession(current, { provider: 'codex', label: 'Synthetic', task: '' }).id; });
  ref = { projectPath, workId: map.work.id, sessionId };
  registerPreparedGuestSession(ref);
  events = [];
  bridge = { id: 'bridge', name: 'guest', role: 'guest', features: new Set(), send: message => { events.push(message as never); return true; }, close: vi.fn(), writableLength: () => 0 };
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {} });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
});
afterEach(async () => { vi.restoreAllMocks(); access.stop(); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const invite = () => ({ ref, guestName: 'Guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
const key = Buffer.alloc(32, 1).toString('base64url');

it('keeps owner history readable after close without a live or restorable CLI', async () => {
  access.stop();
  const verifyGuest = vi.fn(async () => { throw new Error('CLI unavailable'); });
  access = createGuestAccess({ sessions: { verifyGuest, guestAvailability: vi.fn(), createGuest: vi.fn() }, conversation: { onBound: vi.fn(), request: async () => ({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false }) } });
  createGuestStore(findGuestSession(ref)!).beginResultCapture(path.join(root, 'clone'));
  expect(await access.owner('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } })).toMatchObject({ type: 'chat.history' });
  expect(verifyGuest).not.toHaveBeenCalled();
});

it('does not restore a route while Host lifecycle recovery is still pending', async () => {
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  access.stop();
  access = createGuestAccess({ verifyPreparedFixture: () => {}, recoveryReady: () => false });
  access.attach(bridge);
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge)).toEqual({ routes: [] });
  await expect(access.owner('guest.invite.create', invite())).rejects.toMatchObject({ code: 'conflict' });
});

it('defers owner finish during startup recovery and permits salvage after recovery failure', async () => {
  access.stop();
  let pending = true;
  const status = { state: 'closed' as const, result: { state: 'recoverable' as const }, continuation: { available: false as const, reason: 'History remains available' } };
  const finish = vi.fn(async () => status);
  access = createGuestAccess({ recoveryReady: () => false, recoveryPending: () => pending, lifecycle: { revoke: vi.fn(), status: () => status, finish } });
  await expect(access.owner('guest.sessions.finish', { ref })).rejects.toMatchObject({ code: 'conflict' });
  expect(finish).not.toHaveBeenCalled();
  pending = false;
  expect(await access.owner('guest.sessions.finish', { ref })).toEqual({ ...status, presence: 'disconnected', guests: [] });
  expect(finish).toHaveBeenCalledOnce();
});

it('defers owner resume until guest recovery is ready and forwards the card ref', async () => {
  access.stop();
  let ready = false;
  const resumeGuest = vi.fn(async () => ref);
  access = createGuestAccess({ recoveryReady: () => ready, sessions: { verifyGuest: vi.fn(), guestAvailability: vi.fn(), createGuest: vi.fn(), resumeGuest } });
  await expect(access.owner('guest.sessions.resume', { ref })).rejects.toMatchObject({ code: 'conflict' });
  expect(resumeGuest).not.toHaveBeenCalled();
  ready = true;
  expect(await access.owner('guest.sessions.resume', { ref })).toEqual({ ref });
  expect(resumeGuest).toHaveBeenCalledWith(ref);
});

it('runs lifecycle cleanup for manual revoke while offline, but not disconnect', async () => {
  access.stop();
  const revoke = vi.fn((target) => { createGuestStore(target).revoke(); });
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle: { revoke, status: vi.fn(), finish: vi.fn() } });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  await issue();
  access.detach(bridge);
  expect(revoke).not.toHaveBeenCalled();
  await access.owner('guest.invite.revoke', { ref });
  expect(revoke).toHaveBeenCalledWith(findGuestSession(ref));
});

it.each(['settings', 'terminal', 'expiry'] as const)('ends only the link on %s and keeps the round open', async mode => {
  access.stop();
  const revoke = vi.fn(target => { createGuestStore(target).revoke(); });
  const revokeGuest = vi.fn((target, admissionId: string) => { createGuestStore(target).revokeAdmission(admissionId); });
  const lifecycle = { revoke, revokeGuest, status: vi.fn(), finish: vi.fn(), reopen: vi.fn(), dismissTurn: vi.fn() };
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  const issued = await issue();
  if (mode === 'terminal') await access.bridge('guest.bridge.status', { available: false, relaySupported: false }, bridge);
  else if (mode === 'settings') {
    access.detach(bridge);
    await writeFile(path.join(root, 'home', 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: false }));
    await access.owner('guest.invite.status', { ref });
  } else {
    vi.useFakeTimers();
    // Recreate expiry tracking with the bound durable admission and a disconnected Bridge.
    const store = createGuestStore(findGuestSession(ref)!); const proof = store.currentAdmission()!;
    store.bind(proof, key);
    access.stop();
    access = createGuestAccess({ verifyPreparedFixture: () => {}, lifecycle });
    await vi.advanceTimersByTimeAsync(60001);
    vi.useRealTimers();
  }
  expect(revoke).not.toHaveBeenCalled();
  // Expiry does not interrupt a running turn; settings and Bridge revocation interrupt only this guest.
  if (mode === 'expiry') expect(revokeGuest).not.toHaveBeenCalled();
  else expect(revokeGuest).toHaveBeenCalledWith(findGuestSession(ref), issued.admissionId);
  const store = createGuestStore(findGuestSession(ref)!);
  expect(store.state().state).toBe(mode === 'expiry' ? 'pending' : 'issued');
  expect(store.currentAdmission()).toMatchObject({ admissionId: issued.admissionId, state: 'revoked' });
  expect(await access.owner('guest.invite.status', { ref })).toEqual({ state: 'none' });
});
async function issue() {
  const pending = access.owner('guest.invite.create', invite());
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  return { admissionId: data.admissionId, generation: data.generation, guestKey: key };
}

async function withConversation(conversation: GuestConversation) {
  access.stop();
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, conversation });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
}

it('dispatches owner and guest to one conversation with Host-resolved instance and authenticated proof', async () => {
  const request = vi.fn(async () => ({ type: 'chat.ack' as const, clientMsgId: 'retry1', id: 'm1', seq: 1 }));
  const onBound = vi.fn();
  await withConversation({ request, onBound });
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  const prepared = findGuestSession(ref)!;
  expect(onBound).toHaveBeenCalledWith(prepared, expect.objectContaining({ admissionId: proof.admissionId, generation: proof.generation }), key);
  const message = { type: 'chat.send', clientMsgId: 'retry1', text: 'Same text', attachmentIds: [] };
  expect(await access.owner('guest.chat.request', { ref, message })).toMatchObject({ type: 'chat.ack' });
  expect(request).toHaveBeenLastCalledWith(prepared, message, undefined, undefined);
  expect(await access.bridge('guest.chat.request', { ...proof, message }, bridge)).toMatchObject({ type: 'chat.ack' });
  expect(request).toHaveBeenLastCalledWith(prepared, message, { proof: expect.objectContaining({ admissionId: proof.admissionId }), guestKey: key });
  expect(await access.bridge('guest.admission.bind', { ...proof, guestKey: Buffer.alloc(32, 2).toString('base64url') }, bridge)).toMatchObject({ ok: false });
  expect(onBound).toHaveBeenCalledTimes(1);
  await expect(access.bridge('guest.chat.request', { ...proof, message: { ...message, author: 'owner' } }, bridge)).rejects.toThrow();
  await expect(access.bridge('guest.chat.request', { ...proof, guestKey: Buffer.alloc(32, 2).toString('base64url'), message }, bridge)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

it('rechecks admission immediately before delivering an asynchronous conversation response', async () => {
  let deliver!: (value: { type: 'chat.history'; messages: []; nextSeq: number; hasMore: boolean }) => void;
  const request = vi.fn(() => new Promise<{ type: 'chat.history'; messages: []; nextSeq: number; hasMore: boolean }>(resolve => { deliver = resolve; }));
  await withConversation({ request, onBound() {} });
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  const pending = access.bridge('guest.chat.request', { ...proof, message: { type: 'chat.history', afterSeq: 0, limit: 100 } }, bridge);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  await access.owner('guest.invite.revoke', { ref });
  deliver({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false });
  await expect(pending).rejects.toThrow();
});

it('keeps G07 as a no-capabilities fixture without a conversation service', async () => {
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  expect(await access.bridge('guest.chat.request', { ...proof, message: { type: 'guest.hello', protocol: 1 } }, bridge)).toEqual({ type: 'guest.capabilities', protocol: 1, features: [] });
  expect(await access.bridge('guest.chat.request', { ...proof, message: { type: 'guest.enter' } }, bridge)).toEqual({ type: 'guest.error', code: 'unavailable' });
});

it('rejects forged, oversized and stale responses before they leave Host', async () => {
  let response: unknown = { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false, private: 'synthetic' };
  const request = vi.fn(async () => response as never);
  await withConversation({ request, onBound() {} });
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  const params = { ...proof, message: { type: 'chat.history', afterSeq: 0, limit: 100 } };
  expect(await access.bridge('guest.chat.request', params, bridge)).toEqual({ type: 'guest.error', code: 'unavailable' });
  const message = { type: 'chat.message', seq: 1, id: 'm1', author: { kind: 'guest', name: 'Synthetic' }, text: '\u0000'.repeat(8000), attachmentIds: [] };
  response = { type: 'chat.history', messages: [message, message], nextSeq: 1, hasMore: false };
  expect(await access.bridge('guest.chat.request', params, bridge)).toEqual({ type: 'guest.error', code: 'unavailable' });
  await access.owner('guest.invite.revoke', { ref });
  await expect(access.bridge('guest.chat.request', params, bridge)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

it('lets onBound leave preparation pending and reconsider the same key on admission check', async () => {
  let preparing = true;
  const onBound = vi.fn((prepared, proof, guestKey) => {
    if (!preparing) createGuestStore(prepared).openShared(proof, guestKey);
  });
  await withConversation({ request: async () => ({ type: 'guest.error', code: 'unavailable' }), onBound });
  const proof = await issue();
  expect(await access.bridge('guest.admission.bind', proof, bridge)).toMatchObject({ state: 'pending' });
  preparing = false;
  expect(await access.bridge('guest.admission.check', proof, bridge)).toMatchObject({ state: 'active', firstBinding: false });
  expect(onBound).toHaveBeenCalledTimes(2);
});

it('does not confirm a binding revoked during the synchronous publication transition', async () => {
  await withConversation({ request: async () => ({ type: 'guest.error', code: 'unavailable' }), onBound(prepared) { createGuestStore(prepared).revoke(); } });
  const proof = await issue();
  expect(await access.bridge('guest.admission.bind', proof, bridge)).toMatchObject({ ok: false });
});
it('waits for exact route acknowledgement, binds one authenticated key and denies replay after revoke', async () => {
  const proof = await issue();
  const entered = await Promise.all([access.bridge('guest.admission.bind', proof, bridge), access.bridge('guest.admission.bind', { ...proof, guestKey: Buffer.alloc(32, 2).toString('base64url') }, bridge)]);
  expect(entered[0]).toMatchObject({ ok: true, firstBinding: true, state: 'pending' });
  expect(entered[1]).toMatchObject({ ok: false });
  await access.owner('guest.invite.revoke', { ref });
  expect(await access.bridge('guest.admission.check', proof, bridge)).toMatchObject({ ok: false });
});
it('does not accept a map flag or expose preparation', async () => {
  expect(await access.owner('guest.invite.status', { ref: { ...ref, sessionId: 'unknown' } })).toEqual({ state: 'none' });
  await expect(access.owner('guest.invite.create', { ...invite(), ref: { ...ref, sessionId: 'unknown' } })).rejects.toThrow();
});
it('fails closed on wrong origin, timeout and revoke while registration waits', async () => {
  const pending = access.owner('guest.invite.create', invite());
  const failure = expect(pending).rejects.toThrow();
  const data = events.at(-1)!.data;
  await expect(access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://other.example.test/#secret' }, bridge)).rejects.toThrow();
  await failure;
  const second = access.owner('guest.invite.replace', invite());
  const secondFailure = expect(second).rejects.toThrow();
  await access.owner('guest.invite.revoke', { ref });
  await secondFailure;
});
it('requires current status, fails pending issuance on disconnect, and restores bound keys only', async () => {
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  access.detach(bridge);
  const next = { ...bridge, id: 'next' };
  access.attach(next);
  await expect(access.bridge('guest.admission.check', proof, next)).rejects.toThrow();
  const restored = await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, next);
  expect(restored).toMatchObject({ routes: [{ admissionId: proof.admissionId, guestKey: key }] });
  expect(await access.bridge('guest.admission.check', proof, next)).toMatchObject({ ok: true, firstBinding: false });

});
it('rejects timeout and a late acknowledgement without retaining a reusable invite', async () => {
  const pending = access.owner('guest.invite.create', invite());
  const data = events.at(-1)!.data;
  await expect(pending).rejects.toThrow();
  await expect(access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge)).rejects.toThrow();
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'replacement_required' });
});
it('rejects the old key after disable and reenable with Bridge offline and Host restarted', async () => {
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  access.stop();
  const file = path.join(root, 'home', 'desktop', 'ui.json');
  await writeFile(file, JSON.stringify({ remoteAccess: false, remoteAccessEpoch: 'new-epoch' }));
  await writeFile(file, JSON.stringify({ remoteAccess: true, remoteAccessEpoch: 'new-epoch' }));
  access = createGuestAccess({ verifyPreparedFixture: () => {} });
  access.attach(bridge);
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge)).toEqual({ routes: [] });
  expect(await access.bridge('guest.admission.check', proof, bridge)).toMatchObject({ ok: false });
});
it('rejects missing settings, requires registered route, and rejects a superseded Bridge', async () => {
  const pending = access.owner('guest.invite.create', invite());
  const failure = expect(pending).rejects.toThrow();
  const data = events.at(-1)!.data;
  expect(await access.bridge('guest.admission.bind', { admissionId: data.admissionId, generation: data.generation, guestKey: key }, bridge)).toMatchObject({ ok: false });
  const next = { ...bridge, id: 'next' };
  access.attach(next);
  await failure;
  await expect(access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge)).rejects.toThrow();
  await rm(path.join(root, 'home', 'desktop', 'ui.json'));
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, next)).toEqual({ routes: [] });
  await expect(access.owner('guest.invite.replace', invite())).rejects.toThrow();
});
it('preserves durable bindings on an incompatible Relay and distinguishes explicit stop', async () => {
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: false }, bridge)).toEqual({ routes: [] });
  await expect(access.owner('guest.invite.replace', invite())).rejects.toMatchObject({ data: { reason: 'unsupported_version' } });
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge)).toMatchObject({ routes: [{ admissionId: proof.admissionId }] });
  await access.bridge('guest.bridge.status', { available: false, relaySupported: false }, bridge);
  expect(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge)).toEqual({ routes: [] });
  // The link is gone for good, the round stays open for a new one.
  expect(await access.owner('guest.invite.status', { ref })).toEqual({ state: 'none' });
  expect(createGuestStore(findGuestSession(ref)!).state().state).toBe('pending');
});
it('returns no stale success if revoke wins after ACK but before owner delivery', async () => {
  const pending = access.owner('guest.invite.create', invite());
  const failure = expect(pending).rejects.toThrow();
  const data = events.at(-1)!.data;
  const ack = access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await access.owner('guest.invite.revoke', { ref });
  await ack;
  await failure;
});
it('expires only the link even with the Bridge disconnected; the guest queued work cannot start', async () => {
  const pending = access.owner('guest.invite.create', { ...invite(), expiresAt: Date.now() + 60 });
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  const store = createGuestStore(findGuestSession(ref)!);
  const proof = { admissionId: data.admissionId, generation: data.generation, guestKey: key };
  await access.bridge('guest.admission.bind', proof, bridge);
  const admission = store.currentAdmission()!;
  store.openShared(admission, key);
  const queued = store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'queued', text: 'Synthetic', attachmentIds: [], queued: true }, admission, key);
  access.detach(bridge);
  await vi.waitFor(async () => {
    expect(await access.owner('guest.invite.status', { ref })).toEqual({ state: 'none' });
    expect(store.currentAdmission()!.state).toBe('revoked');
  }, { timeout: 1000, interval: 10 });
  expect(store.state().state).toBe('shared');
  expect(() => store.beginTurn(queued.seq)).toThrow('admission-denied');
});
it('rechecks authority at actual RPC reply delivery after coalesced bind and stop', async () => {
  const { handleGuestMessage } = await import('../methods/guest.js');
  const proof = await issue();
  const before = events.length;
  handleGuestMessage({ id: 17, method: 'guest.admission.bind', params: proof }, bridge, access, () => false);
  await access.bridge('guest.bridge.status', { available: false, relaySupported: false }, bridge);
  await Promise.resolve();
  const replies = events.slice(before) as unknown as Array<{ id?: number; result?: unknown; error?: unknown }>;
  expect(replies.find(value => value.id === 17)).toMatchObject({ error: { code: 'conflict' } });
});
it('drops a prepared chat reply revoked between async validation and the socket write', async () => {
  const { handleGuestMessage } = await import('../methods/guest.js');
  await withConversation({ onBound: vi.fn(), request: async () => ({ type: 'chat.history', messages: [], nextSeq: 0, hasMore: false }) });
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  const validate = access.validateDelivery.bind(access);
  vi.spyOn(access, 'validateDelivery').mockImplementationOnce(async (...args) => {
    await validate(...args);
    queueMicrotask(() => { void access.owner('guest.invite.revoke', { ref }); });
  });
  handleGuestMessage({ id: 81, method: 'guest.chat.request', params: { ...proof, message: { type: 'chat.history', afterSeq: 0, limit: 100 } } }, bridge, access, () => false);
  await vi.waitFor(() => expect((events as unknown as Array<{ id?: number; error?: unknown }>).find(event => event.id === 81)).toMatchObject({ error: { code: 'conflict' } }));
});
it('invalidates an issued unbound route if Bridge loses the registration ACK reply', async () => {
  const proof = await issue();
  const registration = events.find(event => event.event === 'guest.route.register')!.data;
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'invited' });
  expect(await access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, bridge)).toEqual({ ok: true });
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'replacement_required' });
  expect(await access.bridge('guest.admission.bind', proof, bridge)).toMatchObject({ ok: false });
  await expect(access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, bridge)).rejects.toThrow();
});
it('ignores a late registration failure once its route has bound', async () => {
  const proof = await issue();
  const registration = events.find(event => event.event === 'guest.route.register')!.data;
  await access.bridge('guest.admission.bind', proof, bridge);
  await expect(access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, bridge)).rejects.toThrow();
  expect(await access.bridge('guest.admission.check', proof, bridge)).toMatchObject({ ok: true });
});
it('does not let an old registration failure affect a replacement route', async () => {
  await issue();
  const old = events.find(event => event.event === 'guest.route.register')!.data;
  const pending = access.owner('guest.invite.replace', invite());
  const replacement = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: replacement.requestId, admissionId: replacement.admissionId, generation: replacement.generation, routeId: replacement.routeId, url: 'https://guest.example.test/#replacement' }, bridge);
  await pending;
  await expect(access.bridge('guest.route.failed', { requestId: old.requestId, code: 'unavailable' }, bridge)).rejects.toThrow();
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'invited', admissionId: replacement.admissionId });
});
it('rejects registration failures from a different connection or a later status epoch', async () => {
  await issue();
  const registration = events.find(event => event.event === 'guest.route.register')!.data;
  await expect(access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, { ...bridge, id: 'other' })).rejects.toThrow();
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'invited' });
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  await expect(access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, bridge)).rejects.toThrow();
});
it('does not apply an old registration failure to a bound route restored on a new connection', async () => {
  const proof = await issue();
  const registration = events.find(event => event.event === 'guest.route.register')!.data;
  await access.bridge('guest.admission.bind', proof, bridge);
  access.detach(bridge);
  const next = { ...bridge, id: 'restored' };
  access.attach(next);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, next);
  for (const sender of [bridge, next]) {
    await expect(access.bridge('guest.route.failed', { requestId: registration.requestId, code: 'unavailable' }, sender)).rejects.toThrow();
  }
  expect(await access.bridge('guest.admission.check', proof, next)).toMatchObject({ ok: true });
});

it('does not publish a manually registered session without the isolated session verifier', async () => {
  access.stop();
  access = createGuestAccess({ timeoutMs: 30 });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  events.length = 0;
  await expect(access.owner('guest.invite.create', invite())).rejects.toThrow();
  expect(events).toEqual([]);
});

const browserPolicy = { startUrl: 'https://site.example.test/start', allowedOrigins: ['https://site.example.test'] };
async function issueBrowser(browser = browserPolicy, method: 'guest.invite.create' | 'guest.invite.replace' = 'guest.invite.create') {
  const before = events.length;
  const pending = access.owner(method, { ...invite(), browser });
  if (events.length === before) await pending;
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#synthetic' }, bridge);
  await pending;
  return { admissionId: data.admissionId as string, generation: data.generation as number, guestKey: key, channelId: 'channel-1' };
}
async function connectBrowser() {
  const proof = await issueBrowser();
  const { admissionId, generation, guestKey } = proof;
  await access.bridge('guest.admission.bind', { admissionId, generation, guestKey }, bridge);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.currentAdmission()!, key);
  expect(await access.bridge('guest.peer.state', { ...proof, connected: true }, bridge)).toEqual({ ok: true });
  return proof;
}
async function browserGrant(proof: Awaited<ReturnType<typeof issueBrowser>>) {
  const result = await access.bridge('guest.browser.grant', proof, bridge) as { ok: boolean; grant: { admissionId: string; generation: number; channelId: string; grantId: string; expiresAt: number } };
  expect(result.ok).toBe(true);
  return result.grant;
}

it('issues a channel-bound browser grant only after binding, activation and presence', async () => {
  const proof = await issueBrowser();
  const denied = { ok: false, code: 'unavailable' };
  expect(await access.bridge('guest.browser.grant', proof, bridge)).toEqual(denied);
  const { channelId, ...binding } = proof;
  await access.bridge('guest.admission.bind', binding, bridge);
  expect(await access.bridge('guest.peer.state', { ...proof, connected: true }, bridge)).toEqual({ ok: true });
  expect(await access.bridge('guest.browser.grant', proof, bridge)).toEqual(denied);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.currentAdmission()!, key);
  const grant = await browserGrant(proof);
  expect(grant).toEqual({ admissionId: proof.admissionId, generation: proof.generation, channelId, grantId: expect.any(String), expiresAt: store.currentAdmission()!.expiresAt });
  expect(await browserGrant(proof)).toEqual(grant);
  expect(await access.bridge('guest.browser.grant', proof, bridge)).toEqual({ ok: true, grant });
  expect(await access.owner('guest.browser.verify', { grant, pageId: 'page-1' })).toEqual({ ok: true, ref, browser: browserPolicy });
  expect(await access.owner('guest.browser.verify', { grant: { ...grant, grantId: 'forged' } })).toEqual(denied);
  expect(await access.owner('guest.browser.verify', { grant: { ...grant, admissionId: 'foreign-admission' } })).toEqual(denied);
  expect(await access.owner('guest.browser.verify', { grant: { ...grant, expiresAt: grant.expiresAt + 1 } })).toEqual(denied);
  expect(await access.bridge('guest.browser.grant', { ...proof, guestKey: Buffer.alloc(32, 2).toString('base64url') }, bridge)).toEqual(denied);
});

it('invalidates the previous channel grant and ignores its late close', async () => {
  const proof = await connectBrowser();
  const old = await browserGrant(proof);
  const next = { ...proof, channelId: 'channel-2' };
  await access.bridge('guest.peer.state', { ...next, connected: true }, bridge);
  const grant = await browserGrant(next);
  expect(grant.grantId).not.toBe(old.grantId);
  expect(await access.owner('guest.browser.verify', { grant: old })).toMatchObject({ ok: false });
  await access.bridge('guest.peer.state', { ...proof, connected: false }, bridge);
  expect(await access.owner('guest.browser.verify', { grant })).toMatchObject({ ok: true });
  expect(await access.bridge('guest.browser.grant', proof, bridge)).toMatchObject({ ok: false });
  await access.bridge('guest.peer.state', { ...next, connected: false }, bridge);
  expect(await access.owner('guest.browser.verify', { grant })).toMatchObject({ ok: false });
});

it.each(['revoke', 'disconnect', 'settings', 'expiry', 'finish', 'restart'] as const)('invalidates browser authority on %s', async mode => {
  const proof = await connectBrowser();
  const grant = await browserGrant(proof);
  if (mode === 'revoke') await access.owner('guest.invite.revoke', { ref });
  if (mode === 'disconnect') access.detach(bridge);
  if (mode === 'settings') await writeFile(path.join(root, 'home', 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: false }));
  if (mode === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt + 1);
  if (mode === 'finish') createGuestStore(findGuestSession(ref)!).beginResultCapture(path.join(root, 'clone'));
  if (mode === 'restart') {
    access.stop();
    access = createGuestAccess({ verifyPreparedFixture: () => {} });
    access.attach(bridge);
    await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
    await access.bridge('guest.peer.state', { ...proof, connected: true }, bridge);
    expect(await access.bridge('guest.browser.grant', proof, bridge)).toMatchObject({ ok: false });
  }
  expect(await access.owner('guest.browser.verify', { grant })).toMatchObject({ ok: false });
  vi.restoreAllMocks();
});

it('passes the owner expected phase separately from the chat message', async () => {
  const request = vi.fn(async () => ({ type: 'chat.history' as const, messages: [], nextSeq: 0, hasMore: false }));
  await withConversation({ request, onBound() {} });
  const message = { type: 'chat.history', afterSeq: 0, limit: 100 };
  await access.owner('guest.chat.request', { ref, message, expectedPhase: 'preparation' });
  expect(request).toHaveBeenCalledWith(findGuestSession(ref), message, undefined, 'preparation');
});

it.each(['grant', 'verify', 'connect'] as const)('does not restore browser authority when %s verification outlives its channel', async method => {
  access.stop();
  let delay = false;
  let release!: () => void;
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => delay ? new Promise<void>(resolve => { release = resolve; }) : undefined });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  const proof = await connectBrowser();
  const grant = await browserGrant(proof);
  delay = true;
  const next = method === 'connect' ? { ...proof, channelId: 'channel-2' } : proof;
  const pending = method === 'verify' ? access.owner('guest.browser.verify', { grant })
    : access.bridge((method === 'grant' ? 'guest.browser.grant' : 'guest.peer.state') as never, { ...next, ...(method === 'connect' ? { connected: true } : {}) }, bridge);
  delay = false;
  await access.bridge('guest.peer.state', { ...next, connected: false }, bridge);
  release();
  expect(await pending).toMatchObject({ ok: false });
  expect(await access.bridge('guest.browser.grant', next, bridge)).toMatchObject({ ok: false });
});

it('exposes the structured agent status only in the owner status result', async () => {
  access.stop();
  const status = { state: 'shared' as const, result: { state: 'none' as const }, continuation: { available: true as const } };
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle: { status: () => status, finish: async () => status, revoke(target) { createGuestStore(target).revoke(); } } });
  expect(await access.owner('guest.sessions.status', { ref })).not.toHaveProperty('agent');
  access.stop();
  const agent = vi.fn(() => ({ state: 'ready' as const, issue: 'network' as const }));
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, agent, lifecycle: { status: () => status, finish: async () => status, revoke(target) { createGuestStore(target).revoke(); } } });
  access.attach(bridge);
  const ownerStatus = await access.owner('guest.sessions.status', { ref });
  expect(ownerStatus).toMatchObject({ agent: { state: 'ready', issue: 'network' } });
  expect(guestBridgeMethodSchemas).not.toHaveProperty('guest.sessions.status');
  expect(JSON.stringify(await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge))).not.toContain('agent');
});

it('reports presence only for the current authenticated channel and resets it on teardown', async () => {
  access.stop();
  const status = { state: 'shared' as const, result: { state: 'none' as const }, continuation: { available: true as const } };
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle: { status: () => status, finish: async () => status, revoke(target) { createGuestStore(target).revoke(); } } });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ presence: 'disconnected' });
  const proof = await connectBrowser();
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ presence: 'connected' });
  for (const invalid of [{ ...proof, generation: proof.generation + 1 }, { ...proof, guestKey: Buffer.alloc(32, 2).toString('base64url') }]) {
    expect(await access.bridge('guest.peer.state', { ...invalid, connected: false }, bridge)).toMatchObject({ ok: false });
  }
  const next = { ...proof, channelId: 'channel-2' };
  await access.bridge('guest.peer.state', { ...next, connected: true }, bridge);
  await access.bridge('guest.peer.state', { ...proof, connected: false }, bridge);
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ presence: 'connected' });
  access.detach(bridge);
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ presence: 'disconnected' });
});

it('keeps active chat available without a browser policy', async () => {
  access.stop();
  const status = { state: 'shared' as const, result: { state: 'none' as const }, continuation: { available: true as const } };
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle: { status: () => status, finish: async () => status, revoke(target) { createGuestStore(target).revoke(); } } });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  const proof = await issue();
  await access.bridge('guest.admission.bind', proof, bridge);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.currentAdmission()!, key);
  const peer = { ...proof, channelId: 'channel-1' };
  expect(await access.bridge('guest.peer.state', { ...peer, connected: true }, bridge)).toEqual({ ok: true });
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ state: 'shared', presence: 'connected' });
  expect(await access.bridge('guest.browser.grant', peer, bridge)).toEqual({ ok: false, code: 'unavailable' });
  const next = { ...peer, channelId: 'channel-2' };
  expect(await access.bridge('guest.peer.state', { ...next, connected: true }, bridge)).toEqual({ ok: true });
  expect(await access.bridge('guest.peer.state', { ...peer, connected: false }, bridge)).toEqual({ ok: true });
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ state: 'shared', presence: 'connected' });
  expect(await access.bridge('guest.browser.grant', next, bridge)).toEqual({ ok: false, code: 'unavailable' });
  expect(await access.bridge('guest.chat.request', { ...proof, message: { type: 'guest.hello', protocol: 1 } }, bridge)).toMatchObject({ type: 'guest.capabilities' });
  expect(await access.bridge('guest.peer.state', { ...next, connected: false }, bridge)).toEqual({ ok: true });
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ state: 'shared', presence: 'disconnected' });
});

it('does not carry the previous invitation browser policy into its replacement', async () => {
  const old = await issueBrowser();
  const pending = access.owner('guest.invite.replace', invite());
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#replacement' }, bridge);
  await pending;
  const proof = { admissionId: data.admissionId, generation: data.generation, guestKey: key };
  await access.bridge('guest.admission.bind', proof, bridge);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.currentAdmission()!, key);
  const peer = { ...proof, channelId: 'channel-2' };
  await access.bridge('guest.peer.state', { ...peer, connected: true }, bridge);
  expect(await access.bridge('guest.browser.grant', peer, bridge)).toMatchObject({ ok: false });
  expect(await access.bridge('guest.peer.state', { ...old, connected: true }, bridge)).toMatchObject({ ok: false });
});

it.each(['guest.browser.grant', 'guest.browser.verify'] as const)('denies %s at actual RPC delivery after channel loss', async method => {
  const { handleGuestMessage } = await import('../methods/guest.js');
  const proof = await connectBrowser();
  const grant = await browserGrant(proof);
  const validate = access.validateDelivery.bind(access);
  vi.spyOn(access, 'validateDelivery').mockImplementationOnce(async (...args) => {
    await validate(...args);
    queueMicrotask(() => { access.detach(bridge); });
  });
  const sender = method === 'guest.browser.grant' ? bridge : { ...bridge, id: 'local', role: undefined };
  handleGuestMessage({ id: 93, method, params: method === 'guest.browser.grant' ? proof : { grant, pageId: 'page-1' } }, sender, access, () => false);
  await vi.waitFor(() => expect((events as unknown as Array<{ id?: number; result?: unknown }>).find(event => event.id === 93)).toMatchObject({ result: { ok: false, code: 'unavailable' } }));
});

it('keeps browser verification local and peer/grant methods on the authenticated Bridge only', async () => {
  const { handleGuestMessage } = await import('../methods/guest.js');
  let id = 110;
  for (const [role, methods] of [
    ['guest', ['guest.browser.verify']],
    [undefined, ['guest.peer.state', 'guest.browser.grant']],
    ['remote', ['guest.peer.state', 'guest.browser.grant', 'guest.browser.verify']],
  ] as const) {
    for (const method of methods) {
      handleGuestMessage({ id: ++id, method, params: {} }, { ...bridge, role }, access, () => false);
      expect(events.at(-1)).toMatchObject({ id, error: { code: 'unknown_method' } });
    }
  }
  const proof = await connectBrowser();
  await expect(access.bridge('guest.browser.grant', proof, { ...bridge, id: 'foreign' })).rejects.toThrow();
  await expect(access.bridge('guest.peer.state', { ...proof, connected: false }, { ...bridge, id: 'foreign' })).rejects.toThrow();
  expect(await browserGrant(proof)).toBeDefined();
});

it('shows no current invitation after Resume and issues a fresh link without reopening the old one', async () => {
  const old = await issue();
  await access.bridge('guest.admission.bind', old, bridge);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.currentAdmission()!, key);
  store.putAttachment({ id: 'old-file', storageKey: 'synthetic_old_file', size: 1, mime: 'text/plain' }, 'guest', store.currentAdmission()!, key);
  store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'old-message', text: 'Previous round', attachmentIds: ['old-file'] }, store.currentAdmission()!, key);
  const proof = store.currentAdmission()!;
  store.beginResultCapture(path.join(root, 'clone'));
  store.saveResultCapture(null);
  store.saveResult({ ...store.state().result, state: 'empty' });
  store.saveResultCleanup('done');
  store.resumeRound();
  expect(await access.owner('guest.invite.status', { ref })).toEqual({ state: 'none' });
  const fresh = await issue();
  expect(fresh.generation).toBe(Number(old.generation) + 1);
  expect(await access.bridge('guest.admission.check', old, bridge)).toMatchObject({ ok: false });
  expect(() => store.guestHistory(proof, key)).toThrow();
  expect(() => store.guestAttachment(proof, key, 'old-file')).toThrow();
  await access.bridge('guest.admission.bind', fresh, bridge);
  const current = store.currentAdmission()!;
  store.openShared(current, key);
  expect(store.guestHistory(current, key).map(m => m.text)).not.toContain('Previous round');
  expect(store.guestAttachment(current, key, 'old-file')).toBeNull();
});

it('keeps each guest link and route separate: list, presence, single revoke and close for everyone', async () => {
  access.stop();
  const stopPreview = vi.fn(async () => ({ state: 'stopped' as const }));
  const preview = { start: vi.fn(), stop: stopPreview, status: vi.fn() };
  const revokeGuest = vi.fn((target, admissionId: string) => { createGuestStore(target).revokeAdmission(admissionId); });
  const revoke = vi.fn(target => { createGuestStore(target).revoke(); });
  const status = vi.fn(() => ({ state: 'shared' as const, result: { state: 'none' as const }, continuation: { available: true } }));
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, preview: preview as never, lifecycle: { revoke, revokeGuest, status, finish: vi.fn(), reopen: vi.fn(), dismissTurn: vi.fn() } });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  const ann = await issueAs('Ann');
  await access.bridge('guest.admission.bind', ann, bridge);
  const store = createGuestStore(findGuestSession(ref)!);
  store.openShared(store.admission(ann.admissionId as string)!, key);
  const removedBefore = events.filter(e => e.event === 'guest.route.remove').length;
  const otherKey = Buffer.alloc(32, 2).toString('base64url');
  const bob = { ...(await issueAs('Bob')), guestKey: otherKey };
  // A second link leaves the first guest's route in place.
  expect(events.filter(e => e.event === 'guest.route.remove').length).toBe(removedBefore);
  await expect(access.owner('guest.invite.create', { ...invite(), guestName: 'ann' })).rejects.toMatchObject({ code: 'conflict', data: { reason: 'name_taken' } });
  expect(await access.bridge('guest.admission.bind', bob, bridge)).toMatchObject({ ok: true, state: 'active' });
  expect(await access.bridge('guest.peer.state', { ...ann, channelId: 'ann-channel', connected: true }, bridge)).toEqual({ ok: true });
  expect(await access.owner('guest.sessions.status', { ref })).toMatchObject({ presence: 'connected', guests: [
    { admissionId: ann.admissionId, guestName: 'Ann', state: 'active', presence: 'connected' },
    { admissionId: bob.admissionId, guestName: 'Bob', state: 'active', presence: 'disconnected' },
  ] });
  expect(await access.owner('guest.invite.revoke', { ref, admissionId: bob.admissionId })).toEqual({ ok: true });
  expect(revokeGuest).toHaveBeenCalledWith(findGuestSession(ref), bob.admissionId);
  expect(revoke).not.toHaveBeenCalled();
  expect(stopPreview).not.toHaveBeenCalled();
  expect(events.filter(e => e.event === 'guest.route.remove').map(e => e.data.admissionId)).toEqual([bob.admissionId]);
  expect(await access.bridge('guest.admission.check', bob, bridge)).toMatchObject({ ok: false });
  expect(await access.bridge('guest.admission.check', ann, bridge)).toMatchObject({ ok: true, state: 'active' });
  expect((await access.owner('guest.sessions.status', { ref }) as { guests: unknown[] }).guests).toHaveLength(1);
  await expect(access.owner('guest.invite.revoke', { ref, admissionId: 'missing-link' })).rejects.toMatchObject({ code: 'not_found' });
  // Without an id: the old «revoke» — access closes for everyone.
  expect(await access.owner('guest.invite.revoke', { ref })).toEqual({ ok: true });
  expect(revoke).toHaveBeenCalledOnce();
  expect(stopPreview).toHaveBeenCalledOnce();
  expect(createGuestStore(findGuestSession(ref)!).state().state).toBe('revoked');
  expect(await access.bridge('guest.admission.check', ann, bridge)).toMatchObject({ ok: false });
});
async function issueAs(guestName: string) {
  const pending = access.owner('guest.invite.create', { ...invite(), guestName });
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  return { admissionId: data.admissionId, generation: data.generation, guestKey: key };
}

it('forwards a restart of the guest agent and returns the round status with the agent state', async () => {
  access.stop();
  const restartGuest = vi.fn(async () => ref);
  const status = { state: 'prepared' as const, sharedSeq: null, closedSeq: null, trusted: true as const, result: { state: 'none' as const }, continuation: { available: true as const } };
  access = createGuestAccess({ sessions: { verifyGuest: vi.fn(), guestAvailability: vi.fn(), createGuest: vi.fn(), resumeGuest: vi.fn(), restartGuest }, lifecycle: { revoke: vi.fn(), status: () => status, finish: vi.fn(), reopen: vi.fn(), dismissTurn: vi.fn() }, agent: () => ({ state: 'ready' }) as never });
  expect(await access.owner('guest.sessions.restart', { ref })).toMatchObject({ trusted: true, agent: { state: 'ready' }, presence: 'disconnected' });
  expect(restartGuest).toHaveBeenCalledWith(ref);
  restartGuest.mockRejectedValueOnce(new HostError('conflict', 'Guest session unavailable'));
  await expect(access.owner('guest.sessions.restart', { ref })).rejects.toMatchObject({ code: 'conflict' });
});

it('reports a registration refusal at the Relay route limit of the Mac as guest_limit', async () => {
  const sessions: SessionRef[] = [];
  await updateMap(ref.projectPath, ref.workId, current => {
    for (let i = 0; i < 2; i++) sessions.push({ ...ref, sessionId: addSession(current, { provider: 'codex', label: `Synthetic ${i}`, task: '' }).id });
  });
  for (const session of sessions) registerPreparedGuestSession(session);
  const register = async (target: SessionRef, guestName: string) => {
    const pending = access.owner('guest.invite.create', { ...invite(), ref: target, guestName });
    const data = events.at(-1)!.data;
    await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
    await pending;
  };
  for (let i = 0; i < 8; i++) { await register(ref, `A${i}`); await register(sessions[0]!, `B${i}`); }
  const pending = access.owner('guest.invite.create', { ...invite(), ref: sessions[1]!, guestName: 'C' });
  const failure = expect(pending).rejects.toMatchObject({ code: 'conflict', data: { reason: 'guest_limit' } });
  await access.bridge('guest.route.failed', { requestId: events.at(-1)!.data.requestId, code: 'unavailable' }, bridge);
  await failure;
});

it('legacy replace without an id swaps the newest live link and leaves the other route alone', async () => {
  const ann = await issueAs('Ann');
  const bob = await issueAs('Bob');
  await access.owner('guest.invite.revoke', { ref, admissionId: bob.admissionId });
  const removed = events.filter(e => e.event === 'guest.route.remove').length;
  const pending = access.owner('guest.invite.replace', { ...invite(), guestName: 'Ann' });
  const data = events.at(-1)!.data;
  expect(events.filter(e => e.event === 'guest.route.remove').map(e => e.data.admissionId).slice(removed)).toEqual([ann.admissionId]);
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  expect(createGuestStore(findGuestSession(ref)!).admissions().map(a => a.admissionId)).toEqual([data.admissionId]);
});
