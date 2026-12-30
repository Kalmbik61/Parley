import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DispatchView } from '@parley/protocol';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Агент `own` на провайдере общей песочницы глазами человека (план agents v2, задача 12.10), окно 800×500.
 *
 * Настоящие хост, диспетчер, копия, профиль и `sandbox-exec`; вместо Codex — `stub-codex-own.mjs`, вход — выдуманный, в
 * папке теста. Codex, а не другой провайдер: настоящая установка CLI ему не нужна (вход Kimi и Qwen хост держит через их
 * программу), а его выход с ошибкой доходит до карточки строкой CLI. Хост поднимает `own-sandbox-host.mjs`: дом человека
 * хост берёт не из окружения. Проверка песочницы на старте — настоящая, тест только решает, когда ей начаться.
 *
 * Снимки — в `test-results/parley-agent-own-sandbox/` (не коммитятся): две темы, два языка.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubCodex = path.resolve(dirname, 'stub-codex-own.mjs');
const hostScript = path.resolve(dirname, 'own-sandbox-host.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-own-sandbox');

const STEM = 'note-writer';
const AGENT_NAME = 'Note writer';
const AGENT_FILE = `---\nname: ${AGENT_NAME}\ndescription: Writes a short note in its own copy of the project.\nmode: own\nprovider: codex\ncolor: olive\ntools: [files, git]\n---\nWrite a short note file and report.\n`;
const NOTE = 'agent-note.md';
const CLI_LINE = 'the stub service refused the run <b>request 42</b>';

