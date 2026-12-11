import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Вид «Chat» вкладки сессии (план 2026-10-01, Task 3). Вид доступен только при известной версии
 * `claude` не ниже порога ленты, а в E2E проба версий выключена (`global-setup.ts`) — этот спек её
 * включает (`PARLEY_SKIP_VERSION_PROBE: ''`; хост сверяет с '1'). Проба зовёт `--version` у каждой
 * команды реестра: `claude` и `codex` — стабы (`2.1.286 (Claude Code)` и `codex-cli 0.44.0`), у `glm`
 * — несуществующий путь (проба даёт null): настоящие CLI в E2E не запускаются никогда.
 *
 * Хост хуков ленты стабу не пишет, поэтому лента берётся севом из журнала: в корень истории прогона
 * (`PARLEY_CLAUDE_PROJECTS_DIR`) кладётся синтетический журнал правок с `providerSessionId` сессии,
 * индекс логов хоста подхватывает его наблюдателем, и снимок ленты сеет из него промпты, вызовы
 * `Write`/`Edit` с диффом и текст ответа.
 *
 * Стаб — в режиме bracketed paste (`STUB_BRACKETED=1`), как настоящий Claude Code: отправка из поля
 * ввода (`pty.send`) печатает `PASTE<<текст>>` и после Enter — `echo: текст`. Хуков у стаба нет,
 * поэтому после Enter сообщение остаётся серым: можно проверить отправку до появления записи в ленте.
 *
 * Снимки — в `.omc/reviews/shots/` worktree (не коммитится): 1400×900 и 800×500, светлая и тёмная.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');
const transcript = path.resolve(dirname, '../../core/src/feed/fixtures/synthetic-write.jsonl');
/** Выдуманный `sessionId` синтетического журнала. */
const TRANSCRIPT_SESSION_ID = 'sess-1';
const shots = path.resolve(dirname, '../../../.omc/reviews/shots');

interface Ref {
  projectPath: string;
  workId: string;
  sessionId: string;
}

type Parley = { parley: { call: (method: string, params: unknown) => Promise<unknown> } };

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return (await window.evaluate(
    ({ method: name, params: body }) => (globalThis as unknown as Parley).parley.call(name, body),
    { method, params },
  )) as T;
}

/** Текст экрана терминала: строки DOM-рендера подряд. */
async function screenText(window: Page): Promise<string> {
  return window.locator('.xterm-rows').first().evaluate((rows) => Array.from(rows.children, (row) => row.textContent ?? '').join(''));
}

async function providerSessionIdOf(window: Page, ref: Ref): Promise<string | null> {
  const list = await call<{ entries: Array<{ map: { sessions: Array<{ id: string; providerSessionId: string | null }> } }> }>(
    window,
    'works.list',
    {},
  );
  return list.entries.flatMap((entry) => entry.map.sessions).find((candidate) => candidate.id === ref.sessionId)?.providerSessionId ?? null;
}

async function pickTheme(window: Page, label: 'Theme: dark' | 'Theme: light'): Promise<void> {
  await window.keyboard.press('Meta+J');
  await expect(window.locator('[data-palette] [cmdk-input]')).toBeFocused();
  await window.keyboard.type(label);
  await expect(window.locator('[data-palette] [role="option"]').first()).toContainText(label);
  await window.keyboard.press('Enter');
  await expect(window.locator('[data-palette]')).toHaveCount(0);
}

/** Снимок после смены темы или размера: переходы цвета (`transition-colors`) должны догореть. */
async function shot(window: Page, name: string): Promise<void> {
  await window.waitForTimeout(500);
  await window.screenshot({ path: path.join(shots, `${name}.png`) });
}

async function resize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }),
    { width, height },
  );
}

