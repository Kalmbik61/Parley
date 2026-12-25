import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Читающий агент на Codex глазами человека (этап 13.3): создал агента → «Run» → отчёт в «Runs», окно 800×500.
 *
 * Настоящие окно, хост, исполнитель запусков и сервер MCP запуска; вместо Codex — `stub-codex-own.mjs exec`, вместо
 * подготовки песочницы — подставная (`reads-stub-host.mjs`), вход — выдуманный, в папке теста. Описание агента оставлено пустым: форма называет его необязательным.
 * Снимок — в `test-results/parley-agents-reads/` (не коммитится).
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubCodex = path.resolve(dirname, 'stub-codex-own.mjs');
const hostScript = path.resolve(dirname, 'reads-stub-host.mjs');

/** Выдуманный вход ChatGPT: сроки настоящие, подписи и значений человека нет. */
function fakeLogin(): string {
  const now = Math.floor(Date.now() / 1000);
  const jwt = (exp: number): string => `e30.${Buffer.from(JSON.stringify({ exp, email: 'someone@example.com' })).toString('base64url')}.ZmFrZXNpZw`;
  return JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
    tokens: { id_token: jwt(now - 10), access_token: jwt(now + 10 * 24 * 3600), refresh_token: 'fake-refresh-token-0123456789abcdef', account_id: 'acct-fake-0001' },
  });
}

test.describe('Читающий агент на Codex (сквозная приёмка)', () => {
  test.skip(process.platform !== 'darwin', 'чтение на Codex есть только на macOS');

  let home: string;
  let project: string;
  let userHome: string;
  let host: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  let env: Record<string, string>;

  test.beforeEach(async () => {
    home = await makeTempHome('reads-codex');
    project = await makeTempProject('reads-codex');
    userHome = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-e2e-reads-user-')));
    await mkdir(path.join(userHome, '.codex'));
    await writeFile(path.join(userHome, '.codex', 'auth.json'), fakeLogin(), { mode: 0o600 });
    await writeFile(path.join(project, 'README.md'), '# E2E project\n');
    const git = { cwd: project, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } };
    execFileSync('git', ['init', '--quiet', '--template='], git);
    execFileSync('git', ['add', '--', 'README.md'], git);
    env = {
      ...(process.env as Record<string, string>),
      PARLEY_HOME: home, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_CODEX_BIN: stubCodex,
      PARLEY_CLAUDE_BIN: '', PARLEY_GLM_BIN: '', PARLEY_QWEN_BIN: '', PARLEY_OPENCODE_BIN: '', PARLEY_GROK_BIN: '', PARLEY_KIMI_BIN: '',
    };
    delete env.CODEX_HOME;
    const started = spawn(process.execPath, [hostScript], { env: { ...env, E2E_OWN_USER_HOME: userHome }, stdio: ['ignore', 'pipe', 'inherit'] });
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

  test('новый читающий агент → Run на Codex → отчёт в Runs', async () => {
    test.setTimeout(180_000);
    app = await electron.launch({ args: [mainEntry], env });
    const window = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }));
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    const { workId } = await window.evaluate(
      (projectPath) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<{ workId: string }> } })
        .parley.call('works.create', { projectPath, title: 'Reading agent', goal: '' }),
      project,
    );
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.locator('[data-work-title]').first().click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();

    await window.locator('[data-new-agent]').click();
    const form = window.locator('[data-agent-form="new"]');
    await form.getByLabel('Name', { exact: true }).fill('README reader');
    await form.getByLabel('Instructions', { exact: true }).fill('Read the README and report what the project is.');
    // Пустой агент открывается обычной сессией; читающий режим выбирают явно.
    await form.locator('[data-agent-mode="reads"]').click();
    await form.getByRole('checkbox', { name: 'Files' }).check();
    await form.getByRole('button', { name: 'Save', exact: true }).click();

    const agent = window.locator('[data-agent="readme-reader"]');
    await agent.getByRole('button', { name: 'Run: README reader', exact: true }).click({ timeout: 20_000 });
    const run = window.locator('[data-run-now-form="readme-reader"]');
    await expect(run.getByRole('combobox', { name: 'Provider' })).toContainText('Codex', { timeout: 30_000 });
    await run.getByLabel('Task', { exact: true }).fill('What is this project?');
    await run.getByRole('button', { name: 'Run now', exact: true }).click();

    await window.getByRole('button', { name: /^Runs/ }).click();
    const row = window.locator('[data-activity][data-run-state="done"]');
    await expect(row).toHaveCount(1, { timeout: 90_000 });
    await row.getByRole('button').first().click();
    const details = window.locator('[data-run-details]');
    await expect(details).toHaveAttribute('data-run-state', 'done');
    await expect(details).toContainText('Read README.md: it names the E2E project.');
    await window.screenshot({ path: path.resolve(dirname, '../test-results/parley-agents-reads/report.png') });
  });
});
