/** Общий браузер гостевой сессии (G47b): участник видит и ведёт те же страницы, что панель владельца. Только стенд. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { workKey as workKeyOf } from '../src/shared/work-keys.js';

test.skip(true, 'The browser is not offered over a session link yet');

// Invitations and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

async function startSite() {
  const server = createServer((request, response) => {
    const name = request.url === '/next' ? 'Next page' : request.url === '/guest' ? 'Guest page' : 'Start page';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>${name}</title><body style="margin:0"><a href="/next" style="position:fixed;top:0;left:0;width:100%;height:200px;background:#dde">next</a>${'<p>Synthetic row</p>'.repeat(500)}</body>`);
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

type GuestWindow = typeof globalThis & { frameArrivals: number[]; parleyGuestPerf(entry: { at: string; t: number }): void };
interface Snapshot { panels: Record<string, { pages: Array<{ id: string; url: string }> }> }
type OwnerWindow = typeof globalThis & {
  parley: { browser: { pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }>; pagesOf(workKey: string): Promise<Snapshot> } };
};

test('the guest shares the pages of the owner panel; revocation leaves them to the owner', async () => {
  test.setTimeout(180_000);
  const site = await startSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo({ headless: true, cabinet: false });
    const current = demo;
    const ref = await current.stand.prepare({ label: 'Synthetic shared browser' });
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

    const ownerUrls = async (): Promise<string[]> =>
      ((await owner.evaluate((key) => (globalThis as OwnerWindow).parley.browser.pagesOf(key), workKey)).panels[owned]?.pages ?? []).map(page => page.url);
    const inPage = (path: string, code: string) => current.owner.evaluate(async ({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL() === target.url);
      return contents ? await contents.executeJavaScript(target.code) as number | string | null : null;
    }, { url: site.origin + path, code });

    // Без начального адреса участник видит уже открытую вкладку владельца и её кадр.
    const invitation = await current.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic shared guest', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
      browser: { allowedOrigins: [site.origin] },
    });
    // Отметки прихода кадров (только стенд): по ним видно, когда поток остановился после отзыва.
    await current.guest.context.addInitScript(() => {
      const target = globalThis as GuestWindow;
      target.frameArrivals = [];
      target.parleyGuestPerf = entry => { if (entry.at === 'guest.arrive') target.frameArrivals.push(entry.t); };
    });
    await current.openInvitation(invitation.url);
    const page = current.guest.page;
    await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
    await page.getByRole('button', { name: 'Enter', exact: true }).click();
    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    const control = page.getByRole('button', { name: 'Control page', exact: true });
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    await expect(control).toBeEnabled({ timeout: 30_000 });
    await expect(address).toHaveValue(`${site.origin}/`);
    await expect(page.getByRole('tab', { name: 'Start page' })).toHaveCount(1);
    // Fit участника задаёт общий размер: дожидаемся новой геометрии.
    await page.waitForTimeout(1500);
    await expect(control).toBeEnabled();

    // Прокрутка участника — прокрутка страницы панели.
    await image.hover({ position: { x: 60, y: 60 } });
    await page.mouse.wheel(0, 400);
    await expect.poll(() => inPage('/', 'scrollY'), { timeout: 20_000 }).toBeGreaterThan(0);

    // Переход по ссылке: у владельца тот же адрес.
    await image.click({ position: { x: 60, y: 30 } });
    await expect(address).toHaveValue(`${site.origin}/next`, { timeout: 20_000 });
    await expect.poll(ownerUrls, { timeout: 20_000 }).toEqual([`${site.origin}/next`]);
    await expect(panel.getByRole('tab', { name: /Next page/ })).toHaveCount(1);

    // Новая вкладка участника появляется в панели владельца.
    await expect(control).toBeEnabled();
    await address.fill(`${site.origin}/guest`);
    await page.getByRole('button', { name: 'New tab', exact: true }).click();
    await expect.poll(ownerUrls, { timeout: 20_000 }).toEqual([`${site.origin}/next`, `${site.origin}/guest`]);
    await expect(panel.getByRole('tab', { name: /Guest page/ })).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByRole('tab', { name: 'Guest page' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await expect(control).toBeEnabled({ timeout: 20_000 });

    // Отзыв посреди непрерывной прокрутки: кадры приходят не дольше 250 мс после него и больше не приходят.
    const arrivals = () => page.evaluate(() => (globalThis as GuestWindow).frameArrivals);
    await image.hover({ position: { x: 60, y: 60 } });
    let scrolling = true;
    const scroll = (async () => {
      for (let step = 0; scrolling; step++) {
        // Туда и обратно: страница движется всё время, пока идёт проверка.
        await page.mouse.wheel(0, Math.floor(step / 40) % 2 ? -40 : 40);
        await page.waitForTimeout(16);
      }
    })();
    const before = (await arrivals()).length;
    await expect.poll(async () => (await arrivals()).length - before, { timeout: 20_000 }).toBeGreaterThan(10);

    // Отзыв закрывает браузер участника; вкладки владельца остаются и работают.
    await current.stand.rpc('guest.invite.revoke', { ref });
    const revokedAt = Date.now();
    await page.waitForTimeout(1500);
    scrolling = false;
    await scroll;
    const late = (await arrivals()).map(at => at - revokedAt);
    expect(Math.max(...late)).toBeLessThanOrEqual(250);
    await expect(page.getByRole('status').filter({ hasText: /^Access closed$/ })).toBeVisible({ timeout: 15_000 });
    expect(await ownerUrls()).toEqual([`${site.origin}/next`, `${site.origin}/guest`]);
    expect(await inPage('/guest', 'document.title')).toBe('Guest page');
    await panel.getByRole('tab', { name: /Next page/ }).click();
    await expect(panel.locator('[data-testid="mirror-canvas"]:visible')).toHaveCount(1, { timeout: 20_000 });
  } finally {
    try { await demo?.close(); } finally { await site.close(); }
  }
});
