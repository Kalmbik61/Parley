import { guestPtyWriter, type PtyManager } from '../pty/pty-manager.js';
import type { SessionRef } from '@parley/protocol';

/**
 * The terminal the wake service types its mail pointer into. A trusted guest is an ordinary session whose mail must wake
 * it, but its PTY takes only verified guest input; so the pointer goes through the guest writer, and only while no guest
 * round is in the conversation (the pointer would be typed into the round's text, or the round's answer taken for it).
 * Every other session, a sandboxed guest included, gets the PTY as it is.
 */
export function wakeTerminal(pty: PtyManager, trusted: { isTrusted(ref: SessionRef): boolean; busy(ref: SessionRef): boolean }): PtyManager {
  const guestWrite = guestPtyWriter(pty);
  return {
    ...pty,
    write(ref, data, authorization) {
      if (!trusted.isTrusted(ref)) return pty.write(ref, data, authorization);
      if (trusted.busy(ref)) throw new Error('A guest round is in progress');
      guestWrite(ref, data);
    },
  };
}
