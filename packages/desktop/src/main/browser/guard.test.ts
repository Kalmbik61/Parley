import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { App, WebContents, WebPreferences } from 'electron';
import { BROWSER_PARTITION } from '../../shared/browser-types.js';
import {
  guardPage,
  guestInputAllowed,
  guardWebviewAttach,
  installBrowserGuard,
  navigationVerdict,
  promptDownload,
  allowPageSession, isGuestProtected, protectGuestDocuments,
  sanitizeWebviewAttach,
} from './guard.js';

describe('ввод временного профиля', () => {
  it('блокирует буфер, файлы, печать, меню и системные клавиши до пересылки CDP', () => {
    for (const modifiers of [1, 2, 4, 3, 6, 12]) {
      for (const key of ['c', 'v', 'x', 'o', 's', 'p', 'q', 'Tab', 'ArrowLeft']) {
        expect(guestInputAllowed({ key, modifiers }), `${key}/${modifiers}`).toBe(false);
      }
    }
    for (const key of ['Insert', 'F1', 'F12', 'Copy', 'Paste', 'Cut', 'ContextMenu', 'Meta', 'Control', 'Alt']) {
      expect(guestInputAllowed({ key, modifiers: 0 }), key).toBe(false);
    }
    expect(guestInputAllowed({ key: 'v', meta: true })).toBe(false);
    expect(guestInputAllowed({ key: 'o', control: true })).toBe(false);
    expect(guestInputAllowed({ key: 'Delete', modifiers: 8 })).toBe(false);
    expect(guestInputAllowed({ key: 'Delete', shift: true })).toBe(false);
    expect(guestInputAllowed({ key: 'PrintScreen', modifiers: 0 })).toBe(false);
    expect(guestInputAllowed({ key: 'v', modifiers: ['meta'] })).toBe(false);
    expect(guestInputAllowed({ key: 'ArrowLeft', modifiers: ['shift'] })).toBe(true);
    expect(guestInputAllowed({ key: 'я', modifiers: 0 })).toBe(true);
    expect(guestInputAllowed({ key: 'ArrowLeft', modifiers: 8 })).toBe(true);
  });
});

describe('navigationVerdict (тест 2)', () => {
  it('http(s) и about:blank — везде; about:srcdoc, data:, blob: — только подфрейм; прочее — deny', () => {
    expect(navigationVerdict('https://x', 'main')).toBe('allow');
    expect(navigationVerdict('http://127.0.0.1:5173/', 'sub')).toBe('allow');
    expect(navigationVerdict('file:///etc/passwd', 'main')).toBe('deny');
    expect(navigationVerdict('file:///etc/passwd', 'sub')).toBe('deny');
    expect(navigationVerdict('about:blank', 'main')).toBe('allow');
    expect(navigationVerdict('about:blank', 'sub')).toBe('allow');
    expect(navigationVerdict('about:srcdoc', 'sub')).toBe('allow');
    expect(navigationVerdict('about:srcdoc', 'main')).toBe('deny');
    expect(navigationVerdict('data:text/html,<b>x</b>', 'main')).toBe('deny');
    expect(navigationVerdict('data:text/html,<b>x</b>', 'sub')).toBe('allow');
    expect(navigationVerdict('blob:https://x/1', 'sub')).toBe('allow');
    expect(navigationVerdict('blob:https://x/1', 'main')).toBe('deny');
    expect(navigationVerdict('javascript:x', 'main')).toBe('deny');
    expect(navigationVerdict('javascript:x', 'sub')).toBe('deny');
    expect(navigationVerdict('chrome://gpu', 'main')).toBe('deny');
    expect(navigationVerdict('chrome://gpu', 'sub')).toBe('deny');
    expect(navigationVerdict('not a url', 'sub')).toBe('deny');
  });

  it('просмотрщик PDF Chromium (chrome-extension://mhjf…/) — только подфрейм; главный фрейм и любое другое расширение — deny', () => {
    const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html';
    expect(navigationVerdict(viewer, 'sub')).toBe('allow');
    expect(navigationVerdict(viewer, 'main')).toBe('deny');
    // Не только index.html: просмотрщик подгружает свои ресурсы с того же origin.
    expect(navigationVerdict('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_embedder.css', 'sub')).toBe('allow');
    // Любое другое расширение, в том числе с похожим id, — отказ везде.
    expect(navigationVerdict('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjb/index.html', 'sub')).toBe('deny');
    expect(navigationVerdict('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjb/index.html', 'main')).toBe('deny');
    expect(navigationVerdict('chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html', 'sub')).toBe('deny');
    // Чужой origin, прячущийся за тем же id: userinfo и поддомен — не наш origin.
    expect(navigationVerdict('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai@evil/index.html', 'sub')).toBe('deny');
    expect(navigationVerdict('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai.evil/index.html', 'sub')).toBe('deny');
    expect(navigationVerdict('chrome-extension://evil@mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', 'sub')).toBe('deny');
  });
});

