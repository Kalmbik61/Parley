import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DispatchView } from '@parley/protocol';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { expectReviewInView } from './review-visibility.js';
import { stopApp } from './stop-app.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Агент режима `own` глазами человека (план agents v2, задача 11.6) в окне 800×500.
 *
 * Настоящие хост, диспетчер доски, модуль копии и `sandbox-exec`; вместо `claude` — `stub-claude-345.mjs` через
 * `PARLEY_CLAUDE_BIN`: провайдер `claude` со встроенными аргументами. Хост поднимает `own-sandbox-host.mjs`: дом человека хост
 * берёт не из окружения. Сценарий: без токена агентов форма называет причину и что сделать; токен (выдуманный) подключён → Run из
 * галереи с подписью «Works in a separate copy of the project» → карточка в In progress, копия под `agent-copies/` есть →
 * ворота открыты, заглушка пишет `agent-note.md` в копию и сдаёт `report(done)` → «Collecting the changes…», пока хост
 * останавливает сессию (заглушка переживает SIGHUP, SIGKILL через 3 с) → карточка в Review со строкой ветки и числом файлов.
 * Проверки git: ветка `agent/<карточка>-1` с файлом агента появилась в проекте, HEAD, текущая ветка и рабочее дерево проекта
 * не изменились, копия после захвата удалена. После удаления копии сохранённый патч виден в результате Review.
 * Снимки — в `test-results/parley-agent-own/` (не коммитятся), по две темы.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubClaude = path.resolve(dirname, 'stub-claude-345.mjs');
const hostScript = path.resolve(dirname, 'own-sandbox-host.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-own');

const STEM = 'note-writer';
const AGENT_NAME = 'Note writer';
const AGENT_FILE = `---\nname: ${AGENT_NAME}\ndescription: Writes a short note in its own copy of the project.\nmode: own\nprovider: claude\ncolor: olive\ntools: [files, git]\n---\nWrite a short note file and report.\n`;
const TASK = 'Write a short note about the project';
const NOTE = 'agent-note.md';
const NO_TOKEN = 'Claude works in a separate copy only with an agent token. Run "claude setup-token" once';
const FAKE_TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;
const NOTE_LINE = 'Written by the own stub in its copy.';

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

/** Тема меняется в main; снимок делается, когда окно применило её (класс `.dark` на `<html>`) и всё осело. */
async function setTheme(app: ElectronApplication, window: Page, theme: 'light' | 'dark', settleMs = 300): Promise<void> {
  await app.evaluate(({ nativeTheme }, source) => {
    nativeTheme.themeSource = source;
  }, theme);
  await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
  await window.waitForTimeout(settleMs);
}

/** Снимок без всплывашек, в обеих темах: `<name>-light.png` и `<name>-dark.png`. */
async function snapBoth(app: ElectronApplication, window: Page, name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(shots, `${name}-${theme}.png`), scale: 'css' });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }), { width, height });
}

