import type { GuestSessionRef } from '@parley/core';
import type { GuestAgentStatus, SessionRef } from '@parley/protocol';
import { trustedInterruptKey } from './trusted-runtime.js';
import type { GuestTurnInput } from './turns.js';

// The guest wiring of the host, kept out of `host.ts` so that tests pin it.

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

/** A trusted agent without a process is told as stopped, so the owner's window offers Restart for it alone. */
export function guestAgentStatus(status: GuestAgentStatus | undefined, trusted: boolean, running: boolean): GuestAgentStatus | undefined {
  return status ?? (trusted && !running ? { state: 'stopped' } : undefined);
}

/** The delivery check of the guest PTY sender: the pasted window passes on; each check refreshes the access state. */
export function guestSenderCanDeliver(conversation: () => { canDeliver(ref: GuestSessionRef, id: string, pasted?: boolean): boolean }, refresh: () => void) {
  return (ref: GuestSessionRef, input: GuestTurnInput, pasted?: boolean): boolean => { refresh(); return conversation().canDeliver(ref, input.id, pasted); };
}
