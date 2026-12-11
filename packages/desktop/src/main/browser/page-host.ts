/**
 * Страница сервиса (план 2026-12-11-browser-service-pages, задача 1.3): страница агента, которой владеет main, —
 * `WebContentsView` в своём никогда не показываемом `BaseWindow`.
 *
 * Страж `web-contents-created` (`guard.ts`) такую страницу не видит: `getType()` у неё `'window'`, а не `'webview'`.
 * Поэтому клетку ставит эта фабрика, и ставит до любого `loadURL`: настройки — той же `sanitizeWebviewAttach`, что у
 * гостя, обработчики — той же `guardPage`.
 *
 * Дальше порядок из пробы 0.1 (Electron 44.4.5): `about:blank` → журнал (включение доменов CDP до первой навигации
 * может зависнуть) → эмуляция фокуса (без неё скрытая страница не рисует кадры и молча теряет первую клавишу) →
 * перехват выбора файла (окно страницы скрыто: системный диалог человеку не показать, `human-files.ts`).
 */
import { BaseWindow, screen, WebContentsView, type WebContents, type WebPreferences } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import { BROWSER_PARTITION } from '../../shared/browser-types.js';
import type { BasicAuth } from './basic-auth.js';
import type { ClientCert } from './client-cert.js';
import { wideGamut } from './frame-color.js';
import { guardPage, sanitizeWebviewAttach } from './guard.js';
import type { Inspector } from './inspector.js';

export interface ServicePage {
  readonly contents: WebContents;
  /** Размер страницы — границы представления; окно страницы не меняется. */
  resize(size: { width: number; height: number }): void;
  /** `webContents.close()`, затем окно; повторный вызов безвреден. */
  destroy(): void;
}

export interface PageHost {
  /** Страница на `about:blank`: клетка стоит, журнал включён, фокус эмулируется. Адрес грузит вызывающий. */
  create(options: { size: { width: number; height: number }; popup(url: string): void; favicon(dataUrl: string): void }): Promise<ServicePage>;
  /** Гость создан этим хозяином и ещё жив. */
  isServicePage(webContentsId: number): boolean;
  /** Окно живого гостя стоит на дисплее широкого охвата; чужой или уничтоженный гость — `false`. */
  wideGamut(webContentsId: number): boolean;
}

export interface PageHostDeps {
  /** Скрытое окно с представлением; в main — `electronShell`, тестам — подставное. */
  shell(
    webPreferences: WebPreferences,
    size: { width: number; height: number },
  ): { contents: WebContents; setBounds(size: { width: number; height: number }): void; wideGamut(): boolean; destroy(): void };
  inspector: Pick<Inspector, 'attach' | 'ready' | 'send' | 'onEvent'>;
  basicAuth?: Pick<BasicAuth, 'attach'>;
  clientCert?: Pick<ClientCert, 'attach'>;
  fetchFavicon(iconUrl: string, pageUrl: string): Promise<string | null>;
  /** Страница открыла выбор файла (`Page.fileChooserOpened`): перехват включён на ней всегда, дальше решает вызывающий. */
  fileChooser?(contents: WebContents, params: unknown): void;
  /** Срок `about:blank` и подключения журнала; по умолчанию `AGENT_LIMITS.openMs`. Тестам — меньше. */
  createMs?: number;
}

