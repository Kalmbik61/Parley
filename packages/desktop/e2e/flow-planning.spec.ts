/**
 * Цели и циклы на настоящем хосте (этап 8): раздел, цель и задача под ней, доска с фильтром, цикл от создания до
 * завершения, раздел переживает перезапуск окна.
 */
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeWorkDb, openTaskProject, workDb } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { quitApp, stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.FLOW_SHOTS;
let home: string;
let project: string;
let app: ElectronApplication | null = null;

test.beforeEach(async () => {
  home = await makeTempHome('flow-planning');
  project = await makeTempProject('flow-planning');
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

async function storeInDb(): Promise<void> {
  const before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try {
    const { id } = await openTaskProject(workDb(), project);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
  } finally {
    closeWorkDb();
    if (before === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = before;
  }
}

async function open(again: boolean): Promise<Page> {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
  const window = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  if (!again) await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
    .parley.call('works.create', { projectPath, title: 'e2e-planning', goal: '' }), project);
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  return window;
}

async function shot(window: Page, name: string): Promise<void> {
  if (shots === undefined) return;
  await window.waitForTimeout(300);
  await window.screenshot({ path: path.join(shots, `${name}.png`) });
}

test('цель и цикл: создать, добавить задачу, увидеть на доске, начать и завершить; раздел запоминается', async () => {
  test.setTimeout(180_000);
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale: 'en' }));
  await storeInDb();
  let window = await open(false);
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  const addTask = async (title: string): Promise<void> => {
    await window.locator('[data-new-task-box] textarea').fill(title);
    await window.locator('[data-new-task-box] textarea').press('Enter');
    await expect(window.getByRole('dialog')).toHaveCount(0);
  };

  await window.locator('[data-flow-section="goals"]').click({ timeout: 20_000 });
  await window.getByRole('button', { name: 'New goal' }).click();
  const goalForm = window.getByRole('dialog');
  await goalForm.getByLabel('Name').fill('Synthetic goal');
  await goalForm.getByLabel('How we know it worked').fill('One synthetic check passes');
  await goalForm.getByLabel('By when').fill('2099-01-01');
  await goalForm.getByRole('button', { name: 'Create the goal' }).click();
  await window.locator('[data-goal]').click();
  await window.getByRole('button', { name: 'Add a task' }).click();
  await addTask('Task of the goal');
  await expect(window.locator('[data-goal-task="b-001"]')).toBeVisible({ timeout: 20_000 });
  // Задача открывается поверх раздела.
  await window.locator('[data-goal-task="b-001"] button').click();
  await expect(window.locator('[data-task-panel]')).toBeVisible();
  await window.locator('[data-task-panel]').getByRole('button', { name: 'Close', exact: true }).click();
  await shot(window, 'flow-goal-page');

  // Ещё одна задача без цели: фильтр доски оставляет только задачу цели.
  await window.locator('[data-flow-section="board"]').click();
  await window.locator('[data-new-task]').click();
  await addTask('Task without a goal');
  await expect(window.locator('article[data-task]')).toHaveCount(2, { timeout: 20_000 });
  await window.locator('[data-flow-section="goals"]').click();
  await window.locator('[data-goal]').click();
  await window.getByRole('button', { name: 'Show on the board' }).click();
  await expect(window.locator('article[data-task]')).toHaveCount(1);
  await expect(window.locator('[data-filter-chip="goalId"]')).toContainText('Synthetic goal');
  await window.locator('[data-filter-chip="goalId"]').click();

  await window.locator('[data-flow-section="cycles"]').click();
  await window.getByRole('button', { name: 'New cycle' }).click();
  const cycleForm = window.getByRole('dialog');
  await cycleForm.getByLabel('Name').fill('Synthetic cycle');
  await cycleForm.getByLabel('Ends').fill(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));
  await cycleForm.getByRole('button', { name: 'Create the cycle' }).click();
  await window.locator('[data-cycle]').click();
  await window.getByRole('button', { name: 'Add a task' }).click();
  await addTask('Task of the cycle');
  await window.getByRole('button', { name: 'Start the cycle' }).click();
  await window.getByRole('button', { name: 'Finish the cycle…' }).click({ timeout: 20_000 });
  const finish = window.getByRole('dialog');
  await finish.locator('[data-finish-task="b-003"]').getByRole('button', { name: 'No cycle' }).click();
  await finish.locator('[data-finish]').click();
  await expect(window.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await shot(window, 'flow-cycle-finished');
  await window.locator('[data-flow-section="cycles"]').click();
  expect(errors).toEqual([]);

  console.log('before', await window.evaluate(() => JSON.stringify({ ...localStorage })));
  // Хвост выхода тест добивает сам, поэтому localStorage сбрасывается на диск заранее.
  await app!.evaluate(({ session }) => session.defaultSession.flushStorageData());
  await window.waitForTimeout(1_000);
  await quitApp(app!);
  app = null;
  window = await open(true);
  console.log('after', await window.evaluate(() => JSON.stringify({ ...localStorage })));
  await expect(window.locator('[data-flow-section="cycles"]')).toHaveAttribute('aria-current', 'page', { timeout: 20_000 });
});
