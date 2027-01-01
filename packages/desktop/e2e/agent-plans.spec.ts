import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { readStoredMapE2E, replaceStoredMapE2E, withoutLettersE2E } from './stored-map.js';
import { makeTempHome, makeTempProject } from './tmp.js';
import { seedTrust } from './trust-seed.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const jsonl = (records: unknown[]): string =>
  `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
const description = 'Check the ledger migration against the room acceptance criteria.';

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return window.evaluate(
    ([m, p]) =>
      (
        globalThis as unknown as {
          parley: { call: (method: string, params: unknown) => Promise<unknown> };
        }
      ).parley.call(m, p),
    [method, params] as const,
  ) as Promise<T>;
}

/** Подтверждённые вызовы с настоящими ID; сначала создаём весь список, затем обновляем статусы. */
function claudePlan(id: string, cwd: string, count = 3, current = 2): string {
  const records: unknown[] = [];
  const timestamp = new Date().toISOString();
  for (const name of ['TaskCreate', 'TaskUpdate']) {
    for (let index = 1; index <= count; index++) {
      const taskId = String(100 + index);
      const subject = `Ledger step ${index}${index === 2 ? ' — verify migration compatibility across all existing ledger accounts and retained transaction history' : ''}`;
      const input =
        name === 'TaskCreate'
          ? { subject, description, activeForm: `Checking ledger step ${index}` }
          : {
              taskId,
              status: index === current ? 'in_progress' : index < current ? 'completed' : 'pending',
            };
      const result =
        name === 'TaskCreate' ? { task: { id: taskId, subject } } : { success: true, taskId };
      const toolId = `${name}-${index}`;
      records.push({
        type: 'assistant',
        sessionId: id,
        cwd,
        timestamp,
        message: {
          id: `message-${toolId}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: toolId, name, input }],
        },
      });
      records.push({
        type: 'user',
        sessionId: id,
        cwd,
        timestamp,
        toolUseResult: result,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolId, content: JSON.stringify(result) }],
        },
      });
    }
  }
  return jsonl(records);
}