describe('sanitizeWebviewAttach (тест 3)', () => {
  const evil = (): WebPreferences & { preloadURL?: string } => ({
    preload: '/tmp/evil.js',
    preloadURL: 'file:///tmp/evil.js',
    nodeIntegration: true,
    nodeIntegrationInSubFrames: true,
    nodeIntegrationInWorker: true,
    contextIsolation: false,
    sandbox: false,
    webSecurity: false,
    allowRunningInsecureContent: true,
    webviewTag: true,
    disableDialogs: false,
    enableBlinkFeatures: 'Serial',
    experimentalFeatures: true,
  });

  it('вычищает preload и preloadURL, ставит флаги, снимает enableBlinkFeatures и experimentalFeatures', () => {
    const prefs = evil();
    expect(sanitizeWebviewAttach(prefs, { partition: BROWSER_PARTITION, src: 'http://127.0.0.1:5173/' })).toBe(true);
    expect(prefs).toEqual({
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      disableDialogs: true,
    });
  });

  it('чужой partition, без partition, src file:, пустой и не-http — false', () => {
    expect(sanitizeWebviewAttach(evil(), { partition: 'persist:other', src: 'https://x' })).toBe(false);
    expect(sanitizeWebviewAttach(evil(), { src: 'https://x' })).toBe(false);
    expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION, src: 'file:///x' })).toBe(false);
    expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION, src: '' })).toBe(false);
    expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION })).toBe(false);
    expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION, src: 'javascript:alert(1)' })).toBe(false);
  });

  it('спайк 0.1, вариант D: src about:blank прикрепляется; about:blank с хвостом, about:srcdoc, data:, blob: и чужой раздел — нет', () => {
    expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION, src: 'about:blank' })).toBe(true);
    for (const src of ['about:blank#x', 'about:blank?x', 'about:srcdoc', 'data:text/html,x', 'blob:https://x/1']) {
      expect(sanitizeWebviewAttach(evil(), { partition: BROWSER_PARTITION, src }), src).toBe(false);
    }
    expect(sanitizeWebviewAttach(evil(), { partition: 'persist:other', src: 'about:blank' })).toBe(false);
  });
});

/** Событие Electron: `preventDefault` и признак для проверки. */
function fakeEvent<T extends object>(extra: T = {} as T): T & { preventDefault: () => void; defaultPrevented: boolean } {
  const event = {
    ...extra,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

/** Подставной webContents: EventEmitter плюс то, что трогает страж. */
function fakeContents(id: number, type: 'window' | 'webview' | 'remote') {
  const emitter = new EventEmitter();
  let openHandler: ((details: { url: string }) => { action: string }) | null = null;
  const historyUrls = ['about:blank'];
  const contents = Object.assign(emitter, {
    id,
    getType: () => type,
    setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: string }) => {
      openHandler = handler;
    }),
    setZoomMode: vi.fn(),
    stop: vi.fn(),
    // 9.2a: адрес страницы для fetchFavicon и окно-хозяин для browser:favicon.
    getURL: vi.fn(() => 'http://127.0.0.1:5173/page'),
    isDestroyed: vi.fn(() => false),
    hostWebContents: { send: vi.fn() },
    historyUrls,
    navigationHistory: {
      length: vi.fn(() => historyUrls.length),
      getEntryAtIndex: vi.fn((index: number) => ({ url: historyUrls[index] ?? '', title: '' })),
      removeEntryAtIndex: vi.fn((index: number) => historyUrls.splice(index, 1).length === 1),
    },
    openHandler: (url: string) => {
      if (openHandler === null) throw new Error('setWindowOpenHandler не позвали');
      return openHandler({ url });
    },
  });
  return contents;
}

function setupGuard(
  isMainWindow: (c: WebContents) => boolean = () => false,
  agentFocus?: (id: number) => boolean,
  clientCert?: Parameters<typeof installBrowserGuard>[0]['clientCert'],
) {
  const app = new EventEmitter();
  let requestHandler: ((wc: unknown, permission: string, cb: (granted: boolean) => void) => void) | null = null;
  let checkHandler: ((...args: unknown[]) => boolean) | null = null;
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn((handler: typeof requestHandler) => {
      requestHandler = handler;
    }),
    setPermissionCheckHandler: vi.fn((handler: typeof checkHandler) => {
      checkHandler = handler;
    }),
  });
  const openTab = vi.fn();
  const download = vi.fn();
  const unforward = vi.fn();
  const forwardShortcuts = vi.fn((): (() => void) => unforward);
  const isMain = vi.fn(isMainWindow);
  const fetchFavicon = vi.fn<(iconUrl: string, pageUrl: string) => Promise<string | null>>(async () => null);
  const inspect = vi.fn<(contents: WebContents) => void>();
  const install = (): void =>
    installBrowserGuard({
      app: app as unknown as Pick<App, 'on'>,
      isMainWindow: isMain,
      session: session as unknown as Parameters<typeof installBrowserGuard>[0]['session'],
      openTab,
      forwardShortcuts,
      download,
      fetchFavicon,
      inspect,
      ...(agentFocus === undefined ? {} : { agentFocus }),
      ...(clientCert === undefined ? {} : { clientCert }),
    });
  install();
  const created = (contents: ReturnType<typeof fakeContents>): void => {
    app.emit('web-contents-created', fakeEvent(), contents);
  };
  return {
    app,
    session,
    download,
    install,
    openTab,
    forwardShortcuts,
    unforward,
    isMain,
    fetchFavicon,
    inspect,
    created,
    requestHandler: () => requestHandler,
    checkHandler: () => checkHandler,
  };
}

