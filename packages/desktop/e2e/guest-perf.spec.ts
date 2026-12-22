/**
 * Замер потока кадров гостя (G53a). Не регрессия: идёт только с `PARLEY_GUEST_PERF=1` и печатает таблицу этапов.
 * Владелец смотрит ту же страницу в панели браузера; участник ставит размер Desktop (1280×800), 5 секунд прокручивает,
 * затем 10 раз нажимает кнопку. Прогоны: без задержки и на участке участника 80 мс RTT и 20 Мбит/с, 150 мс и
 * 20 Мбит/с, 80 мс и 5 Мбит/с (G53c).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { startThrottleProxy } from './guest-throttle.js';
import { workKey as workKeyOf } from '../src/shared/work-keys.js';

test.skip(true, 'The browser is not offered over a session link yet');

// Invitations and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });
test.skip(process.env.PARLEY_GUEST_PERF !== '1', 'Measurement only: set PARLEY_GUEST_PERF=1');

const SCROLL_MS = 5_000;
const CLICKS = 10;
type Line = Record<string, unknown> & { at: string; pageId?: string; seq?: number; type?: string };
type OwnerWindow = typeof globalThis & {
  parley: { browser: { pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }> } };
};
type GuestWindow = typeof globalThis & { parleyGuestPerf(entry: Line): void; perfLines: Line[]; perfDowns: number[] };

/** Плотная страница: кадр JPEG q80 выходит порядка настоящего сайта, а не белого листа. */
async function startSite() {
  const words = ['panel', 'report', 'invoice', 'delivery', 'status', 'customer', 'total', 'update', 'review', 'schedule', 'account', 'export'];
  const text = (seed: number, count: number) => Array.from({ length: count }, (_, n) => words[(seed * 7 + n * 5 + (n % 3)) % words.length]).join(' ');
  const cards = Array.from({ length: 600 }, (_, n) => `<article style="background:hsl(${(n * 47) % 360} 55% 92%);border-left:12px solid hsl(${(n * 47) % 360} 60% 45%)"><h3>#${1000 + n} ${text(n, 2)}</h3><p>${text(n + 1, 6)}</p><b>${(n * 7919) % 100000}</b></article>`).join('');
  const html = `<!doctype html><title>Synthetic dense page</title><style>body{margin:0;font:13px system-ui;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:8px}article{padding:6px 8px;border-radius:6px}h3,p{margin:2px 0}article{min-height:84px}#hit{position:fixed;left:0;top:0;width:320px;height:120px;font-size:32px}</style>
<button id="hit">count 0</button>${cards}<script>window.perfClicks=[];const b=document.getElementById('hit');b.onpointerdown=()=>{perfClicks.push(performance.timeOrigin+performance.now());b.textContent='count '+perfClicks.length;b.style.background='hsl('+perfClicks.length*67+' 80% 60%)'};</script>`;
  const server = createServer((_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(html);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

const percentile = (values: number[], share: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]! : Number.NaN;
};
const cell = (values: number[]) => values.length ? `${percentile(values, 0.5).toFixed(1)} / ${percentile(values, 0.95).toFixed(1)}` : 'not measured';

/** Этап — разность двух отметок одного кадра. */
const frameStages: Array<[string, string, string]> = [
  ['1. wait for previous ack (Desktop)', 'p.capture', 'p.flush'],
  ['2. Desktop authorize (Host)', 'p.flush', 'p.authorized'],
  ['3. decode, resize, encode (Desktop)', 'p.authorized', 'p.encoded'],
  ['4. link queue (Desktop)', 'l.queued', 'l.start'],
  ['5. link verify (Host)', 'l.start', 'l.verified'],
  ['6. Desktop to Bridge socket', 'l.verified', 'b.arrived'],
  ['7. Bridge queue', 'b.arrived', 'b.start'],
  ['8. Bridge chunks: checks, seal, send', 'b.start', 'b.sent'],
  ['9. Relay and network to guest', 'b.sent', 'g.arrive'],
  ['10. guest decode', 'g.arrive', 'g.decoded'],
  ['11. guest draw (rAF)', 'g.decoded', 'g.drawn'],
  ['12. guest paint (rAF)', 'g.drawn', 'g.shown'],
  ['total: capture to shown', 'p.capture', 'g.shown'],
  ['ack: guest to Bridge', 'g.shown', 'ab.arrived'],
  ['ack: Bridge queue', 'ab.arrived', 'ab.start'],
  ['ack: Bridge checks (Host)', 'ab.start', 'ab.out'],
  ['ack: link queue and verify', 'ab.out', 'al.verified'],
  ['ack: to presenter', 'al.verified', 'a.t'],
  ['ack: total, shown to presenter', 'g.shown', 'a.t'],
  ['full cycle: capture to ack', 'p.capture', 'a.t'],
];
const bridgeParts = ['checkMs', 'sealMs', 'writeMs'];

function report(lines: Line[], scroll: [number, number], downs: number[], clicks: number[], ownerDpr: number, reencode: number[]) {
  const frames = new Map<string, Record<string, unknown>>();
  const slot: Record<string, string> = { 'presenter.frame': 'p', 'link.frame': 'l', 'bridge.frame': 'b', 'presenter.ack': 'a', 'guest.arrive': 'g.arrive', 'guest.decoded': 'g.decoded', 'guest.drawn': 'g.drawn', 'guest.shown': 'g.shown' };
  const pageId = lines.find(line => line.at === 'presenter.frame')!.pageId!;
  const put = (seq: number, key: string, value: unknown) => {
    const frame = frames.get(`${seq}`) ?? {};
    frames.set(`${seq}`, frame);
    frame[key] = value;
  };
  for (const line of lines) {
    if ((line.at === 'bridge.command' || line.at === 'link.command') && line.type === 'browser.ack') {
      for (const [key, value] of Object.entries(line)) put(line.seq!, `${line.at === 'bridge.command' ? 'ab' : 'al'}.${key}`, value);
      continue;
    }
    const name = slot[line.at];
    if (name === undefined || line.pageId !== pageId) continue;
    if (name.startsWith('g.')) put(line.seq!, name, line.t);
    else for (const [key, value] of Object.entries(line)) put(line.seq!, `${name}.${key}`, value);
  }
  const all = [...frames.values()];
  // Пока шла проверка, снимок мог смениться более новым: ожидание у такого кадра нулевое.
  for (const row of all) if (typeof row['p.flush'] === 'number' && typeof row['p.capture'] === 'number') row['p.flush'] = Math.max(row['p.flush'], row['p.capture']);
  const number = (value: unknown): value is number => typeof value === 'number';
  const span = (rows: Array<Record<string, unknown>>, from: string, to: string) => rows.flatMap(row => number(row[from]) && number(row[to]) ? [row[to] - row[from]] : []);
  const within = (value: unknown, from: number, to: number) => number(value) && value >= from && value <= to;
  const scrolled = all.filter(row => within(row['p.capture'], scroll[0], scroll[1]));
  const clicked = all.filter(row => within(row['p.capture'], downs[0] ?? Infinity, Infinity));
  const wheel = lines.filter(line => line.at === 'link.command' && line.type === 'browser.input' && within(line.arrived, scroll[0], scroll[1] + 500));
  const shownTimes = all.map(row => row['g.shown']).filter(value => within(value, scroll[0], scroll[1])).map(Number).sort((a, b) => a - b);
  const gaps = shownTimes.slice(1).map((value, n) => value - shownTimes[n]!);
  const count = (at: string) => lines.filter(line => line.at === at && within(line.t, scroll[0], scroll[1])).length;
  const clickShown = downs.flatMap((down, n) => {
    const at = clicks[n];
    const frame = at === undefined ? undefined : all.filter(row => number(row['p.capture']) && number(row['g.shown']) && row['p.capture'] >= at).sort((a, b) => Number(a['g.shown']) - Number(b['g.shown']))[0];
    return frame ? [{ toPage: at! - down, toShown: Number(frame['g.shown']) - down }] : [];
  });
  const commands = (at: string, type: string, from: string, to: string) => span(lines.filter(line => line.at === at && line.type === type), from, to);
  return [
    `| Stage (ms, median / p95) | scroll, ${scrolled.length} frames | clicks, ${clicked.length} frames |`,
    '| --- | --- | --- |',
    ...frameStages.map(([name, from, to]) => `| ${name} | ${cell(span(scrolled, from, to))} | ${cell(span(clicked, from, to))} |`),
    ...[...bridgeParts.map(part => [`8a. of which Bridge ${part} per frame`, `b.${part}`]), ['chunks per frame', 'b.chunks'], ['bytes per frame (sent to guest)', 'p.bytes'], ['bytes per frame (screencast source)', 'p.sourceBytes']]
      .map(([name, key]) => `| ${name} | ${cell(scrolled.map(row => row[key!]).filter(number))} | ${cell(clicked.map(row => row[key!]).filter(number))} |`),
    '',
    '| Run value (scroll unless named) | median / p95 or count |',
    '| --- | --- |',
    `| owner window devicePixelRatio | ${ownerDpr} |`,
    `| re-encode 2560x1600 -> 1280x800, separate probe in Desktop main | ${cell(reencode)} |`,
    `| frames sent by presenter -> sent by link -> shown to guest | ${scrolled.length} -> ${scrolled.filter(row => number(row['l.sent'])).length} -> ${scrolled.filter(row => number(row['g.shown'])).length} |`,
    `| captured frames per second | ${(count('presenter.capture') / (SCROLL_MS / 1000)).toFixed(1)} |`,
    `| guest shown frames per second | ${(shownTimes.length / (SCROLL_MS / 1000)).toFixed(1)} |`,
    `| gap between shown frames | ${cell(gaps)} |`,
    // Задержка не должна расти за время прогона (G53c): очередь в сети накапливалась бы ко второй половине.
    `| capture to shown, first / second half of the scroll | ${[0, 1].map(half => cell(span(scrolled.filter(row => within(row['p.capture'], scroll[0] + half * SCROLL_MS / 2, scroll[0] + (half + 1) * SCROLL_MS / 2)), 'p.capture', 'g.shown'))).join(' then ')} |`,
    `| input wheel: Bridge queue+checks | ${cell(commands('bridge.command', 'browser.input', 'arrived', 'out'))} |`,
    `| input: link queue+verify | ${cell(commands('link.command', 'browser.input', 'arrived', 'verified'))} |`,
    `| input: Desktop presenter runs the command | ${cell(commands('link.command', 'browser.input', 'verified', 'done'))} |`,
    `| wheel commands done, last one after scroll end (ms) | ${wheel.length}, ${wheel.length ? Math.round(Math.max(...wheel.map(line => Number(line.done))) - scroll[1]) : 'not measured'} |`,
    `| click: guest press to page (${clickShown.length} clicks) | ${cell(clickShown.map(value => value.toPage))} |`,
    `| click: guest press to shown | ${cell(clickShown.map(value => value.toShown))} |`,
    `| ack timeouts | ${lines.filter(line => line.at === 'presenter.ackTimeout').length} |`,
    `| negative stage values | ${frameStages.reduce((total, [, from, to]) => total + span(all, from, to).filter(value => value < -1).length, 0)} |`,
  ].join('\n');
}

const shaped = (rttMs: number, mbit: number) => ({ name: `${rttMs} ms RTT, ${mbit} Mbit/s`, throttle: { rttMs, bitsPerSecond: mbit * 1_000_000 } });
for (const network of [{ name: 'unthrottled', throttle: null }, shaped(80, 20), shaped(150, 20), shaped(80, 5)]) {
  test(`guest frame stream: ${network.name}`, async () => {
    test.setTimeout(240_000);
    const site = await startSite();
    const proxy = network.throttle ? await startThrottleProxy(network.throttle) : undefined;
    let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
    try {
      demo = await startGuestDemo({ headless: true, cabinet: false, ...(proxy ? { proxy: proxy.url } : {}) });
      const current = demo;
      const guest = current.guest.page;
      await guest.setViewportSize({ width: 1600, height: 1100 });
      await current.guest.context.addInitScript(() => {
        const target = globalThis as GuestWindow;
        target.perfLines = [];
        target.perfDowns = [];
        target.parleyGuestPerf = entry => { target.perfLines.push(entry); };
        addEventListener('pointerdown', () => { target.perfDowns.push(performance.timeOrigin + performance.now()); }, { capture: true });
      });
      const ref = await current.stand.prepare({ label: 'Synthetic measurement' });
      const owner = await current.owner.firstWindow();
      owner.setDefaultTimeout(20_000);
      await current.owner.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
      const workKey = workKeyOf(ref.projectPath, ref.workId);
      const owned = `session:${ref.sessionId}`;
      await owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' }).locator('[data-work-title]').click();
      await owner.locator(`[data-session-id="${ref.sessionId}"]`).first().click();
      const opened = await owner.evaluate(
        ([key, panelOwner, url]) => (globalThis as OwnerWindow).parley.browser.pageOpen(key!, panelOwner!, { id: 'bp-aaaaaa', url: url! }),
        [workKey, owned, `${site.origin}/`] as const,
      );
      expect(opened.ok).toBe(true);
      const panel = owner.locator(`[data-testid="browser-panel"][data-panel-owner="${owned}"]`);
      if (!(await panel.isVisible())) await owner.getByRole('button', { name: /^(Browser|Браузер)$/ }).first().click();
      await expect(panel.locator('[data-testid="mirror-canvas"]:visible')).toHaveCount(1, { timeout: 20_000 });

      const invitation = await current.stand.rpc('guest.invite.create', {
        ref, guestName: 'Synthetic measuring guest', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
        browser: { allowedOrigins: [site.origin] },
      });
      await current.openInvitation(invitation.url);
      await expect.poll(() => guest.evaluate(() => window.location.hash === '')).toBe(true);
      await guest.getByRole('button', { name: 'Enter', exact: true }).click();
      const control = guest.getByRole('button', { name: 'Control page', exact: true });
      await expect(control).toBeEnabled({ timeout: 30_000 });
      await guest.waitForTimeout(1500);
      await guest.getByRole('combobox', { name: 'Viewport', exact: true }).selectOption('desktop');
      const image = guest.getByRole('img', { name: 'Remote page', exact: true });
      await expect.poll(() => image.evaluate(node => `${(node as HTMLCanvasElement).width}x${(node as HTMLCanvasElement).height}`), { timeout: 30_000 }).toBe('1280x800');
      await guest.waitForTimeout(2000);
      await expect(control).toBeEnabled();

      const box = (await image.boundingBox())!;
      const scale = box.width / 1280;
      await image.hover({ position: { x: box.width / 2, y: box.height / 2 } });
      const scrollStart = Date.now();
      // Трекпад: событие каждые 16 мс, не дожидаясь страницы.
      const wheels: Promise<void>[] = [];
      for (let index = 0; Date.now() - scrollStart < SCROLL_MS; index++) {
        wheels.push(guest.mouse.wheel(0, 24));
        const ahead = scrollStart + (index + 1) * 16 - Date.now();
        if (ahead > 0) await guest.waitForTimeout(ahead);
      }
      const scrollEnd = Date.now();
      await Promise.all(wheels);
      await guest.waitForTimeout(3000);
      await guest.evaluate(() => { (globalThis as GuestWindow).perfDowns.length = 0; });
      for (let index = 0; index < CLICKS; index++) {
        await image.click({ position: { x: 100 * scale, y: 60 * scale } });
        await guest.waitForTimeout(800);
      }
      await guest.waitForTimeout(1500);

      const recorded = await guest.evaluate(() => ({ lines: (globalThis as GuestWindow).perfLines, downs: (globalThis as GuestWindow).perfDowns }));
      const clicks = await current.owner.evaluate(async ({ webContents }, url) => {
        const contents = webContents.getAllWebContents().find(value => value.getURL() === url);
        return contents ? await contents.executeJavaScript('window.perfClicks') as number[] : [];
      }, `${site.origin}/`);
      const lines = [...(await readFile(path.join(current.stand.home, 'guest-perf.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Line), ...recorded.lines];
      await writeFile(test.info().outputPath('guest-perf.jsonl'), lines.map(line => JSON.stringify(line)).join('\n'));
      const ownerDpr = await owner.evaluate(() => devicePixelRatio);
      // На стенде снимок совпадает с размером участника, и ветка пересжатия не идёт: её цена — той же цепочкой на кадре 2×.
      const reencode = await current.owner.evaluate(async ({ nativeImage, webContents }, url) => {
        const contents = webContents.getAllWebContents().find(value => value.getURL() === url);
        if (!contents) return [];
        const source = (await contents.capturePage()).resize({ width: 2560, height: 1600 }).toJPEG(80);
        return Array.from({ length: 20 }, () => {
          const started = performance.now();
          nativeImage.createFromBuffer(source).resize({ width: 1280, height: 800, quality: 'good' }).toJPEG(80);
          return performance.now() - started;
        });
      }, `${site.origin}/`);
      console.log(`\nGuest frame stream, ${network.name}\n${report(lines, [scrollStart, scrollEnd], recorded.downs, clicks, ownerDpr, reencode)}\n`);
      expect(lines.filter(line => line.at === 'guest.shown').length).toBeGreaterThan(0);
      expect(clicks.length).toBe(CLICKS);
    } finally {
      try { await demo?.close(); } finally { await proxy?.close(); await site.close(); }
    }
  });
}
