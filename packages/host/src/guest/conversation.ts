import { createGuestStore, findGuestSession } from '@parley/core';
import type { GuestAdmissionProof, GuestMessage, GuestSessionRef } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import { guestClientMessageSchema, GUEST_PAYLOAD_MAX_BYTES, parseGuestTurn } from '@parley/protocol/remote';
import type { GuestAgentState, GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { createGuestTurns, guestFinalText, type GuestSend } from './turns.js';
import type { GuestConversation } from './access.js';
import { createGuestAttachmentStore } from './attachments.js';
import type { GuestRoundActivity } from './activity.js';

type Guest = { proof: GuestAdmissionProof; guestKey: string };
type State = { ref: GuestSessionRef; store: ReturnType<typeof createGuestStore>; turns: ReturnType<typeof createGuestTurns>; attachments?: ReturnType<typeof createGuestAttachmentStore>; guest?: Guest };
const wire = ({ seq, id, author, text, attachmentIds, replyTo, delivery, own }: GuestMessage, participant = false): GuestChatMessage => ({
  type: 'chat.message', seq, id, author: participant && own ? { ...author, self: true } : author, text, attachmentIds,
  ...(replyTo === undefined ? {} : { replyTo }), ...(delivery === undefined ? {} : { delivery }),
});
const unavailable = (): GuestServerMessage => ({ type: 'guest.error', code: 'unavailable' });

export function createGuestConversation(options: { send: GuestSend; ownerName: (ref: GuestSessionRef) => string; agentName: (ref: GuestSessionRef) => string; containsSecret?: (ref: SessionRef, bytes: Uint8Array) => boolean; protectedSuffix?: (ref: SessionRef, bytes: Uint8Array) => number; hasRun?: (ref: SessionRef) => boolean; agentState?: (ref: SessionRef) => GuestAgentState | undefined; canSend?: (ref: GuestSessionRef) => boolean; atRest?: (ref: GuestSessionRef) => boolean; activity?: (ref: SessionRef) => Promise<ReadonlyMap<string, GuestRoundActivity>>; onError?: (ref: GuestSessionRef, error: unknown) => void }) {
  const states = new Map<string, State>();
  const byRef = new Map<string, State>();
  const early = new Map<string, Record<string, unknown>[]>();
  const open = (state: State) => {
    // Only the first opening waits for the private preparation; a later guest joins a shared round at once.
    if (state.store.state().sharedSeq === null && (state.turns.busy() || state.store.queue().length !== 0)) return;
    // The last guest who asked comes first; if that link has ended, any other bound guest opens the round.
    const bound = state.store.admissions().filter(a => a.state === 'bound' && a.guestKey !== null).map(a => ({ proof: a, guestKey: a.guestKey! }));
    for (const guest of state.guest ? [state.guest, ...bound] : bound) {
      try { state.store.openShared(guest.proof, guest.guestKey); return; } catch { /* Admission may have expired or been revoked. */ }
    }
  };
  const stateFor = (ref: GuestSessionRef): State => {
    if (findGuestSession(ref)?.instanceId !== ref.instanceId) throw new Error('guest-session-missing');
    let state = states.get(ref.instanceId);
    if (state) return state;
    const store = createGuestStore(ref);
    const attachments = options.containsSecret ? createGuestAttachmentStore(ref, { containsSecret: options.containsSecret }) : undefined;
    const turns = createGuestTurns(ref, { send: options.send, agentName: () => options.agentName(ref), containsSecret: bytes => options.containsSecret?.(ref, bytes) === true,
      ...(attachments === undefined ? {} : { materialize: input => attachments.materialize(input), redact: attachments.redact, pathSuffix: (bytes: Uint8Array) => attachments.protectedSuffixBytes(bytes) }),
      secretSuffix: (bytes: Uint8Array) => options.protectedSuffix?.(ref, bytes) ?? 0,
      ...(options.hasRun === undefined ? {} : { active: () => options.hasRun?.(ref) !== false }),
      canSend: () => options.canSend?.(ref) !== false, atRest: () => options.atRest?.(ref) === true, failed: error => options.onError?.(ref, error),
      changed: () => { const current = states.get(ref.instanceId); if (current) open(current); } });
    state = { ref, store, turns, ...(attachments === undefined ? {} : { attachments }) };
    states.set(ref.instanceId, state);
    byRef.set(refKey(ref), state);
    const buffered = early.get(refKey(ref)); early.delete(refKey(ref));
    for (const body of buffered ?? []) turns.onHook(body);
    return state;
  };
  // Claude в PTY своего состояния не отдаёт: его говорят процесс и ход в очереди.
  const agentState = (state: State): GuestAgentState => options.agentState?.(state.ref)
    ?? (options.hasRun?.(state.ref) === false ? 'stopped' : ['sending', 'submitted'].includes(state.turns.current()?.outcome ?? '') ? 'working' : 'ready');
  const service = {
    onBound(ref: GuestSessionRef, proof: GuestAdmissionProof, guestKey: string): void {
      const state = stateFor(ref);
      state.store.resume(proof, guestKey);
      state.guest = { proof, guestKey };
      open(state);
    },
    async request(ref: GuestSessionRef, raw: GuestClientMessage, guest?: Guest, expectedPhase?: 'preparation' | 'shared' | 'continuation'): Promise<GuestServerMessage> {
      try {
        if (Buffer.byteLength(JSON.stringify(raw)) > GUEST_PAYLOAD_MAX_BYTES) return { type: 'guest.error', code: 'too_large' };
        const message = guestClientMessageSchema.parse(raw);
        const state = stateFor(ref);
        const { store } = state;
        if (guest) { store.resume(guest.proof, guest.guestKey); state.guest = guest; }
        let response: GuestServerMessage;
        if (message.type === 'chat.send') {
          if (state.attachments && state.attachments.redact(message.text) !== message.text || options.containsSecret?.(ref, Buffer.from(message.text)) === true) return { type: 'guest.error', code: 'bad_request' };
          const author = { kind: guest ? 'guest' as const : 'owner' as const, name: guest ? store.resume(guest.proof, guest.guestKey).guestName : options.ownerName(ref) };
          const preview = { type: 'chat.history', messages: [{ ...message, type: 'chat.message', clientMsgId: undefined, author, id: 'x'.repeat(36), seq: Number.MAX_SAFE_INTEGER, delivery: 'interrupted' }], nextSeq: Number.MAX_SAFE_INTEGER, hasMore: false };
          if (Buffer.byteLength(JSON.stringify(preview)) > GUEST_PAYLOAD_MAX_BYTES) return { type: 'guest.error', code: 'too_large' };
          const append = () => {
            if (!guest && expectedPhase !== undefined) {
              const current = store.state();
              const phase = current.state === 'revoked' || current.state === 'closed' ? 'continuation'
                : current.sharedSeq === null ? 'preparation' : 'shared';
              if (phase !== expectedPhase) throw new Error('guest-phase-changed');
            }
            return store.append({ author,
              clientMsgId: message.clientMsgId, text: message.text, attachmentIds: message.attachmentIds, queued: true,
              ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }) }, guest?.proof, guest?.guestKey);
          };
          if (message.attachmentIds.length > 0 && !state.attachments) return unavailable();
          const accepted = message.attachmentIds.length > 0 ? await state.attachments!.publish(message.attachmentIds, append, guest) : append();
          response = { type: 'chat.ack', clientMsgId: message.clientMsgId, id: accepted.id, seq: accepted.seq, ...(accepted.delivery === undefined ? {} : { delivery: accepted.delivery }) };
          if (accepted.queueState === 'queued') state.turns.enqueue();
        } else if (message.type === 'chat.history' || message.type === 'guest.resume') {
          const limit = message.type === 'chat.history' ? message.limit : 100;
          const rows = guest ? store.guestHistory(guest.proof, guest.guestKey, message.afterSeq, limit) : store.history(message.afterSeq, limit);
          const page: Extract<GuestServerMessage, { type: 'chat.history' }> = { type: 'chat.history', messages: [], nextSeq: message.afterSeq, hasMore: false,
            ...(message.type === 'chat.history' && message.includeAgent === true ? { agent: agentState(state) } : {}) };
          for (const row of rows) {
            const item = wire(row, message.type === 'chat.history' && message.includeParticipant === true);
            const candidate = { ...page, messages: [...page.messages, item], nextSeq: row.seq, hasMore: false };
            if (Buffer.byteLength(JSON.stringify(candidate)) > GUEST_PAYLOAD_MAX_BYTES) break;
            page.messages.push(item); page.nextSeq = row.seq;
          }
          if (rows.length > 0 && page.messages.length === 0) return { type: 'guest.error', code: 'too_large' };
          page.hasMore = rows.length > page.messages.length || (guest ? store.guestHistory(guest.proof, guest.guestKey, page.nextSeq, 1) : store.history(page.nextSeq, 1)).length > 0;
          response = page;
          if (message.type === 'chat.history' && message.includePreview === true && !page.hasMore) {
            const preview = state.turns.preview();
            if (preview !== null) {
              const candidate = { ...page, preview };
              if (Buffer.byteLength(JSON.stringify(candidate)) <= GUEST_PAYLOAD_MAX_BYTES) response = candidate;
            }
          }
          if (message.type === 'chat.history' && message.includeActivity === true && options.activity) {
            const rounds = await options.activity(ref);
            // Only the messages of this page: what a guest's page does not hold, its activity does not show.
            const activity = page.messages.flatMap(row => {
              const round = rounds.get(row.id);
              if (round === undefined) return [];
              const working = round.open && options.hasRun?.(ref) !== false && ['sending', 'submitted', 'unknown'].includes(row.delivery ?? '');
              if (!working && round.steps.length === 0) return [];
              return [{ replyTo: row.id, working, ...(round.skipped === 0 ? {} : { skipped: round.skipped }), steps: round.steps }];
            });
            // The oldest rounds give way, never the messages; a page with no room even for an empty list stays without the field.
            const size = () => Buffer.byteLength(JSON.stringify({ ...response, activity }));
            while (activity.length > 0 && size() > GUEST_PAYLOAD_MAX_BYTES) activity.shift();
            if (size() <= GUEST_PAYLOAD_MAX_BYTES) response = { ...response, activity } as GuestServerMessage;
          }
        } else if (message.type === 'guest.hello') {
          response = { type: 'guest.capabilities', protocol: 1, features: state.attachments ? ['chat', 'attachments'] : ['chat'] };
        } else if (message.type.startsWith('attachment.')) {
          if (!state.attachments) return unavailable();
          response = await state.attachments.request(message, guest);
        } else if (message.type === 'guest.enter') {
          if (!guest) return unavailable();
          response = { type: 'guest.bound', admissionId: guest.proof.admissionId, generation: guest.proof.generation, state: store.state().state === 'shared' ? 'active' : 'pending' };
        } else return unavailable();
        if (guest) store.resume(guest.proof, guest.guestKey);
        return response;
      } catch (error) {
        if (raw.type === 'chat.send' && error instanceof Error && error.message === 'guest-queue-full') return { type: 'chat.rejected', clientMsgId: raw.clientMsgId, code: 'queue_full', accepted: false, retry: 'same_clientMsgId' };
        if (error instanceof Error && error.message === 'guest-attachment-quota') return { type: 'guest.error', code: 'too_large' };
        if (error instanceof Error && error.message === 'guest-attachment-secret') return { type: 'guest.error', code: 'bad_request' };
        return unavailable();
      }
    },
    /** Called only for this guest process, after Host authenticates the hook. */
    onHook(ref: SessionRef, body: Record<string, unknown>): void {
      if (!['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'MessageDisplay'].includes(String(body.hook_event_name))) return;
      if (body.hook_event_name !== 'SessionStart' && (typeof body.prompt_id !== 'string' || body.prompt_id.length === 0 || body.prompt_id.length > 256)) return;
      const prepared = findGuestSession(ref);
      if (prepared) { stateFor(prepared).turns.onHook(body); return; }
      if (body.hook_event_name === 'MessageDisplay') return;
      const key = refKey(ref);
      const events = early.get(key) ?? [];
      if (events.length >= 100) throw new Error('guest-early-hooks-full');
      const event = { hook_event_name: body.hook_event_name, prompt_id: body.prompt_id,
        ...(typeof body.prompt === 'string' ? { prompt: guestFinalText(body.prompt) } : {}),
        ...(typeof body.last_assistant_message === 'string' ? { last_assistant_message: options.containsSecret?.(ref, Buffer.from(body.last_assistant_message)) === true
          ? 'The agent response was withheld because it contained protected data.' : guestFinalText(body.last_assistant_message) } : {}) };
      events.push(event); early.set(key, events);
    },
    currentTurn(ref: GuestSessionRef) { return stateFor(ref).turns.current(); },
    canDeliver(ref: GuestSessionRef, id: string, pasted = false): boolean {
      try { return stateFor(ref).turns.canDeliver(id, pasted); } catch { return false; }
    },
    /** A round of the guest is being sent or answered: nothing else may be typed into its terminal. */
    busy(ref: SessionRef): boolean { return byRef.get(refKey(ref))?.turns.busy() === true; },
    interrupt(ref: GuestSessionRef) { return stateFor(ref).turns.interrupt(); },
    /** The feed closed a turn as interrupted: `prompt` is its last one, `atComposer` the proof that the screen shows it back. */
    interrupted(ref: SessionRef, prompt: string, atComposer: boolean): void {
      const id = parseGuestTurn(prompt)?.id;
      const state = byRef.get(refKey(ref));
      if (id !== undefined && state) state.turns.interrupted(id, atComposer);
    },
    cleanupAttachments(ref: GuestSessionRef, input: { allDrafts?: boolean } = {}): void {
      if (options.containsSecret) createGuestAttachmentStore(ref, { containsSecret: options.containsSecret }).cleanup(input);
    },
    onReady(ref: SessionRef): void {
      const state = byRef.get(refKey(ref));
      if (!state) return;
      // A preparation that ended without its Stop (a restart interrupted it) leaves nothing else to open the round.
      if (state.store.state().sharedSeq === null) open(state);
      state.turns.drain();
    },
  };
  service satisfies GuestConversation;
  return service;
}
