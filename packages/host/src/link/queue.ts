/**
 * The messages of the people of a link on their way to the agent. Host types them into the ordinary session by the rules
 * of the ordinary chat queue (`renderer/chat/chat-outbox.ts`), one at a time in the order they were accepted, so that it
 * works without a window. The messages and their outcomes live in the link store; here are only the waits.
 */
import {
  addLinkMessage, claimLinkMessage, findSessionLink, linkMessageAllowed, linkMessages, SessionLinkError, settleLinkMessage, turnActive,
} from '@parley/core';
import type { LinkErrorCode, LinkMessage, LinkMessageState, LinkPerson, SessionActivity, ShareLink } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SendResult, SessionRef } from '@parley/protocol';
import { parseGuestTurn, type GuestClientMessage, type GuestErrorCode, type GuestServerMessage } from '@parley/protocol/remote';
import { HostError } from '../errors.js';
import type { GuestAttachmentLocator } from '../guest/attachments.js';
import { guestTurnText } from '../guest/turns.js';
import type { Log } from '../log.js';
import type { createSender } from '../pty/send.js';
import type { FeedMirror, MirroredFeed } from './feed-mirror.js';

/** How often a waiting message looks at the session again when nothing wakes the queue. */
export const LINK_QUEUE_POLL_MS = 1000;
/** After the sender typed nothing. */
export const LINK_QUEUE_RETRY_MS = 1000;
/** A message the sender keeps refusing this long is given up. */
export const LINK_QUEUE_REFUSED_MS = 5 * 60_000;
/** The pauses before the agent is started again for the same message; after the last one it is given up. */
export const LINK_QUEUE_START_RETRY_MS = [5000, 15_000, 30_000] as const;
/** A resting agent with a feed this still has no turn, whatever the feed says. */
export const LINK_QUEUE_QUIET_MS = 15_000;
/** How long the next message waits for the prompt of the one just sent to appear in the feed. */
export const LINK_QUEUE_PROMPT_MS = 5000;

const REFUSAL: Partial<Record<LinkErrorCode, GuestErrorCode>> = {
  closed: 'expired', removed: 'revoked', 'view-only': 'view_only', invalid: 'bad_request', 'message-conflict': 'bad_request',
};

export interface LinkQueueOptions {
  mirror: Pick<FeedMirror, 'read'>;
  send: ReturnType<typeof createSender>;
  process(ref: SessionRef): { hasDraft(): boolean } | undefined;
  /** The raw activity, with `quietTurn`: not the one shown to clients. */
  activity(ref: SessionRef): { activity: SessionActivity; compacting: boolean } | undefined;
  /** Starts the agent of a stopped session; rejects when it could not. */
  resume(ref: SessionRef): Promise<void>;
  /** A launch of the session is under way or waits for a slot of the machine: its process may still come. */
  starting(ref: SessionRef): boolean;
  materials(link: ShareLink, message: LinkMessage): GuestAttachmentLocator[];
  /** Remote access is on and still the one the link was made under; `false` also while that cannot be read. */
  reachable(link: ShareLink): boolean;
  log: Log;
}

interface Slot {
  ref: SessionRef;
  running: boolean;
  /** A `kick` came while the queue was busy. */
  again: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** Nothing is typed before this time: the sender has just refused. */
  retryAt: number;
  /** The first of the unbroken refusals of the sender to this message. */
  refused?: { id: string; at: number } | undefined;
  /** Starts of the agent for this message; the next one is not before `at`. */
  start?: { id: string; count: number; at: number } | undefined;
  /** A start was accepted and its process is not here yet: no second one while that launch goes on. */
  starting: boolean;
  /** The message just sent, whose prompt the next one waits for. */
  sent?: { id: string; until: number } | undefined;
  /** Since when the feed has not changed. */
  still?: { mark: string; since: number } | undefined;
}