/** Почему настоящая песочница здесь недоступна; `undefined` — доступна. */
function unavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'общая песочница есть только на macOS';
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec недоступен (чужая песочница): ${probe.stderr.trim()}`;
}
const skip = unavailable();

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

function git(project: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return execFileSync('git', args, { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function projectState(project: string): { head: string; branch: string; status: string } {
  return {
    head: git(project, 'rev-parse', 'HEAD').trim(),
    branch: git(project, 'symbolic-ref', '--short', 'HEAD').trim(),
    status: git(project, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).parley'),
  };
}

/** Выдуманный вход ChatGPT: сроки настоящие, подписи и значений человека нет. */
function fakeLogin(): string {
  const now = Math.floor(Date.now() / 1000);
  const jwt = (exp: number): string => `e30.${Buffer.from(JSON.stringify({ exp, email: 'someone@example.com' })).toString('base64url')}.ZmFrZXNpZw`;
  return JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
    tokens: { id_token: jwt(now - 10), access_token: jwt(now + 10 * 24 * 3600), refresh_token: 'fake-refresh-token-0123456789abcdef', account_id: 'acct-fake-0001' },
  });
}

test.describe('Агент own под общей песочницей (сквозная приёмка)', () => {
  test.skip(skip !== undefined, skip ?? '');

  let home: string;
  let project: string;
  let userHome: string;
  let checkGate: string;
  let host: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  let env: Record<string, string>;

  test.beforeEach(async () => {
    home = await makeTempHome('own-sandbox');
    project = await makeTempProject('own-sandbox');
    userHome = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-e2e-own-user-')));
    checkGate = path.join(userHome, 'check-gate');
    await mkdir(path.join(userHome, '.codex'));
    await writeFile(path.join(userHome, '.codex', 'auth.json'), fakeLogin(), { mode: 0o600 });
    await mkdir(path.join(home, 'agents'), { recursive: true });
    await writeFile(path.join(home, 'agents', `${STEM}.md`), AGENT_FILE);
    await writeFile(path.join(project, 'README.md'), '# E2E project\n');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    git(project, 'init', '--quiet', '--initial-branch=main');
    git(project, 'add', 'README.md', 'PARLEY.md');
    git(project, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init');
    await mkdir(shots, { recursive: true });
    env = {
      ...(process.env as Record<string, string>),
      PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_CODEX_BIN: stubCodex,
      PARLEY_CLAUDE_BIN: '', PARLEY_GLM_BIN: '', PARLEY_QWEN_BIN: '', PARLEY_OPENCODE_BIN: '', PARLEY_GROK_BIN: '', PARLEY_KIMI_BIN: '',
    };
    delete env.CODEX_HOME;
    const started = spawn(process.execPath, [hostScript], {
      env: { ...env, E2E_OWN_USER_HOME: userHome, E2E_OWN_CHECK_GATE: checkGate }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    host = started;
    await new Promise<void>((resolve, reject) => {
      started.stdout.on('data', (data: Buffer) => { if (data.includes('ready')) resolve(); });
      started.once('exit', (code) => reject(new Error(`хост теста вышел с кодом ${String(code)}`)));
    });
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    if (host !== null && host.exitCode === null) {
      const exited = new Promise<void>((resolve) => { host!.once('exit', () => resolve()); });
      host.kill('SIGTERM');
      const timer = setTimeout(() => host?.kill('SIGKILL'), 30_000);
      await exited;
      clearTimeout(timer);
    }
    host = null;
    for (const dir of [home, project, userHome]) await rm(dir, { recursive: true, force: true });
  });

  /** Окно 800×500 на доске работы; возвращает саму работу. */
  async function openAgents(): Promise<{ window: Page; workDir: string }> {
    app = await electron.launch({ args: [mainEntry], env });
    const window = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }));
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Own agent', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.locator('[data-work-title]').first().click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    return { window, workDir: path.join(project, '.parley', 'works', workId) };
  }

  /** Снимок в обеих темах. */
  async function snap(window: Page, name: string, target?: Locator): Promise<void> {
    for (const theme of ['light', 'dark'] as const) {
      await app!.evaluate(({ nativeTheme }, source) => { nativeTheme.themeSource = source; }, theme);
      await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
      await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
      await target?.scrollIntoViewIfNeeded();
      await window.waitForTimeout(300);
      await window.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
    }
    await app!.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light'; });
  }

  /** Форма «Run now»: пока песочницу проверяют, запуск закрыт с причиной; проверка кончилась — открыт, окно не перезапускали. */
  async function runFromForm(window: Page, task: string): Promise<DispatchView> {
    const agent = window.locator(`[data-agent="${STEM}"]`);
    await agent.getByRole('button', { name: `Run: ${AGENT_NAME}`, exact: true }).click({ timeout: 20_000 });
    const run = window.locator(`[data-run-now-form="${STEM}"]`);
    const start = run.getByRole('button', { name: 'Run now', exact: true });
    await run.getByLabel('Task', { exact: true }).fill(task);
    await expect(run.getByText('No provider can run', { exact: false })).toBeVisible({ timeout: 20_000 });
    await run.getByRole('combobox', { name: 'Provider' }).click();
    await expect(window.locator('[role="option"][data-provider="codex"]')).toContainText('Parley is still checking its sandbox on this version of macOS');
    await snap(window, 'run-form-checking');
    await window.keyboard.press('Escape');
    await expect(start).toBeDisabled();

    await writeFile(checkGate, '');
    await expect(run.getByRole('combobox', { name: 'Provider' })).toContainText('Codex', { timeout: 120_000 });
    await expect(run.locator('[data-run-own-copy]')).toHaveText('Works in a separate copy of the project');
    await start.click();
    await window.getByRole('button', { name: 'Open board', exact: true }).click({ timeout: 20_000 });
    // Flow открывается на Overview, проверки идут по доске.
    await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
    let row: DispatchView | undefined;
    await expect.poll(async () => {
      row = (await call<DispatchView[]>(window, 'board.dispatch.list', { projectPath: project })).find(item => item.trigger === 'run');
      return row?.state;
    }, { timeout: 60_000 }).toBe('running');
    return row!;
  }

  /** Единственная копия запуска. */
  async function copyOf(workDir: string): Promise<string> {
    const copies = path.join(workDir, 'agent-copies');
    const [record] = await readdir(copies);
    return path.join(copies, record!, '1', 'clone');
  }

  test('проверка песочницы → запуск из формы → ветка в проекте, рабочее дерево и HEAD прежние, копии нет', async () => {
    test.setTimeout(300_000);
    const { window, workDir } = await openAgents();
    const before = projectState(project);
    const row = await runFromForm(window, 'Write a short note about the project');
    const copy = await copyOf(workDir);
    expect(await exists(path.join(copy, 'README.md'))).toBe(true);
    await writeFile(path.join(copy, '.parley-tmp', 'stub-gate'), 'done');

    const branch = `agent/${row.cardId}-1`;
    const card = window.locator(`section[data-flow-column][aria-label="Review"] article[data-task="${row.cardId}"]`);
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card.locator('[data-board-branch-name]')).toHaveText(branch, { timeout: 30_000 });
    await expect(card.locator('[data-board-branch="branch"]')).toContainText('1 file changed');
    await snap(window, 'review-card', card);

    expect(git(project, 'show', `${branch}:${NOTE}`)).toBe('Written by the Codex stub in its copy.\n');
    expect(git(project, 'diff', '--name-only', `${before.head}..${branch}`).trim()).toBe(NOTE);
    expect(projectState(project)).toEqual(before);
    await expect.poll(() => readdir(path.join(workDir, 'agent-copies')), { timeout: 15_000 }).toEqual([]);
  });

  test('CLI вышел с ошибкой → причина на карточке строкой CLI, ветки нет, копии нет; то же на русском', async () => {
    test.setTimeout(300_000);
    const { window, workDir } = await openAgents();
    const before = projectState(project);
    const row = await runFromForm(window, 'Write a note that will fail');
    await writeFile(path.join(await copyOf(workDir), '.parley-tmp', 'stub-gate'), 'fail');

    const card = window.locator(`section[data-flow-column][aria-label="Backlog"] article[data-task="${row.cardId}"]`);
    const line = card.locator('[data-task-run="failed"]');
    await expect(line).toHaveText(`Failed: the agent CLI stopped with exit code 3 before it handed in the work: ${CLI_LINE} · attempt 1 of 3`, { timeout: 60_000 });
    await expect(line.locator('[title]')).toHaveAttribute('title', /request 42/);
    await expect(line.locator('b')).toHaveCount(0);
    await snap(window, 'failed-card', card);
    expect(git(project, 'branch', '--list', 'agent/*')).toBe('');
    expect(projectState(project)).toEqual(before);
    await expect.poll(() => readdir(path.join(workDir, 'agent-copies')), { timeout: 15_000 }).toEqual([]);

    // Тот же отказ после перезапуска окна на русском: свою фразу хост отдаёт на языке окна, строка CLI — как есть.
    await stopApp(app);
    await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale: 'ru' }));
    app = await electron.launch({ args: [mainEntry], env });
    const russian = await app.firstWindow();
    await expect.poll(async () => (await call<DispatchView[]>(russian, 'board.dispatch.list', { projectPath: project }).catch(() => []))[0]?.detail, { timeout: 30_000 })
      .toBe(`CLI агента вышел с кодом 3, не сдав работу: ${CLI_LINE}`);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }));
    await russian.locator('[data-flow-section="board"]').click({ timeout: 30_000 });
    const russianCard = russian.locator(`article[data-task="${row.cardId}"]`);
    await expect(russianCard.locator('[data-task-run="failed"]')).toContainText('Сбой: CLI агента вышел с кодом 3', { timeout: 30_000 });
    await snap(russian, 'failed-card-ru', russianCard);
  });
});
