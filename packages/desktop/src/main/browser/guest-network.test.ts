import type { Session } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { guestUrlAllowed, installGuestNetwork } from './guest-network.js';

// Use the real proxy source until the coordinator rebuilds the Host export.
vi.mock('@parley/host', () => import('../../../../host/src/own-sandbox/proxy.js'));

const ORIGINS = ['https://site.example', 'https://login.example'];

type RequestHandler = (details: { url: string; resourceType: string },
  callback: (response: Electron.CallbackResponse) => void) => void;
type RequestHeadersHandler = (details: { url: string; requestHeaders: Record<string, string> },
  callback: (response: Electron.BeforeSendResponse) => void) => void;
type ResponseHeadersHandler = (details: { url: string; responseHeaders: Record<string, string[]> },
  callback: (response: Electron.HeadersReceivedResponse) => void) => void;

function harness() {
  let beforeRequest: RequestHandler;
  let beforeHeaders: RequestHeadersHandler;
  let receivedHeaders: ResponseHeadersHandler;
  const events: string[] = [];
  const proxy = { port: 19123, refusals: () => [], close: vi.fn(async () => { events.push('proxy-close'); }) };
  const startProxy = vi.fn<NonNullable<Parameters<typeof installGuestNetwork>[2]>>(async () => proxy);
  const session = {
    isPersistent: () => false,
    setProxy: vi.fn<Session['setProxy']>(async () => { events.push('set-proxy'); }),
    closeAllConnections: vi.fn(async () => { events.push('connections-close'); }),
    allowNTLMCredentialsForDomains: vi.fn(),
    clearAuthCache: vi.fn(async () => {}),
    webRequest: {
      onBeforeRequest: (handler: RequestHandler) => { beforeRequest = handler; },
      onBeforeSendHeaders: (handler: RequestHeadersHandler) => { beforeHeaders = handler; },
      onHeadersReceived: (handler: ResponseHeadersHandler) => { receivedHeaders = handler; },
    },
  };
  const request = (url: string, resourceType = 'mainFrame') => {
    const reply = vi.fn();
    beforeRequest({ url, resourceType }, reply);
    return reply.mock.calls[0]?.[0];
  };
  const headers = (requestHeaders: Record<string, string>) => {
    const reply = vi.fn();
    beforeHeaders({ url: ORIGINS[0]!, requestHeaders }, reply);
    return reply.mock.calls[0]?.[0];
  };
  const response = (responseHeaders: Record<string, string[]>) => {
    const reply = vi.fn();
    receivedHeaders({ url: ORIGINS[0]!, responseHeaders }, reply);
    return reply.mock.calls[0]?.[0];
  };
  return { session, startProxy, proxy, events, request, headers, response,
    install: (origins = ORIGINS) => installGuestNetwork(session as unknown as Session, origins, startProxy) };
}

describe('guestUrlAllowed', () => {
  it('rejects every raw control character, space and backslash while preserving escaped paths', () => {
    for (const code of [...Array.from({ length: 33 }, (_, index) => index), 92]) {
      expect(guestUrlAllowed(`https://site.example/path${String.fromCharCode(code)}`, ORIGINS), `code ${code}`)
        .toBe(false);
    }
    expect(guestUrlAllowed('https://site.example/path%20with%20spaces', ORIGINS)).toBe(true);
  });

  it.each(['https://site.example/path?q=1#x', 'https://SITE.example:443/', 'wss://site.example/socket',
    'https://login.example/sso'])('allows the exact HTTPS origin and its WSS transport: %s', (url) => {
    expect(guestUrlAllowed(url, ORIGINS)).toBe(true);
  });

  it.each(['http://site.example/', 'ws://site.example/', 'https://site.example:444/',
    'https://sub.site.example/', 'https://site.example.evil/', 'https://site.example./',
    'https://site.example@evil.example/', 'https://user:password@site.example/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://localhost/',
    'file:///etc/passwd', 'data:text/html,hello', 'blob:https://site.example/id',
    'ftp://site.example/', 'about:blank', 'invalid', 'https://site.example\\@evil.example/',
    'https://si\nte.example/'])('rejects a different destination or protocol: %s', (url) => {
    expect(guestUrlAllowed(url, ORIGINS)).toBe(false);
  });

  it.each(['http://site.example', 'https://site.example:444', 'https://*.example',
    'https://127.0.0.1', 'https://0x7f000001', 'https://[::1]', 'https://localhost',
    'https://x.localhost', 'https://user@site.example', 'https://site.example/path',
    'https://site.example?x=1', 'https://site.example#x', 'garbage'])('fails closed for an invalid origin: %s', (origin) => {
    expect(guestUrlAllowed('https://site.example/', [ORIGINS[0]!, origin])).toBe(false);
  });
});

