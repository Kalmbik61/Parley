/**
 * The reading of a native Grok journal bound to the live PTY of its session (model: `kimi/native-session.ts`): one loop
 * of `POLL_MS` over both files, and a last read after the process exits. The same loop feeds the Chat, keeps the state
 * of the conversation, publishes activity and tells when the TUI is ready for input.
 */

import type { NativeFailure } from '../activity/activity-service.js';
import type { FeedCard, FeedDecision } from '@parley/core';
import { refKey, type Result, type SessionRef } from '@parley/protocol';
import type { Log } from '../log.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { grokInteraction } from './cards.js';
import { abandonGrokTurn, applyGrokBatch, grokDialog, newGrokConversation, type GrokConversation, type GrokDialog,
  type GrokPermission } from './journal-state.js';
import { createGrokJournal, readGrokPlan, type GrokJournal, type GrokJournalBatch, type GrokJournalSource,
  type GrokPlanFile } from './journal.js';
import { grokComposer, grokMenu, grokTurnRunning } from './native-screen.js';

const POLL_MS = 120;
/** The gap between a submit and the repaint of the TUI or the first record of its turn. */
const SUBMIT_SETTLE_MS = 350;
/**
 * A turn the journal keeps open while the screen shows a free TUI — for this long, and this long after the turn began —
 * was abandoned: Grok writes no end for a turn interrupted before its first token until the process exits.
 */
const ABANDON_MS = 1500;
/** How long the journal may take to confirm a key pressed for a card; after it the card is for Terminal. */
const CONFIRM_MS = 5000;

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
  /** The turn this reading keeps open was abandoned: the feed closes it as interrupted. */
  abandoned(ref: SessionRef, reading: object): void;
  /** Called on every poll while a dialog waits. `answerable` — a key of the window can answer it now. */
  card(ref: SessionRef, reading: object, card: FeedCard, answerable: boolean): void;
  refuseScheduledPrompt?(ref: SessionRef, kind: 'approval' | 'question' | 'startup'): boolean;
  /** The dialog of a card is gone; `decision` — the journal says how a permission was resolved. */
  cardDone(ref: SessionRef, reading: object, cardId: string, decision?: FeedDecision): void;
  confirmMs?: number;
  activity(ref: SessionRef, state: Activity, detail?: string, failure?: NativeFailure): void;
  /** `ready` turned true, for typing or for the inbox. */
  readyChanged(ref: SessionRef): void;
}

/** The dialog that waits now and its card. */
interface Shown {
  /** Tells one dialog from the next. */
  key: string;
  dialog: GrokDialog;
  card: FeedCard;
  permission?: GrokPermission;
  plan?: GrokPlanFile;
  /** The menu as last recognized: what has to be unchanged for a key to go. */
  menu?: { pid: number; revision: number | undefined; fingerprint: string };
}

