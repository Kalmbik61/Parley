import { createHmac, randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  feedFromCodexRollout, feedFromQwenTranscript, feedFromTranscript, isClaudeCode, qwenRecordOf,
  isValidCustomProviderId, rolloutRecordOf, workPaths,
  type FeedItem, type PreviousConversationBinding, type RawRecord, type RolloutRecord,
} from '@parley/core';
import { feedItem, refKey, type Result, type SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { readGrokFeed } from './grok-feed.js';

export interface HistoryLog {
  file: string;
  root: string;
}

const PAGE_ITEMS = 100;
const PAGE_BYTES = 2 * 1024 * 1024 - 1024;
const SNAPSHOT_BYTES = 5 * 1024 * 1024;
const LOG_WINDOW_BYTES = 4 * 1024 * 1024;
const LOG_RECORD_BYTES = 16 * 1024 * 1024;
const LOG_HEADER_BYTES = 1024 * 1024;
const LF = 10;
const AVAILABLE_HANDLES = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type HistoryPage = Result<'feed.historyPage'>;
type Position = { source: string; end: number; index: number | null; seek?: true };
type Projection = { source: string; end: number; older: number; items: FeedItem[]; seekOlder?: true };
const unavailable = (): HistoryPage => ({ items: [], before: null, unavailable: true });
const badCursor = () => new HostError('bad_request', 'Invalid conversation history cursor');

const isRecord = (raw: unknown): raw is RawRecord =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw);

function parse(line: string): RawRecord | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

function snapshotName(ref: SessionRef, id: string): string {
  return createHash('sha256').update(JSON.stringify([ref.sessionId, id])).digest('hex') + '.json';
}

