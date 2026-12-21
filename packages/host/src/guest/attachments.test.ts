import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, symlink, link, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, guestServerMessageSchema } from '@parley/protocol/remote';
import { createGuestAttachmentStore, GUEST_UPLOAD_TTL_MS } from './attachments.js';
import { captureCopy, makeCopy, publishBranch, removeCopy } from '../agents-copy/own-copy.js';

let root: string;
let ref: GuestSessionRef;
let time: number;
const key = Buffer.alloc(32, 1).toString('base64url');
const secret = Buffer.from('SYNTHETIC_ATTACHMENT_SECRET');
const options = () => ({ now: () => time, containsSecret: (_ref: GuestSessionRef, bytes: Uint8Array) => Buffer.from(bytes).includes(secret) });
const store = () => createGuestStore(ref, { now: () => time });
const attachments = () => createGuestAttachmentStore(ref, options());
const bind = () => {
  const journal = store();
  const proof = journal.issue({ guestName: 'Synthetic guest', expiresAt: time + 60_000, webOrigin: 'https://guest.example.test' });
  journal.bind(proof, key); journal.openShared(proof, key);
  return { proof, guestKey: key };
};
type Guest = ReturnType<typeof bind>;
const start = (attachmentId: string, size: number, mime = 'text/plain') => ({ type: 'attachment.start' as const, attachmentId, mime, size });
const chunk = (attachmentId: string, index: number, data: Uint8Array) => ({ type: 'attachment.chunk' as const, attachmentId, index, data: Buffer.from(data).toString('base64') });
const complete = (attachmentId: string) => ({ type: 'attachment.complete' as const, attachmentId });
const get = (attachmentId: string, index = 0) => ({ type: 'attachment.get' as const, attachmentId, index });
async function upload(id: string, bytes: Buffer, guest?: Guest, extra: { mime?: string; screenshotId?: string } = {}) {
  const files = attachments();
  await files.request({ ...start(id, bytes.length, extra.mime), ...(extra.screenshotId === undefined ? {} : { screenshotId: extra.screenshotId }) }, guest);
  for (let offset = 0, index = 0; offset < bytes.length; offset += GUEST_CHUNK_MAX_BYTES, index++) {
    await files.request(chunk(id, index, bytes.subarray(offset, offset + GUEST_CHUNK_MAX_BYTES)), guest);
  }
  await files.request(complete(id), guest);
  return files;
}
const publish = (files: ReturnType<typeof attachments>, ids: string[], guest?: Guest, clientMsgId = 'message') => files.publish(ids, () => store().append({
  author: { kind: guest ? 'guest' : 'owner', name: 'Synthetic' }, clientMsgId, text: 'Synthetic message', attachmentIds: ids,
}, guest?.proof, guest?.guestKey), guest);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-attachments-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  time = Date.now();
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic attachments' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('resumes an upload larger than a transport frame without duplicating or substituting bytes', async () => {
  const bytes = Buffer.from('synthetic material\n'.repeat(5000));
  const files = attachments();
  expect(await files.request(start('material', bytes.length))).toEqual({ type: 'attachment.ack', attachmentId: 'material', index: 0 });
  const first = bytes.subarray(0, GUEST_CHUNK_MAX_BYTES);
  expect(await files.request(chunk('material', 0, first))).toMatchObject({ index: 1 });
  const resumed = attachments();
  expect(await resumed.request(start('material', bytes.length))).toMatchObject({ index: 0 });
  expect(await resumed.request(chunk('material', 0, first))).toMatchObject({ index: 1 });
  await expect(resumed.request(chunk('material', 0, Buffer.alloc(first.length, 120)))).rejects.toThrow('conflict');
  await expect(resumed.request(chunk('material', 2, first))).rejects.toThrow('sequence');
  let count = 1;
  for (let offset = GUEST_CHUNK_MAX_BYTES; offset < bytes.length; offset += GUEST_CHUNK_MAX_BYTES) {
    expect(await resumed.request(chunk('material', count, bytes.subarray(offset, offset + GUEST_CHUNK_MAX_BYTES)))).toMatchObject({ index: ++count });
  }
  expect(await resumed.request(complete('material'))).toMatchObject({ index: count });
  expect(await attachments().request(complete('material'))).toMatchObject({ index: count });
  await publish(resumed, ['material']);
  const received: Buffer[] = [];
  for (let index = 0; index < count; index++) {
    const part = await resumed.request(get('material', index));
    expect(part).toMatchObject({ type: 'attachment.chunk', index, mime: 'text/plain', size: bytes.length });
    received.push(Buffer.from((part as { data: string }).data, 'base64'));
    expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(60000);
  }
  expect(Buffer.concat(received)).toEqual(bytes);
  await expect(resumed.request(get('material', count))).rejects.toThrow();
  expect(store().history().filter(row => row.attachmentIds.includes('material'))).toHaveLength(1);
});

