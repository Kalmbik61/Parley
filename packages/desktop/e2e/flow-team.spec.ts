/**
 * Команда агентов из окна на настоящем хосте (этапы 6–7): вместо `claude` — заглушка, сдаёт за неё сам тест теми же
 * командами ядра, что и MCP-инструменты. Проверяет кнопки окна там, где подставной мост ошибок не видел.
 */
import { execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askFlow, closeWorkDb, grantTrust, openTaskProject, readFlowAttempts, submitFlow, workDb, type FlowAttempt, type TaskCommand } from '@parley/core';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { quitApp, stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const stub = path.resolve(dirname, '../../host/test/stub-agent.mjs');
let home: string;
let project: string;
let app: ElectronApplication | null = null;
let before: string | undefined;

test.beforeEach(async () => {
  home = await makeTempHome('flow-team');
  project = await makeTempProject('flow-team');
  // Команды ядра из теста пишут в базу этого временного дома.
  before = process.env['PARLEY_HOME'];
  process.env['PARLEY_HOME'] = home;
});
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  closeWorkDb();
  if (before === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = before;
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { stdio: 'ignore' }); };

async function prepare(): Promise<string> {
  git('init', '-q', '-b', 'main');
  await writeFile(path.join(project, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await writeFile(path.join(project, '.git', 'info', 'exclude'), 'PARLEY.md\n');
  const { id } = await openTaskProject(workDb(), project);
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
  await grantTrust(project, 'window');
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale: 'en' }));
  return id;
}

async function launch(): Promise<Page> {
  app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')],
    env: { ...process.env, PARLEY_HOME: home, PARLEY_CLAUDE_BIN: stub, PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKILL_NAVIGATOR: '0', STUB_HOOKS: '1', STUB_PROMPT_FROM_ARGV: '1', STUB_TURN_MS: '6000' } as Record<string, string> });
  const window = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await expect(window.getByTestId('landing').or(window.getByTestId('app-shell'))).toBeVisible();
  return window;
}

async function open(): Promise<Page> {
  const window = await launch();
  await window.evaluate(projectPath => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } })
    .parley.call('works.create', { projectPath, title: 'e2e-team', goal: '' }), project);
  await window.evaluate(() => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call('agents.create', { name: 'Developer', instructions: 'Write the code.', tools: [], mode: 'session', provider: 'claude' }));
  await window.locator(`[data-work-key^="${project} "]:not([role="tab"])`).click({ position: { x: 40, y: 16 }, timeout: 20_000 });
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: /^Flow/ }).click();
  // Flow открывается на Overview, сценарий идёт по доске.
  await window.locator('[data-flow-section="board"]').click({ timeout: 20_000 });
  return window;
}

let commands = 0;
const command = (actor: string): TaskCommand => {
  const generation = Number(workDb().prepare('SELECT generation FROM task_projects WHERE mode = \'db\'').get()!['generation']);
  return { projectId: String(workDb().prepare('SELECT id FROM task_projects WHERE mode = \'db\'').get()!['id']), commandId: `e2e-${++commands}`, actor, generation };
};
const taskId = (): string => String(workDb().prepare('SELECT id FROM tasks').get()!['id']);

/** Ждёт идущую попытку этапа и возвращает её. */
async function attemptOf(stage: string): Promise<FlowAttempt> {
  let found: FlowAttempt | undefined;
  await expect.poll(() => {
    found = readFlowAttempts(workDb(), taskId()).findLast(item => item.stage === stage);
    return found?.state === 'running' && found.sessionId !== null ? 'running'
      : JSON.stringify([readFlowAttempts(workDb(), taskId()).map(item => [item.stage, item.state, item.reason]), workDb().prepare('SELECT state, reason FROM flow_proposals').all()]);
  }, { timeout: 40_000 }).toBe('running');
  return found!;
}
const actor = (attempt: FlowAttempt): string => `${attempt.workId}/${attempt.sessionId}`;

