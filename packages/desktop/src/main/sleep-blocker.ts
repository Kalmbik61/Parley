import type { WorksSnapshot } from '@parley/protocol';

/** Electron's `powerSaveBlocker`, narrowed to what is used. */
interface PowerSaveBlocker { start(type: 'prevent-app-suspension'): number; stop(id: number): void }

/** A link works only while this Mac is awake: idle sleep is held off while any session is shared. */
export function createLinkSleepBlocker(blocker: PowerSaveBlocker) {
  let id: number | null = null;
  return (snapshot: WorksSnapshot): void => {
    const shared = snapshot.entries.some(entry => entry.map.sessions.some(session => session.shared === true));
    if (shared && id === null) id = blocker.start('prevent-app-suspension');
    else if (!shared && id !== null) { blocker.stop(id); id = null; }
  };
}
