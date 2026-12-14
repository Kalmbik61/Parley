import { execFileSync } from 'node:child_process';
import { access, appendFile, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proposeAgent } from '@parley/core';
import type { WorksSnapshot } from '@parley/protocol';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Вкладка «Agents» глазами человека (план 2026-12-07, задача 1.10) в окне 800×500.
 *
 * В доме лежат верный и неверный файл агента. Сценарий: пункт «Agents» слева открывает вкладку, виден агент и строка
 * неверного файла с причиной; через стартовый экран созданы два агента (по шаблону и пустой), их файлы появились в доме;
 * агент правится (файл меняется, основа имени файла — нет) и удаляется после подтверждения (файла нет). Снимки — в
 * `test-results/parley-agents/` (не коммитятся), по две темы. Шаг 3а — блок 1Б: агенты видны среди ролей диалога
 * «New session or room», снимок `dialog-roles`.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-claude-337.mjs');
const stubRun = path.resolve(dirname, 'stub-agent-run.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agents');
const auditShots = path.resolve(dirname, '../test-results/parley-agents-audit');
let project = '';

const VALID_FILE = `---\nname: Code reviewer\ndescription: Reads a diff and lists the risks.\nprovider: codex\ntools: [files, git]\n---\nReview the change and list the risks.\n`;
const BROKEN_FILE = 'No header here, only text.\n';
const SESSION_FILE = `---\nname: Release helper\ndescription: Prepares a release checklist.\nmode: session\nprovider: claude\ncolor: teal\n---\nInspect the project and prepare a checklist.\n`;

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

/** Тема меняется в main; снимок делается, когда окно применило её (класс `.dark` на `<html>`) и всё осело. */
async function setTheme(app: ElectronApplication, window: Page, theme: 'light' | 'dark'): Promise<void> {
  await app.evaluate(({ nativeTheme }, source) => {
    nativeTheme.themeSource = source;
  }, theme);
  await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
  await window.waitForTimeout(300);
}

/** Снимок без всплывашек, в обеих темах: `<name>-light.png` и `<name>-dark.png`. */
async function snapBoth(app: ElectronApplication, window: Page, name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
  }
  await setTheme(app, window, 'light');
}

/** Аудит-снимок в отдельной папке, которую beforeEach второго теста не чистит. */
async function snapAudit(app: ElectronApplication, window: Page, name: string, check?: () => Promise<void>): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await check?.();
    await window.screenshot({ path: path.join(auditShots, `${name}-${theme}.png`), scale: 'css' });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentBounds({ x: 0, y: 0, ...size }), { width, height });
  const window = await app.firstWindow();
  await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
}

/** Штатное имя CLI в изолированном тестовом PATH. */
async function claudeStubEnvironment(home: string): Promise<Record<string, string>> {
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, 'node'));
  await symlink(stubAgent, path.join(bin, 'claude'));
  const env = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !/^(PARLEY|HARNAS)_.*_BIN$/.test(entry[0]),
  ));
  return {
    ...env,
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: home,
    PARLEY_HOME: home,
    PARLEY_APP_DATA: path.join(home, 'app-data'),
    PARLEY_WORKTREE_ROOT: path.join(home, 'worktrees'),
    PARLEY_TERMINAL_RENDERER: 'dom',
    PARLEY_SKIP_VERSION_PROBE: '',
    PARLEY_CODEX_BIN: '',
    PARLEY_QWEN_BIN: '',
    PARLEY_OPENCODE_BIN: '',
    PARLEY_GROK_BIN: '',
    PARLEY_KIMI_BIN: '',
    PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
  };
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

/** Открыть меню карточки агента и выбрать пункт. */
async function openAgentMenu(window: Page, stem: string, itemName: string): Promise<void> {
  const card = window.locator(`[data-agent="${stem}"]`);
  await card.locator('[data-agent-menu]').click();
  await window.getByRole('menuitem', { name: itemName }).click();
}

