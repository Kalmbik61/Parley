import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { pageEval, pageWorldEval, SERVICE_PAGES } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Агент управляет страницами браузера своего чата и своих комнат (этап D, план 2026-10-20-browser-agent-control-plan.md,
 * задача 22a): `browser_snapshot`, `browser_action`, `browser_wait_for`, `browser_navigate`, `browser_resize` настоящего
 * `parley-mcp` через настоящий эндпоинт хоста и настоящее окно (каркас — `browser-agent-read.spec.ts`).
 * - поток формы: ввод, клик, ожидание, select, check; секреты в консоли и сети — маской;
 * - ввод агента не попадает в поле человека и не трогает окно (Фокус ревью 1), в том числе пока человек печатает в своей
 *   вкладке браузера;
 * - нажатие человека, пришедшее в страницу агента, пока фокус одолжен, гасится, а ввод агента обрывается `human_busy` (D1);
 * - две сессии вводят одновременно: фокус одалживается по очереди, текст каждой — в своей странице (финальная рецензия B1);
 * - скрытая страница, которую человек видел, принимает ввод; ни разу не показанная — `tab_hidden` (Фокус ревью 2);
 * - переходы и устаревшая ссылка, размер, занятость (Annotate), Stop и «Pause agents» посреди операции (Фокус ревью 8).
 *
 * Ввод человека — только мышью и клавиатурой Playwright по окну: это модель CDP окна, не клавиатура ОС. `blur` страницы
 * не проверяется: под Playwright гость его не видит (спайк 2026-10-20).
 *
 * Два пути, один набор сценариев (план 2026-12-11-browser-service-pages, задача 2.9a): по умолчанию страницы агента живут
 * в main, а панель показывает их кадры на `<canvas>` (`mirror-canvas`); с `PARLEY_SERVICE_PAGES=0` в окружении прогона —
 * прежний путь, `<webview>` панели. Там, где поведение путей различается (фокус окна не одалживается, `tab_hidden` у непоказанной
 * страницы нет, нажатие человека в зеркале в страницу попадает), — ветка по `SERVICE_PAGES`.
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

/** Изолированный мир скриптов выбора — `PICK_WORLD_ID` в `main/browser/design-mode.ts`. */
const PICK_WORLD_ID = 1001;

/** Событие `browser:agent-activity` — те его поля, что читает тест (`AgentActivity` из `src` в спеках не импортируется). */
interface Activity {
  webContentsId: number;
  phase: string;
  focus?: unknown;
  capture?: unknown;
}

/**
 * Записывает события `browser:agent-activity`, которые main шлёт главному окну; возвращённая функция снимает подмену и отдаёт
 * записанное. Для пути страниц сервиса: у них нет `hostWebContents`, по которому прежний путь находит окно.
 */
async function watchActivity(app: ElectronApplication): Promise<() => Promise<Activity[]>> {
  await app.evaluate(({ BrowserWindow }) => {
    const host = BrowserWindow.getAllWindows()[0]?.webContents;
    const g = globalThis as { __activity?: unknown[]; __restoreSend?: () => void };
    g.__activity = [];
    if (host === undefined) return;
    const send = host.send;
    g.__restoreSend = () => { host.send = send; };
    host.send = (channel: string, ...args: unknown[]): void => {
      if (channel === 'browser:agent-activity') g.__activity?.push(args[0]);
      send.call(host, channel, ...args);
    };
  });
  return () =>
    app.evaluate(() => {
      const g = globalThis as { __activity?: unknown[]; __restoreSend?: () => void };
      g.__restoreSend?.();
      return (g.__activity ?? []) as Activity[];
    });
}

/** Страница сервиса принимает ввод мимо окна: операция видна окну (`start`), а фокуса и размера снимка у него не просят. */
function expectNoBorrowing(events: Activity[]): void {
  expect(events.some((event) => event.phase === 'start'), JSON.stringify(events)).toBe(true);
  expect(events.filter((event) => event.focus !== undefined || event.capture !== undefined)).toEqual([]);
}

const FORM_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Form page</title><h1>Form page</h1>
<label>Name <input id="name" aria-label="Name" autocomplete="off"></label><div id="echo"></div>
<button id="save">Save</button><div id="status"></div>
<label>Color <select id="color" aria-label="Color"><option>Red</option><option>Blue</option></select></label>
<label><input type="checkbox" id="agree"> Agree</label>
<script>
document.getElementById('name').addEventListener('input', (e) => { document.getElementById('echo').textContent = e.target.value; });
document.getElementById('save').addEventListener('click', () => { setTimeout(() => { document.getElementById('status').textContent = 'Saved'; }, 300); });
console.error('token=SECRET5');
fetch('/api/me?access_token=SECRET6').catch(() => {});
</script>`;

/** Кнопка под фиксированным слоем `role="dialog"` с кнопкой закрытия: клик по кнопке под слоем должен получить отказ `covered`. */
const COVER_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cover page</title><h1>Cover page</h1>
<button id="target">Target</button><div id="clicks">0</div>
<div id="layer" role="dialog" aria-label="Cookie consent" style="position:fixed;inset:0;z-index:10;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center">
<button id="close">Close layer</button></div>
<script>
document.getElementById('target').addEventListener('click', () => { const out = document.getElementById('clicks'); out.textContent = String(Number(out.textContent) + 1); });
document.getElementById('close').addEventListener('click', () => { document.getElementById('layer').remove(); });
</script>`;

/**
 * Три действия с разным следом на странице: кнопка с отложенным `fetch` (запрос отвечает через 400 мс, текст дописывается
 * через 150 мс после его начала, пока запрос ещё в полёте: без ожидания сети затишье зачлось бы раньше и ответ был бы `none`),
 * кнопка без обработчика и ссылка на вторую страницу.
 */
