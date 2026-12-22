/** Сетевая клетка общего браузера по ссылке (G48): настоящий Electron, гостевая страница и временные HTTP-серверы. Только стенд. */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { createLink, enterBrowser, ownerBrowser, setBrowser } from './guest-link.js';

// The link holds its secret: it must never reach a Playwright artifact.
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

test('the shared browser reaches public sites and what the owner opened; the owner\'s earlier page is unloaded', async () => {
  test.setTimeout(180_000);
  const forbidden = await startSite();
  const turn = await startTurn();
  const owned = await startSite((request, response) => {
    if (request.url !== '/') return false;
    // Прямые соединения страницы: WebSocket и WebRTC по TCP на адрес, который участнику никто не открывал.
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
    demo = await startGuestDemo();
    // В узком окне панель лежит поверх чата и закрывает «Share».
    await demo.owner.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    const ref = await demo.session('Synthetic caged browser');
    const browser = ownerBrowser(demo, ref);

    // Без общего браузера владелец открывает любой адрес: страница держит соединение с третьим сервисом.
    await browser.open(`${owned.origin}/`);
    await browser.show();
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(1);
    await expect.poll(() => turn.sockets.size, { timeout: 20_000 }).toBeGreaterThan(0);

    const url = await createLink(demo.window, { browser: true });
    const page = await demo.person();
    await enterBrowser(page, url, 'Ann');
    // Прежняя страница владельца выгружена вместе со своими соединениями.
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(0);
    await expect.poll(() => turn.sockets.size, { timeout: 20_000 }).toBe(0);
    const before = forbidden.hits.length;

    // Та же страница в общей панели: прямые соединения наружу не выходят, свой источник открыт.
    await browser.open(`${owned.origin}/`);
    await browser.show();
    await expect.poll(() => browser.inPage(`${owned.origin}/`, probe(forbidden.origin, 'owner')), { timeout: 20_000 }).toBe(CAGED);
    const invitedPage = await browser.open(`${invited.origin}/`);

    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    const control = page.getByRole('button', { name: 'Control page', exact: true });
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    await expect(address).toHaveValue(`${invited.origin}/`, { timeout: 30_000 });
    const settle = async () => {
      await page.waitForTimeout(1500);
      await expect(control).toBeEnabled({ timeout: 20_000 });
    };
    await settle();
    expect(forbidden.sockets.size).toBe(0);
    expect(turn.sockets.size).toBe(0);

    const click = async (y: number): Promise<void> => {
      const box = (await image.boundingBox())!;
      const width = Number(await image.getAttribute('width'));
      const height = Number(await image.getAttribute('height'));
      await image.click({ position: { x: 100 * box.width / width, y: y * box.height / height } });
    };
    // Клик участника: подресурсы и WebSocket страницы.
    await click(40);
    await expect.poll(() => browser.inPage(`${invited.origin}/`, 'document.title'), { timeout: 20_000 }).toBe(CAGED);
    // Редирект разрешённого сайта на чужой локальный адрес.
    await settle();
    await click(140);
    await expect.poll(() => invited.hits.includes('/redirect'), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(1500);
    // Прямая ссылка на чужой локальный адрес.
    await browser.navigate(invitedPage, `${invited.origin}/`);
    await expect(address).toHaveValue(`${invited.origin}/`, { timeout: 20_000 });
    await settle();
    await click(240);
    await expect.poll(() => invited.hits.includes('/clicked-link'), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(1500);
    expect(forbidden.hits.slice(before)).toEqual([]);

    // Владелец сам открыл этот адрес — теперь он открыт профилю.
    await browser.navigate(invitedPage, `${forbidden.origin}/typed`);
    await expect.poll(() => forbidden.hits.includes('/typed'), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => browser.inPage(`${owned.origin}/`, probe(forbidden.origin, 'typed')), { timeout: 20_000 }).toBe(DIRECT);

    // Выключение: общие вкладки закрыты, прежняя вкладка владельца снова без клетки.
    await setBrowser(demo.window, false);
    await expect.poll(browser.urls, { timeout: 20_000 }).toEqual([`${owned.origin}/`]);
    await expect.poll(() => turn.sockets.size, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(() => forbidden.sockets.size, { timeout: 20_000 }).toBe(1);
    await expect(page.locator('.guest-browser')).toHaveCount(0, { timeout: 30_000 });
  } finally {
    try { await demo?.close(); } finally { await Promise.all([forbidden.close(), turn.close(), owned.close(), invited.close()]); }
  }
});

test('workers of a shared page stay inside the cage; a guest who comes back reloads no tab', async () => {
  test.setTimeout(180_000);
  const forbidden = await startSite();
  const socket = (tag: string) => `new WebSocket('${forbidden.origin.replace('http', 'ws')}/${tag}')`;
  const owned = await startSite((request, response) => {
    if (request.url === '/shared.js' || request.url === '/sw.js') {
      response.setHeader('Content-Type', 'text/javascript');
      // Свой запрос — след того, что воркер в самом деле работал.
      response.end(request.url === '/shared.js' ? `const held = ${socket('shared')}; fetch('/ran-shared'); onconnect = () => {};`
        : `const held = ${socket('service')}; fetch('/ran-service'); onactivate = event => event.waitUntil(clients.claim());`);
      return true;
    }
    if (request.url !== '/') return false;
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Owner workers</title><script>new SharedWorker('/shared.js'); navigator.serviceWorker.register('/sw.js')</script>`);
    return true;
  });
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo();
    const ref = await demo.session('Synthetic worker browser');
    const browser = ownerBrowser(demo, ref);
    const url = await createLink(demo.window, { browser: true });
    const page = await demo.person();
    await enterBrowser(page, url, 'Ann');
    await browser.open(`${owned.origin}/`);
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    await expect(address).toHaveValue(`${owned.origin}/`, { timeout: 30_000 });

    await expect.poll(() => owned.hits.includes('/ran-shared') && owned.hits.includes('/ran-service'), { timeout: 20_000 }).toBe(true);
    await page.waitForTimeout(3000);
    expect(forbidden.hits).toEqual([]);
    expect(forbidden.sockets.size).toBe(0);

    // Переподключение гостя клетку не переключает: вкладки не перезагружаются, хотя service worker запущен (G51b).
    await expect.poll(() => demo!.owner.evaluate(({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL() === target);
      return contents ? Object.keys(contents.session.serviceWorkers.getAllRunning()).length : 0;
    }, `${owned.origin}/`), { timeout: 20_000 }).toBeGreaterThan(0);
    const loads = (): number => owned.hits.filter(hit => hit === '/').length;
    const before = loads();
    let reconnected = 0;
    page.on('websocket', () => { reconnected++; });
    // Тот же браузер входит без имени и ссылки.
    await page.reload();
    await expect(address).toHaveValue(`${owned.origin}/`, { timeout: 30_000 });
    expect(reconnected).toBeGreaterThan(0);
    await page.waitForTimeout(3000);
    expect(loads()).toBe(before);
    expect(forbidden.sockets.size).toBe(0);
  } finally {
    try { await demo?.close(); } finally { await Promise.all([forbidden.close(), owned.close()]); }
  }
});
