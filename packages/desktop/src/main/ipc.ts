import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createParleyMd, sharedProjectPaths } from '@parley/core';
import { guestOwnerMethodSchemas, linkOwnerMethodSchemas, AGENT_LIMITS, DECISION_FILE_NAME, METHODS, NOTIFICATIONS, SHARED_FILE_PATH, progressResult, FEED_PROGRESS_RETRY_AFTER_MAX_MS, WORKS_SYNC_PAGE_BYTES } from '@parley/protocol';
import type { MethodName, NotificationName, Result } from '@parley/protocol';
import type { BrowserWindow, IpcMain, NativeTheme, Session, WebContents } from 'electron';
import { clampNoteText } from '../shared/app-note.js';
import type { AboutInfo, AppNote, UpdateCheckResult, CloseAnswer, DiagnosticsSaveResult, FocusTarget, UpdateResult, UpdateState } from '../shared/bridge.js';
import { splitUrlCredentials } from '../shared/basic-auth.js';
import { encodeIpcError } from '../shared/ipc-error.js';
import { DEVTOOLS_LIMITS, isViewportSpec, type DevtoolsSnapshot } from '../shared/browser-devtools.js';
import { ownerOfKey, parseViewport } from '../shared/browser-panels.js';
import type { AgentOpenTabResult, AgentPageRegistration, ContextInput, PageCommand, PageInputEvent, SavedContext } from '../shared/browser-types.js';
import type { BrowserOwner } from '../shared/layout-types.js';
import type { Appearance, UiFile } from '../shared/ui-types.js';
import { createSavedContexts } from './browser/context-files.js';
import { DropTooLargeError, importDropImage } from './drops.js';
import { HostError } from './host-connection.js';
import type { HostConnection } from './host-connection.js';
import { LayoutTooLargeError } from './layout-store.js';
import { parseRecipeSaveRequest, writeProjectRecipe } from './recipe-file.js';
import type { LayoutStore } from './layout-store.js';
import type { NotesStore } from './notes-store.js';
import { ISLAND_METHODS, type AssistantShortcutStatus } from '../shared/island.js';
import { isNotesFile } from '../shared/notes-types.js';
import { isSessionId, workKey as projectWorkKey } from '../shared/work-keys.js';
import type { UiStore } from './ui-store.js';
import { openOrReveal, revealInFinder } from './files/open-path.js';
import { projectIslandWorks } from './island/works-projection.js';
import { projectIslandActivity } from './island/activity-projection.js';
import type { IslandActivityEntry } from '../shared/island.js';
import { FilesDeniedError, type RootsRegistry } from './roots.js';
import type { TtsService } from './assistant/tts.js';
import { parseAnnotationPins, type createAnnotate } from './browser/annotate.js';
import type { AgentOps } from './browser/agent-ops.js';
import type { BasicAuth } from './browser/basic-auth.js';
import type { ClientCert } from './browser/client-cert.js';
import { parseContextInput } from './browser/context-files.js';
import type { createDesignMode } from './browser/design-mode.js';
import type { Emulation } from './browser/emulation.js';
import type { HumanPages } from './browser/human-pages.js';
import type { Inspector } from './browser/inspector.js';
import type { PageFeed } from './browser/page-feed.js';
import type { PagePresenter } from './browser/page-presenter.js';
import { ControlCallError } from './remote-control.js';
import type { DesktopWorksSync } from './works-sync.js';

/**
 * Оборачивает обработчик `ipcMain.handle`: сквозные правила плана («Окно»)
 * требуют, чтобы каждый из них бросал `encodeIpcError` — `HostError`
 * (протокольная ошибка хоста, дошедшая через `HostConnection.call`) несёт
 * свой код (`not_found`, `conflict`, …), всё остальное — общий `'failed'`.
 * Рендерер читает код через `decodeIpcError` и показывает `errorText(code,
 * action)`; исходное сообщение (текст хоста) — только
 * `console.warn` у вызывающей стороны, сюда оно попадает как есть.
 * `FilesDeniedError` (путь вне корней, кусок 5.2) — код `files:denied`: окно
 * показывает по нему `S.files.denied`. Экспорт — для каналов `files/ipc.ts`.
 */
export function withIpcError(
  handler: (event: unknown, ...args: unknown[]) => unknown,
): (event: unknown, ...args: unknown[]) => Promise<unknown> {
  return async (event, ...args) => {
    try {
      return await handler(event, ...args);
    } catch (error) {
      if (error instanceof HostError) {
        // data — ради `reason` (ошибки git куска 8.2a, `works-unreadable` lane-r5): по одному коду
        // их не различить.
        throw encodeIpcError({
          code: error.code,
          message: error.message,
          ...(error.data !== undefined ? { data: error.data } : {}),
        });
      }
      // The bridge's own refusals (`stale_request`, `not_ready`, …) keep their code for the window.
      if (error instanceof ControlCallError) throw encodeIpcError({ code: error.code, message: error.message });
      if (error instanceof FilesDeniedError) throw encodeIpcError({ code: error.code, message: error.message });
      if (error instanceof DropTooLargeError) throw encodeIpcError({ code: error.code, message: error.message });
      const message = error instanceof Error ? error.message : String(error);
      throw encodeIpcError({ code: 'failed', message });
    }
  };
}

const METHOD_NAMES = new Set<string>(Object.keys(METHODS));
const NOTIFICATION_NAMES = new Set<string>(Object.keys(NOTIFICATIONS));
/** Тот же sessionRef, но острову обязателен attention и запрещены agentId/лишние поля. */
const ISLAND_SNAPSHOT_PARAMS = METHODS['feed.snapshot'].pick({ ref: true, scope: true }).required().strict();
const ISLAND_PROGRESS_PARAMS = METHODS['feed.progress'].extend({
  ref: METHODS['feed.progress'].shape.ref.strict().refine((ref) => Object.values(ref).every((part) => part.length > 0)),
}).strict();

/**
 * Методы, которые зовёт только main (спека браузера 2026-10-07, 3.7): ответ на операцию агента не приходит от страницы
 * окна — иначе она ответила бы агенту сама.
 */
const MAIN_ONLY_METHODS: ReadonlySet<string> = new Set(['browser.agentResult', 'works.sync']);
// Only bindWorksSyncWindow can register a main/island surface. A pending mail
// request keeps its admission slot through reload/destruction until RPC settlement.
const worksSyncSenders = new WeakMap<object, (event: { sender: unknown; senderFrame: unknown }) => boolean>();

export function isMethodName(value: string): value is MethodName {
  return METHOD_NAMES.has(value);
}

export function isNotificationName(value: string): value is NotificationName {
  return NOTIFICATION_NAMES.has(value);
}

/** Внешние ссылки открываются только по http/https — `file:` и `javascript:` наружу не пускаем. */
export function isAllowedExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isAppearance(value: unknown): value is Appearance {
  return value === 'system' || value === 'dark' || value === 'light';
}

/**
 * Ограничения `workKey` каналов раскладки (раунд исправлений 1, Important B):
 * непустая строка до 4096 символов (тот же предел, что план числит за
 * каналами заметок) и не одно из специальных имён свойств JS-объекта.
 * `layout-store.ts` теперь и сам не путает такие ключи со своим прототипом
 * (`Map` вместо `Record`), но этот канал — единственное место «проверки
 * аргументов» из сквозных правил, и должен отказывать им сам, defence-in-depth.
 */
const FORBIDDEN_WORK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WORK_KEY_LENGTH = 4096;

export function isValidWorkKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORK_KEY_LENGTH &&
    !FORBIDDEN_WORK_KEYS.has(value)
  );
}

/** Путь из рендерера (кусок 5.2): строка без NUL — иначе отказ ещё до диска. */
export function isValidPathArg(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFocusTarget(value: unknown): value is FocusTarget {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'session': {
      const ref = value.ref;
      return (
        isRecord(ref) &&
        typeof ref.projectPath === 'string' &&
        typeof ref.workId === 'string' &&
        typeof ref.sessionId === 'string' &&
        (value.cardId === undefined || isValidPathArg(value.cardId)) &&
        (value.view === undefined || (value.view === 'terminal' || value.view === 'chat') && value.cardId === undefined)
      );
    }
    case 'mail':
      return typeof value.projectPath === 'string' && typeof value.workId === 'string';
    case 'room':
      return typeof value.projectPath === 'string' && typeof value.workId === 'string' && typeof value.roomId === 'string';
    default:
      return false;
  }
}

/** Форма `AppNote` из рендерера (кусок 4.3, спека 3.3): иначе main не покажет ничего. */
export function isAppNote(value: unknown): value is AppNote {
  return (
    isRecord(value) &&
    typeof value.title === 'string' &&
    typeof value.body === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.silent === 'boolean' &&
    isFocusTarget(value.target)
  );
}

/** Ответ окна на просьбу агента открыть вкладку (спека браузера 3.5, этап B2): форма — до main. */
function parseOwner(raw: unknown): BrowserOwner | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === 'session' && typeof raw.sessionId === 'string' && raw.sessionId !== '' && raw.sessionId.length <= 64) return { kind: 'session', sessionId: raw.sessionId };
  if (raw.kind === 'room' && typeof raw.roomId === 'string' && raw.roomId !== '' && raw.roomId.length <= 64) return { kind: 'room', roomId: raw.roomId };
  return null;
}

/** Запись реестра страниц панелей из рендерера (спека браузера 3.5, 3.10): форма и пределы — до main. Вкладки человека (`browser:…`) сюда не входят. */
export function parseAgentRegistration(raw: unknown): AgentPageRegistration | null {
  if (!isRecord(raw)) return null;
  const { generation } = raw;
  if (typeof generation !== 'string' || generation === '' || generation.length > 64) return null;
  if (raw.kind === 'hello') return { kind: 'hello', generation };
  if (!isValidWorkKey(raw.workKey)) return null;
  const workKey = raw.workKey;
  const isPage = (id: unknown): id is string => typeof id === 'string' && id.startsWith('bp-') && id.length <= 64;
  if (raw.kind === 'gone') return isPage(raw.pageId) ? { kind: 'gone', generation, workKey, pageId: raw.pageId } : null;
  if (raw.kind !== 'page' && raw.kind !== 'paused') return null;
  const owner = parseOwner(raw.owner);
  if (owner === null) return null;
  if (raw.kind === 'paused') return typeof raw.paused === 'boolean' ? { kind: 'paused', generation, workKey, owner, paused: raw.paused } : null;
  const { webContentsId, pageId, visible } = raw;
  if (!isPage(pageId) || typeof visible !== 'boolean') return null;
  if (webContentsId !== null && !Number.isInteger(webContentsId)) return null;
  const { humanBusy } = raw;
  if (humanBusy !== undefined && typeof humanBusy !== 'boolean') return null;
  return { kind: 'page', generation, webContentsId: webContentsId as number | null, workKey, owner, pageId, visible, humanBusy: humanBusy ?? false };
}

