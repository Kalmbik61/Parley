import { isIP } from 'node:net';
import type { Session } from 'electron';
import { startOwnProxy } from '@parley/host';

function networkUrl(raw: string): URL | null {
  for (const character of raw) {
    if (character.charCodeAt(0) <= 0x20 || character === '\\') return null;
  }
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'https:' && url.protocol !== 'wss:') || url.port !== '' ||
      url.username !== '' || url.password !== '') return null;
    const host = url.hostname;
    if (host.length > 253 || isIP(host) !== 0 || host.startsWith('[') ||
      host === 'localhost' || host.endsWith('.localhost') ||
      !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return url;
  } catch {
    return null;
  }
}

function originPolicy(allowedOrigins: readonly string[]): Set<string> {
  return new Set(allowedOrigins.map(raw => {
    const url = networkUrl(raw);
    if (url === null || url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      throw new Error('Guest network requires exact HTTPS origins on port 443');
    }
    return url.origin;
  }));
}

function urlAllowed(raw: string, origins: ReadonlySet<string>): boolean {
  const url = networkUrl(raw);
  return url !== null && origins.has(`https://${url.host}`);
}

/** HTTPS origins also permit WSS to the same host on 443; DNS is checked by the proxy at connection time. */
export function guestUrlAllowed(url: string, allowedOrigins: readonly string[]): boolean {
  try {
    return urlAllowed(url, originPolicy(allowedOrigins));
  } catch {
    return false;
  }
}

/** Install on a fresh in-memory session before creating pages. The caller owns permissions and WebRTC per WebContents. */
export async function installGuestNetwork(
  session: Session,
  allowedOrigins: readonly string[],
  startProxy: typeof startOwnProxy = startOwnProxy,
): Promise<() => Promise<void>> {
  if (session.isPersistent()) throw new Error('Guest network cannot use a persistent session');

  let ready = false;
  let origins = new Set<string>();
  const blocked = (url: string) => !ready || !urlAllowed(url, origins);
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
    origins.clear();
    closing ??= Promise.all([session.closeAllConnections(), proxy?.close()]).then(() => {});
    return closing;
  };
  try {
    origins = originPolicy(allowedOrigins);
    session.allowNTLMCredentialsForDomains('');
    await session.clearAuthCache();
    proxy = await startProxy({ domains: [...origins].map(origin => new URL(origin).hostname) });
    await session.setProxy({
      mode: 'fixed_servers',
      // A single proxy covers every scheme (including WSS), with no DIRECT fallback.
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
