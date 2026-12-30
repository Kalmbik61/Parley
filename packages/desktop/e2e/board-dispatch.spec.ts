import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addSession, closeWorkDb, transitionSession, workDb } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { addTask } from './add-task.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { readStoredMapE2E, replaceStoredMapE2E, withoutLettersE2E } from './stored-map.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Диспетчер доски, этап 1, глазами человека во Flow в окне 800×500 (спека 2026-12-07, «Что видит человек»; план, задача 1.11).
 *
 * Настоящий хост и настоящий диспетчер, вместо `claude` — `stub-echo-agent.mjs`. Ускорителя тика нет и в продукт его никто не
 * добавлял: тик диспетчера — раз в 60 с (`BOARD_TICK_MS`), поэтому каждое ожидание тика — до 90 с, а тест главного пути — 420 с.
 * Снимки — только в `test-results/board-dispatch/` (не коммитятся): отсчёт, `needs-you`, `failed` в Backlog и форма, по две темы.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const shots = path.resolve(dirname, '../test-results/board-dispatch');

const TICK_WAIT_MS = 90_000;
const WORK_CONCURRENT = 24;
const CARD_TITLE = 'Update zod to 4.2 and fix the types';

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

async function setTheme(app: ElectronApplication, window: Page, theme: 'light' | 'dark'): Promise<void> {
  await app.evaluate(({ nativeTheme }, source) => { nativeTheme.themeSource = source; }, theme);
  await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
  await window.waitForTimeout(300);
}

/** Снимок без всплывашек в обеих темах: `<name>-light.png` и `<name>-dark.png`. */
async function snapBoth(app: ElectronApplication, window: Page, name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }), { width, height });
}

/** Дескриптор базы ядра один на процесс и выбирается по `PARLEY_HOME` (как в `stored-map.ts`): на время вызова — дом теста. */
function inHome<T>(home: string, action: () => T): T {
  const before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try {
    return action();
  } finally {
    if (before === undefined) delete process.env['PARLEY_HOME'];
    else process.env['PARLEY_HOME'] = before;
    closeWorkDb();
  }
}

