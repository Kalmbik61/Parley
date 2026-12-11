import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mirrorPixel, servicePageEval, visibleWindows } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Панель браузера на страницах сервиса (план 2026-12-11-browser-service-pages, задача 2.8a): страница живёт в main, панель окна
 * показывает её кадры на `<canvas>` (`mirror-canvas`) и пересылает ввод человека (`renderer/browser/MirrorPage.tsx`).
 * Каркас — `browser-service-core.spec.ts`: `PARLEY_SERVICE_PAGES=1`, настоящий `parley-mcp` через эндпоинт хоста, инструменты вызывает
 * заглушка `stub-echo-agent.mjs` строкой `STUB_MCP`. Ввод человека — только мышь и клавиатура Playwright на окне (модель окна по CDP).
 * - человек открывает панель, пока агент кликает: холст есть, фон белый, после клика агента — зелёный;
 * - человек печатает кириллицу по холсту: текст в поле страницы;
 * - человек печатает в чате, агент второй сессии — в своей странице: оба текста целы, фокус человека не менялся;
 * - нажатие человека в зеркале обрывает ввод агента `human_busy`, клавиша в страницу попала;
 * - пауза панели («Pause agents») обрывает ожидание, переживает перезагрузку окна, «Resume agents» снимает её;
 * - перезагрузка окна посреди ожидания агента: операция отвечает без ошибки, панель снова показывает холст.
 *
 * Адреса — только локальный сервер этого теста, дом и проект временные; буфера обмена и ввода уровня ОС нет.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

type Parley = { parley: { call: (method: string, params: unknown) => Promise<unknown>; notify: (method: string, params: unknown) => void } };

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return (await window.evaluate(({ method: name, params: body }) => (globalThis as unknown as Parley).parley.call(name, body), { method, params })) as T;
}

interface McpResult {
  session: string;
  tool: string;
  isError: boolean;
  text: string;
}

const readLines = async <T>(file: string): Promise<T[]> =>
  (await readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as T);

/**
 * Страница теста: всё абсолютным позиционированием, координаты известны (CSS-пиксели страницы).
 * Поле `name` (20, 20, 300×30), отражение `echo` (20, 70), кнопка `go` (20, 120, 120×40) красит страницу в `rgb(0, 128, 0)` и
 * увеличивает `count` (20, 180), кнопка `timer` (160, 120, 120×40) через 4 с показывает `late` (20, 220). Точка (250, 300) — пустой фон.
 */
