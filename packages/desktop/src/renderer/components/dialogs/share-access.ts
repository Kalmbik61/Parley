/** What the share window and the window of earlier guest sessions both need to know about remote access and the Relay. */
import { useEffect, useState } from 'react';
import type { RelayInfo } from '../../../shared/relay-setup-types.js';
import type { RemoteState } from '../../../shared/remote-types.js';

/** `null` — a link can be issued now. */
export type RemoteBlock = 'checking' | 'unavailable' | 'disabled' | 'host-unsupported' | null;

export function useRemoteAccess(): { block: RemoteBlock; relayAddress: string | null | undefined } {
  const [state, setState] = useState<RemoteState | null>();
  useEffect(() => {
    let live = true;
    let epoch = 0;
    const remote = window.parley.remote;
    const refresh = async (): Promise<void> => {
      const current = ++epoch;
      try {
        const next = await remote.call('state', {});
        if (live && current === epoch) setState(next);
      } catch { if (live && current === epoch) setState(null); }
    };
    const off = remote.on(event => {
      if (live && event.event === 'state') { ++epoch; setState(event.data); }
    });
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { live = false; off(); window.removeEventListener('focus', refresh); };
  }, []);
  const block: RemoteBlock = state === undefined ? 'checking'
    : state === null ? 'unavailable'
    : !state.enabled ? 'disabled'
    : state.status?.host === 'incompatible' ? 'host-unsupported'
    : state.process !== 'running' || !state.status?.running || state.status.host !== 'online' || state.status.relay !== 'connected' ? 'unavailable'
    : null;
  return { block, relayAddress: state === undefined ? undefined : state?.status?.relayUrl ?? null };
}

export interface GuestPages { mode: NonNullable<RelayInfo['guestMode']>; origins: string[] }

/** The guest page addresses the Relay names; `null` — this answer is not about the Relay in use. */
export function guestPagesOf(info: RelayInfo | null | undefined, relayAddress: string | null): GuestPages | null {
  if (!info || relayAddress === null || info.address !== relayAddress) return null;
  const mode = info.guestMode === 'hosted' || info.guestMode === 'external' || info.guestMode === 'off' ? info.guestMode : 'unknown';
  const origins = [...new Set((mode === 'hosted' || mode === 'external') && Array.isArray(info.guestOrigins) ? info.guestOrigins.flatMap(value => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (mode === 'hosted' && parsed.origin !== new URL(`https://${relayAddress}`).origin)) return [];
      return [parsed.origin];
    } catch { return []; }
  }) : [])];
  return { mode, origins };
}
