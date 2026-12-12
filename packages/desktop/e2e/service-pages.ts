import type { ElectronApplication, Locator } from '@playwright/test';

/**
 * Помощник страниц сервиса для спеков (план 2026-12-11-browser-service-pages, задача 1.8a): страницы агента, которыми владеет
 * main (`main/browser/service-pages.ts`, по умолчанию; `PARLEY_SERVICE_PAGES=0` — прежний путь), — это не `<webview>` окна. Каждая — `WebContents` в
 * `WebContentsView` никогда не показываемого `BaseWindow`, в разделе браузера. JS в мире такой страницы — только у теста.
 */

/** Раздел браузера: `BROWSER_PARTITION` из `src/shared/browser-types.ts` (в спеках тип из `src` не импортируется). */
const PARTITION = 'persist:harnas-browser';

/** JS в мире страницы сервиса с адресом `url` (точным); страницы нет — `null`. */
export async function servicePageEval<T>(app: ElectronApplication, url: string, code: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents, session }, [u, c, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => item.getType() !== 'webview' && item.session === shared && item.getURL() === u);
      return page === undefined ? null : ((await page.executeJavaScript(c as string)) as unknown);
    },
    [url, code, PARTITION] as const,
  ) as Promise<T | null>;
}

/** Число страниц сервиса (любой адрес): всё из раздела браузера, что не `<webview>`. */
export async function servicePageCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(
    ({ webContents, session }, partition) => {
      const shared = session.fromPartition(partition);
      return webContents.getAllWebContents().filter((item) => item.getType() !== 'webview' && item.session === shared).length;
    },
    PARTITION,
  );
}

/** Сколько окон приложения человек видит сейчас: свёрнутое и скрытое не в счёт. */
export async function visibleWindows(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter((window) => !window.isDestroyed() && window.isVisible()).length);
}

/**
 * Роняет процесс страницы сервиса с адресом `url` (`forcefullyCrashRenderer`) и ждёт, пока main узнает о падении
 * (`render-process-gone`): без этого следующая операция агента могла бы прийти раньше события и увидеть живую страницу.
 * Страницы нет — `false`.
 */
export async function crashServicePage(app: ElectronApplication, url: string): Promise<boolean> {
  return app.evaluate(
    async ({ webContents, session }, [u, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => item.getType() !== 'webview' && item.session === shared && item.getURL() === u);
      if (page === undefined) return false;
      const gone = new Promise<void>((resolve) => page.once('render-process-gone', () => resolve()));
      page.forcefullyCrashRenderer();
      await gone;
      return true;
    },
    [url, PARTITION] as const,
  );
}

/**
 * Цвет точки страницы на холсте зеркала панели (задача 2.8a): `[r, g, b, a]`. `x`, `y` — CSS-пиксели страницы; в пиксели холста
 * они пересчитываются по отношению `width / clientWidth` (кадр может быть крупнее показанного размера). Чтение — `getImageData`
 * в окне; холста ещё нет или точка вне него — `null`. Кадр — JPEG: сравнивать цвет с допуском.
 */
export async function mirrorPixel(panel: Locator, x: number, y: number): Promise<[number, number, number, number] | null> {
  return panel.locator('[data-testid="mirror-canvas"]:visible').first().evaluate(
    (canvas, [px, py]) => {
      const el = canvas as HTMLCanvasElement;
      if (el.clientWidth === 0 || el.width === 0) return null;
      const scale = el.width / el.clientWidth;
      const context = el.getContext('2d');
      const cx = Math.round((px as number) * scale);
      const cy = Math.round((py as number) * scale);
      if (context === null || cx >= el.width || cy >= el.height) return null;
      const data = context.getImageData(cx, cy, 1, 1).data;
      return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 0] as [number, number, number, number];
    },
    [x, y] as const,
  );
}

/** JS в изолированном мире `worldId` страницы сервиса с адресом `url`: там живут скрипты Select и Annotate. Страницы нет — `null`. */
export async function servicePageWorldEval<T>(app: ElectronApplication, url: string, worldId: number, code: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents, session }, [u, world, source, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => item.getType() !== 'webview' && item.session === shared && item.getURL() === u);
      return page === undefined ? null : ((await page.executeJavaScriptInIsolatedWorld(world as number, [{ code: source as string }])) as unknown);
    },
    [url, worldId, code, PARTITION] as const,
  ) as Promise<T | null>;
}

/** Уровень масштаба Chromium и состояние DevTools страницы сервиса с адресом `url`; страницы нет — `null`. */
export async function servicePageState(app: ElectronApplication, url: string): Promise<{ zoom: number; devtools: boolean } | null> {
  return app.evaluate(
    ({ webContents, session }, [u, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => item.getType() !== 'webview' && item.session === shared && item.getURL() === u);
      return page === undefined ? null : { zoom: page.getZoomLevel(), devtools: page.isDevToolsOpened() };
    },
    [url, PARTITION] as const,
  );
}

/** Закрывает DevTools всех страниц сервиса: их окно не должно остаться на экране после теста. */
export async function closeServiceDevTools(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ webContents, session }, partition) => {
    const shared = session.fromPartition(partition);
    for (const page of webContents.getAllWebContents()) {
      if (page.getType() !== 'webview' && page.session === shared && page.isDevToolsOpened()) page.closeDevTools();
    }
  }, PARTITION);
}

/**
 * Путь прогона спека панели (задача 2.9): по умолчанию страницы сервиса; `PARLEY_SERVICE_PAGES=0` в окружении прогона —
 * прежний путь с `<webview>`. Приложению переменная уходит через `...process.env`, как остальное окружение.
 */
export const SERVICE_PAGES = process.env.PARLEY_SERVICE_PAGES !== '0';

/**
 * JS в мире страницы с адресом `url` (точным) на обоих путях: гость `<webview>` (на новом пути так живут вкладки браузера
 * человека) или страница сервиса. Страницы нет — `null`.
 */
export async function pageEval<T>(app: ElectronApplication, url: string, code: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents, session }, [u, c, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => (item.getType() === 'webview' || item.session === shared) && item.getURL() === u);
      return page === undefined ? null : ((await page.executeJavaScript(c as string)) as unknown);
    },
    [url, code, PARTITION] as const,
  ) as Promise<T | null>;
}

/** То же, что `pageEval`, но в изолированном мире `worldId`: там живут скрипты Select и Annotate. */
export async function pageWorldEval<T>(app: ElectronApplication, url: string, worldId: number, code: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents, session }, [u, world, source, partition]) => {
      const shared = session.fromPartition(partition as string);
      const page = webContents.getAllWebContents().find((item) => (item.getType() === 'webview' || item.session === shared) && item.getURL() === u);
      return page === undefined ? null : ((await page.executeJavaScriptInIsolatedWorld(world as number, [{ code: source as string }])) as unknown);
    },
    [url, worldId, code, PARTITION] as const,
  ) as Promise<T | null>;
}

/** Адреса всех страниц браузера на обоих путях: гости `<webview>` и страницы сервиса; `about:blank` не в счёт. */
export async function pageUrls(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    ({ webContents, session }, partition) => {
      const shared = session.fromPartition(partition);
      return webContents
        .getAllWebContents()
        .filter((item) => item.getType() === 'webview' || item.session === shared)
        .map((item) => item.getURL())
        .filter((url) => url !== 'about:blank');
    },
    PARTITION,
  );
}
