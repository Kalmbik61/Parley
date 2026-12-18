import { EventEmitter } from 'node:events';
import type { Session, WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { session } from 'electron';
import { installGuestNetwork } from './guest-network.js';
import { createGuestProfile, type GuestPage } from './guest-profile.js';
import type { PageHostDeps } from './page-host.js';
import { AGENT_LIMITS } from '@parley/protocol';

vi.mock('electron', () => ({ session: { fromPartition: vi.fn() }, BaseWindow: class {}, WebContentsView: class {}, screen: {} }));
// Сетевое подключение и DNS проверяет отдельный N16. Здесь проверяется установка до первой страницы.
vi.mock('./guest-network.js', () => ({
  installGuestNetwork: vi.fn(async () => vi.fn(async () => {})),
  guestUrlAllowed: (url: string, policy: { allowedOrigins: readonly string[] }) => {
    try { const u = new URL(url); return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && policy.allowedOrigins.includes(u.origin); }
    catch { return false; }
  },
}));

const BROWSER = { startUrl: 'https://site.example/start', allowedOrigins: ['https://site.example', 'https://login.example'] };
const profiles: Array<Awaited<ReturnType<typeof createGuestProfile>>> = [];
let nextId = 0;

function fakeSession() {
  return Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    clearStorageData: vi.fn(async () => {}), clearAuthCache: vi.fn(async () => {}), closeAllConnections: vi.fn(async () => {}), clearCache: vi.fn(async () => {}),
    getStoragePath: () => null,
  });
}

function setup() {
  const ses = fakeSession();
  vi.mocked(session.fromPartition).mockReturnValueOnce(ses as unknown as Session);
  const guests: ReturnType<typeof fakeContents>[] = [];
  const shell = vi.fn<PageHostDeps['shell']>((prefs) => {
    const contents = fakeContents(prefs.session!);
    guests.push(contents);
    return { contents: contents as unknown as WebContents, destroy: vi.fn(), setBounds: vi.fn(), wideGamut: () => false };
  });
  const create = async () => {
    const p = await createGuestProfile(BROWSER, { shell });
    profiles.push(p);
    return p;
  };
  return { ses, guests, shell, create };
}

function fakeContents(ses: Session) {
  let destroyed = false;
  let url = '';
  let openHandler: (details: { url: string }) => unknown = () => {};
  const dbg = Object.assign(new EventEmitter(), { attach: vi.fn(), sendCommand: vi.fn<(method: string, params?: unknown, sessionId?: string) => Promise<object>>(async () => ({})), detach: vi.fn(() => dbg.emit('detach', {}, 'target_closed')) });
  const c = Object.assign(new EventEmitter(), {
    id: ++nextId, session: ses, debugger: dbg, setZoomMode: vi.fn(), setIgnoreMenuShortcuts: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn((h: typeof openHandler) => { openHandler = h; }),
    popup: (address: string) => openHandler({ url: address }),
    getURL: () => url, getTitle: () => 'Synthetic page', isDestroyed: () => destroyed, stop: vi.fn(),
    loadURL: vi.fn(async (address: string) => {
      url = address;
      c.emit('did-navigate', {}, address);
    }),
    reload: vi.fn(),
    close: vi.fn(() => { destroyed = true; c.emit('destroyed'); }),
    navigationHistory: {
      length: () => 1, getActiveIndex: () => 0, getEntryAtIndex: () => ({ url: 'about:blank' }), removeEntryAtIndex: vi.fn(), goToIndex: vi.fn(),
    },
  });
  return c;
}

