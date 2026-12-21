import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb, WORK_DB_FILE } from './db.js';
import { addSession } from './map.js';
import { createWork, readMap, updateMap, insertMigratedMap, deleteWorkFiles, workPaths, onMapWritten, type MapWrittenEvent } from './store.js';
import { deleteSession } from './launch.js';
import { createGuestStore, registerPreparedGuestSession, findGuestSession, findGuestAdmission, listBoundGuestRoutes } from './guest-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let root: string;
let project: string;
let ref: { projectPath: string; workId: string; sessionId: string };
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-guest-store-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  const map = await createWork(project, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(project, map.work.id, current => {
    sessionId = addSession(current, { provider: 'codex', label: 'Synthetic', task: '' }).id;
  });
  ref = { projectPath: project, workId: map.work.id, sessionId };
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
it('requires explicit preparation on a real session and preserves it through map upserts', async () => {
  expect(() => createGuestStore({ ...ref, instanceId: 'invented' }).issue({ guestName: 'Guest', expiresAt: Date.now() + 10000, webOrigin: 'https://guest.example.test' })).toThrow();
  const prepared = registerPreparedGuestSession(ref);
  const store = createGuestStore(prepared);
  store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'private-1', text: 'Private', attachmentIds: [] });
  await updateMap(project, ref.workId, map => { map.sessions[0]!.label = 'Renamed'; });
  expect(store.history()).toHaveLength(1);
  expect((await readMap(project, ref.workId)).sessions[0]!.guest).toEqual({ state: 'prepared' });
  completeEmptyResult(store);
  await updateMap(project, ref.workId, map => { map.sessions = []; });
  expect(() => store.history()).toThrow();
  expect(workDb().prepare('SELECT * FROM guest_messages').all()).toEqual([]);
});

const key = Buffer.alloc(32, 1).toString('base64url');
const otherKey = Buffer.alloc(32, 2).toString('base64url');
const invitation = () => ({ guestName: 'Synthetic guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
const ownerMessage = (clientMsgId: string, queued = false) => ({ author: { kind: 'owner' as const, name: 'Owner' }, clientMsgId, text: clientMsgId, attachmentIds: [], queued });
const setup = () => {
  const prepared = registerPreparedGuestSession(ref);
  const store = createGuestStore(prepared);
  return { prepared, store };
};
function completeEmptyResult(store: ReturnType<typeof createGuestStore>) {
  store.beginResultCapture('synthetic-copy');
  store.saveResult({ ...store.saveResultCapture(null), state: 'empty' });
  store.saveResultCleanup('done');
}

it.each(['session', 'workspace', 'map'] as const)('refuses direct %s deletion until the guest result and cleanup are durable', async target => {
  const { prepared } = setup();
  const marker = path.join(workPaths(project, ref.workId).dir, 'synthetic-retained-result');
  await writeFile(marker, 'synthetic result');
  const remove = () => target === 'session' ? deleteSession(project, ref.workId, ref.sessionId)
    : target === 'workspace' ? deleteWorkFiles(project, ref.workId)
      : updateMap(project, ref.workId, map => { map.sessions = []; });
  await expect(remove()).rejects.toThrow('guest-result-pending');
  expect(findGuestSession(ref)).toEqual(prepared);
  closeWorkDb();
  const reopened = createGuestStore(prepared);
  const captured = reopened.beginResultCapture('synthetic-copy');
  const empty = reopened.saveResultCapture(null);
  reopened.saveResult({ ...captured, ...empty, state: 'empty' });
  await expect(remove()).rejects.toThrow('guest-result-pending');
  expect((await lstat(marker)).isFile()).toBe(true);
  reopened.saveResultCleanup('done');
  await remove();
  expect(findGuestSession(ref)).toBeNull();
});

it('allows normal session deletion and failed G08 creation before preparation', async () => {
  await updateMap(project, ref.workId, map => { map.sessions[0]!.guest = { state: 'prepared' }; });
  await deleteSession(project, ref.workId, ref.sessionId);
  expect((await readMap(project, ref.workId)).sessions).toEqual([]);
  await deleteWorkFiles(project, ref.workId);
});

it.each(['session', 'workspace', 'map'] as const)('retains an unregistered Host attempt on direct %s deletion', async target => {
  await updateMap(project, ref.workId, map => {
    map.sessions[0]!.guest = { state: 'closed' };
    map.sessions[0]!.guestLaunch = { version: 1, copyId: 'guest-00000000-0000-4000-8000-000000000000', base: 'a'.repeat(40) };
  });
  const remove = () => target === 'session' ? deleteSession(project, ref.workId, ref.sessionId)
    : target === 'workspace' ? deleteWorkFiles(project, ref.workId)
      : updateMap(project, ref.workId, map => { map.sessions = []; });
  await expect(remove()).rejects.toThrow('guest-result-pending');
});

it('registers recovery closed atomically and rejects a changed preparation or a duplicate copy', async () => {
  const copyId = `guest-${randomUUID()}`;
  await updateMap(project, ref.workId, map => {
    map.sessions[0]!.guest = { state: 'prepared' };
    map.sessions[0]!.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) };
  });
  const session = (await readMap(project, ref.workId)).sessions[0]!;
  const recovery = { instanceId: randomUUID(), session };
  await updateMap(project, ref.workId, map => { map.sessions[0]!.task = 'changed'; });
  expect(() => registerPreparedGuestSession(ref, recovery)).toThrow('preparation-changed');
  await updateMap(project, ref.workId, map => {
    map.sessions[0]!.task = session.task;
    const duplicate = addSession(map, { provider: 'codex', label: '', task: '' });
    duplicate.guestLaunch = session.guestLaunch;
  });
  expect(() => registerPreparedGuestSession(ref, recovery)).toThrow('copy-conflict');
  await updateMap(project, ref.workId, map => { delete map.sessions[1]!.guestLaunch; });
  const prepared = registerPreparedGuestSession(ref, recovery);
  expect(prepared.instanceId).toBe(recovery.instanceId);
  const store = createGuestStore(prepared);
  expect(store.state()).toMatchObject({ state: 'closed', result: { state: 'none', preparedRecovery: true } });
  expect(() => store.issue(invitation())).toThrow();
});

