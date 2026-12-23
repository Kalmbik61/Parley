import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { closeServiceDevTools, servicePageEval, servicePageState, servicePageWorldEval, visibleWindows } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Инструменты панели браузера и запрос пароля на страницах сервиса (план 2026-12-11-browser-service-pages, задача 2.8b).
 * Каркас — `browser-service-panel.spec.ts`: `PARLEY_SERVICE_PAGES=1`, настоящий `parley-mcp` через эндпоинт хоста, инструменты
 * вызывает заглушка `stub-echo-agent.mjs` строкой `STUB_MCP`. Страница живёт в main, панель показывает её кадры на
 * `<canvas>` (`mirror-canvas`) один к одному: позиция клика по холсту — координаты страницы. Ввод человека — только мышь и
 * клавиатура Playwright на окне.
 * - Select: клик по заголовку на холсте — элемент уходит в чат сессии (тост, чип, файлы `drops/context`), до страницы клик не доходит;
 * - Annotate: метка на кнопке; пока режим включён, действие агента отвечает `human_busy`;
 * - ⌘F, ⌘+ и ⌘0: счётчик совпадений, уровень масштаба, клик человека после масштаба попадает в ту же кнопку;
 * - меню размера: Mobile M даёт странице `innerWidth` 375 и подпись размера;
 * - «Open full DevTools»: окно DevTools открыто у страницы сервиса (и закрыто тестом);
 * - basic-auth страницы, открытой агентом без панели: запрос над страницей, верная пара — страница загружена.
 *
 * Новая панель хозяина, чей чат на экране, открывается сама — по первой странице агента (`withServicePanels`, задача 2.3a), как и
 * на прежнем пути. Поэтому «при закрытой панели» — это страница сессии `second`, чей чат человек ещё не открывал.
 *
 * Адреса — только локальный сервер этого теста, дом и проект временные; буфера обмена и ввода уровня ОС нет.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

/** Изолированный мир скриптов выбора и меток — `PICK_WORLD_ID` в `main/browser/design-mode.ts`. */
const PICK_WORLD_ID = 1001;
/** `basicAuthHint` и `BACKGROUND_NOTE` из `src/main/browser` (в спеках тексты из `src` не импортируются). */
const basicAuthHint = (url: string): string =>
  `The page asks for HTTP basic auth for ${new URL(url).host}: answer with browser_auth (host, username, password), or ask the human to sign in in the browser panel.`;
const BACKGROUND_NOTE = 'Opened in the background: the human sees this page only after opening the browser panel.';

const USER = 'admin';
const PASSWORD = 's3cret';
const GOOD = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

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
 * Кнопка `go` (20, 120, 120×40) увеличивает `count`; заголовок `title` (20, 240, 300×40) со сплошным синим фоном ставит
 * `body.dataset.titled` по клику; слово `needle` встречается ровно три раза. Точка (250, 200) — пустой фон.
 */
