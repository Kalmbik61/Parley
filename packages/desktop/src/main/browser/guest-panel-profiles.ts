/**
 * Профили панелей гостевых сессий (план гостевых сессий, G46): страницы `session:<id>` гостевой сессии живут в своей
 * непостоянной сессии Electron, а не в `persist:harnas-browser`, — входы основного браузера владельца в общий с гостем
 * профиль не попадают. Признак гостевой сессии — из снимка работ хоста, а не от окна. Непостоянный раздел пропадает сам
 * при выходе из Desktop.
 *
 * С первым допуском гостя весь профиль работает через сетевую клетку (G48): разрешены адреса приглашения и источники,
 * которые владелец сам открыл в этой панели. Клетка стоит, пока гостевой доступ сессии открыт по снимку работ Host:
 * отключение и переподключение участника её не снимают и вкладки не перезагружают (G51b). Новый допуск меняет правила
 * на месте. Снимают её отзыв, истечение, завершение и Close — но не раньше, чем остановлен показ участнику. Источники
 * владельца лежат вместе с панелью в `page-store` и переживают перезапуск Desktop: восстановленная вкладка открывается и
 * под клеткой.
 */
import { randomUUID } from 'node:crypto';
import { session, webContents, type Session } from 'electron';
import { isGuestSession } from '@parley/core';
import { parseGuestSiteAddress, type GuestBrowserPolicy, type WorksSnapshot } from '@parley/protocol';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { protectGuestSession } from './guard.js';
import { createGuestCage, guestUrlAllowed, type GuestCage, type GuestCageRules } from './guest-network.js';
import type { PageStore } from './page-store.js';

export interface GuestPanelProfiles {
  /** Гостевая ли сессия. Ответ запоминается: признак ставится при создании сессии и не снимается. Хост сессию не знает — отказ. */
  isGuest(workKey: string, sessionId: string): Promise<boolean>;
  /** Уже известный ответ без обращения к хосту; `undefined` — ещё не спрашивали. */
  known(workKey: string, sessionId: string): boolean | undefined;
  /** Профиль панели гостевой сессии, один на сессию; обычная сессия — `null`. */
  session(workKey: string, sessionId: string): Promise<Session | null>;
  /**
   * Допуск гостя: клетка встаёт или меняет правила на политику этого допуска. Возвращает освобождение — показ этого
   * допуска остановлен. Отказ — прежние правила (или отсутствие клетки) возвращены.
   */
  grant(workKey: string, sessionId: string, policy: GuestBrowserPolicy): Promise<() => Promise<void>>;
  /** Владелец сам открыл адрес в панели сессии (адресная строка или новая вкладка): его источник открыт и гостю. */
  opened(workKey: string, sessionId: string, url: string): Promise<void>;
  /** Адрес из источников, открытых владельцем. */
  ownerAllows(workKey: string, sessionId: string, url: string): boolean;
  /** Адрес пропускает клетка: приглашения живых допусков и источники владельца; без допуска — `false`. */
  allows(workKey: string, sessionId: string, url: string): boolean;
  /** Живые профили. */
  sessions(): Session[];
  /** Карты изменились: профили завершённых, закрытых и удалённых сессий закрываются. */
  reconcile(): Promise<void>;
}

type Row = WorksSnapshot['entries'][number]['map']['sessions'][number];

const ended = (row: Row): boolean => row.lifecycle === 'closed' || row.guest?.state === 'closed';

/** Гостевой доступ открыт: приглашение выдано, участник ждёт или вошёл. Отзыв и истечение дают `revoked`. */
const shares = (row: Row): boolean => !ended(row) && ['issued', 'pending', 'shared'].includes(row.guest?.state ?? '');