it('reopens the transaction handle after a database close while workspace deletion waits for a lock', async () => {
  const { prepared } = setup();
  const other = new Database(path.join(root, 'home', WORK_DB_FILE));
  other.exec('BEGIN IMMEDIATE');
  const pending = deleteWorkFiles(project, ref.workId, { lockTimeoutMs: 1000 });
  closeWorkDb();
  other.exec('ROLLBACK');
  other.close();
  await expect(pending).rejects.toThrow('guest-result-pending');
  expect(findGuestSession(ref)).toEqual(prepared);
});

it('persists turn identity, refuses prompt collisions and keeps late private replies private', () => {
  const { prepared, store } = setup();
  const privateMessage = store.append(ownerMessage('preparation', true));
  store.beginTurn(privateMessage.seq);
  store.bindTurn(privateMessage.id, 'provider-private');
  store.finishTurn('provider-private', 'Private answer', 'Agent');
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const first = store.append(ownerMessage('public', true));
  store.beginTurn(first.seq);
  expect(() => store.bindTurn(first.id, 'provider-private')).toThrow('prompt-conflict');
  store.bindTurn(first.id, 'provider-public');
  expect(store.finishTurn('provider-private', 'late secret', 'Agent')?.text).toBe('Private answer');
  store.finishTurn('provider-public', 'Public answer', 'Agent');
  closeWorkDb();
  const reopened = createGuestStore(prepared);
  expect(reopened.turns().map(t => t.promptId)).toEqual(['provider-private', 'provider-public']);
  expect(reopened.guestHistory(a, key).map(m => m.text)).toEqual([`${a.guestName} joined`, 'public', 'Public answer']);
});

it('retains unknown delivery without replay and rejects references to a late private answer', () => {
  const { prepared, store } = setup();
  store.recordPrivatePrompt('private', 'Private prompt');
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const late = store.finishTurn('private', 'Late private answer', 'Agent')!;
  expect(store.guestHistory(a, key).map(m => m.text)).not.toContain(late.text);
  expect(() => store.append({ ...ownerMessage('quote'), author: { kind: 'guest', name: 'forged' }, replyTo: late.id }, a, key)).toThrow('reply-missing');
  const sent = store.append(ownerMessage('uncertain', true));
  store.beginTurn(sent.seq); store.setTurnOutcome(sent.id, 'unknown');
  closeWorkDb();
  const reopened = createGuestStore(prepared);
  expect(reopened.turns().at(-1)).toMatchObject({ id: sent.id, outcome: 'unknown', promptId: null });
  expect(reopened.append(ownerMessage('uncertain', true)).id).toBe(sent.id);
  expect(() => reopened.beginTurn(sent.seq)).toThrow('queue-conflict');
});

it('preserves embedded NUL as message data and deduplicates its complete text', () => {
  const { store } = setup();
  const input = { ...ownerMessage('nul-data'), text: 'before\u0000after' };
  const accepted = store.append(input);
  expect(store.history()[0]!.text).toBe(input.text);
  expect(store.append(input)).toEqual(accepted);
  expect(() => store.append({ ...input, text: 'before\u0000other' })).toThrow('idempotency-conflict');
});

it('revalidates a queued guest against its own link at the durable delivery boundary', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const queued = store.append({ ...ownerMessage('expired-queue', true), author: { kind: 'guest', name: 'Guest' } }, a, key);
  const expired = createGuestStore(prepared, { now: () => a.expiresAt });
  expect(() => expired.beginTurn(queued.seq)).toThrow('admission-denied');
  expect(store.turns()).toEqual([]);
  // The Host queue cancels it on refusal; the round itself stays open.
  expect(store.queue().map(m => m.id)).toEqual([queued.id]);
  expect(store.state().state).toBe('shared');
});

it('rejects lone UTF-16 surrogates before persistence and keeps valid pairs', () => {
  const { store } = setup();
  for (const text of ['\ud800', '\udfff', 'before\ud800after']) expect(() => store.append({ ...ownerMessage('invalid-unicode'), text })).toThrow('invalid-message');
  const input = { ...ownerMessage('valid-unicode'), text: 'emoji \ud83d\ude00\u0000end' };
  expect(store.append(input).text).toBe(input.text);
  expect(store.append(input).text).toBe(input.text);
});

it('projects durable delivery in history and duplicate acceptance without replaying turns', () => {
  const { store } = setup();
  const input = ownerMessage('delivery', true);
  const accepted = store.append(input);
  expect(accepted).toMatchObject({ delivery: 'queued' });
  store.beginTurn(accepted.seq);
  expect(store.history()[0]).toMatchObject({ delivery: 'sending' });
  store.setTurnOutcome(accepted.id, 'unknown');
  expect(store.append(input)).toMatchObject({ id: accepted.id, delivery: 'unknown' });
  store.bindTurn(accepted.id, 'provider');
  expect(store.history()[0]).toMatchObject({ delivery: 'submitted' });
  store.finishTurn('provider', 'final', 'Agent');
  expect(store.append(input)).toMatchObject({ id: accepted.id, delivery: 'done' });
});

it('keeps a proved submit when the sender later reports an ambiguous result', () => {
  const { store } = setup();
  const input = store.append(ownerMessage('proved-submit', true));
  store.beginTurn(input.seq); store.bindTurn(input.id, 'provider');
  store.setTurnOutcome(input.id, 'unknown');
  expect(store.history()[0]).toMatchObject({ delivery: 'submitted' });
});

