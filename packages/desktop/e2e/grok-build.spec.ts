import { chmod, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { MethodName, Params, Result, SessionRef } from '@parley/protocol';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

// Same real Desktop/Host path as kimi-code, chat-hooks, and room-decision.
// The CLI is the only Grok replacement. Neither the host nor room RPCs are mocked.
const mainEntry = fileURLToPath(new URL('../out/main/index.js', import.meta.url));
const stub = fileURLToPath(new URL('../../host/test/stub-grok.mjs', import.meta.url));
const claude = fileURLToPath(new URL('./stub-echo-agent.mjs', import.meta.url));
const workspaceTitle = 'Grok Build E2E';
test.use({ actionTimeout: 10_000 });

async function call<M extends MethodName>(window: Page, method: M, params: Params<M>): Promise<Result<M>> {
  return window.evaluate(([name, args]) => {
    const bridge = (globalThis as unknown as { parley: { call(name: string, params: unknown): Promise<unknown> } }).parley;
    return bridge.call(name, args);
  }, [method, params] as const) as Promise<Result<M>>;
}

async function withDesktop(run: (ctx: {
  window: Page;
  work: Pick<SessionRef, 'workId' | 'projectPath'>;
}) => Promise<void>): Promise<void> {
  const home = await makeTempHome('grok-build');
  const projectPath = await makeTempProject('grok-build');
  const binary = path.join(home, 'stub-grok.mjs');
  let app: ElectronApplication | null = null;
  try {
    await copyFile(stub, binary);
    await chmod(binary, 0o755);
    app = await electron.launch({
      args: [mainEntry],
      env: {
        ...process.env,
        PARLEY_HOME: home,
        GROK_HOME: path.join(home, 'grok-profile'),
        PARLEY_GROK_BIN: binary,
        PARLEY_CLAUDE_BIN: claude,
      },
    });
    const window = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    await expect(window.getByTestId('landing')).toBeVisible();
    await call(window, 'wake.pause', {});
    const { workId } = await call(window, 'works.create', { projectPath, title: workspaceTitle, goal: '' });
    await run({ window, work: { projectPath, workId } });
  } finally {
    await stopApp(app);
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(projectPath, { recursive: true, force: true });
  }
}

async function workMap(window: Page, work: Pick<SessionRef, 'workId' | 'projectPath'>) {
  const { entries } = await call(window, 'works.list', {});
  return entries.find(entry => entry.projectPath === work.projectPath && entry.map.work.id === work.workId)?.map;
}

async function state(window: Page, ref: SessionRef) {
  return call(window, 'grok.getState', { ref });
}

async function ready(window: Page, ref: SessionRef): Promise<NonNullable<Result<'grok.getState'>>> {
  await expect.poll(() => state(window, ref)).toMatchObject({ owner: 'chat', busy: false, sessionId: expect.any(String) });
  return (await state(window, ref))!;
}

async function chatSend(window: Page, text: string): Promise<void> {
  const composer = window.getByTestId('chat-view').getByTestId('chat-composer');
  await composer.getByRole('textbox').fill(text);
  await composer.getByRole('button', { name: 'Send', exact: true }).click();
}

async function choose(window: Page, option: string): Promise<void> {
  const config = window.getByTestId('grok-config');
  const menu = window.getByRole('menu');
  await expect(menu).toBeHidden();
  await expect(config).toBeEnabled();
  await config.press('Enter');
  await expect(config).toHaveAttribute('aria-expanded', 'true');
  await menu.getByRole('menuitemradio', { name: option, exact: true }).click();
  await expect(config).toContainText(option);
  await expect(menu).toBeHidden();
}

test('Grok streams, cancels, handles Chat decisions and reopens the same session', async () => {
  const testInfo = test.info();
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    await window.locator(`[data-work-key="${work.projectPath} ${work.workId}"]:not([role="tab"]) [data-work-title]`).first().click();
    await window.keyboard.press('Meta+T');
    const create = window.getByRole('dialog', { name: 'New session', exact: true });
    await create.getByRole('radio', { name: 'Grok Build', exact: true }).click();
    await create.getByPlaceholder('Optional').fill('Grok ACP chat');
    await create.getByRole('button', { name: 'Start session', exact: true }).click();
    await expect(create).toBeHidden();
    await expect.poll(async () => (await workMap(window, work))?.sessions.find(({ provider }) => provider === 'grok'))
      .toMatchObject({ id: 's-01', providerSessionId: expect.any(String), lifecycle: 'active' });
    const ref: SessionRef = { ...work, sessionId: 's-01' };
    const chat = window.getByTestId('chat-view');
    const reply = (text: string) => chat.getByTestId('chat-text').filter({ hasText: text });
    const initial = await ready(window, ref);

    await chatSend(window, 'E2E stream');
    await expect(reply('Stream')).toBeVisible();
    expect((await call(window, 'feed.snapshot', { ref })).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'text', text: 'Stream ', streaming: true })]));
    await writeFile(path.join(work.projectPath, '.grok-stream-continue'), '');
    await expect(reply('Stream complete')).toHaveCount(1);

    await chatSend(window, 'E2E wait for cancellation');
    await expect(reply('Waiting for cancellation')).toBeVisible();
    await chat.getByTestId('chat-stop').click();
    await ready(window, ref);
    expect((await call(window, 'feed.snapshot', { ref })).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'turn', interrupted: true })]));

    await choose(window, 'Beta');
    await choose(window, 'High');
    const note = path.join(work.projectPath, 'grok-notes.txt');
    const permission = chat.getByTestId('chat-card').filter({ has: window.getByRole('button', { name: 'No', exact: true }) });
    await chatSend(window, 'E2E write: deny');
    await expect(permission).toContainText('grok-notes.txt');
    await permission.getByRole('button', { name: 'No', exact: true }).click();
    await expect(reply('Scratch write denied')).toBeVisible();
    await expect(readFile(note)).rejects.toHaveProperty('code', 'ENOENT');

    await chatSend(window, 'E2E write: allow');
    await permission.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(reply('Scratch write allowed')).toBeVisible();
    expect(await readFile(note, 'utf8')).toBe('approved once\n');

    await chatSend(window, 'E2E question');
    const question = chat.getByTestId('chat-card').filter({ hasText: 'Which color?' });
    await question.getByTestId('card-other').check();
    await question.getByTestId('card-other-text').fill('Sea green');
    await question.getByTestId('card-submit').click();
    await expect(reply('Question answer: Sea green')).toBeVisible();

    await choose(window, 'Plan');
    await chatSend(window, 'E2E plan draft');
    const draft = chat.getByTestId('chat-card').filter({ hasText: 'Initial plan' });
    await expect(draft.getByTestId('card-plan-return')).toBeDisabled();
    await draft.getByTestId('card-plan-feedback').fill('Add a verification step');
    const planImage = testInfo.outputPath('grok-plan-review.png');
    await draft.screenshot({ path: planImage });
    await testInfo.attach('Grok plan review', { path: planImage, contentType: 'image/png' });
    await draft.getByTestId('card-plan-return').click();
    await expect(reply('Plan feedback: Add a verification step')).toBeVisible();
    await expect(window.getByTestId('grok-config')).toContainText('Plan');

    await chatSend(window, 'E2E plan revised');
    const revised = chat.getByTestId('chat-card').filter({ hasText: 'Revised plan' });
    await revised.getByTestId('card-plan-approve').click();
    await expect(reply('Plan approved and work continued')).toBeVisible();
    await expect(window.getByTestId('grok-config')).toContainText('Default');

    await chatSend(window, 'E2E write: stop before answering');
    await expect(permission).toBeVisible();
    const pending = (await call(window, 'feed.snapshot', { ref, scope: 'attention' })).items
      .find(item => item.kind === 'permission' && item.state === 'pending')!;
    await call(window, 'sessions.stop', { ref });
    await expect.poll(async () => (await workMap(window, work))?.sessions.find(item => item.id === ref.sessionId)?.lifecycle)
      .toBe('sleeping');
    await call(window, 'sessions.resume', { ref });
    const resumed = await ready(window, ref);
    expect(resumed.sessionId).toBe(initial.sessionId);
    expect(resumed.generation).toBeGreaterThan(initial.generation);
    expect(await call(window, 'feed.decide', {
      ref, cardId: pending.id, decision: { kind: 'permission', behavior: 'allow', optionId: 'allow-once' },
    })).toEqual({ applied: false, state: 'stale' });
    expect(await readFile(note, 'utf8')).toBe('approved once\n');
    await expect(window.getByTestId('grok-config')).toContainText('Beta');
    await expect(window.getByTestId('grok-config')).toContainText('High');
    await chatSend(window, 'E2E reopen');
    await expect(reply('Reopened the saved Grok conversation')).toBeVisible();
    const rows = (await call(window, 'feed.snapshot', { ref })).items;
    expect(rows.filter(item => item.kind === 'text' && item.text === 'Stream complete')).toHaveLength(1);
    expect(rows.filter(item => item.kind === 'prompt' && item.text === 'E2E stream')).toHaveLength(1);
  });
});

