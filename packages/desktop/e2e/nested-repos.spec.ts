import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Изменения вложенных git-репозиториев в не-git проекте на собранном окне (план 2026-12-05, T6):
 * панель «Repositories», вкладки диффа репозитория (ветка и коммит), буквы статуса в дереве «Files»,
 * и прежняя панель для git-проекта.
 *
 * Все репозитории — только во временных каталогах. `NESTED_REPOS_SHOTS=<каталог>` — туда же
 * складываются снимки экрана; без переменной снимки не делаются.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const shots = process.env.NESTED_REPOS_SHOTS ?? '';

const REPOS = ['api', 'api/.worktrees/fix', 'libs/ui'];

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
  );
}

/**
 * Не-git папка проекта: `api` (ветка `feat/x` от `main` с коммитом, правкой `a.ts` и новым `c.ts`),
 * его worktree `api/.worktrees/fix` (ветка `fix`, правка README.md) и `libs/ui` (на `main`, правка).
 */
async function makeNestedProject(root: string): Promise<void> {
  const api = path.join(root, 'api');
  await mkdir(api);
  git(api, 'init', '-q', '-b', 'main');
  await writeFile(path.join(api, 'a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(api, 'README.md'), '# api\n');
  git(api, 'add', '-A');
  git(api, 'commit', '-q', '-m', 'init api');
  git(api, 'checkout', '-q', '-b', 'feat/x');
  await writeFile(path.join(api, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
  git(api, 'commit', '-q', '-am', 'add b');
  await writeFile(path.join(api, 'a.ts'), 'export const a = 10;\nexport const b = 2;\n');
  await writeFile(path.join(api, 'c.ts'), 'export const c = 3;\n');
  git(api, 'worktree', 'add', '-q', '-b', 'fix', '.worktrees/fix', 'main');
  await writeFile(path.join(api, '.worktrees', 'fix', 'README.md'), '# api (fixed)\n');

  const ui = path.join(root, 'libs', 'ui');
  await mkdir(ui, { recursive: true });
  git(ui, 'init', '-q', '-b', 'main');
  await writeFile(path.join(ui, 'button.txt'), 'button\n');
  git(ui, 'add', '-A');
  git(ui, 'commit', '-q', '-m', 'init ui');
  await writeFile(path.join(ui, 'button.txt'), 'button v2\n');

  await writeFile(path.join(root, 'notes.txt'), 'notes\n');
}

/** Строки одной стороны DiffEditor; неразрывные пробелы Monaco — обычными. */
async function sideLines(section: Locator, side: 'original' | 'modified'): Promise<string[]> {
  const lines = await section.locator(`.monaco-diff-editor .editor.${side} .lines-content > .view-lines .view-line`).evaluateAll((nodes) =>
    nodes
      .map((node) => ({ top: Number.parseFloat((node as HTMLElement).style.top || '0'), text: (node.textContent ?? '').replace(/\u00a0/g, ' ') }))
      .sort((a, b) => a.top - b.top)
      .map((line) => line.text),
  );
  return lines.filter((line) => line !== '');
}

async function expectSides(section: Locator, original: string[], modified: string[]): Promise<void> {
  await expect.poll(() => sideLines(section, 'modified'), { timeout: 15_000 }).toEqual(modified);
  await expect.poll(() => sideLines(section, 'original'), { timeout: 15_000 }).toEqual(original);
}

async function shot(window: Page, name: string): Promise<void> {
  if (shots === '') return;
  await mkdir(shots, { recursive: true });
  await window.screenshot({ path: path.join(shots, `${name}.png`) });
}

test.describe('изменения вложенных репозиториев в не-git проекте', () => {
  let home: string;
  let project: string;
  let app: ElectronApplication | null = null;
  let problems: string[] = [];

  test.beforeEach(async () => {
    home = await makeTempHome('nested-repos');
    project = await makeTempProject('nested-repos');
    problems = [];
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  /** Окно и работа в папке проекта, без сессий. */
  async function start(): Promise<{ window: Page; workId: string }> {
    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_CLAUDE_BIN: stubAgent,
      PARLEY_TERMINAL_RENDERER: 'dom',
      PARLEY_WORKTREE_ROOT: path.join(home, 'worktrees'),
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1500, height: 950 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    window.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    window.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console.error: ${message.text()}`);
    });
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-nested', goal: '' });
    return { window, workId };
  }

  async function openChanges(window: Page): Promise<Locator> {
    const sidebar = window.getByTestId('right-sidebar');
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole('tab', { name: 'Changes' }).click();
    return sidebar.getByTestId('changes-panel');
  }

  const repoRow = (panel: Locator, repo: string): Locator => panel.locator(`[data-repo="${repo}"]`);
  const diffTab = (window: Page): Locator => window.getByTestId('diff-tab').filter({ visible: true });

  async function expectRepositories(panel: Locator): Promise<void> {
    await expect(panel.getByRole('heading', { name: 'Repositories' })).toBeVisible({ timeout: 15_000 });
    await expect(panel.locator('[data-repo]')).toHaveCount(3, { timeout: 15_000 });
    expect(await panel.locator('[data-repo]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-repo')))).toEqual(REPOS);
    await expect(panel.getByRole('combobox', { name: 'Session' })).toHaveCount(0);

    const api = repoRow(panel, 'api');
    const apiHead = api.locator(':scope > button');
    await expect(apiHead).toContainText('feat/x → main');
    await expect(apiHead).toContainText('1 commit');
    await expect(apiHead).toContainText('+3 −1');
    const apiDirty = api.getByRole('region', { name: 'Uncommitted' });
    // Строки файлов — кнопки с подсказкой-путём (`li` держателя виртуального списка не в счёт).
    await expect(apiDirty.locator('button[title]')).toHaveCount(2);
    await expect(apiDirty.getByTitle('api/a.ts', { exact: true })).toContainText('a.ts');
    await expect(apiDirty.getByTitle('api/c.ts', { exact: true })).toContainText('c.ts');
    // Путь в строке — от копии, без префикса `api/`.
    await expect(apiDirty.getByTitle('api/a.ts', { exact: true })).not.toContainText('api/');
    await expect(api.getByRole('region', { name: 'Branch commits' })).toContainText('add b');

    const fix = repoRow(panel, 'api/.worktrees/fix');
    const fixHead = fix.locator(':scope > button');
    await expect(fixHead).toContainText('worktree');
    await expect(fixHead).toContainText('fix → main');
    await expect(fixHead).toContainText('0 commits');
    await expect(fix.getByRole('region', { name: 'Uncommitted' }).getByTitle('api/.worktrees/fix/README.md', { exact: true })).toContainText('README.md');

    const ui = repoRow(panel, 'libs/ui');
    const uiHead = ui.locator(':scope > button');
    await expect(uiHead).toContainText('main');
    await expect(uiHead).not.toContainText('→');
    await expect(uiHead).toContainText('+1 −1');
    await expect(ui.getByRole('region', { name: 'Uncommitted' }).getByTitle('libs/ui/button.txt', { exact: true })).toContainText('button.txt');
    await expect(ui.getByRole('region', { name: 'Branch commits' })).toHaveCount(0);
  }

  test('без сессий: панель Repositories; дифф файла и коммита; буквы статуса в Files; сессия вида не меняет', async () => {
    test.setTimeout(150_000);
    await makeNestedProject(project);
    const { window, workId } = await start();

    // 1. Панель без сессий.
    const panel = await openChanges(window);
    await expectRepositories(panel);
    await shot(window, '1-repositories-panel');

    // 5. Время ответа `changes.repos`: три замера подряд, медиана.
    const timing = await window.evaluate(async (projectPath) => {
      const parley = (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<{ repos: unknown[] }> } }).parley;
      const ms: number[] = [];
      const repos: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const from = performance.now();
        const answer = await parley.call('changes.repos', { projectPath });
        ms.push(Math.round((performance.now() - from) * 10) / 10);
        repos.push(answer.repos.length);
      }
      return { ms, repos };
    }, project);
    expect(timing.repos).toEqual([3, 3, 3]);
    const median = [...timing.ms].sort((a, b) => a - b)[1];
    console.log(`[nested-repos] changes.repos, 3 копии: замеры ${timing.ms.join(' / ')} мс, медиана ${median} мс`);

    // 2. Клик по a.ts — вкладка репозитория; слева merge-base (без `b`), справа диск.
    await repoRow(panel, 'api').getByTitle('api/a.ts', { exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="repo-diff:api"]')).toHaveAttribute('aria-selected', 'true');
    const aSection = diffTab(window).locator('[data-diff-path="api/a.ts"]');
    await expectSides(aSection, ['export const a = 1;'], ['export const a = 10;', 'export const b = 2;']);
    const cSection = diffTab(window).locator('[data-diff-path="api/c.ts"]');
    await expectSides(cSection, [], ['export const c = 3;']);
    await shot(window, '2-repo-diff-api');

    // Worktree и вложенная в группу копия — свои вкладки со своими левыми сторонами.
    await repoRow(panel, 'api/.worktrees/fix').getByTitle('api/.worktrees/fix/README.md', { exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="repo-diff:api/.worktrees/fix"]')).toHaveAttribute('aria-selected', 'true');
    await expectSides(diffTab(window).locator('[data-diff-path="api/.worktrees/fix/README.md"]'), ['# api'], ['# api (fixed)']);
    await shot(window, '2b-repo-diff-worktree');
    await repoRow(panel, 'libs/ui').getByTitle('libs/ui/button.txt', { exact: true }).click();
    await expect(window.locator('[role="tab"][data-tab-id="repo-diff:libs/ui"]')).toHaveAttribute('aria-selected', 'true');
    await expectSides(diffTab(window).locator('[data-diff-path="libs/ui/button.txt"]'), ['button'], ['button v2']);

    // 3. Клик по коммиту — дифф коммита: обе стороны из объектов git, правка диска (`a = 10`) не видна.
    const hash = git(path.join(project, 'api'), 'rev-parse', 'HEAD').trim();
    await repoRow(panel, 'api').getByRole('region', { name: 'Branch commits' }).getByRole('button', { name: /add b/ }).click();
    await expect(window.locator(`[role="tab"][data-tab-id="repo-diff:api:${hash}"]`)).toHaveAttribute('aria-selected', 'true');
    await expect(diffTab(window).locator('[data-diff-path]')).toHaveCount(1);
    await expectSides(diffTab(window).locator('[data-diff-path="api/a.ts"]'), ['export const a = 1;'], ['export const a = 1;', 'export const b = 2;']);
    await shot(window, '3-repo-diff-commit');

    // 4. Дерево «Files»: буквы статуса у файлов вложенных копий.
    const sidebar = window.getByTestId('right-sidebar');
    await sidebar.getByRole('tab', { name: 'Files' }).click();
    const row = (relPath: string): Locator => sidebar.locator(`[data-tree-path="${relPath}"]`);
    await row('api').click();
    await row('libs').click();
    await row('libs/ui').click();
    await expect(row('api/a.ts').locator('[data-git-status]')).toHaveText('M', { timeout: 15_000 });
    await expect(row('api/c.ts').locator('[data-git-status]')).toHaveText('U');
    await expect(row('libs/ui/button.txt').locator('[data-git-status]')).toHaveText('M');
    await expect(row('api/README.md').locator('[data-git-status]')).toHaveCount(0);
    await shot(window, '4-files-tree-status');
    // Скрытая папка worktree в дереве — по желанию: если она показана, буква правки есть и внутри.
    if ((await row('api/.worktrees').count()) > 0) {
      await row('api/.worktrees').click();
      await row('api/.worktrees/fix').click();
      await expect(row('api/.worktrees/fix/README.md').locator('[data-git-status]')).toHaveText('M');
      await shot(window, '4b-files-tree-worktree');
      console.log('[nested-repos] дерево Files: api/.worktrees/fix/README.md — M');
    } else {
      console.log('[nested-repos] дерево Files: папка api/.worktrees не показана');
    }

    // Сессия в этой папке вид не меняет: он общий для папки, выбора сессии нет.
    await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'stub', task: '', parent: null });
    await expect(window.locator('[data-session-id]').first()).toBeVisible();
    await expectRepositories(await openChanges(window));
    await shot(window, '1b-repositories-panel-with-session');

    expect(problems).toEqual([]);
  });

  test('git-проект: прежняя панель с выбором сессии, без Repositories', async () => {
    test.setTimeout(90_000);
    // PARLEY.md закоммичен: хост создаёт шаблон только при его отсутствии.
    await writeFile(path.join(project, 'PARLEY.md'), '# PARLEY.md\n');
    await writeFile(path.join(project, 'a.ts'), 'export const a = 1;\n');
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'first');
    await writeFile(path.join(project, 'a.ts'), 'export const a = 2;\n');

    const { window, workId } = await start();
    await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'plain', task: '', parent: null });
    expect(await call<{ available: boolean }>(window, 'worktrees.available', { projectPath: project })).toMatchObject({ available: true });

    const panel = await openChanges(window);
    const picker = panel.getByRole('combobox', { name: 'Session' });
    await expect(picker).toBeVisible();
    if (!(await picker.textContent())?.includes('plain')) {
      await picker.click();
      await window.getByRole('option', { name: /plain/ }).click();
    }
    await expect(panel.getByRole('region', { name: 'Uncommitted' }).getByTitle('a.ts', { exact: true })).toHaveCount(1, { timeout: 15_000 });
    await expect(panel.getByRole('button', { name: 'Commit all in folder' })).toBeVisible();
    await expect(panel.getByText('Repositories')).toHaveCount(0);
    await expect(panel.locator('[data-repo]')).toHaveCount(0);
    await shot(window, '6-git-project-panel');
    expect(problems).toEqual([]);
  });
});
