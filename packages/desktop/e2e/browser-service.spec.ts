import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { servicePageCount, servicePageEval, visibleWindows } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Агент работает со страницами сервиса, пока человек ничего не делает (план 2026-12-11-browser-service-pages, задача 1.8a):
 * `PARLEY_SERVICE_PAGES=1`, страницы принадлежат main и живут в никогда не показываемом окне, а не в `<webview>` окна. Каркас —
 * `browser-agent-control.spec.ts`: настоящий `parley-mcp` через настоящий эндпоинт хоста, инструменты вызывает заглушка
 * `stub-echo-agent.mjs` строкой `STUB_MCP` (и `STUB_MCP_LATER` — цепочкой с паузой).
 * - сессия, которую человек не выбирал: открыть страницу, снимок, клик, ввод, снимок экрана, закрыть — и ничего в окне
 *   человека не изменилось (вкладки, фокус клавиатуры, фокус окна), второго видимого окна нет;
 * - главное окно свёрнуто: та же цепочка, окно остаётся свёрнутым, видимых окон нет;
 * - главное окно закрыто: цепочка идёт по координатам (без ссылок снимка) и доходит до конца, приложение живо.
 *
 * Чего спек не проверяет: кадры страницы в панели окна и ввод человека в зеркало страницы — задачи этапа 2 (2.8). Адреса —
 * только локальный сервер этого теста.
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
 * Страница теста. Кнопка и поле стоят абсолютно: их центры известны по разметке, и агент без снимка бьёт по ним
 * координатами — кнопка (20..140, 60..100), центр (80, 80); поле (20..260, 120..150), центр (140, 135).
 */