export function parseAgentOpenTabResult(raw: unknown): AgentOpenTabResult | null {
  if (!isRecord(raw)) return null;
  if (raw.error === 'limit' || raw.error === 'no_work' || raw.error === 'not_agent' || raw.error === 'no_page') return { error: raw.error };
  if (raw.closed === true) return { closed: true };
  const { tabId, reused, mounted } = raw;
  // Вкладка раскладки (`browser:…`) или страница панели хозяина (`bp-…`, `panelPageId`).
  if (typeof tabId !== 'string' || !(tabId.startsWith('browser:') || tabId.startsWith('bp-')) || tabId.length > 200) return null;
  if (typeof reused !== 'boolean' || typeof mounted !== 'boolean') return null;
  return { tabId, reused, mounted };
}

/** Настоящий путь, размер и время изменения каждого файла; `null` — это не файл или прочитать его нельзя. */
export function fileFacts(paths: unknown): Promise<({ path: string; size: number; mtimeMs: number } | null)[]> {
  if (!Array.isArray(paths)) return Promise.resolve([]);
  return Promise.all(paths.map(async (path: unknown) => {
    if (typeof path !== 'string') return null;
    try {
      const real = await realpath(path);
      const facts = await stat(real);
      return facts.isFile() ? { path: real, size: facts.size, mtimeMs: facts.mtimeMs } : null;
    } catch {
      return null;
    }
  }));
}

export interface RegisterIpcOptions {
  ipcMain: IpcMain;
  connection: HostConnection;
  /** P4a opt-in; production main/index.ts не связывает его до P4b. */
  worksSync?: Pick<DesktopWorksSync, 'snapshotForLookup'>;
  openExternal: (url: string) => Promise<void>;
  chooseFolder: () => Promise<string | null>;
  chooseFiles: () => Promise<string[]>;
  /** Форму уже проверил и тексты обрезал `app:notify` (кусок 4.3). */
  showNotification: (note: AppNote) => void;
  /** Отложенная цель клика для окна, которое ещё грузилось (`app:take-focus-target`, кусок 4.3). */
  takeFocusTarget: () => FocusTarget | null;
  /** Состояние самообновления (`app:get-update-state`, спека self-update §5.1); `idle` — ничего не найдено или проверка выключена. */
  getUpdateState: () => UpdateState;
  /** Клик «Download»/«Retry» (`app:download-update`); из состояний, где скачивать нечего, установщик ничего не делает. */
  downloadUpdate: () => Promise<void>;
  /** Клик «Cancel» (`app:cancel-update-download`). */
  cancelUpdateDownload: () => Promise<void>;
  /** Клик «Restart now» (`app:install-update`). */
  installUpdate: () => Promise<void>;
  /** Итог прошлой замены, прочитанный при старте (`app:take-update-result`): один раз, дальше `null`. */
  takeUpdateResult: () => UpdateResult | null;
  /**
   * Версия окна (`app.getVersion()`): страница сверяет с ней версию хоста (`app:version`, 0.2.0). `null` —
   * окно не собрано (`pnpm dev`, E2E): Electron, запущенный файлом `out/main/index.js`, не находит
   * `package.json` и отдаёт свою версию, а не версию Parley, — сверять нечего.
   */
  appVersion: string | null;
  /** Сведения для Settings → About (`app:about-info`); сеть не трогает. */
  aboutInfo: () => AboutInfo;
  /** «Check now» (`app:check-for-updates`): итог проверки; не бросает. */
  checkForUpdates: () => Promise<UpdateCheckResult>;
  /**
   * Окно сохранило `ui.json` (`app:save-ui`): main реагирует на смену настроек сразу — включённая проверка новой
   * версии идёт тут же (`main/update-check.ts`, `settingsChanged`). Вызывается после записи; не бросает.
   */
  onUiSaved?: () => void;
  setBadge: (count: number) => void;
  /** Раскладки работ, `layouts.json` (кусок 2.2 плана каркаса, спека 5.8). */
  layoutStore: LayoutStore;
  /** `ui.json` (кусок 1.1 плана окна, спека 3.4). */
  uiStore: UiStore;
  /** Заметки к диффу, `notes/<sha1(workKey)>/<sessionId>.json` (кусок 8.4a, спека 11.4). */
  notesStore: NotesStore;
  /** Меняет `nativeTheme.themeSource`; запись в `ui.json` — забота обработчика `app:set-appearance` ниже (спека 4.7). */
  setAppearance: (mode: Appearance) => void;
  /** `nativeTheme.shouldUseDarkColors` — источник истины темы окна (`app:is-dark`, раунд main-r2, п. 1). */
  isDark: () => boolean;
  /** Окно острова (спека 2026-10-12): от него `host:call` пропускает только `ISLAND_METHODS`. */
  isIslandSender?: (sender: unknown) => boolean;
  /** Current owner window, independent of the browser service mode. */
  mainWindow?: () => WebContents | null;
  /** Есть ли живое окно острова — для `notify.ts` главного окна (`app:island-active`). */
  islandActive?: () => boolean;
  /** Отчёт окна: callback проверяет текущие main webContents/main frame и форму данных. */
  reportSessionVisibility?: (event: { sender?: unknown; senderFrame?: unknown }, value: unknown) => void;
  /** Палитра открывает помощника на острове (`app:assistant-open`): печать, без голоса. */
  openAssistant?: () => void;
  /** Состояние глобального хоткея помощника для настроек (`app:assistant-shortcut`). */
  assistantShortcut?: () => AssistantShortcutStatus;
  /** Поле записи сочетания в настройках снимает глобальный хоткей на время записи (`app:assistant-shortcut-suspend`). */
  suspendAssistantShortcut?: (on: boolean) => void;
  islandShortcut?: () => AssistantShortcutStatus;
  suspendIslandShortcut?: (on: boolean) => void;
  /**
   * Нейроголос помощника (план 3b, B15) для настроек: каталог, скачанные модели, скачивание весов модели только по
   * кнопке (E5), отмена и удаление (D5), состояние движка.
   */
  tts: Pick<TtsService, 'state'>;
  /** Двойной клик по пустому месту заголовка (кусок 2.3, спека 5.1) — системное действие macOS. */
  titlebarDoubleClick: () => void;
  /** «Reveal in Finder» карточки работы (кусок 3.4) — `shell.showItemInFolder`. */
  showItemInFolder: (path: string) => void;
  /** Реестр корней файлов (кусок 5.2, спека 10.8): `app:open-path` и `app:show-in-finder` пускают только внутрь корней. */
  roots: RootsRegistry;
  /** `shell.openPath`: '' — успех, иначе текст ошибки. В тестах и E2E — подмена, настоящий открыл бы приложение. */
  openPath: (absPath: string) => Promise<string>;
  /** Картинка буфера → drops/ (main/index.ts: clipboard и saveImage); null — картинки нет или в буфере есть текст. */
  saveDropImage: () => Promise<string | null>;
  /**
   * Архив диагностики (`main/diagnostics/bundle.ts#saveDiagnostics`, спека 2026-10-16 A6): сборка с готовыми
   * зависимостями (соединение, каталоги, версии), `profile` — писать ли перед этим профиль CPU хоста.
   */
  saveDiagnostics: (options: { profile: boolean }) => Promise<DiagnosticsSaveResult>;
  /**
   * Миниатюра картинки «Chat» (`main/image-thumbnail.ts`): путь и сторона (`maxPx`) приходят из окна как есть, проверяет
   * сам модуль; `null` — не картинка или не читается.
   */
  imageThumbnail: (absPath: unknown, maxPx: unknown) => Promise<string | null>;
  /** Число грязных буферов окна-отправителя (`app:dirty-buffers`, кусок 7.3a): main/window.ts#guardWindowClose. */
  setDirtyBuffers: (sender: WebContents, count: number) => void;
  /** Ответ окна-отправителя на `app:confirm-close` (`app:close-answer`, кусок 7.3a). */
  answerClose: (sender: WebContents, answer: CloseAnswer) => void;
  /** Мост встроенного браузера (кусок 9.1, спека 12.5). */
  browser: {
    /** webContents.fromId(id) ?? null; мост пускает только живого гостя раздела BROWSER_PARTITION или панели гостевой сессии. */
    fromId(id: number): WebContents | null;
    /** Сессия раздела BROWSER_PARTITION: clearData и сверка раздела гостя. */
    session: Pick<Session, 'clearStorageData' | 'clearCache'>;
    /** Выбор элемента Design Mode (кусок 9.3a, спека 12.3): main/browser/design-mode.ts#createDesignMode. */
    designMode: ReturnType<typeof createDesignMode>;
    /** Файл-контекст браузера (этап B, спека 3.6): main/browser/context-files.ts#saveContextFile в drops/context. */
    saveContext(input: ContextInput): Promise<SavedContext>;
    /** Аннотации (этап B, спека браузера 4.7): main/browser/annotate.ts#createAnnotate. */
    annotate: ReturnType<typeof createAnnotate>;
    /** Журнал консоли и сети гостей (спека 2026-10-07, 3.3): main/browser/inspector.ts#createInspector. */
    inspector: Pick<Inspector, 'snapshot' | 'clear' | 'responseBody' | 'ready'>;
    /** Размер вьюпорта (спека 2026-10-07, 4.2): main/browser/emulation.ts#createEmulation. */
    emulation: Pick<Emulation, 'set'>;
    /** Ответы окна на просьбы агента (спека браузера 3.7, этап B2): main/browser/agent-ops.ts. */
    agent: Pick<AgentOps, 'openTabResult' | 'registerTab' | 'captureReady' | 'stop' | 'focusReady' | 'pausePanel'>;
    /** HTTP basic-auth гостей (main/browser/basic-auth.ts): пара из адреса и ответ окна на запрос логина. */
    basicAuth: Pick<BasicAuth, 'remember' | 'claimPage' | 'answer'>;
    /** Клиентский сертификат гостей (main/browser/client-cert.ts): ответ окна на запрос выбора. */
    clientCert: Pick<ClientCert, 'answer' | 'clear'>;
    /** Страницы сервиса: чтение и команды — только главному окну. Поля нет — путь выключен. */
    pages?: {
      /** Чтение (main/browser/page-feed.ts). */
      feed: Pick<PageFeed, 'pagesOf' | 'stateOf'>;
      /** Действия человека (main/browser/human-pages.ts). */
      human: HumanPages;
      /** Зеркало показанных страниц (main/browser/page-presenter.ts): кадры окну и ввод человека. */
      mirror: Pick<PagePresenter, 'shown' | 'hidden' | 'ack' | 'input'>;
      mainWindow(): WebContents | null;
      /** Гость — страница сервиса из реестра: такого мост `browser:*` пускает наравне с `<webview>`. */
      isPage(webContentsId: number): boolean;
      /** Владелец сам открыл адрес в панели (адресная строка, новая вкладка): у гостевой сессии он открыт и участнику. */
      ownerOpened(workKey: string, target: { owner: BrowserOwner } | { pageId: string }, url: string): Promise<void>;
      /** Живые профили панелей гостевых сессий: их страницы мост пускает, а clear-data чистит. */
      guestSessions(): ReadonlyArray<Pick<Session, 'clearStorageData' | 'clearCache'>>;
      /** Работа удалена вместе с раскладкой: её страницы забываются. */
      removeWork(workKey: string): void;
      /** Остаются страницы только этих работ. */
      retainWorks(workKeys: string[]): void;
    };
  };
}