const PAGE_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tools page</title>
<style>
html, body { margin: 0; height: 100%; background: rgb(255, 255, 255); }
body > * { position: absolute; margin: 0; font: 16px sans-serif; }
#go { left: 20px; top: 120px; width: 120px; height: 40px; }
#count { left: 160px; top: 130px; }
#title { left: 20px; top: 240px; width: 300px; height: 40px; background: rgb(20, 71, 230); color: rgb(255, 255, 255); }
.hay { left: 20px; }
</style>
<button id="go">Go</button>
<div id="count">0</div>
<h1 id="title">Tool heading</h1>
<p class="hay" style="top:300px">needle one</p>
<p class="hay" style="top:330px">needle two</p>
<p class="hay" style="top:360px">needle three</p>
<script>
document.getElementById('go').addEventListener('click', () => {
  const out = document.getElementById('count');
  out.textContent = String(Number(out.textContent) + 1);
});
document.getElementById('title').addEventListener('click', () => { document.body.dataset.titled = '1'; });
</script>`;

const BACKGROUND_POINT = { x: 250, y: 200 };

test.describe('панель браузера на страницах сервиса: инструменты и запрос пароля (задача 2.8b)', () => {
  test.setTimeout(240_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-service-tools');
    project = await makeTempProject('browser-service-tools');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(404).end();
        return;
      }
      // `/auth` закрыт basic-auth, пока не придёт верная пара; остальные пути — страница инструментов.
      if (req.url === '/auth') {
        if (req.headers.authorization === GOOD) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Stand</title><h1>Protected</h1>');
          return;
        }
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': 'Basic realm="Stand"' }).end('<!doctype html><title>Denied</title><h1>Denied</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  test.afterEach(async () => {
    // Окно DevTools не должно остаться на экране, даже если сценарий упал посередине; мёртвое приложение — не повод падать.
    if (app !== null) await closeServiceDevTools(app).catch(() => {});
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
    const electronApp = await electron.launch({
      args: [mainEntry, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
      env,
    });
    app = electronApp;
    electronApp.on('window', (page) => page.on('dialog', (dialog) => void dialog.dismiss().catch(() => {})));
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    // Будильник печатал бы в терминал заглушки указатели на письма, склеиваясь со строками вызовов.
    await call(window, 'wake.pause', {});

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-browser-service-tools', goal: '' });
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
    return { electronApp, window, lead, second, workId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Инструмент агента `session`: строка `STUB_MCP` в его терминал, результат — из журнала заглушки. */
  async function agentTool({ window, workId }: Pick<Opened, 'window' | 'workId'>, session: string, tool: string, args: Record<string, unknown> = {}): Promise<McpResult> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    await window.evaluate(
      ([ref, data]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data }),
      [{ projectPath: project, workId, sessionId: session }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
    );
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 40_000 }).toBeGreaterThan(before);
    const entry = (await readLines<McpResult>(mcpLog))[before] as McpResult;
    expect(entry.session).toBe(session);
    expect(entry.tool).toBe(tool);
    return entry;
  }

  /** `browser_open` и ответ инструмента с id открытой страницы. */
  async function openPage(opened: Pick<Opened, 'window' | 'workId'>, session: string, url: string): Promise<{ tab: string; text: string }> {
    const result = await agentTool(opened, session, 'browser_open', { url, own: true });
    expect(result.isError, result.text).toBe(false);
    const tab = /Opened (t\d+):/.exec(result.text)?.[1];
    expect(tab, result.text).toBeDefined();
    return { tab: tab as string, text: result.text };
  }

  /** Ссылка `eN` элемента из снимка страницы. */
  async function refOf(opened: Pick<Opened, 'window' | 'workId'>, session: string, tab: string, role: string, name: string): Promise<string> {
    const snapshot = await agentTool(opened, session, 'browser_snapshot', { tab, interactiveOnly: true });
    expect(snapshot.isError, snapshot.text).toBe(false);
    const ref = new RegExp(`\\[ref=(e\\d+)\\] ${role} "${name}"`).exec(snapshot.text)?.[1];
    expect(ref, snapshot.text).toBeDefined();
    return ref as string;
  }

  /** Панель чата открыта человеком и показывает холст страницы сервиса (на этом пути поля `browser-field` со своей `<webview>` нет). */
  async function showPanel(window: Page, session: string): Promise<Locator> {
    const panel = window.locator(`[data-testid="browser-panel"][data-panel-owner="session:${session}"]`);
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-testid="mirror-canvas"]:visible')).toHaveCount(1, { timeout: 20_000 });
    return panel;
  }

  const canvasOf = (panel: Locator): Locator => panel.locator('[data-testid="mirror-canvas"]:visible');

  /** Открытая агентом страница инструментов в панели человека; кнопки строки панели включены — гость есть. */
  async function openInPanel(url: string) {
    const opened = await openApp();
    const { tab } = await openPage(opened, opened.lead, url);
    const panel = await showPanel(opened.window, opened.lead);
    await expect(panel.getByRole('button', { name: 'Select' })).toBeEnabled({ timeout: 20_000 });
    return { ...opened, tab, panel };
  }

  const read = <T>(electronApp: ElectronApplication, url: string, code: string): Promise<T | null> => servicePageEval<T>(electronApp, url, code);
  const countOf = (electronApp: ElectronApplication, url: string): Promise<string | null> => read<string>(electronApp, url, "document.getElementById('count').textContent");

  /** Середина элемента `selector` страницы в её CSS-пикселях — они же пиксели холста (Fit, масштаб 1). */
  async function centerOf(electronApp: ElectronApplication, url: string, selector: string): Promise<{ x: number; y: number }> {
    const point = await read<{ x: number; y: number }>(
      electronApp,
      url,
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
    );
    expect(point).not.toBeNull();
    return point as { x: number; y: number };
  }

  const armed = (electronApp: ElectronApplication, url: string, code: string): Promise<unknown> => servicePageWorldEval(electronApp, url, PICK_WORLD_ID, code);

  /** Файлы `drops/context` дома теста по префиксу вида. */
  async function contextFiles(prefix: string): Promise<string[]> {
    const dir = path.join(home, 'desktop', 'drops', 'context');
    return (await readdir(dir).catch(() => [] as string[])).filter((name) => name.startsWith(prefix)).map((name) => path.join(dir, name)).sort();
  }

  /** Размер PNG и цвет точки у левого края на середине высоты; разбирает `nativeImage` main (`toBitmap` — BGRA). */
  async function samplePng(electronApp: ElectronApplication, file: string): Promise<{ width: number; height: number; color: [number, number, number] }> {
    return electronApp.evaluate(({ nativeImage }, filePath) => {
      const image = nativeImage.createFromPath(filePath);
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      const at = (Math.round(height / 2) * width + Math.round(width * 0.04)) * 4;
      return { width, height, color: [bitmap[at + 2] ?? -1, bitmap[at + 1] ?? -1, bitmap[at] ?? -1] as [number, number, number] };
    }, file);
  }

  test('Select: клик по заголовку на холсте — элемент в чате сессии и в drops/context, до страницы клик не доходит', async () => {
    const url = `${origin}/select`;
    const { window, electronApp, panel } = await openInPanel(url);
    const title = await centerOf(electronApp, url, '#title');
    const select = panel.getByRole('button', { name: 'Select' });
    await select.click();
    await expect(select).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => armed(electronApp, url, "typeof globalThis.__parleyPickCancel === 'function'")).toBe(true);

    await canvasOf(panel).click({ position: title });
    // Обычный клик снимает режим, элемент уходит в чат хозяина панели — как на прежнем пути.
    await expect(window.getByText(/1 element added to /)).toBeVisible({ timeout: 20_000 });
    await expect(select).toHaveAttribute('aria-pressed', 'false');
    await expect(window.getByTestId('chat-view').locator('[data-testid="chat-attachments"] [data-context-kind="element"]')).toHaveCount(1);
    expect(await read<string>(electronApp, url, "document.body.dataset.titled ?? ''")).toBe('');

    const files = await contextFiles('element-h1-title-');
    expect(files.map((file) => path.extname(file))).toEqual(['.md', '.png']);
    const [md, png] = files as [string, string];
    const text = await readFile(md, 'utf8');
    expect(text).toContain(`Screenshot: ${png}`);
    // Роль и имя main дочитывает настоящим CDP по точке документа.
    expect(text).toContain('Role: heading "Tool heading"');
    expect(text).toMatch(/^Selector: (?:.+ > )?h1#title$/m);
    // Снимок лёг на свой элемент: размер заголовка на плотность страницы, у края — его синий фон (цвет — в профиле экрана).
    const shot = await samplePng(electronApp, png);
    const dpr = (await read<number>(electronApp, url, 'devicePixelRatio')) as number;
    const info = `снимок ${shot.width}×${shot.height}, DPR ${dpr}, цвет ${JSON.stringify(shot.color)}`;
    test.info().annotations.push({ type: 'png', description: info });
    expect(Math.abs(shot.width - 300 * dpr), info).toBeLessThanOrEqual(2);
    expect(Math.abs(shot.height - 40 * dpr), info).toBeLessThanOrEqual(2);
    const [red, , blue] = shot.color;
    expect(red, info).toBeLessThanOrEqual(90);
    expect(blue - red, info).toBeGreaterThanOrEqual(100);

    // Контроль: режим снят, и тот же клик человека доходит до страницы — проверка выше могла бы упасть.
    await canvasOf(panel).click({ position: title });
    await expect.poll(() => read<string>(electronApp, url, "document.body.dataset.titled ?? ''"), { timeout: 20_000 }).toBe('1');
  });

  test('Annotate: клик по кнопке на холсте ставит метку; пока режим включён, действие агента отвечает human_busy', async () => {
    const url = `${origin}/annotate`;
    const opened = await openInPanel(url);
    const { window, electronApp, panel, lead, tab } = opened;
    const go = await refOf(opened, lead, tab, 'button', 'Go');
    const point = await centerOf(electronApp, url, '#go');
    const annotate = panel.getByRole('button', { name: 'Annotate' });
    await annotate.click();
    await expect(annotate).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => armed(electronApp, url, 'globalThis.__parleyAnnotate?.waiting() === true')).toBe(true);

    await canvasOf(panel).click({ position: point });
    const comment = window.getByRole('textbox', { name: 'Comment for annotation 1' });
    await expect(comment).toBeFocused({ timeout: 20_000 });
    await comment.fill('Make it green');
    await comment.press('Enter');
    await expect(window.getByTestId('annotation-editor')).toHaveCount(0);
    await expect(panel.getByTestId('annotation-tray')).toContainText('1 annotation');
    // Клик метки до обработчика кнопки не дошёл.
    expect(await countOf(electronApp, url)).toBe('0');

    await expect(annotate).toHaveAttribute('aria-pressed', 'true');
    const busy = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: go });
    expect(busy.isError, busy.text).toBe(true);
    expect(busy.text).toMatch(/^human_busy:/);
    // `HUMAN_BUSY` из `src/main/browser/agent-ops.ts`.
    expect(busy.text).toContain('The human is selecting or annotating on this page');
    expect(await countOf(electronApp, url)).toBe('0');

    // Контроль: без режима тот же клик агента проходит.
    await annotate.click();
    await expect(annotate).toHaveAttribute('aria-pressed', 'false');
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: go });
    expect(clicked.isError, clicked.text).toBe(false);
    expect(await countOf(electronApp, url)).toBe('1');
  });

  test('поиск и масштаб: ⌘F считает совпадения, ⌘+ меняет масштаб, клик человека после масштаба попадает в кнопку, ⌘0 сбрасывает', async () => {
    const url = `${origin}/zoom`;
    const { window, electronApp, panel } = await openInPanel(url);
    // Фокус клавиатуры — в зеркале: сочетания страницы ловит оно.
    await canvasOf(panel).click({ position: BACKGROUND_POINT });
    await expect(panel.getByTestId('mirror-keys')).toBeFocused();

    await window.keyboard.press('Meta+f');
    const find = panel.getByRole('search', { name: 'Find in page' });
    await expect(find).toBeVisible();
    await find.getByPlaceholder('Find…').fill('needle');
    // Совпадений три; какое из них текущее, решает Chromium от места клика в странице.
    await expect(find).toContainText(/[123]\/3/, { timeout: 20_000 });
    await find.getByPlaceholder('Find…').press('Escape');
    await expect(find).toHaveCount(0);
    await expect(panel.getByTestId('mirror-keys')).toBeFocused();

    // Точка (162, 186) при масштабе 1 — мимо кнопки (20…140 × 120…160), при 1,2 — внутри (24…168 × 144…192).
    const probe = { x: 162, y: 186 };
    expect(await read<string>(electronApp, url, `document.elementFromPoint(${probe.x}, ${probe.y})?.id ?? ''`)).not.toBe('go');
    const widthBefore = (await read<number>(electronApp, url, 'innerWidth')) as number;
    await window.keyboard.press('Meta+=');
    await expect.poll(async () => (await servicePageState(electronApp, url))?.zoom, { timeout: 20_000 }).toBe(1);
    await expect.poll(() => read<number>(electronApp, url, 'innerWidth'), { timeout: 20_000 }).toBeLessThan(widthBefore);
    await canvasOf(panel).click({ position: probe });
    await expect.poll(() => countOf(electronApp, url), { timeout: 20_000 }).toBe('1');

    await window.keyboard.press('Meta+0');
    await expect.poll(async () => (await servicePageState(electronApp, url))?.zoom, { timeout: 20_000 }).toBe(0);
    await expect.poll(() => read<number>(electronApp, url, 'innerWidth'), { timeout: 20_000 }).toBe(widthBefore);
  });

  test('размер страницы: Mobile M из меню панели даёт странице innerWidth 375 и подпись размера', async () => {
    const url = `${origin}/size`;
    const { window, electronApp, panel } = await openInPanel(url);
    await expect(panel.getByTestId('viewport-label')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Viewport size' }).click();
    await window.getByRole('menuitemradio', { name: /Mobile M/ }).click();
    await expect.poll(() => read<number>(electronApp, url, 'innerWidth'), { timeout: 20_000 }).toBe(375);
    await expect(panel.getByTestId('viewport-label')).toContainText('375');
  });

  test('DevTools из панели открыты у страницы сервиса и закрываются', async () => {
    const url = `${origin}/devtools`;
    const { window, electronApp, panel } = await openInPanel(url);
    expect((await servicePageState(electronApp, url))?.devtools).toBe(false);
    await panel.getByRole('button', { name: 'More browser actions' }).click();
    await window.getByRole('menuitem', { name: 'Open full DevTools' }).click();
    await expect.poll(async () => (await servicePageState(electronApp, url))?.devtools, { timeout: 20_000 }).toBe(true);
    await closeServiceDevTools(electronApp);
    await expect.poll(async () => (await servicePageState(electronApp, url))?.devtools, { timeout: 20_000 }).toBe(false);
  });

  test('basic-auth страницы, открытой без панели: запрос над страницей после открытия панели, верная пара — страница загружена', async () => {
    const opened = await openApp();
    const { window, second, workKey, electronApp } = opened;
    const url = `${origin}/auth`;
    // Чат `second` не на экране: его панель закрыта, страницу поднимает main без окна.
    const panel = window.locator(`[data-testid="browser-panel"][data-panel-owner="session:${second}"]`);
    const { tab, text } = await openPage(opened, second, url);
    expect(text).toContain(basicAuthHint(url));
    expect(text).toContain(BACKGROUND_NOTE);
    await expect(panel).toBeHidden();
    expect(await visibleWindows(electronApp)).toBe(1);

    // Человек открывает чат `second` и его панель.
    await window.locator(`[data-work-key="${workKey}"] [data-session-id="${second}"]`).first().click();
    await showPanel(window, second);
    const prompt = panel.getByTestId('browser-auth');
    await expect(prompt).toBeVisible({ timeout: 20_000 });
    await expect(prompt).toContainText(new URL(origin).host);
    await expect(prompt).toContainText('Realm: Stand');
    await prompt.getByLabel('Username').fill(USER);
    await prompt.getByLabel('Password').fill(PASSWORD);
    await prompt.getByLabel('Password').press('Enter');
    await expect.poll(() => read<string>(electronApp, url, 'document.title'), { timeout: 20_000 }).toBe('Stand');
    await expect(prompt).toHaveCount(0);

    const snapshot = await agentTool(opened, second, 'browser_snapshot', { tab });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(snapshot.text).toContain('Protected');
    expect(snapshot.text).not.toContain('HTTP basic auth');
  });
});
