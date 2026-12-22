import { link as hardLink, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workPaths } from '@parley/core';
import type { LinkMessage, LinkPerson, ShareLink } from '@parley/core';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, guestServerMessageSchema, type GuestClientMessage } from '@parley/protocol/remote';
import { createLinkAttachments, LINK_FILES_MAX, LINK_UPLOAD_TTL_MS, type LinkAttachments } from './attachments.js';

let root: string;
let share: ShareLink;
let time: number;
let files: LinkAttachments;

const person = (personId: string): LinkPerson => ({ personId, linkId: share.linkId, guestKey: 'synthetic', name: personId, rights: 'write', removed: false, joinedAt: 0 });
const alex = () => person('alex');
const sam = () => person('sam');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5uQAAAAASUVORK5CYII=', 'base64');

type Start = Extract<GuestClientMessage, { type: 'attachment.start' }>;
const start = (attachmentId: string, size: number, mime: Start['mime'] = 'text/plain', screenshotId?: string): GuestClientMessage =>
  ({ type: 'attachment.start', attachmentId, mime, size, ...(screenshotId === undefined ? {} : { screenshotId }) });
const chunk = (attachmentId: string, index: number, data: Uint8Array): GuestClientMessage => ({ type: 'attachment.chunk', attachmentId, index, data: Buffer.from(data).toString('base64') });
const complete = (attachmentId: string): GuestClientMessage => ({ type: 'attachment.complete', attachmentId });
const ask = (message: GuestClientMessage, who = alex()) => {
  const reply = files.request(share, who, message);
  expect(guestServerMessageSchema.safeParse(reply).success).toBe(true);
  return reply;
};
const ack = (attachmentId: string, index: number) => ({ type: 'attachment.ack', attachmentId, index });
const refused = (code: string) => ({ type: 'guest.error', code });
const upload = (attachmentId: string, bytes: Buffer, who = alex(), mime: Start['mime'] = 'text/plain', screenshotId?: string) => {
  expect(ask(start(attachmentId, bytes.length, mime, screenshotId), who)).toEqual(ack(attachmentId, 0));
  for (let index = 0; index * GUEST_CHUNK_MAX_BYTES < bytes.length; index++) {
    expect(ask(chunk(attachmentId, index, bytes.subarray(index * GUEST_CHUNK_MAX_BYTES, (index + 1) * GUEST_CHUNK_MAX_BYTES)), who)).toEqual(ack(attachmentId, index + 1));
  }
  return ask(complete(attachmentId), who);
};
const message = (attachmentIds: string[], personId = 'alex'): LinkMessage => ({ id: 'message', linkId: share.linkId, personId, name: personId, text: '', attachmentIds, state: 'sending', at: 0 });
const work = () => workPaths(share.projectPath, share.workId).dir;
const storage = () => path.join(work(), 'link-attachments', share.linkId);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'link-attachments-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  share = { projectPath: path.join(root, 'project'), workId: 'w-1', sessionId: 's-1', linkId: 'link-1', routeId: 'route', rights: 'write', maxPeople: 2,
    expiresAt: Number.MAX_SAFE_INTEGER, visibleFrom: null, browser: null, webOrigin: 'https://guest.example.test', accessEpoch: 'one' };
  await mkdir(work(), { recursive: true });
  time = 1;
  files = createLinkAttachments({ now: () => time });
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('delivers a file byte for byte, and repeating a part, a start or a completion changes nothing', async () => {
  const bytes = Buffer.from('synthetic material\n'.repeat(5000));
  const parts = Math.ceil(bytes.length / GUEST_CHUNK_MAX_BYTES);
  const first = bytes.subarray(0, GUEST_CHUNK_MAX_BYTES);
  ask(start('material', bytes.length));
  ask(chunk('material', 0, first));
  expect(ask(start('material', bytes.length))).toEqual(ack('material', 0));
  expect(ask(chunk('material', 0, first))).toEqual(ack('material', 1));
  expect(files.complete(share, alex(), ['material'])).toBe(false);
  expect(upload('material', bytes)).toEqual(ack('material', parts));
  expect(ask(complete('material'))).toEqual(ack('material', parts));
  // A new Host has only the file.
  files = createLinkAttachments();
  expect(upload('material', bytes)).toEqual(ack('material', parts));
  expect(ask(chunk('material', 0, Buffer.alloc(first.length, 120)))).toEqual(refused('bad_request'));

  const [locator] = files.materials(share, message(['material']));
  expect(locator).toMatchObject({ attachmentId: 'material', mime: 'text/plain', size: bytes.length });
  expect(path.dirname(locator!.path)).toBe(storage());
  expect(path.basename(locator!.path)).toMatch(/^[0-9a-f]{64}\.txt$/);
  expect(await readFile(locator!.path)).toEqual(bytes);
  expect((await stat(locator!.path)).mode & 0o777).toBe(0o600);
  expect(await readdir(storage())).toHaveLength(1);
  expect(ask({ type: 'attachment.get', attachmentId: 'material' })).toEqual(refused('bad_request'));
});

