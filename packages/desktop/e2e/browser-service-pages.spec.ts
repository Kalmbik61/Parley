import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { servicePageEval, visibleWindows } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Ядро страниц сервиса: новое окно, basic-auth, первая клавиша, незнакомая схема (план 2026-12-11-browser-service-pages, задача 1.8c).
 * Каркас — `browser-service-core.spec.ts`: `PARLEY_SERVICE_PAGES=1`, настоящий `parley-mcp` через эндпоинт хоста, инструменты вызывает
 * заглушка `stub-echo-agent.mjs` строкой `STUB_MCP`.
 * - клик агента по ссылке `target=_blank`: заметка `popupOpened`, вторая страница в `browser_tabs`, нового окна нет;
 * - basic-auth без человека: ответ и снимок несут подсказку с хостом стенда; тот же адрес с `user:pass@` открывается, в `browser_tabs` — без пары;
 * - клавиша первым действием на только что открытой странице (и при свёрнутом главном окне) доходит до страницы;
 * - незнакомая схема (`parley-unknown-scheme://`) в подкадре и в переходе главного кадра: приложение живо, страница на месте —
 *   у страницы сервиса и у обычной вкладки человека (остановка запрещённого перехода роняла Electron, Поправка 1, пункт 11).
 *
 * Адреса — только локальный сервер этого теста, дом и проект временные; буфера обмена и ввода уровня ОС нет.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

/** `basicAuthHint` из `src/main/browser/basic-auth.ts` (в спеках текст из `src` не импортируется). */
const basicAuthHint = (url: string): string =>
  `The page asks for HTTP basic auth for ${new URL(url).host}: answer with browser_auth (host, username, password), or ask the human to sign in in the browser panel.`;
/** Заметка `popupOpened(id)` из `src/main/browser/service-ops.ts`: id страницы — в скобках. */
const POPUP_OPENED = /The page opened a new page: (t\d+)\. It loads when you first use it\./;

const USER = 'admin';
const PASSWORD = 's3cret';
const GOOD = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

/** Схема, которую приложение не открывает (`guard.ts` пропускает только http, https и about:blank). */
const UNKNOWN_SCHEME = 'parley-unknown-scheme://x';

type Parley = { parley: { call: (method: string, params: unknown) => Promise<unknown>; notify: (method: string, params: unknown) => void } };

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return (await window.evaluate(({ method: name, params: body }) => (globalThis as unknown as Parley).parley.call(name, body), { method, params })) as T;
}

async function menu(app: ElectronApplication, id: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, action) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send('menu:action', action);
  }, id);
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

/** Страницы сервера по пути; всё остальное — 404. Адреса различаются путём, а не строкой запроса. */
const PAGES: Record<string, string> = {
  '/popup': `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Popup opener</title>
<h1>Popup opener</h1>
<a href="/next" target="_blank">Next</a>`,
  '/next': '<!doctype html><title>Next page</title><h1>Next page</h1>',
  '/keys': `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Keys page</title>
<h1>Keys page</h1>
<div id="keys"></div>
<script>
document.addEventListener('keydown', (e) => { document.getElementById('keys').textContent += e.key; });
</script>`,
  '/frame': `<!doctype html><title>Frame page</title>
<h1>Frame page</h1>
<iframe src="${UNKNOWN_SCHEME}" width="100" height="40"></iframe>`,
  '/jump': `<!doctype html><title>Jump page</title>
<h1>Jump page</h1>
<script>location.href = '${UNKNOWN_SCHEME}';</script>`,
};

