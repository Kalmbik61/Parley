import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Рецепты комнат в диалоге «New session or room» (P26, спека рецептов 5.2, 6): выбор встроенного рецепта заполняет состав,
 * режим и ведущего; комната создаётся с `mode` и снимком рецепта, её шапка показывает чип и плейбук только для чтения;
 * Save as recipe пишет файл проекта через main, занятое имя не перезаписывается без выбора человека. Настоящий хост,
 * вместо `claude` — заглушка агента, окно Electron; `shell.openPath` в E2E — запись в журнал main (`PARLEY_SHELL=log`).
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
let project = '';

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

interface RoomInMap {
  id: string;
  title: string;
  members: string[];
  lead: string | null;
  mode?: string;
  recipe?: { id: string; name: string; playbook: string } | null;
}

async function roomsOf(window: Page, workId: string): Promise<RoomInMap[]> {
  const snapshot = await call<{ entries: Array<{ map: { work: { id: string }; rooms: RoomInMap[] } }> }>(window, 'works.list', {});
  const entry = snapshot.entries.find((item) => item.map.work.id === workId);
  if (entry === undefined) throw new Error(`работы ${workId} нет в снимке`);
  return entry.map.rooms;
}

const shellLog = (app: ElectronApplication): Promise<Array<{ action: string; path?: string }>> =>
  app.evaluate(() => [...((globalThis as { __parleyShell?: Array<{ action: string; path?: string }> }).__parleyShell ?? [])]);

