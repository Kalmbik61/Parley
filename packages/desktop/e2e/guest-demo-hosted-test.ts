/** Только исходники и loopback: без пересборки dist, Electron и Chromium. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRelay } from '../../relay/src/server.js';
import { Store } from '../../relay/src/store.js';
import { createGuestDemoNetwork } from './guest-demo-network.mjs';

test('real hosted Relay serves page, assets, health and WSS through the same verified TLS origin', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'guest-hosted-control-'));
  let network: Awaited<ReturnType<typeof createGuestDemoNetwork>> | undefined;
  let relay: ReturnType<typeof createRelay> | undefined;
  try {
    await mkdir(path.join(root, 'assets'));
    const html = '<!doctype html><html><head><script type="module" src="/assets/client-12345678.js"></script><link rel="stylesheet" href="/assets/client-12345678.css"></head><body><div id="root"></div></body></html>';
    await writeFile(path.join(root, 'index.html'), html);
    await writeFile(path.join(root, 'assets/client-12345678.js'), 'window.syntheticHostedClient = true;');
    await writeFile(path.join(root, 'assets/client-12345678.css'), 'body { color: black; }');
    network = await createGuestDemoNetwork();
    relay = createRelay({ store: new Store(null), log: () => {}, guest: { mode: 'hosted', origins: [network.webOrigin], root } });
    await new Promise<void>((resolve, reject) => { relay!.server.once('error', reject); relay!.server.listen(0, '127.0.0.1', resolve); });
    const front = await network.frontRelay((relay.server.address() as AddressInfo).port);
    assert.equal(new URL(front.relay).host, new URL(network.webOrigin).host);
    const ca = await readFile(network.caFile);
    const fetch = (route: string, method = 'GET') => new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request(network!.webOrigin + route, { ca, method }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });
    const page = await fetch('/');
    assert.equal(page.status, 200);
    assert.equal(page.body, html);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.ok(page.headers['content-security-policy']?.includes(`connect-src 'self' ${front.relay}`));
    assert.equal((await fetch('/', 'HEAD')).body, '');
    const asset = await fetch('/assets/client-12345678.js');
    assert.equal(asset.status, 200);
    assert.equal(asset.body, 'window.syntheticHostedClient = true;');
    assert.match(asset.headers['cache-control']!, /immutable/);
    assert.equal((await fetch('/%2e%2e%2fsecret')).status, 404);
    const health = await fetch('/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.body, '{"ok":true}');
    assert.equal(health.headers['x-parley-guest-mode'], 'hosted');
    assert.equal(health.headers['x-parley-guest-protocol'], '1');
    assert.equal(health.headers['x-parley-guest-client'], '1');
    await new Promise<void>((resolve, reject) => {
      const req = request(network!.webOrigin + '/v1/guest', { ca, headers: { Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'c3ludGhldGljLXRlc3QhIQ==', Origin: network!.webOrigin } });
      req.on('upgrade', (res, socket) => { socket.destroy(); assert.equal(res.statusCode, 101); resolve(); });
      req.on('response', res => { res.resume(); reject(new Error(`Expected WSS upgrade, received ${res.statusCode}`)); });
      req.on('error', reject);
      req.end();
    });
  } finally {
    await network?.close();
    await relay?.close();
    await rm(root, { recursive: true, force: true });
  }
});