test.describe('Диспетчер доски, этап 1, окно 800×500 (сквозная приёмка)', () => {
  let home: string;
  let project: string;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('board-dispatch');
    project = await makeTempProject('board-dispatch');
    homeBefore = process.env.PARLEY_HOME;
    process.env.PARLEY_HOME = home;
    await mkdir(shots, { recursive: true });
  });

  test.afterEach(async () => {
    if (homeBefore === undefined) delete process.env.PARLEY_HOME;
    else process.env.PARLEY_HOME = homeBefore;
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  async function launch(): Promise<{ electronApp: ElectronApplication; window: Page }> {
    const env = { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    return { electronApp, window };
  }

  /** Работа и одна карточка Backlog; номер карточки берётся из ответа хоста. */
  async function seed(window: Page): Promise<{ workId: string; cardId: string }> {
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-board-dispatch', goal: '' });
    return { workId, cardId: await addTask(window, project, CARD_TITLE) };
  }

  /** Flow открывается на Overview; проект из файлов он к этому моменту переводит в базу сам. */
  async function showBoard(window: Page): Promise<void> {
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: /^Flow/ }).click();
    await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  }

  async function openBoard(window: Page, workId: string): Promise<Locator> {
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await showBoard(window);
    const card = window.locator('article[data-task]').filter({ hasText: CARD_TITLE });
    await expect(card).toBeVisible({ timeout: 20_000 });
    return card;
  }

  const column = (window: Page, title: string): Locator => window.locator(`section[data-flow-column][aria-label="${title}"]`);

  /** Меню задачи — правой кнопкой по карточке; рисуется порталом вне неё. */
  async function menu(window: Page, card: Locator): Promise<Locator> {
    await card.click({ button: 'right' });
    const opened = window.getByRole('menu');
    await expect(opened).toBeVisible();
    return opened;
  }

  async function pick(window: Page, card: Locator, action: string): Promise<void> {
    await (await menu(window, card)).locator(`[data-card-action="${action}"]`).click();
  }

  /** Какие пункты есть и каких нет; меню после проверки закрыто. */
  async function expectMenu(window: Page, card: Locator, present: string[], absent: string[] = []): Promise<void> {
    const opened = await menu(window, card);
    for (const action of present) await expect(opened.locator(`[data-card-action="${action}"]`)).toBeVisible();
    for (const action of absent) await expect(opened.locator(`[data-card-action="${action}"]`)).toHaveCount(0);
    await window.keyboard.press('Escape');
    await expect(opened).toHaveCount(0);
  }

  async function delegate(window: Page, card: Locator, shotApp: ElectronApplication | null = null): Promise<void> {
    await pick(window, card, 'assign');
    const form = window.getByRole('dialog');
    await expect(form.locator('[data-delegate-field="role"]')).toHaveValue('builtin:executor', { timeout: 20_000 });
    await expect(form.locator('[data-delegate-field="provider"]')).toHaveValue('claude', { timeout: 20_000 });
    if (shotApp !== null) await snapBoth(shotApp, window, 'delegate-form');
    await form.locator('[data-card-action="delegate-go"]').click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });
  }

  test('Delegate → отсчёт → Cancel → Delegate → Start now → needs-you → сессию закрыли → Failed → Start again', async () => {
    // Запуск окна и подготовка до 60 с, два настоящих тика по 90 с, остальные ожидания по 20–30 с и снимки в двух темах.
    test.setTimeout(420_000);
    const { electronApp, window } = await launch();
    const { workId } = await seed(window);
    const card = await openBoard(window, workId);
    const line = card.locator('[data-task-run="waiting"]');

    // 1–2. Assign: форма, отсчёт, в меню Start now и Cancel вместо «Send to…».
    await expectMenu(window, card, ['send', 'assign']);
    await delegate(window, card, electronApp);
    await expect(line).toContainText(/Starts in [12]:\d\d · Executor · Claude/, { timeout: 20_000 });
    await expectMenu(window, card, ['dispatch-start-now', 'dispatch-cancel'], ['send', 'assign']);
    await snapBoth(electronApp, window, 'countdown');

    // Cancel: строки нет, «Send to…» вернулась, сессия не создана.
    await pick(window, card, 'dispatch-cancel');
    await expect(card.locator('[data-task-run]')).toHaveCount(0, { timeout: 20_000 });
    await expectMenu(window, card, ['send', 'assign']);
    const afterCancel = await call<{ entries: Array<{ map: { sessions: unknown[] } }> }>(window, 'works.list', {});
    expect(afterCancel.entries.flatMap((entry) => entry.map.sessions)).toHaveLength(0);

    // 3. Assign снова, Start now: задача в In progress, `From the board · attempt 1 of 3`, сессия слева.
    await delegate(window, card);
    await pick(window, card, 'dispatch-start-now');
    await expect(card.locator('[data-task-run="running"]')).toContainText('From the board · attempt 1 of 3', { timeout: TICK_WAIT_MS });
    await expect(column(window, 'In progress').locator('article[data-task]')).toHaveCount(1);
    await expect(window.getByText(/b-\d+ · Executor · bd\d+-1/).first()).toBeVisible({ timeout: 20_000 });

    const list = await call<{ entries: Array<{ projectPath: string; map: { work: { id: string }; sessions: Array<{ id: string; label: string }> } }> }>(window, 'works.list', {});
    const entry = list.entries.find((item) => item.map.work.id === workId)!;
    const session = entry.map.sessions.find((item) => /Executor/.test(item.label))!;
    expect(session.label).toMatch(/^b-\d+ · Executor · bd\d+-1$/);

    // 6. Итог `failed` записан через ядро: за тик задача в In progress с `Waits for you: …`, в меню Keep waiting.
    const map = readStoredMapE2E(home, project, workId);
    const stored = map.sessions.find((item) => item.id === session.id)!;
    stored.result = 'failed';
    stored.resultAt = new Date().toISOString();
    stored.summary = 'tests do not build';
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(map));
    await expect(card.locator('[data-task-run="needs-you"]')).toContainText('Waits for you: the session reported failed: tests do not build', { timeout: TICK_WAIT_MS });
    await expect(column(window, 'In progress').locator('article[data-task]')).toHaveCount(1);
    await expectMenu(window, card, ['dispatch-keep-waiting', 'status']);
    // Колонка In progress вторая, и при 800×500 она частью за правым краем доски: прокручиваем её в поле зрения для снимка.
    await card.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'needs-you');

    // 7. Сессию закрыли действием окна: за тик задача вернулась в Backlog с `Failed: …`, Start again и Clear.
    await call(window, 'sessions.close', { ref: { projectPath: entry.projectPath, workId, sessionId: session.id } });
    const backlog = column(window, 'Backlog').locator('article[data-task]');
    await expect(backlog.locator('[data-task-run="failed"]').first()).toContainText(
      'Failed: the session was closed before it handed in the card · attempt 1 of 3', { timeout: TICK_WAIT_MS });
    await expect(backlog.locator('[data-card-action="dispatch-start-again"]')).toBeEnabled();
    await expectMenu(window, backlog, ['dispatch-clear']);
    // Доска была прокручена вправо для снимка needs-you: задача Backlog возвращается в поле зрения целиком, от левого края.
    await column(window, 'Backlog').scrollIntoViewIfNeeded();
    await backlog.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'failed');

    // Start again: отсчёт снова.
    await backlog.locator('[data-card-action="dispatch-start-again"]').click();
    await expect(backlog.locator('[data-task-run="waiting"]')).toContainText(/Starts in [12]:\d\d · Executor · Claude/, { timeout: 20_000 });
  });

  test('бюджет работы полон: Start now — карточка остаётся в Backlog с `Waits:`, сессия не создана', async () => {
    test.setTimeout(240_000);
    const { window } = await launch();
    const { workId } = await seed(window);
    // Сперва Flow переводит проект в базу: при живых сессиях он остался бы в файлах.
    const card = await openBoard(window, workId);
    // Занято workConcurrent слотов: активные сессии без процесса, как в `budget.test.ts`.
    const map = readStoredMapE2E(home, project, workId);
    for (let index = 0; index < WORK_CONCURRENT; index += 1) {
      const filler = addSession(map, { provider: 'claude', label: `filler ${index + 1}`, task: 'holds a slot' });
      transitionSession(map, filler.id, 'active');
    }
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(map));
    await delegate(window, card);
    await pick(window, card, 'dispatch-start-now');
    await expect(card.locator('[data-task-run="waiting"]')).toContainText('Waits: the workspace launch budget is full', { timeout: TICK_WAIT_MS });
    await expect(column(window, 'In progress').locator('article[data-task]')).toHaveCount(0);
    const list = await call<{ entries: Array<{ map: { work: { id: string }; sessions: Array<{ label: string }> } }> }>(window, 'works.list', {});
    const sessions = list.entries.find((item) => item.map.work.id === workId)!.map.sessions;
    expect(sessions).toHaveLength(WORK_CONCURRENT);
    expect(sessions.some((item) => /Executor/.test(item.label))).toBe(false);
  });

  test('перезапуск: ждущая запись со сроком 40 минут назад не стартует — `Not started: …`', async () => {
    test.setTimeout(240_000);
    const first = await launch();
    const { workId, cardId } = await seed(first.window);
    await openBoard(first.window, workId);
    await stopApp(app);
    app = null;
    await stopHost(home);

    // Запись и часы тика — прямо в базу, пока хоста нет: разрыв 41 минута, срок записи внутри него (`catchUp`, BOARD_OVERDUE_MAX_MS).
    const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
    inHome(home, () => {
      const db = workDb();
      db.prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, model, worktree,
        prompt, state, reason, detail, start_at, attempts, retries, label, run_ref, return_to_json, return_tries, seen_result, seen_summary_hash,
        last_seen_at, ack_at, done_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'delegate', ?, 'claude', NULL, 0, '', 'waiting', NULL, '', ?, 0, 0,
        NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, ?, ?)`)
        .run('bd1', project, project, cardId, workId, JSON.stringify({ kind: 'role', role: 'builtin:executor' }), ago(40), ago(42), ago(42));
      db.prepare('INSERT INTO board_dispatch_clock (id, ticked_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET ticked_at = excluded.ticked_at').run(ago(41));
    });

    const second = await launch();
    const card = await openBoard(second.window, workId);
    await expect(card.locator('[data-task-run="expired"]').first()).toContainText(
      'Not started: Parley was closed or the Mac was asleep when it was due', { timeout: TICK_WAIT_MS });
    await expect(card.locator('[data-card-action="dispatch-start-again"]')).toBeVisible();
    await expectMenu(second.window, card, ['dispatch-clear']);
    const list = await call<{ entries: Array<{ map: { work: { id: string }; sessions: unknown[] } }> }>(second.window, 'works.list', {});
    expect(list.entries.find((item) => item.map.work.id === workId)!.map.sessions).toHaveLength(0);
  });

  test('Delegate на рецепт builtin:debug → комната, строка ленты, решение ведущего, архив комнаты → Failed', async () => {
    // Запуск окна и подготовка до 60 с, один настоящий тик до 90 с (после архива), остальные ожидания по 20–30 с и снимки.
    test.setTimeout(420_000);
    const { electronApp, window } = await launch();
    const { workId } = await seed(window);
    const card = await openBoard(window, workId);

    // 1. Delegate… → Recipe → builtin:debug; состав, строка про free и discussion, чекбокса worktree нет.
    await pick(window, card, 'assign');
    const form = window.getByRole('dialog');
    await expect(form.locator('[data-delegate-field="role"]')).toHaveValue('builtin:executor', { timeout: 20_000 });
    await form.locator('[data-delegate-mode="recipe"]').click();
    await expect(form.locator('[data-delegate-field="worktree"]')).toHaveCount(0);
    await form.locator('[data-delegate-field="recipe"]').selectOption('builtin:debug');
    const recipeName = (await form.locator('[data-delegate-field="recipe"] option:checked').textContent()) ?? '';
    expect(recipeName).not.toBe('');
    await expect(form.locator('[data-delegate-recipe-agents] li').first()).toBeVisible();
    await expect(form.locator('[data-agent-status]:not([data-agent-status="ready"])')).toHaveCount(0);
    await expect(form.getByText('The board can start any recipe, including free and discussion rooms: your Delegate is the Go.')).toBeVisible();
    await expect(form.locator('[data-card-action="delegate-go"]')).toBeEnabled();
    await snapBoth(electronApp, window, 'recipe-form');
    await form.locator('[data-card-action="delegate-go"]').click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });
    await expect(card.locator('[data-task-run="waiting"]')).toContainText(new RegExp(`Starts in [12]:\\d\\d · ${recipeName} · Claude`), { timeout: 20_000 });

    // 2. Start now: карточка в In progress, цель — комната, `From the board · attempt 1 of 3`.
    await pick(window, card, 'dispatch-start-now');
    const running = column(window, 'In progress').locator('article[data-task]');
    await expect(running.locator('[data-task-run="running"]')).toContainText('From the board · attempt 1 of 3', { timeout: TICK_WAIT_MS });
    const stored = readStoredMapE2E(home, project, workId);
    expect(stored.rooms).toHaveLength(1);
    const room = stored.rooms[0]!;
    expect(room.title).toMatch(/^b-\d+ · .+ · bd\d+-1$/);
    expect(room.start?.by).toBe('board');
    await expect(running).toContainText(room.title);
    await expect(window.getByText(room.title).first()).toBeVisible();
    expect(stored.sessions.length).toBeGreaterThan(1);
    expect(stored.sessions.every((item) => item.origin === 'board')).toBe(true);
    // Тест не запускает настоящих CLI: все сессии комнаты на заглушке (provider claude + PARLEY_CLAUDE_BIN), диалогов согласия нет.
    expect(stored.sessions.every((item) => item.provider === 'claude')).toBe(true);
    await expect(window.getByRole('dialog')).toHaveCount(0);

    // Комната: первая строка ленты и чип «Started from a board card».
    await window.getByText(room.title).first().click();
    await expect(window.getByText(/^Started from board card b-\d+ with recipe /)).toBeVisible({ timeout: 20_000 });
    await expect(window.getByRole('button', { name: recipeName, exact: true })).toHaveAttribute('title', `Recipe: ${recipeName} · started from a board card`);
    await showBoard(window);
    const runningCard = column(window, 'In progress').locator('article[data-task]');
    await expect(runningCard).toBeVisible();
    await runningCard.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'recipe-running');

    // 3. Решение ведущего без плана через ядро (черновик плана для checklist — не в несколько строк, шаг про «the room plan» пропущен): карточка говорит об этом сразу, тика не ждёт.
    const withDecision = readStoredMapE2E(home, project, workId);
    const target = withDecision.rooms.find((item) => item.id === room.id)!;
    target.proposal = { id: 'p-01', kind: 'decision', from: target.lead ?? withDecision.sessions[0]!.id, text: 'Ship it?', rev: 0, at: new Date().toISOString() };
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(withDecision));
    await expect(runningCard.locator('[data-task-run="running"]')).toContainText("Waits for you: the room's decision", { timeout: 20_000 });

    // 4. Комната в архив действием окна (`rooms.archive`, сессии остаются): за тик карточка в Backlog с `Failed: the room was archived`.
    await call(window, 'rooms.archive', { projectPath: project, workId, roomId: room.id, stopSessions: false });
    const backlog = column(window, 'Backlog').locator('article[data-task]');
    await expect(backlog.locator('[data-task-run="failed"]').first()).toContainText('Failed: the room was archived', { timeout: TICK_WAIT_MS });
    await expect(backlog.locator('[data-card-action="dispatch-start-again"]')).toBeEnabled();
    await expectMenu(window, backlog, ['dispatch-clear']);
    await column(window, 'Backlog').scrollIntoViewIfNeeded();
    await backlog.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'recipe-failed');
    const after = readStoredMapE2E(home, project, workId);
    const leftActive = after.sessions.filter((item) => item.lifecycle === 'active' || item.lifecycle === 'pending').map((item) => `${item.id}:${item.lifecycle}`);
    // Архив с `stopSessions: false` по замыслу оставляет сессии живыми; тест лишь фиксирует, что видит, и не требует закрытия.
    console.log(`board-dispatch recipe: sessions left after the archive: ${leftActive.join(', ') || 'none'}`);
  });
});
