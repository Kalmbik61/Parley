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

/** A new Grok session through the window's own dialog; the first one of its work. */
async function createSession(window: Page, work: Pick<SessionRef, 'workId' | 'projectPath'>): Promise<SessionRef> {
  await window.locator(`[data-work-key="${work.projectPath} ${work.workId}"]:not([role="tab"]) [data-work-title]`).first().click();
  await window.keyboard.press('Meta+T');
  const create = window.getByRole('dialog', { name: 'New session', exact: true });
  await create.getByRole('radio', { name: 'Grok Build', exact: true }).click();
  await create.getByPlaceholder('Optional').fill('Grok shared view');
  await create.getByRole('button', { name: 'Start session', exact: true }).click();
  await expect(create).toBeHidden();
  await expect.poll(async () => (await workMap(window, work))?.sessions.find(({ provider }) => provider === 'grok'))
    .toMatchObject({ id: 's-01', providerSessionId: expect.any(String), lifecycle: 'active' });
  return { ...work, sessionId: 's-01' };
}

async function chatSend(window: Page, text: string): Promise<void> {
  const composer = window.getByTestId('chat-view').getByTestId('chat-composer');
  const field = composer.getByRole('textbox', { name: 'Message to Grok' });
  await field.fill(text);
  await field.press('Enter');
}

const processOf = async (window: Page, ref: SessionRef) => {
  const session = (await workMap(window, ref))?.sessions.find(item => item.id === ref.sessionId);
  return { pid: session?.pid, lifecycle: session?.lifecycle };
};

const items = async (window: Page, ref: SessionRef) => (await call(window, 'feed.snapshot', { ref })).items;

/** Keys typed as by the human in the Terminal view. */
async function terminalInput(window: Page, ref: SessionRef, data: string): Promise<void> {
  const { generation } = await call(window, 'pty.attach', { ref });
  await window.evaluate(([target, text, from]) => {
    const bridge = (globalThis as unknown as { parley: { notify(name: string, params: unknown): void } }).parley;
    bridge.notify('pty.input', { ref: target, data: text, generation: from });
  }, [ref, data, generation] as const);
}

const screenText = async (window: Page, ref: SessionRef) => JSON.stringify(await call(window, 'pty.screenText', { ref }));

test.skip(process.platform === 'win32', 'The native Grok TUI is shared on Unix only');

test('Chat and Terminal are two views of one native Grok process', async () => {
  const testInfo = test.info();
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    const ref = await createSession(window, work);
    const chat = window.getByTestId('chat-view');
    const reply = (text: string) => chat.getByTestId('chat-text').filter({ hasText: text });
    const started = await processOf(window, ref);
    expect(started.pid).toEqual(expect.any(Number));

    await chatSend(window, 'E2E from Chat');
    await expect(reply('Grok answered: E2E from Chat')).toHaveCount(1);
    expect((await items(window, ref)).filter(item => item.kind === 'prompt' && item.text === 'E2E from Chat')).toHaveLength(1);

    await window.getByRole('radio', { name: 'Terminal', exact: true }).click();
    await expect(window.getByTestId('terminal-body')).toBeVisible();
    await expect.poll(() => screenText(window, ref)).toContain('Grok answered: E2E from Chat');
    await terminalInput(window, ref, 'E2E terminal-only turn\r');
    await expect.poll(() => screenText(window, ref)).toContain('Grok answered: E2E terminal-only turn');
    expect(await processOf(window, ref)).toEqual(started);

    await window.getByRole('radio', { name: 'Chat', exact: true }).click();
    await expect(reply('Grok answered: E2E terminal-only turn')).toHaveCount(1);
    await expect(window.getByTestId('terminal-body')).toHaveCount(0);
    const rows = await items(window, ref);
    expect(rows.filter(item => item.kind === 'prompt' && item.text === 'E2E terminal-only turn')).toHaveLength(1);
    expect(rows.filter(item => item.kind === 'prompt' && item.text === 'E2E from Chat')).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('You are inside Parley;');
    expect(await processOf(window, ref)).toEqual(started);

    await chatSend(window, 'E2E wait for cancellation');
    await expect(reply('Waiting for cancellation')).toBeVisible();
    await chatSend(window, 'E2E after stop');
    await expect(chat.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Send now', exact: true })).toHaveCount(0);
    expect((await items(window, ref)).filter(item => item.kind === 'prompt' && item.text === 'E2E after stop')).toHaveLength(0);
    await chat.getByTestId('chat-stop').click();
    await expect(reply('Grok answered: E2E after stop')).toHaveCount(1);
    expect(await items(window, ref)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'turn', interrupted: true })]));
    expect(await processOf(window, ref)).toEqual(started);

    // Stop before the first token: the TUI takes the prompt back and never ends the turn; Chat closes it and clears the field.
    await chatSend(window, 'E2E early');
    await chat.getByTestId('chat-stop').click();
    await expect.poll(async () => (await items(window, ref)).filter(item => item.kind === 'turn' && item.interrupted === true).length,
      { timeout: 8000 }).toBe(2);
    await expect(chat.getByTestId('chat-stop')).toHaveCount(0);
    await chatSend(window, 'E2E after early');
    await expect(reply('Grok answered: E2E after early')).toHaveCount(1);
    expect(await processOf(window, ref)).toEqual(started);
    const image = testInfo.outputPath('grok-shared-terminal-chat.png');
    await chat.screenshot({ path: image });
    await testInfo.attach('Grok Chat of the shared terminal', { path: image, contentType: 'image/png' });
  });
});

