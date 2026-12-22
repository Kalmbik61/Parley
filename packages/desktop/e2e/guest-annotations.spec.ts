/**
 * Аннотации гостя как в Parley (G50a): метки участника и владельца на одной общей странице, прокрутка, «Добавить в чат»
 * файлом владельца со снимком. Только стенд; `PARLEY_GUEST_SHOTS` — куда положить снимки гостевой страницы и вложения.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { startGuestDemo } from './guest-demo.js';
import { workKey as workKeyOf } from '../src/shared/work-keys.js';

test.skip(true, 'The browser is not offered over a session link yet');

// Invitations and tab credentials must never enter Playwright artifacts.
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

type OwnerWindow = typeof globalThis & {
  parley: { browser: { pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }> } };
};

test('the guest marks the shared page like the owner does and adds the marks to the chat', async () => {
  test.setTimeout(180_000);
  const site = await startSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo({ headless: true, cabinet: false });
    const current = demo;
    const ref = await current.stand.prepare({ label: 'Synthetic annotations' });
    const owner = await current.owner.firstWindow();
    owner.setDefaultTimeout(20_000);
    await current.owner.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    const workKey = workKeyOf(ref.projectPath, ref.workId);
    const owned = `session:${ref.sessionId}`;

    await owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' }).locator('[data-work-title]').click();
    await owner.locator(`[data-session-id="${ref.sessionId}"]`).first().click();
    await owner.evaluate(
      ([key, panelOwner, url]) => (globalThis as OwnerWindow).parley.browser.pageOpen(key!, panelOwner!, { id: 'bp-aaaaaa', url: url! }),
      [workKey, owned, `${site.origin}/`] as const,
    );
    const panel = owner.locator(`[data-testid="browser-panel"][data-panel-owner="${owned}"]`);
    if (!(await panel.isVisible())) await owner.getByRole('button', { name: /^(Browser|Браузер)$/ }).first().click();
    const mirror = panel.locator('[data-testid="mirror-canvas"]:visible');
    await expect(mirror).toHaveCount(1, { timeout: 20_000 });

    const inSite = <T,>(code: string, world = 0) => current.owner.evaluate(async ({ webContents }, request) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL() === request.url);
      if (!contents) return null;
      return (request.world === 0 ? await contents.executeJavaScript(request.code) : await contents.executeJavaScriptInIsolatedWorld(request.world, [{ code: request.code }])) as unknown;
    }, { url: `${site.origin}/`, code, world }) as Promise<T>;
    const clicks = () => inSite<string[]>('window.clicks');
    const marks = async () => ({ owner: await inSite<number>('globalThis.__parleyAnnotate?.count() ?? 0', 1001), guest: await inSite<number>('globalThis.__parleyAnnotate?.count() ?? 0', 1002) });

    const invitation = await current.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic annotator', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
      browser: { allowedOrigins: [site.origin] },
    });
    const page = current.guest.page;
    await page.setViewportSize({ width: 1280, height: 900 });
    await current.openInvitation(invitation.url);
    await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
    await page.getByRole('button', { name: 'Enter', exact: true }).click();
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
    await expect(page.getByRole('button', { name: /^Preview annotations-.*\.md$/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Preview browser-screenshot.png', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '2 annotations' })).toHaveCount(0);
    await expect.poll(marks, { timeout: 15_000 }).toEqual({ owner: 1, guest: 0 });
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Synthetic annotations report');
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    const report = async () => {
      const history = await current.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
      return history.type === 'chat.history' ? history.messages.find(message => message.text === 'Synthetic annotations report') : undefined;
    };
    await expect.poll(async () => (await report())?.attachmentIds.length, { timeout: 30_000 }).toBe(2);
    const files = createGuestAttachments(message => current.stand.rpc('guest.chat.request', { ref, message }));
    const materials = await Promise.all((await report())!.attachmentIds.map(id => files.get(id)));
    const markdown = materials.find(value => value.mime === 'text/plain')!;
    const screenshot = materials.find(value => value.mime === 'image/png')!;
    expect(markdown.screenshotId).toBe(screenshot.attachmentId);
    expect([...screenshot.data.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const text = new TextDecoder().decode(markdown.data);
    await writeFile(path.join(shots, 'annotations.md'), text);
    await writeFile(path.join(shots, 'annotations.png'), screenshot.data);
    expect(text).toMatch(/^# Page annotations/);
    expect(text).toContain('## 1. button-first\n> Synthetic first mark');
    expect(text).toContain('## 2. button-second\n> Synthetic second mark');
    expect(text.match(/\{\{parley:screenshot\}\}/g)).toHaveLength(1);
    expect(text).not.toContain('Synthetic owner mark');
  } finally {
    try { await demo?.close(); } finally { await site.close(); }
  }
});
