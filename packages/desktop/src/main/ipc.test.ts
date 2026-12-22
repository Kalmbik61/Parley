import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMain, Session, WebContents } from 'electron';
import { AGENT_LIMITS, type WorksSnapshot } from '@parley/protocol';
import type { FeedCard, FeedItem } from '@parley/core';
import type { AboutInfo, UpdateCheckResult } from '../shared/bridge.js';
import { decodeIpcError, type IpcErrorInfo } from '../shared/ipc-error.js';
import type { DevtoolsSnapshot, ResponseBody, ViewportSpec } from '../shared/browser-devtools.js';
import type { HumanResult, ServicePageState, ServicePagesSnapshot } from '../shared/browser-types.js';
import { ISLAND_EVENTS } from '../shared/island.js';
import { workKey } from '../shared/work-keys.js';
import { DEFAULT_UI } from '../shared/ui-types.js';
import { DropTooLargeError, MAX_DROP_IMAGE_BYTES } from './drops.js';
import * as drops from './drops.js';
import { HostError, type HostConnection } from './host-connection.js';
import { LayoutTooLargeError, type LayoutStore } from './layout-store.js';
import type { UiStore } from './ui-store.js';
import { createNotesStore, type NotesStore } from './notes-store.js';
import type { NotesFile } from '../shared/notes-types.js';
import { bindWorksSyncWindow, forwardHostToPages, forwardHostToWindow, isFocusTarget, parseAgentRegistration, registerIpc, withIpcError, type RegisterIpcOptions } from './ipc.js';
import type { HumanPages } from './browser/human-pages.js';
import type { PagePresenter } from './browser/page-presenter.js';
import { createRootsRegistry, FilesDeniedError, type RootsRegistry } from './roots.js';
import type { TtsState } from './assistant/tts.js';

const ABOUT_INFO: AboutInfo = {
  version: '0.37.0',
  commit: '2b52d262',
  commitDate: '2026-11-17',
  dirty: false,
  arch: 'arm64',
  electron: '44.0.0',
  chrome: '140.0.0.0',
  node: '24.0.0',
  os: 'macOS 15.0',
  appPath: '/Applications/Parley.app',
  dataDir: '~/.parley',
  updateChecks: true,
  lastCheck: null,
};

/** Подставной `ipcMain`: сохраняет обработчики и умеет их дёргать, как настоящий `invoke`. */
class FakeIpcMain {
  private readonly handlers = new Map<string, (...args: unknown[]) => unknown>();

  handle(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn);
  }

  on(channel: string, fn: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, fn);
  }

  invoke(channel: string, ...args: unknown[]): unknown {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`нет обработчика для ${channel}`);
    return handler({}, ...args);
  }

  /** Как `invoke`, но со своим событием — для каналов, которые читают `event.sender`. */
  invokeWithEvent(channel: string, event: unknown, ...args: unknown[]): unknown {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`нет обработчика для ${channel}`);
    return handler(event, ...args);
  }
}

/** Подменная служба озвучки: настройкам нужно только состояние. */
function fakeTts() {
  return {
    state: vi.fn((): TtsState => ({ state: 'no-key' })),
  };
}

/** Сессия раздела браузера и чужая — мост сверяет гостя по `contents.session` (кусок 9.1). */
const browserSession = {
  clearStorageData: vi.fn().mockResolvedValue(undefined),
  clearCache: vi.fn().mockResolvedValue(undefined),
};
const otherSession = { clearStorageData: vi.fn(), clearCache: vi.fn() };
/** Design Mode моста (кусок 9.3a): выбор в госте подменён — мост только проверяет гостя. */
const designMode = {
  start: vi.fn().mockResolvedValue(null),
  cancel: vi.fn().mockResolvedValue(undefined),
};
/** Запись файла-контекста (этап B браузера): main/browser/context-files.ts подменён — мост только проверяет форму. */
const saveContext = vi.fn().mockResolvedValue({ mdPath: '/h/drops/context/console-x-0000.md', pngPath: null });
/** Аннотации моста (этап B браузера): main/browser/annotate.ts подменён — мост только проверяет гостя и метки. */
const annotate = {
  start: vi.fn().mockResolvedValue(null),
  cancel: vi.fn().mockResolvedValue(undefined),
  sync: vi.fn().mockResolvedValue([]),
  capture: vi.fn().mockResolvedValue({ path: null }),
};
/** Журнал и эмуляция моста (спека 2026-10-07, 3.5): подменены — мост проверяет гостя и аргументы. */
const inspector = {
  snapshot: vi.fn<(id: number) => DevtoolsSnapshot | null>(() => null),
  clear: vi.fn<(id: number) => void>(),
  ready: vi.fn<(id: number) => Promise<void>>(async () => {}),
  responseBody: vi.fn<(id: number, requestId: string, limit: number) => Promise<ResponseBody | null>>(async () => null),
};
const emulation = {
  set: vi.fn<(id: number, spec: ViewportSpec | null, area: { width: number; height: number }) => Promise<{ scale: number }>>(async () => ({
    scale: 0.5,
  })),
};
/** Ответы окна на просьбы агента (этап B2): main/browser/agent-ops.ts подменён — мост проверяет только форму. */
/** Модуль клиентского сертификата: мост проверяет только форму ответа окна и передаёт `sender`. */
const clientCert = { answer: vi.fn(), clear: vi.fn(async () => undefined) };
const agentOps = { openTabResult: vi.fn(), registerTab: vi.fn(), captureReady: vi.fn(), stop: vi.fn(), focusReady: vi.fn(), pausePanel: vi.fn() };

/** Подставной webContents для моста `browser:*`: EventEmitter плюс то, что трогает мост. */
function fakeBrowserContents(
  id: number,
  type: 'window' | 'webview',
  session: unknown = browserSession,
): EventEmitter & {
  id: number;
  session: unknown;
  getType: () => string;
  isDestroyed: ReturnType<typeof vi.fn>;
  openDevTools: ReturnType<typeof vi.fn>;
  findInPage: ReturnType<typeof vi.fn>;
  stopFindInPage: ReturnType<typeof vi.fn>;
  getZoomLevel: ReturnType<typeof vi.fn>;
  setZoomLevel: ReturnType<typeof vi.fn>;
} {
  let requestId = 0;
  return Object.assign(new EventEmitter(), {
    id,
    session,
    getType: () => type,
    isDestroyed: vi.fn().mockReturnValue(false),
    openDevTools: vi.fn(),
    findInPage: vi.fn(() => {
      requestId += 1;
      return requestId;
    }),
    stopFindInPage: vi.fn(),
    getZoomLevel: vi.fn().mockReturnValue(1),
    setZoomLevel: vi.fn(),
  });
}

/** Страницы сервиса моста: действия человека и реестр подменены — мост проверяет отправителя и аргументы. */
function fakeServicePages() {
  return {
    feed: {
      pagesOf: vi.fn<(workKey: string) => ServicePagesSnapshot>((workKey) => ({ workKey, panels: {} })),
      stateOf: vi.fn<(workKey: string, pageId: string) => ServicePageState | null>(() => null),
    },
    // Ответы разные, чтобы было видно: канал отдаёт ответ именно своего метода.
    human: {
      open: vi.fn<HumanPages['open']>(() => ({ ok: false, reason: 'limit' })),
      close: vi.fn<HumanPages['close']>(() => ({ ok: false, reason: 'unknown' })),
      command: vi.fn<HumanPages['command']>(async () => ({ ok: false, reason: 'bad-url' })),
      present: vi.fn<HumanPages['present']>(async () => ({ ok: false, reason: 'not-loaded', message: 'busy' })),
      unpresent: vi.fn<HumanPages['unpresent']>(),
      busy: vi.fn<HumanPages['busy']>(),
      panelPaused: vi.fn<HumanPages['panelPaused']>(),
      panelDrop: vi.fn<HumanPages['panelDrop']>(),
    },
    mirror: {
      shown: vi.fn<PagePresenter['shown']>(),
      hidden: vi.fn<PagePresenter['hidden']>(),
      ack: vi.fn<PagePresenter['ack']>(),
      input: vi.fn<PagePresenter['input']>(() => true),
    },
    mainWindow: (): WebContents | null => null,
    isPage: vi.fn<(webContentsId: number) => boolean>(() => false),
    guestSessions: vi.fn<() => Array<{ clearStorageData(): Promise<void>; clearCache(): Promise<void> }>>(() => []),
    removeWork: vi.fn<(workKey: string) => void>(),
    retainWorks: vi.fn<(workKeys: string[]) => void>(),
    ownerOpened: vi.fn<(workKey: string, target: unknown, url: string) => Promise<void>>(async () => {}),
  };
}

function setup(
  overrides: {
    worksSync?: RegisterIpcOptions['worksSync'];
    mainWindow?: () => WebContents | null;
    uiStore?: UiStore;
    layoutStore?: LayoutStore;
    notesStore?: NotesStore;
    roots?: RootsRegistry;
    webContents?: Map<number, unknown>;
    onUiSaved?: () => void;
    appVersion?: string | null;
    aboutInfo?: AboutInfo;
    checkForUpdates?: () => Promise<UpdateCheckResult>;
    isIslandSender?: (sender: unknown) => boolean;
    islandActive?: () => boolean;
    reportSessionVisibility?: (event: { sender?: unknown; senderFrame?: unknown }, value: unknown) => void;
    islandShortcut?: () => { accelerator: string | null; ok: boolean };
    suspendIslandShortcut?: (on: boolean) => void;
    pages?: RegisterIpcOptions['browser']['pages'];
  } = {},
): {
  tts: ReturnType<typeof fakeTts>;
  ipcMain: FakeIpcMain;
  connection: HostConnection;
  layoutStore: LayoutStore;
  uiStore: UiStore;
  notesStore: NotesStore;
  setAppearance: ReturnType<typeof vi.fn>;
  isDark: ReturnType<typeof vi.fn>;
  titlebarDoubleClick: ReturnType<typeof vi.fn>;
  showItemInFolder: ReturnType<typeof vi.fn>;
  showNotification: ReturnType<typeof vi.fn>;
  takeFocusTarget: ReturnType<typeof vi.fn>;
  getUpdateState: ReturnType<typeof vi.fn>;
  downloadUpdate: ReturnType<typeof vi.fn>;
  cancelUpdateDownload: ReturnType<typeof vi.fn>;
  installUpdate: ReturnType<typeof vi.fn>;
  takeUpdateResult: ReturnType<typeof vi.fn>;
  openPath: ReturnType<typeof vi.fn>;
  saveDropImage: ReturnType<typeof vi.fn>;
  saveDiagnostics: ReturnType<typeof vi.fn>;
  imageThumbnail: ReturnType<typeof vi.fn>;
  chooseFiles: ReturnType<typeof vi.fn>;
  setDirtyBuffers: ReturnType<typeof vi.fn>;
  answerClose: ReturnType<typeof vi.fn>;
} {
  const ipcMain = new FakeIpcMain();
  const connection = {
    call: vi.fn().mockResolvedValue({ ok: true }),
    callGuest: vi.fn().mockResolvedValue({ available: true }),
    callLink: vi.fn().mockResolvedValue({ state: 'none' }),
    notify: vi.fn(),
    restartHost: vi.fn(),
    onEvent: vi.fn(),
    onStatus: vi.fn(),
    activitySnapshot: vi.fn().mockReturnValue([{ ref: { sessionId: 's-1' } }]),
    noticesSnapshot: vi.fn().mockReturnValue([{ kind: 'map-migration-failed', ref: null, text: '/p/map.json', at: 'at' }]),
  } as unknown as HostConnection;
  const layoutStore: LayoutStore =
    overrides.layoutStore ??
    ({
      load: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      retain: vi.fn().mockResolvedValue(undefined),
    } satisfies LayoutStore);
  const uiStore: UiStore =
    overrides.uiStore ??
    ({
      load: vi.fn().mockResolvedValue(DEFAULT_UI),
      save: vi.fn().mockResolvedValue(DEFAULT_UI),
    } satisfies UiStore);
  const notesStore: NotesStore =
    overrides.notesStore ??
    ({
      load: vi.fn().mockResolvedValue({ file: { version: 1, notes: [] }, corruptedTo: null }),
      save: vi.fn().mockResolvedValue(undefined),
    } satisfies NotesStore);
  const setAppearance = vi.fn();
  const isDark = vi.fn().mockReturnValue(false);
  const titlebarDoubleClick = vi.fn();
  const showItemInFolder = vi.fn();
  const showNotification = vi.fn();
  const takeFocusTarget = vi.fn().mockReturnValue(null);
  const getUpdateState = vi.fn().mockReturnValue({ phase: 'idle' });
  const downloadUpdate = vi.fn().mockResolvedValue(undefined);
  const cancelUpdateDownload = vi.fn().mockResolvedValue(undefined);
  const installUpdate = vi.fn().mockResolvedValue(undefined);
  const takeUpdateResult = vi.fn().mockReturnValue(null);
  // Настоящие shell.openPath/showItemInFolder тесты не зовут никогда: открыли бы приложения
  // и Finder на экране человека (решение контролёра 5.2).
  const openPath = vi.fn().mockResolvedValue('');
  // Настоящий буфер обмена тесты не читают (решение контролёра 5.4): main отдаёт путь подмены.
  const saveDropImage = vi.fn().mockResolvedValue('/h/drops/a.png');
  // Настоящую сборку архива (ps, zip, диск) тесты ipc не гоняют: ей отдельный `bundle.test.ts`.
  const saveDiagnostics = vi.fn().mockResolvedValue({ file: '/h/Downloads/parley-diagnostics-20261016-123456.zip', hostResponded: true });
  const chooseFiles = vi.fn().mockResolvedValue(['/h/a.png']);
  // Настоящий nativeImage тесты не зовут: модуль миниатюр проверяет `image-thumbnail.test.ts`.
  const imageThumbnail = vi.fn().mockResolvedValue('data:image/png;base64,AAAA');
  const setDirtyBuffers = vi.fn();
  const answerClose = vi.fn();
  const tts = fakeTts();
  const roots: RootsRegistry =
    overrides.roots ??
    ({
      resolve: vi.fn().mockRejectedValue(new FilesDeniedError('no roots')),
      locate: vi.fn().mockResolvedValue(null),
      insideAnyRoot: vi.fn().mockResolvedValue(null),
      roots: vi.fn().mockReturnValue([]),
      expandHome: vi.fn((p: string) => p),
      rootPath: vi.fn(() => {
        throw new FilesDeniedError('no roots');
      }),
    } satisfies RootsRegistry);

  registerIpc({
    ...(overrides.mainWindow === undefined ? {} : { mainWindow: overrides.mainWindow }),
    ipcMain: ipcMain as unknown as IpcMain,
    connection,
    ...(overrides.worksSync === undefined ? {} : { worksSync: overrides.worksSync }),
    layoutStore,
    uiStore,
    notesStore,
    setAppearance,
    isDark,
    titlebarDoubleClick,
    openExternal: vi.fn().mockResolvedValue(undefined),
    chooseFolder: vi.fn(),
    chooseFiles,
    showNotification,
    takeFocusTarget,
    getUpdateState,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    takeUpdateResult,
    appVersion: overrides.appVersion === undefined ? '0.2.0-test' : overrides.appVersion,
    aboutInfo: () => overrides.aboutInfo ?? ABOUT_INFO,
    checkForUpdates: overrides.checkForUpdates ?? (async () => ({ kind: 'unavailable' as const })),
    ...(overrides.onUiSaved === undefined ? {} : { onUiSaved: overrides.onUiSaved }),
    ...(overrides.isIslandSender === undefined ? {} : { isIslandSender: overrides.isIslandSender }),
    ...(overrides.islandActive === undefined ? {} : { islandActive: overrides.islandActive }),
    ...(overrides.reportSessionVisibility === undefined ? {} : { reportSessionVisibility: overrides.reportSessionVisibility }),
    ...(overrides.islandShortcut === undefined ? {} : { islandShortcut: overrides.islandShortcut }),
    ...(overrides.suspendIslandShortcut === undefined ? {} : { suspendIslandShortcut: overrides.suspendIslandShortcut }),
    setBadge: vi.fn(),
    showItemInFolder,
    roots,
    openPath,
    saveDropImage,
    saveDiagnostics,
    imageThumbnail,
    setDirtyBuffers,
    answerClose,
    tts,
    browser: {
      fromId: (id) => (overrides.webContents?.get(id) as WebContents | undefined) ?? null,
      session: browserSession as unknown as Pick<Session, 'clearStorageData' | 'clearCache'>,
      designMode,
      saveContext,
      annotate,
      inspector,
      emulation,
      agent: agentOps,
      clientCert,
      ...(overrides.pages === undefined ? {} : { pages: overrides.pages }),
    },
  });

  return {
    tts,
    ipcMain,
    connection,
    layoutStore,
    uiStore,
    notesStore,
    setAppearance,
    isDark,
    titlebarDoubleClick,
    showItemInFolder,
    showNotification,
    takeFocusTarget,
    getUpdateState,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    takeUpdateResult,
    openPath,
    saveDropImage,
    saveDiagnostics,
    imageThumbnail,
    chooseFiles,
    setDirtyBuffers,
    answerClose,
  };
}

