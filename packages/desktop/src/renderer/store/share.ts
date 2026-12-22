/**
 * Opener of the share window: the chat header, the line above the composer and the session menu call `openShare(ref)`,
 * and `ShareDialogHost` (in `AppShell`) shows the dialog.
 */
import { create } from 'zustand';
import type { SessionRef } from '@parley/protocol';
import { useWorksStore } from './works.js';

export const useShareStore = create<{ ref: SessionRef | null }>(() => ({ ref: null }));
export const openShare = (ref: SessionRef): void => useShareStore.setState({ ref });
export const closeShare = (): void => useShareStore.setState({ ref: null });

/**
 * Any ordinary session that is not closed, in a work that is not archived: Host admits nobody elsewhere. An earlier
 * guest session has its own window.
 */
export const useShareable = (ref: SessionRef | null): boolean => useWorksStore(state => {
  const entry = state.entries.find(item => item.projectPath === ref?.projectPath && item.map.work.id === ref.workId);
  const session = entry?.map.sessions.find(item => item.id === ref?.sessionId);
  return entry?.map.work.status !== 'archived' && session !== undefined && session.lifecycle !== 'closed'
    && session.guest === undefined && session.guestLaunch === undefined;
});
