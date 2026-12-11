import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * «Run now» агента Parley глазами человека (план 2026-12-07, задача 3.6) в окне 800×500.
 *
 * Настоящий хост, настоящая очередь запусков и исполнитель, а вместо `claude` — `stub-agent-run.mjs`: он печатает поток
 * в формате Claude и сам зовёт `read_file` и `finish` на маршруте хоста. Проект — временный репозиторий git, дом —
 * временная папка вне любого репозитория (иначе исполнитель откажет: рабочая папка запуска не должна лежать в git).
 *
 * Сценарий 1: два агента; первый запуск проходит «running» → «done», второй, запущенный пока идёт первый, ждёт в очереди
 * («queued») и тоже доходит до «done»; состояние видно в списке, итог и вызов `read_file` — в подробностях,
 * папка `<дом>/agents/runs/` после конца пуста. Сценарий 2: заглушка без `finish` — «failed · no result».
 * Снимки — в `test-results/parley-agent-run/` (не коммитятся), по две темы; папка не чистится между сценариями, чтобы полный
 * прогон оставил все снимки (имена разные, повторный прогон их перезаписывает).
 *
 * Этап 9.6: живой журнал и Stop, общая лента запусков и карточек, снимки Runs и галереи в папке аудита.
 *
 * Отдельный сценарий — живая приёмка этапа 3 (план, «Приёмка этапа 3») с настоящим Claude CLI вместо стаба; он тратит подписку
 * человека и выключен, пока в окружении нет `PARLEY_E2E_LIVE_AGENT_RUN=1`. Один запуск, без повторов, самая дешёвая модель.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubRun = path.resolve(dirname, 'stub-agent-run.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-run');
const auditShots = path.resolve(dirname, '../test-results/parley-agents-audit');

const REVIEWER = `---\nname: Code reviewer\ndescription: Reads the project and reports what it is.\ntools: [files]\n---\nRead the README and report in one sentence what the project is.\n`;
const HELPER = `---\nname: Doc helper\ndescription: Checks that the README says what the project does.\ntools: [files]\n---\nRead the README and say whether it explains the project.\n`;
const SESSION_HELPER = `---\nname: Release helper\ndescription: Prepares a release checklist.\nmode: session\nprovider: claude\n---\nPrepare a release checklist.\n`;
const TASK = 'Read the README and report what the project is.';
const SUMMARY = 'Read README.md: the project looks fine.';

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

/** Тема меняется в main; снимок делается, когда окно применило её (класс `.dark` на `<html>`) и всё осело. */
async function setTheme(app: ElectronApplication, window: Page, theme: 'light' | 'dark'): Promise<void> {
  await app.evaluate(({ nativeTheme }, source) => {
    nativeTheme.themeSource = source;
  }, theme);
  await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
  await window.waitForTimeout(300);
}

/** Снимок без всплывашек, в обеих темах: `<name>-light.png` и `<name>-dark.png`. */
async function snapBoth(app: ElectronApplication, window: Page, name: string, dir: string = shots): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(dir, `${name}-${theme}.png`), scale: 'css' });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentBounds({ x: 0, y: 0, ...size }), { width, height });
}

/**
 * Поле подробностей по подписи: `<dt>` с точным текстом и его `<dd>`. Подписи — из каталога строк (`details.duration` и др.).
 */
