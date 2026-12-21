import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { GuestAdmission, GuestSessionRef } from '@parley/core';
import { createGuestLifecycle } from './lifecycle.js';
import { createWorksDelete } from '../methods/works.js';
import { createGuestConversation } from './conversation.js';
import { createGuestAccess } from './access.js';
import { guestTurnText, type GuestSend } from './turns.js';

let root: string;
let ref: GuestSessionRef;
const key = Buffer.alloc(32, 1).toString('base64url');
const ownerRef = () => ({ projectPath: ref.projectPath, workId: ref.workId, sessionId: ref.sessionId });
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-lifecycle-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
function fixture() {
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); store.openShared(proof, key);
  const deps = {
    refs: () => [ref], copyPath: () => path.join(root, 'clone'),
    cleanup: vi.fn(), stopWriters: vi.fn(async () => {}),
    interrupt: vi.fn(() => 'requested' as const),
    canContinue: () => true,
  };
  return { store, proof, deps, lifecycle: createGuestLifecycle(deps) };
}
function turn(store: ReturnType<typeof createGuestStore>, proof: GuestAdmission, author: 'owner' | 'guest') {
  const item = store.append({ author: { kind: author, name: author }, clientMsgId: `turn-${author}`, text: 'Synthetic task', attachmentIds: [], queued: true }, author === 'guest' ? proof : undefined, author === 'guest' ? key : undefined);
  store.beginTurn(item.seq); store.bindTurn(item.id, 'provider-prompt');
  return item;
}

it('owner status marks a trusted guest and leaves the field out otherwise', async () => {
  const { lifecycle } = fixture();
  expect(lifecycle.status(ownerRef())).not.toHaveProperty('trusted');
  await updateMap(ref.projectPath, ref.workId, m => { m.sessions.find(s => s.id === ref.sessionId)!.guestLaunch = { version: 1, copyId: 'guest-synthetic', mode: 'here', trusted: true }; });
  expect(lifecycle.status(ownerRef())).toMatchObject({ trusted: true });
});

it('owner status exposes the durable conversation boundaries without inventing presence', () => {
  const { store, lifecycle } = fixture();
  const shared = store.state();
  expect(lifecycle.status(ownerRef())).toMatchObject({ sharedSeq: shared.sharedSeq, closedSeq: null });
  lifecycle.revoke(ref);
  expect(lifecycle.status(ownerRef())).toMatchObject({ sharedSeq: shared.sharedSeq, closedSeq: store.state().closedSeq });
  expect(lifecycle.status(ownerRef())).not.toHaveProperty('presence');
});

it('blocks old admission and cancels queued guest work before cleanup and interrupt', async () => {
  const { store, proof, deps, lifecycle } = fixture();
  const active = turn(store, proof, 'guest');
  const waiting = store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'waiting', text: 'Queued', attachmentIds: [], queued: true }, proof, key);
  deps.cleanup.mockImplementation(() => {
    expect(() => store.resume(proof, key)).toThrow();
    expect(store.history().find(m => m.id === waiting.id)?.delivery).toBe('cancelled');
  });
  await lifecycle.revoke(ref);
  expect(deps.interrupt).toHaveBeenCalledWith(ref, active.id);
  expect(store.turns()[0]?.outcome).toBe('submitted');
  expect(lifecycle.status(ref)).toMatchObject({ state: 'revoked', interruption: { turnId: active.id, outcome: 'requested' } });
  expect(deps.stopWriters).not.toHaveBeenCalled();
});

it('does not interrupt the owner or a guest turn already finished during cleanup', async () => {
  const owner = fixture(); turn(owner.store, owner.proof, 'owner');
  await owner.lifecycle.revoke(ref);
  expect(owner.deps.interrupt).not.toHaveBeenCalled();
  owner.store.finishTurn('provider-prompt', 'Done', 'Agent');
  expect(() => owner.store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'private', text: 'Continue privately', attachmentIds: [], queued: true })).toThrow('revoked');
});

it('rechecks turn identity after cleanup before requesting interruption', async () => {
  const { store, proof, deps, lifecycle } = fixture(); turn(store, proof, 'guest');
  deps.cleanup.mockImplementation(() => { store.finishTurn('provider-prompt', 'Done', 'Agent'); });
  await lifecycle.revoke(ref);
  expect(deps.interrupt).not.toHaveBeenCalled();
});

