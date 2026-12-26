/**
 * Перевод задач на настоящем хосте (этап 5): пункт меню прежней доски, диалог, новая доска и обратно в файлы.
 * Дом и проект временные, карточки синтетические. `FLOW_SHOTS` — снимки.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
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

test('проект на файлах переезжает в базу по пункту меню и возвращается', async () => {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
  const window = await app.firstWindow();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  const call = (method: string, params: unknown): Promise<unknown> => window.evaluate(([m, p]) => (globalThis as unknown as {
    parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call(m as string, p), [method, params] as const);
  await call('works.create', { projectPath: project, title: 'e2e-transition', goal: '' });
  await call('backlog.add', { projectPath: project, title: 'Synthetic card one' });
  await call('backlog.add', { projectPath: project, title: 'Synthetic card two' });
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  // Меню есть у доски одного проекта.
  await window.getByRole('combobox', { name: 'Project filter' }).selectOption({ label: path.basename(project) });
  await expect(window.locator('[data-board-card]')).toHaveCount(2, { timeout: 20_000 });
  // Команда недоступна, пока карточки в файлах: форма называет причину и даёт перевести.
  await window.getByRole('button', { name: 'New task' }).first().click();
  await expect(window.locator('[data-team-needs-parley]').getByRole('button', { name: 'Move tasks into Parley' })).toBeVisible();
  await window.keyboard.press('Escape');
  await window.getByRole('button', { name: 'Project settings' }).click();
  await window.locator('[data-transition-action="to-db"]').click();
  const dialog = window.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Move into Parley' })).toBeEnabled({ timeout: 20_000 });
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-transition-to-db.png') });
  await dialog.getByRole('button', { name: 'Move into Parley' }).click();
  await expect(dialog).toContainText('Done. Cards moved to the database: 2.', { timeout: 20_000 });
  await window.keyboard.press('Escape');

  // Новая доска с теми же карточками; правка в ней уже идёт в базу.
  // После переезда Flow открывается на Overview.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  await expect(window.locator('article[data-task]')).toHaveCount(2, { timeout: 20_000 });
  await window.getByRole('button', { name: 'Project settings' }).click();
  await window.locator('[data-transition-action="to-files"]').click();
  await expect(dialog.getByRole('button', { name: 'Move back to files' })).toBeEnabled({ timeout: 20_000 });
  await dialog.getByRole('button', { name: 'Move back to files' }).click();
  await expect(dialog).toContainText('Done. Cards moved to files: 2.', { timeout: 20_000 });
  await window.keyboard.press('Escape');
  await expect(window.locator('[data-board-card]')).toHaveCount(2, { timeout: 20_000 });
  // Карточки снова в файле: хост читает их оттуда.
  expect(JSON.stringify(await call('backlog.get', { projectPath: project }))).toContain('Synthetic card two');
  expect(errors).toEqual([]);
});

test('проект без единой карточки сразу работает с базой', async () => {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
  const window = await app.firstWindow();
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
    .parley.call('works.create', { projectPath, title: 'e2e-empty', goal: '' }), project);
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  await window.getByRole('combobox', { name: 'Project filter' }).selectOption({ label: path.basename(project) });
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  await expect(window.locator('[data-new-task]')).toBeVisible();

  // Человек вернул пустой проект в файлы: сам он в базу больше не переходит.
  await window.getByRole('button', { name: 'Project settings' }).click();
  await window.locator('[data-transition-action="to-files"]').click();
  const dialog = window.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Move back to files' }).click({ timeout: 20_000 });
  await expect(dialog).toContainText('Done.', { timeout: 20_000 });
  await window.keyboard.press('Escape');
  await window.reload();
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  await window.waitForTimeout(3_000);
  await expect(window.locator('[data-flow-section]')).toHaveCount(0);
});
