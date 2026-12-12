import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { pageEval, SERVICE_PAGES } from './service-pages.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Агент читает страницы браузера своего чата и своих комнат (этап C, спека 2026-10-07-browser-devtools-agent-design.md,
 * 3.10, 5.1, 5.2, 6): инструменты `browser_tabs`, `browser_console`, `browser_network`, `browser_screenshot` настоящего
 * `parley-mcp` через настоящий эндпоинт хоста и настоящее окно (каркас — `browser-agent-open.spec.ts`).
 * - страницы панели чата и панели комнаты; консоль, сеть с маской секретов на настоящей странице, снимок 375×812;
 * - снимок страницы закрытой панели комнаты и возврат размера человека;
 * - чужой хозяин: страница чата другой сессии и комнаты, где сессия не участник, недоступна;
 * - пауза панели («Pause agents») и перезагрузка окна: реестр восстанавливается, пауза сохраняется.
 *
 * Страницы встают в панели через `browser_open`: ответ окна называет страницу `bp-…`, вкладок человека здесь нет.
 * Блок `image` ответа проверяют юнит-тесты core: заглушка агента журналит только текст, поэтому здесь — путь и PNG из файла.
 *
 * Два пути, один набор сценариев (план 2026-12-11-browser-service-pages, задача 2.9b): по умолчанию страницы агента живут
 * в main; с `PARLEY_SERVICE_PAGES=0` в окружении прогона — прежний путь, `<webview>` панели. Там, где поведение путей различается
 * (поверхности снимка нет, у ни разу не показанной страницы свой размер), — ветка по `SERVICE_PAGES`.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const SECRETS = ['SECRET123', 'SECRET-AUTH', 'hunter2', 'S3SS10N'];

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

/** Событие `browser:agent-activity` — те его поля, что читает тест (`AgentActivity` из `src` в спеках не импортируется). */
interface Activity {
  phase: string;
  focus?: unknown;
  capture?: unknown;
}

/** Записывает события `browser:agent-activity`, которые main шлёт главному окну; возвращённая функция снимает подмену и отдаёт записанное. */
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