test.describe('рецепты комнат (P26)', () => {
  let home: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('room-recipes');
    project = await makeTempProject('room-recipes');
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  async function launch(): Promise<{ window: Page; workId: string }> {
    const env = { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_TERMINAL_RENDERER: 'dom' };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-room-recipes', goal: '' });
    await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'seed', task: '', parent: null });
    await expect(window.getByTestId('app-shell')).toBeVisible();
    await window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`).locator('[data-work-title]').first().click();
    return { window, workId };
  }

  /** Диалог открыт, список рецептов прочитан. */
  async function openDialog(window: Page): Promise<Locator> {
    await window.keyboard.press('Meta+T');
    const dialog = window.getByRole('dialog');
    await expect(dialog.getByRole('combobox', { name: 'Recipe' })).toBeVisible();
    return dialog;
  }

  async function chooseRecipe(window: Page, dialog: Locator, name: string): Promise<void> {
    await dialog.getByRole('combobox', { name: 'Recipe' }).click();
    await window.getByRole('option', { name }).click();
  }

  test('Review: рецепт заполняет состав и режим; комната создаётся со снимком, чип показывает плейбук только для чтения', async () => {
    test.setTimeout(90_000);
    const { window, workId } = await launch();
    const dialog = await openDialog(window);

    // Список: без рецепта, три встроенных.
    await dialog.getByRole('combobox', { name: 'Recipe' }).click();
    await expect(window.getByRole('option')).toHaveText(['No recipe', 'Plan & build', 'Review', 'Debug']);
    await window.getByRole('option', { name: 'Review' }).click();

    // Состав и режим из рецепта; поля остаются редактируемыми.
    await expect(dialog.getByRole('heading', { name: 'New room' })).toBeVisible();
    await expect(dialog.locator('[data-agent-row]')).toHaveCount(2);
    await expect(dialog.getByRole('combobox', { name: 'Mode', exact: true })).toHaveText('Lightweight');
    await expect(dialog.locator('[data-recipe-description]')).toContainText('Review correctness and design');
    await expect(dialog.getByRole('button', { name: 'Lead', exact: true })).toHaveCount(1);
    await expect(dialog.getByRole('combobox', { name: 'Role' }).first()).toBeEnabled();
    await dialog.getByRole('combobox', { name: 'Mode', exact: true }).click();
    await window.getByRole('option', { name: 'Checklist' }).click();
    await expect(dialog.getByRole('combobox', { name: 'Mode', exact: true })).toHaveText('Checklist');

    await dialog.getByPlaceholder('What the agents will discuss').fill('e2e review room');
    // Окно «New room» привязано к своему заголовку: общий `getByRole('dialog')` совпал бы и с окном доверия к папке.
    const roomDialog = window.getByRole('dialog').filter({ has: window.getByRole('heading', { name: 'New room' }) });
    await dialog.getByRole('button', { name: 'Create room' }).click();
    await expect(roomDialog).toBeHidden({ timeout: 30_000 });
    // В составе рецепта есть Codex, папка проекта не доверена: запуск держится за согласием, окно доверия обязательно.
    // Закрытие оставляет согласие в ожидании, Codex не стартует (спек подменяет только Claude).
    const trustDialog = window.getByRole('dialog', { name: /^Trust .* for agents\?$/ });
    await expect(trustDialog).toBeVisible({ timeout: 15_000 });
    await trustDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(trustDialog).toBeHidden();

    // Комната запомнила режим человека и снимок рецепта; ведущий — из рецепта (первая строка).
    await expect.poll(async () => (await roomsOf(window, workId)).length, { timeout: 15_000 }).toBe(1);
    const room = (await roomsOf(window, workId))[0] as RoomInMap;
    expect(room.title).toBe('e2e review room');
    expect(room.members).toHaveLength(2);
    expect(room.lead).toBe(room.members[0]);
    expect(room.mode).toBe('checklist');
    expect(room.recipe?.id).toBe('builtin:review');
    expect(room.recipe?.name).toBe('Review');
    expect(room.recipe?.playbook).toContain('Clarify the branch');

    // Шапка комнаты: чип рядом с режимом, по клику — плейбук только для чтения.
    const header = window.locator('[data-room-header]');
    await expect(header.locator('[data-room-mode]')).toBeVisible();
    await header.getByRole('button', { name: 'Review', exact: true }).click();
    const playbook = window.getByRole('group', { name: 'Lead playbook · Review' });
    await expect(playbook).toContainText('Clarify the branch');
    await expect(playbook.locator('textarea, input')).toHaveCount(0);
  });

  test('Save as recipe: файл проекта через main, занятое имя — Rename или Replace, ../ отвергается', async () => {
    test.setTimeout(90_000);
    const { window } = await launch();
    const dialog = await openDialog(window);
    const recipes = path.join(project, '.parley', 'recipes');

    await chooseRecipe(window, dialog, 'Review');
    await dialog.getByRole('button', { name: 'Save as recipe…' }).click();
    await expect(dialog.getByRole('heading', { name: 'Save as recipe' })).toBeVisible();
    await dialog.getByLabel('Recipe name').fill('My review');
    await expect(dialog.getByLabel('File name')).toHaveValue('my-review');
    await dialog.getByLabel('Description').fill('Review with my notes');

    // Имя файла с ../ и слешем: окно отказывает, диск не тронут.
    await dialog.getByLabel('File name').fill('../escape');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Use letters, digits, - and _ in the file name.');
    await dialog.getByLabel('File name').fill('a/b');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Use letters, digits, - and _ in the file name.');
    await expect(readdir(path.join(project, '.parley', 'recipes'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Сохранение: файл есть, редактор (журнал shell) открыл именно его, форма вернулась с выбранным рецептом.
    await dialog.getByLabel('File name').fill('my-review');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await expect(dialog.getByRole('heading', { name: 'New room' })).toBeVisible();
    expect(await readdir(recipes)).toEqual(['my-review.md']);
    const file = path.join(recipes, 'my-review.md');
    const text = await readFile(file, 'utf8');
    expect(text).toContain('name: "My review"');
    expect(text).toContain('mode: free');
    expect(text).toContain('Clarify the branch');
    expect(await shellLog(app as ElectronApplication)).toContainEqual({ action: 'openPath', path: file });
    await expect(dialog.getByRole('combobox', { name: 'Recipe' })).toHaveText('My review');

    // Новый рецепт виден в списке и собирается обратно в состав.
    await dialog.getByRole('combobox', { name: 'Recipe' }).click();
    await expect(window.getByRole('option')).toHaveText(['No recipe', 'Plan & build', 'Review', 'Debug', 'My review']);
    await window.getByRole('option', { name: 'My review' }).click();
    await expect(dialog.locator('[data-agent-row]')).toHaveCount(2);
    await expect(dialog.locator('[data-recipe-description]')).toHaveText('Review with my notes');

    // То же имя: файл не тронут, предлагается Rename или Replace.
    await dialog.getByRole('button', { name: 'Save as recipe…' }).click();
    await dialog.getByLabel('Recipe name').fill('My review');
    await dialog.getByLabel('Description').fill('Second take');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await expect(dialog.locator('[data-recipe-exists]')).toHaveText('my-review.md already exists. Rename the file or replace it.');
    expect(await readFile(file, 'utf8')).toBe(text);

    // Rename — другое имя файла, первый файл на месте.
    await dialog.getByRole('button', { name: 'Rename' }).click();
    await dialog.getByLabel('File name').fill('my-review-2');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await expect(dialog.getByRole('heading', { name: 'New room' })).toBeVisible();
    expect((await readdir(recipes)).sort()).toEqual(['my-review-2.md', 'my-review.md']);
    expect(await readFile(file, 'utf8')).toBe(text);

    // Replace — только по выбору человека: первый файл заменён.
    await dialog.getByRole('button', { name: 'Save as recipe…' }).click();
    await dialog.getByLabel('Recipe name').fill('My review');
    await dialog.getByLabel('Description').fill('Replaced description');
    await dialog.getByRole('button', { name: 'Save recipe' }).click();
    await dialog.getByRole('button', { name: 'Replace' }).click();
    await expect(dialog.getByRole('heading', { name: 'New room' })).toBeVisible();
    expect(await readFile(file, 'utf8')).toContain('description: "Replaced description"');
    expect((await readdir(recipes)).sort()).toEqual(['my-review-2.md', 'my-review.md']);
  });
});

/**
 * Сессия запускает рецепт (план sg-98, задача 6.1): `start_recipe` от сессии без роли, запущенной из окна, поднимает
 * комнату Debug в режиме checklist, а повтор, чужой режим и вызов от созданной сессии отказываются. Вызов — строка
 * `STUB_MCP <инструмент> <json>` в терминал стаба (как в `swarm.spec.ts`).
 */
test.describe('сессия запускает рецепт (sg-98)', () => {
  test.setTimeout(180_000);
  let home: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;
  const shotsDir = path.resolve(dirname, '../test-results/session-start-recipe');

  type McpResult = { session: string; tool: string; isError: boolean; text: string };
  const readLog = async (): Promise<McpResult[]> =>
    (await readFile(mcpLog, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as McpResult);

  test.beforeEach(async () => {
    home = await makeTempHome('session-start-recipe');
    project = await makeTempProject('session-start-recipe');
    mcpLog = path.join(home, 'mcp.jsonl');
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  async function agentTool(window: Page, workId: string, session: string, tool: string, args: Record<string, unknown>): Promise<McpResult> {
    const before = (await readLog()).length;
    await window.evaluate(
      ([ref, line]) => (globalThis as unknown as { parley: { notify: (m: string, p: unknown) => void } }).parley.notify('pty.input', { ref, data: line }),
      [{ projectPath: project, workId, sessionId: session }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
    );
    await expect.poll(async () => (await readLog()).length, { timeout: 40_000, message: `${tool} от ${session}` }).toBeGreaterThan(before);
    const entry = (await readLog())[before] as McpResult;
    expect(entry.session).toBe(session);
    return entry;
  }

  async function runningSession(window: Page, workKey: string, workId: string, sessionId: string): Promise<void> {
    const row = window.locator(`[data-work-key="${workKey}"] [data-session-id="${sessionId}"]`);
    await row.click();
    await expect.poll(async () => {
      const snapshot = await call<{ entries: Array<{ map: { work: { id: string }; sessions: Array<{ id: string; pid?: number | null }> } }> }>(window, 'works.list', {});
      return snapshot.entries.find((item) => item.map.work.id === workId)?.map.sessions.find((s) => s.id === sessionId)?.pid ?? null;
    }, { timeout: 30_000 }).not.toBeNull();
    await window.waitForTimeout(700);
  }

  async function pickTheme(window: Page, label: 'Theme: dark' | 'Theme: light'): Promise<void> {
    await window.keyboard.press('Meta+J');
    await expect(window.locator('[data-palette] [cmdk-input]')).toBeFocused();
    await window.keyboard.type(label);
    await expect(window.locator('[data-palette] [role="option"]').first()).toContainText(label);
    await window.keyboard.press('Enter');
    await expect(window.locator('[data-palette]')).toHaveCount(0);
  }

  test('start_recipe: комната Debug, повтор без новых сессий, отказы mode и recipe-session', async () => {
    const env = { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_TERMINAL_RENDERER: 'dom', STUB_MCP_LOG: mcpLog };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    await call(window, 'wake.pause', {});
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-start-recipe', goal: '' });
    const workKey = `${project} ${workId}`;
    const seed = (await call<{ ref: { sessionId: string } }>(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'seed', task: '', parent: null })).ref.sessionId;
    await expect(window.getByTestId('app-shell')).toBeVisible();
    await runningSession(window, workKey, workId, seed);

    const sessionsOf = async () => {
      const snapshot = await call<{ entries: Array<{ map: { work: { id: string }; sessions: Array<{ id: string }> } }> }>(window, 'works.list', {});
      return snapshot.entries.find((item) => item.map.work.id === workId)!.map.sessions.map((s) => s.id);
    };
    expect(await sessionsOf()).toEqual([seed]);

    // 1–2. Запуск: ответ без ошибки, комната и ведущий в JSON.
    const goal = 'Reproduce the failing export test';
    const started = await agentTool(window, workId, seed, 'start_recipe', { recipe: 'builtin:debug', goal });
    expect(started.isError, started.text).toBe(false);
    const result = JSON.parse(/\{.*\}/.exec(started.text)![0]) as { roomId: string; leadSessionId: string };

    // 3. Две новые сессии, комната checklist со снимком рецепта, чип и первая строка ленты.
    await expect.poll(async () => (await sessionsOf()).length, { timeout: 30_000 }).toBe(3);
    const rooms = await roomsOf(window, workId);
    expect(rooms).toHaveLength(1);
    const room = rooms[0] as RoomInMap;
    expect(room.id).toBe(result.roomId);
    expect(room.mode).toBe('checklist');
    expect(room.recipe?.id).toBe('builtin:debug');
    expect(room.lead).toBe(result.leadSessionId);
    await window.locator(`[data-room-row="${result.roomId}"]`).click();
    const header = window.locator('[data-room-header]');
    await expect(header).toBeVisible({ timeout: 20_000 });
    const chip = header.getByRole('button', { name: 'Debug', exact: true });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute('title', /^Recipe: Debug · started by S\d+$/);
    await expect(window.getByText(/Started by @S\d+ .* from recipe Debug/).first()).toBeVisible();

    // Картинки: чип открыт, окно 800×500, светлая и тёмная тема.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }));
    await mkdir(shotsDir, { recursive: true });
    for (const [theme, file] of [['Theme: light', 'recipe-chip-light.png'], ['Theme: dark', 'recipe-chip-dark.png']] as const) {
      await pickTheme(window, theme);
      await chip.click();
      await expect(window.locator('[data-recipe-started-by]')).toBeVisible();
      await window.waitForTimeout(600);
      await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
      await window.screenshot({ path: path.join(shotsDir, file) });
      await window.keyboard.press('Escape');
      await expect(window.locator('[data-recipe-started-by]')).toHaveCount(0);
    }

    // 4. Повтор: тот же roomId, сессий не прибавилось.
    const again = await agentTool(window, workId, seed, 'start_recipe', { recipe: 'builtin:debug', goal });
    expect(again.isError, again.text).toBe(false);
    expect(JSON.parse(/\{.*\}/.exec(again.text)![0])).toMatchObject({ roomId: result.roomId });
    expect(await sessionsOf()).toHaveLength(3);
    expect(await roomsOf(window, workId)).toHaveLength(1);

    // 5. Рецепт в режиме discussion/free: отказ mode.
    const review = await agentTool(window, workId, seed, 'start_recipe', { recipe: 'builtin:review', goal });
    expect(review.isError).toBe(true);
    expect(review.text).toMatch(/^mode: /);
    expect(await sessionsOf()).toHaveLength(3);

    // 6. Вызов от созданной рецептом сессии: отказ recipe-session.
    const member = (await sessionsOf()).find((id) => id !== seed)!;
    await runningSession(window, workKey, workId, member);
    const refused = await agentTool(window, workId, member, 'start_recipe', { recipe: 'builtin:debug', goal: 'Another goal' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^recipe-session: /);
    expect(await sessionsOf()).toHaveLength(3);
  });
});