describe('installBrowserGuard (тест 4)', () => {
  it('window.open гостя: https — deny и openTab с id гостя; file: и about:blank — deny без openTab', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    expect(guest.openHandler('https://x')).toEqual({ action: 'deny' });
    expect(guard.openTab).toHaveBeenCalledWith({ url: 'https://x', openerWebContentsId: 42 });

    guard.openTab.mockClear();
    expect(guest.openHandler('file:///etc/hosts')).toEqual({ action: 'deny' });
    expect(guest.openHandler('about:blank')).toEqual({ action: 'deny' });
    expect(guest.openHandler('javascript:alert(1)')).toEqual({ action: 'deny' });
    expect(guard.openTab).not.toHaveBeenCalled();
  });

  it('разрешения раздела: запрос — callback(false), проверка — false', () => {
    const guard = setupGuard();
    const callback = vi.fn();
    guard.requestHandler()?.({}, 'media', callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(guard.checkHandler()?.({}, 'clipboard-read', 'https://x', {})).toBe(false);
  });

  it('will-attach-webview гостя и DevTools — preventDefault', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    const devtools = fakeContents(43, 'remote');
    guard.created(guest);
    guard.created(devtools);

    const fromGuest = fakeEvent();
    guest.emit('will-attach-webview', fromGuest, {}, { partition: BROWSER_PARTITION, src: 'https://x' });
    expect(fromGuest.defaultPrevented).toBe(true);

    const fromDevtools = fakeEvent();
    devtools.emit('will-attach-webview', fromDevtools, {}, { partition: BROWSER_PARTITION, src: 'https://x' });
    expect(fromDevtools.defaultPrevented).toBe(true);
  });

  it('навигация: will-frame-navigate подфрейма на file: и data: главного — preventDefault; https — нет', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    const subFile = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: false });
    guest.emit('will-frame-navigate', subFile);
    expect(subFile.defaultPrevented).toBe(true);

    const subData = fakeEvent({ url: 'data:text/html,x', isMainFrame: false });
    guest.emit('will-frame-navigate', subData);
    expect(subData.defaultPrevented).toBe(false);

    const mainData = fakeEvent({ url: 'data:text/html,x', isMainFrame: true });
    guest.emit('will-navigate', mainData);
    expect(mainData.defaultPrevented).toBe(true);

    const redirect = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true });
    guest.emit('will-redirect', redirect);
    expect(redirect.defaultPrevented).toBe(true);

    const ok = fakeEvent({ url: 'https://x/next', isMainFrame: true });
    guest.emit('will-navigate', ok);
    expect(ok.defaultPrevented).toBe(false);
  });

  /** `stop()` отложен через setImmediate: прямо внутри did-start-navigation он роняет Electron 44. */
  const deferred = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('did-start-navigation программной навигации на file: — stop() после обработчика, не внутри него; на https — нет', async () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit('did-start-navigation', fakeEvent({ url: 'https://x', isMainFrame: true }));
    await deferred();
    expect(guest.stop).not.toHaveBeenCalled();
    guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true }));
    expect(guest.stop).not.toHaveBeenCalled();
    await deferred();
    expect(guest.stop).toHaveBeenCalledTimes(1);
  });

  it('did-start-navigation подфрейма — без stop(): file: и data: (отказ file: — за will-frame-navigate)', async () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit('did-start-navigation', fakeEvent({ url: 'data:text/html,x', isMainFrame: false }));
    guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: false }));
    await deferred();
    expect(guest.stop).not.toHaveBeenCalled();
  });

  it('did-start-navigation подкадра просмотрщика PDF и чужого расширения — без stop(); главный фрейм на адресе просмотрщика — отложенный stop()', async () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit(
      'did-start-navigation',
      fakeEvent({ url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', isMainFrame: false }),
    );
    guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: false }));
    guest.emit(
      'did-start-navigation',
      fakeEvent({ url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html', isMainFrame: false }),
    );
    await deferred();
    expect(guest.stop).not.toHaveBeenCalled();
    // Главный фрейм на том же адресе — отказ, как у любого не-http(s).
    guest.emit(
      'did-start-navigation',
      fakeEvent({ url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', isMainFrame: true, initiator: null }),
    );
    expect(guest.stop).not.toHaveBeenCalled();
    await deferred();
    expect(guest.stop).toHaveBeenCalledTimes(1);
  });

  it('did-start-navigation с инициатором (переход самой страницы) — без stop(): его отменяют will-*', async () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true, initiator: {} }));
    await deferred();
    expect(guest.stop).not.toHaveBeenCalled();
  });

  it('гость уничтожен до отложенного stop() — stop() не зовётся', async () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true }));
    guest.isDestroyed.mockReturnValue(true);
    await deferred();
    expect(guest.stop).not.toHaveBeenCalled();
  });

  it('will-frame-navigate подкадра просмотрщика PDF — без preventDefault; главного фрейма и чужого расширения — с ним', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html';
    const sub = fakeEvent({ url: viewer, isMainFrame: false });
    guest.emit('will-frame-navigate', sub);
    expect(sub.defaultPrevented).toBe(false);

    const main = fakeEvent({ url: viewer, isMainFrame: true });
    guest.emit('will-navigate', main);
    expect(main.defaultPrevented).toBe(true);

    const other = fakeEvent({ url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html', isMainFrame: false });
    guest.emit('will-frame-navigate', other);
    expect(other.defaultPrevented).toBe(true);
  });

  it('гость: setZoomMode(isolated), will-prevent-unload — preventDefault, forwardShortcuts с ним', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    expect(guest.setZoomMode).toHaveBeenCalledWith('isolated');
    const unload = fakeEvent();
    guest.emit('will-prevent-unload', unload);
    expect(unload.defaultPrevented).toBe(true);
    expect(guard.forwardShortcuts).toHaveBeenCalledWith(guest);
  });

  it('отписка forwardShortcuts — на destroyed гостя', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);
    expect(guard.unforward).not.toHaveBeenCalled();
    guest.emit('destroyed');
    expect(guard.unforward).toHaveBeenCalledTimes(1);
  });

  it('повторная установка на ту же сессию обработчиков app не добавляет (ревью 9.1)', () => {
    const guard = setupGuard();
    guard.install();
    guard.install();
    expect(guard.app.listenerCount('web-contents-created')).toBe(1);
    expect(guard.app.listenerCount('select-client-certificate')).toBe(1);

    const guest = fakeContents(42, 'webview');
    guard.created(guest);
    expect(guard.forwardShortcuts).toHaveBeenCalledTimes(1);
  });

  it('не-гость (окно, DevTools) обработчиков гостя не получает', () => {
    const guard = setupGuard();
    const devtools = fakeContents(43, 'remote');
    guard.created(devtools);
    expect(devtools.setWindowOpenHandler).not.toHaveBeenCalled();
    expect(devtools.setZoomMode).not.toHaveBeenCalled();
    expect(guard.forwardShortcuts).not.toHaveBeenCalled();
  });

  it('select-client-certificate с модулем сертификата — preventDefault и событие уходит модулю как есть', () => {
    const clientCert = { select: vi.fn(), attach: vi.fn() };
    const guard = setupGuard(undefined, undefined, clientCert);
    const event = fakeEvent();
    const callback = vi.fn();
    const contents = fakeContents(42, 'webview');
    const list = [{ subjectName: 'me' }];
    guard.app.emit('select-client-certificate', event, contents, '127.0.0.1:18444', list, callback);
    expect(event.defaultPrevented).toBe(true);
    expect(clientCert.select).toHaveBeenCalledTimes(1);
    expect(clientCert.select).toHaveBeenCalledWith(contents, '127.0.0.1:18444', list, callback);
    // Решение за модулем: страж сам callback не зовёт.
    expect(callback).not.toHaveBeenCalled();
  });

  it('select-client-certificate уже обработанного временного профиля повторно не отвечает', () => {
    const clientCert = { select: vi.fn(), attach: vi.fn() };
    const guard = setupGuard(undefined, undefined, clientCert);
    const event = fakeEvent(); event.preventDefault();
    const callback = vi.fn();
    guard.app.emit('select-client-certificate', event, null, 'https://site.example/', [], callback);
    expect(callback).not.toHaveBeenCalled();
    expect(clientCert.select).not.toHaveBeenCalled();
  });

  it('select-client-certificate без модуля сертификата — preventDefault и callback() без сертификата', () => {
    const guard = setupGuard();
    const event = fakeEvent();
    const callback = vi.fn();
    guard.app.emit('select-client-certificate', event, null, 'https://mtls.example', [{ subjectName: 'me' }], callback);
    expect(event.defaultPrevented).toBe(true);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]).toEqual([]);
  });

  it('гость получает clientCert.attach, не-гость — нет; сбой attach клетку гостя не снимает', () => {
    const clientCert = { select: vi.fn(), attach: vi.fn() };
    const guard = setupGuard(undefined, undefined, clientCert);
    guard.created(fakeContents(43, 'remote'));
    expect(clientCert.attach).not.toHaveBeenCalled();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);
    expect(clientCert.attach).toHaveBeenCalledTimes(1);
    expect(clientCert.attach).toHaveBeenCalledWith(guest);

    const broken = { select: vi.fn(), attach: vi.fn(() => { throw new Error('attach'); }) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const guard2 = setupGuard(undefined, undefined, broken);
    const guest2 = fakeContents(44, 'webview');
    guard2.created(guest2);
    warn.mockRestore();
    expect(guest2.openHandler('https://x')).toEqual({ action: 'deny' });
  });
});

