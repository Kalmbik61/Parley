/** Сетевая клетка общего профиля (G48): настоящий Electron, гостевой клиент и временные HTTP-серверы. Только стенд. */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { workKey as workKeyOf } from '../src/shared/work-keys.js';

test.skip(true, 'The browser is not offered over a session link yet');

// Invitations and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

interface Site {
  origin: string;
  hits: string[];
  /** Открытые сейчас WebSocket-соединения. */
  sockets: Set<Duplex>;
  close(): Promise<void>;
}

async function startSite(page: (request: IncomingMessage, response: ServerResponse) => boolean = () => false): Promise<Site> {
  const hits: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((request, response) => {
    hits.push(request.url!);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Access-Control-Allow-Origin', '*');
    if (page(request, response)) return;
    if (request.url!.startsWith('/img')) {
      response.setHeader('Content-Type', 'image/svg+xml');
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><title>Synthetic page</title><body>synthetic</body>');
  });
  server.on('upgrade', (request, socket) => {
    hits.push(request.url!);
    const accept = createHash('sha1').update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    sockets,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** TCP-сервер под видом TURN: считает открытые соединения WebRTC. */
async function startTurn(): Promise<{ port: number; sockets: Set<Socket>; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    sockets,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/** Страница владельца с соединением WebRTC по TCP мимо всякого прокси. */
const peer = (port: number): string => `window.peer = new RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:${port}?transport=tcp', username: 'u', credential: 'p' }] });
  peer.createDataChannel('d'); peer.createOffer().then(offer => peer.setLocalDescription(offer));`;

/** Из страницы: подресурсы и WebSocket к чужому адресу, свой ресурс и встроенная картинка. */
const probe = (target: string, tag: string): string => `(async () => {
  const out = [];
  const load = (src, name) => new Promise(done => { const img = new Image(); img.onload = () => done(out.push(name + ':ok')); img.onerror = () => done(out.push(name + ':blocked')); img.src = src; });
  try { await fetch('${target}/fetch-${tag}', { mode: 'no-cors' }); out.push('fetch:ok'); } catch { out.push('fetch:blocked'); }
  await load('${target}/img-${tag}', 'img');
  await new Promise(done => { const ws = new WebSocket('${target.replace('http', 'ws')}/ws-${tag}'); ws.onopen = () => { ws.close(); done(out.push('ws:ok')); }; ws.onerror = () => done(out.push('ws:blocked')); });
  try { out.push('own:' + (await fetch('/own-${tag}')).status); } catch { out.push('own:blocked'); }
  await load('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', 'data');
  return out.join(' ');
})()`;
const CAGED = 'fetch:blocked img:blocked ws:blocked own:200 data:ok';
const DIRECT = 'fetch:ok img:ok ws:ok own:200 data:ok';

interface Snapshot { panels: Record<string, { pages: Array<{ id: string; url: string }> }> }
type OwnerWindow = typeof globalThis & {
  parley: {
    browser: {
      pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }>;
      pageCommand(workKey: string, pageId: string, command: { kind: 'navigate'; url: string }): Promise<{ ok: boolean }>;
      pagesOf(workKey: string): Promise<Snapshot>;
    };
  };
};

test('a live guest grant cages the whole session profile; revocation lifts the cage', async () => {
  test.setTimeout(180_000);
  const forbidden = await startSite();
  const turn = await startTurn();
  const owned = await startSite((request, response) => {
    if (request.url !== '/') return false;
    // Соединение, открытое владельческой страницей ещё до допуска.
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Owner page</title><script>window.early = new WebSocket('${forbidden.origin.replace('http', 'ws')}/early'); ${peer(turn.port)}</script>`);
    return true;
  });
  const invited = await startSite((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: `${forbidden.origin}/redirected` });
      response.end();
      return true;
    }
    if (request.url !== '/') return false;
    const block = 'position:fixed;left:0;width:300px;height:80px;background:#dde';
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Invited page</title><body style="margin:0">
      <button style="${block};top:0" onclick="(${'async () => { document.title = await eval(window.probeCode) }'})()">probe</button>
      <a href="/redirect" style="${block};top:100px">redirect</a>
      <a href="${forbidden.origin}/link" onclick="fetch('/clicked-link')" style="${block};top:200px">direct</a>
      <script>window.probeCode = ${JSON.stringify(probe(forbidden.origin, 'click'))}</script>`);
    return true;
  });
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo({ headless: true, cabinet: false });
    const current = demo;
    const ref = await current.stand.prepare({ label: 'Synthetic caged browser' });
    const owner = await current.owner.firstWindow();
    owner.setDefaultTimeout(20_000);
    const workKey = workKeyOf(ref.projectPath, ref.workId);
    const panelOwner = `session:${ref.sessionId}`;
    await owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' }).locator('[data-work-title]').click();
    await owner.locator(`[data-session-id="${ref.sessionId}"]`).first().click();
    const openPage = async (id: string, url: string): Promise<void> => {
      const result = await owner.evaluate(([key, panel, page]) => (globalThis as OwnerWindow).parley.browser.pageOpen(key!, panel!, page as { id: string; url: string }), [workKey, panelOwner, { id, url }] as const);
      expect(result.ok).toBe(true);
    };
    const navigate = (id: string, url: string) => owner.evaluate(([key, page, address]) => (globalThis as OwnerWindow).parley.browser.pageCommand(key!, page!, { kind: 'navigate', url: address! }), [workKey, id, url] as const);
    /** Выполняет код в странице панели по началу её адреса. */
    const inPage = (prefix: string, code: string) => current.owner.evaluate(async ({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL().startsWith(target.prefix));
      return contents ? await contents.executeJavaScript(target.code) as string | boolean | number : null;
    }, { prefix, code });

    // Без допуска владелец открывает любой адрес: страница держит соединение с третьим сервисом.
    await openPage('bp-bbbbbb', `${owned.origin}/`);
    const panel = owner.locator(`[data-testid="browser-panel"][data-panel-owner="${panelOwner}"]`);
    if (!(await panel.isVisible())) await owner.getByRole('button', { name: /^(Browser|Браузер)$/ }).first().click();
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(1);
    await expect.poll(() => turn.sockets.size, { timeout: 20_000 }).toBeGreaterThan(0);

    const invitation = await current.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic caged guest', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
      browser: { startUrl: `${invited.origin}/`, allowedOrigins: [invited.origin] },
    });
    await current.openInvitation(invitation.url);
    const page = current.guest.page;
    await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
    await page.getByRole('button', { name: 'Enter', exact: true }).click();
    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    const control = page.getByRole('button', { name: 'Control page', exact: true });
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    await expect(address).toHaveValue(`${invited.origin}/`, { timeout: 30_000 });
    const settle = async () => {
      await page.waitForTimeout(1500);
      await expect(control).toBeEnabled({ timeout: 20_000 });
    };
    await settle();

    // Допуск закрывает и соединение, открытое до него.
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(0);
    await expect.poll(() => turn.sockets.size, { timeout: 20_000 }).toBe(0);
    const before = forbidden.hits.length;
    // Страница владельца грузит свой источник, чужой ей закрыт.
    expect(await inPage(`${owned.origin}/`, probe(forbidden.origin, 'owner'))).toBe(CAGED);

    const click = async (y: number): Promise<void> => {
      const box = (await image.boundingBox())!;
      const width = Number(await image.getAttribute('width'));
      const height = Number(await image.getAttribute('height'));
      await image.click({ position: { x: 100 * box.width / width, y: y * box.height / height } });
    };
    // Клик участника: подресурсы и WebSocket страницы.
    await click(40);
    await expect.poll(() => inPage(`${invited.origin}/`, 'document.title'), { timeout: 20_000 }).toBe(CAGED);
    // Редирект разрешённого сайта на чужой локальный адрес.
    await settle();
    await click(140);
    await expect.poll(() => invited.hits.includes('/redirect'), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(1500);
    // Прямая ссылка на чужой локальный адрес.
    await navigate((await pageIds())[1]!, `${invited.origin}/`);
    await expect(address).toHaveValue(`${invited.origin}/`, { timeout: 20_000 });
    await settle();
    await click(240);
    await expect.poll(() => invited.hits.includes('/clicked-link'), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(1500);
    expect(forbidden.hits.slice(before)).toEqual([]);

    // Владелец сам открыл этот адрес — теперь он открыт профилю.
    expect((await navigate('bp-bbbbbb', `${forbidden.origin}/typed`)).ok).toBe(true);
    await expect.poll(() => forbidden.hits.includes('/typed'), { timeout: 20_000 }).toBe(true);
    await navigate('bp-bbbbbb', `${owned.origin}/`);
    await expect.poll(() => inPage(`${owned.origin}/`, probe(forbidden.origin, 'typed')), { timeout: 20_000 }).toBe(DIRECT);

    // Отзыв снимает клетку: владелец снова открывает любой адрес.
    const other = await startSite();
    try {
      expect(await inPage(`${owned.origin}/`, probe(other.origin, 'other'))).toBe(CAGED);
      expect(other.hits).toEqual([]);
      await current.stand.rpc('guest.invite.revoke', { ref });
      await expect(page.getByRole('status').filter({ hasText: /^Access closed$/ })).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => inPage(`${owned.origin}/`, probe(other.origin, 'after')), { timeout: 20_000 }).toBe(DIRECT);
    } finally { await other.close(); }

    async function pageIds(): Promise<string[]> {
      const snapshot = await owner.evaluate((key) => (globalThis as OwnerWindow).parley.browser.pagesOf(key), workKey);
      return (snapshot.panels[panelOwner]?.pages ?? []).map(entry => entry.id);
    }
  } finally {
    try { await demo?.close(); } finally { await Promise.all([forbidden.close(), turn.close(), owned.close(), invited.close()]); }
  }
});

test('worker sockets opened before the grant do not survive the cage', async () => {
  test.setTimeout(120_000);
  const forbidden = await startSite();
  const socket = (tag: string) => `new WebSocket('${forbidden.origin.replace('http', 'ws')}/${tag}')`;
  const owned = await startSite((request, response) => {
    if (request.url === '/shared.js' || request.url === '/sw.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(request.url === '/shared.js' ? `const held = ${socket('shared')}; onconnect = () => {};` : `const held = ${socket('service')}; onactivate = event => event.waitUntil(clients.claim());`);
      return true;
    }
    if (request.url !== '/') return false;
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Owner workers</title><script>new SharedWorker('/shared.js'); navigator.serviceWorker.register('/sw.js')</script>`);
    return true;
  });
  const invited = await startSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo({ headless: true, cabinet: false });
    const current = demo;
    const ref = await current.stand.prepare({ label: 'Synthetic worker browser' });
    const owner = await current.owner.firstWindow();
    owner.setDefaultTimeout(20_000);
    const workKey = workKeyOf(ref.projectPath, ref.workId);
    const panelOwner = `session:${ref.sessionId}`;
    await owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' }).locator('[data-work-title]').click();
    await owner.locator(`[data-session-id="${ref.sessionId}"]`).first().click();
    const opened = await owner.evaluate(([key, panel, url]) => (globalThis as OwnerWindow).parley.browser.pageOpen(key!, panel!, { id: 'bp-cccccc', url: url! }), [workKey, panelOwner, `${owned.origin}/`] as const);
    expect(opened.ok).toBe(true);
    // Вкладка без показанной панели не грузится.
    const panel = owner.locator(`[data-testid="browser-panel"][data-panel-owner="${panelOwner}"]`);
    if (!(await panel.isVisible())) await owner.getByRole('button', { name: /^(Browser|Браузер)$/ }).first().click();
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(2);

    const invitation = await current.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic worker guest', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
      browser: { startUrl: `${invited.origin}/`, allowedOrigins: [invited.origin] },
    });
    await current.openInvitation(invitation.url);
    const page = current.guest.page;
    await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
    await page.getByRole('button', { name: 'Enter', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Address', exact: true })).toHaveValue(`${invited.origin}/`, { timeout: 30_000 });

    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(0);
    // Страница владельца вернулась на свой адрес, а воркеры под клеткой наружу не выходят.
    await expect.poll(() => current.owner.evaluate(({ webContents }, url) => webContents.getAllWebContents().some(contents => contents.getURL() === url), `${owned.origin}/`), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(3000);
    expect(forbidden.sockets.size).toBe(0);

    // Переподключение гостя клетку не переключает: вкладки владельца не перезагружаются, хотя service worker запущен (G51b).
    await expect.poll(() => current.owner.evaluate(({ webContents }, url) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL() === url);
      return contents ? Object.keys(contents.session.serviceWorkers.getAllRunning()).length : 0;
    }, `${owned.origin}/`), { timeout: 20_000 }).toBeGreaterThan(0);
    const loads = (): number => owned.hits.filter(url => url === '/').length;
    const before = loads();
    let reconnected = 0;
    page.on('websocket', () => { reconnected++; });
    await page.reload();
    const enter = page.getByRole('button', { name: 'Enter', exact: true });
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    await expect(enter.or(address)).toBeVisible({ timeout: 30_000 });
    if (await enter.isVisible()) await enter.click();
    // Гость после перезагрузки видит первую вкладку панели — важно лишь, что она снова показана.
    await expect(address).toHaveValue(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 30_000 });
    expect(reconnected).toBeGreaterThan(0);
    await page.waitForTimeout(3000);
    expect(loads()).toBe(before);
    expect(forbidden.sockets.size).toBe(0);
  } finally {
    try { await demo?.close(); } finally { await Promise.all([forbidden.close(), owned.close(), invited.close()]); }
  }
});
