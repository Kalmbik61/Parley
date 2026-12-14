import { readFile, rm, writeFile, readdir, mkdir, copyFile } from 'node:fs/promises';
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
const codexStub = path.resolve(dirname, 'stub-codex-agent.mjs');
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
test('копирует общий MCP из двух провайдеров, переносит отдельный сервер и вызывает инструмент', async ({}, testInfo) => {
  test.setTimeout(60_000);
  const home = await makeTempHome('settings-mcp');
  const userHome = await makeTempProject('settings-mcp-user');
  const project = await makeTempProject('settings-mcp-project');
  try {
    const config = path.join(userHome, '.claude.json');
    const fixture = path.join(userHome, 'mcp-fixture.mjs');
    const mcpLog = path.join(userHome, 'calls.jsonl');
    const existingFixture = path.join(userHome, 'workspace-tools.mjs');
    const otherFixture = path.join(userHome, 'preview-tools.mjs');
    for (const file of [fixture, existingFixture, otherFixture]) await writeFile(file, server);
    const original = JSON.stringify({ mcpServers: {
      [name]: { command: process.execPath, args: [fixture] },
      'workspace-tools': { command: process.execPath, args: [existingFixture] },
    } });
    await writeFile(config, original);
    const codexConfig = path.join(userHome, '.codex', 'config.toml');
    await mkdir(path.dirname(codexConfig), { recursive: true });
    const codexOriginal = [
      `[mcp_servers.${JSON.stringify(name)}]`, `command = ${JSON.stringify(process.execPath)}`, `args = [${JSON.stringify(fixture)}]`,
      '[mcp_servers.preview-tools]', `command = ${JSON.stringify(process.execPath)}`, `args = [${JSON.stringify(otherFixture)}]`, '',
    ].join('\n');
    await writeFile(codexConfig, codexOriginal);
    const app = await electron.launch({ args: [main], env: {
      ...process.env,
      HOME: userHome, USERPROFILE: userHome, PARLEY_HOME: home, HARNAS_HOME: home,
      CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'), CODEX_HOME: path.join(userHome, '.codex'),
      QWEN_HOME: path.join(userHome, '.qwen'), XDG_CONFIG_HOME: path.join(userHome, '.config'),
      PARLEY_CLAUDE_PROJECTS_DIR: path.join(userHome, '.claude', 'projects'),
      PARLEY_CLAUDE_BIN: stub, PARLEY_CODEX_BIN: codexStub, STUB_CODEX_VERSION: '0.177.1', PARLEY_TERMINAL_RENDERER: 'dom', STUB_MCP_LOG: mcpLog,
    } });
    try {
      const window = await app.firstWindow();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(800, 500));
      await expect(window.getByTestId('landing')).toBeVisible();
      await call(window, 'mcp.save', { create: true, record: {
        id: 'workspace-tools', title: 'Workspace tools', transport: { kind: 'stdio', command: process.execPath, args: [existingFixture], env: {} },
        auth: 'none', scope: 'session', projects: [], policy: 'ask', sampling: 'ask', timeoutSec: 600,
      } });
      await window.getByRole('button', { name: 'Search ⌘J' }).first().click();
      await window.getByRole('dialog').getByRole('combobox').fill('Settings');
      await window.keyboard.press('Enter');
      await window.getByRole('tab', { name: 'MCP', exact: true }).click();
      const pane = window.getByTestId('settings-pane');
      const source = pane.getByRole('checkbox', { name: new RegExp(name) });
      await expect(source).toHaveCount(2);
      await expect(pane.locator('span').filter({ hasText: /^In Parley$/ })).toHaveCount(1);
      const capture = async (state: string): Promise<void> => {
        if (state === 'list' || state === 'result') await pane.evaluate((element) => { element.scrollTop = 0; });
        for (const theme of ['light', 'dark'] as const) {
          await app.evaluate(({ nativeTheme }, theme) => { nativeTheme.themeSource = theme; }, theme);
          await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
          await window.evaluate(() => document.fonts.ready);
          const fileName = `settings-mcp-${state}-${theme}-800x500.png`;
          const screenshot = testInfo.outputPath(fileName);
          await window.screenshot({ path: screenshot, animations: 'disabled', scale: 'css' });
          const artifacts = path.resolve(dirname, '../../../docs/verification/mcp-settings');
          await mkdir(artifacts, { recursive: true });
          await copyFile(screenshot, path.join(artifacts, fileName));
          await testInfo.attach(`${state} · ${theme} · 800×500`, { path: screenshot, contentType: 'image/png' });
          expect(await pane.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
          expect(await window.getByRole('dialog').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        }
      };
      await capture('list');
      for (const checkbox of await source.all()) await checkbox.check();
      await expect.poll(() => window.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([800, 500]);
      const footer = window.locator('[data-dialog-footer]');
      for (const action of ['Move to Parley', 'Copy to Parley']) {
        const button = footer.getByRole('button', { name: action });
        await expect(button).toBeVisible();
        const bounds = await button.boundingBox();
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(500);
      }
      await capture('selection');
      await footer.getByRole('button', { name: 'Copy to Parley' }).click();
      await expect(footer.getByRole('status')).toContainText('1 copied to Parley');
      await expect(source).toHaveCount(0);
      const copied = (await call(window, 'mcp.list', {})).records;
      expect(copied.filter((record) => record.title === name)).toHaveLength(1);
      expect(copied).toHaveLength(2);
      expect(await readFile(config, 'utf8')).toBe(original);
      expect(await readFile(codexConfig, 'utf8')).toBe(codexOriginal);
      await capture('result');
      await pane.getByRole('button', { name: 'Add manually' }).click();
      await expect(footer.getByRole('button', { name: 'Save server' })).toBeVisible();
      await expect(window.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);
      await capture('form');
      await footer.getByRole('button', { name: 'Cancel', exact: true }).click();
      await pane.getByRole('checkbox', { name: /preview-tools/ }).check();
      await footer.getByRole('button', { name: 'Move to Parley' }).click();
      await expect(footer.getByRole('status')).toContainText('1 moved to Parley');
      expect(await readFile(codexConfig, 'utf8')).not.toContain('[mcp_servers.preview-tools]');
      const backup = (await readdir(path.dirname(codexConfig))).find((file) => file.startsWith('config.toml.parley-bak-'));
      expect(backup).toBeDefined();
      expect(await readFile(path.join(path.dirname(codexConfig), backup!), 'utf8')).toBe(codexOriginal);
      await pane.getByRole('button', { name: 'More actions for preview-tools', exact: true }).click();
      await window.getByRole('menuitem', { name: 'Return to Codex' }).click();
      await expect(footer.getByRole('status')).toContainText('Returned to provider.');
      await expect.poll(() => readFile(codexConfig, 'utf8')).toBe(codexOriginal);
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