const PAGE_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Service page</title>
<style>
body { margin: 0; }
h1 { position: absolute; left: 20px; top: 8px; margin: 0; font-size: 20px; }
#go { position: absolute; left: 20px; top: 60px; width: 120px; height: 40px; }
#name { position: absolute; left: 20px; top: 120px; width: 240px; height: 30px; box-sizing: border-box; }
#count { position: absolute; left: 20px; top: 170px; }
#echo { position: absolute; left: 20px; top: 200px; }
</style>
<h1>Service page</h1>
<button id="go">Go</button>
<input id="name" aria-label="Name" autocomplete="off">
<div id="count">0</div><div id="echo"></div>
<script>
document.getElementById('go').addEventListener('click', () => {
  const out = document.getElementById('count');
  out.textContent = String(Number(out.textContent) + 1);
});
document.getElementById('name').addEventListener('input', (e) => { document.getElementById('echo').textContent = e.target.value; });
</script>`;

/** Центры кнопки и поля страницы в CSS-пикселях (см. `PAGE_HTML`). */
const BUTTON_AT = { x: 80, y: 80 };
const FIELD_AT = { x: 140, y: 135 };
const TYPED = 'hello';

test.describe('агент работает со страницами сервиса без человека (задача 1.8a)', () => {
  test.setTimeout(150_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-service');
    project = await makeTempProject('browser-service');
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

  /**
   * Окно и работа с двумя сессиями `lead` и `second` в одной комнате. Человек выбирает только `lead`: `second` не выбирается ни
   * разу, его терминал получает строки так же, как в сценарии «две сессии вводят одновременно» `browser-agent-control.spec.ts`
   * (`pty.input` по ссылке сессии). Комната нужна, чтобы снимок работ хоста уже знал обе сессии (`owners` операции).
   */
  async function openApp() {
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
    await expect(window.getByTestId('landing')).toBeVisible();
    // Будильник печатал бы в терминал заглушки указатели на письма, склеиваясь со строками вызовов.
    await call(window, 'wake.pause', {});

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-browser-service', goal: '' });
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
    // Как в browser-agent-control.spec.ts: `owners` операции берутся из снимка работ хоста, а он отстаёт от `rooms.create`.
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${roomId}"]`).first()).toBeVisible();
    await expect(window.getByTestId('chat-view')).toBeVisible();
    return { electronApp, window, lead, second, workId, roomId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Строка в терминал агента `session` (его не выбирали в окне): ввод идёт по ссылке сессии, как у человека. */
  async function typeToAgent({ window, workId }: Opened, session: string, line: string): Promise<void> {
    await window.evaluate(
      ([ref, data]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data }),
      [{ projectPath: project, workId, sessionId: session }, `${line}\r`] as const,
    );
  }

  /** Инструмент агента `session`: строка `STUB_MCP` в его терминал, результат — из журнала заглушки. */
  async function agentTool(opened: Opened, session: string, tool: string, args: Record<string, unknown> = {}): Promise<McpResult> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    await typeToAgent(opened, session, `STUB_MCP ${tool} ${JSON.stringify(args)}`);
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 40_000 }).toBeGreaterThan(before);
    const entry = (await readLines<McpResult>(mcpLog))[before] as McpResult;
    expect(entry.session).toBe(session);
    expect(entry.tool).toBe(tool);
    return entry;
  }

  /** `browser_open` и id открытой страницы из ответа (инструмент ждёт загрузку). */
  async function openPage(opened: Opened, session: string, args: Record<string, unknown>): Promise<string> {
    const result = await agentTool(opened, session, 'browser_open', args);
    expect(result.isError, result.text).toBe(false);
    const id = /Opened (t\d+):/.exec(result.text)?.[1];
    expect(id, result.text).toBeDefined();
    return id as string;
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

  const countOf = (opened: Opened, url: string): Promise<string | null> => servicePageEval<string>(opened.electronApp, url, "document.getElementById('count').textContent");
  const echoOf = (opened: Opened, url: string): Promise<string | null> => servicePageEval<string>(opened.electronApp, url, "document.getElementById('echo').textContent");

  /**
   * Цепочка агента `second` по ссылкам снимка: открыть, снимок, клик, ввод, снимок экрана, закрыть. Каждый ответ без `isError`,
   * действия видны на странице (`count`, `echo`), после закрытия страницы сервиса по этому адресу нет.
   */
  async function agentWorks(opened: Opened, url: string): Promise<void> {
    const { second, electronApp } = opened;
    const tab = await openPage(opened, second, { url, own: true });
    expect(await servicePageCount(electronApp)).toBeGreaterThanOrEqual(1);

    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab, interactiveOnly: true });
    expect(snapshot.isError, snapshot.text).toBe(false);
    const go = /\[ref=(e\d+)\] button "Go"/.exec(snapshot.text)?.[1];
    const name = /\[ref=(e\d+)\] textbox "Name"/.exec(snapshot.text)?.[1];
    expect(go, snapshot.text).toBeDefined();
    expect(name, snapshot.text).toBeDefined();

    const clicked = await agentTool(opened, second, 'browser_action', { tab, action: 'click', ref: go });
    expect(clicked.isError, clicked.text).toBe(false);
    expect(await countOf(opened, url)).toBe('1');

    const typed = await agentTool(opened, second, 'browser_action', { tab, action: 'type', ref: name, text: TYPED });
    expect(typed.isError, typed.text).toBe(false);
    expect(await echoOf(opened, url)).toBe(TYPED);

    const shot = await agentTool(opened, second, 'browser_screenshot', { tab });
    expect(shot.isError, shot.text).toBe(false);
    expect(shot.text).toContain(`Screenshot of ${tab}`);

    const closed = await agentTool(opened, second, 'browser_close', { tab });
    expect(closed.isError, closed.text).toBe(false);
    expect(closed.text).toContain(`Closed ${tab}.`);
    await expect.poll(() => servicePageEval<string>(electronApp, url, 'document.title'), { timeout: 20_000 }).toBeNull();
  }

  test('сессия, которую человек не выбирал: открыть, снимок, клик, ввод, снимок экрана, закрыть; окно человека не тронуто, видимое окно одно', async () => {
    const opened = await openApp();
    const { window, electronApp } = opened;
    const before = await humanState(window);
    expect(await visibleWindows(electronApp)).toBe(1);

    await agentWorks(opened, `${origin}/page`);

    expect(await humanState(window)).toEqual(before);
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('главное окно свёрнуто: та же цепочка, окно остаётся свёрнутым, видимых окон нет', async () => {
    const opened = await openApp();
    const { window, electronApp } = opened;
    const isMinimized = (): Promise<boolean> => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized() ?? false);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.minimize());
    await expect.poll(isMinimized, { timeout: 10_000 }).toBe(true);
    // Анимация сворачивания и смена фокуса окна кончаются не сразу: состояние человека снимается после неё.
    await window.waitForTimeout(800);
    const before = await humanState(window);
    expect(await visibleWindows(electronApp)).toBe(0);

    await agentWorks(opened, `${origin}/page`);

    expect(await isMinimized()).toBe(true);
    expect(await visibleWindows(electronApp)).toBe(0);
    expect(await humanState(window)).toEqual(before);
  });

  test('главное окно закрыто: цепочка по координатам доходит до конца, окон нет, приложение живо', async () => {
    const opened = await openApp();
    const { window, second, electronApp } = opened;
    const url = `${origin}/page`;
    const chain: Array<[string, Record<string, unknown>]> = [
      ['browser_open', { url, own: true }],
      ['browser_snapshot', { tab: '$TAB', interactiveOnly: true }],
      ['browser_action', { tab: '$TAB', action: 'click', ...BUTTON_AT }],
      // Ввод без ссылки снимка: клик по полю (оно получает фокус), затем текст в сфокусированное поле — одним вызовом.
      ['browser_action', { tab: '$TAB', steps: [{ action: 'click', ...FIELD_AT }, { action: 'type', text: TYPED }] }],
      ['browser_screenshot', { tab: '$TAB' }],
    ];
    const logBefore = (await readLines<McpResult>(mcpLog)).length;
    await typeToAgent(opened, second, `STUB_MCP_LATER 3000 ${JSON.stringify(chain)}`);
    // Строка должна дойти до терминала агента раньше, чем окно закроется: цепочка начнётся через три секунды сама.
    await window.waitForTimeout(300);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());

    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(logBefore + chain.length);
    const entries = (await readLines<McpResult>(mcpLog)).slice(logBefore);
    expect(entries.map((entry) => entry.tool)).toEqual(chain.map(([tool]) => tool));
    for (const entry of entries) {
      expect(entry.session).toBe(second);
      expect(entry.isError, entry.text).toBe(false);
    }
    expect(entries[4]?.text).toContain('Screenshot of ');

    // Окно закрыто (вопроса при закрытии быть не должно), страница сервиса жива и показывает следы действий агента.
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    expect(await countOf(opened, url)).toBe('1');
    expect(await echoOf(opened, url)).toBe(TYPED);
    expect(await electronApp.evaluate(() => process.pid)).toBeGreaterThan(0);
  });
});
