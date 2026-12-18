import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import type { Session } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { startOwnProxy } from '../../../../host/src/own-sandbox/proxy.js';
import { createGuestCage, installGuestNetwork } from './guest-network.js';

vi.mock('@parley/host/own-proxy', () => import('../../../../host/src/own-sandbox/proxy.js'));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

function connect(port: number, target: string): Promise<{ status: number; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    request.once('error', reject);
    request.once('connect', (response, socket) => {
      cleanups.push(() => { socket.destroy(); });
      resolve({ status: response.statusCode!, socket });
    });
    request.end();
  });
}

function getThroughProxy(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: url }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString() }));
    });
    request.once('error', reject);
    request.end();
  });
}

function fakeSession() {
  let proxyPort = 0;
  const session = {
    isPersistent: () => false,
    allowNTLMCredentialsForDomains: () => {}, clearAuthCache: async () => {},
    serviceWorkers: { getAllRunning: () => ({}) },
    closeAllConnections: vi.fn(async () => {}),
    setProxy: async (config: Electron.ProxyConfig) => { proxyPort = Number(new URL(config.proxyRules!).port); },
    webRequest: { onBeforeRequest: () => {}, onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  } as unknown as Session;
  return { session, proxyPort: () => proxyPort };
}

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => await new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as net.AddressInfo).port;
}

it('the installed proxy pins the checked public DNS answer and closes a live tunnel on revoke', async () => {
  const sockets = new Set<net.Socket>();
  const echo = net.createServer(socket => { sockets.add(socket); socket.pipe(socket); });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => echo.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => { echo.once('error', reject); echo.listen(0, '127.0.0.1', resolve); });
  const echoPort = (echo.address() as net.AddressInfo).port;
  let proxyPort = 0;
  const lookup = vi.fn(async () => [{ address: '203.0.113.7', family: 4 }]);
  const upstream = vi.fn<(port: number, address: string) => net.Socket>(() => net.connect(echoPort, '127.0.0.1'));
  const session = {
    isPersistent: () => false,
    allowNTLMCredentialsForDomains: () => {}, clearAuthCache: async () => {},
    serviceWorkers: { getAllRunning: () => ({}) },
    closeAllConnections: vi.fn(async () => {}),
    setProxy: async (config: Electron.ProxyConfig) => { proxyPort = Number(new URL(config.proxyRules!).port); },
    webRequest: { onBeforeRequest: () => {}, onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  } as unknown as Session;
  const close = await installGuestNetwork(session, { startUrl: 'https://site.example/', allowedOrigins: ['https://site.example'] }, options =>
    startOwnProxy({ ...options, lookup, connect: upstream }));
  cleanups.push(close);

  for (const target of ['evil.example:443', 'site.example:80', '127.0.0.1:443', '[::1]:443']) {
    const reply = await connect(proxyPort, target);
    expect(reply.status).toBe(403);
  }
  expect(lookup).not.toHaveBeenCalled();
  const reply = await connect(proxyPort, 'site.example:443');
  expect(reply.status).toBe(200);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith('site.example');
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream).toHaveBeenCalledWith(443, '203.0.113.7');
  const data = once(reply.socket, 'data');
  reply.socket.write('synthetic guest payload');
  expect((await data)[0].toString()).toBe('synthetic guest payload');

  const disconnected = once(reply.socket, 'close');
  reply.socket.resume();
  await close();
  await disconnected;
  await expect(connect(proxyPort, 'site.example:443')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

it('serves an allowed local HTTP request through the installed proxy and refuses the neighbour port', async () => {
  const sitePort = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`local:${req.url}`);
  });
  const { session, proxyPort } = fakeSession();
  const policy = { startUrl: `http://127.0.0.1:${sitePort}/`, allowedOrigins: [`http://127.0.0.1:${sitePort}`] };
  const close = await installGuestNetwork(session, policy, options => startOwnProxy(options));
  cleanups.push(close);
  expect(proxyPort()).toBeGreaterThan(0);

  const allowed = await getThroughProxy(proxyPort(), `http://127.0.0.1:${sitePort}/page?q=1`);
  expect(allowed.status).toBe(200);
  expect(allowed.body).toBe('local:/page?q=1');
  const refused = await getThroughProxy(proxyPort(), `http://127.0.0.1:${sitePort + 1}/`);
  expect(refused.status).toBe(403);

  await close();
  await expect(new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort() });
    socket.once('error', reject);
    socket.once('connect', () => { socket.destroy(); resolve(null); });
  })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

it('reaches an allowed LAN literal through CONNECT and refuses a LAN address outside the policy', async () => {
  const sockets = new Set<net.Socket>();
  const echo = net.createServer(socket => { sockets.add(socket); socket.pipe(socket); });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => echo.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => { echo.once('error', reject); echo.listen(0, '127.0.0.1', resolve); });
  const echoPort = (echo.address() as net.AddressInfo).port;
  const { session, proxyPort } = fakeSession();
  const lookup = vi.fn(async () => [{ address: '192.168.1.5', family: 4 }]);
  const upstream = vi.fn<(port: number, address: string) => net.Socket>(() => net.connect(echoPort, '127.0.0.1'));
  const close = await installGuestNetwork(session, {
    startUrl: 'http://192.168.1.5:8080/',
    allowedOrigins: ['http://192.168.1.5:8080'],
  }, options => startOwnProxy({ ...options, lookup, connect: upstream }));
  cleanups.push(close);

  const tunnel = await connect(proxyPort(), '192.168.1.5:8080');
  expect(tunnel.status).toBe(200);
  expect(lookup).not.toHaveBeenCalled();
  expect(upstream).toHaveBeenCalledWith(8080, '192.168.1.5');
  tunnel.socket.destroy();
  const other = await connect(proxyPort(), '192.168.1.6:8080');
  expect(other.status).toBe(403);
  other.socket.destroy();
});

