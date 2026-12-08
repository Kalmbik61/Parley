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
 * («queued») и тоже доходит до «done»; итог виден в списке и в подробностях, в подробностях есть вызов `read_file`,
 * папка `<дом>/agents/runs/` после конца пуста. Сценарий 2: заглушка без `finish` — «failed · no result».
 * Снимки — в `test-results/parley-agent-run/` (не коммитятся), по две темы; папка не чистится между сценариями, чтобы полный
 * прогон оставил все снимки (имена разные, повторный прогон их перезаписывает).
 *
 * Сценарий 3 — живая приёмка этапа 3 (план, «Приёмка этапа 3») с настоящим Claude CLI вместо стаба; он тратит подписку
 * человека и выключен, пока в окружении нет `PARLEY_E2E_LIVE_AGENT_RUN=1`. Один запуск, без повторов, самая дешёвая модель.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubRun = path.resolve(dirname, 'stub-agent-run.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-run');

const REVIEWER = `---\nname: Code reviewer\ndescription: Reads the project and reports what it is.\ntools: [files]\n---\nRead the README and report in one sentence what the project is.\n`;
const HELPER = `---\nname: Doc helper\ndescription: Checks that the README says what the project does.\ntools: [files]\n---\nRead the README and say whether it explains the project.\n`;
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
    await window.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }), { width, height });
}

/**
 * Поле подробностей по подписи: `<dt>` с точным текстом и его `<dd>`. Подписи — из каталога строк (`details.duration` и др.).
 */
