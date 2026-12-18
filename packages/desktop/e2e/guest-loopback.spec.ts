import { execFile } from 'node:child_process';
import { access, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startGuestDemo } from './guest-demo.js';

// Invitation URLs and tab credentials must never enter Playwright artifacts.
test.use({ trace: 'off', screenshot: 'off', video: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 });
const exec = promisify(execFile);
const firstMarker = 'SYNTHETIC_FIRST_ROUND_HISTORY';
const secondMarker = 'SYNTHETIC_SECOND_ROUND_HISTORY';
const privateMarker = 'SYNTHETIC_LOOPBACK_PRIVATE_PREPARATION';

async function startSite() {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? '/');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><title>Synthetic loopback site</title><style>body{margin:0}button{width:240px;height:120px}</style><button onclick="fetch(\'/clicked\', {method:\'POST\'}).then(()=>this.textContent=\'Clicked\')">Synthetic local action</button>');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits,
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('log').locator('[data-author="agent"]').filter({ hasText: text })).toHaveCount(1, { timeout: 45_000 });
}

async function inspectLayout(page: Page, dialog: Locator, action: Locator) {
  await expect(dialog).toBeVisible();
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeVisible();
  const bounds = await dialog.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, width: innerWidth, height: innerHeight, overflow: node.scrollWidth - node.clientWidth };
  });
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(bounds.width);
  expect(bounds.bottom).toBeLessThanOrEqual(bounds.height);
  expect(bounds.overflow).toBeLessThanOrEqual(1);
  const button = await action.boundingBox();
  expect(button).not.toBeNull();
  expect(button!.y).toBeGreaterThanOrEqual(bounds.y);
  expect(button!.y + button!.height).toBeLessThanOrEqual(bounds.bottom);
}