describe('загрузки раздела (ревью 9.1, спека 12.2)', () => {
  it('will-download сессии раздела — download(item); повторная установка второго не добавляет', () => {
    const guard = setupGuard();
    guard.install();
    const item = { getFilename: () => 'evil.txt' };
    // Третий аргумент — webContents гостя, начавшего загрузку: по нему main снимает Design Mode (fix-9b).
    const source = { id: 7 };
    guard.session.emit('will-download', fakeEvent(), item, source);
    expect(guard.download).toHaveBeenCalledTimes(1);
    expect(guard.download).toHaveBeenCalledWith(item, source);
  });

  it('promptDownload: стандартный диалог с папкой загрузок и именем — путь сам не ставит', () => {
    const item = { getFilename: () => 'evil.txt', setSaveDialogOptions: vi.fn(), setSavePath: vi.fn() };
    promptDownload(item, '/Users/me/Downloads');
    expect(item.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: '/Users/me/Downloads/evil.txt' });
    expect(item.setSavePath).not.toHaveBeenCalled();
  });

  it('promptDownload: имя из сети с путём — в папке загрузок только базовое имя', () => {
    const item = { getFilename: () => '../../etc/evil.txt', setSaveDialogOptions: vi.fn() };
    promptDownload(item, '/Users/me/Downloads');
    expect(item.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: '/Users/me/Downloads/evil.txt' });
  });
});

describe('главное окно решается в момент will-attach-webview (тест 5)', () => {
  it('web-contents-created — пока mainWindow не присвоен; затем webview окна прикрепляется', () => {
    let mainWindow: { webContents: unknown } | null = null;
    const guard = setupGuard((c) => c === mainWindow?.webContents);
    const windowContents = fakeContents(1, 'window');

    // Внутри new BrowserWindow(...): mainWindow ещё null.
    guard.created(windowContents);
    expect(guard.isMain.mock.results.every((r) => r.value === false)).toBe(true);
    // createMainWindow вешает свой страж до loadFile.
    guardWebviewAttach(windowContents as unknown as Pick<WebContents, 'on'>);
    mainWindow = { webContents: windowContents };

    const prefs: WebPreferences = { preload: '/tmp/evil.js' };
    const event = fakeEvent();
    windowContents.emit('will-attach-webview', event, prefs, { partition: BROWSER_PARTITION, src: 'http://127.0.0.1:5173' });
    expect(event.defaultPrevented).toBe(false);
    expect(prefs.preload).toBeUndefined();
    expect(prefs.webviewTag).toBe(false);
  });

  it('guardWebviewAttach: file: и чужой раздел — preventDefault', () => {
    const windowContents = fakeContents(1, 'window');
    guardWebviewAttach(windowContents as unknown as Pick<WebContents, 'on'>);

    const file = fakeEvent();
    windowContents.emit('will-attach-webview', file, {}, { partition: BROWSER_PARTITION, src: 'file:///etc/hosts' });
    expect(file.defaultPrevented).toBe(true);

    const other = fakeEvent();
    windowContents.emit('will-attach-webview', other, {}, { src: 'https://x' });
    expect(other.defaultPrevented).toBe(true);
  });
});