describe('registerIpc', () => {
  it('exposes island shortcut status and suspends only through its dedicated IPC', async () => {
    const suspend = vi.fn();
    const { ipcMain } = setup({ islandShortcut: () => ({ accelerator: 'Control+Alt+I', ok: false }), suspendIslandShortcut: suspend });
    expect(await ipcMain.invoke('app:island-shortcut')).toEqual({ accelerator: 'Control+Alt+I', ok: false });
    ipcMain.invoke('app:island-shortcut-suspend', true);
    expect(suspend).toHaveBeenCalledWith(true);
  });
  it('terminal and chat session targets are additive, while cardId+view and other view values are rejected', () => {
    const session = { kind: 'session', ref: { projectPath: '/p', workId: 'w-1', sessionId: 's-01' } };
    expect(isFocusTarget(session)).toBe(true);
    expect(isFocusTarget({ ...session, cardId: 'c-1' })).toBe(true);
    expect(isFocusTarget({ ...session, view: 'terminal' })).toBe(true);
    expect(isFocusTarget({ ...session, view: 'chat' })).toBe(true);
    for (const view of ['other', null, false, 1]) expect(isFocusTarget({ ...session, view })).toBe(false);
    expect(isFocusTarget({ ...session, view: 'terminal', cardId: 'c-1' })).toBe(false);
    expect(isFocusTarget({ ...session, view: 'chat', cardId: 'c-1' })).toBe(false);
  });
  it('session-visibility preserves sender and main-frame identity for the guarded relay', () => {
    const reportSessionVisibility = vi.fn();
    const { ipcMain } = setup({ reportSessionVisibility });
    const event = { sender: {}, senderFrame: {} };
    const value = { seq: 1, documentVisible: true, refs: [] };
    ipcMain.invokeWithEvent('app:session-visibility', event, value);
    expect(reportSessionVisibility).toHaveBeenCalledOnce();
    expect(reportSessionVisibility).toHaveBeenCalledWith(event, value);
  });
  it('host:activity-snapshot отдаёт снимок активности из HostConnection (раунд исправлений 1 куска 3.1)', async () => {
    const { ipcMain } = setup();
    expect(await ipcMain.invoke('host:activity-snapshot')).toEqual([{ ref: { sessionId: 's-1' } }]);
  });

  it('host:notices-snapshot отдаёт уведомления хоста, пришедшие до подписки окна', async () => {
    const { ipcMain } = setup();
    expect(await ipcMain.invoke('host:notices-snapshot')).toEqual([
      { kind: 'map-migration-failed', ref: null, text: '/p/map.json', at: 'at' },
    ]);
  });

  it('неизвестный метод отвергается', async () => {
    const { ipcMain } = setup();
    await expect(ipcMain.invoke('host:call', 'no.such.method', {})).rejects.toThrow();
  });

  it('известный метод уходит в HostConnection.call', async () => {
    const { ipcMain, connection } = setup();
    await ipcMain.invoke('host:call', 'works.list', {});
    expect(connection.call).toHaveBeenCalledWith('works.list', {});
  });

  // Кусок E.1: HostError, дошедший от хоста через HostConnection.call, обязан
  // нести свой код протокола через encodeIpcError — рендерер читает его
  // decodeIpcError и показывает errorText(code), а не текст хоста
  // (тот — только console.warn у вызывающей стороны).
  it('HostError от HostConnection.call доходит до рендерера с кодом (тест 4 куска E.1)', async () => {
    const { ipcMain, connection } = setup();
    vi.mocked(connection.call).mockRejectedValueOnce(new HostError('conflict', 'у работы есть живая сессия'));

    await expect(ipcMain.invoke('host:call', 'works.delete', {})).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error)).toEqual({ code: 'conflict', message: 'у работы есть живая сессия' });
      return true;
    });
  });

  it('прочая (не HostError) ошибка host:call доходит до рендерера с кодом failed', async () => {
    const { ipcMain, connection } = setup();
    vi.mocked(connection.call).mockRejectedValueOnce(new Error('socket разорван'));

    await expect(ipcMain.invoke('host:call', 'works.list', {})).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error)).toEqual({ code: 'failed', message: 'socket разорван' });
      return true;
    });
  });

  it('openExternal(file:///etc/passwd) и javascript: отвергаются', async () => {
    const { ipcMain } = setup();
    await expect(ipcMain.invoke('app:open-external', 'file:///etc/passwd')).rejects.toThrow();
    await expect(ipcMain.invoke('app:open-external', 'javascript:alert(1)')).rejects.toThrow();
  });

  it('openExternal с http/https проходит', async () => {
    const { ipcMain } = setup();
    await expect(
      ipcMain.invoke('app:open-external', 'https://example.com'),
    ).resolves.toBeUndefined();
  });

  it('app:load-layout и app:save-layout уходят в LayoutStore (кусок 2.2)', async () => {
    const { ipcMain, layoutStore } = setup();
    await ipcMain.invoke('app:load-layout', 'window');
    expect(layoutStore.load).toHaveBeenCalledWith('window');

    await ipcMain.invoke('app:save-layout', 'window', { a: 1 });
    expect(layoutStore.save).toHaveBeenCalledWith('window', { a: 1 });
  });

  it('app:remove-layout и app:retain-layouts уходят в LayoutStore (кусок 2.2)', async () => {
    const { ipcMain, layoutStore } = setup();
    await ipcMain.invoke('app:remove-layout', 'w-01');
    expect(layoutStore.remove).toHaveBeenCalledWith('w-01');

    await ipcMain.invoke('app:retain-layouts', ['w-01', 'w-02']);
    expect(layoutStore.retain).toHaveBeenCalledWith(['w-01', 'w-02']);
  });

  it('app:retain-layouts с не-строкой в списке отвергается', async () => {
    const { ipcMain, layoutStore } = setup();
    await expect(ipcMain.invoke('app:retain-layouts', ['w-01', 1])).rejects.toThrow();
    expect(layoutStore.retain).not.toHaveBeenCalled();
  });

  // Раунд исправлений 1, Important B: "__proto__"/"constructor"/"prototype" —
  // валидные строки по `typeof`, но ломают `filterWorks`/плоские объекты
  // ниже по цепочке (main/layout-store.ts) — канал обязан отвергать их сам,
  // как единственный слой с «проверкой аргументов» из сквозных правил.
  it('app:load-layout/app:save-layout/app:remove-layout отвергают "__proto__"/"constructor"/"prototype", пустую строку и слишком длинный ключ', async () => {
    const { ipcMain, layoutStore } = setup();
    const bad = ['__proto__', 'constructor', 'prototype', '', 'x'.repeat(4097)];

    for (const workKey of bad) {
      await expect(ipcMain.invoke('app:load-layout', workKey)).rejects.toThrow();
      await expect(ipcMain.invoke('app:save-layout', workKey, {})).rejects.toThrow();
      await expect(ipcMain.invoke('app:remove-layout', workKey)).rejects.toThrow();
    }
    expect(layoutStore.load).not.toHaveBeenCalled();
    expect(layoutStore.save).not.toHaveBeenCalled();
    expect(layoutStore.remove).not.toHaveBeenCalled();
  });

  it('app:retain-layouts отвергает массив с "__proto__"/"constructor"/"prototype"', async () => {
    const { ipcMain, layoutStore } = setup();
    await expect(ipcMain.invoke('app:retain-layouts', ['ok', '__proto__'])).rejects.toThrow();
    await expect(ipcMain.invoke('app:retain-layouts', ['constructor'])).rejects.toThrow();
    expect(layoutStore.retain).not.toHaveBeenCalled();
  });

  it('app:load-layout принимает обычный workKey и ключ ровно в 4096 символов', async () => {
    const { ipcMain, layoutStore } = setup();
    const maxLenKey = 'x'.repeat(4096);

    await ipcMain.invoke('app:load-layout', 'window');
    await ipcMain.invoke('app:load-layout', maxLenKey);

    expect(layoutStore.load).toHaveBeenCalledWith('window');
    expect(layoutStore.load).toHaveBeenCalledWith(maxLenKey);
  });

  // Тест 14 куска 2.2: раскладка больше лимита не должна доходить до рендерера
  // отказом — план требует тихого предупреждения в консоль main и успешного ответа.
  it('app:save-layout при LayoutTooLargeError пишет console.warn и отвечает успехом (тест 14)', async () => {
    const tooLarge = new LayoutTooLargeError('/tmp/layouts.json', 2_000_000, 1_000_000);
    const layoutStore: LayoutStore = {
      load: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockRejectedValue(tooLarge),
      remove: vi.fn().mockResolvedValue(undefined),
      retain: vi.fn().mockResolvedValue(undefined),
    };
    const { ipcMain } = setup({ layoutStore });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(ipcMain.invoke('app:save-layout', 'w-01', { huge: true })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(tooLarge.message));

    warnSpy.mockRestore();
  });

  it('app:save-layout пробрасывает прочие ошибки LayoutStore (не глотает их вслепую)', async () => {
    const layoutStore: LayoutStore = {
      load: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockRejectedValue(new Error('диск сломался')),
      remove: vi.fn().mockResolvedValue(undefined),
      retain: vi.fn().mockResolvedValue(undefined),
    };
    const { ipcMain } = setup({ layoutStore });

    await expect(ipcMain.invoke('app:save-layout', 'w-01', { a: 1 })).rejects.toThrow('диск сломался');
  });

  it('app:load-ui и app:save-ui уходят в UiStore (кусок 1.1)', async () => {
    const { ipcMain, uiStore } = setup();
    await ipcMain.invoke('app:load-ui');
    expect(uiStore.load).toHaveBeenCalled();

    await ipcMain.invoke('app:save-ui', { appearance: 'dark' });
    expect(uiStore.save).toHaveBeenCalledWith({ appearance: 'dark' });
  });

  // Тест 14 раунда исправлений (находка I3): `typeof [] === 'object'` — старая
  // проверка `typeof patch !== 'object' || patch === null` пропускала массивы.
  it('app:save-ui отвергает массив, null и не-объект (тест 14)', async () => {
    const { ipcMain } = setup();
    await expect(ipcMain.invoke('app:save-ui', [1, 2, 3])).rejects.toThrow();
    await expect(ipcMain.invoke('app:save-ui', null)).rejects.toThrow();
    await expect(ipcMain.invoke('app:save-ui', 'oops')).rejects.toThrow();
  });

  it('app:set-appearance меняет тему и пишет ui.json (спека 4.7)', async () => {
    const { ipcMain, uiStore, setAppearance } = setup();
    await ipcMain.invoke('app:set-appearance', 'dark');

    expect(setAppearance).toHaveBeenCalledWith('dark');
    expect(uiStore.save).toHaveBeenCalledWith({ appearance: 'dark' });
  });

  it('app:is-dark — синхронный ответ nativeTheme.shouldUseDarkColors (раунд main-r2, п. 1)', () => {
    const { ipcMain, isDark } = setup();
    const event: { returnValue?: unknown } = {};
    isDark.mockReturnValue(true);
    ipcMain.invokeWithEvent('app:is-dark', event);
    expect(event.returnValue).toBe(true);
    isDark.mockReturnValue(false);
    ipcMain.invokeWithEvent('app:is-dark', event);
    expect(event.returnValue).toBe(false);
  });

  it('app:titlebar-double-click зовёт обработчик (кусок 2.3)', () => {
    const { ipcMain, titlebarDoubleClick } = setup();
    ipcMain.invoke('app:titlebar-double-click');
    expect(titlebarDoubleClick).toHaveBeenCalled();
  });

  it('тест 11 куска 7.3a: app:dirty-buffers и app:close-answer — с отправителем; неверные аргументы молча отброшены', () => {
    const { ipcMain, setDirtyBuffers, answerClose } = setup();
    const sender = { id: 1 };
    ipcMain.invokeWithEvent('app:dirty-buffers', { sender }, 2);
    ipcMain.invokeWithEvent('app:dirty-buffers', { sender }, 0);
    for (const bad of [-1, 1.5, '2', null, Number.NaN, Number.POSITIVE_INFINITY]) ipcMain.invokeWithEvent('app:dirty-buffers', { sender }, bad);
    expect(setDirtyBuffers.mock.calls).toEqual([
      [sender, 2],
      [sender, 0],
    ]);
    ipcMain.invokeWithEvent('app:close-answer', { sender }, 'close');
    ipcMain.invokeWithEvent('app:close-answer', { sender }, 'cancel');
    for (const bad of ['save', '', 1, undefined]) ipcMain.invokeWithEvent('app:close-answer', { sender }, bad);
    expect(answerClose.mock.calls).toEqual([
      [sender, 'close'],
      [sender, 'cancel'],
    ]);
  });

  it('тест 14 куска 5.3: app:paste зовёт paste() у event.sender', () => {
    const { ipcMain } = setup();
    const paste = vi.fn();
    ipcMain.invokeWithEvent('app:paste', { sender: { paste } });
    expect(paste).toHaveBeenCalledTimes(1);
  });

  it('тест 9 куска 5.4: app:save-drop-image с clipboard зовёт saveDropImage, другой источник — отказ', async () => {
    const { ipcMain, saveDropImage } = setup();
    expect(await ipcMain.invoke('app:save-drop-image', 'clipboard')).toBe('/h/drops/a.png');
    expect(saveDropImage).toHaveBeenCalledTimes(1);

    saveDropImage.mockClear();
    for (const source of ['file', '/etc/passwd', undefined, 42]) {
      await expect(ipcMain.invoke('app:save-drop-image', source)).rejects.toSatisfy((error: unknown) => {
        expect(decodeIpcError(error).code).toBe('bad_request');
        return true;
      });
    }
    expect(saveDropImage).not.toHaveBeenCalled();
  });

  it('app:import-drop-image возвращает копию, а отказ передаёт окну без исходного пути вместо копии', async () => {
    const { ipcMain } = setup();
    const copy = vi.spyOn(drops, 'importDropImage').mockResolvedValue('/h/drops/copy.jpg');
    try {
      expect(await ipcMain.invoke('app:import-drop-image', '/external/image.jpg')).toBe('/h/drops/copy.jpg');
      expect(copy).toHaveBeenCalledWith('/external/image.jpg');
      copy.mockRejectedValue(new DropTooLargeError(MAX_DROP_IMAGE_BYTES + 1));
      await expect(ipcMain.invoke('app:import-drop-image', '/external/image.jpg')).rejects.toSatisfy((error: unknown) => {
        expect(decodeIpcError(error).code).toBe('drops:too-large');
        return true;
      });
    } finally {
      copy.mockRestore();
    }
  });

  it('app:image-thumbnail отдаёт путь из окна модулю миниатюр как есть и возвращает его ответ; сбой доходит с кодом failed', async () => {
    const { ipcMain, imageThumbnail } = setup();
    expect(await ipcMain.invoke('app:image-thumbnail', '/h/a b.png')).toBe('data:image/png;base64,AAAA');
    expect(imageThumbnail).toHaveBeenCalledWith('/h/a b.png', undefined);
    // Проверка пути — забота модуля: чужое значение доходит до него, а не отсекается каналом.
    imageThumbnail.mockResolvedValue(null);
    expect(await ipcMain.invoke('app:image-thumbnail', { path: '/etc/passwd' })).toBeNull();
    expect(imageThumbnail).toHaveBeenLastCalledWith({ path: '/etc/passwd' }, undefined);
    imageThumbnail.mockRejectedValue(new Error('boom'));
    await expect(ipcMain.invoke('app:image-thumbnail', '/h/a.png')).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error)).toEqual({ code: 'failed', message: 'boom' });
      return true;
    });
  });

  it('app:image-thumbnail передаёт и второй аргумент — сторону миниатюры; её проверка тоже забота модуля, канал значение не отсекает', async () => {
    const { ipcMain, imageThumbnail } = setup();
    expect(await ipcMain.invoke('app:image-thumbnail', '/h/shot.png', 1600)).toBe('data:image/png;base64,AAAA');
    expect(imageThumbnail).toHaveBeenLastCalledWith('/h/shot.png', 1600);
    for (const foreign of [99999, '1600', null, { px: 1600 }]) {
      await ipcMain.invoke('app:image-thumbnail', '/h/shot.png', foreign);
      expect(imageThumbnail).toHaveBeenLastCalledWith('/h/shot.png', foreign);
    }
  });

  it('app:choose-files зовёт chooseFiles и отдаёт список путей; отказ доходит с кодом failed', async () => {
    const { ipcMain, chooseFiles } = setup();
    expect(await ipcMain.invoke('app:choose-files')).toEqual(['/h/a.png']);
    expect(chooseFiles).toHaveBeenCalledTimes(1);
    chooseFiles.mockRejectedValue(new Error('диалог упал'));
    await expect(ipcMain.invoke('app:choose-files')).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error)).toEqual({ code: 'failed', message: 'диалог упал' });
      return true;
    });
  });

  it('тест 9 куска 5.4: отказ saveDropImage доходит с кодом failed', async () => {
    const { ipcMain, saveDropImage } = setup();
    saveDropImage.mockRejectedValue(new Error('EACCES'));
    await expect(ipcMain.invoke('app:save-drop-image', 'clipboard')).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error)).toEqual({ code: 'failed', message: 'EACCES' });
      return true;
    });
  });

  it('картинка больше 20 МБ: отказ saveDropImage доходит с кодом drops:too-large (fix-main-r1)', async () => {
    const { ipcMain, saveDropImage } = setup();
    saveDropImage.mockRejectedValue(new DropTooLargeError(MAX_DROP_IMAGE_BYTES + 1));
    await expect(ipcMain.invoke('app:save-drop-image', 'clipboard')).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error).code).toBe('drops:too-large');
      return true;
    });
  });

  it('app:set-appearance с неверным режимом отвергается', async () => {
    const { ipcMain, setAppearance } = setup();
    await expect(ipcMain.invoke('app:set-appearance', 'blue')).rejects.toThrow();
    expect(setAppearance).not.toHaveBeenCalled();
  });

  // Тест 14 раунда исправлений (находка I4): запись на диск должна случиться
  // ДО смены nativeTheme.themeSource — иначе при отказе записи окно уже
  // сменило тему в памяти, а ui.json остался со старой, и на следующем
  // перезапуске тема «откатится» без действия пользователя.
  it('app:set-appearance: падение uiStore.save отклоняет промис и не трогает тему (тест 14)', async () => {
    const failingUiStore: UiStore = {
      load: vi.fn().mockResolvedValue(DEFAULT_UI),
      save: vi.fn().mockRejectedValue(new Error('диск сломался')),
    };
    const { ipcMain, setAppearance } = setup({ uiStore: failingUiStore });

    await expect(ipcMain.invoke('app:set-appearance', 'dark')).rejects.toThrow('диск сломался');
    expect(setAppearance).not.toHaveBeenCalled();
  });

  // Тест 17 куска 3.4: «Reveal in Finder» — main сам сверяет работу со снимком хоста,
  // рендерер не может открыть в Finder произвольный путь.
  it('app:reveal-work существующей работы зовёт showItemInFolder(projectPath), чужой — not_found без вызова (тест 17 куска 3.4)', async () => {
    const { ipcMain, connection, showItemInFolder } = setup();
    const entry = { projectPath: '/tmp/proj', map: { work: { id: 'w-0001' } } };
    vi.mocked(connection.call).mockResolvedValue({ entries: [entry], branches: {} });

    await ipcMain.invoke('app:reveal-work', '/tmp/proj', 'w-0001');
    expect(connection.call).toHaveBeenCalledWith('works.list', {});
    expect(showItemInFolder).toHaveBeenCalledWith('/tmp/proj');

    showItemInFolder.mockClear();
    for (const args of [['/etc', 'w-0001'], ['/tmp/proj', 'w-9999'], [42, 'w-0001'], ['/tmp/proj', null]]) {
      await expect(ipcMain.invoke('app:reveal-work', ...args)).rejects.toSatisfy((error: unknown) => {
        expect(decodeIpcError(error).code).toBe('not_found');
        return true;
      });
    }
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('P4a main lookup uses the committed sync view instead of another global works.list RPC', async () => {
    const snapshotForLookup = vi.fn().mockResolvedValue({ entries: [{ projectPath: '/tmp/proj', map: { work: { id: 'w-0001' } } }], branches: {} });
    const { ipcMain, connection, showItemInFolder } = setup({ worksSync: { snapshotForLookup } });
    await ipcMain.invoke('app:reveal-work', '/tmp/proj', 'w-0001');
    expect(snapshotForLookup).toHaveBeenCalledTimes(1);
    expect(connection.call).not.toHaveBeenCalled();
    expect(showItemInFolder).toHaveBeenCalledWith('/tmp/proj');
  });
});

describe('озвучка помощника для настроек (S-del)', () => {
  it('app:assistant-voice-state отдаёт состояние службы; каналов каталога, скачивания и удаления весов больше нет', async () => {
    const { ipcMain } = setup();
    expect(await ipcMain.invoke('app:assistant-voice-state')).toEqual({ state: 'no-key' });
    for (const channel of ['voices', 'voice-models', 'voice-download', 'voice-cancel', 'voice-remove']) {
      expect(() => ipcMain.invoke(`app:assistant-${channel}`), channel).toThrow();
    }
  });
});

describe('app:save-diagnostics', () => {
  it('зовёт saveDiagnostics с { profile: false } и показывает файл в Finder', async () => {
    const { ipcMain, saveDiagnostics, showItemInFolder } = setup();

    const result = await ipcMain.invoke('app:save-diagnostics', { profile: false });

    expect(saveDiagnostics).toHaveBeenCalledWith({ profile: false });
    expect(showItemInFolder).toHaveBeenCalledWith('/h/Downloads/parley-diagnostics-20261016-123456.zip');
    expect(result).toEqual({ file: '/h/Downloads/parley-diagnostics-20261016-123456.zip', hostResponded: true });
  });

  it('без boolean profile — bad_request, сборка и Finder не зовутся', async () => {
    const { ipcMain, saveDiagnostics, showItemInFolder } = setup();

    for (const options of [undefined, null, {}, { profile: 'yes' }, { profile: 1 }, 'profile']) {
      await expect(ipcMain.invoke('app:save-diagnostics', options)).rejects.toSatisfy((error: unknown) => {
        expect(decodeIpcError(error).code).toBe('bad_request');
        return true;
      });
    }
    expect(saveDiagnostics).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('два одновременных вызова — одна сборка, оба получают один и тот же файл, Finder на каждый вызов', async () => {
    const { ipcMain, saveDiagnostics, showItemInFolder } = setup();
    let finish: (result: { file: string; hostResponded: boolean }) => void = () => {};
    saveDiagnostics.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));

    const first = ipcMain.invoke('app:save-diagnostics', { profile: false }) as Promise<unknown>;
    const second = ipcMain.invoke('app:save-diagnostics', { profile: true }) as Promise<unknown>;
    finish({ file: '/h/Downloads/one.zip', hostResponded: true });
    const [a, b] = await Promise.all([first, second]);

    expect(saveDiagnostics).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ file: '/h/Downloads/one.zip', hostResponded: true });
    expect(b).toEqual(a);
    expect(showItemInFolder).toHaveBeenCalledTimes(2);

    // После завершения следующий вызов снова запускает сборку.
    saveDiagnostics.mockResolvedValue({ file: '/h/Downloads/two.zip', hostResponded: true });
    await ipcMain.invoke('app:save-diagnostics', { profile: false });
    expect(saveDiagnostics).toHaveBeenCalledTimes(2);
  });

  it('сбой сборки доходит с кодом failed, Finder не зовётся', async () => {
    const { ipcMain, saveDiagnostics, showItemInFolder } = setup();
    saveDiagnostics.mockRejectedValue(new Error('ENOSPC'));

    await expect(ipcMain.invoke('app:save-diagnostics', { profile: true })).rejects.toSatisfy((error: unknown) => {
      expect(decodeIpcError(error).code).toBe('failed');
      return true;
    });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  /** Реестр корней, который отказывает всем путям и считает вопросы: архив лежит в Downloads, вне корней работ. */
  function deniedRoots(): { roots: RootsRegistry; insideAnyRoot: ReturnType<typeof vi.fn> } {
    const insideAnyRoot = vi.fn().mockResolvedValue(null);
    const roots = {
      resolve: vi.fn().mockRejectedValue(new FilesDeniedError('no roots')),
      locate: vi.fn().mockResolvedValue(null),
      insideAnyRoot,
      roots: vi.fn().mockReturnValue([]),
      expandHome: vi.fn((p: string) => p),
      rootPath: vi.fn(() => {
        throw new FilesDeniedError('no roots');
      }),
    } satisfies RootsRegistry;
    return { roots, insideAnyRoot };
  }

  it('путь сохранённого архива показывается в Finder напрямую, без корней', async () => {
    const { roots, insideAnyRoot } = deniedRoots();
    const { ipcMain, saveDiagnostics, showItemInFolder } = setup({ roots });
    const { file } = (await ipcMain.invoke('app:save-diagnostics', { profile: false })) as { file: string };
    expect(saveDiagnostics).toHaveBeenCalledTimes(1);
    showItemInFolder.mockClear();

    expect(await ipcMain.invoke('app:show-in-finder', file)).toBeUndefined();

    expect(showItemInFolder).toHaveBeenCalledTimes(1);
    expect(showItemInFolder).toHaveBeenCalledWith(file);
    expect(insideAnyRoot).not.toHaveBeenCalled();
  });

  it('несуществующий путь по-прежнему отказ files:denied, даже после сохранения архива; существующий вне корней показывается', async () => {
    const { roots } = deniedRoots();
    const { ipcMain, showItemInFolder } = setup({ roots });
    await ipcMain.invoke('app:save-diagnostics', { profile: false });
    showItemInFolder.mockClear();

    expect(await codeOf(ipcMain.invoke('app:show-in-finder', '/h/Downloads/other.zip'))).toBe('files:denied');
    expect(showItemInFolder).not.toHaveBeenCalled();
    // ⌘-клик по пути вне корней, 2026-10-31: показ в Finder ничего не запускает.
    expect(await ipcMain.invoke('app:show-in-finder', '/etc/hosts')).toBeUndefined();
    expect(showItemInFolder).toHaveBeenCalledWith('/etc/hosts');
  });
});

