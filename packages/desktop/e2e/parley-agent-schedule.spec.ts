import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeWorkDb, workDb } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Расписания агентов Parley глазами человека (план 2026-12-07, задача 4.6) в окне 800×500.
 *
 * Настоящий хост, настоящий планировщик и очередь запусков, а вместо `claude` — `stub-agent-run.mjs` (тот же, что у «Run now»;
 * журнал его запусков включается переменной `STUB_AGENT_RUN_LOG`). Ускорителя планировщика нет и в продуктовый код его никто
 * не добавлял: срок расписания в базе сдвигается в прошлое прямой записью, а тест ждёт настоящий тик. Тик планировщика —
 * первый через случайную задержку до `SCHEDULE_JITTER_MS` (60 с) после старта хоста, дальше не реже одного раза в
 * `SCHEDULE_TICK_MS` (60 с); срок, что уже прошёл, берётся на ближайшем тике. Поэтому каждое ожидание тика — до 90 с (60 с
 * шаг и запас), а тест — 420 с: запуск окна и подготовка (до 60 с), два тика по 90 с, запуск заглушки (около 5 с), остальные
 * ожидания по 20–30 с и снимки в двух темах.
 *
 * Сценарий: форма (интервал меньше 15 минут не сохраняется, 15 — сохраняется) → срок в прошлое, тик запускает агента сам →
 * файл агента изменён, срок снова в прошлое, тик ставит расписание на паузу «agent file changed» (бейдж 1, уведомление в строке
 * статуса, новых запусков нет) → «Resume» → «Pause» → «Delete» с вопросом; запуск из шага 2 остаётся в списке запусков.
 * Снимки — в `test-results/parley-agent-schedule/` (не коммитятся), по две темы.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubRun = path.resolve(dirname, 'stub-agent-run.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-schedule');

const AGENT_NAME = 'Code reviewer';
const REVIEWER = `---\nname: ${AGENT_NAME}\ndescription: Reads the project and reports what it is.\ntools: [files]\n---\nRead the README and report in one sentence what the project is.\n`;
/** Тот же агент с лишней строкой: хеш файла другой, файл по-прежнему верный. */
const REVIEWER_CHANGED = `${REVIEWER}Name the file you read first.\n`;
const TASK = 'Read the README and report what the project is.';
const EVERY_MINUTES = 15;
const TICK_WAIT_MS = 90_000;
/**
 * «next run in 15m» с допуском 14–16 минут. Срок — через 15 минут от записи; `formatDuration` округляет до минуты, а окно считает
 * «сейчас» один раз в минуту (`useNow(60_000)`): отставшие часы дают до минуты лишнего (16m), а секунды, прошедшие после записи, —
 * до минуты меньше (14m). Меньше 14 или больше 16 при проверке сразу после записи быть не может.
 */
const NEXT_RUN = /^next run in 1[4-6]m$/;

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
async function snapBoth(app: ElectronApplication, window: Page, name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size }), { width, height });
}

