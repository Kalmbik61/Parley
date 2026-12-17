import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createOpenCodeClient } from './opencode-client.js';

const dispose: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of dispose.reverse()) await close(); dispose.length = 0; });
async function server(handle: Parameters<typeof createServer>[0]) {
  const value = createServer(handle);
  await new Promise<void>((resolve, reject) => { value.once('error', reject); value.listen(0, '127.0.0.1', resolve); });
  dispose.push(async () => { const closed = new Promise<void>(resolve => value.close(() => resolve())); value.closeAllConnections(); await closed; });
  return (value.address() as AddressInfo).port;
}
function client(port: number) {
  const value = createOpenCodeClient({ port, pid: process.pid, password: 'synthetic-private-password-1234567890', isAlive: () => true });
  dispose.push(value.close);
  return value;
}

it('cancels pending work immediately when its private process closes', async () => {
  let received = 0;
  const port = await server(() => { received++; });
  const value = client(port);
  const result = value.request('GET', '/api/session');
  value.close();
  await expect(result).rejects.toThrow('private API');
  expect(received).toBe(0);
}, 2000);

it('never follows a redirect or sends its credentials to another local service', async () => {
  let foreign = 0;
  const other = await server((_req, res) => { foreign++; res.end('{}'); });
  const port = await server((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${other}/` }); res.end(); });
  expect((await client(port).request('GET', '/api/session')).status).toBe(302);
  expect(foreign).toBe(0);
});

it('receives native SSE envelopes and joins UTF-8 split between chunks', async () => {
  const text = Buffer.from('data: {"id":"evt_test","type":"message.created","data":{"text":"Synthetic ✓"}}\n\n');
  const port = await server((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"evt_connected","type":"server.connected","data":{}}\n\n');
    const position = text.indexOf(Buffer.from('✓')) + 1;
    res.write(text.subarray(0, position)); res.write(text.subarray(position));
  });
  const events: Record<string, unknown>[] = [];
  await client(port).events(async event => { events.push(event); }, () => {});
  await expect.poll(() => events).toContainEqual({ id: 'evt_test', type: 'message.created', data: { text: 'Synthetic ✓' } });
});