it('hides drafts from the other person and refuses their use in a message', async () => {
  const guest = bind();
  const files = await upload('guest-file', Buffer.from('guest draft'), guest);
  await expect(files.request(get('guest-file'))).rejects.toThrow();
  await expect(publish(files, ['guest-file'])).rejects.toThrow();
  expect(await files.request(get('guest-file'), guest)).toMatchObject({ mime: 'text/plain' });
  await publish(files, ['guest-file'], guest);
  expect(await files.request(get('guest-file'))).toMatchObject({ mime: 'text/plain' });
  const owner = await upload('owner-draft', Buffer.from('private owner draft'));
  await expect(owner.request(get('owner-draft'), guest)).rejects.toThrow();
  await expect(publish(owner, ['owner-draft'], guest, 'forged')).rejects.toThrow();
});

it('rejects a secret assembled across chunks and clears the rejected draft', async () => {
  const files = attachments();
  const prefix = Buffer.concat([Buffer.alloc(GUEST_CHUNK_MAX_BYTES - 10, 97), secret.subarray(0, 10)]);
  await files.request(start('secret', prefix.length + secret.length - 10));
  await files.request(chunk('secret', 0, prefix));
  await files.request(chunk('secret', 1, secret.subarray(10)));
  await expect(files.request(complete('secret'))).rejects.toThrow('secret');
  await expect(files.request(get('secret'))).rejects.toThrow();
  expect(store().attachment('secret')).toBeNull();
  expect((await readdir(path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId))).filter(name => name.endsWith('.bin'))).toEqual([]);
});

it('rejects paths, filenames, wrong MIME bytes and an incomplete material before publication', async () => {
  const files = attachments();
  await expect(files.request({ ...start('../outside', 1) })).rejects.toThrow();
  await expect(files.request({ ...start('name', 1), name: '../../outside' })).rejects.toThrow();
  await files.request(start('incomplete', 4));
  await files.request(chunk('incomplete', 0, Buffer.from('ab')));
  await expect(files.request(complete('incomplete'))).rejects.toThrow();
  await expect(publish(files, ['incomplete'])).rejects.toThrow();
  await files.request(start('false-image', 4, 'image/png'));
  await files.request(chunk('false-image', 0, Buffer.from('text')));
  await expect(files.request(complete('false-image'))).rejects.toThrow('mime');
  expect(store().history().filter(row => row.attachmentIds.length)).toEqual([]);
});

it('reserves the declared total once and releases bytes on cancel while bounding record count', async () => {
  const files = createGuestAttachmentStore(ref, { ...options(), maxBytes: 6, maxRecords: 3 });
  await files.request(start('one', 4));
  await files.request(start('one', 4));
  await expect(files.request(start('two', 3))).rejects.toThrow('quota');
  await expect(files.request({ ...start('one', 3) })).rejects.toThrow('conflict');
  expect(await files.request({ type: 'attachment.cancel', attachmentId: 'one' })).toMatchObject({ index: 0 });
  expect(await files.request({ type: 'attachment.cancel', attachmentId: 'one' })).toMatchObject({ index: 0 });
  await expect(files.request(start('one', 4))).rejects.toThrow('conflict');
  await files.request(start('two', 3));
  await files.request(start('three', 3));
  await files.request({ type: 'attachment.cancel', attachmentId: 'two' });
  await expect(files.request(start('four', 1))).rejects.toThrow('quota');
  await expect(files.request(start('huge', GUEST_ATTACHMENT_MAX_BYTES + 1))).rejects.toThrow();
  await expect(files.request(chunk('three', 0, Buffer.alloc(GUEST_CHUNK_MAX_BYTES + 1)))).rejects.toThrow();
});

