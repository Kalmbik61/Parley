import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { crashServicePage, servicePageCount, servicePageEval, visibleWindows } from './service-pages.js';
import { quitApp, stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Ядро страниц сервиса: перезапуск, две сессии, падение страницы, предел (план 2026-12-11-browser-service-pages, задача 1.8b).
 * Каркас — `browser-service.spec.ts`: `PARLEY_SERVICE_PAGES=1`, настоящий `parley-mcp` через эндпоинт хоста, инструменты вызывает
 * заглушка `stub-echo-agent.mjs` строкой `STUB_MCP`.
 * - перезапуск приложения с тем же домом: страниц нет, запись страницы есть, первая операция оживляет её с заметкой «загружена заново»;
 * - две сессии вводят одновременно (по 200 знаков): текст каждой — в своей странице, окно человека не тронуто;
 * - падение процесса страницы: операция отвечает `pageCrashed`, `browser_navigate { reload: true }` оживляет страницу;
 * - предел живых страниц: 12 на сервис, не больше 5 в одной панели; тринадцатая — `PAGES_BUSY`, после `browser_close` проходит.
 *
 * Адреса — только локальный сервер этого теста, дом и проект временные; буфера обмена и ввода уровня ОС нет.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

/** `PAGE_RELOADED_NOTE` из `src/main/browser/agent-ops.ts` (в спеках тип и текст из `src` не импортируются). */
const PAGE_RELOADED_NOTE = 'The page was loaded again: its earlier state (form input, scroll position, element refs) is gone.';
/** Начало `PAGES_BUSY` из `src/main/browser/service-pages.ts`. */
const PAGES_BUSY = 'All browser pages Parley can keep loaded are in use.';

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

/** Страница с полем и отражением ввода; сервер отдаёт её по любому пути, адрес различается строкой запроса. */
const PAGE_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Service page</title>
<h1>Service page</h1>
<input id="name" aria-label="Name" autocomplete="off">
<div id="echo"></div>
<script>
document.getElementById('name').addEventListener('input', (e) => { document.getElementById('echo').textContent = e.target.value; });
</script>`;

test.describe('ядро страниц сервиса: перезапуск, две сессии, падение, предел (задача 1.8b)', () => {
  test.setTimeout(240_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-service-core');
    project = await makeTempProject('browser-service-core');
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

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-browser-service-core', goal: '' });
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

  test('перезапуск приложения: страниц нет, запись есть, первая операция оживляет страницу с заметкой «загружена заново», вторая — без неё', async () => {
    let opened = await openApp();
    const { second } = opened;
    const url = `${origin}/restart?a`;
    const tab = await openPage(opened, second, { url, own: true });
    const name = await refOf(opened, second, tab, 'textbox', 'Name');
    const typed = await agentTool(opened, second, 'browser_action', { tab, action: 'type', ref: name, text: 'before restart' });
    expect(typed.isError, typed.text).toBe(false);
    expect(await echoOf(opened.electronApp, url)).toBe('before restart');
    // Список страниц пишется на диск не сразу (очередь записи): штатный выход — только после того, как запись есть в файле.
    const pagesFile = path.join(home, 'desktop', 'browser-pages.json');
    await expect.poll(async () => (await readFile(pagesFile, 'utf8').catch(() => '')).includes(`${origin}/restart`), { timeout: 15_000 }).toBe(true);

    await quitApp(opened.electronApp);
    app = null;
    // Хост и заглушки агентов остались жить; окно поднимается с тем же домом и тем же переключателем.
    const again = await launch();
    await expect(again.window.getByTestId('app-shell')).toBeVisible();
    await call(again.window, 'wake.pause', {});
    opened = { ...opened, ...again };
    await expect(again.window.locator(`[data-work-key="${opened.workKey}"] [data-session-id="${second}"]`)).toBeVisible();

    // Страницы сами не поднимаются.
    expect(await servicePageCount(again.electronApp)).toBe(0);

    const tabs = await agentTool(opened, second, 'browser_tabs');
    expect(tabs.isError, tabs.text).toBe(false);
    expect(tabs.text).toContain(`${tab}  your chat  ${url}`);

    const first = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(first.isError, first.text).toBe(false);
    expect(first.text).toContain(PAGE_RELOADED_NOTE);
    // Страница загружена заново: поле пустое.
    expect(await valueOf(again.electronApp, url)).toBe('');
    expect(await echoOf(again.electronApp, url)).toBe('');

    const next = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(next.isError, next.text).toBe(false);
    expect(next.text).not.toContain(PAGE_RELOADED_NOTE);
  });

  test('две сессии вводят одновременно по 200 знаков, каждая в свою страницу: текст каждой — в своём поле, окно человека не тронуто, видимое окно одно', async () => {
    const opened = await openApp();
    const { window, lead, second, workId, electronApp } = opened;
    const leadUrl = `${origin}/two?lead`;
    const secondUrl = `${origin}/two?second`;
    const leadTab = await openPage(opened, lead, { url: leadUrl, own: true });
    const secondTab = await openPage(opened, second, { url: secondUrl, own: true });
    const leadName = await refOf(opened, lead, leadTab, 'textbox', 'Name');
    const secondName = await refOf(opened, second, secondTab, 'textbox', 'Name');
    const leadText = 'lead-'.repeat(40);
    const secondText = 'second-'.repeat(29).slice(0, 200);
    expect(leadText).toHaveLength(200);
    expect(secondText).toHaveLength(200);

    const before = await humanState(window);
    expect(await visibleWindows(electronApp)).toBe(1);
    const logBefore = (await readLines<McpResult>(mcpLog)).length;
    const line = (tab: string, ref: string, text: string): string => `STUB_MCP browser_action ${JSON.stringify({ tab, action: 'type', ref, text })}\r`;
    // Обе строки уходят в два терминала одним вызовом окна, поэтому операции ввода идут в main одновременно.
    await window.evaluate(
      (inputs) => {
        for (const input of inputs) (globalThis as unknown as Parley).parley.notify('pty.input', input);
      },
      [
        { ref: { projectPath: project, workId, sessionId: lead }, data: line(leadTab, leadName, leadText) },
        { ref: { projectPath: project, workId, sessionId: second }, data: line(secondTab, secondName, secondText) },
      ],
    );
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(logBefore + 2);
    const entries = (await readLines<McpResult>(mcpLog)).slice(logBefore);
    for (const session of [lead, second]) {
      const entry = entries.find((item) => item.session === session);
      expect(entry?.tool).toBe('browser_action');
      expect(entry?.isError, entry?.text).toBe(false);
    }
    expect(await echoOf(electronApp, leadUrl)).toBe(leadText);
    expect(await valueOf(electronApp, leadUrl)).toBe(leadText);
    expect(await echoOf(electronApp, secondUrl)).toBe(secondText);
    expect(await valueOf(electronApp, secondUrl)).toBe(secondText);
    expect(await humanState(window)).toEqual(before);
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('падение страницы: снимок отвечает pageCrashed, browser_navigate с reload оживляет страницу, приложение живо', async () => {
    const opened = await openApp();
    const { second, electronApp } = opened;
    const url = `${origin}/crash?a`;
    const tab = await openPage(opened, second, { url, own: true });
    expect(await servicePageEval<string>(electronApp, url, 'document.title')).toBe('Service page');

    expect(await crashServicePage(electronApp, url)).toBe(true);
    const crashed = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(crashed.isError, crashed.text).toBe(true);
    // `pageCrashed(id)` из `src/main/browser/service-pages.ts`.
    expect(crashed.text).toContain(`Page ${tab} crashed: load it again with browser_navigate (reload: true, or a url), or close it with browser_close.`);

    const reloaded = await agentTool(opened, second, 'browser_navigate', { tab, reload: true });
    expect(reloaded.isError, reloaded.text).toBe(false);
    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(await servicePageEval<string>(electronApp, url, 'document.title')).toBe('Service page');

    expect(await electronApp.evaluate(() => process.pid)).toBeGreaterThan(0);
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('предел живых страниц: 12 на сервис, 5 в панели; тринадцатая — PAGES_BUSY, после browser_close та же просьба проходит', async () => {
    const opened = await openApp();
    const { lead, second, roomId, electronApp } = opened;
    const leadTabs: string[] = [];
    // Страницы идут по одной: каждая — свой адрес (строка запроса) и свой вызов инструмента.
    for (let index = 0; index < 5; index += 1) leadTabs.push(await openPage(opened, lead, { url: `${origin}/limit?lead-${index}`, own: true }));
    for (let index = 0; index < 5; index += 1) await openPage(opened, second, { url: `${origin}/limit?second-${index}`, own: true });
    for (let index = 0; index < 2; index += 1) await openPage(opened, lead, { url: `${origin}/limit?room-${index}`, room: roomId });
    expect(await servicePageCount(electronApp)).toBe(12);

    const tabsBefore = await agentTool(opened, lead, 'browser_tabs');
    expect(tabsBefore.isError, tabsBefore.text).toBe(false);
    const thirteen = { url: `${origin}/limit?room-13`, room: roomId };
    const refused = await agentTool(opened, lead, 'browser_open', thirteen);
    expect(refused.isError, refused.text).toBe(true);
    expect(refused.text).toContain(PAGES_BUSY);
    expect(await servicePageCount(electronApp)).toBe(12);
    const tabsAfter = await agentTool(opened, lead, 'browser_tabs');
    expect(tabsAfter.text).toBe(tabsBefore.text);
    expect(tabsAfter.text).not.toContain('room-13');

    const closed = await agentTool(opened, lead, 'browser_close', { tab: leadTabs[0] });
    expect(closed.isError, closed.text).toBe(false);
    await expect.poll(() => servicePageCount(electronApp), { timeout: 20_000 }).toBe(11);
    const accepted = await agentTool(opened, lead, 'browser_open', thirteen);
    expect(accepted.isError, accepted.text).toBe(false);
    expect(await servicePageCount(electronApp)).toBe(12);
  });
});