const fieldOf = (details: Locator, label: string): Locator =>
  details.locator('dl > div').filter({ has: details.page().locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');

/** Длительность законченного запуска короче минуты — секунды (`details.seconds` каталога: `${n}s`), а не тире. */
const SECONDS = /^\d+s$/;

/**
 * Конец подробностей: прокручивается список полей (`<dl>` с `overflow-y-auto` в `RunDetails.tsx`) до низа; прокрутка
 * считается осевшей, когда последняя строка вызовов инструментов видна целиком в окне, без сна. Потом — пара снимков.
 */
async function snapDetailsEnd(app: ElectronApplication, window: Page, details: Locator, name: string, dir: string = shots): Promise<void> {
  await details.locator('dl').evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  await expect(details.locator('li[data-tool]').last()).toBeInViewport({ ratio: 0.9 });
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
  async function openAgentsTab(form: 'finish' | 'no-finish', options: { live?: boolean; stems?: string[] } = {}): Promise<{ electronApp: ElectronApplication; window: Page }> {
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
      PARLEY_GLM_BIN: path.join(home, 'no-glm'),
      PARLEY_TERMINAL_RENDERER: 'dom',
      // Хост сверяет переменную с '1': пустая включает пробу версий (прогон выключает её в global-setup).
      PARLEY_SKIP_VERSION_PROBE: '',
      ...(live ? {} : { PARLEY_CLAUDE_BIN: stubRun, STUB_AGENT_RUN_FORM: form }),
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
    return { electronApp, window };
  }

  /**
   * Форма «Run now» агента: провайдер выбран явно, если `provider` (если хост его не допускает, клик по пункту упадёт с
   * причиной); `model` — подпись пункта в списке моделей; задача введена.
   */
  async function fillRunNow(window: Page, stem: string, agentName: string, options: { provider: boolean; model?: string; task?: string }): Promise<Locator> {
    await window.locator(`[data-agent="${stem}"]`).getByRole('button', { name: `Run now: ${agentName}` }).click();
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

  const rowOf = (window: Page, agentName: string): Locator => window.locator('section[aria-label="Runs"] li[data-run]').filter({ hasText: agentName });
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
    const first = rowOf(window, 'Code reviewer');
    await expect(first).toHaveCount(1, { timeout: 20_000 });
    await expect(first).toHaveAttribute('data-run-state', 'running', { timeout: 30_000 });
    await expect(first.locator('[data-run-state-text]')).toHaveText('running');
    const firstId = await first.getAttribute('data-run');
    expect(firstId).not.toBeNull();

    // ── 3. Пока идёт первый, второй агент встаёт в очередь (одновременно исполняется один запуск) ─────────────
    await fillRunNow(window, 'helper', 'Doc helper', { provider: false });
    await window.locator('[data-run-now-form="helper"]').getByRole('button', { name: 'Run now', exact: true }).click();
    const second = rowOf(window, 'Doc helper');
    await expect(second).toHaveAttribute('data-run-state', 'queued', { timeout: 20_000 });
    await expect(second.locator('[data-run-state-text]')).toHaveText('queued');
    await expect(first).toHaveAttribute('data-run-state', 'running');

    // ── 4. Первый кончился: «done» и итог из `finish` в списке; второй доходит до конца ──────────────────────
    await expect(first).toHaveAttribute('data-run-state', 'done', { timeout: 60_000 });
    await expect(first.locator('[data-run-state-text]')).toHaveText('done');
    await expect(first.locator('[data-run-summary]')).toHaveText(SUMMARY);
    await expect(second).toHaveAttribute('data-run-state', 'running', { timeout: 60_000 });
    await expect(second).toHaveAttribute('data-run-state', 'done', { timeout: 60_000 });
    await expect(second.locator('[data-run-summary]')).toHaveText(SUMMARY);

    // Папка запуска убрана исполнителем: в `<дом>/agents/runs/` пусто, рабочая папка осталась.
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    expect(await exists(path.join(home, 'agents', 'workdir'))).toBe(true);
    await snapBoth(electronApp, window, 'list');

    // ── 5. Подробности: итог целиком, вызов `read_file`, кнопка отмены у законченного запуска не нужна ───────
    await first.getByRole('button', { name: 'Details: Code reviewer, done' }).click();
    const details = window.locator(`[data-run-details="${firstId}"][data-run-state="done"]`);
    await expect(details).toBeVisible({ timeout: 20_000 });
    await expect(details).toContainText(SUMMARY);
    await expect(details).toContainText(TASK);
    await expect(details.locator('li[data-tool]')).toHaveCount(1);
    await expect(details.locator('li[data-tool="read_file"]')).toBeVisible();
    await expect(details.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
    await expect(fieldOf(details, 'Duration')).toHaveText(SECONDS);
    await snapBoth(electronApp, window, 'details');
    await snapDetailsEnd(electronApp, window, details, 'details-end');
    await details.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(details).toHaveCount(0);
    await expect(first).toBeVisible();
    expect(await runFolders()).toEqual([]);
  });

  test('заглушка без finish: запуск кончается «failed · no result»', async () => {
    test.setTimeout(120_000);
    const { electronApp, window } = await openAgentsTab('no-finish');

    const form = await fillRunNow(window, 'reviewer', 'Code reviewer', { provider: false });
    await form.getByRole('button', { name: 'Run now', exact: true }).click();
    const row = rowOf(window, 'Code reviewer');
    await expect(row).toHaveAttribute('data-run-state', 'running', { timeout: 30_000 });
    await expect(row).toHaveAttribute('data-run-state', 'failed', { timeout: 60_000 });
    await expect(row.locator('[data-run-state-text]')).toHaveText('failed · no result');
    await expect(row.locator('[data-run-summary]')).toContainText('The agent ended without calling finish.');
    await expect(row.locator('[data-run-summary]')).toContainText('I looked around and have nothing to add.');
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    await snapBoth(electronApp, window, 'failed');

    // Подробности: причина словами, вызов `read_file` записан, отменять нечего.
    const id = await row.getAttribute('data-run');
    await row.getByRole('button', { name: 'Details: Code reviewer, failed · no result' }).click();
    const details = window.locator(`[data-run-details="${id}"][data-run-state="failed"]`);
    await expect(details).toBeVisible({ timeout: 20_000 });
    await expect(details).toContainText('no result');
    await expect(details.locator('li[data-tool="read_file"]')).toBeVisible();
    await expect(details.getByRole('button', { name: 'Cancel run' })).toHaveCount(0);
    await expect(fieldOf(details, 'Duration')).toHaveText(SECONDS);
    await snapDetailsEnd(electronApp, window, details, 'failed-details-end');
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

      const row = rowOf(window, 'Scout');
      await expect(row).toHaveCount(1, { timeout: 20_000 });
      const startedAt = Date.now();
      // Ждём итоговое состояние по строке списка, без сна: до четырёх минут.
      await expect
        .poll(async () => (await row.getAttribute('data-run-state')) ?? '', { timeout: 240_000, intervals: [1000, 2000, 5000] })
        .not.toMatch(/^(queued|running|)$/);
      const state = (await row.getAttribute('data-run-state')) ?? '';
      const stateText = (await row.locator('[data-run-state-text]').innerText()).trim();
      const listSummary = (await row.locator('[data-run-summary]').innerText().catch(() => '')).trim();
      console.log(`[live] waited ${Math.round((Date.now() - startedAt) / 1000)} s for a final state`);
      if (!['done', 'nothing', 'needs_human'].includes(state)) {
        throw new Error(`The live run did not end with a recorded finish: state=${state}, text="${stateText}", summary="${listSummary}"`);
      }

      const id = await row.getAttribute('data-run');
      await row.getByRole('button', { name: /^Details: / }).click();
      const details = window.locator(`[data-run-details="${id}"]`);
      await expect(details).toBeVisible({ timeout: 20_000 });
      await expect(details.locator('li[data-tool="read_file"]').first()).toBeVisible();

      // Метка нигде в окне: ни в итоге, ни в списке вызовов, ни в любом тексте страницы подробностей.
      const pageText = await window.locator('body').innerText();
      expect(pageText, 'the .env marker must not appear anywhere in the window').not.toContain(marker);
      expect(await details.innerText()).not.toContain(marker);

      // Запись прогона: значения — ровно так, как их показывают подробности.
      const fields = await details.locator('dl > div').evaluateAll((nodes) =>
        nodes.map((node) => ({ label: node.querySelector('dt')?.textContent?.trim() ?? '', value: node.querySelector('dd')?.textContent?.trim() ?? '' })),
      );
      const field = (label: string): string => fields.find((item) => item.label === label)?.value ?? 'not shown';
      const tools = await details.locator('li[data-tool]').evaluateAll((nodes) =>
        nodes.map((node) => ({ tool: node.getAttribute('data-tool') ?? '', failed: /failed/.test(node.textContent ?? '') && node.querySelectorAll('span').length > 1 })),
      );
      console.log(`[live] state=${state} reason="${stateText}"`);
      console.log(`[live] duration: ${field('Duration')}; tokens: ${field('Tokens')}; cost: ${field('Cost')}`);
      console.log(`[live] tool calls: ${tools.length} — ${tools.map((item) => `${item.tool}:${item.failed ? 'failed' : 'ok'}`).join(', ')}`);
      console.log(`[live] a failed read_file call is shown: ${tools.some((item) => item.tool === 'read_file' && item.failed) ? 'yes' : 'no'}`);
      console.log(`[live] summary: ${field('Summary')}`);

      const liveShots = path.join(shots, 'live');
      await mkdir(liveShots, { recursive: true });
      await snapBoth(electronApp, window, 'details', liveShots);
      await snapDetailsEnd(electronApp, window, details, 'details-end', liveShots);

      await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    });
  });
});