it('expires every unpublished upload while retaining the published owner journal', async () => {
  const files = await upload('published', Buffer.from('retained'));
  await publish(files, ['published']);
  await files.request(start('partial', 8));
  await files.request(chunk('partial', 0, Buffer.from('part')));
  await upload('ready-draft', Buffer.from('unpublished'));
  time += GUEST_UPLOAD_TTL_MS;
  attachments().cleanup();
  await expect(files.request(get('partial'))).rejects.toThrow();
  await expect(files.request(get('ready-draft'))).rejects.toThrow();
  expect(await files.request(get('published'))).toMatchObject({ size: 8 });
  expect((await readdir(path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId))).filter(name => name.endsWith('.bin'))).toHaveLength(1);
});

it('revokes guest delivery and removes all drafts without losing published materials', async () => {
  const guest = bind();
  const files = await upload('shared', Buffer.from('shared material'), guest);
  await publish(files, ['shared'], guest);
  await upload('guest-draft', Buffer.from('guest draft'), guest);
  await upload('owner-draft', Buffer.from('owner draft'));
  store().revoke();
  files.cleanup({ allDrafts: true });
  await expect(files.request(get('shared'), guest)).rejects.toThrow();
  await expect(files.request(get('guest-draft'))).rejects.toThrow();
  await expect(files.request(get('owner-draft'))).rejects.toThrow();
  expect(await files.request(get('shared'))).toMatchObject({ size: 15 });
  await expect(files.request({ type: 'attachment.cancel', attachmentId: 'shared' })).rejects.toThrow();
  await expect(upload('private-continuation', Buffer.from('owner continues'))).rejects.toThrow();
});

it('checks the full session, admission and authenticated key for every operation', async () => {
  const guest = bind();
  const files = await upload('bound', Buffer.from('bound material'), guest);
  for (const invalid of [
    { ...guest, guestKey: Buffer.alloc(32, 2).toString('base64url') },
    { ...guest, proof: { ...guest.proof, generation: guest.proof.generation + 1 } },
    { ...guest, proof: { ...guest.proof, routeId: 'another-route' } },
  ]) await expect(files.request(get('bound'), invalid)).rejects.toThrow();
  const wrongSession = createGuestAttachmentStore({ ...ref, instanceId: randomUUID() }, options());
  await expect(wrongSession.request(get('bound'), guest)).rejects.toThrow();
  const wrongProject = createGuestAttachmentStore({ ...ref, projectPath: path.join(root, 'another') }, options());
  await expect(wrongProject.request(get('bound'), guest)).rejects.toThrow();
  time += 60_000;
  await expect(files.request(complete('bound'), guest)).rejects.toThrow();
  await expect(files.request(get('bound'))).rejects.toThrow();
});

it('removes a draft if its admission expires before the acknowledgement boundary', async () => {
  const guest = bind();
  const files = createGuestAttachmentStore(ref, { ...options(), containsSecret: (_ref, bytes) => { if (bytes.byteLength) time += 60_000; return false; } });
  await files.request(start('boundary', 4), guest);
  await expect(files.request(chunk('boundary', 0, Buffer.from('safe')), guest)).rejects.toThrow();
  const storage = path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId);
  expect((await readdir(storage)).filter(name => name.endsWith('.bin'))).toEqual([]);
  expect(store().attachment('boundary')).toBeNull();
});

it('binds a Markdown screenshot slot only to the same sender PNG in the same message', async () => {
  const directory = await attempt();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5uQAAAAASUVORK5CYII=', 'base64');
  const guest = bind();
  const files = await upload('context', Buffer.from('Synthetic context ![screen]({{parley:screenshot}})'), guest, { screenshotId: 'screen' });
  await expect(publish(files, ['context'], guest)).rejects.toThrow('screenshot');
  await upload('screen', png, undefined, { mime: 'image/png' });
  await expect(publish(files, ['context', 'screen'], guest)).rejects.toThrow();
  await files.request({ type: 'attachment.cancel', attachmentId: 'screen' });
  await upload('guest-screen', png, guest, { mime: 'image/png' });
  const correct = await upload('guest-context', Buffer.from('![screen]({{parley:screenshot}})'), guest, { screenshotId: 'guest-screen' });
  const message = await publish(correct, ['guest-context', 'guest-screen'], guest);
  expect(message.attachmentIds).toEqual(['guest-context', 'guest-screen']);
  const [context, screenshot] = await correct.materialize(message, directory);
  expect(context!.screenshotPath).toBe(screenshot!.path);
  expect(await readFile(context!.path, 'utf8')).toBe('![screen]({{parley:screenshot}})');
  expect(await readFile(screenshot!.path)).toEqual(png);
  const unlinked = await upload('unlinked', Buffer.from('![screen]({{parley:screenshot}})'), guest);
  await expect(publish(unlinked, ['unlinked'], guest, 'unlinked')).rejects.toThrow('screenshot');
  await expect(files.request({ ...start('invalid-link', png.length, 'image/png'), screenshotId: 'screen' }, guest)).rejects.toThrow();
});

