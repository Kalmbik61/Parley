/**
 * Перенос на настоящем хосте (этап 6, 6.3б и 6.3г): мышь, отмена, вопрос и пять переносов на 500 задачах. Проект в базе
 * синтетический, дом временный. `FLOW_SHOTS` — снимки.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeWorkDb, createTask, openTaskProject, readTaskByNumber, readTaskList, readTaskViews, updateTaskView, workDb } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.FLOW_SHOTS;
let home: string;
let project: string;
let projectId: string;
let app: ElectronApplication | null = null;

async function inHome<T>(action: () => Promise<T>): Promise<T> {
  const before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try { return await action(); } finally {
    closeWorkDb();
    if (before === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = before;
  }
}

/** Проект в базе с `count` задачами в Backlog: переключения человеком ещё нет (5.3з). */
async function seed(count: number): Promise<void> {
  await inHome(async () => {
    const { id } = await openTaskProject(workDb(), project);
    projectId = id;
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
    const { generation } = workDb().prepare('SELECT generation FROM task_projects WHERE id = ?').get(id) as { generation: number };
    for (let i = 1; i <= count; i += 1) {
      await createTask(workDb(), { projectId: id, commandId: `seed-${i}`, actor: 'human', generation }, { title: `Synthetic task ${i}` });
    }
  });
}
const columnOf = (number: string): Promise<string | undefined> => inHome(async () => readTaskByNumber(workDb(), projectId, number)?.column);
const order = (column: string): Promise<string[]> => inHome(async () => readTaskList(workDb(), projectId).tasks
  .filter(task => task.column === column).sort((a, b) => a.position - b.position).map(task => task.number));

test.beforeEach(async () => {
  home = await makeTempHome('flow-move');
  project = await makeTempProject('flow-move');
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

async function open(extra: Record<string, string> = {}, again = false): Promise<{ window: Page; errors: string[] }> {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '', ...extra } as Record<string, string> });
  const window = await app.firstWindow();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1600, height: 900 }));
  // Все четыре колонки целиком на экране: иначе указатель у края прокручивает доску и цель уезжает из-под него.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(0.6));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  if (!again) await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
    .parley.call('works.create', { projectPath, title: 'e2e-move', goal: '' }), project);
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: /^Flow/ }).click();
  // Flow открывается на Overview, сценарий идёт по доске.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  await expect(window.locator('article[data-task]').first()).toBeVisible({ timeout: 20_000 });
  return { window, errors };
}

const card = (window: Page, number: string): Locator => window.locator(`article[data-task="${number}"]`);
const column = (window: Page, index: number): Locator => window.locator('[data-flow-column]').nth(index).locator('[data-flow-scroll]');

/** Перетаскивание мышью в точку колонки; `drop: false` — остановиться перед отпусканием. */
async function drag(window: Page, from: Locator, x: number, y: number, drop = true): Promise<void> {
  const box = (await from.boundingBox())!;
  await window.mouse.move(box.x + 30, box.y + 12);
  await window.mouse.down();
  await window.mouse.move(box.x + 40, box.y + 22, { steps: 2 });
  await window.mouse.move(x, y, { steps: 12 });
  if (drop) await window.mouse.up();
}

