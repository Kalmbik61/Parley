import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test } from '@playwright/test';
import { createGuestDemoNetwork, CABINET_ORIGIN } from './guest-demo-network.mjs';
import { installGuestDemoCabinet, launchGuestDemoBrowser } from './guest-demo-browser.mjs';
import { stopApp } from './stop-app.js';

const demoMain = fileURLToPath(new URL('guest-demo-main.mjs', import.meta.url));
const appKitArgs = process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [];

test('isolated Electron reaches readiness and creates its first window without restoring AppKit state', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'parley-guest-demo-ready-'));
  let app;
  try {
    app = await electron.launch({ args: [demoMain, ...appKitArgs], env: { ...process.env, HOME: directory, PARLEY_DEMO_HOME: directory } });
    const state = await app.evaluate(async ({ app }) => {
      await app.whenReady();
      return { ready: app.isReady(), home: process.env.HOME, argv: process.argv };
    });
    expect(state.ready).toBe(true);
    expect(state.home).toBe(directory);
    if (process.platform === 'darwin') {
      const flag = state.argv.indexOf('-ApplePersistenceIgnoreState');
      expect(flag).toBeGreaterThan(0);
      expect(state.argv[flag + 1]).toBe('YES');
    }
    const window = await app.firstWindow();
    await expect.poll(() => window.url()).toBe('about:blank');
  } finally {
    await stopApp(app ?? null);
    await rm(directory, { recursive: true, force: true });
  }
});

test('demo browser trusts only its ephemeral SPKI; cabinet stays inside guest partitions', async () => {
  test.setTimeout(60_000);
  const directory = await mkdtemp(path.join(tmpdir(), 'parley-guest-demo-browser-'));
  let network;
  let untrustedNetwork;
  let guest;
  let app;
  try {
    await writeFile(path.join(directory, 'index.html'), '<h1>Built client test control</h1>');
    network = await createGuestDemoNetwork({ guestDist: directory });
    guest = await launchGuestDemoBrowser(network, { headless: true });
    await guest.page.goto(network.webOrigin + '/demo');
    await guest.page.setViewportSize({ width: 375, height: 812 });
    await expect(guest.page.getByRole('heading', { name: 'Два окна, один разговор' })).toBeVisible();
    await expect(guest.page.getByRole('button', { name: 'Скопировать адрес' })).toBeVisible();
    expect(await guest.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await guest.page.setViewportSize({ width: 1100, height: 820 });
    await guest.page.goto(network.webOrigin);
    await expect(guest.page.getByRole('heading')).toHaveText('Built client test control');
    untrustedNetwork = await createGuestDemoNetwork({ guestDist: directory });
    await expect(guest.page.goto(untrustedNetwork.webOrigin)).rejects.toThrow(/CERT_AUTHORITY_INVALID/);
    app = await electron.launch({
      args: [`--ignore-certificate-errors-spki-list=${network.spki}`, demoMain, ...appKitArgs],
      env: { ...process.env, HOME: directory, PARLEY_DEMO_HOME: directory },
    });
    await app.evaluate(async ({ app }) => { await app.whenReady(); });
    await installGuestDemoCabinet(app);
    expect(await app.evaluate(async ({ session }, origin) => (await session.defaultSession.fetch(origin)).status, network.webOrigin)).toBe(200);
    expect(await app.evaluate(async ({ session }, origin) => {
      try { await session.defaultSession.fetch(origin); return 'accepted'; } catch { return 'rejected'; }
    }, untrustedNetwork.webOrigin)).toBe('rejected');
    const identities = await app.evaluate(async ({ session, BrowserWindow }) => {
      const ordinary = session.fromPartition('demo-ordinary');
      const guest = session.fromPartition('guest-session:synthetic-test', { cache: false });
      const window = new BrowserWindow({ show: true, webPreferences: { session: guest, sandbox: true, contextIsolation: true, nodeIntegration: false } });
      await window.loadURL('https://shop.example.test/');
      return { ordinary: ordinary.protocol.isProtocolHandled('https'), guest: guest.protocol.isProtocolHandled('https') };
    });
    expect(identities).toEqual({ ordinary: false, guest: true });
    const cabinet = app.windows().find((page) => page.url().startsWith(CABINET_ORIGIN))!;
    expect(cabinet).toBeTruthy();
    await cabinet.getByRole('button', { name: 'Войти' }).click();
    await expect(cabinet.getByRole('button', { name: 'Сохранить' })).toBeVisible();
    const logged = cabinet.waitForEvent('console', (message) => message.type() === 'error' && message.text().includes('DEMO-SAVE-500'));
    const response = cabinet.waitForResponse((response) => response.url().endsWith('/api/profile') && response.request().method() === 'POST');
    await cabinet.getByRole('button', { name: 'Сохранить' }).click();
    expect((await response).status()).toBe(500);
    await logged;
    await expect(cabinet.getByRole('status')).toContainText('demo-safe-label');
    const cookies = await app.evaluate(async ({ session }) => ({
      guest: await session.fromPartition('guest-session:synthetic-test').cookies.get({ url: 'https://shop.example.test/' }),
      ordinary: await session.fromPartition('demo-ordinary').cookies.get({ url: 'https://shop.example.test/' }),
    }));
    expect(cookies.guest.some((cookie) => cookie.name === 'guest_demo_login')).toBe(true);
    expect(cookies.ordinary).toEqual([]);
  } finally {
    await stopApp(app ?? null);
    await guest?.close();
    await untrustedNetwork?.close();
    await network?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