it('does not accept private continuation when the send outcome is unknown', async () => {
  const { store, proof, lifecycle } = fixture();
  const active = turn(store, proof, 'guest');
  store.setTurnOutcome(active.id, 'unknown', true);
  await lifecycle.revoke(ref);
  expect(lifecycle.status(ref).continuation.available).toBe(false);
  const conversation = createGuestConversation({ send: async () => 'submitted', ownerName: () => 'Owner', agentName: () => 'Agent' });
  const access = createGuestAccess({ verifyPreparedFixture: () => {}, lifecycle, conversation });
  try {
    await expect(access.owner('guest.chat.request', { ref: ownerRef(), message: { type: 'chat.send', clientMsgId: 'private-rejected', text: 'Private', attachmentIds: [] } })).rejects.toMatchObject({ code: 'conflict' });
    expect(store.history().some(m => m.text === 'Private')).toBe(false);
  } finally { access.stop(); }
});

it('interrupts only the revoked turn when its submit proof arrives after revoke', async () => {
  const { store, proof, deps, lifecycle } = fixture();
  const input = store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'in-flight', text: 'Task', attachmentIds: [], queued: true }, proof, key);
  store.beginTurn(input.seq);
  await lifecycle.revoke(ref);
  expect(deps.interrupt).not.toHaveBeenCalled();
  expect(lifecycle.status(ref).continuation).toMatchObject({ available: false, reason: expect.stringContaining('uncertain') });
  store.bindTurn(input.id, 'late-submit');
  lifecycle.onTurnChanged(ref);
  expect(deps.interrupt).toHaveBeenCalledTimes(1);
  expect(deps.interrupt).toHaveBeenCalledWith(ref, input.id);
  store.setTurnOutcome(input.id, 'interrupted');
  expect(() => store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'private-next', text: 'Private', attachmentIds: [], queued: true })).toThrow('revoked');
  lifecycle.onTurnChanged(ref);
  expect(deps.interrupt).toHaveBeenCalledTimes(1);
});

it('closes the durable write gate before stopping and keeps recoverable state when stop cannot prove safety', async () => {
  const { store, proof, deps, lifecycle } = fixture();
  const capture = vi.fn(async () => ({ state: 'empty' as const }));
  deps.stopWriters.mockImplementation(async () => {
    expect(store.state().state).toBe('closed');
    expect(() => store.resume(proof, key)).toThrow();
    expect(() => store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'late', text: 'late', attachmentIds: [], queued: true })).toThrow();
    throw new Error('reaper failed');
  });
  expect(await lifecycle.withStoppedWriters(ref, capture)).toMatchObject({ state: 'recoverable', error: expect.any(String) });
  expect(capture).not.toHaveBeenCalled();
  expect(store.history().length).toBeGreaterThan(0);
  expect(lifecycle.status(ref).result).not.toHaveProperty('copyPath');
});

it('still stops writers when attachment cleanup throws, retaining a recoverable result', async () => {
  const { store, deps, lifecycle } = fixture();
  deps.cleanup.mockImplementation(() => { throw new Error('Synthetic unreadable manifest'); });
  const capture = vi.fn(async () => ({ state: 'empty' as const }));
  expect(await lifecycle.withStoppedWriters(ref, capture)).toMatchObject({ state: 'recoverable', error: 'cleanup-incomplete' });
  expect(deps.stopWriters).toHaveBeenCalledWith(ref);
  expect(capture).not.toHaveBeenCalled();
  expect(store.state().state).toBe('closed');
});

it('preserves a completed result and reports failure when writers cannot be proved stopped on retry', async () => {
  const { store, deps, lifecycle } = fixture();
  store.beginResultCapture(path.join(root, 'clone'));
  store.saveResultCapture(null);
  store.saveResult({ ...store.state().result, state: 'empty' });
  store.saveResultCleanup('done');
  deps.stopWriters.mockRejectedValue(new Error('Synthetic reaper failure'));
  const capture = vi.fn(async () => ({ state: 'empty' as const }));
  await expect(lifecycle.withStoppedWriters(ref, capture)).rejects.toMatchObject({ code: 'conflict', data: { reason: 'writers-not-stopped' } });
  expect(store.state().result).toMatchObject({ state: 'empty', cleanup: 'done' });
  expect(capture).not.toHaveBeenCalled();
});

it('rechecks writers after a Host restart without replay or guest access', async () => {
  const { store, deps, lifecycle, proof } = fixture(); turn(store, proof, 'guest');
  store.beginResultCapture(path.join(root, 'clone'));
  closeWorkDb();
  const restarted = createGuestLifecycle(deps);
  await restarted.recover();
  const recovered = createGuestStore(ref);
  expect(recovered.state().result.state).toBe('recoverable');
  expect(recovered.turns()[0]?.outcome).toBe('unknown');
  expect(() => recovered.resume(proof, key)).toThrow();
  expect(deps.interrupt).not.toHaveBeenCalled();
  const capture = vi.fn(async () => ({ state: 'empty' as const }));
  await restarted.withStoppedWriters(ref, capture);
  expect(deps.stopWriters).toHaveBeenCalledWith(ref);
  expect(capture).toHaveBeenCalledOnce();
  expect(lifecycle.status(ref).continuation.available).toBe(false);
});

