/**
 * Отдельные профили панелей, двух видов.
 *
 * Общий браузер по ссылке на обычную сессию (`sharedBrowser` в картах; план 2026-12-22): на время ссылки прежние страницы
 * панели отложены в `page-store`, а новые живут в непостоянном профиле на (сессию, id ссылки). Клетка стоит с создания
 * профиля и до `seal`. Приводит панель и профиль к нужному состоянию одна сверка (`settle`), вызовы одной сессии идут по
 * очереди; она же решает перед каждой новой страницей, можно ли той в основной профиль.
 *
 * Прежние гостевые сессии (план гостевых сессий, G46): страницы `session:<id>` гостевой сессии живут в своей
 * непостоянной сессии Electron, а не в `persist:harnas-browser`, — входы основного браузера владельца в общий с гостем
 * профиль не попадают. Признак гостевой сессии — из снимка работ хоста, а не от окна. Непостоянный раздел пропадает сам
 * при выходе из Desktop. Метку Host снимает и на ходу (его перезапуск, `retireGuestSessions`): тогда прежний профиль
 * перестаёт быть нынешним, его страницы уходят, он очищается, и сессия дальше живёт как обычная. Вкладки, оставленные
 * гостем, убираются из панели один раз по `formerGuest` строки: в основном профиле они не загружаются.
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
import { LINK_BROWSER_POLICY, parseGuestSiteAddress, type GuestBrowserPolicy, type WorksSnapshot } from '@parley/protocol';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { protectGuestSession } from './guard.js';
import { createGuestCage, guestUrlAllowed, type GuestCage, type GuestCageRules } from './guest-network.js';
import type { PageStore } from './page-store.js';

export interface GuestPanelProfiles {
  /** Прежняя гостевая ли сессия — по нынешней строке снимка. Хост сессию не знает или не ответил — отказ. */
  isGuest(workKey: string, sessionId: string): Promise<boolean>;
  /** Ответ по последней прочитанной строке без обращения к хосту; `undefined` — ещё не спрашивали. */
  known(workKey: string, sessionId: string): boolean | undefined;
  /**
   * Профиль, в котором создавать страницу панели: гостевой сессии — один на сессию, сессии с общим браузером — по ссылке
   * (панель до ответа приведена в нужное состояние); обычная — `null`. Хост не ответил — отказ.
   */
  session(workKey: string, sessionId: string): Promise<Session | null>;
  /** Нынешний отдельный профиль панели; нет — `null`. Отданный раньше и переставший быть им участнику не годится. */
  current(workKey: string, sessionId: string): Session | null;
  /**
   * Допуск гостя. Гостевая сессия: клетка встаёт или меняет правила на политику этого допуска. Ссылка: `link` — слово
   * Host о том, чей браузер сейчас включён (`null` — ничей); ему верят, пока снимок работ не догнал. Возвращает
   * освобождение — показ этого допуска остановлен. Отказ — прежние правила (или отсутствие клетки) возвращены.
   */
  grant(workKey: string, sessionId: string, policy: GuestBrowserPolicy, link?: () => Promise<string | null>): Promise<() => Promise<void>>;
  /** Владелец или агент сам открыл адрес в панели сессии: его источник открыт и гостю. */
  opened(workKey: string, sessionId: string, url: string): Promise<void>;
  /** Адрес из источников, открытых владельцем. */
  ownerAllows(workKey: string, sessionId: string, url: string): boolean;
  /** Адрес пропускает клетка: приглашения живых допусков или правила ссылки и источники владельца; без клетки — `false`. */
  allows(workKey: string, sessionId: string, url: string): boolean;
  /** Живые профили. */
  sessions(): Session[];
  /** Карты изменились: общий браузер включается и выключается, профили завершённых, закрытых и удалённых сессий закрываются. */
  reconcile(): Promise<void>;
}

type Row = WorksSnapshot['entries'][number]['map']['sessions'][number];

const ended = (row: Row): boolean => row.lifecycle === 'closed' || row.guest?.state === 'closed';

/** Гостевой доступ открыт: приглашение выдано, участник ждёт или вошёл. Отзыв и истечение дают `revoked`. */
const shares = (row: Row): boolean => !ended(row) && ['issued', 'pending', 'shared'].includes(row.guest?.state ?? '');

