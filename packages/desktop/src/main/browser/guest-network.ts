import type { Session } from 'electron';
import {
  guestBrowserAllowsUrl, guestBrowserPolicySchema, parseGuestSiteAddress,
  type GuestBrowserPolicy,
} from '@parley/protocol';
import { startOwnProxy, type GuestProxyAccess } from '@parley/host';

/** Проверка одного URL по политике: записи разрешают http(s) и парный ws(s) на том же порту. */
export function guestUrlAllowed(url: string, policy: GuestBrowserPolicy): boolean {
  try {
    return guestBrowserAllowsUrl(policy, url);
  } catch {
    return false;
  }
}

/** Правила прокси из политики: точные имена и IP-литералы с портами и опциональный публичный режим. */
export function guestProxyAccess(policy: GuestBrowserPolicy): GuestProxyAccess {
  const parsed = guestBrowserPolicySchema.parse(policy);
  const names = new Map<string, Set<number>>();
  const literals = new Map<string, Set<number>>();
  for (const entry of parsed.allowedOrigins) {
    const site = parseGuestSiteAddress(entry);
    if (site === null) throw new Error('Guest network requires exact site addresses');
    // Канонический ключ литерала для прокси: без скобок WHATWG-URL (`[::1]` → `::1`).
    const host = site.host.startsWith('[') && site.host.endsWith(']') ? site.host.slice(1, -1) : site.host;
    const table = host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host) ? literals : names;
    const ports = table.get(host) ?? new Set<number>();
    ports.add(site.port);
    table.set(host, ports);
  }
  return { names, literals, anyPublic: parsed.allowPublicSites === true };
}

/** Install on a fresh in-memory session before creating pages. The caller owns permissions and WebRTC per WebContents. */
export async function installGuestNetwork(
  session: Session,
  policy: GuestBrowserPolicy,
  startProxy: typeof startOwnProxy = startOwnProxy,
): Promise<() => Promise<void>> {
  if (session.isPersistent()) throw new Error('Guest network cannot use a persistent session');
  // Снапшот: последующая правка политики вызывающим не расширяет права уже открытой сессии.
  const snapshot: GuestBrowserPolicy = { ...policy, allowedOrigins: [...policy.allowedOrigins] };
  // Парсим здесь: недопустимая политика не должна оставлять полуоткрытую сетевую клетку.
  const access = guestProxyAccess(snapshot);

  let ready = false;
  const blocked = (url: string) => !ready || !guestUrlAllowed(url, snapshot);
  // Keep the deny-all guards after disposal: removing them could reopen the session.
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: blocked(details.url) });
  });
  session.webRequest.onBeforeSendHeaders((details, callback) => {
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

  let proxy: Awaited<ReturnType<typeof startOwnProxy>> | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    ready = false;
    closing ??= Promise.all([session.closeAllConnections(), proxy?.close()]).then(() => {});
    return closing;
  };
  try {
    session.allowNTLMCredentialsForDomains('');
    await session.clearAuthCache();
    proxy = await startProxy({ domains: [], guest: access });
    await session.setProxy({
      mode: 'fixed_servers',
      // A single proxy covers every scheme (including WS and WSS), with no DIRECT fallback.
      proxyRules: `http://127.0.0.1:${proxy.port}`,
      proxyBypassRules: '<-loopback>',
    });
    await session.closeAllConnections();
    ready = true;
    return close;
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Guest network installation and cleanup failed');
    }
    throw error;
  }
}
