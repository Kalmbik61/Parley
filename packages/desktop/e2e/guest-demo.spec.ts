import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { startGuestDemo, waitForGuestDemoClose } from './guest-demo.js';

test('ready manual scenario opens both clients in Russian with honest local CLI replies', async () => {
  test.setTimeout(180_000);
  const demo = await startGuestDemo({ manualDemo: true, headless: true });
  const root = demo.stand.root;
  try {
    const owner = await demo.owner.firstWindow();
    await expect(owner.getByText('Учебная рабочая область', { exact: true }).first()).toBeVisible();
    const ref = await demo.stand.prepare();
    const row = owner.locator(`[data-session-id="${ref.sessionId}"]`);
    await expect(row).toContainText('Учебная гостевая сессия');
    await row.click();
    const privateLog = owner.getByRole('log', { name: 'Приватная переписка' });
    await expect(privateLog).toContainText('Подготовка учебной пробы завершена', { timeout: 45_000 });
    await expect(privateLog).not.toContainText('SYNTHETIC_PRIVATE');
    const issued = await demo.stand.rpc('guest.invite.create', { ref, guestName: 'Гость', expiresAt: Date.now() + 120_000, webOrigin: demo.network.webOrigin,
      browser: { startUrl: 'https://shop.example.test/', allowedOrigins: ['https://shop.example.test'] } });
    await demo.openInvitation(issued.url);
    await expect(demo.guest.page.locator('html')).toHaveAttribute('lang', 'ru');
    await expect(demo.guest.page).toHaveTitle('Гостевая сессия · Parley');
    await demo.guest.page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(demo.guest.page.getByRole('status').first()).toHaveText('Подключено', { timeout: 30_000 });
    const guestLog = demo.guest.page.getByRole('log');
    const ownerLog = owner.getByRole('log', { name: 'Общая переписка' });
    await demo.guest.page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Кнопка Сохранить показывает ошибку');
    await demo.guest.page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const firstLine = 'Учебный CLI получил описание';
    const grownLine = 'Модель материалы не анализировала';
    const lastLine = 'Напишите «исправь», чтобы проверить правку учебного файла.';
    const guestPreview = guestLog.locator('article[data-author="agent"][data-preview="true"]');
    const ownerPreview = ownerLog.locator('article[data-author="agent"][data-preview="true"]');
    const confirmed = 'article[data-author="agent"][data-message-id]';
    const guestConfirmed = guestLog.locator(confirmed).filter({ hasText: firstLine });
    const ownerConfirmed = ownerLog.locator(confirmed).filter({ hasText: firstLine });
    await expect(guestPreview).toContainText(firstLine, { timeout: 45_000 });
    await expect(guestPreview).toHaveCount(1);
    await expect(guestPreview).not.toContainText(grownLine);
    await expect(guestPreview).not.toContainText(lastLine);
    await expect(ownerPreview).toContainText(firstLine, { timeout: 45_000 });
    await expect(ownerPreview).toHaveCount(1);
    await expect(ownerPreview).not.toContainText(grownLine);
    await expect(ownerPreview).not.toContainText(lastLine);
    await expect(guestConfirmed).toHaveCount(0);
    await expect(ownerConfirmed).toHaveCount(0);
    const guestInitialLength = (await guestPreview.innerText()).length;
    const ownerInitialLength = (await ownerPreview.innerText()).length;
    await expect(guestPreview).toContainText(grownLine, { timeout: 15_000 });
    await expect(ownerPreview).toContainText(grownLine, { timeout: 15_000 });
    await expect(guestPreview).toHaveCount(1);
    await expect(ownerPreview).toHaveCount(1);
    expect((await guestPreview.innerText()).length).toBeGreaterThan(guestInitialLength);
    expect((await ownerPreview.innerText()).length).toBeGreaterThan(ownerInitialLength);
    await expect(guestLog).toContainText('Учебный CLI получил описание', { timeout: 45_000 });
    await expect(guestLog).toContainText('Модель материалы не анализировала');
    await expect(ownerLog).toContainText('Учебный CLI получил описание', { timeout: 10_000 });
    await expect(guestConfirmed).toHaveCount(1, { timeout: 45_000 });
    await expect(guestConfirmed).toContainText(lastLine);
    await expect(ownerConfirmed).toHaveCount(1, { timeout: 45_000 });
    await expect(ownerConfirmed).toContainText(lastLine);
    await expect(guestPreview).toHaveCount(0);
    await expect(ownerPreview).toHaveCount(0);
    await expect(guestLog).not.toContainText('Подготовка учебной пробы завершена');
    await expect(guestLog).not.toContainText('Synthetic reply');
  } finally { await demo.close(); }
  await expect(access(root)).rejects.toThrow();
});

