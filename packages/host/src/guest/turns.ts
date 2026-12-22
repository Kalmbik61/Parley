import { createGuestStore } from '@parley/core';
import type { GuestAuthor, GuestSessionRef } from '@parley/core';
import { parseGuestTurn } from '@parley/protocol/remote';
import type { GuestAttachmentLocator } from './attachments.js';
import { hasUnpairedSurrogate } from './redact.js';

export interface GuestTurnInput { id: string; author: GuestAuthor; text: string; attachmentIds: string[]; materials?: GuestAttachmentLocator[] }
/** `deferred`: nothing was typed and the agent is not ready for it yet; the turn waits in the queue. */
export type GuestSendOutcome = 'submitted' | 'refused' | 'unknown' | 'deferred';
export type GuestSend = (ref: GuestSessionRef, input: GuestTurnInput) => Promise<GuestSendOutcome>;

export function guestTurnText(input: GuestTurnInput): string {
  return JSON.stringify({ type: 'parley.guest.turn', id: input.id, author: input.author, text: input.text, attachmentIds: input.attachmentIds,
    ...(input.materials === undefined ? {} : { materials: input.materials }) })
    .replace(/ {2,}|[/@\x7f-\x9f]/g, value => [...value].map(character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}

/** The protocol bounds text by UTF-8 bytes, including a visible marker for a long final. */
export function guestFinalText(text: string): string {
  text = Buffer.from(text).toString('utf8');
  const bytes = Buffer.from(text);
  if (bytes.length <= 16384 && Buffer.byteLength(JSON.stringify(text)) <= 58000) return text;
  const marker = '\n[Response truncated]';
  let size = Buffer.byteLength(marker);
  let escaped = Buffer.byteLength(JSON.stringify(marker));
  let cut = 0;
  for (const character of text) {
    const nextSize = size + Buffer.byteLength(character);
    const nextEscaped = escaped + Buffer.byteLength(JSON.stringify(character)) - 2;
    if (nextSize > 16384 || nextEscaped > 58000) break;
    size = nextSize; escaped = nextEscaped; cut += character.length;
  }
  return text.slice(0, cut) + marker;
}

const PREVIEW_MAX_BYTES = 16384;
const PREVIEW_MAX_ESCAPED_BYTES = 58000;
const PREVIEW_AHEAD = 64;
const PREVIEW_MAX_PARTS = 10_000;
const PREVIEW_HOLD_HIDE = 1024;
const PREVIEW_RETIRED_MAX = 32;

interface PreviewStream {
  turnId: string;
  promptId: string;
  messageId: string;
  count: number;
  head: string;
  bytes: number;
  capped: boolean;
  ahead: Map<number, string>;
  aheadBytes: number;
  retired: Set<string>;
}

/** A deferred turn is tried again after this pause, not on every event of the agent. */
export const GUEST_DEFER_RETRY_MS = 2000;
/** An agent that refuses input for this long gets the message refused, not a queue that waits forever. */
export const GUEST_DEFER_LIMIT_MS = 60_000;

export function createGuestTurns(ref: GuestSessionRef, options: { send: GuestSend; agentName: () => string; changed: () => void; containsSecret?: (bytes: Uint8Array) => boolean; canSend?: () => boolean; failed: (error: unknown) => void;
  /** The agent is at rest by its activity: idle, asking for nothing, no turn merely gone quiet. */
  atRest?: () => boolean;
  materialize?: (input: GuestTurnInput) => Promise<GuestAttachmentLocator[]>; redact?: (text: string) => string; secretSuffix?: (bytes: Uint8Array) => number; pathSuffix?: (bytes: Uint8Array) => number; active?: () => boolean }) {
  const store = createGuestStore(ref);
  let sending = false;
  let starting = store.preparationPending();
  let queued = false;
  let previewStream: PreviewStream | null = null;
  /** The message at the head of the queue that the agent keeps refusing, since when, and when to try it again. */
  let deferred: { seq: number; since: number; retryAt: number; timer: ReturnType<typeof setTimeout> } | null = null;
  const ambiguousTurns = new Set<string>();
  // A process restart supplies no proof that a previously started delivery did or did not reach the CLI.
  for (const turn of store.turns()) if (turn.outcome === 'sending' || turn.outcome === 'submitted') store.setTurnOutcome(turn.id, 'unknown', true);
  for (const item of store.queue()) if (item.queueState === 'queued') store.setQueue(item.seq, 'queued', 'cancelled');
  const current = () => store.turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome)) ?? null;
  /** `pasted`: the turn is already in the composer. Its author's link is then not rechecked: a link that ends
   *  before Enter must not strand the paste and stop the whole round; a revoked guest's turn is interrupted after. */
  const canDeliver = (id: string, pasted = false): boolean => {
    try {
      const turn = current();
      if (turn?.id !== id || !['sending', 'submitted'].includes(turn.outcome) || ['closed', 'revoked'].includes(store.state().state) || store.operation()) return false;
      if (turn.author.kind === 'guest') {
        if (pasted) return store.state().state === 'shared';
        // The author's own link decides; another guest's live link never carries this turn.
        const admission = store.senderAdmission(turn.sender);
        if (!admission?.guestKey || store.state().state !== 'shared') return false;
        store.resume(admission, admission.guestKey);
      }
      return true;
    } catch { return false; }
  };
  const drain = async (): Promise<void> => {
    if (!queued || sending || starting || current() || options.canSend?.() === false) return;
    if (deferred !== null && Date.now() < deferred.retryAt) return;
    const waiting = store.queue().filter(item => item.queueState === 'queued');
    const next = waiting[0];
    queued = waiting.length > 1;
    if (!next) { options.changed(); return; }
    sending = true;
    let outcome: GuestSendOutcome = 'unknown';
    try {
      let item;
      try { item = store.beginTurn(next.seq); }
      catch (error) {
        if (!(error instanceof Error) || !['guest-admission-denied', 'guest-revoked', 'guest-key-denied'].includes(error.message)) throw error;
        store.setQueue(next.seq, 'queued', 'cancelled');
        outcome = 'refused';
      }
      if (item) {
        let input: GuestTurnInput | undefined = item;
        if (item.attachmentIds.length > 0) {
          try {
            if (!options.materialize) throw new Error('guest-attachments-unavailable');
            input = { id: item.id, author: item.author, text: item.text, attachmentIds: item.attachmentIds, materials: await options.materialize(item) };
          } catch { input = undefined; outcome = 'refused'; }
        }
        if (input) {
          if (!canDeliver(item.id)) outcome = 'refused';
          else { try { outcome = await options.send(ref, input); } catch { outcome = 'unknown'; } }
        }
        const since = deferred?.seq === next.seq ? deferred.since : Date.now();
        if (deferred !== null) { clearTimeout(deferred.timer); deferred = null; }
        // Refused for too long: the agent does not take input, and the queue behind it must not wait forever.
        if (outcome === 'deferred' && Date.now() - since >= GUEST_DEFER_LIMIT_MS) outcome = 'refused';
        if (outcome === 'deferred') {
          store.deferTurn(item.id); queued = true;
          const timer = setTimeout(resume, GUEST_DEFER_RETRY_MS);
          timer.unref?.();
          deferred = { seq: next.seq, since, retryAt: Date.now() + GUEST_DEFER_RETRY_MS, timer };
        } else store.setTurnOutcome(item.id, outcome);
      }
    } finally {
      sending = false;
      options.changed();
    }
    // A deferred turn waits for the next readiness signal instead of spinning on the same refusal.
    if (outcome !== 'deferred' && !current()) await drain();
  };
  const resume = () => { void drain().catch(options.failed); };
  /** The round the feed saw interrupted, held until the agent is at rest: a swallowed stop key leaves it working. */
  let interrupted: string | null = null;
  const closeInterrupted = (atComposer = false) => {
    if (interrupted === null) return;
    const turn = current();
    if (turn?.id !== interrupted || turn.outcome !== 'submitted') { interrupted = null; return; }
    if (!atComposer && options.atRest?.() !== true) return;
    interrupted = null;
    clearPreview();
    store.setTurnOutcome(turn.id, 'interrupted');
    options.changed();
    resume();
  };
  const clearPreview = () => {
    if (previewStream !== null) {
      previewStream.ahead.clear();
      previewStream.retired.clear();
      previewStream = null;
    }
  };
  const visibleTurn = (promptId: string) => {
    const turn = current();
    if (!turn || turn.outcome !== 'submitted' || turn.promptId !== promptId || ambiguousTurns.has(turn.id)) return null;
    const state = store.state();
    // A shared round is enough: each reader's own link is checked by guestHistory.
    if (state.state !== 'shared' || state.sharedSeq === null || state.closedSeq !== null || turn.seq < state.sharedSeq) return null;
    const source = store.history(turn.seq - 1, 1, 'guest')[0];
    return source?.id === turn.id && (source.author.kind === 'owner' || source.author.kind === 'guest') ? turn : null;
  };
  const pushHead = (target: PreviewStream, delta: string): boolean => {
    const size = Buffer.byteLength(delta);
    if (target.bytes + size > PREVIEW_MAX_BYTES) { target.capped = true; target.ahead.clear(); target.aheadBytes = 0; return false; }
    target.head += delta;
    target.bytes += size;
    target.count += 1;
    return true;
  };
  const drainPreview = (target: PreviewStream) => {
    while (!target.capped && target.ahead.has(target.count)) {
      const next = target.ahead.get(target.count)!;
      target.ahead.delete(target.count);
      target.aheadBytes -= Buffer.byteLength(next);
      if (!pushHead(target, next)) break;
    }
  };
  const onMessageDisplay = (body: Record<string, unknown>) => {
    if (options.active?.() === false) { clearPreview(); return; }
    const promptId = body.prompt_id;
    const messageId = body.message_id;
    const delta = body.delta;
    const index = body.index;
    if (typeof promptId !== 'string' || typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 256 || typeof delta !== 'string') return;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return;
    if (body.agent_id != null || body.agent_type != null || body.parent_agent_id != null || body.isSidechain === true) return;
    if ((body.block_type !== undefined && body.block_type !== 'text') || (body.content_block_type !== undefined && body.content_block_type !== 'text')) return;
    const turn = visibleTurn(promptId);
    if (!turn) return;
    let target = previewStream;
    if (target === null || target.turnId !== turn.id) {
      clearPreview();
      target = { turnId: turn.id, promptId, messageId, count: 0, head: '', bytes: 0, capped: false, ahead: new Map(), aheadBytes: 0, retired: new Set() };
      previewStream = target;
    } else if (target.messageId !== messageId) {
      if (target.retired.has(messageId)) return;
      if (target.retired.size >= PREVIEW_RETIRED_MAX) { target.capped = true; return; }
      target.retired.add(target.messageId);
      target.messageId = messageId; target.count = 0; target.head = ''; target.bytes = 0; target.capped = false;
      target.ahead.clear(); target.aheadBytes = 0;
    }
    if (target.capped || index < target.count || index > target.count + PREVIEW_AHEAD || index >= PREVIEW_MAX_PARTS) return;
    if (index === target.count) { if (pushHead(target, delta)) drainPreview(target); return; }
    if (!target.ahead.has(index)) {
      const size = Buffer.byteLength(delta);
      if (target.bytes + target.aheadBytes + size > PREVIEW_MAX_BYTES) return;
      target.ahead.set(index, delta);
      target.aheadBytes += size;
    }
  };
  return {
    drain: () => { closeInterrupted(); resume(); },
    /** The CLI sends no hook for an interrupted turn: the feed says which round it was. */
    interrupted(id: string, atComposer: boolean) { interrupted = id; closeInterrupted(atComposer); },
    enqueue() { queued = true; resume(); },
    current,
    canDeliver,
    busy: () => starting || current() !== null,
    preview(): { replyTo: string; text: string } | null {
      const target = previewStream;
      if (target === null || target.capped) return null;
      if (options.active?.() === false) { clearPreview(); return null; }
      const turn = visibleTurn(target.promptId);
      if (!turn || turn.id !== target.turnId) { clearPreview(); return null; }
      try {
        const raw = target.head;
        if (options.containsSecret?.(Buffer.from(raw)) === true) return null;
        let text = options.redact?.(raw) ?? raw;
        const hay = Buffer.from(text);
        const secretHold = options.secretSuffix?.(hay) ?? 0;
        const pathHold = options.pathSuffix?.(hay) ?? 0;
        const hold = Math.max(secretHold, pathHold);
        if (hold >= PREVIEW_HOLD_HIDE) return null;
        if (hold > 0) text = hay.subarray(0, hay.length - hold).toString('utf8');
        if (text.length === 0 || hasUnpairedSurrogate(text) || Buffer.byteLength(text) > PREVIEW_MAX_BYTES || Buffer.byteLength(JSON.stringify(text)) > PREVIEW_MAX_ESCAPED_BYTES) return null;
        return { replyTo: turn.id, text };
      } catch { return null; }
    },
    interrupt() {
      clearPreview();
      const turn = current();
      if (turn) store.setTurnOutcome(turn.id, 'interrupted');
      options.changed();
      return turn;
    },
    onHook(body: Record<string, unknown>) {
      if (body.hook_event_name === 'SessionStart') { clearPreview(); if (store.state().sharedSeq === null && store.turns().length === 0) starting = store.preparationPending(); return; }
      const promptId = body.prompt_id;
      if (typeof promptId !== 'string' || promptId.length === 0 || promptId.length > 256) return;
      if (body.hook_event_name === 'MessageDisplay') { onMessageDisplay(body); return; }
      if (body.hook_event_name === 'UserPromptSubmit' && typeof body.prompt === 'string') {
        clearPreview();
        const id = parseGuestTurn(body.prompt)?.id ?? null;
        if (id !== null) {
          const turn = current();
          if (turn?.id !== id) return;
          try { store.bindTurn(id, promptId); } catch { ambiguousTurns.add(id); store.setTurnOutcome(id, 'unknown'); }
        } else if (store.state().sharedSeq === null && !current()) {
          store.recordPrivatePrompt(promptId, guestFinalText(body.prompt));
          starting = false;
        }
      } else if (body.hook_event_name === 'Stop' || body.hook_event_name === 'StopFailure') {
        if (body.hook_event_name === 'StopFailure') {
          const turn = current();
          if (turn?.promptId !== promptId) return;
          clearPreview();
          store.setTurnOutcome(turn.id, 'interrupted');
          options.changed(); resume(); return;
        }
        if (current()?.promptId === promptId) clearPreview();
        const raw = typeof body.last_assistant_message === 'string' ? body.last_assistant_message : '';
        const text = options.containsSecret?.(Buffer.from(raw)) === true ? 'The agent response was withheld because it contained protected data.' : options.redact?.(raw) ?? raw;
        store.finishTurn(promptId, guestFinalText(text), options.agentName());
        options.changed();
        resume();
      }
    },
  };
}