export function createGuestPanelProfiles(deps: {
  /** Снимок работ хоста. */
  snapshot(): Promise<WorksSnapshot>;
  /** Профиль закрывается: страницы его панели надо уничтожить до очистки. */
  closing(workKey: string, sessionId: string): void;
  store: Pick<PageStore, 'origins' | 'addOrigin'>;
  cage?: typeof createGuestCage;
}): GuestPanelProfiles {
  const flags = new Map<string, boolean>();
  interface Profile {
    workKey: string;
    sessionId: string;
    session: Session;
    ended: boolean;
    cage: GuestCage;
    /** Показы, которые ещё идут. */
    grants: Set<object>;
    /** Политика последнего допуска; `null` — клетки нет. */
    policy: GuestCageRules | null;
    /** Снимок после этого допуска показывал доступ открытым: отставший снимок клетку не снимает. */
    seen: boolean;
    /** Доступ по снимку завершён: клетка снимается, как только остановлен показ. */
    over: boolean;
  }
  const profiles = new Map<string, Profile>();
  const ownerOf = (sessionId: string) => ({ kind: 'session' as const, sessionId });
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

  const rulesOf = (profile: Profile): GuestCageRules | null => {
    if (profile.policy === null) return null;
    // Файл панелей мог быть изменён: адрес вне правил приглашения не должен закрыть всю клетку.
    const origins = deps.store.origins(profile.workKey, ownerOf(profile.sessionId)).filter((origin) => parseGuestSiteAddress(origin) !== null);
    return {
      allowedOrigins: [...new Set([...profile.policy.allowedOrigins, ...origins])],
      allowPublicSites: profile.policy.allowPublicSites === true,
    };
  };

  async function lift(profile: Profile): Promise<void> {
    profile.policy = null;
    profile.seen = false;
    profile.over = false;
    await profile.cage.apply(null);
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

  async function profileOf(workKey: string, sessionId: string): Promise<Profile | null> {
    if (!(await isGuest(workKey, sessionId))) return null;
    const key = keyOf(workKey, sessionId);
    const live = profiles.get(key);
    if (live !== undefined) return live;
    const found = await row(workKey, sessionId);
    // Пока шёл снимок, профиль мог создать соседний вызов.
    const concurrent = profiles.get(key);
    if (concurrent !== undefined) return concurrent;
    const ses = create();
    const pages = () => webContents.getAllWebContents().filter((contents) => contents.session === ses);
    const cage = (deps.cage ?? createGuestCage)(ses, undefined, pages);
    const profile = { workKey, sessionId, session: ses, ended: ended(found), cage, grants: new Set<object>(), policy: null, seen: false, over: false };
    profiles.set(key, profile);
    return profile;
  }

  return {
    isGuest,
    known: (workKey, sessionId) => flags.get(keyOf(workKey, sessionId)),
    session: async (workKey, sessionId) => (await profileOf(workKey, sessionId))?.session ?? null,
    async grant(workKey, sessionId, policy) {
      const profile = await profileOf(workKey, sessionId);
      if (profile === null) throw new Error('This session has no guest browser.');
      const seen = await row(workKey, sessionId).then(shares, () => false);
      const previous = profile.policy;
      const held = {};
      profile.grants.add(held);
      profile.policy = { allowedOrigins: [...policy.allowedOrigins], allowPublicSites: policy.allowPublicSites };
      profile.seen = seen;
      profile.over = false;
      const release = async (): Promise<void> => {
        // Профиль уже закрыт вместе с сессией — его клетка запечатана.
        if (!profile.grants.delete(held) || profiles.get(keyOf(workKey, sessionId)) !== profile) return;
        if (profile.over && profile.grants.size === 0) await lift(profile);
      };
      try {
        await profile.cage.apply(rulesOf(profile));
      } catch (error) {
        profile.grants.delete(held);
        profile.policy = previous;
        await profile.cage.apply(rulesOf(profile)).catch((cause: unknown) => console.warn('[parley] failed to restore the guest network', cause));
        throw error;
      }
      return release;
    },
    async opened(workKey, sessionId, url) {
      let origin: string;
      try {
        origin = new URL(url).origin;
      } catch {
        return;
      }
      // Адреса вне правил приглашений (служебные, link-local, публичный IP) клетка не открывает.
      if (parseGuestSiteAddress(origin) === null) return;
      // Обычной сессии гость не грозит; не ответил хост — адрес всё равно запоминается.
      if (!(await isGuest(workKey, sessionId).catch(() => true))) return;
      if (!deps.store.addOrigin(workKey, ownerOf(sessionId), origin)) return;
      const profile = profiles.get(keyOf(workKey, sessionId));
      if (profile !== undefined && profile.policy !== null) await profile.cage.apply(rulesOf(profile));
    },
    ownerAllows: (workKey, sessionId, url) =>
      guestUrlAllowed(url, { allowedOrigins: deps.store.origins(workKey, ownerOf(sessionId)) }),
    allows(workKey, sessionId, url) {
      const profile = profiles.get(keyOf(workKey, sessionId));
      const rules = profile === undefined ? null : rulesOf(profile);
      return rules !== null && guestUrlAllowed(url, { ...rules, allowedOrigins: [...rules.allowedOrigins] });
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
        // Закрывает переход в завершение и удаление: страницы, которые владелец открыл уже после завершения, не
        // выгружаются на каждом изменении, но с удалением сессии уходит и её профиль.
        if (found !== undefined && (!over || profile.ended)) {
          profile.ended = over;
          if (profile.policy === null) continue;
          if (shares(found)) {
            profile.seen = true;
            profile.over = false;
          } else if (profile.seen) {
            profile.over = true;
            if (profile.grants.size === 0) void lift(profile).catch((error: unknown) => console.warn('[parley] failed to lift the guest network', error));
          }
          continue;
        }
        profiles.delete(key);
        deps.closing(profile.workKey, profile.sessionId);
        void profile.cage.seal()
          .catch((error: unknown) => console.warn('[parley] failed to close the guest network', error))
          .then(() => clear(profile.session));
      }
    },
  };
}