test('built owner Desktop and independent guest exchange a real message and close cleanly', async () => {
  test.setTimeout(180_000);
  const demo = await startGuestDemo({ headless: true });
  const root = demo.stand.root;
  try {
    const owner = await demo.owner.firstWindow();
    await expect(owner.locator('body')).toBeVisible();
    const ref = await demo.stand.prepare({ label: 'Synthetic demo conversation' });
    const sessionRow = owner.locator(`[data-session-id="${ref.sessionId}"]`);
    await expect(sessionRow).toBeVisible({ timeout: 15_000 });
    await sessionRow.click();
    const issued = await demo.stand.rpc('guest.invite.create', {
      ref, guestName: 'Synthetic demo guest', expiresAt: Date.now() + 120_000, webOrigin: demo.network.webOrigin,
    });
    expect(new URL(demo.network.webOrigin).host).toBe(demo.stand.relay);
    const documentLoaded = demo.guest.page.waitForResponse(response => response.url() === demo.network.webOrigin + '/' && response.request().isNavigationRequest());
    await demo.openInvitation(issued.url);
    const document = await documentLoaded;
    expect(document.status()).toBe(200);
    const headers = document.headers();
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['content-security-policy']).toContain(`connect-src 'self' wss://${demo.stand.relay}`);
    const health = await demo.guest.page.evaluate(async () => {
      const response = await fetch('/v1/health');
      return { status: response.status, body: await response.json(), mode: response.headers.get('X-Parley-Guest-Mode'),
        protocol: response.headers.get('X-Parley-Guest-Protocol'), client: response.headers.get('X-Parley-Guest-Client') };
    });
    expect(health).toEqual({ status: 200, body: { ok: true }, mode: 'hosted', protocol: '1', client: '1' });
    await expect.poll(() => demo.guest.page.evaluate(() => window.location.hash === '')).toBe(true);
    await demo.guest.page.getByRole('button', { name: 'Enter', exact: true }).click();
    await expect(demo.guest.page.getByRole('status').first()).toHaveText('Connected', { timeout: 30_000 });
    const input = demo.guest.page.getByRole('textbox', { name: 'Message', exact: true });
    await input.fill('Synthetic demo question');
    await demo.guest.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(demo.guest.page.getByRole('log')).toContainText('Synthetic reply to Synthetic demo guest: Synthetic demo question', { timeout: 45_000 });
    const history = await demo.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
    if (history.type !== 'chat.history') throw new Error('Expected the shared chat history');
    expect(history.messages.some((message) => message.author.kind === 'guest' && message.text === 'Synthetic demo question')).toBe(true);
    expect(history.messages.some((message) => message.author.kind === 'agent' && message.text.includes('Synthetic demo question'))).toBe(true);
    await expect(demo.guest.page.getByRole('log')).not.toContainText('SYNTHETIC_PRIVATE');
    await expect(owner.getByRole('log', { name: 'Shared conversation' })).toContainText('Synthetic demo question', { timeout: 10_000 });
    await expect(owner.getByRole('log', { name: 'Shared conversation' })).toContainText('Synthetic reply to Synthetic demo guest:', { timeout: 10_000 });
  } finally { await demo.close(); }
  await expect(access(root)).rejects.toThrow();
});

for (const side of ['owner', 'guest'] as const) {
  test(`manual ${side} window closure disposes both clients and temporary data`, async () => {
    test.setTimeout(120_000);
    const demo = await startGuestDemo({ headless: true });
    try {
      const closed = waitForGuestDemoClose(demo);
      if (side === 'owner') {
        await demo.owner.evaluate(({ BrowserWindow }) => { setImmediate(() => BrowserWindow.getAllWindows()[0]?.close()); });
      } else await demo.guest.page.close();
      await closed;
      expect(demo.guest.browser.isConnected()).toBe(false);
      await expect(access(demo.stand.root)).rejects.toThrow();
      await expect(access(demo.network.caFile)).rejects.toThrow();
    } finally { await demo.close(); }
  });
}

test('manual CLI opens from the worktree root and SIGINT removes its temporary stand', async () => {
  test.setTimeout(120_000);
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', 'packages/desktop/e2e/guest-demo.ts'], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let output = '';
  let diagnostics = '';
  child.stderr.on('data', (chunk: Buffer) => { diagnostics += chunk.toString(); });
  try {
    const project = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Manual demo startup timed out')), 90_000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Manual demo exited before readiness: ${diagnostics}`)); });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const found = /временный проект ([^\n]+)/u.exec(output);
        if (found && output.includes('Ctrl+C')) { clearTimeout(timer); resolve(found[1]!); }
      });
    });
    expect(output.includes('#')).toBe(false);
    child.kill('SIGINT');
    expect((await exited)[0]).toBe(0);
    await expect(access(path.dirname(project))).rejects.toThrow();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      try { await exited; } finally { clearTimeout(timer); }
    }
  }
});