test.describe('вид Chat вкладки сессии (план 2026-10-01, Task 3)', () => {
  let home: string;
  let project: string;
  let running: ElectronApplication | null = null;

  test.beforeEach(async () => {
    home = await makeTempHome('chat');
    project = await makeTempProject('chat-view');
    // Раскрываем журнал, не стирая версию и язык, записанные makeTempHome.
    const ui = path.join(home, 'desktop', 'ui.json');
    const seeded = JSON.parse(await readFile(ui, 'utf8')) as Record<string, unknown>;
    await writeFile(ui, JSON.stringify({ ...seeded, chatFold: 'off' }));
  });

  test.afterEach(async () => {
    await stopApp(running);
    running = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  test('лента из журнала, переключение в терминал и обратно, отправка из поля ввода, снимки', async () => {
    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_CLAUDE_BIN: stubAgent,
      PARLEY_CODEX_BIN: stubCodex,
      PARLEY_GLM_BIN: path.join(home, 'no-glm'),
      PARLEY_SKIP_VERSION_PROBE: '',
      PARLEY_TERMINAL_RENDERER: 'dom',
      STUB_BRACKETED: '1',
    };
    const app = await electron.launch({ args: [mainEntry], env });
    running = app;
    const window = await app.firstWindow();
    await resize(app, 1400, 900);
    await expect(window.getByTestId('landing')).toBeVisible();
    const errors: string[] = [];
    window.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));

    const work = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-chat', goal: '' });
    const session = await call<{ ref: Ref }>(window, 'sessions.create', {
      projectPath: project,
      workId: work.workId,
      provider: 'claude',
      label: 'chat',
      task: '',
      parent: null,
    });
    const ref = session.ref;

    // providerSessionId сессии — из снимка работ; журнал пробы кладётся под ним в корень истории прогона.
    await expect.poll(() => providerSessionIdOf(window, ref)).not.toBeNull();
    const providerSessionId = (await providerSessionIdOf(window, ref))!;
    const historyRoot = process.env.PARLEY_CLAUDE_PROJECTS_DIR;
    if (historyRoot === undefined) throw new Error('нет PARLEY_CLAUDE_PROJECTS_DIR — global-setup не отработал');
    const dir = path.join(historyRoot, `-e2e-chat-${ref.sessionId}-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    // Индекс логов узнаёт сессию по `sessionId` записей, а не по имени файла: выдуманный id заменяется на свой.
    const records = (await readFile(transcript, 'utf8')).replaceAll(TRANSCRIPT_SESSION_ID, providerSessionId);
    await writeFile(path.join(dir, `${providerSessionId}.jsonl`), records);
    // Индекс логов хоста узнаёт журнал наблюдателем; пока не узнал — снимок пуст и сев повторится.
    await expect
      .poll(async () => (await call<{ items: unknown[] }>(window, 'feed.snapshot', { ref })).items.length, { timeout: 20_000 })
      .toBeGreaterThan(0);

    await pickTheme(window, 'Theme: light');
    await window.locator(`[data-session-id="${ref.sessionId}"]`).click();

    // Проба дала версию 2.1.286 — сегмент включён, вкладка открывается чатом: промпт, вызов Edit с
    // диффом и текст ответа.
    const chat = window.getByTestId('chat-view');
    await expect(chat).toBeVisible();
    await expect(window.getByRole('radio', { name: 'Chat' })).toBeEnabled();
    await expect(window.getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
    await expect(window.locator('.xterm')).toHaveCount(0);
    await expect(chat.getByTestId('chat-prompt').first()).toContainText('Write a two-line file');
    await expect(chat.getByTestId('chat-text').first()).toContainText('Updated the file.');
    const edit = chat.getByTestId('chat-tool').filter({ hasText: 'Edit' });
    await expect(edit).toHaveCount(1);
    // Журнал кончается `/exit` без конца хода: хода нет — ни Stop, ни Queue, кнопка — Send.
    await expect(chat.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Queue' })).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Send', exact: true })).toHaveCount(1);

    await shot(window, 'chat-1400x900-light');
    await resize(app, 800, 500);
    await expect(chat).toBeVisible();
    await shot(window, 'chat-800x500-light');
    await pickTheme(window, 'Theme: dark');
    await shot(window, 'chat-800x500-dark');
    await resize(app, 1400, 900);
    await shot(window, 'chat-1400x900-dark');
    await pickTheme(window, 'Theme: light');

    await edit.getByRole('button').first().click();
    await expect(edit.getByTestId('chat-diff')).toContainText('gamma');
    await expect(edit.locator('[data-diff-row="added"]')).toContainText('gamma');
    await shot(window, 'chat-tool-expanded');
    await resize(app, 800, 500);
    await edit.getByTestId('chat-diff').scrollIntoViewIfNeeded();
    await expect(edit.getByTestId('chat-diff')).toBeInViewport();
    await shot(window, 'chat-800x500-light-expanded');
    await resize(app, 1400, 900);

    // Сегмент Terminal: поверхность xterm смонтирована, экран стаба виден; обратно — лента на месте.
    await window.getByRole('radio', { name: 'Terminal' }).click();
    await expect(window.getByTestId('chat-view')).toHaveCount(0);
    await expect.poll(() => screenText(window)).toContain('stub-echo');
    await window.getByRole('radio', { name: 'Chat' }).click();
    await expect(chat.getByTestId('chat-tool').filter({ hasText: 'Edit' })).toHaveCount(1);
    await expect(window.locator('.xterm')).toHaveCount(0);

    // Поле ввода в фокусе после возврата в чат. Enter — pty.send с Enter, стаб печатает echo; видно в
    // терминале. Тоста «Sent to» в чате нет — отправленное видно в ленте.
    const field = chat.getByRole('textbox', { name: 'Message to Claude' });
    await expect(field).toBeFocused();
    await field.fill('hello from chat');
    await field.press('Enter');
    await expect(field).toHaveValue('');
    await expect(field).toBeFocused();
    await expect(chat.getByTestId('chat-queued').filter({ hasText: 'hello from chat' })).toHaveAttribute('data-state', 'submitted');
    await expect(window.locator('[data-sonner-toast]').filter({ hasText: /^Sent to / })).toHaveCount(0);
    await window.getByRole('radio', { name: 'Terminal' }).click();
    await expect.poll(() => screenText(window)).toContain('echo: hello from chat');
    await window.getByRole('radio', { name: 'Chat' }).click();
    await expect(chat).toBeVisible();

    expect(errors).toEqual([]);
  });
});