test('вопрос на разборе, пауза с Continue, приёмка без второго блока и без старого предложения', async () => {
  test.setTimeout(240_000);
  await prepare();
  const window = await open();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));

  await window.locator('[data-new-task]').click({ timeout: 20_000 });
  const form = window.getByRole('dialog');
  await form.locator('[data-new-task-box] textarea').fill('Blue button');
  const team = form.getByRole('radio', { name: /A team/ });
  await expect(team).toBeEnabled({ timeout: 40_000 });
  await team.click();
  await form.locator('[data-new-task-box] textarea').press('Enter');
  await expect(window.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await window.locator('article[data-task]').click();
  const panel = window.locator('[data-task-panel]:visible');

  // Ж1: вопрос разбора виден с вариантами, ответ уходит.
  const parse = await attemptOf('parse');
  await askFlow(workDb(), command(actor(parse)), { taskId: parse.taskId, attemptId: parse.id, text: 'Which blue?', options: ['Sky', 'Navy'] });
  await expect(panel.getByText('Which blue?')).toBeVisible({ timeout: 30_000 });
  await panel.getByRole('button', { name: 'Sky', exact: true }).click();
  await expect(panel.getByText('Which blue?')).toHaveCount(0, { timeout: 30_000 });
  const again = await attemptOf('parse');
  await submitFlow(workDb(), command(actor(again)), {
    taskId: again.taskId, attemptId: again.id, criteriaVersion: again.criteriaVersion, summary: 'Plan', artifacts: [],
    output: { title: 'Blue button', route: 'change', criteria: [{ text: 'It is blue', author: 'human' }],
      stages: [{ stage: 'develop', agent: 'developer', spares: [], why: '', namedByHuman: false }] },
  });
  await panel.locator('[data-proposal-start]').dblclick({ timeout: 40_000 });

  // К1: этап прерван — Continue продолжает ту же работу.
  const develop = await attemptOf('develop');
  await window.evaluate(ref => (globalThis as unknown as { parley: { call(m: string, p: unknown): Promise<unknown> } }).parley.call('sessions.stop', { ref }),
    { projectPath: project, workId: develop.workId, sessionId: develop.sessionId });
  // Ж3: «Open session» открывает вкладку скрытого рабочего пространства, а в сайдбаре его нет.
  await panel.locator('[data-flow-action="open-session"]').click({ timeout: 40_000 });
  await expect(window.locator(`[data-testid="terminal"], .xterm`).first()).toBeVisible({ timeout: 20_000 });
  await expect(window.locator('[data-work-key]:not([role="tab"])')).toHaveCount(1);
  await window.locator('[data-sidebar-nav]').getByRole('button', { name: /^Flow/ }).click();
  await window.locator('article[data-task]:visible').click();
  await panel.locator('[data-flow-action="continue"]').click({ timeout: 40_000 });
  await expect(panel.getByRole('alert')).toHaveCount(0);
  const resumed = await attemptOf('develop');
  // 7.7б: полный вид закрывает доску, в нём схема и журнал; Esc возвращает узкую панель, не закрывая её.
  await panel.locator('[data-panel-wide]').click();
  await expect(panel.locator('[data-task-work] [data-stage="develop"]')).toBeVisible();
  // Две колонки на широком окне, одна на узком; фильтры доски над раскрытой задачей не нужны.
  await expect(window.locator('[data-board-toolbar]:visible')).toHaveCount(0);
  await expect(panel.locator('[data-round-time]')).toBeVisible();
  // Этапы в ряд со стрелкой передачи, «Change the team» — в шапке схемы, ход — на вкладке, истории справа нет.
  await expect(panel.locator('[data-pipeline] [data-arrow]')).toHaveCount(1);
  await expect(panel.locator('[data-pipeline] [data-flow-action="change"]')).toBeVisible();
  await expect(panel.getByRole('region', { name: 'History' })).toHaveCount(0);
  const column = async (name: string) => (await panel.locator(`[data-panel-column="${name}"]`).boundingBox())!;
  expect((await column('props')).x).toBeGreaterThan((await column('work')).x + 300);
  await panel.locator('[data-work-tab="log"]').click();
  await expect(panel.locator('[data-task-work]').getByText('You started the team')).toBeVisible();
  await panel.locator('[data-work-tab="rounds"]').click();
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 900 }));
  await expect.poll(async () => (await column('props')).x - (await column('work')).x).toBeLessThan(10);
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await panel.press('Escape');
  await expect(panel.locator('[data-task-work]')).toHaveCount(0);
  await expect(panel).toBeVisible();
  // Н3: «← Board» ставит фокус на карточку, и Esc с неё закрывает панель.
  await panel.locator('[data-panel-wide]').click();
  await panel.locator('[data-panel-back]').click();
  await expect(window.locator('article[data-task]:visible')).toBeFocused();
  await window.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await window.locator('article[data-task]:visible').click();
  await writeFile(path.join(resumed.copyPath!, 'b.txt'), 'blue\n');
  await submitFlow(workDb(), command(actor(resumed)), { taskId: resumed.taskId, attemptId: resumed.id, criteriaVersion: resumed.criteriaVersion, summary: 'Painted it', artifacts: [] });

  // С1 и К3: один блок приёмки, после неё предложение не возвращается.
  const accept = panel.getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toHaveCount(1, { timeout: 60_000 });
  await accept.click();
  await expect(window.locator('section[data-flow-column][aria-label="Done"] article[data-task]:visible')).toHaveCount(1, { timeout: 60_000 });
  await expect(panel.locator('[data-proposal-start]')).toHaveCount(0);
  expect(errors).toEqual([]);

  // 7.6б: вид «With a team» показывает те же карточки; настройки команды переживают закрытие окна настроек.
  await window.locator('[data-with-team]:visible').click();
  await expect(window.locator('[data-team-count]:visible')).toHaveText('1');
  await window.locator('[data-team-kind="analysis"]:visible').click();
  await expect(window.locator('article[data-task]:visible')).toHaveCount(0);
  await window.locator('[data-team-kind="change"]:visible').click();
  await expect(window.locator('article[data-task]:visible')).toHaveCount(1);
  await window.screenshot({ path: test.info().outputPath('team-view.png') });
  const settings = async (): Promise<void> => { await window.locator('[data-flow-menu]:visible').click(); await window.locator('[data-flow-settings]').click(); };
  await settings();
  await window.locator('[data-flow-check]').uncheck();
  await window.screenshot({ path: test.info().outputPath('flow-settings.png') });
  await window.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(window.getByRole('dialog')).toHaveCount(0);
  await settings();
  await expect(window.locator('[data-flow-check]')).not.toBeChecked();
  await window.keyboard.press('Escape');
  await window.locator('[data-new-task]:visible').click();
  await window.getByRole('dialog').getByRole('radio', { name: /A team/ }).click();
  await expect(window.getByRole('dialog').getByRole('button', { name: 'Create and start' })).toBeVisible();
  await window.keyboard.press('Escape');
  await window.locator('[data-with-team]:visible').click();

  // К1: после команды в списке есть скрытая работа, а перезапуск всё равно открывает прежнюю с вкладкой Flow.
  await app!.evaluate(({ session }) => session.defaultSession.flushStorageData());
  await window.waitForTimeout(1_000);
  await quitApp(app!);
  app = null;
  const restarted = await launch();
  await expect(restarted.locator('[data-flow-section="board"]')).toBeVisible({ timeout: 30_000 });
});

