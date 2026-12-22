import { access } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { SessionRef } from '@parley/protocol';
import { startGuestDemo } from './guest-demo.js';
import { ownerFeed, ownerFeedText, sendOwner } from './guest-owner-window.js';
import { CABINET_ORIGIN } from './guest-demo-network.mjs';

// Invitations and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });

type Demo = Awaited<ReturnType<typeof startGuestDemo>>;
const status = (page: Page) => page.getByRole('status').first();
const input = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
const log = (page: Page) => page.getByRole('log', { name: 'Shared conversation' });

async function enter(page: Page, invitation?: string): Promise<void> {
  if (invitation) {
    const loaded = page.waitForEvent('domcontentloaded');
    await page.evaluate(value => { window.location.replace(value); }, invitation);
    await loaded;
  }
  await expect.poll(() => page.evaluate(() => window.location.hash === '')).toBe(true);
  await page.getByRole('button', { name: 'Enter', exact: true }).click();
}

async function invite(demo: Demo, ref: SessionRef, guestName: string): Promise<string> {
  return (await demo.stand.rpc('guest.invite.create', {
    ref, guestName, expiresAt: Date.now() + 300_000, webOrigin: demo.network.webOrigin,
  })).url;
}

async function history(demo: Demo, ref: SessionRef) {
  const result = await demo.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
  if (result.type !== 'chat.history') throw new Error('Expected shared history');
  return result.messages;
}

async function send(page: Page, text: string): Promise<void> {
  await input(page).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(log(page)).toContainText(`Synthetic reply to`, { timeout: 45_000 });
  await expect(log(page)).toContainText(text);
}

for (const entryWidth of [375, 1280]) {
  test(`first browser frame after entering at ${entryWidth}px and chatting without viewport commands`, async () => {
    test.setTimeout(120_000);
    const demo = await startGuestDemo({ headless: true });
    try {
      const page = demo.guest.page;
      await page.setViewportSize({ width: entryWidth, height: 812 });
      const ref = await demo.stand.prepare({ label: 'Synthetic first browser frame' });
      const invitation = await demo.stand.rpc('guest.invite.create', {
        ref, guestName: 'Synthetic browser guest', expiresAt: Date.now() + 300_000, webOrigin: demo.network.webOrigin,
        browser: { startUrl: CABINET_ORIGIN + '/', allowedOrigins: [CABINET_ORIGIN] },
      });
      await demo.openInvitation(invitation.url);
      await enter(page);
      await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
      await send(page, 'Synthetic first browser message');
      await send(page, 'Synthetic second browser message');
      await expect(log(page).locator('[data-author="agent"][data-message-id]')).toHaveCount(2, { timeout: 45_000 });
      await page.setViewportSize({ width: 1280, height: 800 });
      const image = page.getByRole('img', { name: 'Remote page', exact: true });
      await expect(image).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();
      expect(await image.evaluate(node => (node as HTMLCanvasElement).width)).toBeGreaterThan(0);
      expect(await image.evaluate(node => (node as HTMLCanvasElement).height)).toBeGreaterThan(0);
    } finally { await demo.close(); }
  });
}

test('a real transport outage preserves the tab key, draft and shared history without duplicates', async () => {
  test.setTimeout(180_000);
  const demo = await startGuestDemo({ headless: true });
  try {
    const page = demo.guest.page;
    // Retain only socket handles for fault injection, never frames or credentials.
    await page.addInitScript(() => {
      const sockets = new Set<WebSocket>();
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          sockets.add(this);
          this.addEventListener('close', () => sockets.delete(this));
        }
      };
      window.addEventListener('synthetic-transport-loss', () => { for (const socket of sockets) socket.close(); });
    });
    const ref = await demo.stand.prepare({ label: 'Synthetic recovery' });
    const owner = await demo.owner.firstWindow();
    await owner.locator(`[data-session-id="${ref.sessionId}"]`).click();
    await demo.openInvitation(await invite(demo, ref, 'Synthetic recovery guest'));
    await enter(page);
    await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
    await send(page, 'Synthetic recovery first message');
    const before = await history(demo, ref);
    const credentials = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
    await input(page).fill('Synthetic unsent recovery draft');

    await demo.guest.context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('synthetic-transport-loss')));
    await expect(status(page)).toHaveText('Connection lost. Reconnecting…');
    await expect(input(page)).toBeDisabled();
    await expect(input(page)).toHaveValue('Synthetic unsent recovery draft');
    await expect(ownerFeed(owner)).toContainText('Synthetic recovery first message');
    await sendOwner(owner, 'Synthetic owner message during outage');
    await expect.poll(async () => (await history(demo, ref)).filter(message => message.author.kind === 'owner' && message.text === 'Synthetic owner message during outage').length).toBe(1);

    await demo.guest.context.setOffline(false);
    await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
    await expect(input(page)).toHaveValue('Synthetic unsent recovery draft');
    await expect.poll(() => page.evaluate(value => JSON.stringify(Object.entries(sessionStorage)) === value, credentials)).toBe(true);
    await expect(log(page)).toContainText('Synthetic owner message during outage', { timeout: 10_000 });
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(async () => (await history(demo, ref)).filter(message => message.author.kind === 'agent' && message.text.includes('Synthetic unsent recovery draft')).length, { timeout: 45_000 }).toBe(1);
    const after = await history(demo, ref);
    expect(after.slice(0, before.length)).toEqual(before);
    for (const text of ['Synthetic recovery first message', 'Synthetic unsent recovery draft']) {
      expect(after.filter(message => message.author.kind === 'guest' && message.text === text)).toHaveLength(1);
    }
    await expect(log(page)).not.toContainText('SYNTHETIC_PRIVATE');
  } finally { await demo.close(); }
});

