import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { makeTempHome } from './tmp.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
test.use({ actionTimeout: 5_000 });
let home: string;
let app: ElectronApplication | null = null;
test.beforeEach(async () => { home = await makeTempHome('psl'); });
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
});

// eslint-disable-next-line no-empty-pattern -- Electron does not use Playwright browser fixtures.
test('settings login terminal accepts input, survives reopening, and cancels without claiming sign-in', async ({}, testInfo) => {
  const user = path.join(home, 'user');
  await mkdir(user, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined &&
    !/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(key) &&
    !/^(ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|QWEN_|KIMI_|GROK_|OPENCODE_|ZAI_|Z_AI_|PARLEY_.*_BIN|HARNAS_.*_BIN)/i.test(key))) as Record<string, string>;
  Object.assign(env, { HOME: user, PARLEY_HOME: home, HARNAS_HOME: home,
    PARLEY_CLAUDE_BIN: path.join(directory, 'fixtures/provider-settings-login.mjs'),
    PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' });
  for (const cli of ['CODEX', 'QWEN', 'KIMI', 'GROK', 'OPENCODE']) env[`PARLEY_${cli}_BIN`] = path.join(home, `absent-${cli}`);
  app = await electron.launch({ args: [path.join(directory, '../out/main/index.js')], env });
  const window = await app.firstWindow();
  await expect(window.getByTestId('landing')).toBeVisible();
  const settings = window.getByRole('dialog', { name: 'Settings', exact: true });
  const open = async (): Promise<void> => {
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    await expect(settings).toBeVisible();
    await settings.getByRole('tab', { name: 'Providers', exact: true }).click();
    await settings.locator('[data-provider-pill="claude"]').click();
  };
  await open();
  const card = window.locator('[data-provider-card="claude"]');
  await expect(card).toContainText('CLI ready');
  await card.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(card).toContainText('Fixture login ready');
  await card.locator('.xterm-helper-textarea').pressSequentially('fixture');
  await card.locator('.xterm-helper-textarea').press('Enter');
  await expect(card).toContainText('Fixture input received');
  await settings.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await open();
  await expect(card.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await expect(card).toContainText('Fixture input received');
  await window.screenshot({ path: testInfo.outputPath('login-reopened.png'), animations: 'disabled' });
  await card.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(card).not.toContainText('Signed in.');
  await expect(card.locator('.xterm')).toHaveCount(0);
  await window.screenshot({ path: testInfo.outputPath('login-cancelled.png'), animations: 'disabled' });
});