test('мышью: место в колонке, другая колонка, Esc отменяет до записи, в отсортированной колонке порядок не меняют', async () => {
  await seed(6);
  const { window, errors } = await open();
  const second = (await card(window, 'b-002').boundingBox())!;

  // Новые сверху: 6, 5, 4, 3, 2, 1. Внутри колонки 5-я задача встаёт перед 2-й.
  await drag(window, card(window, 'b-005'), second.x + 60, second.y + 10, false);
  await expect(window.locator('[data-flow-line]')).toBeVisible();
  await expect(window.locator('[data-flow-consequence="allowed"]')).toBeVisible();
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-drag.png') });
  await window.mouse.up();
  await expect.poll(() => order('backlog')).toEqual(['b-006', 'b-004', 'b-003', 'b-005', 'b-002', 'b-001']);

  // В другую колонку.
  const doneBox = async () => (await column(window, 3).boundingBox())!;
  let done = await doneBox();
  await drag(window, card(window, 'b-001'), done.x + done.width / 2, done.y + 60);
  await expect.poll(() => columnOf('b-001')).toBe('done');

  // Отмена переноса возвращает карточку к прежним соседям.
  await window.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo' }).first().click();
  await expect.poll(() => order('backlog')).toEqual(['b-006', 'b-004', 'b-003', 'b-005', 'b-002', 'b-001']);
  await drag(window, card(window, 'b-001'), done.x + done.width / 2, done.y + 60);
  await expect.poll(() => columnOf('b-001')).toBe('done');

  done = await doneBox();
  // Из работы в Review человек не переносит: полоса объясняет причину, а Esc ничего не пишет.
  await drag(window, card(window, 'b-003'), done.x + done.width / 2, done.y + 200, false);
  await window.keyboard.press('Escape');
  await window.mouse.up();
  await expect(window.locator('[data-flow-consequence]')).toHaveCount(0);
  expect(await columnOf('b-003')).toBe('backlog');

  // Отсортировано по приоритету: место не выбирают, перенос между колонками работает.
  await window.getByRole('button', { name: 'Display' }).click();
  await window.getByRole('menuitemradio', { name: 'Priority', exact: true }).click();
  await window.keyboard.press('Escape');
  const top = (await card(window, 'b-005').boundingBox())!;
  await drag(window, card(window, 'b-006'), top.x + 60, top.y + 10, false);
  await expect(window.locator('[data-flow-consequence="refused"]')).toBeVisible();
  await window.mouse.up();
  done = await doneBox();
  await drag(window, card(window, 'b-006'), done.x + done.width / 2, done.y + 300);
  await expect.poll(() => columnOf('b-006')).toBe('done');
  expect(errors).toEqual([]);
});