/** Настройки человека git не читает: ни подписи коммитов, ни чужие шаблоны. */
function git(project: string, ...args: string[]): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Проект запуска: верх настоящего репозитория git с одним отслеживаемым файлом (рабочая папка запуска не должна лежать вне git-проекта). */
function makeRepository(project: string): void {
  git(project, 'init', '--quiet');
  git(project, 'add', 'README.md');
  git(project, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init');
}

/**
 * База хоста — `<дом>/parley.db`; дескриптор ядра один на процесс и выбирается по `PARLEY_HOME` (как в `stored-map.ts`): на время
 * вызова переменная ставится в дом теста, а после — возвращается, и дескриптор закрывается. Хост — отдельный процесс; WAL-журнал
 * SQLite разводит записи двух процессов, а хранилище расписаний читает базу на каждом тике и на каждом запросе окна.
 */
function inHome<T>(home: string, action: () => T): T {
  const before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
  try {
    return action();
  } finally {
    if (before === undefined) delete process.env['PARLEY_HOME'];
    else process.env['PARLEY_HOME'] = before;
    closeWorkDb();
  }
}

/** Срок следующего запуска — столбец `next_due_at` таблицы `agent_schedules`, строка ISO 8601 (`Date.toISOString()`, как пишет хранилище). */
function writeDue(home: string, id: string, at: Date): void {
  inHome(home, () => {
    const result = workDb().prepare('UPDATE agent_schedules SET next_due_at = ? WHERE id = ?').run(at.toISOString(), id);
    if (Number(result.changes) !== 1) throw new Error(`The schedule ${id} was not found in the database`);
  });
}

function readDue(home: string, id: string): string {
  return inHome(home, () => {
    const row = workDb().prepare('SELECT next_due_at FROM agent_schedules WHERE id = ?').get(id) as { next_due_at: string } | undefined;
    if (row === undefined) throw new Error(`The schedule ${id} was not found in the database`);
    return row.next_due_at;
  });
}

test.describe('Расписания агентов Parley в окне 800×500 (сквозная приёмка)', () => {
  let home: string;
  let project: string;
  let stubLog: string;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('parley-agent-schedule');
    project = await makeTempProject('parley-agent-schedule');
    stubLog = path.join(home, 'stub-runs.log');
    homeBefore = process.env.PARLEY_HOME;
    process.env.PARLEY_HOME = home;
    await mkdir(shots, { recursive: true });
    await mkdir(path.join(home, 'agents'), { recursive: true });
    await writeFile(path.join(home, 'agents', 'reviewer.md'), REVIEWER);
    await writeFile(path.join(project, 'README.md'), '# Demo project\n\nA tiny project for the schedules test.\n');
    makeRepository(project);
    await appendFile(stubLog, '');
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

  const runsDir = (): string => path.join(home, 'agents', 'runs');
  const runFolders = (): Promise<string[]> => readdir(runsDir()).catch(() => []);
  /** Сколько раз заглушка была запущена как агент (`--version` в журнал не пишется). */
  const stubStarts = async (): Promise<number> => (await readFile(stubLog, 'utf8')).split('\n').filter((line) => line !== '').length;

  test('расписание: форма, запуск по сроку сам, пауза «agent file changed», «Resume», «Pause», «Delete»', async () => {
    // Запуск окна и подготовка до 60 с, два настоящих тика по 90 с, заглушка около 5 с, остальное и снимки — запас.
    test.setTimeout(420_000);

    // ── Окно со стабом вместо `claude`, вкладка Agents ───────────────────────────────────────────────────────
    const env: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      PARLEY_HOME: home,
      PARLEY_CODEX_BIN: stubCodex,
      PARLEY_GLM_BIN: path.join(home, 'no-glm'),
      PARLEY_TERMINAL_RENDERER: 'dom',
      // Хост сверяет переменную с '1': пустая включает пробу версий (прогон выключает её в global-setup).
      PARLEY_SKIP_VERSION_PROBE: '',
      PARLEY_CLAUDE_BIN: stubRun,
      STUB_AGENT_RUN_FORM: 'finish',
      STUB_AGENT_RUN_LOG: stubLog,
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-agent-schedule', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.click();
    const nav = window.locator('[data-sidebar-nav]');
    await nav.getByRole('button', { name: 'Agents', exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="agents"]')).toHaveAttribute('data-active', 'true');
    await expect(window.locator('[data-agent="reviewer"]')).toBeVisible({ timeout: 20_000 });

    const block = window.locator('[data-schedules]');
    const rows = block.locator('li[data-schedule]');
    const budget = block.locator('[data-schedule-budget]');
    const runRows = window.locator('section[aria-label="Runs"] li[data-run]');
    const badge = nav.locator('[data-agents-waiting]');

    // ── 1. Блок «On schedule» пуст; форма: интервал меньше 15 минут не сохраняется и говорит почему ──────────
    await expect(block.getByRole('heading', { name: 'On schedule' })).toBeVisible({ timeout: 20_000 });
    await expect(block).toContainText('No schedules yet.');
    await expect(rows).toHaveCount(0);
    await expect(budget).toHaveText('Unattended time, last 24 hours: 0 of 180 min', { timeout: 20_000 });
    await expect(badge).toHaveCount(0);
    await snapBoth(electronApp, window, 'schedules-empty');

    await block.getByRole('button', { name: 'New schedule', exact: true }).click();
    const form = window.locator('[data-schedule-form="new"]');
    await expect(form).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Agent' })).toHaveText(AGENT_NAME);
    await expect(form.getByRole('combobox', { name: 'Project' })).toBeVisible();
    const provider = form.getByRole('combobox', { name: 'Provider' });
    await expect(provider).toBeVisible({ timeout: 20_000 });
    // Форма прокручивается, а список провайдера рисуется вне формы и при 800×500 может выйти за видимую область окна, поэтому по
    // форма уже выбрала первого провайдера, который умеет запускать агентов (`useRunTarget`), — Claude; список открывается ради снимка,
    // затем по пункту Claude кликает обычный локатор, а выбор проверяется по подписи в поле.
    const listed = await call<{ providers: Array<{ id: string; label: string }> }>(window, 'providers.list', {});
    const claudeLabel = listed.providers.find((row) => row.id === 'claude')?.label;
    if (claudeLabel === undefined) throw new Error('The host lists no claude provider');
    await provider.click();
    const providerList = window.locator('[role="listbox"]');
    await expect(providerList).toBeVisible();
    await expect(providerList.locator('[role="option"][data-provider="claude"]')).toHaveAttribute('aria-selected', 'true');
    await snapBoth(electronApp, window, 'schedule-form-provider-open');
    await expect(providerList).toBeVisible();
    // Регрессия: список не выше окна и прокручивается внутри, поэтому пункт Claude (первый) доступен обычному клику.
    await providerList.locator('[role="option"][data-provider="claude"]').click();
    await expect(providerList).toHaveCount(0);
    await expect(provider).toContainText(claudeLabel);
    await form.getByLabel('Task', { exact: true }).fill(TASK);
    await expect(form.getByRole('combobox', { name: 'Unit' })).toHaveText('minutes');

    const every = form.getByLabel('Run every', { exact: true });
    const save = form.getByRole('button', { name: 'Save', exact: true });
    // Поле интервала лежит у нижнего края прокручиваемой части: строки о нём должны быть видны на экране, а не только в дереве.
    const scroller = form.locator('.overflow-y-auto').first();
    // Прокручиваемая область до конца (внизу есть отступ под затухание): и поле, и строка под ним целиком на экране для снимков.
    const scrollToEnd = async (): Promise<void> => { await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; }); };
    await every.fill('10');
    await scrollToEnd();
    await expect(form.locator('[data-schedule-problem]')).toHaveText('The shortest interval is 15 minutes.');
    await expect(form.locator('[data-schedule-problem]')).toBeInViewport();
    await expect(every).toBeInViewport({ ratio: 1 });
    await expect(save).toBeDisabled();
    await snapBoth(electronApp, window, 'schedule-form-too-short');

    await every.fill(String(EVERY_MINUTES));
    await expect(form.locator('[data-schedule-problem]')).toHaveCount(0);
    await expect(form.locator('[data-schedule-per-day]')).toHaveText('about 96 runs a day; all schedules share 180 minutes a day');
    await scrollToEnd();
    await expect(every).toBeInViewport({ ratio: 1 });
    await expect(form.locator('[data-schedule-per-day]')).toBeInViewport({ ratio: 1 });
    await expect(save).toBeEnabled();
    await snapBoth(electronApp, window, 'schedule-form');
    await save.click();
    await expect(form).toHaveCount(0, { timeout: 20_000 });

    // Строка появилась: активна, «next run in…», проект и задание, запусков ещё не было; запусков и пауз нет — бейджа нет.
    await expect(rows).toHaveCount(1, { timeout: 20_000 });
    const row = rows.first();
    const scheduleId = await row.getAttribute('data-schedule');
    expect(scheduleId).toBeTruthy();
    const id = scheduleId as string;
    await expect(row).toHaveAttribute('data-schedule-state', 'active');
    await expect(row).toHaveAttribute('data-schedule-pause', '');
    await expect(row).toHaveAttribute('data-schedule-running', 'false');
    await expect(row.locator('[data-schedule-agent]')).toHaveText(AGENT_NAME);
    await expect(row.locator('[data-schedule-every]')).toHaveText(`every ${EVERY_MINUTES}m`);
    await expect(row.locator('[data-schedule-status]')).toHaveText(NEXT_RUN);
    await expect(row.locator('[data-schedule-task]')).toContainText(TASK);
    await expect(row.locator('[data-schedule-last]')).toHaveText('No runs yet');
    await expect(budget).toHaveText('Unattended time, last 24 hours: 0 of 180 min');
    await expect(badge).toHaveCount(0);
    expect(await stubStarts()).toBe(0);
    await snapBoth(electronApp, window, 'schedule-active');

    // ── 2. Срок в прошлое (запись в базу), настоящий тик: запуск идёт сам ──────────────────────────────────────
    const firstDue = readDue(home, id);
    writeDue(home, id, new Date(Date.now() - 60_000));
    expect(readDue(home, id)).not.toBe(firstDue);
    await expect(row).toHaveAttribute('data-schedule-running', 'true', { timeout: TICK_WAIT_MS });
    await expect(row.locator('[data-schedule-status]')).toHaveText('running');
    await snapBoth(electronApp, window, 'schedule-running');
    // Заглушка держит запуск около 5 с: если снимки не уложились и он уже кончился, снимки «идёт» не нужны — они показали бы другое.
    if ((await row.getAttribute('data-schedule-running')) !== 'true') {
      for (const theme of ['light', 'dark']) await rm(path.join(shots, `schedule-running-${theme}.png`), { force: true });
      console.log('[schedule] the run ended before the running screenshots were taken: they were removed');
    }
    await expect(row).toHaveAttribute('data-schedule-running', 'false', { timeout: 60_000 });
    await expect(row.locator('[data-schedule-last]')).toHaveText(/^Last run: done · /, { timeout: 20_000 });
    await expect(runRows).toHaveCount(1, { timeout: 20_000 });
    await expect(runRows.first()).toHaveAttribute('data-run-state', 'done');
    await expect(runRows.first()).toContainText(AGENT_NAME);
    const runId = await runRows.first().getAttribute('data-run');
    expect(runId).toBeTruthy();
    expect(await stubStarts()).toBe(1);
    // Срок ушёл вперёд от момента тика (читается из базы и из строки): через 15 минут, а не в прошлом.
    const movedDue = Date.parse(readDue(home, id));
    expect(movedDue).toBeGreaterThan(Date.now() + (EVERY_MINUTES - 1) * 60_000);
    expect(movedDue).toBeLessThanOrEqual(Date.now() + EVERY_MINUTES * 60_000);
    await expect(row.locator('[data-schedule-status]')).toHaveText(NEXT_RUN);
    // Предел суток не исчерпан: «N of 180 min», N мал (запуск заглушки идёт секунды).
    await expect(budget).toHaveText(/^Unattended time, last 24 hours: \d+ of 180 min$/);
    const spent = Number(/: (\d+) of 180 min$/.exec((await budget.innerText()).trim())?.[1]);
    expect(spent).toBeLessThanOrEqual(5);
    await expect(badge).toHaveCount(0);
    await snapBoth(electronApp, window, 'schedule-done');

    // ── 3. Файл агента изменён, срок снова в прошлое: следующий тик не запускает, а ставит паузу ───────────────
    await writeFile(path.join(home, 'agents', 'reviewer.md'), REVIEWER_CHANGED);
    writeDue(home, id, new Date(Date.now() - 60_000));
    await expect(row).toHaveAttribute('data-schedule-state', 'paused', { timeout: TICK_WAIT_MS });
    await expect(row).toHaveAttribute('data-schedule-pause', 'agent-changed');
    await expect(row).toHaveAttribute('data-schedule-running', 'false');
    await expect(row.locator('[data-schedule-status]')).toHaveText('paused · the agent file changed after the schedule was saved; Resume accepts the new file');
    await expect(nav.locator('[data-agents-waiting="1"]')).toBeVisible();
    // Уведомление хоста в строке статуса — его собственное предложение с именем агента.
    const notice = window.getByText(`Schedule for "${AGENT_NAME}" is paused: the agent file changed after the schedule was saved.`, { exact: true });
    // Текст держит `<span class="truncate">` строки статуса (`StatusBar.tsx`, `noticeLine`): свежее уведомление минуту держит
    // минимальную ширину, поэтому при 800 px оно на экране и шире нуля; в DOM текст лежит целиком, даже если обрезан многоточием.
    await expect(notice).toHaveCount(1);
    await expect(notice).toHaveText(`Schedule for "${AGENT_NAME}" is paused: the agent file changed after the schedule was saved.`);
    const noticeBox = await notice.boundingBox();
    console.log(`[schedule] notice box: ${noticeBox === null ? 'none' : `${noticeBox.width}x${noticeBox.height}`}`);
    await expect(notice).toBeInViewport();
    expect(noticeBox?.width ?? 0).toBeGreaterThan(0);
    // Запусков не прибавилось: ни строки в списке, ни старта заглушки, ни записи «skipped».
    await expect(runRows).toHaveCount(1);
    await expect(row.locator('[data-schedule-last]')).toHaveText(/^Last run: done · /);
    expect(await stubStarts()).toBe(1);
    await snapBoth(electronApp, window, 'schedule-paused');

    // ── 4. «Resume»: расписание снова активно, бейджа нет, срок снова через интервал ──────────────────────────
    await row.getByRole('button', { name: `Resume: ${AGENT_NAME}`, exact: true }).click();
    await expect(row).toHaveAttribute('data-schedule-state', 'active', { timeout: 20_000 });
    await expect(row).toHaveAttribute('data-schedule-pause', '');
    await expect(badge).toHaveCount(0);
    await expect(row.locator('[data-schedule-status]')).toHaveText(NEXT_RUN);
    expect(Date.parse(readDue(home, id))).toBeGreaterThan(Date.now() + (EVERY_MINUTES - 1) * 60_000);

    // ── 5. «Pause» — сразу, без вопроса; «Delete» спрашивает и называет агента, проект и интервал ─────────────
    await row.getByRole('button', { name: `Pause: ${AGENT_NAME}`, exact: true }).click();
    await expect(row.locator('[data-schedule-confirm]')).toHaveCount(0);
    await expect(row).toHaveAttribute('data-schedule-state', 'paused', { timeout: 20_000 });
    await expect(row).toHaveAttribute('data-schedule-pause', 'human');
    await expect(row.locator('[data-schedule-status]')).toHaveText('paused');
    await expect(badge).toHaveCount(0);

    await row.getByRole('button', { name: `Delete: ${AGENT_NAME}`, exact: true }).click();
    const confirm = row.locator('[data-schedule-confirm]');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(AGENT_NAME);
    await expect(confirm).toContainText(project);
    await expect(confirm).toContainText(`every ${EVERY_MINUTES}m`);
    await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
    await snapBoth(electronApp, window, 'schedule-delete-confirm');
    await confirm.getByRole('button', { name: 'Delete schedule', exact: true }).click();
    await expect(rows).toHaveCount(0, { timeout: 20_000 });
    await expect(block).toContainText('No schedules yet.');
    // Запуск из шага 2 остался в списке запусков.
    await expect(runRows).toHaveCount(1);
    await expect(runRows.first()).toHaveAttribute('data-run', runId as string);
    await expect(runRows.first()).toHaveAttribute('data-run-state', 'done');

    // ── Конец: папок запусков нет, заглушка стартовала ровно один раз ─────────────────────────────────────────
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    expect(await stubStarts()).toBe(1);
  });
});
