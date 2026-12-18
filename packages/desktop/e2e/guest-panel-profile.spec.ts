import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { readStoredMapE2E, replaceStoredMapE2E, withoutLettersE2E } from './stored-map.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Профиль панели гостевой сессии (план гостевых сессий, G46) на настоящем Electron: страницы панели — в своём непостоянном
 * профиле, куки не пересекаются с `persist:harnas-browser`, Select и Annotate владельца работают, инструменты агента недоступны,
 * завершение гостя выгружает страницы. Признак гостевой сессии тест ставит в карту своего временного дома.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

type Parley = {
  parley: {
    call: (method: string, params: unknown) => Promise<unknown>;
    notify: (method: string, params: unknown) => void;
    browser: { openDevTools(webContentsId: number): Promise<void>; pageOpen(workKey: string, owner: string, page: { id: string; url: string }): Promise<{ ok: boolean }> };
  };
};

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

/** Кнопка (20, 20, 120×40) и подфрейм другого сайта: защита гостевого профиля подключается и к нему. */
const page = (port: number): string => `<!doctype html><title>Guest panel</title>
<style>body { margin: 0; } #go { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; }
iframe { position: absolute; left: 20px; top: 100px; width: 300px; height: 100px; }</style>
<button id="go">Go</button><iframe src="http://localhost:${port}/frame"></iframe>`;

const view = (electronApp: ElectronApplication, url: string): Promise<{ shared: boolean; persistent: boolean; id: number } | null> =>
  electronApp.evaluate(({ webContents, session }, address) => {
    const found = webContents.getAllWebContents().find((item) => item.getURL() === address);
    if (found === undefined) return null;
    return { shared: found.session === session.fromPartition('persist:harnas-browser'), persistent: found.session.isPersistent(), id: found.id };
  }, url);

const inPage = (electronApp: ElectronApplication, url: string, code: string): Promise<unknown> =>
  electronApp.evaluate(
    async ({ webContents }, [address, script]) => webContents.getAllWebContents().find((item) => item.getURL() === address)?.executeJavaScript(script as string) ?? null,
    [url, code] as const,
  );

