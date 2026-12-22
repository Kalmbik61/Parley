import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { workPaths } from '@parley/core';
import type { LinkMessage, LinkPerson, ShareLink } from '@parley/core';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, guestClientMessageSchema } from '@parley/protocol/remote';
import type { GuestClientMessage, GuestErrorCode, GuestServerMessage } from '@parley/protocol/remote';
import type { GuestAttachmentLocator } from '../guest/attachments.js';

export const LINK_UPLOADS_PER_PERSON = 4;
export const LINK_UPLOADS_MAX_BYTES = 64 * 1024 * 1024;
export const LINK_FILES_MAX_BYTES = 64 * 1024 * 1024;
export const LINK_FILES_MAX = 256;
export const LINK_UPLOAD_TTL_MS = 60 * 60 * 1000;

const EXTENSIONS = { 'text/plain': 'txt', 'application/json': 'json', 'image/png': 'png', 'image/jpeg': 'jpg' } as const;
type Mime = keyof typeof EXTENSIONS;
interface Upload { linkId: string; personId: string; mime: Mime; size: number; screenshotId?: string; parts: Buffer[]; received: number; expiresAt: number }
interface Stored { path: string; mime: Mime; size: number }

class Refusal extends Error {
  constructor(readonly code: GuestErrorCode) { super(`link-attachment-${code}`); }
}
function fail(code: GuestErrorCode): never { throw new Refusal(code); }
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
function entry(file: string): Stats | null {
  try { return lstatSync(file); } catch (error) { if (missing(error)) return null; throw error; }
}
/** The only name a file of a person can have: nothing the guest sends is ever part of a path. */
const stem = (personId: string, attachmentId: string) => createHash('sha256').update(JSON.stringify([personId, attachmentId])).digest('hex');

/** The folder of a link's files; `null` — it is not there yet and was not asked for. A link in place of a folder is refused. */
function folder(link: ShareLink, create: boolean): string | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(link.linkId)) fail('unavailable');
  let dir = realpathSync(workPaths(link.projectPath, link.workId).dir);
  for (const name of ['link-attachments', link.linkId]) {
    dir = path.join(dir, name);
    if (create) { try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; } }
    const stat = entry(dir);
    if (stat === null) return null;
    if (!stat.isDirectory() || realpathSync(dir) !== dir) fail('unavailable');
  }
  return dir;
}

