import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, findGuestSession, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { Client } from '../client.js';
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
afterEach(async () => { access.stop(); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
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
  expect(await access.owner('guest.sessions.finish', { ref })).toEqual(status);
  expect(finish).toHaveBeenCalledOnce();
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

it.each(['settings', 'terminal', 'expiry'] as const)('runs lifecycle cleanup on %s while blocking the old admission first', async mode => {
  access.stop();
  const revoke = vi.fn(target => { createGuestStore(target).revoke(); });
  access = createGuestAccess({ timeoutMs: 30, verifyPreparedFixture: () => {}, lifecycle: { revoke, status: vi.fn(), finish: vi.fn() } });
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  await issue();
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
    access = createGuestAccess({ verifyPreparedFixture: () => {}, lifecycle: { revoke, status: vi.fn(), finish: vi.fn() } });
    await vi.advanceTimersByTimeAsync(60001);
    vi.useRealTimers();
  }
  expect(revoke).toHaveBeenCalledWith(findGuestSession(ref));
  expect(createGuestStore(findGuestSession(ref)!).state().state).toBe('revoked');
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
  expect(request).toHaveBeenLastCalledWith(prepared, message);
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
  expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'revoked' });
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
it('expires and cancels guest queued work even with the Bridge disconnected', async () => {
  const pending = access.owner('guest.invite.create', { ...invite(), expiresAt: Date.now() + 60 });
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  const store = createGuestStore(findGuestSession(ref)!);
  const proof = { admissionId: data.admissionId, generation: data.generation, guestKey: key };
  await access.bridge('guest.admission.bind', proof, bridge);
  const admission = store.currentAdmission()!;
  store.openShared(admission, key);
  store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'queued', text: 'Synthetic', attachmentIds: [], queued: true }, admission, key);
  access.detach(bridge);
  await vi.waitFor(async () => {
    expect(await access.owner('guest.invite.status', { ref })).toMatchObject({ state: 'expired' });
    expect(store.queue()).toEqual([]);
  }, { timeout: 1000, interval: 10 });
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
