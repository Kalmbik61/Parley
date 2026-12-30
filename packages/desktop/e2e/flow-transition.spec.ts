/**
 * Переезд задач на настоящем хосте: Flow сам переводит проект из файлов в базу, называет помеху и повторяет после её
 * снятия; «Входящие» открываются как проект. Дом и проект временные, карточки синтетические. `FLOW_SHOTS` — снимки.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.FLOW_SHOTS;
let home: string;
let project: string;
let app: ElectronApplication | null = null;

test.beforeEach(async () => {
  home = await makeTempHome('flow-transition');
  project = await makeTempProject('flow-transition');
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

const call = (window: Page, method: string, params: unknown): Promise<unknown> => window.evaluate(([m, p]) => (globalThis as unknown as {
  parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call(m as string, p), [method, params] as const);

const backlogFile = (): string => path.join(project, '.parley', 'backlog.md');
async function writeBacklog(...cards: readonly (readonly [string, string])[]): Promise<void> {
  await mkdir(path.dirname(backlogFile()), { recursive: true });
  await writeFile(backlogFile(), `# Backlog\n${cards.map(([title, id]) => `- [ ] ${title} <!-- ${id} -->\n`).join('')}`);
}

/** Окно с одной пустой работой проекта; файл бэклога, если нужен, пишется до неё: создание работы переводит проект. */
async function launch(): Promise<{ window: Page; errors: string[] }> {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
  const window = await app.firstWindow();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  await call(window, 'works.create', { projectPath: project, title: 'e2e-transition', goal: '' });
  return { window, errors };
}

async function openFlow(window: Page): Promise<void> {
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: /^Flow/ }).click();
}

async function openBoard(window: Page): Promise<void> {
  // Flow открывается на Overview.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
}

test('проект с карточками в файлах сам переходит и показывает Flow; правило предложений меняется в настройках', async () => {
  await writeBacklog(['Synthetic card one', 'b-001'], ['Synthetic card two', 'b-002']);
  const { window, errors } = await launch();
  await openFlow(window);
  await openBoard(window);
  await expect(window.locator('article[data-task]')).toHaveCount(2, { timeout: 20_000 });
  await expect(window.locator('[data-files-project]')).toHaveCount(0);
  await expect(call(window, 'tasks.transition.get', { projectPath: project })).resolves.toMatchObject({ mode: 'db' });
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-transition-moved.png') });

  await window.locator('[data-flow-menu]').click();
  await window.locator('[data-flow-settings]').click();
  const dialog = window.getByRole('dialog');
  await dialog.locator('[data-flow-rule]').selectOption('ask');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(call(window, 'backlog.get', { projectPath: project })).resolves.toMatchObject({ rule: 'ask' });
  expect(errors).toEqual([]);
});

test('помеха названа без кнопок; после её снятия проект переходит при возврате фокуса', async () => {
  await writeBacklog(['Synthetic card one', 'b-001'], ['Synthetic card two', 'b-001']);
  const { window, errors } = await launch();
  await openFlow(window);
  const held = window.locator('[data-files-project]');
  await expect(held.locator('[data-held]').first()).toContainText('b-001', { timeout: 20_000 });
  await expect(held.getByRole('button')).toHaveCount(0);
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-transition-held.png') });

  await writeBacklog(['Synthetic card one', 'b-001'], ['Synthetic card two', 'b-002']);
  await window.evaluate(() => { dispatchEvent(new Event('focus')); });
  await openBoard(window);
  await expect(window.locator('article[data-task]')).toHaveCount(2, { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test('«Входящие» открываются, и в них создаётся задача', async () => {
  const { window, errors } = await launch();
  await openFlow(window);
  await window.getByRole('combobox', { name: 'Project filter' }).selectOption({ label: 'No project' }, { timeout: 20_000 });
  await openBoard(window);
  await window.locator('[data-new-task]').click({ timeout: 20_000 });
  const field = window.locator('[data-new-task-box] textarea');
  await field.fill('Synthetic inbox task');
  await field.press('Enter');
  await expect(window.locator('article[data-task]')).toContainText('Synthetic inbox task', { timeout: 20_000 });
  expect(errors).toEqual([]);
});