test('a Grok member action and a lead proposal remain independent in a mixed room', async () => {
  const testInfo = test.info();
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    const { ref } = await call(window, 'sessions.create', { ...work, provider: 'grok', label: 'Grok lead', task: '', parent: null });
    const { ref: peer } = await call(window, 'sessions.create', { ...work, provider: 'claude', label: 'Claude peer', task: '', parent: null });
    await ready(window, ref);
    const { roomId } = await call(window, 'rooms.create', {
      ...work, title: 'Mixed provider room', members: [ref.sessionId, peer.sessionId], lead: ref.sessionId, quiet: true,
    });
    await window.locator(`[data-room-row="${roomId}"]`).click();
    await expect(window.locator(`[role="tab"][data-tab-id="room:${roomId}"]`)).toHaveAttribute('data-active', 'true');

    expect(await call(window, 'pty.send', { ref, submit: true, text: `E2E room ${roomId}` })).toMatchObject({ submitted: true });
    const provider = window.locator(`[data-grok-action-session="${ref.sessionId}"]`);
    const proposal = window.locator('[data-decision-card]').filter({ hasText: 'Grok proposes shipping with a verification step.' });
    await expect(provider).toContainText('Grok lead');
    await expect(proposal).toBeVisible();
    const { actions } = await call(window, 'grok.roomActions', { ...work, roomId });
    expect(actions).toEqual([{ sessionId: ref.sessionId, card: expect.objectContaining({ kind: 'permission', state: 'pending' }) }]);
    const { card } = actions[0]!;
    expect((await workMap(window, work))?.sessions.find(item => item.id === peer.sessionId)).toMatchObject({ provider: 'claude', lifecycle: 'active' });
    const roomImage = testInfo.outputPath('grok-room-decisions.png');
    await window.screenshot({ path: roomImage });
    await testInfo.attach('Separate Grok and room decisions', { path: roomImage, contentType: 'image/png' });

    await provider.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(provider).toHaveCount(0);
    await expect(proposal).toBeVisible();
    await expect.poll(async () => readFile(path.join(work.projectPath, 'grok-room.txt'), 'utf8')).toBe('approved once\n');
    const duplicate = await call(window, 'feed.decide', {
      ref, cardId: card.cardId, decision: { kind: 'permission', behavior: 'allow', optionId: 'allow-once' },
    });
    expect(duplicate).toEqual({ applied: false, state: 'allowed' });

    await proposal.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(proposal).toHaveCount(0);
    await expect(window.locator('[data-room-feed]')).toContainText('Grok proposes shipping with a verification step.');
    await expect.poll(async () => (await workMap(window, work))?.rooms.find(item => item.id === roomId)?.proposal).toBeNull();
    const { roomId: unrelatedRoom } = await call(window, 'rooms.create', {
      ...work, title: 'Unrelated room', members: [peer.sessionId], quiet: true,
    });
    expect(await call(window, 'grok.roomActions', { ...work, roomId: unrelatedRoom })).toEqual({ actions: [] });
    expect(await call(window, 'grok.decideRoomAction', {
      ref, roomId: unrelatedRoom, cardId: card.cardId, decision: { kind: 'permission', behavior: 'allow', optionId: 'allow-once' },
    })).toEqual({ applied: false, state: 'stale' });
    expect(await readFile(path.join(work.projectPath, 'grok-room.txt'), 'utf8')).toBe('approved once\n');
  });
});