/** Почему настоящая песочница здесь недоступна; `undefined` — доступна. */
function unavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'общая песочница есть только на macOS';
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec недоступен (чужая песочница): ${probe.stderr.trim()}`;
}
const skip = unavailable();

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

/** Git без настроек человека: ни подписи коммитов, ни чужих шаблонов и хуков. */
function git(project: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return execFileSync('git', args, { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Проект — настоящий репозиторий git с одним коммитом; правила проекта уже есть, чтобы первая сессия не клала PARLEY.md. */
async function makeRepository(project: string): Promise<void> {
  await writeFile(path.join(project, 'README.md'), '# E2E project\n');
  await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
  git(project, 'init', '--quiet', '--initial-branch=main');
  git(project, 'add', 'README.md', 'PARLEY.md');
  git(project, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init');
}

/** Состояние проекта, которое запуск `own` менять не должен: HEAD, текущая ветка, рабочее дерево и индекс. */
function projectState(project: string): { head: string; branch: string; status: string } {
  return {
    head: git(project, 'rev-parse', 'HEAD').trim(),
    branch: git(project, 'symbolic-ref', '--short', 'HEAD').trim(),
    status: git(project, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).parley'),
  };
}

test.describe('Агент own в окне 800×500 (сквозная приёмка)', () => {
  test.skip(skip !== undefined, skip ?? '');

  let home: string;
  let project: string;
  let userHome: string;
  let host: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('parley-agent-own');
    project = await makeTempProject('parley-agent-own');
    userHome = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-e2e-own-user-')));
    homeBefore = process.env.PARLEY_HOME;
    process.env.PARLEY_HOME = home;
    await rm(shots, { recursive: true, force: true });
    await mkdir(shots, { recursive: true });
  });

  test.afterEach(async () => {
    if (homeBefore === undefined) delete process.env.PARLEY_HOME;
    else process.env.PARLEY_HOME = homeBefore;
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

  test('Run агента own из галереи: без токена — отказ с причиной; с токеном — копия, report(done), ветка в проекте, карточка в Review', async () => {
    test.setTimeout(300_000);
    await makeRepository(project);
    const agentsDir = path.join(home, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, `${STEM}.md`), AGENT_FILE);

    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_TERMINAL_RENDERER: 'dom',
      PARLEY_CLAUDE_BIN: stubClaude,
      PARLEY_CODEX_BIN: '',
      PARLEY_GLM_BIN: '',
      PARLEY_QWEN_BIN: '',
      PARLEY_OPENCODE_BIN: '',
      PARLEY_GROK_BIN: '',
      PARLEY_KIMI_BIN: '',
    };
    const checkGate = path.join(userHome, 'check-gate');
    await writeFile(checkGate, '');
    const started = spawn(process.execPath, [hostScript], {
      env: { ...env, E2E_OWN_USER_HOME: userHome, E2E_OWN_CHECK_GATE: checkGate }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    host = started;
    await new Promise<void>((resolve, reject) => {
      started.stdout.on('data', (data: Buffer) => { if (data.includes('ready')) resolve(); });
      started.once('exit', (code) => reject(new Error(`хост теста вышел с кодом ${String(code)}`)));
    });
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Own agent', goal: '' });
    const workDir = path.join(project, '.parley', 'works', workId);
    const copies = path.join(workDir, 'agent-copies');
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.locator('[data-work-title]').first().click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();

    // ── 1. Форма агента: выбран режим own ──────────────────────────────────────────────────────────────────────
    const agent = window.locator(`[data-agent="${STEM}"]`);
    await expect(agent).toBeVisible({ timeout: 20_000 });
    await agent.getByRole('button', { name: `Edit: ${AGENT_NAME}`, exact: true }).click();
    const form = window.locator('[data-agent-form]');
    await expect(form).toBeVisible();
    const ownMode = form.locator('[data-agent-mode="own"]');
    await expect(ownMode).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    // Токена агентов нет: причина с советом видна в форме до запуска.
    const reason = form.getByText(NO_TOKEN, { exact: false });
    await reason.scrollIntoViewIfNeeded();
    await expect(reason).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'own-agent-form-no-token');
    await call(window, 'providers.setAgentToken', { provider: 'claude', token: FAKE_TOKEN });
    await form.getByRole('button', { name: 'Back', exact: true }).click();
    await agent.getByRole('button', { name: `Edit: ${AGENT_NAME}`, exact: true }).click();
    // Песочницу на старте ещё могут проверять: режим открывается, когда проверка кончилась.
    await expect(ownMode).toContainText('Its changes come back as a branch.', { timeout: 120_000 });
    await expect(form.getByText(NO_TOKEN, { exact: false })).toHaveCount(0);
    await ownMode.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'own-agent-form');
    await form.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(form).toHaveCount(0);

    // ── 2. Run из галереи: подпись об отдельной копии ──────────────────────────────────────────────────────────
    await agent.getByRole('button', { name: `Run: ${AGENT_NAME}`, exact: true }).click();
    const run = window.locator(`[data-run-now-form="${STEM}"]`);
    await expect(run.getByRole('combobox', { name: 'Provider' })).toContainText('Claude', { timeout: 20_000 });
    await expect(run.locator('[data-run-own-copy]')).toHaveText('Works in a separate copy of the project');
    await run.getByLabel('Task', { exact: true }).fill(TASK);
    await run.locator('[data-run-own-copy]').scrollIntoViewIfNeeded();
    await expect(run.locator('[data-run-own-copy]')).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'own-run-form');

    const before = projectState(project);
    await run.getByRole('button', { name: 'Run now', exact: true }).click();
    await window.getByRole('button', { name: 'Open board', exact: true }).click({ timeout: 20_000 });
    // Flow открывается на Overview, проверки идут по доске.
    await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });

    // ── 3. Карточка в In progress, сессия работает в копии ─────────────────────────────────────────────────────
    let dispatch: DispatchView | undefined;
    await expect.poll(async () => {
      dispatch = (await call<DispatchView[]>(window, 'board.dispatch.list', { projectPath: project }))
        .find(row => row.trigger === 'run' && row.runRef !== null);
      return dispatch?.cardId;
    }, { timeout: 60_000 }).toBeTruthy();
    const cardId = dispatch!.cardId;
    const card = window.locator(`article[data-task="${cardId}"]`);
    await expect(window.locator(`section[data-flow-column][aria-label="In progress"] article[data-task="${cardId}"]`)).toContainText(TASK, { timeout: 30_000 });
    await expect(card.locator('[data-task-run="running"]')).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await exists(copies)) ? (await readdir(copies)).length : 0, { timeout: 30_000 }).toBeGreaterThan(0);

    // ── 4. Ворота: заглушка пишет файл в копию и сдаёт report(done); хост собирает изменения ────────────────────
    const [record] = await readdir(copies);
    await writeFile(path.join(copies, record!, '1', 'clone', '.parley-tmp', 'stub-gate'), '');
    const collecting = card.getByText('Collecting the changes…');
    await expect(collecting).toBeVisible({ timeout: 60_000 });
    // Окно сбора — около 3 с (SIGKILL после SIGHUP): снимок в каждой теме, только пока строка ещё видна.
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(electronApp, window, theme, 100);
      if (!await collecting.isVisible()) break;
      await window.screenshot({ path: path.join(shots, `own-collecting-${theme}.png`), scale: 'css' });
      if (!await collecting.isVisible()) await rm(path.join(shots, `own-collecting-${theme}.png`), { force: true });
    }
    await setTheme(electronApp, window, 'light');

    // ── 5. Review: строка ветки и число файлов ──────────────────────────────────────────────────────────────────
    const branch = `agent/${cardId}-1`;
    const reviewCard = window.locator(`section[data-flow-column][aria-label="Review"] article[data-task="${cardId}"]`);
    await expect(reviewCard).toBeVisible({ timeout: 60_000 });
    const branchLine = reviewCard.locator('[data-board-branch="branch"]');
    await expect(branchLine).toBeVisible({ timeout: 30_000 });
    await expect(branchLine.locator('[data-board-branch-name]')).toHaveText(branch);
    await expect(branchLine).toContainText('1 file changed');
    // Сессию записи own закрыл захват: строки «сессия закрыта» на карточке нет.
    await expect(reviewCard.getByText('The session or room is closed.')).toHaveCount(0);
    await reviewCard.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'own-review-card');

    const done = (await call<DispatchView[]>(window, 'board.dispatch.list', { projectPath: project })).find(row => row.id === dispatch!.id);
    expect(done).toMatchObject({ state: 'done', branch, filesChanged: 1 });

    // ── 6. Git проекта: ветка есть, всё остальное как было, копии нет ──────────────────────────────────────────
    expect(git(project, 'branch', '--list', branch).trim()).toContain(branch);
    expect(git(project, 'show', `${branch}:${NOTE}`)).toBe(`${NOTE_LINE}\n`);
    expect(git(project, 'diff', '--name-only', `${before.head}..${branch}`).trim()).toBe(NOTE);
    expect(projectState(project)).toEqual(before);
    expect(await exists(path.join(project, NOTE))).toBe(false);
    expect((await exists(copies)) ? await readdir(copies) : []).toEqual([]);

    // ── 7. Review после удаления копии: сохранённый файл и его патч ──────────────────────────────────────────────
    await reviewCard.getByRole('button', { name: TASK, exact: true }).click();
    const ticket = window.locator('[data-task-panel]');
    const result = ticket.locator('[data-board-review-result]');
    const showChanges = result.getByRole('button', { name: 'Show changes', exact: true });
    await showChanges.scrollIntoViewIfNeeded();
    await expect(showChanges).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'own-review-result');
    await showChanges.click();
    await expect(result.getByRole('listitem')).toHaveText([NOTE]);
    await expectReviewInView(result.locator('pre'), `+${NOTE_LINE}`);
    await snapBoth(electronApp, window, 'own-review-changes');
    await ticket.press('Escape');
    await expect(ticket).toHaveCount(0);
    await expect(reviewCard).toBeVisible();
    expect(projectState(project)).toEqual(before);
  });
});
