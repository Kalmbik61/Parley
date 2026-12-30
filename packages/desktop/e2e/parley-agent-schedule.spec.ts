import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeWorkDb, workDb } from '@parley/core';
import type { BacklogSnapshot, ConsentMethodResults, DispatchView, EventData, EventName, ParleyAgentsMethodResults, Result } from '@parley/protocol';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { expectReviewInView } from './review-visibility.js';
import { addTask } from './add-task.js';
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
 * Сценарий: раздел Schedules, форма (свой интервал — под «Other…»; меньше 15 минут не сохраняется, 15 — сохраняется) → срок
 * в прошлое, тик запускает агента сам → файл агента изменён, срок снова в прошлое, тик ставит расписание на паузу «agent file
 * changed» (бейдж 1, уведомление в строке статуса, новых запусков нет) → переключатель: Resume → Pause → «Delete» из меню с
 * вопросом; запуск из шага 2 остаётся в разделе Runs.
 * Снимки — в `test-results/parley-agent-schedule/` (не коммитятся), по две темы.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubRun = path.resolve(dirname, 'stub-agent-run.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');
const stubSession = path.resolve(dirname, 'stub-echo-agent.mjs');
const shots = path.resolve(dirname, '../test-results/parley-agent-schedule');
const auditShots = path.resolve(dirname, '../test-results/parley-agents-audit');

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
async function snapBoth(app: ElectronApplication, window: Page, name: string, directory = shots): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(app, window, theme);
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 20_000 });
    await window.screenshot({ path: path.join(directory, `${name}-${theme}.png`), scale: 'css' });
  }
  await setTheme(app, window, 'light');
}

async function setWindow(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentBounds({ x: 0, y: 0, ...size }), { width, height });
  await expect.poll(async () => (await app.firstWindow()).evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
}

