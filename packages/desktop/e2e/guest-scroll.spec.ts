import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';

test.skip(true, 'The browser is not offered over a session link yet');

// Invitations and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

async function startLongSite() {
  const server = createServer((_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Synthetic long page</title><body>${'<p>Synthetic row</p>'.repeat(2000)}</body>`);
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

test('a trackpad-like wheel burst scrolls the page without dropping browser access', async () => {
  test.setTimeout(180_000);
  const site = await startLongSite();
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    demo = await startGuestDemo({ headless: true, cabinet: false });
    const current = demo;
    const page = current.guest.page;
    const ref = await current.stand.prepare({ label: 'Synthetic scrolling' });
    const invitation = await current.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic scroll guest', expiresAt: Date.now() + 300_000, webOrigin: current.network.webOrigin,
      browser: { startUrl: site.origin + '/', allowedOrigins: [site.origin] },
    });
    await current.openInvitation(invitation.url);
    await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
    await page.getByRole('button', { name: 'Enter', exact: true }).click();
    const image = page.getByRole('img', { name: 'Remote page', exact: true });
    await expect(page.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled({ timeout: 30_000 });
    // Fit resizes the surface once after the first frame; wait for that geometry to settle.
    await page.waitForTimeout(1500);
    await expect(page.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();

    const inPage = (code: string) => current.owner.evaluate(async ({ webContents }, target) => {
      const contents = webContents.getAllWebContents().find(value => value.getURL() === target.origin + '/');
      return contents ? { id: contents.id, value: await contents.executeJavaScript(target.code) as number | string | null } : null;
    }, { origin: site.origin, code });
    const before = await inPage('window.__syntheticMarker = "kept"');
    expect(before).not.toBeNull();

    await image.hover({ position: { x: 50, y: 50 } });
    await page.evaluate(() => {
      const times: number[] = [];
      Object.assign(window, { wheelTimes: times });
      window.addEventListener('wheel', event => { times.push(event.timeStamp); }, { capture: true, passive: true });
    });
    // A trackpad does not wait for the page: events are issued on a clock, not one round trip at a time.
    const wheels: Promise<void>[] = [];
    const started = Date.now();
    for (let index = 0; index < 450; index++) {
      wheels.push(page.mouse.wheel(0, 10));
      const ahead = started + (index + 1) * 6 - Date.now();
      if (ahead > 0) await page.waitForTimeout(ahead);
    }
    await Promise.all(wheels);
    const times = await page.evaluate(() => (window as unknown as { wheelTimes: number[] }).wheelTimes);
    const span = times.at(-1)! - times[0]!;
    console.log(`wheel burst: ${times.length} events in ${Math.round(span)} ms`);
    expect(times.filter(time => time - times[0]! <= 3000).length).toBeGreaterThanOrEqual(300);
    // Let the backlog drain: a disconnect caused by queued input shows up after the burst.
    await page.waitForTimeout(3000);

    await expect(page.getByText(/Browser access is unavailable/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();
    const marker = await inPage('window.__syntheticMarker ?? null');
    expect(marker).toEqual({ id: before!.id, value: 'kept' });
    const scrolled = await inPage('scrollY');
    console.log(`scrollY after burst: ${String(scrolled?.value)}`);
    expect(Number(scrolled?.value)).toBeGreaterThan(0);
  } finally {
    try { await demo?.close(); } finally { await site.close(); }
  }
});
