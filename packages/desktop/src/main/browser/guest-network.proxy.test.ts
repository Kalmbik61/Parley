import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import type { Session } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { startOwnProxy } from '../../../../host/src/own-sandbox/proxy.js';
import { installGuestNetwork } from './guest-network.js';

vi.mock('@parley/host', () => import('../../../../host/src/own-sandbox/proxy.js'));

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
    closeAllConnections: vi.fn(async () => {}),
    setProxy: async (config: Electron.ProxyConfig) => { proxyPort = Number(new URL(config.proxyRules!).port); },
    webRequest: { onBeforeRequest: () => {}, onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  } as unknown as Session;
  const close = await installGuestNetwork(session, ['https://site.example'], options =>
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
