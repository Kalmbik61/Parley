/**
 * The journal of a native Grok TUI conversation (plan 2026-12-05, "Модель"): `updates.jsonl` (the `session/update`
 * stream) and `events.jsonl` (turns, phases, permissions) in `<GROK_HOME>/sessions/<dir of cwd>/<conversation id>/`.
 * Read by polling from a byte offset: on macOS `fs.watch` does not deliver appends to a file that stays open.
 * A file that appears later is read from its first line.
 * Only lines ended by a newline are consumed; an unfinished one waits for its continuation, kept as bytes.
 */

import { constants } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { FEED_INPUT_LIMIT } from '@parley/core';
import type { GrokSessionUpdate } from './transport.js';

export const GROK_JOURNAL_SEED_MAX_BYTES = 32 * 1024 * 1024;

/** The saved binding of a conversation: `session.grokBinding` and `session.providerSessionId`. */
export interface GrokJournalSource {
  home: string;
  cwd: string;
  sessionId: string;
}

export interface GrokJournalUpdate {
  frame: GrokSessionUpdate;
  /** The time of the journal line. */
  at: string;
}

/** A record of `events.jsonl` as written. */
export interface GrokJournalEvent {
  type: string;
  [key: string]: unknown;
}

export interface GrokJournalBatch {
  updates: GrokJournalUpdate[];
  events: GrokJournalEvent[];
}

export interface GrokJournal {
  /**
   * New complete records since the previous call; the first call reads what is there. `missing` — there is no journal
   * yet. `truncated` — a file got shorter: this reading is over, a new one starts from zero.
   */
  read(): Promise<GrokJournalBatch | 'missing' | 'truncated'>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const isDirectory = async (file: string): Promise<boolean> => {
  try { return (await stat(file)).isDirectory(); }
  catch { return false; }
};

const decoded = (name: string): string | undefined => {
  try { return decodeURIComponent(name); }
  catch { return undefined; }
};

/** The directory of the conversation, or nothing before Grok creates it. A directory of another cwd is never taken. */
export async function findGrokConversation({ home, cwd, sessionId }: GrokJournalSource): Promise<string | undefined> {
  if (!path.isAbsolute(home) || path.basename(sessionId) !== sessionId || sessionId === '..' || sessionId === '.') return;
  const sessions = path.join(home, 'sessions');
  const direct = path.join(sessions, encodeURIComponent(cwd), sessionId);
  if (await isDirectory(direct)) return direct;
  // Grok may escape other characters than `encodeURIComponent` does: compare the decoded names.
  const names = await readdir(sessions).catch(() => []);
  for (const name of names) {
    if (decoded(name) !== cwd) continue;
    const dir = path.join(sessions, name, sessionId);
    if (await isDirectory(dir)) return dir;
  }
  return;
}

function json(line: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(line)); }
  catch { return undefined; }
}

function journalUpdate(line: string, sessionId: string): GrokJournalUpdate | undefined {
  const row = json(line);
  if (row?.method !== 'session/update' && row?.method !== '_x.ai/session/update') return;
  const params = record(row.params);
  const update = record(params?.update);
  if (params?.sessionId !== sessionId || typeof update?.sessionUpdate !== 'string') return;
  const meta = record(params._meta);
  const ms = typeof row.timestamp_us === 'number' ? row.timestamp_us / 1000
    : typeof meta?.agentTimestampMs === 'number' ? meta.agentTimestampMs : 0;
  return {
    at: new Date(ms >= 0 && ms <= 8.64e15 ? ms : 0).toISOString(),
    // A journal block is finished text: nothing of it streams.
    frame: { sessionId, phase: 'history', update: update as GrokSessionUpdate['update'], ...(meta === undefined ? {} : { meta }) },
  };
}

function journalEvent(line: string): GrokJournalEvent | undefined {
  const row = json(line);
  return typeof row?.type === 'string' ? row as GrokJournalEvent : undefined;
}

function createLineTail(file: string, seedMaxBytes: number): () => Promise<string[] | 'missing' | 'truncated'> {
  let offset = -1;
  let rest: Buffer = Buffer.alloc(0);
  return async () => {
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { return 'missing'; }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return 'missing';
      let dropFirst = false;
      if (offset === -1) {
        offset = Math.max(0, info.size - seedMaxBytes);
        dropFirst = offset > 0;
      } else if (info.size < offset) return 'truncated';
      if (info.size === offset) return [];
      const chunk = Buffer.alloc(info.size - offset);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      offset += bytesRead;
      let data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      if (dropFirst) {
        const first = data.indexOf(0x0a);
        data = first === -1 ? Buffer.alloc(0) : data.subarray(first + 1);
      }
      const end = data.lastIndexOf(0x0a);
      if (end === -1) {
        rest = data;
        return [];
      }
      rest = Buffer.from(data.subarray(end + 1));
      return data.subarray(0, end).toString('utf8').split('\n');
    } finally {
      await handle.close();
    }
  };
}

export function createGrokJournal(source: GrokJournalSource, options: { seedMaxBytes?: number } = {}): GrokJournal {
  const seedMax = options.seedMaxBytes ?? GROK_JOURNAL_SEED_MAX_BYTES;
  let tails: Record<'updates' | 'events', ReturnType<typeof createLineTail>> | undefined;
  let found = false;
  return {
    async read() {
      if (tails === undefined) {
        const dir = await findGrokConversation(source);
        if (dir === undefined) return 'missing';
        tails = {
          updates: createLineTail(path.join(dir, 'updates.jsonl'), seedMax),
          events: createLineTail(path.join(dir, 'events.jsonl'), seedMax),
        };
      }
      // Events first: an end they report is then never ahead of the updates read after it.
      const events = await tails.events();
      const updates = await tails.updates();
      if (events === 'truncated' || updates === 'truncated') return 'truncated';
      // Grok 1.0.97 writes `updates.jsonl` with the first turn only: the journal is there once either file is.
      if (updates === 'missing' && events === 'missing' && !found) return 'missing';
      found = true;
      return {
        updates: (updates === 'missing' ? [] : updates).flatMap(line => journalUpdate(line, source.sessionId) ?? []),
        events: (events === 'missing' ? [] : events).flatMap(line => journalEvent(line) ?? []),
      };
    },
  };
}

/** `plan.md` of a conversation, cut at the limit of a card. */
export interface GrokPlanFile {
  text: string;
  truncated: boolean;
}

export async function readGrokPlan(source: GrokJournalSource): Promise<GrokPlanFile | undefined> {
  const dir = await findGrokConversation(source);
  if (dir === undefined) return;
  let handle;
  try { handle = await open(path.join(dir, 'plan.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return;
    const chunk = Buffer.alloc(Math.min(info.size, FEED_INPUT_LIMIT));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    return { text: chunk.subarray(0, bytesRead).toString('utf8'), truncated: info.size > bytesRead };
  } finally {
    await handle.close();
  }
}
