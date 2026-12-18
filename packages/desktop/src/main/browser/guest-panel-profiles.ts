/**
 * Профили панелей гостевых сессий (план гостевых сессий, G46): страницы `session:<id>` гостевой сессии живут в своей
 * непостоянной сессии Electron, а не в `persist:harnas-browser`, — входы основного браузера владельца в общий с гостем
 * профиль не попадают. Признак гостевой сессии — из снимка работ хоста, а не от окна. Непостоянный раздел пропадает сам
 * при выходе из Desktop.
 */
import { randomUUID } from 'node:crypto';
import { session, type Session } from 'electron';
import { isGuestSession } from '@parley/core';
import type { WorksSnapshot } from '@parley/protocol';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { protectGuestSession } from './guard.js';

export interface GuestPanelProfiles {
  /** Гостевая ли сессия. Ответ запоминается: признак ставится при создании сессии и не снимается. Хост сессию не знает — отказ. */
  isGuest(workKey: string, sessionId: string): Promise<boolean>;
  /** Уже известный ответ без обращения к хосту; `undefined` — ещё не спрашивали. */
  known(workKey: string, sessionId: string): boolean | undefined;
  /** Профиль панели гостевой сессии, один на сессию; обычная сессия — `null`. */
  session(workKey: string, sessionId: string): Promise<Session | null>;
  /** Живые профили. */
  sessions(): Session[];
  /** Карты изменились: профили завершённых, закрытых и удалённых сессий закрываются. */
  reconcile(): Promise<void>;
}

type Row = WorksSnapshot['entries'][number]['map']['sessions'][number];

const ended = (row: Row): boolean => row.lifecycle === 'closed' || row.guest?.state === 'closed';

export function createGuestPanelProfiles(deps: {
  /** Снимок работ хоста. */
  snapshot(): Promise<WorksSnapshot>;
  /** Профиль закрывается: страницы его панели надо уничтожить до очистки. */
  closing(workKey: string, sessionId: string): void;
}): GuestPanelProfiles {
  const flags = new Map<string, boolean>();
  const profiles = new Map<string, { workKey: string; sessionId: string; session: Session; ended: boolean }>();
  const keyOf = (workKey: string, sessionId: string): string => `${workKey}\n${sessionId}`;
  const find = (snapshot: WorksSnapshot, workKey: string, sessionId: string): Row | undefined =>
    snapshot.entries.find((entry) => workKeyOf(entry.projectPath, entry.map.work.id) === workKey)?.map.sessions.find((row) => row.id === sessionId);

  async function row(workKey: string, sessionId: string): Promise<Row> {
    const found = find(await deps.snapshot(), workKey, sessionId);
    if (found === undefined) throw new Error('The host does not know the session of this browser panel.');
    return found;
  }

  async function isGuest(workKey: string, sessionId: string): Promise<boolean> {
    const key = keyOf(workKey, sessionId);
    const known = flags.get(key);
    if (known !== undefined) return known;
    const guest = isGuestSession(await row(workKey, sessionId));
    flags.set(key, guest);
    return guest;
  }

  function create(): Session {
    const ses = session.fromPartition(`guest-panel:${randomUUID()}`, { cache: false });
    protectGuestSession(ses);
    return ses;
  }

  async function clear(ses: Session): Promise<void> {
    for (const clean of [() => ses.clearStorageData(), () => ses.clearAuthCache(), () => ses.closeAllConnections(), () => ses.clearCache()]) {
      try {
        await clean();
      } catch (error) {
        console.warn('[parley] failed to clear a guest panel profile', error);
      }
    }
  }

  return {
    isGuest,
    known: (workKey, sessionId) => flags.get(keyOf(workKey, sessionId)),
    async session(workKey, sessionId) {
      if (!(await isGuest(workKey, sessionId))) return null;
      const key = keyOf(workKey, sessionId);
      const live = profiles.get(key);
      if (live !== undefined) return live.session;
      const found = await row(workKey, sessionId);
      // Пока шёл снимок, профиль мог создать соседний вызов.
      const profile = profiles.get(key) ?? { workKey, sessionId, session: create(), ended: ended(found) };
      profiles.set(key, profile);
      return profile.session;
    },
    sessions: () => [...profiles.values()].map((profile) => profile.session),
    async reconcile() {
      if (profiles.size === 0) return;
      let snapshot: WorksSnapshot;
      try {
        snapshot = await deps.snapshot();
      } catch {
        // Хост недоступен: следующее изменение карт сверит снова.
        return;
      }
      for (const [key, profile] of [...profiles]) {
        const found = find(snapshot, profile.workKey, profile.sessionId);
        const over = found === undefined || ended(found);
        // Закрывает только переход: страницы, которые владелец открыл уже после завершения, не выгружаются на каждом изменении.
        if (!over || profile.ended) {
          profile.ended = over;
          continue;
        }
        profiles.delete(key);
        deps.closing(profile.workKey, profile.sessionId);
        void clear(profile.session);
      }
    },
  };
}