// Тесты 8 и 12 куска 4.3: `app:notify` принимает только `AppNote` и режет тексты до 200
// кодовых точек; `app:take-focus-target` отдаёт отложенную цель main.
describe('app:load-notes и app:save-notes (кусок 8.4a, тест 7)', () => {
  const WORK = '/tmp/proj w-0003';
  const valid: NotesFile = {
    version: 1,
    notes: [
      {
        id: '0a1b2c3d',
        path: 'src/a.ts',
        side: 'modified',
        startLine: 7,
        endLine: 7,
        body: 'note',
        createdAt: '2026-09-27T14:05:01.000Z',
        updatedAt: '2026-09-27T14:05:01.000Z',
        sentAt: null,
        sentTo: null,
        anchor: { text: 'x' },
        stale: false,
      },
    ],
  };
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'hh-ipc-notes-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function codeOf(promise: unknown): Promise<string> {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      return decodeIpcError(error).code;
    }
  }

  /** Все файлы под домом — рекурсивно: отказ не должен оставить ни одного, в том числе вне notes/. */
  async function filesUnder(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  }

  it('верные аргументы уходят в NotesStore туда и обратно', async () => {
    const { ipcMain } = setup({ notesStore: createNotesStore(home) });
    expect(await ipcMain.invoke('app:save-notes', WORK, 's-02', valid)).toBeUndefined();
    expect(await ipcMain.invoke('app:load-notes', WORK, 's-02')).toEqual({ file: valid, corruptedTo: null });
  });

  it('sessionId ../x, s-1/../../x и S-01 → bad_request, файлов нет нигде', async () => {
    const { ipcMain } = setup({ notesStore: createNotesStore(path.join(home, 'h')) });
    for (const sessionId of ['../x', 's-1/../../x', 'S-01', 42, undefined]) {
      expect(await codeOf(ipcMain.invoke('app:load-notes', WORK, sessionId)), String(sessionId)).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('app:save-notes', WORK, sessionId, valid)), String(sessionId)).toBe('bad_request');
    }
    expect(await filesUnder(home)).toEqual([]);
  });

  it('workKey __proto__ и длиной 4097 → bad_request, стор не зовётся', async () => {
    const { ipcMain, notesStore } = setup();
    for (const workKey of ['__proto__', 'k'.repeat(4097), '', 7]) {
      expect(await codeOf(ipcMain.invoke('app:load-notes', workKey, 's-01'))).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('app:save-notes', workKey, 's-01', valid))).toBe('bad_request');
    }
    expect(notesStore.load).not.toHaveBeenCalled();
    expect(notesStore.save).not.toHaveBeenCalled();
  });

  it('заметка без body, body из 4001 символа и 1001 заметка → bad_request, файл не записан', async () => {
    const { ipcMain } = setup({ notesStore: createNotesStore(home) });
    const [one] = valid.notes;
    if (one === undefined) throw new Error('нет заметки');
    const withoutBody: Record<string, unknown> = { ...one };
    delete withoutBody.body;
    const bad: unknown[] = [
      { version: 1, notes: [withoutBody] },
      { version: 1, notes: [{ ...one, body: 'b'.repeat(4001) }] },
      { version: 1, notes: Array.from({ length: 1001 }, () => one) },
      null,
      'x',
    ];
    for (const notes of bad) {
      expect(await codeOf(ipcMain.invoke('app:save-notes', WORK, 's-01', notes))).toBe('bad_request');
    }
    expect(await filesUnder(home)).toEqual([]);
  });
});

