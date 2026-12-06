import { readFile, rm, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import type { MethodName, Params, Result } from '@parley/protocol';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const main = path.resolve(dirname, '../out/main/index.js');
const stub = path.resolve(dirname, 'stub-echo-agent.mjs');
const name = 'fixture-claude-mcp-server-with-a-name-that-overflows-a-narrow-settings-pane-without-wrapping';
const id = name.slice(0, 40).replace(/-$/, '');

// Сервер без сторонних пакетов и сети: только три запроса, нужные для проверки и вызова.
const server = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : method === 'tools/list'
      ? { tools: [{ name: 'hello', inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: 'hello from the moved MCP server' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`;

function call<M extends MethodName>(window: Page, method: M, params: Params<M>): Promise<Result<M>> {
  return window.evaluate(([name, args]) => window.parley!.call(name, args), [method, params] as const);
}

// eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first parameter to pass TestInfo.
test('обнаруживает MCP Claude, переносит с резервной копией и вызывает из сессии', async ({}, testInfo) => {
  test.setTimeout(60_000);
  const home = await makeTempHome('settings-mcp');
  const userHome = await makeTempProject('settings-mcp-user');
  const project = await makeTempProject('settings-mcp-project');
  try {
    const config = path.join(userHome, '.claude.json');
    const fixture = path.join(userHome, 'mcp-fixture.mjs');
    const mcpLog = path.join(userHome, 'calls.jsonl');
    await writeFile(fixture, server);
    const original = JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: [fixture] } } });
    await writeFile(config, original);
    const app = await electron.launch({ args: [main], env: {
      ...process.env,
      HOME: userHome, USERPROFILE: userHome, PARLEY_HOME: home, HARNAS_HOME: home,
      CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'), CODEX_HOME: path.join(userHome, '.codex'),
      QWEN_HOME: path.join(userHome, '.qwen'), XDG_CONFIG_HOME: path.join(userHome, '.config'),
      PARLEY_CLAUDE_PROJECTS_DIR: path.join(userHome, '.claude', 'projects'),
      PARLEY_CLAUDE_BIN: stub, PARLEY_TERMINAL_RENDERER: 'dom', STUB_MCP_LOG: mcpLog,
    } });
    try {
      const window = await app.firstWindow();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(800, 500));
      await expect(window.getByTestId('landing')).toBeVisible();
      await window.getByRole('button', { name: 'Search ⌘J' }).first().click();
      await window.getByRole('dialog').getByRole('combobox').fill('Settings');
      await window.keyboard.press('Enter');
      await window.getByRole('tab', { name: 'MCP', exact: true }).click();
      const pane = window.getByTestId('settings-pane');
      const source = pane.getByRole('checkbox', { name: new RegExp(name) });
      await expect(source).toBeVisible();
      await source.check();
      await expect.poll(() => window.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([800, 500]);
      expect(await pane.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await pane.getByRole('button', { name: 'Move to Parley' }).scrollIntoViewIfNeeded();
      const before = testInfo.outputPath('settings-mcp-discovered-800x500.png');
      await window.screenshot({ path: before, animations: 'disabled', scale: 'css' });
      await testInfo.attach('Discovered MCP server at 800×500', { path: before, contentType: 'image/png' });

      await pane.getByRole('button', { name: 'Move to Parley' }).click();
      await expect(pane.getByText('1 tool')).toBeVisible();
      await expect(source).toHaveCount(0);
      expect(JSON.parse(await readFile(config, 'utf8')).mcpServers).not.toHaveProperty(name);
      const backup = (await readdir(userHome)).find((file) => file.startsWith('.claude.json.parley-bak-'));
      expect(backup).toBeDefined();
      expect(await readFile(path.join(userHome, backup!), 'utf8')).toBe(original);
      expect(await pane.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await pane.getByRole('button', { name: 'Return to provider' }).scrollIntoViewIfNeeded();
      const after = testInfo.outputPath('settings-mcp-moved-800x500.png');
      await window.screenshot({ path: after, animations: 'disabled', scale: 'css' });
      await testInfo.attach('Moved MCP server at 800×500', { path: after, contentType: 'image/png' });
      await window.getByRole('button', { name: 'Done', exact: true }).click();

      await call(window, 'wake.pause', {});
      const { workId } = await call(window, 'works.create', { projectPath: project, title: 'MCP fixture', goal: '' });
      const { ref } = await call(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label: 'MCP agent', task: '', parent: null });
      await expect(window.getByTestId('app-shell')).toBeVisible();
      await window.evaluate(([ref, line]) => window.parley!.notify('pty.input', { ref, data: line }), [
        ref, `STUB_MCP mcp_call ${JSON.stringify({ server: id, tool: 'hello', arguments: {} })}\r`,
      ] as const);
      let consentId: string | undefined;
      await expect.poll(async () => {
        const { items } = await call(window, 'consents.list', {});
        consentId = items.find((card) => card.kind === 'mcp-call' && card.state === 'pending')?.id;
        return consentId;
      }).toBeDefined();
      await call(window, 'consents.decide', { id: consentId!, decision: 'allow' });
      await expect.poll(() => readFile(mcpLog, 'utf8').catch(() => '')).toContain('hello from the moved MCP server');
    } finally {
      await stopApp(app);
    }
  } finally {
    await stopHost(home);
    await Promise.all([home, userHome, project].map((folder) => rm(folder, { recursive: true, force: true })));
  }
});