it('public mode tunnels a public CONNECT but refuses a public name that resolves privately', async () => {
  const sockets = new Set<net.Socket>();
  const echo = net.createServer(socket => { sockets.add(socket); socket.pipe(socket); });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => echo.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => { echo.once('error', reject); echo.listen(0, '127.0.0.1', resolve); });
  const echoPort = (echo.address() as net.AddressInfo).port;
  const { session, proxyPort } = fakeSession();
  const lookup = vi.fn(async (hostname: string) => hostname === 'good.example'
    ? [{ address: '203.0.113.7', family: 4 }]
    : [{ address: '203.0.113.7', family: 4 }, { address: '10.0.0.1', family: 4 }]);
  const connectStub = vi.fn<(port: number, address: string) => net.Socket>(() => net.connect(echoPort, '127.0.0.1'));
  const close = await installGuestNetwork(session, {
    startUrl: 'https://start.example/',
    allowedOrigins: ['https://start.example'],
    allowPublicSites: true,
  }, options => startOwnProxy({ ...options, lookup, connect: connectStub }));
  cleanups.push(close);

  const ok = await connect(proxyPort(), 'good.example:443');
  expect(ok.status).toBe(200);
  expect(connectStub).toHaveBeenCalledWith(443, '203.0.113.7');
  ok.socket.destroy();
  const refused = await connect(proxyPort(), 'rebound.example:443');
  expect(refused.status).toBe(403);
  const outside = await connect(proxyPort(), 'good.example:8443');
  expect(outside.status).toBe(403);
});

it('serves an allowed [::1] HTTP request through the installed proxy', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`v6:${req.url}`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '::1', resolve);
  });
  cleanups.push(async () => await new Promise<void>((resolve) => server.close(() => resolve())));
  const sitePort = (server.address() as net.AddressInfo).port;
  const { session, proxyPort } = fakeSession();
  const close = await installGuestNetwork(session, {
    startUrl: `http://[::1]:${sitePort}/`,
    allowedOrigins: [`http://[::1]:${sitePort}`],
  }, options => startOwnProxy(options));
  cleanups.push(close);

  const allowed = await getThroughProxy(proxyPort(), `http://[::1]:${sitePort}/page`);
  expect(allowed.status).toBe(200);
  expect(allowed.body).toBe('v6:/page');
  await close();
});

it('the shared profile cage: owner-opened origin widens without cutting tunnels, revoke of a grant cuts them', async () => {
  const sockets = new Set<net.Socket>();
  const echo = net.createServer(socket => { sockets.add(socket); socket.pipe(socket); });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => echo.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => { echo.once('error', reject); echo.listen(0, '127.0.0.1', resolve); });
  const invited = await serve((_req, res) => res.end('invited'));
  const typed = await serve((_req, res) => res.end('typed'));
  const echoPort = (echo.address() as net.AddressInfo).port;

  const ports: number[] = [];
  const session = {
    isPersistent: () => false,
    allowNTLMCredentialsForDomains: () => {}, clearAuthCache: async () => {},
    serviceWorkers: { getAllRunning: () => ({}) },
    closeAllConnections: vi.fn(async () => {}),
    setProxy: async (config: Electron.ProxyConfig) => { ports.push(config.proxyRules === undefined ? 0 : Number(new URL(config.proxyRules).port)); },
    webRequest: { onBeforeRequest: () => {}, onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  } as unknown as Session;
  const cage = createGuestCage(session, options => startOwnProxy(options));
  cleanups.push(() => cage.seal());

  const origin = (port: number) => `http://127.0.0.1:${port}`;
  await cage.apply({ allowedOrigins: [origin(invited), origin(echoPort)] });
  const first = ports.at(-1)!;
  expect((await getThroughProxy(first, `${origin(invited)}/`)).body).toBe('invited');
  expect((await getThroughProxy(first, `${origin(typed)}/`)).status).toBe(403);
  const tunnel = await connect(first, `127.0.0.1:${echoPort}`);
  expect(tunnel.status).toBe(200);
  let closed = false;
  tunnel.socket.once('close', () => { closed = true; });
  tunnel.socket.on('error', () => {});
  tunnel.socket.resume();

  await cage.apply({ allowedOrigins: [origin(invited), origin(echoPort), origin(typed)] });
  expect((await getThroughProxy(ports.at(-1)!, `${origin(typed)}/`)).body).toBe('typed');
  expect(closed).toBe(false);

  await cage.apply({ allowedOrigins: [origin(invited)] });
  await vi.waitFor(() => expect(closed).toBe(true));
  expect((await getThroughProxy(ports.at(-1)!, `${origin(typed)}/`)).status).toBe(403);
  await expect(getThroughProxy(first, `${origin(invited)}/`)).rejects.toThrow();

  const last = ports.at(-1)!;
  await cage.apply(null);
  expect(ports.at(-1)).toBe(0);
  await expect(getThroughProxy(last, `${origin(invited)}/`)).rejects.toThrow();
});