afterEach(async () => {
  await Promise.allSettled(profiles.splice(0).map((p) => p.dispose()));
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('временный профиль', () => {
  it('native close не обращается к debugger после destroyed', async () => {
    const t = setup(); const p = await t.create(); const c = t.guests[0]!;
    const handle = c.debugger;
    const contentsId = c.id;
    Object.defineProperty(c, 'id', { get() {
      if (c.isDestroyed()) throw new Error('Object has been destroyed');
      return contentsId;
    } });
    Object.defineProperty(c, 'debugger', { get() {
      if (c.isDestroyed()) throw new Error('Object has been destroyed');
      return handle;
    } });
    expect(() => p.page(p.list()[0]!.id)!.destroy()).not.toThrow();
    expect(handle.listenerCount('message')).toBe(0);
  });

  it('async close сразу закрывает страницу и CDP, не дожидаясь destroyed', async () => {
    const t = setup(); const p = await t.create(); const c = t.guests[0]!;
    const page = p.page(p.list()[0]!.id)!;
    const close = c.close.getMockImplementation()!;
    c.close.mockImplementationOnce(() => {});
    c.debugger.emit('detach', {}, 'synthetic detach');
    expect(c.isDestroyed()).toBe(false);
    expect(p.page(page.id)).toBeNull();
    expect(p.list()).toEqual([]);
    await expect(page.navigate(BROWSER.startUrl)).rejects.toThrow('closed');
    await expect(p.inspector.send(c.id, 'Input.dispatchMouseEvent', { type:'mousePressed',x:1,y:1 })).rejects.toThrow();
    close();
  });

  it.each(['Runtime.enable', 'Log.enable', 'Network.enable'])('отказ %s при startCapture закрывает страницу до следующей навигации', async (method) => {
    const t = setup(); const p = await t.create();
    const c = t.guests[0]!;
    const send = c.debugger.sendCommand.getMockImplementation()!;
    c.debugger.sendCommand.mockImplementation(async (...args) => {
      if (args[0] === method) throw new Error('synthetic enable failure');
      return send(...args);
    });
    await p.inspector.startCapture(c.id).catch(() => {});
    expect(p.list()).toEqual([]);
    expect(c.isDestroyed()).toBe(true);
    expect(p.list()).toEqual([]);
    const attaches = c.debugger.attach.mock.calls.length;
    c.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(c.debugger.attach).toHaveBeenCalledTimes(attaches);
  });

  it('detach закрывает гостя синхронно и не допускает reconnect', async () => {
    const t = setup(); const p = await t.create(); const c = t.guests[0]!;
    c.debugger.emit('detach', {}, 'replaced_with_devtools');
    expect(p.list()).toEqual([]);
    expect(c.isDestroyed()).toBe(true);
    expect(p.list()).toEqual([]);
  });

  it('тайм-аут startCapture закрывает гостя', async () => {
    const t = setup(); const p = await t.create(); const c = t.guests[0]!;
    vi.useFakeTimers();
    const send = c.debugger.sendCommand.getMockImplementation()!;
    c.debugger.sendCommand.mockImplementation((...args) => args[0] === 'Runtime.enable' ? new Promise(() => {}) : send(...args));
    const starting = p.inspector.startCapture(c.id).catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    expect(c.isDestroyed()).toBe(true);
    expect(p.list()).toEqual([]);
  });

  it('закрытие прерывает зависшую целевую навигацию', async () => {
    const t = setup(); const p = await t.create();
    const page = p.page(p.list()[0]!.id)!;
    t.guests[0]!.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}));
    const navigation = page.navigate('https://site.example/hanging');
    page.destroy();
    await navigation;
    expect(p.list()).toEqual([]);
    expect(t.guests[0]!.listenerCount('dom-ready')).toBe(0);
    expect(t.guests[0]!.listenerCount('did-stop-loading')).toBe(0);
  });

  it('зависшая загрузка получает ограниченный срок и ошибку только своей страницы', async () => {
    const t = setup(); const p = await t.create();
    const page = p.page(p.list()[0]!.id)!;
    const other = await p.open();
    vi.useFakeTimers();
    t.guests[0]!.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}));
    const navigation = page.navigate('https://site.example/hanging');
    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.openMs);
    await navigation;
    expect(page.state().error).toBeTruthy();
    expect(other.state().error).toBeNull();
    expect(t.guests[0]!.stop).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('готовый главный документ завершает создание, пока подресурс ещё загружается', async () => {
    vi.useFakeTimers();
    const t = setup(); let page!: GuestPage; let created = false; let rejectLoad!: (error: Error) => void;
    const creation = createGuestProfile(BROWSER, { shell: t.shell, pageCreated: value => {
      page = value;
      t.guests[0]!.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectLoad = reject; }));
    } }).then(p => { profiles.push(p); created = true; return p; });
    await vi.advanceTimersByTimeAsync(0);
    const c = t.guests[0]!; const listeners = c.listenerCount('destroyed');
    c.emit('dom-ready'); await vi.advanceTimersByTimeAsync(0);
    expect(created).toBe(true); expect(page.state().error).toBeNull();
    expect(c.stop).not.toHaveBeenCalled(); expect(c.listenerCount('dom-ready')).toBe(0);
    expect(c.listenerCount('destroyed')).toBe(listeners - 1);
    rejectLoad(new Error('synthetic late resource failure'));
    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.openMs);
    expect(page.state().error).toBeNull(); expect(c.stop).not.toHaveBeenCalled();
    await creation;
  });

  it('остановка загрузки остаётся запасным сигналом готовности navigate', async () => {
    const t = setup(); const p = await t.create(); const page = p.page(p.list()[0]!.id)!; const c = t.guests[0]!;
    vi.useFakeTimers(); c.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}));
    let done = false; const navigation = page.navigate(BROWSER.startUrl).then(() => { done = true; });
    c.emit('did-stop-loading'); await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true); expect(c.stop).not.toHaveBeenCalled();
    expect(c.listenerCount('dom-ready')).toBe(0); await navigation;
  });

  it('зависший первый документ завершается до внешнего дедлайна с учётом подготовки защиты', async () => {
    vi.useFakeTimers(); const t = setup(); let created = false;
    vi.mocked(installGuestNetwork).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 1_000)); return vi.fn(async () => {});
    });
    const creation = createGuestProfile(BROWSER, { shell: t.shell, pageCreated: () => {
      t.guests[0]!.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}));
    } }).then(p => { profiles.push(p); created = true; return p; });
    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.openMs - 1);
    expect(created).toBe(true);
    const p = await creation;
    expect(p.list()[0]!.error).toBe('The guest page load timed out.');
    expect(t.guests[0]!.stop).toHaveBeenCalledOnce(); expect(t.guests[0]!.isDestroyed()).toBe(false);
    expect(t.guests[0]!.listenerCount('dom-ready')).toBe(0);
  });

  it('ошибка главного документа сохраняется и снимает слушателей готовности', async () => {
    const t = setup(); const p = await t.create(); const page = p.page(p.list()[0]!.id)!; const c = t.guests[0]!;
    c.loadURL.mockImplementationOnce(async address => {
      c.emit('did-fail-load', {}, -105, 'synthetic unavailable', address, true);
      throw new Error('synthetic unavailable');
    });
    await page.navigate(BROWSER.startUrl);
    expect(page.state().error).toBe('The guest page could not be loaded.');
    expect(c.listenerCount('dom-ready')).toBe(0); expect(c.listenerCount('did-stop-loading')).toBe(0);
  });

  it('запоздалый отказ предыдущей навигации не портит новую страницу', async () => {
    const t = setup(); const p = await t.create(); const page = p.page(p.list()[0]!.id)!;
    let fail: (error: Error) => void = () => {};
    t.guests[0]!.loadURL.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const old = page.navigate('https://site.example/old');
    await page.navigate('https://site.example/new');
    fail(new Error('old navigation failed'));
    await old;
    expect(page.state().url).toBe('https://site.example/new');
    expect(page.state().error).toBeNull();
  });
  it('проверяет начальный адрес до создания Session и не принимает file или незаданный origin', async () => {
    await expect(createGuestProfile({ allowedOrigins: BROWSER.allowedOrigins })).rejects.toThrow('no start address');
    for (const startUrl of ['file:///tmp/synthetic', 'https://other.example/', 'wss://site.example/']) {
      await expect(createGuestProfile({ ...BROWSER, startUrl })).rejects.toThrow('not allowed');
    }
    expect(session.fromPartition).not.toHaveBeenCalled();
  });

  it('отзыв закрывает ещё создаваемую страницу и не ждёт её зависшей загрузки', async () => {
    const t = setup(); const p = await t.create();
    const make = t.shell.getMockImplementation()!;
    t.shell.mockImplementationOnce((prefs, size) => {
      const shell = make(prefs, size);
      t.guests.at(-1)!.loadURL.mockImplementation(() => new Promise<void>(() => {}));
      return shell;
    });
    const opened = p.open();
    const refused = expect(opened).rejects.toThrow('closed');
    await p.dispose();
    await refused;
    expect(t.guests.every((c) => c.isDestroyed())).toBe(true);
  });
  it('два гостя получают разные in-memory Session, реестры и страницы; политика ставится до loadURL', async () => {
    const a = setup(); const b = setup();
    const p = await a.create(); const q = await b.create();
    const partitions = vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition);
    expect(new Set(partitions).size).toBe(2);
    expect(partitions.every((partition) => partition.startsWith('guest-session:') && !partition.startsWith('persist:'))).toBe(true);
    expect(a.shell.mock.calls[0]![0].session).toBe(a.ses);
    expect(b.shell.mock.calls[0]![0].session).toBe(b.ses);
    expect(p.list()).toHaveLength(1);
    expect(q.page(p.list()[0]!.id)).toBeNull();
    expect(a.guests[0]!.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    expect(vi.mocked(installGuestNetwork).mock.invocationCallOrder[0]).toBeLessThan(a.shell.mock.invocationCallOrder[0]!);
    expect(a.guests[0]!.debugger.sendCommand.mock.calls).not.toContainEqual(['Network.enable', expect.anything()]);
    expect(p.inspector.snapshot(a.guests[0]!.id)).toBeNull();
  });

  it('попап использует только собственный профиль; список возвращает копии', async () => {
    const t = setup(); const p = await t.create();
    expect(t.guests[0]!.popup('https://login.example/signin')).toEqual({ action: 'deny' });
    await vi.waitFor(() => expect(p.list()).toHaveLength(2));
    expect(t.shell.mock.calls.every(([prefs]) => prefs.session === t.ses)).toBe(true);
    const list = p.list(); list[0]!.error = 'forged';
    expect(p.list()[0]!.error).toBeNull();
    t.guests[0]!.popup('https://other.example/');
    t.guests[0]!.popup('file:///tmp/synthetic');
    await Promise.resolve();
    expect(p.list()).toHaveLength(2);
  });

  it('навигация, редирект, история и ошибки остаются внутри профиля и не открывают запрещённый адрес', async () => {
    const t = setup(); const p = await t.create();
    const page = p.page(p.list()[0]!.id)!;
    await expect(page.navigate('https://other.example/')).rejects.toThrow('not allowed');
    expect(t.guests[0]!.getURL()).toBe(BROWSER.startUrl);
    const other = await p.open('https://site.example/other');
    t.guests[0]!.loadURL.mockRejectedValueOnce(new Error('/private/synthetic-path'));
    await page.navigate('https://site.example/broken');
    expect(page.state().error).toBeTruthy();
    expect(page.state().error).not.toContain('/private/');
    expect(other.state().error).toBeNull();
    const preventDefault = vi.fn();
    t.guests[0]!.emit('will-redirect', { url: 'https://denied.example/', isMainFrame: true, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    t.guests[0]!.navigationHistory.getActiveIndex = () => 1;
    t.guests[0]!.navigationHistory.getEntryAtIndex = () => ({ url: 'https://denied.example/' });
    await expect(page.back()).rejects.toThrow('not allowed');
    expect(t.guests[0]!.navigationHistory.goToIndex).not.toHaveBeenCalled();
  });

  it('отказывает permissions, устройствам, захвату экрана, загрузкам, login, сертификатам и системным клавишам', async () => {
    const t = setup(); await t.create(); const c = t.guests[0]!;
    const deny = vi.fn();
    t.ses.setPermissionRequestHandler.mock.calls[0]![0](c, 'clipboard-read', deny);
    expect(deny).toHaveBeenCalledWith(false);
    expect(t.ses.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
    expect(t.ses.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
    const capture = vi.fn();
    t.ses.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, capture);
    expect(capture).toHaveBeenCalledWith({});
    const preventDefault = vi.fn(); const cancel = vi.fn();
    t.ses.emit('will-download', { preventDefault }, { cancel });
    expect(preventDefault).toHaveBeenCalled(); expect(cancel).toHaveBeenCalled();
    const callback = vi.fn();
    c.emit('login', { preventDefault }, {}, {}, callback);
    expect(callback).toHaveBeenCalledWith();
    callback.mockClear();
    c.emit('select-client-certificate', { preventDefault }, BROWSER.startUrl, [], callback);
    expect(callback).toHaveBeenCalledWith();
    callback.mockClear();
    c.emit('certificate-error', { preventDefault }, BROWSER.startUrl, 'bad', {}, callback);
    expect(callback).toHaveBeenCalledWith(false);
  });

  it('отзыв закрывает страницы, очищает источники, соединения и вход; повтор создаёт новый профиль', async () => {
    const t = setup(); const p = await t.create();
    const page = p.page(p.list()[0]!.id)!;
    await p.inspector.startCapture(page.contents.id);
    await p.dispose(); await p.dispose();
    expect(p.list()).toEqual([]); expect(p.page(page.id)).toBeNull();
    expect(t.guests[0]!.isDestroyed()).toBe(true);
    expect(p.inspector.snapshot(page.contents.id)).toBeNull();
    for (const method of [t.ses.clearStorageData, t.ses.clearAuthCache, t.ses.closeAllConnections, t.ses.clearCache]) expect(method).toHaveBeenCalledTimes(1);
    expect(t.ses.listenerCount('will-download')).toBe(0);
    await expect(p.open()).rejects.toThrow('closed');
    await expect(page.navigate(BROWSER.startUrl)).rejects.toThrow('closed');
    const fresh = setup(); const q = await fresh.create();
    expect(q.page(page.id)).toBeNull();
  });

  it.each(['page', 'profile'])('reload после закрытия %s отказывает до обращения к уничтоженному WebContents', async (closed) => {
    const t = setup(); const p = await t.create();
    const page = p.page(p.list()[0]!.id)!;
    if (closed === 'profile') await p.dispose();
    else page.destroy();
    const getURL = vi.fn(() => { throw new Error('Object has been destroyed'); });
    t.guests[0]!.getURL = getURL;
    await expect(page.reload()).rejects.toThrow(closed === 'profile' ? 'The guest profile is closed.' : 'The guest page is closed.');
    expect(getURL).not.toHaveBeenCalled();
    expect(t.guests[0]!.reload).not.toHaveBeenCalled();
  });

  it('ошибка очистки не пропускает оставшиеся операции и остаётся видимой', async () => {
    const t = setup(); const p = await t.create();
    t.ses.clearStorageData.mockRejectedValueOnce(new Error('synthetic failure'));
    await expect(p.dispose()).rejects.toThrow();
    expect(t.ses.clearAuthCache).toHaveBeenCalled();
    expect(t.ses.closeAllConnections).toHaveBeenCalled();
    expect(t.ses.clearCache).toHaveBeenCalled();
  });

  it('при отзыве сеть закрывается до очистки storage; сбой close не отменяет очистку остальных источников', async () => {
    const t = setup(); const p = await t.create();
    const removeNetwork = vi.mocked(await vi.mocked(installGuestNetwork).mock.results[0]!.value);
    t.ses.clearStorageData.mockImplementationOnce(async () => { expect(removeNetwork).toHaveBeenCalledTimes(1); });
    t.guests[0]!.close.mockImplementationOnce(() => { throw new Error('synthetic close failure'); });
    await expect(p.dispose()).rejects.toThrow();
    expect(t.ses.clearStorageData).toHaveBeenCalled();
    expect(t.ses.clearAuthCache).toHaveBeenCalled();
    expect(t.ses.clearCache).toHaveBeenCalled();
    expect(t.guests[0]!.isDestroyed()).toBe(true);
  });

  it('передаёт зарегистрированную страницу main до первой навигации', async () => {
    const t = setup(); const created: GuestPage[] = [];
    const p = await createGuestProfile(BROWSER, { shell: t.shell, pageCreated: page => {
      expect(page.state().url).toBe('about:blank');
      created.push(page);
    } }); profiles.push(p);
    expect(created).toHaveLength(1); expect(p.page(created[0]!.id)).toBe(created[0]);
    await p.open(); expect(created).toHaveLength(2);
    expect('attach' in p.inspector).toBe(false); expect('sendAgentScript' in p.inspector).toBe(false);
  });

  it('передаёт разрешённый popup main без самостоятельного открытия', async () => {
    const t = setup(); const popup = vi.fn();
    const p = await createGuestProfile(BROWSER, { shell: t.shell, popup }); profiles.push(p);
    expect(t.guests[0]!.popup('https://login.example/signin')).toEqual({ action: 'deny' });
    await Promise.resolve(); expect(popup).toHaveBeenCalledWith('https://login.example/signin');
    expect(p.list()).toHaveLength(1);
    t.guests[0]!.popup('https://other.example/'); t.guests[0]!.popup('file:///tmp/synthetic');
    expect(popup).toHaveBeenCalledTimes(1);
    await p.dispose(); t.guests[0]!.popup('https://site.example/late'); expect(popup).toHaveBeenCalledTimes(1);
  });


  it('отмена до фабрики не создаёт Session или сетевой профиль', async () => {
    const abort = new AbortController(); abort.abort();
    await expect(createGuestProfile(BROWSER, { signal: abort.signal })).rejects.toThrow();
    expect(session.fromPartition).not.toHaveBeenCalled(); expect(installGuestNetwork).not.toHaveBeenCalled();
  });

  it('отмена до готовности первой страницы немедленно уничтожает создаваемый contents', async () => {
    const t = setup(); const abort = new AbortController(); const make = t.shell.getMockImplementation()!;
    t.shell.mockImplementationOnce((prefs, size) => {
      const shell = make(prefs, size);
      t.guests.at(-1)!.loadURL.mockImplementation(() => new Promise<void>(() => {}));
      return shell;
    });
    const creation = createGuestProfile(BROWSER, { shell: t.shell, signal: abort.signal });
    const rejected = expect(creation).rejects.toThrow();
    await vi.waitFor(() => expect(t.guests).toHaveLength(1));
    abort.abort(); expect(t.guests[0]!.isDestroyed()).toBe(true); await rejected;
    expect(t.ses.clearStorageData).toHaveBeenCalledOnce();
  });

  it('отмена во время подготовки сети закрывает и поздний сетевой профиль', async () => {
    const t = setup(); const abort = new AbortController(); let ready!: (close: () => Promise<void>) => void;
    vi.mocked(installGuestNetwork).mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
    const creation = createGuestProfile(BROWSER, { shell: t.shell, signal: abort.signal });
    const rejected = expect(creation).rejects.toThrow();
    abort.abort(); const close = vi.fn(async () => {}); ready(close); await rejected;
    expect(close).toHaveBeenCalledOnce(); expect(t.shell).not.toHaveBeenCalled();
  });

});