export function createGuestPanelProfiles(deps: {
  /** Снимок работ хоста. */
  snapshot(): Promise<WorksSnapshot>;
  /** Профиль закрывается или панель отложена: гостей её страниц надо уничтожить — и тех, что из хранилища уже убраны. */
  closing(workKey: string, sessionId: string): void;
  store: Pick<PageStore, 'origins' | 'addOrigin' | 'shelve' | 'unshelve' | 'sharedLink' | 'forgetGuest' | 'guestForgotten'>;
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
  /** Нынешние профили общих браузеров по ссылке. */
  interface LinkProfile {
    workKey: string;
    sessionId: string;
    linkId: string;
    session: Session;
    cage: GuestCage;
    policy: GuestCageRules;
  }
  const links = new Map<string, LinkProfile>();
  /** Слово Host о ссылке, признака которой снимок работ ещё не показывал. */
  interface Claim {
    workKey: string;
    sessionId: string;
    linkId: string;
    ask(): Promise<string | null>;
  }
  const claims = new Map<string, Claim>();
  /** Хвост очереди сверок сессии. */
  const queues = new Map<string, Promise<unknown>>();
  const ownerOf = (sessionId: string) => ({ kind: 'session' as const, sessionId });
  const keyOf = (workKey: string, sessionId: string): string => `${workKey}\n${sessionId}`;
  const find = (snapshot: WorksSnapshot, workKey: string, sessionId: string): Row | undefined =>
    snapshot.entries.find((entry) => workKeyOf(entry.projectPath, entry.map.work.id) === workKey)?.map.sessions.find((row) => row.id === sessionId);

  async function row(workKey: string, sessionId: string): Promise<Row> {
    const found = find(await deps.snapshot(), workKey, sessionId);
    if (found === undefined) throw new Error('The host does not know the session of this browser panel.');
    return found;
  }

  function create(): { session: Session; cage: GuestCage } {
    const ses = session.fromPartition(`guest-panel:${randomUUID()}`, { cache: false });
    protectGuestSession(ses);
    const pages = () => webContents.getAllWebContents().filter((contents) => contents.session === ses);
    return { session: ses, cage: (deps.cage ?? createGuestCage)(ses, undefined, pages) };
  }

  const rulesOf = (profile: Pick<Profile, 'workKey' | 'sessionId' | 'policy'>): GuestCageRules | null => {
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

  /** Страницы профиля уже уничтожены: соединения закрыты, затем данные стёрты. */
  function retire(profile: { cage: GuestCage; session: Session }): void {
    void profile.cage.seal()
      .catch((error: unknown) => console.warn('[parley] failed to close the guest network', error))
      .then(() => clear(profile.session));
  }

  /** Ссылка, чей браузер положен панели: признак снимка, а пока тот не догнал допуск — ответ самого Host. */
  async function claimed(key: string, marked: string | null): Promise<string | null> {
    const claim = claims.get(key);
    if (claim === undefined) return marked;
    const linkId = marked === claim.linkId ? marked : await claim.ask();
    // Пока шёл вопрос, новый допуск мог оставить своё слово: его разберёт его же сверка.
    if (claims.get(key) !== claim) return linkId;
    if (linkId === null || linkId === marked) claims.delete(key);
    else claim.linkId = linkId;
    return linkId;
  }

  /** Вид сессии по только что прочитанной строке. Зовётся из очереди сессии; внутри ни одного await. */
  function kindOf(workKey: string, sessionId: string, found: Row): boolean {
    const key = keyOf(workKey, sessionId);
    const guest = isGuestSession(found);
    flags.set(key, guest);
    const legacy = profiles.get(key);
    if (!guest && legacy !== undefined) {
      // Сначала профиль перестаёт быть нынешним, потом уходят страницы, потом очистка.
      profiles.delete(key);
      deps.closing(workKey, sessionId);
      retire(legacy);
    }
    return guest;
  }

  /** Профиль прежней гостевой сессии, один на сессию. */
  function legacyOf(workKey: string, sessionId: string, found: Row): Profile {
    const key = keyOf(workKey, sessionId);
    let profile = profiles.get(key);
    if (profile === undefined) {
      profile = { workKey, sessionId, ...create(), ended: ended(found), grants: new Set<object>(), policy: null, seen: false, over: false };
      profiles.set(key, profile);
    }
    return profile;
  }

  interface Settled {
    legacy: Profile | null;
    link: LinkProfile | null;
    known: boolean;
  }

  /** Бывшая гостевая сессия, у панели которой вкладки гостя ещё не убраны: со входами владельца их грузить нельзя. */
  const leftByGuest = (workKey: string, found: Row): boolean => found.formerGuest === true && !deps.store.guestForgotten(workKey, ownerOf(found.id));

  async function turn(workKey: string, sessionId: string): Promise<Settled> {
    const key = keyOf(workKey, sessionId);
    const owner = ownerOf(sessionId);
    const found = find(await deps.snapshot(), workKey, sessionId);
    // Гостевой сессии ссылка не положена: её панель не откладывается.
    if (found !== undefined && kindOf(workKey, sessionId, found)) return { legacy: legacyOf(workKey, sessionId, found), link: null, known: true };
    // До ответа о профиле и до откладывания под ссылку: сначала гости страниц, затем сами страницы.
    if (found !== undefined && leftByGuest(workKey, found)) {
      deps.closing(workKey, sessionId);
      deps.store.forgetGuest(workKey, owner);
    }
    const linkId = await claimed(key, found?.sharedBrowser ?? null);
    const known = found !== undefined;
    const previous = links.get(key);
    let link = previous?.linkId === linkId ? previous : undefined;
    // Дальше до клетки ни одного await. Прежний профиль перестаёт быть нынешним первым делом: изменения хранилища и
    // выгрузка страниц сразу доходят до показа участнику, и отдать ему им уже нечего.
    if (link === undefined) links.delete(key);
    if (linkId === null) {
      if (previous !== undefined || deps.store.sharedLink(workKey, owner) !== null) {
        // Сначала гости: вернувшиеся страницы владельца и профиль ссылки не пересекаются.
        deps.closing(workKey, sessionId);
        deps.store.unshelve(workKey, owner);
      }
    } else if (deps.store.sharedLink(workKey, owner) !== linkId) {
      // Та же ссылка в хранилище — панель уже отдана (и до перезапуска тоже), а грузящиеся сейчас страницы — её.
      deps.store.shelve(workKey, owner, linkId);
      deps.closing(workKey, sessionId);
    }
    if (previous !== undefined && previous !== link) retire(previous);
    if (linkId === null) return { legacy: null, link: null, known };
    if (link === undefined) {
      link = { workKey, sessionId, linkId, ...create(), policy: LINK_BROWSER_POLICY };
      links.set(key, link);
    }
    // Каждая сверка: не вставшая прежде клетка ставится снова, та же самая — без действий.
    await link.cage.apply(rulesOf(link));
    return { legacy: null, link, known };
  }

  /** Всё, что решает о профиле сессии, идёт по очереди, и каждый читает состояние в свой черёд. */
  function queued<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(job);
    queues.set(key, run.catch(() => undefined));
    return run;
  }

  /** Единая сверка панели сессии. */
  const settle = (workKey: string, sessionId: string): Promise<Settled> => queued(keyOf(workKey, sessionId), () => turn(workKey, sessionId));

  const isGuest = (workKey: string, sessionId: string): Promise<boolean> =>
    queued(keyOf(workKey, sessionId), async () => kindOf(workKey, sessionId, await row(workKey, sessionId)));

  async function grantLink(workKey: string, sessionId: string, link?: () => Promise<string | null>): Promise<() => Promise<void>> {
    const key = keyOf(workKey, sessionId);
    const refused = (): Error => new Error('This session has no guest browser.');
    if (link !== undefined) {
      const linkId = await link();
      if (linkId === null) throw refused();
      claims.set(key, { workKey, sessionId, linkId, ask: link });
    }
    if ((await settle(workKey, sessionId)).link === null) throw refused();
    return async () => {
      // Показ мог кончиться отказом Host: слово, которое снимок так и не подтвердил, проверяется заново.
      if (claims.has(key)) await settle(workKey, sessionId);
    };
  }

  return {
    isGuest,
    known: (workKey, sessionId) => flags.get(keyOf(workKey, sessionId)),
    async session(workKey, sessionId) {
      const { legacy, link, known } = await settle(workKey, sessionId);
      if (legacy !== null) return legacy.session;
      if (link === null && !known) throw new Error('The host does not know the session of this browser panel.');
      return link?.session ?? null;
    },
    current: (workKey, sessionId) => (profiles.get(keyOf(workKey, sessionId)) ?? links.get(keyOf(workKey, sessionId)))?.session ?? null,
    async grant(workKey, sessionId, policy, link) {
      if (!(await isGuest(workKey, sessionId))) return grantLink(workKey, sessionId, link);
      const profile = (await settle(workKey, sessionId)).legacy;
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
      // Обычной сессии без общего браузера гость не грозит; не ответил хост — адрес всё равно запоминается.
      if (!(await isGuest(workKey, sessionId).catch(() => flags.get(keyOf(workKey, sessionId)) ?? true))) {
        // Сначала сверка: адрес должен лечь в ту панель, что положена сессии сейчас. Не вышла — по тому, что помнит хранилище.
        await settle(workKey, sessionId).catch((error: unknown) => console.warn('[parley] failed to settle the browser panel', error));
        if (deps.store.sharedLink(workKey, ownerOf(sessionId)) === null) return;
      }
      if (!deps.store.addOrigin(workKey, ownerOf(sessionId), origin)) return;
      const profile = profiles.get(keyOf(workKey, sessionId)) ?? links.get(keyOf(workKey, sessionId));
      if (profile !== undefined && profile.policy !== null) await profile.cage.apply(rulesOf(profile));
    },
    ownerAllows: (workKey, sessionId, url) =>
      guestUrlAllowed(url, { allowedOrigins: deps.store.origins(workKey, ownerOf(sessionId)) }),
    allows(workKey, sessionId, url) {
      const profile = profiles.get(keyOf(workKey, sessionId)) ?? links.get(keyOf(workKey, sessionId));
      const rules = profile === undefined ? null : rulesOf(profile);
      return rules !== null && guestUrlAllowed(url, { ...rules, allowedOrigins: [...rules.allowedOrigins] });
    },
    sessions: () => [...profiles.values(), ...links.values()].map((profile) => profile.session),
    async reconcile() {
      let snapshot: WorksSnapshot;
      try {
        snapshot = await deps.snapshot();
      } catch {
        // Хост недоступен: следующее изменение карт сверит снова.
        return;
      }
      /** Сессии, чьей панели положена или ещё помнится ссылка. */
      const due = new Map<string, { workKey: string; sessionId: string }>();
      for (const entry of snapshot.entries) {
        const workKey = workKeyOf(entry.projectPath, entry.map.work.id);
        for (const row of entry.map.sessions) {
          if (isGuestSession(row)) continue;
          // Переставшая быть гостевой сверяется тоже: прежний профиль и запомненный ответ снимает сверка.
          if (!leftByGuest(workKey, row) && flags.get(keyOf(workKey, row.id)) !== true && row.sharedBrowser === undefined && deps.store.sharedLink(workKey, ownerOf(row.id)) === null) continue;
          due.set(keyOf(workKey, row.id), { workKey, sessionId: row.id });
        }
      }
      // Сессии, которых в снимке уже нет, и допуски, его опередившие.
      for (const { workKey, sessionId } of [...links.values(), ...claims.values()]) due.set(keyOf(workKey, sessionId), { workKey, sessionId });
      for (const [key, profile] of [...profiles]) {
        const found = find(snapshot, profile.workKey, profile.sessionId);
        // Метка снята: профиль уносит сверка сессии ниже; клетку, пока его страницы живы, не снимают.
        if (found !== undefined && !isGuestSession(found)) continue;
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
        retire(profile);
      }
      await Promise.all(
        [...due.values()].map(({ workKey, sessionId }) =>
          settle(workKey, sessionId).catch((error: unknown) => console.warn('[parley] failed to settle the browser panel', error)),
        ),
      );
    },
  };
}