// Приёмка на журналах-фикстурах: отдельные дома провайдеров, без платных запусков агентов.
test('план из журнала доходит до карточки комнаты и панели плана участника', async () => {
  test.setTimeout(120_000);
  const home = await makeTempHome('agent-plans');
  const project = await makeTempProject('agent-plans');
  const claudeRoot = path.join(home, 'claude-projects');
  const codexRoot = path.join(home, 'codex-sessions');
  let app: ElectronApplication | null = null;
  try {
    await mkdir(path.join(claudeRoot, '-fixture'), { recursive: true });
    await mkdir(path.join(codexRoot, '2026', '10', '18'), { recursive: true });
    // Сессия Codex в проекте без согласия удерживалась бы до решения человека (спека 2026-10-21, 4.2).
    await seedTrust(home, project);
    app = await electron.launch({
      args: [path.resolve(dirname, '../out/main/index.js')],
      env: {
        ...process.env,
        PARLEY_HOME: home,
        PARLEY_SKIP_VERSION_PROBE: '1', // Personal plans remain usable without Chat support.
        PARLEY_CLAUDE_PROJECTS_DIR: claudeRoot,
        PARLEY_CODEX_SESSIONS_DIR: codexRoot,
        QWEN_HOME: path.join(home, 'qwen'), // Иначе хост читает настоящую историю Qwen.
        PARLEY_CLAUDE_BIN: path.resolve(dirname, 'stub-echo-agent.mjs'),
        PARLEY_CODEX_BIN: path.resolve(dirname, 'stub-codex-agent.mjs'),
        PARLEY_TERMINAL_RENDERER: 'dom',
        STUB_NO_HOOKS: '1',
      },
    });
    const window = await app.firstWindow();
    await expect(window.getByTestId('landing')).toBeVisible();
    const { workId } = await call<{ workId: string }>(window, 'works.create', {
      projectPath: project,
      title: 'Ledger migration with deliberately long acceptance criteria',
      goal: '',
    });
    const members: string[] = [];
    for (const provider of ['claude', 'claude', 'codex']) {
      const { ref } = await call<{ ref: { sessionId: string } }>(window, 'sessions.create', {
        projectPath: project,
        workId,
        provider,
        label: `${provider} ledger reviewer`,
        task: 'Review the ledger migration',
        parent: null,
      });
      members.push(ref.sessionId);
    }
    const { roomId } = await call<{ roomId: string }>(window, 'rooms.create', {
      projectPath: project,
      workId,
      title: 'Ledger acceptance',
      members,
      lead: members[0],
      quiet: true,
    });
    // Задаём только привязки провайдеров; метрики и планы проходят через настоящий индекс и activity service.
    const map = readStoredMapE2E(home, project, workId);
    const nativeIds = [
      'fixture-claude-a',
      'fixture-claude-b',
      '019e8ab0-1111-7111-8111-111111111111',
    ];
    for (const [index, sessionId] of members.entries()) {
      const session = map.sessions.find((item) => item.id === sessionId)!;
      session.providerSessionId = nativeIds[index]!;
      session.lifecycle = 'active';
      session.startedAt = new Date().toISOString();
    }
    // Назначение плана комнаты связывается с тем же участником, но не подменяет его собственный план.
    map.rooms.find((room) => room.id === roomId)!.mode = 'checklist';
    map.work.planSeq = 1;
    map.plans = [
      {
        id: 'pl-01',
        roomId,
        mode: 'checklist',
        status: 'active',
        rev: 0,
        goal: 'Review the ledger migration',
        backlog: [],
        acceptedAt: new Date().toISOString(),
        completedAt: null,
        cancelledAt: null,
        completionSummary: null,
        items: [
          {
            id: 1,
            title: 'Room ledger acceptance',
            owner: members[0]!,
            scope: 'Ledger migration acceptance scope',
            after: [],
            criteria: ['Ledger reviewed'],
            verifier: null,
            status: 'in_progress',
            evidence: null,
            note: null,
            log: [],
          },
        ],
      },
    ];
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(map));
    // Запись, сделанную до построения индекса, хост не увидит: первый проход по файлам уже прошёл, а слежки ещё нет.
    await expect
      .poll(() => readFile(path.join(home, 'host', 'host.log'), 'utf8').catch(() => ''), {
        timeout: 60_000,
        message: 'хост не построил индекс журналов Claude и Codex за 60 с',
      })
      .toContain('индекс логов провайдера построен');
    const claudeFile = path.join(claudeRoot, '-fixture', `${nativeIds[0]}.jsonl`);
    await writeFile(claudeFile, claudePlan(nativeIds[0]!, project));
    await writeFile(
      path.join(claudeRoot, '-fixture', `${nativeIds[1]}.jsonl`),
      claudePlan(nativeIds[1]!, project, 2, 1),
    );
    const timestamp = new Date().toISOString();
    await writeFile(
      path.join(codexRoot, '2026', '10', '18', `rollout-2026-10-18T12-00-00-${nativeIds[2]}.jsonl`),
      jsonl([
        {
          timestamp,
          type: 'session_meta',
          payload: { id: nativeIds[2], cwd: project, source: 'cli' },
        },
        {
          timestamp,
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'update_plan',
            call_id: 'plan-1',
            arguments: JSON.stringify({
              explanation: 'Codex fixture acceptance',
              plan: [{ step: 'Codex ledger check', status: 'in_progress' }],
            }),
          },
        },
        {
          timestamp,
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'plan-1', output: 'Plan updated' },
        },
      ]),
    );
    await window.locator(`[data-room-row="${roomId}"]`).locator('> div').first().click();
    const roomTab = window.locator(`[role="tab"][data-tab-id="room:${roomId}"]`);
    const card = window.locator(`[data-participant="${members[0]}"]`);
    await expect(card).toContainText('Ledger step 2', { timeout: 30_000 });
    await expect(card.getByRole('button', { name: '1/3', exact: true })).toBeVisible();
    // Codex в фикстуре простаивает: строки с названием шага у его карточки нет, оно видно в подсказке хода плана.
    // Пока карточки выше получают свои планы, кнопка уезжает из-под неподвижного курсора и подсказка не открывается: наводим заново.
    await expect(async () => {
      await window.mouse.move(0, 0);
      await window.locator(`[data-participant="${members[2]}"]`).getByRole('button', { name: '0/1', exact: true }).hover();
      await expect(window.getByText('Codex ledger check', { exact: true }).first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await window.mouse.move(0, 0);
    await card.getByRole('button', { name: '1/3', exact: true }).hover();
    await expect(window.getByText(description, { exact: true }).first()).toBeVisible();
    await window.mouse.move(0, 0);
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }),
    );
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(800);
    await expect(window.locator('[data-work-sidebar]')).toBeVisible();
    const chip = card.getByRole('button', { name: '1/3', exact: true });
    const tabOf = (sessionId: string) => window.locator(`[role="tab"][data-tab-id="terminal:${sessionId}"]`);
    const panel = window.getByTestId('plan-panel');
    const toggle = window.getByTestId('plan-panel-toggle');
    const back = panel.getByRole('button', { name: 'Back to chat' });
    await chip.click();
    // Окно 800: панель ложится поверх вида, левый сайдбар остаётся.
    await expect(tabOf(members[0]!)).toHaveAttribute('data-active', 'true');
    await expect(window.locator('[data-work-sidebar]')).toBeVisible();
    await expect(window.locator('[data-panel-mode="covering"]')).toBeVisible();
    await expect(panel).toContainText('Ledger step 2');
    const roomLink = panel.getByRole('button', {
      name: 'pl-01 · item 1: Room ledger acceptance',
      exact: true,
    });
    await expect(roomLink).toHaveAttribute('title', 'Ledger migration acceptance scope');
    await panel.getByRole('button', { name: 'Ledger step 1', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Ledger step 1', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await mkdir(path.resolve(dirname, '../test-results/agent-plans'), { recursive: true });
    await expect(window.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 });
    for (const theme of ['light', 'dark']) {
      await window.keyboard.press('Meta+J');
      await window.locator('[data-palette] [cmdk-input]').fill(`Theme: ${theme}`);
      await window.keyboard.press('Enter');
      await expect(window.locator('[data-palette]')).toHaveCount(0);
      // Цвета меняются переходом: кадр сразу после палитры застаёт прежние.
      await window.waitForTimeout(500);
      await window.screenshot({
        path: path.resolve(dirname, `../test-results/agent-plans/${theme}-800x500.png`),
      });
    }
    const surface = window.locator(`[data-surface-layer] [data-tab-id="terminal:${members[0]}"]`);
    await expect(surface).toBeHidden();
    await back.click();
    await expect(panel).toHaveCount(0);
    await expect(surface).toBeVisible();
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveText('1/3');
    await roomTab.click();
    const cardBounds = await card.boundingBox();
    const chipBounds = await chip.boundingBox();
    expect(chipBounds!.x + chipBounds!.width).toBeLessThanOrEqual(cardBounds!.x + cardBounds!.width);
    await chip.click();
    await roomLink.click();
    await expect(roomTab).toHaveAttribute('data-active', 'true');

    // Широкое окно: панель рядом, терминал уступает ей ширину, а во вкладке «Субагенты» плана нет.
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }),
    );
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1400);
    await chip.click();
    await expect(window.locator('[data-panel-mode="beside"]')).toBeVisible();
    const edges = async (): Promise<{ terminal: number; panel: number; width: number }> => {
      const terminal = (await surface.boundingBox())!;
      const area = await window.locator('[data-panel-area]').boundingBox();
      return { terminal: terminal.x + terminal.width, panel: area?.x ?? 0, width: terminal.width };
    };
    await expect.poll(async () => (await edges()).terminal - (await edges()).panel).toBeLessThanOrEqual(1);
    const narrowed = (await edges()).width;
    await toggle.click();
    await expect.poll(async () => (await surface.boundingBox())!.width).toBeGreaterThan(narrowed + 200);
    await toggle.click();
    // Узкий вид рядом с панелью: значок плана и кнопка браузера не уезжают под неё (ручка до упора влево).
    for (const width of [1400, 1240]) {
      await app.evaluate(({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: w, height: 900 }), width);
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width);
      await expect(window.locator('[data-panel-mode="beside"]')).toBeVisible();
      const handle = (await window.getByTestId('panel-host').filter({ has: panel }).getByRole('separator').boundingBox())!;
      await window.mouse.move(handle.x + handle.width / 2, handle.y + 300);
      await window.mouse.down();
      await window.mouse.move(0, handle.y + 300, { steps: 5 });
      await window.mouse.up();
      for (const button of [toggle, window.getByTestId('browser-panel-toggle')]) {
        await expect
          .poll(() =>
            button.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
            }),
          )
          .toBe(true);
      }
    }
    expect((await surface.boundingBox())!.width).toBeLessThan(340);
    // Щелчок по тексту плана оставляет фокус в панели: Escape её закрывает.
    await panel.getByRole('heading').click();
    await window.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }),
    );
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1400);
    await toggle.click();
    const sidebar = window.getByTestId('right-sidebar');
    if ((await sidebar.count()) === 0) await window.getByRole('button', { name: 'Right sidebar', exact: true }).click();
    await sidebar.getByRole('tab', { name: 'Subagents' }).click();
    await expect(sidebar.getByTestId('agents-panel')).toBeVisible();
    await expect(sidebar).not.toContainText('Ledger step');
    await window.getByRole('button', { name: 'Right sidebar', exact: true }).click();
    await expect(sidebar).toHaveCount(0);

    // Открытость панели — своя у каждой сессии.
    await roomTab.click();
    const otherCard = window.locator(`[data-participant="${members[1]}"]`);
    await otherCard.getByRole('button').first().click();
    await expect(tabOf(members[1]!)).toHaveAttribute('data-active', 'true');
    await expect(toggle).toHaveText('0/2');
    await expect(panel).toHaveCount(0);
    await toggle.click();
    await expect(panel).toContainText('Ledger step 2');
    await expect(panel.getByRole('button', { name: 'Ledger step 3', exact: true })).toHaveCount(0);
    await tabOf(members[0]!).click();
    await expect(toggle).toHaveText('1/3');
    await expect(panel).toContainText('Ledger step 2');
    // Ротация журнала сбрасывает инкрементальный курсор; переписывание более длинного файла на месте не является append.
    await writeFile(`${claudeFile}.next`, claudePlan(nativeIds[0]!, project, 60, 51));
    await rename(`${claudeFile}.next`, claudeFile);
    await expect(panel).toContainText('Ledger step 51', { timeout: 30_000 });
    await roomTab.click();
    await expect(card).toContainText('Ledger step 51');
    await tabOf(members[0]!).click();
    await expect(panel).toContainText('+10 more');
    await writeFile(`${claudeFile}.next`, claudePlan(nativeIds[0]!, project, 60, 61));
    await rename(`${claudeFile}.next`, claudeFile);
    await expect(toggle).toHaveText('60/60', { timeout: 30_000 });
    await roomTab.click();
    await expect(card).toContainText('Review the ledger migration');
    await expect(card.getByRole('button', { name: '60/60', exact: true })).toHaveCount(0);
    await tabOf(members[0]!).click();
    const partialAt = new Date().toISOString();
    await writeFile(
      `${claudeFile}.next`,
      jsonl([
        {
          type: 'assistant',
          sessionId: nativeIds[0],
          cwd: project,
          timestamp: partialAt,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'partial-create',
                name: 'TaskCreate',
                input: { subject: 'Recovered task without an ID' },
              },
            ],
          },
        },
        {
          type: 'user',
          sessionId: nativeIds[0],
          cwd: project,
          timestamp: partialAt,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'partial-create', content: 'Created' }],
          },
        },
      ]),
    );
    await rename(`${claudeFile}.next`, claudeFile);
    await expect(panel).toContainText('Plan may be incomplete', { timeout: 30_000 });
    await expect(toggle).toHaveText('');
    await roomTab.click();
    await expect(card.getByRole('button', { name: 'Plan', exact: true })).toBeVisible();
    // A session with no native plan still has an entry point; explicit publication goes through the database like any other map write.
    const codexCard = window.locator(`[data-participant="${members[2]}"]`);
    const currentMap = readStoredMapE2E(home, project, workId);
    const codexSession = currentMap.sessions.find(session => session.id === members[2])!;
    codexSession.agentPlan = { items: [], explanation: null, partial: false, updatedAt: new Date().toISOString() };
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(currentMap));
    // The write goes past the host (a second process); the host notices it within ~0.5 s, so a long timeout only covers a loaded machine.
    await expect(codexCard.getByRole('button', { name: 'Plan', exact: true })).toBeVisible({ timeout: 30_000 });
    await codexCard.getByRole('button', { name: 'Plan', exact: true }).click();
    await expect(tabOf(members[2]!)).toHaveAttribute('data-active', 'true');
    await expect(panel).toContainText('No plan yet');
    const publishedMap = readStoredMapE2E(home, project, workId);
    publishedMap.sessions.find(session => session.id === members[2])!.agentPlan = {
      items: [
        { id: '1', subject: 'Inspect the flow', status: 'completed', description: null, activeForm: null },
        { id: '2', subject: 'Verify published progress', status: 'in_progress', description: 'Visible without sending the lead a message', activeForm: null },
      ], explanation: null, partial: false, updatedAt: new Date().toISOString(),
    };
    replaceStoredMapE2E(home, project, workId, withoutLettersE2E(publishedMap));
    await expect(toggle).toHaveText('1/2', { timeout: 30_000 });
    await expect(panel).toContainText('Verify published progress');
    await expect(panel).toContainText('Visible without sending the lead a message');
    await window.screenshot({ path: path.resolve(dirname, '../test-results/agent-plans/published.png') });
    await roomTab.click();
    await expect(codexCard.getByRole('button', { name: '1/2', exact: true })).toBeVisible();

  } finally {
    await stopApp(app);
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});
