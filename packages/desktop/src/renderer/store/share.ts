/**
 * Opener of the share window: the chat header, the line above the composer and the session menu call `openShare(ref)`,
 * and `ShareDialogHost` (in `AppShell`) shows the dialog.
 */
import { create } from 'zustand';
import type { WorkSession } from '@parley/core';
import type { SessionRef } from '@parley/protocol';

export const useShareStore = create<{ ref: SessionRef | null }>(() => ({ ref: null }));
export const openShare = (ref: SessionRef): void => useShareStore.setState({ ref });
export const closeShare = (): void => useShareStore.setState({ ref: null });

/** Any ordinary session that is not closed. An earlier guest session has its own window. */
export const canShare = (session: WorkSession | undefined): boolean =>
  session !== undefined && session.lifecycle !== 'closed' && session.guest === undefined && session.guestLaunch === undefined;
