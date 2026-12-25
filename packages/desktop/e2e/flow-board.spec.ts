/**
 * Доска Flow на выдуманных задачах (этап 6, 6.2г): 1440, 800 и 400 px в обеих темах и замер на 500 карточках.
 * Вкладки Flow в окне ещё нет, поэтому открывается стенд `test/flow-harness`. `FLOW_SHOTS` — папка для снимков.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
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

async function open(width: number, query: string): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${base}?${query}`);
  await page.locator('article[data-task]').first().waitFor();
  return { page, errors };
}
const box = (page: Page) => page.locator('[data-flow-board]').evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth }));

for (const theme of ['light', 'dark']) {
  for (const width of [1440, 800, 400]) {
    test(`доска ${width} px, тема ${theme}`, async () => {
      const { page, errors } = await open(width, `count=50&theme=${theme}`);
      await expect(page.locator('[data-flow-column]')).toHaveCount(4);
      const first = (await page.locator('[data-flow-column]').first().boundingBox())!;
      const { scroll, client } = await box(page);
      if (width === 1440) expect(scroll).toBe(client);
      else expect(scroll).toBeGreaterThan(client);
      // На узком окне видны одна колонка и край следующей.
      if (width === 400) { expect(first.width).toBeLessThan(width - 30); expect(first.width).toBeGreaterThan(width * 0.7); }
      if (shots !== undefined) await page.screenshot({ path: path.join(shots, `flow-board-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
      await page.close();
    });
  }
}

test('500 задач: в разметке меньше 100 карточек, принятая задача переезжает', async () => {
  const started = Date.now();
  const { page, errors } = await open(1440, 'count=500&theme=dark');
  const openedMs = Date.now() - started;
  const drawn = await page.locator('article[data-task]').count();
  expect(drawn).toBeLessThan(100);

  const scroll = page.locator('[data-flow-scroll]').first();
  const frame = await scroll.evaluate(async node => {
    let worst = 0;
    let last = performance.now();
    for (let i = 0; i < 40; i++) {
      node.scrollTop += 300;
      await new Promise(resolve => requestAnimationFrame(resolve));
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }
    return worst;
  });
  expect(await page.locator('article[data-task]').count()).toBeLessThan(100);

  const review = page.locator('[data-flow-column]').nth(2).locator('[data-flow-count]');
  const before = Number(await review.textContent());
  await page.locator('[data-card-action="accept"]').first().click();
  await expect(review).toHaveText(String(before - 1));
  console.log(`500 tasks: opened in ${openedMs} ms (dev server), ${drawn} cards in DOM, worst scroll frame ${frame.toFixed(1)} ms`);
  expect(errors).toEqual([]);
  await page.close();
});

test('таблица 800 px, 500 задач: только видимые строки, прокрутка вбок', async () => {
  const { page, errors } = await open(800, 'count=500');
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('menuitemradio', { name: 'Table' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('table')).toHaveAttribute('aria-rowcount', '501');
  expect(await page.locator('[data-task-row]').count()).toBeLessThan(100);
  const scroller = page.locator('[data-flow-table]');
  const size = await scroller.evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  expect(size.scroll).toBeGreaterThanOrEqual(size.client);
  await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(page.locator('[data-task-row]').last()).toBeVisible();
  if (shots !== undefined) {
    await scroller.evaluate(node => { node.scrollTop = 0; });
    await page.screenshot({ path: path.join(shots, 'flow-table-800.png') });
  }
  expect(errors).toEqual([]);
  await page.close();
});

for (const width of [1440, 400]) {
  test(`полосы по приоритету ${width} px, 500 задач: общая прокрутка, заголовки закреплены`, async () => {
    const { page, errors } = await open(width, 'count=500');
    await page.getByRole('button', { name: 'Display' }).click();
    await page.getByRole('menuitemradio', { name: 'By priority' }).click();
    await page.keyboard.press('Escape');
    const lanes = page.locator('[data-flow-lanes]');
    await expect(page.locator('[data-lane-priority]').first()).toBeVisible();
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await page.locator('article[data-task]').count()).toBeLessThan(100);
    if (shots !== undefined) {
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(shots, `flow-lanes-${width}.png`) });
    }
    const head = page.getByRole('heading', { name: /^Backlog/ });
    const before = (await head.boundingBox())!.y;
    // Прокрутка по всей высоте шагами: в окне всегда есть карточки, а всего их меньше 100.
    let most = 0;
    for (let step = 1; step <= 10; step += 1) {
      await lanes.evaluate((node, part) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * part; }, step / 10);
      await expect.poll(() => lanes.evaluate(node => {
        const view = node.getBoundingClientRect();
        return [...node.querySelectorAll('article[data-task]')].some(card => {
          const rect = card.getBoundingClientRect();
          return rect.bottom > view.top + 100 && rect.top < view.bottom;
        });
      })).toBe(true);
      most = Math.max(most, await page.locator('article[data-task]').count());
    }
    if (shots !== undefined) {
      await lanes.evaluate(node => { node.scrollTop = node.scrollHeight * 0.4; });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(shots, `flow-lanes-scrolled-${width}.png`) });
    }
    console.log(`lanes ${width}px: at most ${most} cards in DOM`);
    expect(most).toBeLessThan(100);
    expect((await head.boundingBox())!.y).toBe(before);
    expect(errors).toEqual([]);
    await page.close();
  });
}