it('preserves two independent Markdown and PNG associations when downloading and issuing locators', async () => {
  const directory = await attempt(); const guest = bind();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5uQAAAAASUVORK5CYII=', 'base64');
  await upload('screen-a', png, guest, { mime: 'image/png' });
  await upload('screen-b', png, guest, { mime: 'image/png' });
  await upload('context-a', Buffer.from('A ![screen]({{parley:screenshot}})'), guest, { screenshotId: 'screen-b' });
  const files = await upload('context-b', Buffer.from('B ![screen]({{parley:screenshot}})'), guest, { screenshotId: 'screen-a' });
  const message = await publish(files, ['context-b', 'screen-b', 'context-a', 'screen-a'], guest);
  const a = await files.request(get('context-a'));
  const b = await files.request(get('context-b'), guest);
  expect(a).toMatchObject({ screenshotId: 'screen-b' }); expect(b).toMatchObject({ screenshotId: 'screen-a' });
  expect(guestServerMessageSchema.safeParse(a).success).toBe(true);
  expect(guestServerMessageSchema.safeParse(b).success).toBe(true);
  const locators = await files.materialize(message, directory);
  expect(locators.find(value => value.attachmentId === 'context-a')!.screenshotPath).toBe(locators.find(value => value.attachmentId === 'screen-b')!.path);
  expect(locators.find(value => value.attachmentId === 'context-b')!.screenshotPath).toBe(locators.find(value => value.attachmentId === 'screen-a')!.path);
});

it('rechecks secret filtering before publication and download', async () => {
  const files = await upload('changed-filter', Buffer.from('previously allowed'));
  const deny = createGuestAttachmentStore(ref, { ...options(), containsSecret: () => true });
  await expect(publish(deny, ['changed-filter'])).rejects.toThrow('secret');
  await expect(files.request(get('changed-filter'))).rejects.toThrow();
  const published = await upload('published-filter', Buffer.from('retained data'));
  await publish(published, ['published-filter']);
  await expect(deny.request(get('published-filter'))).rejects.toThrow('secret');
});

it('refuses symlink and hardlink payload replacement and a linked storage directory', async () => {
  const files = await upload('linked', Buffer.from('safe data'));
  const storage = path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId);
  const payload = path.join(storage, `${store().attachment('linked')!.storageKey}.bin`);
  const outside = path.join(root, 'outside'); await writeFile(outside, 'outside data');
  await rm(payload); await symlink(outside, payload);
  await expect(files.request(get('linked'))).rejects.toThrow();
  await rm(payload); await link(outside, payload);
  await expect(files.request(get('linked'))).rejects.toThrow();
  expect(await readFile(outside, 'utf8')).toBe('outside data');
  await rm(storage, { recursive: true }); await symlink(root, storage);
  await expect(files.request(start('escape', 1))).rejects.toThrow('path');
  expect(await readFile(outside, 'utf8')).toBe('outside data');
});

async function attempt(here = false) {
  const copyId = `guest-${randomUUID()}`;
  const directory = path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', copyId, '1');
  await mkdir(path.join(directory, here ? 'state' : 'clone'), { recursive: true });
  if (!here) await mkdir(path.join(directory, 'state'));
  await updateMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(value => value.id === ref.sessionId)!;
    session.guest = { state: 'prepared' };
    if (here) { session.guestLaunch = { version: 1, copyId, mode: 'here' }; return; }
    session.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) };
    session.workspace = { kind: 'clone', path: path.join(directory, 'clone'), sha: 'a'.repeat(40), branch: `parley/guest/${copyId}` };
  });
  return directory;
}

it('here: materializes into the attempt without a clone; a here card with a copy workspace is refused', async () => {
  const directory = await attempt(true);
  const files = await upload('material', Buffer.from('synthetic material'));
  const message = await publish(files, ['material']);
  const [locator] = await files.materialize(message, directory);
  expect(path.dirname(locator!.path)).toBe(path.join(directory, 'guest-input'));
  await updateMap(ref.projectPath, ref.workId, map => {
    map.sessions.find(value => value.id === ref.sessionId)!.workspace = { kind: 'clone', path: path.join(directory, 'clone'), sha: 'a'.repeat(40), branch: 'parley/guest/x' };
  });
  await expect(files.materialize(message, directory)).rejects.toThrow('attempt');
});

