import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session, WebContents, WebPreferences } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import { BROWSER_PARTITION } from '../../shared/browser-types.js';
import { sanitizeWebviewAttach } from './guard.js';
import { createPageHost, eventTarget, type GuestPageProfile, type PageHostDeps } from './page-host.js';

// Настоящее окно (`electronShell`) нужно только в Electron: тесты подставляют свою оболочку.
vi.mock('electron', () => ({ BaseWindow: class {}, WebContentsView: class {}, screen: {} }));

const SIZE = { width: 400, height: 900 };
const FOCUS = 'Emulation.setFocusEmulationEnabled';
const INTERCEPT = 'Page.setInterceptFileChooserDialog';
const CHOOSER = 'Page.fileChooserOpened';

/** Событие Electron: поля и `preventDefault` с признаком. */
function fakeEvent<T extends object>(extra: T): T & { preventDefault: () => void; defaultPrevented: boolean } {
  const event = {
    ...extra,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

/** Обещание с ручным ответом. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Подставной гость: пишет в `log` порядок установки клетки, загрузок и закрытия. */
function fakeGuest(id: number, log: string[]) {
  let openHandler: ((details: { url: string }) => { action: string }) | null = null;
  let destroyed = false;
  const emitter = new EventEmitter();
  const guest = Object.assign(emitter, {
    id,
    debugger: Object.assign(new EventEmitter(), { sendCommand: vi.fn<(method: string) => Promise<object>>(async () => ({})) }),
    setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: string }) => {
      log.push('windowOpenHandler');
      openHandler = handler;
    }),
    setZoomMode: vi.fn(),
    stop: vi.fn(),
    loadURL: vi.fn(async (url: string): Promise<void> => {
      log.push(`loadURL ${url}`);
    }),
    close: vi.fn(() => {
      log.push('contents.close');
      destroyed = true;
      emitter.emit('destroyed');
    }),
    isDestroyed: () => destroyed,
    getURL: () => 'http://127.0.0.1:5173/page',
    navigationHistory: { length: () => 1, getEntryAtIndex: () => ({ url: 'about:blank' }), removeEntryAtIndex: () => true },
    openHandler: (url: string) => {
      if (openHandler === null) throw new Error('setWindowOpenHandler не позвали');
      return openHandler({ url });
    },
    /** Гость умер сам, без `close()`. */
    die: () => {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
  const on = guest.on.bind(guest);
  guest.on = (event: string | symbol, listener: Parameters<typeof on>[1]) => {
    log.push(`on ${String(event)}`);
    return on(event, listener);
  };
  return guest;
}

function setup(options: { createMs?: number; guest?: GuestPageProfile } = {}) {
  const log: string[] = [];
  const guest = fakeGuest(7, log);
  const setBounds = vi.fn();
  const destroyWindow = vi.fn(() => {
    log.push('window.destroy');
  });
  const windowGamut = vi.fn(() => true);
  const shell = vi.fn<PageHostDeps['shell']>(() => ({ contents: guest as unknown as WebContents, setBounds, wideGamut: windowGamut, destroy: destroyWindow }));
  const inspector = {
    attach: vi.fn<(contents: unknown) => void>(() => {
      log.push('inspector.attach');
    }),
    ready: vi.fn(async (id: number): Promise<void> => {
      log.push(`inspector.ready ${id}`);
    }),
    send: vi.fn<(id: number, method: string, params?: Record<string, unknown>) => Promise<void>>(async (id, method) => {
      log.push(`send ${id} ${method}`);
    }),
    onEvent: vi.fn((id: number, method: string, listener: (params: unknown) => void) => {
      log.push(`onEvent ${id} ${method}`);
      const entry = { id, method, listener };
      listeners.push(entry);
      return () => {
        log.push(`offEvent ${id} ${method}`);
        const at = listeners.indexOf(entry);
        if (at >= 0) listeners.splice(at, 1);
      };
    }),
  };
  /** Живые подписки на события CDP. */
  const listeners: Array<{ id: number; method: string; listener: (params: unknown) => void }> = [];
  /** Событие CDP гостя: доходит до тех, кто подписан сейчас. */
  const emitCdp = (id: number, method: string, params: unknown): void => {
    for (const entry of [...listeners]) if (entry.id === id && entry.method === method) entry.listener(params);
  };
  const basicAuth = {
    attach: vi.fn<(contents: unknown) => void>(() => {
      log.push('basicAuth.attach');
    }),
  };
  const clientCert = {
    attach: vi.fn<(contents: unknown) => void>(() => {
      log.push('clientCert.attach');
    }),
  };
  const fetchFavicon = vi.fn<(iconUrl: string, pageUrl: string) => Promise<string | null>>(async () => null);
  const fileChooser = vi.fn<NonNullable<PageHostDeps['fileChooser']>>();
  const host = createPageHost({
    shell,
    inspector: inspector as unknown as PageHostDeps['inspector'],
    basicAuth,
    clientCert,
    fetchFavicon,
    fileChooser,
    ...(options.createMs === undefined ? {} : { createMs: options.createMs }),
  });
  const popup = vi.fn();
  const favicon = vi.fn();
  const create = () => host.create({ size: SIZE, popup, favicon, ...(options.guest === undefined ? {} : { guest: options.guest }) });
  return { log, guest, setBounds, windowGamut, destroyWindow, shell, inspector, basicAuth, clientCert, fetchFavicon, fileChooser, emitCdp, listeners, host, popup, favicon, create };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('клетка страницы сервиса', () => {
  it.each(['Page.addScriptToEvaluateOnNewDocument', 'Target.setAutoAttach'])('отказ обязательного %s не открывает гостевую страницу', async (method) => {
    const t = setup({ guest: { session: {} as Session, navigationAllowed: () => true } });
    Object.assign(t.guest, { setIgnoreMenuShortcuts: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn() });
    t.guest.debugger.sendCommand.mockImplementation(async (name) => {
      if (name === method) throw new Error('synthetic protection failure');
      return {};
    });
    await expect(t.create()).rejects.toThrow('synthetic protection failure');
    expect(t.guest.isDestroyed()).toBe(true);
    expect(t.host.isServicePage(t.guest.id)).toBe(false);
  });

  it('временный профиль: WebRTC только через прокси, значок не качается основной сессией', async () => {
    const t = setup({ guest: { session: {} as Session, navigationAllowed: () => true } });
    const setWebRTCIPHandlingPolicy = vi.fn();
    Object.assign(t.guest, { setIgnoreMenuShortcuts: vi.fn(), setWebRTCIPHandlingPolicy });
    await t.create();
    expect(setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    t.guest.emit('page-favicon-updated', {}, ['http://127.0.0.1:5173/favicon.ico']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.fetchFavicon).not.toHaveBeenCalled();
  });

  it('обычная страница не получает гостевые скрипты и остаётся живой при detach', async () => {
    const t = setup(); await t.create();
    expect(t.guest.debugger.sendCommand).not.toHaveBeenCalled();
    t.guest.debugger.emit('detach', {}, 'synthetic detach');
    expect(t.guest.isDestroyed()).toBe(false);
  });

  it('временный профиль задаётся только main; обычный webview не получает право подменить partition', async () => {
    const session = {} as Session;
    const t = setup({ guest: { session, navigationAllowed: (url) => url === 'about:blank' || url.startsWith('https://site.example/') } });
    Object.assign(t.guest, { setIgnoreMenuShortcuts: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn() });
    await t.create();
    const [prefs] = t.shell.mock.calls[0]!;
    expect(prefs.session).toBe(session);
    expect(prefs.partition).toBeUndefined();
    expect(prefs.disableDialogs).toBe(true);
    expect(prefs.navigateOnDragDrop).toBe(false);
    expect(t.basicAuth.attach).not.toHaveBeenCalled();
    expect(t.clientCert.attach).not.toHaveBeenCalled();
    expect(sanitizeWebviewAttach({}, { partition: 'guest:forged', src: 'https://site.example/' })).toBe(false);
    t.guest.openHandler('https://other.example/');
    expect(t.popup).not.toHaveBeenCalled();
    t.guest.openHandler('https://site.example/popup');
    expect(t.popup).toHaveBeenCalledWith('https://site.example/popup');
    t.emitCdp(7, CHOOSER, {});
    expect(t.fileChooser).not.toHaveBeenCalled();
    const event = fakeEvent({ url: 'https://other.example/', isMainFrame: true });
    t.guest.emit('will-redirect', event);
    expect(event.defaultPrevented).toBe(true);
    const key = fakeEvent({});
    t.guest.emit('before-input-event', key, { key: 'v', meta: true });
    expect(key.defaultPrevented).toBe(true);
  });
  it('запрет окон и четыре обработчика навигации стоят до первого loadURL', async () => {
    const t = setup();
    await t.create();

    const firstLoad = t.log.findIndex((entry) => entry.startsWith('loadURL'));
    expect(t.log[firstLoad]).toBe('loadURL about:blank');
    const before = t.log.slice(0, firstLoad);
    for (const step of ['windowOpenHandler', 'on will-navigate', 'on will-redirect', 'on will-frame-navigate', 'on did-start-navigation']) {
      expect(before, step).toContain(step);
    }
  });

  it('webPreferences оболочки — итог sanitizeWebviewAttach плюс раздел браузера и backgroundThrottling: false; session и preload нет', async () => {
    const t = setup();
    await t.create();

    const cage: WebPreferences = {};
    expect(sanitizeWebviewAttach(cage, { partition: BROWSER_PARTITION, src: 'about:blank' })).toBe(true);
    expect(t.shell).toHaveBeenCalledTimes(1);
    const [prefs, size] = t.shell.mock.calls[0]!;
    expect(prefs).toStrictEqual({ ...cage, partition: BROWSER_PARTITION, backgroundThrottling: false });
    expect('session' in prefs).toBe(false);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect('preload' in prefs).toBe(false);
    expect(size).toEqual(SIZE);
  });

  it('обработчик окон отвечает deny; popup — только для http(s)', async () => {
    const t = setup();
    await t.create();

    for (const url of ['about:blank', 'file:///etc/hosts', 'javascript:alert(1)']) {
      expect(t.guest.openHandler(url), url).toEqual({ action: 'deny' });
    }
    expect(t.popup).not.toHaveBeenCalled();
    expect(t.guest.openHandler('https://x')).toEqual({ action: 'deny' });
    expect(t.popup.mock.calls).toEqual([['https://x']]);
  });

  it('навигация главного кадра на file: — preventDefault, программная — stop()', async () => {
    const t = setup();
    await t.create();

    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const event = fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true });
      t.guest.emit(name, event);
      expect(event.defaultPrevented, name).toBe(true);
    }
    expect(t.guest.stop).not.toHaveBeenCalled();
    t.guest.emit('did-start-navigation', fakeEvent({ url: 'file:///etc/hosts', isMainFrame: true }));
    // Не внутри обработчика: синхронный stop() роняет Electron 44.
    expect(t.guest.stop).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.guest.stop).toHaveBeenCalledTimes(1);
  });

  it('значок сайта уходит в favicon вызывающего', async () => {
    const t = setup();
    t.fetchFavicon.mockResolvedValue('data:image/png;base64,AA==');
    await t.create();

    t.guest.emit('page-favicon-updated', {}, ['http://127.0.0.1:5173/favicon.ico']);
    await vi.waitFor(() => expect(t.favicon).toHaveBeenCalledWith('data:image/png;base64,AA=='));
    expect(t.fetchFavicon).toHaveBeenCalledWith('http://127.0.0.1:5173/favicon.ico', 'http://127.0.0.1:5173/page');
  });
});

