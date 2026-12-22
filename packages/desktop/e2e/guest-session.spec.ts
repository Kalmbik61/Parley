import { execFile } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { startGuestDemo } from './guest-demo.js';
import { expectOwnerPaused, ownerAudience, ownerChat, ownerFeed, ownerPrompts, ownerReplies, ownerRows, sendOwner } from './guest-owner-window.js';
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
  // Подсветку рисует сама страница в мире участника; у Select это рамка в документе вокруг элемента.
  const highlight = () => demo.owner.evaluate(async ({ webContents }, origin) => {
    const contents = webContents.getAllWebContents().find(value => value.getURL() === origin + '/');
    return contents ? await contents.executeJavaScript(`(() => { const node = [...document.documentElement.children].find(n => n.style?.outlineColor === 'rgb(124, 58, 237)'); if (!node) return null; const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`) as { x: number; y: number; width: number; height: number } | null : null;
  }, CABINET_ORIGIN);
  const select = tools.getByRole('button', { name: 'Выбрать элемент', exact: true });
  await select.click();
  for (const selector of ['#save', '#display-name']) {
    const { position, screen } = await siteGeometry(selector);
    await image.hover({ position });
    const box = (await image.boundingBox())!;
    await expect.poll(async () => {
      const rect = await highlight();
      return rect ? Math.max(Math.abs(rect.x * box.width / 1280 - (screen.x - box.x)), Math.abs(rect.width * box.width / 1280 - screen.width)) : Infinity;
    }, { message: `the page highlights ${selector} under the guest pointer` }).toBeLessThanOrEqual(2);
    await expect(tools.getByRole('button', { name: /^Материалы браузера \(/ })).toHaveCount(0);
  }
  await select.click();
  await expect.poll(highlight).toBeNull();
  // Панель Console | Network — та же, что у владельца: записи после «Записать», «Add to chat» строки и запроса.
  const diagnostics = tools.getByRole('button', { name: 'Console / Network', exact: true });
  await diagnostics.click();
  const panel = context.getByTestId('devtools-panel');
  await expect(panel.locator('[data-console-row], [data-network-row]')).toHaveCount(0);
  await context.getByRole('button', { name: 'Записать Console / Network', exact: true }).click();
  await expect(context.getByRole('button', { name: 'Остановить запись', exact: true })).toBeVisible();
  await clickSite('#save');
  const consoleRow = panel.locator('[data-console-row]').filter({ hasText: 'DEMO-SAVE-500: ошибка POST' });
  await expect(consoleRow).toBeVisible({ timeout: 15_000 });
  await panel.getByRole('tab', { name: /^(Network|Сеть)$/ }).click();
  const request = panel.locator('[data-network-row]').filter({ hasText: '/api/profile' });
  await expect(request).toContainText('500', { timeout: 15_000 });
  await request.click();
  const details = panel.getByTestId('request-details');
  await expect(details).toContainText(CABINET_ORIGIN + '/api/profile');
  await expect(details).not.toContainText('synthetic-demo-token');
  await details.getByRole('tab').nth(2).click();
  await expect(details.getByTestId('response-body')).toContainText('synthetic_save_failure', { timeout: 15_000 });
  const shots = process.env.PARLEY_GUEST_SHOTS ?? test.info().outputPath();
  const viewport = guest.viewportSize();
  for (const size of [{ width: 1280, height: 900 }, { width: 800, height: 600 }]) {
    await guest.setViewportSize(size);
    await expect(details).toBeVisible();
    await guest.screenshot({ path: path.join(shots, `network-${size.width}x${size.height}.png`) });
  }
  if (viewport) await guest.setViewportSize(viewport);
  await details.getByRole('button', { name: /^(Add to chat|Добавить в чат)$/ }).click();
  await expect(guest.getByRole('button', { name: /^Предпросмотр request-.*\.md$/ })).toBeVisible();
  await panel.getByRole('tab', { name: /^(Console|Консоль)$/ }).click();
  await consoleRow.hover();
  await consoleRow.getByRole('button', { name: /^(Add to chat|Добавить в чат)$/ }).click();
  await expect(guest.getByRole('button', { name: /^Предпросмотр console-.*\.md$/ })).toBeVisible();
  await diagnostics.click();
  await expect(panel).toHaveCount(0);
  await tools.getByRole('button', { name: 'Аннотации', exact: true }).click();
  await clickSite('#save');
  const comment = guest.getByRole('textbox', { name: 'Комментарий к аннотации 1', exact: true });
  await comment.fill('Synthetic save failure annotation');
  await comment.press('Enter');
  await guest.getByRole('button', { name: 'Добавить в чат', exact: true }).click();
  await expect(guest.getByRole('button', { name: /^Предпросмотр annotations-.*\.md$/ })).toBeVisible();
  await expect(guest.getByRole('button', { name: 'Предпросмотр browser-screenshot.png', exact: true })).toBeVisible();
}

