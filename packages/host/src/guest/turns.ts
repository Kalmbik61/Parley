import { createGuestStore } from '@parley/core';
import type { GuestAuthor, GuestSessionRef } from '@parley/core';
import type { GuestAttachmentLocator } from './attachments.js';

export interface GuestTurnInput { id: string; author: GuestAuthor; text: string; attachmentIds: string[]; materials?: GuestAttachmentLocator[] }
export type GuestSendOutcome = 'submitted' | 'refused' | 'unknown';
export type GuestSend = (ref: GuestSessionRef, input: GuestTurnInput) => Promise<GuestSendOutcome>;

export function guestTurnText(input: GuestTurnInput): string {
  return JSON.stringify({ type: 'parley.guest.turn', id: input.id, author: input.author, text: input.text, attachmentIds: input.attachmentIds,
    ...(input.materials === undefined ? {} : { materials: input.materials }) })
    .replace(/ {2,}|[/@\x7f-\x9f]/g, value => [...value].map(character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}

export function guestTurnId(text: string): string | null {
  try {
    // Claude Code 2.1.347 wraps long composer pastes in both the prompt hook and the API request.
    const pasted = /^\n\n<pasted_content id="([0-9a-f]{4})">\n([^\n]+)\n<\/pasted_content id="\1">\n$/.exec(text);
    const value: unknown = JSON.parse(pasted?.[2] ?? text);
    if (value && typeof value === 'object' && !Array.isArray(value) && 'type' in value && value.type === 'parley.guest.turn'
      && 'id' in value && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.id)) return value.id;
  } catch { /* Unframed preparation is private. */ }
  return null;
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

export function createGuestTurns(ref: GuestSessionRef, options: { send: GuestSend; agentName: () => string; changed: () => void; containsSecret?: (bytes: Uint8Array) => boolean; canSend?: () => boolean; failed: (error: unknown) => void;
  materialize?: (input: GuestTurnInput) => Promise<GuestAttachmentLocator[]>; redact?: (text: string) => string }) {
  const store = createGuestStore(ref);
  let sending = false;
  let starting = store.preparationPending();
  let queued = false;
  // A process restart supplies no proof that a previously started delivery did or did not reach the CLI.
  for (const turn of store.turns()) if (turn.outcome === 'sending' || turn.outcome === 'submitted') store.setTurnOutcome(turn.id, 'unknown', true);
  for (const item of store.queue()) if (item.queueState === 'queued') store.setQueue(item.seq, 'queued', 'cancelled');
  const current = () => store.turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome)) ?? null;
  const canDeliver = (id: string): boolean => {
    try {
      const turn = current();
      if (turn?.id !== id || !['sending', 'submitted'].includes(turn.outcome) || store.state().state === 'closed') return false;
      if (turn.author.kind === 'guest') {
        const admission = store.currentAdmission();
        if (!admission?.guestKey || store.state().state !== 'shared') return false;
        store.resume(admission, admission.guestKey);
      }
      return true;
    } catch { return false; }
  };
  const drain = async (): Promise<void> => {
    if (!queued || sending || starting || current() || options.canSend?.() === false) return;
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
        store.setTurnOutcome(item.id, outcome);
      }
    } finally {
      sending = false;
      options.changed();
    }
    if (!current()) await drain();
  };
  const resume = () => { void drain().catch(options.failed); };
  return {
    drain: resume,
    enqueue() { queued = true; resume(); },
    current,
    canDeliver,
    busy: () => starting || current() !== null,
    interrupt() {
      const turn = current();
      if (turn) store.setTurnOutcome(turn.id, 'interrupted');
      options.changed();
      return turn;
    },
    onHook(body: Record<string, unknown>) {
      if (body.hook_event_name === 'SessionStart') { if (store.state().sharedSeq === null && store.turns().length === 0) starting = store.preparationPending(); return; }
      const promptId = body.prompt_id;
      if (typeof promptId !== 'string' || promptId.length === 0 || promptId.length > 256) return;
      if (body.hook_event_name === 'UserPromptSubmit' && typeof body.prompt === 'string') {
        const id = guestTurnId(body.prompt);
        if (id !== null) {
          const turn = current();
          if (turn?.id !== id) return;
          try { store.bindTurn(id, promptId); } catch { store.setTurnOutcome(id, 'unknown'); }
        } else if (store.state().sharedSeq === null && !current()) {
          store.recordPrivatePrompt(promptId, guestFinalText(body.prompt));
          starting = false;
        }
      } else if (body.hook_event_name === 'Stop' || body.hook_event_name === 'StopFailure') {
        if (body.hook_event_name === 'StopFailure') {
          const turn = current();
          if (turn?.promptId !== promptId) return;
          store.setTurnOutcome(turn.id, 'interrupted');
          options.changed(); resume(); return;
        }
        const raw = typeof body.last_assistant_message === 'string' ? body.last_assistant_message : '';
        const text = options.containsSecret?.(Buffer.from(raw)) === true ? 'The agent response was withheld because it contained protected data.' : options.redact?.(raw) ?? raw;
        store.finishTurn(promptId, guestFinalText(text), options.agentName());
        options.changed();
        resume();
      }
    },
  };
}