/** В одной пачке ввода человека — не больше событий (задача 2.2d). */
const MAX_PAGE_INPUT_EVENTS = 64;
/** Запрос поиска по странице — до 1000 символов (план, «Числа»). */
const MAX_FIND_TEXT = 1000;
/** Журнала у гостя нет (захват не подключался): мост отдаёт пустой с `unavailable`, а не null (спека 3.5). */
const NO_JOURNAL: DevtoolsSnapshot = { epoch: 0, capture: 'unavailable', console: [], network: [] };
/** Адрес с учётными данными и поле логина или пароля — не длиннее, знаков. */
const MAX_AUTH_URL = 8192;
const MAX_AUTH_FIELD = 1024;
/** requestId CDP — строка вида `1234.56`: длиннее — не наш. */
const MAX_REQUEST_ID = 256;
/** Место под страницу — CSS-пиксели окна, с запасом на любой экран. */
const MAX_AREA = 100_000;

function viewportArea(value: unknown): { width: number; height: number } | null {
  if (!isRecord(value)) return null;
  const side = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_AREA;
  return side(value.width) && side(value.height) ? { width: value.width, height: value.height } : null;
}

/** Id страницы панели и ключ хозяина из окна — не длиннее, знаков. */
const MAX_PAGE_KEY = 200;

function isServicePageId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('bp-') && value.length <= MAX_PAGE_KEY;
}

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_AUTH_URL;
}

/** Новая страница человека: объект только из проверенных полей; мусор — null. */
function parseNewPage(value: unknown): Parameters<HumanPages['open']>[2] | null {
  if (!isRecord(value) || !isServicePageId(value.id) || !isAddress(value.url)) return null;
  if (value.viewport === undefined) return { id: value.id, url: value.url };
  const viewport = parseViewport(value.viewport);
  return viewport === null ? null : { id: value.id, url: value.url, viewport };
}

/** Команда человека странице: новый объект из полей своего вида; неизвестный вид и мусор — null. */
function parsePageCommand(value: unknown): PageCommand | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'navigate':
      return isAddress(value.url) ? { kind: 'navigate', url: value.url } : null;
    case 'back':
    case 'forward':
    case 'reload':
    case 'stop':
      return { kind: value.kind };
    case 'viewport': {
      if (value.viewport === null) return { kind: 'viewport', viewport: null };
      const viewport = parseViewport(value.viewport);
      return viewport === null ? null : { kind: 'viewport', viewport };
    }
    default:
      return null;
  }
}

/** Число в границах (включительно); не число и не конечное — `false`. */
const finiteIn = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const integerIn = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** Событие ввода человека: новый объект из полей своего вида; неизвестный вид и мусор — null. */
function parsePageInputEvent(value: unknown): PageInputEvent | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'mouse':
      return (value.type === 'move' || value.type === 'down' || value.type === 'up') &&
        finiteIn(value.fx, -1, 2) &&
        finiteIn(value.fy, -1, 2) &&
        (value.button === 0 || value.button === 1 || value.button === 2) &&
        integerIn(value.buttons, 0, 7) &&
        integerIn(value.clickCount, 0, 3) &&
        integerIn(value.modifiers, 0, 15)
        ? { kind: 'mouse', type: value.type, fx: value.fx, fy: value.fy, button: value.button, buttons: value.buttons, clickCount: value.clickCount, modifiers: value.modifiers }
        : null;
    case 'wheel':
      return finiteIn(value.fx, -1, 2) && finiteIn(value.fy, -1, 2) && finiteIn(value.dx, -10_000, 10_000) && finiteIn(value.dy, -10_000, 10_000) && integerIn(value.modifiers, 0, 15)
        ? { kind: 'wheel', fx: value.fx, fy: value.fy, dx: value.dx, dy: value.dy, modifiers: value.modifiers }
        : null;
    case 'key':
      return (value.type === 'down' || value.type === 'up') &&
        typeof value.key === 'string' &&
        value.key.length >= 1 &&
        value.key.length <= 32 &&
        typeof value.code === 'string' &&
        value.code.length <= 32 &&
        integerIn(value.keyCode, 0, 255) &&
        integerIn(value.modifiers, 0, 15)
        ? { kind: 'key', type: value.type, key: value.key, code: value.code, keyCode: value.keyCode, modifiers: value.modifiers }
        : null;
    case 'text':
      return typeof value.text === 'string' && value.text.length >= 1 && value.text.length <= AGENT_LIMITS.text ? { kind: 'text', text: value.text } : null;
    default:
      return null;
  }
}

/** Пачка ввода человека: от 1 до 64 событий; одно негодное отклоняет всю пачку. Объекты — новые, из проверенных полей. */
function parsePageInput(value: unknown): PageInputEvent[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_PAGE_INPUT_EVENTS) return null;
  const events: PageInputEvent[] = [];
  for (const item of value) {
    const event = parsePageInputEvent(item);
    if (event === null) return null;
    events.push(event);
  }
  return events;
}

/** Место показанной страницы в целых пикселях: границы представления дробных не берут. Округлилось в ноль — null. */
function pageArea(value: unknown): { width: number; height: number } | null {
  const area = viewportArea(value);
  return area === null ? null : viewportArea({ width: Math.round(area.width), height: Math.round(area.height) });
}
/** Ответ browser.find — не дольше 2 с (план): found-in-page с finalUpdate может не прийти. */
const FIND_TIMEOUT_MS = 2000;

/**
 * Гость моста `browser:*`: целый id, живой, тип `webview` или страница сервиса из реестра, раздел — наша сессия, а у
 * страницы сервиса — ещё и профиль панели гостевой сессии. Иначе `bad_request`: DevTools главного окна и гостя чужого
 * раздела рендерер не откроет.
 */
function browserGuest(browser: RegisterIpcOptions['browser'], id: unknown): WebContents {
  const contents = Number.isInteger(id) ? browser.fromId(id as number) : null;
  if (contents === null || contents.isDestroyed()) throw new HostError('bad_request', `not a browser guest: ${String(id)}`);
  const page = browser.pages?.isPage(contents.id) === true;
  const ownProfile =
    contents.session === (browser.session as unknown) || (page && (browser.pages?.guestSessions() as readonly unknown[]).includes(contents.session));
  if ((contents.getType() !== 'webview' && !page) || !ownProfile) {
    throw new HostError('bad_request', `not a browser guest: ${String(id)}`);
  }
  return contents;
}

/**
 * findInPage и ответ по found-in-page своего requestId с finalUpdate; без него через 2 с —
 * последний промежуточный результат или нули. Слушатель ставится до findInPage: событие может
 * прийти сразу.
 */
function findInGuest(
  guest: WebContents,
  text: string,
  options: { forward: boolean; findNext: boolean },
): Promise<{ matches: number; active: number }> {
  return new Promise((resolve) => {
    let requestId: number | null = null;
    let last = { matches: 0, active: 0 };
    const finish = (): void => {
      clearTimeout(timer);
      guest.off('found-in-page', onFound);
      resolve(last);
    };
    const onFound = (_event: unknown, result: Electron.Result): void => {
      if (result.requestId !== requestId) return;
      last = { matches: result.matches, active: result.activeMatchOrdinal };
      if (result.finalUpdate) finish();
    };
    const timer = setTimeout(finish, FIND_TIMEOUT_MS);
    guest.on('found-in-page', onFound);
    requestId = guest.findInPage(text, options);
  });
}

/**
 * Белый список IPC: рендерер не может позвать ничего, кроме методов и
 * уведомлений из `@parley/protocol`, и не может открыть ничего, кроме
 * http/https. Всё остальное (Node, произвольные каналы) ему недоступно —
 * `contextIsolation` и `sandbox` в `security.ts` это обеспечивают на уровне
 * процесса, а этот список — на уровне протокола.
 */
