import { execFile } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { startGuestDemo } from './guest-demo.js';
import { CABINET_ORIGIN } from './guest-demo-network.mjs';

const exec = promisify(execFile);
const privatePrompt = 'SYNTHETIC_PRIVATE_OWNER_PROMPT: prepare privately for the synthetic guest.';
const privateReply = 'SYNTHETIC_PRIVATE_AGENT_REPLY';

// Invitations must never enter automatic screenshots, recordings or traces, including on failure.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: /^(Message|Сообщение)$/ }).fill(text);
  await page.getByRole('button', { name: /^(Send|Отправить)$/ }).click();
}

async function browserMaterial(demo: Awaited<ReturnType<typeof startGuestDemo>>): Promise<void> {
  const guest = demo.guest.page;
  const image = guest.getByRole('img', { name: 'Удалённая страница', exact: true });
  // Read fixture geometry only; all site actions travel through the real guest canvas and Relay.
  const siteGeometry = async (selector: string) => {
    type Rect = { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number };
    let measured: Rect | null = null;
    await expect.poll(async () => {
      measured = await demo.owner.evaluate(async ({ webContents }, target) => {
        const contents = webContents.getAllWebContents().find(value => value.getURL() === target.origin + '/');
        if (!contents) return null;
        return contents.executeJavaScript(`(() => { const node = document.querySelector(${JSON.stringify(target.selector)}); if (!node || node.getClientRects().length === 0) return null; const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, viewportWidth: innerWidth, viewportHeight: innerHeight }; })()`);
      }, { origin: CABINET_ORIGIN, selector }) as Rect | null;
      return measured !== null;
    }, { message: `visible synthetic site control ${selector}`, timeout: 15_000 }).toBe(true);
    const rect = measured as Rect | null;
    const box = await image.boundingBox();
    const scaleX = box!.width / rect!.viewportWidth, scaleY = box!.height / rect!.viewportHeight;
    return {
      position: { x: (rect!.x + rect!.width / 2) * scaleX, y: (rect!.y + rect!.height / 2) * scaleY },
      screen: { x: box!.x + rect!.x * scaleX, y: box!.y + rect!.y * scaleY, width: rect!.width * scaleX, height: rect!.height * scaleY },
    };
  };
  const clickSite = async (selector: string) => { await image.click({ position: (await siteGeometry(selector)).position }); };
  await expect(guest.getByRole('textbox', { name: 'Адрес', exact: true })).toHaveValue(CABINET_ORIGIN + '/', { timeout: 30_000 });
  await guest.getByRole('combobox', { name: 'Размер экрана', exact: true }).selectOption('desktop');
  await expect(image).toHaveAttribute('width', '1280', { timeout: 15_000 });
  await expect(image).toHaveAttribute('height', '800');
  await expect(guest.getByRole('button', { name: 'Управлять страницей', exact: true })).toBeEnabled({ timeout: 15_000 });
  await clickSite('#login-form button');
  const tools = guest.getByRole('toolbar', { name: 'Материалы браузера', exact: true });
  const context = guest.getByRole('region', { name: 'Материалы браузера', exact: true });
  const hover = guest.locator('.guest-browser-hover');
  for (const [mode, color] of [['Выбрать элемент', 'rgb(59, 130, 246)'], ['Аннотации', 'rgb(245, 158, 11)']] as const) {
    const tool = tools.getByRole('button', { name: mode, exact: true });
    await tool.click();
    for (const selector of ['#save', '#display-name']) {
      const { position, screen } = await siteGeometry(selector);
      await image.hover({ position });
      await expect(hover).toBeVisible();
      await expect(hover).toHaveCSS('border-top-style', 'solid');
      await expect(hover).toHaveCSS('border-color', color);
      await expect.poll(async () => {
        const box = await hover.boundingBox();
        return box ? Math.max(Math.abs(box.x - screen.x), Math.abs(box.y - screen.y), Math.abs(box.width - screen.width), Math.abs(box.height - screen.height)) : Infinity;
      }, { message: `${mode}: hover follows scaled ${selector} geometry` }).toBeLessThanOrEqual(2);
      await expect(context.getByRole('textbox', { name: /^Комментарий / })).toHaveCount(0);
      await expect(tools.getByRole('button', { name: /^Материалы браузера \(/ })).toHaveCount(0);
    }
    await tool.hover();
    await expect(hover).toBeHidden();
    await tool.click();
  }
  await tools.getByRole('button', { name: 'Console / Network', exact: true }).click();
  await context.getByRole('button', { name: 'Записать Console / Network', exact: true }).click();
  await clickSite('#save');
  await context.getByRole('tab', { name: /^Network \(/ }).click();
  const request = context.getByRole('checkbox', { name: /network POST 500 .*https:\/\/shop\.example\.test\/api\/profile/ });
  await expect(request).toBeVisible({ timeout: 15_000 });
  await request.check();
  await context.getByRole('checkbox', { name: /^Включить тело / }).check();
  await context.getByRole('tab', { name: /^Console \(/ }).click();
  await context.getByRole('checkbox', { name: /console .*DEMO-SAVE-500.*demo-safe-label/ }).check();
  await context.getByRole('button', { name: 'Закрыть диагностику', exact: true }).click();
  await tools.getByRole('button', { name: 'Аннотации', exact: true }).click();
  await clickSite('#save');
  await context.getByRole('textbox', { name: 'Комментарий 1', exact: true }).fill('Synthetic save failure annotation');
  await expect(context.getByRole('checkbox', { name: 'Включить снимок', exact: true })).toBeChecked();
  await context.getByRole('button', { name: 'Предпросмотр материала', exact: true }).click();
  const preview = guest.getByRole('dialog', { name: 'Предпросмотр материала браузера', exact: true });
  await expect(preview).toContainText('DEMO-SAVE-500');
  await expect(preview).toContainText('demo-safe-label');
  await expect(preview).toContainText('Synthetic save failure annotation');
  await expect(preview.getByRole('img')).toBeVisible();
  const add = preview.getByRole('button', { name: 'Добавить в черновик чата', exact: true });
  await expect(add).toBeDisabled();
  await preview.getByRole('checkbox', { name: 'Я проверил материал, который увидят владелец и агент', exact: true }).check();
  await add.click();
  await expect(guest.getByRole('button', { name: 'Предпросмотр browser-material.md', exact: true })).toBeVisible();
  await expect(guest.getByRole('button', { name: 'Предпросмотр browser-screenshot.png', exact: true })).toBeVisible();
}

for (const { role, browser } of [{ role: 'debugger', browser: false }, { role: 'planner', browser: false }, { role: 'debugger', browser: true }] as const) {
  test(`Workspace → private preparation → two authors → ${role} → revoke → local result, ${browser ? 'with' : 'without'} browser`, async () => {
    test.setTimeout(browser ? 300_000 : 240_000);
    const demo = await startGuestDemo({ headless: true, locale: 'ru-RU' });
    try {
      const owner = await demo.owner.firstWindow();
      owner.setDefaultTimeout(15_000);
      demo.guest.page.setDefaultTimeout(15_000);
      const git = async (...args: string[]) => (await exec('/usr/bin/git', ['-C', demo.stand.projectPath, ...args], { env: demo.stand.electronEnv })).stdout;
      await writeFile(path.join(demo.stand.projectPath, 'tracked.txt'), 'initial\nSYNTHETIC_OWNER_UNCOMMITTED\n');
      const before = { head: await git('rev-parse', 'HEAD'), branch: await git('branch', '--show-current'), status: await git('status', '--porcelain=v1'), diff: await git('diff') };

      const card = owner.locator('[data-work-key]').filter({ hasText: 'Synthetic guest Workspace' });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await card.locator('[data-work-title]').click({ button: 'right' });
      await owner.getByRole('menuitem', { name: /^(New guest session…|Новая гостевая сессия…)$/ }).click();
      const dialog = owner.getByRole('dialog');
      await dialog.getByRole('combobox', { name: /^(Role|Роль)$/ }).click();
      await owner.getByRole('option', { name: role === 'debugger' ? /Debugger|Специалист по отладке/ : /Planner|Планировщик/ }).click();
      await dialog.getByLabel(/^(Session name|Название сессии)$/).fill(`Synthetic ${role} guest`);
      await dialog.getByLabel(/^(Private preparation prompt|Приватный промпт подготовки)$/).fill(privatePrompt);
      await expect(dialog.getByRole('button', { name: /^(Prepare session|Подготовить сессию)$/ })).toBeEnabled({ timeout: 20_000 });
      await dialog.getByRole('button', { name: /^(Prepare session|Подготовить сессию)$/ }).click();
      await dialog.getByRole('button', { name: /^(Open conversation|Открыть разговор)$/ }).click();
      const chat = owner.getByTestId('guest-owner-chat');
      const accessBar = chat.getByRole('region', { name: /^(Guest session|Гостевая сессия)$/ });
      const ownerLog = chat.getByRole('log');
      await expect(ownerLog).toContainText(privatePrompt);
      await expect(ownerLog).toContainText(privateReply, { timeout: 45_000 });
      const details = accessBar.locator('summary').filter({ hasText: /^(Session details|Подробности сессии)$/ });
      await details.click();
      await expect(accessBar).toContainText(`builtin:${role}`);
      await expect(accessBar).toContainText(before.head.trim());
      await details.click();

      await accessBar.getByRole('button', { name: /^(Issue invitation|Выдать приглашение)$/ }).click();
      const invitation = owner.getByRole('dialog');
      await invitation.getByLabel(/^(Guest name|Имя гостя)$/).fill('Synthetic visitor');
      await invitation.getByLabel(/^(Trusted guest client origin \(HTTPS\)|Доверенный источник гостевого клиента \(HTTPS\))$/).fill(demo.network.webOrigin);
      await expect(invitation.getByRole('checkbox')).not.toBeChecked();
      if (browser) {
        await invitation.getByRole('checkbox').check();
        await invitation.getByLabel(/^(Starting site URL \(HTTPS, port 443\)|Начальный URL сайта \(HTTPS, порт 443\))$/).fill(CABINET_ORIGIN + '/');
      }
      // Always forget the secret before a failure can produce a diagnostic DOM snapshot.
      try {
        await invitation.getByRole('button', { name: /^(Issue link|Выдать ссылку)$/ }).click();
        const link = invitation.getByLabel(/^(Invitation link|Ссылка приглашения)$/);
        await link.waitFor({ state: 'visible' });
        const url = await link.inputValue();
        await invitation.getByRole('button', { name: /^(Forget link|Забыть ссылку)$/ }).click();
        await demo.openInvitation(url);
      } finally {
        if (await invitation.getByLabel(/^(Invitation link|Ссылка приглашения)$/).count()) await owner.keyboard.press('Escape');
      }
      await expect.poll(() => demo.guest.page.evaluate(() => location.hash === '')).toBe(true);
      await demo.guest.page.getByRole('button', { name: 'Войти', exact: true }).click();
      await expect(demo.guest.page.getByRole('status').first()).toHaveText('Подключено', { timeout: 30_000 });
      const guestLog = demo.guest.page.getByRole('log');
      if (!browser) await expect(demo.guest.page.getByText('Браузер недоступен в этой сессии. Вы можете продолжить разговор в чате.', { exact: true })).toBeVisible();
      await expect(guestLog).not.toContainText(privatePrompt);
      await expect(guestLog).not.toContainText(privateReply);

      await expect(ownerLog.getByRole('separator').filter({ hasText: /Shared conversation started|Началась общая переписка/ })).toBeVisible({ timeout: 10_000 });
      await expect(chat.getByRole('region', { name: /^(Shared conversation|Общая переписка)$/ })).toBeVisible();
      await expect(chat.getByRole('textbox', { name: /^(Message|Сообщение)$/ })).toBeEnabled({ timeout: 10_000 });
      await send(owner, 'Synthetic owner shared message');
      await expect(ownerLog.locator('[data-author="owner"]').filter({ hasText: 'Synthetic owner shared message' })).toHaveCount(1, { timeout: 15_000 });
      await expect(guestLog.locator('[data-author="owner"]')).toContainText('Synthetic owner shared message', { timeout: 15_000 });
      await expect(guestLog.locator('[data-author="agent"]').filter({ hasText: 'Synthetic owner shared message' })).toHaveCount(1, { timeout: 45_000 });
      if (browser) await browserMaterial(demo);
      const question = browser ? 'Synthetic guest report DEMO-SAVE-500' : 'Synthetic guest shared question';
      await send(demo.guest.page, question);
      for (const log of [ownerLog, guestLog]) {
        await expect(log.locator('[data-author="guest"]').filter({ hasText: question })).toHaveCount(1, { timeout: 15_000 });
      }
      if (browser) {
        const sessionId = await owner.locator('[data-session-id]').getAttribute('data-session-id');
        if (!sessionId) throw new Error('Synthetic guest session row is missing');
        const ref = { projectPath: demo.stand.projectPath, workId: demo.stand.workId, sessionId };
        const history = await demo.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
        if (history.type !== 'chat.history') throw new Error('Shared history is unavailable');
        const reports = history.messages.filter(message => message.author.kind === 'guest' && message.text === question);
        expect(reports).toHaveLength(1);
        expect(reports[0]!.attachmentIds).toHaveLength(2);
        const files = createGuestAttachments(message => demo.stand.rpc('guest.chat.request', { ref, message }));
        const materials = await Promise.all(reports[0]!.attachmentIds.map(id => files.get(id)));
        const markdown = materials.find(value => value.mime === 'text/plain')!;
        const screenshot = materials.find(value => value.mime === 'image/png')!;
        expect(markdown.screenshotId).toBe(screenshot.attachmentId);
        const text = new TextDecoder().decode(markdown.data);
        expect(text).toContain('POST ' + CABINET_ORIGIN + '/api/profile 500');
        expect(text).toContain('DEMO-SAVE-500');
        expect(text).toContain('demo-safe-label');
        expect(text).toContain('Synthetic save failure annotation');
        expect(text.match(/\{\{parley:screenshot\}\}/g)).toHaveLength(1);
        expect(text).not.toContain('synthetic-demo-token');
        expect(text).not.toContain('guest_demo_login');
        expect([...screenshot.data.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        for (const log of [ownerLog, guestLog]) await expect(log.locator('[data-author="guest"]').filter({ hasText: question }).getByRole('button', { name: /^(Attachment|Вложение) / })).toHaveCount(2);
      }
      for (const log of [ownerLog, guestLog]) await expect(log.locator('[data-author="agent"]').filter({ hasText: question })).toHaveCount(1, { timeout: 45_000 });
      await send(demo.guest.page, 'исправь tracked.txt');
      if (role === 'debugger') {
        const allow = chat.getByTestId('guest-owner-local-feed').getByTestId('card-allow');
        await expect(allow).toBeVisible({ timeout: 45_000 });
        await expect(demo.guest.page.getByTestId('card-allow')).toHaveCount(0);
        expect(await readFile(path.join(demo.stand.projectPath, 'tracked.txt'), 'utf8')).toBe('initial\nSYNTHETIC_OWNER_UNCOMMITTED\n');
        await allow.click();
      }
      const reply = role === 'debugger' ? 'Fixed tracked.txt in the isolated copy.' : 'Read-only Planner: I can discuss the requested fix; files stay unchanged.';
      for (const log of [ownerLog, guestLog]) await expect(log.locator('[data-author="agent"]').filter({ hasText: reply })).toHaveCount(1, { timeout: 45_000 });
      const shared = await guestLog.locator('article').evaluateAll(nodes => nodes.map(node => ({ id: node.getAttribute('data-message-id'), author: node.getAttribute('data-author') })));
      expect(new Set(shared.filter(message => message.author !== 'system').map(message => message.author))).toEqual(new Set(['owner', 'guest', 'agent']));
      await expect.poll(async () => ownerLog.locator('article').evaluateAll((nodes, ids) => nodes.filter(node => ids.includes(node.getAttribute('data-message-id'))).map(node => ({ id: node.getAttribute('data-message-id'), author: node.getAttribute('data-author') })), shared.map(message => message.id))).toEqual(shared);

      await accessBar.getByRole('button', { name: /^(Revoke access|Отозвать доступ)$/ }).click();
      await expect(demo.guest.page.getByRole('status').filter({ hasText: /^Доступ закрыт$/ })).toBeVisible({ timeout: 15_000 });
      await expect(demo.guest.page.getByRole('textbox', { name: 'Сообщение', exact: true })).toHaveCount(0);
      await expect(accessBar).toContainText(/The conversation is private again|Разговор снова приватный/);
      await expect(chat.getByRole('region', { name: /^(Private conversation|Приватная переписка)$/ })).toBeVisible({ timeout: 10_000 });
      await expect(chat.getByRole('textbox', { name: /^(Message|Сообщение)$/ })).toBeEnabled({ timeout: 10_000 });
      const agentReplies = await ownerLog.locator('[data-author="agent"]').count();
      await send(owner, 'SYNTHETIC_PRIVATE_CONTINUATION');
      await expect(ownerLog.locator('[data-author="owner"]').filter({ hasText: 'SYNTHETIC_PRIVATE_CONTINUATION' })).toHaveCount(1, { timeout: 15_000 });
      await expect(ownerLog.locator('[data-author="agent"]')).toHaveCount(agentReplies + 1, { timeout: 45_000 });
      await expect(ownerLog.locator('[data-author="agent"]').last().locator('p')).not.toBeEmpty();
      await expect(demo.guest.page.locator('body')).not.toContainText('SYNTHETIC_PRIVATE_CONTINUATION');
      await accessBar.getByRole('button', { name: /^(Get result|Получить результат)$/ }).click();
      await expect(accessBar).toContainText(role === 'debugger' ? /Saved to local branch|Сохранено в локальную ветку/ : /No changes|Правок нет/, { timeout: 45_000 });
      const branches = (await git('for-each-ref', '--format=%(refname:short)', 'refs/heads/guest/')).trim().split('\n').filter(Boolean);
      if (role === 'debugger') {
        expect(branches).toHaveLength(1);
        expect(branches[0]).toMatch(/^guest\//);
        await expect(accessBar.locator('code')).toHaveText(branches[0]!);
        expect(await git('diff', '--name-only', before.head.trim(), branches[0]!)).toBe('tracked.txt\n');
        expect(await git('show', `${branches[0]}:tracked.txt`)).toBe('initial\n# SYNTHETIC_GUEST_FIX\n');
        expect(await git('ls-tree', '-r', '--name-only', branches[0]!)).toBe('.gitignore\ntracked.txt\n');
      } else expect(branches).toEqual([]);
      expect({ head: await git('rev-parse', 'HEAD'), branch: await git('branch', '--show-current'), status: await git('status', '--porcelain=v1'), diff: await git('diff') }).toEqual(before);
    } finally { await demo.close(); }
    await expect(access(demo.stand.root)).rejects.toThrow();
  });
}