export function createPageHost(deps: PageHostDeps): PageHost {
  const createMs = deps.createMs ?? AGENT_LIMITS.openMs;
  /** id живых гостей этого хозяина → окно страницы. */
  const alive = new Map<number, ReturnType<PageHostDeps['shell']>>();

  return {
    isServicePage: (webContentsId) => alive.has(webContentsId),
    wideGamut: (webContentsId) => alive.get(webContentsId)?.wideGamut() ?? false,

    async create(options) {
      // Раздел называет сама фабрика, а не вызывающий: отказ в разрешениях и страж загрузок стоят на сессии этого
      // раздела, а страница в чужой сессии получала бы камеру и микрофон по умолчанию Electron.
      const webPreferences: WebPreferences & { partition: string } = { partition: BROWSER_PARTITION, backgroundThrottling: false };
      if (!sanitizeWebviewAttach(webPreferences, { partition: webPreferences.partition, src: 'about:blank' })) {
        throw new Error('The browser page settings were rejected.');
      }
      const shell = deps.shell(webPreferences, options.size);
      const { contents } = shell;
      // id читается сразу: у уничтоженного гостя спрашивать уже нечего.
      const id = contents.id;
      alive.set(id, shell);

      let destroyed = false;
      /** Отписка от `Page.fileChooserOpened`; до подписки — пустая. */
      let unsubscribeChooser = (): void => {};
      const destroy = (): void => {
        if (destroyed) return;
        destroyed = true;
        alive.delete(id);
        unsubscribeChooser();
        // Сначала гость: `destroy()` окна без `close()` оставляет живую страницу с процессом (проба 0.1).
        if (!contents.isDestroyed()) contents.close();
        shell.destroy();
      };

      /** Страницу могли уничтожить, пока шаг ждал: по сроку или сам гость. Дальше с ней ничего не делаем. */
      const stillAlive = (): void => {
        if (!alive.has(id)) throw new Error('The browser page was closed while it was being created.');
      };

      const load = async (): Promise<void> => {
        await contents.loadURL('about:blank');
        stillAlive();
        deps.inspector.attach(contents);
        await deps.inspector.ready(id);
        stillAlive();
        // Окна-хозяина у страницы нет: пароль и сертификат ждут человека, а не получают отказ.
        deps.basicAuth?.attach(contents, { hostless: true });
        deps.clientCert?.attach(contents, { hostless: true });
        await deps.inspector.send(id, 'Emulation.setFocusEmulationEnabled', { enabled: true });
        stillAlive();
        // Перехват выбора файла включается один раз и больше не снимается: окно операции агента его не трогает
        // (`keepFileChooser`). Подписка раньше команды, чтобы не пропустить первое событие.
        unsubscribeChooser = deps.inspector.onEvent(id, 'Page.fileChooserOpened', (params) => deps.fileChooser?.(contents, params));
        await deps.inspector.send(id, 'Page.setInterceptFileChooserDialog', { enabled: true });
        stillAlive();
      };

      let timer: NodeJS.Timeout | undefined;
      try {
        // Гость умер сам — его невидимое окно уходит вместе с ним: вызывающий, забывший `destroy()`, окон не копит.
        contents.once('destroyed', destroy);
        // До любого loadURL, включая about:blank.
        guardPage(contents, {
          popup: (url) => options.popup(url),
          fetchFavicon: deps.fetchFavicon,
          favicon: (dataUrl) => options.favicon(dataUrl),
        });
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`The browser page was not ready within ${createMs} ms.`)), createMs);
          timer.unref();
        });
        await Promise.race([load(), deadline]);
      } catch (error) {
        destroy();
        throw error;
      } finally {
        clearTimeout(timer);
      }

      return {
        contents,
        resize: (size) => shell.setBounds(size),
        destroy,
      };
    },
  };
}

/** Настоящее окно: `new BaseWindow({ show: false, width, height, useContentSize: true })`, `WebContentsView` с белым фоном. */
export function electronShell(webPreferences: WebPreferences, size: { width: number; height: number }): ReturnType<PageHostDeps['shell']> {
  const window = new BaseWindow({ show: false, width: size.width, height: size.height, useContentSize: true });
  const view = new WebContentsView({ webPreferences });
  view.setBackgroundColor('#ffffff');
  window.contentView.addChildView(view);
  const setBounds = ({ width, height }: { width: number; height: number }): void => view.setBounds({ x: 0, y: 0, width, height });
  setBounds(size);
  return {
    contents: view.webContents,
    setBounds,
    wideGamut: () => !window.isDestroyed() && wideGamut(screen.getDisplayMatching(window.getBounds()).colorSpace),
    destroy: () => {
      if (!window.isDestroyed()) window.destroy();
    },
  };
}

/**
 * Кому слать события гостя. У `<webview>` — окну-хозяину (`hostWebContents`); у страницы сервиса хозяина нет, её
 * события получает текущее главное окно. Уничтоженное окно и гость, которого не знает ни то, ни другое, — `null`.
 */
export function eventTarget(
  guest: WebContents,
  deps: { isServicePage(id: number): boolean; mainWindow(): WebContents | null },
): WebContents | null {
  const target = deps.isServicePage(guest.id) ? deps.mainWindow() : (guest.hostWebContents ?? null);
  return target === null || target.isDestroyed() ? null : target;
}