describe('favicon гостя (тест 10 куска 9.2a)', () => {
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('page-favicon-updated → fetchFavicon(первый адрес, адрес страницы) → browser:favicon окну-хозяину', async () => {
    const guard = setupGuard();
    guard.fetchFavicon.mockResolvedValue('data:image/png;base64,AA==');
    const guest = fakeContents(42, 'webview');
    guard.created(guest);

    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/favicon.ico', 'http://127.0.0.1:5173/other.png']);
    expect(guard.fetchFavicon).toHaveBeenCalledTimes(1);
    expect(guard.fetchFavicon).toHaveBeenCalledWith('http://127.0.0.1:5173/favicon.ico', 'http://127.0.0.1:5173/page');
    await flush();
    expect(guest.hostWebContents.send).toHaveBeenCalledWith('browser:favicon', {
      webContentsId: 42,
      dataUrl: 'data:image/png;base64,AA==',
    });
  });

  it('ответ null, пустой список и гость, умерший до ответа, — события нет', async () => {
    const guard = setupGuard();
    const guest = fakeContents(43, 'webview');
    guard.created(guest);

    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/favicon.ico']);
    guest.emit('page-favicon-updated', fakeEvent(), []);
    expect(guard.fetchFavicon).toHaveBeenCalledTimes(1);
    await flush();
    expect(guest.hostWebContents.send).not.toHaveBeenCalled();

    guard.fetchFavicon.mockResolvedValue('data:image/png;base64,AA==');
    guest.isDestroyed.mockReturnValue(true);
    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/favicon.ico']);
    await flush();
    expect(guest.hostWebContents.send).not.toHaveBeenCalled();
  });

  it('значок прежней страницы, пришедший после навигации, новой странице не уходит (перенос 9.2a)', async () => {
    const guard = setupGuard();
    let answerOld: (dataUrl: string | null) => void = () => {};
    guard.fetchFavicon.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    const guest = fakeContents(44, 'webview');
    guard.created(guest);

    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/old.ico']);
    guest.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/next');
    answerOld('data:image/png;base64,OLD=');
    await flush();
    expect(guest.hostWebContents.send).not.toHaveBeenCalled();

    guard.fetchFavicon.mockResolvedValueOnce('data:image/png;base64,NEW=');
    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/new.ico']);
    await flush();
    expect(guest.hostWebContents.send).toHaveBeenCalledTimes(1);
    expect(guest.hostWebContents.send).toHaveBeenCalledWith('browser:favicon', { webContentsId: 44, dataUrl: 'data:image/png;base64,NEW=' });
  });

  it('два запроса одной страницы: поздний ответ первого после второго отбрасывается', async () => {
    const guard = setupGuard();
    let answerFirst: (dataUrl: string | null) => void = () => {};
    guard.fetchFavicon.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    guard.fetchFavicon.mockResolvedValueOnce('data:image/png;base64,SECOND=');
    const guest = fakeContents(45, 'webview');
    guard.created(guest);

    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/a.ico']);
    guest.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/b.ico']);
    await flush();
    answerFirst('data:image/png;base64,FIRST=');
    await flush();
    expect(guest.hostWebContents.send.mock.calls).toEqual([
      ['browser:favicon', { webContentsId: 45, dataUrl: 'data:image/png;base64,SECOND=' }],
    ]);
  });
});

describe('фокус гостя (тест 10 куска 9.2b)', () => {
  it('focus гостя → browser:focus { webContentsId } окну-хозяину', () => {
    const guard = setupGuard();
    const guest = fakeContents(46, 'webview');
    guard.created(guest);
    guest.emit('focus');
    expect(guest.hostWebContents.send).toHaveBeenCalledWith('browser:focus', { webContentsId: 46 });
  });

  it('пока agentFocus(id) — focus гостя не шлёт окну browser:focus; потом — шлёт (рецензия M1)', () => {
    let agent = true;
    const guard = setupGuard(() => false, () => agent);
    const guest = fakeContents(46, 'webview');
    guard.created(guest);
    guest.emit('focus');
    expect(guest.hostWebContents.send).not.toHaveBeenCalledWith('browser:focus', expect.anything());
    agent = false;
    guest.emit('focus');
    expect(guest.hostWebContents.send).toHaveBeenCalledWith('browser:focus', { webContentsId: 46 });
  });

  it('не-гость (окно) browser:focus не шлёт', () => {
    const guard = setupGuard();
    const window = fakeContents(47, 'window');
    guard.created(window);
    window.emit('focus');
    expect(window.hostWebContents.send).not.toHaveBeenCalled();
  });
});