describe('registerIpc — app:notify и app:take-focus-target (кусок 4.3)', () => {
  const target = { kind: 'session', ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-02' } };
  const note = { title: 'Redesign · S02 executor — needs you', body: 'task', tag: 'session:x', target, silent: false };

  it('верный AppNote доходит до showNotification как есть', () => {
    const { ipcMain, showNotification } = setup();
    ipcMain.invoke('app:notify', note);
    expect(showNotification).toHaveBeenCalledWith(note);
  });

  it('цели почты и комнаты — тоже верная форма', () => {
    const { ipcMain, showNotification } = setup();
    ipcMain.invoke('app:notify', { ...note, target: { kind: 'mail', projectPath: '/tmp/p', workId: 'w-01' } });
    ipcMain.invoke('app:notify', { ...note, target: { kind: 'room', projectPath: '/tmp/p', workId: 'w-01', roomId: 'r-1' } });
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it('цель-сессия с cardId-строкой — верная форма; cardId не строка или с NUL — отказ', () => {
    const { ipcMain, showNotification } = setup();
    const withCard = { ...note, target: { ...target, cardId: 'perm:1' } };
    ipcMain.invoke('app:notify', withCard);
    expect(showNotification).toHaveBeenCalledWith(withCard);
    showNotification.mockClear();
    ipcMain.invoke('app:notify', { ...note, target: { ...target, cardId: 7 } });
    ipcMain.invoke('app:notify', { ...note, target: { ...target, cardId: 'a\0b' } });
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('title из 201 эмодзи — показано ровно 200 кодовых точек, последняя «…», суррогаты целы', () => {
    const { ipcMain, showNotification } = setup();
    ipcMain.invoke('app:notify', { ...note, title: '😀'.repeat(201), body: '😀'.repeat(201) });
    const shown = showNotification.mock.calls[0]?.[0] as { title: string; body: string };
    for (const text of [shown.title, shown.body]) {
      const points = Array.from(text);
      expect(points).toHaveLength(200);
      expect(points[199]).toBe('…');
      expect(points.slice(0, 199).every((point) => point === '😀')).toBe(true);
    }
  });

  it.each([
    ['target чужой формы', { ...note, target: { kind: 'session', ref: { projectPath: '/tmp/p' } } }],
    ['target неизвестного вида', { ...note, target: { kind: 'browser', url: 'https://x' } }],
    ['комната без roomId', { ...note, target: { kind: 'room', projectPath: '/tmp/p', workId: 'w-01' } }],
    ["silent: 'yes'", { ...note, silent: 'yes' }],
    ['tag: 1', { ...note, tag: 1 }],
    ['title не строка', { ...note, title: null }],
    ['не объект', 'note'],
    ['null', null],
  ])('%s — отказ, showNotification не зван', (_name, bad) => {
    const { ipcMain, showNotification } = setup();
    ipcMain.invoke('app:notify', bad);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('app:take-focus-target отдаёт отложенную цель, повтор — null', async () => {
    const { ipcMain, takeFocusTarget } = setup();
    takeFocusTarget.mockReturnValueOnce(target).mockReturnValueOnce(null);
    await expect(ipcMain.invoke('app:take-focus-target')).resolves.toEqual(target);
    await expect(ipcMain.invoke('app:take-focus-target')).resolves.toBeNull();
  });
});

describe('host:call от острова', () => {
  const island = { id: 99 };
  const options = { isIslandSender: (sender: unknown) => sender === island };
  const REF = { projectPath: '/p', workId: 'w-1', sessionId: 's-01' };
  const at = '2026-10-26T10:00:00.000Z';
  const progress = { revision: 1, availability: 'available', current: null, recent: [], truncated: false };

  it('admits mail only from registered main frames and bounds pending calls across both surfaces', async () => {
    const { ipcMain, connection } = setup(options);
    const channels = new EventEmitter();
    const contents = [island, { id: 100 }, { id: 101 }].map(value => Object.assign(new EventEmitter(), value, { mainFrame: {}, send: vi.fn() }));
    const windows = contents.map(webContents => Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }));
    const sync = { retry: vi.fn() } as unknown as import('./works-sync.js').DesktopWorksSync;
    const dispose = windows.map((window, index) => bindWorksSyncWindow(channels as IpcMain, window as unknown as BrowserWindow, sync, index === 0));
    const pending: Array<{ resolve(value: unknown): void; reject(error: Error): void }> = [];
    vi.mocked(connection.call).mockImplementation(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    const params = { projectPath: '/p', workId: 'w-1', cursor: 'mail-cursor' };
    const invoke = (index: number, frame = contents[index]!.mainFrame) => ipcMain.invokeWithEvent('host:call',
      { sender: contents[index], senderFrame: frame }, 'works.mailState', params) as Promise<unknown>;
    try {
      await expect(ipcMain.invoke('host:call', 'works.mailState', params)).rejects.toBeTruthy();
      await expect(invoke(0, {})).rejects.toBeTruthy();
      const a = invoke(0), b = invoke(1);
      expect(await invoke(0)).toEqual({ kind: 'mail-unavailable', reason: 'busy' });
      expect(await invoke(2)).toEqual({ kind: 'mail-unavailable', reason: 'busy' });
      expect(connection.call).toHaveBeenCalledTimes(2);
      // Reload/reset and sender destruction cannot release ownership of an unresolved RPC.
      contents[0]!.emit('did-start-navigation', {}, 'about:blank', false, true);
      expect(await invoke(0)).toEqual({ kind: 'mail-unavailable', reason: 'busy' });
      contents[0]!.emit('destroyed');
      const ended = a.catch(error => error);
      await expect(invoke(0)).rejects.toBeTruthy();
      expect(await invoke(2)).toEqual({ kind: 'mail-unavailable', reason: 'busy' });
      pending[0]!.resolve({ kind: 'mail-unavailable', reason: 'retry' });
      expect(await ended).toBeInstanceOf(Error);
      const c = invoke(2);
      expect(connection.call).toHaveBeenCalledTimes(3);
      pending[1]!.reject(new Error('connection lost'));
      pending[2]!.resolve({ kind: 'mail-unavailable', reason: 'retry' });
      await expect(b).rejects.toBeTruthy();
      await expect(c).resolves.toEqual({ kind: 'mail-unavailable', reason: 'retry' });
      await expect(ipcMain.invokeWithEvent('host:call', { sender: island }, 'works.sync', { base: 0 })).rejects.toBeTruthy();
      expect(connection.call).not.toHaveBeenCalledWith('works.sync', expect.anything());
    } finally { dispose.forEach(fn => fn()); }
  });

  it('routes trusted retry through main-owned disconnected recovery while normal structural retry stays unchanged', async () => {
    const channels = new EventEmitter();
    const contents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
    const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
    const sync = { retry: vi.fn() } as unknown as import('./works-sync.js').DesktopWorksSync;
    const recovery = vi.fn<() => Promise<void> | null>(() => Promise.reject(new Error('failed handshake')));
    const dispose = bindWorksSyncWindow(channels as IpcMain, window as unknown as BrowserWindow, sync, false, recovery);
    try {
      const event = { sender: contents, senderFrame: contents.mainFrame };
      channels.emit('works-sync:retry', { ...event, senderFrame: {} });
      expect(recovery).not.toHaveBeenCalled();
      channels.emit('works-sync:retry', event);
      await Promise.resolve();
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(sync.retry).not.toHaveBeenCalled();
      recovery.mockReturnValue(null);
      channels.emit('works-sync:retry', event);
      expect(sync.retry).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  });

  it('progress строго валидирует params/result и ограничивает каждый sender интервалом 250ms', async () => {
    vi.useFakeTimers();
    try {
      const other = { id: 100 };
      const { ipcMain, connection } = setup({ isIslandSender: (sender) => sender === island || sender === other });
      vi.mocked(connection.call).mockResolvedValue(progress);
      const invoke = (sender: object, params: unknown = { ref: REF }) => ipcMain.invokeWithEvent('host:call', { sender }, 'feed.progress', params);
      await expect(invoke(island, { ref: REF, extra: 'SECRET' })).rejects.toSatisfy((error: unknown) => decodeIpcError(error).code === 'bad_request');
      expect(connection.call).not.toHaveBeenCalled();
      expect(await invoke(island)).toEqual(progress);
      await expect(invoke(island)).rejects.toSatisfy((error: unknown) => {
        const info = decodeIpcError(error);
        return info.code === 'conflict' && info.data?.reason === 'island-progress-rate-limit' && info.data?.retryAfterMs === 250;
      });
      expect(await invoke(other)).toEqual(progress);
      await vi.advanceTimersByTimeAsync(249);
      await expect(invoke(island)).rejects.toBeTruthy();
      await vi.advanceTimersByTimeAsync(1);
      vi.mocked(connection.call).mockResolvedValue({ ...progress, command: 'SECRET-command' });
      await expect(invoke(island)).rejects.toSatisfy((error: unknown) => !String(error).includes('SECRET') && decodeIpcError(error).code === 'failed');
      await vi.advanceTimersByTimeAsync(250);
      vi.mocked(connection.call).mockRejectedValue(new HostError('failed', 'SECRET-source-error'));
      await expect(invoke(island)).rejects.toSatisfy((error: unknown) => !String(error).includes('SECRET'));
    } finally { vi.useRealTimers(); }
  });

  it.each([{ ref: null }, { ref: { ...REF, sessionId: '' } }, { ref: REF, agentId: 'child' }])('progress invalid params не доходят до хоста: %j', async (params) => {
    const { ipcMain, connection } = setup(options);
    await expect(ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.progress', params)).rejects.toSatisfy((error: unknown) => decodeIpcError(error).code === 'bad_request');
    expect(connection.call).not.toHaveBeenCalled();
  });

  it.each(['conflict', 'unknown_method'])('progress сохраняет безопасный %s код без raw ошибки', async (code) => {
    const { ipcMain, connection } = setup(options);
    vi.mocked(connection.call).mockRejectedValue(new HostError(code, 'SECRET-source', {
      reason: 'island-progress-rate-limit', retryAfterMs: 125, command: 'SECRET-command',
    }));
    await expect(ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.progress', { ref: REF })).rejects.toSatisfy((error: unknown) => {
      const info = decodeIpcError(error);
      return info.code === code && !String(error).includes('SECRET') &&
        (code !== 'conflict' || JSON.stringify(info.data) === JSON.stringify({ reason: 'island-progress-rate-limit', retryAfterMs: 125 }));
    });
  });
  const text = (id: string): FeedItem => ({ id, at, kind: 'text', messageId: null, text: id, streaming: false });
  const prompt = (id: string): FeedItem => ({ id, at, kind: 'prompt', text: id, images: 0 });
  const card = (kind: FeedCard['kind'], id: string, state: FeedCard['state'] = 'pending'): FeedCard => {
    const base = { id, at, cardId: id, state, toolUseId: null, toolName: kind, toolInput: {} };
    if (kind === 'permission') return { ...base, kind, suggestions: [], notified: false };
    if (kind === 'question') return { ...base, kind, questions: [{ question: 'Which?', header: null, multiSelect: false, options: [] }] };
    return { ...base, kind, plan: 'Plan', planFilePath: null };
  };
  const snapshot = (items: FeedItem[]) => ({ items, revision: 7, schemaVersion: 3, mode: 'default', decisions: 'terminal' as const });

  it('остров зовёт методы белого списка', async () => {
    const { ipcMain, connection } = setup(options);
    vi.mocked(connection.call).mockResolvedValue(snapshot([]));
    await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' });
    expect(connection.call).toHaveBeenCalledWith('feed.snapshot', { ref: REF, scope: 'attention' });
  });

  it.each([
    { ref: REF },
    { ref: REF, scope: 'full' },
    { ref: REF, scope: 'attention', agentId: 'child' },
    { ref: REF, scope: 'attention', agentId: undefined },
    { ref: REF, scope: 'attention', limit: 1 },
    { ref: REF, scope: 'attention', extra: true },
    { scope: 'attention' },
    { ref: null, scope: 'attention' },
    { ref: { ...REF, projectPath: 7 }, scope: 'attention' },
    { ref: { projectPath: '/p', workId: 'w-1' }, scope: 'attention' },
    null,
    [],
  ])('island snapshot отклоняет неправильные параметры до вызова хоста: %j', async (params) => {
    const { ipcMain, connection } = setup(options);
    await expect(ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', params)).rejects.toSatisfy(
      (error: unknown) => decodeIpcError(error).code === 'bad_request',
    );
    expect(connection.call).not.toHaveBeenCalled();
  });

  it('island snapshot использует существующий sessionRef parser', async () => {
    const { ipcMain, connection } = setup(options);
    vi.mocked(connection.call).mockResolvedValue(snapshot([]));
    await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: { ...REF, extra: 'stripped' }, scope: 'attention' });
    expect(connection.call).toHaveBeenCalledWith('feed.snapshot', { ref: REF, scope: 'attention' });
  });

  it('legacy full snapshot остров получает как все pending и только последний text после последнего prompt', async () => {
    const permission = card('permission', 'permission');
    const question = card('question', 'question');
    const plan = card('plan', 'plan');
    const reply = text('latest-answer');
    const full = snapshot([
      prompt('old-private-prompt'), text('old-answer'), permission, question, prompt('current-private-prompt'),
      text('partial-answer'), { id: 'private-tool', at, kind: 'tool', toolUseId: 'tool-1', name: 'Read', input: { path: '/private/old-file' }, status: 'done' },
      card('permission', 'settled', 'allowed'), plan, reply,
    ]);
    const originalItems = [...full.items];
    const { ipcMain, connection } = setup(options);
    vi.mocked(connection.call).mockResolvedValue(full);
    expect(await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' }))
      .toEqual({ ...full, items: [permission, question, plan, reply] });
    expect(full.items).toEqual(originalItems);
  });

  it('island snapshot без prompt оставляет последний text, пустой новый ход не берёт text прежнего хода', async () => {
    const pending = card('permission', 'permission');
    const { ipcMain, connection } = setup(options);
    vi.mocked(connection.call).mockResolvedValueOnce(snapshot([text('old'), pending, text('last')]))
      .mockResolvedValueOnce(snapshot([text('old'), prompt('new-private-prompt'), pending]));
    expect(await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' }))
      .toEqual(snapshot([pending, text('last')]));
    expect(await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' }))
      .toEqual(snapshot([pending]));
  });

  it('уже урезанный attention snapshot и пустая очередь проходят без потери metadata', async () => {
    const { ipcMain, connection } = setup(options);
    const attention = snapshot([card('plan', 'plan'), text('reply')]);
    vi.mocked(connection.call).mockResolvedValueOnce(attention).mockResolvedValueOnce(snapshot([]));
    expect(await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' })).toEqual(attention);
    expect(await ipcMain.invokeWithEvent('host:call', { sender: island }, 'feed.snapshot', { ref: REF, scope: 'attention' })).toEqual(snapshot([]));
  });

  it.each([undefined, 'attention'] as const)('Chat snapshot scope=%s сохраняет исходные параметры и полный ответ', async (scope) => {
    const { ipcMain, connection } = setup(options);
    const full = snapshot([prompt('private-prompt'), text('first'), text('last')]);
    const params = { ref: REF, agentId: 'child', ...(scope === undefined ? {} : { scope }) };
    vi.mocked(connection.call).mockResolvedValue(full);
    expect(await ipcMain.invokeWithEvent('host:call', { sender: { id: 1 } }, 'feed.snapshot', params)).toBe(full);
    expect(connection.call).toHaveBeenCalledWith('feed.snapshot', params);
  });

  it('прочие методы острову отказаны, хост их не видит', async () => {
    const { ipcMain, connection } = setup(options);
    await expect(ipcMain.invokeWithEvent('host:call', { sender: island }, 'host.shutdown', {})).rejects.toBeTruthy();
    expect(connection.call).not.toHaveBeenCalled();
  });

  it('главное окно зовёт что угодно, как раньше', async () => {
    const { ipcMain, connection } = setup(options);
    await ipcMain.invokeWithEvent('host:call', { sender: { id: 1 } }, 'host.shutdown', {});
    expect(connection.call).toHaveBeenCalledWith('host.shutdown', {});
  });

  it('app:island-active отвечает синхронно тем, что знает main', () => {
    const event: { returnValue?: unknown } = {};
    const { ipcMain } = setup({ islandActive: () => true });
    ipcMain.invokeWithEvent('app:island-active', event);
    expect(event.returnValue).toBe(true);
  });

  it('app:island-active без опции islandActive — false', () => {
    const event: { returnValue?: unknown } = {};
    const { ipcMain } = setup();
    ipcMain.invokeWithEvent('app:island-active', event);
    expect(event.returnValue).toBe(false);
  });

  it('host:notify от острова тихо отбрасывается, от главного окна уходит в хост', () => {
    const { ipcMain, connection } = setup(options);
    ipcMain.invokeWithEvent('host:notify', { sender: island }, 'pty.input', { ref: REF, data: 'x' });
    expect(connection.notify).not.toHaveBeenCalled();
    ipcMain.invokeWithEvent('host:notify', { sender: { id: 1 } }, 'pty.input', { ref: REF, data: 'ls' });
    expect(connection.notify).toHaveBeenCalledWith('pty.input', { ref: REF, data: 'ls' });
  });
});

describe('registerIpc — app:version (хост другой сборки, 0.2.0)', () => {
  it('отдаёт версию окна, с которой main собрал регистрацию', async () => {
    const { ipcMain } = setup();
    await expect(ipcMain.invoke('app:version')).resolves.toBe('0.2.0-test');
  });

  it('несобранное окно (pnpm dev, E2E) — null: версия Electron там не версия Parley, сверять нечего', async () => {
    const { ipcMain } = setup({ appVersion: null });
    await expect(ipcMain.invoke('app:version')).resolves.toBeNull();
  });
});

describe('registerIpc — app:about-info', () => {
  it('отдаёт то, что вернула опция', async () => {
    const info: AboutInfo = { ...ABOUT_INFO, version: null, commit: null, dirty: true };
    const { ipcMain } = setup({ aboutInfo: info });
    await expect(ipcMain.invoke('app:about-info')).resolves.toEqual(info);
  });
});

describe('registerIpc — app:check-for-updates', () => {
  it('отдаёт итог опции', async () => {
    const result: UpdateCheckResult = { kind: 'available', latest: '0.38.0', checkedAt: 5 };
    const { ipcMain } = setup({ checkForUpdates: async () => result });
    await expect(ipcMain.invoke('app:check-for-updates')).resolves.toEqual(result);
  });
});

describe('registerIpc — самообновление (спека self-update §5.1)', () => {
  const available = {
    phase: 'available',
    version: '0.2.0',
    url: 'https://github.com/Kalmbik61/Parley/releases/tag/v0.2.0',
    canInstall: true,
  };

  it('app:get-update-state отдаёт текущее состояние установщика', async () => {
    const { ipcMain, getUpdateState } = setup();
    getUpdateState.mockReturnValueOnce(available).mockReturnValueOnce({ phase: 'idle' });

    await expect(ipcMain.invoke('app:get-update-state')).resolves.toEqual(available);
    await expect(ipcMain.invoke('app:get-update-state')).resolves.toEqual({ phase: 'idle' });
    expect(getUpdateState).toHaveBeenCalledTimes(2);
  });

  it('SU-08: download, cancel и install зовут установщик без параметров, что бы ни прислало окно', async () => {
    const { ipcMain, downloadUpdate, cancelUpdateDownload, installUpdate } = setup();

    await ipcMain.invoke('app:download-update', '9.9.9', '/etc/passwd');
    await ipcMain.invoke('app:cancel-update-download', { version: '9.9.9' });
    await ipcMain.invoke('app:install-update', 'https://evil.example/a.zip');

    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(downloadUpdate).toHaveBeenCalledWith();
    expect(cancelUpdateDownload).toHaveBeenCalledTimes(1);
    expect(cancelUpdateDownload).toHaveBeenCalledWith();
    expect(installUpdate).toHaveBeenCalledTimes(1);
    expect(installUpdate).toHaveBeenCalledWith();
  });

  it('app:take-update-result отдаёт итог из main без параметров; пусто — null', async () => {
    const { ipcMain, takeUpdateResult } = setup();
    takeUpdateResult.mockReturnValueOnce({ kind: 'updated', version: '0.2.0' }).mockReturnValueOnce(null);

    await expect(ipcMain.invoke('app:take-update-result', 'x')).resolves.toEqual({ kind: 'updated', version: '0.2.0' });
    await expect(ipcMain.invoke('app:take-update-result')).resolves.toBeNull();
    expect(takeUpdateResult).toHaveBeenNthCalledWith(1);
    expect(takeUpdateResult).toHaveBeenNthCalledWith(2);
  });

  it('отказ установщика — код failed, как у прочих каналов', async () => {
    const { ipcMain, downloadUpdate } = setup();
    downloadUpdate.mockRejectedValueOnce(new Error('boom'));

    expect(await codeOf(ipcMain.invoke('app:download-update'))).toBe('failed');
  });

  it('app:save-ui после записи зовёт onUiSaved (включённая проверка версии идёт сразу); без записи — не зовёт', async () => {
    const order: string[] = [];
    const uiStore: UiStore = {
      load: vi.fn().mockResolvedValue(DEFAULT_UI),
      save: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push('save');
          return DEFAULT_UI;
        })
        .mockRejectedValueOnce(new Error('диск сломался')),
    };
    const onUiSaved = vi.fn(() => order.push('onUiSaved'));
    const { ipcMain } = setup({ uiStore, onUiSaved });

    await ipcMain.invoke('app:save-ui', { checkForUpdates: true });
    expect(order).toEqual(['save', 'onUiSaved']);

    await expect(ipcMain.invoke('app:save-ui', { checkForUpdates: false })).rejects.toThrow('диск сломался');
    await expect(ipcMain.invoke('app:save-ui', [1])).rejects.toThrow();
    expect(onUiSaved).toHaveBeenCalledTimes(1);
  });

  it('app:save-ui пропускает ключи проверки версии как есть: слияние и нормализацию делает UiStore', async () => {
    const { ipcMain, uiStore } = setup();

    await ipcMain.invoke('app:save-ui', { checkForUpdates: false });
    await ipcMain.invoke('app:save-ui', { dismissedUpdate: '0.2.0' });

    expect(uiStore.save).toHaveBeenNthCalledWith(1, { checkForUpdates: false });
    expect(uiStore.save).toHaveBeenNthCalledWith(2, { dismissedUpdate: '0.2.0' });
  });
});

/** Код ошибки канала, как его прочтёт рендерер; `resolved` — канал ответил успехом. */
async function errorOf(promise: unknown): Promise<IpcErrorInfo> {
  try {
    await promise;
  } catch (error) {
    return decodeIpcError(error);
  }
  throw new Error('resolved');
}

async function codeOf(promise: unknown): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return decodeIpcError(error).code;
  }
  return 'resolved';
}

describe('withIpcError (кусок 5.2, тест 15)', () => {
  it('FilesDeniedError → files:denied, HostError — свой код, прочее — failed', async () => {
    expect(await codeOf(withIpcError(() => Promise.reject(new FilesDeniedError('outside')))({}))).toBe('files:denied');
    expect(await codeOf(withIpcError(() => Promise.reject(new HostError('not_found', 'x')))({}))).toBe('not_found');
    expect(await codeOf(withIpcError(() => Promise.reject(new Error('boom')))({}))).toBe('failed');
    expect(await codeOf(withIpcError(() => {
      throw new FilesDeniedError('sync');
    })({}))).toBe('files:denied');
  });

  it('HostError.data доходит до decodeIpcError (кусок 8.2a, тест 7); без data — поля нет', async () => {
    const withData = await errorOf(withIpcError(() => Promise.reject(new HostError('bad_request', 'm', { reason: 'not-a-repo' })))({}));
    expect(withData.code).toBe('bad_request');
    expect(withData.data?.['reason']).toBe('not-a-repo');
    const without = await errorOf(withIpcError(() => Promise.reject(new HostError('not_found', 'x')))({}));
    expect(without).toEqual({ code: 'not_found', message: 'x' });
    expect('data' in without).toBe(false);
  });
});

describe('withIpcError — причина ошибки хоста (lane-r5, п. 1)', () => {
  // Слияние с 8.2a: одна форма — причина едет в `data.reason`, отдельного поля `reason` нет;
  // не строку отбрасывает потребитель (`store/works.ts`, тест там же).
  it('HostError с data.reason — причина доезжает до рендерера в data; поля reason вне data нет', async () => {
    const decode = async (promise: unknown): Promise<unknown> => {
      try {
        await promise;
      } catch (error) {
        return decodeIpcError(error);
      }
      return null;
    };
    const unreadable = new HostError('internal', 'работы не прочитаны', { reason: 'works-unreadable' });
    expect(await decode(withIpcError(() => Promise.reject(unreadable))({}))).toEqual({
      code: 'internal',
      message: 'работы не прочитаны',
      data: { reason: 'works-unreadable' },
    });
    const odd = await decode(withIpcError(() => Promise.reject(new HostError('internal', 'x', { reason: 7 })))({}));
    expect(odd).not.toHaveProperty('reason');
    expect(odd).toMatchObject({ data: { reason: 7 } });
  });
});

describe('app:open-path и app:show-in-finder (кусок 5.2, тест 13)', () => {
  let dir = '';
  let project = '';
  let other = '';
  let roots: RootsRegistry;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'parley-openpath-'));
    project = path.join(dir, 'home', 'proj');
    other = path.join(dir, 'other');
    await mkdir(project, { recursive: true });
    await mkdir(other);
    const snapshot = {
      branches: {},
      entries: [
        { projectPath: project, map: { work: { id: 'w-1' }, sessions: [] } },
        { projectPath: other, map: { work: { id: 'w-2' }, sessions: [] } },
      ],
    } as unknown as WorksSnapshot;
    roots = createRootsRegistry(
      {
        list: async () => snapshot,
        onChange: () => () => {},
        onConnected: (listener) => {
          listener();
          return () => {};
        },
      },
      { home: path.join(dir, 'home') },
    );
    await vi.waitFor(() => expect(roots.roots(workKey(other, 'w-2'))).toHaveLength(1));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('.command в корне — showItemInFolder, openPath не вызван, ответ revealed', async () => {
    const script = path.join(project, 'run.command');
    await writeFile(script, 'echo hi');
    const { ipcMain, openPath, showItemInFolder } = setup({ roots });
    expect(await ipcMain.invoke('app:open-path', script)).toBe('revealed');
    expect(showItemInFolder).toHaveBeenCalledWith(script);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('симлинк link.txt → a.txt (0644) — openPath: права по ссылке (stat), а не у самой ссылки', async () => {
    await writeFile(path.join(project, 'a.txt'), 'a');
    await chmod(path.join(project, 'a.txt'), 0o644);
    await symlink('a.txt', path.join(project, 'link.txt'));
    const { ipcMain, openPath, showItemInFolder } = setup({ roots });
    expect(await ipcMain.invoke('app:open-path', path.join(project, 'link.txt'))).toBe('opened');
    expect(openPath).toHaveBeenCalledWith(path.join(await realpath(project), 'a.txt'));
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('~/… внутри корня раскрыт по подставному дому и открыт; путь в корне другой работы — открыт', async () => {
    await writeFile(path.join(project, 'report.pdf'), '%PDF');
    await writeFile(path.join(other, 'notes.md'), '#');
    const { ipcMain, openPath } = setup({ roots });
    expect(await ipcMain.invoke('app:open-path', '~/proj/report.pdf')).toBe('opened');
    expect(openPath).toHaveBeenLastCalledWith(path.join(await realpath(project), 'report.pdf'));
    expect(await ipcMain.invoke('app:open-path', path.join(other, 'notes.md'))).toBe('opened');
    expect(openPath).toHaveBeenLastCalledWith(path.join(await realpath(other), 'notes.md'));
  });

  /**
   * TOCTOU (раунд исправлений 1): файл подменяется между первой проверкой и открытием.
   * Подмена — во втором вызове insideAnyRoot, то есть в повторной проверке перед openPath.
   */
  const swapOnRecheck = (swap: () => Promise<void>): RootsRegistry => {
    let calls = 0;
    return {
      ...roots,
      insideAnyRoot: async (absPath) => {
        calls += 1;
        if (calls === 2) await swap();
        return roots.insideAnyRoot(absPath);
      },
    };
  };

  it('файл подменён симлинком наружу между проверкой и открытием — reveal, openPath не вызван', async () => {
    const target = path.join(project, 'report.pdf');
    await writeFile(target, '%PDF');
    const { ipcMain, openPath, showItemInFolder } = setup({
      roots: swapOnRecheck(async () => {
        await rm(target);
        await symlink('/etc/hosts', target);
      }),
    });
    expect(await ipcMain.invoke('app:open-path', target)).toBe('revealed');
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).toHaveBeenCalledWith(target);
  });

  it('файл подменён другим файлом того же имени (другой inode) — reveal', async () => {
    const target = path.join(project, 'report.pdf');
    await writeFile(target, '%PDF');
    const { ipcMain, openPath, showItemInFolder } = setup({
      roots: swapOnRecheck(async () => {
        await rm(target);
        await writeFile(path.join(project, 'other.pdf'), '%PDF-2');
        await writeFile(target, '%PDF-3');
      }),
    });
    expect(await ipcMain.invoke('app:open-path', target)).toBe('revealed');
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).toHaveBeenCalledWith(target);
  });

  it('непустой ответ shell.openPath — ошибка failed', async () => {
    await writeFile(path.join(project, 'a.txt'), 'a');
    const { ipcMain, openPath } = setup({ roots });
    openPath.mockResolvedValueOnce('No application knows how to open');
    expect(await codeOf(ipcMain.invoke('app:open-path', path.join(project, 'a.txt')))).toBe('failed');
  });

  it('openPath вне корней — files:denied; showInFinder вне корней (2026-10-31) показывает существующий путь, внутри корня — с раскрытым', async () => {
    await writeFile(path.join(dir, 'outside.txt'), '');
    await writeFile(path.join(project, 'a.txt'), '');
    const { ipcMain, openPath, showItemInFolder } = setup({ roots });
    expect(await codeOf(ipcMain.invoke('app:open-path', path.join(dir, 'outside.txt')))).toBe('files:denied');
    expect(await codeOf(ipcMain.invoke('app:open-path', '/etc/hosts'))).toBe('files:denied');
    expect(await codeOf(ipcMain.invoke('app:show-in-finder', path.join(dir, 'missing.txt')))).toBe('files:denied');
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(await ipcMain.invoke('app:show-in-finder', path.join(dir, 'outside.txt'))).toBeUndefined();
    expect(showItemInFolder).toHaveBeenCalledWith(path.join(dir, 'outside.txt'));
    showItemInFolder.mockClear();

    expect(await ipcMain.invoke('app:show-in-finder', '~/proj/a.txt')).toBeUndefined();
    expect(showItemInFolder).toHaveBeenCalledWith(path.join(project, 'a.txt'));
  });

  it('не-строка и NUL — отказ до диска (тест 14)', async () => {
    const { ipcMain, openPath, showItemInFolder } = setup({ roots });
    for (const value of [42, null, ['/a'], { path: '/a' }, '/a\0b']) {
      expect(await codeOf(ipcMain.invoke('app:open-path', value))).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('app:show-in-finder', value))).toBe('bad_request');
    }
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});

describe('мост browser:* (тест 8 куска 9.1)', () => {
  const codeOf = async (promise: unknown): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return decodeIpcError(error).code;
    }
    return 'resolved';
  };

  function browserSetup() {
    const window = fakeBrowserContents(1, 'window');
    const guest = fakeBrowserContents(7, 'webview');
    const foreignGuest = fakeBrowserContents(8, 'webview', otherSession);
    const deadGuest = fakeBrowserContents(9, 'webview');
    deadGuest.isDestroyed.mockReturnValue(true);
    const { ipcMain } = setup({
      webContents: new Map<number, unknown>([
        [1, window],
        [7, guest],
        [8, foreignGuest],
        [9, deadGuest],
      ]),
    });
    return { ipcMain, window, guest, foreignGuest, deadGuest };
  }

  it('open-devtools: главное окно, несуществующий, чужой раздел, мёртвый, не целое — bad_request; гость раздела — openDevTools', async () => {
    const { ipcMain, window, guest, foreignGuest } = browserSetup();

    for (const id of [1, 404, 8, 9, 7.5, '7', null]) {
      expect(await codeOf(ipcMain.invoke('browser:open-devtools', id)), String(id)).toBe('bad_request');
    }
    expect(window.openDevTools).not.toHaveBeenCalled();
    expect(foreignGuest.openDevTools).not.toHaveBeenCalled();

    await ipcMain.invoke('browser:open-devtools', 7);
    expect(guest.openDevTools).toHaveBeenCalledTimes(1);
  });

  it('find: ответ по found-in-page своего requestId с finalUpdate; findNext — только у нового текста', async () => {
    const { ipcMain, guest } = browserSetup();

    const first = ipcMain.invoke('browser:find', 7, 'abc', true) as Promise<unknown>;
    expect(guest.findInPage).toHaveBeenLastCalledWith('abc', { forward: true, findNext: true });
    // Чужой requestId и промежуточный — не ответ.
    guest.emit('found-in-page', {}, { requestId: 99, matches: 5, activeMatchOrdinal: 5, finalUpdate: true });
    guest.emit('found-in-page', {}, { requestId: 1, matches: 2, activeMatchOrdinal: 1, finalUpdate: false });
    guest.emit('found-in-page', {}, { requestId: 1, matches: 3, activeMatchOrdinal: 1, finalUpdate: true });
    expect(await first).toEqual({ matches: 3, active: 1 });
    expect(guest.listenerCount('found-in-page')).toBe(0);

    const again = ipcMain.invoke('browser:find', 7, 'abc', false) as Promise<unknown>;
    expect(guest.findInPage).toHaveBeenLastCalledWith('abc', { forward: false, findNext: false });
    guest.emit('found-in-page', {}, { requestId: 2, matches: 3, activeMatchOrdinal: 3, finalUpdate: true });
    expect(await again).toEqual({ matches: 3, active: 3 });

    const other = ipcMain.invoke('browser:find', 7, 'abd', true) as Promise<unknown>;
    expect(guest.findInPage).toHaveBeenLastCalledWith('abd', { forward: true, findNext: true });
    guest.emit('found-in-page', {}, { requestId: 3, matches: 0, activeMatchOrdinal: 0, finalUpdate: true });
    expect(await other).toEqual({ matches: 0, active: 0 });
  });

  it('find без finalUpdate: через 2 с — последний промежуточный, без событий — нули', async () => {
    vi.useFakeTimers();
    try {
      const { ipcMain, guest } = browserSetup();

      const partial = ipcMain.invoke('browser:find', 7, 'abc', true) as Promise<unknown>;
      guest.emit('found-in-page', {}, { requestId: 1, matches: 4, activeMatchOrdinal: 2, finalUpdate: false });
      await vi.advanceTimersByTimeAsync(1999);
      let settled = false;
      void partial.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await partial).toEqual({ matches: 4, active: 2 });
      expect(guest.listenerCount('found-in-page')).toBe(0);

      const silent = ipcMain.invoke('browser:find', 7, 'zzz', true) as Promise<unknown>;
      await vi.advanceTimersByTimeAsync(2000);
      expect(await silent).toEqual({ matches: 0, active: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('find: текст длиннее 1000, не строка и не булев forward — bad_request; пустой — нули без findInPage', async () => {
    const { ipcMain, guest } = browserSetup();
    expect(await codeOf(ipcMain.invoke('browser:find', 7, 'a'.repeat(1001), true))).toBe('bad_request');
    expect(await codeOf(ipcMain.invoke('browser:find', 7, 42, true))).toBe('bad_request');
    expect(await codeOf(ipcMain.invoke('browser:find', 7, 'abc', 'yes'))).toBe('bad_request');
    expect(await codeOf(ipcMain.invoke('browser:find', 1, 'abc', true))).toBe('bad_request');
    expect(await ipcMain.invoke('browser:find', 7, '', true)).toEqual({ matches: 0, active: 0 });
    expect(guest.findInPage).not.toHaveBeenCalled();

    const limit = ipcMain.invoke('browser:find', 7, 'a'.repeat(1000), true) as Promise<unknown>;
    guest.emit('found-in-page', {}, { requestId: 1, matches: 1, activeMatchOrdinal: 1, finalUpdate: true });
    expect(await limit).toEqual({ matches: 1, active: 1 });
  });

  it('stop-find — stopFindInPage(clearSelection), следующий find того же текста — снова новый поиск', async () => {
    const { ipcMain, guest } = browserSetup();
    const first = ipcMain.invoke('browser:find', 7, 'abc', true) as Promise<unknown>;
    guest.emit('found-in-page', {}, { requestId: 1, matches: 1, activeMatchOrdinal: 1, finalUpdate: true });
    await first;

    await ipcMain.invoke('browser:stop-find', 7);
    expect(guest.stopFindInPage).toHaveBeenCalledWith('clearSelection');

    const next = ipcMain.invoke('browser:find', 7, 'abc', true) as Promise<unknown>;
    expect(guest.findInPage).toHaveBeenLastCalledWith('abc', { forward: true, findNext: true });
    guest.emit('found-in-page', {}, { requestId: 2, matches: 1, activeMatchOrdinal: 1, finalUpdate: true });
    await next;

    expect(await codeOf(ipcMain.invoke('browser:stop-find', 1))).toBe('bad_request');
  });

  it('zoom: 1 и -1 — шаг от текущего, 0 — исходный; step 2 и прочее — bad_request', async () => {
    const { ipcMain, guest } = browserSetup();
    await ipcMain.invoke('browser:zoom', 7, 1);
    expect(guest.setZoomLevel).toHaveBeenLastCalledWith(2);
    await ipcMain.invoke('browser:zoom', 7, -1);
    expect(guest.setZoomLevel).toHaveBeenLastCalledWith(0);
    await ipcMain.invoke('browser:zoom', 7, 0);
    expect(guest.setZoomLevel).toHaveBeenLastCalledWith(0);
    expect(guest.setZoomLevel).toHaveBeenCalledTimes(3);

    for (const step of [2, 0.5, '1', null]) {
      expect(await codeOf(ipcMain.invoke('browser:zoom', 7, step)), String(step)).toBe('bad_request');
    }
    expect(guest.setZoomLevel).toHaveBeenCalledTimes(3);
  });

  it('cert-response: requestId, отпечаток и remember проверяются; верный вызов передаёт sender события в clientCert.answer', async () => {
    clientCert.answer.mockClear();
    const { ipcMain } = browserSetup();
    const sender = { id: 1 };
    const send = (...args: unknown[]) => ipcMain.invokeWithEvent('browser:cert-response', { sender }, ...args);
    for (const id of [42, '', 'x'.repeat(65), null, undefined]) {
      expect(await codeOf(send(id, 'sha256/a', false)), String(id)).toBe('bad_request');
    }
    for (const fingerprint of [42, undefined, {}, 'f'.repeat(257)]) {
      expect(await codeOf(send('r1', fingerprint, false)), String(fingerprint)).toBe('bad_request');
    }
    for (const remember of ['yes', 1, null, undefined]) {
      expect(await codeOf(send('r1', 'sha256/a', remember)), String(remember)).toBe('bad_request');
    }
    expect(clientCert.answer).not.toHaveBeenCalled();

    await send('r1', 'sha256/a', true);
    expect(clientCert.answer).toHaveBeenLastCalledWith('r1', 'sha256/a', true, sender);
    await send('r2', 'sha256/b', false);
    expect(clientCert.answer).toHaveBeenLastCalledWith('r2', 'sha256/b', false, sender);
    await send('x'.repeat(64), 'f'.repeat(256), false);
    expect(clientCert.answer).toHaveBeenCalledTimes(3);
  });

  it('cert-response: null — «не сейчас», answer(requestId, null, false, sender) даже при remember = true', async () => {
    clientCert.answer.mockClear();
    const { ipcMain } = browserSetup();
    const sender = { id: 1 };
    await ipcMain.invokeWithEvent('browser:cert-response', { sender }, 'r3', null, true);
    expect(clientCert.answer).toHaveBeenCalledTimes(1);
    expect(clientCert.answer).toHaveBeenCalledWith('r3', null, false, sender);
  });

  it('clear-data — clearStorageData() и clearCache() раздела, затем clientCert.clear()', async () => {
    browserSession.clearStorageData.mockClear();
    browserSession.clearCache.mockClear();
    clientCert.clear.mockClear();
    const { ipcMain } = browserSetup();
    await ipcMain.invoke('browser:clear-data');
    expect(browserSession.clearStorageData).toHaveBeenCalledTimes(1);
    expect(browserSession.clearCache).toHaveBeenCalledTimes(1);
    expect(clientCert.clear).toHaveBeenCalledTimes(1);
    const order = [browserSession.clearStorageData, browserSession.clearCache, clientCert.clear].map((fn) => fn.mock.invocationCallOrder[0] ?? 0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(otherSession.clearStorageData).not.toHaveBeenCalled();
  });

  it('pick-start и pick-cancel (тест 6 куска 9.3a): не гость раздела — bad_request; гость — designMode', async () => {
    designMode.start.mockClear();
    designMode.cancel.mockClear();
    const { ipcMain } = browserSetup();

    for (const id of [1, 404, 8, 9, 7.5, '7', null]) {
      expect(await codeOf(ipcMain.invoke('browser:pick-start', id)), String(id)).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('browser:pick-cancel', id)), String(id)).toBe('bad_request');
    }
    expect(designMode.start).not.toHaveBeenCalled();
    expect(designMode.cancel).not.toHaveBeenCalled();

    const picked = {
      url: 'https://x.y/a',
      selector: 'body',
      text: '',
      html: '',
      styles: {},
      imagePath: null,
      point: null,
      shift: false,
      viewport: { width: 800, height: 600, dpr: 1 },
    };
    designMode.start.mockResolvedValueOnce(picked);
    expect(await ipcMain.invoke('browser:pick-start', 7)).toEqual(picked);
    expect(designMode.start).toHaveBeenCalledWith(7);
    expect(await ipcMain.invoke('browser:pick-start', 7)).toBeNull();

    await ipcMain.invoke('browser:pick-cancel', 7);
    expect(designMode.cancel).toHaveBeenCalledWith(7);
  });

  it('devtools-snapshot, devtools-clear и devtools-ready (спека 2026-10-07, 3.5; спайк 0.1): не гость раздела — bad_request; без журнала — unavailable', async () => {
    inspector.snapshot.mockClear();
    inspector.clear.mockClear();
    inspector.ready.mockClear();
    const { ipcMain } = browserSetup();
    for (const id of [1, 404, 8, 9, 7.5, '7', null]) {
      expect(await codeOf(ipcMain.invoke('browser:devtools-snapshot', id)), String(id)).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('browser:devtools-clear', id)), String(id)).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('browser:devtools-ready', id)), String(id)).toBe('bad_request');
    }
    expect(inspector.snapshot).not.toHaveBeenCalled();
    expect(inspector.ready).not.toHaveBeenCalled();
    expect(await ipcMain.invoke('browser:devtools-snapshot', 7)).toEqual({ epoch: 0, capture: 'unavailable', console: [], network: [] });
    const journal: DevtoolsSnapshot = { epoch: 2, capture: 'late', console: [], network: [] };
    inspector.snapshot.mockReturnValueOnce(journal);
    expect(await ipcMain.invoke('browser:devtools-snapshot', 7)).toEqual(journal);
    expect(inspector.snapshot).toHaveBeenLastCalledWith(7);
    await ipcMain.invoke('browser:devtools-clear', 7);
    expect(inspector.clear).toHaveBeenCalledWith(7);
    await ipcMain.invoke('browser:devtools-ready', 7);
    expect(inspector.ready).toHaveBeenCalledWith(7);
  });

  it('response-body: requestId — непустая строка до 256 знаков; предел тела — 1 МБ', async () => {
    inspector.responseBody.mockClear();
    const { ipcMain } = browserSetup();
    for (const requestId of ['', 'r'.repeat(257), 42, null]) {
      expect(await codeOf(ipcMain.invoke('browser:response-body', 7, requestId)), String(requestId)).toBe('bad_request');
    }
    expect(await codeOf(ipcMain.invoke('browser:response-body', 1, '1.2'))).toBe('bad_request');
    expect(inspector.responseBody).not.toHaveBeenCalled();
    inspector.responseBody.mockResolvedValueOnce({ text: '{}', base64: false, truncated: false });
    expect(await ipcMain.invoke('browser:response-body', 7, '1.2')).toEqual({ text: '{}', base64: false, truncated: false });
    expect(inspector.responseBody).toHaveBeenCalledWith(7, '1.2', 1_048_576);
  });

  it('set-viewport: размер — null или верный ViewportSpec, поле — положительные конечные числа; ответ — scale', async () => {
    emulation.set.mockClear();
    const { ipcMain } = browserSetup();
    const area = { width: 800, height: 600 };
    const bad: Array<[unknown, unknown]> = [
      [{ preset: 'phone', rotated: false, dpr: 2 }, area],
      [{ preset: 'mobile-m', rotated: false, dpr: 4 }, area],
      [{ width: 100, height: 600, mobile: false, dpr: 1 }, area],
      [{ preset: 'mobile-m', rotated: false, dpr: 2 }, { width: 0, height: 600 }],
      [null, { width: Number.NaN, height: 600 }],
      [null, null],
    ];
    for (const [spec, size] of bad) {
      expect(await codeOf(ipcMain.invoke('browser:set-viewport', 7, spec, size)), JSON.stringify([spec, size])).toBe('bad_request');
    }
    expect(await codeOf(ipcMain.invoke('browser:set-viewport', 1, null, area))).toBe('bad_request');
    expect(emulation.set).not.toHaveBeenCalled();
    const mobile = { preset: 'mobile-m', rotated: false, dpr: 2 };
    expect(await ipcMain.invoke('browser:set-viewport', 7, mobile, area)).toEqual({ scale: 0.5 });
    expect(emulation.set).toHaveBeenLastCalledWith(7, mobile, area);
    await ipcMain.invoke('browser:set-viewport', 7, null, area);
    expect(emulation.set).toHaveBeenLastCalledWith(7, null, area);
  });

  it('save-context (этап B): неверная форма — bad_request без записи; верная — browser.saveContext', async () => {
    saveContext.mockClear();
    const { ipcMain } = browserSetup();
    const good = { kind: 'console', label: 'error-boom', markdown: '# x\n', imagePath: null };
    const event = { sender: { id: 1 } };
    expect(await codeOf(ipcMain.invoke('browser:save-context', { ...good, kind: 'cookie' }))).toBe('bad_request');
    expect(await codeOf(ipcMain.invoke('browser:save-context', { ...good, imagePath: 'relative.png' }))).toBe('bad_request');
    expect(saveContext).not.toHaveBeenCalled();
    expect(await ipcMain.invokeWithEvent('browser:save-context', event, good)).toEqual({ mdPath: '/h/drops/context/console-x-0000.md', pngPath: null });
    expect(saveContext).toHaveBeenCalledWith(good);
  });

  it('read-context: путь, который окно не сохраняло, — bad_request', async () => {
    const { ipcMain } = browserSetup();
    const event = { sender: { id: 1 } };
    for (const filePath of ['/etc/hosts', '/h/drops/context/console-x-0000.md', 7, null]) {
      expect(await codeOf(ipcMain.invokeWithEvent('browser:read-context', event, filePath)), String(filePath)).toBe('bad_request');
    }
  });

  it('annotate-* (этап B): не гость раздела — bad_request; неверные метки — bad_request; гость — annotate.*', async () => {
    for (const fn of Object.values(annotate)) fn.mockClear();
    const { ipcMain } = browserSetup();
    for (const channel of ['browser:annotate-start', 'browser:annotate-cancel', 'browser:annotate-capture']) {
      for (const id of [1, 404, 8, 9, 7.5, '7', null]) expect(await codeOf(ipcMain.invoke(channel, id)), `${channel} ${String(id)}`).toBe('bad_request');
    }
    expect(await codeOf(ipcMain.invoke('browser:annotate-sync', 7, [{ n: 1, key: 'x"' }]))).toBe('bad_request');
    expect(annotate.sync).not.toHaveBeenCalled();

    await ipcMain.invoke('browser:annotate-start', 7);
    await ipcMain.invoke('browser:annotate-cancel', 7);
    await ipcMain.invoke('browser:annotate-sync', 7, [{ n: 1, key: 'a1' }]);
    await ipcMain.invoke('browser:annotate-capture', 7);
    expect(annotate.start).toHaveBeenCalledWith(7);
    expect(annotate.cancel).toHaveBeenCalledWith(7);
    expect(annotate.sync).toHaveBeenCalledWith(7, [{ n: 1, key: 'a1' }]);
    expect(annotate.capture).toHaveBeenCalledWith(7);
  });
});

describe('канал агента — только для main (этап B2, спека браузера 3.7)', () => {
  const codeOf = async (promise: unknown): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return decodeIpcError(error).code;
    }
    return 'resolved';
  };

  it.each(['browser.agentResult', 'works.sync'])('host:call не пускает main-only метод %s', async (method) => {
    const { ipcMain, connection } = setup();
    await expect(ipcMain.invoke('host:call', method, method === 'works.sync' ? { base: 0 } : { opId: 'op-1', ok: true, result: {} })).rejects.toBeDefined();
    expect(connection.call).not.toHaveBeenCalled();
    // Положительный контроль: обычный метод проходит тем же путём.
    await ipcMain.invoke('host:call', 'works.list', {});
    expect(connection.call).toHaveBeenCalledWith('works.list', {});
  });

  it('forwardHostToWindow не пересылает странице browser.agentOp и browser.agentOpCancel; прочие события — пересылает', () => {
    const captured: { listener?: (message: unknown) => void } = {};
    const connection = {
      onEvent: (listener: (message: unknown) => void) => {
        captured.listener = listener;
        return () => {};
      },
      onStatus: () => () => {},
    } as unknown as HostConnection;
    const sent: unknown[] = [];
    const window = { isDestroyed: () => false, webContents: { send: (channel: string, data: unknown) => sent.push([channel, data]) } };
    forwardHostToWindow(connection, window as unknown as BrowserWindow);
    captured.listener?.({ event: 'browser.agentOp', data: { opId: 'op-1', args: { url: 'http://localhost:5173/' } } });
    captured.listener?.({ event: 'browser.agentOpCancel', data: { opId: 'op-1' } });
    captured.listener?.({ event: 'wake.changed', data: { paused: true } });
    expect(sent).toEqual([['host:event', { event: 'wake.changed', data: { paused: true } }]]);
  });

  it('agent-open-tab-result: ответ окна — в main; чужая форма, не вкладка браузера и не строка id — bad_request', async () => {
    const { ipcMain } = setup();
    agentOps.openTabResult.mockClear();
    await ipcMain.invoke('browser:agent-open-tab-result', 'r1', { tabId: 'browser:abc123', reused: false, mounted: false });
    expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r1', { tabId: 'browser:abc123', reused: false, mounted: false });
    await ipcMain.invoke('browser:agent-open-tab-result', 'r1p', { tabId: 'bp-abc123', reused: true, mounted: true });
    expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r1p', { tabId: 'bp-abc123', reused: true, mounted: true });
    await ipcMain.invoke('browser:agent-open-tab-result', 'r2', { error: 'limit' });
    expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r2', { error: 'limit' });
    await ipcMain.invoke('browser:agent-open-tab-result', 'r3', { error: 'no_work' });
    expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r3', { error: 'no_work' });
    await ipcMain.invoke('browser:agent-open-tab-result', 'r3c', { closed: true });
    expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r3c', { closed: true });
    for (const error of ['not_agent', 'no_page']) {
      await ipcMain.invoke('browser:agent-open-tab-result', 'r3d', { error });
      expect(agentOps.openTabResult).toHaveBeenLastCalledWith('r3d', { error });
    }
    const bad: Array<[unknown, unknown]> = [
      ['r4', { closed: false }],
      ['r4', { tabId: 'terminal:s-01', reused: false, mounted: true }],
      ['r4', { tabId: 'browser:abc123', reused: 'yes', mounted: true }],
      ['r4', { tabId: 'browser:abc123', reused: false }],
      ['r4', { tabId: `browser:${'x'.repeat(200)}`, reused: false, mounted: true }],
      ['r4', { error: 'boom' }],
      ['r4', null],
      [7, { error: 'limit' }],
      ['', { error: 'limit' }],
      ['x'.repeat(65), { error: 'limit' }],
    ];
    for (const [requestId, raw] of bad) {
      expect(await codeOf(ipcMain.invoke('browser:agent-open-tab-result', requestId, raw)), JSON.stringify(raw)).toBe('bad_request');
    }
    expect(agentOps.openTabResult).toHaveBeenCalledTimes(7);
  });

  it('agent-capture-ready: id поверхности снимка — в main; не строка, пустой и длиннее 64 — bad_request', async () => {
    const { ipcMain } = setup();
    agentOps.captureReady.mockClear();
    await ipcMain.invoke('browser:agent-capture-ready', 'c-77');
    expect(agentOps.captureReady).toHaveBeenCalledWith('c-77');
    for (const raw of [7, '', 'x'.repeat(65), null, { id: 'c-77' }]) {
      expect(await codeOf(ipcMain.invoke('browser:agent-capture-ready', raw)), JSON.stringify(raw)).toBe('bad_request');
    }
    expect(agentOps.captureReady).toHaveBeenCalledTimes(1);
  });

  it('agent-stop: целый webContentsId — в agent.stop; иначе bad_request без вызова (этап D)', async () => {
    const { ipcMain } = setup();
    agentOps.stop.mockClear();
    await ipcMain.invoke('browser:agent-stop', 7);
    expect(agentOps.stop).toHaveBeenCalledWith(7);
    for (const raw of ['7', 1.5, null, undefined]) {
      expect(await codeOf(ipcMain.invoke('browser:agent-stop', raw)), JSON.stringify(raw)).toBe('bad_request');
    }
    expect(agentOps.stop).toHaveBeenCalledTimes(1);
  });

  // ok: false — только «фокус не встал»; скрытая страница отвечает ok: true (решение владельца 8) — канал это не различает
  it('agent-focus-ready: id до 64 знаков, ok — boolean; иначе bad_request (этап D)', async () => {
    const { ipcMain } = setup();
    agentOps.focusReady.mockClear();
    await ipcMain.invoke('browser:agent-focus-ready', 'f-1', true);
    expect(agentOps.focusReady).toHaveBeenCalledWith('f-1', true);
    await ipcMain.invoke('browser:agent-focus-ready', 'f-2', false);
    expect(agentOps.focusReady).toHaveBeenLastCalledWith('f-2', false);
    for (const [id, ok] of [['x'.repeat(65), true], ['', true], [7, true], ['f-3', 'yes'], ['f-3', undefined]] as const) {
      expect(await codeOf(ipcMain.invoke('browser:agent-focus-ready', id, ok)), JSON.stringify([id, ok])).toBe('bad_request');
    }
    expect(agentOps.focusReady).toHaveBeenCalledTimes(2);
  });

  it('register-tab: hello, страница панели с живым гостем раздела, gone и пауза панели — в реестр агента; неверное и вкладка человека — bad_request', async () => {
    const guest = fakeBrowserContents(7, 'webview');
    const { ipcMain } = setup({ webContents: new Map<number, unknown>([[7, guest], [1, fakeBrowserContents(1, 'window')]]) });
    agentOps.registerTab.mockClear();
    const generation = 'a1b2c3';
    const hello = { kind: 'hello', generation };
    await ipcMain.invoke('browser:register-tab', hello);
    expect(agentOps.registerTab).toHaveBeenLastCalledWith(hello);
    const page = { kind: 'page', generation, webContentsId: 7, workKey: '/p w-1', owner: { kind: 'session', sessionId: 's-02' }, pageId: 'bp-abc123', visible: false };
    await ipcMain.invoke('browser:register-tab', page);
    expect(agentOps.registerTab).toHaveBeenLastCalledWith({ ...page, humanBusy: false });
    const unloaded = { ...page, webContentsId: null };
    await ipcMain.invoke('browser:register-tab', unloaded);
    expect(agentOps.registerTab).toHaveBeenLastCalledWith({ ...unloaded, humanBusy: false });
    const pause = { kind: 'paused', generation, workKey: '/p w-1', owner: { kind: 'room', roomId: 'r-01' }, paused: true };
    await ipcMain.invoke('browser:register-tab', pause);
    expect(agentOps.registerTab).toHaveBeenLastCalledWith(pause);
    await ipcMain.invoke('browser:register-tab', { kind: 'gone', generation, workKey: '/p w-1', pageId: 'bp-abc123' });
    expect(agentOps.registerTab).toHaveBeenCalledTimes(5);
    for (const bad of [
      { ...page, webContentsId: 1 }, // не гость раздела
      { ...page, kind: 'tab' }, // неизвестный вид
      { ...page, kind: undefined }, // прежняя форма без kind
      { ...page, generation: '' },
      { ...page, generation: 'x'.repeat(65) },
      { ...page, generation: 7 },
      { kind: 'hello' },
      { kind: 'hello', generation: '' },
      { ...page, pageId: 'browser:abc123' }, // вкладка человека
      { ...page, pageId: 'terminal:s-01' },
      { ...page, owner: { kind: 'session', sessionId: '' } },
      { ...page, owner: { kind: 'user', id: 1 } },
      { ...page, visible: 'yes' },
      { ...page, workKey: '__proto__' },
      { ...pause, paused: 'yes' },
      { kind: 'gone', generation, workKey: '/p w-1', pageId: 'terminal:x' },
      null,
    ]) {
      expect(await codeOf(ipcMain.invoke('browser:register-tab', bad)), JSON.stringify(bad)).toBe('bad_request');
    }
    expect(agentOps.registerTab).toHaveBeenCalledTimes(5);
  });

  it('host:call не пускает browser.agentResult: ответ на операцию агента шлёт только main (спека 3.7)', async () => {
    const { ipcMain, connection } = setup();
    await expect(ipcMain.invoke('host:call', 'browser.agentResult', { opId: 'op-1', ok: true, result: {} })).rejects.toBeDefined();
    expect(connection.call).not.toHaveBeenCalled();
  });
});