export function createLinkQueue(options: LinkQueueOptions) {
  const slots = new Map<string, Slot>();
  let stopped = false;

  const head = (ref: SessionRef): { link: ShareLink; message: LinkMessage } | undefined => {
    const link = findSessionLink(ref);
    const message = link && linkMessages(link.linkId, 'queued')[0];
    return message ? { link: link!, message } : undefined;
  };
  const refuse = (id: string): void => {
    if (claimLinkMessage(id) !== null) settleLinkMessage(id, 'refused');
  };
  const warn = (text: string, ref: SessionRef, error: unknown) => options.log.warn(text, { ref, error: String(error) });

  /** Whether the session is not ready for a message. */
  function held(slot: Slot, feed: MirroredFeed | null, process: { hasDraft(): boolean }): boolean {
    const state = options.activity(slot.ref);
    const activity = state?.activity;
    const mark = feed === null ? '' : `${feed.epoch}:${feed.revision}`;
    if (slot.still?.mark !== mark) slot.still = { mark, since: Date.now() };
    if (process.hasDraft() || state?.compacting === true || activity?.activity === 'blocked') return true;
    // Without a feed the activity judges, as in the ordinary chat.
    if (feed === null) return activity?.quietTurn === true || activity?.activity === 'working' && !activity.heldByBackground;
    if (!turnActive([...feed.items.values()])) return false;
    // An Esc in the terminal can leave the turn open in the feed for good: a resting agent and a still feed end it.
    const rests = (activity?.activity === 'idle' || activity?.activity === 'unseen') && activity.quietTurn !== true;
    return !rests || Date.now() - slot.still.since < LINK_QUEUE_QUIET_MS;
  }

  /** Returns when to look again. */
  async function start(slot: Slot, id: string): Promise<number> {
    if (slot.starting) {
      // A wait for a slot of the machine may be long; a launch that ended without a process failed like any other.
      if (options.starting(slot.ref)) return LINK_QUEUE_POLL_MS;
      slot.starting = false;
    }
    if (slot.start?.id !== id) slot.start = { id, count: 0, at: 0 };
    const attempt = slot.start;
    if (Date.now() < attempt.at) return attempt.at - Date.now();
    if (attempt.count > LINK_QUEUE_START_RETRY_MS.length) { refuse(id); return 0; }
    const pause = LINK_QUEUE_START_RETRY_MS[attempt.count];
    attempt.count += 1;
    slot.starting = true;
    try { await options.resume(slot.ref); }
    catch (error) {
      slot.starting = false;
      if (stopped) return 0;
      warn('Session link could not start the agent', slot.ref, error);
      if (pause === undefined) { refuse(id); return 0; }
      attempt.at = Date.now() + pause;
      return pause;
    }
    // A process that came and went again counts like a failed start.
    attempt.at = Date.now() + (pause ?? 0);
    if (options.process(slot.ref) === undefined) return LINK_QUEUE_POLL_MS;
    slot.starting = false;
    return 0;
  }

  /** Types one message and records what became of it. Synchronous up to the paste. */
  async function deliver(slot: Slot, link: ShareLink, message: LinkMessage): Promise<number> {
    const { id } = message;
    let text: string;
    try {
      const materials = options.materials(link, message);
      text = guestTurnText({ id, author: { kind: 'guest', name: message.name }, text: message.text, attachmentIds: message.attachmentIds,
        ...(materials.length === 0 ? {} : { materials }) });
    } catch (error) {
      warn('Session link attachments are unavailable', slot.ref, error);
      refuse(id);
      return 0;
    }
    if (claimLinkMessage(id) === null) return 0;
    let revoked = false;
    const proceed = (): boolean => {
      // Called from a timer of the sender, where a throw would reach nobody.
      try {
        const allowed = options.reachable(link) && linkMessageAllowed(id);
        revoked = !allowed;
        return allowed;
      } catch (error) { warn('Session link check failed', slot.ref, error); return false; }
    };
    let state: Exclude<LinkMessageState, 'sending'>;
    /** The sender typed nothing and may be asked again. */
    let untyped = false;
    try {
      const result: SendResult = await options.send({ ref: slot.ref, text, submit: true, proceed }, options.log);
      untyped = !result.inserted;
      // `restarted`: the text went to a process that is gone.
      state = result.submitted ? 'sent' : untyped || result.reason === 'restarted' ? 'queued' : revoked ? 'cancelled' : 'unknown';
    } catch (error) {
      warn('Session link message was not sent', slot.ref, error);
      // The sender throws `HostError` only before it types; anything else may have left bytes in the terminal.
      untyped = error instanceof HostError && error.code === 'not_found';
      state = untyped ? 'queued' : error instanceof HostError ? 'refused' : 'unknown';
    }
    if (!untyped) slot.refused = undefined;
    else {
      if (slot.refused?.id !== id) slot.refused = { id, at: Date.now() };
      if (Date.now() - slot.refused.at >= LINK_QUEUE_REFUSED_MS) state = 'refused';
    }
    if (state === 'sent') {
      slot.sent = { id, until: Date.now() + LINK_QUEUE_PROMPT_MS };
      slot.start = undefined;
    }
    settleLinkMessage(id, state);
    if (state !== 'queued') return 0;
    slot.retryAt = Date.now() + LINK_QUEUE_RETRY_MS;
    return LINK_QUEUE_RETRY_MS;
  }

  /** One look at the queue of a session: `null` — nothing waits, otherwise when to look again. */
  async function step(slot: Slot): Promise<number | null> {
    const waiting = head(slot.ref);
    if (waiting === undefined) {
      slot.starting = false;
      return null;
    }
    // `access.ts` ends the link of a remote access turned off a moment later; nothing is started or typed until then.
    if (!options.reachable(waiting.link)) return LINK_QUEUE_POLL_MS;
    // Without a process there is no turn to wait for, and the activity is that of the one gone.
    if (options.process(slot.ref) === undefined) return start(slot, waiting.message.id);
    slot.starting = false;
    const feed = await options.mirror.read(slot.ref);
    // From here to the paste nothing is awaited: the draft and the link are as they are read now.
    const next = head(slot.ref);
    const process = options.process(slot.ref);
    if (stopped || next === undefined) return null;
    if (process === undefined) return 0;
    if (!options.reachable(next.link)) return LINK_QUEUE_POLL_MS;
    const sent = slot.sent;
    if (sent !== undefined) {
      const arrived = [...feed?.items.values() ?? []].some(item => item.kind === 'prompt' && parseGuestTurn(item.text)?.id === sent.id);
      if (!arrived && Date.now() < sent.until) return Math.min(LINK_QUEUE_POLL_MS, sent.until - Date.now());
      slot.sent = undefined;
    }
    if (held(slot, feed, process)) {
      slot.refused = undefined;
      return LINK_QUEUE_POLL_MS;
    }
    if (Date.now() < slot.retryAt) return slot.retryAt - Date.now();
    return deliver(slot, next.link, next.message);
  }

  async function run(slot: Slot): Promise<void> {
    clearTimeout(slot.timer);
    slot.running = true;
    slot.again = false;
    let wait: number | null;
    try { wait = await step(slot); }
    catch (error) {
      warn('Session link queue failed', slot.ref, error);
      wait = LINK_QUEUE_RETRY_MS;
    }
    slot.running = false;
    if (stopped) return;
    if (slot.again) void run(slot);
    else if (wait !== null) slot.timer = setTimeout(() => kick(slot.ref), wait);
  }

  /** Something about the session changed: its feed, activity, process, messages or rights. */
  function kick({ projectPath, workId, sessionId }: SessionRef): void {
    if (stopped) return;
    const ref = { projectPath, workId, sessionId };
    let slot = slots.get(refKey(ref));
    if (slot === undefined) slots.set(refKey(ref), slot = { ref, running: false, again: false, retryAt: 0, starting: false });
    if (slot.running) slot.again = true;
    else void run(slot);
  }

  return {
    /** Access was checked by the caller, the store checks it again; attachments must be complete. */
    accept(link: ShareLink, person: LinkPerson, message: Extract<GuestClientMessage, { type: 'chat.send' }>): GuestServerMessage {
      const { clientMsgId, text, attachmentIds } = message;
      try {
        const { id } = addLinkMessage(link.linkId, person.guestKey, { clientMsgId, text, attachmentIds });
        kick(link);
        // `seq` means nothing for a link.
        return { type: 'chat.ack', clientMsgId, id, seq: 1 };
      } catch (error) {
        if (!(error instanceof SessionLinkError)) warn('Session link message was not accepted', link, error);
        else if (error.code === 'queue-full') return { type: 'chat.rejected', clientMsgId, code: 'queue_full', accepted: false, retry: 'same_clientMsgId' };
        return { type: 'guest.error', code: error instanceof SessionLinkError ? REFUSAL[error.code] ?? 'unavailable' : 'unavailable' };
      }
    },
    kick,
    /** The link of the session is over. A send under way still records its outcome. */
    drop(ref: SessionRef): void {
      const slot = slots.get(refKey(ref));
      if (slot === undefined || slot.running) return;
      clearTimeout(slot.timer);
      slots.delete(refKey(ref));
    },
    stop(): void {
      stopped = true;
      for (const slot of slots.values()) clearTimeout(slot.timer);
      slots.clear();
    },
  };
}
export type LinkQueue = ReturnType<typeof createLinkQueue>;