describe('журнал гостя (спека 2026-10-07, 3.3)', () => {
  it('гость — inspect(contents) один раз и раньше прочих обработчиков; окно и DevTools — нет', () => {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guard.created(guest);
    expect(guard.inspect).toHaveBeenCalledTimes(1);
    expect(guard.inspect).toHaveBeenCalledWith(guest);
    // До первой загрузки (спайк 0.1): раньше setWindowOpenHandler и навигации.
    expect(guard.inspect.mock.invocationCallOrder[0]).toBeLessThan(guest.setWindowOpenHandler.mock.invocationCallOrder[0] ?? 0);
    guard.created(fakeContents(43, 'remote'));
    guard.created(fakeContents(1, 'window'));
    expect(guard.inspect).toHaveBeenCalledTimes(1);
  });

  it('inspect бросил — клетка гостя всё равно ставится (окна и навигация закрыты), сбой пишется в журнал main', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const guard = setupGuard();
      const failure = new Error('attach failed');
      guard.inspect.mockImplementation(() => {
        throw failure;
      });
      const guest = fakeContents(42, 'webview');
      expect(() => guard.created(guest)).not.toThrow();

      expect(guest.openHandler('https://x')).toEqual({ action: 'deny' });
      const navigation = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true });
      guest.emit('will-navigate', navigation);
      expect(navigation.defaultPrevented).toBe(true);
      const frame = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: false });
      guest.emit('will-frame-navigate', frame);
      expect(frame.defaultPrevented).toBe(true);
      expect(guest.setZoomMode).toHaveBeenCalledWith('isolated');

      expect(warn).toHaveBeenCalledWith('[parley] inspector attach failed', failure);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('пустая запись истории гостя (спайк 0.1, вариант D; Фокус ревью 6)', () => {
  function guestWith(urls: string[]) {
    const guard = setupGuard();
    const guest = fakeContents(42, 'webview');
    guest.historyUrls.splice(0, guest.historyUrls.length, ...urls);
    guard.created(guest);
    return guest;
  }

  it('первая страница после about:blank: пустая запись убрана, и только один раз', () => {
    const guest = guestWith(['about:blank', 'http://127.0.0.1:5173/']);
    guest.emit('did-navigate', fakeEvent(), 'about:blank');
    expect(guest.navigationHistory.removeEntryAtIndex).not.toHaveBeenCalled();
    guest.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/');
    expect(guest.navigationHistory.removeEntryAtIndex).toHaveBeenCalledWith(0);
    expect(guest.historyUrls).toEqual(['http://127.0.0.1:5173/']);
    guest.historyUrls.unshift('about:blank');
    guest.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/next');
    expect(guest.navigationHistory.removeEntryAtIndex).toHaveBeenCalledTimes(1);
  });

  it('страница не загрузилась (did-fail-load главного фрейма) — запись тоже убрана; подфрейм — нет', () => {
    const guest = guestWith(['about:blank', 'http://127.0.0.1:5173/']);
    guest.emit('did-fail-load', fakeEvent(), -102, 'ERR_CONNECTION_REFUSED', 'http://ads.test/', false);
    expect(guest.navigationHistory.removeEntryAtIndex).not.toHaveBeenCalled();
    guest.emit('did-fail-load', fakeEvent(), -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173/', true);
    expect(guest.navigationHistory.removeEntryAtIndex).toHaveBeenCalledWith(0);
  });

  it('записи страницы ещё нет — ждёт её; первая запись не пустая (восстановленная история) — историю не трогает', () => {
    const early = guestWith(['about:blank']);
    early.emit('did-fail-load', fakeEvent(), -3, 'ERR_ABORTED', 'http://127.0.0.1:5173/', true);
    expect(early.navigationHistory.removeEntryAtIndex).not.toHaveBeenCalled();
    early.historyUrls.push('http://127.0.0.1:5173/');
    early.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/');
    expect(early.navigationHistory.removeEntryAtIndex).toHaveBeenCalledWith(0);

    const restored = guestWith(['http://127.0.0.1:5173/a', 'http://127.0.0.1:5173/b']);
    restored.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/b');
    expect(restored.navigationHistory.removeEntryAtIndex).not.toHaveBeenCalled();
  });
});

describe('guardPage — общая часть клетки гостя и страницы сервиса', () => {
  function guarded() {
    const popup = vi.fn();
    const favicon = vi.fn();
    const fetchFavicon = vi.fn<(iconUrl: string, pageUrl: string) => Promise<string | null>>(async () => 'data:image/png;base64,AA==');
    const page = fakeContents(48, 'window');
    guardPage(page as unknown as WebContents, { popup, fetchFavicon, favicon });
    return { page, popup, favicon, fetchFavicon };
  }

  it('окна — всегда deny; popup получает только адрес http(s)', () => {
    const { page, popup } = guarded();
    for (const url of ['about:blank', 'file:///etc/hosts', 'javascript:alert(1)']) {
      expect(page.openHandler(url), url).toEqual({ action: 'deny' });
    }
    expect(popup).not.toHaveBeenCalled();
    expect(page.openHandler('https://x')).toEqual({ action: 'deny' });
    expect(popup.mock.calls).toEqual([['https://x']]);
  });

  it('навигация, масштаб и уход со страницы — как у гостя', async () => {
    const { page } = guarded();
    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const event = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true });
      page.emit(name, event);
      expect(event.defaultPrevented, name).toBe(true);
    }
    page.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true }));
    expect(page.stop).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.stop).toHaveBeenCalledTimes(1);
    expect(page.setZoomMode).toHaveBeenCalledWith('isolated');
    const unload = fakeEvent();
    page.emit('will-prevent-unload', unload);
    expect(unload.defaultPrevented).toBe(true);
  });

  it('пустая запись истории убирается после первой страницы', () => {
    const { page } = guarded();
    page.historyUrls.push('http://127.0.0.1:5173/');
    page.emit('did-navigate', fakeEvent(), 'http://127.0.0.1:5173/');
    expect(page.historyUrls).toEqual(['http://127.0.0.1:5173/']);
  });

  it('значок уходит в favicon; окну-хозяину и на focus ничего не шлётся', async () => {
    const { page, favicon, fetchFavicon } = guarded();
    page.emit('page-favicon-updated', fakeEvent(), ['http://127.0.0.1:5173/favicon.ico']);
    await vi.waitFor(() => expect(favicon).toHaveBeenCalledWith('data:image/png;base64,AA=='));
    expect(fetchFavicon).toHaveBeenCalledWith('http://127.0.0.1:5173/favicon.ico', 'http://127.0.0.1:5173/page');
    page.emit('focus');
    expect(page.hostWebContents.send).not.toHaveBeenCalled();
  });
});