describe('installGuestNetwork', () => {
  it('uses only the allowlist, a fixed proxy for every scheme, and removes implicit loopback bypass', async () => {
    const h = harness();
    const close = await h.install();
    expect(h.startProxy).toHaveBeenCalledWith({ domains: ['site.example', 'login.example'] });
    expect(h.session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:19123', proxyBypassRules: '<-loopback>' });
    expect(h.events).toEqual(['set-proxy', 'connections-close']);
    await close();
  });

  it('blocks during setup and rechecks redirects, workers, subresources and WebSockets', async () => {
    const h = harness();
    let ready!: () => void;
    h.session.setProxy.mockImplementation(() => new Promise(resolve => { ready = resolve; }));
    const installing = h.install();
    await vi.waitFor(() => expect(h.session.setProxy).toHaveBeenCalled());
    expect(h.request('https://site.example/')).toEqual({ cancel: true });
    ready();
    const close = await installing;
    for (const resource of ['mainFrame', 'subFrame', 'script', 'image', 'xhr', 'other', 'webSocket']) {
      expect(h.request('https://site.example/', resource)).toEqual({ cancel: false });
      expect(h.request('https://evil.example/redirected', resource)).toEqual({ cancel: true });
      expect(h.request('https://127.0.0.1/', resource)).toEqual({ cancel: true });
    }
    expect(h.request('wss://site.example/socket', 'webSocket')).toEqual({ cancel: false });
    expect(h.request('ws://site.example/socket', 'webSocket')).toEqual({ cancel: true });
    await close();
  });

  it('snapshots the policy and keeps a synchronous deny-all guard after idempotent teardown', async () => {
    const h = harness();
    const origins = [...ORIGINS];
    const close = await h.install(origins);
    origins.push('https://evil.example');
    expect(h.request('https://evil.example/')).toEqual({ cancel: true });
    const closing = close();
    expect(h.request('https://site.example/')).toEqual({ cancel: true });
    await Promise.all([closing, close()]);
    expect(h.proxy.close).toHaveBeenCalledTimes(1);
    expect(h.session.closeAllConnections).toHaveBeenCalledTimes(2);
    expect(h.session.setProxy).toHaveBeenCalledTimes(1);
  });

  it('disables integrated authentication without removing the guest login or cookies', async () => {
    const h = harness();
    const close = await h.install();
    expect(h.session.allowNTLMCredentialsForDomains).toHaveBeenCalledWith('');
    expect(h.session.clearAuthCache).toHaveBeenCalledOnce();
    expect(h.headers({ Authorization: 'Negotiate synthetic', 'Proxy-Authorization': 'Basic synthetic', Cookie: 'guest=1' }))
      .toEqual({ requestHeaders: { Cookie: 'guest=1' } });
    expect(h.headers({ authorization: 'Bearer guest-token' }))
      .toEqual({ requestHeaders: { authorization: 'Bearer guest-token' } });
    expect(h.response({ 'WWW-Authenticate': ['Negotiate', 'NTLM', 'Basic realm="guest"'],
      'Alt-Svc': ['h3=":443"'], 'Proxy-Authenticate': ['Negotiate'], 'Set-Cookie': ['guest=1'] }))
      .toEqual({ responseHeaders: { 'WWW-Authenticate': ['Basic realm="guest"'], 'Set-Cookie': ['guest=1'],
        'X-DNS-Prefetch-Control': ['off'] } });
    await close();
  });

  it('closes the proxy and leaves traffic blocked when proxy installation fails', async () => {
    const h = harness();
    h.session.setProxy.mockRejectedValue(new Error('synthetic failure'));
    await expect(h.install()).rejects.toThrow('synthetic failure');
    expect(h.proxy.close).toHaveBeenCalledOnce();
    expect(h.session.closeAllConnections).toHaveBeenCalledOnce();
    expect(h.request('https://site.example/')).toEqual({ cancel: true });
  });

  it('still closes the proxy when connection shutdown fails', async () => {
    const h = harness();
    const close = await h.install();
    h.session.closeAllConnections.mockRejectedValue(new Error('synthetic shutdown failure'));
    await expect(close()).rejects.toThrow('synthetic shutdown failure');
    expect(h.proxy.close).toHaveBeenCalledOnce();
    expect(h.request('https://site.example/')).toEqual({ cancel: true });
  });

  it('turns off speculative DNS prefetch even when the site enables it', async () => {
    const h = harness();
    const close = await h.install();
    expect(h.response({ 'x-dns-prefetch-control': ['on'] }))
      .toEqual({ responseHeaders: { 'X-DNS-Prefetch-Control': ['off'] } });
    await close();
  });

  it('refuses a persistent session and invalid policies before starting a proxy', async () => {
    const h = harness();
    await expect(h.install(['https://site.example/path'])).rejects.toThrow();
    expect(h.startProxy).not.toHaveBeenCalled();
    h.session.isPersistent = () => true;
    await expect(h.install()).rejects.toThrow(/persistent/i);
    expect(h.startProxy).not.toHaveBeenCalled();
  });
});