/** Walk the owning work state without following directory symlinks, including the archive directory. */
async function archiveDirectory(ref: SessionRef, leaf: 'feed-history' | 'grok-feed', create = false): Promise<string | null> {
  if (!/^w-\d+$/.test(ref.workId) || !/^s-\d+$/.test(ref.sessionId)) return null;
  const project = await realpath(ref.projectPath);
  const parts = path.relative(project, workPaths(project, ref.workId).dir).split(path.sep);
  parts.push(leaf);
  let dir = project;
  for (const [index, part] of parts.entries()) {
    if (part === '' || part === '.' || part === '..') return null;
    const parent = dir;
    dir = path.join(parent, part);
    let info = await lstat(dir).catch(absent);
    if (info === undefined && create && index === parts.length - 1) {
      if (await realpath(parent) !== parent) return null;
      await mkdir(dir, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
      info = await lstat(dir).catch(absent);
    }
    if (info?.isDirectory() !== true) return null;
  }
  return await realpath(dir) === dir ? dir : null;
}

function absent(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  return undefined;
}

async function openScoped({ root, file }: HistoryLog): Promise<FileHandle | null> {
  try {
    const [resolvedRoot, resolvedFile] = await Promise.all([realpath(root), realpath(file)]);
    const relative = path.relative(resolvedRoot, resolvedFile);
    if (relative === '' || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    return await open(file, AVAILABLE_HANDLES);
  } catch { return null; }
}

async function readBytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

// History is display only. Never repeat session-level mail or leave even a transient decision pending.
function archiveItems(items: readonly FeedItem[]): FeedItem[] {
  return items.flatMap((item): FeedItem[] => {
    if (item.kind === 'mail') return [];
    if ((item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan') && item.state === 'pending') {
      return [{ ...item, state: 'stale' }];
    }
    if (item.kind === 'text' && item.streaming) return [{ ...item, streaming: false }];
    return [item];
  });
}

function displayModel(items: readonly FeedItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind !== 'notice') continue;
    if (item.notice.type === 'model-switch' && item.notice.to !== null) return item.notice.to;
    if (item.notice.type === 'session-start' && item.notice.model !== null) return item.notice.model;
  }
  return null;
}

// A carry marker alone is not proof. The fork must show an identical provider-issued message
// or tool identity with its original timestamp and content before any row can be coalesced.
function copyKey(item: FeedItem): string | null {
  if (item.kind === 'prompt') return JSON.stringify(['prompt', item.at, item.text]);
  if (item.kind === 'text' && item.messageId !== null) return JSON.stringify(['text', item.at, item.messageId, item.text]);
  if (item.kind === 'tool' || item.kind === 'agent') return JSON.stringify([item.kind, item.at, item.toolUseId, item.kind === 'tool' ? item.name : item.agentId]);
  return null;
}

function copiedKeys(source: readonly FeedItem[], destination: readonly FeedItem[]): ReadonlySet<string> {
  const present = new Set(destination.map(copyKey));
  const matching = new Set<string>();
  let proven = false;
  for (const item of source) {
    const key = copyKey(item);
    if (key === null || !present.has(key)) continue;
    matching.add(key);
    if (item.kind !== 'prompt') proven = true;
  }
  return proven ? matching : new Set<string>();
}

type LogRow = { at: number; row: RawRecord };
type LogWindow = { start: number; end: number; rows: LogRow[]; oversized?: true; seekOlder?: true };

function parseWindow(bytes: Buffer, start: number): LogRow[] {
  const rows: LogRow[] = [];
  let line = 0;
  for (let next = bytes.indexOf(LF); next !== -1; next = bytes.indexOf(LF, line)) {
    const row = parse(bytes.toString('utf8', line, next));
    if (row !== null) rows.push({ at: start + line, row });
    line = next + 1;
  }
  return rows;
}

async function readLogWindow(handle: FileHandle, end: number, seek = false): Promise<LogWindow> {
  if (seek) {
    // Continue past an already reported oversized record (or a trailing partial line), one bounded chunk per page.
    const start = Math.max(0, end - LOG_WINDOW_BYTES);
    const newline = (await readBytes(handle, start, end - start)).lastIndexOf(LF);
    if (newline === -1) return { start, end, rows: [], seekOlder: true };
    end = start + newline + 1;
  }
  const from = Math.max(0, end - LOG_WINDOW_BYTES - 1);
  const bytes = await readBytes(handle, from, end - from);
  if (from === 0) return { start: 0, end, rows: parseWindow(bytes, 0) };
  const first = bytes.indexOf(LF);
  if (first === -1) return { start: from, end, rows: [], seekOlder: true };
  if (first < bytes.length - 1) {
    // The extra byte preserves a record starting exactly at the window boundary. Otherwise defer its crossing prefix.
    const start = from + first + 1;
    return { start, end, rows: parseWindow(bytes.subarray(first + 1), start) };
  }
  // Only the final delimiter fits. Read this record alone, with a separate ceiling including its terminator.
  const lookback = Math.max(0, end - LOG_RECORD_BYTES - 1);
  const record = await readBytes(handle, lookback, end - lookback);
  const previous = record.lastIndexOf(LF, record.length - 2);
  if (previous < 0 && lookback > 0) return { start: lookback, end, rows: [], oversized: true, seekOlder: true };
  const start = lookback + previous + 1;
  if (end - start > LOG_RECORD_BYTES) return { start, end, rows: [], oversized: true };
  return { start, end, rows: parseWindow(record.subarray(previous + 1), start) };
}

function isTurnBoundary(row: RawRecord, codex: boolean): boolean {
  if (codex) return row['type'] === 'event_msg' && isRecord(row['payload']) && row['payload']['type'] === 'task_started';
  if (row['type'] !== 'user' || row['isMeta'] === true) return false;
  const message = row['message'];
  return isRecord(message) && (typeof message['content'] === 'string' ||
    (Array.isArray(message['content']) && message['content'].some(part => isRecord(part) && part['type'] === 'text')));
}

// Older Codex journals have no item_completed. Prefer the UI-facing event over its duplicated wire message.
function codexDisplay(rows: Array<{ at: number; row: RawRecord }>): readonly FeedItem[] {
  const parts: RolloutRecord[][] = [];
  let turn: RolloutRecord[] = [];
  const offsets = new Map<RolloutRecord, number>();
  for (const { at, row } of rows) {
    const record = rolloutRecordOf(row);
    if (record === null) continue;
    if (isTurnBoundary(row, true) && turn.length !== 0) {
      parts.push(turn);
      turn = [];
    }
    offsets.set(record, at);
    turn.push(record);
  }
  parts.push(turn);
  const projected = parts.flatMap(records => {
    if (records.some(record => record.type === 'event_msg' && record.payload['type'] === 'item_completed')) return records;
    const events = new Set(records.flatMap(record => record.type === 'event_msg' ? [record.payload['type']] : []));
    return records.map(record => {
      const { type, payload } = record;
      let item: 'UserMessage' | 'AgentMessage' | undefined;
      let content: unknown;
      if (type === 'event_msg' && (payload['type'] === 'user_message' || payload['type'] === 'agent_message')) {
        item = payload['type'] === 'user_message' ? 'UserMessage' : 'AgentMessage';
        content = payload['message'];
      } else if (type === 'response_item' && payload['type'] === 'message' && payload['role'] === 'assistant' &&
        !events.has('agent_message')) {
        item = 'AgentMessage';
        content = payload['content'];
      }
      return item === undefined ? record : {
        ...record,
        type: 'event_msg',
        payload: { type: 'item_completed', item: { id: 'legacy-' + offsets.get(record), type: item, content } },
      };
    });
  });
  return feedFromCodexRollout(projected).state.items;
}

export function createFeedHistory(options: {
  bindings(ref: SessionRef): PreviousConversationBinding[];
  log?(binding: PreviousConversationBinding, waitForIndex: boolean): Promise<HistoryLog | null>;
  retained?(ref: SessionRef, binding: PreviousConversationBinding): Promise<FeedItem[] | null>;
  liveCarry?(ref: SessionRef): { source: PreviousConversationBinding; items: readonly FeedItem[] } | null;
  warn(ref: SessionRef, error: unknown): void;
}): {
  history(ref: SessionRef): Promise<Result<'feed.history'>>;
  page(ref: SessionRef, id: string, before?: string): Promise<HistoryPage>;
  freeze(ref: SessionRef, id: string, items: readonly FeedItem[]): Promise<void>;
  flush(): Promise<void>;
} {
  const secret = randomBytes(32);
  const writes = new Map<string, Promise<void>>();
  const sign = (scope: string, body: string) => createHmac('sha256', secret).update(scope).update('\0').update(body).digest();
  const encode = (scope: string, position: Position): string => {
    const body = Buffer.from(JSON.stringify(position)).toString('base64url');
    return body + '.' + sign(scope, body).toString('base64url');
  };
  function decode(scope: string, before: string | undefined): Position | undefined {
    if (before === undefined) return;
    const parts = /^([\w-]{1,600})\.([\w-]{43})$/.exec(before);
    if (parts === null || !timingSafeEqual(sign(scope, parts[1]!), Buffer.from(parts[2]!, 'base64url'))) throw badCursor();
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Position;
  }

  async function freeze(ref: SessionRef, id: string, items: readonly FeedItem[]): Promise<void> {
    const archived = archiveItems(items);
    if (archived.length === 0) return;
    const key = JSON.stringify([refKey(ref), id]);
    const pending = writes.get(key);
    if (pending !== undefined) return pending;
    const data = JSON.stringify({ version: 1, id, model: displayModel(archived), items: archived });
    if (Buffer.byteLength(data) > SNAPSHOT_BYTES) return;
    const work = async () => {
      const dir = await archiveDirectory(ref, 'feed-history', true);
      if (dir === null) return;
      const file = path.join(dir, snapshotName(ref, id));
      const existing = await lstat(file).catch(absent);
      if (existing !== undefined && !existing.isFile()) return;
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        if (await realpath(dir) !== dir) return;
        const handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(data); } finally { await handle.close(); }
        if (await archiveDirectory(ref, 'feed-history') === dir) {
          const destination = await lstat(file).catch(absent);
          if (destination === undefined || destination.isFile()) await rename(temporary, file);
        }
      } finally {
        if (await realpath(dir).catch(absent) === dir) await rm(temporary, { force: true });
      }
    };
    const write = work().catch(error => options.warn(ref, error)).finally(() => { writes.delete(key); });
    writes.set(key, write);
    await write;
  }

  // All inputs used to resolve disk sources are from the re-resolved Parley binding, never the RPC params.
  async function native(binding: PreviousConversationBinding, pos: Position | undefined, waitForIndex = false): Promise<Projection | null> {
    const provider = binding.provider;
    const codex = provider === 'codex' || (provider.startsWith('codex-') && isValidCustomProviderId(provider));
    const claude = isClaudeCode(provider);
    if (!codex && !claude && provider !== 'qwen') return null;
    const id = binding.providerSessionId;
    const cutoff = Date.parse(binding.endedAt);
    if (id === null || !Number.isFinite(cutoff)) return null;
    const log = await options.log?.(binding, waitForIndex);
    if (log == null) return null;
    const handle = await openScoped(log);
    if (handle === null) return null;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      const source = 'native:' + stat.dev + ':' + stat.ino;
      if (pos !== undefined && pos.source !== source) return null;
      const end = pos?.end ?? stat.size;
      if (end > stat.size) return null;
      if (codex) {
        const head = await readBytes(handle, 0, Math.min(LOG_HEADER_BYTES, end));
        const newline = head.indexOf(10);
        const meta = newline === -1 ? null : parse(head.toString('utf8', 0, newline));
        if (meta?.['type'] !== 'session_meta' || !isRecord(meta['payload']) || meta['payload']['id'] !== id) return null;
      }
      const window = await readLogWindow(handle, end, pos?.seek);
      const { start } = window;
      const rows = window.rows.filter(({ row }) => {
        if (!codex && row['sessionId'] !== id) return false;
        if (codex && isRecord(row['payload']) && typeof row['payload']['thread_id'] === 'string' && row['payload']['thread_id'] !== id) return false;
        if (provider === 'qwen' && binding.qwenTranscript !== undefined && row['cwd'] !== binding.qwenTranscript.cwd) return false;
        const time = typeof row['timestamp'] === 'string' ? Date.parse(row['timestamp']) : NaN;
        return Number.isFinite(time) && time <= cutoff;
      });
      // Where possible, start at a whole turn. Everything before it is replayed on the older window.
      const boundary = start > 0 ? rows.findIndex(({ row }) => isTurnBoundary(row, codex)) : -1;
      const wholeTurn = boundary !== -1 && rows[boundary]!.at < window.end - LOG_WINDOW_BYTES / 2;
      const older = wholeTurn ? rows[boundary]!.at : rows[0]?.at ?? start;
      const chosen = wholeTurn ? rows.slice(boundary) : rows;
      const items = codex ? codexDisplay(chosen) : provider === 'qwen'
        ? feedFromQwenTranscript(chosen.flatMap(({ row }) => qwenRecordOf(row) ?? [])).state.items
        : feedFromTranscript(chosen.map(({ row }) => row), { context: 'child' }).items;
      const display = archiveItems(items);
      if (window.oversized) display.push({
        kind: 'error', id: 'large-history-record', at: binding.endedAt,
        error: 'history-record-too-large', message: 'This transcript record is too large to display in Chat history.',
      });
      if (pos === undefined && start === 0 && display.length === 0) return null;
      return { source, end: window.end, older: start === 0 ? 0 : older, items: display,
        ...(window.seekOlder ? { seekOlder: true } : {}) };
    } catch { return null; }
    finally { await handle.close(); }
  }

  async function openSnapshot(ref: SessionRef, id: string): Promise<FileHandle | null> {
    await writes.get(JSON.stringify([refKey(ref), id]));
    try {
      const dir = await archiveDirectory(ref, 'feed-history');
      return dir === null ? null : await open(path.join(dir, snapshotName(ref, id)), AVAILABLE_HANDLES);
    } catch { return null; }
  }

  async function captured(ref: SessionRef, binding: PreviousConversationBinding): Promise<Projection | null> {
    const handle = await openSnapshot(ref, binding.id);
    let items: FeedItem[] | null = null;
    if (handle !== null) {
      try {
        const stat = await handle.stat();
        if (stat.isFile() && stat.size <= SNAPSHOT_BYTES) {
          const data = parse((await readBytes(handle, 0, stat.size)).toString('utf8'));
          if (data?.['id'] === binding.id && data['version'] === 1) {
            const result = feedItem.array().safeParse(data['items']);
            if (result.success) items = result.data;
          }
        }
      } catch { /* Unreadable snapshot is not a history source. */ }
      finally { await handle.close(); }
    }
    if (items === null && binding.provider === 'grok' && binding.providerSessionId !== null &&
      await archiveDirectory(ref, 'grok-feed').catch(() => null) !== null) {
      const cache = await readGrokFeed(ref, binding.providerSessionId);
      const cutoff = Date.parse(binding.endedAt);
      if (cache !== null) items = archiveItems(cache.items.filter(item => Date.parse(item.at) <= cutoff));
    }
    if (items === null) {
      const retained = await options.retained?.(ref, binding);
      if (retained != null) items = archiveItems(retained);
    }
    return items === null ? null : { source: 'capture', end: 0, older: 0, items };
  }

  async function snapshotModel(ref: SessionRef, binding: PreviousConversationBinding): Promise<string | null> {
    const handle = await openSnapshot(ref, binding.id);
    if (handle === null) return null;
    try {
      if (!(await handle.stat()).isFile()) return null;
      const head = (await readBytes(handle, 0, 1024)).toString('utf8');
      const at = head.indexOf(',"items":');
      const data = at === -1 ? null : parse(head.slice(0, at) + '}');
      return data?.['id'] === binding.id && typeof data['model'] === 'string' ? data['model'] : null;
    } catch { return null; }
    finally { await handle.close(); }
  }

  return {
    async history(ref) {
      const bindings = options.bindings(ref);
      const carry = options.liveCarry?.(ref);
      let coalesced: string | null = null;
      if (carry != null && bindings.some(binding => binding.id === carry.source.id)) {
        const source = await native(carry.source, undefined) ?? await captured(ref, carry.source);
        if (source !== null && source.older === 0) {
          const keys = copiedKeys(source.items, carry.items);
          const visible = source.items.filter(item => item.kind !== 'notice' && item.kind !== 'turn');
          if (keys.size > 0 && visible.every(item => {
            const key = copyKey(item);
            return key !== null && keys.has(key);
          })) coalesced = carry.source.id;
        }
      }
      const segments = [];
      for (const binding of bindings) {
        const { id, provider, model, endedAt } = binding;
        if (id === coalesced) continue;
        const last = bindings.at(-1)?.id === id;
        const known = model ?? await snapshotModel(ref, binding) ??
          (last && provider === 'codex' ? displayModel((await native(binding, undefined))?.items ?? []) : null);
        segments.push({ id, provider, model: known, endedAt });
      }
      const current = new Set(options.bindings(ref).map(binding => binding.id));
      const result = { segments: segments.filter(segment => current.has(segment.id)) };
      if (Buffer.byteLength(JSON.stringify(result)) > PAGE_BYTES) {
        throw new HostError('internal', 'Conversation history list exceeds the response size limit');
      }
      return result;
    },
    async page(ref, id, before) {
      const binding = options.bindings(ref).find(segment => segment.id === id);
      if (binding === undefined) throw new HostError('not_found', 'Conversation history segment not found');
      const scope = JSON.stringify([refKey(ref), id]);
      const pos = decode(scope, before);
      let projection = pos?.source === 'capture' ? await captured(ref, binding) : await native(binding, pos);
      if (projection === null && pos === undefined) {
        projection = await captured(ref, binding);
        if (projection === null) projection = await native(binding, undefined, true);
      }
      // Work can be removed, or a provisional transition canceled, while the disk was being read.
      if (!options.bindings(ref).some(segment => segment.id === id)) {
        throw new HostError('not_found', 'Conversation history segment not found');
      }
      if (projection === null) return unavailable();
      const { source, end, older, items, seekOlder } = projection;
      const liveCarry = options.liveCarry?.(ref);
      const predecessor = binding.carriedFrom;
      let duplicates: ReadonlySet<string> = new Set();
      if (liveCarry?.source.id === id) duplicates = copiedKeys(items, liveCarry.items);
      else if (predecessor !== undefined) {
        const prior = options.bindings(ref).find(candidate => candidate.provider === predecessor.provider &&
          candidate.providerSessionId === predecessor.providerSessionId);
        if (prior !== undefined && prior.id !== id) {
          const original = await native(prior, undefined) ?? await captured(ref, prior);
          if (original !== null) duplicates = copiedKeys(items, original.items);
        }
      }
      if (!options.bindings(ref).some(segment => segment.id === id)) {
        throw new HostError('not_found', 'Conversation history segment not found');
      }
      const index = Math.min(pos?.index ?? items.length, items.length);
      const output: FeedItem[] = [];
      let remaining = PAGE_BYTES;
      let next = index;
      while (next > 0 && output.length < PAGE_ITEMS) {
        let item = items[next - 1]!;
        const key = duplicates.size > 0 ? copyKey(item) : null;
        if (key !== null && duplicates.has(key)) {
          next--;
          continue;
        }
        if ('cardId' in item) item = { ...item, cardId: 'history:' + id + ':' + item.cardId };
        if (source !== 'capture') item = { ...item, id: end + ':' + item.id };
        let bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > PAGE_BYTES) {
          item = { kind: 'error', id: 'large-history-item:' + next, at: item.at,
            error: 'history-item-too-large', message: 'This item is too large to display in Chat history.' };
          bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
        }
        if (bytes > remaining) break;
        output.push(item);
        remaining -= bytes;
        next--;
      }
      const previous: Position | null = next > 0 ? { source, end, index: next }
        : older > 0 ? { source, end: older, index: null, ...(seekOlder ? { seek: true } : {}) } : null;
      return { items: output.reverse(), before: previous === null ? null : encode(scope, previous) };
    },
    freeze,
    async flush() {
      await Promise.all(writes.values());
    },
  };
}