/** Штатное имя CLI в изолированном PATH. Переменные заглушки задаёт сама обёртка. */
async function stubEnvironment(home: string, stub: string, stubEnv: Record<string, string>): Promise<Record<string, string>> {
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, 'node'));
  await symlink(stubCodex, path.join(bin, 'codex'));
  const version = stub === stubSession
    ? 'if (process.argv[2] === "--version") { console.log("2.1.314 (Claude Code)"); process.exit(0); }\n' : '';
  await writeFile(path.join(bin, 'claude'),
    `#!/usr/bin/env node\n${version}Object.assign(process.env, ${JSON.stringify(stubEnv)});\nimport(${JSON.stringify(pathToFileURL(stub).href)});\n`,
    { mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  for (const key of Object.keys(env)) {
    if (/^(PARLEY|HARNAS)_.*_BIN$/.test(key) || /(?:^|_)(?:TOKEN|API_KEY|ACCESS_KEY|SECRET)(?:_|$)/.test(key)) delete env[key];
  }
  delete env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS;
  return {
    ...env,
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: home,
    PARLEY_APP_DATA: path.join(home, 'app-data'),
    PARLEY_HOME: home,
    PARLEY_WORKTREE_ROOT: path.join(home, 'worktrees'),
    PARLEY_TERMINAL_RENDERER: 'dom',
    PARLEY_SKIP_VERSION_PROBE: '',
    PARLEY_GROK_BIN: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
  };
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
  let projectParent: string;
  let project: string;
  let stubLog: string;
  let app: ElectronApplication | null = null;
  let homeBefore: string | undefined;

  test.beforeEach(async () => {
    home = await makeTempHome('parley-agent-schedule');
    projectParent = await makeTempProject('parley-agent-schedule');
    project = path.join(projectParent, 'repository');
    await mkdir(project);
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
    await rm(projectParent, { recursive: true, force: true });
  });

  const runsDir = (): string => path.join(home, 'agents', 'runs');
  const runFolders = (): Promise<string[]> => readdir(runsDir()).catch(() => []);
  /** Сколько раз заглушка была запущена как агент (`--version` в журнал не пишется). */
  const stubStarts = async (): Promise<number> => (await readFile(stubLog, 'utf8')).split('\n').filter((line) => line !== '').length;

  test('будни в 09:00, частый таймер, Run now в сохранённой работе, Runs и результат Review', async () => {
    // Правило Review ждёт двухминутный отсчёт и тик диспетчера. После сдачи ждём ещё один тик диспетчера и тик таймера.
    test.setTimeout(480_000);
    const agent = 'Release reviewer';
    const timerName = 'Release notes check';
    const ruleName = 'Release Review rule';
    const task = 'Check the release notes';
    const model = 'haiku';
    const manualTitle = 'Verify the migration notes';
    const savedTitle = 'Scheduled releases';
    const argvLog = path.join(home, 'session-launches.jsonl');
    const mcpLog = path.join(home, 'session-tools.jsonl');
    const worktreeRoot = path.join(home, 'worktrees');
    await mkdir(auditShots, { recursive: true });
    await writeFile(argvLog, '');
    await writeFile(mcpLog, '');
    await writeFile(path.join(home, 'agents', 'release-reviewer.md'),
      `---\nname: ${agent}\ndescription: Reviews the release notes.\nmode: session\nprovider: claude\ncolor: teal\n---\nReview the release notes.\n`);
    // Правила проекта уже есть: без них первая сессия кладёт PARLEY.md, и его тост закрывает тост «Open board».
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    const env = await stubEnvironment(home, stubSession, {
      STUB_ARGV_LOG: argvLog, STUB_MCP_LOG: mcpLog, STUB_RELEASE_WORKTREE_ROOT: worktreeRoot,
    });
    // Проверяем полный режим со штатным включённым Lean для доски.
    env.PARLEY_LEAN_AGENTS = '1';
    await mkdir(worktreeRoot);
    // Согласие Claude к родителю не покрывает вложенный Git-репозиторий.
    const trusted = { hasTrustDialogAccepted: true };
    const claudeStateFile = path.join(home, '.claude.json');
    const claudeState = {
      projects: {
        [projectParent]: trusted,
        [path.join(projectParent, 'unrelated')]: { hasTrustDialogAccepted: false, lastCost: 1 },
      },
    };
    const readClaudeState = async (): Promise<unknown> => JSON.parse(await readFile(claudeStateFile, 'utf8'));
    await writeFile(claudeStateFile, JSON.stringify(claudeState));
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
    const granted = await call<ConsentMethodResults['trust.grant']>(window, 'trust.grant', { folder: project, by: 'window' });
    expect(granted.folder).toMatchObject({ folder: project, by: 'window' });

    const createWork = (title: string) => call<{ workId: string }>(window, 'works.create', { projectPath: project, title, goal: '' });
    const saved = await createWork(savedTitle);
    const other = await createWork('Current work');
    const workCard = (id: string) => window.locator(`[data-work-key="${project} ${id}"]:not([role="tab"])`);
    await expect(workCard(saved.workId)).toHaveCount(1, { timeout: 20_000 });
    await workCard(other.workId).locator('[data-work-title]').first().click();

    const nav = window.locator('[data-sidebar-nav]');
    const openSchedules = async (): Promise<void> => {
      // Пока идут записи агентов, в имя кнопки входит их счётчик («Agents 2 …»), поэтому только начало имени.
      await nav.getByRole('button', { name: /^Agents/ }).click();
      await window.getByRole('button', { name: 'Schedules', exact: true }).click();
    };
    const form = window.locator('[data-schedule-form]');
    const select = async (field: string, option: string): Promise<void> => {
      await form.getByRole('combobox', { name: field, exact: true }).click();
      await window.getByRole('option', { name: option, exact: true }).click();
    };
    const schedules = window.locator('[data-schedules]');
    const row = (name: string) => schedules.locator('[data-schedule]:visible').filter({ has: window.getByText(name, { exact: true }) });
    const menu = async (name: string, item: string): Promise<void> => {
      await row(name).getByRole('button', { name: `Schedule actions: ${name}`, exact: true }).click();
      await window.getByRole('menuitem', { name: item, exact: true }).click();
    };
    const dispatches = () => call<DispatchView[]>(window, 'board.dispatch.list', { projectPath: project });
    const waitForDispatch = async (matches: (dispatch: DispatchView) => boolean, timeout = TICK_WAIT_MS): Promise<DispatchView> => {
      let found: DispatchView | undefined;
      await expect.poll(async () => {
        found = (await dispatches()).find(matches);
        return found?.id;
      }, { timeout }).toBeTruthy();
      if (found === undefined) throw new Error('No matching dispatch');
      return found;
    };
    const logs = async <T,>(file: string): Promise<T[]> =>
      (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
    const launchOf = async (sessionId: string) => (await logs<{
      argv: string[]; cwd: string; env: { PARLEY_SESSION_ID?: string; HARNAS_SESSION_ID?: string };
    }>(argvLog)).find(({ env }) => (env.PARLEY_SESSION_ID ?? env.HARNAS_SESSION_ID) === sessionId);
    const stubLaunched = (sessionId: string) => expect.poll(() => launchOf(sessionId), { timeout: 30_000 }).toBeDefined();
    const historyOf = (scheduleId: string) =>
      call<ParleyAgentsMethodResults['agents.scheduleHistory']>(window, 'agents.scheduleHistory', { scheduleId });
    const toolsOf = async (sessionId: string, tool: string) => (await logs<{
      session: string; tool: string; isError: boolean; text: string;
    }>(mcpLog)).filter(entry => entry.session === sessionId && entry.tool === tool);

    await openSchedules();
    await schedules.getByRole('button', { name: 'New schedule', exact: true }).click();
    await select('Agent', agent);
    await form.getByLabel('Name', { exact: true }).fill(timerName);
    await form.getByRole('button', { name: 'Weekdays', exact: true }).click();
    await expect(form.getByLabel('At', { exact: true })).toHaveValue('09:00');
    const preview = form.locator('[data-schedule-preview]');
    const weekdayAtNine = '(?:Mon|Tue|Wed|Thu|Fri),?\\s+0?9:00\\s+AM';
    await expect(preview).toHaveText(new RegExp(`^Next: ${weekdayAtNine}( · ${weekdayAtNine}){2} · your local time$`));
    await preview.scrollIntoViewIfNeeded();
    await expect(preview).toBeInViewport({ ratio: 1 });
    await snapBoth(electronApp, window, 'schedule-weekdays-form', auditShots);
    await select('Workspace', savedTitle);
    await expect(form.getByRole('combobox', { name: 'Provider', exact: true })).toContainText('Claude');
    await expect(form.getByLabel('Start without me')).toHaveCount(0);
    await form.getByLabel('Task', { exact: true }).fill(task);
    await form.getByRole('combobox', { name: 'Model', exact: true }).fill('haiku');
    await form.getByRole('button', { name: 'Every 30 min', exact: true }).click();
    await expect(form.locator('[data-schedule-per-day]')).toHaveText('about 48 runs a day');
    await form.locator('[data-schedule-per-day]').scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'schedule-half-hour-form', auditShots);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(row(timerName).locator('[data-schedule-every]')).toHaveText('every 30m', { timeout: 20_000 });
    const timerId = await row(timerName).getAttribute('data-schedule');
    if (timerId === null) throw new Error('Saved timer has no id');

    // У старой записи есть срок и согласие на запуск без человека, но нет отметки о полных правах.
    inHome(home, () => {
      const changed = workDb().prepare("UPDATE agent_schedules SET session_access = NULL WHERE id = ? AND session_access = 'full'").run(timerId);
      expect(Number(changed.changes)).toBe(1);
    });
    await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
    const timerRow = row(timerName);
    await expect(timerRow).toHaveAttribute('data-schedule-state', 'paused');
    await expect(timerRow).toHaveAttribute('data-schedule-pause', 'resave-required');
    await expect(timerRow.getByRole('button', { name: 'Run now', exact: true })).toBeDisabled();
    await expect(timerRow.getByRole('button', { name: `Resume: ${timerName}`, exact: true })).toHaveCount(0);
    expect(await dispatches()).toEqual([]);
    await snapBoth(electronApp, window, 'schedule-resave-required', auditShots);
    await timerRow.getByRole('button', { name: `Review: ${timerName}`, exact: true }).click();
    await expect(form.getByLabel('Task', { exact: true })).toHaveValue(task);
    await expect(form.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('haiku');
    await expect(form.locator('[data-schedule-permissions]')).toBeInViewport({ ratio: 0.99 });
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(timerRow).toHaveAttribute('data-schedule-state', 'active');
    await expect(timerRow).toHaveAttribute('data-schedule-pause', '');
    await expect(timerRow.getByRole('button', { name: 'Run now', exact: true })).toBeEnabled();

    await menu(timerName, 'Edit');
    await expect(form.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('haiku');
    await form.getByRole('button', { name: 'Weekdays', exact: true }).click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(row(timerName).locator('[data-schedule-every]')).toHaveText('Weekdays at 09:00');
    await menu(timerName, 'Edit');
    await expect(form.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('haiku');
    await form.getByRole('button', { name: 'Every 30 min', exact: true }).click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(row(timerName).locator('[data-schedule-every]')).toHaveText('every 30m');
    await expect(row(timerName)).toHaveAttribute('data-schedule', timerId);
    const nextDueAt = readDue(home, timerId);
    const requests = await window.evaluateHandle(() => {
      const { parley } = globalThis as unknown as {
        parley: { on<E extends EventName>(event: E, listener: (data: EventData<E>) => void): () => void };
      };
      const seen: { sessionId: string | undefined; kind: string }[] = [];
      parley.on('activity.changed', ({ ref, activity, terminalStatus }) => {
        if (activity.activity === 'blocked' || activity.need != null || terminalStatus?.state === 'blocked') {
          seen.push({ sessionId: ref.sessionId, kind: activity.need?.kind ?? 'blocked' });
        }
      });
      parley.on('consents.changed', ({ upsert }) => {
        for (const card of upsert) {
          if (card.state === 'pending') {
            seen.push({ sessionId: 'ref' in card ? card.ref.sessionId : card.requestedBy.sessionId, kind: card.kind });
          }
        }
      });
      return seen;
    });
    expect(await readClaudeState()).toEqual(claudeState);
    await row(timerName).getByRole('button', { name: 'Run now', exact: true }).click();
    await expect(window.locator('[data-run-now-form]')).toHaveCount(0);
    await window.getByRole('button', { name: 'Open board', exact: true }).click({ timeout: 40_000 });
    // Flow открывает панель задачи запуска; она закрывается, и дальше проверки идут по доске.
    await window.locator('[data-task-panel]').press('Escape', { timeout: 20_000 });
    await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
    const run = await waitForDispatch(dispatch => dispatch.trigger === 'schedule' && dispatch.runRef !== null);
    expect(run).toMatchObject({ provider: 'claude', model, workProjectPath: project, workId: saved.workId, worktree: true });
    expect((await historyOf(timerId)).dispatches).toEqual([
      expect.objectContaining({ id: run.id, cardId: run.cardId, trigger: 'schedule', model }),
    ]);
    expect(readDue(home, timerId)).toBe(nextDueAt);
    expect(run.runRef).toMatch(new RegExp(`^${saved.workId}/s-\\d+$`));
    const ref = { projectPath: project, workId: saved.workId, sessionId: run.runRef!.split('/')[1]! };
    await stubLaunched(ref.sessionId);
    const launch = (await launchOf(ref.sessionId))!;
    const modelFlag = launch.argv.indexOf('--model');
    expect(modelFlag).toBeGreaterThanOrEqual(0);
    expect(launch.argv[modelFlag + 1]).toBe(model);
    const permissionFlag = launch.argv.indexOf('--permission-mode');
    expect(permissionFlag).toBeGreaterThanOrEqual(0);
    expect(launch.argv[permissionFlag + 1]).toBe('dontAsk');
    for (const obsolete of ['--tools', '--setting-sources', '--strict-mcp-config']) {
      expect(launch.argv).not.toContain(obsolete);
    }
    const settingsFlag = launch.argv.indexOf('--settings');
    expect(settingsFlag).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(await readFile(launch.argv[settingsFlag + 1]!, 'utf8'))).toMatchObject({
      permissions: { defaultMode: 'dontAsk', allow: expect.arrayContaining(['Bash']) },
    });
    const artifact = 'README.md';
    const change = 'Check the migration checklist.';
    const worktree = await realpath(launch.cwd);
    expect(worktree.startsWith((await realpath(worktreeRoot)) + path.sep)).toBe(true);
    // Полное сравнение исключает новые отметки у worktree и его родителей и проверяет сохранность других записей.
    expect(await readClaudeState()).toEqual({
      projects: { ...claudeState.projects, [project]: trusted },
    });
    await expect.poll(() => readFile(path.join(worktree, artifact), 'utf8')).toContain(`\n## Publishing\n\n${change}\n`);
    expect(await readFile(path.join(project, artifact), 'utf8')).not.toContain(change);

    const sendToStub = (command: string) => window.evaluate(([target, data]) => {
      (globalThis as unknown as { parley: { notify: (method: string, params: unknown) => void } })
        .parley.notify('pty.input', { ref: target, data });
    }, [ref, `${command}\r`] as const);
    await sendToStub('STUB_MCP get_map {"field":"title"}');
    await expect.poll(async () => (await toolsOf(ref.sessionId, 'get_map')).at(-1), { timeout: 30_000 })
      .toMatchObject({ isError: false, text: expect.stringContaining(savedTitle) });
    const card = (column: string, id: string) => window.locator(`section[data-flow-column][aria-label="${column}"] article[data-task="${id}"]`);
    await expect(card('In progress', run.cardId)).toContainText(task, { timeout: 20_000 });

    const review = window.getByRole('region', { name: 'Review', exact: true });
    await review.getByRole('button', { name: 'Review column actions' }).click();
    await window.getByRole('menuitem', { name: 'Column rule…' }).click();
    await expect(form.getByRole('combobox', { name: 'Column', exact: true })).toHaveText('Review');
    await select('Agent', agent);
    await select('Workspace', savedTitle);
    await form.getByLabel('Name', { exact: true }).fill(ruleName);
    await form.getByLabel('Rule prompt', { exact: true }).fill('Review the change and its report.');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    const chip = review.getByRole('button', { name: `${agent} starts here`, exact: true });
    await chip.scrollIntoViewIfNeeded();
    // Не 1: у чипа в колонке Flow дробные координаты.
    await expect(chip).toBeInViewport({ ratio: 0.99 });

    // Другая карточка того же стаба: явный ход человека должен запустить правило.
    const take = async (title: string): Promise<string> => {
      const id = await addTask(window, project, title);
      const { version } = await call<BacklogSnapshot>(window, 'backlog.get', { projectPath: project });
      await call(window, 'backlog.take', { projectPath: project, id, version, commandId: `take-${id}`, target: ref });
      return id;
    };
    const manualId = await take(manualTitle);
    await card('In progress', manualId).click({ button: 'right' });
    await window.locator('[data-card-action="status"]').click();
    await window.locator('[data-status="review"]').click();
    await expect(card('Review', manualId)).toBeVisible({ timeout: 20_000 });
    const reviewed = await waitForDispatch(dispatch =>
      dispatch.trigger === 'rule:review' && dispatch.cardId === manualId && dispatch.state === 'running', 210_000);
    expect(reviewed.runRef).toMatch(new RegExp(`^${saved.workId}/s-\\d+$`));
    const reviewerId = reviewed.runRef!.split('/')[1]!;
    expect(reviewerId).not.toBe(ref.sessionId);
    await stubLaunched(reviewerId);
    expect((await launchOf(reviewerId))!.argv).not.toContain('dontAsk');

    // Две явные сдачи через MCP одной сессии: вторая меняет последний отчёт, но не результат первого тикета.
    const secondTitle = 'Check the deployment notes';
    const secondId = await take(secondTitle);

    const submit = async (cardId: string, summary: string, artifact: string): Promise<void> => {
      const report = { status: 'done', summary, artifacts: [{ kind: 'doc', path: artifact }], backlog: [cardId] };
      await sendToStub(`STUB_MCP report ${JSON.stringify(report)}`);
      await expect.poll(async () => (await toolsOf(ref.sessionId, 'report')).at(-1), { timeout: 30_000 })
        .toMatchObject({ isError: false, text: expect.stringContaining(`"review":["${cardId}"]`) });
    };

    const summary = 'Checked the release notes.\nAdded a publishing reminder.';
    const secondSummary = 'Checked the deployment notes.';
    const secondArtifact = 'deployment.md';
    await writeFile(path.join(worktree, secondArtifact), '# Deployment\n');
    await submit(run.cardId, summary, artifact);
    await submit(secondId, secondSummary, secondArtifact);

    const snapshot = await call<BacklogSnapshot>(window, 'backlog.get', { projectPath: project });
    const reviewAt = snapshot.items.find(item => item.id === run.cardId)?.review;
    if (reviewAt === undefined) throw new Error('The first submission has no Review timestamp');
    const reviewCard = card('Review', run.cardId);
    await reviewCard.click({ button: 'right' });
    await expect(window.getByRole('menuitem', { name: `Start ${agent}`, exact: true })).toBeEnabled({ timeout: 20_000 });
    await window.keyboard.press('Escape');
    expect((await requests.jsonValue()).filter(request => request.sessionId === ref.sessionId)).toEqual([]);
    expect((await dispatches()).filter(dispatch => dispatch.trigger === 'rule:review').map(dispatch => dispatch.cardId))
      .toEqual([manualId]);
    await chip.scrollIntoViewIfNeeded();
    await snapBoth(electronApp, window, 'board-review-rule', auditShots);

    const submitted = /^Submitted report · .+/;
    const secondCard = card('Review', secondId);
    await expect(secondCard.getByText(submitted)).toBeVisible();
    await expect(secondCard).toContainText(secondSummary);
    await expect(secondCard).not.toContainText('Checked the release notes.');
    const manualCard = card('Review', manualId);
    const manualView = manualCard.getByRole('button', { name: manualTitle, exact: true });
    await expect(manualView).toBeVisible();
    await expect(manualCard).not.toContainText('Checked the release notes.');
    await expect(manualCard).not.toContainText(secondSummary);
    await manualView.click();
    const manualTicket = window.locator('[data-task-panel]');
    const manualResult = manualTicket.locator('[data-board-review-result]');
    await expect(manualResult.getByRole('heading', { name: 'Work result', exact: true })).toBeVisible();
    await expect(manualResult.getByRole('heading', { name: submitted })).toHaveCount(0);
    await expect(manualResult).not.toContainText('Checked the release notes.');
    await expect(manualResult).not.toContainText(secondSummary);
    await manualTicket.press('Escape');
    await expect(manualTicket).toHaveCount(0);

    const viewResult = reviewCard.getByRole('button', { name: task, exact: true });
    const previewBody = reviewCard.getByText(submitted);
    await expect(previewBody).toBeVisible();
    await expect(reviewCard).toContainText('Checked the release notes.');
    await expect(reviewCard).not.toContainText(secondSummary);
    await viewResult.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
    await expectReviewInView(viewResult);
    await expectReviewInView(previewBody);
    await snapBoth(electronApp, window, 'board-review-preview', auditShots);
    await viewResult.click();
    const ticket = window.locator('[data-task-panel]');
    const result = ticket.locator('[data-board-review-result]');
    await expect(result.getByRole('heading', { name: 'Work result', exact: true })).toBeVisible();
    await expect(result.getByRole('heading', { name: submitted })).toBeVisible();
    await expect(result.locator('time[datetime]')).toHaveAttribute('datetime', reviewAt);
    const reportBody = result.getByText(summary, { exact: true });
    await expect(reportBody).toBeVisible();
    expect(await reportBody.textContent()).toBe(summary);
    await expect(result).not.toContainText(secondSummary);
    await expect(result.getByText(artifact, { exact: true })).toBeVisible();
    await expect(result.getByText(secondArtifact, { exact: true })).toHaveCount(0);
    await snapBoth(electronApp, window, 'board-review-result', auditShots);
    await result.getByRole('button', { name: 'Show changes', exact: true }).click();
    await expectReviewInView(result.locator('pre'), `+${change}`);
    await snapBoth(electronApp, window, 'board-review-changes', auditShots);
    await ticket.press('Escape');
    await expect(ticket).toHaveCount(0);
    await expect(reviewCard).toBeVisible();

    // Хост отмечает сданную карточку как done при обходе диспетчера (60 с), отдельно от её перехода в Review.
    await waitForDispatch(dispatch => dispatch.id === run.id && dispatch.state === 'done', TICK_WAIT_MS);
    // Открытие из Runs переключает на сохранённую работу, даже если выбрана другая.
    await workCard(other.workId).locator('[data-work-title]').first().click();
    await nav.getByRole('button', { name: /^Agents/ }).click();
    await window.getByRole('button', { name: 'Runs', exact: true }).click();
    const runs = window.getByRole('region', { name: 'Runs', exact: true });
    const running = runs.locator(`[data-activity="card:${reviewed.id}"]`);
    const completed = runs.locator(`[data-activity="card:${run.id}"]`);
    await expect(running).toHaveAttribute('data-run-state', 'running');
    await expect(completed).toHaveAttribute('data-run-state', 'done', { timeout: TICK_WAIT_MS });
    await expect(running).toBeInViewport();
    await expect(completed).toBeInViewport();
    await snapBoth(electronApp, window, 'runs-scheduled-mixed', auditShots);
    await completed.getByRole('button').click();
    await window.locator(`[data-card-run-details="${run.id}"]`).getByRole('button', { name: 'Open session', exact: true }).click();
    await expect(window.locator(`[role="tab"][data-work-key="${project} ${saved.workId}"][data-tab-id="terminal:${ref.sessionId}"]`))
      .toHaveAttribute('data-active', 'true');
    // Сессия запуска по расписанию не стоит в общем списке карточки: её открывают из запуска, блока или истории.
    await expect(workCard(saved.workId).locator(`[data-session-id="${ref.sessionId}"]`)).toHaveCount(0);
    await expect(workCard(saved.workId).locator('[data-scheduled-agents]')).toBeVisible();
    await snapBoth(electronApp, window, 'scheduled-session-sidebar', auditShots);

    await openSchedules();
    await expect(row(ruleName).locator('[data-schedule-every]')).toHaveText('A card enters Review');
    await snapBoth(electronApp, window, 'schedule-table', auditShots);
    await menu(ruleName, 'History');
    const ruleHistory = window.getByRole('dialog', { name: `History · ${ruleName}` });
    await expect(ruleHistory.getByRole('listitem')).toHaveCount(1, { timeout: 20_000 });
    await expect(ruleHistory.getByRole('listitem')).toContainText(`Card ${manualId} · Running`);
    await ruleHistory.press('Escape');

    // Кроме Run now в той же истории должен появиться и запуск по настоящему тику.
    writeDue(home, timerId, new Date(Date.now() - 60_000));
    const scheduled = await waitForDispatch(dispatch => dispatch.trigger === 'schedule' && dispatch.id !== run.id);
    const history = await historyOf(timerId);
    expect(history.dispatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: scheduled.id, cardId: scheduled.cardId, workId: saved.workId, trigger: 'schedule', model }),
      expect.objectContaining({ id: run.id, trigger: 'schedule', model }),
    ]));
    await menu(timerName, 'History');
    await expect(window.getByRole('dialog', { name: `History · ${timerName}` }).getByRole('listitem')
      .filter({ hasText: `Card ${scheduled.cardId} ·` }))
      .toContainText(`Card ${scheduled.cardId} ·`, { timeout: 20_000 });
  });

  test('молчащая сессия по Run now завершается с причиной в Runs', async () => {
    test.setTimeout(120_000);
    const agent = 'Quiet reviewer';
    const reason = 'The scheduled session showed no sign of readiness or work within 20 seconds after launch.';
    const claudeStateFile = path.join(home, '.claude.json');
    await writeFile(claudeStateFile, JSON.stringify({ projects: {} }));
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    const env = await stubEnvironment(home, stubSession, { STUB_NO_HOOKS: '1' });
    // Режим задаёт обёртка. Не наследуем режимы заглушки из окружения запуска Playwright.
    for (const key of Object.keys(env)) {
      if (key.startsWith('STUB_')) delete env[key];
    }
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { folder } = await call<Result<'trust.grant'>>(window, 'trust.grant', { folder: project, by: 'window' });
    expect(folder).toMatchObject({ folder: project, by: 'window' });
    const { workId } = await call<Result<'works.create'>>(window, 'works.create', {
      projectPath: project, title: 'Scheduled startup', goal: '',
    });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    const { stem } = await call<Result<'agents.create'>>(window, 'agents.create', {
      name: agent, mode: 'session', provider: 'claude', tools: [], instructions: TASK,
    });
    await expect.poll(async () => {
      const { agents } = await call<Result<'agents.list'>>(window, 'agents.list', {});
      return agents.find(entry => entry.stem === stem)?.name;
    }).toBe(agent);
    const { id } = await call<Result<'agents.saveSchedule'>>(window, 'agents.saveSchedule', {
      id: null, agent: stem, projectPath: project, workId, task: TASK, provider: 'claude', model: null,
      when: { every: EVERY_MINUTES }, sessionAccess: 'full',
    });
    expect(JSON.parse(await readFile(claudeStateFile, 'utf8')).projects[project]).toBeUndefined();

    const invitations = await window.evaluateHandle(() => {
      const { parley } = globalThis as unknown as {
        parley: { on<E extends EventName>(event: E, listener: (data: EventData<E>) => void): () => void };
      };
      const seen: string[] = [];
      parley.on('host.notice', ({ kind }) => {
        if (kind === 'trust-wait' || kind === 'startup-wait' || kind === 'board-start-failed') seen.push(kind);
      });
      parley.on('activity.changed', ({ activity, terminalStatus }) => {
        if (activity.activity === 'blocked' || activity.need != null || terminalStatus?.state === 'blocked') {
          seen.push(activity.need?.kind ?? 'blocked');
        }
      });
      parley.on('consents.changed', ({ upsert }) => {
        for (const card of upsert) if (card.state === 'pending') seen.push(card.kind);
      });
      return seen;
    });

    const run = await call<Result<'agents.runScheduleNow'>>(window, 'agents.runScheduleNow', { id });
    if (run.kind !== 'card') throw new Error('Session timer did not dispatch a board card');
    const dispatch = async () =>
      (await call<DispatchView[]>(window, 'board.dispatch.list', { projectPath: project })).find(row => row.id === run.dispatchId);
    await expect.poll(dispatch, { timeout: TICK_WAIT_MS }).toMatchObject({
      trigger: 'schedule', state: 'running', cardId: run.cardId, workId, worktree: true,
    });
    const sessionId = (await dispatch())?.runRef?.match(/^w-\d+\/(s-\d+)$/)?.[1];
    if (sessionId === undefined) throw new Error('Scheduled startup has no session reference');
    const ref = { projectPath: project, workId, sessionId };
    const screen = () => call<Result<'pty.screenText'>>(window, 'pty.screenText', { ref });
    await expect.poll(async () => (await screen()).lines.join('\n')).toContain('stub-echo готов');

    const nav = window.locator('[data-sidebar-nav]');
    await nav.getByRole('button', { name: /^Agents/ }).click();
    await window.getByRole('button', { name: 'Runs', exact: true }).click();
    const row = window.getByRole('region', { name: 'Runs', exact: true }).locator(`[data-activity="card:${run.dispatchId}"]`);
    await expect(row).toHaveAttribute('data-run-state', 'failed', { timeout: 30_000 });
    await expect(dispatch()).resolves.toMatchObject({ state: 'failed', reason: 'start-failed', detail: reason });
    await expect(row).toContainText(agent);
    await row.getByRole('button').click();
    const explanation = window.locator(`[data-card-run-details="${run.dispatchId}"]`).getByText(reason, { exact: true });
    await explanation.scrollIntoViewIfNeeded();
    await expect(explanation).toBeInViewport();

    const board = await call<BacklogSnapshot>(window, 'backlog.get', { projectPath: project });
    expect(board.items.find(card => card.id === run.cardId)).toMatchObject({ state: 'backlog' });
    await expect.poll(async () => {
      const works = await call<Result<'works.list'>>(window, 'works.list', {});
      const work = works.entries.find(entry => entry.projectPath === project && entry.map.work.id === workId);
      return work?.map.sessions.find(session => session.id === sessionId)?.lifecycle;
    }).toBe('closed');
    expect((await screen()).lines).toEqual([]);
    expect(await invitations.jsonValue()).toEqual([]);
    await snapBoth(electronApp, window, 'scheduled-start-failed', test.info().outputDir);
  });

  test('расписание: форма, запуск по сроку сам, пауза «agent file changed», «Resume», «Pause», «Delete»', async () => {
    // Запуск окна и подготовка до 60 с, два настоящих тика по 90 с, заглушка около 5 с, остальное и снимки — запас.
    test.setTimeout(420_000);

    // ── Окно со стабом вместо `claude`, вкладка Agents ───────────────────────────────────────────────────────
    const env = await stubEnvironment(home, stubRun, {
      STUB_AGENT_RUN_FORM: 'finish',
      STUB_AGENT_RUN_LOG: stubLog,
    });
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await setWindow(electronApp, 800, 500);
    await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-agent-schedule', goal: '' });
    const workCard = window.locator(`[data-work-key="${project} ${workId}"]:not([role="tab"])`);
    await expect(workCard).toHaveCount(1, { timeout: 20_000 });
    await workCard.locator('[data-work-title]').first().click();
    const nav = window.locator('[data-sidebar-nav]');
    await nav.getByRole('button', { name: 'Agents', exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="agents"]')).toHaveAttribute('data-active', 'true');
    await expect(window.locator('[data-agent="reviewer"]')).toBeVisible({ timeout: 20_000 });

    const block = window.locator('[data-schedules]');
    const rows = block.locator('[data-schedule]');
    const budget = block.locator('[data-schedule-budget]');
    const runRows = window.getByRole('region', { name: 'Runs', exact: true }).locator('[data-activity^="run:"]');
    const badge = nav.locator('[data-agents-waiting]');
    const showSection = (name: 'Runs' | 'Schedules'): Promise<void> => window.getByRole('button', { name, exact: true }).click();

    // ── 1. Раздел Schedules пуст; форма: свой интервал меньше 15 минут не сохраняется и говорит почему ────────
    await showSection('Schedules');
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
    // Поля интервала и единицы есть только под «Other…».
    await expect(form.getByRole('combobox', { name: 'Unit' })).toHaveCount(0);
    await form.getByRole('button', { name: 'Other…', exact: true }).click();
    await expect(form.getByRole('combobox', { name: 'Unit' })).toHaveText('minutes');

    const every = form.getByLabel('Run every', { exact: true });
    const save = form.getByRole('button', { name: 'Save', exact: true });
    // Поле интервала лежит в прокручиваемой части формы: и оно, и строки о нём должны быть видны на экране, а не только в дереве.
    const scrollToInterval = (): Promise<void> => every.evaluate((el) => { el.closest('label')?.scrollIntoView({ block: 'start' }); });
    await every.fill('10');
    await scrollToInterval();
    await expect(form.locator('[data-schedule-problem]')).toHaveText('The shortest interval is 15 minutes.');
    await expect(form.locator('[data-schedule-problem]')).toBeInViewport();
    await expect(every).toBeInViewport({ ratio: 1 });
    await expect(save).toBeDisabled();
    await snapBoth(electronApp, window, 'schedule-form-too-short');

    await every.fill(String(EVERY_MINUTES));
    await expect(form.locator('[data-schedule-problem]')).toHaveCount(0);
    await expect(form.locator('[data-schedule-per-day]')).toHaveText('about 96 runs a day; all schedules share 180 minutes a day');
    await scrollToInterval();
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
    await expect(row.locator('[data-schedule-task]')).toHaveAttribute('title', TASK);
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
    await showSection('Runs');
    await expect(runRows).toHaveCount(1, { timeout: 20_000 });
    await expect(runRows.first()).toHaveAttribute('data-run-state', 'done');
    await expect(runRows.first()).toContainText(AGENT_NAME);
    const runId = await runRows.first().getAttribute('data-activity');
    expect(runId).toBeTruthy();
    await showSection('Schedules');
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
    await expect(row.locator('[data-schedule-last]')).toHaveText(/^Last run: done · /);
    expect(await stubStarts()).toBe(1);
    await snapBoth(electronApp, window, 'schedule-paused');
    await showSection('Runs');
    await expect(runRows).toHaveCount(1);
    await showSection('Schedules');

    // ── 4. «Resume»: расписание снова активно, бейджа нет, срок снова через интервал ──────────────────────────
    await row.getByRole('button', { name: `Resume: ${AGENT_NAME}`, exact: true }).click();
    await expect(row).toHaveAttribute('data-schedule-state', 'active', { timeout: 20_000 });
    await expect(row).toHaveAttribute('data-schedule-pause', '');
    await expect(badge).toHaveCount(0);
    await expect(row.locator('[data-schedule-status]')).toHaveText(NEXT_RUN);
    expect(Date.parse(readDue(home, id))).toBeGreaterThan(Date.now() + (EVERY_MINUTES - 1) * 60_000);

    // ── 5. «Pause» — сразу, без вопроса; «Delete» спрашивает и называет агента, проект и интервал ─────────────
    const confirm = block.locator('[data-schedule-confirm]');
    await row.getByRole('switch', { name: `Pause: ${AGENT_NAME}`, exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(row).toHaveAttribute('data-schedule-state', 'paused', { timeout: 20_000 });
    await expect(row).toHaveAttribute('data-schedule-pause', 'human');
    await expect(row.locator('[data-schedule-status]')).toHaveText('paused');
    await expect(badge).toHaveCount(0);

    await row.getByRole('button', { name: `Schedule actions: ${AGENT_NAME}`, exact: true }).click();
    await window.getByRole('menuitem', { name: 'Delete', exact: true }).click();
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
    await showSection('Runs');
    await expect(runRows).toHaveCount(1);
    await expect(runRows.first()).toHaveAttribute('data-activity', runId as string);
    await expect(runRows.first()).toHaveAttribute('data-run-state', 'done');

    // ── Конец: папок запусков нет, заглушка стартовала ровно один раз ─────────────────────────────────────────
    await expect.poll(runFolders, { timeout: 20_000 }).toEqual([]);
    expect(await stubStarts()).toBe(1);
  });
});
