import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { get } from 'node:http';
import { PreviewFailure } from './preview-files.js';

export interface PreviewBroker {
  server: Server;
  sockets: Set<Socket>;
  close(): Promise<void>;
}

/** The untrusted process never receives an IP listener or permission to create one. HTTP and WS stay byte streams. */
export async function startPreviewBroker(port: number, socket: string): Promise<PreviewBroker> {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection(socket);
    for (const peer of [client, upstream]) {
      sockets.add(peer);
      peer.once('close', () => sockets.delete(peer));
    }
    client.once('error', () => upstream.destroy());
    upstream.once('error', () => client.destroy());
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new PreviewFailure('port_in_use')));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  return {
    server,
    sockets,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export const previewResponds = (url: string) =>
  new Promise<boolean>((resolve) => {
    const request = get(url, (response) => {
      response.destroy();
      resolve(true);
    });
    request.setTimeout(250, () => {
      request.destroy();
      resolve(false);
    });
    request.once('error', () => resolve(false));
  });

/** Compatibility shim, not a security boundary: removing NODE_OPTIONS still leaves every TCP bind denied by Seatbelt. */
export function previewPreload(socket: string, port: number, listenPort = port): string {
  return `
'use strict';
const net = require('node:net');
const originalListen = net.Server.prototype.listen;
const originalAddress = net.Server.prototype.address;
const routed = new WeakSet();
net.Server.prototype.listen = function (...args) {
  const first = args[0];
  const options = first && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (options.path || options.fd !== undefined || typeof first === 'string' && !/^\\d+$/.test(first)) return originalListen.apply(this, args);
  if (Number(options.port) !== ${listenPort} || options.host && !['127.0.0.1','localhost','::1'].includes(options.host)) {
    const error = Object.assign(new Error('Guest preview requires its selected loopback port'), { code: 'EACCES' });
    process.nextTick(() => this.emit('error', error));
    return this;
  }
  routed.add(this);
  const callback = args.findLast(value => typeof value === 'function');
  return originalListen.call(this, { path: ${JSON.stringify(socket)} }, callback);
};
net.Server.prototype.address = function () {
  const address = originalAddress.call(this);
  return address && routed.has(this) ? { address: '127.0.0.1', family: 'IPv4', port: ${port} } : address;
};
`;
}