it('checks the order, size and content of the parts and takes no path from the guest', async () => {
  const bytes = Buffer.alloc(GUEST_CHUNK_MAX_BYTES + 10, 97);
  const [first, last] = [bytes.subarray(0, GUEST_CHUNK_MAX_BYTES), bytes.subarray(GUEST_CHUNK_MAX_BYTES)];
  ask(start('ordered', bytes.length));
  expect(ask(chunk('ordered', 1, last))).toEqual(refused('bad_request'));
  expect(ask(chunk('ordered', 0, first.subarray(1)))).toEqual(refused('bad_request'));
  expect(ask(complete('ordered'))).toEqual(refused('bad_request'));
  ask(chunk('ordered', 0, first));
  expect(ask(chunk('ordered', 0, Buffer.alloc(first.length, 98)))).toEqual(refused('bad_request'));
  expect(ask(chunk('ordered', 1, Buffer.alloc(11)))).toEqual(refused('bad_request'));
  expect(ask(chunk('ordered', 2, last))).toEqual(refused('bad_request'));
  expect(ask(start('ordered', bytes.length + 1))).toEqual(refused('bad_request'));
  expect(ask(start('ordered', bytes.length, 'application/json'))).toEqual(refused('bad_request'));
  expect(ask(chunk('unknown', 0, last))).toEqual(refused('not_found'));
  expect(ask(start('../outside', 1))).toEqual(refused('bad_request'));
  expect(ask(start('huge', GUEST_ATTACHMENT_MAX_BYTES + 1))).toEqual(refused('bad_request'));
  expect(ask({ ...start('named', 1), name: '../../outside' } as GuestClientMessage)).toEqual(refused('bad_request'));
  for (const [id, mime, content] of [
    ['bad-text', 'text/plain', Buffer.from([0xc3, 0x28])], ['bad-nul', 'text/plain', Buffer.from('a\0b')],
    ['bad-json', 'application/json', Buffer.from('{invalid')], ['bad-png', 'image/png', Buffer.from('text')], ['bad-jpg', 'image/jpeg', Buffer.from('text')],
  ] as const) expect(upload(id, content, alex(), mime)).toEqual(refused('bad_request'));
  await expect(readdir(storage())).rejects.toThrow();
  expect(upload('json', Buffer.from('{}'), alex(), 'application/json')).toEqual(ack('json', 1));
  expect(upload('jpg', Buffer.from('ffd8ffd9', 'hex'), alex(), 'image/jpeg')).toEqual(ack('jpg', 1));
});

it('drops an upload on cancel or after an hour, but keeps a finished file', () => {
  ask(start('dropped', 4));
  expect(ask({ type: 'attachment.cancel', attachmentId: 'dropped' })).toEqual(ack('dropped', 0));
  expect(ask(chunk('dropped', 0, Buffer.from('gone')))).toEqual(refused('not_found'));
  ask(start('stale', 4));
  time += LINK_UPLOAD_TTL_MS;
  files.cleanup();
  expect(ask(chunk('stale', 0, Buffer.from('gone')))).toEqual(refused('not_found'));
  upload('kept', Buffer.from('kept'));
  ask({ type: 'attachment.cancel', attachmentId: 'kept' });
  time += LINK_UPLOAD_TTL_MS;
  files.cleanup();
  expect(files.complete(share, alex(), ['kept'])).toBe(true);
});

