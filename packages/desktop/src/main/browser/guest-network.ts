import type { Session, WebContents } from 'electron';
import {
  guestBrowserAllowsUrl, guestBrowserPolicySchema, parseGuestSiteAddress,
  type GuestBrowserPolicy,
} from '@parley/protocol';
import { startOwnProxy, type GuestProxyAccess } from '@parley/host/own-proxy';
import { hasGuestPeer } from './guard.js';

/** Сколько ждём ухода воркеров после `about:blank`. */
const WORKERS_GONE_MS = 2000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Проверка одного URL по политике: записи разрешают http(s) и парный ws(s) на том же порту. */
export function guestUrlAllowed(url: string, policy: GuestBrowserPolicy): boolean {
  try {
    return guestBrowserAllowsUrl(policy, url);
  } catch {
    return false;
  }
}

/** Адреса, открытые клетке: записи приглашения и источники, открытые владельцем (их может быть больше, чем в приглашении). */
export interface GuestCageRules {
  allowedOrigins: readonly string[];
  allowPublicSites?: boolean | undefined;
}

function accessFor(rules: GuestCageRules): GuestProxyAccess {
  const names = new Map<string, Set<number>>();
  const literals = new Map<string, Set<number>>();
  for (const entry of rules.allowedOrigins) {
    const site = parseGuestSiteAddress(entry);
    if (site === null) throw new Error('Guest network requires exact site addresses');
    // Канонический ключ литерала для прокси: без скобок WHATWG-URL (`[::1]` → `::1`).
    const host = site.host.startsWith('[') && site.host.endsWith(']') ? site.host.slice(1, -1) : site.host;
    const table = host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host) ? literals : names;
    const ports = table.get(host) ?? new Set<number>();
    ports.add(site.port);
    table.set(host, ports);
  }
  return { names, literals, anyPublic: rules.allowPublicSites === true };
}

/** Правила прокси из политики: точные имена и IP-литералы с портами и опциональный публичный режим. */
export function guestProxyAccess(policy: GuestBrowserPolicy): GuestProxyAccess {
  return accessFor(guestBrowserPolicySchema.parse(policy));
}

/** Все адреса `old` есть в `next`: расширение не рвёт уже открытые соединения. */
const covers = (next: GuestCageRules, old: GuestCageRules): boolean =>
  old.allowedOrigins.every((origin) => next.allowedOrigins.includes(origin)) && (old.allowPublicSites !== true || next.allowPublicSites === true);

export interface GuestCage {
  /**
   * Ставит или меняет клетку; `null` снимает её, и сессия снова ходит напрямую. Отказ установки оставляет сессию
   * закрытой — вызывающий сам решает, снимать ли клетку. Вызовы исполняются по порядку.
   *
   * Прямые соединения, открытые до клетки, `closeAllConnections` не рвёт. При появлении клетки страница, открывавшая
   * WebSocket на адрес вне правил, перезагружается. WebSocket shared и service worker `webRequest` не видит, а TCP у
   * WebRTC не виден никому: при таком воркере или созданном `RTCPeerConnection` все страницы профиля уходят на
   * `about:blank`, service workers очищаются и останавливаются — только это закрывает их соединения, — и возвращаются
   * назад.
   */
  apply(rules: GuestCageRules | null): Promise<void>;
  /** Конец сессии: соединения закрыты, запросы запрещены навсегда. */
  seal(): Promise<void>;
}

