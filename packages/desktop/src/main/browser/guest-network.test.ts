import type { Session } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type { GuestBrowserPolicy } from '@parley/protocol';
import { createGuestCage, guestProxyAccess, guestUrlAllowed, installGuestNetwork } from './guest-network.js';
import { hasGuestPeer } from './guard.js';

// Use the real proxy source until the coordinator rebuilds the Host export.
vi.mock('@parley/host/own-proxy', () => import('../../../../host/src/own-sandbox/proxy.js'));
vi.mock('./guard.js', () => ({ hasGuestPeer: vi.fn(() => false) }));

const POLICY: GuestBrowserPolicy = {
  startUrl: 'https://site.example/start',
  allowedOrigins: ['https://site.example', 'https://login.example'],
};
const LOCAL_POLICY: GuestBrowserPolicy = {
  startUrl: 'http://localhost:3000/cart',
  allowedOrigins: ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://192.168.1.5:8080', 'http://[::1]:3000'],
};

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
    serviceWorkers: { getAllRunning: () => ({}) },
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
    beforeHeaders({ url: POLICY.allowedOrigins[0]!, requestHeaders }, reply);
    return reply.mock.calls[0]?.[0];
  };
  const response = (responseHeaders: Record<string, string[]>) => {
    const reply = vi.fn();
    receivedHeaders({ url: POLICY.allowedOrigins[0]!, responseHeaders }, reply);
    return reply.mock.calls[0]?.[0];
  };
  return { session, startProxy, proxy, events, request, headers, response,
    install: (policy: GuestBrowserPolicy = POLICY) => installGuestNetwork(session as unknown as Session, policy, startProxy) };
}

describe('guestUrlAllowed', () => {
  it('rejects every raw control character, space and backslash while preserving escaped paths', () => {
    for (const code of [...Array.from({ length: 33 }, (_, index) => index), 92]) {
      expect(guestUrlAllowed(`https://site.example/path${String.fromCharCode(code)}`, POLICY), `code ${code}`)
        .toBe(false);
    }
    expect(guestUrlAllowed('https://site.example/path%20with%20spaces', POLICY)).toBe(true);
  });

  it.each(['https://site.example/path?q=1#x', 'https://SITE.example:443/', 'wss://site.example/socket',
    'https://login.example/sso'])('allows the exact HTTPS origin and its WSS transport: %s', (url) => {
    expect(guestUrlAllowed(url, POLICY)).toBe(true);
  });

  it.each(['ws://site.example/', 'https://site.example:444/', 'http://site.example/',
    'https://sub.site.example/', 'https://site.example.evil/', 'https://site.example./',
    'https://site.example@evil.example/', 'https://user:password@site.example/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://localhost/',
    'file:///etc/passwd', 'data:text/html,hello', 'blob:https://site.example/id',
    'ftp://site.example/', 'about:blank', 'invalid', 'https://site.example\\@evil.example/',
    'https://si\nte.example/'])('rejects a different destination or protocol: %s', (url) => {
    expect(guestUrlAllowed(url, POLICY)).toBe(false);
  });

  it.each(['https://*.example',
    'http://8.8.8.8', 'http://169.254.1.1', 'http://[fe80::1]', 'http://[2001:db8::1]',
    'https://user@site.example', 'https://site.example/path', 'ws://localhost:3000',
    'http://localhost:0', 'http://x.localhost',
    'https://site.example?x=1', 'https://site.example#x', 'garbage'])('fails closed for an invalid entry: %s', (origin) => {
    expect(guestUrlAllowed('https://site.example/', { ...POLICY, allowedOrigins: [POLICY.allowedOrigins[0]!, origin] })).toBe(false);
  });

  it('allows exact local and LAN addresses with protocol and port plus their WS transport', () => {
    expect(guestUrlAllowed('http://localhost:3000/cart', LOCAL_POLICY)).toBe(true);
    expect(guestUrlAllowed('ws://localhost:3000/socket', LOCAL_POLICY)).toBe(true);
    expect(guestUrlAllowed('http://127.0.0.1:8080/', LOCAL_POLICY)).toBe(true);
    expect(guestUrlAllowed('http://192.168.1.5:8080/', LOCAL_POLICY)).toBe(true);
    expect(guestUrlAllowed('http://[::1]:3000/', LOCAL_POLICY)).toBe(true);
    expect(guestUrlAllowed('https://localhost:3000/', LOCAL_POLICY)).toBe(false);
    expect(guestUrlAllowed('http://localhost:3001/', LOCAL_POLICY)).toBe(false);
    expect(guestUrlAllowed('http://192.168.1.6:8080/', LOCAL_POLICY)).toBe(false);
    expect(guestUrlAllowed('http://11.0.0.1:8080/', LOCAL_POLICY)).toBe(false);
  });

  it('public mode allows ordinary public sites on default ports only and never local or private targets', () => {
    const open: GuestBrowserPolicy = { ...POLICY, allowPublicSites: true };
    expect(guestUrlAllowed('https://any.example/', open)).toBe(true);
    expect(guestUrlAllowed('http://any.example/', open)).toBe(true);
    expect(guestUrlAllowed('wss://any.example/socket', open)).toBe(true);
    expect(guestUrlAllowed('ws://any.example/socket', open)).toBe(true);
    expect(guestUrlAllowed('https://any.example:8443/', open)).toBe(false);
    expect(guestUrlAllowed('http://localhost:3000/', open)).toBe(false);
    expect(guestUrlAllowed('http://127.0.0.1/', open)).toBe(false);
    expect(guestUrlAllowed('http://192.168.1.5/', open)).toBe(false);
    expect(guestUrlAllowed('https://93.184.215.14/', open)).toBe(false);
  });
});