test.describe('ядро страниц сервиса: новое окно, basic-auth, первая клавиша, незнакомая схема (задача 1.8c)', () => {
  test.setTimeout(180_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-service-pages');
    project = await makeTempProject('browser-service-pages');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname;
      if (pathname === '/secret') {
        // Образец — `browser-basic-auth.spec.ts`: 401 с запросом пары, пока нет верной.
        if (req.headers.authorization === GOOD) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Stand</title><h1>Protected</h1>');
          return;
        }
        res
          .writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': 'Basic realm="Stand"' })
          .end('<!doctype html><title>Denied</title><h1>Denied</h1>');
        return;
      }
      const page = PAGES[pathname];
      if (page === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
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

  /** Окно и работа с двумя сессиями `lead` и `second` в одной комнате; человек выбирает только `lead`. */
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

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-browser-service-pages', goal: '' });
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

  /** Приложение живо: main отвечает на запрос (после падения Electron `evaluate` бросил бы). */
  const alive = (electronApp: ElectronApplication): Promise<number> => electronApp.evaluate(() => process.pid);

  test('клик агента по ссылке target=_blank: заметка popupOpened, вторая страница /next в browser_tabs, нового окна нет, снимок новой страницы читается', async () => {
    const opened = await openApp();
    const { second, electronApp } = opened;
    const url = `${origin}/popup`;
    const tab = await openPage(opened, second, { url, own: true });
    const link = await refOf(opened, second, tab, 'link', 'Next');
    expect(await visibleWindows(electronApp)).toBe(1);

    const clicked = await agentTool(opened, second, 'browser_action', { tab, action: 'click', ref: link });
    expect(clicked.isError, clicked.text).toBe(false);
    const popupTab = POPUP_OPENED.exec(clicked.text)?.[1];
    expect(popupTab, clicked.text).toBeDefined();
    expect(popupTab).not.toBe(tab);

    const tabs = await agentTool(opened, second, 'browser_tabs');
    expect(tabs.isError, tabs.text).toBe(false);
    expect(tabs.text).toContain(`${tab}  your chat  ${url}`);
    expect(tabs.text).toContain(`${popupTab}  your chat  ${origin}/next`);
    // Нового окна нет: единственное видимое окно — главное.
    expect(await visibleWindows(electronApp)).toBe(1);

    // Страница без гостя: первая операция поднимает её, ответ без ошибки показывает `/next`.
    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab: popupTab });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(snapshot.text).toContain('Next page');
    expect(await servicePageEval<string>(electronApp, `${origin}/next`, 'document.title')).toBe('Next page');
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('basic-auth без человека: открытие и снимок несут подсказку; тот же адрес с user:pass@ открывается, в browser_tabs адрес без пары', async () => {
    const opened = await openApp();
    const { second, electronApp } = opened;
    // `localhost`, а не `127.0.0.1`: так же, как в `browser-basic-auth.spec.ts`, чтобы пара не попала из чужой вкладки.
    const bare = `http://localhost:${new URL(origin).port}/secret`;
    const withPair = `http://${USER}:${PASSWORD}@localhost:${new URL(origin).port}/secret`;

    // Панель браузера человека закрыта: вкладок окна нет, ждать запрос пары некому.
    const started = Date.now();
    const first = await agentTool(opened, second, 'browser_open', { url: bare, own: true });
    expect(first.isError, first.text).toBe(false);
    expect(first.text).toContain(basicAuthHint(bare));
    expect(first.text).not.toContain(PASSWORD);
    expect(Date.now() - started).toBeLessThan(30_000);
    const tab = /Opened (t\d+):/.exec(first.text)?.[1];
    expect(tab, first.text).toBeDefined();

    // Продукт отвечает на снимок такой страницы ошибкой `tab_not_loaded`: подсказка в тексте есть, а после неё идёт фраза
    // «панель не открыта в окне, или страница упала» (у вкладки окна в `browser-basic-auth.spec.ts` ответ без ошибки).
    // План требует только подсказку в ответе, поэтому `isError` не проверяется.
    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(snapshot.text).toContain(basicAuthHint(bare));

    const resumed = await agentTool(opened, second, 'browser_open', { url: withPair, own: true });
    expect(resumed.isError, resumed.text).toBe(false);
    expect(resumed.text).not.toContain(PASSWORD);
    await expect.poll(() => servicePageEval<string>(electronApp, bare, 'document.title'), { timeout: 20_000 }).toBe('Stand');

    const tabs = await agentTool(opened, second, 'browser_tabs');
    expect(tabs.isError, tabs.text).toBe(false);
    expect(tabs.text).toContain(bare);
    expect(tabs.text).not.toContain(PASSWORD);
    expect(tabs.text).not.toContain(`${USER}:`);
  });

  for (const minimized of [false, true]) {
    test(`клавиша первым действием на только что открытой странице${minimized ? ' при свёрнутом главном окне' : ''}: ответ без ошибки, keydown дошёл до страницы`, async () => {
      const opened = await openApp();
      const { second, electronApp } = opened;
      if (minimized) {
        await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.minimize());
        await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized() ?? false), { timeout: 10_000 }).toBe(true);
      }
      const url = `${origin}/keys`;
      const tab = await openPage(opened, second, { url, own: true });
      // Ни клика, ни ссылки: первая операция ввода на странице — клавиша.
      const pressed = await agentTool(opened, second, 'browser_action', { tab, action: 'press', key: 'a' });
      expect(pressed.isError, pressed.text).toBe(false);
      expect(await servicePageEval<string>(electronApp, url, "document.getElementById('keys').textContent")).toBe('a');
    });
  }

  test('незнакомая схема в странице сервиса: подкадр и переход главного кадра — приложение живо, ответ агенту получен, страница с подкадром читается', async () => {
    const opened = await openApp();
    const { second, electronApp } = opened;

    const frameUrl = `${origin}/frame`;
    const frame = await agentTool(opened, second, 'browser_open', { url: frameUrl, own: true });
    expect(await alive(electronApp)).toBeGreaterThan(0);
    // Ответ продукта (замер): без ошибки, «and it loaded.» и заголовок страницы; запрещённый подкадр страницу не ломает.
    expect(frame.isError, frame.text).toBe(false);
    expect(frame.text).toContain('and it loaded.');
    expect(frame.text).toContain('Title: Frame page');
    const frameTab = /Opened (t\d+):/.exec(frame.text)?.[1];
    expect(frameTab, frame.text).toBeDefined();
    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab: frameTab });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(snapshot.text).toContain('Frame page');
    expect(await servicePageEval<string>(electronApp, frameUrl, 'document.title')).toBe('Frame page');

    const jumpUrl = `${origin}/jump`;
    const jump = await agentTool(opened, second, 'browser_open', { url: jumpUrl, own: true });
    expect(await alive(electronApp)).toBeGreaterThan(0);
    // Ответ продукта (замер): без ошибки, «and it loaded.» и заголовок страницы; переход на чужую схему отклонён, адрес прежний.
    expect(jump.isError, jump.text).toBe(false);
    expect(jump.text).toContain('and it loaded.');
    expect(jump.text).toContain('Title: Jump page');
    expect(jump.text).toContain(`Page: ${jumpUrl}`);
    expect(await servicePageEval<string>(electronApp, jumpUrl, 'document.title')).toBe('Jump page');
    expect(await visibleWindows(electronApp)).toBe(1);
  });

  test('незнакомая схема во вкладке человека: подкадр и переход главного кадра — приложение живо, вкладка показывает страницу', async () => {
    const { electronApp, window } = await openApp();
    const guestUrls = (): Promise<string[]> =>
      electronApp.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((c) => c.getType() === 'webview')
          .map((c) => c.getURL()),
      );
    const address = window.getByRole('textbox', { name: 'Address' });
    const tabsRow = window.locator('[role="tab"][data-tab-id^="browser:"]');

    for (const [pathName, title] of [
      ['/frame', 'Frame page'],
      ['/jump', 'Jump page'],
    ] as const) {
      await menu(electronApp, 'browser.newTab');
      await expect(address).toBeFocused();
      await address.fill(`${origin}${pathName}`);
      await address.press('Enter');
      await expect.poll(guestUrls, { timeout: 20_000 }).toContain(`${origin}${pathName}`);
      await expect(tabsRow.filter({ hasText: title })).toHaveCount(1, { timeout: 20_000 });
      expect(await alive(electronApp)).toBeGreaterThan(0);
    }
    // Оба гостя на месте: вкладки не закрылись и не ушли на чужую схему.
    expect((await guestUrls()).sort()).toEqual([`${origin}/frame`, `${origin}/jump`]);
  });
});