/** A finished file of this person. There is no manifest: its type and size are what the name and the disk say. */
function stored(link: ShareLink, personId: string, attachmentId: string): Stored | null {
  const dir = folder(link, false);
  if (dir === null) return null;
  for (const [mime, extension] of Object.entries(EXTENSIONS) as [Mime, string][]) {
    const file = path.join(dir, `${stem(personId, attachmentId)}.${extension}`);
    const stat = entry(file);
    if (stat === null) continue;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > GUEST_ATTACHMENT_MAX_BYTES) fail('unavailable');
    return { path: file, mime, size: stat.size };
  }
  return null;
}
function read(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > GUEST_ATTACHMENT_MAX_BYTES) fail('unavailable');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
/** Without a manifest a half-written file would pass for a whole one, so it gets its name only when complete. */
function write(dir: string, name: string, bytes: Buffer): void {
  const temp = path.join(dir, `${randomBytes(24).toString('base64url')}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path.join(dir, name));
  } finally { if (entry(temp) !== null) unlinkSync(temp); }
}

function validContent(mime: Mime, bytes: Buffer): boolean {
  if (mime === 'image/png') return bytes.length >= 20 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.subarray(-8).equals(Buffer.from('49454e44ae426082', 'hex'));
  if (mime === 'image/jpeg') return bytes.length >= 4 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) && bytes.subarray(-2).equals(Buffer.from('ffd9', 'hex'));
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (mime === 'application/json') JSON.parse(text);
    return !text.includes('\0');
  } catch { return false; }
}

/**
 * Files the people of a session link attach to their messages. Access is checked by the caller (`link/access.ts`).
 * An unfinished upload lives in memory; a finished one is a single file in the workspace and stays as long as it does.
 */
export function createLinkAttachments(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const uploads = new Map<string, Upload>();
  /** Which PNG goes with a Markdown file. Forgotten on restart: both stay as separate files. */
  const screenshots = new Map<string, string>();
  const key = (link: ShareLink, personId: string, attachmentId: string) => `${link.linkId}/${stem(personId, attachmentId)}`;

  const cleanup = () => { for (const [id, upload] of uploads) if (upload.expiresAt <= now()) uploads.delete(id); };

  /** Refuses a new upload that would not fit, counting the declared size of everything still on the way. */
  const reserve = (link: ShareLink, personId: string, size: number) => {
    const pending = [...uploads.values()];
    if (pending.filter(upload => upload.personId === personId).length >= LINK_UPLOADS_PER_PERSON
      || pending.reduce((sum, upload) => sum + upload.size, size) > LINK_UPLOADS_MAX_BYTES) fail('rate_limited');
    const own = pending.filter(upload => upload.linkId === link.linkId);
    let files = own.length + 1;
    let bytes = own.reduce((sum, upload) => sum + upload.size, size);
    const dir = folder(link, false);
    for (const name of dir === null ? [] : readdirSync(dir)) {
      const file = path.join(dir!, name);
      // Writing is synchronous, so a temporary file seen here was left by a Host that died.
      if (name.endsWith('.tmp')) unlinkSync(file);
      else { files += 1; bytes += lstatSync(file).size; }
    }
    if (files > LINK_FILES_MAX || bytes > LINK_FILES_MAX_BYTES) fail('too_large');
  };

  const handle = (link: ShareLink, { personId }: LinkPerson, message: Extract<GuestClientMessage, { attachmentId: string }>): number => {
    const { attachmentId } = message;
    const id = key(link, personId, attachmentId);
    const done = stored(link, personId, attachmentId);
    const upload = uploads.get(id);
    switch (message.type) {
      case 'attachment.start': {
        const known = done ?? upload;
        if (known) {
          const screenshotId = done ? screenshots.get(id) ?? message.screenshotId : upload!.screenshotId;
          if (known.mime !== message.mime || known.size !== message.size || screenshotId !== message.screenshotId) fail('bad_request');
          return 0;
        }
        reserve(link, personId, message.size);
        uploads.set(id, { linkId: link.linkId, personId, mime: message.mime, size: message.size, parts: [], received: 0, expiresAt: now() + LINK_UPLOAD_TTL_MS,
          ...(message.screenshotId === undefined ? {} : { screenshotId: message.screenshotId }) });
        return 0;
      }
      case 'attachment.chunk': {
        const size = done?.size ?? upload?.size ?? fail('not_found');
        const data = Buffer.from(message.data, 'base64');
        // Every part but the last is full, so a repeated one is found by its index even in the finished file.
        const offset = message.index * GUEST_CHUNK_MAX_BYTES;
        if (offset >= size || data.length !== Math.min(GUEST_CHUNK_MAX_BYTES, size - offset)) fail('bad_request');
        const previous = done ? read(done.path).subarray(offset, offset + data.length) : upload!.parts[message.index];
        if (previous) { if (!previous.equals(data)) fail('bad_request'); }
        else {
          if (message.index !== upload!.parts.length) fail('bad_request');
          upload!.parts.push(data);
          upload!.received += data.length;
        }
        return message.index + 1;
      }
      case 'attachment.complete': {
        if (done) return Math.ceil(done.size / GUEST_CHUNK_MAX_BYTES);
        if (!upload) fail('not_found');
        if (upload.received !== upload.size) fail('bad_request');
        const bytes = Buffer.concat(upload.parts);
        if (!validContent(upload.mime, bytes)) { uploads.delete(id); fail('bad_request'); }
        write(folder(link, true)!, `${stem(personId, attachmentId)}.${EXTENSIONS[upload.mime]}`, bytes);
        uploads.delete(id);
        if (upload.screenshotId !== undefined) screenshots.set(id, upload.screenshotId);
        return upload.parts.length;
      }
      // A finished file may already be in a message, so only an unfinished upload is dropped.
      case 'attachment.cancel': uploads.delete(id); return 0;
      // The page shows only the number of files.
      case 'attachment.get': return fail('bad_request');
    }
  };

  /** The files of one message, all finished and of this person; `null` otherwise. */
  const locate = (link: ShareLink, personId: string, ids: readonly string[]): GuestAttachmentLocator[] | null => {
    if (ids.length > 16 || new Set(ids).size !== ids.length) return null;
    const found: GuestAttachmentLocator[] = [];
    for (const attachmentId of ids) {
      const file = stored(link, personId, attachmentId);
      if (file === null) return null;
      found.push({ attachmentId, ...file });
    }
    for (const locator of found) {
      const screenshotId = screenshots.get(key(link, personId, locator.attachmentId));
      if (screenshotId === undefined) continue;
      const screenshot = found.find(item => item.attachmentId === screenshotId);
      if (screenshot?.mime !== 'image/png') return null;
      locator.screenshotPath = screenshot.path;
    }
    return found;
  };

  return {
    cleanup,
    request(link: ShareLink, person: LinkPerson, raw: GuestClientMessage): GuestServerMessage {
      cleanup();
      const parsed = guestClientMessageSchema.safeParse(raw);
      if (!parsed.success || !('attachmentId' in parsed.data)) return { type: 'guest.error', code: 'bad_request' };
      const message = parsed.data;
      try { return { type: 'attachment.ack', attachmentId: message.attachmentId, index: handle(link, person, message) }; }
      catch (error) { return { type: 'guest.error', code: error instanceof Refusal ? error.code : 'unavailable' }; }
    },
    /** Whether a message of this person may name these files. */
    complete(link: ShareLink, person: LinkPerson, ids: readonly string[]): boolean {
      try { return locate(link, person.personId, ids) !== null; } catch { return false; }
    },
    /** Where the agent finds the files of an accepted message. Throws when one is gone or replaced. */
    materials(link: ShareLink, message: LinkMessage): GuestAttachmentLocator[] {
      return locate(link, message.personId, message.attachmentIds) ?? fail('not_found');
    },
  };
}
export type LinkAttachments = ReturnType<typeof createLinkAttachments>;