describe('guestProxyAccess', () => {
  it('splits entries into exact names with ports and IP literals', () => {
    const access = guestProxyAccess(LOCAL_POLICY);
    expect(access.names).toEqual(new Map([['localhost', new Set([3000])]]));
    expect(access.literals).toEqual(new Map([
      ['127.0.0.1', new Set([8080])],
      ['192.168.1.5', new Set([8080])],
      ['::1', new Set([3000])],
    ]));
  });

  it('marks public mode only from an explicit allowPublicSites', () => {
    expect(guestProxyAccess(POLICY).anyPublic).toBe(false);
    expect(guestProxyAccess({ ...POLICY, allowPublicSites: false }).anyPublic).toBe(false);
    expect(guestProxyAccess({ ...POLICY, allowPublicSites: true }).anyPublic).toBe(true);
  });
});

describe('installGuestNetwork', () => {
  it('uses only the policy, a fixed proxy for every scheme, and removes implicit loopback bypass', async () => {
    const h = harness();
    const close = await h.install();
    expect(h.startProxy).toHaveBeenCalledWith({
      domains: [],
      guest: {
        names: new Map([['site.example', new Set([443])], ['login.example', new Set([443])]]),
        literals: new Map(),
        anyPublic: false,
      },
    });
    expect(h.session.setProxy).toHaveBeenCalledWith({ mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:19123', proxyBypassRules: '<-loopback>' });
    expect(h.events).toEqual(['set-proxy', 'connections-close']);
    await close();
  });

  it('passes local entries and public mode to the proxy rules', async () => {
    const h = harness();
    const close = await h.install({ ...LOCAL_POLICY, allowPublicSites: true });
    expect(h.startProxy).toHaveBeenCalledWith({
      domains: [],
      guest: expect.objectContaining({
        names: new Map([['localhost', new Set([3000])]]),
        literals: new Map([['127.0.0.1', new Set([8080])], ['192.168.1.5', new Set([8080])], ['::1', new Set([3000])]]),
        anyPublic: true,
      }),
    });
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

  it('lets plain HTTP and WS through only for allowed local entries', async () => {
    const h = harness();
    const close = await h.install(LOCAL_POLICY);
    expect(h.request('http://localhost:3000/', 'mainFrame')).toEqual({ cancel: false });
    expect(h.request('ws://localhost:3000/socket', 'webSocket')).toEqual({ cancel: false });
    expect(h.request('http://localhost:3001/', 'mainFrame')).toEqual({ cancel: true });
    expect(h.request('ws://localhost:3001/socket', 'webSocket')).toEqual({ cancel: true });
    expect(h.request('http://localhost:2999/', 'mainFrame')).toEqual({ cancel: true });
    expect(h.request('http://192.168.1.5:8080/', 'mainFrame')).toEqual({ cancel: false });
    expect(h.request('http://192.168.1.5:8081/', 'mainFrame')).toEqual({ cancel: true });
    await close();
  });

  it('snapshots the policy and keeps a synchronous deny-all guard after idempotent teardown', async () => {
    const h = harness();
    const policy = { ...POLICY, allowedOrigins: [...POLICY.allowedOrigins] };
    const close = await h.install(policy);
    policy.allowedOrigins.push('https://evil.example');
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
    await expect(h.install({ ...POLICY, allowedOrigins: ['https://site.example/path'] })).rejects.toThrow();
    expect(h.startProxy).not.toHaveBeenCalled();
    await expect(h.install({ startUrl: 'http://localhost:3000/', allowedOrigins: ['https://site.example'] })).rejects.toThrow();
    expect(h.startProxy).not.toHaveBeenCalled();
    h.session.isPersistent = () => true;
    await expect(h.install()).rejects.toThrow(/persistent/i);
    expect(h.startProxy).not.toHaveBeenCalled();
  });
});

describe('снимаемая клетка общего профиля (G48)', () => {
  const RULES = { allowedOrigins: ['http://127.0.0.1:5173'] };

  function page() {
    let navigated: (() => void) | undefined;
    return { reload: vi.fn(), isDestroyed: () => false, once: vi.fn((_event: string, listener: () => void) => { navigated = listener; }), navigate: () => navigated?.() };
  }

  function caged() {
    const h = harness();
    let beforeRequest!: (details: object, callback: (response: Electron.CallbackResponse) => void) => void;
    h.session.webRequest.onBeforeRequest = (handler: unknown) => { beforeRequest = handler as typeof beforeRequest; };
    const cage = createGuestCage(h.session as unknown as Session, h.startProxy);
    const send = (url: string, contents?: ReturnType<typeof page>, resourceType = 'webSocket') => {
      const reply = vi.fn();
      beforeRequest({ url, resourceType, webContents: contents }, reply);
      return (reply.mock.calls[0]![0] as { cancel: boolean }).cancel;
    };
    return { ...h, cage, send };
  }

  it('без клетки пропускает всё и заголовки не трогает; после снятия — снова', async () => {
    const h = caged();
    for (const round of [0, 1]) {
      expect(h.send('http://10.0.0.7:9000/', undefined, 'mainFrame'), `round ${round}`).toBe(false);
      expect(h.headers({ Authorization: 'NTLM x' })).toEqual({});
      expect(h.response({ 'alt-svc': ['h3=":443"'] })).toEqual({});
      await h.cage.apply(RULES);
      expect(h.send('http://10.0.0.7:9000/', undefined, 'mainFrame')).toBe(true);
      expect(h.send('http://127.0.0.1:5173/', undefined, 'mainFrame')).toBe(false);
      await h.cage.apply(null);
    }
    expect(h.session.setProxy).toHaveBeenLastCalledWith({ mode: 'system' });
    expect(h.proxy.close).toHaveBeenCalledTimes(2);
  });

  it('расширение не рвёт соединения, сужение закрывает прежний прокси', async () => {
    const h = caged();
    await h.cage.apply(RULES);
    const connections = h.session.closeAllConnections.mock.calls.length;
    await h.cage.apply({ allowedOrigins: [...RULES.allowedOrigins, 'http://127.0.0.1:6000'] });
    expect(h.proxy.close).not.toHaveBeenCalled();
    expect(h.session.closeAllConnections).toHaveBeenCalledTimes(connections);
    await h.cage.apply(RULES);
    // Оба прежних прокси (первый и расширенный) закрыты вместе с соединениями сессии.
    expect(h.proxy.close).toHaveBeenCalledTimes(2);
    expect(h.session.closeAllConnections).toHaveBeenCalledTimes(connections + 1);
  });

  it('при появлении клетки перезагружается только страница с WebSocket на адрес вне правил', async () => {
    const h = caged();
    const outside = page();
    const inside = page();
    const gone = page();
    h.send('ws://127.0.0.1:9000/socket', outside);
    h.send('ws://127.0.0.1:5173/hmr', inside);
    h.send('ws://127.0.0.1:9000/socket', gone);
    gone.navigate();
    await h.cage.apply(RULES);
    expect(outside.reload).toHaveBeenCalledOnce();
    expect(inside.reload).not.toHaveBeenCalled();
    expect(gone.reload).not.toHaveBeenCalled();
    // Смена правил под клеткой идёт через прокси — перезагрузок нет.
    await h.cage.apply({ allowedOrigins: ['http://127.0.0.1:6000'] });
    expect(outside.reload).toHaveBeenCalledOnce();
    expect(inside.reload).not.toHaveBeenCalled();
  });

  it('отказ установки оставляет сессию закрытой до снятия; печать — навсегда', async () => {
    const h = caged();
    h.startProxy.mockRejectedValueOnce(new Error('synthetic proxy failure'));
    await expect(h.cage.apply(RULES)).rejects.toThrow('synthetic proxy failure');
    expect(h.send('http://127.0.0.1:5173/', undefined, 'mainFrame')).toBe(true);
    await h.cage.apply(null);
    expect(h.send('http://127.0.0.1:5173/', undefined, 'mainFrame')).toBe(false);
    await h.cage.seal();
    expect(h.send('http://127.0.0.1:5173/', undefined, 'mainFrame')).toBe(true);
    await expect(h.cage.apply(RULES)).rejects.toThrow();
  });
});

describe('прямые соединения, открытые до клетки (G51, S2)', () => {
  const RULES = { allowedOrigins: ['http://127.0.0.1:5173'] };

  function setup(sign: { serviceWorker?: boolean; shared?: boolean; peer?: boolean }) {
    const h = harness();
    const log: string[] = [];
    let running = sign.serviceWorker === true;
    let shared = sign.shared === true;
    const session = Object.assign(h.session, {
      serviceWorkers: { getAllRunning: () => (running ? { 1: {} } : {}) },
      clearStorageData: vi.fn(async (options?: { storages?: string[] }) => { log.push(`clear ${options?.storages?.join()}`); }),
    });
    const page = (url: string) => ({
      isDestroyed: () => false, getURL: () => url, once: vi.fn(),
      reload: vi.fn(() => void log.push('reload')),
      getAllSharedWorkers: () => (shared ? [{ url: 'shared.js' }] : []),
      // Уход всех документов и есть то, что отпускает воркеров.
      loadURL: vi.fn(async (next: string) => { log.push(`load ${next}`); running = false; shared = false; }),
      navigationHistory: { goBack: vi.fn(() => void log.push('back')) },
      debugger: { sendCommand: vi.fn(async (method: string) => void log.push(method)) },
    });
    vi.mocked(hasGuestPeer).mockReturnValue(sign.peer === true);
    const pages = [page('http://127.0.0.1:5173/'), page('about:blank')];
    const cage = createGuestCage(session as unknown as Session, h.startProxy, () => pages as never);
    return { cage, log, pages, session };
  }

  it.each([{ serviceWorker: true }, { shared: true }, { peer: true }])('признак %o: все страницы уходят на about:blank, service workers очищаются, страницы возвращаются', async (sign) => {
    const t = setup(sign);
    await t.cage.apply(RULES);
    const eviction = ['load about:blank', 'clear serviceworkers', 'ServiceWorker.enable', 'ServiceWorker.stopAllWorkers', 'ServiceWorker.disable', 'back'];
    expect(t.log).toEqual(eviction);
    // Пустую вкладку назад не ведут.
    expect(t.pages[1]!.loadURL).not.toHaveBeenCalled();
    // Смена правил под клеткой ничего не уводит.
    await t.cage.apply({ allowedOrigins: ['http://127.0.0.1:6000'] });
    expect(t.log).toEqual(eviction);
  });

  it.each(['clearStorageData', 'ServiceWorker.stopAllWorkers'])('отказ %s не оставляет вкладку на about:blank (G52, N2)', async (broken) => {
    const t = setup({ serviceWorker: true });
    const failure = new Error('synthetic eviction failure');
    if (broken === 'clearStorageData') t.session.clearStorageData.mockRejectedValue(failure);
    else t.pages[0]!.debugger.sendCommand.mockImplementation(async (method: string) => { if (method === broken) throw failure; });
    await expect(t.cage.apply(RULES)).rejects.toThrow('synthetic eviction failure');
    expect(t.pages[0]!.navigationHistory.goBack).toHaveBeenCalledOnce();
  });

  it('без признаков страницы не трогаются', async () => {
    const t = setup({});
    await t.cage.apply(RULES);
    expect(t.log).toEqual([]);
  });
});
