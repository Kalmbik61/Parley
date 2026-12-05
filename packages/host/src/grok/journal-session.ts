/**
 * The reading of a native Grok journal bound to the live PTY of its session (model: `kimi/native-session.ts`): one loop
 * of `POLL_MS` over both files, and a last read after the process exits. It hands out feed events only; activity,
 * readiness and requests (plan 2026-12-05, tasks T2–T4) belong to the same loop.
 */

import { refKey, type SessionRef } from '@parley/protocol';
import type { Log } from '../log.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { createGrokJournal, type GrokJournal, type GrokJournalBatch, type GrokJournalSource } from './journal.js';

const POLL_MS = 120;

export interface GrokJournalReading {
  /** Identity of one reading from zero. */
  reading: object;
  sessionId: string;
  /** The first batch of a reading: it replaces whatever the feed holds. */
  reset: boolean;
  batch: GrokJournalBatch;
}

interface Options {
  pty: PtyManager;
  log: Pick<Log, 'warn'>;
  /** Called on every poll once the journal exists. `false` — the receiver lost this reading: start again from zero. */
  feed(ref: SessionRef, reading: GrokJournalReading): boolean;
  /** The process of this reading exited and its journal is read to the end. */
  ended(ref: SessionRef, reading: object): void;
}

interface Live {
  ref: SessionRef;
  source: GrokJournalSource;
  pid?: number;
  journal?: GrokJournal;
  delivered: boolean;
  warned?: true;
  queue: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

export function createGrokJournalSessions(options: Options) {
  const { pty } = options;
  const liveByRef = new Map<string, Live>();
  const current = (live: Live) => liveByRef.get(refKey(live.ref)) === live;
  const running = (live: Live) => current(live) && pty.get(live.ref)?.pid === live.pid;
  const restart = (live: Live) => {
    delete live.journal;
    live.delivered = false;
  };

  function read(live: Live): Promise<void> {
    live.queue = live.queue.then(async () => {
      if (!current(live)) return;
      const journal = live.journal ??= createGrokJournal(live.source);
      const batch = await journal.read();
      if (!current(live) || batch === 'missing') return;
      if (batch === 'truncated') return restart(live);
      const reset = !live.delivered;
      live.delivered = true;
      if (!options.feed(live.ref, { reading: journal, sessionId: live.source.sessionId, reset, batch })) restart(live);
    }).catch((error: unknown) => {
      // A batch lost halfway cannot be appended to: the next poll reads from zero. One warning per process.
      restart(live);
      if (live.warned) return;
      live.warned = true;
      options.log.warn('Grok journal could not be read', { ref: live.ref, error: String(error) });
    });
    return live.queue;
  }

  function tick(live: Live): void {
    if (!running(live)) return;
    void read(live).then(() => {
      if (!running(live)) return;
      live.timer = setTimeout(() => tick(live), POLL_MS);
      live.timer.unref();
    });
  }

  pty.on('start', (ref) => {
    const live = liveByRef.get(refKey(ref));
    const handle = pty.get(ref);
    if (live === undefined || handle?.provider !== 'grok' || handle.grokTerminal !== true) return;
    live.pid = handle.pid;
    tick(live);
  });
  pty.on('exit', (ref) => {
    const live = liveByRef.get(refKey(ref));
    if (live?.pid === undefined) return;
    if (live.timer !== undefined) clearTimeout(live.timer);
    void read(live).then(() => {
      if (!current(live)) return;
      if (live.delivered && live.journal !== undefined) options.ended(ref, live.journal);
      liveByRef.delete(refKey(ref));
    });
  });

  return {
    /** Before the PTY of a native Grok TUI starts: the conversation it will write. */
    prepare(ref: SessionRef, source: GrokJournalSource): void {
      const previous = liveByRef.get(refKey(ref));
      if (previous?.timer !== undefined) clearTimeout(previous.timer);
      liveByRef.set(refKey(ref), { ref, source, delivered: false, queue: Promise.resolve() });
    },
  };
}

export type GrokJournalSessions = ReturnType<typeof createGrokJournalSessions>;
