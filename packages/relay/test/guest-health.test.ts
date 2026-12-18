import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createRelay, type Relay, type RelayOptions } from '../src/server.js';
import { Store } from '../src/store.js';

const origin = 'https://relay.example.test:8443';
const roots: string[] = [];
const relays: Relay[] = [];
afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function bundle(): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-health-'));
  roots.push(root);
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><div id="root"></div><script type="module" src="/assets/index-abcdefgh.js"></script><link rel="stylesheet" href="/assets/index-abcdefgh.css">');
  writeFileSync(join(root, 'assets/index-abcdefgh.js'), 'console.log("synthetic");');
  writeFileSync(join(root, 'assets/index-abcdefgh.css'), 'body { margin: 0; }');
  return root;
}
function get(url: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    }).on('error', reject);
  });
}
it.each(['off', 'external', 'hosted'] as const)('preserves health body and advertises only available capabilities in %s', async mode => {
  const guest: RelayOptions['guest'] = mode === 'off' ? undefined : mode === 'hosted'
    ? { mode, origins: [origin], root: bundle() } : { mode, origins: [origin] };
  const relay = createRelay({ store: new Store(null), ...(guest ? { guest } : {}) });
  relays.push(relay);
  await new Promise<void>((resolve, reject) => { relay.server.once('error', reject); relay.server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  const health = await get(`${base}/v1/health`);
  expect(health.status).toBe(200);
  expect(health.body).toBe('{"ok":true}');
  expect(health.headers['cache-control']).toBe('no-store');
  expect(health.headers['x-parley-guest-mode']).toBe(mode);
  expect(health.headers['x-parley-guest-protocol']).toBe(mode === 'off' ? undefined : '1');
  expect(health.headers['x-parley-guest-client']).toBe(mode === 'hosted' ? '1' : undefined);
  const page = await get(`${base}/`);
  expect(page.status).toBe(mode === 'hosted' ? 200 : 404);
  if (mode === 'hosted') expect(page.headers['content-security-policy']).toContain('wss://relay.example.test:8443');
  expect((await get(`${base}/missing`)).headers['x-parley-guest-client']).toBeUndefined();
});
it('does not start hosted or advertise a client when its bundle is missing or broken', () => {
  const root = bundle();
  rmSync(join(root, 'assets/index-abcdefgh.js'));
  expect(() => createRelay({ store: new Store(null), guest: { mode: 'hosted', origins: [origin], root } })).toThrow('Invalid guest web bundle');
  expect(() => createRelay({ store: new Store(null), guest: { mode: 'hosted', origins: [origin], root: join(root, 'missing') } })).toThrow('Invalid guest web bundle');
});
