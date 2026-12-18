import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GUEST_FEATURE, PROTOCOL_VERSION } from '@parley/protocol';
import { REMOTE_POLICY_FEATURE } from '@parley/protocol/remote';
import { createHostLink } from './host-link.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function hostFixture(features: string[], guestProtocol = PROTOCOL_VERSION) {
  const dir = await mkdtemp(join(tmpdir(), 'guest-role-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'host.sock');
  const tokenPath = join(dir, 'token');
  await writeFile(tokenPath, 'synthetic-token');
  const calls: { method: string; params: { client?: string; features?: string[] } }[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString();
      let end: number;
      while ((end = buffered.indexOf('\n')) >= 0) {
        const request = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        calls.push(request);
        const result =
          request.method === 'hello'
            ? {
                features,
                protocol: request.params.client === 'guest' ? guestProtocol : PROTOCOL_VERSION,
                methods: [],
              }
            : { revision: 1, entries: [], branches: {} };
        socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const log = { info() {}, warn() {}, error() {}, addSecret() {} };
  return { calls, options: { socketPath, tokenPath, log, backoff: { initialMs: 10, maxMs: 20 } } };
}
it('checks guest capability on the ordinary role and again on the private connection', async () => {
  const f = await hostFixture([REMOTE_POLICY_FEATURE, GUEST_FEATURE]);
  const ordinary = createHostLink(f.options);
  const guest = createHostLink({ ...f.options, guestRole: true });
  cleanup.push(
    () => guest.stop(),
    () => ordinary.stop(),
  );
  ordinary.start();
  await vi.waitFor(() => expect(ordinary.status).toBe('online'));
  expect(ordinary.guestSupported).toBe(true);
  guest.start();
  await vi.waitFor(() => expect(guest.status).toBe('online'));
  expect(
    f.calls.filter((call) => call.method === 'hello').map((call) => call.params.client),
  ).toEqual(['remote', 'guest']);
  expect(f.calls.find((call) => call.params.client === 'guest')?.params.features).toEqual([
    GUEST_FEATURE,
  ]);
  expect(f.calls.filter((call) => call.method === 'works.list')).toHaveLength(1);
});
it.each([[], [REMOTE_POLICY_FEATURE]])(
  'does not announce guest support from an older host',
  async (features) => {
    const f = await hostFixture(features);
    const link = createHostLink(f.options);
    cleanup.push(() => link.stop());
    link.start();
    await vi.waitFor(() => expect(f.calls.length).toBeGreaterThan(0));
    expect(link.guestSupported).toBe(false);
  },
);
it('fails closed when the private connection advertises the wrong protocol version', async () => {
  const f = await hostFixture([GUEST_FEATURE], PROTOCOL_VERSION + 1);
  const link = createHostLink({ ...f.options, guestRole: true });
  cleanup.push(() => link.stop());
  link.start();
  await vi.waitFor(() => expect(link.status).toBe('incompatible'));
  expect(f.calls.every((call) => call.method === 'hello')).toBe(true);
});