describe('обязательные барьеры гостевых документов', () => {
  function target() {
    const debuggerApi = Object.assign(new EventEmitter(), {
      sendCommand: vi.fn<(method: string, params: Record<string, unknown>, sessionId?: string) => Promise<object>>(async () => ({})),
    });
    const contents = Object.assign(new EventEmitter(), { debugger: debuggerApi, isDestroyed: () => false });
    let active = true;
    const deactivate = () => { active = false; };
    const destroy = vi.fn(() => { deactivate(); contents.emit('destroyed'); });
    return { contents, debuggerApi, destroy, deactivate, install: () => protectGuestDocuments(contents as unknown as WebContents, destroy, 50, () => active) };
  }

  it('очистка не обращается к getter debugger уже уничтоженного WebContents', async () => {
    const t = target(); await t.install();
    Object.defineProperty(t.contents, 'debugger', { get() { throw new Error('Object has been destroyed'); } });
    expect(() => t.destroy()).not.toThrow();
    expect(t.debuggerApi.listenerCount('message')).toBe(0);
  });

  it('неизменяемый legacy-барьер блокирует команды до native и сохраняет остальные команды', async () => {
    const t = target(); await t.install();
    const source = t.debuggerApi.sendCommand.mock.calls[0]![1].source as string;
    const native = vi.fn(() => true);
    class Document { execCommand = native; }
    Object.defineProperty(Document.prototype, 'execCommand', { value: native, configurable: true, writable: true });
    runInNewContext(source, { Document });
    const doc = Object.create(Document.prototype) as { execCommand(command: unknown): boolean };
    for (const command of ['copy', 'CuT', 'PASTE']) expect(doc.execCommand(command)).toBe(false);
    expect(native).not.toHaveBeenCalled();
    expect(() => Object.defineProperty(Document.prototype, 'execCommand', { value: native })).toThrow();
    let calls = 0;
    expect(doc.execCommand({ toString: () => ++calls === 1 ? 'selectAll' : 'copy' })).toBe(true);
    expect(calls).toBe(1);
    expect(native).toHaveBeenCalledWith('selectAll');
    t.destroy();
  });

  it('protectGuestDocuments помечает гостя сразу — по этому инспектор не шлёт свою Target.setAutoAttach', async () => {
    const t = target();
    expect(isGuestProtected(t.contents as unknown as WebContents)).toBe(false);
    const installed = t.install();
    expect(isGuestProtected(t.contents as unknown as WebContents)).toBe(true);
    await installed;
    t.destroy();
  });

  it('вторая сессия самой страницы — не фрейм: не настраивается и не закрывает страницу отсоединением', async () => {
    const t = target(); await t.install();
    allowPageSession(t.contents as unknown as WebContents, 'self');
    const sent = t.debuggerApi.sendCommand.mock.calls.length;
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'cast', targetInfo: { type: 'page', targetId: 'self' } });
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'cast' });
    expect(t.debuggerApi.sendCommand).toHaveBeenCalledTimes(sent);
    expect(t.destroy).not.toHaveBeenCalled();
    t.destroy();
  });

  it('OOPIF остаётся остановленным до clipboard, рекурсивного autoattach и перехвата файлов', async () => {
    const t = target(); await t.install();
    expect(t.debuggerApi.sendCommand.mock.calls[1]![1]).toMatchObject({ autoAttach:true, waitForDebuggerOnStart:true, flatten:true });
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child' });
    await vi.waitFor(() => expect(t.debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'child'));
    expect(t.debuggerApi.sendCommand.mock.calls.filter(call => call[2] === 'child').map(call => call[0])).toEqual([
      'Page.addScriptToEvaluateOnNewDocument', 'Target.setAutoAttach', 'Page.enable', 'Page.setInterceptFileChooserDialog', 'Runtime.runIfWaitingForDebugger',
    ]);
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
    expect(t.debuggerApi.listenerCount('message')).toBe(0);
  });

  it('ошибка обязательного барьера OOPIF закрывает страницу без возобновления фрейма', async () => {
    const t = target(); await t.install();
    t.debuggerApi.sendCommand.mockRejectedValueOnce(new Error('synthetic child failure'));
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child' });
    await vi.waitFor(() => expect(t.destroy).toHaveBeenCalledTimes(1));
    expect(t.debuggerApi.sendCommand).not.toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'child');
  });

  it.each([undefined, ''])('swap → remove родителя %j завершает только совпавший iframe', async (parent) => {
    const t = target(); await t.install();
    for (const sessionId of ['child', 'sibling']) {
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: sessionId } }, parent);
    }
    await vi.waitFor(() => expect(t.debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'sibling'));
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'swap' }, parent);
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' }, parent === '' ? undefined : '');
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, parent);
    expect(t.destroy).not.toHaveBeenCalled();
    expect(t.debuggerApi.listenerCount('message')).toBe(1);
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'sibling' }, parent);
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { frameId: 'child', reason: 'swap' },
    { frameId: 'other', reason: 'remove' },
    { frameId: '', reason: 'remove' },
    { reason: 'remove' },
    { frameId: 'child' },
    { frameId: 'child', reason: 'unknown' },
  ])('неподтверждённое удаление %j не разрешает detach', async (params) => {
    const t = target(); await t.install();
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', params);
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it.each(['child', 'sibling', 'unknown'])('remove из чужого сеанса %s не разрешает detach', async (parent) => {
    const t = target(); await t.install();
    for (const sessionId of ['child', 'sibling']) {
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: sessionId } });
    }
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' }, parent);
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, { type: 'page', targetId: 'child' }, { type: 'iframe', targetId: '' }])('remove не оправдывает detach без iframe id: %j', async (targetInfo) => {
    const t = target(); await t.install();
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo });
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' });
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it('не сохраняет нераспознанный remove для будущего подключения', async () => {
    const t = target(); await t.install();
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' });
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it('подтверждённый remove не оправдывает detach нового подключения с тем же frameId', async () => {
    const t = target(); await t.install();
    const targetInfo = { type: 'iframe', targetId: 'frame' };
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'old', targetInfo });
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'frame', reason: 'remove' });
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'old' });
    expect(t.destroy).not.toHaveBeenCalled();
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'new', targetInfo });
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'new' });
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it.each(['sibling', 'unknown'])('detach живого подключения из чужого контекста %s закрывает страницу', async (parent) => {
    const t = target(); await t.install();
    for (const sessionId of ['child', 'sibling']) {
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: sessionId } });
    }
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, parent);
    expect(t.destroy).toHaveBeenCalledTimes(1);
  });

  it.each(['child', undefined])('вложенный iframe принимает remove только от своего родителя: %j', async (parent) => {
    const t = target(); await t.install();
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'nested', targetInfo: { type: 'iframe', targetId: 'nested' } }, 'child');
    await vi.waitFor(() => expect(t.debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'nested'));
    t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'nested', reason: 'remove' }, parent);
    t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'nested' }, 'child');
    if (parent === undefined) expect(t.destroy).toHaveBeenCalledTimes(1);
    else {
      expect(t.destroy).not.toHaveBeenCalled();
      t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
      expect(t.destroy).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['resolve', 'reject', 'timeout'])('удаление прерывает барьер и его вложенный барьер до позднего %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      const t = target(); await t.install();
      const pending: { resolve(value: object): void; reject(error: Error): void }[] = [];
      t.debuggerApi.sendCommand.mockImplementation(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'nested', targetInfo: { type: 'iframe', targetId: 'nested' } }, 'child');
      t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' }, '');
      t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'nested' }, 'child');
      t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '');
      if (outcome === 'resolve') pending.forEach(command => command.resolve({}));
      if (outcome === 'reject') pending.forEach(command => command.reject(new Error('Removed frame')));
      await vi.advanceTimersByTimeAsync(50);
      expect(t.destroy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(t.debuggerApi.sendCommand.mock.calls.slice(2).map(call => call[0])).toEqual([
        'Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument',
      ]);
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'late', targetInfo: { type: 'iframe', targetId: 'late' } }, 'child');
      expect(t.debuggerApi.sendCommand).toHaveBeenCalledTimes(4);
      t.destroy();
    } finally { vi.useRealTimers(); }
  });

  it.each(['Page.setInterceptFileChooserDialog', 'Runtime.runIfWaitingForDebugger'])('remove отменяет ожидание позднего %s, но не ошибку нового живого iframe', async (method) => {
    vi.useFakeTimers();
    try {
      const t = target(); await t.install();
      let resume: (value: object) => void = () => {};
      t.debuggerApi.sendCommand.mockImplementation(async (name) => {
        if (name === method) return new Promise(resolve => { resume = resolve; });
        return {};
      });
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.debuggerApi.sendCommand).toHaveBeenLastCalledWith(method, expect.any(Object), 'child');
      const count = t.debuggerApi.sendCommand.mock.calls.length;
      t.debuggerApi.emit('message', {}, 'Page.frameDetached', { frameId: 'child', reason: 'remove' });
      t.debuggerApi.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' });
      resume({});
      await vi.advanceTimersByTimeAsync(50);
      expect(t.destroy).not.toHaveBeenCalled();
      expect(t.debuggerApi.sendCommand).toHaveBeenCalledTimes(count);
      expect(vi.getTimerCount()).toBe(0);
      t.debuggerApi.sendCommand.mockRejectedValueOnce(new Error('Live frame protection failed'));
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'new', targetInfo: { type: 'iframe', targetId: 'child' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.destroy).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('закрытие хозяина не позволяет запоздалому барьеру возобновить OOPIF до destroyed', async () => {
    const t = target(); await t.install();
    let resume: (value: object) => void = () => {};
    t.debuggerApi.sendCommand.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child' });
    t.deactivate();
    resume({});
    await vi.waitFor(() => expect(t.destroy).toHaveBeenCalled());
    expect(t.debuggerApi.sendCommand).not.toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'child');
  });

  it('тайм-аут барьера OOPIF закрывает страницу и снимает подписку', async () => {
    vi.useFakeTimers();
    try {
      const t = target(); await t.install();
      t.debuggerApi.sendCommand.mockImplementationOnce(() => new Promise(() => {}));
      t.debuggerApi.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child' });
      await vi.advanceTimersByTimeAsync(50);
      expect(t.destroy).toHaveBeenCalled();
      expect(t.debuggerApi.listenerCount('message')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(t.debuggerApi.sendCommand).not.toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'child');
    } finally { vi.useRealTimers(); }
  });
});
