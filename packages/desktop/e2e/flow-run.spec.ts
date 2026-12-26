/**
 * Весь путь задачи Flow на настоящем хосте и настоящем диспетчере, вместо `claude` — `stub-echo-agent.mjs`: создать →
 * назначить → перенести с отменой запуска (меню, клавиши, мышь) → сдать → вернуть → принять. Тик диспетчера — раз в 60 с,
 * поэтому ожидания сдачи долгие.
 */
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { TASK_SYSTEM, closeWorkDb, openTaskProject, readOpenRun, readTaskByNumber, readTaskProject, submitTask, workDb } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const TICK_WAIT_MS = 90_000;
let home: string;
let project: string;
let app: ElectronApplication | null = null;

test.beforeEach(async () => {
  home = await makeTempHome('flow-run');
  project = await makeTempProject('flow-run');
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

/** Запись в базу дома теста мимо хоста. */
async function inHome<T>(action: () => Promise<T>): Promise<T> {
  const before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try {
    return await action();
  } finally {
    closeWorkDb();
    if (before === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = before;
  }
}
let projectId = '';
/** Проект переводится в базу, как в `flow-project.spec.ts`. */
const storeInDb = (): Promise<void> => inHome(async () => {
  projectId = (await openTaskProject(workDb(), project)).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(projectId);
});
/** Сдача агента: та же команда ядра, что за отчётом сессии. */
const submit = (): Promise<unknown> => inHome(async () => {
  const run = readOpenRun(workDb(), readTaskByNumber(workDb(), projectId, 'b-001')!.id)!;
  const { generation } = readTaskProject(workDb(), projectId);
  return submitTask(workDb(), { projectId, commandId: randomUUID(), generation, actor: TASK_SYSTEM }, run);
});

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

test('создать → назначить → перенести с отменой запуска → сдать → вернуть → принять', async () => {
  test.setTimeout(300_000);
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale: 'en' }));
  await storeInDb();
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')], env: {
    ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: path.resolve(dirname, 'stub-echo-agent.mjs'), PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '',
  } as Record<string, string> });
  const window = await app.firstWindow();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  await call(window, 'works.create', { projectPath: project, title: 'e2e-flow-run', goal: '' });
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  // Flow открывается на Overview, сценарий идёт по доске.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  await expect(window.locator('[data-flow-column]')).toHaveCount(4, { timeout: 20_000 });

  await window.locator('[data-new-task]').click();
  await window.locator('[data-new-task-box] textarea').fill('Synthetic run task');
  await window.locator('[data-new-task-box] textarea').press('Enter');
  const card = window.locator('article[data-task="b-001"]');
  await expect(card).toBeVisible({ timeout: 20_000 });

  const column = async (): Promise<string> =>
    (await call<{ tasks: { column: string }[] }>(window, 'tasks.list', { projectPath: project })).tasks[0]!.column;
  const menu = async (): Promise<void> => { await card.getByRole('button', { name: 'Actions of b-001' }).click(); };
  const status = async (to: string): Promise<void> => {
    await menu();
    await window.locator('[data-card-action="status"]').press('ArrowRight');
    await window.locator(`[data-status="${to}"]`).click();
  };
  const confirm = window.locator('[data-move="confirm"]');
  const assign = async (): Promise<void> => {
    await menu();
    await window.locator('[data-card-action="assign"]').click();
    await window.locator('[data-card-action="delegate-go"]').click({ timeout: 20_000 });
    await expect(card.locator('[data-task-run="waiting"]')).toBeVisible({ timeout: 20_000 });
  };
  /** Согласие на отмену запуска переносит задачу той же командой. */
  const movedWithCancel = async (move: () => Promise<void>): Promise<void> => {
    await assign();
    await move();
    await expect(window.getByRole('dialog')).toContainText('An agent start is scheduled');
    await confirm.click();
    await expect.poll(column).toBe('in-progress');
    await expect(card.locator('[data-task-run="waiting"]')).toHaveCount(0);
    await status('backlog');
    // Уход из работы с исполнителем переспрашивает; без него перенос идёт сразу.
    await expect.poll(async () => (await confirm.count()) > 0 || (await column()) === 'backlog').toBe(true);
    if (await confirm.count() > 0) await confirm.click();
    await expect.poll(column).toBe('backlog');
    await expect(window.getByRole('dialog')).toHaveCount(0);
  };

  await movedWithCancel(() => status('in-progress'));
  await movedWithCancel(async () => { await card.focus(); await card.press('Alt+ArrowRight'); });
  await movedWithCancel(async () => {
    const from: Locator = card;
    const box = (await from.boundingBox())!;
    const target = (await window.locator('[data-flow-column]').nth(1).boundingBox())!;
    await window.mouse.move(box.x + 30, box.y + 12);
    await window.mouse.down();
    await window.mouse.move(box.x + 40, box.y + 22, { steps: 2 });
    await window.mouse.move(target.x + target.width / 2, target.y + 80, { steps: 12 });
    await window.mouse.up();
  });

  // Сдача: запуск начат сразу, сессия взяла задачу и отчиталась.
  await assign();
  await menu();
  await window.locator('[data-card-action="dispatch-start-now"]').click();
  await expect.poll(column, { timeout: TICK_WAIT_MS }).toBe('in-progress');
  const handIn = async (): Promise<void> => {
    await submit();
    await expect.poll(column, { timeout: 20_000 }).toBe('review');
    await expect(card.locator('[data-card-action="accept"]')).toBeVisible({ timeout: 20_000 });
  };
  await handIn();

  await card.locator('[data-card-action="return"]').click();
  await card.getByLabel('What should change?').fill('Synthetic remark');
  await card.locator('[data-card-action="return-send"]').click();
  await expect.poll(column).toBe('in-progress');

  await handIn();
  await card.locator('[data-card-action="accept"]').click();
  await expect.poll(column).toBe('done');
  await expect(card).toBeFocused();
  expect(errors).toEqual([]);
});
