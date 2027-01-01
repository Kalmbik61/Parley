import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { readStoredMapE2E } from './stored-map.js';
import { makeTempHome, makeTempProject } from './tmp.js';
import { seedTrust } from './trust-seed.js';

/**
 * План сессии от инструмента до исполнителей (спека плана 2026-12-31, раздел 7). Первый сценарий — запуски человека
 * (пункты 1, 3 и 5), второй — запуски агента через `create_session` с `planStep` (пункты 1, 2 и 4).
 *
 * Агент — `stub-echo-agent.mjs`: по строке `STUB_MCP` он зовёт настоящий `parley-mcp`, так что план, сдача, отметка
 * шага и закрытие исполнителя проходят теми же путями, что у модели. `STUB_BRACKETED=1` обязателен: план с заданиями
 * длиннее 1024 байт, а это предел строки канонического tty. Проект и план вымышлены.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');
const stubCodex = path.resolve(dirname, 'stub-codex-agent.mjs');

interface Step {
  id: number;
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
  description?: string;
  task?: string;
  after?: number[];
}

const PLAN: Step[] = [
  { id: 1, step: 'See how refunds work today', status: 'completed', description: 'Only the full amount can be refunded.' },
  { id: 2, step: 'Decide where the refund amount lives', status: 'completed', after: [1] },
  { id: 3, step: 'Database schema and migration', status: 'pending', after: [2], task: 'Add the refunds table with a forward and a backward migration.' },
  { id: 4, step: 'Partial refund API', status: 'pending', after: [3], task: 'Add POST /payments/:id/refunds. The total never exceeds the payment.' },
  { id: 5, step: 'Refund form', status: 'pending', after: [3], task: 'Add the refund form to the payment card.' },
  { id: 6, step: 'Letters to the buyer', status: 'pending', task: 'Write the refund letters in two languages.' },
  { id: 7, step: 'End-to-end refund checks', status: 'pending', after: [4, 5], task: 'Walk through payment, partial refund and the letter.' },
  { id: 8, step: 'Review everything together', status: 'pending', after: [6, 7] },
];

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) => (globalThis as unknown as { parley: { call: (m: string, p: unknown) => Promise<unknown> } }).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

test.describe('план сессии: публикация, запуск шагов, сдача и приёмка', () => {
  let app: ElectronApplication | null = null;
  let home = '';
  let project = '';

  test.beforeEach(async () => {
    home = await makeTempHome('session-plan');
    project = await makeTempProject('session-plan');
    // Без согласия на папку запуск сессии удерживался бы до решения человека.
    await seedTrust(home, project);
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  /** Окно, основная сессия на заглушке и всё, чем сценарии её спрашивают и двигают. */
  async function start(env: Record<string, string> = {}) {
    app = await electron.launch({
      args: [mainEntry],
      env: {
        ...process.env,
        PARLEY_HOME: home,
        PARLEY_CLAUDE_BIN: stubAgent,
        PARLEY_CODEX_BIN: stubCodex,
        PARLEY_CODEX_SESSIONS_DIR: path.join(home, 'codex-sessions'),
        PARLEY_TERMINAL_RENDERER: 'dom',
        STUB_BRACKETED: '1',
        STUB_MCP_LOG: path.join(home, 'mcp.jsonl'),
        ...env,
      },
    });
    const window = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'Partial refunds', goal: '' });
    const { ref: main } = await call<{ ref: { projectPath: string; workId: string; sessionId: string } }>(window, 'sessions.create', {
      projectPath: project,
      workId,
      provider: 'claude',
      label: 'main',
      task: '',
      parent: null,
    });

    const sessions = () => readStoredMapE2E(home, project, workId).sessions;
    const session = (id: string) => sessions().find((row) => row.id === id);
    /** Вызов инструмента от имени сессии; отказ инструмента — тоже ответ, поэтому эффект проверяется отдельно. */
    const agent = (sessionId: string, tool: string, args: unknown): Promise<void> =>
      window.evaluate(
        ([target, data]) =>
          (globalThis as unknown as { parley: { notify: (method: string, params: unknown) => void } }).parley.notify('pty.input', {
            ref: target,
            data,
          }),
        [{ ...main, sessionId }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
      );

    const mainTab = window.locator(`[role="tab"][data-tab-id="terminal:${main.sessionId}"]`);
    const toggle = window.getByTestId('plan-panel-toggle');
    const panel = window.getByTestId('plan-panel');
    const row = (id: number): Locator => panel.locator(`[data-step="${id}"]`);
    const state = (id: number, expected: string): Promise<void> => expect(row(id)).toHaveAttribute('data-state', expected, { timeout: 30_000 });
    const launch = async (id: number): Promise<void> => {
      await row(id).getByRole('button', { name: /^Launch( again|…)$/ }).click();
      await row(id).getByRole('button', { name: `Launch step ${id}` }).click();
      await expect(row(id).getByTestId('launch-form')).toHaveCount(0, { timeout: 30_000 });
    };
    /** Исполнитель шага, когда его процесс уже поднят. */
    const executor = async (step: number): Promise<string> => {
      const find = () => sessions().filter((row) => row.planStep?.step === String(step)).at(-1);
      await expect.poll(() => find()?.lifecycle, { timeout: 30_000 }).toBe('active');
      return find()!.id;
    };

    await window.locator(`[data-session-id="${main.sessionId}"]`).first().click();
    await expect.poll(() => session(main.sessionId)?.lifecycle, { timeout: 30_000 }).toBe('active');
    const screen = () => window.locator('.xterm-rows').first().evaluate((rows) => Array.from(rows.children, (line) => line.textContent ?? '').join(''));
    await expect.poll(screen).toContain('stub-echo готов');

    const publish = async (): Promise<void> => {
      await agent(main.sessionId, 'publish_agent_plan', { steps: PLAN });
      await expect(toggle.locator('[data-plan-count]')).toHaveText('2/8', { timeout: 30_000 });
      await toggle.click();
      await expect(panel.locator('[data-step]')).toHaveCount(8);
    };
    return { window, workId, main, sessions, session, agent, mainTab, toggle, panel, row, state, launch, executor, screen, publish };
  }

  test('plan → two launches → report → accepted → stop and relaunch → reload → host restart', async () => {
    test.setTimeout(240_000);
    const { window, main, sessions, session, agent, mainTab, toggle, panel, row, state, launch, executor, screen, publish } = await start();

    // Пункт 1: план приходит настоящим инструментом, значок и панель его показывают.
    await publish();
    await state(1, 'done');
    await state(3, 'ready');
    await state(6, 'ready');
    await state(8, 'blocked');
    // Зависимый шаг не запускается и называет, чего ждёт: ни кнопкой, ни вызовом хоста.
    await state(4, 'blocked');
    await expect(row(4)).toContainText('Waits for');
    await expect(row(8)).toContainText('This session will do it');
    await expect(row(4).getByRole('button', { name: 'step 3' })).toBeVisible();
    await expect(row(4).locator('[data-launch]')).toHaveCount(0);
    await expect(call(window, 'sessions.launchPlanStep', { ref: main, step: '4', provider: 'claude', task: 'x' })).rejects.toThrow(/waits/i);
    expect(sessions()).toHaveLength(1);

    // Запуск с клавиатуры: фокус остаётся на строке шага, и Escape с неё закрывает панель.
    await row(3).getByRole('button', { name: 'Launch…' }).press('Enter');
    await row(3).getByRole('button', { name: 'Launch step 3' }).press('Enter');
    await expect(row(3).getByTestId('launch-form')).toHaveCount(0, { timeout: 30_000 });
    await state(3, 'working');
    await expect(row(3)).toBeFocused();
    await window.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await toggle.click();
    await launch(6);
    const schema = await executor(3);
    const letters = await executor(6);
    await state(3, 'working');
    await state(6, 'working');
    expect(session(schema)?.createdBy).toBe(main.sessionId);

    // Пункт 3: исполнитель сдаёт, основная сессия получает письмо и указатель на него.
    await agent(schema, 'report', { status: 'done', summary: 'The refunds table and migration 014 are in place.' });
    await state(3, 'submitted');
    await expect(row(3)).toContainText('Handed in, S01 is checking');
    await state(4, 'blocked');
    await expect.poll(screen, { timeout: 60_000 }).toContain('echo: New messages (1). Call check_inbox.');

    // Основная сессия отмечает шаг (задания не повторяет) и закрывает исполнителя.
    const accepted = PLAN.map((step) => ({ ...step, task: undefined, status: step.id === 3 ? ('completed' as const) : step.status }));
    await agent(main.sessionId, 'publish_agent_plan', { steps: accepted });
    await state(3, 'done');
    await state(4, 'ready');
    await state(5, 'ready');
    await agent(main.sessionId, 'close_session', { target: schema });
    await expect.poll(() => session(schema)?.lifecycle, { timeout: 30_000 }).toBe('closed');
    await state(3, 'done');

    // Остановка из строки и повторный запуск: новая сессия, прежняя остаётся.
    await row(6).getByRole('button', { name: 'Stop', exact: true }).press('Enter');
    await window.keyboard.press('Escape');
    await expect(row(6).getByRole('button', { name: 'Stop', exact: true })).toBeFocused();
    await row(6).getByRole('button', { name: 'Stop', exact: true }).press('Enter');
    await window.getByRole('alertdialog').or(window.getByRole('dialog')).getByRole('button', { name: 'Stop', exact: true }).click();
    await state(6, 'stopped');
    await expect(row(6)).toBeFocused();
    await expect(row(6)).toContainText('Session stopped.');
    await launch(6);
    const lettersAgain = await executor(6);
    expect(lettersAgain).not.toBe(letters);
    await state(6, 'working');
    await launch(4);
    const api = await executor(4);
    await state(4, 'working');

    // Закрытая сделанная сессия открывается из своего шага.
    await row(3).getByRole('button', { name: /Database schema/ }).click();
    await row(3).getByRole('button', { name: 'Open S02' }).click();
    await expect(window.locator(`[role="tab"][aria-selected="true"][data-tab-id="terminal:${schema}"]`)).toHaveCount(1);
    await mainTab.click();

    // Пункт 5: после перезагрузки окна план, исполнители и открытая панель на месте.
    const snapshot = () => panel.locator('[data-step]').evaluateAll((rows) => rows.map((item) => `${item.getAttribute('data-step')}:${item.getAttribute('data-state')}`));
    const before = await snapshot();
    await window.reload();
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(toggle.locator('[data-plan-count]')).toHaveText('3/8');
    await expect.poll(snapshot).toEqual(before);
    await expect(row(4)).toContainText('S05');
    await expect(row(6)).toContainText('S04');

    // После перезапуска хоста незаконченные шаги показаны остановленными и запускаются снова.
    await window.keyboard.press('Meta+J');
    await window.keyboard.type('Restart host');
    await window.keyboard.press('Enter');
    await window.getByRole('button', { name: 'Restart', exact: true }).click();
    await state(4, 'stopped');
    await state(6, 'stopped');
    await state(3, 'done');
    await state(5, 'ready');
    await launch(4);
    expect(await executor(4)).not.toBe(api);
    await state(4, 'working');
  });

  test('the agent launches steps itself: refusals, a race with the human, an executor without a plan with tasks', async () => {
    test.setTimeout(240_000);
    const { window, main, sessions, session, agent, panel, row, state, executor, publish } = await start({ PARLEY_SKIP_VERSION_PROBE: '1' });
    await publish();

    /** Ответы инструмента `tool` от имени сессии, по порядку вызовов. */
    const answers = async (sessionId: string, tool: string): Promise<Array<{ isError: boolean; text: string }>> => {
      const log = await readFile(path.join(home, 'mcp.jsonl'), 'utf8').catch(() => '');
      return log
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { session: string; tool: string; isError: boolean; text: string })
        .filter((entry) => entry.session === sessionId && entry.tool === tool);
    };
    /** Основная сессия зовёт `create_session` и ждёт ответа инструмента. */
    const create = async (args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
      const asked = (await answers(main.sessionId, 'create_session')).length;
      await agent(main.sessionId, 'create_session', args);
      await expect.poll(async () => (await answers(main.sessionId, 'create_session')).length, { timeout: 60_000 }).toBe(asked + 1);
      return (await answers(main.sessionId, 'create_session')).at(-1)!;
    };
    const ofStep = (step: number) => sessions().filter((item) => item.planStep?.step === String(step));

    // Пункт 1: зависимый шаг не запускается и из `create_session`; отказ называет, чего ждёт.
    const early = await create({ provider: 'claude', planStep: 4 });
    expect(early.isError).toBe(true);
    expect(early.text).toContain('Step 4 waits for steps 3.');
    const both = await create({ provider: 'claude', planStep: 7 });
    expect(both.text).toContain('Step 7 waits for steps 4, 5.');
    expect(sessions()).toHaveLength(1);

    // Запуск агентом: имя и задание берутся из плана, в панели шаг выглядит так же, как запущенный человеком.
    expect((await create({ provider: 'claude', planStep: 3 })).isError).toBe(false);
    const schema = await executor(3);
    expect(session(schema)).toMatchObject({ createdBy: main.sessionId, label: PLAN[2]!.step, task: PLAN[2]!.task });
    await state(3, 'working');
    await expect(row(3)).toContainText('S02');
    await expect(row(3).getByRole('button', { name: 'Open session' })).toBeVisible();
    await expect(row(3).getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await expect(row(3).locator('[data-launch]')).toHaveCount(0);

    // Занятый шаг: отказ называет сессию, второй сессии нет.
    const taken = await create({ provider: 'claude', planStep: 3 });
    expect(taken.isError).toBe(true);
    expect(taken.text).toContain(`Step 3 is taken: session ${schema} works on it.`);
    expect(ofStep(3)).toHaveLength(1);

    // Пункт 2: человек (на другом провайдере) и агент запускают один шаг разом. Кто успел, решает хост.
    const asked = (await answers(main.sessionId, 'create_session')).length;
    const [, human] = await Promise.all([
      agent(main.sessionId, 'create_session', { provider: 'claude', planStep: 6 }),
      call(window, 'sessions.launchPlanStep', { ref: main, step: '6', provider: 'codex', task: PLAN[5]!.task }).then(
        () => null,
        (error: Error) => error.message,
      ),
    ]);
    await expect.poll(async () => (await answers(main.sessionId, 'create_session')).length, { timeout: 60_000 }).toBe(asked + 1);
    const model = (await answers(main.sessionId, 'create_session')).at(-1)!;
    expect(ofStep(6)).toHaveLength(1);
    const winner = ofStep(6)[0]!.id;
    const refusals = [human, model.isError ? model.text : null].filter((text) => text !== null);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain(`Step 6 is taken: session ${winner} works on it.`);
    await expect(row(6)).toContainText('S03');

    // Пункт 4: исполнитель не публикует план с заданиями.
    await agent(schema, 'publish_agent_plan', { steps: [{ id: 1, step: 'Split it further', status: 'pending', task: 'Do a part.' }] });
    await expect.poll(async () => (await answers(schema, 'publish_agent_plan')).length, { timeout: 60_000 }).toBe(1);
    const [refused] = await answers(schema, 'publish_agent_plan');
    expect(refused!.isError).toBe(true);
    expect(refused!.text).toContain('only for a session the human started');
    expect(session(schema)?.agentPlan).toBeUndefined();
    await expect(panel.locator('[data-step]')).toHaveCount(8);
  });
});
