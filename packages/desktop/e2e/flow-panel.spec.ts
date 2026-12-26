/** Панель задачи на выдуманных задачах (этап 6, 6.4а): стенд `test/flow-harness`, 1440 и 800 px. `FLOW_SHOTS` — снимки. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, expect, test, type Browser } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.FLOW_SHOTS;

let server: ViteDevServer;
let browser: Browser;
let base = '';

test.beforeAll(async () => {
  server = await createServer({
    configFile: false, root: path.resolve(dirname, '../test/flow-harness'), logLevel: 'error',
    plugins: [react(), tailwindcss()], server: { port: 0, fs: { allow: [path.resolve(dirname, '../../..')] } },
  });
  await server.listen();
  base = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); });

for (const [width, theme, locale] of [[1440, 'light', 'en'], [1440, 'dark', 'ru'], [800, 'dark', 'en']] as const) {
  test(`панель задачи ${width} px, ${theme}, ${locale}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(`${base}?count=14&theme=${theme}&locale=${locale}`);
    const card = page.locator('article[data-task="b-001"]');
    await card.getByRole('button', { name: 'Fixture task 1', exact: true }).click();
    const panel = page.locator('[data-task-panel]');
    await expect(panel).toBeVisible();
    const box = (await panel.boundingBox())!;
    expect(Math.round(box.x + box.width)).toBe(width);
    // Широкое окно: доска остаётся рядом. Узкое: панель лежит поверх неё.
    const board = (await page.locator('[data-flow-board]').boundingBox())!;
    if (width === 1440) expect(board.x + board.width).toBeLessThanOrEqual(box.x + 1);
    else expect(board.x + board.width).toBeGreaterThan(box.x);
    await panel.locator('textarea').first().fill('Renamed in the panel');
    await panel.locator('textarea').nth(1).click();
    await expect(card).toContainText('Renamed in the panel');
    const field = panel.locator('textarea').first();
    await field.fill('A synthetic task title long enough to wrap over several lines in the panel and still be read in full by the person');
    const size = await field.evaluate(node => ({ scroll: node.scrollHeight, client: node.clientHeight }));
    expect(size.client).toBeGreaterThan(40);
    expect(size.scroll).toBeLessThanOrEqual(size.client);
    if (shots !== undefined) await page.screenshot({ path: path.join(shots, `flow-panel-${width}-${theme}-${locale}.png`) });
    await page.keyboard.press('Escape');
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(card).toBeFocused();
    expect(errors).toEqual([]);
    await page.close();
  });
}

for (const [width, height] of [[800, 500], [800, 900], [400, 800]] as const) {
  test(`панель задачи не закрывает «New task», ${width}×${height}`, async () => {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(`${base}?count=14&theme=dark&locale=ru`);
    await page.locator('article[data-task="b-001"] button').filter({ hasText: 'Fixture task 1' }).click();
    const panel = page.locator('[data-task-panel]');
    await expect(panel).toBeVisible();
    const add = page.locator('[data-new-task]');
    const [button, box] = [(await add.boundingBox())!, (await panel.boundingBox())!];
    expect(button.y + button.height).toBeLessThanOrEqual(box.y + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
    expect(box.height).toBeGreaterThan(height / 2);
    // Щелчок мышью попадает в кнопку, а не в панель; с клавиатуры — Enter.
    await add.click({ timeout: 2000 });
    await add.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-added', '2');
    if (shots !== undefined) await page.screenshot({ path: path.join(shots, `flow-panel-new-task-${width}x${height}.png`) });
    await panel.focus();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await page.close();
  });
}