/** Caller owns permissions and WebRTC per WebContents. `pages` — живые страницы сессии. */
export function createGuestCage(
  session: Session,
  startProxy: typeof startOwnProxy = startOwnProxy,
  pages: () => WebContents[] = () => [],
): GuestCage {
  if (session.isPersistent()) throw new Error('Guest network cannot use a persistent session');
  /** Что разрешено сейчас: `open` — клетки нет, `null` — запрещено всё. Фильтры стоят всегда и при `open` пропускают. */
  let rules: GuestCageRules | 'open' | null = 'open';
  /** Адреса WebSocket, открытые текущим документом каждой страницы. */
  const sockets = new Map<WebContents, Set<string>>();
  let proxies: Array<Awaited<ReturnType<typeof startOwnProxy>>> = [];
  let tail: Promise<void> = Promise.resolve();
  let sealing: Promise<void> | undefined;
  const serial = (work: () => Promise<void>): Promise<void> => {
    const run = tail.then(work);
    tail = run.catch(() => {});
    return run;
  };
  const blocked = (url: string): boolean => {
    if (rules === 'open') return false;
    try {
      return rules === null || !guestBrowserAllowsUrl(rules, url);
    } catch {
      return true;
    }
  };
  function remember(contents: WebContents, url: string): void {
    let urls = sockets.get(contents);
    if (urls === undefined) {
      sockets.set(contents, urls = new Set());
      contents.once('did-navigate', () => sockets.delete(contents));
    }
    urls.add(url);
  }
  async function cutDirect(): Promise<void> {
    const open = pages().filter((contents) => !contents.isDestroyed());
    const workers = (): boolean =>
      Object.keys(session.serviceWorkers.getAllRunning()).length > 0 || open.some((contents) => contents.getAllSharedWorkers().length > 0);
    if (!workers() && !open.some(hasGuestPeer)) {
      for (const [contents, urls] of sockets) {
        if (contents.isDestroyed()) sockets.delete(contents);
        else if ([...urls].some(blocked)) contents.reload();
      }
      return;
    }
    const shown = open.filter((contents) => contents.getURL() !== '' && contents.getURL() !== 'about:blank');
    await Promise.all(shown.map((contents) => contents.loadURL('about:blank').catch(() => {})));
    try {
      await session.clearStorageData({ storages: ['serviceworkers'] });
      // Очистка не останавливает запущенный service worker; это делает только команда отладчика (он есть у каждой гостевой страницы).
      if (open[0] !== undefined) {
        await open[0].debugger.sendCommand('ServiceWorker.enable');
        await open[0].debugger.sendCommand('ServiceWorker.stopAllWorkers');
        await open[0].debugger.sendCommand('ServiceWorker.disable');
      }
      for (let waited = 0; waited < WORKERS_GONE_MS && workers(); waited += 100) await sleep(100);
    } finally {
      // Назад, а не заново по адресу: история вкладки владельца не растёт. И при отказе вкладка не остаётся на about:blank.
      for (const contents of shown) if (!contents.isDestroyed()) contents.navigationHistory.goBack();
    }
  }

  function guard(): void {
    session.webRequest.onBeforeRequest((details, callback) => {
      const cancel = blocked(details.url);
      if (!cancel && details.resourceType === 'webSocket' && details.webContents !== undefined) remember(details.webContents, details.url);
      callback({ cancel });
    });
    session.webRequest.onBeforeSendHeaders((details, callback) => {
      if (rules === 'open') return callback({});
      if (blocked(details.url)) return callback({ cancel: true });
      const requestHeaders = { ...details.requestHeaders };
      for (const name of Object.keys(requestHeaders)) {
        const lower = name.toLowerCase();
        if (lower === 'proxy-authorization' ||
          (lower === 'authorization' && /^(?:NTLM|Negotiate)\b/i.test(requestHeaders[name]!))) {
          delete requestHeaders[name];
        }
      }
      callback({ requestHeaders });
    });
    session.webRequest.onHeadersReceived((details, callback) => {
      if (rules === 'open') return callback({});
      if (blocked(details.url)) return callback({ cancel: true });
      const responseHeaders = { ...details.responseHeaders };
      for (const name of Object.keys(responseHeaders)) {
        const lower = name.toLowerCase();
        // Do not negotiate another transport or use the Mac's integrated credentials.
        if (lower === 'alt-svc' || lower === 'proxy-authenticate' || lower === 'x-dns-prefetch-control') {
          delete responseHeaders[name];
        }
        if (lower === 'www-authenticate') {
          const challenges = responseHeaders[name]!.filter(value => !/(?:^|,)\s*(?:NTLM|Negotiate)\b/i.test(value));
          if (challenges.length === 0) delete responseHeaders[name];
          else responseHeaders[name] = challenges;
        }
      }
      responseHeaders['X-DNS-Prefetch-Control'] = ['off'];
      callback({ responseHeaders });
    });
  }

  /** Туннели прокси и соединения сессии рвутся: это «закрыть соединения гостя» при отзыве. */
  async function cut(old: typeof proxies): Promise<void> {
    await Promise.all([session.closeAllConnections(), ...old.map((proxy) => proxy.close())]);
  }

  async function set(next: GuestCageRules): Promise<void> {
    // Парсим первым делом: недопустимые правила не должны оставлять полуоткрытую клетку.
    const access = accessFor(next);
    const old = proxies;
    const caged = rules === 'open' || rules === null ? null : rules;
    const widening = caged !== null && covers(next, caged);
    if (widening && covers(caged, next)) return;
    const appearing = rules === 'open';
    // Сужение действует в фильтрах сразу; пока клетка только ставится, запрещено всё.
    if (!widening) rules = caged === null ? null : next;
    let proxy: (typeof proxies)[number] | undefined;
    try {
      if (old.length === 0) {
        session.allowNTLMCredentialsForDomains('');
        await session.clearAuthCache();
      }
      proxy = await startProxy({ domains: [], guest: access });
      await session.setProxy({
        mode: 'fixed_servers',
        // A single proxy covers every scheme (including WS and WSS), with no DIRECT fallback.
        proxyRules: `http://127.0.0.1:${proxy.port}`,
        proxyBypassRules: '<-loopback>',
      });
      // При расширении прежние прокси живут дальше: их правила строже, а соединения владельца не рвутся.
      proxies = widening ? [...old, proxy] : [proxy];
      if (!widening) await cut(old);
      rules = next;
      if (appearing) await cutDirect();
    } catch (error) {
      rules = null;
      const all = [...old, ...(proxy === undefined ? [] : [proxy])];
      proxies = [];
      try {
        await cut(all);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Guest network installation and cleanup failed');
      }
      throw error;
    }
  }

  async function lift(): Promise<void> {
    if (rules === 'open') return;
    rules = null;
    const old = proxies;
    proxies = [];
    await cut(old);
    await session.setProxy({ mode: 'system' });
    // Соединения, открытые, пока прокси менялся, шли бы в закрытый порт.
    await session.closeAllConnections();
    rules = 'open';
  }

  guard();
  return {
    apply(next) {
      if (sealing !== undefined) return Promise.reject(new Error('The guest network is closed.'));
      // Копия: вызывающий не меняет правила, пока они ждут очереди.
      const snapshot = next === null ? null : { ...next, allowedOrigins: [...next.allowedOrigins] };
      return serial(() => (snapshot === null ? lift() : set(snapshot)));
    },
    seal() {
      rules = null;
      sealing ??= serial(async () => {
        rules = null;
        const old = proxies;
        proxies = [];
        await cut(old);
      });
      return sealing;
    },
  };
}

/** Клетка на всю жизнь новой временной сессии: ставится до первой страницы, снимается только вместе с сессией. */
export async function installGuestNetwork(
  session: Session,
  policy: GuestBrowserPolicy,
  startProxy: typeof startOwnProxy = startOwnProxy,
): Promise<() => Promise<void>> {
  const cage = createGuestCage(session, startProxy);
  await cage.apply(guestBrowserPolicySchema.parse(policy));
  return () => cage.seal();
}