test.describe('вкладка Agents в окне 800×500 (сквозная приёмка)', () => {
  let home: string;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('parley-agents');
    project = await makeTempProject('parley-agents');
    homeBefore = process.env.PARLEY_HOME;
    process.env.PARLEY_HOME = home;
    await rm(shots, { recursive: true, force: true });
    await mkdir(shots, { recursive: true });
    await mkdir(auditShots, { recursive: true });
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

  async function openDraftStart(claudeBin: string, probe = claudeBin === stubRun): Promise<{ electronApp: ElectronApplication; window: Page; workId: string }> {
    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_TERMINAL_RENDERER: 'dom',
      PARLEY_CLAUDE_BIN: claudeBin,
      PARLEY_CODEX_BIN: '',
      PARLEY_GLM_BIN: '',
      PARLEY_QWEN_BIN: '',
      PARLEY_OPENCODE_BIN: '',
      PARLEY_GROK_BIN: '',
      PARLEY_KIMI_BIN: '',
      // Для пробы черновика и провайдера принятого агента нужна версия Claude. Остальные CLI отключены.
      PARLEY_SKIP_VERSION_PROBE: probe ? '' : '1',
      STUB_AGENT_RUN_FORM: 'finish',
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Agent drafts', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    await window.locator('[data-new-agent]').click();
    await expect(window.locator('[data-agent-start]')).toBeVisible();
    return { electronApp, window, workId };
  }

  test('Try it показывает итог пробы в форме несохранённого агента', async () => {
    test.setTimeout(180_000);
    // Заглушка читает README через настоящий read_file, которому нужен отслеживаемый файл.
    await writeFile(path.join(project, 'README.md'), '# Demo project\n');
    const git = { cwd: project, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } };
    execFileSync('git', ['init', '--quiet', '--template='], git);
    execFileSync('git', ['add', '--', 'README.md'], git);

    const { electronApp, window } = await openDraftStart(stubRun);
    await window.locator('[data-blank-agent]').click();
    const form = window.locator('[data-agent-form="new"]');
    await form.getByLabel('Name', { exact: true }).fill('README reviewer');
    await form.getByLabel('Instructions', { exact: true }).fill('Read the README and explain what the project does.');
    await form.getByRole('checkbox', { name: 'Files' }).check();

    const panel = form.getByRole('complementary', { name: 'Try it' });
    await panel.getByLabel('Task', { exact: true }).fill('Read the README and report what the project is.');
    await panel.getByRole('button', { name: 'Try it', exact: true }).click({ timeout: 20_000 });
    const status = panel.getByRole('status');
    const summary = status.getByText('Read README.md: the project looks fine.', { exact: true });
    await expect(summary).toBeVisible({ timeout: 60_000 });
    await expect(status.getByText('done', { exact: true })).toBeVisible();
    await expect(form.getByRole('heading', { name: 'New agent', exact: true })).toBeVisible();
    expect(await exists(path.join(home, 'agents', 'readme-reviewer.md'))).toBe(false);
    await status.scrollIntoViewIfNeeded();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await snapAudit(electronApp, window, 'try-result');
  });

  test('Describe it: терминал под кнопкой, агент создаётся сам, сессия закрывается', async () => {
    test.setTimeout(240_000);
    const { electronApp, window, workId } = await openDraftStart(stubAgent, true);
    const description = 'Write an agent that finds outdated instructions in the README.';
    const field = window.getByLabel('What should the agent do?');
    const write = window.getByRole('button', { name: 'Write the agent', exact: true });
    await field.fill(description);
    await expect(write).toBeEnabled({ timeout: 20_000 });
    await snapAudit(electronApp, window, 'builder-form');
    await write.scrollIntoViewIfNeeded();
    await snapAudit(electronApp, window, 'builder-form-bottom');
    await write.click();

    const panel = window.locator('[data-builder]');
    const terminal = panel.locator('[data-builder-terminal]');
    await expect(panel.getByRole('status').filter({ hasText: 'Writing the agent…' })).toBeVisible({ timeout: 30_000 });
    await expect(terminal.locator('.xterm-rows')).toContainText('stub-echo', { timeout: 30_000 });
    await expect(terminal).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport({ ratio: 1 });
    await snapAudit(electronApp, window, 'builder-working');

    const sessionsNow = async () => (await call<WorksSnapshot>(window, 'works.list', {})).entries
      .find(entry => entry.projectPath === project && entry.map.work.id === workId)?.map.sessions ?? [];
    const builder = (await sessionsNow()).find(session => session.label === 'Agent builder' && session.task.includes(description));
    if (builder === undefined) throw new Error('The window did not create an Agent builder session for this description.');
    // Отдельной сессии человек не видит: ни строки в сайдбаре, ни вкладки.
    const row = window.locator(`[data-session-id="${builder.id}"]`);
    const tab = window.locator(`[role="tab"][data-tab-id="terminal:${builder.id}"]`);
    await expect(row).toHaveCount(0);
    await expect(tab).toHaveCount(0);

    const events = path.join(project, '.parley', 'works', workId, 'events', `${builder.id}.jsonl`);
    await appendFile(events, `${JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt' })}\n`);
    await expect(panel.getByRole('status').filter({ hasText: 'Needs your answer' })).toBeVisible({ timeout: 20_000 });
    await snapAudit(electronApp, window, 'builder-needs-answer');

    // Back ничего не отменяет: в списке карточка, клик возвращает к терминалу.
    await window.locator('[data-agent-start-back]').click();
    const card = window.locator('[data-builder-card]');
    await expect(card).toContainText('Writing an agent…');
    await expect(window.getByText('No agents yet')).toHaveCount(0);
    await snapAudit(electronApp, window, 'builder-card');
    await card.click();
    await expect(terminal).toBeVisible();
    await expect(write).toHaveCount(0);

    // Заглушка предлагает агента и отчитывается настоящими инструментами своей сессии; команды набраны в этом терминале.
    const draft = {
      stem: 'readme-checker',
      name: 'README checker',
      description: 'Finds outdated instructions in the README.',
      tools: ['files'],
      instructions: 'Read the README and list instructions that no longer match the project.',
      why: 'The README needs a recurring check for outdated instructions.',
    };
    await terminal.click();
    await window.keyboard.type(`STUB_MCP propose_agent ${JSON.stringify(draft)}`);
    await window.keyboard.press('Enter');
    await expect(terminal.locator('.xterm-rows')).toContainText('mcp: propose_agent ->', { timeout: 30_000 });
    await window.keyboard.type('STUB_MCP report {"status":"done","summary":"Proposed the agent."}');
    await window.keyboard.press('Enter');

    await expect(window.locator(`[data-agent="${draft.stem}"]`)).toBeVisible({ timeout: 30_000 });
    await expect(window.locator('[data-builder-card]')).toHaveCount(0);
    await expect(window.locator(`[data-proposal]`)).toHaveCount(0);
    const saved = await readFile(path.join(home, 'agents', `${draft.stem}.md`), 'utf8');
    expect(saved).toContain('name: "README checker"');
    // `reads` — режим по умолчанию: строки `mode` в файле нет; провайдера выбрало окно.
    expect(saved).not.toContain('mode:');
    expect(saved).toContain('provider: "claude"');
    await expect.poll(async () => (await sessionsNow()).find(session => session.id === builder.id)?.lifecycle).toBe('closed');
    await expect(tab).toHaveCount(0);

    // Неудача: процесс вышел без предложения.
    await window.locator('[data-new-agent]').click();
    await field.fill('Write an agent that never arrives.');
    await write.click();
    await expect(terminal.locator('.xterm-rows')).toContainText('stub-echo', { timeout: 30_000 });
    await terminal.click();
    await window.keyboard.type('STUB_EXIT');
    await window.keyboard.press('Enter');
    await expect(panel.getByRole('alert').filter({ hasText: 'The session did not write an agent' })).toBeVisible({ timeout: 30_000 });
    await expect(terminal.locator('.xterm-rows')).toContainText('STUB_EXIT');
    await snapAudit(electronApp, window, 'builder-failed');
    await panel.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(field).toHaveValue('Write an agent that never arrives.');
  });

  test('список с неверным файлом, создание, правка и удаление агента через форму', async () => {
    test.setTimeout(180_000);
    const agentsDir = path.join(home, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, 'reviewer.md'), VALID_FILE);
    await writeFile(path.join(agentsDir, 'broken.md'), BROKEN_FILE);

    const env = await claudeStubEnvironment(home);
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    // Работа с одной сессией: пункт «Agents» открывает вкладку в активной работе.
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-parley-agents', goal: '' });
    await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'host', task: '', parent: null });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();

    // ── 1. Клик по «Agents» слева открывает вкладку ───────────────────────────────────────────────────────────
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="agents"]')).toHaveAttribute('data-active', 'true');

    // ── 2. Виден верный агент и строка неверного файла с причиной ─────────────────────────────────────────────
    const reviewer = window.locator('[data-agent="reviewer"]');
    await expect(reviewer).toBeVisible({ timeout: 20_000 });
    await expect(reviewer).toContainText('Code reviewer');
    await expect(reviewer).toContainText('Reads a diff and lists the risks.');
    await expect(window.getByRole('heading', { name: 'Files that could not be read' })).toBeVisible();
    await expect(window.locator('[data-invalid="missing-frontmatter"]')).toHaveText('broken.md — the header between --- lines is missing');
    await snapBoth(electronApp, window, 'list');

    // ── 3. Новый агент открывает AgentStart; готовы все три режима (own — с этапа 11), шаблон режима own (Bug fixer) есть ──
    await window.locator('[data-new-agent]').click();
    await expect(window.locator('[data-agent-start]')).toBeVisible();
    await expect(window.locator('[data-template]')).toHaveCount(6);
    await expect(window.locator('[data-template="code-reviewer"]')).toBeVisible();
    await expect(window.locator('[data-template="bug-fixer"]')).toBeVisible();
    await snapAudit(electronApp, window, 'start');
    // Над примерами блок «Describe it», и при 800×500 «Blank agent» — под прокруткой: до кнопки можно докрутить, она видна целиком.
    await window.locator('[data-blank-agent]').scrollIntoViewIfNeeded();
    // Не ratio: 1 — в конце прокрутки дробный пиксель даёт 0.997.
    await expect(window.locator('[data-blank-agent]')).toBeInViewport({ ratio: 0.99 });

    // ── 3а. Создание по шаблону Commit watcher: файл появляется в доме ────────────────────────────────────────
    await window.locator('[data-template="commit-watcher"]').click();
    const form = window.locator('[data-agent-form="new"]');
    await expect(form).toBeVisible();
    await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Commit watcher');
    await expect(form.getByLabel('File name', { exact: true })).toHaveCount(0);
    await form.getByLabel('Description (optional)').fill('Watches commits and warns about risky changes.');
    await form.getByRole('checkbox', { name: 'Files' }).click();
    await form.getByLabel('Instructions', { exact: true }).fill('Read every commit and flag risky changes.');
    // Кадр формы — с начала: поля Name и Colour видимы.
    await form.locator('.overflow-y-auto').evaluate((el) => { el.scrollTop = 0; });
    await expect(form.getByLabel('Name', { exact: true })).toBeInViewport({ ratio: 1 });
    await snapAudit(electronApp, window, 'form');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    const created = path.join(agentsDir, 'commit-watcher.md');
    await expect.poll(() => exists(created), { timeout: 20_000 }).toBe(true);
    const createdText = await readFile(created, 'utf8');
    expect(createdText).toContain('name: "Commit watcher"');
    expect(createdText).toContain('tools: ["git"]');
    expect(createdText).toContain('Read every commit and flag risky changes.');
    const watcher = window.locator('[data-agent="commit-watcher"]');
    await expect(watcher).toBeVisible({ timeout: 20_000 });

    // ── 3б. Пустой агент: имя «Ревьюер кода» порождает revyuer-koda.md ────────────────────────────────────────
    await window.locator('[data-new-agent]').click();
    await expect(window.locator('[data-agent-start]')).toBeVisible();
    await window.locator('[data-blank-agent]').click();
    const blankForm = window.locator('[data-agent-form="new"]');
    await expect(blankForm).toBeVisible();
    await expect(blankForm.getByLabel('File name', { exact: true })).toHaveCount(0);
    await blankForm.getByLabel('Name', { exact: true }).fill('Ревьюер кода');
    await blankForm.getByLabel('Description (optional)').fill('Reviews code changes.');
    await blankForm.getByLabel('Instructions', { exact: true }).fill('Review the change and list the risks.');
    await blankForm.getByRole('button', { name: 'Save', exact: true }).click();
    const cyrillic = path.join(agentsDir, 'revyuer-koda.md');
    await expect.poll(() => exists(cyrillic), { timeout: 20_000 }).toBe(true);
    const cyrillicText = await readFile(cyrillic, 'utf8');
    expect(cyrillicText).toContain('name: "Ревьюер кода"');
    await expect(window.locator('[data-agent="revyuer-koda"]')).toBeVisible({ timeout: 20_000 });
    await expect(window.locator('[data-agent]')).toHaveCount(3);
    const codexIcon = reviewer.getByRole('img', { name: 'Codex', exact: true });
    const claudeIcon = watcher.getByRole('img', { name: 'Claude', exact: true });
    await expect(codexIcon).toHaveAttribute('aria-label', 'Codex');
    await expect(claudeIcon).toHaveAttribute('aria-label', 'Claude');
    await expect(codexIcon.locator('img[data-agent-icon]')).toBeVisible();
    await expect(claudeIcon.locator('img[data-agent-icon]')).toBeVisible();
    await codexIcon.scrollIntoViewIfNeeded();
    await expect(claudeIcon).toBeInViewport();

    const tooltip = window.getByRole('tooltip', { name: 'Codex', exact: true });
    const run = reviewer.getByRole('button', { name: 'Run: Code reviewer', exact: true });
    await expect(tooltip).toBeHidden();
    await snapAudit(electronApp, window, 'gallery');
    await codexIcon.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toBeInViewport({ ratio: 0.99 });
    await snapAudit(electronApp, window, 'gallery-provider-tooltip');
    const runBox = await run.boundingBox();
    if (runBox === null) throw new Error('Кнопка Run не видна');
    // После pointerleave Radix закрывает подсказку на следующем движении за пределами зоны перехода.
    await window.mouse.move(runBox.x + runBox.width / 2, runBox.y + runBox.height / 2, { steps: 10 });
    await expect(tooltip).toBeHidden();

    await run.focus();
    await window.keyboard.press('Shift+Tab');
    await expect(codexIcon).toBeFocused();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toBeInViewport({ ratio: 0.99 });
    await window.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await expect(codexIcon).toBeFocused();

    // ── 3в. Поиск и фильтр галереи ───────────────────────────────────────────────────────────────────────────
    const search = window.getByLabel('Search agents…');
    await search.fill('Commit');
    await expect(window.locator('[data-agent="commit-watcher"]')).toBeVisible();
    await expect(window.locator('[data-agent="reviewer"]')).toHaveCount(0);
    await expect(window.locator('[data-agent="revyuer-koda"]')).toHaveCount(0);
    await search.fill('');
    await expect(window.locator('[data-agent]')).toHaveCount(3);

    await window.getByRole('button', { name: 'Scheduled (0)' }).click();
    await expect(window.getByText('No agents match.')).toBeVisible();
    await expect(window.locator('[data-agent]')).toHaveCount(0);
    await window.getByRole('button', { name: 'All (3)' }).click();
    await expect(window.locator('[data-agent]')).toHaveCount(3);

    // ── 3г. Все агенты — в списке ролей диалога новой сессии (блок 1Б); ничего не создаётся ──────────────────
    await workCard.getByRole('button', { name: 'New session or room' }).click();
    const sessionDialog = window.getByRole('dialog', { name: 'New session' });
    await expect(sessionDialog).toBeVisible();
    await sessionDialog.locator('[data-agent-row]').first().getByRole('combobox', { name: 'Role' }).click();
    await expect(window.getByRole('option', { name: 'Code reviewer · Parley' })).toBeVisible({ timeout: 20_000 });
    await expect(window.getByRole('option', { name: 'Commit watcher · Parley' })).toBeVisible();
    await expect(window.getByRole('option', { name: 'Ревьюер кода · Parley' })).toBeVisible();
    await window.getByRole('option', { name: 'Code reviewer · Parley' }).scrollIntoViewIfNeeded();
    await window.getByRole('option', { name: 'Commit watcher · Parley' }).scrollIntoViewIfNeeded();
    await window.getByRole('option', { name: 'Ревьюер кода · Parley' }).scrollIntoViewIfNeeded();
    await expect(window.getByRole('option', { name: 'Code reviewer · Parley' })).toBeInViewport({ ratio: 1 });
    await expect(window.getByRole('option', { name: 'Commit watcher · Parley' })).toBeInViewport({ ratio: 1 });
    await expect(window.getByRole('option', { name: 'Ревьюер кода · Parley' })).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'dialog-roles');
    await window.keyboard.press('Escape');
    await expect(window.getByRole('option')).toHaveCount(0);
    await window.keyboard.press('Escape');
    await expect(window.getByRole('dialog')).toHaveCount(0);

    // ── 4. Правка: имя и описание меняются, основа имени файла — нет ──────────────────────────────────────────
    await openAgentMenu(window, 'commit-watcher', 'Edit: Commit watcher');
    const edit = window.locator('[data-agent-form="edit"]');
    await expect(edit).toBeVisible();
    await expect(edit.getByLabel('File name', { exact: true })).toHaveCount(0);
    await expect(edit.getByLabel('Description (optional)')).toHaveValue('Watches commits and warns about risky changes.');
    await edit.getByLabel('Name', { exact: true }).fill('Commit watcher Pro');
    await edit.getByLabel('Description (optional)').fill('Watches commits and flags risky changes before they land.');
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => readFile(created, 'utf8'), { timeout: 20_000 }).toContain('name: "Commit watcher Pro"');
    await expect.poll(() => readFile(created, 'utf8'), { timeout: 20_000 }).toContain('description: "Watches commits and flags risky changes before they land."');
    await expect(window.locator('[data-agent="commit-watcher"]')).toContainText('Commit watcher Pro');
    await expect(window.locator('[data-agent="commit-watcher"]')).toContainText('Watches commits and flags risky changes before they land.');

    // ── 5. Удаление после подтверждения: файла нет, строки нет ───────────────────────────────────────────────
    await openAgentMenu(window, 'commit-watcher', 'Edit: Commit watcher Pro');
    await expect(window.locator('[data-agent-form="edit"]')).toBeVisible();
    await window.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(window.getByText('Delete the agent “Commit watcher Pro” (commit-watcher.md)? Its file is removed from the Parley folder.')).toBeVisible();
    await snapBoth(electronApp, window, 'delete-confirm');
    await window.getByRole('button', { name: 'Delete agent', exact: true }).click();
    await expect.poll(() => exists(created), { timeout: 20_000 }).toBe(false);
    await expect(window.locator('[data-agent="commit-watcher"]')).toHaveCount(0, { timeout: 20_000 });
    await expect(window.locator('[data-agent="reviewer"]')).toBeVisible();
    await expect(window.locator('[data-agent="revyuer-koda"]')).toBeVisible();
    // Чужие файлы не тронуты.
    expect(await exists(path.join(agentsDir, 'reviewer.md'))).toBe(true);
    expect(await exists(path.join(agentsDir, 'broken.md'))).toBe(true);
    expect(await exists(path.join(agentsDir, 'revyuer-koda.md'))).toBe(true);
  });

  test('Claude Session: права таймера видны до сохранения и при прокрутке', async () => {
    test.setTimeout(90_000);
    const agentsDir = path.join(home, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, 'release-helper.md'), SESSION_FILE);

    const electronApp = await electron.launch({ args: [mainEntry], env: await claudeStubEnvironment(home) });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Release preparation', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    const agent = window.locator('[data-agent="release-helper"]');
    await agent.getByRole('button', { name: 'Schedule: Release helper', exact: true }).click({ timeout: 20_000 });

    const form = window.getByRole('dialog', { name: 'New schedule', exact: true });
    const scroller = form.locator('.overflow-y-auto');
    const scrollTop = () => scroller.evaluate(el => el.scrollTop);
    const permissions = form.locator('[data-schedule-permissions]');
    const back = form.getByRole('button', { name: 'Back', exact: true });
    const save = form.getByRole('button', { name: 'Save', exact: true });
    await expect(form.getByRole('combobox', { name: 'Agent', exact: true })).toHaveText('Release helper');
    await expect(form.getByRole('button', { name: 'On a timer', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(form.getByRole('combobox', { name: 'Provider', exact: true })).toHaveText('Claude', { timeout: 20_000 });
    const expectFooter = async (): Promise<void> => {
      await expect(permissions).toHaveText('On a timer or with Run now, the agent runs commands with your permissions, including network access and access outside the project, without asking.');
      await expect(permissions).toBeInViewport({ ratio: 0.99 });
      await expect(save).toBeInViewport({ ratio: 0.99 });
      await expect(back).toBeInViewport({ ratio: 0.99 });
    };
    await snapAudit(electronApp, window, 'claude-timer-permissions', async () => {
      await expect.poll(scrollTop).toBe(0);
      await expectFooter();
    });

    await form.getByLabel('Task', { exact: true }).scrollIntoViewIfNeeded();
    await snapAudit(electronApp, window, 'claude-timer-permissions-scrolled', async () => {
      await expect.poll(scrollTop).toBeGreaterThan(0);
      await expectFooter();
    });

    await back.click();
    await expect(form).toBeHidden();
    await expect(window.getByRole('button', { name: 'Scheduled (0)', exact: true })).toBeVisible();
  });

  test('Session-агент: Run из Agents, отсчёт на другой карточке и панель доски', async () => {
    test.setTimeout(180_000);
    const agentsDir = path.join(home, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, 'release-helper.md'), SESSION_FILE);
    // Правила проекта уже есть: без них первая сессия кладёт PARLEY.md, и его тост закрывает тост «Open board».
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');

    const env = {
      ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_KIMI_BIN: '', PARLEY_TERMINAL_RENDERER: 'dom',
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const runTask = 'Prepare the release checklist';
    const backlogTask = 'Review the upgrade notes';
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Release preparation', goal: '' });
    await call(window, 'backlog.add', { projectPath: project, title: backlogTask });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();

    const agent = window.locator('[data-agent="release-helper"]');
    await expect(agent.getByRole('button', { name: 'Open as session', exact: true })).toBeVisible({ timeout: 20_000 });
    await agent.getByRole('button', { name: 'Run: Release helper', exact: true }).click();
    const run = window.locator('[data-run-now-form="release-helper"]');
    await expect(run.getByRole('combobox', { name: 'Provider' })).toContainText('Claude', { timeout: 20_000 });
    await run.getByLabel('Task', { exact: true }).fill(runTask);
    await run.getByRole('button', { name: 'Run now', exact: true }).click();
    await window.getByRole('button', { name: 'Open board', exact: true }).click({ timeout: 20_000 });

    const running = window.locator('section[aria-label="In progress"] [data-board-card]').filter({ hasText: runTask });
    await expect(running.locator('[data-board-agent]')).toContainText('Release helper', { timeout: 30_000 });
    await expect(running.locator('[data-board-agent]')).toContainText('Claude · Works in a session');
    await expect(running.locator('[data-board-dispatch="running"]')).toBeVisible({ timeout: 30_000 });

    const backlog = window.locator('section[aria-label="Backlog"] [data-board-card]').filter({ hasText: backlogTask });
    await backlog.getByRole('button', { name: 'Assign an agent', exact: true }).click();
    const delegate = window.getByRole('dialog', { name: 'Delegate the card' });
    const choice = delegate.getByRole('group', { name: 'Your agents' }).getByRole('button', { name: /Release helper/ });
    await choice.click({ timeout: 20_000 });
    await expect(choice).toHaveAttribute('aria-pressed', 'true');
    await expect(delegate.locator('[data-delegate-field="provider"]')).toHaveValue('claude', { timeout: 20_000 });
    await snapAudit(electronApp, window, 'session-agent-delegate');
    await delegate.getByRole('button', { name: 'Delegate', exact: true }).click();
    await expect(delegate).toHaveCount(0, { timeout: 20_000 });

    const countdown = /^Starts in \d+:\d{2}$/;
    await expect(backlog.locator('[data-board-dispatch="waiting"]')).toHaveText(countdown, { timeout: 20_000 });
    await expect(backlog.locator('[data-board-agent]')).toContainText('Release helper');
    await running.scrollIntoViewIfNeeded();
    await snapAudit(electronApp, window, 'session-agent-board');

    await backlog.getByRole('button', { name: backlogTask, exact: true }).click();
    const panel = window.getByRole('dialog', { name: backlogTask });
    await expect(panel.locator('[data-board-agent]')).toContainText('Release helper');
    await expect(panel.locator('[data-board-dispatch="waiting"]')).toHaveText(countdown);
    await expect(panel.getByRole('progressbar')).toBeVisible();
    await snapAudit(electronApp, window, 'session-agent-card-panel');
  });

  test('предложения агентов: Dismiss и Review через форму', async () => {
    test.setTimeout(180_000);
    const agentsDir = path.join(home, 'agents');
    // Предложения кладутся в дом через `proposeAgent` до старта окна (`by: null` — не из сессии).
    const first = await proposeAgent({
      stem: 'release-notes', name: 'Release notes', description: 'Drafts release notes from the merged pull requests of the week, in plain words for people who use the product.',
      tools: ['files', 'git'], instructions: 'List the merged pull requests.\nGroup them by area.\nWrite one plain sentence for each.',
      why: 'The release notes are written by hand every week and the same steps repeat each time.', by: null,
    }, home);
    const second = await proposeAgent({
      stem: 'dep-checker', name: 'Dependency checker', description: 'Looks for outdated dependencies.',
      tools: [], instructions: 'Read the lock file and list the outdated packages.', why: 'Outdated packages pile up unnoticed.', by: null,
    }, home);
    expect(first.status).toBe('pending');
    expect(second.status).toBe('pending');

    const env = { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_TERMINAL_RENDERER: 'dom' };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-parley-proposals', goal: '' });
    await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'host', task: '', parent: null });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="agents"]')).toHaveAttribute('data-active', 'true');

    // ── 1. Блок и две строки ──────────────────────────────────────────────────────────────────────────────────
    const block = window.getByRole('region', { name: 'Proposed by agents' });
    await expect(block).toBeVisible({ timeout: 20_000 });
    const rowOne = block.locator('[data-proposal]').filter({ hasText: 'Release notes' });
    const rowTwo = block.locator('[data-proposal]').filter({ hasText: 'Dependency checker' });
    await expect(block.locator('[data-proposal]')).toHaveCount(2);
    await expect(rowOne).toContainText('Release notes');
    await expect(rowOne).toContainText('Drafts release notes from the merged pull requests');
    await expect(rowTwo).toContainText('Dependency checker');
    await expect(rowTwo).toContainText('Looks for outdated dependencies.');
    await snapBoth(electronApp, window, 'proposal');

    // ── 2. «Dismiss» на первой строке ──────────────────────────────────────────────────────────────────────────
    await rowOne.getByRole('button', { name: 'Dismiss: Release notes', exact: true }).click();
    await expect(block.locator('[data-proposal]').filter({ hasText: 'Release notes' })).toHaveCount(0, { timeout: 20_000 });
    await expect(block.locator('[data-proposal]')).toHaveCount(1);
    const afterDismiss = await call<{ proposals: { stem: string }[] }>(window, 'agents.proposals', {});
    expect(afterDismiss.proposals.map(row => row.stem)).toEqual(['dep-checker']);

    // ── 3. «Review» на второй: форма с полями предложения, правка описания, сохранение добавляет агента ────────
    await rowTwo.getByRole('button', { name: 'Review: Dependency checker', exact: true }).click();
    const form = window.locator('[data-agent-form]');
    await expect(form).toBeVisible();
    await expect(window.getByRole('heading', { name: 'Proposed agent', exact: true })).toBeVisible();
    await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Dependency checker');
    await expect(form.getByLabel('File name', { exact: true })).toHaveCount(0);
    await expect(form.getByLabel('Description (optional)')).toHaveValue('Looks for outdated dependencies.');
    await expect(form.getByLabel('Instructions', { exact: true })).toHaveValue('Read the lock file and list the outdated packages.');
    await snapBoth(electronApp, window, 'proposal-form');
    await form.getByLabel('Description (optional)').fill('Lists outdated packages from the lock file.');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });
    await expect(window.locator('[data-agent="dep-checker"]')).toBeVisible({ timeout: 20_000 });
    await expect(window.locator('[data-agent="dep-checker"]')).toContainText('Lists outdated packages from the lock file.');
    await expect.poll(() => exists(path.join(agentsDir, 'dep-checker.md')), { timeout: 20_000 }).toBe(true);
    expect(await exists(path.join(agentsDir, 'deps.md'))).toBe(false);
    await expect(window.getByRole('region', { name: 'Proposed by agents' })).toHaveCount(0);
    const afterReview = await call<{ proposals: unknown[] }>(window, 'agents.proposals', {});
    expect(afterReview.proposals).toEqual([]);
  });
});