it('rejects an opaque reference to a replaced instance', () => {
  const { lifecycle, store } = fixture(); store.delete();
  registerPreparedGuestSession(ref);
  expect(() => lifecycle.status(ref)).toThrow();
});

it('rejects workspace deletion while the guest result has not been preserved', async () => {
  fixture();
  await expect(createWorksDelete()({ projectPath: ref.projectPath, workId: ref.workId }, {} as never)).rejects.toMatchObject({ code: 'conflict' });
  expect(createGuestStore(ref).state().result.state).toBe('none');
});

it('cancels the queued owner message after revoke even after a proved guest interruption', async () => {
  const { store, proof, lifecycle, deps } = fixture();
  const send = vi.fn<GuestSend>(async () => 'submitted');
  const conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent' });
  conversation.onBound(ref, proof, key);
  const guest = { proof, guestKey: key };
  await conversation.request(ref, { type: 'chat.send', clientMsgId: 'active-guest', text: 'Task', attachmentIds: [] }, guest);
  const input = send.mock.calls[0]![1];
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'guest-active', prompt: guestTurnText(input) });
  await conversation.request(ref, { type: 'chat.send', clientMsgId: 'queued-owner', text: 'Private continuation', attachmentIds: [] });
  lifecycle.revoke(ref);
  expect(deps.interrupt).toHaveBeenCalledWith(ref, input.id);
  expect(lifecycle.status(ref).continuation.available).toBe(false);
  conversation.onHook(ref, { hook_event_name: 'StopFailure', prompt_id: 'guest-active' });
  expect(store.queue()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(lifecycle.status(ref)).toMatchObject({ interruption: { outcome: 'interrupted' }, continuation: { available: false } });
  expect(() => store.guestHistory(proof, key)).toThrow();
});

it('rejects private owner RPC after revoke while keeping history readable', async () => {
  const { store, proof, lifecycle } = fixture();
  const send = vi.fn<GuestSend>(async () => 'submitted');
  const conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent' });
  lifecycle.revoke(ref);
  const verifyGuest = vi.fn(async () => { throw new Error('Guest admission was revoked'); });
  const access = createGuestAccess({ sessions: { verifyGuest, guestAvailability: vi.fn(), createGuest: vi.fn() }, lifecycle, conversation });
  try {
    await expect(access.owner('guest.chat.request', { ref: ownerRef(), message: { type: 'chat.send', clientMsgId: 'private-owner', text: 'Continue privately', attachmentIds: [] } })).rejects.toMatchObject({ code: 'conflict' });
    expect(await access.owner('guest.chat.request', { ref: ownerRef(), message: { type: 'chat.history', afterSeq: 0, limit: 100 } })).toMatchObject({ type: 'chat.history' });
    expect(verifyGuest).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(() => store.guestHistory(proof, key)).toThrow();
  } finally { access.stop(); }
});

it('expiry ends only the link: the running guest turn, the queue and the round stay', () => {
  const { store, proof, lifecycle, deps } = fixture();
  const active = turn(store, proof, 'guest');
  store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'expiry-owner', text: 'Queued before expiry', attachmentIds: [], queued: true });
  vi.spyOn(Date, 'now').mockReturnValue(proof.expiresAt + 1);
  try {
    expect(lifecycle.status(ref)).toMatchObject({ state: 'shared' });
    expect(store.queue()).toHaveLength(2);
    expect(store.turns()[0]).toMatchObject({ id: active.id, outcome: 'submitted' });
    expect(deps.interrupt).not.toHaveBeenCalled();
    // A later explicit «close access for everyone» still interrupts the guest turn once.
    lifecycle.revoke(ref);
    lifecycle.revoke(ref);
    expect(deps.interrupt).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); }
});

