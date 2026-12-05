/**
 * The reading of a native Grok journal bound to the live PTY of its session (model: `kimi/native-session.ts`): one loop
 * of `POLL_MS` over both files, and a last read after the process exits. The same loop feeds the Chat, keeps the state
 * of the conversation, publishes activity and tells when the TUI is ready for input.
 */

import { refKey, type SessionRef } from '@parley/protocol';
import type { Log } from '../log.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { applyGrokBatch, grokDialog, newGrokConversation, type GrokConversation, type GrokDialog } from './journal-state.js';
import { createGrokJournal, type GrokJournal, type GrokJournalBatch, type GrokJournalSource } from './journal.js';
import { grokComposer } from './native-screen.js';

const POLL_MS = 120;
/** The gap between a submit and the repaint of the TUI or the first record of its turn. */
const SUBMIT_SETTLE_MS = 350;

type Activity = 'ready' | 'working' | 'blocked' | 'ended';

export interface GrokJournalState {
  turnOpen: boolean;
  dialog: GrokDialog | undefined;
  /** The Parley MCP server of this process is connected. */
  parley: boolean;
}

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
  activity(ref: SessionRef, state: Activity): void;
  /** `ready` turned true, for typing or for the inbox. */
  readyChanged(ref: SessionRef): void;
}

interface Live {
  ref: SessionRef;
  source: GrokJournalSource;
  pid?: number;
  startedAt: number;
  journal?: GrokJournal;
  /** The journal is connected: a batch of the current reading arrived. */
  delivered: boolean;
  conversation: GrokConversation;
  activity?: Activity;
  /** The Parley MCP server of this process asked the host for its tools. */
  listed?: true;
  wasReady?: boolean;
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

  function publish(live: Live, steps: readonly Activity[]): void {
    const say = (state: Activity) => {
      if (live.activity === state) return;
      live.activity = state;
      options.activity(live.ref, state);
    };
    // The first sight of the journal.
    if (live.activity === undefined) say('ready');
    steps.forEach(say);
    const { turnOpen } = live.conversation;
    if (grokDialog(live.conversation, Date.now()) !== undefined) say('blocked');
    else if (turnOpen) say('working');
    else if (live.activity === 'working' || live.activity === 'blocked') say('ended');
  }

  function ready(ref: SessionRef, draft = false, purpose?: 'inbox'): boolean {
    const live = liveByRef.get(refKey(ref));
    const handle = pty.get(ref);
    if (live === undefined || handle === undefined || handle.pid !== live.pid || handle.grokTerminal !== true
      || !live.delivered) return false;
    const { conversation } = live;
    if (purpose === 'inbox' && !conversation.parley && live.listed !== true) return false;
    if (conversation.turnOpen || grokDialog(conversation, Date.now()) !== undefined) return false;
    if (Date.now() - (handle.submittedAt?.() ?? 0) < SUBMIT_SETTLE_MS) return false;
    // `draft`: the caller asks about the composer that holds its own typed text.
    if (!draft && handle.hasDraft()) return false;
    return grokComposer(pty.screenText(ref) ?? [])?.empty === !draft;
  }

  function signalReady(live: Live): void {
    const isReady = ready(live.ref);
    if (isReady && live.wasReady !== true) options.readyChanged(live.ref);
    live.wasReady = isReady;
  }

  function read(live: Live): Promise<void> {
    live.queue = live.queue.then(async () => {
      if (!current(live)) return;
      const journal = live.journal ??= createGrokJournal(live.source);
      const batch = await journal.read();
      if (!current(live) || batch === 'missing') return;
      if (batch === 'truncated') return restart(live);
      const reset = !live.delivered;
      live.delivered = true;
      if (reset) live.conversation = newGrokConversation(live.startedAt);
      const { parley } = live.conversation;
      const steps = applyGrokBatch(live.conversation, batch, Date.now());
      if (live.conversation.parley && !parley) live.wasReady = false;
      const kept = options.feed(live.ref, { reading: journal, sessionId: live.source.sessionId, reset, batch });
      // A process that exited has no activity: the last read only completes the feed. A rebuilt reading replays the turns
      // of the process, so only where it ends counts.
      if (running(live)) publish(live, reset && live.activity !== undefined ? [] : steps);
      if (!kept) restart(live);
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
      signalReady(live);
    }).catch((error: unknown) => {
      options.log.warn('Grok readiness could not be projected', { ref: live.ref, error: String(error) });
    });
  }

  pty.on('start', (ref) => {
    const live = liveByRef.get(refKey(ref));
    const handle = pty.get(ref);
    if (live === undefined || handle?.provider !== 'grok' || handle.grokTerminal !== true) return;
    live.pid = handle.pid;
    live.startedAt = handle.startedAt;
    tick(live);
  });
  pty.on('draft', (ref) => {
    const live = liveByRef.get(refKey(ref));
    if (live !== undefined) live.wasReady = false;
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
      liveByRef.set(refKey(ref), { ref, source, startedAt: 0, delivered: false, conversation: newGrokConversation(0),
        queue: Promise.resolve() });
    },
    /** The conversation of the running process; nothing before its journal is connected. */
    state(ref: SessionRef): GrokJournalState | undefined {
      const live = liveByRef.get(refKey(ref));
      if (live === undefined || !live.delivered || !running(live)) return;
      const { turnOpen, parley } = live.conversation;
      return { turnOpen, dialog: grokDialog(live.conversation, Date.now()), parley: parley || live.listed === true };
    },
    /** May the host type into the TUI now; `inbox` — also: can the agent read the mail it is pointed to. */
    ready,
    /** The tool list the Parley MCP server of the running process asked for. */
    listed(ref: SessionRef, names: readonly string[]): void {
      const live = liveByRef.get(refKey(ref));
      if (live === undefined || live.listed === true || !names.includes('check_inbox')) return;
      live.listed = true;
      live.wasReady = false;
    },
  };
}

export type GrokJournalSessions = ReturnType<typeof createGrokJournalSessions>;