const PAGE_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Panel page</title>
<style>
html, body { margin: 0; height: 100%; background: rgb(255, 255, 255); }
body > * { position: absolute; margin: 0; font: 16px sans-serif; }
#name { left: 20px; top: 20px; width: 300px; height: 30px; box-sizing: border-box; }
#echo { left: 20px; top: 70px; }
#go { left: 20px; top: 120px; width: 120px; height: 40px; }
#timer { left: 160px; top: 120px; width: 120px; height: 40px; }
#count { left: 20px; top: 180px; }
#late { left: 20px; top: 220px; }
</style>
<input id="name" aria-label="Name" autocomplete="off">
<div id="echo"></div>
<button id="go">Go</button>
<button id="timer">Timer</button>
<div id="count">0</div>
<div id="late"></div>
<script>
document.getElementById('name').addEventListener('input', (e) => { document.getElementById('echo').textContent = e.target.value; });
document.getElementById('go').addEventListener('click', () => {
  document.body.style.background = 'rgb(0, 128, 0)';
  const out = document.getElementById('count');
  out.textContent = String(Number(out.textContent) + 1);
});
document.getElementById('timer').addEventListener('click', () => { setTimeout(() => { document.getElementById('late').textContent = 'LATE-TEXT'; }, 4000); });
</script>`;

/** Точка пустого фона страницы (CSS-пиксели): под ней нет ни одного элемента. */
const BACKGROUND_POINT = { x: 250, y: 300 };

/**
 * Цвет точки близок к ожидаемому с допуском на канал. Кадр — JPEG и приходит в цветовом профиле экрана: на проверочной машине
 * `rgb(0, 128, 0)` страницы лежит на холсте как около (55, 126, 34), поэтому для зелёного допуск 60, для белого — 20.
 */
const near = (actual: [number, number, number, number] | null, expected: [number, number, number], tolerance = 60): boolean =>
  actual !== null && actual.slice(0, 3).every((channel, index) => Math.abs(channel - (expected[index] as number)) <= tolerance);

test.describe('панель браузера на страницах сервиса: зеркало, ввод, пауза (задача 2.8a)', () => {
  test.setTimeout(240_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-service-panel');
    project = await makeTempProject('browser-service-panel');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Запуск окна с тем же домом: при перезапуске работа, сессии и хост уже есть. */
  async function launch(): Promise<{ electronApp: ElectronApplication; window: Page }> {
    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_CLAUDE_BIN: stubAgent,
      PARLEY_CODEX_BIN: path.join(home, 'no-codex'),
      PARLEY_GLM_BIN: path.join(home, 'no-glm'),
      PARLEY_TERMINAL_RENDERER: 'dom',
      STUB_BRACKETED: '1',
      STUB_MCP_LOG: mcpLog,
      // Проба версий включена: у claude есть вид Chat.
      PARLEY_SKIP_VERSION_PROBE: '',
      // Страницы агента живут в main, а не во вкладках окна.
      PARLEY_SERVICE_PAGES: '1',
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    electronApp.on('window', (page) => page.on('dialog', (dialog) => void dialog.dismiss().catch(() => {})));
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    return { electronApp, window };
  }

  /** Окно и работа с двумя сессиями `lead` и `second` в одной комнате; человек выбирает только `lead`. */
  async function openApp() {
    const { electronApp, window } = await launch();
    await expect(window.getByTestId('landing')).toBeVisible();
    // Будильник печатал бы в терминал заглушки указатели на письма, склеиваясь со строками вызовов.
    await call(window, 'wake.pause', {});

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-browser-service-panel', goal: '' });
    const create = async (label: string): Promise<string> =>
      (await call<{ ref: { sessionId: string } }>(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label, task: '', parent: null })).ref.sessionId;
    const lead = await create('lead');
    const second = await create('second');
    const workKey = `${project} ${workId}`;
    const row = window.locator(`[data-work-key="${workKey}"] [data-session-id="${lead}"]`);
    await row.click();
    await expect(row).not.toContainText('not started', { timeout: 20_000 });
    // Заглушка включает bracketed paste после готовности: дать ей догрузиться, чтобы Chat не мигнул терминалом.
    await window.waitForTimeout(800);
    const roomId = (await call<{ roomId: string }>(window, 'rooms.create', { projectPath: project, workId, title: 'own-room', members: [lead, second], lead, quiet: true })).roomId;
    // `owners` операции берутся из снимка работ хоста, а он отстаёт от `rooms.create`.
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${roomId}"]`).first()).toBeVisible();
    await expect(window.getByTestId('chat-view')).toBeVisible();
    return { electronApp, window, lead, second, workId, roomId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Строка в терминал агента `session` (его не выбирали в окне): ввод идёт по ссылке сессии, как у человека. */
  async function typeToAgent({ window, workId }: Pick<Opened, 'window' | 'workId'>, session: string, line: string): Promise<void> {
    await window.evaluate(
      ([ref, data]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data }),
      [{ projectPath: project, workId, sessionId: session }, `${line}\r`] as const,
    );
  }

  /** Инструмент агента `session`: строка `STUB_MCP` в его терминал, результат — из журнала заглушки. */
  async function agentTool(opened: Pick<Opened, 'window' | 'workId'>, session: string, tool: string, args: Record<string, unknown> = {}): Promise<McpResult> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    await typeToAgent(opened, session, `STUB_MCP ${tool} ${JSON.stringify(args)}`);
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 40_000 }).toBeGreaterThan(before);
    const entry = (await readLines<McpResult>(mcpLog))[before] as McpResult;
    expect(entry.session).toBe(session);
    expect(entry.tool).toBe(tool);
    return entry;
  }

  /** `browser_open` и id открытой страницы из ответа (инструмент ждёт загрузку). */
  async function openPage(opened: Pick<Opened, 'window' | 'workId'>, session: string, args: Record<string, unknown>): Promise<string> {
    const result = await agentTool(opened, session, 'browser_open', args);
    expect(result.isError, result.text).toBe(false);
    const id = /Opened (t\d+):/.exec(result.text)?.[1];
    expect(id, result.text).toBeDefined();
    return id as string;
  }

  /** Ссылка `eN` элемента из снимка страницы. */
  async function refOf(opened: Pick<Opened, 'window' | 'workId'>, session: string, tab: string, role: string, name: string): Promise<string> {
    const snapshot = await agentTool(opened, session, 'browser_snapshot', { tab, interactiveOnly: true });
    expect(snapshot.isError, snapshot.text).toBe(false);
    const ref = new RegExp(`\\[ref=(e\\d+)\\] ${role} "${name}"`).exec(snapshot.text)?.[1];
    expect(ref, snapshot.text).toBeDefined();
    return ref as string;
  }

  /** Всё, что агент менять не вправе: активные вкладки окна, фокус клавиатуры и фокус окна. */
  async function humanState(window: Page): Promise<{ tabs: string[]; focus: string; windowFocused: boolean }> {
    return window.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')).map((tab) => `${tab.dataset['workKey']}|${tab.dataset['tabId']}|${tab.dataset['active']}`);
      const el = document.activeElement as HTMLElement | null;
      const focus = el === null ? 'none' : `${el.tagName}|${el.id}|${el.getAttribute('aria-label') ?? ''}|${el.dataset['testid'] ?? ''}`;
      return { tabs, focus, windowFocused: document.hasFocus() };
    });
  }

  const echoOf = (electronApp: ElectronApplication, url: string): Promise<string | null> => servicePageEval<string>(electronApp, url, "document.getElementById('echo').textContent");
  const valueOf = (electronApp: ElectronApplication, url: string): Promise<string | null> => servicePageEval<string>(electronApp, url, "document.getElementById('name').value");

  const panelOf = (window: Page, owner: string) => window.locator(`[data-testid="browser-panel"][data-panel-owner="${owner}"]`);

  /** Панель чата открыта человеком и показывает холст страницы сервиса (на этом пути поля `browser-field` нет). */
  async function showPanel(window: Page, session: string) {
    const panel = panelOf(window, `session:${session}`);
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-testid="mirror-canvas"]:visible')).toHaveCount(1, { timeout: 20_000 });
    return panel;
  }

  const pixelOf = (panel: ReturnType<typeof panelOf>) => mirrorPixel(panel, BACKGROUND_POINT.x, BACKGROUND_POINT.y);

  /** Страница уже нарисована: точка фона — не прозрачная пустота холста (кадр пришёл). */
  async function framePainted(panel: ReturnType<typeof panelOf>): Promise<void> {
    await expect.poll(async () => (await pixelOf(panel))?.[3] ?? 0, { timeout: 20_000 }).toBeGreaterThan(0);
  }

  const toggle = async (window: Page, panel: ReturnType<typeof panelOf>, item: string): Promise<void> => {
    await panel.getByRole('button', { name: 'More browser actions' }).click();
    await window.getByRole('menuitem', { name: item }).click();
  };

  test('человек открывает панель, пока агент кликает: холст белый, клик агента — count 1 и зелёный фон, вкладки и фокус человека прежние', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/mirror`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    await framePainted(panel);
    // Белый фон: каждый канал около 255.
    await expect.poll(async () => near(await pixelOf(panel), [255, 255, 255], 20), { timeout: 20_000 }).toBe(true);
    const go = await refOf(opened, lead, tab, 'button', 'Go');
    const before = await humanState(window);

    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: go });
    expect(clicked.isError, clicked.text).toBe(false);
    expect(await servicePageEval<string>(electronApp, url, "document.getElementById('count').textContent")).toBe('1');
    // Кадр приходит позже клика: ждём, пока зелёный дойдёт до холста.
    await expect.poll(async () => near(await pixelOf(panel), [0, 128, 0]), { timeout: 20_000 }).toBe(true);
    expect(await humanState(window)).toEqual(before);
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('человек печатает кириллицу через панель: клик по полю на холсте и «привет мир» клавиатурой Playwright — ровно этот текст в поле страницы', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/mirror`;
    await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    await framePainted(panel);

    // Поле страницы — (20, 20, 300×30): холст показан один к одному, поэтому позиция клика — координаты страницы.
    await panel.locator('[data-testid="mirror-canvas"]:visible').click({ position: { x: 100, y: 35 } });
    await window.keyboard.type('привет мир');
    await expect.poll(() => valueOf(electronApp, url), { timeout: 20_000 }).toBe('привет мир');
    expect(await echoOf(electronApp, url)).toBe('привет мир');
  });

  test('человек печатает в чате сессии lead, агент second вводит 200 знаков в свою страницу: оба текста целы, фокус человека не менялся', async () => {
    const opened = await openApp();
    const { window, second, electronApp } = opened;
    const url = `${origin}/second`;
    const tab = await openPage(opened, second, { url, own: true });
    const name = await refOf(opened, second, tab, 'textbox', 'Name');
    const field = window.getByTestId('chat-view').getByRole('textbox', { name: 'Message to Claude' });
    await field.click();
    await window.keyboard.type('hi');
    await expect(field).toHaveValue('hi');
    const before = await humanState(window);
    const text = 'second-'.repeat(29).slice(0, 200);
    expect(text).toHaveLength(200);

    // Человек печатает с паузой между знаками, пока идёт вызов агента.
    const agent = agentTool(opened, second, 'browser_action', { tab, action: 'type', ref: name, text });
    await window.keyboard.type(' there', { delay: 40 });
    const typed = await agent;
    expect(typed.isError, typed.text).toBe(false);
    await expect(field).toHaveValue('hi there');
    expect(await valueOf(electronApp, url)).toBe(text);
    expect(await echoOf(electronApp, url)).toBe(text);
    expect(await humanState(window)).toEqual(before);
  });

  test('нажатие человека в зеркале обрывает ввод агента: human_busy, клавиша человека в странице; без вмешательства тот же ввод проходит (D1)', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/busy`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    await framePainted(panel);
    const name = await refOf(opened, lead, tab, 'textbox', 'Name');

    // Без вмешательства ввод агента проходит.
    const plain = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'first' });
    expect(plain.isError, plain.text).toBe(false);
    expect(await valueOf(electronApp, url)).toBe('first');

    // Фокус клавиатуры — в зеркале: человек кликнул по пустому месту холста.
    await panel.locator('[data-testid="mirror-canvas"]:visible').click({ position: BACKGROUND_POINT });
    await expect(panel.getByTestId('mirror-keys')).toBeFocused();
    // Длинный ввод: десять шагов по 200 знаков (больше десяти шагов в одном вызове схема не принимает), каждый — отдельная команда ввода на странице; клавиша человека приходит, как только
    // первые знаки появились в поле, то есть посреди операции.
    const steps = Array.from({ length: 10 }, () => ({ action: 'type', ref: name, text: 'x'.repeat(200) }));
    const agent = agentTool(opened, lead, 'browser_action', { tab, steps });
    await expect.poll(async () => ((await valueOf(electronApp, url)) ?? '').length, { timeout: 20_000 }).toBeGreaterThan('first'.length);
    await window.keyboard.press('Z');
    const busy = await agent;
    expect(busy.isError, busy.text).toBe(true);
    expect(busy.text).toMatch(/^human_busy:/);
    // `HUMAN_INPUT` из `src/main/browser/agent-ops.ts` (в спеках текст из `src` не импортируется).
    expect(busy.text).toContain('The human used the mouse or keyboard on this page while you were acting on it.');
    // Клавиша человека попала в страницу (она — в поле, где стоит фокус).
    await expect.poll(async () => (await valueOf(electronApp, url)) ?? '', { timeout: 10_000 }).toContain('Z');

    // Тишина клавиатуры (`typingIdleMs` = 1 с) прошла: фиксированное ожидание — ни события, ни условия, которые можно опрашивать.
    await window.waitForTimeout(1500);
    const retried = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: '-third' });
    expect(retried.isError, retried.text).toBe(false);
    expect((await valueOf(electronApp, url)) ?? '').toMatch(/-third$/);
  });

  test('«Pause agents» посреди ожидания: операция оборвана, следующая отказана паузой; окно перезагружено — пауза на месте; «Resume agents» снимает её', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const tab = await openPage(opened, lead, { url: `${origin}/pause`, own: true });
    const panel = await showPanel(window, lead);
    await framePainted(panel);

    const waiting = agentTool(opened, lead, 'browser_wait_for', { tab, text: 'Never' });
    await expect(panel.getByTestId('agent-badge')).toBeVisible({ timeout: 15_000 });
    await toggle(window, panel, 'Pause agents');
    const paused = await waiting;
    expect(paused.isError, paused.text).toBe(true);
    expect(paused.text).toMatch(/^access_denied:/);
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
    const refused = await agentTool(opened, lead, 'browser_snapshot', { tab });
    expect(refused.isError, refused.text).toBe(true);
    expect(refused.text).toMatch(/^access_denied:/);
    expect(refused.text).toContain('paused by the human');

    // Пауза хранится в main, а не в окне: после перезагрузки панель по-прежнему на паузе.
    await window.reload();
    await expect(window.getByTestId('chat-view')).toBeVisible({ timeout: 30_000 });
    const again = await showPanel(window, lead);
    await expect(again).toHaveAttribute('data-agents-paused', 'true');
    const stillRefused = await agentTool(opened, lead, 'browser_snapshot', { tab });
    expect(stillRefused.isError, stillRefused.text).toBe(true);
    expect(stillRefused.text).toMatch(/^access_denied:/);

    await toggle(window, again, 'Resume agents');
    await expect(again).not.toHaveAttribute('data-agents-paused', 'true');
    const resumed = await agentTool(opened, lead, 'browser_snapshot', { tab });
    expect(resumed.isError, resumed.text).toBe(false);
  });

  test('перезагрузка окна посреди операции: ожидание текста, который страница покажет через 4 с, отвечает без ошибки, панель снова показывает холст', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/reload`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    await framePainted(panel);

    // Таймер страницы запускается до ожидания: текст появится через 4 с после этого.
    expect(await servicePageEval<boolean>(electronApp, url, "document.getElementById('timer').click(), true")).toBe(true);
    const waiting = agentTool(opened, lead, 'browser_wait_for', { tab, text: 'LATE-TEXT' });
    await expect(panel.getByTestId('agent-badge')).toBeVisible({ timeout: 15_000 });
    // Через 1 с после начала ожидания: фиксированная пауза задана самим сценарием («через 1 с»), условия для опроса у неё нет.
    await window.waitForTimeout(1000);
    await window.reload();
    const answer = await waiting;
    expect(answer.isError, answer.text).toBe(false);
    await expect(window.getByTestId('chat-view')).toBeVisible({ timeout: 30_000 });
    const again = await showPanel(window, lead);
    await framePainted(again);
    expect(await servicePageEval<string>(electronApp, url, "document.getElementById('late').textContent")).toBe('LATE-TEXT');
  });
});
