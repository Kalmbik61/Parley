import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request } from 'node:https';
import path from 'node:path';
import { test } from 'node:test';
import { createGuestDemoNetwork, cabinetResponse, CABINET_ORIGIN } from './guest-demo-network.mjs';

function fetchLocal(url, ca, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(url, { ca, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('one isolated TLS port forwards HTTP and WSS to Relay without serving guest files', async () => {
  let network;
  const relay = createServer((req, res) => {
    res.writeHead(req.url === '/v1/health' ? 200 : 404, { 'X-Synthetic-Upstream': 'relay', 'Cache-Control': 'upstream-policy' });
    res.end(req.method === 'HEAD' ? undefined : 'relay-only');
  });
  relay.on('upgrade', (req, socket) => {
    assert.equal(req.url, '/connect?synthetic=1');
    assert.equal(req.headers.origin, network.webOrigin);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  try {
    network = await createGuestDemoNetwork();
    const ca = await readFile(network.caFile);
    await assert.rejects(fetchLocal(network.webOrigin + '/'));
    assert.equal((await fetchLocal(network.webOrigin + '/', ca)).status, 503);
    await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const front = await network.frontRelay(relay.address().port);
    assert.equal(new URL(front.relay).host, new URL(network.webOrigin).host);
    assert.equal(front.caFile, network.caFile);
    for (const route of ['/', '/assets/client-abc12345.js', '/%2e%2e%2fsecret', '/v1/health']) {
      const page = await fetchLocal(network.webOrigin + route, ca);
      assert.equal(page.status, route === '/v1/health' ? 200 : 404);
      assert.equal(page.body, 'relay-only');
      assert.equal(page.headers['x-synthetic-upstream'], 'relay');
      assert.equal(page.headers['cache-control'], 'upstream-policy');
    }
    assert.equal((await fetchLocal(network.webOrigin + '/v1/health', ca, 'HEAD')).body, '');
    const welcome = await fetchLocal(network.webOrigin + '/demo', ca);
    assert.equal(welcome.headers['referrer-policy'], 'no-referrer');
    assert.match(welcome.body, /type="password"/);
    assert.match(welcome.body, /Скопировать адрес/);
    assert.match(welcome.body, /Debugger/);
    assert.ok(welcome.body.includes(network.webOrigin));
    await new Promise((resolve, reject) => {
      const req = request(network.webOrigin + '/connect?synthetic=1', { ca, headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: network.webOrigin } });
      req.on('upgrade', (res, socket) => { assert.equal(res.statusCode, 101); socket.destroy(); resolve(); });
      req.on('error', reject);
      req.end();
    });
    assert.match(network.spki, /^[A-Za-z0-9+/]{43}=$/);
    const dir = path.dirname(network.caFile);
    await network.close();
    network = null;
    await assert.rejects(readFile(path.join(dir, 'ca.pem')));
  } finally {
    await network?.close();
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
  }
});

test('cabinet is synthetic, has a login and a failing Save with safe evidence', () => {
  assert.equal(cabinetResponse('https://elsewhere.example/', 'GET'), undefined);
  const html = cabinetResponse(CABINET_ORIGIN + '/', 'GET');
  assert.equal(html.status, 200);
  assert.match(html.body, /Кабинет/);
  assert.match(html.body, /Сохранить/);
  assert.match(html.body, /console.error/);
  assert.equal(cabinetResponse(CABINET_ORIGIN + '/api/profile', 'POST').status, 401);
  const login = cabinetResponse(CABINET_ORIGIN + '/api/login', 'POST');
  assert.match(login.headers['set-cookie'], /Secure; HttpOnly; SameSite=Strict/);
  const save = cabinetResponse(CABINET_ORIGIN + '/api/profile', 'POST', login.headers['set-cookie']);
  assert.equal(save.status, 500);
  assert.match(save.body, /DEMO-SAVE-500/);
  assert.match(save.body, /demo-safe-label/);
});

test('manual help exposes the explicit ready mode without starting a stand', () => {
  const script = fileURLToPath(new URL('./guest-demo.ts', import.meta.url));
  const help = execFileSync(process.execPath, ['--import', 'tsx', script, '--help'], { encoding: 'utf8' });
  assert.match(help, /--ready/);
});