describe('forwardHostToPages (fix-7.3 п. 4а)', () => {
  it('каждая загрузка страницы получает текущий статус хоста: перезагрузка не остаётся на «Connecting…»', () => {
    const statusListeners = new Set<(status: unknown) => void>();
    let status: unknown = { state: 'connected' };
    const connection = {
      onEvent: () => () => {},
      onStatus: (listener: (s: unknown) => void) => {
        statusListeners.add(listener);
        listener(status);
        return () => statusListeners.delete(listener);
      },
    } as unknown as HostConnection;
    const contents = new EventEmitter();
    const windowEvents = new EventEmitter();
    const sent: unknown[] = [];
    const window = {
      isDestroyed: () => false,
      on: (event: string, listener: () => void) => windowEvents.on(event, listener),
      webContents: Object.assign(contents, { send: (channel: string, data: unknown) => sent.push([channel, data]) }),
    };
    forwardHostToPages(connection, window as unknown as BrowserWindow);
    expect(sent).toEqual([]);
    contents.emit('did-finish-load');
    expect(sent).toEqual([['host:status', { state: 'connected' }]]);
    // Перезагрузка: новая страница — снова текущий статус; подписка одна, не копится.
    contents.emit('did-finish-load');
    expect(sent).toHaveLength(2);
    expect(statusListeners.size).toBe(1);
    status = { state: 'disconnected', reason: 'x' };
    for (const listener of statusListeners) listener(status);
    expect(sent).toHaveLength(3);
    windowEvents.emit('closed');
    expect(statusListeners.size).toBe(0);
  });

  /** Подставное соединение: `emit` рассылает событие подписчикам, статус отдаётся при подписке. */
  function fakeForwarding(options?: { events?: ReadonlySet<string>; island?: boolean }) {
    const eventListeners = new Set<(message: unknown) => void>();
    const connection = {
      onEvent: (listener: (message: unknown) => void) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onStatus: (listener: (s: unknown) => void) => {
        listener({ state: 'connected' });
        return () => {};
      },
    } as unknown as HostConnection;
    const contents = new EventEmitter();
    const sent: unknown[] = [];
    const window = {
      isDestroyed: () => false,
      on: () => {},
      webContents: Object.assign(contents, { send: (channel: string, data: unknown) => sent.push([channel, data]) }),
    };
    forwardHostToPages(connection, window as unknown as BrowserWindow, options);
    contents.emit('did-finish-load');
    const emit = (event: string, data: unknown = {}): void => {
      for (const listener of eventListeners) listener({ event, data });
    };
    return { sent, emit };
  }

  it('island old-host backstop одинаково скрывает private proof в RPC и event без мутации', async () => {
    const island = { id: 99 };
    const proof = { launchRevision: 'private-launch-canary', pid: 42, startedAtProcess: 'private-process-canary', threadId: 'raw-thread' };
    const source = { entries: [{ projectPath: '/p', map: { work: { id: 'w-0001' },
      sessions: [{ id: 's-01', providerSessionId: proof.threadId, codexThreadBinding: proof }] } }], branches: {}, revision: 7 };
    const before = JSON.stringify(source);
    const { ipcMain, connection } = setup({ isIslandSender: (sender) => sender === island });
    vi.mocked(connection.call).mockResolvedValue(source);
    const rpc = await ipcMain.invokeWithEvent('host:call', { sender: island }, 'works.list', {});
    const { sent, emit } = fakeForwarding({ events: new Set(['works.changed']), island: true });
    emit('works.changed', source);
    expect(sent.at(-1)).toEqual(['host:event', { event: 'works.changed', data: rpc }]);
    const json = JSON.stringify(rpc);
    expect(json).not.toContain('codexThreadBinding');
    expect(json).not.toContain(proof.launchRevision);
    expect(json).not.toContain(proof.startedAtProcess);
    expect(json).toContain(proof.threadId);
    expect(JSON.stringify(source)).toBe(before);
    expect(await ipcMain.invoke('host:call', 'works.list', {})).toBe(source);
  });

  it('island activity snapshot/event share projection while main receives raw payload unchanged', async () => {
    const island = { id: 99 };
    const ref = { projectPath: '/p', workId: 'w-1', sessionId: 's-01' };
    const task = { id: 'RAW-SHORT-ID', agentType: 'agent', description: 'token=SECRET-token', background: true };
    const source = { ref, activity: { activity: 'blocked' as const, subagents: 1,
      tasks: [{ ...task, transcriptPath: '/SECRET-transcript' }], waitingFor: 'RAW-SHORT-ID', heldByBackground: false,
      turnEndedAt: null, lastEventAt: null, source: 'hooks' as const, hooksMissing: false,
      need: { kind: 'approval' as const, since: '2026-10-27T00:00:00.000Z', detail: 'SECRET-command', resetsAt: null, window: null, account: null } },
      metrics: { tokensIn: 1, tokensOut: 2, durationMs: null, unread: 0, subagents: 1, model: 'SECRET-model', tasks: [task] } };
    Object.assign(source.metrics, { plan: { raw: 'SECRET-plan' } });
    const before = JSON.stringify(source);
    const { ipcMain, connection } = setup({ isIslandSender: (sender) => sender === island });
    vi.mocked(connection.activitySnapshot).mockReturnValue([source]);
    const rpc = await ipcMain.invokeWithEvent('host:activity-snapshot', { sender: island }) as unknown[];
    const projected = fakeForwarding({ events: new Set(['activity.changed']), island: true });
    projected.emit('activity.changed', source);
    expect(projected.sent.at(-1)).toEqual(['host:event', { event: 'activity.changed', data: rpc[0] }]);
    expect(JSON.stringify(rpc)).not.toMatch(/SECRET|RAW-SHORT-ID/);
    expect(rpc[0]).toMatchObject({ islandTasksTotal: 1 });
    expect(await ipcMain.invoke('host:activity-snapshot')).toEqual([source]);
    const main = fakeForwarding(); main.emit('activity.changed', source);
    expect(main.sent.at(-1)).toEqual(['host:event', { event: 'activity.changed', data: source }]);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('с белым списком окну уходят только события из списка, статус — всегда (остров: без pty.output)', () => {
    const { sent, emit } = fakeForwarding({ events: new Set(['works.changed', 'activity.changed']) });
    emit('pty.output');
    emit('works.changed');
    emit('pty.exit');
    emit('activity.changed');
    expect(sent).toEqual([
      ['host:status', { state: 'connected' }],
      ['host:event', { event: 'works.changed', data: {} }],
      ['host:event', { event: 'activity.changed', data: {} }],
    ]);
  });

  it('остров (ISLAND_EVENTS) получает rooms.mail рядом с works.changed: запись одних писем works.changed уже не шлёт', () => {
    const { sent, emit } = fakeForwarding({ events: ISLAND_EVENTS });
    emit('rooms.mail');
    emit('pty.output');
    expect(sent).toEqual([
      ['host:status', { state: 'connected' }],
      ['host:event', { event: 'rooms.mail', data: {} }],
    ]);
  });

  it('без белого списка окно получает все события, как раньше', () => {
    const { sent, emit } = fakeForwarding();
    emit('pty.output');
    emit('works.changed');
    expect(sent).toEqual([
      ['host:status', { state: 'connected' }],
      ['host:event', { event: 'pty.output', data: {} }],
      ['host:event', { event: 'works.changed', data: {} }],
    ]);
  });
});

describe('app:parley-md project boundary', () => {
  let project: string;
  let roots: RootsRegistry;
  let snapshot: WorksSnapshot;
  beforeEach(async () => {
    project = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-md-ipc-')));
    snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-1' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
  });
  afterEach(async () => { await rm(project, { recursive: true, force: true }); });

  it('status is read-only; explicit Create is idempotent and preserves occupied content', async () => {
    const { ipcMain, connection } = setup({ roots });
    vi.mocked(connection.call).mockResolvedValue(snapshot);
    expect(await ipcMain.invoke('app:parley-md', project, false)).toEqual({ exists: false, created: false });
    expect(await readdir(project)).toEqual([]);
    expect(await ipcMain.invoke('app:parley-md', project, true)).toEqual({ exists: true, created: true });
    await writeFile(path.join(project, 'PARLEY.md'), 'HUMAN RULES');
    expect(await ipcMain.invoke('app:parley-md', project, true)).toEqual({ exists: true, created: false });
    expect(await readFile(path.join(project, 'PARLEY.md'), 'utf8')).toBe('HUMAN RULES');
  });

  it('rejects bad arguments and unknown projects before filesystem creation', async () => {
    const { ipcMain, connection } = setup({ roots });
    vi.mocked(connection.call).mockResolvedValue(snapshot);
    for (const args of [[project, 'true'], [project + '\0', true], [42, true], ['/not-a-known-project', true]]) {
      await expect(ipcMain.invoke('app:parley-md', ...args)).rejects.toThrow();
    }
    expect(await readdir(project)).toEqual([]);
  });

  it('refuses accounting through a state directory symlink outside the project', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'parley-md-outside-'));
    try {
      await symlink(outside, path.join(project, '.parley'));
      const { ipcMain, connection } = setup({ roots });
      vi.mocked(connection.call).mockResolvedValue(snapshot);
      await expect(ipcMain.invoke('app:parley-md', project, true)).rejects.toThrow();
      expect(await readdir(outside)).toEqual([]);
      expect(await readdir(project)).toEqual(['.parley']);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });
});


