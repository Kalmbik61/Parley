/**
 * Flow на настоящем хосте (этап 6): синтетический проект в базе во временном `PARLEY_HOME`. Создать, изменить и
 * перенести задачу в окне; второй клиент по сокету хоста (вторым окном служит он: приложение держит одно окно на дом)
 * видит эти изменения, а его запись появляется в окне. `FLOW_SHOTS` — снимки настоящего окна.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeWorkDb, openTaskProject, workDb } from '@parley/core';
import { FLOW_TASKS_FEATURE } from '@parley/protocol';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { connectRaw, hello, waitConnected, type RawMessage } from '../../host/test/helpers.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.FLOW_SHOTS;
let home: string;
let project: string;
let app: ElectronApplication | null = null;

test.beforeEach(async () => {
  home = await makeTempHome('flow-project');
  project = await makeTempProject('flow-project');
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

/** Проект переводится в базу прямо в доме теста: переключения человеком ещё нет (5.3з). */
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

/** Второй клиент хоста с правом записи задач. */
async function secondClient(): Promise<{ events: RawMessage[]; call<T>(method: string, params: object): Promise<T>; close(): void }> {
  const raw = connectRaw(path.join(home, 'host', 'host.sock'));
  await waitConnected(raw.socket);
  await hello(raw, (await readFile(path.join(home, 'host', 'host.token'), 'utf8')).trim(), { client: 'desktop', features: [FLOW_TASKS_FEATURE] });
  const events: RawMessage[] = [];
  const waiting = new Map<number, (message: RawMessage) => void>();
  void (async () => {
    for (;;) {
      const message = await raw.next();
      if (message.event !== undefined) events.push(message); else waiting.get(message.id!)?.(message);
    }
  })();
  let id = 100;
  return {
    events,
    close: () => raw.close(),
    call: <T>(method: string, params: object) => new Promise<T>((resolve, reject) => {
      id += 1;
      waiting.set(id, message => (message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result as T)));
      raw.send({ id, method, params });
    }),
  };
}

interface Listed { projectId: string; tasks: { id: string; number: string; title: string; column: string; version: number }[] }

async function shot(window: Page, name: string): Promise<void> {
  if (shots === undefined) return;
  await window.waitForTimeout(300);
  await window.screenshot({ path: path.join(shots, `${name}.png`) });
}

for (const locale of ['en', 'ru'] as const) {
  test(`${locale}: проект в базе — создать, изменить, перенести; второй клиент видит это, а окно — его запись`, async () => {
    test.setTimeout(180_000);
    const words = locale === 'en'
      ? { field: 'Task', menu: 'Actions of b-001', close: 'Close' }
      : { field: 'Задача', menu: 'Действия с b-001', close: 'Закрыть' };
    await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale, appearance: locale === 'ru' ? 'dark' : 'light' }));
    await storeInDb();
    app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
      env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
    const window = await app.firstWindow();
    const errors: string[] = [];
    window.on('pageerror', error => errors.push(error.message));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
      .parley.call('works.create', { projectPath, title: 'e2e-flow', goal: '' }), project);
    await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
    // Flow открывается на Overview, сценарий идёт по доске.
    await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
    await expect(window.locator('[data-flow-column]')).toHaveCount(4, { timeout: 20_000 });

    const second = await secondClient();
    const list = (): Promise<Listed> => second.call<Listed>('tasks.list', { projectPath: project });
    const { projectId } = await list();
    await second.call('tasks.subscribe', { projectId });

    // Создать в окне.
    await window.locator('[data-new-task]').click();
    await window.locator('[data-new-task-box] textarea').fill('Synthetic first task');
    if (shots !== undefined) await window.screenshot({ path: path.join(shots, `flow-new-task-${locale}.png`) });
    await window.locator('[data-new-task-box] textarea').press('Enter');
    await expect(window.getByRole('dialog')).toHaveCount(0);
    const card = window.locator('article[data-task="b-001"]');
    await expect(card).toBeVisible();
    await expect.poll(async () => (await list()).tasks.map(task => task.title)).toEqual(['Synthetic first task']);
    expect(second.events.some(event => event.event === 'tasks.changed')).toBe(true);

    // Изменить в панели.
    await card.getByRole('button', { name: 'Synthetic first task' }).click();
    const panel = window.locator('[data-task-panel]');
    await panel.getByLabel(words.field, { exact: true }).fill('Renamed in the window');
    await panel.getByLabel(words.field, { exact: true }).press('Enter');
    await expect.poll(async () => (await list()).tasks[0]?.title).toBe('Renamed in the window');
    await panel.locator('[data-task-field="priority"]').selectOption('high');
    await expect.poll(async () => (await list()).tasks[0]?.title).toBe('Renamed in the window');
    await expect(card).toContainText('Renamed in the window');
    await expect.poll(async () => (await list()).tasks[0] as { priority?: string }).toMatchObject({ priority: 'high' });
    await expect(panel.getByRole('status')).toHaveCount(0);
    await shot(window, `flow-real-panel-${locale}`);
    await panel.getByRole('button', { name: words.close, exact: true }).click();

    // Перенести меню карточки.
    await card.getByRole('button', { name: words.menu }).click();
    await window.locator('[data-card-action="status"]').press('ArrowRight');
    await window.locator('[data-status="done"]').click();
    await expect.poll(async () => (await list()).tasks[0]?.column).toBe('done');
    await expect(window.locator('[data-flow-column]').nth(3).locator('article[data-task="b-001"]')).toBeVisible();

    // Запись второго клиента видна в окне без Refresh.
    await second.call('tasks.create', { projectId, commandId: 'second-1', title: 'From the second client' });
    await expect(window.locator('article[data-task="b-002"]')).toContainText('From the second client');
    await shot(window, `flow-real-board-${locale}`);
    expect(errors).toEqual([]);
    second.close();
  });
}

test('New task с файлом: хост копирует приложенное, а изменённое после выбора отклоняет', async () => {
  test.setTimeout(180_000);
  await storeInDb();
  const file = path.join(project, 'note.txt');
  await writeFile(file, 'synthetic note');
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' } as Record<string, string> });
  const window = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await app.evaluate(({ dialog }, chosen) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog; }, file);
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
    .parley.call('works.create', { projectPath, title: 'e2e-flow', goal: '' }), project);
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Flow', exact: true }).click();
  // Flow открывается на Overview, сценарий идёт по доске.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  await window.locator('[data-new-task]').click({ timeout: 20_000 });
  const form = window.getByRole('dialog');
  const attach = (): Promise<void> => form.getByRole('button', { name: 'Attach' }).first().click();
  await window.locator('[data-new-task-box] textarea').fill('Task with a file');
  await attach();
  await expect(form.getByRole('button', { name: /note\.txt/ }).first()).toBeVisible();
  await writeFile(file, 'synthetic note, edited after it was chosen');
  await form.locator('[data-new-task-create]').click();
  await expect(form.getByRole('alert')).toContainText('note.txt');
  await expect(form.locator('[data-file-error]')).toHaveCount(1);
  await attach();
  await expect(form.locator('[data-file-error]')).toHaveCount(0);
  await form.locator('[data-new-task-create]').click();
  await expect(form).toHaveCount(0);
  await expect(window.locator('article[data-task="b-001"]')).toContainText('Task with a file');
});