it('bounds unfinished uploads of one person and of the whole Host', () => {
  for (let index = 0; index < 4; index++) ask(start(`alex-${index}`, GUEST_ATTACHMENT_MAX_BYTES));
  expect(ask(start('alex-4', 1))).toEqual(refused('rate_limited'));
  for (let index = 0; index < 4; index++) expect(ask(start(`sam-${index}`, GUEST_ATTACHMENT_MAX_BYTES), sam())).toMatchObject({ type: 'attachment.ack' });
  share = { ...share, linkId: 'link-2' };
  expect(ask(start('third', 1), person('kim'))).toEqual(refused('rate_limited'));
  time += LINK_UPLOAD_TTL_MS;
  expect(ask(start('third', 1), person('kim'))).toEqual(ack('third', 0));
});

it('bounds the bytes and the number of files of one link, counting uploads on the way', async () => {
  upload('seed', Buffer.from('x'));
  const [seed] = files.materials(share, message(['seed']));
  // Files of earlier runs count as they lie on disk.
  await truncate(seed!.path, 64 * 1024 * 1024 - 4);
  await writeFile(path.join(storage(), 'left-by-a-crash.tmp'), 'partial');
  expect(ask(start('large', 5))).toEqual(refused('too_large'));
  expect(ask(start('fits', 3), sam())).toEqual(ack('fits', 0));
  expect(ask(start('second', 2))).toEqual(refused('too_large'));
  expect((await readdir(storage())).filter(name => name.endsWith('.tmp'))).toEqual([]);
  ask({ type: 'attachment.cancel', attachmentId: 'fits' }, sam());
  await truncate(seed!.path, 1);
  for (let index = 2; index < LINK_FILES_MAX; index++) await writeFile(path.join(storage(), `${index}`), 'x');
  expect(ask(start('last', 1))).toEqual(ack('last', 0));
  expect(ask(start('over', 1))).toEqual(refused('too_large'));
});

it('refuses a folder or a file replaced by a link and writes nothing through it', async () => {
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(work(), 'link-attachments'));
  expect(ask(start('escape', 1))).toEqual(refused('unavailable'));
  await rm(path.join(work(), 'link-attachments'));

  ask(start('late', 4));
  ask(chunk('late', 0, Buffer.from('data')));
  await mkdir(path.join(work(), 'link-attachments'));
  await symlink(outside, storage());
  expect(ask(complete('late'))).toEqual(refused('unavailable'));
  expect(await readdir(outside)).toEqual([]);
  await rm(storage());

  expect(ask(complete('late'))).toEqual(ack('late', 1));
  const [locator] = files.materials(share, message(['late']));
  const target = path.join(outside, 'target');
  await writeFile(target, 'data');
  for (const replace of [symlink, hardLink]) {
    await rm(locator!.path);
    await replace(target, locator!.path);
    expect(ask(complete('late'))).toEqual(refused('unavailable'));
    expect(ask(chunk('late', 0, Buffer.from('data')))).toEqual(refused('unavailable'));
    expect(files.complete(share, alex(), ['late'])).toBe(false);
    expect(() => files.materials(share, message(['late']))).toThrow('unavailable');
  }
  expect(await readFile(target, 'utf8')).toBe('data');
});

it('lets nobody name the file of another person or of another link', () => {
  upload('private', Buffer.from('of alex'));
  expect(files.complete(share, alex(), ['private'])).toBe(true);
  expect(files.complete(share, sam(), ['private'])).toBe(false);
  expect(files.complete(share, alex(), ['private', 'private'])).toBe(false);
  expect(() => files.materials(share, message(['private'], 'sam'))).toThrow('not_found');
  expect(files.complete({ ...share, linkId: 'link-2' }, alex(), ['private'])).toBe(false);
  expect(ask(complete('private'), sam())).toEqual(refused('not_found'));
  expect(upload('private', Buffer.from('of sam'), sam())).toEqual(ack('private', 1));
  expect(files.materials(share, message(['private']))[0]!.size).toBe(7);
});

it('gives a Markdown file the path of its screenshot until the Host restarts', () => {
  const text = Buffer.from('![screen]({{parley:screenshot}})');
  upload('context', text, alex(), 'text/plain', 'screen');
  expect(files.complete(share, alex(), ['context'])).toBe(false);
  upload('screen', PNG, alex(), 'image/png');
  const [context, screen] = files.materials(share, message(['context', 'screen']));
  expect(context!.screenshotPath).toBe(screen!.path);
  expect(ask(start('context', text.length, 'text/plain', 'other'))).toEqual(refused('bad_request'));

  files = createLinkAttachments();
  expect(files.materials(share, message(['context']))[0]!.screenshotPath).toBeUndefined();
});
