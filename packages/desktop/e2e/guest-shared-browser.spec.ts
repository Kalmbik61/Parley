/**
 * The shared browser of a session link: what the owner had open stays out of sight, the guest sees and drives the tabs
 * opened after the browser was switched on, and everything comes back when it is switched off.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';
import { closeShare, createLink, enter, openShare, ownerBrowser, setBrowser, status } from './guest-link.js';

// The link holds its secret: it must never reach a Playwright artifact.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

/** `/private` signs the visitor in; every request is remembered with the cookie it came with. */
async function startSite() {
  const hits: Array<{ path: string; cookie: string }> = [];
  const server = createServer((request, response) => {
    hits.push({ path: request.url!, cookie: request.headers.cookie ?? '' });
    const name = request.url === '/next' ? 'Next page' : request.url === '/guest' ? 'Guest page' : request.url === '/private' ? 'Private page' : 'Start page';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/private') response.setHeader('Set-Cookie', 'owner_login=synthetic; Path=/');
    response.end(`<!doctype html><title>${name}</title><body style="margin:0"><a href="/next" style="position:fixed;top:0;left:0;width:100%;height:200px;background:#dde">next</a>${'<p>Synthetic row</p>'.repeat(500)}</body>`);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

type GuestWindow = typeof globalThis & { frameArrivals: number[]; parleyGuestPerf(entry: { at: string; t: number }): void };

test('the shared browser shows a guest only what was opened after it was switched on, and gives the tabs back', async () => {
  test.setTimeout(240_000);
  // Two ports: the one the owner had open before is a site the guest is never let into.
  const earlier = await startSite();
  const site = await startSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo();
    await demo.owner.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    const ref = await demo.session('Synthetic shared browser');
    const owner = demo.window;
    const browser = ownerBrowser(demo, ref);

    // The owner's own tab, signed in, in the ordinary profile of the panel.
    await browser.open(`${earlier.origin}/private`);
    await browser.show();
    await expect.poll(() => browser.inPage(`${earlier.origin}/private`, 'document.cookie'), { timeout: 30_000 }).toBe('owner_login=synthetic');

    const url = await createLink(owner);
    const page = await demo.person();
    // Stand only: when frames arrive, to see that the stream stops after the browser is switched off.
    await page.addInitScript(() => {
      const target = globalThis as GuestWindow;
      target.frameArrivals = [];
      target.parleyGuestPerf = entry => { if (entry.at === 'guest.arrive') target.frameArrivals.push(entry.t); };
    });
    await enter(page, url, 'Ann');
    await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
    const view = page.locator('.guest-browser-view');
    await expect(page.locator('.guest-browser')).toHaveCount(0);

    // Switched on while the guest is in: the browser appears without a reload, empty.
    await setBrowser(owner, true);
    await expect.poll(browser.urls, { timeout: 30_000 }).toEqual([]);
    await expect(view).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('No open tabs. Enter an address to open a page.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('tab')).toHaveCount(0);

    // What the owner had open before is not the guest's to open.
    const address = page.getByRole('textbox', { name: 'Address', exact: true });
    const newTab = page.getByRole('button', { name: 'New tab', exact: true });
    const visits = () => earlier.hits.filter(hit => hit.path === '/private');
    const earlierVisits = visits().length;
    await address.fill(`${earlier.origin}/private`);
    await newTab.click();
    await expect(view.getByText('This is not available here. An address on the owner’s computer has to be opened by the owner or the agent first.')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('tab')).toHaveCount(0);
    expect(visits()).toHaveLength(earlierVisits);

    await browser.open(`${site.origin}/`);
    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    const control = page.getByRole('button', { name: 'Control page', exact: true });
    await expect(control).toBeEnabled({ timeout: 30_000 });
    await expect(address).toHaveValue(`${site.origin}/`);
    await expect(page.getByRole('tab', { name: 'Start page' })).toHaveCount(1);
    // The owner is told that the guest sees this panel.
    await browser.show();
    await expect(browser.panel.getByTestId('browser-panel-shared-note')).toBeVisible();
    // The guest's Fit sets the size both see: wait for the new geometry.
    await page.waitForTimeout(1500);
    await expect(control).toBeEnabled();

    // The guest's wheel and click act on the page of the owner's panel.
    await image.hover({ position: { x: 60, y: 60 } });
    await page.mouse.wheel(0, 400);
    await expect.poll(() => browser.inPage(`${site.origin}/`, 'scrollY'), { timeout: 20_000 }).toBeGreaterThan(0);
    await image.click({ position: { x: 60, y: 30 } });
    await expect(address).toHaveValue(`${site.origin}/next`, { timeout: 20_000 });
    await expect.poll(browser.urls, { timeout: 20_000 }).toEqual([`${site.origin}/next`]);
    await expect(browser.panel.getByRole('tab', { name: /Next page/ })).toHaveCount(1);

    // A new tab of the guest appears in the owner's panel.
    await expect(control).toBeEnabled();
    await address.fill(`${site.origin}/guest`);
    await newTab.click();
    await expect.poll(browser.urls, { timeout: 20_000 }).toEqual([`${site.origin}/next`, `${site.origin}/guest`]);
    await expect(browser.panel.getByRole('tab', { name: /Guest page/ })).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByRole('tab', { name: 'Guest page' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    await expect(control).toBeEnabled({ timeout: 20_000 });
    // The panel's own profile: none of the sites saw the owner's sign-in.
    expect(site.hits.map(hit => hit.cookie)).toEqual(site.hits.map(() => ''));

    // Switched off in the middle of a continuous scroll: frames arrive for no longer than 250 ms after that.
    const arrivals = () => page.evaluate(() => (globalThis as GuestWindow).frameArrivals);
    await image.hover({ position: { x: 60, y: 60 } });
    let scrolling = true;
    const scroll = (async () => {
      for (let step = 0; scrolling; step++) {
        // There and back: the page moves for as long as the check runs.
        await page.mouse.wheel(0, Math.floor(step / 40) % 2 ? -40 : 40);
        await page.waitForTimeout(16);
      }
    })();
    const before = (await arrivals()).length;
    await expect.poll(async () => (await arrivals()).length - before, { timeout: 20_000 }).toBeGreaterThan(10);
    const dialog = await openShare(owner);
    await dialog.getByRole('checkbox', { name: 'Shared browser' }).click();
    const offAt = Date.now();
    await page.waitForTimeout(1500);
    scrolling = false;
    // The browser may already be gone from under the mouse.
    await scroll;
    const late = (await arrivals()).map(at => at - offAt);
    expect(Math.max(...late)).toBeLessThanOrEqual(250);
    // The stream was running right up to the switch.
    expect(Math.max(...late)).toBeGreaterThan(-500);
    await expect(dialog.getByRole('checkbox', { name: 'Shared browser' })).not.toBeChecked();
    await closeShare(owner, dialog);

    await expect(page.locator('.guest-browser')).toHaveCount(0, { timeout: 30_000 });
    await expect(status(page)).toHaveText('Connected');
    await expect(browser.panel.getByTestId('browser-panel-shared-note')).toHaveCount(0);
    // The owner's tab is back, signed in; what was opened meanwhile is closed.
    await expect.poll(browser.urls).toEqual([`${earlier.origin}/private`]);
    await expect.poll(() => visits().length, { timeout: 30_000 }).toBeGreaterThan(earlierVisits);
    expect(visits().at(-1)!.cookie).toBe('owner_login=synthetic');
    await expect.poll(() => browser.inPage(site.origin, 'location.href')).toBeNull();
  } finally {
    try { await demo?.close(); } finally { await Promise.all([earlier.close(), site.close()]); }
  }
});
