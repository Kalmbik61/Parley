import { viewMap } from '@parley/core';
import type { GuestSessionRef, WorkSession } from '@parley/core';
import type { GuestAgentStatus, SessionRef } from '@parley/protocol';
import { guestPtyWriter, type PtyManager } from '../pty/pty-manager.js';
import { trustedInterruptKey } from './trusted-runtime.js';
import type { GuestTurnInput } from './turns.js';

// The guest wiring of the host, kept out of `host.ts` so that tests pin it.

/**
 * Reads the card of a session from the database, not from the works list: the list learns about a new session a moment
 * later (its two debounces), and by then the agent has started and its guest checks have run. `undefined`: no such card.
 * `read` must not return a mutable part of the card (see `viewMap`).
 */
export function storedSession<T>(ref: SessionRef, read: (session: Readonly<WorkSession>) => T): T | undefined {
  try {
    return viewMap(ref.projectPath, ref.workId, map => {
      const session = map.sessions.find(item => item.id === ref.sessionId);
      return session === undefined ? undefined : read(session);
    });
  } catch { return undefined; }
}

/** Kimi and Grok readiness: each vendor's own native session of the running process. Other vendors have hooks. */
export function trustedNativeReady(provider: (ref: SessionRef) => string | null | undefined, kimi: (ref: SessionRef) => boolean, grok: (ref: SessionRef) => boolean) {
  return (ref: SessionRef): boolean => {
    const vendor = provider(ref);
    return vendor === 'kimi' ? kimi(ref) : vendor === 'grok' ? grok(ref) : false;
  };
}

/** The key the lifecycle interrupt sends: Ctrl+C for a sandboxed agent, the vendor's own Stop for a trusted one. */
export function guestInterruptKey(trusted: boolean, provider: string | null | undefined, grokTurnOpen: () => boolean): string | null {
  return trusted ? trustedInterruptKey(provider, grokTurnOpen) : '\x03';
}

/** The activity says the agent waits for input: not working, asking for nothing, not a turn merely gone quiet. */
export function guestAtRest(live: { activity: string; need?: unknown; quietTurn?: boolean } | undefined): boolean {
  return (live?.activity === 'idle' || live?.activity === 'unseen') && live.need == null && live.quietTurn !== true;
}

/**
 * One hook of a guest's run, in the only order that works: the chat binds the round, the feed opens the turn, and only then
 * the lifecycle may stop it — a stop sent before the feed has the prompt would find no turn to watch.
 */
export function guestRunHook(steps: { hear(): void; toFeed(): void; turnChanged(): void }): void {
  steps.hear();
  steps.toFeed();
  steps.turnChanged();
}

/**
 * The lifecycle's stop of a revoked guest's turn: the key, then the same watch as the owner's Stop, so a CLI that drops the
 * turn without a word still closes it.
 */
export function guestLifecycleStop(deps: {
  currentTurn(ref: GuestSessionRef): { id: string; author: { kind: string }; promptId: string | null; outcome: string } | null;
  pty: Pick<PtyManager, 'get' | 'write'>;
  hasRun(ref: SessionRef): boolean;
  isTrusted(ref: SessionRef): boolean;
  grokTurnOpen(ref: SessionRef): boolean;
  watch(ref: SessionRef): void;
}) {
  return (ref: GuestSessionRef, id: string): 'requested' | 'not-active' => {
    const turn = deps.currentTurn(ref);
    if (turn?.id !== id || turn.author.kind !== 'guest' || turn.promptId === null || turn.outcome !== 'submitted'
      || deps.pty.get(ref)?.guest !== true || !deps.hasRun(ref)) return 'not-active';
    // A trusted agent is an ordinary TUI: Ctrl+C would close Kimi or an idle Grok rather than stop the turn.
    const key = guestInterruptKey(deps.isTrusted(ref), deps.pty.get(ref)?.provider, () => deps.grokTurnOpen(ref));
    if (key === null) return 'not-active';
    guestPtyWriter(deps.pty)(ref, key);
    deps.watch(ref);
    return 'requested';
  };
}

/** A trusted agent without a process is told as stopped, so the owner's window offers Restart for it alone. */
export function guestAgentStatus(status: GuestAgentStatus | undefined, trusted: boolean, running: boolean): GuestAgentStatus | undefined {
  return status ?? (trusted && !running ? { state: 'stopped' } : undefined);
}

/** The delivery check of the guest PTY sender: the pasted window passes on; each check refreshes the access state. */
export function guestSenderCanDeliver(conversation: () => { canDeliver(ref: GuestSessionRef, id: string, pasted?: boolean): boolean }, refresh: () => void) {
  return (ref: GuestSessionRef, input: GuestTurnInput, pasted?: boolean): boolean => { refresh(); return conversation().canDeliver(ref, input.id, pasted); };
}