it('revoking one guest interrupts only that guest turn and leaves the other guest and the round', () => {
  const { store, proof, lifecycle, deps } = fixture();
  const otherKey = Buffer.alloc(32, 2).toString('base64url');
  const other = store.issue({ guestName: 'Other', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(other, otherKey); store.openShared(other, otherKey);
  const active = turn(store, proof, 'guest');
  const mine = store.append({ author: { kind: 'guest', name: 'x' }, clientMsgId: 'other-1', text: 'Mine', attachmentIds: [], queued: true }, other, otherKey);
  // Revoking the guest that is not speaking leaves the running turn alone.
  lifecycle.revokeGuest(ref, other.admissionId);
  expect(deps.interrupt).not.toHaveBeenCalled();
  expect(store.history().find(m => m.id === mine.id)!.delivery).toBe('cancelled');
  expect(store.turns()[0]).toMatchObject({ id: active.id, outcome: 'submitted' });
  expect(() => store.resume(other, otherKey)).toThrow('admission-denied');
  expect(store.resume(proof, key).admissionId).toBe(proof.admissionId);
  // Revoking the speaking guest interrupts its turn only.
  lifecycle.revokeGuest(ref, proof.admissionId);
  expect(deps.interrupt).toHaveBeenCalledWith(ref, active.id);
  expect(lifecycle.status(ref)).toMatchObject({ state: 'shared', interruption: { turnId: active.id, outcome: 'requested' } });
  expect(deps.cleanup).not.toHaveBeenCalled();
});

it('restart recovery ends the links, keeps the round, and the owner settles the unknown delivery', async () => {
  const { store, proof, lifecycle } = fixture();
  const resumeQueue = vi.fn();
  const deps = { refs: () => [ref], copyPath: () => path.join(root, 'clone'), cleanup: vi.fn(), stopWriters: vi.fn(async () => {}), interrupt: vi.fn(() => 'requested' as const), canContinue: () => true, resumeQueue };
  const restarted = createGuestLifecycle(deps);
  const active = turn(store, proof, 'guest');
  await restarted.recover();
  expect(store.state()).toMatchObject({ state: 'shared', closedSeq: null });
  expect(store.admissions()).toEqual([]);
  expect(() => store.resume(proof, key)).toThrow('admission-denied');
  expect(restarted.status(ref)).toMatchObject({ interruption: { turnId: active.id, outcome: 'unknown' }, continuation: { available: false } });
  const waiting = store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'after-restart', text: 'Next', attachmentIds: [], queued: true });
  expect(() => store.beginTurn(waiting.seq)).toThrow('queue-conflict');
  expect(() => restarted.dismissTurn(ownerRef(), waiting.id)).toThrow();
  expect(restarted.dismissTurn(ownerRef(), active.id)).toMatchObject({ state: 'shared', interruption: { turnId: active.id, outcome: 'interrupted' }, continuation: { available: true } });
  expect(resumeQueue).toHaveBeenCalledWith(ref);
  expect(store.beginTurn(waiting.seq)).toMatchObject({ id: waiting.id });
  expect(lifecycle.status(ref).state).toBe('shared');
});

it('reopens a round closed for everyone with the same history boundary', () => {
  const { store, lifecycle } = fixture();
  const sharedSeq = store.state().sharedSeq;
  lifecycle.revoke(ref);
  expect(lifecycle.status(ref)).toMatchObject({ state: 'revoked', closedSeq: expect.any(Number) });
  expect(lifecycle.reopen(ownerRef())).toMatchObject({ state: 'shared', sharedSeq, closedSeq: null, continuation: { available: true } });
  expect(() => lifecycle.reopen(ownerRef())).toThrow('cannot be reopened');
});

it('keeps a delivery uncertain while the same process may still hold its paste', async () => {
  const { store } = fixture();
  let blocked = true;
  const resumeQueue = vi.fn();
  const lifecycle = createGuestLifecycle({ refs: () => [ref], copyPath: () => path.join(root, 'clone'), cleanup: vi.fn(), stopWriters: vi.fn(async () => {}),
    interrupt: vi.fn(() => 'requested' as const), canContinue: () => true, resumeQueue, senderBlocked: () => blocked });
  const owner = store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'stuck', text: 'Stuck', attachmentIds: [], queued: true });
  store.beginTurn(owner.seq); store.setTurnOutcome(owner.id, 'unknown');
  // The owner's own uncertain delivery is named for Dismiss, not only the last guest's.
  expect(lifecycle.status(ref).uncertainTurnId).toBe(owner.id);
  expect(() => lifecycle.dismissTurn(ownerRef(), owner.id)).toThrow('may still hold');
  expect(store.history().find(m => m.id === owner.id)!.delivery).toBe('unknown');
  expect(resumeQueue).not.toHaveBeenCalled();
  // A new process frees its sender; the record is settled and the queue resumes.
  blocked = false;
  expect(lifecycle.dismissTurn(ownerRef(), owner.id)).toMatchObject({ continuation: { available: true } });
  expect(resumeQueue).toHaveBeenCalledWith(ref);
  blocked = true;
  expect(lifecycle.status(ref).continuation).toMatchObject({ available: false });
});