describe('app:open-backlog fixed project file boundary', () => {
  let project: string; let roots: RootsRegistry; let snapshot: WorksSnapshot;
  beforeEach(async () => {
    project = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-backlog-ipc-')));
    snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-1' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
  });
  afterEach(async () => { await rm(project, { recursive: true, force: true }); });
  it('opens only the regular canonical backlog file of a known project without creating state on missing files', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    await expect(ipcMain.invoke('app:open-backlog', project)).rejects.toThrow(); expect(await readdir(project)).toEqual([]);
    await mkdir(path.join(project, '.parley')); const file = path.join(project, '.parley', 'backlog.md'); await writeFile(file, 'Human backlog');
    expect(await ipcMain.invoke('app:open-backlog', project)).toEqual({ opened: true }); expect(openPath).toHaveBeenCalledWith(file);
    expect(await readFile(file, 'utf8')).toBe('Human backlog');
  });
  it('rejects arbitrary paths, unsafe argument forms, directories, and symlink targets before editor delivery', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    for (const value of [42, '../private', '/not-a-known-project', project + '\0']) await expect(ipcMain.invoke('app:open-backlog', value)).rejects.toThrow();
    await mkdir(path.join(project, '.parley', 'backlog.md'), { recursive: true }); await expect(ipcMain.invoke('app:open-backlog', project)).rejects.toThrow();
    await rm(path.join(project, '.parley', 'backlog.md'), { recursive: true });
    const outside = path.join(project, 'human.txt'); await writeFile(outside, 'Private');
    await symlink(outside, path.join(project, '.parley', 'backlog.md')); await expect(ipcMain.invoke('app:open-backlog', project)).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled(); expect(await readFile(outside, 'utf8')).toBe('Private');
  });
  it('returns a fixed safe error when the editor is unavailable', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    await mkdir(path.join(project, '.parley')); await writeFile(path.join(project, '.parley', 'backlog.md'), 'Task');
    openPath.mockResolvedValue('/private editor error');
    const error = await Promise.resolve(ipcMain.invoke('app:open-backlog', project)).catch((value: unknown) => value);
    expect(String(error)).not.toContain('/private editor error');
  });
});


