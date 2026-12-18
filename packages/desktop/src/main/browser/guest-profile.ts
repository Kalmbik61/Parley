/** Временные страницы приглашённого участника. Никаких общих хранилищ, лент или IPC владельца. */
import { randomUUID } from 'node:crypto';
import { session, type WebContents } from 'electron';
import { AGENT_LIMITS, type GuestBrowserPolicy } from '@parley/protocol';
import { guestUrlAllowed, installGuestNetwork } from './guest-network.js';
import { createInspector, type Inspector } from './inspector.js';
import { createPageHost, electronShell, type PageHostDeps, type ServicePage } from './page-host.js';

export interface GuestPageState {
  id: string;
  url: string;
  title: string;
  error: string | null;
}

export interface GuestPage extends ServicePage {
  readonly id: string;
  state(): GuestPageState;
  navigate(url: string): Promise<void>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(): Promise<void>;
}

export interface GuestProfile {
  /** Только main. Не выдавать гостю произвольный CDP; не подключать forwardBatches. */
  readonly inspector: Omit<Inspector, 'attach' | 'sendAgentScript'>;
  list(): GuestPageState[];
  page(id: string): GuestPage | null;
  open(url?: string, size?: { width: number; height: number }): Promise<GuestPage>;
  close(id: string): void;
  dispose(): Promise<void>;
}

const DEFAULT_SIZE = { width: 1280, height: 800 };
const BLOCKED = 'The guest destination is not allowed.';
const LOAD_FAILED = 'The guest page could not be loaded.';
// Оставляем внешнему сроку 10 с время вернуть состояние страницы с ошибкой.
const NAVIGATION_MS = AGENT_LIMITS.openMs - 2_000;