const hand = (attempt: FlowAttempt, summary: string, output?: unknown) => submitFlow(workDb(), command(actor(attempt)), {
  taskId: attempt.taskId, attemptId: attempt.id, criteriaVersion: attempt.criteriaVersion, summary, artifacts: [], ...(output === undefined ? {} : { output }),
});
const planned = (stage: string) => ({ stage, agent: 'developer', spares: [], why: '', namedByHuman: false });
const speaker = async (part: string): Promise<FlowAttempt> => {
  await expect.poll(() => readFlowAttempts(workDb(), taskId()).find(item => (item.part || item.stage) === part)?.state, { timeout: 40_000 }).toBe('running');
  return readFlowAttempts(workDb(), taskId()).find(item => (item.part || item.stage) === part)!;
};

test('«Только разобраться»: обсуждение, выводы без приёмки и «Implement» на той же карточке', async () => {
  test.setTimeout(240_000);
  await prepare();
  const window = await open();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await window.locator('[data-new-task]').click({ timeout: 20_000 });
  const form = window.getByRole('dialog');
  await form.locator('[data-new-task-box] textarea').fill('Which blue is better?');
  const team = form.getByRole('radio', { name: /A team/ });
  await expect(team).toBeEnabled({ timeout: 40_000 });
  await team.click();
  await form.locator('[data-new-task-box] textarea').press('Enter');
  await expect(window.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await window.locator('article[data-task]').click();
  const panel = window.locator('[data-task-panel]:visible');

  // Команда поняла запрос как изменение, а человек просит только разобраться.
  await hand(await attemptOf('parse'), 'Plan', { title: 'Blue', route: 'change', criteria: [{ text: 'It is blue', author: 'team' }], stages: ['develop', 'test', 'review'].map(planned) });
  await panel.locator('[data-route="analysis"]').click({ timeout: 40_000 });
  await expect(panel.locator('[data-talker]')).toHaveCount(2);
  await window.screenshot({ path: test.info().outputPath('analysis-proposal.png') });
  await panel.locator('[data-proposal-start]').click();
  await expect(panel.locator('[data-proposal]')).toHaveCount(0, { timeout: 20_000 });

  await hand(await speaker('position:1'), 'Navy reads better on white.');
  const second = await speaker('position:2');
  await expect(panel.locator('[data-remark="position:1"]')).toBeVisible({ timeout: 30_000 });
  await expect(panel.locator('[data-speaks]')).toHaveCount(1);
  await window.screenshot({ path: test.info().outputPath('analysis-discussion.png') });
  await hand(second, 'Sky is closer to the brand.');
  await hand(await speaker('reply:2'), 'Navy is fine for text.');
  await hand(await speaker('findings'), 'We compared both', { answer: 'Navy for text, sky for large areas.', options: [{ title: 'Navy everywhere', text: 'One colour, good contrast.' }, { title: 'Both', text: 'Closer to the brand, more work.' }], disagreements: ['How much the brand matters'], unknown: [] });
  await expect(panel.locator('[data-findings]')).toBeVisible({ timeout: 40_000 });
  await expect(panel.locator('[data-one-vendor]')).toBeVisible();
  await expect(panel.locator('[data-flow-action="accept"]')).toHaveCount(0);
  await expect(window.locator('article[data-task] [data-card-action]')).toHaveCount(2);
  await window.screenshot({ path: test.info().outputPath('analysis-findings.png') });

  await panel.locator('[data-flow-action="implement"]').click();
  await window.getByRole('dialog').getByRole('radio', { name: /Both/ }).click();
  await window.screenshot({ path: test.info().outputPath('analysis-implement.png') });
  await window.locator('[data-move="confirm"]').click();
  const parse = await attemptOf('parse');
  expect(parse.brief).toContain('Closer to the brand');
  await hand(parse, 'Plan', { title: 'Blue', route: 'change', criteria: [{ text: 'Both blues are used', author: 'team' }], stages: ['develop', 'test', 'review'].map(planned) });
  await expect(panel.locator('[data-proposal-start]')).toBeEnabled({ timeout: 40_000 });
  await expect(panel.locator('[data-findings]')).toBeVisible();
  await expect(window.locator('article[data-task]')).toHaveCount(1);
  expect(execFileSync('git', ['-C', project, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
  expect(errors).toEqual([]);
});

test('«Обсудить перед планом»: команда говорит, выводы идут в план сами и видны, когда человек его утверждает', async () => {
  test.setTimeout(240_000);
  await prepare();
  const window = await open();
  const errors: string[] = [];
  window.on('pageerror', error => errors.push(error.message));
  await window.locator('[data-flow-menu]:visible').click();
  await window.locator('[data-flow-settings]').click();
  await window.locator('[data-flow-discuss]').check();
  await window.locator('[data-flow-approve]').check();
  await window.screenshot({ path: test.info().outputPath('discuss-settings.png') });
  await window.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(window.getByRole('dialog')).toHaveCount(0);
  await window.locator('[data-new-task]').click({ timeout: 20_000 });
  const form = window.getByRole('dialog');
  await form.locator('[data-new-task-box] textarea').fill('Make the button blue');
  const team = form.getByRole('radio', { name: /A team/ });
  await expect(team).toBeEnabled({ timeout: 40_000 });
  await team.click();
  await form.locator('[data-new-task-box] textarea').press('Enter');
  await expect(window.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await window.locator('article[data-task]').click();
  const panel = window.locator('[data-task-panel]:visible');

  await hand(await attemptOf('parse'), 'Plan', { title: 'Blue', route: 'analysis-change', criteria: [{ text: 'It is blue', author: 'team' }], stages: ['discuss', 'discuss', 'plan', 'develop', 'test', 'review'].map(planned) });
  await expect(panel.locator('[data-talker]')).toHaveCount(2, { timeout: 40_000 });
  await window.screenshot({ path: test.info().outputPath('discuss-proposal.png') });
  await panel.locator('[data-proposal-start]').click();
  await hand(await speaker('position:1'), 'Navy reads better on white.');
  const second = await speaker('position:2');
  await expect(panel.locator('[data-remark="position:1"]')).toBeVisible({ timeout: 30_000 });
  await expect(panel.locator('[data-speaks]')).toHaveCount(1);
  await panel.locator('[data-remark="position:1"]').evaluate(node => node.scrollIntoView({ block: 'start' }));
  await window.screenshot({ path: test.info().outputPath('discuss-talk.png') });
  await hand(second, 'Sky is closer to the brand.');
  await hand(await speaker('reply:2'), 'Navy is fine for text.');
  await hand(await speaker('findings'), 'We compared both', { answer: 'Take navy.', options: [{ title: 'Navy', text: 'Good contrast.' }, { title: 'Sky', text: 'Closer to the brand.' }], disagreements: [], unknown: [] });

  const architect = await attemptOf('plan');
  expect(architect.brief).toContain('Take navy.');
  await askFlow(workDb(), command(actor(architect)), { taskId: architect.taskId, attemptId: architect.id, text: 'Paint it navy in theme.css', approval: true });
  await expect(panel.getByText('Paint it navy in theme.css')).toBeVisible({ timeout: 40_000 });
  await expect(panel.locator('[data-findings]')).toBeVisible();
  await expect(panel.locator('[data-flow-action="implement"]')).toHaveCount(0);
  await panel.locator('[data-findings]').evaluate(node => node.scrollIntoView({ block: 'start' }));
  await window.screenshot({ path: test.info().outputPath('discuss-approve.png') });
  await panel.getByRole('button', { name: 'Approve', exact: true }).click();
  const approved = await attemptOf('plan');
  await hand(approved, 'Paint it navy in theme.css');
  expect((await attemptOf('develop')).brief).toContain('Paint it navy in theme.css');
  expect(errors).toEqual([]);
});
