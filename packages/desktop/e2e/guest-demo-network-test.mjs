import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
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

test('isolated HTTPS serves the built client, rejects escape paths and forwards WSS upgrades', async () => {
  const dist = await mkdtemp(path.join(tmpdir(), 'guest-demo-dist-'));
  let network;
  const relay = createServer((_req, res) => res.end('relay'));
  relay.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
  try {
    await writeFile(path.join(dist, 'index.html'), '<h1>built guest</h1>');
    await writeFile(path.join(dist, 'app.js'), 'window.built=true;');
    await writeFile(path.join(dist, 'demo-font.ttf'), 'synthetic-font-bytes');
    network = await createGuestDemoNetwork({ guestDist: dist });
    const ca = await readFile(network.caFile);
    await assert.rejects(fetchLocal(network.webOrigin + '/'));
    const page = await fetchLocal(network.webOrigin + '/', ca);
    assert.equal(page.status, 200);
    assert.match(page.body, /built guest/);
    assert.equal(page.headers['cache-control'], 'no-store');
    const font = await fetchLocal(network.webOrigin + '/demo-font.ttf', ca);
    assert.equal(font.status, 200);
    assert.equal(font.headers['content-type'], 'font/ttf');
    assert.equal(font.body, 'synthetic-font-bytes');
    const welcome = (await fetchLocal(network.webOrigin + '/demo', ca)).body;
    assert.match(welcome, /type="password"/);
    assert.match(welcome, /Скопировать адрес/);
    assert.match(welcome, /Debugger/);
    assert.ok(welcome.includes(network.webOrigin));
    assert.equal((await fetchLocal(network.webOrigin + '/%2e%2e%2fsecret', ca)).status, 404);
    await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const front = await network.frontRelay(relay.address().port);
    assert.equal(front.caFile, network.caFile);
    assert.match(front.relay, /^wss:\/\/127\.0\.0\.1:\d+$/);
    await new Promise((resolve, reject) => {
      const req = request(front.relay.replace('wss:', 'https:') + '/connect', { ca, headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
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
    await rm(dist, { recursive: true, force: true });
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