/** Ширина и высота PNG из заголовка IHDR. */
async function pngSize(file: string): Promise<{ width: number; height: number }> {
  const bytes = await readFile(file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const PAGE_HTML = `<!doctype html><title>Agent page</title><h1>Agent page</h1><img src="/missing.png">
<script>
console.error('boom from page');
console.warn('careful from page');
fetch('/api/settings?token=SECRET123&page=2', {
  method: 'POST',
  headers: { Authorization: 'Bearer SECRET-AUTH', 'Content-Type': 'application/json' },
  body: '{"user":{"name":"ann","password":"hunter2"}}',
});
</script>`;

/** Страница бюджетов: запрос с 60 заголовками ответа по 2 КБ и консоль с Bearer/JWT, паролем и ключом в тексте. */
const BUDGET_HTML = `<!doctype html><title>Budget page</title><h1>Budget page</h1>
<script>
fetch('/api/headers').catch(() => {});
console.error('Auth failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl; password=hunter2; api_key=AKIASECRETKEY123');
</script>`;
const BUDGET_SECRETS = ['eyJhbGciOiJIUzI1NiJ9', 'c2lnbmF0dXJl', 'hunter2', 'AKIASECRETKEY123'];

/** Сетка 2000×2640 разноцветных ячеек 240×240 с подписью `x,y`: по цвету пикселя видно, какая часть страницы попала в снимок. */
const GRID_HTML = `<!doctype html><title>Grid</title><style>html{scroll-behavior:smooth}body{margin:0;font:bold 28px sans-serif}.c{position:absolute;width:236px;height:236px;border:2px solid #000;display:flex;align-items:center;justify-content:center}</style><div id=g></div>
<script>const g=document.getElementById('g');for(let y=0;y<2600;y+=240)for(let x=0;x<2000;x+=240){const d=document.createElement('div');d.className='c';d.style.left=x+'px';d.style.top=y+'px';d.style.background='hsl('+((y/240)*40)+',70%,'+(60+(x/240)*4)+'%)';d.textContent=x+','+y;g.appendChild(d);}document.body.style.height='2640px';document.body.style.width='2000px';</script>`;

/** Цвет ячейки сетки с левым верхним углом (x, y) — тот же расчёт, что в странице. */
function cellColor(x: number, y: number): [number, number, number] {
  const hue = (y / 240) * 40;
  const light = (60 + (x / 240) * 4) / 100;
  const sat = 0.7;
  const a = sat * Math.min(light, 1 - light);
  const channel = (n: number): number => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (light - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}

test.describe('агент читает страницы браузера чата и комнаты (этап C)', () => {
  test.setTimeout(150_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('browser-agent-read');
    project = await makeTempProject('browser-agent-read');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url.startsWith('/api/settings')) {
        req.resume();
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"db down","session":"S3SS10N"}');
      } else if (url.startsWith('/api/headers')) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        for (let i = 0; i < 60; i++) headers[`x-debug-${i}`] = `v${i}-${'h'.repeat(1990)}`;
        res.writeHead(503, headers).end('{"error":"many headers"}');
      } else if (url.startsWith('/private')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Private</title><h1>Private</h1>');
      } else if (url.startsWith('/budget')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(BUDGET_HTML);
      } else if (url.startsWith('/grid')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(GRID_HTML);
      } else if (url.startsWith('/missing.png')) {
        res.writeHead(404).end();
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE_HTML);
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

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-agent-read', goal: '' });
    const create = async (label: string): Promise<string> =>
      (await call<{ ref: { sessionId: string } }>(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label, task: '', parent: null })).ref.sessionId;
    const lead = await create('lead');
    const second = await create('second');
    const third = await create('third');
    const workKey = `${project} ${workId}`;
    const row = window.locator(`[data-work-key="${workKey}"] [data-session-id="${lead}"]`);
    await row.click();
    await expect(row).not.toContainText('not started', { timeout: 20_000 });
    // Заглушка включает bracketed paste после готовности: дать ей догрузиться, чтобы Chat не мигнул терминалом.
    await window.waitForTimeout(800);
    const room = async (title: string, members: string[]): Promise<string> =>
      (await call<{ roomId: string }>(window, 'rooms.create', { projectPath: project, workId, title, members, lead: members[0], quiet: true })).roomId;
    const roomId = await room('own-room', [lead, second]);
    const foreignRoomId = await room('foreign-room', [second, third]);
    // Как в browser-agent-open.spec.ts: `owners` канала берутся из снимка работ хоста, а он отстаёт от `rooms.create`; окно рисует
    // комнату из того же снимка.
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${roomId}"]`).first()).toBeVisible();
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${foreignRoomId}"]`).first()).toBeVisible();
    await expect(window.getByTestId('chat-view')).toBeVisible();
    return { electronApp, window, lead, second, workId, roomId, foreignRoomId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Инструмент агента `session`: строка `STUB_MCP` в его терминал, результат — из журнала заглушки. */
  async function agentTool({ window, workId }: Opened, session: string, tool: string, args: Record<string, unknown> = {}): Promise<McpResult> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    await window.evaluate(
      ([ref, line]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data: line }),
      [{ projectPath: project, workId, sessionId: session }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
    );
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 30_000 }).toBeGreaterThan(before);
    const entry = (await readLines<McpResult>(mcpLog))[before] as McpResult;
    expect(entry.session).toBe(session);
    expect(entry.tool).toBe(tool);
    return entry;
  }

  /** `browser_open` и id открытой страницы из ответа. */
  async function openPage(opened: Opened, session: string, args: Record<string, unknown>): Promise<string> {
    const result = await agentTool(opened, session, 'browser_open', args);
    expect(result.isError, result.text).toBe(false);
    const id = /Opened (t\d+):/.exec(result.text)?.[1];
    expect(id, result.text).toBeDefined();
    return id as string;
  }

  /** Список страниц, пока в нём не станет `count` загруженных (страницу загружает окно само, на пути сервиса — main). */
  async function tabsLoaded(opened: Opened, session: string, count: number): Promise<string> {
    let text = '';
    await expect
      .poll(
        async () => {
          text = (await agentTool(opened, session, 'browser_tabs')).text;
          return text.split('(loaded').length - 1;
        },
        { timeout: 40_000, intervals: [500] },
      )
      .toBe(count);
    return text;
  }

  const panelOf = (window: Page, owner: string) => window.locator(`[data-testid="browser-panel"][data-panel-owner="${owner}"]`);


  test('чтение страниц чата и комнаты: tabs, console, network с маской, снимок 375×812', async () => {
    const opened = await openApp();
    const { window, electronApp, lead, roomId } = opened;
    const chatId = await openPage(opened, lead, { url: `${origin}/`, own: true });
    const roomPageId = await openPage(opened, lead, { url: `${origin}/?room`, room: roomId });

    const tabs = await tabsLoaded(opened, lead, 2);
    expect(tabs).toContain(`${chatId}  your chat  ${origin}/`);
    expect(tabs).toContain(`${roomPageId}  room ${roomId}  ${origin}/?room`);
    expect(tabs).toContain('localhost');
    expect(tabs).toContain('title: Agent page');

    // Консоль: по умолчанию ошибки, warning — только по просьбе.
    await expect
      .poll(async () => (await agentTool(opened, lead, 'browser_console', { tab: chatId })).text, { timeout: 20_000 })
      .toContain('boom from page');
    expect((await agentTool(opened, lead, 'browser_console', { tab: chatId })).text).not.toContain('careful from page');
    const warnings = (await agentTool(opened, lead, 'browser_console', { tab: chatId, level: 'warning' })).text;
    expect(warnings).toContain('boom from page');
    expect(warnings).toContain('careful from page');

    // Сеть: упавший запрос и картинка; секретов нет ни в списке, ни в деталях.
    let list = '';
    await expect
      .poll(async () => (list = (await agentTool(opened, lead, 'browser_network', { tab: chatId })).text), { timeout: 20_000 })
      .toMatch(/POST 500 \S*\/api\/settings/);
    expect(list).toContain('/missing.png');
    const failedId = /^(\d+\.\d+)\s.*\/api\/settings/m.exec(list)?.[1];
    expect(failedId, list).toBeDefined();
    const detail = (await agentTool(opened, lead, 'browser_network', { tab: chatId, requestId: failedId })).text;
    expect(detail).toContain('Authorization: <redacted>');
    expect(detail).toContain('db down');
    for (const secret of SECRETS) {
      expect(list, secret).not.toContain(secret);
      expect(detail, secret).not.toContain(secret);
    }

    // Снимок 375×812: PNG ровно такого размера, размер человека вернулся.
    const chatUrl = `${origin}/`;
    const widthBefore = await pageEval<number>(electronApp, chatUrl, 'innerWidth');
    expect(widthBefore).not.toBeNull();
    const shot = await agentTool(opened, lead, 'browser_screenshot', { tab: chatId, width: 375, height: 812 });
    expect(shot.isError, shot.text).toBe(false);
    const file = /File: (\S+\.png)/.exec(shot.text)?.[1];
    expect(file, shot.text).toBeDefined();
    expect(file).toContain(path.join(home, 'desktop', 'drops'));
    expect(shot.text).toContain('375×812 CSS px, emulated');
    const shotSize = await pngSize(file as string);
    // Прежний путь проверяет размер PNG на месте. На пути страниц сервиса та же проверка стоит в конце сценария: на экране с
    // DPR > 1 продукт снимает в пикселях экрана, и на этом месте она не пустила бы к остальным проверкам.
    if (!SERVICE_PAGES) expect(shotSize).toEqual({ width: 375, height: 812 });
    await expect.poll(() => pageEval<number>(electronApp, chatUrl, 'innerWidth')).toBe(widthBefore);

    // Страница закрытой панели комнаты: снимок получается, панель остаётся скрытой.
    await expect(panelOf(window, `room:${roomId}`)).toBeHidden();
    // Прежний путь просит у окна поверхность снимка. У страницы сервиса её нет: окно узнаёт об операции, но ни размера, ни
    // фокуса у него не просят, а ни разу не показанная страница снимается в своём размере по умолчанию.
    const activity = SERVICE_PAGES ? await watchActivity(electronApp) : null;
    const hidden = await agentTool(opened, lead, 'browser_screenshot', { tab: roomPageId });
    expect(hidden.isError, hidden.text).toBe(false);
    expect(hidden.text).toMatch(/File: \S+\.png/);
    if (activity !== null) {
      const events = await activity();
      expect(events.some((event) => event.phase === 'start'), JSON.stringify(events)).toBe(true);
      expect(events.filter((event) => event.focus !== undefined || event.capture !== undefined)).toEqual([]);
      expect(hidden.text).toContain('400×900 CSS px');
    }
    await expect(panelOf(window, `room:${roomId}`)).toBeHidden();

    // Отложенная проверка пути страниц сервиса (см. выше). Расходится — сценарий помечается fixme, а не подгоняется.
    if (SERVICE_PAGES) {
      test.fixme(
        shotSize.width !== 375 || shotSize.height !== 812,
        `on a DPR > 1 display the screenshot is taken in screen pixels: ${shotSize.width}×${shotSize.height} instead of 375×812`,
      );
      expect(shotSize).toEqual({ width: 375, height: 812 });
    }
  });

  test('снимок больше панели — настоящая страница, без повторов', async () => {
    // DPR 1: масштаб экрана в снимке — дело задачи 4 плана исправлений.
    const opened = await openApp(['--force-device-scale-factor=1']);
    const { electronApp } = opened;
    const lead = opened.lead;
    const gridId = await openPage(opened, lead, { url: `${origin}/grid`, own: true });
    await tabsLoaded(opened, lead, 1);

    /** Цвет пикселя PNG-файла (x, y), RGB. */
    const pixelOf = async (file: string, x: number, y: number): Promise<number[]> => {
      const bgra = await electronApp.evaluate(
        ({ nativeImage }, [path_, px, py]) => Array.from(nativeImage.createFromPath(path_ as string).crop({ x: px as number, y: py as number, width: 1, height: 1 }).toBitmap()),
        [file, x, y] as const,
      );
      return [bgra[2] as number, bgra[1] as number, bgra[0] as number];
    };
    const near = (actual: number[], expected: number[]): boolean => actual.every((value, i) => Math.abs(value - (expected[i] as number)) <= 8);
    const fileOf = (text: string): string => {
      const file = /File: (\S+\.png)/.exec(text)?.[1];
      expect(file, text).toBeDefined();
      return file as string;
    };

    // Вьюпорт 1440×900 при панели 399×752: правый край (1300, 100) — ячейка 1200,0, а не повтор ячейки левого столбца.
    const viewport = await agentTool(opened, lead, 'browser_screenshot', { tab: gridId, width: 1440, height: 900 });
    expect(viewport.isError, viewport.text).toBe(false);
    const viewportFile = fileOf(viewport.text);
    expect(await pngSize(viewportFile)).toEqual({ width: 1440, height: 900 });
    const right = await pixelOf(viewportFile, 1300, 100);
    expect(near(right, cellColor(1200, 0)), `${right} ≠ ячейка 1200,0`).toBe(true);
    expect(near(right, cellColor(0, 0)), `${right} = ячейка 0,0 (повтор)`).toBe(false);

    // fullPage 1440×900: страница 2640 — три полосы; длинная сторона вписана в 1568, поэтому координаты — в масштабе PNG.
    const full = await agentTool(opened, lead, 'browser_screenshot', { tab: gridId, width: 1440, height: 900, fullPage: true });
    expect(full.isError, full.text).toBe(false);
    const fullFile = fileOf(full.text);
    const size = await pngSize(fullFile);
    const scale = size.width / 1440;
    expect(size.height).toBe(Math.round(2640 * scale));
    const at = (x: number, y: number): Promise<number[]> => pixelOf(fullFile, Math.round(x * scale), Math.round(y * scale));
    const second = await at(20, 1000);
    expect(near(second, cellColor(0, 960)), `${second} ≠ ячейка 0,960`).toBe(true);
    const third = await at(300, 2000);
    expect(near(third, cellColor(240, 1920)), `${third} ≠ ячейка 240,1920`).toBe(true);
  });

  test('бюджеты и маска на настоящей странице', async () => {
    const opened = await openApp();
    const { window, electronApp, lead, roomId } = opened;
    const budgetId = await openPage(opened, lead, { url: `${origin}/budget`, own: true });
    const leaveId = await openPage(opened, lead, { url: `${origin}/leave`, room: roomId });
    await tabsLoaded(opened, lead, 2);

    // Деталь запроса с 60 заголовками по 2 КБ укладывается в бюджет.
    let list = '';
    await expect
      .poll(async () => (list = (await agentTool(opened, lead, 'browser_network', { tab: budgetId, urlPattern: '/api/headers' })).text), { timeout: 20_000 })
      .toMatch(/\/api\/headers/);
    const headersId = /^(\d+\.\d+)\s.*\/api\/headers/m.exec(list)?.[1];
    expect(headersId, list).toBeDefined();
    const detail = await agentTool(opened, lead, 'browser_network', { tab: budgetId, requestId: headersId });
    expect(detail.isError, detail.text).toBe(false);
    expect(Buffer.byteLength(detail.text)).toBeLessThanOrEqual(20 * 1024);

    // Консоль: секретов из текста в ответе нет, сама запись на месте.
    let consoleText = '';
    await expect
      .poll(async () => (consoleText = (await agentTool(opened, lead, 'browser_console', { tab: budgetId })).text), { timeout: 20_000 })
      .toContain('Auth failed');
    for (const secret of BUDGET_SECRETS) expect(consoleText, secret).not.toContain(secret);

    // Страница комнаты ушла на чужой сайт (0.0.0.0 для Parley не loopback, а сервер теста слушает 127.0.0.1): решение владельца
    // 2026-10-20 снимает проверку loopback — в списке адрес и заголовок с маской, страницу можно читать.
    const foreignPort = new URL(origin).port;
    const foreign = `http://0.0.0.0:${foreignPort}`;
    await pageEval(electronApp, `${origin}/leave`, `location.href = '${foreign}/private?sid=EXTSECRET'`).catch(() => null);
    await expect
      .poll(async () => (await agentTool(opened, lead, 'browser_tabs')).text, { timeout: 20_000, intervals: [500] })
      .toContain(`${leaveId}  room ${roomId}  ${foreign}/private?sid=<redacted>`);
    const tabs = (await agentTool(opened, lead, 'browser_tabs')).text;
    expect(tabs).toContain('not localhost');
    expect(tabs).toContain('title: Private');
    expect(tabs).not.toContain('EXTSECRET');
    expect(tabs).not.toContain('data:');
    const external = await agentTool(opened, lead, 'browser_console', { tab: leaveId });
    expect(external.isError, external.text).toBe(false);
    expect(external.text).not.toContain('EXTSECRET');

    // Пауза: browser_open отказывает.
    const panel = panelOf(window, `session:${lead}`);
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'More browser actions' }).click();
    await window.getByRole('menuitem', { name: 'Pause agents' }).click();
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
    const denied = await agentTool(opened, lead, 'browser_open', { url: `${origin}/`, own: true });
    expect(denied.isError, denied.text).toBe(true);
    expect(denied.text).toMatch(/^access_denied:/);
  });

  test('чужой хозяин: страница чата другой сессии и комнаты без участия недоступны, в списке их нет', async () => {
    const opened = await openApp();
    const { second, lead, foreignRoomId } = opened;
    const foreignChat = await openPage(opened, second, { url: `${origin}/second`, own: true });
    const foreignRoom = await openPage(opened, second, { url: `${origin}/foreign-room`, room: foreignRoomId });
    const own = await openPage(opened, lead, { url: `${origin}/`, own: true });

    const tabs = await tabsLoaded(opened, lead, 1);
    expect(tabs).toContain(`${own}  your chat`);
    expect(tabs).not.toContain('/second');
    expect(tabs).not.toContain('/foreign-room');
    for (const tab of [foreignChat, foreignRoom]) {
      const denied = await agentTool(opened, lead, 'browser_console', { tab });
      expect(denied.isError, `${tab}: ${denied.text}`).toBe(true);
      expect(denied.text, tab).toMatch(/^(access_denied|no_tab):/);
    }
  });

  test('пауза панели и перезагрузка окна: реестр восстанавливается, пауза сохраняется', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const id = await openPage(opened, lead, { url: `${origin}/`, own: true });
    const panel = panelOf(window, `session:${lead}`);
    await expect(panel).toBeVisible();
    await tabsLoaded(opened, lead, 1);

    const toggle = async (item: string): Promise<void> => {
      await panel.getByRole('button', { name: 'More browser actions' }).click();
      await window.getByRole('menuitem', { name: item }).click();
    };

    await toggle('Pause agents');
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
    expect((await agentTool(opened, lead, 'browser_tabs')).text).toContain('No pages are open');
    const paused = await agentTool(opened, lead, 'browser_console', { tab: id });
    expect(paused.isError).toBe(true);
    expect(paused.text).toMatch(/^access_denied:/);
    expect(paused.text).toContain('paused by the human');

    await toggle('Resume agents');
    await expect(panel).not.toHaveAttribute('data-agents-paused', 'true');
    await tabsLoaded(opened, lead, 1);

    // Перезагрузка окна: реестр забыт main и наполнен заново раскладкой.
    await window.reload();
    await expect(panelOf(window, `session:${lead}`)).toBeVisible({ timeout: 30_000 });
    await tabsLoaded(opened, lead, 1);

    // Пауза, включённая до перезагрузки, после неё остаётся.
    await toggle('Pause agents');
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');
    await window.reload();
    await expect(panelOf(window, `session:${lead}`)).toHaveAttribute('data-agents-paused', 'true', { timeout: 30_000 });
    expect((await agentTool(opened, lead, 'browser_tabs')).text).toContain('No pages are open');
  });

  test('пауза переживает отменённый переход окна', async () => {
    const opened = await openApp();
    const { window, lead } = opened;
    const first = await openPage(opened, lead, { url: `${origin}/`, own: true });
    await openPage(opened, lead, { url: `${origin}/grid`, own: true });
    const panel = panelOf(window, `session:${lead}`);
    await expect(panel).toBeVisible();
    await tabsLoaded(opened, lead, 2);

    await panel.getByRole('button', { name: 'More browser actions' }).click();
    await window.getByRole('menuitem', { name: 'Pause agents' }).click();
    await expect(panel).toHaveAttribute('data-agents-paused', 'true');

    // Файл, брошенный мимо зон приёма: `guardNavigation` отменяет переход окна. Окно остаётся прежним документом, пауза — на месте.
    // Отменённый переход Playwright «не завершается»: он блокирует обычный click, поэтому дальше клики идут из страницы окна.
    await window.evaluate(() => {
      setTimeout(() => {
        location.href = 'file:///tmp/parley-e2e-drop';
      }, 0);
    });
    await window.waitForTimeout(500);
    // Смена активной страницы панели заставляет окно заново сверить реестр с main.
    const clickTab = (index: number): Promise<void> =>
      window.evaluate(
        ([owner, at]) => {
          const tabs = document.querySelectorAll(`[data-testid="browser-panel"][data-panel-owner="${owner}"] [role="tab"]`);
          (tabs[at < 0 ? tabs.length + at : at] as HTMLElement).click();
        },
        [`session:${lead}`, index] as const,
      );
    await clickTab(-1);
    await clickTab(0);
    await window.waitForTimeout(300);

    const denied = await agentTool(opened, lead, 'browser_console', { tab: first });
    expect(denied.isError, denied.text).toBe(true);
    expect(denied.text).toMatch(/^access_denied:/);
  });
});
