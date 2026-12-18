import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { createOpenCodeAgent, openCodeSocketProof } from './opencode-http.js';

const pid = 1234, port = 24567, clientPort = 34567;
const proof = (listener = `127.0.0.1:${port}`, peer = `127.0.0.1:${port}->127.0.0.1:${clientPort}`) =>
  `p${pid}\ncopencode\nf21\nn${listener}\nTST=LISTEN\nf22\nn${peer}\nTST=ESTABLISHED\n`;

it('requires the child to own both the exact IPv4 listener and this already-connected socket', () => {
  expect(openCodeSocketProof(proof(), pid, port, clientPort)).toBe(true);
});

it.each([
  ['another process', proof().replace(`p${pid}`, 'p4321')],
  ['wildcard listener', proof(`*:${port}`)],
  ['all IPv4 addresses', proof(`0.0.0.0:${port}`)],
  ['IPv6 listener', proof(`[::1]:${port}`)],
  ['another client socket', proof(undefined, `127.0.0.1:${port}->127.0.0.1:34568`)],
  ['not accepted yet', proof().replace('TST=ESTABLISHED', 'TST=SYN_RECEIVED')],
  ['extra wildcard listener', proof() + `f23\nn*:${port}\nTST=LISTEN\n`],
  ['no listener', proof().replace('TST=LISTEN', 'TST=CLOSED')],
  ['no connection', proof().split('f22')[0]!],
])('rejects %s before credentials are written', (_name, text) => {
  expect(openCodeSocketProof(text, pid, port, clientPort)).toBe(false);
});

it.each([true, false])('credentials reach only the proved peer (correct pid=%s)', async correct => {
  const headers: (string | undefined)[] = [];
  const server = createServer((request, response) => { headers.push(request.headers.authorization); response.end('synthetic'); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as AddressInfo).port;
  const agent = createOpenCodeAgent({ port, pid: correct ? process.pid : 2147483000, isAlive: () => true });
  try {
    const result = new Promise<string>((resolve, reject) => {
      const request = get({ host: '127.0.0.1', port, path: '/', agent, headers: { Authorization: 'Basic synthetic-only' } }, response => {
        let body = ''; response.on('data', data => { body += data; }); response.once('end', () => resolve(body));
      });
      request.once('error', reject);
    });
    if (correct) {
      await expect(result).resolves.toBe('synthetic');
      expect(headers).toEqual(['Basic synthetic-only']);
    } else {
      await expect(result).rejects.toThrow('could not be verified');
      expect(headers).toEqual([]);
    }
  } finally {
    agent.destroy();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
}, 10000);