const CHANGE_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Change page</title><h1>Change page</h1>
<button id="slow">Slow update</button><div id="out"></div>
<button id="noop">No effect</button>
<a id="go" href="/next">Go next</a>
<script>
document.getElementById('slow').addEventListener('click', () => {
  fetch('/slow');
  setTimeout(() => { document.getElementById('out').textContent = 'Later'; }, 150);
});
</script>`;

/** Форма из трёх полей и кнопки: список шагов `browser_action` заполняет её одним вызовом. */
const STEPS_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Steps page</title><h1>Steps page</h1>
<label>First <input id="f1" aria-label="First" autocomplete="off"></label>
<label>Second <input id="f2" aria-label="Second" autocomplete="off"></label>
<label>Third <input id="f3" aria-label="Third" autocomplete="off"></label>
<button id="send">Send</button><div id="status"></div>
<script>
document.getElementById('send').addEventListener('click', () => {
  document.getElementById('status').textContent = 'Sent ' + ['f1', 'f2', 'f3'].map((id) => document.getElementById(id).value).join(',');
});
</script>`;

/** Форма в `<iframe>` того же origin: поле `Card` и кнопка `Pay` живут только во фрейме. */
const FRAME_FORM_HTML = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Frame form</title>
<label>Card <input id="card" aria-label="Card" autocomplete="off"></label>
<button id="pay">Pay</button><div id="status"></div>
<script>
document.getElementById('pay').addEventListener('click', () => {
  document.getElementById('status').textContent = 'Paid ' + document.getElementById('card').value;
});
</script>`;

/** Кнопка во фрейме другого сайта: в точке (20, 20) фрейма, клик виден серверу запросом `/frame-click`. */
const FRAME_BUTTON_HTML = `<!doctype html><title>Frame button</title>
<button id="go" style="position:absolute;left:20px;top:20px;width:100px;height:40px" onclick="fetch('/frame-click')">Go</button>`;

test.describe('агент управляет страницами браузера чата и комнаты (этап D, 22a)', () => {
  test.setTimeout(150_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  /** Сколько раз кнопка фрейма другого сайта дошла до сервера. */
  let frameClicks = 0;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-agent-control');
    project = await makeTempProject('browser-agent-control');
    mcpLog = path.join(home, 'mcp.jsonl');
    frameClicks = 0;
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/me')) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"no session"}');
      } else if (url.startsWith('/slow')) {
        setTimeout(() => res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'), 400);
      } else if (url.startsWith('/frame-form')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(FRAME_FORM_HTML);
      } else if (url.startsWith('/frame-click')) {
        frameClicks += 1;
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      } else if (url.startsWith('/frame-button')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(FRAME_BUTTON_HTML);
      } else if (url.startsWith('/frames-cross')) {
        // `localhost` — другой сайт относительно `127.0.0.1`: фрейм другого процесса.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><title>Cross frame</title><h1>Cross frame</h1><iframe title="Other site" style="position:absolute;left:100px;top:200px;width:300px;height:200px;border:0" src="${origin.replace('127.0.0.1', 'localhost')}/frame-button"></iframe>`,
        );
      } else if (url.startsWith('/frames')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Same frame</title><h1>Same frame</h1><iframe title="Payment" style="width:400px;height:200px" src="/frame-form"></iframe>');
      } else if (url.startsWith('/steps')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(STEPS_HTML);
      } else if (url.startsWith('/cover')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(COVER_HTML);
      } else if (url.startsWith('/change')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(CHANGE_HTML);
      } else if (url.startsWith('/next')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Next page</title><h1>Next page</h1>');
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(FORM_HTML);
      }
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

  /** Окно, работа с тремя сессиями и двумя комнатами: в `roomId` ведущая сессия участник, в `foreignRoomId` — нет. Chat ведущей на экране. */
  async function openApp(launchArgs: string[] = []) {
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
    };
    const electronApp = await electron.launch({ args: [mainEntry, ...launchArgs], env });
    app = electronApp;
    electronApp.on('window', (page) => page.on('dialog', (dialog) => void dialog.dismiss().catch(() => {})));
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    // Будильник печатал бы в терминал заглушки указатели на письма, склеиваясь со строками вызовов.
    await call(window, 'wake.pause', {});

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-agent-control', goal: '' });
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
    // Как в browser-agent-read.spec.ts: `owners` канала берутся из снимка работ хоста, а он отстаёт от `rooms.create`.
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${roomId}"]`).first()).toBeVisible();
    await expect(window.getByTestId('chat-view')).toBeVisible();
    return { electronApp, window, lead, second, workId, roomId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Инструмент агента `session`: строка `STUB_MCP` в его терминал, результат — из журнала заглушки. */
  async function agentTool({ window, workId }: Opened, session: string, tool: string, args: Record<string, unknown> = {}): Promise<McpResult> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    await window.evaluate(
      ([ref, line]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data: line }),
      [{ projectPath: project, workId, sessionId: session }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
    );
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

  const panelOf = (window: Page, owner: string) => window.locator(`[data-testid="browser-panel"][data-panel-owner="${owner}"]`);

  /** Панель чата открыта и показывает активную страницу: человек её видел (`seen`). `browser_open` панель открывает, но тест на это не полагается. */
  async function showPanel(window: Page, lead: string) {
    const panel = panelOf(window, `session:${lead}`);
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    await expect(panel).toBeVisible();
    // Прежний путь показывает страницу в поле с `<webview>`, путь страниц сервиса — холстом зеркала; первому кадру нужно время.
    if (SERVICE_PAGES) await expect(panel.locator('[data-testid="mirror-canvas"]:visible')).toHaveCount(1, { timeout: 20_000 });
    else await expect(panel.locator('[data-testid="browser-field"]:visible')).toHaveCount(1);
    return panel;
  }

  /** Ссылка `eN` из `browser_snapshot` по роли и имени. */
  async function refOf(opened: Opened, session: string, tab: string, role: string, name: string): Promise<string> {
    const snapshot = await agentTool(opened, session, 'browser_snapshot', { tab, interactiveOnly: true });
    expect(snapshot.isError, snapshot.text).toBe(false);
    const ref = new RegExp(`\\[ref=(e\\d+)\\] ${role} "${name}"`).exec(snapshot.text)?.[1];
    expect(ref, snapshot.text).toBeDefined();
    return ref as string;
  }

  /** Ссылки `eN` из ОДНОГО снимка: роль и имя → ссылка; нет такой строки в снимке — тест падает с текстом снимка. */
  async function refsOf(opened: Opened, session: string, tab: string, wanted: Array<[role: string, name: string]>): Promise<string[]> {
    const snapshot = await agentTool(opened, session, 'browser_snapshot', { tab, interactiveOnly: true });
    expect(snapshot.isError, snapshot.text).toBe(false);
    return wanted.map(([role, name]) => {
      const ref = new RegExp(`\\[ref=(e\\d+)\\] ${role} "${name}"`).exec(snapshot.text)?.[1];
      expect(ref, snapshot.text).toBeDefined();
      return ref as string;
    });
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

  const echoOf = (opened: Opened, url: string): Promise<string | null> => pageEval<string>(opened.electronApp, url, "document.getElementById('echo').textContent");

  test('поток формы: ввод, клик, ожидание, select, check; секреты консоли и сети — маской', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);

    const name = await refOf(opened, lead, tab, 'textbox', 'Name');
    const typed = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'Ann' });
    expect(typed.isError, typed.text).toBe(false);
    expect(typed.text).toContain('Typed 3 characters');
    expect(await echoOf(opened, url)).toBe('Ann');

    const save = await refOf(opened, lead, tab, 'button', 'Save');
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: save });
    expect(clicked.isError, clicked.text).toBe(false);
    const waited = await agentTool(opened, lead, 'browser_wait_for', { tab, text: 'Saved' });
    expect(waited.isError, waited.text).toBe(false);
    expect(waited.text).toContain('The text appeared');

    const color = await refOf(opened, lead, tab, 'combobox', 'Color');
    const selected = await agentTool(opened, lead, 'browser_action', { tab, action: 'select', ref: color, value: 'Blue' });
    expect(selected.isError, selected.text).toBe(false);
    expect(await pageEval<string>(electronApp, url, "document.getElementById('color').value")).toBe('Blue');

    const agree = await refOf(opened, lead, tab, 'checkbox', 'Agree');
    const checked = await agentTool(opened, lead, 'browser_action', { tab, action: 'check', ref: agree });
    expect(checked.isError, checked.text).toBe(false);
    expect(await pageEval<boolean>(electronApp, url, "document.getElementById('agree').checked")).toBe(true);

    // Секреты консоли и сети — маской, и на странице 127.0.0.1, и вообще.
    let consoleText = '';
    await expect
      .poll(async () => (consoleText = (await agentTool(opened, lead, 'browser_console', { tab })).text), { timeout: 20_000 })
      .toContain('<redacted>');
    expect(consoleText).not.toContain('SECRET5');
    let network = '';
    await expect
      .poll(async () => (network = (await agentTool(opened, lead, 'browser_network', { tab })).text), { timeout: 20_000 })
      .toContain('/api/me');
    expect(network).not.toContain('SECRET6');
    expect(network).toContain('<redacted>');
  });

  test('перекрытая цель: клик отказан кодом covered и страница его не получила; после закрытия слоя тот же клик проходит', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/cover`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const clicks = (): Promise<string | null> => pageEval<string>(electronApp, url, "document.getElementById('clicks').textContent");

    const target = await refOf(opened, lead, tab, 'button', 'Target');
    const refused = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: target });
    expect(refused.isError, refused.text).toBe(true);
    expect(refused.text.startsWith('covered:'), refused.text).toBe(true);
    expect(await clicks()).toBe('0');

    const close = await refOf(opened, lead, tab, 'button', 'Close layer');
    const closed = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: close });
    expect(closed.isError, closed.text).toBe(false);
    const passed = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: target });
    expect(passed.isError, passed.text).toBe(false);
    expect(await clicks()).toBe('1');
  });

  test('строка изменения: отложенный fetch — The page changed., кнопка без обработчика — Nothing changed, ссылка — The page navigated', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const tab = await openPage(opened, lead, { url: `${origin}/change`, own: true });
    await showPanel(window, lead);

    const slow = await refOf(opened, lead, tab, 'button', 'Slow update');
    const changed = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: slow });
    expect(changed.isError, changed.text).toBe(false);
    expect(changed.text).toContain('The page changed.');
    // Текст дописан через 150 мс, пока запрос висел: ответ дождался его, а не вернулся по первому затишью.
    expect(await pageEval<string>(opened.electronApp, `${origin}/change`, "document.getElementById('out').textContent")).toBe('Later');

    const noop = await refOf(opened, lead, tab, 'button', 'No effect');
    const none = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: noop });
    expect(none.isError, none.text).toBe(false);
    expect(none.text).toContain('Nothing changed on the page');

    const go = await refOf(opened, lead, tab, 'link', 'Go next');
    const navigated = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: go });
    expect(navigated.isError, navigated.text).toBe(false);
    expect(navigated.text).toContain('The page navigated');
  });

  test('форма одним вызовом: три type и click по ссылкам из одного снимка, snapshot — в том же ответе', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/steps`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const [first, second, third, send] = (await refsOf(opened, lead, tab, [['textbox', 'First'], ['textbox', 'Second'], ['textbox', 'Third'], ['button', 'Send']])) as [string, string, string, string];
    const actionsBefore = (await readLines<McpResult>(mcpLog)).filter((entry) => entry.tool === 'browser_action').length;

    const answer = await agentTool(opened, lead, 'browser_action', {
      tab,
      steps: [
        { action: 'type', ref: first, text: 'ann' },
        { action: 'type', ref: second, text: 'bob' },
        { action: 'type', ref: third, text: 'cat' },
        { action: 'click', ref: send },
      ],
      snapshot: 'interactive',
    });
    expect(answer.isError, answer.text).toBe(false);
    // Ровно один вызов browser_action на всю форму.
    expect((await readLines<McpResult>(mcpLog)).filter((entry) => entry.tool === 'browser_action')).toHaveLength(actionsBefore + 1);
    for (const index of [1, 2, 3, 4]) expect(answer.text, `step ${index}`).toMatch(new RegExp(`^${index}\\. `, 'm'));
    expect(answer.text).toContain('New snapshot:');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('f1').value")).toBe('ann');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('f2').value")).toBe('bob');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('f3').value")).toBe('cat');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('status').textContent")).toBe('Sent ann,bob,cat');
  });

  test('список останавливается на устаревшей ссылке: шаг 1 выполнен, Step 2 failed: stale_ref, Not run: 3., третье поле пустое', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/steps`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const [first, third] = (await refsOf(opened, lead, tab, [['textbox', 'First'], ['textbox', 'Third']])) as [string, string];

    const answer = await agentTool(opened, lead, 'browser_action', {
      tab,
      steps: [
        { action: 'type', ref: first, text: 'ann' },
        { action: 'type', ref: 'e9999', text: 'bob' },
        { action: 'type', ref: third, text: 'cat' },
      ],
    });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.text).toMatch(/^1\. Typed 3 characters into /);
    expect(answer.text).toContain('Step 2 failed: stale_ref');
    expect(answer.text).toContain('Not run: 3.');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('f1').value")).toBe('ann');
    expect(await pageEval<string>(electronApp, url, "document.getElementById('f3').value")).toBe('');
  });

  test('форма во фрейме того же сайта: ссылки под строкой iframe из одного снимка, type и click меняют страницу фрейма', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/frames`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const snapshot = await agentTool(opened, lead, 'browser_snapshot', { tab, interactiveOnly: false });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(snapshot.text).not.toContain('content not available');
    const lines = snapshot.text.split('\n');
    const frameAt = lines.findIndex((line) => /\[ref=e\d+\] iframe "Payment"/.test(line));
    expect(frameAt, snapshot.text).toBeGreaterThanOrEqual(0);
    const indentOf = (line: string): number => line.length - line.trimStart().length;
    const card = lines.findIndex((line) => /\[ref=e\d+\] textbox "Card"/.test(line));
    expect(card, snapshot.text).toBeGreaterThan(frameAt);
    expect(indentOf(lines[card] as string)).toBeGreaterThan(indentOf(lines[frameAt] as string));
    const refOfLine = (pattern: RegExp): string => {
      const ref = pattern.exec(snapshot.text)?.[1];
      expect(ref, snapshot.text).toBeDefined();
      return ref as string;
    };
    const cardRef = refOfLine(/\[ref=(e\d+)\] textbox "Card"/);
    const payRef = refOfLine(/\[ref=(e\d+)\] button "Pay"/);

    const typed = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: cardRef, text: '4242' });
    expect(typed.isError, typed.text).toBe(false);
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: payRef });
    expect(clicked.isError, clicked.text).toBe(false);
    const status = await pageEval<string>(electronApp, url, "document.querySelector('iframe').contentDocument.getElementById('status').textContent");
    expect(status).toBe('Paid 4242');
  });

  test('фрейм другого сайта: в снимке строка с пометкой, клик по x, y внутри фрейма доходит до его кнопки', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const tab = await openPage(opened, lead, { url: `${origin}/frames-cross`, own: true });
    await showPanel(window, lead);
    const snapshot = await agentTool(opened, lead, 'browser_snapshot', { tab, interactiveOnly: false });
    expect(snapshot.isError, snapshot.text).toBe(false);
    expect(snapshot.text).toContain('iframe "Other site" (content not available: another site)');
    expect(snapshot.text).not.toContain('button "Go"');

    // Рамка фрейма начинается в (100, 200); кнопка внутри — (20, 20) размером 100×40: центр (170, 240) во вьюпорте страницы.
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', x: 170, y: 240 });
    expect(clicked.isError, clicked.text).toBe(false);
    await expect.poll(() => frameClicks, { timeout: 10_000 }).toBe(1);
  });

  test('ввод агента не попадает в поле человека и не трогает окно (Фокус ревью 1)', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const name = await refOf(opened, lead, tab, 'textbox', 'Name');
    const save = await refOf(opened, lead, tab, 'button', 'Save');

    const field = window.getByTestId('chat-view').getByRole('textbox', { name: 'Message to Claude' });
    await field.click();
    await window.keyboard.type('hello');
    await expect(field).toHaveValue('hello');
    const before = await humanState(window);

    const typed = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'agent-text' });
    expect(typed.isError, typed.text).toBe(false);
    expect(await echoOf(opened, url)).toBe('agent-text');
    await expect(field).toHaveValue('hello');
    expect(await humanState(window)).toEqual(before);

    // Следующие нажатия человека идут в Chat, а не в страницу.
    await window.keyboard.type(' world');
    await expect(field).toHaveValue('hello world');
    expect(await echoOf(opened, url)).toBe('agent-text');

    // Клик агента уводит фокус окна на <webview> (спайк В3); по концу операции окно возвращает его. У страницы сервиса клик
    // идёт мимо окна, и фокус не уходит вовсе — проверки те же.
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: save });
    expect(clicked.isError, clicked.text).toBe(false);
    await window.keyboard.type('!');
    await expect(field).toHaveValue('hello world!');
    const after = await humanState(window);
    expect(after.focus).toBe(before.focus);
    expect(after.tabs).toEqual(before.tabs);
    expect(after.windowFocused).toBe(before.windowFocused);
  });

  test('человек в своей вкладке браузера, агент в странице панели: тексты не смешиваются, фокус человека остаётся у него', async () => {
    // Фокус человека в `<webview>` его вкладки, страница агента скрыта: `node.focus()` поверх другого гостя фокус ввода
    // Chromium не переводит, и текст агента уходил в страницу человека. Окно переводит фокус между гостями через себя
    // (`blur` прежнего `<webview>`) — туда и обратно (`agent-activity.ts`).
    // На пути страниц сервиса вкладка человека — по-прежнему `<webview>`, а страница агента живёт в main: окно не переводит
    // фокус никуда, и проверки те же.
    // Параллельную печать человека (`human_busy`) E2E не проверяет: клавиатура Playwright не порождает `before-input-event`
    // ни у окна, ни у гостя (проба 2026-10-20), поэтому тишину клавиатуры закрывают юнит-тесты `human-typing.test.ts`,
    // `agent-ops-control.test.ts`. Здесь — то, что видно снаружи: пауза человека, ввод агента, продолжение человека.
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const agentUrl = `${origin}/form?agent`;
    const humanUrl = `${origin}/form?human`;
    const tab = await openPage(opened, lead, { url: agentUrl, own: true });
    await showPanel(window, lead);
    const name = await refOf(opened, lead, tab, 'textbox', 'Name');
    const save = await refOf(opened, lead, tab, 'button', 'Save');
    /** Адрес гостя, на `<webview>` которого стоит фокус окна; `null` — фокус не на `<webview>`. */
    const focusedGuest = (): Promise<string | null> =>
      window.evaluate(() => {
        const el = document.activeElement as (HTMLElement & { getURL?: () => string }) | null;
        return el?.tagName === 'WEBVIEW' ? (el.getURL?.() ?? null) : null;
      });

    // Вкладка браузера человека: «+» → «New browser tab» → адрес.
    await window.getByRole('button', { name: 'Open…' }).first().click();
    await window.locator('[data-palette] [role="option"]', { hasText: 'New browser tab' }).click();
    const address = window.getByRole('textbox', { name: 'Address' });
    await expect(address).toBeFocused();
    await address.fill(humanUrl);
    await address.press('Enter');
    await expect.poll(() => echoOf(opened, humanUrl)).toBe('');

    // Человек переходит в свою страницу (фокус окна — на её <webview>) и печатает в поле. Не мышью Playwright: сразу после
    // загрузки гостя её нажатие нередко достаётся окну, а не гостю, и клавиши уходят в окно (проба 2026-10-20: 6 из 8
    // прогонов, ещё до ввода агента). Фокус на <webview> ставит `focus()` элемента в окне — путь Chromium «окно → гость», как
    // после клика человека (`locator.focus()` Playwright <webview> не фокусирует); поле внутри гостя — скрипт теста; клавиши — Playwright.
    const view = window.locator('webview:visible');
    await expect(view).toHaveCount(1);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus());
    await view.evaluate((element) => (element as HTMLElement).focus());
    await pageEval(electronApp, humanUrl, "document.getElementById('name').focus()");
    await expect.poll(() => pageEval<string>(electronApp, humanUrl, 'document.activeElement.id')).toBe('name');
    await window.waitForTimeout(500);
    await window.keyboard.type('human-');
    await expect.poll(() => echoOf(opened, humanUrl)).toBe('human-');
    expect(await focusedGuest()).toBe(humanUrl);
    const before = await humanState(window);

    // Пауза человека дольше тишины клавиатуры; агент вводит в свою страницу.
    await window.waitForTimeout(1500);
    const typed = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'agent-line' });
    expect(typed.isError, typed.text).toBe(false);
    expect(typed.text).toContain('Typed 10 characters');
    expect(await echoOf(opened, agentUrl)).toBe('agent-line');
    expect(await echoOf(opened, humanUrl)).toBe('human-');

    // Фокус человека вернулся в его страницу: продолжение набора идёт туда же, а не в страницу агента.
    expect(await focusedGuest()).toBe(humanUrl);
    expect(await humanState(window)).toEqual(before);
    await window.keyboard.type('1234');
    await expect.poll(() => echoOf(opened, humanUrl)).toBe('human-1234');
    expect(await echoOf(opened, agentUrl)).toBe('agent-line');

    // Клик агента одалживает фокус так же (спайк В3): после него нажатия человека — снова в его страницу.
    await window.waitForTimeout(1500);
    const clicked = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: save });
    expect(clicked.isError, clicked.text).toBe(false);
    await expect.poll(() => pageEval<string>(electronApp, agentUrl, "document.getElementById('status').textContent")).toBe('Saved');
    expect(await focusedGuest()).toBe(humanUrl);
    expect(await humanState(window)).toEqual(before);
    await window.keyboard.type('5');
    await expect.poll(() => echoOf(opened, humanUrl)).toBe('human-12345');
    expect(await echoOf(opened, agentUrl)).toBe('agent-line');
  });

  test('нажатие человека, пока фокус одолжен агенту: в страницу не попало, ввод агента оборван human_busy; без вмешательства — проходит (D1)', async () => {
    // Настоящая клавиша, попавшая в страницу агента, приходит гостю `before-input-event` — её модель `guest.sendInputEvent`
    // (клавиатура Playwright этого события не порождает). CDP-ввод агента `before-input-event` не порождает (проба 2026-10-20),
    // поэтому погашено только нажатие человека. Миг одалживания — просьба main окну о фокусе (`browser:agent-activity` с
    // `focus`; событие `focus` гостя под Playwright не приходит, проба 2026-10-20), нажатие — через 100 мс после неё: фокус уже
    // у страницы (настоящая клавиша раньше в гостя и не придёт), а операция ещё идёт (`settleMs` после ввода).
    //
    // Путь страниц сервиса: фокус не одалживается (ввод агента идёт мимо окна), и нажатие человека в зеркале в страницу
    // ПОПАДАЕТ, а ввод агента на этой странице обрывается `human_busy`. Имя сценария прежнее: на него ссылаются снаружи.
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    const valueOf = (): Promise<string | null> => pageEval<string>(electronApp, url, "document.getElementById('name').value");
    const name = await refOf(opened, lead, tab, 'textbox', 'Name');
    const field = window.getByTestId('chat-view').getByRole('textbox', { name: 'Message to Claude' });
    await field.click();
    await window.keyboard.type('hi');
    await expect(field).toHaveValue('hi');
    const before = await humanState(window);

    // Без вмешательства ввод агента проходит.
    const plain = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'first' });
    expect(plain.isError, plain.text).toBe(false);
    expect(await echoOf(opened, url)).toBe('first');

    if (SERVICE_PAGES) {
      // Человек кликает по пустому месту холста (ниже всех элементов формы): клавиатура — у зеркала.
      await panel.locator('[data-testid="mirror-canvas"]:visible').click({ position: { x: 200, y: 300 } });
      await expect(panel.getByTestId('mirror-keys')).toBeFocused();
      const inMirror = await humanState(window);
      const activity = await watchActivity(electronApp);
      // Ввод длинный (десять шагов по 200 знаков, больше схема не принимает), чтобы клавиша человека пришла посреди него.
      const steps = Array.from({ length: 10 }, () => ({ action: 'type', ref: name, text: 'x'.repeat(200) }));
      const agent = agentTool(opened, lead, 'browser_action', { tab, steps });
      await expect.poll(async () => ((await valueOf()) ?? '').length, { timeout: 20_000 }).toBeGreaterThan('first'.length);
      await window.keyboard.press('Z');
      const busy = await agent;
      expectNoBorrowing(await activity());
      expect(busy.isError, busy.text).toBe(true);
      expect(busy.text).toMatch(/^human_busy:/);
      // `HUMAN_INPUT` из `src/main/browser/agent-ops.ts`.
      expect(busy.text).toContain('The human used the mouse or keyboard on this page while you were acting on it.');
      // Клавиша человека попала в страницу.
      await expect.poll(async () => (await valueOf()) ?? '', { timeout: 10_000 }).toContain('Z');
      expect((await valueOf())?.startsWith('first')).toBe(true);
      // Фокус человека агент не трогал; в Chat его возвращает сам человек.
      expect(await humanState(window)).toEqual(inMirror);
      await expect(field).toHaveValue('hi');
      await field.click();
    } else {
      // Человек жмёт «Z», пока фокус у страницы агента.
      await electronApp.evaluate(({ webContents }, u) => {
        const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview' && c.getURL() === u);
        const host = guest?.hostWebContents;
        const g = globalThis as { __humanKeys?: number; __restoreSend?: () => void };
        g.__humanKeys = 0;
        if (guest === undefined || host === undefined || host === null) return;
        const send = host.send;
        g.__restoreSend = () => { host.send = send; };
        host.send = (channel: string, ...args: unknown[]): void => {
          send.call(host, channel, ...args);
          const event = args[0] as { focus?: unknown } | undefined;
          if (channel !== 'browser:agent-activity' || event?.focus === undefined || g.__humanKeys !== 0) return;
          g.__humanKeys = 1;
          setTimeout(() => {
            guest.sendInputEvent({ type: 'keyDown', keyCode: 'Z' });
            guest.sendInputEvent({ type: 'char', keyCode: 'Z' });
            guest.sendInputEvent({ type: 'keyUp', keyCode: 'Z' });
          }, 100);
        };
      }, url);
      const busy = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: 'second' });
      expect(await electronApp.evaluate(() => {
        const g = globalThis as { __humanKeys?: number; __restoreSend?: () => void };
        g.__restoreSend?.();
        return g.__humanKeys;
      })).toBe(1);
      expect(busy.isError, busy.text).toBe(true);
      expect(busy.text).toMatch(/^human_busy:/);
      expect(busy.text).toContain('nothing of theirs reached the page');
      const value = await valueOf();
      expect(value).not.toContain('Z');
      expect(value?.startsWith('first')).toBe(true);
      // Фокус вернулся человеку: Chat без текста агента, следующие нажатия — в Chat.
      await expect(field).toHaveValue('hi');
      expect(await humanState(window)).toEqual(before);
    }
    await window.keyboard.type('!');
    await expect(field).toHaveValue('hi!');

    // Тишина клавиатуры прошла (`typingIdleMs` = 1 с, ждать нечего, кроме времени) — повтор агента проходит.
    await window.waitForTimeout(1200);
    const retried = await agentTool(opened, lead, 'browser_action', { tab, action: 'type', ref: name, text: '-third' });
    expect(retried.isError, retried.text).toBe(false);
    const after = await valueOf();
    // Клавиша человека: прежний путь её погасил, и «Z» в странице так и нет; на пути страниц сервиса она там.
    if (SERVICE_PAGES) expect(after).toContain('Z');
    else expect(after).not.toContain('Z');
    expect(after?.endsWith('-third')).toBe(true);
    await expect(field).toHaveValue('hi!');
  });

  test('две сессии вводят одновременно, каждая в свою страницу: одалживания фокуса по очереди, текст каждой — в своей странице, фокус человека вернулся в поле комнаты (финальная рецензия B1)', async () => {
    // Обе страницы — в панели комнаты, где обе сессии участники: панель видна, вторая страница скрыта, но человек её видел.
    // Команды уходят в терминалы обеих сессий одним вызовом окна, поэтому операции ввода идут в main одновременно. Порядок
    // просьб окну о фокусе и `end` main видно по `browser:agent-activity` окна (как в тесте D1).
    //
    // Путь страниц сервиса: фокус не одалживается, очередь — на страницу, а не на окно, и обе операции идут параллельно.
    const opened = await openApp();
    const { window, lead, second, roomId, workKey, workId, electronApp } = opened;
    const leadUrl = `${origin}/form?lead`;
    const secondUrl = `${origin}/form?second`;
    const leadTab = await openPage(opened, lead, { url: leadUrl, room: roomId });
    const secondTab = await openPage(opened, second, { url: secondUrl, room: roomId });

    await window.locator(`[data-work-key="${workKey}"]:not([role="tab"]) [data-room-row="${roomId}"] > div`).first().click();
    await expect(window.locator('[data-room-panel]')).toBeVisible();
    const panel = panelOf(window, `room:${roomId}`);
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('tab')).toHaveCount(2);
    for (const index of [1, 0]) {
      await panel.getByRole('tab').nth(index).click();
      await expect(panel.getByRole('tab').nth(index)).toHaveAttribute('aria-selected', 'true');
    }
    const leadName = await refOf(opened, lead, leadTab, 'textbox', 'Name');
    const secondName = await refOf(opened, second, secondTab, 'textbox', 'Name');

    const field = window.locator('[data-room-panel]').getByRole('textbox', { name: 'Message' });
    await field.click();
    await window.keyboard.type('hi');
    await expect(field).toHaveText('hi');
    const before = await humanState(window);

    const activity = SERVICE_PAGES ? await watchActivity(electronApp) : null;
    if (!SERVICE_PAGES) {
      await electronApp.evaluate(({ webContents }, u) => {
        const host = webContents.getAllWebContents().find((c) => c.getType() === 'webview' && c.getURL() === u)?.hostWebContents;
        const g = globalThis as { __focusLog?: string[]; __restoreSend?: () => void };
        g.__focusLog = [];
        if (host === undefined || host === null) return;
        const send = host.send;
        g.__restoreSend = () => { host.send = send; };
        host.send = (channel: string, ...args: unknown[]): void => {
          const event = args[0] as { webContentsId?: number; phase?: string; focus?: unknown } | undefined;
          if (channel === 'browser:agent-activity' && event?.focus !== undefined) g.__focusLog?.push(`${event.phase === 'end' ? 'end' : 'focus'} ${String(event.webContentsId)}`);
          send.call(host, channel, ...args);
        };
      }, leadUrl);
    }

    const logBefore = (await readLines<McpResult>(mcpLog)).length;
    const line = (tab: string, ref: string, text: string): string => `STUB_MCP browser_action ${JSON.stringify({ tab, action: 'type', ref, text, submit: true })}\r`;
    await window.evaluate(
      (inputs) => {
        for (const input of inputs) (globalThis as unknown as Parley).parley.notify('pty.input', input);
      },
      [
        { ref: { projectPath: project, workId, sessionId: lead }, data: line(leadTab, leadName, 'lead-line') },
        { ref: { projectPath: project, workId, sessionId: second }, data: line(secondTab, secondName, 'second-line') },
      ],
    );
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 40_000 }).toBeGreaterThanOrEqual(logBefore + 2);
    const entries = (await readLines<McpResult>(mcpLog)).slice(logBefore);
    for (const session of [lead, second]) {
      const entry = entries.find((item) => item.session === session);
      expect(entry?.tool).toBe('browser_action');
      expect(entry?.isError, entry?.text).toBe(false);
      expect(entry?.text).toContain('pressed Enter');
    }
    if (activity !== null) {
      const events = await activity();
      expectNoBorrowing(events);
      // Параллельно: обе операции начались раньше, чем кончилась первая (прежний путь так не может — одалживания по очереди).
      const edges = events.filter((event) => event.phase === 'start' || event.phase === 'end');
      expect(edges.map((event) => event.phase), JSON.stringify(events)).toEqual(['start', 'start', 'end', 'end']);
      expect(edges[0]?.webContentsId).not.toBe(edges[1]?.webContentsId);
    } else {
      const log = await electronApp.evaluate(() => {
        const g = globalThis as { __focusLog?: string[]; __restoreSend?: () => void };
        g.__restoreSend?.();
        return g.__focusLog ?? [];
      });
      // Одалживания не пересекаются: за просьбой о фокусе одной страницы — её `end`, и только потом просьба другой.
      expect(log, log.join(', ')).toHaveLength(4);
      expect(log[0]?.replace('focus', 'end')).toBe(log[1]);
      expect(log[2]?.replace('focus', 'end')).toBe(log[3]);
      expect(log[0]).not.toBe(log[2]);
    }

    expect(await echoOf(opened, leadUrl)).toBe('lead-line');
    expect(await echoOf(opened, secondUrl)).toBe('second-line');
    await expect(field).toHaveText('hi');
    expect(await humanState(window)).toEqual(before);
    await window.keyboard.type('!');
    await expect(field).toHaveText('hi!');
    expect(await echoOf(opened, leadUrl)).toBe('lead-line');
    expect(await echoOf(opened, secondUrl)).toBe('second-line');
  });

  // Имя сценария — про прежний путь и не меняется; на страницах сервиса ни разу не показанная страница принимает ввод.
  test('скрытая страница, которую человек видел, принимает ввод; ни разу не показанная — tab_hidden (Фокус ревью 2)', async () => {
    const opened = await openApp();
    const { window, lead, roomId } = opened;
    const firstUrl = `${origin}/form?first`;
    const secondUrl = `${origin}/form?second`;
    const first = await openPage(opened, lead, { url: firstUrl, own: true });
    const second = await openPage(opened, lead, { url: secondUrl, own: true });
    const panel = await showPanel(window, lead);
    await expect(panel.getByRole('tab')).toHaveCount(2);

    // Человек видит обе страницы: активна вторая, затем снова первая.
    await panel.getByRole('tab').nth(1).click();
    await expect(panel.getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true');
    await panel.getByRole('tab').nth(0).click();
    await expect(panel.getByRole('tab').nth(0)).toHaveAttribute('aria-selected', 'true');
    const name = await refOf(opened, lead, second, 'textbox', 'Name');

    const field = window.getByTestId('chat-view').getByRole('textbox', { name: 'Message to Claude' });
    await field.click();
    const before = await humanState(window);
    const typed = await agentTool(opened, lead, 'browser_action', { tab: second, action: 'type', ref: name, text: 'hidden-text' });
    expect(typed.isError, typed.text).toBe(false);
    expect(typed.text).toContain('Typed 11 characters');
    expect(await echoOf(opened, secondUrl)).toBe('hidden-text');
    expect(await echoOf(opened, firstUrl)).toBe('');
    await expect(panel.getByRole('tab').nth(0)).toHaveAttribute('aria-selected', 'true');
    expect(await humanState(window)).toEqual(before);
    await window.keyboard.type('x');
    await expect(field).toHaveValue('x');
    expect(first).not.toBe(second);

    // Страница комнаты, чью панель человек не открывал, ни разу не показана. Прежний путь: ввод — tab_hidden, символов нет.
    // Страницу сервиса показывать не нужно: ввод проходит без показа и без фокуса окна.
    const roomUrl = `${origin}/form?room`;
    const roomTab = await openPage(opened, lead, { url: roomUrl, room: roomId });
    await expect(panelOf(window, `room:${roomId}`)).toBeHidden();
    const roomName = await refOf(opened, lead, roomTab, 'textbox', 'Name');
    if (SERVICE_PAGES) {
      const beforeRoom = await humanState(window);
      const activity = await watchActivity(opened.electronApp);
      const accepted = await agentTool(opened, lead, 'browser_action', { tab: roomTab, action: 'type', ref: roomName, text: 'nobody-sees' });
      expectNoBorrowing(await activity());
      expect(accepted.isError, accepted.text).toBe(false);
      expect(accepted.text).toContain('Typed 11 characters');
      expect(await echoOf(opened, roomUrl)).toBe('nobody-sees');
      await expect(panelOf(window, `room:${roomId}`)).toBeHidden();
      expect(await humanState(window)).toEqual(beforeRoom);
      await expect(field).toHaveValue('x');
    } else {
      const refused = await agentTool(opened, lead, 'browser_action', { tab: roomTab, action: 'type', ref: roomName, text: 'nobody-sees' });
      expect(refused.isError, refused.text).toBe(true);
      expect(refused.text).toMatch(/^tab_hidden:/);
      expect(await echoOf(opened, roomUrl)).toBe('');
    }
  });

  test('переходы и устаревшая ссылка: navigate, stale_ref, back (Фокус ревью 8)', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    await showPanel(window, lead);
    const save = await refOf(opened, lead, tab, 'button', 'Save');

    const moved = await agentTool(opened, lead, 'browser_navigate', { tab, url: `${origin}/next` });
    expect(moved.isError, moved.text).toBe(false);
    expect(moved.text).toContain(`Loaded ${tab}`);
    expect(moved.text).toContain('Next page');

    const stale = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: save });
    expect(stale.isError, stale.text).toBe(true);
    expect(stale.text).toMatch(/^stale_ref:/);

    const back = await agentTool(opened, lead, 'browser_navigate', { tab, back: true });
    expect(back.isError, back.text).toBe(false);
    expect(back.text).toContain(`${origin}/form`);
    const tabs = (await agentTool(opened, lead, 'browser_tabs')).text;
    expect(tabs).toContain(`${tab}  your chat  ${origin}/form`);
  });

  test('размер: пресет mobile-m ставит 375 × 812 и подпись у человека, fit снимает эмуляцию', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);

    const resized = await agentTool(opened, lead, 'browser_resize', { tab, preset: 'mobile-m' });
    expect(resized.isError, resized.text).toBe(false);
    await expect.poll(() => pageEval<number>(electronApp, url, 'innerWidth')).toBe(375);
    await expect(panel.getByTestId('viewport-label')).toContainText('375 × 812');

    const fit = await agentTool(opened, lead, 'browser_resize', { tab, fit: true });
    expect(fit.isError, fit.text).toBe(false);
    await expect.poll(() => pageEval<number>(electronApp, url, 'innerWidth')).toBeGreaterThan(375);
    await expect(panel.getByTestId('viewport-label')).toHaveCount(0);
  });

  test('занятость: при Annotate действие — human_busy, метка не добавлена, чтение работает', async () => {
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/form`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = await showPanel(window, lead);
    const save = await refOf(opened, lead, tab, 'button', 'Save');

    const annotate = panel.getByRole('button', { name: 'Annotate' });
    await annotate.click();
    await expect(annotate).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => pageWorldEval(electronApp, url, PICK_WORLD_ID, 'globalThis.__parleyAnnotate?.waiting() === true')).toBe(true);

    const busy = await agentTool(opened, lead, 'browser_action', { tab, action: 'click', ref: save });
    expect(busy.isError, busy.text).toBe(true);
    expect(busy.text).toMatch(/^human_busy:/);
    expect(await pageWorldEval(electronApp, url, PICK_WORLD_ID, 'globalThis.__parleyAnnotate?.count() ?? 0')).toBe(0);
    const read = await agentTool(opened, lead, 'browser_console', { tab });
    expect(read.isError, read.text).toBe(false);
  });

  test('Stop и «Pause agents» посреди wait_for: операция оборвана, панель на паузе, «Resume agents» её снимает (Фокус ревью 8)', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const tab = await openPage(opened, lead, { url: `${origin}/form`, own: true });
    const panel = await showPanel(window, lead);

    // Stop на значке агента.
    const pending = agentTool(opened, lead, 'browser_wait_for', { tab, text: 'Never' });
    const badge = panel.getByTestId('agent-badge');
    await expect(badge).toBeVisible({ timeout: 15_000 });
    await badge.getByRole('button', { name: 'Stop' }).click();
    const stopped = await pending;
    expect(stopped.isError, stopped.text).toBe(true);
    expect(stopped.text).toMatch(/^access_denied:/);
    expect(stopped.text).toContain('paused by the human');
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
    const after = await agentTool(opened, lead, 'browser_console', { tab });
    expect(after.isError, after.text).toBe(true);
    expect(after.text).toMatch(/^access_denied:/);

    const toggle = async (item: string): Promise<void> => {
      await panel.getByRole('button', { name: 'More browser actions' }).click();
      await window.getByRole('menuitem', { name: item }).click();
    };
    await toggle('Resume agents');
    await expect(panel).not.toHaveAttribute('data-agents-paused', 'true');
    const resumed = await agentTool(opened, lead, 'browser_console', { tab });
    expect(resumed.isError, resumed.text).toBe(false);

    // «Pause agents» из меню «⋯» посреди ожидания.
    const waiting = agentTool(opened, lead, 'browser_wait_for', { tab, text: 'Never' });
    await expect(badge).toBeVisible({ timeout: 15_000 });
    await toggle('Pause agents');
    const paused = await waiting;
    expect(paused.isError, paused.text).toBe(true);
    expect(paused.text).toMatch(/^access_denied:/);
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
  });
});