test('500 задач: пять переносов подряд', async () => {
  test.setTimeout(180_000);
  await seed(500);
  const { window, errors } = await open();
  await window.evaluate(() => {
    const frames: number[] = [];
    (globalThis as unknown as { frames_: number[] }).frames_ = frames;
    let previous = performance.now();
    const tick = (at: number): void => { frames.push(at - previous); previous = at; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  // Колонка открывается с начала: прокрученная на карточку, она отдаёт первый жест тому, что лежит над ней.
  await expect.poll(() => column(window, 0).evaluate(node => node.scrollTop)).toBe(0);
  const started = Date.now();
  for (let i = 1; i <= 5; i += 1) {
    // Верхние карточки колонки: новые сверху.
    const number = `b-${501 - i}`;
    // У края доска прокручивается, поэтому колонку меряем перед каждым переносом.
    const done = (await column(window, 3).boundingBox())!;
    await drag(window, card(window, number), done.x + done.width / 2, done.y + 40);
    await expect(column(window, 3).locator(`article[data-task="${number}"]`)).toBeVisible();
  }
  const frames = await window.evaluate(() => (globalThis as unknown as { frames_: number[] }).frames_.slice(1));
  const worst = Math.max(...frames);
  const long = frames.filter(ms => ms > 33).length;
  console.log(`5 moves on 500 tasks: ${Date.now() - started} ms, ${frames.length} frames, worst ${worst.toFixed(1)} ms, over 33 ms: ${long}; cards in DOM ${await window.locator('article[data-task]').count()}`);
  await expect.poll(async () => (await order('done')).length).toBe(5);
  expect(errors).toEqual([]);
});

test('задача из базы, брошенная на сессию, уходит ей, как карточка прежней доски', async () => {
  test.setTimeout(120_000);
  await seed(2);
  const { window, errors } = await open({ PARLEY_CLAUDE_BIN: path.resolve(dirname, 'stub-echo-agent.mjs') });
  const call = (method: string, params: unknown): Promise<unknown> => window.evaluate(([m, p]) => (globalThis as unknown as {
    parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call(m as string, p), [method, params] as const);
  const works = (await call('works.list', {})) as { entries: { map: { work: { id: string } } }[] };
  await call('sessions.create', { projectPath: project, workId: works.entries[0]!.map.work.id, provider: 'claude', label: 'Synthetic session', task: 'synthetic', parent: null });
  const row = window.locator('[data-testid="app-shell"]').getByText('Synthetic session').first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  const target = (await row.boundingBox())!;
  await drag(window, card(window, 'b-002'), target.x + 10, target.y + target.height / 2);
  // Отправка идёт с отменой: задача уходит в работу, когда время отмены вышло.
  await expect.poll(() => columnOf('b-002'), { timeout: 30_000 }).toBe('in-progress');
  expect(errors).toEqual([]);
});

test('без мыши: путь по всем колонкам клавишами, фокус остаётся на карточке, новое место объявлено', async () => {
  await seed(3);
  const { window, errors } = await open();
  await card(window, 'b-002').locator('button').filter({ hasText: 'Synthetic task 2' }).focus();
  const said = window.locator('[data-flow-announce]');

  await window.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => order('backlog')).toEqual(['b-002', 'b-003', 'b-001']);
  await expect(said).toHaveText('b-002: Backlog, 1 of 3');

  // По всем колонкам вправо: задачу никто не взял, поэтому каждый шаг разрешён. Фокус идёт за карточкой.
  for (const [key, column, name] of [['Alt+ArrowRight', 'in-progress', 'In progress'], ['Alt+ArrowRight', 'review', 'Review']] as const) {
    await window.keyboard.press(key);
    await expect.poll(() => columnOf('b-002')).toBe(column);
    await expect(said).toContainText(`b-002: ${name}, 1 of 1`);
  }
  // Колонка выбирается и из меню «⋯»: кнопка видна при фокусе.
  await card(window, 'b-002').getByRole('button', { name: 'Actions of b-002' }).press('Enter');
  await window.locator('[data-card-action="status"]').press('ArrowRight');
  await window.locator('[data-status="done"]').press('Enter');
  await expect.poll(() => columnOf('b-002')).toBe('done');
  await card(window, 'b-001').click({ button: 'right' });
  await expect(window.locator('[data-card-action="status"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('выбор нескольких: Shift берёт диапазон, общий приоритет и перенос с одним Undo, Esc снимает', async () => {
  await seed(5);
  const { window, errors } = await open();
  const title = (id: string): Locator => card(window, id).locator('button').filter({ hasText: `Synthetic task ${Number(id.slice(2))}` });
  const count = window.locator('[data-bulk-count]');
  // Новые сверху: 5, 4, 3, 2, 1.
  await title('b-004').click({ modifiers: ['ControlOrMeta'] });
  await title('b-002').click({ modifiers: ['Shift'] });
  await expect(count).toHaveText('Selected: 3');

  await window.locator('[data-bulk="priority"]').click();
  await window.locator('[data-bulk-value="high"]').click();
  await expect.poll(() => inHome(async () => readTaskList(workDb(), projectId).tasks.filter(task => task.priority === 'high').length)).toBe(3);

  await window.locator('[data-bulk="status"]').click();
  await window.locator('[data-bulk-value="done"]').click();
  await expect.poll(() => order('done')).toEqual(['b-004', 'b-003', 'b-002']);
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-bulk.png') });
  await window.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo' }).first().click();
  await expect.poll(() => order('backlog')).toEqual(['b-005', 'b-004', 'b-003', 'b-002', 'b-001']);

  await title('b-005').focus();
  await window.keyboard.press('Escape');
  await expect(window.locator('[data-bulk-bar]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('вид и лимит колонки переживают перезапуск окна; чужая правка вида видна без него', async () => {
  await seed(3);
  const first = await open();
  let window = first.window;
  await window.getByRole('searchbox').fill('task 2');
  await window.locator('[data-views]').click();
  await window.locator('[data-view-action="new"]').click();
  await window.getByRole('textbox', { name: 'View name' }).fill('Synthetic view');
  await window.locator('[data-view-confirm]').click();
  await expect(window.locator('[data-views]')).toHaveText('Synthetic view');

  await window.getByRole('button', { name: /^Limit of Backlog/ }).click();
  await window.getByRole('spinbutton').fill('2');
  await window.keyboard.press('Enter');
  const limit = window.locator('[data-flow-count][data-over]');
  await expect(limit).toHaveText('1 / 2');
  if (shots !== undefined) await window.screenshot({ path: path.join(shots, 'flow-views.png') });

  await stopApp(app);
  const second = await open({}, true);
  window = second.window;
  await expect(window.locator('[data-flow-count][data-over]')).toHaveText('3 / 2');
  await window.locator('[data-views]').click();
  await window.getByRole('menuitemradio', { name: 'Synthetic view' }).click();
  await expect(window.locator('article[data-task]')).toHaveCount(1);
  await expect(window.getByRole('searchbox')).toHaveValue('task 2');

  // Правка не из этого окна приходит сама.
  await inHome(async () => {
    const view = readTaskViews(workDb(), projectId).views[0]!;
    const { generation } = workDb().prepare('SELECT generation FROM task_projects WHERE id = ?').get(projectId) as { generation: number };
    await updateTaskView(workDb(), { projectId, commandId: 'other-window', actor: 'human', generation }, { viewId: view.id, version: view.version }, { name: 'Renamed elsewhere' });
  });
  await expect(window.locator('[data-views]')).toHaveText('Renamed elsewhere', { timeout: 20_000 });
  expect([...first.errors, ...second.errors]).toEqual([]);
});

test('два нажатия подряд двигают одну задачу; после Done из меню и отказа в вопросе фокус остаётся на доске', async () => {
  await seed(3);
  const { window, errors } = await open();
  const focused = (): Promise<string | null> => window.evaluate(() => document.activeElement?.closest('[data-task]')?.getAttribute('data-task') ?? null);
  await card(window, 'b-002').locator('button').filter({ hasText: 'Synthetic task 2' }).focus();
  await window.keyboard.press('Alt+ArrowRight');
  await window.keyboard.press('Alt+ArrowRight');
  await expect.poll(() => columnOf('b-002')).not.toBe('backlog');
  await window.waitForTimeout(800);
  expect([await columnOf('b-001'), await columnOf('b-003')]).toEqual(['backlog', 'backlog']);
  await expect.poll(focused).toBe('b-002');

  const menu = card(window, 'b-003').getByRole('button', { name: 'Actions of b-003' });
  await menu.press('Enter');
  await window.locator('[data-card-action="status"]').press('ArrowRight');
  await window.locator('[data-status="done"]').press('Enter');
  await expect.poll(() => columnOf('b-003')).toBe('done');
  await expect.poll(focused).not.toBeNull();

  await card(window, 'b-001').getByRole('button', { name: 'Actions of b-001' }).press('Enter');
  await window.locator('[data-card-action="delete"]').press('Enter');
  await window.locator('[data-move="cancel"]').press('Enter');
  await expect.poll(focused).toBe('b-001');
  expect(errors).toEqual([]);
});

test('Overview: число на плитке равно числу задач на доске, назад — на Overview', async () => {
  await seed(4);
  // Колонки ставятся до запуска окна: проверяется экран, а не переносы.
  await inHome(async () => {
    workDb().prepare("UPDATE tasks SET board_column = 'in-progress' WHERE project_id = ? AND number IN ('b-001', 'b-002')").run(projectId);
    workDb().prepare("UPDATE tasks SET board_column = 'done', closed_kind = 'closed', closed_at = ? WHERE project_id = ? AND number = 'b-003'").run(new Date().toISOString(), projectId);
  });
  const { window, errors } = await open();
  await window.locator('[data-flow-section="overview"]').click();
  for (const [metric, count] of [['in-progress', 2], ['done-week', 1]] as const) {
    const tile = window.locator(`[data-metric="${metric}"]`);
    await expect(tile.locator('b')).toHaveText(String(count), { timeout: 20_000 });
    await tile.click();
    await expect(window.locator('article[data-task]')).toHaveCount(count);
    await window.locator('[data-back-to-overview]').click();
  }
  await expect(window.locator('[data-weeks-short]')).toBeVisible();
  if (process.env['PARLEY_E2E_SHOTS']) await window.screenshot({ path: path.join(process.env['PARLEY_E2E_SHOTS'], 'flow-overview-host.png') });
  expect(errors).toEqual([]);
});

test('шапка Flow на узком окне с правой панелью: «New task» и «•••» на месте, название проекта читается', async () => {
  await seed(3);
  await mkdir(path.join(home, 'desktop'), { recursive: true });
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale: 'ru', appearance: 'light' }));
  const { window, errors } = await open();
  // Общий запуск ставит масштаб 0.6 для переносов; здесь меряется обычный.
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1));
  await window.locator('[data-flow-section="overview"]').click();
  for (const width of [800, 860, 1024, 1100, 1180]) {
    await app!.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: w, height: 700 }), width);
    await window.waitForTimeout(400);
    const pane = (await window.locator('[data-overview-scroll]').boundingBox())!;
    for (const selector of ['[data-new-task]', '[data-flow-menu]']) {
      const box = (await window.locator(selector).boundingBox())!;
      expect(box.x + box.width, `${selector} ${width}`).toBeLessThanOrEqual(pane.x + pane.width + 1);
      await window.locator(selector).click({ trial: true, timeout: 3000 });
    }
    const select = (await window.locator('select[aria-label]').first().boundingBox())!;
    expect(select.width, `project ${width}`).toBeGreaterThanOrEqual(100);
    // Вкладки видны: сжатые до нуля не годятся.
    await window.locator('[data-flow-section="overview"]').click({ trial: true, timeout: 3000 });
    if (process.env['PARLEY_E2E_SHOTS']) await window.screenshot({ path: path.join(process.env['PARLEY_E2E_SHOTS'], `flow-header-${width}.png`) });
  }
  expect(errors).toEqual([]);
});