it('separates create and replacement, rejects ordinary forged map flags and validates metadata', async () => {
  await updateMap(project, ref.workId, map => { Object.assign(map.sessions[0]!, { guest: { state: 'prepared', url: 'synthetic-private-url', admissionId: 'private-admission' } }); });
  expect((await readMap(project, ref.workId)).sessions[0]!.guest).toEqual({ state: 'prepared' });
  expect(findGuestSession(ref)).toBeNull();
  const { store } = setup();
  expect(() => registerPreparedGuestSession(ref)).toThrow();
  expect(() => registerPreparedGuestSession({ ...ref, sessionId: 'missing' })).toThrow('session-missing');
  expect(() => store.issue(invitation(), 'replace')).toThrow('invitation-conflict');
  for (const webOrigin of ['http://guest.example.test', 'https://guest.example.test/', 'https://user:pass@guest.example.test', 'https://*.example.test']) {
    expect(() => store.issue({ ...invitation(), webOrigin })).toThrow('invalid-origin');
  }
  const first = store.issue(invitation());
  expect(() => store.issue(invitation())).toThrow('name-taken');
  expect(() => store.issue({ ...invitation(), guestName: 'SYNTHETIC GUEST' })).toThrow('name-taken');
  const second = store.issue(invitation(), 'replace');
  expect(second.generation).toBe(2);
  expect(second.routeId).not.toBe(first.routeId);
  expect(findGuestAdmission(first.admissionId, 1)!.admission.state).toBe('replaced');
  expect(() => store.bind(first, key)).toThrow('admission-denied');
  expect(store.bind(second, key).firstBinding).toBe(true);
  expect(store.bind(second, key).firstBinding).toBe(false);
  expect(() => store.issue(invitation(), 'replace')).toThrow();
  expect(() => store.bind(second, otherKey)).toThrow('key-denied');
  const third = store.issue({ ...invitation(), guestName: 'Other guest' });
  expect(third.generation).toBe(3);
  expect(() => store.issue({ ...invitation(), guestName: 'Third' }, 'replace', second.admissionId)).toThrow('already-bound');
  const fourth = store.issue({ ...invitation(), guestName: 'Other guest' }, 'replace', third.admissionId);
  expect(findGuestAdmission(third.admissionId, 3)!.admission.state).toBe('replaced');
  expect(store.admissions().map(a => a.admissionId)).toEqual([second.admissionId, fourth.admissionId]);
});

it('reports every guest state change of this process to map subscribers, and nothing else', () => {
  const events: MapWrittenEvent[] = [];
  const off = onMapWritten(event => { events.push(event); });
  try {
    const { store } = setup();
    expect(events).toHaveLength(1);
    store.issue(invitation());
    expect(events).toHaveLength(2);
    store.append(ownerMessage('private'));
    expect(events).toHaveLength(2);
    store.revoke();
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ projectPath: ref.projectPath, workId: ref.workId, prevVersion: events[1]!.version });
    expect(events[2]!.version).toBeGreaterThan(events[1]!.version);
  } finally { off(); }
});

it('checks all admission fields, key encoding, revoke and expiration at commit; rolls bind back', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation());
  for (const proof of [{ ...a, generation: 2 }, { ...a, routeId: 'wrong' }, { ...a, expiresAt: a.expiresAt + 1 }, { ...a, webOrigin: 'https://other.example.test' }]) {
    expect(() => store.gate(proof, key)).toThrow('admission-denied');
  }
  expect(() => store.bind(a, key.slice(0, -1) + 'B')).toThrow('invalid-key');
  let ticks = 0;
  const expiring = createGuestStore(prepared, { now: () => ++ticks === 1 ? a.expiresAt - 1 : a.expiresAt });
  expect(() => expiring.bind(a, key)).toThrow('admission-denied');
  expect(store.currentAdmission()!.guestKey).toBeNull();
  expect(store.state().state).toBe('issued');
  expect(listBoundGuestRoutes()).toEqual([]);
  store.revoke();
  expect(() => store.bind(a, key)).toThrow('revoked');
  expect(() => store.issue(invitation(), 'replace')).toThrow('revoked');
});

it('binds once through independent DB handles and serializes against revocation', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation());
  const db2 = new Database(path.join(root, 'home', WORK_DB_FILE));
  db2.exec('PRAGMA foreign_keys = ON');
  try {
    store.bind(a, key);
    expect(db2.prepare('SELECT guest_key FROM guest_admissions WHERE admission_id = ?').get(a.admissionId)!.guest_key).toBe(key);
    expect(() => createGuestStore(prepared).bind(a, otherKey)).toThrow('key-denied');
    db2.prepare("UPDATE guest_admissions SET state = 'revoked' WHERE admission_id = ?").run(a.admissionId);
    expect(() => store.resume(a, key)).toThrow('admission-denied');
  } finally { db2.close(); }
});

it('opens one boundary after the private queue, paginates, and preserves preparation after final revoke', () => {
  const { store } = setup();
  const privateMessage = store.append(ownerMessage('private', true));
  const a = store.issue(invitation());
  store.bind(a, key);
  expect(store.history(0, 100, 'guest')).toEqual([]);
  expect(() => store.openShared(a, key)).toThrow('private-queue-pending');
  store.setQueue(privateMessage.seq, 'queued', 'running');
  expect(() => store.openShared(a, key)).toThrow('private-queue-pending');
  store.setQueue(privateMessage.seq, 'running', 'done');
  expect(store.openShared(a, key)).toBe(2);
  expect(store.openShared(a, key)).toBe(2);
  const first = store.append(ownerMessage('shared-1'));
  store.append({ ...ownerMessage('guest-1'), author: { kind: 'guest', name: 'Forged owner' } }, a, key);
  expect(store.history(0, 1, 'guest')[0]!.seq).toBe(2);
  expect(store.history(first.seq, 100, 'guest')[0]!.author).toEqual({ kind: 'guest', name: a.guestName });
  store.revoke();
  const closed = store.state().closedSeq;
  store.revoke();
  expect(() => store.append(ownerMessage('private-after'))).toThrow('revoked');
  expect(store.state().closedSeq).toBe(closed);
  expect(store.history(0, 100, 'guest').map(m => m.text)).toEqual([`${a.guestName} joined`, 'shared-1', 'guest-1', 'Guest access ended']);
  expect(store.history().map(m => m.text)).toContain('private');
  expect(() => store.resume(a, key)).toThrow('revoked');
});

