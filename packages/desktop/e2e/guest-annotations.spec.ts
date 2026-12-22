/**
 * Аннотации гостя как в Parley (G50a): метки участника и владельца на одной общей странице, прокрутка, «Добавить в чат»
 * файлом владельца со снимком. Только стенд; `PARLEY_GUEST_SHOTS` — куда положить снимки гостевой страницы и вложения.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { workPaths } from '@parley/core';
import { startGuestDemo } from './guest-demo.js';
import { createLink, enterBrowser, log, ownerBrowser, ownerChat, send } from './guest-link.js';

// The link holds its secret: it must never reach a Playwright artifact.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

const target = (id: string, top: number, label: string) =>
  `<button id="${id}" onclick="window.clicks.push('${id}')" style="position:absolute;left:30px;top:${top}px;width:180px;height:40px">${label}</button>`;

async function startSite() {
  const server = createServer((_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Marks page</title><body style="margin:0;background:#fff"><script>window.clicks=[]</script>${
      target('counter', 30, 'Counter')}${target('first', 100, 'First target')}${target('second', 170, 'Second target')}${target('owner', 240, 'Owner target')
    }<div style="height:3000px"></div></body>`);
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

test('the guest marks the shared page like the owner does and adds the marks to the chat', async () => {
  test.setTimeout(180_000);
  const site = await startSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo();
    const current = demo;
    const owner = demo.window;
    await demo.owner.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    const ref = await demo.session('Synthetic annotations');
    const browser = ownerBrowser(demo, ref);

    const url = await createLink(owner, { browser: true });
    const page = await demo.person();
    await page.setViewportSize({ width: 1280, height: 900 });
    await enterBrowser(page, url, 'Ann');
    await browser.open(`${site.origin}/`);
    await browser.show();
    const panel = browser.panel;
    const mirror = panel.locator('[data-testid="mirror-canvas"]:visible');
    await expect(mirror).toHaveCount(1, { timeout: 20_000 });

    const inSite = <T,>(code: string, world = 0) => browser.inPage(`${site.origin}/`, code, world) as Promise<T>;
    const clicks = () => inSite<string[]>('window.clicks');
    const marks = async () => ({ owner: await inSite<number>('globalThis.__parleyAnnotate?.count() ?? 0', 1001), guest: await inSite<number>('globalThis.__parleyAnnotate?.count() ?? 0', 1002) });

    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    const control = page.getByRole('button', { name: 'Control page', exact: true });
    await expect(control).toBeEnabled({ timeout: 30_000 });
    // Fit участника задаёт общий размер: дожидаемся новой геометрии.
    await page.waitForTimeout(1500);
    await expect(control).toBeEnabled();

    type Box = { x: number; y: number; width: number; height: number; view: number };
    const rectOf = (id: string) => inSite<Box>(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, view: innerWidth }; })()`);
    /** Точка элемента страницы на кадре участника или в зеркале владельца. */
    const at = async (locator: typeof image, id: string) => {
      const [rect, box] = [await rectOf(id), (await locator.boundingBox())!];
      const scale = box.width / rect.view;
      return { x: box.x + (rect.x + rect.width / 2) * scale, y: box.y + (rect.y + rect.height / 2) * scale };
    };
    /** Цвет пикселя кадра участника в точке страницы. */
    const pixel = async (x: number, y: number) => {
      const { view } = await rectOf('first');
      return image.evaluate((canvas, point) => {
        const node = canvas as HTMLCanvasElement;
        const scale = node.width / point.view;
        return [...node.getContext('2d')!.getImageData(Math.round(point.x * scale), Math.round(point.y * scale), 1, 1).data.slice(0, 3)];
      }, { x, y, view });
    };
    const near = (color: readonly number[], expected: readonly number[]) => color.every((value, i) => Math.abs(value - expected[i]!) < 60);
    const VIOLET = [124, 58, 237], AMBER = [245, 158, 11];
    // Кружок номера участника — на правом верхнем углу элемента, владельца — на левом; точка левее белой цифры.
    const guestBadge = async (id: string) => { const r = await rectOf(id); return pixel(r.x + r.width - 8, r.y); };
    const ownerBadge = async (id: string) => { const r = await rectOf(id); return pixel(r.x + 3, r.y - 3); };

    await page.getByRole('button', { name: 'Annotate', exact: true }).click();
    for (const [n, id, comment] of [[1, 'first', 'Synthetic first mark'], [2, 'second', 'Synthetic second mark']] as const) {
      const point = await at(image, id);
      await page.mouse.move(point.x, point.y);
      await page.mouse.click(point.x, point.y);
      const field = page.getByRole('textbox', { name: `Comment for annotation ${n}`, exact: true });
      await field.fill(comment);
      await field.press('Enter');
      await expect(field).toHaveCount(0);
    }
    await expect(page.getByRole('button', { name: '2 annotations' })).toBeVisible();
    await expect.poll(marks).toEqual({ owner: 0, guest: 2 });
    // Клики режима участника на страницу не идут.
    expect(await clicks()).toEqual([]);

    // Участник всё ещё в Annotate: клик владельца доходит до страницы и меткой участника не становится.
    const counter = await at(mirror, 'counter');
    await owner.mouse.click(counter.x, counter.y);
    await expect.poll(clicks, { timeout: 15_000 }).toEqual(['counter']);
    await expect.poll(marks).toEqual({ owner: 0, guest: 2 });
    await expect(page.getByRole('textbox', { name: /^Comment for annotation/ })).toHaveCount(0);

    await panel.getByRole('button', { name: /^(Annotate|Аннотации)$/ }).click();
    await owner.waitForTimeout(500);
    const own = await at(mirror, 'owner');
    await owner.mouse.click(own.x, own.y);
    const ownerField = owner.getByRole('textbox', { name: /^(Comment for annotation 1|Комментарий к аннотации 1)$/ });
    await ownerField.fill('Synthetic owner mark');
    await ownerField.press('Enter');
    await expect.poll(marks, { timeout: 15_000 }).toEqual({ owner: 1, guest: 2 });
    expect(await clicks()).toEqual(['counter']);

    // Обе пачки видны участнику в кадре.
    await expect.poll(async () => near(await guestBadge('first'), VIOLET) && near(await guestBadge('second'), VIOLET), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => near(await ownerBadge('owner'), AMBER), { timeout: 20_000 }).toBe(true);

    // Прокрутка участника в режиме идёт на страницу: метки остаются у своих элементов в кадре.
    const before = await rectOf('first');
    await image.hover({ position: { x: 300, y: 60 } });
    await page.mouse.wheel(0, 60);
    await expect.poll(() => inSite<number>('scrollY'), { timeout: 20_000 }).toBeGreaterThan(30);
    expect((await rectOf('first')).y).toBeLessThan(before.y - 30);
    await expect.poll(async () => near(await guestBadge('first'), VIOLET) && near(await guestBadge('second'), VIOLET), { timeout: 20_000 }).toBe(true);

    const shots = process.env.PARLEY_GUEST_SHOTS ?? test.info().outputPath();
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, 'guest-1280x900.png') });

    // Другой размер — новая геометрия: лоток остаётся, метки перерисованы на тех же элементах.
    await page.setViewportSize({ width: 800, height: 600 });
    await page.waitForTimeout(1500);
    await expect(control).toBeEnabled({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: '2 annotations' })).toBeVisible();
    await expect.poll(async () => near(await guestBadge('second'), VIOLET), { timeout: 20_000 }).toBe(true);
    await page.screenshot({ path: path.join(shots, 'guest-800x600.png') });

    await page.getByRole('button', { name: 'Add to chat', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Remove annotations-.*\.md$/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Remove browser-screenshot.png', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '2 annotations' })).toHaveCount(0);
    await expect.poll(marks, { timeout: 15_000 }).toEqual({ owner: 1, guest: 0 });
    await send(page, 'Synthetic annotations report');
    await expect(log(page)).toContainText('Reply to Ann: Synthetic annotations report', { timeout: 60_000 });
    await expect(ownerChat(owner).locator('[data-guest-author]').filter({ hasText: 'Synthetic annotations report' })).toContainText('Guest · Ann');

    // Файлы участника лежат в папке работы: Markdown и один снимок.
    const links = path.join(workPaths(current.projectPath, current.workId).dir, 'link-attachments');
    const [linkId] = await readdir(links);
    const names = await readdir(path.join(links, linkId!));
    expect(names.map(name => path.extname(name)).sort()).toEqual(['.png', '.txt']);
    const text = await readFile(path.join(links, linkId!, names.find(name => name.endsWith('.txt'))!), 'utf8');
    const screenshot = await readFile(path.join(links, linkId!, names.find(name => name.endsWith('.png'))!));
    expect([...screenshot.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    await writeFile(path.join(shots, 'annotations.md'), text);
    await writeFile(path.join(shots, 'annotations.png'), screenshot);
    expect(text).toMatch(/^# Page annotations/);
    expect(text).toContain('## 1. button-first\n> Synthetic first mark');
    expect(text).toContain('## 2. button-second\n> Synthetic second mark');
    expect(text.match(/\{\{parley:screenshot\}\}/g)).toHaveLength(1);
    expect(text).not.toContain('Synthetic owner mark');
  } finally {
    try { await demo?.close(); } finally { await site.close(); }
  }
});