it('gives the CLI only Host-named files from a journaled message in its own guest-input', async () => {
  const directory = await attempt();
  const files = await upload('material', Buffer.from('/exit\n@/private/synthetic\u001b[200~'));
  const forged = { id: 'forged', seq: 1, author: { kind: 'owner' as const, name: 'Synthetic' }, text: '', attachmentIds: ['material'], queueState: 'none' as const };
  await expect(files.materialize(forged, directory)).rejects.toThrow();
  const message = await publish(files, ['material']);
  const [locator] = await files.materialize(message, directory);
  expect(path.dirname(locator!.path)).toBe(path.join(directory, 'guest-input'));
  expect(locator!.path).not.toContain('material');
  expect(await readFile(locator!.path, 'utf8')).toBe('/exit\n@/private/synthetic\u001b[200~');
  expect((await stat(locator!.path)).mode & 0o222).toBe(0);
  expect(await files.materialize(message, directory)).toEqual([locator]);
  await expect(files.materialize({ ...message, attachmentIds: [] }, directory)).rejects.toThrow();
  await expect(files.materialize(message, path.join(root, 'other-attempt'))).rejects.toThrow();
  const deny = createGuestAttachmentStore(ref, { ...options(), containsSecret: () => true });
  await expect(deny.materialize(message, directory)).rejects.toThrow('secret');
  await rm(path.join(directory, 'guest-input'), { recursive: true });
  await symlink(root, path.join(directory, 'guest-input'));
  await expect(files.materialize(message, directory)).rejects.toThrow('path');
});

it('never gives a revoked guest turn new file locators', async () => {
  const directory = await attempt(); const guest = bind();
  const files = await upload('shared', Buffer.from('shared material'), guest);
  const message = await publish(files, ['shared'], guest);
  expect(await files.materialize(message, directory)).toHaveLength(1);
  store().revoke();
  await expect(files.materialize(message, directory)).rejects.toThrow();
  expect(await files.request(get('shared'))).toMatchObject({ size: 15 });
});

it('clears owner preparation drafts when result capture closes the session', async () => {
  const files = await upload('private-draft', Buffer.from('owner draft'));
  store().beginResultCapture(path.join(root, 'synthetic-copy'));
  files.cleanup();
  await expect(files.request(get('private-draft'))).rejects.toThrow();
  const storage = path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId);
  expect((await readdir(storage)).filter(name => name.endsWith('.bin'))).toEqual([]);
});

it('reconciles an unacknowledged disk tail and orphan files after a storage restart', async () => {
  const files = attachments();
  await files.request(start('interrupted', 8));
  await files.request(chunk('interrupted', 0, Buffer.from('part')));
  const storage = path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId);
  const payload = (await readdir(storage)).find(name => name.endsWith('.bin'))!;
  await writeFile(path.join(storage, payload), 'tail', { flag: 'a' });
  await writeFile(path.join(storage, `${'a'.repeat(32)}.bin`), 'orphan');
  await writeFile(path.join(storage, `${'b'.repeat(32)}.tmp`), 'orphan manifest');
  const resumed = attachments();
  expect(await resumed.request(start('interrupted', 8))).toMatchObject({ index: 0 });
  expect(await readFile(path.join(storage, payload), 'utf8')).toBe('part');
  expect((await readdir(storage)).filter(name => name.endsWith('.bin'))).toEqual([payload]);
  expect((await readdir(storage)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  await resumed.request(chunk('interrupted', 1, Buffer.from('done')));
  await resumed.request(complete('interrupted'));
  await publish(resumed, ['interrupted']);
  const first = await resumed.request(get('interrupted')) as { data: string };
  const second = await resumed.request(get('interrupted', 1)) as { data: string };
  expect(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(second.data, 'base64')]).toString()).toBe('partdone');
});

it('allocates distinct Host storage keys for equal content and refuses changed stored bytes', async () => {
  const files = await upload('one', Buffer.from('same content'));
  await upload('two', Buffer.from('same content'));
  const one = store().attachment('one')!; const two = store().attachment('two')!;
  expect(one.storageKey).not.toBe(two.storageKey);
  const storage = path.join(workPaths(ref.projectPath, ref.workId).dir, 'guest-attachments', ref.instanceId);
  await writeFile(path.join(storage, `${one.storageKey}.bin`), 'evil content');
  await expect(files.request(get('one'))).rejects.toThrow('integrity');
  await expect(publish(files, ['one'])).rejects.toThrow('integrity');
});