export function registerIpc(options: RegisterIpcOptions): void {
  const worksSnapshot = (): Promise<Result<'works.list'>> => options.worksSync !== undefined
    ? options.worksSync.snapshotForLookup()
    : options.connection.call('works.list', {}) as Promise<Result<'works.list'>>;
  const {
    ipcMain,
    connection,
    openExternal,
    chooseFolder,
    chooseFiles,
    showNotification,
    takeFocusTarget,
    getUpdateState,
    downloadUpdate,
    cancelUpdateDownload,
    installUpdate,
    takeUpdateResult,
    appVersion,
    aboutInfo,
    checkForUpdates,
    onUiSaved,
    setBadge,
    layoutStore,
    uiStore,
    notesStore,
    setAppearance,
    isDark,
    isIslandSender,
    islandActive,
    titlebarDoubleClick,
    showItemInFolder,
    roots,
    openPath,
    saveDropImage,
    saveDiagnostics,
    imageThumbnail,
    setDirtyBuffers,
    answerClose,
    browser,
    tts,
  } = options;

  // What is left of earlier guest sessions: their state, their result and their history.
  const guestMethods = {
    status: 'guest.sessions.status', finish: 'guest.sessions.finish', request: 'guest.chat.request',
  } as const;
  // Owner methods of guests and links: never in the generic `host:call`, and only for the main frame of the window.
  const ownerOnly = (rawEvent: unknown): void => {
    const event = rawEvent as { sender?: WebContents; senderFrame?: unknown };
    const owner = options.mainWindow?.();
    if (!owner || owner.isDestroyed() || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      throw new HostError('bad_request', 'Guest owner methods require the main Desktop frame');
    }
  };
  for (const [name, method] of Object.entries(guestMethods)) {
    ipcMain.handle(`guest:${name}`, withIpcError(async (event, params, ...extra) => {
      ownerOnly(event);
      const parsed = guestOwnerMethodSchemas[method].safeParse(params);
      if (extra.length || !parsed.success) throw new HostError('bad_request', 'Invalid guest request');
      return connection.callGuest(method, parsed.data);
    }));
  }
  const linkMethods = {
    create: 'link.create', status: 'link.status', update: 'link.update', close: 'link.close',
    personRights: 'link.person.rights', personRemove: 'link.person.remove',
  } as const;
  for (const [name, method] of Object.entries(linkMethods)) {
    ipcMain.handle(`link:${name}`, withIpcError(async (event, params, ...extra) => {
      ownerOnly(event);
      const parsed = linkOwnerMethodSchemas[method].safeParse(params);
      if (extra.length || !parsed.success) throw new HostError('bad_request', 'Invalid link request');
      return connection.callLink(method, parsed.data);
    }));
  }

  const progressSent = new WeakMap<object, number>();
  const mailPending = new Set<object>();
  ipcMain.handle(
    'host:call',
    withIpcError(async (event, method: unknown, params: unknown) => {
      if (typeof method !== 'string' || !isMethodName(method) || MAIN_ONLY_METHODS.has(method)) {
        throw new Error(`unknown method: ${String(method)}`);
      }
      // Остров — узкий клиент: остальное ему не нужно, а `host.shutdown` из прозрачного окна поверх всего — тем более.
      const fromIsland = isIslandSender?.((event as { sender?: unknown }).sender) === true;
      if (fromIsland && !ISLAND_METHODS.has(method)) {
        throw new Error(`method not allowed for the island: ${method}`);
      }
      if (method === 'works.mailState') {
        const request = event as { sender: object; senderFrame: unknown };
        const trusted = worksSyncSenders.get(request.sender);
        if (trusted === undefined || !trusted(request)) throw new HostError('bad_request', 'unregistered mail surface');
        if (mailPending.has(request.sender) || mailPending.size >= 2) return { kind: 'mail-unavailable', reason: 'busy' };
        mailPending.add(request.sender);
        try {
          const result = await connection.call(method, params);
          if (worksSyncSenders.get(request.sender) !== trusted || !trusted(request)) throw new HostError('not_found', 'mail surface ended');
          return result;
        } finally {
          mailPending.delete(request.sender);
        }
      }
      if (fromIsland && method === 'feed.progress') {
        const parsed = ISLAND_PROGRESS_PARAMS.safeParse(params);
        const sender = (event as { sender?: unknown }).sender;
        if (!parsed.success || typeof sender !== 'object' || sender === null) throw new HostError('bad_request', 'Invalid progress request');
        const now = Date.now();
        const previous = progressSent.get(sender);
        if (previous !== undefined && now - previous < 250) throw new HostError('conflict', 'Progress update delayed', {
          reason: 'island-progress-rate-limit', retryAfterMs: Math.max(0, Math.min(250, 250 - (now - previous))),
        });
        progressSent.set(sender, now);
        try {
          const result = progressResult.safeParse(await connection.call('feed.progress', parsed.data));
          if (!result.success) throw new HostError('failed', 'Progress unavailable');
          return result.data;
        } catch (error) {
          if (error instanceof HostError && error.code === 'conflict' && error.data?.reason === 'island-progress-rate-limit' &&
              Number.isSafeInteger(error.data.retryAfterMs) && (error.data.retryAfterMs as number) >= 0 && (error.data.retryAfterMs as number) <= FEED_PROGRESS_RETRY_AFTER_MAX_MS) {
            throw new HostError('conflict', 'Progress update delayed', { reason: 'island-progress-rate-limit', retryAfterMs: error.data.retryAfterMs });
          }
          throw new HostError(error instanceof HostError && error.code === 'unknown_method' ? 'unknown_method' : 'failed', 'Progress unavailable');
        }
      }
      if (fromIsland && method === 'works.list') {
        return projectIslandWorks(await connection.call('works.list', params) as Result<'works.list'>);
      }
      if (fromIsland && method === 'feed.snapshot') {
        const parsed = ISLAND_SNAPSHOT_PARAMS.safeParse(params);
        if (!parsed.success) throw new HostError('bad_request', 'invalid island feed.snapshot params');
        const snapshot = await connection.call('feed.snapshot', parsed.data) as Result<'feed.snapshot'>;
        // Старый хост может проигнорировать scope: полная лента не должна пересечь границу острова.
        const lastPrompt = snapshot.items.findLastIndex((item) => item.kind === 'prompt');
        const lastText = snapshot.items.findLastIndex((item) => item.kind === 'text');
        const items = snapshot.items.filter((item, index) =>
          (index === lastText && index > lastPrompt) ||
          ((item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan') && item.state === 'pending'),
        );
        return { ...snapshot, items };
      }
      return connection.call(method, params);
    }),
  );

  ipcMain.handle(
    'host:activity-snapshot',
    withIpcError(async (event) => {
      const snapshot = connection.activitySnapshot();
      return isIslandSender?.((event as { sender?: unknown }).sender) === true ? snapshot.map(projectIslandActivity) : snapshot;
    }),
  );

  // Уведомления хоста, пришедшие до подписки окна (стартовые: карты, не переехавшие в базу).
  ipcMain.handle(
    'host:notices-snapshot',
    withIpcError(async () => connection.noticesSnapshot()),
  );

  // Есть ли окно острова: `sendSync` прелоада главного окна, чтобы `notify.ts` знал, слать ли системное уведомление.
  ipcMain.on('app:island-active', (event) => {
    (event as { returnValue: unknown }).returnValue = islandActive?.() === true;
  });
  ipcMain.on('app:session-visibility', (event, value: unknown) => options.reportSessionVisibility?.(event, value));

  ipcMain.on('app:assistant-open', () => options.openAssistant?.());
  ipcMain.handle(
    'app:assistant-shortcut',
    withIpcError(() => options.assistantShortcut?.() ?? { accelerator: null, ok: true }),
  );
  ipcMain.on('app:assistant-shortcut-suspend', (_event, on: unknown) => options.suspendAssistantShortcut?.(on === true));
  ipcMain.handle('app:island-shortcut', withIpcError(() => options.islandShortcut?.() ?? { accelerator: null, ok: true }));
  ipcMain.on('app:island-shortcut-suspend', (_event, on: unknown) => options.suspendIslandShortcut?.(on === true));

  ipcMain.handle('app:assistant-voice-state', withIpcError(() => tts.state()));

  ipcMain.on('host:notify', (event, method: unknown, params: unknown) => {
    if (typeof method !== 'string' || !isNotificationName(method)) return;
    // Остров ввод в терминал и размеры не шлёт: уведомления хосту от него тихо отбрасываются (как отказ в `host:call`).
    if (isIslandSender?.((event as { sender?: unknown }).sender) === true) return;
    connection.notify(method, params);
  });

  ipcMain.handle(
    'app:open-external',
    withIpcError(async (_event, url: unknown) => {
      if (typeof url !== 'string' || !isAllowedExternalUrl(url)) {
        throw new Error(`forbidden URL: ${String(url)}`);
      }
      await openExternal(url);
    }),
  );

  ipcMain.on('app:notify', (_event, note: unknown) => {
    // Неверная форма — тихий отказ: `send` ответа не ждёт, а показывать нечего.
    if (!isAppNote(note)) return;
    // Рендереру не верим и в длине (спека 15.2): режем так же, как окно.
    showNotification({ ...note, title: clampNoteText(note.title), body: clampNoteText(note.body) });
  });

  ipcMain.handle('app:take-focus-target', withIpcError(() => takeFocusTarget()));

  // Обработчики не берут аргументов окна (спека self-update §5.1): версию, адрес и путь выбирает main.
  ipcMain.handle('app:get-update-state', withIpcError(() => getUpdateState()));
  ipcMain.handle('app:download-update', withIpcError(() => downloadUpdate()));
  ipcMain.handle('app:cancel-update-download', withIpcError(() => cancelUpdateDownload()));
  ipcMain.handle('app:install-update', withIpcError(() => installUpdate()));
  ipcMain.handle('app:take-update-result', withIpcError(() => takeUpdateResult()));
  ipcMain.handle('app:version', withIpcError(async () => appVersion));
  ipcMain.handle('app:check-for-updates', withIpcError(() => checkForUpdates()));
  ipcMain.handle('app:about-info', withIpcError(async () => aboutInfo()));

  ipcMain.on('app:set-badge', (_event, count: number) => {
    setBadge(count);
  });

  ipcMain.handle('app:choose-folder', withIpcError(() => chooseFolder()));
  ipcMain.handle('app:choose-files', withIpcError(() => chooseFiles()));
  // Что именно человек приложил к задаче: хост копирует только файл с тем же путём, размером и временем изменения.
  ipcMain.handle('app:file-facts', withIpcError((_event, paths: unknown) => fileFacts(paths)));

  ipcMain.handle('app:restart-host', withIpcError(() => connection.restartHost()));
  ipcMain.handle('app:reconnect', withIpcError(() => connection.connect()));

  ipcMain.handle(
    'app:load-layout',
    withIpcError(async (_event, workKey: unknown) => {
      if (!isValidWorkKey(workKey)) throw new Error(`invalid layout key: ${String(workKey)}`);
      return layoutStore.load(workKey);
    }),
  );

  ipcMain.handle(
    'app:save-layout',
    withIpcError(async (_event, workKey: unknown, layout: unknown) => {
      if (!isValidWorkKey(workKey)) throw new Error(`invalid layout key: ${String(workKey)}`);
      try {
        await layoutStore.save(workKey, layout);
      } catch (error) {
        // Раскладка больше лимита — план требует тихого предупреждения в
        // консоль main и успешного ответа: рендереру тут делать нечего, а
        // старый файл на диске уже сохранил сам `LayoutStore.save`.
        if (error instanceof LayoutTooLargeError) {
          console.warn(`[parley] ${error.message}`);
          return;
        }
        throw error;
      }
    }),
  );

  /** Страницы сервиса уходят вслед за раскладкой. Их отказ — только в журнал: раскладка уже убрана. */
  const forgetPages = (forget: (pages: NonNullable<RegisterIpcOptions['browser']['pages']>) => void): void => {
    if (browser.pages === undefined) return;
    try {
      forget(browser.pages);
    } catch (error) {
      console.warn('[parley] failed to forget browser pages', error);
    }
  };

  ipcMain.handle(
    'app:remove-layout',
    withIpcError(async (_event, workKey: unknown) => {
      if (!isValidWorkKey(workKey)) throw new Error(`invalid layout key: ${String(workKey)}`);
      await layoutStore.remove(workKey);
      forgetPages((pages) => pages.removeWork(workKey));
    }),
  );

  ipcMain.handle(
    'app:retain-layouts',
    withIpcError(async (_event, workKeys: unknown) => {
      // `async`, а не просто throw в обычной функции: подставной `ipcMain` теста
      // (`ipc.test.ts`), в отличие от настоящего Electron, не оборачивает
      // синхронный throw в отказ промиса сам — та же причина, что и у
      // `app:save-ui` выше.
      if (!Array.isArray(workKeys) || !workKeys.every(isValidWorkKey)) {
        throw new Error(`invalid layout key list: ${String(workKeys)}`);
      }
      await layoutStore.retain(workKeys);
      forgetPages((pages) => pages.retainWorks(workKeys));
    }),
  );

  /**
   * Каналы заметок (кусок 8.4a, спека 11.4 и 15.2): sessionId идёт в имя файла как есть, поэтому
   * только формат core — иначе `../..` из рендерера читал бы и писал JSON вне `notes/`. Отказ —
   * `bad_request`, до диска дело не доходит.
   */
  const checkNotesKeys = (workKey: unknown, sessionId: unknown): void => {
    if (!isValidWorkKey(workKey)) throw new HostError('bad_request', 'invalid notes work key');
    if (typeof sessionId !== 'string' || !isSessionId(sessionId)) {
      throw new HostError('bad_request', `invalid notes session id: ${String(sessionId)}`);
    }
  };

  ipcMain.handle(
    'app:load-notes',
    withIpcError(async (_event, workKey: unknown, sessionId: unknown) => {
      checkNotesKeys(workKey, sessionId);
      return notesStore.load(workKey as string, sessionId as string);
    }),
  );

  ipcMain.handle(
    'app:save-notes',
    withIpcError(async (_event, workKey: unknown, sessionId: unknown, notes: unknown) => {
      checkNotesKeys(workKey, sessionId);
      if (!isNotesFile(notes)) throw new HostError('bad_request', 'invalid notes file');
      await notesStore.save(workKey as string, sessionId as string, notes);
    }),
  );

  ipcMain.handle('app:load-ui', withIpcError((): Promise<UiFile> => uiStore.load()));

  ipcMain.handle(
    'app:save-ui',
    withIpcError(async (_event, patch: unknown) => {
      // `async`, а не просто `throw` в обычной функции: белый список каналов
      // проверяют тесты на подставном `ipcMain` (`ipc.test.ts`), а он, в отличие
      // от настоящего Electron, не оборачивает синхронный throw в отказ промиса
      // сам — так же устроен уже существующий `app:open-external` выше.
      // `Array.isArray` отдельно: `typeof [] === 'object'` (раунд исправлений 1,
      // находка I3/тест 14) — без неё массив проходил бы как патч.
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        throw new Error(`invalid ui.json patch: ${String(patch)}`);
      }
      const saved = await uiStore.save(patch as Partial<Omit<UiFile, 'version'>>);
      onUiSaved?.();
      return saved;
    }),
  );

  ipcMain.handle(
    'app:set-appearance',
    withIpcError(async (_event, mode: unknown) => {
      if (!isAppearance(mode)) throw new Error(`invalid appearance mode: ${String(mode)}`);
      // Сначала диск, потом nativeTheme (раунд исправлений 1, находка I4/тест 14):
      // при отказе записи промис отклоняется и тема в окне не меняется — иначе
      // окно уже перекрасилось бы, а ui.json остался бы со старым значением, и
      // на следующем запуске тема «откатилась» бы без действия пользователя.
      await uiStore.save({ appearance: mode });
      setAppearance(mode);
    }),
  );

  // Начальная тёмность окна (раунд main-r2, п. 1): `sendSync` прелоада, до первого кадра.
  ipcMain.on('app:is-dark', (event) => {
    event.returnValue = isDark();
  });

  ipcMain.on('app:titlebar-double-click', () => {
    titlebarDoubleClick();
  });

  // «Paste» меню терминала (кусок 5.3): вставка родным путём окна — срабатывает то же событие
  // paste, что у ⌘V, и картинку из буфера ловит тот же обработчик (5.4). Только отправителю:
  // чужое окно вставку не получает.
  ipcMain.on('app:paste', (event) => {
    event.sender.paste();
  });

  // Скриншот из буфера (кусок 5.4, спека 8.5). Источник — только 'clipboard': путь или
  // байты картинки рендерер не передаёт, main сам читает буфер и сам выбирает имя в drops/.
  ipcMain.handle(
    'app:save-drop-image',
    withIpcError(async (_event, source: unknown) => {
      if (source !== 'clipboard') throw new HostError('bad_request', `invalid drop image source: ${String(source)}`);
      return saveDropImage();
    }),
  );

  ipcMain.handle('app:import-drop-image', withIpcError(async (_event, absPath: unknown) => importDropImage(absPath)));

  // Миниатюра картинки для «Chat» (чипы вложений, картинки из результатов инструментов): путь любой (файлы из Finder
  // и скрепки лежат вне корней работ), поэтому доступ ограничен самим модулем — только картинки по расширению, обычные
  // файлы, до 20 МБ. Сторона (`maxPx`, просмотр просит 1600) тоже проверяется там: целое 64–2048, иначе 320.
  ipcMain.handle(
    'app:image-thumbnail',
    withIpcError(async (_event, absPath: unknown, maxPx: unknown) => imageThumbnail(absPath, maxPx)),
  );

  // Вопрос при закрытии окна (кусок 7.3a). `send`, ответа не ждут: неверная форма — тихий отказ.
  // Число — целое от нуля: иначе рендерер мог бы навсегда запереть окно дробным или NaN.
  ipcMain.on('app:dirty-buffers', (event, count: unknown) => {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return;
    setDirtyBuffers(event.sender, count);
  });

  ipcMain.on('app:close-answer', (event, answer: unknown) => {
    if (answer !== 'close' && answer !== 'cancel') return;
    answerClose(event.sender, answer);
  });

  ipcMain.handle('app:open-backlog', withIpcError(async (_event, projectPath: unknown) => {
    if (!isValidPathArg(projectPath) || !path.isAbsolute(projectPath) || projectPath.length > 32768)
      throw new HostError('bad_request', 'Invalid backlog request.');
    try {
      const snapshot = await worksSnapshot() as Result<'works.list'>;
      const entry = snapshot.entries.find(item => item.projectPath === projectPath);
      if (!entry) throw new HostError('not_found', 'Project not found.');
      await roots.rootPath({ workKey: projectWorkKey(projectPath, entry.map.work.id), spec: { kind: 'project' } });
      // This fixed file is authorized through the proven shared project context, not an arbitrary path API.
      const paths = await sharedProjectPaths(projectPath);
      const info = await lstat(paths.backlog);
      if (!info.isFile() || info.isSymbolicLink() || await realpath(paths.backlog) !== paths.backlog)
        throw new HostError('bad_request', 'The backlog file is unavailable.');
      const result = await openPath(paths.backlog);
      if (result) throw new HostError('internal', 'The backlog file could not be opened.');
      return { opened: true };
    } catch { throw new HostError('internal', 'The backlog file could not be opened.'); }
  }));

  // One accepted journal revision. The renderer names a file, never a path: the host list must confirm that exact file
  // as an accepted (or retained) revision, then the fixed canonical location is checked before the editor opens it.
  ipcMain.handle('app:open-decision', withIpcError(async (_event, projectPath: unknown, file: unknown) => {
    if (!isValidPathArg(projectPath) || !path.isAbsolute(projectPath) || projectPath.length > 32768 ||
      typeof file !== 'string' || file.length > 255 || !DECISION_FILE_NAME.test(file))
      throw new HostError('bad_request', 'Invalid decision request.');
    try {
      const snapshot = await worksSnapshot() as Result<'works.list'>;
      const entry = snapshot.entries.find(item => item.projectPath === projectPath);
      if (!entry) throw new HostError('not_found', 'Project not found.');
      await roots.rootPath({ workKey: projectWorkKey(projectPath, entry.map.work.id), spec: { kind: 'project' } });
      const listed = await connection.call('decisions.list', { projectPath, query: file, limit: 10 }) as Result<'decisions.list'>;
      if (!listed.decisions.some(row => row.file === file && row.openable))
        throw new HostError('not_found', 'The accepted revision is unavailable.');
      const paths = await sharedProjectPaths(projectPath);
      const target = path.join(paths.decisions, file);
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || await realpath(target) !== target)
        throw new HostError('bad_request', 'The decision file is unavailable.');
      const result = await openPath(target);
      if (result) throw new HostError('internal', 'The decision file could not be opened.');
      return { opened: true };
    } catch { throw new HostError('internal', 'The decision file could not be opened.'); }
  }));

  // Файл общего каталога состояния проекта, когда тот лежит вне папки проекта (linked worktree): окно называет путь
  // относительно каталога, только из известного набора (SHARED_FILE_PATH). Каталог строит main сам; ссылки и подмена отсекаются.
  ipcMain.handle('app:open-shared-file', withIpcError(async (_event, projectPath: unknown, file: unknown) => {
    if (!isValidPathArg(projectPath) || !path.isAbsolute(projectPath) || projectPath.length > 32768 ||
      typeof file !== 'string' || file.length > 255 || !SHARED_FILE_PATH.test(file))
      throw new HostError('bad_request', 'Invalid shared file request.');
    try {
      const snapshot = await worksSnapshot() as Result<'works.list'>;
      const entry = snapshot.entries.find(item => item.projectPath === projectPath);
      if (!entry) throw new HostError('not_found', 'Project not found.');
      await roots.rootPath({ workKey: projectWorkKey(projectPath, entry.map.work.id), spec: { kind: 'project' } });
      const paths = await sharedProjectPaths(projectPath);
      const target = path.join(paths.dir, ...file.split('/'));
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || await realpath(target) !== target)
        throw new HostError('bad_request', 'The shared file is unavailable.');
      const result = await openPath(target);
      if (result) throw new HostError('internal', 'The shared file could not be opened.');
      return { opened: true };
    } catch { throw new HostError('internal', 'The shared file could not be opened.'); }
  }));

  // Save as recipe: окно присылает данные рецепта и основу имени файла, не путь. Пишется только файл рецепта в каталоге
  // рецептов известного проекта; занятое имя без `replace` — ответ `exists`, файл не тронут (спека рецептов, 5.2).
  ipcMain.handle('app:save-recipe', withIpcError(async (_event, request: unknown) => {
    const input = parseRecipeSaveRequest(request);
    if (input === null) throw new HostError('bad_request', 'Invalid recipe request.');
    const snapshot = await worksSnapshot() as Result<'works.list'>;
    const entry = snapshot.entries.find(item => item.projectPath === input.projectPath);
    if (!entry) throw new HostError('not_found', 'Project not found.');
    await roots.rootPath({ workKey: projectWorkKey(input.projectPath, entry.map.work.id), spec: { kind: 'project' } });
    const written = await writeProjectRecipe(input);
    if (written.status === 'exists') return { status: 'exists' };
    // Файл уже записан: отказ редактора рецепт не отменяет, окно скажет, что он не открылся.
    let opened = false;
    try { opened = !(await openPath(written.file)); } catch { /* сохранённый рецепт остаётся */ }
    return { status: 'saved', id: written.id, opened };
  }));

  // Архив диагностики: окно присылает только «с профилем или без»; каталог, имя и состав задаёт main. Готовый файл
  // показывается в Finder здесь же — путь в `~/Downloads` вне корней работ, `app:show-in-finder` его не пустил бы.
  // Сборка идёт одна за раз: второй вызов во время первой ждёт её же результат, а не запускает второй профиль и второй zip.
  let savingDiagnostics: Promise<DiagnosticsSaveResult> | null = null;
  // Архив лежит вне корней работ, но его путь выдал сам main: по нему «Show in Finder» из тоста идёт мимо реестра корней.
  const savedDiagnosticsFiles = new Set<string>();
  ipcMain.handle('app:save-diagnostics', withIpcError(async (_event, options: unknown) => {
    if (!isRecord(options) || typeof options.profile !== 'boolean') {
      throw new HostError('bad_request', 'Invalid diagnostics request.');
    }
    if (savingDiagnostics === null) {
      savingDiagnostics = saveDiagnostics({ profile: options.profile }).finally(() => {
        savingDiagnostics = null;
      });
    }
    const result = await savingDiagnostics;
    savedDiagnosticsFiles.add(result.file);
    showItemInFolder(result.file);
    return result;
  }));

  ipcMain.handle('app:parley-md', withIpcError(async (_event, projectPath: unknown, create: unknown) => {
    if (!isValidPathArg(projectPath) || typeof create !== 'boolean') {
      throw new HostError('bad_request', 'invalid PARLEY.md request');
    }
    const snapshot = await worksSnapshot() as Result<'works.list'>;
    const entry = snapshot.entries.find((item) => item.projectPath === projectPath);
    if (entry === undefined) throw new HostError('not_found', 'project not found');
    // Use the same canonical project boundary as the file editor, never a worktree or arbitrary path.
    await roots.rootPath({ workKey: projectWorkKey(projectPath, entry.map.work.id), spec: { kind: 'project' } });
    const result = create ? await createParleyMd(projectPath) : { created: false };
    if ('receiptError' in result && result.receiptError) console.warn('[parley] PARLEY.md accounting could not be completed; automatic recreation is suppressed');
    let exists = false;
    try { await lstat(path.join(projectPath, 'PARLEY.md')); exists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return { exists, created: result.created };
  }));

  ipcMain.handle(
    'app:reveal-work',
    withIpcError(async (_event, projectPath: unknown, workId: unknown) => {
      // Путь из рендерера в Finder не идёт как есть: показываем только папку проекта
      // работы, которую знает хост (кусок 3.4). Иначе рендерер открыл бы любой путь.
      const known =
        typeof projectPath === 'string' &&
        typeof workId === 'string' &&
        ((await worksSnapshot()) as Result<'works.list'>).entries.some(
          (entry) => entry.projectPath === projectPath && entry.map.work.id === workId,
        );
      if (!known) throw new HostError('not_found', `work not found: ${String(projectPath)} ${String(workId)}`);
      showItemInFolder(projectPath);
    }),
  );

  ipcMain.handle(
    'app:open-path',
    withIpcError(async (_event, absPath: unknown) => {
      if (!isValidPathArg(absPath)) throw new HostError('bad_request', 'invalid path');
      return openOrReveal(absPath, { roots, openPath, showItemInFolder });
    }),
  );

  // Мост браузера (кусок 9.1, спека 12.5). Прежний текст поиска гостя: findNext — только у нового
  // текста. WeakMap — запись уходит вместе с гостем.
  const lastFindText = new WeakMap<WebContents, string>();

  ipcMain.handle(
    'browser:open-devtools',
    withIpcError(async (_event, id: unknown) => {
      const guest = browserGuest(browser, id);
      // Окно страницы сервиса скрыто: пристыкованные DevTools человек не увидел бы — открываем отдельным окном.
      if (browser.pages?.isPage(guest.id) === true) guest.openDevTools({ mode: 'detach' });
      else guest.openDevTools();
    }),
  );

  ipcMain.handle(
    'browser:find',
    withIpcError(async (_event, id: unknown, text: unknown, forward: unknown) => {
      const guest = browserGuest(browser, id);
      if (typeof text !== 'string' || text.length > MAX_FIND_TEXT || typeof forward !== 'boolean') {
        throw new HostError('bad_request', 'invalid find request');
      }
      // Пустой запрос Electron не ищет — ответ без поиска; сброс подсветки — stopFind.
      if (text === '') return { matches: 0, active: 0 };
      const findNext = lastFindText.get(guest) !== text;
      lastFindText.set(guest, text);
      return findInGuest(guest, text, { forward, findNext });
    }),
  );

  ipcMain.handle(
    'browser:stop-find',
    withIpcError(async (_event, id: unknown) => {
      const guest = browserGuest(browser, id);
      lastFindText.delete(guest);
      guest.stopFindInPage('clearSelection');
    }),
  );

  ipcMain.handle(
    'browser:zoom',
    withIpcError(async (_event, id: unknown, step: unknown) => {
      const guest = browserGuest(browser, id);
      if (step !== 1 && step !== -1 && step !== 0) throw new HostError('bad_request', `invalid zoom step: ${String(step)}`);
      guest.setZoomLevel(step === 0 ? 0 : guest.getZoomLevel() + step);
    }),
  );

  // Design Mode (кусок 9.3a): тот же страж гостя — главное окно и чужой раздел не выбирают.
  ipcMain.handle(
    'browser:pick-start',
    withIpcError(async (_event, id: unknown) => browser.designMode.start(browserGuest(browser, id).id)),
  );

  ipcMain.handle(
    'browser:pick-cancel',
    withIpcError(async (_event, id: unknown) => {
      await browser.designMode.cancel(browserGuest(browser, id).id);
    }),
  );

  // Файл-контекст браузера (спека браузера 3.6): форма — до записи; снимок и имя проверяет saveContextFile.
  const savedContexts = createSavedContexts();
  ipcMain.handle(
    'browser:save-context',
    withIpcError(async (event, input: unknown) => {
      const saved = await browser.saveContext(parseContextInput(input));
      savedContexts.remember((event as { sender: { id: number } }).sender.id, saved);
      return saved;
    }),
  );
  // Байты своего файла-контекста — черновику гостевой сессии; другие пути отклоняются.
  ipcMain.handle(
    'browser:read-context',
    withIpcError(async (event, filePath: unknown) => savedContexts.read((event as { sender: { id: number } }).sender.id, filePath)),
  );

  // Аннотации (спека браузера 4.7): тот же страж гостя, что у выбора; метки — проверенной формы.
  ipcMain.handle(
    'browser:annotate-start',
    withIpcError(async (_event, id: unknown) => browser.annotate.start(browserGuest(browser, id).id)),
  );
  ipcMain.handle(
    'browser:annotate-cancel',
    withIpcError(async (_event, id: unknown) => {
      await browser.annotate.cancel(browserGuest(browser, id).id);
    }),
  );
  ipcMain.handle(
    'browser:annotate-sync',
    withIpcError(async (_event, id: unknown, pins: unknown) => {
      const guest = browserGuest(browser, id);
      const parsed = parseAnnotationPins(pins);
      if (parsed === null) throw new HostError('bad_request', 'invalid annotation pins');
      return browser.annotate.sync(guest.id, parsed);
    }),
  );
  ipcMain.handle(
    'browser:annotate-capture',
    withIpcError(async (_event, id: unknown) => browser.annotate.capture(browserGuest(browser, id).id)),
  );

  ipcMain.handle(
    'browser:clear-data',
    withIpcError(async () => {
      for (const profile of [browser.session, ...(browser.pages?.guestSessions() ?? [])]) {
        await profile.clearStorageData();
        await profile.clearCache();
      }
      // Выборы клиентского сертификата «для сайта» (файл main): стираются вместе с данными раздела. Выбор, на который Chromium
      // уже ответил в этом запуске, он помнит до перезапуска — сбросить его нельзя.
      await browser.clientCert.clear();
    }),
  );

  // Консоль и сеть (спека 2026-10-07-browser-devtools-agent-design.md, 3.5): тот же страж гостя, аргументы — до инспектора.
  ipcMain.handle(
    'browser:devtools-snapshot',
    withIpcError(async (_event, id: unknown) => browser.inspector.snapshot(browserGuest(browser, id).id) ?? NO_JOURNAL),
  );

  ipcMain.handle(
    'browser:devtools-clear',
    withIpcError(async (_event, id: unknown) => {
      browser.inspector.clear(browserGuest(browser, id).id);
    }),
  );

  // Адрес с `user:pass@`, который человек ввёл в адресной строке: окно грузит адрес без пары, пара остаётся в памяти main
  // на вкладку и origin и отвечает на первый вызов basic-auth. На диск и в журналы она не идёт.
  ipcMain.handle(
    'browser:remember-credentials',
    withIpcError(async (_event, id: unknown, rawUrl: unknown) => {
      const guest = browserGuest(browser, id);
      if (typeof rawUrl !== 'string' || rawUrl.length > MAX_AUTH_URL) throw new HostError('bad_request', 'invalid address');
      const { url, credentials } = splitUrlCredentials(rawUrl);
      if (credentials !== null) browser.basicAuth.remember(guest.id, new URL(url).origin, credentials);
    }),
  );

  // Окно смонтировало гостя страницы и сейчас откроет её адрес: пара из `browser_open` агента, ждавшая эту страницу, становится
  // парой гостя — до первой загрузки (иначе первый вызов логина её не застал бы). Нет пары — ничего.
  ipcMain.handle(
    'browser:claim-credentials',
    withIpcError(async (_event, id: unknown, pageId: unknown) => {
      const guest = browserGuest(browser, id);
      if (typeof pageId !== 'string' || pageId.length === 0 || pageId.length > 200) throw new HostError('bad_request', 'invalid page id');
      browser.basicAuth.claimPage(guest.id, pageId);
    }),
  );

  // Ответ окна на `browser:auth-request`: логин и пароль или отмена (null). Принимается только от окна-хозяина запроса.
  ipcMain.handle(
    'browser:auth-response',
    withIpcError(async (rawEvent, requestId: unknown, username: unknown, password: unknown) => {
      const sender = (rawEvent as { sender: WebContents }).sender;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) throw new HostError('bad_request', 'invalid auth request id');
      if (username === null) {
        browser.basicAuth.answer(requestId, null, sender);
        return;
      }
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > MAX_AUTH_FIELD || password.length > MAX_AUTH_FIELD) {
        throw new HostError('bad_request', 'invalid credentials');
      }
      browser.basicAuth.answer(requestId, { username, password }, sender);
    }),
  );

  // Ответ окна на `browser:cert-request`: отпечаток выбранного сертификата или `null` («не сейчас»). Принимается только от
  // окна-хозяина запроса, отпечаток обязан быть из списка этого запроса (проверяет `clientCert.answer`).
  ipcMain.handle(
    'browser:cert-response',
    withIpcError(async (rawEvent, requestId: unknown, fingerprint: unknown, remember: unknown) => {
      const sender = (rawEvent as { sender: WebContents }).sender;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) throw new HostError('bad_request', 'invalid certificate request id');
      if (fingerprint !== null && (typeof fingerprint !== 'string' || fingerprint.length > 256)) throw new HostError('bad_request', 'invalid certificate fingerprint');
      if (typeof remember !== 'boolean') throw new HostError('bad_request', 'invalid remember flag');
      browser.clientCert.answer(requestId, fingerprint, fingerprint === null ? false : remember, sender);
    }),
  );

  // Спайк 0.1, вариант D: окно ждёт включения доменов, прежде чем открыть адрес вкладки. Адрес через мост не ходит.
  ipcMain.handle(
    'browser:devtools-ready',
    withIpcError(async (_event, id: unknown) => {
      await browser.inspector.ready(browserGuest(browser, id).id);
    }),
  );

  ipcMain.handle(
    'browser:response-body',
    withIpcError(async (_event, id: unknown, requestId: unknown) => {
      const guest = browserGuest(browser, id);
      if (typeof requestId !== 'string' || requestId === '' || requestId.length > MAX_REQUEST_ID) {
        throw new HostError('bad_request', 'invalid request id');
      }
      return browser.inspector.responseBody(guest.id, requestId, DEVTOOLS_LIMITS.panelBody);
    }),
  );

  // Окно поставило `<webview>` в размер снимка агента (задача 2 плана исправлений): `id` — из `capture.id` события активности.
  ipcMain.handle(
    'browser:agent-capture-ready',
    withIpcError(async (_event, id: unknown) => {
      if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw new HostError('bad_request', 'invalid agent capture id');
      browser.agent.captureReady(id);
    }),
  );

  // Stop на значке агента (этап D): main сам находит страницу и её панель по id, гость не проверяется.
  ipcMain.handle(
    'browser:agent-stop',
    withIpcError(async (_event, id: unknown) => {
      if (typeof id !== 'number' || !Number.isInteger(id)) throw new HostError('bad_request', 'invalid agent stop id');
      browser.agent.stop(id);
    }),
  );

  // Ответ окна на просьбу о фокусе (этап D, путь А): `ok` — фокус на `<webview>`; видимость окно не проверяет (решение владельца 8).
  ipcMain.handle(
    'browser:agent-focus-ready',
    withIpcError(async (_event, id: unknown, ok: unknown) => {
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof ok !== 'boolean') {
        throw new HostError('bad_request', 'invalid agent focus reply');
      }
      browser.agent.focusReady(id, ok);
    }),
  );

  // Ответ окна на `browser:agent-open-tab` (спека браузера 3.7, этап B2): id вкладки раскладки или причина отказа. Чужой или
  // поздний id main просто не найдёт — просьба уже закрыта.
  ipcMain.handle(
    'browser:agent-open-tab-result',
    withIpcError(async (_event, requestId: unknown, raw: unknown) => {
      const result = parseAgentOpenTabResult(raw);
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64 || result === null) {
        throw new HostError('bad_request', 'invalid agent open-tab result');
      }
      browser.agent.openTabResult(requestId, result);
    }),
  );

  // Реестр страниц панелей для агента (спека браузера 3.5). Живая страница — только гость раздела браузера; без гостя
  // (панель выгружена), закрытие страницы и пауза панели гостя не имеют.
  ipcMain.handle(
    'browser:register-tab',
    withIpcError(async (_event, raw: unknown) => {
      const registration = parseAgentRegistration(raw);
      if (registration === null) throw new HostError('bad_request', 'invalid browser page registration');
      if (registration.kind === 'page' && registration.webContentsId !== null) browserGuest(browser, registration.webContentsId);
      browser.agent.registerTab(registration);
    }),
  );

  ipcMain.handle(
    'browser:set-viewport',
    withIpcError(async (_event, id: unknown, spec: unknown, area: unknown) => {
      const guest = browserGuest(browser, id);
      const viewport = spec === null ? null : isViewportSpec(spec) ? spec : undefined;
      const size = viewportArea(area);
      if (viewport === undefined || size === null) throw new HostError('bad_request', 'invalid viewport');
      return browser.emulation.set(guest.id, viewport, size);
    }),
  );

  // Страницы сервиса (план 2026-12-11-browser-service-pages, задачи 2.1b и 2.1d): чтение и команды — только текущему
  // главному окну. Окно спрашивается на каждый вызов: оно пересоздаётся на activate.
  const fromMainWindow = (rawEvent: unknown): boolean =>
    browser.pages !== undefined && (rawEvent as { sender: unknown }).sender === browser.pages.mainWindow();
  /** Общая проверка канала: путь включён, отправитель — главное окно, ключ работы годный. */
  const servicePages = (rawEvent: unknown, workKey: unknown): { pages: NonNullable<RegisterIpcOptions['browser']['pages']>; workKey: string } => {
    if (browser.pages === undefined) throw new HostError('bad_request', 'service pages are off');
    if (!fromMainWindow(rawEvent)) throw new HostError('bad_request', 'not the main window');
    if (!isValidWorkKey(workKey)) throw new HostError('bad_request', 'invalid work key');
    return { pages: browser.pages, workKey };
  };
  /** Отказ клетки команду владельца не отменяет: страница загрузится или получит отказ сети. */
  const noteOwnerAddress = async (pages: NonNullable<RegisterIpcOptions['browser']['pages']>, workKey: string, target: Parameters<typeof pages.ownerOpened>[1], url: string): Promise<void> => {
    try {
      await pages.ownerOpened(workKey, target, url);
    } catch (error) {
      console.warn('[parley] failed to open the owner address to the guest', error);
    }
  };
  const checkedPageId = (value: unknown): string => {
    if (!isServicePageId(value)) throw new HostError('bad_request', 'invalid page id');
    return value;
  };
  const checkedOwner = (value: unknown): BrowserOwner => {
    const owner = typeof value === 'string' && value.length <= MAX_PAGE_KEY ? ownerOfKey(value) : null;
    if (owner === null) throw new HostError('bad_request', 'invalid owner key');
    return owner;
  };

  ipcMain.handle('browser:service-pages', withIpcError(async (event) => fromMainWindow(event)));

  ipcMain.handle(
    'browser:pages-of',
    withIpcError(async (event, rawWorkKey: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      return pages.feed.pagesOf(workKey);
    }),
  );

  ipcMain.handle(
    'browser:page-state-of',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const state = pages.feed.stateOf(workKey, checkedPageId(pageId));
      if (state === null) throw new HostError('bad_request', 'unknown browser page');
      return state;
    }),
  );

  // Команды человека. В `human` уходят значения, собранные из проверенных полей, а не объекты окна.
  ipcMain.handle(
    'browser:page-open',
    withIpcError(async (event, rawWorkKey: unknown, ownerKey: unknown, rawPage: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const owner = checkedOwner(ownerKey);
      const page = parseNewPage(rawPage);
      if (page === null) throw new HostError('bad_request', 'invalid page');
      // Клетка расширяется до загрузки, иначе свой же адрес владельца получил бы отказ.
      await noteOwnerAddress(pages, workKey, { owner }, page.url);
      return pages.human.open(workKey, owner, page);
    }),
  );

  ipcMain.handle(
    'browser:page-close',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      return pages.human.close(workKey, checkedPageId(pageId));
    }),
  );

  ipcMain.handle(
    'browser:page-command',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown, rawCommand: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      const command = parsePageCommand(rawCommand);
      if (command === null) throw new HostError('bad_request', 'invalid page command');
      if (command.kind === 'navigate') await noteOwnerAddress(pages, workKey, { pageId: id }, command.url);
      return pages.human.command(workKey, id, command);
    }),
  );

  ipcMain.handle(
    'browser:page-present',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown, rawSize: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      const size = pageArea(rawSize);
      if (size === null) throw new HostError('bad_request', 'invalid page size');
      // Зеркало узнаёт о показе после ответа `human.present` — любого, и отказа тоже: окно получает ответ прежний.
      try {
        return await pages.human.present(workKey, id, size);
      } finally {
        pages.mirror.shown(workKey, id);
      }
    }),
  );

  ipcMain.handle(
    'browser:page-unpresent',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      pages.mirror.hidden(workKey, id);
      pages.human.unpresent(workKey, id);
    }),
  );

  ipcMain.handle(
    'browser:page-frame-ack',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown, seq: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      if (!integerIn(seq, 1, Number.MAX_SAFE_INTEGER)) throw new HostError('bad_request', 'invalid frame number');
      pages.mirror.ack(workKey, id, seq);
    }),
  );

  ipcMain.handle(
    'browser:page-input',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown, rawEvents: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      const events = parsePageInput(rawEvents);
      if (events === null) throw new HostError('bad_request', 'invalid page input');
      // Ответ окну не нужен: страница могла перестать быть показанной, это не ошибка.
      pages.mirror.input(workKey, id, events);
    }),
  );

  ipcMain.handle(
    'browser:page-busy',
    withIpcError(async (event, rawWorkKey: unknown, pageId: unknown, busy: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const id = checkedPageId(pageId);
      if (typeof busy !== 'boolean') throw new HostError('bad_request', 'invalid busy flag');
      pages.human.busy(workKey, id, busy);
    }),
  );

  ipcMain.handle(
    'browser:panel-paused',
    withIpcError(async (event, rawWorkKey: unknown, ownerKey: unknown, paused: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      const owner = checkedOwner(ownerKey);
      if (typeof paused !== 'boolean') throw new HostError('bad_request', 'invalid paused flag');
      pages.human.panelPaused(workKey, owner, paused);
      // Пауза посреди операции: идущие операции панели обрываются, как на пути окна; снятие паузы их не трогает.
      if (paused) browser.agent.pausePanel(workKey, owner);
    }),
  );

  ipcMain.handle(
    'browser:panel-drop',
    withIpcError(async (event, rawWorkKey: unknown, ownerKey: unknown) => {
      const { pages, workKey } = servicePages(event, rawWorkKey);
      pages.human.panelDrop(workKey, checkedOwner(ownerKey));
    }),
  );

  ipcMain.handle(
    'app:show-in-finder',
    withIpcError(async (_event, absPath: unknown) => {
      if (!isValidPathArg(absPath)) throw new HostError('bad_request', 'invalid path');
      // Путь сохранённого архива диагностики main выдал сам (`app:save-diagnostics`): корней работ он не касается.
      if (savedDiagnosticsFiles.has(absPath)) {
        showItemInFolder(absPath);
        return;
      }
      await revealInFinder(absPath, { roots, showItemInFolder });
    }),
  );
}