test.describe('панель гостевой сессии: отдельный профиль (G46)', () => {
  test.setTimeout(180_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('guest-panel');
    project = await makeTempProject('guest-panel');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      const port = (server.address() as AddressInfo).port;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(req.url === '/frame' ? '<p>frame</p>' : page(port));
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

  test('куки отдельно, Select и Annotate работают, инструменты агента недоступны, завершение выгружает страницу', async () => {
    const electronApp = await electron.launch({
      args: [mainEntry, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
      env: {
        ...process.env,
        PARLEY_HOME: home,
        PARLEY_CLAUDE_BIN: stubAgent,
        PARLEY_CODEX_BIN: path.join(home, 'no-codex'),
        PARLEY_GLM_BIN: path.join(home, 'no-glm'),
        PARLEY_TERMINAL_RENDERER: 'dom',
        STUB_BRACKETED: '1',
        STUB_MCP_LOG: mcpLog,
        PARLEY_SKIP_VERSION_PROBE: '',
        PARLEY_SERVICE_PAGES: '1',
      },
    });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    await call(window, 'wake.pause', {});
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-guest-panel', goal: '' });
    const lead = (await call<{ ref: { sessionId: string } }>(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'lead', task: '', parent: null })).ref.sessionId;
    const workKey = `${project} ${workId}`;
    const row = window.locator(`[data-work-key="${workKey}"] [data-session-id="${lead}"]`);
    await row.click();
    await expect(row).not.toContainText('not started', { timeout: 20_000 });
    await window.waitForTimeout(800);

    const mark = (state: 'prepared' | 'closed'): void => {
      const map = readStoredMapE2E(home, project, workId);
      const sessions = map.sessions.map((session) => (session.id === lead ? { ...session, guest: { state } } : session));
      replaceStoredMapE2E(home, project, workId, { ...withoutLettersE2E(map), sessions });
    };
    // Ввод с клавиатуры в гостевую сессию закрыт, поэтому вызовы агента ставятся в очередь заглушки заранее.
    const url = `${origin}/panel`;
    const calls = JSON.stringify([['browser_open', { url, own: true }], ['browser_tabs', {}]]);
    await window.evaluate(
      ([ref, data]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data }),
      [{ projectPath: project, workId, sessionId: lead }, `STUB_MCP_LATER 8000 ${calls}\r`] as const,
    );
    await window.waitForTimeout(1500);
    mark('prepared');
    await expect(row.getByLabel('Guest session')).toBeVisible({ timeout: 20_000 });

    await electronApp.evaluate(async ({ session }, address) => {
      await session.fromPartition('persist:harnas-browser').cookies.set({ url: address, name: 'main', value: '1' });
    }, url);
    const opened = await window.evaluate(
      ([key, owner, address]) => (globalThis as unknown as Parley).parley.browser.pageOpen(key, owner, { id: 'bp-aaaaaa', url: address }),
      [workKey, `session:${lead}`, url] as const,
    );
    expect(opened.ok).toBe(true);
    const panel = window.locator(`[data-testid="browser-panel"][data-panel-owner="session:${lead}"]`);
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    const canvas = panel.locator('[data-testid="mirror-canvas"]:visible');
    await expect(canvas).toHaveCount(1, { timeout: 20_000 });
    await expect(panel.getByRole('button', { name: 'Select' })).toBeEnabled({ timeout: 20_000 });
    await expect.poll(() => inPage(electronApp, url, 'document.readyState'), { timeout: 20_000 }).toBe('complete');

    // Свой непостоянный профиль; куки основного браузера и панели не видят друг друга.
    const first = await view(electronApp, url);
    expect(first).toMatchObject({ shared: false, persistent: false });
    expect(await inPage(electronApp, url, 'document.cookie')).toBe('');
    await inPage(electronApp, url, "document.cookie = 'panel=1; max-age=600'");
    expect(await inPage(electronApp, url, 'document.cookie')).toBe('panel=1');
    const mainNames = await electronApp.evaluate(
      async ({ session }, address) => (await session.fromPartition('persist:harnas-browser').cookies.get({ url: address })).map((cookie) => cookie.name),
      url,
    );
    expect(mainNames).toEqual(['main']);
    // Защита не оставила чужой подфрейм стоять на старте.
    await expect.poll(
      () => electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)?.mainFrame.framesInSubtree.length ?? 0, first!.id),
      { timeout: 20_000 },
    ).toBe(2);

    // Отсоединение отладчика закрывает страницу временного профиля: DevTools не должны его отсоединять.
    await window.evaluate((id) => (globalThis as unknown as Parley).parley.browser.openDevTools(id), first!.id);
    const devTools = (): Promise<boolean> => electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)?.isDevToolsOpened() === true, first!.id);
    await expect.poll(devTools, { timeout: 20_000 }).toBe(true);
    await window.waitForTimeout(1500);
    expect((await view(electronApp, url))?.id).toBe(first!.id);
    expect(await electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)?.debugger.isAttached(), first!.id)).toBe(true);
    await electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)?.closeDevTools(), first!.id);
    await expect.poll(devTools, { timeout: 20_000 }).toBe(false);

    // Инструменты владельца: выбор элемента и аннотация пишут файл-контекст и снимок. Чат гостевой сессии эти черновики
    // пока не показывает (не G46), поэтому проверяются файлы.
    const saved = async (): Promise<string[]> => (await readdir(path.join(home, 'desktop', 'drops', 'context')).catch(() => [] as string[])).sort();
    const armed = async (): Promise<void> => window.waitForTimeout(700);
    await panel.getByRole('button', { name: 'Select' }).click();
    await expect(panel.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true');
    await armed();
    await canvas.click({ position: { x: 80, y: 40 } });
    await expect.poll(async () => (await saved()).map((name) => path.extname(name)), { timeout: 20_000 }).toEqual(['.md', '.png']);

    const annotate = panel.getByRole('button', { name: 'Annotate' });
    await annotate.click();
    await expect(annotate).toHaveAttribute('aria-pressed', 'true');
    await armed();
    await canvas.click({ position: { x: 80, y: 40 } });
    const comment = window.getByRole('textbox', { name: 'Comment for annotation 1' });
    await expect(comment).toBeFocused({ timeout: 20_000 });
    await comment.fill('Make it green');
    await comment.press('Enter');
    await panel.getByTestId('annotation-tray').getByRole('button', { name: 'Add to chat' }).click();
    await expect.poll(async () => (await saved()).length, { timeout: 20_000 }).toBe(4);
    await expect(panel.getByTestId('annotation-tray')).toHaveCount(0);

    // Агенту гостевой сессии панель закрыта.
    await expect.poll(async () => (await readLines<McpResult>(mcpLog)).length, { timeout: 40_000 }).toBeGreaterThanOrEqual(2);
    const [opening, listing] = await readLines<McpResult>(mcpLog);
    // Первым отказывает сам Host: инструменты Parley гостевой сессии недоступны, до Desktop вызов не доходит. Отказ
    // Desktop (`GUEST_PANEL`) — второй барьер, его держат юнит-тесты `service-ops`.
    for (const answer of [opening!, listing!]) {
      expect(answer.isError, answer.text).toBe(true);
      expect(answer.text).toContain('Parley tools are unavailable to guest sessions.');
    }

    // Завершение гостя закрывает профиль: прежней страницы нет, новая (если панель её подняла) — без прежних кук.
    mark('closed');
    await expect.poll(async () => (await view(electronApp, url))?.id ?? null, { timeout: 20_000 }).not.toBe(first!.id);
  });
});