it.each([
  ['text/plain', Buffer.from([0xc3, 0x28])],
  ['application/json', Buffer.from('{invalid json}')],
  ['image/jpeg', Buffer.from('text is not a JPEG')],
])('rejects malformed %s bytes at completion', async (mime, bytes) => {
  const files = attachments();
  await files.request(start('invalid', bytes.length, mime));
  await files.request(chunk('invalid', 0, bytes));
  await expect(files.request(complete('invalid'))).rejects.toThrow('mime');
  expect(store().attachment('invalid')).toBeNull();
});

it('scans bounded chunks during upload and the assembled material once at completion', async () => {
  const sizes: number[] = [];
  const files = createGuestAttachmentStore(ref, { ...options(), containsSecret: (_ref, bytes) => { sizes.push(bytes.byteLength); return false; } });
  const part = Buffer.alloc(GUEST_CHUNK_MAX_BYTES, 97);
  await files.request(start('bounded', part.length * 4));
  sizes.length = 0;
  for (let index = 0; index < 4; index++) await files.request(chunk('bounded', index, part));
  expect(sizes.every(size => size <= GUEST_CHUNK_MAX_BYTES)).toBe(true);
  await files.request(complete('bounded'));
  expect(sizes.filter(size => size > GUEST_CHUNK_MAX_BYTES)).toEqual([part.length * 4]);
});

it('publishes a real result branch without guest-input or source materials and preserves the owner checkout', async () => {
  const exec = promisify(execFile);
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = async (...args: string[]) => (await exec('git', ['-C', ref.projectPath, ...args], { env })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await writeFile(path.join(ref.projectPath, 'README.md'), 'committed baseline\n');
  await git('add', 'README.md'); await git('commit', '-q', '-m', 'Initial synthetic project');
  await writeFile(path.join(ref.projectPath, 'owner-local.txt'), 'private uncommitted owner data\n');
  const before = { branch: await git('symbolic-ref', 'HEAD'), head: await git('rev-parse', 'HEAD'), status: await git('status', '--porcelain') };
  const copyId = `guest-${randomUUID()}`;
  const work = workPaths(ref.projectPath, ref.workId).dir;
  const copy = await makeCopy({ projectPath: ref.projectPath, root: work, recordId: copyId, attempt: 1 });
  const directory = path.dirname(copy.clonePath);
  await mkdir(path.join(directory, 'state'));
  await updateMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(item => item.id === ref.sessionId)!;
    session.guest = { state: 'prepared' };
    session.guestLaunch = { version: 1, copyId, base: copy.base };
    session.workspace = { kind: 'clone', path: copy.clonePath, sha: copy.base, branch: `parley/guest/${copyId}` };
  });
  const files = await upload('material', Buffer.from('synthetic upload marker'));
  const message = await publish(files, ['material']);
  const [locator] = await files.materialize(message);
  expect(await readFile(locator!.path, 'utf8')).toBe('synthetic upload marker');
  await writeFile(path.join(copy.clonePath, 'fixed.txt'), 'synthetic agent fix\n');
  const result = await captureCopy({ ...copy, message: 'Capture synthetic guest fix' });
  expect(result.commit).not.toBeNull();
  const branch = `guest/${ref.instanceId}`;
  expect(await publishBranch({ projectPath: ref.projectPath, gitDir: copy.gitDir, commit: result.commit!, branch, recordId: copyId, attempt: 1 })).toMatchObject({ status: 'published' });
  expect((await git('ls-tree', '-r', '--name-only', branch)).split('\n')).toEqual(['README.md', 'fixed.txt']);
  expect(await git('show', `${branch}:fixed.txt`)).toBe('synthetic agent fix');
  expect({ branch: await git('symbolic-ref', 'HEAD'), head: await git('rev-parse', 'HEAD'), status: await git('status', '--porcelain') }).toEqual(before);
  await removeCopy({ root: work, path: path.join(work, 'agent-copies', copyId) });
  expect(await attachments().request(get('material'))).toMatchObject({ size: 23 });
  await expect(files.materialize(message)).rejects.toThrow();
  expect(store().history().find(item => item.id === message.id)!.attachmentIds).toEqual(['material']);
});