it('OpenBacklog resolves a known linked participant project to its corresponding main backlog file', async () => {
  const run = (await import('node:util')).promisify((await import('node:child_process')).execFile);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-backlog-linked-ipc-')));
  const main = path.join(root, 'main'), participant = path.join(root, 'participant');
  await mkdir(main);
  try {
    await run('git', ['init', '-b', 'main', main]);
    await run('git', ['-C', main, 'config', 'user.name', 'Fixture']); await run('git', ['-C', main, 'config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(main, 'README.md'), 'Fixture'); await run('git', ['-C', main, 'add', 'README.md']); await run('git', ['-C', main, 'commit', '-m', 'fixture']);
    await run('git', ['-C', main, 'worktree', 'add', '-b', 'participant', participant]);
    await mkdir(path.join(main, '.parley')); await writeFile(path.join(main, '.parley', 'backlog.md'), 'Shared main backlog');
    const snapshot = { entries: [{ projectPath: participant, map: { work: { id: 'w-01' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    const roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    expect(await ipcMain.invoke('app:open-backlog', participant)).toEqual({ opened: true });
    expect(openPath).toHaveBeenCalledWith(path.join(main, '.parley', 'backlog.md'));
    await expect(readFile(path.join(participant, '.parley', 'backlog.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});


describe('app:open-decision fixed accepted revision boundary', () => {
  const FIRST = '2026-10-05-w-01-r-01-p-01-rev-00.md';
  const SECOND = '2026-10-06-w-01-r-01-p-01-rev-01.md';
  let project: string; let roots: RootsRegistry; let snapshot: WorksSnapshot;
  beforeEach(async () => {
    project = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-decision-ipc-')));
    snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-01' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
    await mkdir(path.join(project, '.parley', 'decisions'), { recursive: true });
    await writeFile(path.join(project, '.parley', 'decisions', FIRST), 'First accepted revision');
    await writeFile(path.join(project, '.parley', 'decisions', SECOND), 'Second accepted revision');
  });
  afterEach(async () => { await rm(project, { recursive: true, force: true }); });
  /** Хост подтверждает перечисленные файлы; остальные не знает. */
  function host(openable: string[]) {
    const made = setup({ roots });
    vi.mocked(made.connection.call).mockImplementation((async (method: string, params: { query?: string }) => method === 'works.list' ? snapshot
      : { decisions: openable.filter(file => file === params.query).map(file => ({ file, openable: true })), total: 1, partial: false, errors: [] }) as never);
    return made;
  }
  it('opens exactly the requested accepted revision, confirmed by the host list, and nothing else', async () => {
    const { ipcMain, connection, openPath } = host([FIRST, SECOND]);
    expect(await ipcMain.invoke('app:open-decision', project, FIRST)).toEqual({ opened: true });
    expect(openPath).toHaveBeenCalledTimes(1); expect(openPath).toHaveBeenCalledWith(path.join(project, '.parley', 'decisions', FIRST));
    await ipcMain.invoke('app:open-decision', project, SECOND);
    expect(openPath).toHaveBeenLastCalledWith(path.join(project, '.parley', 'decisions', SECOND));
    expect(connection.call).toHaveBeenCalledWith('decisions.list', { projectPath: project, query: FIRST, limit: 10 });
  });
  it('refuses a file the host does not confirm as an openable accepted revision', async () => {
    const { ipcMain, openPath } = host([]);
    await expect(ipcMain.invoke('app:open-decision', project, FIRST)).rejects.toThrow();
    const unlisted = host([FIRST]);
    await expect(unlisted.ipcMain.invoke('app:open-decision', project, SECOND)).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled(); expect(unlisted.openPath).not.toHaveBeenCalled();
  });
  it('rejects paths, foreign names, unsafe argument forms and unknown projects before any lookup or editor delivery', async () => {
    const { ipcMain, connection, openPath } = host([FIRST]);
    for (const file of [42, '../' + FIRST, '/etc/passwd', 'notes.md', FIRST + 'x', `sub/${FIRST}`, FIRST + '\0', 'a'.repeat(300) + '.md'])
      await expect(ipcMain.invoke('app:open-decision', project, file)).rejects.toThrow();
    for (const value of [42, '../private', '/not-a-known-project', project + '\0'])
      await expect(ipcMain.invoke('app:open-decision', value, FIRST)).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled();
    expect(vi.mocked(connection.call).mock.calls.some(call => call[0] === 'decisions.list')).toBe(false);
  });
  it('refuses a symlinked or non-regular journal file even when the host lists it', async () => {
    const { ipcMain, openPath } = host([FIRST, SECOND]);
    const outside = path.join(project, 'human.txt'); await writeFile(outside, 'Private');
    await rm(path.join(project, '.parley', 'decisions', FIRST)); await symlink(outside, path.join(project, '.parley', 'decisions', FIRST));
    await expect(ipcMain.invoke('app:open-decision', project, FIRST)).rejects.toThrow();
    await rm(path.join(project, '.parley', 'decisions', SECOND)); await mkdir(path.join(project, '.parley', 'decisions', SECOND));
    await expect(ipcMain.invoke('app:open-decision', project, SECOND)).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled(); expect(await readFile(outside, 'utf8')).toBe('Private');
  });
  it('a missing file and a failing editor give the same fixed safe error', async () => {
    const { ipcMain, openPath } = host([FIRST]);
    openPath.mockResolvedValue('/private editor error');
    const failed = await Promise.resolve(ipcMain.invoke('app:open-decision', project, FIRST)).catch((value: unknown) => value);
    expect(String(failed)).not.toContain('/private editor error');
    await rm(path.join(project, '.parley', 'decisions', FIRST));
    const missing = await Promise.resolve(ipcMain.invoke('app:open-decision', project, FIRST)).catch((value: unknown) => value);
    expect(String(missing)).not.toContain(project);
  });
});


describe('app:open-shared-file known shared state files', () => {
  let project: string; let roots: RootsRegistry; let snapshot: WorksSnapshot;
  const PLAN = 'w-01-r-01-pl-01-rev-00-abc.md';
  beforeEach(async () => {
    project = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-shared-file-ipc-')));
    snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-01' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
    await mkdir(path.join(project, '.parley', 'plans'), { recursive: true });
    await writeFile(path.join(project, '.parley', 'memory.md'), 'Memory'); await writeFile(path.join(project, '.parley', 'plans', PLAN), 'Plan');
  });
  afterEach(async () => { await rm(project, { recursive: true, force: true }); });
  const host = () => { const made = setup({ roots }); vi.mocked(made.connection.call).mockResolvedValue(snapshot); return made; };

  it('opens memory.md and a plan of the shared directory of a known project', async () => {
    const { ipcMain, openPath } = host();
    expect(await ipcMain.invoke('app:open-shared-file', project, 'memory.md')).toEqual({ opened: true });
    expect(openPath).toHaveBeenLastCalledWith(path.join(project, '.parley', 'memory.md'));
    await ipcMain.invoke('app:open-shared-file', project, `plans/${PLAN}`);
    expect(openPath).toHaveBeenLastCalledWith(path.join(project, '.parley', 'plans', PLAN));
  });
  it('rejects parent segments, absolute paths, unknown files and unsafe argument forms before any lookup or editor delivery', async () => {
    const { ipcMain, openPath } = host();
    for (const file of [42, '../memory.md', '../../etc/passwd', '/etc/passwd', path.join(project, '.parley', 'memory.md'), 'plans/../memory.md', 'plans/../../x.md',
      'preferences.json', 'memory-suggestions.json', 'plans/sub/x.md', 'plans/.hidden.md', 'plans', 'memory.md\0', 'memory.md ', 'decisions/' + 'a'.repeat(300) + '.md'])
      await expect(ipcMain.invoke('app:open-shared-file', project, file)).rejects.toThrow();
    for (const value of [42, '../private', '/not-a-known-project', project + '\0'])
      await expect(ipcMain.invoke('app:open-shared-file', value, 'memory.md')).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled();
  });
  it('refuses symlinked files, a symlinked subdirectory and non-regular files', async () => {
    const { ipcMain, openPath } = host();
    const outside = path.join(project, 'human.txt'); await writeFile(outside, 'Private');
    await rm(path.join(project, '.parley', 'memory.md')); await symlink(outside, path.join(project, '.parley', 'memory.md'));
    await expect(ipcMain.invoke('app:open-shared-file', project, 'memory.md')).rejects.toThrow();
    await rm(path.join(project, '.parley', 'plans'), { recursive: true }); await mkdir(path.join(project, 'elsewhere'));
    await writeFile(path.join(project, 'elsewhere', PLAN), 'Foreign'); await symlink(path.join(project, 'elsewhere'), path.join(project, '.parley', 'plans'));
    await expect(ipcMain.invoke('app:open-shared-file', project, `plans/${PLAN}`)).rejects.toThrow();
    await mkdir(path.join(project, '.parley', 'backlog.md'));
    await expect(ipcMain.invoke('app:open-shared-file', project, 'backlog.md')).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled(); expect(await readFile(outside, 'utf8')).toBe('Private');
  });
  it('refuses an unknown project and gives the same safe error for a missing file and a failing editor', async () => {
    const { ipcMain, openPath } = host();
    await expect(ipcMain.invoke('app:open-shared-file', path.join(project, 'other'), 'memory.md')).rejects.toThrow();
    openPath.mockResolvedValue('/private editor error');
    const failed = await Promise.resolve(ipcMain.invoke('app:open-shared-file', project, 'memory.md')).catch((value: unknown) => value);
    expect(String(failed)).not.toContain('/private editor error'); expect(String(failed)).not.toContain(project);
    const missing = await Promise.resolve(ipcMain.invoke('app:open-shared-file', project, 'history-shared/w-01-r-01.md')).catch((value: unknown) => value);
    expect(String(missing)).not.toContain(project);
  });
  it('a linked worktree project opens the file of the main copy shared directory, never its own', async () => {
    const run = (await import('node:util')).promisify((await import('node:child_process')).execFile);
    const main = path.join(project, 'main'), participant = path.join(project, 'participant');
    await mkdir(main);
    await run('git', ['init', '-b', 'main', main]);
    await run('git', ['-C', main, 'config', 'user.name', 'Fixture']); await run('git', ['-C', main, 'config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(main, 'README.md'), 'Fixture'); await run('git', ['-C', main, 'add', 'README.md']); await run('git', ['-C', main, 'commit', '-m', 'fixture']);
    await run('git', ['-C', main, 'worktree', 'add', '-b', 'participant', participant]);
    await mkdir(path.join(main, '.parley')); await writeFile(path.join(main, '.parley', 'memory.md'), 'Shared main memory');
    snapshot = { entries: [{ projectPath: participant, map: { work: { id: 'w-01' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
    const { ipcMain, openPath } = host();
    expect(await ipcMain.invoke('app:open-shared-file', participant, 'memory.md')).toEqual({ opened: true });
    expect(openPath).toHaveBeenCalledWith(path.join(main, '.parley', 'memory.md'));
    await expect(readFile(path.join(participant, '.parley', 'memory.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});


describe('app:save-recipe project recipe boundary', () => {
  let project: string; let roots: RootsRegistry; let snapshot: WorksSnapshot;
  const agents = [
    { role: 'builtin:planner', worktree: false, lead: true, count: 1 },
    { role: 'builtin:executor', worktree: true, lead: false, count: 1 },
  ];
  const request = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    projectPath: project, file: 'payments-change', name: 'Payments change', description: 'Plan and build', mode: 'verified', agents, playbook: 'Ask first.\n', replace: false, ...patch });
  const file = (): string => path.join(project, '.parley', 'recipes', 'payments-change.md');
  beforeEach(async () => {
    project = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-save-recipe-ipc-')));
    snapshot = { entries: [{ projectPath: project, map: { work: { id: 'w-1' }, sessions: [] } }], branches: {} } as unknown as WorksSnapshot;
    roots = createRootsRegistry({ list: async () => snapshot, onChange: () => () => {}, onConnected: () => () => {} });
  });
  afterEach(async () => { await rm(project, { recursive: true, force: true }); });

  it('writes only the fixed recipe file of a known project and opens it', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    expect(await ipcMain.invoke('app:save-recipe', request())).toEqual({ status: 'saved', id: 'project:payments-change', opened: true });
    expect(openPath).toHaveBeenCalledWith(file());
    expect(await readFile(file(), 'utf8')).toContain('name: "Payments change"');
    expect(await readdir(path.join(project, '.parley', 'recipes'))).toEqual(['payments-change.md']);
  });

  it('does not overwrite an existing file without an explicit replace', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    await ipcMain.invoke('app:save-recipe', request());
    const before = await readFile(file(), 'utf8'); openPath.mockClear();
    expect(await ipcMain.invoke('app:save-recipe', request({ description: 'Changed' }))).toEqual({ status: 'exists' });
    expect(await readFile(file(), 'utf8')).toBe(before); expect(openPath).not.toHaveBeenCalled();
    expect(await ipcMain.invoke('app:save-recipe', request({ description: 'Changed', replace: true }))).toMatchObject({ status: 'saved' });
    expect(await readFile(file(), 'utf8')).toContain('description: "Changed"');
  });

  it('rejects a file name with ../ or a slash, and arbitrary projects, before touching the disk', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    for (const bad of [request({ file: '../escape' }), request({ file: '../../etc/x' }), request({ file: 'a/b' }), request({ file: '/abs' }), request({ file: 'a\\b' }),
      request({ file: 'x.md' }), request({ projectPath: '/not-a-known-project' }), request({ projectPath: '../private' }), 42, null])
      await expect(ipcMain.invoke('app:save-recipe', bad)).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled(); expect(await readdir(project)).toEqual([]);
  });

  it('keeps the saved recipe when the editor cannot open it, and reports that', async () => {
    const { ipcMain, connection, openPath } = setup({ roots }); vi.mocked(connection.call).mockResolvedValue(snapshot);
    openPath.mockResolvedValue('/private editor error');
    expect(await ipcMain.invoke('app:save-recipe', request())).toEqual({ status: 'saved', id: 'project:payments-change', opened: false });
    expect(await readFile(file(), 'utf8')).toContain('Payments change');
  });
});

describe('реестр страниц агента: humanBusy (этап D)', () => {
  const page = { kind: 'page', generation: 'g1', webContentsId: 7, workKey: '/p w-1', owner: { kind: 'session', sessionId: 's-02' }, pageId: 'bp-aaaaaa', visible: true };
  it('humanBusy переносится; нет поля — false; не boolean — запись отклонена', () => {
    expect(parseAgentRegistration({ ...page, humanBusy: true })).toMatchObject({ kind: 'page', humanBusy: true });
    expect(parseAgentRegistration(page)).toMatchObject({ kind: 'page', humanBusy: false });
    expect(parseAgentRegistration({ ...page, humanBusy: 'yes' })).toBeNull();
  });
});

describe('страницы сервиса: каналы чтения (план 2026-12-11-browser-service-pages, задача 2.1b)', () => {
  const failureOf = async (promise: unknown): Promise<{ code: string; message: string } | 'resolved'> => {
    try {
      await promise;
    } catch (error) {
      const { code, message } = decodeIpcError(error);
      return { code, message };
    }
    return 'resolved';
  };
  const refusal = (message: string) => ({ code: 'bad_request', message });

  const snapshot: ServicePagesSnapshot = {
    workKey: '/p w-1',
    panels: { 'session:s-02': { paused: false, agentAt: null, pages: [{ id: 'bp-aaaaaa', agentId: 't1', url: 'http://127.0.0.1:5173/' }] } },
  };
  const state: ServicePageState = {
    workKey: '/p w-1',
    pageId: 'bp-aaaaaa',
    webContentsId: 7,
    url: 'http://127.0.0.1:5173/',
    title: '',
    loading: true,
    canGoBack: false,
    canGoForward: false,
    crashed: false,
    loadError: null,
    favicon: null,
    authRequest: { requestId: 'r1', webContentsId: 7, host: '127.0.0.1:5173', realm: 'dev', isProxy: false, retry: false },
    certRequest: null,
  };

  function pagesSetup() {
    const main = { id: 1 };
    let current: unknown = main;
    const feed = {
      pagesOf: vi.fn<(workKey: string) => ServicePagesSnapshot>(() => snapshot),
      stateOf: vi.fn((_workKey: string, pageId: string): ServicePageState | null => (pageId === state.pageId ? state : null)),
    };
    const pages = fakeServicePages();
    const { ipcMain } = setup({ pages: { ...pages, feed, mainWindow: () => current as WebContents | null } });
    const call = (sender: unknown, channel: string, ...args: unknown[]) => ipcMain.invokeWithEvent(channel, { sender }, ...args);
    const setMainWindow = (next: unknown): void => {
      current = next;
    };
    return { feed, pages, human: pages.human, mirror: pages.mirror, main, call, setMainWindow };
  }

  it('главное окно получает снимок ленты и состояние страницы с ждущим запросом пароля', async () => {
    const { feed, main, call } = pagesSetup();
    expect(await call(main, 'browser:service-pages')).toBe(true);
    expect(await call(main, 'browser:pages-of', '/p w-1')).toEqual(snapshot);
    expect(feed.pagesOf).toHaveBeenCalledWith('/p w-1');
    expect(await call(main, 'browser:page-state-of', '/p w-1', 'bp-aaaaaa')).toEqual(state);
    expect(feed.stateOf).toHaveBeenCalledWith('/p w-1', 'bp-aaaaaa');
  });

  it('другой отправитель: service-pages — false, чтение — bad_request, лента не спрошена', async () => {
    const { feed, call } = pagesSetup();
    const other = { id: 1 };
    expect(await call(other, 'browser:service-pages')).toBe(false);
    expect(await failureOf(call(other, 'browser:pages-of', '/p w-1'))).toEqual(refusal('not the main window'));
    expect(await failureOf(call(other, 'browser:page-state-of', '/p w-1', 'bp-aaaaaa'))).toEqual(refusal('not the main window'));
    expect(feed.pagesOf).not.toHaveBeenCalled();
    expect(feed.stateOf).not.toHaveBeenCalled();
  });

  it('главное окно сменилось — принимается новое, прежнее отклоняется; окна нет — отклоняются все', async () => {
    const { main, call, setMainWindow } = pagesSetup();
    const next = { id: 2 };
    setMainWindow(next);
    expect(await call(next, 'browser:service-pages')).toBe(true);
    expect(await call(next, 'browser:pages-of', '/p w-1')).toEqual(snapshot);
    expect(await call(main, 'browser:service-pages')).toBe(false);
    expect(await failureOf(call(main, 'browser:pages-of', '/p w-1'))).toEqual(refusal('not the main window'));

    setMainWindow(null);
    expect(await call(next, 'browser:service-pages')).toBe(false);
    expect(await failureOf(call(next, 'browser:page-state-of', '/p w-1', 'bp-aaaaaa'))).toEqual(refusal('not the main window'));
  });

  it('путь выключен: service-pages — false, чтение — bad_request', async () => {
    const { ipcMain } = setup();
    const call = (channel: string, ...args: unknown[]) => ipcMain.invokeWithEvent(channel, { sender: { id: 1 } }, ...args);
    expect(await call('browser:service-pages')).toBe(false);
    expect(await failureOf(call('browser:pages-of', '/p w-1'))).toEqual(refusal('service pages are off'));
    expect(await failureOf(call('browser:page-state-of', '/p w-1', 'bp-aaaaaa'))).toEqual(refusal('service pages are off'));
  });

  it('негодный workKey или pageId — bad_request до ленты; неизвестная страница — bad_request', async () => {
    const { feed, main, call } = pagesSetup();
    for (const workKey of ['', '__proto__', 'x'.repeat(4097), 42, null, undefined]) {
      expect(await failureOf(call(main, 'browser:pages-of', workKey)), String(workKey)).toEqual(refusal('invalid work key'));
      expect(await failureOf(call(main, 'browser:page-state-of', workKey, 'bp-aaaaaa')), String(workKey)).toEqual(refusal('invalid work key'));
    }
    for (const pageId of ['', 'browser:abc123', `bp-${'x'.repeat(198)}`, 42, null, undefined]) {
      expect(await failureOf(call(main, 'browser:page-state-of', '/p w-1', pageId)), String(pageId)).toEqual(refusal('invalid page id'));
    }
    expect(feed.pagesOf).not.toHaveBeenCalled();
    expect(feed.stateOf).not.toHaveBeenCalled();

    // Ровно 200 знаков — годный id, но такой страницы нет.
    for (const pageId of ['bp-zzzzzz', `bp-${'x'.repeat(197)}`]) {
      expect(await failureOf(call(main, 'browser:page-state-of', '/p w-1', pageId))).toEqual(refusal('unknown browser page'));
    }
  });

  describe('команды окна (задача 2.1d)', () => {
    const W = '/p w-1';
    const P = 'bp-aaaaaa';
    const url = 'http://127.0.0.1:5173/';
    const session = { kind: 'session', sessionId: 's-02' };
    const room = { kind: 'room', roomId: 'r-01' };

    const channels: Array<{ channel: string; args: unknown[]; method: keyof HumanPages; called: unknown[]; answer: HumanResult | undefined }> = [
      { channel: 'browser:page-open', args: [W, 'session:s-02', { id: P, url }], method: 'open', called: [W, session, { id: P, url }], answer: { ok: false, reason: 'limit' } },
      { channel: 'browser:page-close', args: [W, P], method: 'close', called: [W, P], answer: { ok: false, reason: 'unknown' } },
      { channel: 'browser:page-command', args: [W, P, { kind: 'back' }], method: 'command', called: [W, P, { kind: 'back' }], answer: { ok: false, reason: 'bad-url' } },
      {
        channel: 'browser:page-present',
        args: [W, P, { width: 400.4, height: 899.5 }],
        method: 'present',
        called: [W, P, { width: 400, height: 900 }],
        answer: { ok: false, reason: 'not-loaded', message: 'busy' },
      },
      { channel: 'browser:page-unpresent', args: [W, P], method: 'unpresent', called: [W, P], answer: undefined },
      { channel: 'browser:page-busy', args: [W, P, true], method: 'busy', called: [W, P, true], answer: undefined },
      { channel: 'browser:panel-paused', args: [W, 'room:r-01', false], method: 'panelPaused', called: [W, room, false], answer: undefined },
      { channel: 'browser:panel-drop', args: [W, 'session:s-02'], method: 'panelDrop', called: [W, session], answer: undefined },
    ];

    it.each(channels)('$channel: от главного окна зовёт human.$method и отдаёт его ответ', async ({ channel, args, method, called, answer }) => {
      const { human, main, call } = pagesSetup();
      expect(await call(main, channel, ...args)).toEqual(answer);
      expect(human[method].mock.calls).toEqual([called]);
    });

    it.each(channels)('$channel: другой отправитель и окна нет — bad_request, human.$method не вызван', async ({ channel, args, method }) => {
      const { human, main, call, setMainWindow } = pagesSetup();
      expect(await failureOf(call({ id: 1 }, channel, ...args))).toEqual(refusal('not the main window'));
      setMainWindow(null);
      expect(await failureOf(call(main, channel, ...args))).toEqual(refusal('not the main window'));
      expect(human[method]).not.toHaveBeenCalled();
    });

    it.each(channels)('$channel: путь выключен — bad_request', async ({ channel, args }) => {
      const { ipcMain } = setup();
      expect(await failureOf(ipcMain.invokeWithEvent(channel, { sender: { id: 1 } }, ...args))).toEqual(refusal('service pages are off'));
    });

    it.each(channels)('$channel: негодный workKey — bad_request до human', async ({ channel, args, method }) => {
      const { human, main, call } = pagesSetup();
      for (const workKey of ['', '__proto__', 'x'.repeat(4097), 42, null]) {
        expect(await failureOf(call(main, channel, workKey, ...args.slice(1))), String(workKey)).toEqual(refusal('invalid work key'));
      }
      expect(human[method]).not.toHaveBeenCalled();
    });

    it('негодный pageId — bad_request на каждом канале страницы', async () => {
      const { human, main, call } = pagesSetup();
      for (const pageId of ['', 'browser:abc123', `bp-${'x'.repeat(198)}`, 42, null, undefined]) {
        for (const [channel, ...rest] of [
          ['browser:page-close'],
          ['browser:page-command', { kind: 'back' }],
          ['browser:page-present', { width: 400, height: 900 }],
          ['browser:page-unpresent'],
          ['browser:page-busy', true],
        ] as const) {
          expect(await failureOf(call(main, channel, W, pageId, ...rest)), `${channel} ${String(pageId)}`).toEqual(refusal('invalid page id'));
        }
      }
      for (const method of Object.values(human)) expect(method).not.toHaveBeenCalled();
    });

    it('негодный ключ хозяина — bad_request на каждом канале панели и открытия', async () => {
      const { human, main, call } = pagesSetup();
      for (const ownerKey of ['', 's-02', 'session:', 'room:', 'tab:s-02', `session:${'x'.repeat(193)}`, 42, null, session]) {
        for (const [channel, ...rest] of [['browser:page-open', { id: P, url }], ['browser:panel-paused', true], ['browser:panel-drop']] as const) {
          expect(await failureOf(call(main, channel, W, ownerKey, ...rest)), `${channel} ${String(ownerKey)}`).toEqual(refusal('invalid owner key'));
        }
      }
      for (const method of Object.values(human)) expect(method).not.toHaveBeenCalled();
    });

    it('page-open: негодная страница — bad_request; пустой адрес годен; в human уходит новый объект из своих полей', async () => {
      const { human, main, call } = pagesSetup();
      const bad = [
        null,
        'bp-aaaaaa',
        {},
        { url },
        { id: 'browser:abc123', url },
        { id: `bp-${'x'.repeat(198)}`, url },
        { id: P },
        { id: P, url: 42 },
        { id: P, url: 'x'.repeat(8193) },
        { id: P, url, viewport: null },
        { id: P, url, viewport: { width: 0, height: 900, mobile: false, dpr: 1 } },
      ];
      for (const page of bad) {
        expect(await failureOf(call(main, 'browser:page-open', W, 'session:s-02', page)), JSON.stringify(page)).toEqual(refusal('invalid page'));
      }
      expect(human.open).not.toHaveBeenCalled();

      await call(main, 'browser:page-open', W, 'session:s-02', { id: P, url: '' });
      const sent = { id: P, url, viewport: { width: 800, height: 600, mobile: false, dpr: 2, extra: 1 }, openedBy: 'agent' };
      await call(main, 'browser:page-open', W, 'session:s-02', sent);
      expect(human.open.mock.calls.map(([, , page]) => page)).toStrictEqual([
        { id: P, url: '' },
        { id: P, url, viewport: { width: 800, height: 600, mobile: false, dpr: 2 } },
      ]);
      expect(human.open.mock.calls[1]?.[2]).not.toBe(sent);
    });

    it('адрес, который владелец открыл сам, записывается до загрузки: новая вкладка и адресная строка; отказ записи команду не отменяет', async () => {
      const { human, pages, main, call } = pagesSetup();
      const order: string[] = [];
      pages.ownerOpened.mockImplementation(async () => { order.push('note'); });
      human.open.mockImplementation(() => { order.push('open'); return { ok: true }; });
      await call(main, 'browser:page-open', W, 'session:s-02', { id: P, url });
      await call(main, 'browser:page-command', W, P, { kind: 'navigate', url });
      await call(main, 'browser:page-command', W, P, { kind: 'reload' });
      expect(pages.ownerOpened.mock.calls).toEqual([[W, { owner: session }, url], [W, { pageId: P }, url]]);
      expect(order).toEqual(['note', 'open', 'note']);
      pages.ownerOpened.mockRejectedValueOnce(new Error('synthetic'));
      await call(main, 'browser:page-command', W, P, { kind: 'navigate', url });
      expect(human.command).toHaveBeenCalledTimes(3);
    });

    it('page-command: неизвестный kind, navigate без url и негодный viewport — bad_request до human', async () => {
      const { human, main, call } = pagesSetup();
      const bad = [
        null,
        'back',
        [],
        {},
        { kind: 'close' },
        { kind: 'navigate' },
        { kind: 'navigate', url: 42 },
        { kind: 'navigate', url: 'x'.repeat(8193) },
        { kind: 'viewport' },
        { kind: 'viewport', viewport: { preset: 'нет такого', rotated: false, dpr: 1 } },
      ];
      for (const command of bad) {
        expect(await failureOf(call(main, 'browser:page-command', W, P, command)), JSON.stringify(command)).toEqual(refusal('invalid page command'));
      }
      expect(human.command).not.toHaveBeenCalled();
    });

    it('page-command: в human уходит новый объект только из полей своего вида', async () => {
      const { human, main, call } = pagesSetup();
      const sent = [
        { kind: 'navigate', url, viewport: null, extra: 1 },
        { kind: 'back', url },
        { kind: 'forward', url },
        { kind: 'reload', hard: true },
        { kind: 'stop', extra: 1 },
        { kind: 'viewport', viewport: null, url },
        { kind: 'viewport', viewport: { width: 800, height: 600, mobile: true, dpr: 2, extra: 1 } },
      ];
      for (const command of sent) await call(main, 'browser:page-command', W, P, command);
      const received = human.command.mock.calls.map(([, , command]) => command);
      expect(received).toStrictEqual([
        { kind: 'navigate', url },
        { kind: 'back' },
        { kind: 'forward' },
        { kind: 'reload' },
        { kind: 'stop' },
        { kind: 'viewport', viewport: null },
        { kind: 'viewport', viewport: { width: 800, height: 600, mobile: true, dpr: 2 } },
      ]);
      received.forEach((command, index) => expect(command).not.toBe(sent[index]));
    });

    it('page-present: размер 0, округляющийся в 0, Infinity и мусор — bad_request', async () => {
      const { human, main, call } = pagesSetup();
      const bad = [
        null,
        {},
        { width: 0, height: 900 },
        { width: 400, height: 0 },
        { width: 0.4, height: 900 },
        { width: Number.POSITIVE_INFINITY, height: 900 },
        { width: 400, height: Number.NaN },
        { width: -400, height: 900 },
        { width: 100_001, height: 900 },
        { width: '400', height: 900 },
      ];
      for (const size of bad) {
        expect(await failureOf(call(main, 'browser:page-present', W, P, size)), JSON.stringify(size)).toEqual(refusal('invalid page size'));
      }
      expect(human.present).not.toHaveBeenCalled();
    });

    it('panel-paused: pausePanel зовётся только при paused: true и после human.panelPaused; при false — нет', async () => {
      const { human, main, call } = pagesSetup();
      agentOps.pausePanel.mockClear();
      await call(main, 'browser:panel-paused', W, 'room:r-01', false);
      expect(agentOps.pausePanel).not.toHaveBeenCalled();
      await call(main, 'browser:panel-paused', W, 'room:r-01', true);
      expect(agentOps.pausePanel.mock.calls).toEqual([[W, room]]);
      expect(human.panelPaused.mock.calls).toEqual([[W, room, false], [W, room, true]]);
      expect(human.panelPaused.mock.invocationCallOrder[1]).toBeLessThan(agentOps.pausePanel.mock.invocationCallOrder[0] ?? 0);
    });

    it('page-busy и panel-paused принимают только boolean', async () => {
      const { human, main, call } = pagesSetup();
      for (const flag of [undefined, null, 0, 1, 'true']) {
        expect(await failureOf(call(main, 'browser:page-busy', W, P, flag)), String(flag)).toEqual(refusal('invalid busy flag'));
        expect(await failureOf(call(main, 'browser:panel-paused', W, 'session:s-02', flag)), String(flag)).toEqual(refusal('invalid paused flag'));
      }
      expect(human.busy).not.toHaveBeenCalled();
      expect(human.panelPaused).not.toHaveBeenCalled();
    });
  });

  describe('кадры и ввод зеркала (задача 2.2d)', () => {
    const W = '/p w-1';
    const P = 'bp-aaaaaa';
    const mouse = { kind: 'mouse', type: 'down', fx: 0.5, fy: 0.25, button: 0, buttons: 1, clickCount: 1, modifiers: 0 };
    const wheel = { kind: 'wheel', fx: 0.5, fy: 0.5, dx: 0, dy: 120, modifiers: 0 };
    const key = { kind: 'key', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 8 };
    const text = { kind: 'text', text: 'привет' };

    const channels = [
      { channel: 'browser:page-present', args: [W, P, { width: 400, height: 900 }], method: 'shown' },
      { channel: 'browser:page-unpresent', args: [W, P], method: 'hidden' },
      { channel: 'browser:page-frame-ack', args: [W, P, 1], method: 'ack' },
      { channel: 'browser:page-input', args: [W, P, [text]], method: 'input' },
    ] as const;

    it.each(channels)('$channel: чужой отправитель, окна нет и выключенный путь — bad_request, зеркало не тронуто', async ({ channel, args }) => {
      const { mirror, main, call, setMainWindow } = pagesSetup();
      expect(await failureOf(call({ id: 1 }, channel, ...args))).toEqual(refusal('not the main window'));
      setMainWindow(null);
      expect(await failureOf(call(main, channel, ...args))).toEqual(refusal('not the main window'));
      const off = setup();
      expect(await failureOf(off.ipcMain.invokeWithEvent(channel, { sender: { id: 1 } }, ...args))).toEqual(refusal('service pages are off'));
      for (const method of Object.values(mirror)) expect(method).not.toHaveBeenCalled();
    });

    it.each(channels)('$channel: негодный workKey и pageId — bad_request, зеркало не тронуто', async ({ channel, args }) => {
      const { mirror, main, call } = pagesSetup();
      for (const workKey of ['', '__proto__', 'x'.repeat(4097), 42, null]) {
        expect(await failureOf(call(main, channel, workKey, ...args.slice(1))), String(workKey)).toEqual(refusal('invalid work key'));
      }
      for (const pageId of ['', 'browser:abc123', `bp-${'x'.repeat(198)}`, 42, null, undefined]) {
        expect(await failureOf(call(main, channel, W, pageId, ...args.slice(2))), String(pageId)).toEqual(refusal('invalid page id'));
      }
      for (const method of Object.values(mirror)) expect(method).not.toHaveBeenCalled();
    });

    it('page-present: mirror.shown после ответа human.present, ответ окну — ответ human.present', async () => {
      const { human, mirror, main, call } = pagesSetup();
      const order: string[] = [];
      human.present.mockImplementation(async () => {
        order.push('present');
        return { ok: true };
      });
      mirror.shown.mockImplementation(() => void order.push('shown'));
      expect(await call(main, 'browser:page-present', W, P, { width: 400, height: 900 })).toEqual({ ok: true });
      expect(order).toEqual(['present', 'shown']);
      expect(mirror.shown.mock.calls).toEqual([[W, P]]);
    });

    it('page-present: human.present отказал — mirror.shown всё равно позван, окно получает отказ', async () => {
      const { human, mirror, main, call } = pagesSetup();
      human.present.mockRejectedValue(new Error('boom'));
      expect(await failureOf(call(main, 'browser:page-present', W, P, { width: 400, height: 900 }))).not.toBe('resolved');
      expect(mirror.shown.mock.calls).toEqual([[W, P]]);
    });

    it('page-unpresent: mirror.hidden раньше human.unpresent', async () => {
      const { human, mirror, main, call } = pagesSetup();
      const order: string[] = [];
      mirror.hidden.mockImplementation(() => void order.push('hidden'));
      human.unpresent.mockImplementation(() => void order.push('unpresent'));
      await call(main, 'browser:page-unpresent', W, P);
      expect(order).toEqual(['hidden', 'unpresent']);
      expect(mirror.hidden.mock.calls).toEqual([[W, P]]);
      expect(human.unpresent.mock.calls).toEqual([[W, P]]);
    });

    it('page-frame-ack: годный номер доходит до mirror.ack; 0, дробный, отрицательный, строка и больше предела — bad_request', async () => {
      const { mirror, main, call } = pagesSetup();
      await call(main, 'browser:page-frame-ack', W, P, 7);
      await call(main, 'browser:page-frame-ack', W, P, Number.MAX_SAFE_INTEGER);
      expect(mirror.ack.mock.calls).toEqual([[W, P, 7], [W, P, Number.MAX_SAFE_INTEGER]]);
      mirror.ack.mockClear();
      for (const seq of [0, -1, 1.5, '1', null, undefined, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        expect(await failureOf(call(main, 'browser:page-frame-ack', W, P, seq)), String(seq)).toEqual(refusal('invalid frame number'));
      }
      expect(mirror.ack).not.toHaveBeenCalled();
    });

    it('page-input: негодная пачка отклоняется целиком, mirror.input не зван', async () => {
      const { mirror, main, call } = pagesSetup();
      const bad: unknown[] = [
        undefined,
        null,
        'a',
        {},
        [],
        Array.from({ length: 65 }, () => text),
        [text, { kind: 'drag' }],
        [text, null],
        [{ kind: 'mouse', type: 'click', fx: 0, fy: 0, button: 0, buttons: 0, clickCount: 0, modifiers: 0 }],
        [{ ...mouse, fx: NaN }],
        [{ ...mouse, fx: Infinity }],
        [{ ...mouse, fx: 3 }],
        [{ ...mouse, fy: -1.5 }],
        [{ ...mouse, button: 3 }],
        [{ ...mouse, buttons: 8 }],
        [{ ...mouse, clickCount: 4 }],
        [{ ...mouse, modifiers: 16 }],
        [{ ...mouse, modifiers: 1.5 }],
        [{ ...wheel, dx: 10_001 }],
        [{ ...wheel, dy: NaN }],
        [{ ...key, key: '' }],
        [{ ...key, key: 'x'.repeat(33) }],
        [{ ...key, code: 'x'.repeat(33) }],
        [{ ...key, keyCode: 256 }],
        [{ ...key, type: 'press' }],
        [{ kind: 'text', text: '' }],
        [{ kind: 'text', text: 'x'.repeat(AGENT_LIMITS.text + 1) }],
        [{ kind: 'text', text: 42 }],
      ];
      for (const events of bad) {
        expect(await failureOf(call(main, 'browser:page-input', W, P, events)), JSON.stringify(events)?.slice(0, 80)).toEqual(refusal('invalid page input'));
      }
      expect(mirror.input).not.toHaveBeenCalled();
    });

    it('page-input: границы допустимого проходят; пачка ровно 64 событий годна', async () => {
      const { mirror, main, call } = pagesSetup();
      const edge = [
        { ...mouse, type: 'move', fx: -1, fy: 2, button: 2, buttons: 7, clickCount: 3, modifiers: 15 },
        { ...wheel, dx: -10_000, dy: 10_000, modifiers: 15 },
        { ...key, key: 'x'.repeat(32), code: '', keyCode: 0 },
        { kind: 'text', text: 'x'.repeat(AGENT_LIMITS.text) },
      ];
      await call(main, 'browser:page-input', W, P, edge);
      await call(main, 'browser:page-input', W, P, Array.from({ length: 64 }, () => text));
      expect(mirror.input.mock.calls[0]).toEqual([W, P, edge]);
      expect(mirror.input.mock.calls[1]?.[2]).toHaveLength(64);
    });

    it('page-input: годная пачка всех четырёх видов доходит новыми объектами без лишних полей', async () => {
      const { mirror, main, call } = pagesSetup();
      const sent = [
        { ...mouse, extra: 1 },
        { ...wheel, extra: 1 },
        { ...key, extra: 1 },
        { ...text, extra: 1 },
      ];
      expect(await call(main, 'browser:page-input', W, P, sent)).toBeUndefined();
      const received = mirror.input.mock.calls[0]?.[2];
      expect(mirror.input.mock.calls[0]?.slice(0, 2)).toEqual([W, P]);
      expect(received).toStrictEqual([mouse, wheel, key, text]);
      received?.forEach((event, index) => expect(event).not.toBe(sent[index]));
    });

    it('page-input: mirror.input вернул false — окну это не ошибка', async () => {
      const { mirror, main, call } = pagesSetup();
      mirror.input.mockReturnValue(false);
      expect(await call(main, 'browser:page-input', W, P, [text])).toBeUndefined();
    });
  });
});

describe('страницы сервиса: гость моста и раскладки (задача 2.1d)', () => {
  const codeOf = async (promise: unknown): Promise<string> => {
    try {
      await promise;
    } catch (error) {
      return decodeIpcError(error).code;
    }
    return 'resolved';
  };

  it('open-devtools и find принимают страницу сервиса; главное окно, чужая сессия и уничтоженный гость — bad_request', async () => {
    // Страница сервиса по `getType()` — `window`: пускает её только реестр.
    const window = fakeBrowserContents(1, 'window');
    const page = fakeBrowserContents(20, 'window');
    const foreignPage = fakeBrowserContents(21, 'window', otherSession);
    const deadPage = fakeBrowserContents(22, 'window');
    deadPage.isDestroyed.mockReturnValue(true);
    const foreignGuest = fakeBrowserContents(8, 'webview', otherSession);
    const pages = fakeServicePages();
    pages.isPage.mockImplementation((id) => [20, 21, 22].includes(id));
    const { ipcMain } = setup({
      pages,
      webContents: new Map<number, unknown>([[1, window], [8, foreignGuest], [20, page], [21, foreignPage], [22, deadPage]]),
    });

    for (const id of [1, 8, 21, 22, 404]) {
      expect(await codeOf(ipcMain.invoke('browser:open-devtools', id)), String(id)).toBe('bad_request');
      expect(await codeOf(ipcMain.invoke('browser:find', id, 'abc', true)), String(id)).toBe('bad_request');
    }
    for (const contents of [window, foreignGuest, foreignPage, deadPage]) {
      expect(contents.openDevTools).not.toHaveBeenCalled();
      expect(contents.findInPage).not.toHaveBeenCalled();
    }

    await ipcMain.invoke('browser:open-devtools', 20);
    expect(page.openDevTools).toHaveBeenCalledTimes(1);
    const found = ipcMain.invoke('browser:find', 20, 'abc', true) as Promise<unknown>;
    page.emit('found-in-page', {}, { requestId: 1, matches: 2, activeMatchOrdinal: 1, finalUpdate: true });
    expect(await found).toEqual({ matches: 2, active: 1 });
  });

  it('страница панели гостевой сессии: мост пускает её из профиля сессии, clear-data чистит и его; webview этого профиля — отказ', async () => {
    const profile = { clearStorageData: vi.fn(async () => {}), clearCache: vi.fn(async () => {}) };
    const page = fakeBrowserContents(20, 'window', profile);
    const guest = fakeBrowserContents(7, 'webview', profile);
    const pages = fakeServicePages();
    pages.isPage.mockImplementation((id) => id === 20);
    pages.guestSessions.mockReturnValue([profile]);
    annotate.start.mockClear();
    const { ipcMain } = setup({ pages, webContents: new Map<number, unknown>([[20, page], [7, guest]]) });

    await ipcMain.invoke('browser:annotate-start', 20);
    expect(annotate.start).toHaveBeenCalledWith(20);
    await ipcMain.invoke('browser:zoom', 20, 1);
    expect(page.setZoomLevel).toHaveBeenCalledWith(2);
    expect(await codeOf(ipcMain.invoke('browser:annotate-start', 7))).toBe('bad_request');

    await ipcMain.invoke('browser:clear-data');
    expect(profile.clearStorageData).toHaveBeenCalledTimes(1);
    expect(profile.clearCache).toHaveBeenCalledTimes(1);
  });

  it('open-devtools: страница сервиса — отдельным окном (detach), гость webview — без аргументов', async () => {
    const page = fakeBrowserContents(20, 'window');
    const guest = fakeBrowserContents(7, 'webview');
    const pages = fakeServicePages();
    pages.isPage.mockImplementation((id) => id === 20);
    const { ipcMain } = setup({ pages, webContents: new Map<number, unknown>([[20, page], [7, guest]]) });

    await ipcMain.invoke('browser:open-devtools', 20);
    expect(page.openDevTools.mock.calls).toEqual([[{ mode: 'detach' }]]);

    await ipcMain.invoke('browser:open-devtools', 7);
    expect(guest.openDevTools.mock.calls).toEqual([[]]);
  });

  it('zoom и stop-find принимают страницу сервиса: шаг 1 — getZoomLevel()+1, шаг 0 — 0, stop-find — clearSelection', async () => {
    const page = fakeBrowserContents(20, 'window');
    const pages = fakeServicePages();
    pages.isPage.mockImplementation((id) => id === 20);
    const { ipcMain } = setup({ pages, webContents: new Map<number, unknown>([[20, page]]) });

    await ipcMain.invoke('browser:zoom', 20, 1);
    expect(page.setZoomLevel).toHaveBeenLastCalledWith(2);
    await ipcMain.invoke('browser:zoom', 20, 0);
    expect(page.setZoomLevel).toHaveBeenLastCalledWith(0);

    await ipcMain.invoke('browser:stop-find', 20);
    expect(page.stopFindInPage.mock.calls).toEqual([['clearSelection']]);
  });

  it('без страниц сервиса тот же webContents — не гость', async () => {
    const page = fakeBrowserContents(20, 'window');
    const { ipcMain } = setup({ webContents: new Map<number, unknown>([[20, page]]) });
    expect(await codeOf(ipcMain.invoke('browser:open-devtools', 20))).toBe('bad_request');
    expect(page.openDevTools).not.toHaveBeenCalled();
  });

  it('app:remove-layout и app:retain-layouts зовут removeWork и retainWorks после раскладки', async () => {
    const pages = fakeServicePages();
    const { ipcMain, layoutStore } = setup({ pages });
    await ipcMain.invoke('app:remove-layout', 'w-01');
    expect(layoutStore.remove).toHaveBeenCalledWith('w-01');
    expect(pages.removeWork.mock.calls).toEqual([['w-01']]);

    await ipcMain.invoke('app:retain-layouts', ['w-01', 'w-02']);
    expect(layoutStore.retain).toHaveBeenCalledWith(['w-01', 'w-02']);
    expect(pages.retainWorks.mock.calls).toEqual([[['w-01', 'w-02']]]);
  });

  it('негодный ключ или отказ раскладки — страницы не трогаются', async () => {
    const pages = fakeServicePages();
    const { ipcMain, layoutStore } = setup({ pages });
    await expect(ipcMain.invoke('app:remove-layout', '__proto__')).rejects.toThrow();
    await expect(ipcMain.invoke('app:retain-layouts', ['w-01', 1])).rejects.toThrow();
    vi.mocked(layoutStore.remove).mockRejectedValueOnce(new Error('disk'));
    vi.mocked(layoutStore.retain).mockRejectedValueOnce(new Error('disk'));
    await expect(ipcMain.invoke('app:remove-layout', 'w-01')).rejects.toThrow();
    await expect(ipcMain.invoke('app:retain-layouts', ['w-01'])).rejects.toThrow();
    expect(pages.removeWork).not.toHaveBeenCalled();
    expect(pages.retainWorks).not.toHaveBeenCalled();
  });

  it('отказ removeWork и retainWorks ответ канала не меняет и пишется в журнал', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const pages = fakeServicePages();
      const failure = new Error('pages');
      pages.removeWork.mockImplementation(() => {
        throw failure;
      });
      pages.retainWorks.mockImplementation(() => {
        throw failure;
      });
      const { ipcMain } = setup({ pages });
      await expect(ipcMain.invoke('app:remove-layout', 'w-01')).resolves.toBeUndefined();
      await expect(ipcMain.invoke('app:retain-layouts', ['w-01'])).resolves.toBeUndefined();
      expect(warn.mock.calls).toEqual([
        ['[parley] failed to forget browser pages', failure],
        ['[parley] failed to forget browser pages', failure],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});


describe('guest owner IPC', () => {
  const ref = { projectPath: '/synthetic', workId: 'w-1', sessionId: 's-1' };
  const owner = { isDestroyed: () => false, mainFrame: {} } as WebContents;
  const event = { sender: owner, senderFrame: owner.mainFrame };
  const entries = [
    ['availability', 'guest.sessions.availability', { projectPath: '/synthetic', workId: 'w-1', provider: 'claude', role: { source: 'builtin', name: 'planner' } }],
    ['create', 'guest.sessions.create', { projectPath: '/synthetic', workId: 'w-1', provider: 'claude', label: 'Synthetic', prompt: '' }],
    ['previewStatus', 'guest.preview.status', { ref }],
    ['previewStart', 'guest.preview.start', { ref, port: 5173, copyDependencies: true }],
    ['previewStop', 'guest.preview.stop', { ref }],
    ['status', 'guest.sessions.status', { ref }],
    ['finish', 'guest.sessions.finish', { ref }],
    ['resume', 'guest.sessions.resume', { ref }],
    ['invite', 'guest.invite.create', { ref, guestName: 'Synthetic', expiresAt: 1800000000000, webOrigin: 'https://guest.example.test' }],
    ['replace', 'guest.invite.replace', { ref, guestName: 'Synthetic', expiresAt: 1800000000000, webOrigin: 'https://guest.example.test' }],
    ['inviteStatus', 'guest.invite.status', { ref }],
    ['revoke', 'guest.invite.revoke', { ref }],
    ['request', 'guest.chat.request', { ref, message: { type: 'guest.hello', protocol: 1 } }],
  ] as const;
  it.each(entries)('%s forwards exactly one validated object to %s', async (name, method, params) => {
    const { ipcMain, connection } = setup({ mainWindow: () => owner });
    await expect(ipcMain.invokeWithEvent(`guest:${name}`, event, params)).resolves.toEqual({ available: true });
    expect(connection.callGuest).toHaveBeenCalledWith(method, params);
    expect(connection.call).not.toHaveBeenCalled();
    for (const args of [[{ ...params, token: 'synthetic' }], [params, {}]]) {
      const error = await Promise.resolve().then(() => ipcMain.invokeWithEvent(`guest:${name}`, event, ...args)).catch(error => error);
      expect(decodeIpcError(error).code).toBe('bad_request');
    }
    expect(connection.callGuest).toHaveBeenCalledTimes(1);
  });
  it('denies webviews, subframes and island senders, and does not open generic guest RPC', async () => {
    const { ipcMain, connection } = setup({ mainWindow: () => owner });
    for (const sender of [{}, { sender: {}, senderFrame: owner.mainFrame }, { sender: owner, senderFrame: {} }]) {
      const error = await Promise.resolve().then(() => ipcMain.invokeWithEvent('guest:status', sender, { ref })).catch(error => error);
      expect(decodeIpcError(error).code).toBe('bad_request');
    }
    await expect(ipcMain.invoke('host:call', 'guest.sessions.status', { ref })).rejects.toThrow('unknown method');
    expect(connection.callGuest).not.toHaveBeenCalled();
    expect(connection.call).not.toHaveBeenCalled();
  });
});

describe('Desktop session link IPC', () => {
  const ref = { projectPath: '/synthetic', workId: 'w-1', sessionId: 's-1' };
  const owner = { isDestroyed: () => false, mainFrame: {} } as WebContents;
  const event = { sender: owner, senderFrame: owner.mainFrame };
  it.each([
    ['create', 'link.create', { ref, rights: 'write', maxPeople: 1, expiresAt: 1800000000000, showHistory: false, webOrigin: 'https://guest.example.test' }],
    ['status', 'link.status', { ref }],
    ['update', 'link.update', { ref, maxPeople: 3 }],
    ['close', 'link.close', { ref }],
    ['personRights', 'link.person.rights', { ref, personId: 'person-one', rights: 'view' }],
    ['personRemove', 'link.person.remove', { ref, personId: 'person-one' }],
  ] as const)('%s forwards one validated object to %s, for the main frame only', async (name, method, params) => {
    const { ipcMain, connection } = setup({ mainWindow: () => owner });
    await expect(ipcMain.invokeWithEvent(`link:${name}`, event, params)).resolves.toEqual({ state: 'none' });
    expect(connection.callLink).toHaveBeenCalledWith(method, params);
    for (const [sender, ...args] of [[event, { ...params, token: 'synthetic' }], [event, params, {}], [{ sender: {}, senderFrame: owner.mainFrame }, params], [{ sender: owner, senderFrame: {} }, params]] as const) {
      const error = await Promise.resolve().then(() => ipcMain.invokeWithEvent(`link:${name}`, sender, ...args)).catch(error => error);
      expect(decodeIpcError(error).code).toBe('bad_request');
    }
    await expect(ipcMain.invoke('host:call', method, params)).rejects.toThrow('unknown method');
    expect(connection.callLink).toHaveBeenCalledTimes(1);
    expect(connection.call).not.toHaveBeenCalled();
  });
});