/**
 * Прокидывает события и статус хоста в конкретное окно. Отдельно от
 * `registerIpc` и вызывается не раньше `did-finish-load`: `HostConnection.onStatus`
 * отдаёт текущий статус немедленно при подписке, а если подписаться до того,
 * как прелоад этого окна навесил свои слушатели `ipcRenderer.on`, самое первое
 * сообщение (обычно самое важное — «хост подключён») уйдёт в пустоту.
 *
 * `options.events` — белый список событий: окну уходят только `host:event` с этим именем (остров, спека 2026-10-12:
 * `pty.output` всех сессий в его renderer не нужен). Статус хоста шлётся всегда. Без списка — все события.
 */
export function forwardHostToWindow(
  connection: HostConnection,
  window: BrowserWindow,
  options: { events?: ReadonlySet<string>; island?: boolean } = {},
): { dispose: () => void } {
  const { events } = options;
  const unsubEvent = connection.onEvent((message) => {
    if (window.isDestroyed()) return;
    // Операция агента и её отмена — дело main (`answerBrowserAgentOps`): странице окна их содержимое не нужно.
    if (message.event === 'browser.agentOp' || message.event === 'browser.agentOpCancel' || message.event === 'works.invalidated') return;
    if (events !== undefined && !events.has(message.event)) return;
    if (options.island && message.event === 'activity.changed') {
      window.webContents.send('host:event', { ...message, data: projectIslandActivity(message.data as IslandActivityEntry) });
    } else window.webContents.send('host:event', options.island && message.event === 'works.changed'
      ? { ...message, data: projectIslandWorks(message.data as Result<'works.list'>) } : message);
  });
  const unsubStatus = connection.onStatus((status) => {
    if (window.isDestroyed()) return;
    window.webContents.send('host:status', status);
  });
  return {
    dispose: () => {
      unsubEvent();
      unsubStatus();
    },
  };
}