test('the guest sees that the message is accepted and that the agent is working until the reply is ready', async () => {
  test.setTimeout(240_000);
  const demo = await startGuestDemo({ headless: true, locale: 'ru-RU' });
  try {
    const ref = await demo.stand.prepare({ label: 'Synthetic feedback' });
    const issued = await demo.stand.rpc('guest.invite.create', { ref, guestName: 'Synthetic visitor', expiresAt: Date.now() + 300_000, webOrigin: demo.network.webOrigin });
    await demo.openInvitation(issued.url);
    const page = demo.guest.page;
    page.setDefaultTimeout(30_000);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.getByRole('status').first()).toHaveText('Подключено', { timeout: 30_000 });
    const log = page.getByRole('log');
    // «Отправлено» живёт один обмен с Host: записываем все подписи своего сообщения по мере смены.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { seenStatuses: string[] }).seenStatuses = seen;
      new MutationObserver(() => {
        const text = document.querySelector('[role="log"] [data-author="guest"] [role="status"]')?.textContent;
        if (text && seen.at(-1) !== text) seen.push(text);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await send(page, 'SYNTHETIC_SLOW_REPLY question');
    const own = log.locator('[data-author="guest"]').filter({ hasText: 'SYNTHETIC_SLOW_REPLY question' });
    const status = own.getByRole('status');
    const bubble = log.locator('article[data-preview="true"]');
    await expect(status).toHaveText('У агента', { timeout: 15_000 });
    await expect(bubble).toHaveText('Агент работает…');
    const dots = bubble.locator('[data-typing] > span');
    await expect(dots).toHaveCount(3);

    const shots = process.env.PARLEY_GUEST_SHOTS ?? test.info().outputPath();
    const shoot = async (state: string) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        for (const size of [{ width: 800, height: 600 }, { width: 1280, height: 900 }]) {
          await page.setViewportSize(size);
          await page.screenshot({ path: path.join(shots, `${state}-${size.width}x${size.height}-${colorScheme}.png`) });
        }
      }
    };
    await shoot('working');
    const animation = () => dots.first().evaluate(node => getComputedStyle(node).animationName);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    expect(await animation()).not.toBe('none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await animation()).toBe('none');

    // Once the Host tells the round as live, its own row says the agent is at work instead of the waiting bubble.
    const thinking = log.getByRole('group', { name: 'Действия агента' }).getByText('Думает');
    await expect(thinking).toBeVisible({ timeout: 20_000 });
    await expect(bubble.filter({ hasText: 'Slow reply, first part.' })).toHaveCount(1, { timeout: 20_000 });
    await expect(thinking).toBeVisible();
    await expect(status).toHaveText('Ответ готов', { timeout: 30_000 });
    await expect(bubble).toHaveCount(0);
    await expect(log.locator('article[data-author="agent"][data-message-id]').filter({ hasText: 'Slow reply, last part.' })).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { seenStatuses: string[] }).seenStatuses)).toEqual(['Отправляется', 'Отправлено', 'У агента', 'Ответ готов']);
    await shoot('answered');
  } finally { await demo.close(); }
});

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
      const chat = ownerChat(owner);
      const accessBar = chat.getByRole('region', { name: /^(Guest session|Гостевая сессия)$/ });
      const ownerLog = ownerFeed(owner);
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
      await invitation.getByLabel(/^(Guest connection address \(HTTPS\)|Адрес подключения гостя \(HTTPS\))$/).fill(demo.network.webOrigin);
      await expect(invitation.getByRole('radio', { name: /Session browser|Браузер сессии/ })).toBeChecked();
      if (!browser) await invitation.getByRole('radio', { name: /Chat only|Только чат/ }).check();
      else {
        await invitation.getByLabel(/^(Site to open \(optional\)|Сайт для открытия \(необязательно\))$/).fill(CABINET_ORIGIN + '/');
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

      await expect(ownerLog.getByTestId('chat-switch-divider').filter({ hasText: /Shared conversation started|Началась общая переписка/ })).toBeVisible({ timeout: 10_000 });
      await expect(ownerAudience(owner)).toHaveText(/^(Visible to the guest|Видно гостю)$/, { timeout: 10_000 });
      await sendOwner(owner, 'Synthetic owner shared message');
      const ownPrompt = ownerPrompts(owner).filter({ hasText: 'Synthetic owner shared message' });
      await expect(ownPrompt).toHaveCount(1, { timeout: 15_000 });
      await expect(ownPrompt).toContainText(/Owner|Владелец/, { timeout: 15_000 });
      await expect(guestLog.locator('[data-author="owner"]')).toContainText('Synthetic owner shared message', { timeout: 15_000 });
      await expect(guestLog.locator('[data-author="agent"]').filter({ hasText: 'Synthetic owner shared message' })).toHaveCount(1, { timeout: 45_000 });
      const guestQuestion = (text: string) => ownerPrompts(owner).filter({ hasText: text }).filter({ hasText: /(Guest|Гость) · Synthetic visitor/ });
      if (browser) await browserMaterial(demo);
      const question = browser ? 'Synthetic guest report DEMO-SAVE-500' : 'Synthetic guest shared question';
      await send(demo.guest.page, question);
      await expect(guestLog.locator('[data-author="guest"]').filter({ hasText: question })).toHaveCount(1, { timeout: 15_000 });
      await expect(guestQuestion(question)).toHaveCount(1, { timeout: 45_000 });
      if (browser) {
        const sessionId = await owner.locator('[data-session-id]').getAttribute('data-session-id');
        if (!sessionId) throw new Error('Synthetic guest session row is missing');
        const ref = { projectPath: demo.stand.projectPath, workId: demo.stand.workId, sessionId };
        const history = await demo.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
        if (history.type !== 'chat.history') throw new Error('Shared history is unavailable');
        const reports = history.messages.filter(message => message.author.kind === 'guest' && message.text === question);
        expect(reports).toHaveLength(1);
        expect(reports[0]!.attachmentIds).toHaveLength(4);
        const files = createGuestAttachments(message => demo.stand.rpc('guest.chat.request', { ref, message }));
        const materials = await Promise.all(reports[0]!.attachmentIds.map(id => files.get(id)));
        const markdown = materials.filter(value => value.mime === 'text/plain').map(value => ({ screenshotId: value.screenshotId, text: new TextDecoder().decode(value.data) }));
        const annotations = markdown.find(value => value.screenshotId !== undefined)!;
        const screenshot = materials.find(value => value.mime === 'image/png')!;
        expect(annotations.screenshotId).toBe(screenshot.attachmentId);
        const text = markdown.map(value => value.text).join('\n');
        expect(text).toContain('# Console message');
        expect(text).toContain('synthetic_save_failure');
        expect(text).toContain('POST ' + CABINET_ORIGIN + '/api/profile');
        expect(text).toContain('Status: 500 Internal Server Error');
        expect(text).toContain('DEMO-SAVE-500');
        expect(text).toContain('demo-safe-label');
        expect(text).toContain('Synthetic save failure annotation');
        expect(text.match(/\{\{parley:screenshot\}\}/g)).toHaveLength(1);
        expect(text).not.toContain('synthetic-demo-token');
        expect(text).not.toContain('guest_demo_login');
        expect([...screenshot.data.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        for (const message of [guestLog.locator('[data-author="guest"]').filter({ hasText: question }), guestQuestion(question)]) await expect(message.getByRole('button', { name: /^(Attachment|Вложение) / })).toHaveCount(4);
      }
      await expect(guestLog.locator('[data-author="agent"]').filter({ hasText: question })).toHaveCount(1, { timeout: 45_000 });
      await expect(ownerReplies(owner).filter({ hasText: question })).toHaveCount(1, { timeout: 45_000 });
      await send(demo.guest.page, 'исправь');
      if (role === 'debugger') {
        const allow = chat.getByTestId('card-allow');
        await expect(allow).toBeVisible({ timeout: 45_000 });
        await expect(demo.guest.page.getByTestId('card-allow')).toHaveCount(0);
        expect(await readFile(path.join(demo.stand.projectPath, 'tracked.txt'), 'utf8')).toBe('initial\nSYNTHETIC_OWNER_UNCOMMITTED\n');
        await allow.click();
      }
      const reply = role === 'debugger' ? 'Fixed tracked.txt in the isolated copy.' : 'Read-only Planner: I can discuss the requested fix; files stay unchanged.';
      await expect(guestLog.locator('[data-author="agent"]').filter({ hasText: reply })).toHaveCount(1, { timeout: 45_000 });
      await expect(ownerReplies(owner).filter({ hasText: reply })).toHaveCount(1, { timeout: 45_000 });
      await expect(guestLog.locator('article[data-preview="true"]')).toHaveCount(0, { timeout: 45_000 });
      if (role === 'debugger') {
        // The guest learns which tool ran and nothing about what it ran; the owner's card of the same round has it all.
        await expect(demo.guest.page.getByRole('group', { name: 'Действия агента' }).getByText('Bash', { exact: true })).toBeVisible({ timeout: 15_000 });
        const page = await demo.guest.page.locator('html').evaluate(node => node.textContent ?? '');
        for (const secret of ['printf', 'SYNTHETIC_GUEST_FIX', '>>', 'Lab step', demo.stand.root, demo.stand.projectPath]) expect(page).not.toContain(secret);
        const tool = ownerLog.getByTestId('chat-tool');
        if (!await tool.first().isVisible()) await ownerLog.getByTestId('chat-process-group').getByRole('button').first().click();
        await tool.getByRole('button').first().click();
        await expect(tool.getByTestId('chat-tool-details')).toContainText("printf '# SYNTHETIC_GUEST_FIX");
      }
      const shared = await guestLog.locator('article').evaluateAll(nodes => nodes.map(node => ({ id: node.getAttribute('data-message-id'), author: node.getAttribute('data-author') })));
      expect(new Set(shared.filter(message => message.author !== 'system').map(message => message.author))).toEqual(new Set(['owner', 'guest', 'agent']));
      // Same messages, same order, same authors in the owner's feed: it has no journal ids, so compare by text.
      const sessionId = await owner.locator('[data-session-id]').getAttribute('data-session-id');
      const ref = { projectPath: demo.stand.projectPath, workId: demo.stand.workId, sessionId: sessionId! };
      const journal = await demo.stand.rpc('guest.chat.request', { ref, message: { type: 'chat.history', afterSeq: 0, limit: 100 } });
      if (journal.type !== 'chat.history') throw new Error('Shared history is unavailable');
      const visible = shared.filter(message => message.author !== 'system').map(message => message.id);
      const messages = journal.messages.filter(message => visible.includes(message.id));
      expect(messages.map(message => message.id)).toEqual(visible);
      // The owner's window reads the journal every 2 s: the last round's author can lag behind its prompt.
      await expect(async () => {
        const rows = await ownerRows(demo.owner, owner);
        const found = messages.map(message => rows.flatMap((row, index) => {
          if (row.kind !== (message.author.kind === 'agent' ? 'chat-text' : 'chat-prompt')) return [];
          if (!row.text.includes(message.text.trim())) return [];
          const author = message.author.kind === 'owner' ? /Owner|Владелец/ : message.author.kind === 'guest' ? /(Guest|Гость) · Synthetic visitor/ : null;
          return author === null || author.test(row.text) ? [index] : [];
        }));
        expect(found.map(indexes => indexes.length)).toEqual(messages.map(() => 1));
        const positions = found.map(indexes => indexes[0]!);
        expect(positions).toEqual([...positions].sort((left, right) => left - right));
      }).toPass({ timeout: 15_000 });

      await accessBar.getByRole('button', { name: /^(Close access for everyone|Закрыть доступ всем)$/ }).click();
      await expect(demo.guest.page.getByRole('status').filter({ hasText: /^Доступ закрыт$/ })).toBeVisible({ timeout: 15_000 });
      await expect(demo.guest.page.getByRole('textbox', { name: 'Сообщение', exact: true })).toHaveCount(0);
      await expect(accessBar).toContainText(/Access has ended. Input is disabled|Доступ завершён. Ввод отключён/);
      await expectOwnerPaused(owner);
      await expect(ownerLog).toContainText(question);
      await accessBar.getByRole('button', { name: /^(Finish|Завершить)$/ }).click();
      await expect(accessBar).toContainText(/Completed|Завершено/, { timeout: 45_000 });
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