test('перенос при открытой панели: доска прокручивается только у самого края, карточка — в колонку под указателем', async () => {
  await seed(6);
  const { window, errors } = await open();
  await app!.evaluate(({ BrowserWindow }) => { const main = BrowserWindow.getAllWindows()[0]!; main.webContents.setZoomFactor(1); main.setBounds({ x: 0, y: 0, width: 1440, height: 800 }); });
  await card(window, 'b-001').getByRole('button', { name: 'Synthetic task 1', exact: true }).click();
  const panel = window.locator('[data-task-panel]');
  const scroller = window.locator('[data-flow-board]');
  const scrolled = (): Promise<number> => scroller.evaluate(node => node.scrollLeft);
  const board = (await scroller.boundingBox())!;
  const [right, y] = [board.x + board.width, board.y + 200];
  // Панель здесь лежит поверх колонок: на время переноса её нет.
  expect((await panel.boundingBox())!.x).toBeLessThan(right - 40);
  console.log('before', await scrolled(), JSON.stringify(board), JSON.stringify(await card(window, 'b-005').boundingBox()));
  await drag(window, card(window, 'b-005'), right - 60, y, false);
  await expect(panel).toBeHidden();
  // В 60 px от края прокрутки нет. Несколько пикселей на старте переноса даёт сам dnd-kit (сдвиг разметки).
  const held = await scrolled();
  expect(held).toBeLessThan(20);
  await window.waitForTimeout(600);
  expect(await scrolled()).toBe(held);
  // У самого края прокрутка идёт, но не рывком.
  await window.mouse.move(right - 6, y, { steps: 3 });
  await window.waitForTimeout(100);
  const early = await scrolled();
  expect(early).toBeLessThan(150);
  await expect.poll(scrolled).toBeGreaterThan(early);
  await expect.poll(() => scroller.evaluate(node => node.scrollWidth - node.clientWidth - node.scrollLeft)).toBeLessThanOrEqual(1);
  // Отошли от края — доска стоит.
  await window.mouse.move(right - 90, y, { steps: 3 });
  const stopped = await scrolled();
  await window.waitForTimeout(400);
  expect(await scrolled()).toBe(stopped);
  const done = (await column(window, 3).boundingBox())!;
  expect(right - 90).toBeGreaterThan(done.x);
  await window.mouse.up();
  await expect.poll(() => columnOf('b-005')).toBe('done');
  await expect(panel).toBeVisible();
  expect(errors).toEqual([]);
});