/**
 * `forwardHostToWindow` на каждую загрузку страницы окна (fix-7.3 п. 4а): перезагрузка — новая
 * страница, её стор связи снова `connecting`, а статус хоста main слал только первой. Новая
 * подписка отдаёт текущий статус сразу (`onStatus`), прежняя снимается — подписка одна.
 */
export function forwardHostToPages(
  connection: HostConnection,
  window: BrowserWindow,
  options: { events?: ReadonlySet<string>; island?: boolean } = {},
): void {
  let current: { dispose: () => void } | null = null;
  window.webContents.on('did-finish-load', () => {
    current?.dispose();
    current = forwardHostToWindow(connection, window, options);
  });
  window.on('closed', () => {
    current?.dispose();
    current = null;
  });
}

/**
 * P4a opt-in: одна пачка до ACK текущего main frame. Дочерний/чужой frame
 * не может подписаться, подтвердить чужую доставку или запустить ремонт.
 * Production main/index.ts подключит этот путь только в принятой P4b.
 */
export function bindWorksSyncWindow(
  ipcMain: Pick<IpcMain, 'on' | 'removeListener'>,
  window: BrowserWindow,
  sync: DesktopWorksSync,
  island = false,
  recoverMail?: () => Promise<void> | null,
): () => void {
  let stream: number | null = null;
  let requestedStream: number | null = null;
  let delivery = 0;
  let detach: (() => void) | null = null;
  let pending: { id: number; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | null = null;
  const trusted = (event: { sender: unknown; senderFrame: unknown }): boolean =>
    !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
  worksSyncSenders.set(window.webContents, trusted);
  const cancel = (forget = true): void => {
    stream = null;
    if (forget) requestedStream = null;
    detach?.();
    detach = null;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new Error('works sync surface detached'));
      pending = null;
    }
  };
  const subscribe = (event: Electron.IpcMainEvent, id: unknown): void => {
    if (!trusted(event) || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
    cancel();
    stream = id;
    requestedStream = id;
    detach = sync.attach({
      batch: (batch) => new Promise<void>((resolve, reject) => {
        if (stream !== id || window.isDestroyed()) { reject(new Error('works sync surface detached')); return; }
        const sequence = ++delivery;
        if (Buffer.byteLength(JSON.stringify(['works-sync:batch', id, sequence, batch])) > WORKS_SYNC_PAGE_BYTES) {
          reject(new Error('works sync IPC envelope exceeds page budget'));
          return;
        }
        const timer = setTimeout(() => {
          cancel(false);
          if (!window.isDestroyed()) window.webContents.send('works-sync:status', id, {
            state: 'error', epoch: sync.view.epoch, applied: sync.view.revision, error: 'protocol', retryable: true,
          });
        }, 2_000);
        timer.unref();
        pending = { id: sequence, resolve, reject, timer };
        // P1 batch stays unchanged; stream/delivery are transport-only ACK addresses.
        window.webContents.send('works-sync:batch', id, sequence, batch);
      }),
      status: (status) => {
        if (stream === id && !window.isDestroyed()) window.webContents.send('works-sync:status', id, status);
      },
    }, island, 128);
  };
  const ack = (event: Electron.IpcMainEvent, id: unknown, sequence: unknown): void => {
    if (!trusted(event) || id !== stream || pending === null || sequence !== pending.id) return;
    clearTimeout(pending.timer);
    pending.resolve();
    pending = null;
  };
  const unsubscribe = (event: Electron.IpcMainEvent, id: unknown): void => { if (trusted(event) && id === stream) cancel(); };
  const retry = (event: Electron.IpcMainEvent): void => {
    if (!trusted(event)) return;
    if (stream === null && requestedStream !== null) subscribe(event, requestedStream);
    const recovery = recoverMail?.();
    if (recovery != null) { void recovery.catch(() => {}); return; }
    sync.retry();
  };
  const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean): void => { if (mainFrame && !inPlace) cancel(); };
  const handlers = { 'works-sync:subscribe': subscribe, 'works-sync:ack': ack, 'works-sync:unsubscribe': unsubscribe, 'works-sync:retry': retry };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.on(channel, handler);
  window.webContents.on('did-start-navigation', navigation);
  const dispose = (): void => {
    cancel();
    if (worksSyncSenders.get(window.webContents) === trusted) worksSyncSenders.delete(window.webContents);
    for (const [channel, handler] of Object.entries(handlers)) ipcMain.removeListener(channel, handler);
    window.webContents.removeListener('did-start-navigation', navigation);
    window.removeListener('closed', dispose);
    window.webContents.removeListener('destroyed', dispose);
  };
  window.on('closed', dispose);
  window.webContents.on('destroyed', dispose);
  return dispose;
}

/**
 * Смена системной темы (спека 4.7): `nativeTheme.on('updated')` шлёт окну
 * текущую тёмность. Сам выбор темы (`system`/`dark`/`light`) уже осел в
 * `nativeTheme.themeSource` через `app:set-appearance` — рендереру остаётся
 * только переставить `.dark` по факту.
 */
export function forwardAppearanceToWindow(
  nativeTheme: NativeTheme,
  window: BrowserWindow,
): { dispose: () => void } {
  const send = (): void => {
    if (window.isDestroyed()) return;
    window.webContents.send('app:appearance', nativeTheme.shouldUseDarkColors);
  };
  nativeTheme.on('updated', send);
  return { dispose: () => nativeTheme.off('updated', send) };
}