test('New session or room → real loopback → revoke → Finish → same-card Resume → new guest → Close', async () => {
  test.setTimeout(360_000);
  const site = await startSite();
  let foreign: Awaited<ReturnType<typeof startSite>> | undefined;
  let demo: Awaited<ReturnType<typeof startGuestDemo>> | undefined;
  try {
    foreign = await startSite();
    // No protocol handler, proxy replacement or browser routing for either HTTP site.
    demo = await startGuestDemo({ headless: true, cabinet: false, locale: 'en-US' });
    const current = demo;
    // This test's repository only: both rounds inherit the same dependency-free dev fixture.
    await writeFile(path.join(current.stand.projectPath, 'package.json'), JSON.stringify({
      name: 'synthetic-guest-copy-preview', private: true, version: '1.0.0', scripts: { dev: 'node guest-preview.cjs' },
    }), { flag: 'wx' });
    await writeFile(path.join(current.stand.projectPath, 'guest-preview.cjs'), `
      const http = require('node:http');
      const fs = require('node:fs');
      const path = require('node:path');
      http.createServer((_request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.end(fs.readFileSync(path.join(__dirname, 'tracked.txt'), 'utf8'));
      }).listen(Number(process.env.PORT), process.env.HOST);
    `, { flag: 'wx' });
    const fixtureEnv = { env: current.stand.electronEnv };
    await exec('/usr/bin/git', ['-C', current.stand.projectPath, 'add', 'package.json', 'guest-preview.cjs'], fixtureEnv);
    await exec('/usr/bin/git', ['-C', current.stand.projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=preview@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Synthetic copy preview fixture'], fixtureEnv);
    const owner = await current.owner.firstWindow();
    const guest = current.guest.page;
    const card = owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByRole('button', { name: 'New session or room', exact: true }).click();
    const create = owner.getByRole('dialog', { name: 'New session', exact: true });
    await create.getByRole('combobox', { name: 'Role', exact: true }).click();
    await owner.getByRole('option', { name: /Debugger/ }).click();
    const claude = create.getByRole('radio', { name: 'Claude', exact: true });
    const alreadySelected = await claude.getAttribute('aria-checked') === 'true';
    await claude.click();
    if (alreadySelected) {
      const provider = owner.getByRole('dialog', { name: 'Claude Code', exact: true });
      await expect(provider).toBeVisible();
      await owner.keyboard.press('Escape');
      await expect(provider).toBeHidden();
      await expect(create).toBeVisible();
    }
    await create.getByLabel('Session name', { exact: true }).fill('Synthetic loopback guest');
    const guestMode = create.getByRole('switch', { name: 'Guest session', exact: true });
    expect(await guestMode.evaluate(node => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowX === 'auto') return parent.scrollWidth - parent.clientWidth;
      }
      return 0;
    })).toBeLessThanOrEqual(1);
    await guestMode.click();
    await expect(create.getByRole('combobox', { name: 'Role', exact: true })).toContainText('Debugger');
    await expect(create.getByRole('radio', { name: 'Claude', exact: true })).toBeChecked();
    await expect(create.getByRole('button', { name: 'Add agent', exact: true })).toHaveCount(0);
    await create.getByLabel('Private preparation prompt', { exact: true }).fill(privateMarker);
    const start = create.getByRole('button', { name: 'Start session', exact: true });
    await expect(start).toBeEnabled({ timeout: 20_000 });
    await inspectLayout(owner, create, start);
    await start.click();
    await expect(create).toHaveCount(0);
    const row = card.locator('[data-session-id]').filter({ hasText: 'Synthetic loopback guest' });
    await expect(row).toHaveCount(1);
    const sessionId = await row.getAttribute('data-session-id');
    if (!sessionId) throw new Error('Synthetic guest row is missing its id');
    const ref = { projectPath: current.stand.projectPath, workId: current.stand.workId, sessionId };
    const record = async () => (await current.stand.rpc('works.list', {})).entries
      .find(entry => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)?.map.sessions.find(session => session.id === sessionId);
    const chat = owner.getByTestId('guest-owner-chat');
    const bar = chat.getByRole('region', { name: 'Guest session', exact: true });
    await expect(chat.getByRole('log')).toContainText(privateMarker);
    await expect(chat.getByRole('log')).toContainText('SYNTHETIC_PRIVATE_AGENT_REPLY', { timeout: 45_000 });

    const issue = async (name: string, inspect = false, preview?: { origin: string; text: string }) => {
      await bar.getByRole('button', { name: 'Issue invitation', exact: true }).click();
      const dialog = owner.getByRole('dialog');
      await expect(dialog).toHaveAccessibleName('Issue invitation');
      await dialog.getByLabel('Guest name', { exact: true }).fill(name);
      await dialog.getByLabel('Guest connection address (HTTPS)', { exact: true }).fill(current.network.webOrigin);
      await expect(dialog.getByRole('radio', { name: 'Session browser', exact: true })).toBeChecked();
      if (preview) {
        await dialog.getByRole('radio', { name: 'Start from the guest copy', exact: true }).check();
        const controls = dialog.getByRole('group', { name: 'Site from the guest copy', exact: true });
        await controls.getByLabel('Local port', { exact: true }).fill(new URL(preview.origin).port);
        await expect(dialog.getByRole('button', { name: 'Issue link', exact: true })).toBeDisabled();
        await controls.getByRole('button', { name: 'Start npm run dev', exact: true }).click();
        await expect(controls.getByRole('status')).toHaveText('Site running', { timeout: 30_000 });
        await expect(controls.locator('code')).toHaveText(preview.origin);
        await expect(dialog.getByLabel('Site to open (optional)', { exact: true })).toHaveCount(0);
        await expect(dialog.getByRole('checkbox', { name: 'Any public sites', exact: true })).toHaveCount(0);
        await expect.poll(async () => (await fetch(preview.origin)).text()).toBe(preview.text);
      } else {
        await dialog.getByRole('radio', { name: 'Session browser', exact: true }).check();
        await dialog.getByLabel('Site to open (optional)', { exact: true }).fill(site.origin + '/');
        const advanced = dialog.locator('details').filter({ hasText: 'Advanced' });
        await expect(advanced).toHaveJSProperty('open', false);
        await advanced.locator('summary').click();
        await dialog.getByRole('checkbox', { name: 'Any public sites', exact: true }).check();
        await expect(dialog.getByText('Local addresses are opened on this Mac. Allow the exact scheme, address and port.', { exact: true })).toBeVisible();
        await advanced.locator('summary').click();
        await expect(advanced).toHaveJSProperty('open', false);
        await expect(dialog.getByText('Public mode allows HTTP/HTTPS sites on ports 80/443. Local sites and other ports still need exact addresses.', { exact: true })).toBeVisible();
      }
      const submit = dialog.getByRole('button', { name: 'Issue link', exact: true });
      if (inspect) {
        // Geometry checks always run; optional images are made before any invitation exists.
        const screenshots = process.env.PARLEY_GUEST_LAYOUT_SNAPSHOTS === '1' ? await mkdtemp(path.join(tmpdir(), 'guest-layout-')) : null;
        for (const [width, height] of [[800, 600], [1280, 900]]) {
          await current.owner.evaluate(({ BrowserWindow }, size) => { BrowserWindow.getAllWindows()[0]!.setContentSize(size.width, size.height); }, { width: width!, height: height! });
          await expect.poll(() => owner.evaluate(() => innerWidth)).toBe(width);
          await inspectLayout(owner, dialog, submit);
          const description = dialog.getByText('Preparation is private. The shared conversation begins when the guest enters.', { exact: true });
          expect(await description.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
          await expect(dialog.getByLabel('Invitation link', { exact: true })).toHaveCount(0);
          if (screenshots) await owner.screenshot({ path: path.join(screenshots, `before-link-${width}.png`) });
        }
        if (screenshots) {
          test.info().annotations.push({ type: 'synthetic-layout', description: screenshots });
          process.stdout.write(`Synthetic pre-invitation layouts: ${screenshots}\n`);
        }
      }
      try {
        await submit.click();
        const link = dialog.getByLabel('Invitation link', { exact: true });
        await link.waitFor({ state: 'visible' });
        const invitation = await link.inputValue();
        await dialog.getByRole('button', { name: 'Forget link', exact: true }).click();
        return invitation;
      } finally {
        if (await dialog.getByLabel('Invitation link', { exact: true }).count()) await owner.keyboard.press('Escape');
      }
    };
    const enter = async (invitation: string) => {
      await current.openInvitation(invitation);
      await expect.poll(() => guest.evaluate(() => location.hash === '')).toBe(true);
      await expect(guest.locator('html')).toHaveAttribute('lang', 'en');
      await guest.getByRole('button', { name: 'Enter', exact: true }).click();
      await expect(guest.getByRole('status').first()).toHaveText('Connected', { timeout: 30_000 });
    };
    const firstInvitation = await issue('Synthetic first visitor', true);
    await enter(firstInvitation);
    const image = guest.getByRole('img', { name: 'Remote page', exact: true });
    await expect(image).toBeVisible({ timeout: 30_000 });
    await expect(guest.getByRole('textbox', { name: 'Address', exact: true })).toHaveValue(site.origin + '/');
    await expect.poll(() => site.hits.filter(url => url === '/').length).toBeGreaterThan(0);
    await expect(guest.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();
    // Fit resizes the shared page after the first frame; input sent during that change is dropped as stale.
    await guest.waitForTimeout(1500);
    await expect(guest.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();
    // The fixture button fills the upper-left 240×120 CSS pixels. Input crosses the real guest image.
    const box = await image.boundingBox();
    const remoteWidth = Number(await image.getAttribute('width'));
    const remoteHeight = Number(await image.getAttribute('height'));
    expect(remoteWidth).toBeGreaterThan(0);
    expect(remoteHeight).toBeGreaterThan(0);
    await image.click({ position: { x: 120 * box!.width / remoteWidth, y: 60 * box!.height / remoteHeight } });
    await expect.poll(() => site.hits.includes('/clicked')).toBe(true);

    const address = guest.getByRole('textbox', { name: 'Address', exact: true });
    await address.fill(foreign.origin + '/forbidden-port');
    await address.press('Enter');
    await expect(guest.getByRole('alert').filter({ hasText: /Browser access is unavailable|The guest destination is not allowed/ })).toBeVisible();
    expect(foreign.hits).toEqual([]);
    await address.fill(site.origin + '/');
    await address.press('Enter');
    await expect(guest.getByRole('button', { name: 'Control page', exact: true })).toBeEnabled();
    await send(guest, firstMarker);
    await expect(guest.getByRole('log')).not.toContainText(privateMarker);
    await guest.getByRole('textbox', { name: 'Message', exact: true }).fill('fix tracked.txt');
    await guest.getByRole('button', { name: 'Send', exact: true }).click();
    const allow = chat.getByTestId('guest-owner-local-feed').getByTestId('card-allow');
    await expect(allow).toBeVisible({ timeout: 45_000 });
    await allow.click();
    await expect(guest.getByRole('log')).toContainText('Fixed tracked.txt in the isolated copy.', { timeout: 45_000 });

    await bar.getByRole('button', { name: 'Revoke access', exact: true }).click();
    await expect(guest.getByRole('status').first()).toHaveText('Access closed', { timeout: 15_000 });
    await expect(guest.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0);
    await expect(chat.getByRole('textbox', { name: 'Message', exact: true })).toBeDisabled();
    await expect(chat.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await bar.getByRole('button', { name: 'Finish', exact: true }).click();
    await expect(bar).toContainText('Completed', { timeout: 45_000 });
    await expect(row).toContainText('Completed');
    expect(await row.getAttribute('data-session-id')).toBe(sessionId);
    await expect.poll(async () => { const session = await record(); return { present: session !== undefined, closed: session?.lifecycle === 'closed', state: session?.guest?.state }; }).toEqual({ present: true, closed: false, state: 'closed' });
    await expect(bar).toContainText('Saved to local branch', { timeout: 45_000 });
    const firstResult = (await current.stand.rpc('guest.sessions.status', { ref })).result;
    expect(firstResult.state).toBe('published');
    if (!firstResult.branch) throw new Error('Synthetic first round result branch is missing');
    const git = async (...args: string[]) => (await exec('/usr/bin/git', ['-C', ref.projectPath, ...args], { env: current.stand.electronEnv })).stdout;
    const savedText = await git('show', `${firstResult.branch}:tracked.txt`);
    expect(savedText).toBe('initial\n# SYNTHETIC_GUEST_FIX\n');

    await bar.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(bar.getByRole('button', { name: 'Issue invitation', exact: true })).toBeEnabled({ timeout: 45_000 });
    await expect.poll(async () => (await record())?.guest?.state).toBe('prepared');
    await expect(card.locator('[data-session-id]')).toHaveCount(1);
    expect(await row.getAttribute('data-session-id')).toBe(sessionId);
    await expect(chat.getByRole('log')).toContainText(firstMarker);
    await expect(bar.locator('code')).toContainText(firstResult.branch);
    await expect.poll(async () => (await current.stand.rpc('guest.sessions.status', { ref })).previousResult?.branch).toBe(firstResult.branch);

    const oldContext = await current.guest.browser.newContext({ locale: 'en-US' });
    try {
      const old = await oldContext.newPage();
      await old.goto(current.network.webOrigin + '/demo');
      const loaded = old.waitForEvent('domcontentloaded');
      await old.evaluate(value => location.replace(value), firstInvitation);
      await loaded;
      let denied = 0;
      old.on('websocket', socket => { socket.on('close', () => { denied++; }); });
      await old.getByRole('button', { name: 'Enter', exact: true }).click();
      await expect.poll(() => denied, { timeout: 15_000 }).toBeGreaterThan(0);
      await expect(old.getByRole('status').first()).not.toHaveText('Connected');
      await expect(old.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0);
      await expect(old.getByRole('log')).toHaveCount(0);
    } finally { await oldContext.close(); }

    const availablePort = await startSite();
    const previewOrigin = availablePort.origin;
    await availablePort.close();
    await enter(await issue('Synthetic second visitor', false, { origin: previewOrigin, text: savedText }));
    const secondLog = guest.getByRole('log');
    await send(guest, secondMarker);
    await expect(secondLog).not.toContainText(firstMarker);
    await expect(secondLog).not.toContainText(privateMarker);
    await expect(secondLog).not.toContainText('fix tracked.txt');
    await expect(chat.getByRole('log')).toContainText(firstMarker);
    await expect(chat.getByRole('log')).toContainText(secondMarker);
    await expect(image).toBeVisible({ timeout: 30_000 });
    await expect(guest.getByRole('textbox', { name: 'Address', exact: true })).toHaveValue(previewOrigin + '/');
    await bar.getByRole('button', { name: 'Finish', exact: true }).click();
    await expect(bar).toContainText('Completed', { timeout: 45_000 });
    await expect(guest.getByRole('status').first()).toHaveText('Access closed', { timeout: 15_000 });
    await expect.poll(async () => {
      try { await fetch(previewOrigin, { signal: AbortSignal.timeout(500) }); return false; }
      catch { return true; }
    }).toBe(true);
    expect((await current.stand.rpc('guest.preview.status', { ref })).state).toBe('stopped');
    await expect(bar.getByRole('button', { name: 'Close', exact: true })).toBeEnabled({ timeout: 45_000 });
    const finalStatus = await current.stand.rpc('guest.sessions.status', { ref });
    expect(finalStatus.previousResult?.branch).toBe(firstResult.branch);
    expect(finalStatus.result.state).toBe('empty');
    await expect(bar).toContainText('No changes');
    await expect(bar.locator('code')).toContainText(firstResult.branch);
    expect(await git('show', `${firstResult.branch}:tracked.txt`)).toBe(savedText);
    await expect(row).toBeVisible();
    expect(await row.getAttribute('data-session-id')).toBe(sessionId);
    await expect.poll(async () => { const session = await record(); return session?.id === sessionId && session.lifecycle !== 'closed'; }).toBe(true);
    await bar.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(async () => (await record())?.lifecycle).toBe('closed');
    expect(foreign.hits).toEqual([]);
  } finally {
    try { await demo?.close(); } finally {
      try { await foreign?.close(); } finally { await site.close(); }
    }
  }
  await expect(access(demo!.stand.root)).rejects.toThrow();
});