test('foreign and concurrent entries cannot read chat; revocation clears the bound tab and denies return', async () => {
  test.setTimeout(180_000);
  const demo = await startGuestDemo({ headless: true });
  const root = demo.stand.root;
  try {
    const page = demo.guest.page;
    const ref = await demo.stand.prepare({ label: 'Synthetic revoked session' });
    const invitation = await invite(demo, ref, 'Synthetic bound guest');
    await demo.openInvitation(invitation);
    await enter(page);
    await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
    await send(page, 'Synthetic bound chat marker');
    const saved = await page.evaluate(() => Object.entries(sessionStorage));
    expect(saved.some(([key]) => key.startsWith('parley-guest/1:'))).toBe(true);

    for (const foreignKey of [false, true]) {
      const context = await demo.guest.browser.newContext();
      try {
        const other = await context.newPage();
        await other.goto(demo.network.webOrigin + '/demo');
        let closed = 0;
        other.on('websocket', socket => { socket.on('close', () => { closed++; }); });
        if (foreignKey) {
          await other.evaluate(entries => {
            for (const [key, value] of entries) {
              if (!key.startsWith('parley-guest/1:')) { sessionStorage.setItem(key, value); continue; }
              const record = JSON.parse(value);
              const bytes = crypto.getRandomValues(new Uint8Array(32));
              record.privateKey = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
              sessionStorage.setItem(key, JSON.stringify(record));
            }
          }, saved);
          await other.goto(demo.network.webOrigin + '/');
          await enter(other);
        } else await enter(other, invitation);
        await expect.poll(() => closed, { timeout: 15_000 }).toBeGreaterThan(0);
        await expect(status(other)).not.toHaveText('Connected');
        await expect(log(other)).toHaveCount(0);
        await expect(input(other)).toHaveCount(0);
        await expect(other.locator('body')).not.toContainText('Synthetic bound chat marker');
        await expect(status(page)).toHaveText('Connected');
      } finally { await context.close(); }
    }

    await input(page).fill('Synthetic draft to erase');
    await demo.stand.rpc('guest.invite.revoke', { ref });
    await expect(status(page)).toHaveText('Access closed', { timeout: 15_000 });
    await expect(log(page)).toHaveCount(0);
    await expect(input(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('parley-guest/')).length)).toBe(0);
    await page.reload();
    await expect(status(page)).toHaveText('Invitation unavailable');
    await expect(page.getByRole('button', { name: 'Enter', exact: true })).toHaveCount(0);
    await expect(log(page)).toHaveCount(0);
    // Restore only the old synthetic credentials in memory to prove server-side denial too.
    await page.evaluate(entries => { for (const [key, value] of entries) sessionStorage.setItem(key, value); }, saved);
    let closed = 0;
    page.on('websocket', socket => { socket.on('close', () => { closed++; }); });
    await page.reload();
    await enter(page);
    await expect.poll(() => closed, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(log(page)).toHaveCount(0);
    expect(await demo.stand.rpc('guest.invite.status', { ref })).toMatchObject({ state: 'revoked' });
  } finally { await demo.close(); }
  await expect(access(root)).rejects.toThrow();
});

test('debugger and planner sessions retain distinct authors and separate shared histories', async () => {
  test.setTimeout(240_000);
  const demo = await startGuestDemo({ headless: true });
  try {
    const sessions: { ref: SessionRef; page: Page; name: string; text: string }[] = [];
    for (const role of ['debugger', 'planner'] as const) {
      const ref = await demo.stand.prepare({ role, label: `Synthetic ${role} history` });
      const page = role === 'debugger' ? demo.guest.page : await demo.guest.context.newPage();
      await page.goto(demo.network.webOrigin + '/demo');
      const name = `Synthetic ${role} guest`;
      const text = `Synthetic ${role} private-to-session marker`;
      await enter(page, await invite(demo, ref, name));
      await expect(status(page)).toHaveText('Connected', { timeout: 30_000 });
      await send(page, text);
      sessions.push({ ref, page, name, text });
    }
    const owner = await demo.owner.firstWindow();
    for (const session of sessions) {
      const other = sessions.find(candidate => candidate !== session)!;
      await owner.locator(`[data-session-id="${session.ref.sessionId}"]`).click();
      await expect(ownerFeed(owner)).toContainText(session.text, { timeout: 15_000 });
      expect(await ownerFeedText(demo.owner, owner)).not.toContain(other.text);
      await expect(log(session.page)).not.toContainText(other.text);
      await expect(log(session.page)).not.toContainText('SYNTHETIC_PRIVATE');
      const messages = await history(demo, session.ref);
      expect(messages.filter(message => message.author.kind === 'guest').map(message => ({ name: message.author.name, text: message.text }))).toEqual([{ name: session.name, text: session.text }]);
      expect(messages.some(message => message.author.kind === 'agent' && message.text === `Synthetic reply to ${session.name}: ${session.text}`)).toBe(true);
      expect(messages.some(message => message.text.includes(other.text))).toBe(false);
    }
  } finally { await demo.close(); }
});