it('allocates sequence and message atomically, detects conflicting retries and rejects overload before acceptance', () => {
  const { prepared, store } = setup();
  const bounded = createGuestStore(prepared, { maxQueued: 1 });
  const first = bounded.append(ownerMessage('one', true));
  expect(bounded.append(ownerMessage('one', true))).toEqual(first);
  expect(() => bounded.append({ ...ownerMessage('one'), text: 'different' })).toThrow('idempotency-conflict');
  expect(() => bounded.append(ownerMessage('two', true))).toThrow('queue-full');
  workDb().exec("CREATE TEMP TRIGGER fail_message AFTER INSERT ON guest_messages BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  expect(() => store.append(ownerMessage('failure'))).toThrow('synthetic failure');
  workDb().exec('DROP TRIGGER fail_message');
  expect(store.append(ownerMessage('after-failure')).seq).toBe(2);
  expect(store.history()).toHaveLength(2);
  expect(() => store.history(-1)).toThrow('invalid-page');
  expect(() => store.history(0, 101)).toThrow('invalid-page');
});

it('scopes attachments to sender and published history; never accepts a filesystem path as a storage key', () => {
  const { store } = setup();
  const privateFile = { id: 'private-file', mime: 'text/plain', size: 3, storageKey: 'synthetic_private' };
  store.putAttachment(privateFile, 'owner');
  store.append({ ...ownerMessage('private'), attachmentIds: [privateFile.id] });
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  expect(store.attachment(privateFile.id, 'guest')).toBeNull();
  expect(() => store.putAttachment({ ...privateFile, storageKey: '/tmp/private' }, 'owner')).toThrow('invalid-attachment');
  const guestFile = { ...privateFile, id: 'guest-file', storageKey: 'synthetic_guest' };
  store.putAttachment(guestFile, 'guest', a, key);
  expect(() => store.append({ ...ownerMessage('wrong-owner'), attachmentIds: [guestFile.id] })).toThrow('attachment-missing');
  expect(store.attachment(guestFile.id, 'guest')).toBeNull();
  store.append({ ...ownerMessage('guest'), author: { kind: 'guest', name: 'Guest' }, attachmentIds: [guestFile.id] }, a, key);
  expect(store.attachment(guestFile.id, 'guest')).toEqual(guestFile);
  expect(() => store.putAttachment({ ...guestFile, size: 4 }, 'guest', a, key)).toThrow('attachment-conflict');
  expect(() => store.append({ ...ownerMessage('missing'), attachmentIds: ['missing'] })).toThrow('attachment-missing');
});

it('checkpoints the capture date, commit and cleanup independently across restart', () => {
  const { prepared, store } = setup();
  const start = store.beginResultCapture('synthetic-copy');
  expect(start.captureAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  const captured = store.saveResultCapture('a'.repeat(40));
  expect(captured).toMatchObject({ captureAt: start.captureAt, commit: 'a'.repeat(40) });
  expect(() => store.saveResultCapture('b'.repeat(40))).toThrow('capture-conflict');
  closeWorkDb();
  const resumed = createGuestStore(prepared);
  expect(resumed.recover()).toMatchObject({ state: 'recoverable', commit: captured.commit, captureAt: start.captureAt });
  expect(resumed.saveResult({ ...captured, state: 'published', branch: 'guest/synthetic-result' })).toMatchObject({ cleanup: 'pending' });
  expect(resumed.saveResultCleanup('pending')).toMatchObject({ error: 'cleanup-incomplete', cleanup: 'pending' });
  expect(resumed.saveResultCleanup('done')).toMatchObject({ state: 'published', commit: captured.commit, cleanup: 'done' });
  expect(resumed.saveResultCleanup('done').error).toBeUndefined();
  closeWorkDb();
  expect(createGuestStore(prepared).state().result.cleanup).toBe('done');
});

it('survives restart, exposes only bound route candidates and recovers result without replay or a second publication', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const queued = store.append(ownerMessage('queued', true)); store.setQueue(queued.seq, 'queued', 'running');
  expect(listBoundGuestRoutes()[0]!.ref).toEqual(prepared);
  closeWorkDb();
  const reopened = createGuestStore(prepared);
  expect(reopened.resume(a, key).guestKey).toBe(key);
  expect(reopened.history()).toHaveLength(2);
  reopened.beginResultCapture(path.join(root, 'synthetic-copy'));
  expect(listBoundGuestRoutes()).toEqual([]);
  closeWorkDb();
  const recovered = createGuestStore(prepared);
  expect(recovered.recover().state).toBe('recoverable');
  expect(recovered.queue()).toEqual([]);
  expect(recovered.history()[1]!.queueState).toBe('interrupted');
  const published = { ...recovered.state().result, state: 'published' as const, branch: 'guest/synthetic-result', cleanup: 'pending' as const };
  expect(recovered.saveResult(published)).toEqual(published);
  expect(recovered.saveResult({ ...published, branch: 'guest/second' })).toEqual(published);
  expect(recovered.beginResultCapture('another-copy')).toEqual(published);
});

it('isolates equal short ids across projects and workspaces, deletes the exact instance and refuses stale refs after recreation', async () => {
  const { prepared, store } = setup();
  store.append(ownerMessage('one'));
  const otherProject = path.join(root, 'other'); await mkdir(otherProject);
  const otherMap = { ...await readMap(project, ref.workId), messages: [] };
  insertMigratedMap(otherProject, otherMap.work.id, otherMap, () => {});
  const otherRef = registerPreparedGuestSession({ projectPath: otherProject, workId: otherMap.work.id, sessionId: ref.sessionId });
  const otherStore = createGuestStore(otherRef); otherStore.append(ownerMessage('other'));
  expect(otherMap.work.id).toBe(ref.workId);
  expect(() => createGuestStore({ ...prepared, projectPath: otherProject }).history()).toThrow('session-missing');
  const old = (await readMap(project, ref.workId)).sessions[0]!;
  completeEmptyResult(store);
  await updateMap(project, ref.workId, map => { map.sessions = []; });
  await updateMap(project, ref.workId, map => { map.sessions.push(old); });
  const fresh = registerPreparedGuestSession(ref);
  expect(fresh.instanceId).not.toBe(prepared.instanceId);
  expect(() => store.history()).toThrow('session-missing');
  expect(createGuestStore(fresh).history()).toEqual([]);
  expect(otherStore.history()[0]!.text).toBe('other');
  otherStore.delete();
  expect(findGuestSession(otherRef)).toBeNull();
  expect((await readMap(otherProject, otherMap.work.id)).sessions[0]!.guest).toBeUndefined();
});

it('rejects resuming an unfinished round', () => {
  const { store } = setup();
  expect(() => store.resumeRound()).toThrow('guest-not-closed');
  store.revoke();
  expect(() => store.resumeRound()).toThrow('guest-not-closed');
});

it('resumeRound reopens a finished round: old proof and old messages stay closed to the new guest', async () => {
  const { store } = setup();
  const a = store.issue(invitation());
  store.bind(a, key);
  store.openShared(a, key);
  const old = store.append({ ...ownerMessage('round-1-guest', true), author: { kind: 'guest', name: 'Guest' } }, a, key);
  store.beginTurn(old.seq);
  const captured = store.beginResultCapture('synthetic-copy');
  store.saveResultCapture(captured.commit ?? 'a'.repeat(40));
  store.saveResult({ ...store.state().result, state: 'published', branch: 'guest/synthetic-result' });
  store.saveResultCleanup('done');
  expect(store.state().state).toBe('closed');
  expect(() => store.resume(a, key)).toThrow('revoked');
  const snapshot = store.state();
  store.resumeRound();
  expect(store.state()).toMatchObject({ state: 'prepared', result: { state: 'none' }, sharedSeq: null, closedSeq: null });
  expect(store.state().previousResults.at(-1)).toMatchObject({ state: 'published', branch: 'guest/synthetic-result' });
  expect((await readMap(project, ref.workId)).sessions[0]!.guest).toEqual({ state: 'prepared' });
  const marker = store.append(ownerMessage('round-2-private'));
  expect(marker.seq).toBe(store.state().roundSeq);
  // A fresh invitation is a create again; the old bound key cannot gate or bind.
  const next = store.issue(invitation(), 'create');
  expect(next.generation).toBe(a.generation + 1);
  expect(() => store.gate(a, key)).toThrow('admission-denied');
  expect(() => store.bind(a, key)).toThrow('admission-denied');
  const nextKey = Buffer.alloc(32, 3).toString('base64url');
  store.bind(next, nextKey);
  store.openShared(next, nextKey);
  const fresh = store.append({ ...ownerMessage('round-2-guest', true), author: { kind: 'guest', name: 'Guest' } }, next, nextKey);
  store.beginTurn(fresh.seq);
  expect(store.guestHistory(next, nextKey).map(m => m.text)).not.toContain('round-1-guest');
  expect(store.history().map(m => m.text)).toContain('round-1-guest');
  store.restoreRound(snapshot);
  expect(store.state()).toMatchObject({ state: 'closed', sharedSeq: snapshot.sharedSeq, closedSeq: snapshot.closedSeq });
  expect(store.state().result).toMatchObject({ state: 'published', branch: 'guest/synthetic-result' });
  expect(store.state().previousResults).toEqual([]);
});

it('in-place is a saved result: it needs cleanup, gates resume and work deletion like a published one', async () => {
  const { store } = setup();
  const started = store.beginResultCapture('synthetic-copy');
  expect(store.saveResult({ state: 'in-place', copyPath: started.copyPath! })).toMatchObject({ state: 'in-place', cleanup: 'pending' });
  // A saved result never moves again.
  expect(store.saveResult({ state: 'recoverable', copyPath: started.copyPath!, error: 'late' })).toMatchObject({ state: 'in-place' });
  expect(() => store.resumeRound()).toThrow('guest-result-incomplete');
  await expect(deleteWorkFiles(project, ref.workId)).rejects.toThrow('guest-result-pending');
  expect(store.saveResultCleanup('done')).toMatchObject({ state: 'in-place', cleanup: 'done' });
  store.resumeRound();
  expect(store.state()).toMatchObject({ state: 'prepared', result: { state: 'none' } });
  expect(store.state().previousResults.at(-1)).toMatchObject({ state: 'in-place', cleanup: 'done' });
});

it('a cleaned in-place result lets the workspace be deleted', async () => {
  const { store } = setup();
  store.saveResult({ state: 'in-place', copyPath: store.beginResultCapture('synthetic-copy').copyPath! });
  store.saveResultCleanup('done');
  await expect(deleteWorkFiles(project, ref.workId)).resolves.not.toThrow();
});

it('revoke cancels queued owner and guest work; close refuses all writes and preserves history', () => {
  const { store } = setup();
  const privateOwner = store.append(ownerMessage('private-owner', true));
  store.setQueue(privateOwner.seq, 'queued', 'running'); store.setQueue(privateOwner.seq, 'running', 'done');
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const owner = store.append(ownerMessage('owner-running', true)); store.setQueue(owner.seq, 'queued', 'running');
  const guest = store.append({ ...ownerMessage('guest-queued', true), author: { kind: 'guest', name: 'Guest' } }, a, key);
  store.append({ ...ownerMessage('guest-close'), author: { kind: 'system', name: 'Parley' } });
  store.revoke();
  expect(store.queue()).toEqual([]);
  expect(store.history().find(m => m.seq === owner.seq)!.queueState).toBe('interrupted');
  expect(store.history().find(m => m.seq === guest.seq)!.queueState).toBe('cancelled');
  expect(() => store.append(ownerMessage('owner-private'))).toThrow('revoked');
  store.beginResultCapture('synthetic-copy');
  expect(store.queue()).toEqual([]);
  expect(() => store.append(ownerMessage('closed'))).toThrow('closed');
});

it('guest proofs cannot claim trusted authors and replies cannot reveal preparation or cross sessions', () => {
  const { store } = setup();
  const privateMsg = store.append(ownerMessage('private'));
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  for (const kind of ['owner', 'agent', 'system'] as const) {
    expect(() => store.append({ ...ownerMessage('forged'), author: { kind, name: 'Forged' } }, a, key)).toThrow('author-denied');
  }
  expect(() => store.append({ ...ownerMessage('reply-private'), replyTo: privateMsg.id })).toThrow('reply-missing');
  const shared = store.append(ownerMessage('shared'));
  const input = { ...ownerMessage('reply'), replyTo: shared.id, author: { kind: 'guest' as const, name: 'Guest' } };
  const reply = store.append(input, a, key);
  expect(store.append(input, a, key)).toEqual(reply);
  expect(() => store.append({ ...input, replyTo: store.history(0, 100, 'guest')[0]!.id }, a, key)).toThrow('idempotency-conflict');
  expect(store.guestHistory(a, key).find(m => m.id === reply.id)!.replyTo).toBe(shared.id);
  expect(() => store.append({ ...ownerMessage('empty'), text: '' })).toThrow('invalid-message');
  store.putAttachment({ id: 'picture', mime: 'image/png', size: 1, storageKey: 'synthetic_picture' }, 'guest', a, key);
  const picture = store.append({ ...ownerMessage('picture-only'), author: { kind: 'guest', name: 'Guest' }, text: '', attachmentIds: ['picture'] }, a, key);
  expect(picture.text).toBe('');
  expect(store.guestAttachment(a, key, 'picture')!.id).toBe('picture');
  store.revoke();
  expect(() => store.guestHistory(a, key)).toThrow('revoked');
  expect(() => store.guestAttachment(a, key, 'picture')).toThrow('revoked');
});

it('rolls back the opening boundary and retries it exactly once after a failed message write', () => {
  const { store } = setup();
  store.append(ownerMessage('private'));
  const a = store.issue(invitation()); store.bind(a, key);
  workDb().exec("CREATE TEMP TRIGGER fail_boundary AFTER INSERT ON guest_messages BEGIN SELECT RAISE(ABORT, 'boundary failure'); END");
  expect(() => store.openShared(a, key)).toThrow('boundary failure');
  expect(store.state()).toMatchObject({ state: 'pending', sharedSeq: null });
  expect(store.history()).toHaveLength(1);
  workDb().exec('DROP TRIGGER fail_boundary');
  expect(store.openShared(a, key)).toBe(2);
  expect(store.history(0, 100, 'guest')).toHaveLength(1);
});

it('commits exactly one of two simultaneous Host key bindings in separate processes', async () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation());
  const modulePath = fileURLToPath(new URL('./guest-store.ts', import.meta.url));
  const racers = [key, otherKey].map(guestKey => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { createGuestStore } from ${JSON.stringify(modulePath)};
      const store = createGuestStore(${JSON.stringify(prepared)});
      process.send('ready');
      process.on('message', () => {
        try { const result = store.bind(${JSON.stringify(a)}, ${JSON.stringify(guestKey)}); process.send({ ok: true, firstBinding: result.firstBinding }); }
        catch (error) { process.send({ ok: false, error: error.message }); }
        process.disconnect();
      });
    `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const ready = new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve());
      child.once('error', reject);
      child.once('exit', code => { if (code) reject(new Error(stderr)); });
    });
    const result = new Promise<{ ok: boolean; firstBinding?: boolean; error?: string }>((resolve, reject) => {
      child.on('message', message => { if (typeof message === 'object' && message !== null) resolve(message as { ok: boolean }); });
      child.once('error', reject);
      child.once('exit', code => { if (code) reject(new Error(stderr)); });
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    return { child, ready, result, exited };
  });
  try {
    await Promise.all(racers.map(racer => racer.ready));
    racers.forEach(racer => racer.child.send('bind'));
    const results = await Promise.all(racers.map(racer => racer.result));
    expect(results.filter(result => result.ok)).toEqual([{ ok: true, firstBinding: true }]);
    expect(results.filter(result => !result.ok)).toEqual([{ ok: false, error: 'guest-key-denied' }]);
    expect([key, otherKey]).toContain(store.currentAdmission()!.guestKey);
  } finally {
    racers.forEach(racer => racer.child.kill());
    await Promise.all(racers.map(racer => racer.exited));
  }
}, 10000);

it('persists the internal access epoch separately from the public admission proof and ordinary map', async () => {
  const { prepared, store } = setup();
  expect(store.issue(invitation()).accessEpoch).toBe('');
  const a = store.issue({ ...invitation(), accessEpoch: 'synthetic-remote-generation-2' }, 'replace');
  closeWorkDb();
  expect(createGuestStore(prepared).currentAdmission()!.accessEpoch).toBe('synthetic-remote-generation-2');
  expect(findGuestAdmission(a.admissionId, a.generation)!.admission.accessEpoch).toBe('synthetic-remote-generation-2');
  const map = await readMap(project, ref.workId);
  expect(map.sessions[0]!.guest).toEqual({ state: 'issued' });
  expect(JSON.stringify(map)).not.toContain('synthetic-remote-generation-2');
});

it('isolates sessions in a second workspace and invalidates all old references after workspace deletion/recreation', async () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation()); store.bind(a, key);
  store.append(ownerMessage('first-workspace'));
  const second = await createWork(project, { title: 'Second workspace' });
  await updateMap(project, second.work.id, map => { addSession(map, { provider: 'codex', label: '', task: '' }); });
  const secondRef = registerPreparedGuestSession({ ...ref, workId: second.work.id });
  const secondStore = createGuestStore(secondRef); secondStore.append(ownerMessage('second-workspace'));
  expect(() => createGuestStore({ ...prepared, workId: second.work.id }).history()).toThrow('session-missing');
  const originalMap = { ...await readMap(project, ref.workId), messages: [] };
  completeEmptyResult(store);
  await deleteWorkFiles(project, ref.workId);
  expect(findGuestAdmission(a.admissionId, a.generation)).toBeNull();
  expect(() => store.resume(a, key)).toThrow('session-missing');
  insertMigratedMap(project, ref.workId, originalMap, () => {});
  expect(findGuestSession(ref)).toBeNull();
  const fresh = registerPreparedGuestSession(ref);
  expect(fresh.instanceId).not.toBe(prepared.instanceId);
  expect(createGuestStore(fresh).history()).toEqual([]);
  expect(secondStore.history()[0]!.text).toBe('second-workspace');
});

it('rolls back a guest message if admission expires before commit and interrupts pending work during recovery', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  let reads = 0;
  const expiring = createGuestStore(prepared, { now: () => ++reads === 1 ? a.expiresAt - 1 : a.expiresAt });
  expect(() => expiring.append({ ...ownerMessage('expired-at-commit'), author: { kind: 'guest', name: 'Guest' } }, a, key)).toThrow('admission-denied');
  expect(store.history()).toHaveLength(1);
  expect(store.append(ownerMessage('after')).seq).toBe(2);
  store.append(ownerMessage('pending', true));
  store.recover();
  expect(store.queue()).toEqual([]);
  expect(store.history()[2]!.queueState).toBe('interrupted');
});

it('keeps only a recognized string in the guest map marker', async () => {
  for (const state of [['shared'], 'unknown', 1, null]) {
    await updateMap(project, ref.workId, map => { Object.assign(map.sessions[0]!, { guest: { state } }); });
    expect((await readMap(project, ref.workId)).sessions[0]!.guest).toEqual({ state: 'closed' });
  }
  await updateMap(project, ref.workId, map => { map.sessions[0]!.guest = { state: 'shared' }; });
  expect((await readMap(project, ref.workId)).sessions[0]!.guest).toEqual({ state: 'shared' });
  expect(findGuestSession(ref)).toBeNull();
});

it('expiration ends only the link: the round, owner input and the queue stay, and the old link never returns', () => {
  const { prepared, store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const owner = store.append(ownerMessage('waiting-owner', true));
  const expired = createGuestStore(prepared, { now: () => a.expiresAt });
  expect(expired.beginTurn(owner.seq)).toMatchObject({ id: owner.id, delivery: 'sending' });
  expect(expired.append(ownerMessage('late-owner', true))).toMatchObject({ delivery: 'queued' });
  expired.putAttachment({ id: 'late-file', mime: 'text/plain', size: 1, storageKey: 'synthetic' }, 'owner');
  closeWorkDb();
  const restored = createGuestStore(prepared);
  expect(restored.state().state).toBe('shared');
  expect(restored.state().closedSeq).toBeNull();
  expect(restored.currentAdmission()!.state).toBe('revoked');
  expect(restored.admissions()).toEqual([]);
  expect(restored.history().map(m => m.text)).toContain('Synthetic guest disconnected');
  // The old row and its proof stay dead; a new link is a new row with its own route.
  expect(() => restored.resume(a, key)).toThrow('admission-denied');
  const next = restored.issue(invitation());
  expect(next.generation).toBe(2);
  expect(next.routeId).not.toBe(a.routeId);
  expect(restored.state().state).toBe('shared');
  expect(() => restored.resume(a, key)).toThrow('admission-denied');
  expect(restored.bind(next, otherKey).firstBinding).toBe(true);
  expect(restored.state().state).toBe('shared');
  expect(restored.openShared(next, otherKey)).toBe(restored.state().sharedSeq);
  const seen = restored.guestHistory(next, otherKey);
  expect(seen.map(m => m.text)).toEqual(expect.arrayContaining(['Synthetic guest joined', 'waiting-owner', 'Synthetic guest disconnected']));
  expect(seen.filter(m => m.text === 'Synthetic guest joined')).toHaveLength(2);
});

it('several guests share one round: own links, own authors, one queue, single revocation', () => {
  const { store } = setup();
  const a = store.issue({ ...invitation(), guestName: 'Ann' });
  const b = store.issue({ ...invitation(), guestName: 'Bob' });
  expect(store.state().state).toBe('issued');
  store.bind(a, key);
  expect(store.state().state).toBe('pending');
  store.bind(b, otherKey);
  store.openShared(a, key);
  expect(store.history(0, 100, 'guest').filter(m => m.author.kind === 'system').map(m => m.text)).toEqual(['Ann joined', 'Bob joined']);
  expect(() => store.resume(a, otherKey)).toThrow('key-denied');
  const fromA = store.append({ author: { kind: 'guest', name: 'forged' }, clientMsgId: 'a-1', text: 'from Ann', attachmentIds: [], queued: true }, a, key);
  const fromB = store.append({ author: { kind: 'guest', name: 'forged' }, clientMsgId: 'b-1', text: 'from Bob', attachmentIds: [], queued: true }, b, otherKey);
  const fromB2 = store.append({ author: { kind: 'guest', name: 'forged' }, clientMsgId: 'b-2', text: 'again Bob', attachmentIds: [], queued: true }, b, otherKey);
  expect([fromA.author, fromB.author]).toEqual([{ kind: 'guest', name: 'Ann' }, { kind: 'guest', name: 'Bob' }]);
  expect(store.guestHistory(a, key).filter(m => m.own).map(m => m.id)).toEqual([fromA.id]);
  expect(store.guestHistory(b, otherKey).filter(m => m.own).map(m => m.id)).toEqual([fromB.id, fromB2.id]);
  expect(store.history().some(m => m.own)).toBe(false);
  store.beginTurn(fromA.seq);
  expect(store.turns()[0]).toMatchObject({ id: fromA.id, sender: key });
  expect(() => store.beginTurn(fromB.seq)).toThrow('queue-conflict');
  store.setTurnOutcome(fromA.id, 'interrupted');
  store.beginTurn(fromB.seq);
  // Bob leaves: his running turn and his queue end; Ann, the owner and the round stay.
  expect(store.revokeAdmission(b.admissionId)).toMatchObject({ state: 'revoked', guestKey: otherKey });
  expect(store.history().find(m => m.id === fromB.id)!.queueState).toBe('interrupted');
  expect(store.history().find(m => m.id === fromB2.id)!.queueState).toBe('cancelled');
  expect(store.history().at(-1)).toMatchObject({ author: { kind: 'system' }, text: 'Bob disconnected' });
  expect(() => store.resume(b, otherKey)).toThrow('admission-denied');
  expect(store.state().state).toBe('shared');
  expect(store.admissions().map(x => x.guestName)).toEqual(['Ann']);
  const later = store.append({ author: { kind: 'guest', name: 'Ann' }, clientMsgId: 'a-2', text: 'still here', attachmentIds: [], queued: true }, a, key);
  store.setTurnOutcome(fromB.id, 'interrupted', true);
  expect(store.beginTurn(later.seq)).toMatchObject({ id: later.id });
  // A revoked guest's name is free again.
  expect(store.issue({ ...invitation(), guestName: 'Bob' }).guestName).toBe('Bob');
});

it('limits live links per session', () => {
  const { store } = setup();
  for (let i = 0; i < 8; i++) store.issue({ ...invitation(), guestName: `Guest ${i}` });
  expect(() => store.issue({ ...invitation(), guestName: 'Ninth' })).toThrow('admission-limit');
  store.revokeAdmission(store.admissions()[0]!.admissionId);
  expect(store.issue({ ...invitation(), guestName: 'Ninth' }).generation).toBe(9);
});

it('restart ends links, not the round; the owner settles an unknown delivery; reopen restores a revoked round', () => {
  const { store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const owner = store.append(ownerMessage('in-flight', true));
  store.beginTurn(owner.seq);
  store.revokeAdmissions();
  store.setTurnOutcome(owner.id, 'unknown', true);
  store.recover();
  expect(store.state()).toMatchObject({ state: 'shared', closedSeq: null });
  expect(store.admissions()).toEqual([]);
  const waiting = store.append(ownerMessage('next', true));
  expect(() => store.beginTurn(waiting.seq)).toThrow('queue-conflict');
  expect(() => store.dismissTurn(waiting.id)).toThrow('turn-not-uncertain');
  store.dismissTurn(owner.id);
  expect(store.history().find(m => m.id === owner.id)!.delivery).toBe('interrupted');
  expect(store.beginTurn(waiting.seq)).toMatchObject({ id: waiting.id });
  // «Close access for everyone» keeps the old behaviour; reopen returns the same round.
  store.setTurnOutcome(waiting.id, 'interrupted');
  store.revoke();
  expect(store.state().state).toBe('revoked');
  expect(() => store.issue(invitation())).toThrow('revoked');
  store.reopen();
  expect(store.state()).toMatchObject({ state: 'shared', closedSeq: null });
  expect(() => store.reopen()).toThrow('cannot-reopen');
  const next = store.issue(invitation());
  store.bind(next, otherKey);
  expect(store.guestHistory(next, otherKey).map(m => m.text)).toEqual(expect.arrayContaining(['in-flight', 'Guest access ended']));
});

it('reopens a never-shared revoked round as issued, never as prepared', () => {
  const { store } = setup();
  store.issue(invitation());
  store.revoke();
  store.reopen();
  expect(store.state().state).toBe('issued');
  completeEmptyResult(store);
  expect(() => store.reopen()).toThrow('cannot-reopen');
});

it('a peer process cannot acquire or release another operation on the same guest instance', async () => {
  const { prepared, store } = setup();
  const token = store.claimOperation('finish');
  const modulePath = fileURLToPath(new URL('./guest-store.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { createGuestStore } from ${JSON.stringify(modulePath)};
    const store = createGuestStore(${JSON.stringify(prepared)});
    const errors = [];
    for (const action of [() => store.claimOperation('finish'), () => store.releaseOperation('not-the-owner')]) {
      try { action(); errors.push('unexpected-success'); } catch (error) { errors.push(error.message); }
    }
    console.log(JSON.stringify(errors));
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  try {
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(stderr))); });
    expect(JSON.parse(stdout)).toEqual(['guest-operation-conflict', 'guest-operation-conflict']);
    expect(store.operation()).toMatchObject({ token, pid: process.pid, kind: 'finish' });
  } finally { child.kill(); store.releaseOperation(token); }
});

it('reopens only an unarchived round without a lifecycle operation', async () => {
  const { store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  store.revoke();
  const token = store.claimOperation('finish');
  expect(() => store.reopen()).toThrow('cannot-reopen');
  store.releaseOperation(token);
  await updateMap(project, ref.workId, map => { map.work.status = 'archived'; });
  expect(() => store.reopen()).toThrow('cannot-reopen');
  await updateMap(project, ref.workId, map => { map.work.status = 'active'; });
  store.reopen();
  expect(store.state().state).toBe('shared');
});

it('replace without an id takes the newest live link, the one the owner sees', () => {
  const { store } = setup();
  const ann = store.issue({ ...invitation(), guestName: 'Ann' });
  const bob = store.issue({ ...invitation(), guestName: 'Bob' });
  store.revokeAdmission(bob.admissionId);
  const next = store.issue({ ...invitation(), guestName: 'Ann' }, 'replace');
  expect(findGuestAdmission(ann.admissionId, ann.generation)!.admission.state).toBe('replaced');
  expect(findGuestAdmission(bob.admissionId, bob.generation)!.admission.state).toBe('revoked');
  expect(store.admissions().map(x => x.admissionId)).toEqual([next.admissionId]);
  store.revokeAdmission(next.admissionId);
  expect(() => store.issue(invitation(), 'replace')).toThrow('invitation-conflict');
});

it('lets one guest key speak through one link only', () => {
  const { prepared, store } = setup();
  const first = store.issue({ ...invitation(), guestName: 'Ann', expiresAt: Date.now() + 30000 });
  const second = store.issue({ ...invitation(), guestName: 'Bob' });
  store.bind(first, key); store.openShared(first, key);
  expect(() => store.bind(second, key)).toThrow('key-denied');
  const queued = store.append({ author: { kind: 'guest', name: 'Ann' }, clientMsgId: 'ann-queued', text: 'queued', attachmentIds: [], queued: true }, first, key);
  // An expired link's unsent message never starts under another link of the same key.
  const later = createGuestStore(prepared, { now: () => first.expiresAt });
  expect(() => later.bind(second, key)).toThrow('key-denied');
  expect(() => later.beginTurn(queued.seq)).toThrow('admission-denied');
  later.setQueue(queued.seq, 'queued', 'cancelled');
  expect(later.bind(second, key).firstBinding).toBe(true);
  expect(later.senderAdmission(key)!.admissionId).toBe(second.admissionId);
  // Revoking the old, already ended link again leaves the new link of the same key and its messages alone.
  const next = later.append({ author: { kind: 'guest', name: 'Bob' }, clientMsgId: 'bob-queued', text: 'queued', attachmentIds: [], queued: true }, second, key);
  expect(later.revokeAdmission(first.admissionId)).toMatchObject({ state: 'revoked', ended: false });
  expect(later.history().find(m => m.id === next.id)!.delivery).toBe('queued');
  expect(later.revokeAdmission(second.admissionId)).toMatchObject({ ended: true });
  expect(later.history().find(m => m.id === next.id)!.delivery).toBe('cancelled');
});

it('dismisses only an uncertain turn of the open round outside an operation', () => {
  const { store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const owner = store.append(ownerMessage('uncertain', true));
  store.beginTurn(owner.seq);
  store.setTurnOutcome(owner.id, 'unknown', true);
  const token = store.claimOperation('finish');
  expect(() => store.dismissTurn(owner.id)).toThrow('turn-not-uncertain');
  store.releaseOperation(token);
  completeEmptyResult(store);
  expect(() => store.dismissTurn(owner.id)).toThrow('turn-not-uncertain');
  store.resumeRound();
  // A finished round's turn stays as it was after the next round begins.
  expect(() => store.dismissTurn(owner.id)).toThrow('turn-not-uncertain');
  expect(store.history().find(m => m.id === owner.id)!.delivery).toBe('unknown');
});

it('keeps the answer to a public question public when it lands while access is closed', () => {
  const { store } = setup();
  const a = store.issue(invitation()); store.bind(a, key); store.openShared(a, key);
  const owner = store.append(ownerMessage('public-question', true));
  store.beginTurn(owner.seq); store.bindTurn(owner.id, 'prompt-public');
  store.revoke();
  store.finishTurn('prompt-public', 'late answer', 'Agent');
  store.reopen();
  const next = store.issue({ ...invitation(), guestName: 'Late' });
  store.bind(next, otherKey);
  expect(store.guestHistory(next, otherKey).map(m => m.text)).toEqual(expect.arrayContaining(['public-question', 'late answer']));
});
