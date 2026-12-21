import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createGuestStore, findGuestSession, guestLaunchShapeOk, viewMap, workPaths } from '@parley/core';
import type { GuestAdmissionProof, GuestMessage, GuestSessionRef } from '@parley/core';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, guestClientMessageSchema, guestOpaqueIdSchema } from '@parley/protocol/remote';
import type { GuestServerMessage } from '@parley/protocol/remote';
import { protectedSuffixLength } from './redact.js';

export type GuestAttachmentSender = { proof: GuestAdmissionProof; guestKey: string };
export interface GuestAttachmentLocator { attachmentId: string; mime: string; size: number; path: string; screenshotPath?: string }
interface Part { size: number; hash: string }
interface Upload {
  id: string; mime: string; size: number; storageKey: string; sender: string; guest?: GuestAttachmentSender;
  screenshotId?: string; expiresAt: number; privateAfterRevoke: boolean; status: 'uploading' | 'complete' | 'cancelled'; parts: Part[];
}
export const GUEST_MATERIAL_MAX_BYTES = 64 * 1024 * 1024;
export const GUEST_MATERIAL_MAX_RECORDS = 256;
export const GUEST_UPLOAD_TTL_MS = 60 * 60 * 1000;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
function fail(code: string): never { throw new Error(`guest-attachment-${code}`); }
const identity = (guest?: GuestAttachmentSender) => guest ? hash(JSON.stringify([guest.proof.admissionId, guest.proof.generation, guest.guestKey])) : 'owner';
const mimes = ['text/plain', 'application/json', 'image/png', 'image/jpeg'];