const dialogKey = (dialog: GrokDialog) =>
  dialog.kind === 'permission' ? `${dialog.kind}:${dialog.since}:${dialog.toolName}` : `${dialog.kind}:${dialog.toolCallId}`;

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
  shown?: Shown;
  /** Dialogs a key was pressed into: no second key, whatever the journal says. */
  sent: Map<string, { at: number; always: boolean }>;
  /** The turn that got its Ctrl+C: a second one on a TUI that is free again would close it (live check, L9). */
  stopped?: string;
  /** Since when the screen shows a free TUI under a turn of the journal. */
  freeSince?: number;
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

  function publish(live: Live, steps: readonly Activity[], dialog?: GrokDialog): void {
    const say = (state: Activity) => {
      if (live.activity === state) return;
      live.activity = state;
      options.activity(live.ref, state);
    };
    steps.forEach(say);
    const { turnOpen } = live.conversation;
    if (dialog !== undefined) say('blocked');
    else if (turnOpen) say('working');
    else if (live.activity === 'working' || live.activity === 'blocked') say('ended');
  }

  const recognize = (live: Live, dialog: GrokDialog, plan: GrokPlanFile | undefined) => grokInteraction(dialog,
    dialog.toolCallId === undefined ? undefined : live.conversation.calls.get(dialog.toolCallId), plan,
    pty.screenText(live.ref) ?? []);

  const confirming = (at: number) => Date.now() - at < (options.confirmMs ?? CONFIRM_MS);

  function closeCard(live: Live, reading: object, decision?: FeedDecision): void {
    const { shown } = live;
    if (shown === undefined) return;
    delete live.shown;
    options.cardDone(live.ref, reading, shown.card.cardId, decision);
  }

  /** The journal resolved the permission of the shown card: it closes with that decision, before the feed reads on. */
  function settleResolved(live: Live, reading: object): void {
    const { shown } = live;
    const resolved = shown?.permission?.decision;
    if (shown === undefined || resolved === undefined) return;
    const behavior = resolved.startsWith('allow') ? 'allow' : /^(reject|deny)/.test(resolved) ? 'deny' : undefined;
    closeCard(live, reading, behavior === undefined ? undefined : { kind: 'permission', behavior,
      ...(behavior === 'allow' && live.sent.get(shown.key)?.always ? { always: true as const } : {}) });
  }

  async function present(live: Live, reading: object, waiting: GrokDialog | undefined): Promise<void> {
    if (live.shown !== undefined && (waiting === undefined || live.shown.key !== dialogKey(waiting))) closeCard(live, reading);
    if (waiting === undefined) return;
    // The call of a dialog does not change once it is known: the card keeps its id.
    const dialog = live.shown?.dialog.toolCallId === undefined ? waiting : live.shown.dialog;
    const plan = dialog.kind === 'plan' ? await readGrokPlan(live.source) : undefined;
    const handle = pty.get(live.ref);
    if (!running(live) || handle === undefined) return;
    const { card, menu } = recognize(live, dialog, plan);
    const key = dialogKey(dialog);
    const sent = live.sent.get(key);
    // After a key the screen moves before the journal does: the card stays as it was answered.
    const kept = sent === undefined ? undefined : live.shown?.card;
    // A permission whose call was read after the request gets another id: the earlier card leaves.
    if (live.shown !== undefined && live.shown.card.cardId !== (kept ?? card).cardId) closeCard(live, reading);
    const permission = dialog.kind === 'permission'
      ? live.conversation.permissions.find(item => item.since === dialog.since && item.toolName === dialog.toolName) : undefined;
    const shown: Shown = live.shown = {
      key, dialog, card: kept ?? card,
      ...(permission === undefined ? {} : { permission }), ...(plan === undefined ? {} : { plan }),
      ...(menu === undefined || sent ? {} : { menu: { pid: handle.pid, revision: handle.rawInputRevision?.(), fingerprint: menu.fingerprint } }),
    };
    options.card(live.ref, reading, shown.card, sent === undefined ? menu !== undefined : confirming(sent.at));
  }

  /** One key for a card, only into the very menu that was recognized. The journal alone confirms it. */
  function decide(ref: SessionRef, cardId: string, decision: FeedDecision): Result<'feed.decide'> {
    const live = liveByRef.get(refKey(ref));
    const shown = live?.shown;
    const handle = pty.get(ref);
    if (live === undefined || shown === undefined || shown.card.cardId !== cardId || handle === undefined || !running(live)) {
      return { applied: false, state: 'stale' };
    }
    const sent = live.sent.get(shown.key);
    const refused = { applied: false, state: 'pending' as const };
    const awaiting = { ...refused, awaitingConfirmation: true as const };
    if (sent !== undefined) return confirming(sent.at) ? awaiting : refused;
    const waiting = grokDialog(live.conversation, Date.now());
    if (waiting === undefined || dialogKey(waiting) !== shown.key) return refused;
    const { menu } = recognize(live, shown.dialog, shown.plan);
    const seen = shown.menu;
    if (seen === undefined || menu === undefined || handle.pid !== seen.pid || handle.rawInputRevision?.() !== seen.revision
      || menu.fingerprint !== seen.fingerprint) return refused;
    const key = menu.key(decision);
    if (key === undefined) return refused;
    live.sent.set(shown.key, { at: Date.now(), always: decision.kind === 'permission' && decision.always === true });
    pty.write(ref, key);
    return awaiting;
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

  const turnKey = (conversation: GrokConversation) => `${conversation.turns}:${conversation.boundary}`;

  /**
   * The journal keeps a turn open, no dialog waits and the screen has shown a free TUI for a while: the turn is closed.
   * When this host stopped it and the TUI put its prompt back into the composer, one Ctrl+C clears that text; on an
   * empty composer Ctrl+C would arm the quit of the TUI, and a text of the human is not the host's to clear.
   */
  function closeAbandoned(live: Live): void {
    const { conversation, journal } = live;
    const view = pty.screenText(live.ref) ?? [];
    const composer = grokComposer(view);
    const free = live.delivered && conversation.turnOpen && grokDialog(conversation, Date.now()) === undefined
      && composer !== undefined && !grokTurnRunning(view);
    if (!free || journal === undefined) {
      delete live.freeSince;
      return;
    }
    const now = Date.now();
    live.freeSince ??= now;
    if (now - live.freeSince < ABANDON_MS || now - conversation.boundary < ABANDON_MS) return;
    delete live.freeSince;
    const stopped = live.stopped === turnKey(conversation);
    abandonGrokTurn(conversation);
    options.abandoned(live.ref, journal);
    publish(live, []);
    if (stopped && !composer.empty && pty.get(live.ref)?.hasDraft() === false) pty.write(live.ref, '\x03');
  }

  function signalReady(live: Live): void {
    const isReady = ready(live.ref);
    if (isReady && live.wasReady !== true) {
      // A resumed journal may exist before this PTY has drawn its composer.
      if (live.activity === undefined) publish(live, ['ready']);
      options.readyChanged(live.ref);
    }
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
      if (reset) {
        live.conversation = newGrokConversation(live.startedAt);
        // The feed starts over: its cards are gone with it.
        delete live.shown;
      }
      const { parley } = live.conversation;
      const now = Date.now();
      const steps = applyGrokBatch(live.conversation, batch, now);
      if (live.conversation.parley && !parley) live.wasReady = false;
      settleResolved(live, journal);
      const kept = options.feed(live.ref, { reading: journal, sessionId: live.source.sessionId, reset, batch });
      // A process that exited has no activity: the last read only completes the feed. A rebuilt reading replays the turns
      // of the process, so only where it ends counts.
      const dialog = running(live) ? grokDialog(live.conversation, now) : undefined;
      const refused = dialog !== undefined &&
        options.refuseScheduledPrompt?.(live.ref, dialog.kind === 'question' ? 'question' : 'approval') === true;
      if (!refused && running(live)) {
        publish(live, reset && live.activity !== undefined ? [] : steps, dialog);
        const { failure, turnOpen } = live.conversation;
        if (failure !== undefined && !turnOpen) {
          delete live.conversation.failure;
          options.activity(live.ref, 'ended', undefined, failure);
        }
      }
      if (!kept) return restart(live);
      if (!refused && running(live)) await present(live, journal, dialog);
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
    if (options.refuseScheduledPrompt !== undefined) {
      const menu = grokMenu(pty.screenText(live.ref) ?? []);
      if (menu !== undefined && (menu.kind !== 'trust' || live.conversation.turns === 0)) {
        const kind = menu.kind === 'trust' ? 'startup' : menu.kind === 'question' ? 'question' : 'approval';
        if (options.refuseScheduledPrompt(live.ref, kind)) return;
      }
    }
    void read(live).then(() => {
      if (!running(live)) return;
      live.timer = setTimeout(() => tick(live), POLL_MS);
      live.timer.unref();
      closeAbandoned(live);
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
        sent: new Map(), queue: Promise.resolve() });
    },
    /** The conversation of the running process; nothing before its journal is connected. */
    state(ref: SessionRef): GrokJournalState | undefined {
      const live = liveByRef.get(refKey(ref));
      if (live === undefined || !live.delivered || !running(live)) return;
      const { turnOpen, parley } = live.conversation;
      return { turnOpen, dialog: grokDialog(live.conversation, Date.now()), parley: parley || live.listed === true };
    },
    /** The answer of the window to a card of the running conversation. */
    decide,
    /** Should Ctrl+C go to the TUI now: a turn runs and has not been stopped yet. Once per turn. */
    interrupt(ref: SessionRef): boolean {
      const live = liveByRef.get(refKey(ref));
      if (live === undefined || !live.delivered || !running(live) || !live.conversation.turnOpen) return false;
      const turn = turnKey(live.conversation);
      if (live.stopped === turn) return false;
      live.stopped = turn;
      return true;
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