export async function createGuestProfile(
  browser: GuestBrowserPolicy,
  deps: {
    shell?: PageHostDeps['shell'];
    createMs?: number;
    signal?: AbortSignal;
    /** Main получает страницу до первой навигации. */
    pageCreated?(page: GuestPage): void;
    /** Если задан, main проверяет допуск и сам открывает popup. */
    popup?(url: string): void;
  } = {},
): Promise<GuestProfile> {
  deps.signal?.throwIfAborted();
  const initialReadyBy = Date.now() + NAVIGATION_MS;
  let initializing = true;
  // Копия: последующая правка списка вызывающим не расширяет права уже выданного профиля.
  const policy: GuestBrowserPolicy = { ...browser, allowedOrigins: [...browser.allowedOrigins] };
  const urlAllowed = (url: string): boolean => guestUrlAllowed(url, policy);
  const startUrl = browser.startUrl;
  if (startUrl === undefined) throw new Error('The guest browser has no start address.');
  if (!urlAllowed(startUrl)) throw new Error(BLOCKED);
  const ses = session.fromPartition(`guest-session:${randomUUID()}`, { cache: false });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  const download = (event: { preventDefault(): void }, item: { cancel(): void }): void => {
    event.preventDefault();
    item.cancel();
  };
  const fileAccess = (_event: unknown, _details: unknown, callback: (action: 'allow' | 'deny' | 'tryAgain') => void): void => callback('deny');
  ses.on('will-download', download);
  ses.on('file-system-access-restricted', fileAccess);

  let removeNetwork: (() => Promise<void>) | undefined;
  let closed = false;
  let disposing: Promise<void> | null = null;
  const pages = new Map<string, GuestPage>();
  // Включает создаваемые страницы: отзыв не ждёт завершения about:blank или команд CDP.
  const contentsById = new Map<number, WebContents>();
  const inspector = createInspector({ fromId: (id) => host.isServicePage(id) ? contentsById.get(id) ?? null : null, capture: false });
  const localInspector: Omit<Inspector, 'attach' | 'sendAgentScript'> & Partial<Pick<Inspector, 'attach' | 'sendAgentScript'>> = { ...inspector };
  delete localInspector.attach;
  delete localInspector.sendAgentScript;
  const requireOpen = (): void => { if (closed) throw new Error('The guest profile is closed.'); };

  const host = createPageHost({
    shell: (preferences, size) => {
      requireOpen();
      const shell = (deps.shell ?? electronShell)(preferences, size);
      const c = shell.contents;
      const contentsId = c.id;
      contentsById.set(contentsId, c);
      c.once('destroyed', () => contentsById.delete(contentsId));
      // WebRTC не обходит HTTPS/WSS-прокси прямым UDP или доступом к локальным устройствам.
      try { c.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); }
      catch (error) { c.close(); shell.destroy(); throw error; }
      return shell;
    },
    inspector,
    guest: { session: ses, navigationAllowed: (url) => url === 'about:blank' || urlAllowed(url) },
    // Значок не нужен зеркалу; отдельного fetch вне сетевой политики нет.
    fetchFavicon: async () => null,
    ...(deps.createMs === undefined ? {} : { createMs: deps.createMs }),
  });

  const profile: GuestProfile = {
    inspector: localInspector,
    list: () => [...pages.values()].filter((page) => profile.page(page.id) !== null).map((page) => page.state()),
    page: (id) => {
      const page = pages.get(id);
      return page !== undefined && !page.contents.isDestroyed() && host.isServicePage(page.contents.id) ? page : null;
    },
    close: (id) => pages.get(id)?.destroy(),
    async open(url = startUrl, size = DEFAULT_SIZE) {
      requireOpen();
      if (!urlAllowed(url)) throw new Error(BLOCKED);
      if (![size.width, size.height].every((n) => Number.isInteger(n) && n >= 1 && n <= 8192)) throw new Error('Invalid guest page size.');
      let readyBy: number | undefined = initializing ? initialReadyBy : Date.now() + NAVIGATION_MS;
      let error: string | null = null;
      const native = await host.create({
        size,
        popup: (address) => {
          if (closed) return;
          if (deps.popup) { deps.popup(address); return; }
          void profile.open(address, size).catch(() => { error = 'The guest popup could not be opened.'; });
        },
        favicon: () => {},
      });
      if (closed) { native.destroy(); requireOpen(); }
      const c = native.contents;
      const id = randomUUID();
      let navigation = 0;
      const live = (): void => {
        requireOpen();
        if (profile.page(id) === null || c.isDestroyed()) throw new Error('The guest page is closed.');
      };
      const check = (address: string): void => {
        live();
        if (!urlAllowed(address)) { error = BLOCKED; throw new Error(BLOCKED); }
      };
      const history = async (offset: number): Promise<void> => {
        live();
        const index = c.navigationHistory.getActiveIndex() + offset;
        if (index < 0 || index >= c.navigationHistory.length()) return;
        const entry = c.navigationHistory.getEntryAtIndex(index);
        if (entry === undefined) return;
        check(entry.url);
        navigation += 1;
        error = null;
        c.navigationHistory.goToIndex(index);
      };
      const page: GuestPage = {
        id, contents: c,
        state: () => ({ id, url: c.isDestroyed() ? '' : c.getURL(), title: c.isDestroyed() ? '' : c.getTitle().slice(0, 1024), error }),
        resize: (nextSize) => {
          live();
          if (![nextSize.width, nextSize.height].every((n) => Number.isInteger(n) && n >= 1 && n <= 8192)) throw new Error('Invalid guest page size.');
          native.resize(nextSize);
        },
        destroy: () => { pages.delete(id); native.destroy(); },
        async navigate(address) {
          check(address);
          const attempt = ++navigation;
          error = null;
          let timer: NodeJS.Timeout | undefined;
          let onClosed: () => void = () => {};
          let onReady: () => void = () => {};
          const ended = new Promise<void>((resolve) => {
            onClosed = resolve;
            c.once('destroyed', onClosed);
            onReady = () => { if (attempt === navigation) resolve(); };
            c.on('dom-ready', onReady);
            c.on('did-stop-loading', onReady);
            timer = setTimeout(() => {
              if (pages.has(id) && attempt === navigation) {
                error = 'The guest page load timed out.';
                c.stop();
              }
              resolve();
            }, Math.max(1, Math.min(NAVIGATION_MS, (readyBy ?? Infinity) - Date.now())));
            timer.unref();
          });
          try { await Promise.race([c.loadURL(address), ended]); }
          catch (failure) {
            const aborted = failure instanceof Error && 'code' in failure && failure.code === 'ERR_ABORTED';
            if (!aborted && pages.has(id) && attempt === navigation) error ??= LOAD_FAILED;
          } finally {
            clearTimeout(timer);
            c.removeListener('destroyed', onClosed);
            c.removeListener('dom-ready', onReady);
            c.removeListener('did-stop-loading', onReady);
          }
        },
        back: () => history(-1), forward: () => history(1),
        async reload() { live(); check(c.getURL()); navigation += 1; error = null; c.reload(); },
      };
      pages.set(id, page);
      c.once('destroyed', () => pages.delete(id));
      c.on('did-start-loading', () => { error = null; });
      c.on('did-fail-load', (_event, code, _description, _url, main) => {
        if (main && code !== -3) error = LOAD_FAILED;
      });
      c.on('render-process-gone', () => { error = 'The guest page process stopped.'; });
      const rejected = (details: { url: string; isMainFrame: boolean }): void => {
        if (details.isMainFrame && !urlAllowed(details.url)) error = BLOCKED;
      };
      c.on('will-navigate', rejected);
      c.on('will-redirect', rejected);
      try { deps.pageCreated?.(page); }
      catch (error) { page.destroy(); throw error; }
      await page.navigate(url);
      readyBy = undefined;
      live();
      return page;
    },
    dispose() {
      if (disposing !== null) return disposing;
      closed = true;
      deps.signal?.removeEventListener('abort', abort);
      const errors: unknown[] = [];
      // Закрываем и готовые, и создаваемые страницы до снятия сетевой клетки.
      for (const page of [...pages.values()]) {
        try { page.destroy(); } catch (error) { errors.push(error); }
      }
      for (const c of [...contentsById.values()]) {
        try { if (!c.isDestroyed()) c.close(); } catch (error) { errors.push(error); }
      }
      pages.clear();
      disposing = (async () => {
        // N16 оставляет deny-all после close: в том числе для ещё завершающихся service workers.
        for (const clean of [() => removeNetwork?.(), () => ses.clearStorageData(), () => ses.clearAuthCache(), () => ses.closeAllConnections(), () => ses.clearCache()]) {
          try { await clean(); } catch (error) { errors.push(error); }
        }
        ses.removeListener('will-download', download);
        ses.removeListener('file-system-access-restricted', fileAccess);
        if (errors.length > 0) throw new AggregateError(errors, 'The guest profile could not be fully cleared.');
      })();
      return disposing;
    },
  };
  const abort = (): void => { void profile.dispose().catch(() => {}); };
  deps.signal?.addEventListener('abort', abort, { once: true });
  if (deps.signal?.aborted) abort();
  try {
    requireOpen();
    removeNetwork = await installGuestNetwork(ses, policy);
    if (closed) { await removeNetwork(); requireOpen(); }
    await profile.open();
    initializing = false;
    requireOpen();
    return profile;
  } catch (error) {
    try { await profile.dispose(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'The guest profile could not be created or cleared.'); }
    throw error;
  }
}
