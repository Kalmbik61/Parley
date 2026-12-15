import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, findGuestSession, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { Client } from '../client.js';
import { createGuestAccess } from './access.js';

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
async function issue() {
  const pending = access.owner('guest.invite.create', invite());
  const data = events.at(-1)!.data;
  await access.bridge('guest.route.registered', { requestId: data.requestId, admissionId: data.admissionId, generation: data.generation, routeId: data.routeId, url: 'https://guest.example.test/#secret' }, bridge);
  await pending;
  return { admissionId: data.admissionId, generation: data.generation, guestKey: key };
}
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