test('native Terminal shares the Chat process and shows one terminal turn', async () => {
  const testInfo = test.info();
  test.skip(process.platform === 'win32', 'Native Grok Terminal handoff is Unix-only');
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    await window.locator(`[data-work-key="${work.projectPath} ${work.workId}"]:not([role="tab"]) [data-work-title]`).first().click();
    await window.keyboard.press('Meta+T');
    const create = window.getByRole('dialog', { name: 'New session', exact: true });
    await create.getByRole('radio', { name: 'Grok Build', exact: true }).click();
    await create.getByPlaceholder('Optional').fill('Grok shared view');
    await create.getByRole('button', { name: 'Start session', exact: true }).click();
    await expect(create).toBeHidden();
    const ref: SessionRef = { ...work, sessionId: 's-01' };
    const beforeOwner = await ready(window, ref);
    const chat = window.getByTestId('chat-view');
    await chatSend(window, 'E2E write: archived approval');
    await chat.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(chat.getByTestId('chat-text').filter({ hasText: 'Scratch write allowed' })).toBeVisible();
    await ready(window, ref);
    const before = (await call(window, 'feed.snapshot', { ref })).items;
    expect(before.find(item => item.kind === 'permission')).toMatchObject({ state: 'allowed' });
    const lifecycle = async () => (await workMap(window, work))?.sessions.find(item => item.id === ref.sessionId)?.lifecycle;
    expect(await lifecycle()).toBe('active');

    await window.getByRole('radio', { name: 'Terminal', exact: true }).click();
    await expect(window.getByTestId('terminal-body')).toBeVisible();
    expect(await state(window, ref)).toMatchObject({ owner: 'chat', sessionId: beforeOwner.sessionId, busy: false });
    expect(await lifecycle()).toBe('active');
    await expect(call(window, 'grok.setOwner', { ref, generation: beforeOwner.generation, owner: 'terminal' }))
      .rejects.toThrow();
    const screenText = () => call(window, 'pty.screenText', { ref });
    // The fixture banner is printed at TUI start, then the mirrored Chat brief scrolls it off the visible screen.
    await expect.poll(async () => JSON.stringify(await screenText())).toContain('Scratch write allowed');

    const attached = await call(window, 'pty.attach', { ref });
    expect(attached.generation).toEqual(expect.any(String));
    const nativeInput = (data: string) => window.evaluate(([target, text, generation]) => {
      const bridge = (globalThis as unknown as { parley: { notify(name: string, params: unknown): void } }).parley;
      bridge.notify('pty.input', { ref: target, data: text, generation });
    }, [ref, data, attached.generation] as const);
    await nativeInput('E2E terminal-only turn\r');
    await expect.poll(async () => JSON.stringify(await screenText())).toContain('Terminal answered: E2E terminal-only turn');
    await expect.poll(async () => {
      const items = (await call(window, 'feed.snapshot', { ref })).items;
      return items.filter(item => item.kind === 'prompt' && item.text === 'E2E terminal-only turn').length;
    }).toBe(1);
    expect(await lifecycle()).toBe('active');

    await window.getByRole('radio', { name: 'Chat', exact: true }).click();
    await expect(chat.getByTestId('chat-text').filter({ hasText: 'Terminal answered: E2E terminal-only turn' })).toBeVisible();
    const after = (await call(window, 'feed.snapshot', { ref })).items;
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.filter(item => item.kind === 'prompt' && item.text === 'E2E terminal-only turn')).toHaveLength(1);
    expect(after.filter(item => item.kind === 'text' && item.text === 'Terminal answered: E2E terminal-only turn')).toHaveLength(1);
    expect((await state(window, ref))?.sessionId).toBe(beforeOwner.sessionId);
    expect(await lifecycle()).toBe('active');
    expect(JSON.stringify(after)).not.toContain('You are inside Parley;');
    const image = testInfo.outputPath('grok-shared-terminal-turn.png');
    await chat.screenshot({ path: image });
    await testInfo.attach('Terminal turn visible in Grok Chat', { path: image, contentType: 'image/png' });
    expect(await readFile(path.join(work.projectPath, 'grok-notes.txt'), 'utf8')).toBe('approved once\n');
  });
});