/** All names below this Host-owned root are generated here, never supplied by either client. */
export function createGuestAttachmentStore(ref: GuestSessionRef, options: {
  containsSecret: (ref: GuestSessionRef, bytes: Uint8Array) => boolean; now?: () => number; maxBytes?: number; maxRecords?: number;
}) {
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? GUEST_MATERIAL_MAX_BYTES;
  const maxRecords = options.maxRecords ?? GUEST_MATERIAL_MAX_RECORDS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > GUEST_MATERIAL_MAX_BYTES || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > GUEST_MATERIAL_MAX_RECORDS) fail('quota');
  const store = createGuestStore(ref, { now });
  const base = workPaths(ref.projectPath, ref.workId).dir;
  const checkSession = () => {
    if (!guestOpaqueIdSchema.safeParse(ref.workId).success || !guestOpaqueIdSchema.safeParse(ref.sessionId).success ||
        !/^[0-9a-f-]{36}$/.test(ref.instanceId) || findGuestSession(ref)?.instanceId !== ref.instanceId) fail('session');
    store.state();
  };
  const directory = (parent: string, name: string, create = true) => {
    const dir = path.join(parent, name);
    if (create) { try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; } }
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) fail('path');
    return dir;
  };
  const root = () => {
    checkSession();
    if (!lstatSync(base).isDirectory()) fail('path');
    return directory(directory(realpathSync(base), 'guest-attachments'), ref.instanceId);
  };
  const manifestPath = (id: string) => path.join(root(), `${hash(id)}.json`);
  const dataPath = (row: Upload) => path.join(root(), `${row.storageKey}.bin`);
  const read = (file: string, limit: number): Buffer => {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail('file');
      const bytes = readFileSync(fd);
      if (bytes.length !== stat.size) fail('file');
      return bytes;
    } finally { closeSync(fd); }
  };
  const save = (row: Upload) => {
    const target = manifestPath(row.id);
    const temp = path.join(root(), `${randomBytes(24).toString('base64url')}.tmp`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(row)); fsyncSync(fd); } finally { closeSync(fd); }
    try { renameSync(temp, target); } finally { if (existsSync(temp)) unlinkSync(temp); }
  };
  const load = (id: string): Upload | null => {
    guestOpaqueIdSchema.parse(id);
    const file = manifestPath(id);
    let bytes: Buffer;
    try { bytes = read(file, 128 * 1024); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const row = JSON.parse(bytes.toString('utf8')) as Upload;
    if (row.id !== id || !/^[A-Za-z0-9_-]{32}$/.test(row.storageKey) || !mimes.includes(row.mime) ||
        !Number.isSafeInteger(row.size) || row.size < 1 || row.size > GUEST_ATTACHMENT_MAX_BYTES ||
        !Number.isSafeInteger(row.expiresAt) || typeof row.privateAfterRevoke !== 'boolean' || !['uploading', 'complete', 'cancelled'].includes(row.status) ||
        !Array.isArray(row.parts) || row.parts.length > GUEST_ATTACHMENT_MAX_BYTES / GUEST_CHUNK_MAX_BYTES ||
        row.parts.some(part => !Number.isSafeInteger(part.size) || part.size < 1 || part.size > GUEST_CHUNK_MAX_BYTES || !/^[0-9a-f]{64}$/.test(part.hash)) ||
        row.sender !== identity(row.guest) || (row.screenshotId !== undefined && (!guestOpaqueIdSchema.safeParse(row.screenshotId).success || row.mime !== 'text/plain' || row.screenshotId === row.id))) fail('manifest');
    return row;
  };
  const rows = () => readdirSync(root()).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => {
    const row = JSON.parse(read(path.join(root(), name), 128 * 1024).toString('utf8')) as Upload;
    if (typeof row.id !== 'string' || `${hash(row.id)}.json` !== name) fail('manifest');
    return load(row.id)!;
  });
  const messages = () => {
    const result: GuestMessage[] = [];
    let after = 0;
    for (;;) {
      const page = store.history(after, 100);
      result.push(...page);
      if (page.length < 100) return result;
      after = page.at(-1)!.seq;
    }
  };
  const published = (row: Upload) => messages().some(message => message.attachmentIds.includes(row.id));
  const discard = (row: Upload) => {
    // Unlink the entry itself: even a replaced symlink must never be followed during cleanup.
    try { unlinkSync(dataPath(row)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    row.status = 'cancelled'; row.parts = []; save(row);
  };
  const cleanup = (input: { allDrafts?: boolean } = {}) => {
    const state = store.state().state;
    const all = rows();
    const publishedIds = new Set(messages().flatMap(message => message.attachmentIds));
    for (const row of all) {
      if (row.status === 'cancelled' || publishedIds.has(row.id)) continue;
      let denied = false;
      if (row.guest) { try { store.resume(row.guest.proof, row.guest.guestKey); } catch { denied = true; } }
      if (input.allDrafts || state === 'closed' || state === 'revoked' || denied || row.expiresAt <= now()) discard(row);
    }
    const files = new Set(all.filter(row => row.status !== 'cancelled').map(row => `${row.storageKey}.bin`));
    for (const name of readdirSync(root())) {
      if (/^[A-Za-z0-9_-]{32}\.tmp$/.test(name) || /^[A-Za-z0-9_-]{32}\.bin$/.test(name) && !files.has(name)) unlinkSync(path.join(root(), name));
    }
  };
  const authorize = (guest?: GuestAttachmentSender, writing = false) => {
    checkSession();
    if (guest) {
      try { store.resume(guest.proof, guest.guestKey); } catch (error) { cleanup(); throw error; }
      if (store.state().state !== 'shared') fail('not-shared');
    }
    if (writing && (['closed', 'revoked'].includes(store.state().state) || store.operation())) fail('closed');
  };
  const bytesFor = (row: Upload) => {
    if (row.status === 'cancelled') fail('cancelled');
    const bytes = read(dataPath(row), GUEST_ATTACHMENT_MAX_BYTES);
    let offset = 0;
    for (const part of row.parts) {
      if (hash(bytes.subarray(offset, offset + part.size)) !== part.hash) fail('integrity');
      offset += part.size;
    }
    if (offset > row.size || bytes.length < offset || (row.status === 'complete' && (offset !== row.size || bytes.length !== offset))) fail('integrity');
    // A crash between the data fsync and manifest rename leaves only an unacknowledged tail.
    if (bytes.length > offset) {
      const fd = openSync(dataPath(row), constants.O_WRONLY | constants.O_NOFOLLOW);
      try { if (fstatSync(fd).nlink !== 1) fail('file'); ftruncateSync(fd, offset); fsyncSync(fd); } finally { closeSync(fd); }
    }
    const accepted = bytes.subarray(0, offset);
    if (options.containsSecret(ref, accepted)) { if (!published(row)) discard(row); fail('secret'); }
    return accepted;
  };
  const checkMime = (row: Upload, bytes: Buffer) => {
    let valid = false;
    if (row.mime === 'text/plain' || row.mime === 'application/json') {
      try { const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); if (row.mime === 'application/json') JSON.parse(text); valid = !text.includes('\0'); } catch { /* Invalid text remains unavailable. */ }
    } else if (row.mime === 'image/png') valid = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.length >= 20 && bytes.subarray(-8).equals(Buffer.from('49454e44ae426082', 'hex'));
    else if (row.mime === 'image/jpeg') valid = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.subarray(-2).equals(Buffer.from([0xff, 0xd9]));
    if (!valid) fail('mime');
  };
  const ready = (id: string, guest?: GuestAttachmentSender) => {
    const row = load(id) ?? fail('missing');
    if (row.sender !== identity(guest) || row.status !== 'complete') fail('unavailable');
    const bytes = bytesFor(row); checkMime(row, bytes);
    const stored = store.attachment(id);
    if (!stored || stored.storageKey !== row.storageKey || stored.mime !== row.mime || stored.size !== row.size) fail('integrity');
    return { row, bytes };
  };
  const checkScreenshots = (materials: ReturnType<typeof ready>[]) => {
    for (const { row, bytes } of materials) {
      const screenshot = row.screenshotId === undefined ? undefined : materials.find(value => value.row.id === row.screenshotId);
      const slot = row.mime === 'text/plain' && bytes.includes('{{parley:screenshot}}');
      if (row.screenshotId !== undefined && (screenshot?.row.mime !== 'image/png' || !slot) || slot && screenshot === undefined) fail('screenshot');
    }
  };
  const protectedValues = (): string[] => {
    const bases = [base, realpathSync(base)];
    const copyId = viewMap(ref.projectPath, ref.workId, map => map.sessions.find(session => session.id === ref.sessionId)?.guestLaunch?.copyId);
    const roots = bases.flatMap(work => [path.join(work, 'guest-attachments', ref.instanceId),
      ...(/^guest-[0-9a-f-]{36}$/.test(copyId ?? '') ? [path.join(work, 'agent-copies', copyId!, '1', 'guest-input')] : [])]);
    return roots.flatMap(root => {
      const escaped = JSON.stringify(root).slice(1, -1).replace(/ {2,}|[/@\x7f-\x9f]/g, value => [...value].map(character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
      return [root, root.replaceAll('/', '\\/'), escaped, encodeURI(root), encodeURIComponent(root)];
    });
  };
  const redact = (text: string) => {
    for (const value of protectedValues()) text = text.split(value).join('[guest material]');
    return text;
  };
  return {
    cleanup,
    redact,
    protectedSuffixBytes: (bytes: Uint8Array) => protectedSuffixLength(protectedValues(), bytes),
    async request(raw: unknown, guest?: GuestAttachmentSender): Promise<GuestServerMessage> {
      const message = guestClientMessageSchema.parse(raw);
      if (!message.type.startsWith('attachment.') || !('attachmentId' in message)) fail('operation');
      cleanup(); authorize(guest, message.type !== 'attachment.get');
      let row = load(message.attachmentId);
      const ack = (index: number): GuestServerMessage => ({ type: 'attachment.ack', attachmentId: message.attachmentId, index });
      if (message.type === 'attachment.start') {
        if (message.screenshotId !== undefined && (message.mime !== 'text/plain' || message.screenshotId === message.attachmentId)) fail('screenshot');
        if (row) {
          if (row.sender !== identity(guest) || row.mime !== message.mime || row.size !== message.size || row.screenshotId !== message.screenshotId || row.status === 'cancelled') fail('conflict');
          bytesFor(row); authorize(guest, true); return ack(0);
        }
        const all = rows();
        if (all.length >= maxRecords || all.filter(item => item.status !== 'cancelled').reduce((sum, item) => sum + item.size, 0) + message.size > maxBytes) fail('quota');
        row = { id: message.attachmentId, mime: message.mime, size: message.size, sender: identity(guest), ...(guest ? { guest } : {}), privateAfterRevoke: store.state().state === 'revoked',
          ...(message.screenshotId === undefined ? {} : { screenshotId: message.screenshotId }), storageKey: randomBytes(24).toString('base64url'), expiresAt: now() + GUEST_UPLOAD_TTL_MS, status: 'uploading', parts: [] };
        const fd = openSync(dataPath(row), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        closeSync(fd); save(row); authorize(guest, true); return ack(0);
      }
      if (!row) fail('missing');
      if (message.type === 'attachment.get') {
        const shared = guest ? store.guestAttachment(guest.proof, guest.guestKey, row.id) !== null : published(row);
        if (row.status !== 'complete' || (row.sender !== identity(guest) && !shared)) fail('unavailable');
        const bytes = bytesFor(row); checkMime(row, bytes);
        if (row.screenshotId !== undefined) {
          checkScreenshots([{ row, bytes }, ready(row.screenshotId, row.guest)]);
          const { id, screenshotId } = row;
          if (published(row) && !messages().some(message => message.attachmentIds.includes(id) && message.attachmentIds.includes(screenshotId))) fail('screenshot');
        }
        const index = message.index ?? 0;
        const part = row.parts[index] ?? fail('index');
        const offset = row.parts.slice(0, index).reduce((sum, item) => sum + item.size, 0);
        authorize(guest);
        return { type: 'attachment.chunk', attachmentId: row.id, index, mime: row.mime as 'text/plain' | 'application/json' | 'image/png' | 'image/jpeg', size: row.size,
          ...(row.screenshotId === undefined ? {} : { screenshotId: row.screenshotId }), data: bytes.subarray(offset, offset + part.size).toString('base64') };
      }
      if (row.sender !== identity(guest)) fail('sender');
      if (message.type === 'attachment.cancel') { if (published(row)) fail('published'); discard(row); authorize(guest); return ack(0); }
      if (message.type === 'attachment.chunk') {
        const data = Buffer.from(message.data, 'base64');
        if (data.toString('base64') !== message.data) fail('base64');
        if (row.status === 'cancelled') fail('cancelled');
        if (options.containsSecret(ref, data)) { if (!published(row)) discard(row); fail('secret'); }
        const accepted = row.parts.reduce((sum, part) => sum + part.size, 0);
        const fd = openSync(dataPath(row), constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size < accepted || row.status === 'complete' && (stat.size !== accepted || accepted !== row.size)) fail('integrity');
          if (stat.size > accepted) { ftruncateSync(fd, accepted); fsyncSync(fd); }
          if (message.index < row.parts.length) {
            const part = row.parts[message.index]!;
            if (part.size !== data.length || part.hash !== hash(data)) fail('conflict');
            const previous = Buffer.alloc(part.size);
            const offset = row.parts.slice(0, message.index).reduce((sum, item) => sum + item.size, 0);
            if (readSync(fd, previous, 0, previous.length, offset) !== previous.length || !previous.equals(data)) fail('integrity');
            authorize(guest, true); return ack(message.index + 1);
          }
          if (message.index !== row.parts.length) fail('sequence');
          if (row.status !== 'uploading' || accepted + data.length > row.size || row.parts.length >= GUEST_ATTACHMENT_MAX_BYTES / GUEST_CHUNK_MAX_BYTES) fail('size');
          writeFileSync(fd, data); fsyncSync(fd);
        } finally { closeSync(fd); }
        row.parts.push({ size: data.length, hash: hash(data) }); save(row); authorize(guest, true); return ack(message.index + 1);
      }
      if (message.type === 'attachment.complete') {
        const bytes = bytesFor(row);
        if (bytes.length !== row.size) fail('incomplete');
        checkMime(row, bytes);
        store.putAttachment({ id: row.id, mime: row.mime, size: row.size, storageKey: row.storageKey }, guest ? 'guest' : 'owner', guest?.proof, guest?.guestKey);
        row.status = 'complete'; save(row); authorize(guest, true); return ack(row.parts.length);
      }
      return fail('operation');
    },
    async publish(ids: string[], append: () => GuestMessage, guest?: GuestAttachmentSender): Promise<GuestMessage> {
      cleanup(); authorize(guest, true);
      if (ids.length > 16 || new Set(ids).size !== ids.length) fail('ids');
      const materials = ids.map(id => ready(id, guest));
      checkScreenshots(materials);
      authorize(guest, true);
      return append();
    },
    async materialize(input: Pick<GuestMessage, 'id' | 'author' | 'text' | 'attachmentIds'>, expectedAttempt?: string): Promise<GuestAttachmentLocator[]> {
      cleanup(); authorize();
      const message = messages().find(item => item.id === input.id) ?? fail('message');
      if (message.text !== input.text || JSON.stringify(message.author) !== JSON.stringify(input.author) || JSON.stringify(message.attachmentIds) !== JSON.stringify(input.attachmentIds)) fail('message');
      const attempt = viewMap(ref.projectPath, ref.workId, map => {
        const session = map.sessions.find(item => item.id === ref.sessionId);
        const launch = session?.guestLaunch;
        if (!session?.guest || session.lifecycle === 'closed' || map.work.status === 'archived' || launch?.version !== 1 ||
            !/^guest-[0-9a-f-]{36}$/.test(launch.copyId) || !guestLaunchShapeOk(session)) return fail('attempt');
        const attempt = path.join(base, 'agent-copies', launch.copyId, '1');
        // Here has no clone and no workspace: the attempt folder alone receives the materials.
        if (launch.mode !== 'here' && (session.workspace?.kind !== 'clone' || session.workspace.path !== path.join(attempt, 'clone') || session.workspace.branch !== `parley/guest/${launch.copyId}`)
          || expectedAttempt !== undefined && expectedAttempt !== attempt) fail('attempt');
        return { path: attempt, copyId: launch.copyId, here: launch.mode === 'here' };
      });
      const attempts = directory(directory(realpathSync(base), 'agent-copies', false), attempt.copyId, false);
      const checked = directory(attempts, '1', false);
      if (realpathSync(attempt.path) !== checked) fail('path');
      if (!attempt.here) directory(checked, 'clone', false);
      directory(checked, 'state', false);
      const destination = directory(checked, 'guest-input');
      const materials = message.attachmentIds.map(id => {
        const row = load(id) ?? fail('missing');
        if (message.author.kind === 'guest') {
          if (!row.guest) fail('sender');
          authorize(row.guest);
          if (!store.guestAttachment(row.guest.proof, row.guest.guestKey, id)) fail('unpublished');
        } else if (message.author.kind !== 'owner' || row.sender !== 'owner') fail('sender');
        return ready(id, row.guest);
      });
      checkScreenshots(materials);
      const locators = materials.map(({ row, bytes }): GuestAttachmentLocator => {
        const extension = { 'text/plain': 'txt', 'application/json': 'json', 'image/png': 'png', 'image/jpeg': 'jpg' }[row.mime];
        const file = path.join(destination, `${row.storageKey}.${extension}`);
        let fd: number | undefined;
        try {
          fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
          writeFileSync(fd, bytes); fsyncSync(fd);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        finally { if (fd !== undefined) closeSync(fd); }
        if (!read(file, row.size).equals(bytes)) fail('integrity');
        return { attachmentId: row.id, mime: row.mime, size: row.size, path: file };
      });
      for (let index = 0; index < materials.length; index++) {
        const { row } = materials[index]!;
        if (row.screenshotId !== undefined) {
          const screenshot = locators.find(item => item.attachmentId === row.screenshotId);
          if (screenshot?.mime !== 'image/png') fail('screenshot');
          locators[index]!.screenshotPath = screenshot.path;
        }
        if (row.guest) authorize(row.guest);
      }
      return locators;
    },
  };
}
