import type { ElectronApplication } from '@playwright/test';

/**
 * Помощник страниц сервиса для спеков (план 2026-12-11-browser-service-pages, задача 1.8a): страницы агента, которыми владеет
 * main (`main/browser/service-pages.ts`, включаются `PARLEY_SERVICE_PAGES=1`), — это не `<webview>` окна. Каждая — `WebContents` в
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