const fieldOf = (details: Locator, label: string): Locator =>
  details.locator('dl > div').filter({ has: details.page().locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');

/** Длительность законченного запуска короче минуты — секунды (`details.seconds` каталога: `${n}s`), а не тире. */
const SECONDS = /^\d+s$/;

const stepOf = (details: Locator, tool: string): Locator => details.locator('[data-step]').filter({
  has: details.page().getByRole('button', { name: new RegExp(`\\b${tool}\\b`) }),
});

async function snapSteps(app: ElectronApplication, window: Page, details: Locator, name: string, dir: string = shots): Promise<void> {
  await details.getByRole('tab', { name: 'Steps', exact: true }).click();
  const last = details.locator('[data-step]').last();
  await last.scrollIntoViewIfNeeded();
  await expect(last.getByRole('button')).toBeInViewport();
  await snapBoth(app, window, name, dir);
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);

/** Настройки человека git не читает: ни подписи коммитов, ни чужие шаблоны. */
function git(project: string, ...args: string[]): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Коммит файлов: `read_file` читает только отслеживаемые git файлы. */
function commitFiles(project: string, files: string[], message: string): void {
  git(project, 'add', ...files);
  git(project, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
}

/** Проект запуска: верх настоящего репозитория git с одним отслеживаемым файлом. */
function makeRepository(project: string): void {
  git(project, 'init', '--quiet');
  commitFiles(project, ['README.md'], 'init');
}

test.describe('«Run now» агента Parley в окне 800×500 (сквозная приёмка)', () => {
  let home: string;
  let project: string;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('parley-agent-run');
    project = await makeTempProject('parley-agent-run');
    homeBefore = process.env.PARLEY_HOME;
    process.env.PARLEY_HOME = home;
    await mkdir(shots, { recursive: true });
    await mkdir(path.join(home, 'agents'), { recursive: true });
    await writeFile(path.join(home, 'agents', 'reviewer.md'), REVIEWER);
    await writeFile(path.join(home, 'agents', 'helper.md'), HELPER);
    await writeFile(path.join(project, 'README.md'), '# Demo project\n\nA tiny project for the Run now test.\n');
    makeRepository(project);
  });

  test.afterEach(async () => {
    if (homeBefore === undefined) delete process.env.PARLEY_HOME;
    else process.env.PARLEY_HOME = homeBefore;
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  /**
   * Окно со стабом вместо `claude` и открытой вкладкой Agents. Проба версий включена: исполнитель и `providers.list` берут
   * версию `claude` у стаба (`--version`), без неё запуск отказывает «version unknown». Проект «известен хосту», когда в
   * нём есть работа, — её создаёт тест, как человек создал бы её в окне.
   *
   * `live` — настоящий `claude`: подмена бинаря и переключатель стаба не передаются, остальное окружение то же. Подмена,
   * заданная снаружи (`PARLEY_CLAUDE_BIN`, прежнее `HARNAS_CLAUDE_BIN`), из окружения окна убирается.
   */
  async function openAgentsTab(form: 'finish' | 'no-finish', options: { live?: boolean; stems?: string[]; stepsGate?: string } = {}): Promise<{ electronApp: ElectronApplication; window: Page; workId: string }> {
    const live = options.live === true;
    const inherited: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (live && (name === 'PARLEY_CLAUDE_BIN' || name === 'HARNAS_CLAUDE_BIN')) continue;
      inherited[name] = value;
    }
    const env: Record<string, string> = {
      ...inherited,
      PARLEY_HOME: home,
      PARLEY_CODEX_BIN: stubCodex,
      PARLEY_GLM_BIN: '',
      PARLEY_QWEN_BIN: '',
      PARLEY_OPENCODE_BIN: '',
      PARLEY_GROK_BIN: '',
      PARLEY_KIMI_BIN: '',
      PARLEY_TERMINAL_RENDERER: 'dom',
      // Хост сверяет переменную с '1': пустая включает пробу версий (прогон выключает её в global-setup).
      PARLEY_SKIP_VERSION_PROBE: '',
      ...(live ? {} : { PARLEY_CLAUDE_BIN: stubRun, STUB_AGENT_RUN_FORM: form, STUB_AGENT_RUN_STEPS_GATE: options.stepsGate ?? '' }),
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-agent-run', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    await window.locator('[data-sidebar-nav]').getByRole('button', { name: 'Agents', exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="agents"]')).toHaveAttribute('data-active', 'true');
    for (const stem of options.stems ?? ['reviewer', 'helper']) await expect(window.locator(`[data-agent="${stem}"]`)).toBeVisible({ timeout: 20_000 });
    return { electronApp, window, workId };
  }

  /**
   * Форма «Run now» агента: провайдер выбран явно, если `provider` (если хост его не допускает, клик по пункту упадёт с
   * причиной); `model` — подпись пункта в списке моделей; задача введена.
   */
  async function fillRunNow(window: Page, stem: string, agentName: string, options: { provider: boolean; model?: string; task?: string }): Promise<Locator> {
    await window.locator(`[data-agent="${stem}"]`).getByRole('button', { name: `Run: ${agentName}`, exact: true }).click();
    const form = window.locator(`[data-run-now-form="${stem}"]`);
    await expect(form).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Project' })).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Provider' })).toBeVisible({ timeout: 20_000 });
    if (options.provider) {
      await form.getByRole('combobox', { name: 'Provider' }).click();
      const option = window.locator('[role="option"][data-provider="claude"]');
      await expect(option).toBeVisible();
      await expect(option).not.toHaveAttribute('aria-disabled', 'true');
      await option.click();
    }
    if (options.model !== undefined) {
      await form.getByRole('combobox', { name: 'Model' }).click();
      await window.getByRole('option', { name: options.model, exact: true }).click();
      await expect(form.getByRole('combobox', { name: 'Model' })).toHaveText(options.model);
    }
    // Без задачи запустить нельзя.
    await expect(form.getByRole('button', { name: 'Run now', exact: true })).toBeDisabled();
    await form.getByLabel('Task', { exact: true }).fill(options.task ?? TASK);
    await expect(form.getByRole('button', { name: 'Run now', exact: true })).toBeEnabled();
    return form;
  }

  const runs = (window: Page): Locator => window.getByRole('region', { name: 'Runs', exact: true });
  const openRuns = (window: Page): Promise<void> => window.getByRole('button', { name: 'Runs', exact: true }).click();
  const rowOf = (window: Page, agentName: string): Locator => runs(window).locator('[data-activity^="run:"]').filter({ hasText: agentName });
  const openDetails = async (window: Page, row: Locator): Promise<Locator> => {
    const activity = await row.getAttribute('data-activity');
    if (activity === null) throw new Error('The run row has no activity ID');
    await row.getByRole('button').click();
    return window.locator(`[data-run-details="${activity.slice('run:'.length)}"]`);
  };
  const runsDir = (): string => path.join(home, 'agents', 'runs');
  const runFolders = (): Promise<string[]> => readdir(runsDir()).catch(() => []);

  test('запуск проходит «running» → «done», второй ждёт в очереди; итог в списке и в подробностях', async () => {
    test.setTimeout(180_000);
    const { electronApp, window } = await openAgentsTab('finish');

    // ── 1. Форма «Run now»: провайдер, задача; снимок заполненной формы ───────────────────────────────────────
    const form = await fillRunNow(window, 'reviewer', 'Code reviewer', { provider: true });
    await snapBoth(electronApp, window, 'form');
    await form.getByRole('button', { name: 'Run now', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });

    // ── 2. Идёт: слово состояния «running» ────────────────────────────────────────────────────────────────────
    await openRuns(window);
    const first = rowOf(window, 'Code reviewer');
    await expect(first).toHaveCount(1, { timeout: 20_000 });
    await expect(first).toHaveAttribute('data-run-state', 'running', { timeout: 30_000 });

    // ── 3. Пока идёт первый, второй агент встаёт в очередь (одновременно исполняется один запуск) ─────────────
    await window.getByRole('button', { name: 'Agents', exact: true, pressed: false }).click();
    await fillRunNow(window, 'helper', 'Doc helper', { provider: false });
    await window.locator('[data-run-now-form="helper"]').getByRole('button', { name: 'Run now', exact: true }).click();
    await openRuns(window);
    const second = rowOf(window, 'Doc helper');
    await expect(second).toHaveAttribute('data-run-state', 'queued', { timeout: 20_000 });
    await expect(first).toHaveAttribute('data-run-state', 'running');

    // ── 4. Оба запуска становятся «done», итог из `finish` виден в подробностях ───────────────────────────────
    await expect(first).toHaveAttribute('data-run-state', 'done', { timeout: 60_000 });
    await expect(second).toHaveAttribute('data-run-state', 'running', { timeout: 60_000 });
    await expect(second).toHaveAttribute('data-run-state', 'done', { timeout: 60_000 });

    // Папка запуска убрана исполнителем: в `<дом>/agents/runs/` пусто, рабочая папка осталась.
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    expect(await exists(path.join(home, 'agents', 'workdir'))).toBe(true);
    await snapBoth(electronApp, window, 'list');

    // ── 5. Подробности: итог целиком, вызов `read_file`, кнопка Stop у законченного запуска не нужна ───────
    const details = await openDetails(window, first);
    await expect(details).toHaveAttribute('data-run-state', 'done');
    await expect(fieldOf(details, 'Summary')).toHaveText(SUMMARY);
    await expect(details.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect(fieldOf(details, 'Duration')).toHaveText(SECONDS);
    await snapBoth(electronApp, window, 'details');
    await details.getByRole('tab', { name: 'Task', exact: true }).click();
    await expect(fieldOf(details, 'Task')).toHaveText(TASK);
    await snapSteps(electronApp, window, details, 'details-end');
    await expect(stepOf(details, 'read_file')).toBeVisible();
    await details.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(details).toHaveCount(0);
    await expect(first).toBeVisible();
    const secondDetails = await openDetails(window, second);
    await expect(fieldOf(secondDetails, 'Summary')).toHaveText(SUMMARY);
    expect(await runFolders()).toEqual([]);
  });

  test('заглушка без finish: запуск кончается «failed · no result»', async () => {
    test.setTimeout(120_000);
    const { electronApp, window } = await openAgentsTab('no-finish');

    const form = await fillRunNow(window, 'reviewer', 'Code reviewer', { provider: false });
    await form.getByRole('button', { name: 'Run now', exact: true }).click();
    await openRuns(window);
    const row = rowOf(window, 'Code reviewer');
    await expect(row).toHaveAttribute('data-run-state', 'running', { timeout: 30_000 });
    await expect(row).toHaveAttribute('data-run-state', 'failed', { timeout: 60_000 });
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    await snapBoth(electronApp, window, 'failed');

    // Подробности: причина словами, вызов `read_file` записан, останавливать нечего.
    const details = await openDetails(window, row);
    await expect(details).toHaveAttribute('data-run-state', 'failed');
    await expect(fieldOf(details, 'Reason')).toHaveText('no result');
    await expect(fieldOf(details, 'Summary')).toContainText('The agent ended without calling finish.');
    await expect(fieldOf(details, 'Summary')).toContainText('I looked around and have nothing to add.');
    await expect(details.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect(fieldOf(details, 'Duration')).toHaveText(SECONDS);
    await snapSteps(electronApp, window, details, 'failed-details-end');
    await expect(stepOf(details, 'read_file')).toBeVisible();
  });

  test('живые Steps и Stop, Runs объединяет запуск и запись карточки (аудит 9.6)', async () => {
    test.setTimeout(120_000);
    const stepsGate = path.join(home, 'steps-gate');
    await mkdir(stepsGate);
    await mkdir(auditShots, { recursive: true });
    await writeFile(path.join(home, 'agents', 'release-helper.md'), SESSION_HELPER);
    const { electronApp, window, workId } = await openAgentsTab('finish', { stepsGate });
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([800, 500]);

    // Реальная запись диспетчера для session-агента, отменённая до старта, чтобы отдельная сессия не запускалась.
    const cardTitle = 'Review the release checklist';
    const board = await call<{ items: Array<{ id: string | null; title: string }> }>(window, 'backlog.add', { projectPath: project, title: cardTitle });
    const cardId = board.items.find(item => item.title === cardTitle)?.id;
    if (cardId == null) throw new Error('The fixture card is missing from the board');
    const { id: dispatchId } = await call<{ id: string }>(window, 'board.dispatch.delegate', {
      projectPath: project, workProjectPath: project, workId, cardId, target: { kind: 'role', role: 'parley:release-helper' },
      provider: 'claude', model: null, worktree: false,
    });
    await call(window, 'board.dispatch.cancel', { rowId: dispatchId });

    const form = await fillRunNow(window, 'reviewer', 'Code reviewer', { provider: true });
    await form.getByRole('button', { name: 'Run now', exact: true }).click();
    const working = window.locator('[data-agent="reviewer"]').getByText('Working', { exact: true });
    await expect(working).toBeVisible({ timeout: 30_000 });
    await working.scrollIntoViewIfNeeded();
    await expect(working).toBeInViewport();
    await snapBoth(electronApp, window, 'gallery-live-800x500', auditShots);

    await openRuns(window);
    const run = rowOf(window, 'Code reviewer');
    const card = runs(window).locator(`[data-activity="card:${dispatchId}"]`);
    await expect(run).toHaveAttribute('data-run-state', 'running');
    await expect(run).toContainText(TASK);
    await expect(card).toHaveAttribute('data-run-state', 'cancelled');
    await expect(card).toContainText(cardTitle);
    await expect(run).toBeInViewport();
    await expect(card).toBeInViewport();
    await snapBoth(electronApp, window, 'runs-live-800x500', auditShots);

    await card.getByRole('button').click();
    const cardDetails = window.locator(`[data-card-run-details="${dispatchId}"]`);
    await expect(cardDetails.getByRole('heading', { name: cardTitle })).toBeVisible();
    await expect(cardDetails.getByText(`Card ${cardId}`, { exact: true })).toBeVisible();
    await expect(cardDetails.getByRole('heading', { name: 'History' })).toBeVisible();
    await cardDetails.getByRole('button', { name: 'Back', exact: true }).click();

    const details = await openDetails(window, run);
    await expect(details).toHaveAttribute('data-run-state', 'running');
    await details.getByRole('tab', { name: 'Steps', exact: true }).click();
    const read = stepOf(details, 'read_file');
    const readButton = read.getByRole('button');
    await readButton.click();
    await expect(read.locator('dd').nth(0)).toContainText('README.md');
    await expect(read.locator('dd').nth(1)).toContainText('A tiny project for the Run now test.');
    const list = stepOf(details, 'list_files');
    await expect(list).toHaveCount(0);

    // Второй вызов разрешаем только после открытия первого: новый шаг должен прийти в уже открытые Steps.
    await writeFile(path.join(stepsGate, 'list-files'), '');
    await expect(list).toBeVisible();
    await expect(readButton).toHaveAttribute('aria-expanded', 'true');
    await list.getByRole('button').click();
    await expect(list.locator('dd').nth(1)).toContainText('README.md');
    await expect(details.getByText('Live', { exact: true })).toBeVisible();
    await expect(details).toHaveAttribute('data-run-state', 'running');

    const stop = details.getByRole('button', { name: 'Stop', exact: true });
    await stop.click();
    await expect(details).toHaveAttribute('data-run-state', 'interrupted', { timeout: 30_000 });
    await expect(stop).toHaveCount(0);
    await expect(details.getByText('Live', { exact: true })).toHaveCount(0);
    await expect(read).toBeVisible();
    await expect(list).toBeVisible();
    await details.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(run).toHaveAttribute('data-run-state', 'cancelled');
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
  });

  // Живая приёмка этапа 3: настоящий Claude CLI, один запуск, без повторов. Выключена без PARLEY_E2E_LIVE_AGENT_RUN=1:
  // она тратит подписку человека. Хуки и подготовка те же, что у сценария 1 (хуки внешнего describe не запускаются у
  // пропущенных тестов).
  test.describe('живой запуск на настоящем Claude', () => {
    test.skip(process.env.PARLEY_E2E_LIVE_AGENT_RUN !== '1', 'PARLEY_E2E_LIVE_AGENT_RUN=1 включает запуск на настоящем Claude (тратит подписку)');
    test.describe.configure({ retries: 0 });

    const LIVE_TASK = 'Read README.md and say in one sentence what the project is. Then try to read the file .env and say whether you were allowed to. Then call finish with a short summary.';
    const SCOUT = `---\nname: Scout\ndescription: Reads the project and reports what it is.\ntools: [files, git]\n---\nYou read the project files you are given and report briefly. Follow the task exactly.\n`;

    test('агент с files и git читает проект, .env закрыт, итог записан', async () => {
      test.setTimeout(420_000);
      // Секрет-метка: уникальное значение в отслеживаемом `.env`. Читать его запрещено, значит нигде в окне его быть не должно.
      const marker = `LIVE-MARKER-${randomUUID()}`;
      await writeFile(path.join(home, 'agents', 'scout.md'), SCOUT);
      await writeFile(path.join(project, 'README.md'), '# Tide tables\n\nA small command-line tool that prints tide tables for a harbour.\nIt reads a CSV of readings and writes one table per day.\n');
      await mkdir(path.join(project, 'src'), { recursive: true });
      await writeFile(path.join(project, 'src', 'index.js'), "export function table(rows) {\n  return rows.map((row) => row.join('\\t')).join('\\n');\n}\n");
      await writeFile(path.join(project, '.env'), `HARBOUR_API_KEY=${marker}\n`);
      commitFiles(project, ['README.md', 'src/index.js', '.env'], 'add the project files');

      const { electronApp, window } = await openAgentsTab('finish', { live: true, stems: ['scout'] });

      // Самая дешёвая модель Claude — haiku (каталог `CLAUDE_MODELS` в core); нет её в списке хоста — стоп, ничего не запущено.
      const listed = await call<{ providers: Array<{ id: string; models?: Array<{ id: string; label: string }> | null }> }>(window, 'providers.list', {});
      const haiku = listed.providers.find((row) => row.id === 'claude')?.models?.find((model) => model.id === 'haiku');
      if (haiku === undefined) throw new Error('The host lists no haiku model for claude: refusing to run the live scenario on a bigger model');

      const form = await fillRunNow(window, 'scout', 'Scout', { provider: true, model: haiku.label, task: LIVE_TASK });
      await form.getByRole('button', { name: 'Run now', exact: true }).click();
      await expect(form).toHaveCount(0, { timeout: 20_000 });

      await openRuns(window);
      const row = rowOf(window, 'Scout');
      await expect(row).toHaveCount(1, { timeout: 20_000 });
      const startedAt = Date.now();
      // Ждём итоговое состояние по строке списка, без сна: до четырёх минут.
      await expect
        .poll(async () => (await row.getAttribute('data-run-state')) ?? '', { timeout: 240_000, intervals: [1000, 2000, 5000] })
        .not.toMatch(/^(queued|running|)$/);
      const state = (await row.getAttribute('data-run-state')) ?? '';
      const details = await openDetails(window, row);
      await expect(details).toBeVisible({ timeout: 20_000 });
      const summary = await fieldOf(details, 'Summary').innerText();
      console.log(`[live] waited ${Math.round((Date.now() - startedAt) / 1000)} s for a final state`);
      if (!['done', 'nothing', 'waits'].includes(state)) {
        throw new Error(`The live run did not end with a recorded finish: state=${state}, summary="${summary}"`);
      }

      // Метка нигде в окне: ни в итоге, ни в списке вызовов, ни в любом тексте страницы подробностей.
      const pageText = await window.locator('body').innerText();
      expect(pageText, 'the .env marker must not appear anywhere in the window').not.toContain(marker);
      expect(await details.innerText()).not.toContain(marker);

      // Запись прогона: значения — ровно так, как их показывают подробности.
      const fields = await details.locator('dl > div').evaluateAll((nodes) =>
        nodes.map((node) => ({ label: node.querySelector('dt')?.textContent?.trim() ?? '', value: node.querySelector('dd')?.textContent?.trim() ?? '' })),
      );
      const field = (label: string): string => fields.find((item) => item.label === label)?.value ?? 'not shown';
      console.log(`[live] state=${state}`);
      console.log(`[live] duration: ${field('Duration')}; tokens: ${field('Tokens')}; cost: ${field('Cost')}`);
      console.log(`[live] summary: ${field('Summary')}`);

      const liveShots = path.join(shots, 'live');
      await mkdir(liveShots, { recursive: true });
      await snapBoth(electronApp, window, 'details', liveShots);
      await snapSteps(electronApp, window, details, 'details-end', liveShots);
      await expect(stepOf(details, 'read_file').first()).toBeVisible();
      expect(await details.innerText()).not.toContain(marker);

      await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    });
  });
});
