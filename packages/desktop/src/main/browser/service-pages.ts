/**
 * Реестр страниц сервиса (план 2026-12-11-browser-service-pages, задача 1.4; решения Р4, Р6, Р7): тот же `PageRegistry`,
 * что у окна, но список страниц и паузы читаются из хранилища main, а гость страницы создаётся по требованию
 * (`ensureLive`) и выгружается, когда новой странице не хватает места, а открытая агентом — и по сроку (`sweep`).
 *
 * Своей копии списка здесь нет. У реестра на страницу — один объект `PageRecord` (исполнитель держит его всю операцию)
 * и то, чего нет в файле: гость, идущее оживление и время последнего обращения.
 *
 * Упавшего гостя заменяет только переход агента (задача 1.6b, `PageRestart`): прочие операции получают отказ, а не
 * молча перезагруженную страницу.
 */
import type { Session, WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import { viewportSize } from '../../shared/browser-devtools.js';
import { ownerKey, ownerOfKey, PAGE_LEASE_MS } from '../../shared/browser-panels.js';
import type { ServicePageState } from '../../shared/browser-types.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { AgentOpError } from './agent-errors.js';
import type { PageRestart } from './agent-ops.js';
import { accessiblePage, byAgentId, entitled, noPage, pageEmpty, pageKey, panelKey, type PageRecord, type PageRegistry } from './agent-pages.js';
import { originOf, type BasicAuth } from './basic-auth.js';
import type { Emulation } from './emulation.js';
import type { GuestPanelProfiles } from './guest-panel-profiles.js';
import type { PageHost, ServicePage } from './page-host.js';
import type { PageStore, StoredPage } from './page-store.js';

/** Живых страниц сервиса не больше (Р6). */
export const SERVICE_LIVE_PAGES = 12;
/** Страница, с которой агент работал или которую человек смотрел за это время, не выгружается (Р6): константа живёт в `shared/browser-panels.ts`. */
export { PAGE_LEASE_MS };
/** Как часто main проверяет, не пора ли выгрузить страницу по сроку (`sweep`): скрытая страница тратит процессор, пока жива. */
export const PAGE_SWEEP_MS = 60_000;
/** Окно узнаёт об операции агента в панели не чаще раза за это время: от прошлого сообщения, а не от прошлой операции. */
export const AGENT_SEEN_MS = 60_000;
/** Размер ни разу не показанной страницы (Р7). */
export const DEFAULT_PAGE_SIZE = { width: 400, height: 900 };
export const PAGES_BUSY = 'All browser pages Parley can keep loaded are in use. Close pages you opened with browser_close, or retry later.';
/** Отказ операции на упавшей странице: поднимает её только переход. */
export const pageCrashed = (id: string): string => `Page ${id} crashed: load it again with browser_navigate (reload: true, or a url), or close it with browser_close.`;
export { pageEmpty };
/** Отказ агенту в панели гостевой сессии: её профиль общий с гостем. */
export const GUEST_PANEL = 'This is the browser of a guest session: the guest shares it with the human, so agents cannot use it.';
export const GUEST_UNKNOWN =
  'The host could not say whether this panel belongs to a guest session (it is unavailable or does not know the session), so agents cannot use it until the host answers.';

/** Размер страницы без временного размера снимка: `viewport`, иначе последний размер показанной области, иначе `DEFAULT_PAGE_SIZE` (Р7). */
export function pageSize(page: Pick<StoredPage, 'viewport' | 'size'>): { width: number; height: number } {
  if (page.viewport === undefined) return page.size ?? DEFAULT_PAGE_SIZE;
  const { width, height } = viewportSize(page.viewport);
  return { width, height };
}

export interface ServicePagesDeps {
  store: PageStore;
  host: Pick<PageHost, 'create'>;
  now?(): number;
  /** Сколько ждать загрузку адреса при оживлении; по умолчанию `AGENT_LIMITS.loadMs`. */
  loadMs?: number;
  /** Предел живых страниц; по умолчанию `SERVICE_LIVE_PAGES`. */
  livePages?: number;
  /** Профили панелей гостевых сессий; нет поля — все страницы в разделе обычного браузера. */
  profiles?: Pick<GuestPanelProfiles, 'session' | 'known'>;
  /** Страница просит окно (Р15, задача 1.7). */
  popup?(record: PageRecord, url: string): void;
  favicon?(record: PageRecord, dataUrl: string): void;
  /**
   * Изменилось что-то из `stateOf` страницы: гость появился, убран или упал, началась или кончилась загрузка, переход,
   * заголовок, ошибка загрузки, значок.
   */
  changed?(record: PageRecord): void;
  /** Агент работал в панели хозяина; зовётся не чаще раза за `AGENT_SEEN_MS` на панель (окну уходит свежий `agentAt`). */
  agentSeen?(workKey: string): void;
  /** `viewport` страницы ставится новому гостю до загрузки адреса. */
  emulation?: Pick<Emulation, 'set'>;
  /** Пара, ждавшая страницу (`holdForPage`), привязывается к новому гостю до загрузки адреса. */
  basicAuth?: Pick<BasicAuth, 'claimPage'>;
  /** Гость начал ждать человека (пароль, сертификат) — загрузку адреса дальше не ждём. */
  humanWait?: Pick<BasicAuth, 'isPending' | 'onPending'> | undefined;
}

/** Что о странице знает реестр: `ServicePageState` без ключей и ждущих запросов к человеку. */
export type ServiceGuestState = Omit<ServicePageState, 'workKey' | 'pageId' | 'authRequest' | 'certRequest'>;

export interface ServicePages extends PageRegistry {
  /**
   * Готовит гостя странице: без гостя — создаёт его и ждёт загрузку её адреса; живой гость с документом — без действий.
   * Гость без документа (остался от несостоявшегося перехода) заменяется гостем с адресом. Упавшая страница и страница
   * без адреса — отказ `tab_not_loaded`. Переход: `restart: 'address'` заменяет и упавшего гостя; `'blank'` даёт гостя
   * без адреса (его загрузит сам переход) и годного не трогает. Оживление с адресом переживает обрыв `signal`, а
   * создание гостя без адреса — нет: он нужен только этой операции.
   */
  ensureLive(record: PageRecord, signal: AbortSignal, restart?: PageRestart): Promise<void>;
  /** Панель гостевой сессии, закрытая для агентов. Сессия, про которую ещё не спрашивали, тоже закрыта. */
  guestDenial(workKey: string, owner: BrowserOwner): string | null;
  /** «Загружена заново»: истина один раз после оживления, затем ложь. */
  takeReloaded(record: PageRecord): boolean;
  /** Операция агента на странице: аренда `PAGE_LEASE_MS` считается от неё, время запоминается и у панели. */
  touch(record: PageRecord): void;
  /** Операция на странице кончилась: то же, что `touch`, и гость без документа (переход не начался или документа не дал) убирается. */
  finished(record: PageRecord): void;
  /** Время последней операции агента на панели (отметка у хозяина, Р10); не было — `null`. */
  agentAt(workKey: string, owner: BrowserOwner): number | null;
  /** Окно показывает страницу в панели (каналы — задача 2.1). */
  setShown(workKey: string, pageId: string, shown: boolean): void;
  setHumanBusy(workKey: string, pageId: string, busy: boolean): void;
  /** Страницу смотрит приглашённый участник: до вызова возвращённой функции она не выгружается. */
  hold(workKey: string, pageId: string): () => void;
  /** Уничтожает гостя; запись страницы в хранилище остаётся. */
  unload(workKey: string, pageId: string): void;
  /**
   * Выгрузка по сроку: гость страницы, открытой агентом, которую не показывают и к которой `PAGE_LEASE_MS` не обращались.
   * Упавший гость и гость с открытыми DevTools остаются.
   */
  sweep(): void;
  /** Убирает гостей страниц, которых больше нет в хранилище; с `keep` — ещё и гостей хозяев, для которых он отвечает `false` (записи остаются). */
  prune(keep?: (workKey: string, owner: BrowserOwner) => boolean): void;
  /** Запись страницы из хранилища — тот же объект, что получают операции агента; страницы нет — `null`. Гостя не создаёт. */
  record(workKey: string, pageId: string): PageRecord | null;
  /** Запись страницы с этим гостем; нет — `null`. */
  recordOf(webContentsId: number): PageRecord | null;
  /** Состояние страницы; только чтение: гостя не создаёт. Страницы нет в хранилище — `null`. */
  stateOf(workKey: string, pageId: string): ServiceGuestState | null;
  /** Границы представления живого гостя; гостя нет — `false`. */
  resize(record: PageRecord, size: { width: number; height: number }): boolean;
}

/** Идущее оживление страницы, общее для всех, кто его ждёт. */
interface Loading {
  /** Гостя выгрузили или он умер: ждать загрузку больше нечего. */
  stop: AbortController;
  done: Promise<void>;
}

interface Entry {
  record: PageRecord;
  guest: ServicePage | null;
  loading: Loading | null;
  reloaded: boolean;
  /** «Документа нет»: гость создан без адреса, и переход главного кадра ещё не начинался. */
  blank: boolean;
  /** Значок страницы гостя в `data:`; `null` — нет. */
  favicon: string | null;
  /** Ошибка последней загрузки главного кадра гостя; `null` — ошибки нет. */
  loadError: ServicePageState['loadError'];
  /** Последнее обращение: оживление, операция агента, показ или скрытие в окне. От него считается аренда. */
  usedAt: number;
}

/** Документа у гостя нет: он ещё ничего не показал или стоит на пустой странице. */
function onBlankAddress(contents: WebContents): boolean {
  const url = contents.getURL();
  return url === '' || url === 'about:blank';
}

/**
 * Грузит адрес и ждёт, пока страница перестанет грузиться, не дольше `ms`. Отказ `loadURL` — тоже ответ: гость на месте.
 * Но самого ответа мало: страница, прыгнувшая во время загрузки на ссылку приложения, получает ERR_ABORTED, пока её
 * ресурсы ещё идут (замер в Electron 44.4.5), — тогда ждём `did-stop-loading`. Страница, ждущая пароль или сертификат
 * (`human`), сама грузиться не кончит: ожидание кончается сразу, чтобы агент узнал об этом, а не ждал весь срок.
 */
function loadAddress(contents: WebContents, url: string, ms: number, stop: AbortSignal, human?: ServicePagesDeps['humanWait']): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (): void => {
      finished = true;
      clearTimeout(timer);
      unsubscribe?.();
      stop.removeEventListener('abort', finish);
      contents.removeListener('did-stop-loading', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref();
    stop.addEventListener('abort', finish, { once: true });
    const answered = (): void => {
      // Срок или отмена пришли раньше ответа: подписываться уже незачем.
      if (finished) return;
      if (contents.isDestroyed() || !contents.isLoading()) finish();
      else contents.once('did-stop-loading', finish);
    };
    const unsubscribe = human?.onPending(contents.id, finish);
    void (async () => contents.loadURL(url))().then(answered, answered);
    if (human?.isPending(contents.id) === true) finish();
  });
}

