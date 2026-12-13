import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { makeTempHome } from './tmp.js';
import { stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';

/**
 * Токен агентов Claude в Настройках (задача 12.11) в окне 800×500 на двух языках и в двух темах: отказ ключа API, подключение,
 * удаление; токена нет в разметке окна. CLI — заглушка, токен выдуманный, дом временный. Снимки — в
 * `test-results/agent-token/` (не коммитятся).
 */

const directory = path.dirname(fileURLToPath(import.meta.url));
const shots = path.resolve(directory, '../test-results/agent-token');
const TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;
test.use({ actionTimeout: 5_000 });
let home: string;
let app: ElectronApplication | null = null;
test.beforeEach(async () => { home = await makeTempHome('agent-token'); });
test.afterEach(async () => {
  await stopApp(app);
  app = null;
  await stopHost(home);
  await rm(home, { recursive: true, force: true });
});

const WORDS = {
  en: { settings: 'Settings', tab: 'Providers', section: 'Agents in a separate copy', label: 'Token from claude setup-token', connect: 'Connect', remove: 'Remove', off: 'No token', on: 'Token connected', apiKey: 'This is an API key' },
  ru: { settings: 'Настройки', tab: 'Провайдеры', section: 'Запуск агентов в отдельной копии', label: 'Токен из claude setup-token', connect: 'Подключить', remove: 'Удалить', off: 'Токена нет', on: 'Токен подключён', apiKey: 'Это ключ API' },
} as const;

for (const locale of ['en', 'ru'] as const) {
  test(`${locale}: token is connected and removed in Settings, 800×500, both themes`, async () => {
    const words = WORDS[locale];
    await mkdir(shots, { recursive: true });
    const user = path.join(home, 'user');
    await mkdir(user, { recursive: true });
    await mkdir(path.join(home, 'desktop'), { recursive: true });
    await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ version: 1, locale, appearance: 'light' }), 'utf8');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined &&
      !/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(key) &&
      !/^(ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|QWEN_|KIMI_|GROK_|OPENCODE_|ZAI_|Z_AI_|PARLEY_.*_BIN|HARNAS_.*_BIN)/i.test(key))) as Record<string, string>;
    Object.assign(env, { HOME: user, PARLEY_HOME: home, HARNAS_HOME: home,
      PARLEY_CLAUDE_BIN: path.join(directory, 'fixtures/provider-settings-login.mjs'), PARLEY_TERMINAL_RENDERER: 'dom', PARLEY_SKIP_VERSION_PROBE: '' });
    for (const cli of ['CODEX', 'QWEN', 'KIMI', 'GROK', 'OPENCODE']) env[`PARLEY_${cli}_BIN`] = path.join(home, `absent-${cli}`);
    app = await electron.launch({ args: [path.join(directory, '../out/main/index.js')], env });
    const window = await app.firstWindow();
    await expect(window.getByTestId('landing')).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 800, height: 500 }));
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    const settings = window.getByRole('dialog', { name: words.settings, exact: true });
    await expect(settings).toBeVisible();
    await settings.getByRole('tab', { name: words.tab, exact: true }).click();
    await settings.locator('[data-provider-pill="claude"]').click();
    const section = settings.getByRole('region', { name: words.section, exact: true });
    const snap = async (name: string): Promise<void> => {
      for (const theme of ['light', 'dark'] as const) {
        await app!.evaluate(({ nativeTheme }, source) => { nativeTheme.themeSource = source; }, theme);
        await expect.poll(() => window.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
        for (const [part, block] of [['top', 'start'], ['bottom', 'end']] as const) {
          await section.evaluate((node, at) => node.scrollIntoView({ block: at }), block);
          await window.screenshot({ path: path.join(shots, `${locale}-${name}-${theme}-${part}.png`), animations: 'disabled' });
        }
      }
    };
    await expect(section.getByRole('status')).toHaveText(words.off);
    await snap('off');
    // Раздел не шире окна настроек.
    expect(await section.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

    const field = section.getByLabel(words.label);
    await field.fill('sk-ant-api03-fake-key');
    await section.getByRole('button', { name: words.connect, exact: true }).click();
    await expect(section.getByRole('alert')).toContainText(words.apiKey);
    await snap('api-key');

    await field.fill(TOKEN);
    await section.getByRole('button', { name: words.connect, exact: true }).click();
    await expect(section.getByRole('status')).toContainText(words.on);
    await expect(field).toHaveValue('');
    expect(await window.evaluate(() => document.documentElement.outerHTML)).not.toContain('sk-ant-oat01');
    expect(JSON.parse(await readFile(path.join(home, 'secrets.json'), 'utf8'))).toMatchObject({ 'claude-token': { key: TOKEN } });
    await snap('on');

    await section.getByRole('button', { name: words.remove, exact: true }).click();
    await expect(section.getByRole('status')).toHaveText(words.off);
    await expect(readFile(path.join(home, 'secrets.json'), 'utf8')).rejects.toThrow();
  });
}