test('a question, a command permission and an MCP tool permission of the native TUI are answered from Chat with one key each', async () => {
  const testInfo = test.info();
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    const ref = await createSession(window, work);
    const chat = window.getByTestId('chat-view');
    const reply = (text: string) => chat.getByTestId('chat-text').filter({ hasText: text });
    const pending = chat.getByTestId('chat-pending-cards');

    await chatSend(window, 'E2E question');
    await expect(pending).toContainText('Which color do you prefer?');
    await pending.getByRole('radio', { name: /Blue/ }).check();
    const image = testInfo.outputPath('grok-question-card.png');
    await chat.screenshot({ path: image });
    await testInfo.attach('Grok question in Chat', { path: image, contentType: 'image/png' });
    await pending.getByTestId('card-submit').click();
    await expect(reply('Question answer: Blue')).toBeVisible();
    await expect(pending).toHaveCount(0);

    await chatSend(window, 'E2E write a note');
    await expect(pending).toContainText('grok-notes.txt');
    await pending.getByRole('button', { name: 'Yes, proceed', exact: true }).click();
    await expect(reply('Command allowed')).toBeVisible();
    await expect(pending).toHaveCount(0);
    expect(await readFile(path.join(work.projectPath, 'grok-notes.txt'), 'utf8')).toBe('approved\n');

    // A tool of the Parley MCP server asks as `Allow (Parley) Get Map?`: the card names the tool, `Yes` allows once.
    await chatSend(window, 'E2E mcp');
    await expect(pending).toContainText('parley__get_map');
    await pending.getByRole('button', { name: 'Yes', exact: true }).click();
    await expect(reply('Tool allowed')).toBeVisible();
    await expect(pending).toHaveCount(0);
    expect(await readFile(path.join(work.projectPath, 'grok-mcp.txt'), 'utf8')).toBe('called\n');
    expect(await readFile(path.join(work.projectPath, '.grok-stub-keys'), 'utf8')).toBe('"2"\n"3"\n"3"\n');
    expect(await items(window, ref)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'question', state: 'answered' }),
      expect.objectContaining({ kind: 'permission', state: 'allowed', toolName: 'parley__get_map' }),
    ]));
  });
});

test('Chat sends the human to Terminal while Grok asks to trust the folder', async () => {
  const testInfo = test.info();
  test.setTimeout(60_000);
  await withDesktop(async ({ window, work }) => {
    await writeFile(path.join(work.projectPath, '.grok-stub-trust'), '');
    const ref = await createSession(window, work);
    // No journal yet: the tab shows the terminal on its own, and Chat explains what it waits for.
    await expect(window.getByTestId('terminal-body')).toBeVisible();
    await window.getByRole('radio', { name: 'Chat', exact: true }).click();
    const waiting = window.getByTestId('chat-terminal-prompt');
    await expect(waiting).toContainText('Grok is waiting for you in the terminal');
    await expect(waiting).toContainText('Do you trust the contents of this directory?');
    const image = testInfo.outputPath('grok-folder-trust.png');
    await window.getByTestId('chat-view').screenshot({ path: image });
    await testInfo.attach('Grok folder trust seen from Chat', { path: image, contentType: 'image/png' });

    await window.getByRole('radio', { name: 'Terminal', exact: true }).click();
    await expect(window.getByTestId('terminal-body')).toBeVisible();
    await terminalInput(window, ref, 'y');
    await window.getByRole('radio', { name: 'Chat', exact: true }).click();
    await expect(waiting).toHaveCount(0);
    await chatSend(window, 'E2E after trust');
    await expect(window.getByTestId('chat-view').getByTestId('chat-text').filter({ hasText: 'Grok answered: E2E after trust' })).toHaveCount(1);
  });
});
