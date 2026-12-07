import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Вкладка «Agents» глазами человека (план 2026-12-07, задача 1.10) в окне 800×500.
 *
 * В доме лежат верный и неверный файл агента. Сценарий: пункт «Agents» слева открывает вкладку, виден агент и строка
 * неверного файла с причиной; через форму создан второй агент, его файл появился в доме; агент правится (файл меняется)
 * и удаляется после подтверждения (файла нет). Снимки — в `test-results/parley-agents/` (не коммитятся), по две темы.
 * Шаг 3а — блок 1Б: оба агента видны среди ролей диалога «New session or room», снимок `dialog-roles`.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agents');
let project = '';

const VALID_FILE = `---\nname: Code reviewer\ndescription: Reads a diff and lists the risks.\ntools: [files, git]\n---\nReview the change and list the risks.\n`;
const BROKEN_FILE = 'No header here, only text.\n';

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

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }), { width, height });
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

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

  test('список с неверным файлом, создание, правка и удаление агента через форму', async () => {
    test.setTimeout(180_000);
    const agentsDir = path.join(home, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, 'reviewer.md'), VALID_FILE);
    await writeFile(path.join(agentsDir, 'broken.md'), BROKEN_FILE);

    const env = { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stubAgent, PARLEY_TERMINAL_RENDERER: 'dom' };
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
    await expect(reviewer).toContainText('Files');
    await expect(reviewer).toContainText('Git history');
    await expect(window.getByRole('heading', { name: 'Files that could not be read' })).toBeVisible();
    await expect(window.locator('[data-invalid="missing-frontmatter"]')).toHaveText('broken.md — the header between --- lines is missing');
    await expect(window.getByRole('heading', { name: 'All agents' })).toBeVisible();
    await snapBoth(electronApp, window, 'list');

    // ── 3. Второй агент через форму: файл появляется в доме ───────────────────────────────────────────────────
    await window.getByRole('button', { name: 'New agent', exact: true }).click();
    const form = window.locator('[data-agent-form="new"]');
    await expect(form).toBeVisible();
    await form.getByLabel('Name', { exact: true }).fill('Doc writer');
    // Имя файла следует за именем, пока его не правили руками.
    await expect(form.getByLabel('File name', { exact: true })).toHaveValue('doc-writer');
    await form.getByLabel('Description', { exact: true }).fill('Keeps the docs in step with the code.');
    await form.getByRole('checkbox', { name: 'Git history' }).click();
    await form.getByLabel('Instructions', { exact: true }).fill('Compare the docs with the code and fix the drift.');
    await snapBoth(electronApp, window, 'form-new');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    const created = path.join(agentsDir, 'doc-writer.md');
    await expect.poll(() => exists(created), { timeout: 20_000 }).toBe(true);
    const createdText = await readFile(created, 'utf8');
    expect(createdText).toContain('name: "Doc writer"');
    expect(createdText).toContain('tools: ["git"]');
    expect(createdText).toContain('Compare the docs with the code and fix the drift.');
    const writer = window.locator('[data-agent="doc-writer"]');
    await expect(writer).toBeVisible({ timeout: 20_000 });
    await expect(window.locator('[data-agent]')).toHaveCount(2);

    // ── 3а. Оба агента — в списке ролей диалога новой сессии (блок 1Б); ничего не создаётся ──────────────────
    await workCard.getByRole('button', { name: 'New session or room' }).click();
    const sessionDialog = window.getByRole('dialog', { name: 'New session' });
    await expect(sessionDialog).toBeVisible();
    await sessionDialog.locator('[data-agent-row]').first().getByRole('combobox', { name: 'Role' }).click();
    await expect(window.getByRole('option', { name: 'Code reviewer · Parley' })).toBeVisible({ timeout: 20_000 });
    await expect(window.getByRole('option', { name: 'Doc writer · Parley' })).toBeVisible();
    // В окне 800×500 список ролей виден лишь сверху: `toBeVisible` верно и для строки за краем списка, поэтому оба
    // пункта Parley подводятся в видимую часть. Список — по id: `parley:doc-writer`, затем `parley:reviewer` (он последний).
    await window.getByRole('option', { name: 'Code reviewer · Parley' }).scrollIntoViewIfNeeded();
    await window.getByRole('option', { name: 'Doc writer · Parley' }).scrollIntoViewIfNeeded();
    await expect(window.getByRole('option', { name: 'Code reviewer · Parley' })).toBeInViewport({ ratio: 1 });
    await expect(window.getByRole('option', { name: 'Doc writer · Parley' })).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'dialog-roles');
    await window.keyboard.press('Escape');
    await expect(window.getByRole('option')).toHaveCount(0);
    await window.keyboard.press('Escape');
    await expect(window.getByRole('dialog')).toHaveCount(0);

    // ── 4. Правка: файл меняется, имя файла остаётся ──────────────────────────────────────────────────────────
    await writer.getByRole('button', { name: 'Edit: Doc writer' }).click();
    const edit = window.locator('[data-agent-form="edit"]');
    await expect(edit).toBeVisible();
    await expect(edit.getByLabel('File name', { exact: true })).toBeDisabled();
    await expect(edit.getByLabel('Description', { exact: true })).toHaveValue('Keeps the docs in step with the code.');
    await edit.getByLabel('Description', { exact: true }).fill('Keeps the README and the guides current.');
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => readFile(created, 'utf8'), { timeout: 20_000 }).toContain('description: "Keeps the README and the guides current."');
    await expect(window.locator('[data-agent="doc-writer"]')).toContainText('Keeps the README and the guides current.');

    // ── 5. Удаление после подтверждения: файла нет, строки нет ───────────────────────────────────────────────
    await window.locator('[data-agent="doc-writer"]').getByRole('button', { name: 'Edit: Doc writer' }).click();
    await expect(window.locator('[data-agent-form="edit"]')).toBeVisible();
    await window.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(window.getByText('Delete the agent “Doc writer” (doc-writer.md)?')).toBeVisible();
    await snapBoth(electronApp, window, 'delete-confirm');
    await window.getByRole('button', { name: 'Delete agent', exact: true }).click();
    await expect.poll(() => exists(created), { timeout: 20_000 }).toBe(false);
    await expect(window.locator('[data-agent="doc-writer"]')).toHaveCount(0, { timeout: 20_000 });
    await expect(window.locator('[data-agent="reviewer"]')).toBeVisible();
    // Чужие файлы не тронуты.
    expect(await exists(path.join(agentsDir, 'reviewer.md'))).toBe(true);
    expect(await exists(path.join(agentsDir, 'broken.md'))).toBe(true);

  });
});