describe('создание страницы сервиса', () => {
  it('закрытие прерывает зависшую подготовку без ожидания общего срока', async () => {
    const t = setup();
    t.guest.loadURL.mockImplementation(() => new Promise<void>(() => {}));
    const pending = t.create();
    const refused = expect(pending).rejects.toThrow('The browser page was closed while it was being created.');
    t.guest.die();
    await refused;
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
  });
  it('порядок: about:blank → inspector.attach → inspector.ready → basic-auth и сертификат → эмуляция фокуса → перехват выбора файла', async () => {
    const t = setup();
    const page = await t.create();

    // Подписки (`on …`) и обработчик окон проверяет тест клетки; здесь — только шаги создания.
    expect(t.log.filter((entry) => !entry.startsWith('on ') && entry !== 'windowOpenHandler')).toEqual([
      'loadURL about:blank',
      'inspector.attach',
      'inspector.ready 7',
      'basicAuth.attach',
      'clientCert.attach',
      `send 7 ${FOCUS}`,
      `onEvent 7 ${CHOOSER}`,
      `send 7 ${INTERCEPT}`,
    ]);
    expect(t.inspector.attach).toHaveBeenCalledWith(t.guest);
    expect(t.basicAuth.attach).toHaveBeenCalledWith(t.guest, { hostless: true });
    expect(t.clientCert.attach).toHaveBeenCalledWith(t.guest, { hostless: true });
    expect(t.inspector.send.mock.calls).toEqual([
      [7, FOCUS, { enabled: true }],
      [7, INTERCEPT, { enabled: true }],
    ]);
    expect(page.contents).toBe(t.guest);
    // Целевой адрес create не грузит.
    expect(t.guest.loadURL.mock.calls).toEqual([['about:blank']]);
  });

  it('эмуляция фокуса ждёт готовности журнала, а create — ответа эмуляции', async () => {
    const t = setup();
    const ready = deferred();
    const focus = deferred();
    t.inspector.ready.mockImplementation(() => ready.promise);
    t.inspector.send.mockImplementation(() => focus.promise);
    let created = false;
    const pending = t.create().then(() => {
      created = true;
    });

    await vi.waitFor(() => expect(t.inspector.ready).toHaveBeenCalled());
    expect(t.inspector.send).not.toHaveBeenCalled();
    ready.resolve();
    await vi.waitFor(() => expect(t.inspector.send).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(created).toBe(false);
    focus.resolve();
    await pending;
    expect(created).toBe(true);
  });

  it('без basicAuth и clientCert страница создаётся', async () => {
    const t = setup();
    const host = createPageHost({
      shell: t.shell,
      inspector: t.inspector as unknown as PageHostDeps['inspector'],
      fetchFavicon: t.fetchFavicon,
    });
    await host.create({ size: SIZE, popup: t.popup, favicon: t.favicon });
    expect(host.isServicePage(7)).toBe(true);
  });

  it('перехват выбора файла включён до ответа create; create ждёт его ответа', async () => {
    const t = setup();
    const intercept = deferred();
    t.inspector.send.mockImplementation(async (_id, method) => {
      if (method === INTERCEPT) await intercept.promise;
    });
    let created = false;
    const pending = t.create().then(() => {
      created = true;
    });

    await vi.waitFor(() => expect(t.inspector.send).toHaveBeenCalledWith(7, INTERCEPT, { enabled: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(created).toBe(false);
    intercept.resolve();
    await pending;
    expect(created).toBe(true);
  });

  it('сбой перехвата выбора файла уничтожает страницу и отклоняет create, как сбой эмуляции фокуса', async () => {
    const t = setup();
    t.inspector.send.mockImplementation(async (_id, method) => {
      if (method === INTERCEPT) throw new Error('intercept refused');
    });
    await expect(t.create()).rejects.toThrow('intercept refused');
    expectDestroyed(t);
    // Подписка снята вместе со страницей.
    expect(t.listeners).toEqual([]);
  });

  function expectDestroyed(t: ReturnType<typeof setup>): void {
    expect(t.log.slice(-2)).toEqual(['contents.close', 'window.destroy']);
    expect(t.host.isServicePage(7)).toBe(false);
  }

  it('сбой about:blank уничтожает страницу и отклоняет create', async () => {
    const t = setup();
    t.guest.loadURL.mockRejectedValue(new Error('load failed'));
    await expect(t.create()).rejects.toThrow('load failed');
    expect(t.inspector.attach).not.toHaveBeenCalled();
    expectDestroyed(t);
  });

  it('сбой эмуляции фокуса уничтожает страницу и отклоняет create', async () => {
    const t = setup();
    t.inspector.send.mockRejectedValue(new Error('capture unavailable: 7'));
    await expect(t.create()).rejects.toThrow('capture unavailable: 7');
    expectDestroyed(t);
  });

  it('клетка не встала — страница уничтожена без единой загрузки', async () => {
    const t = setup();
    t.guest.setZoomMode.mockImplementation(() => {
      throw new Error('zoom');
    });
    await expect(t.create()).rejects.toThrow('zoom');
    expect(t.guest.loadURL).not.toHaveBeenCalled();
    expectDestroyed(t);
  });

  it('срок createMs уничтожает страницу и отклоняет create; поздний ответ about:blank журнал не подключает', async () => {
    vi.useFakeTimers();
    const t = setup({ createMs: 50 });
    const blank = deferred();
    t.guest.loadURL.mockImplementation(() => blank.promise);
    const refused = expect(t.create()).rejects.toThrow('The browser page was not ready within 50 ms.');

    await vi.advanceTimersByTimeAsync(49);
    expect(t.guest.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expectDestroyed(t);

    blank.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.inspector.attach).not.toHaveBeenCalled();
  });

  it('срок по умолчанию — AGENT_LIMITS.openMs; ждущий журнал тоже в него входит', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.inspector.ready.mockImplementation(() => new Promise<void>(() => {}));
    const refused = expect(t.create()).rejects.toThrow(`The browser page was not ready within ${AGENT_LIMITS.openMs} ms.`);

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.openMs - 1);
    expect(t.guest.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expectDestroyed(t);
  });

  it('после успеха и после сбоя таймеров не остаётся', async () => {
    vi.useFakeTimers();
    await setup().create();
    expect(vi.getTimerCount()).toBe(0);

    const t = setup();
    t.guest.loadURL.mockRejectedValue(new Error('load failed'));
    await expect(t.create()).rejects.toThrow('load failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('гость умер, пока страница создавалась, — create отклоняется, окно уничтожено', async () => {
    const t = setup();
    t.inspector.ready.mockImplementation(async () => {
      t.guest.die();
    });
    await expect(t.create()).rejects.toThrow('The browser page was closed while it was being created.');
    expect(t.inspector.send).not.toHaveBeenCalled();
    expect(t.guest.close).not.toHaveBeenCalled();
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
    expect(t.host.isServicePage(7)).toBe(false);
  });
});

describe('жизнь страницы сервиса', () => {
  it('native destroyed не читает debugger у уже уничтоженного гостя', async () => {
    const t = setup({ guest: { session: {} as Session, navigationAllowed: () => true } });
    Object.assign(t.guest, { setIgnoreMenuShortcuts: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn() });
    await t.create();
    const debuggerHandle = t.guest.debugger;
    Object.defineProperty(t.guest, 'debugger', { get() { throw new Error('Object has been destroyed'); } });
    expect(() => t.guest.die()).not.toThrow();
    expect(debuggerHandle.listenerCount('detach')).toBe(0);
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
  });
  it('сбой close не оставляет скрытое окно', async () => {
    const t = setup(); const page = await t.create();
    t.guest.close.mockImplementationOnce(() => { throw new Error('close failure'); });
    expect(() => page.destroy()).toThrow('close failure');
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
  });
  it('destroy: contents.close() раньше destroy() окна; повторный вызов ничего не делает', async () => {
    const t = setup();
    const page = await t.create();

    page.destroy();
    expect(t.log.slice(-2)).toEqual(['contents.close', 'window.destroy']);
    page.destroy();
    expect(t.guest.close).toHaveBeenCalledTimes(1);
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
  });

  it('isServicePage: истина после create, ложь после destroy и для чужого id', async () => {
    const t = setup();
    expect(t.host.isServicePage(7)).toBe(false);
    const page = await t.create();
    expect(t.host.isServicePage(7)).toBe(true);
    expect(t.host.isServicePage(8)).toBe(false);
    page.destroy();
    expect(t.host.isServicePage(7)).toBe(false);
  });

  it('гость уничтожен сам — забыт и окно уничтожено без destroy(); поздний destroy() ничего не делает', async () => {
    const t = setup();
    const page = await t.create();

    t.guest.die();
    expect(t.host.isServicePage(7)).toBe(false);
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
    expect(t.guest.close).not.toHaveBeenCalled();
    page.destroy();
    expect(t.destroyWindow).toHaveBeenCalledTimes(1);
    expect(t.guest.close).not.toHaveBeenCalled();
  });

  it('wideGamut: ответ окна живого гостя; чужой id и после destroy — false', async () => {
    const t = setup();
    expect(t.host.wideGamut(7)).toBe(false);
    const page = await t.create();
    expect(t.host.wideGamut(7)).toBe(true);
    expect(t.host.wideGamut(8)).toBe(false);
    t.windowGamut.mockReturnValue(false);
    expect(t.host.wideGamut(7)).toBe(false);
    t.windowGamut.mockReturnValue(true);
    page.destroy();
    expect(t.host.wideGamut(7)).toBe(false);
  });

  it('resize меняет границы представления', async () => {
    const t = setup();
    const page = await t.create();
    page.resize({ width: 1280, height: 800 });
    expect(t.setBounds.mock.calls).toEqual([[{ width: 1280, height: 800 }]]);
  });
});

describe('выбор файла страницей сервиса', () => {
  it('Page.fileChooserOpened доходит до deps.fileChooser с гостем и параметрами', async () => {
    const t = setup();
    await t.create();

    const params = { backendNodeId: 12, mode: 'selectSingle' };
    t.emitCdp(7, CHOOSER, params);
    expect(t.fileChooser.mock.calls).toEqual([[t.guest, params]]);
  });

  it('событие другого гостя не доходит', async () => {
    const t = setup();
    await t.create();

    t.emitCdp(8, CHOOSER, { backendNodeId: 12, mode: 'selectSingle' });
    expect(t.fileChooser).not.toHaveBeenCalled();
  });

  it('после destroy событие не доходит, подписка снята', async () => {
    const t = setup();
    const page = await t.create();

    page.destroy();
    t.emitCdp(7, CHOOSER, { backendNodeId: 12, mode: 'selectSingle' });
    expect(t.fileChooser).not.toHaveBeenCalled();
    expect(t.listeners).toEqual([]);
  });

  it('без deps.fileChooser страница создаётся и событие ничего не ломает', async () => {
    const t = setup();
    const host = createPageHost({ shell: t.shell, inspector: t.inspector as unknown as PageHostDeps['inspector'], fetchFavicon: t.fetchFavicon });
    await host.create({ size: SIZE, popup: t.popup, favicon: t.favicon });
    expect(() => t.emitCdp(7, CHOOSER, { backendNodeId: 12, mode: 'selectSingle' })).not.toThrow();
  });
});

describe('eventTarget (кому слать события гостя)', () => {
  /** Подставной `webContents`: `destroyed` — признак уничтоженного окна. */
  const contents = (extra: object = {}, destroyed = false): WebContents => ({ id: 1, isDestroyed: () => destroyed, ...extra }) as unknown as WebContents;
  const main = contents({ id: 100 });

  it('гость <webview> — его окно-хозяин, даже если сервис знает страницы', () => {
    const owner = contents({ id: 50 });
    const guest = contents({ id: 7, hostWebContents: owner });
    expect(eventTarget(guest, { isServicePage: () => false, mainWindow: () => main })).toBe(owner);
  });

  it('страница сервиса — главное окно', () => {
    const guest = contents({ id: 7 });
    expect(eventTarget(guest, { isServicePage: (id) => id === 7, mainWindow: () => main })).toBe(main);
  });

  it('главного окна нет или оно уничтожено — null', () => {
    const guest = contents({ id: 7 });
    expect(eventTarget(guest, { isServicePage: () => true, mainWindow: () => null })).toBeNull();
    expect(eventTarget(guest, { isServicePage: () => true, mainWindow: () => contents({ id: 100 }, true) })).toBeNull();
  });

  it('окно-хозяин <webview> уничтожено — null', () => {
    const guest = contents({ id: 7, hostWebContents: contents({ id: 50 }, true) });
    expect(eventTarget(guest, { isServicePage: () => false, mainWindow: () => main })).toBeNull();
  });

  it('посторонний webContents без хозяина — null', () => {
    const stranger = contents({ id: 9 });
    expect(eventTarget(stranger, { isServicePage: () => false, mainWindow: () => main })).toBeNull();
  });
});
