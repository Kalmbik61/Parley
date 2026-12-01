import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { fixtureCall, installBackgroundFixture } from './provider-install-background.fixture.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome } from './tmp.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
test.use({ actionTimeout: 5_000 });

// eslint-disable-next-line no-empty-pattern -- Electron does not use Playwright browser fixtures.
test('background CLI installs survive Settings close and restore cards from the shared snapshot', async ({}, testInfo) => {
  const home = await makeTempHome('pib');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined &&
    !/^(ANTHROPIC_|CLAUDE_|CODEX_|QWEN_|KIMI_|GROK_|OPENCODE_|OPENAI_|ZAI_|Z_AI_|GLM_|AWS_|AZURE_|GOOGLE_|GEMINI_|BEDROCK_|VERTEX_)/i.test(name) &&
    !/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name) && !/^(PARLEY|HARNAS)_.*_BIN$/i.test(name))) as Record<string, string>;
  Object.assign(env, {
    HOME: path.join(home, 'user'), PARLEY_HOME: home, HARNAS_HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'user', '.config'),
    PARLEY_CLAUDE_PROJECTS_DIR: path.join(home, 'claude-projects'),
    PARLEY_CODEX_SESSIONS_DIR: path.join(home, 'codex-sessions'),
    PARLEY_CLAUDE_BIN: path.join(home, 'absent-claude'), PARLEY_CODEX_BIN: path.join(home, 'absent-codex'),
    PARLEY_LOGIN_SHELL: 'skip', PARLEY_UPDATE_CHECK: 'off',
  });
  await mkdir(env.HOME!, { recursive: true });
  for (const cli of ['QWEN', 'KIMI', 'GROK', 'OPENCODE']) env[`PARLEY_${cli}_BIN`] = path.join(home, `absent-${cli}`);
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  let page: Page | undefined;
  try {
    app = await electron.launch({ args: [path.resolve(dirname, '../out/main/index.js')], env });
    page = await app.firstWindow();
    const window = page;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show());
    await expect(page.getByTestId('landing')).toBeVisible();
    const config = await fixtureCall(page, 'settings.get');
    await installBackgroundFixture(app, config);
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    const bottom = page.locator('[data-install-activity]');
    const popover = page.getByRole('dialog', { name: 'CLI installations' });
    const phase = async (provider: string, phase: string): Promise<void> => { await fixtureCall(window, 'fixture.phase', { provider, phase }); };

    // Start with Settings closed. Observe the first activity before allowing completion.
    await phase('codex', 'downloading');
    await expect(bottom).toBeVisible();
    await expect(settings).toHaveCount(0);
    await bottom.focus();
    await page.keyboard.press('Enter');
    await expect(popover.locator('[data-install-provider="codex"]')).toContainText('Downloading installer');
    await page.keyboard.press('Enter');
    await expect(settings).toBeVisible();
    await expect(settings.locator('[data-provider-pill="codex"]')).toHaveAttribute('aria-checked', 'true');
    await expect(settings.locator('[data-provider-install="codex"] [data-install-running]')).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Install…' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // A second installation is started through the real confirmation UI.
    await expect(settings).toHaveCount(0);
    await bottom.click();
    await popover.locator('[data-install-provider="codex"]').click();
    await expect(settings).toBeVisible();
    await settings.locator('[data-provider-pill="claude"]').click();
    await settings.getByRole('button', { name: 'Install…' }).click();
    const confirmation = page.getByRole('dialog', { name: 'Install Claude Code?', exact: true });
    await expect(confirmation).toBeVisible();
    await expect(confirmation.locator('[data-install-command]')).toHaveText('curl -fsSL https://claude.ai/install.sh | bash');
    await expect(confirmation.locator('[data-install-source]')).toHaveText('https://claude.ai/install.sh');
    expect(await fixtureCall(page, 'fixture.attempts')).toEqual([]);
    await confirmation.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(settings.locator('[data-install-running]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await phase('codex', 'verifying');
    await phase('claude', 'installing');
    expect(await fixtureCall(page, 'providers.install', { provider: 'claude' })).toEqual({ state: 'busy' });
    await bottom.click();
    await expect(popover.locator('[data-install-provider]')).toHaveCount(2);
    await expect(popover.locator('[data-install-provider="codex"]')).toContainText('Checking CLI');
    await expect(popover.locator('[data-install-provider="claude"]')).toContainText('Running installer');
    await expect(bottom).toContainText('2');
    for (const width of [800, 1400]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width, height: 800 }), width);
      await expect(popover).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: testInfo.outputPath(`install-${width}.png`), animations: 'disabled' });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(bottom.locator('svg')).toHaveCSS('animation-name', 'none');
    await phase('codex', 'succeeded');
    await phase('claude', 'failed');
    await expect(popover).toContainText('CLI installed');
    await expect(popover).toContainText('Installation failed');
    await expect(bottom.locator('.animate-spin')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(bottom).toHaveCount(0);

    // A previous completion must not increment a later installation count.
    await phase('claude', 'installing');
    await expect(bottom).toContainText('1');
    await bottom.click();
    await expect(popover.locator('[data-install-provider]')).toHaveCount(1);
    await popover.locator('[data-install-provider="claude"]').click();
    await expect(settings.locator('[data-provider-pill="claude"]')).toHaveAttribute('aria-checked', 'true');
    await expect(settings.locator('[data-install-running]')).toBeVisible();
    await phase('claude', 'failed');
    await expect(settings.locator('[data-install-result="failed"]')).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Install…' })).toBeEnabled();
    await settings.locator('[data-provider-pill="codex"]').click();
    await expect(settings.locator('[data-install-result="ok"]')).toBeVisible();
    expect(await fixtureCall(page, 'fixture.attempts')).toEqual(['claude', 'claude']);
    expect(errors).toEqual([]);
  } catch (error) {
    if (page !== undefined && !page.isClosed()) {
      await page.screenshot({ path: testInfo.outputPath('failure.png'), timeout: 2_000 }).catch(() => {});
      await testInfo.attach('UI at failure', { body: await page.locator('body').innerText({ timeout: 2_000 }).catch(() => ''), contentType: 'text/plain' });
    }
    throw error;
  } finally {
    await stopApp(app);
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
  }
});