/** Общее обещание наперегонки с сигналом одного ждущего: оборванный уходит с причиной сигнала, оживление идёт дальше. */
function raceSignal(done: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void done.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createServicePages(deps: ServicePagesDeps): ServicePages {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const loadMs = deps.loadMs ?? AGENT_LIMITS.loadMs;
  const livePages = deps.livePages ?? SERVICE_LIVE_PAGES;
  /** Ключ — работа и страница. */
  const entries = new Map<string, Entry>();
  /** Сколько участников смотрят страницу: ключ — работа и страница. */
  const holds = new Map<string, number>();
  const held = ({ workKey, pageId }: PageRecord): boolean => holds.has(pageKey(workKey, pageId));
  /** Последняя операция агента на панели: ключ — работа и хозяин. */
  const agentTimes = new Map<string, number>();
  /** Когда окну в последний раз сообщили об операции агента в панели: ключ — работа и хозяин. */
  const agentSeenAt = new Map<string, number>();

  /** Забирает у страницы гостя и отменяет идущее оживление. Запись страницы остаётся. */
  function drop(entry: Entry): void {
    const { guest } = entry;
    entry.guest = null;
    entry.blank = false;
    entry.favicon = null;
    entry.loadError = null;
    entry.record.webContentsId = null;
    entry.loading?.stop.abort();
    entry.loading = null;
    guest?.destroy();
    if (guest !== null) deps.changed?.(entry.record);
  }

  /** Состояние страницы, которая есть в хранилище: объект записи один, пока она там. */
  function entryOf(workKey: string, owner: BrowserOwner, page: StoredPage): Entry {
    const key = pageKey(workKey, page.id);
    const known = entries.get(key);
    if (known !== undefined) {
      if (known.record.agentId === page.agentId) {
        // Адрес страницы без гостя знает только хранилище; у живой он приходит событиями перехода.
        if (known.guest === null) known.record.lastUrl = page.url;
        return known;
      }
      // Прежнюю страницу убрали, а её id заняла новая: гость прежней новой не принадлежит.
      drop(known);
    }
    const entry: Entry = {
      record: {
        agentId: page.agentId,
        webContentsId: null,
        workKey,
        owner,
        pageId: page.id,
        visible: false,
        lastUrl: page.url,
        lastTitle: '',
        humanBusy: false,
        // Условия «человек видел страницу» у страниц сервиса нет (Р5).
        seen: true,
      },
      guest: null,
      loading: null,
      reloaded: false,
      blank: false,
      favicon: null,
      loadError: null,
      usedAt: 0,
    };
    entries.set(key, entry);
    return entry;
  }

  function find(workKey: string, pageId: string): Entry | null {
    const stored = store.page(workKey, pageId);
    return stored === null ? null : entryOf(workKey, stored.owner, stored.page);
  }

  /** Состояние этой самой записи; запись убранной страницы своего состояния не имеет. */
  function stateOf(record: PageRecord): Entry | undefined {
    const entry = entries.get(pageKey(record.workKey, record.pageId));
    return entry?.record === record ? entry : undefined;
  }

  const isPaused = (workKey: string, owner: BrowserOwner): boolean => store.panels(workKey)[ownerKey(owner)]?.paused === true;
  /** Почему панель закрыта для агента как гостевая; `null` — не закрыта. */
  const guestDenial = (workKey: string, owner: BrowserOwner): string | null => {
    if (deps.profiles === undefined || owner.kind !== 'session') return null;
    const guest = deps.profiles.known(workKey, owner.sessionId);
    return guest === false ? null : guest === true ? GUEST_PANEL : GUEST_UNKNOWN;
  };

  const recordOf = (webContentsId: number): PageRecord | null =>
    [...entries.values()].find((entry) => entry.record.webContentsId === webContentsId)?.record ?? null;

  const recordsOf = (workKey: string): PageRecord[] =>
    Object.entries(store.panels(workKey)).flatMap(([key, panel]) => {
      const owner = ownerOfKey(key);
      return owner === null ? [] : panel.pages.map((page) => entryOf(workKey, owner, page).record);
    });

  function prune(keep?: (workKey: string, owner: BrowserOwner) => boolean): void {
    for (const [key, entry] of entries) {
      const { workKey, pageId, agentId, owner } = entry.record;
      if (store.page(workKey, pageId)?.page.agentId !== agentId) {
        drop(entry);
        entries.delete(key);
      } else if (keep?.(workKey, owner) === false) {
        drop(entry);
      }
    }
  }

  function sweep(): void {
    prune();
    for (const entry of entries.values()) {
      const { guest, loading, record } = entry;
      if (guest === null || loading !== null || record.visible || held(record) || now() - entry.usedAt < PAGE_LEASE_MS) continue;
      // Страницы, открытые человеком, по сроку не выгружаются — только по нужде в месте.
      if (store.page(record.workKey, record.pageId)?.page.openedBy !== 'agent') continue;
      const { contents } = guest;
      // Упавшую поднимает только переход, открытые DevTools — человек разглядывает страницу.
      if (contents.isDestroyed() || contents.isCrashed() || contents.isDevToolsOpened()) continue;
      drop(entry);
    }
  }

  /** Место под ещё одну живую страницу (Р6): предел занят — выгружается самая давняя без аренды; такой нет — отказ. */
  function makeRoom(): void {
    prune();
    const occupied = [...entries.values()].filter((entry) => entry.guest !== null || entry.loading !== null);
    if (occupied.length < livePages) return;
    const idle = occupied.filter((entry) => entry.loading === null && !entry.record.visible && !held(entry.record) && now() - entry.usedAt >= PAGE_LEASE_MS);
    const [oldest] = idle.sort((a, b) => a.usedAt - b.usedAt);
    if (oldest === undefined) throw new AgentOpError('tab_not_loaded', PAGES_BUSY);
    drop(oldest);
  }

  function watch(entry: Entry, guest: ServicePage): void {
    const { record } = entry;
    const { contents } = guest;
    const current = (): boolean => entry.guest === guest;
    const changed = (): void => {
      if (current()) deps.changed?.(record);
    };
    const navigated = (url: string): void => {
      if (!current()) return;
      record.lastUrl = url;
      // `false` для адреса, который хранилище не держит (about:blank), — не ошибка; user:pass@ оно срезает само.
      store.patch(record.workKey, record.pageId, { url });
      changed();
    };
    contents.once('destroyed', () => {
      if (current()) drop(entry);
    });
    contents.on('did-start-navigation', (details) => {
      if (current() && details.isMainFrame && !details.isSameDocument) entry.blank = false;
    });
    // `did-navigate` бывает только у главного кадра.
    contents.on('did-navigate', (_event, url) => {
      if (!current()) return;
      // Значок держится, пока сайт тот же: `page-favicon-updated` приходит, только когда список значков документа отличается
      // от прежнего (замер в Electron 44.4.5), и после перехода внутри сайта или перезагрузки его никто не вернул бы.
      const origin = originOf(url);
      if (origin === null || origin !== originOf(record.lastUrl)) entry.favicon = null;
      // Ошибка была у прежнего документа.
      entry.loadError = null;
      navigated(url);
    });
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) navigated(url);
    });
    contents.on('page-title-updated', (_event, title) => {
      if (!current()) return;
      record.lastTitle = title;
      changed();
    });
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!current() || !isMainFrame) return;
      // -3 — ERR_ABORTED: загрузку прервал следующий переход, это не ошибка страницы.
      if (code !== -3) entry.loadError = { code, description, url };
      changed();
    });
    // Эти события ничего, кроме вести, не несут: без получателя гостя на них не подписываем.
    if (deps.changed !== undefined) {
      contents.on('did-start-loading', changed);
      contents.on('did-stop-loading', changed);
      contents.on('render-process-gone', changed);
    }
  }

  /** Создаёт гостя и грузит адрес страницы (`blank` — не грузит). `stop` — оживление отменили (`drop`). */
  async function load(entry: Entry, page: StoredPage, blank: boolean, stop: AbortSignal): Promise<void> {
    const { record } = entry;
    const removed = (): boolean => store.page(record.workKey, record.pageId) === null;
    /** Пока шаг ждал, страницу убрали из хранилища, выгрузили или гость умер. */
    const lost = (): AgentOpError =>
      removed() ? noPage(record.agentId) : new AgentOpError('tab_not_loaded', `Page ${record.agentId} was unloaded while it was loading: retry in a moment.`);
    /** Гостя не вышло создать или подготовить. */
    const failed = (error: unknown): AgentOpError => {
      const reason = error instanceof Error ? error.message : String(error);
      return new AgentOpError('tab_not_loaded', `Page ${record.agentId} could not be loaded (${reason.slice(0, 200)}): retry in a moment.`);
    };
    const size = pageSize(page);

    /** Гость этого вызова — для значка: значок прежнего гостя в состояние страницы не идёт. */
    let own: ServicePage | null = null;
    let guest: ServicePage;
    let profile: Session | null = null;
    try {
      // Профиль — до гостя: страница гостевой сессии не должна существовать в разделе основного браузера даже пустой.
      if (deps.profiles !== undefined && record.owner.kind === 'session') profile = await deps.profiles.session(record.workKey, record.owner.sessionId);
      // Пока хост отвечал, страницу могли выгрузить или закрыть.
      if (stop.aborted || removed()) throw lost();
      guest = await deps.host.create({
        size,
        ...(profile === null ? {} : { guest: { session: profile, navigationAllowed: () => true } }),
        popup: (url) => deps.popup?.(record, url),
        favicon: (dataUrl) => {
          deps.favicon?.(record, dataUrl);
          if (own === null || entry.guest !== own) return;
          entry.favicon = dataUrl;
          deps.changed?.(record);
        },
      });
    } catch (error) {
      throw error instanceof AgentOpError ? error : failed(error);
    }
    if (stop.aborted || removed() || guest.contents.isDestroyed()) {
      guest.destroy();
      throw lost();
    }
    own = guest;
    entry.guest = guest;
    entry.blank = blank;
    record.webContentsId = guest.contents.id;
    watch(entry, guest);
    deps.changed?.(record);
    // Оба шага — до адреса: пара нужна уже первому запросу, а размер — первой вёрстке.
    // Во временном профиле basic-auth нет: пару из адреса отдавать некому.
    if (profile === null) deps.basicAuth?.claimPage(guest.contents.id, page.id);
    if (page.viewport !== undefined && deps.emulation !== undefined) {
      try {
        await deps.emulation.set(guest.contents.id, page.viewport, size);
      } catch (error) {
        if (entry.guest === guest) drop(entry);
        throw failed(error);
      }
      if (stop.aborted || removed() || guest.contents.isDestroyed()) {
        if (entry.guest === guest) drop(entry);
        throw lost();
      }
    }
    if (!blank) {
      await loadAddress(guest.contents, page.url, loadMs, stop, deps.humanWait);
      if (stop.aborted || removed()) {
        // У отменённого оживления гостя уже забрали, а на странице может идти следующее.
        if (entry.guest === guest) drop(entry);
        throw lost();
      }
    }
    // Гость без адреса — не «загружена заново»: страницу сейчас уведёт на новый адрес сам агент.
    entry.reloaded = !blank;
    entry.usedAt = now();
  }

  function revive(entry: Entry, page: StoredPage, blank: boolean): Loading {
    const stop = new AbortController();
    const loading: Loading = { stop, done: Promise.resolve() };
    // До первого await: страница уже занимает место, а следующий вызов ждёт это же оживление.
    entry.loading = loading;
    loading.done = load(entry, page, blank, stop.signal).finally(() => {
      if (entry.loading === loading) entry.loading = null;
    });
    // Все ждущие могли уйти по своим сигналам.
    loading.done.catch(() => undefined);
    return loading;
  }

  /**
   * Гость страницы, у которой оживление не идёт: `null` — годится нынешний, иначе начатое оживление нового.
   * Отказывает упавшей странице без перехода и странице без адреса, которой гость нужен с адресом.
   */
  function prepare(entry: Entry, page: StoredPage, restart: PageRestart | undefined): Loading | null {
    const contents = entry.guest?.contents;
    if (contents !== undefined && !contents.isDestroyed()) {
      if (contents.isCrashed()) {
        if (restart === undefined) throw new AgentOpError('tab_not_loaded', pageCrashed(page.agentId));
      } else if (!entry.blank || restart === 'blank') {
        return null;
      }
    }
    // Гостя нет, он упал, уничтожен (а `destroyed` ещё не пришло) или остался без документа.
    drop(entry);
    // Без гостя адрес страницы — тот, что в хранилище.
    entry.record.lastUrl = page.url;
    const blank = restart === 'blank';
    if (!blank && page.url === '') throw new AgentOpError('tab_not_loaded', pageEmpty(page.agentId));
    makeRoom();
    return revive(entry, page, blank);
  }

  async function ensureLive(record: PageRecord, signal: AbortSignal, restart?: PageRestart): Promise<void> {
    signal.throwIfAborted();
    const stored = store.page(record.workKey, record.pageId);
    if (stored === null || stored.page.agentId !== record.agentId) throw noPage(record.agentId);
    const entry = entryOf(record.workKey, stored.owner, stored.page);
    // Идущее оживление — раньше проверки гостя: гость появляется до того, как адрес загрузился.
    const other = entry.loading;
    if (other !== null) {
      await raceSignal(other.done, signal);
      // Чужое оживление кончилось: годится ли его гость этой операции, решается заново.
      return ensureLive(record, signal, restart);
    }
    const loading = prepare(entry, stored.page, restart);
    if (loading === null) return;
    if (restart !== 'blank') return raceSignal(loading.done, signal);
    const cancel = (): void => {
      if (entry.loading === loading) drop(entry);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await raceSignal(loading.done, signal);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  /**
   * Переход начался, но документа не дал (стал скачиванием): гость ничего не грузит и стоит на пустом адресе. Идущее
   * оживление не в счёт: оно переживает обрыв ждавшей его операции, а его гость мог ещё не получить адрес.
   */
  function leftWithoutDocument(entry: Entry): boolean {
    const contents = entry.guest?.contents;
    if (entry.loading !== null || contents === undefined || contents.isDestroyed() || contents.isLoading()) return false;
    return onBlankAddress(contents);
  }

  function touch(record: PageRecord): void {
    const at = now();
    const key = panelKey(record.workKey, record.owner);
    agentTimes.set(key, at);
    const told = agentSeenAt.get(key);
    if (told === undefined || at - told >= AGENT_SEEN_MS) {
      agentSeenAt.set(key, at);
      deps.agentSeen?.(record.workKey);
    }
    const entry = stateOf(record);
    if (entry !== undefined) entry.usedAt = at;
  }

  return {
    agentIdFor(workKey, tabId) {
      const stored = store.page(workKey, tabId);
      if (stored === null) throw new Error(`Unknown browser page: ${tabId}`);
      return stored.page.agentId;
    },
    // Записи окна к страницам сервиса не относятся.
    register: () => undefined,
    pageOf(request, agentId) {
      const record = recordsOf(workKeyOf(request.ref.projectPath, request.ref.workId)).find((candidate) => candidate.agentId === agentId);
      const found = accessiblePage(request, agentId, record, isPaused);
      const denial = guestDenial(found.workKey, found.owner);
      if (denial !== null) throw new AgentOpError('access_denied', denial);
      return found;
    },
    live(record) {
      const contents = stateOf(record)?.guest?.contents;
      return contents === undefined || contents.isDestroyed() ? null : contents;
    },
    documentless(record) {
      const contents = stateOf(record)?.guest?.contents;
      return contents !== undefined && !contents.isDestroyed() && onBlankAddress(contents);
    },
    fresh(record) {
      // Новая страница, занявшая тот же id, — не та, с которой работает держатель записи.
      return find(record.workKey, record.pageId)?.record === record ? record : undefined;
    },
    isPaused,
    pauseFor(webContentsId) {
      const record = recordOf(webContentsId);
      if (record === null || store.page(record.workKey, record.pageId) === null) return null;
      store.setPaused(record.workKey, record.owner, true);
      return record;
    },
    listed(request) {
      const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
      const open = recordsOf(workKey).filter((record) => entitled(request, record) && !isPaused(record.workKey, record.owner));
      const denials = open.map((record) => guestDenial(record.workKey, record.owner));
      const records = open.filter((_record, index) => denials[index] === null).sort(byAgentId);
      const note = [...new Set(denials.filter((denial) => denial !== null))].join(' ');
      // Список берётся из хранилища: пустой значит «страниц нет».
      return { records, known: true, ...(note === '' ? {} : { note }) };
    },

    guestDenial,

    ensureLive,
    takeReloaded(record) {
      const entry = stateOf(record);
      if (entry === undefined || !entry.reloaded) return false;
      entry.reloaded = false;
      return true;
    },
    touch,
    finished(record) {
      touch(record);
      const entry = stateOf(record);
      // Гость без адреса, так и не начавший переход, и гость, чей переход не дал документа: страница снова без гостя, а не
      // открыта на about:blank.
      if (entry !== undefined && (entry.blank || leftWithoutDocument(entry))) drop(entry);
    },
    agentAt: (workKey, owner) => agentTimes.get(panelKey(workKey, owner)) ?? null,
    setShown(workKey, pageId, shown) {
      const entry = find(workKey, pageId);
      if (entry === null) return;
      entry.record.visible = shown;
      entry.usedAt = now();
    },
    setHumanBusy(workKey, pageId, busy) {
      const entry = find(workKey, pageId);
      if (entry !== null) entry.record.humanBusy = busy;
    },
    hold(workKey, pageId) {
      const key = pageKey(workKey, pageId);
      holds.set(key, (holds.get(key) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (holds.get(key) ?? 1) - 1;
        if (left > 0) holds.set(key, left);
        else holds.delete(key);
        // Аренда считается от ухода участника, а не от давней операции.
        const entry = entries.get(key);
        if (entry !== undefined) entry.usedAt = now();
      };
    },
    unload(workKey, pageId) {
      const entry = entries.get(pageKey(workKey, pageId));
      if (entry !== undefined) drop(entry);
    },
    sweep,
    prune,
    record: (workKey, pageId) => find(workKey, pageId)?.record ?? null,
    recordOf,
    stateOf(workKey, pageId) {
      const stored = store.page(workKey, pageId);
      if (stored === null) return null;
      const known = entries.get(pageKey(workKey, pageId));
      // Только чтение: записей здесь не заводим. Запись прежней страницы с тем же id — не про эту.
      const entry = known?.record.agentId === stored.page.agentId ? known : undefined;
      const contents = entry?.guest?.contents;
      if (entry === undefined || contents === undefined || contents.isDestroyed()) {
        return {
          webContentsId: null,
          url: stored.page.url,
          title: entry?.record.lastTitle ?? '',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          crashed: false,
          loadError: null,
          favicon: null,
        };
      }
      return {
        webContentsId: entry.record.webContentsId,
        url: entry.record.lastUrl,
        title: entry.record.lastTitle,
        loading: contents.isLoading(),
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
        crashed: contents.isCrashed(),
        loadError: entry.loadError,
        favicon: entry.favicon,
      };
    },
    resize(record, size) {
      const guest = stateOf(record)?.guest;
      if (guest == null || guest.contents.isDestroyed()) return false;
      guest.resize(size);
      return true;
    },
  };
}
