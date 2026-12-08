import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proposeAgent } from '@parley/core';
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

  test('предложения агентов: Add, Edit & add, картинки в обеих темах', async () => {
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

    // ── 1. Блок и две карточки ────────────────────────────────────────────────────────────────────────────────
    const block = window.getByRole('region', { name: 'Proposed by agents' });
    await expect(block).toBeVisible({ timeout: 20_000 });
    const cardOne = block.locator('[data-proposal]').filter({ hasText: 'Release notes' });
    const cardTwo = block.locator('[data-proposal]').filter({ hasText: 'Dependency checker' });
    await expect(block.locator('[data-proposal]')).toHaveCount(2);
    await expect(cardOne).toContainText('release-notes.md');
    await expect(cardOne).toContainText('Drafts release notes from the merged pull requests');
    await expect(cardOne).toContainText('Why: The release notes are written by hand');
    await expect(cardTwo).toContainText('dep-checker.md');
    await expect(cardTwo).toContainText('Looks for outdated dependencies.');
    await expect(cardTwo).toContainText('Why: Outdated packages pile up unnoticed.');
    // Снимок `proposal`: инструкции закрыты, первая карточка целиком.
    await cardOne.getByRole('button', { name: 'Dismiss: Release notes', exact: true }).scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'proposal');
    // Снимок `proposal-open`: инструкции раскрыты, кнопки карточки подводятся в кадр, если помещаются.
    await cardOne.locator('summary').click();
    await expect(cardOne.locator('pre')).toContainText('Group them by area.');
    await cardOne.getByRole('button', { name: 'Dismiss: Release notes', exact: true }).scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'proposal-open');

    // ── 2. «Add» на первой карточке ───────────────────────────────────────────────────────────────────────────
    await cardOne.getByRole('button', { name: 'Add: Release notes', exact: true }).click();
    await expect(window.locator('[data-proposal]').filter({ hasText: 'Release notes' })).toHaveCount(0, { timeout: 20_000 });
    await expect(window.locator('[data-agent="release-notes"]')).toBeVisible({ timeout: 20_000 });
    const added = path.join(agentsDir, 'release-notes.md');
    await expect.poll(() => exists(added), { timeout: 20_000 }).toBe(true);
    const addedText = await readFile(added, 'utf8');
    expect(addedText).toContain('name: "Release notes"');
    expect(addedText).toContain('List the merged pull requests.\nGroup them by area.\nWrite one plain sentence for each.');
    const afterAdd = await call<{ proposals: { stem: string }[] }>(window, 'agents.proposals', {});
    expect(afterAdd.proposals.map(row => row.stem)).toEqual(['dep-checker']);

    // ── 3. «Edit & add» на второй: форма с полями предложения, правка имени файла и описания ─────────────────
    await window.locator('[data-proposal]').filter({ hasText: 'Dependency checker' }).getByRole('button', { name: 'Edit & add: Dependency checker', exact: true }).click();
    const form = window.locator('[data-agent-form]');
    await expect(form).toBeVisible();
    await expect(window.getByRole('heading', { name: 'Proposed agent', exact: true })).toBeVisible();
    await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Dependency checker');
    await expect(form.getByLabel('File name', { exact: true })).toHaveValue('dep-checker');
    await expect(form.getByLabel('Description', { exact: true })).toHaveValue('Looks for outdated dependencies.');
    await expect(form.getByLabel('Instructions', { exact: true })).toHaveValue('Read the lock file and list the outdated packages.');
    await snapBoth(electronApp, window, 'proposal-form');
    await form.getByLabel('File name', { exact: true }).fill('deps');
    await form.getByLabel('Description', { exact: true }).fill('Lists outdated packages from the lock file.');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });
    await expect(window.locator('[data-agent="deps"]')).toBeVisible({ timeout: 20_000 });
    await expect(window.locator('[data-agent="deps"]')).toContainText('Lists outdated packages from the lock file.');
    await expect.poll(() => exists(path.join(agentsDir, 'deps.md')), { timeout: 20_000 }).toBe(true);
    expect(await exists(path.join(agentsDir, 'dep-checker.md'))).toBe(false);
    await expect(window.getByRole('region', { name: 'Proposed by agents' })).toHaveCount(0);
    const afterEdit = await call<{ proposals: unknown[] }>(window, 'agents.proposals', {});
    expect(afterEdit.proposals).toEqual([]);
  });
});
