/**
 * Клетка встроенного браузера (кусок 9.1, спека 12.2): страницы из сети живут без Node, без
 * preload, без разрешений, без окон и без доступа к диску.
 *
 * Два входа, и порядок их установки важен:
 * - `guardWebviewAttach` вешает `createMainWindow` на своё окно до `loadFile` — страж рядом с
 *   регистрацией IPC опоздал бы к первому `<webview>`, и тот прикрепился бы с `preload` или
 *   `nodeintegration` из атрибутов;
 * - `installBrowserGuard` ставится внутри `whenReady` до первого окна: `session.fromPartition`
 *   до `ready` бросает, а `web-contents-created` окна приходит внутри `new BrowserWindow`.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { App, Certificate, DownloadItem, Session, WebContents, WebPreferences } from 'electron';
import { BROWSER_PARTITION, type BrowserOpenTab } from '../../shared/browser-types.js';
import type { BasicAuth } from './basic-auth.js';
import type { ClientCert } from './client-cert.js';

export type NavVerdict = 'allow' | 'deny';

/** Проверяется и перед CDP-вводом зеркала: CDP не проходит через before-input-event Electron. */
export function guestInputAllowed(input: { key?: string; code?: string; modifiers?: number | readonly string[]; meta?: boolean; control?: boolean; alt?: boolean; shift?: boolean }): boolean {
  const modifiers = input.modifiers ?? 0;
  const systemModifier = typeof modifiers === 'number'
    ? (modifiers & 7) !== 0
    : modifiers.some((key) => /^(?:meta|control|ctrl|alt|command|cmd)$/i.test(key));
  if (input.meta || input.control || input.alt || systemModifier) return false;
  const shift = input.shift || (typeof modifiers === 'number' ? (modifiers & 8) !== 0 : modifiers.includes('shift'));
  return ![input.key, input.code].some((key) => key !== undefined && (
    /^(?:F\d{1,2}|Insert|Copy|Paste|Cut|ContextMenu|PrintScreen|Meta(?:Left|Right)?|Control(?:Left|Right)?|Alt(?:Left|Right)?)$/i.test(key) ||
    (shift && key === 'Delete')
  ));
}

/**
 * Запреты временной сессии с чужим участником: страницы приглашённого и панель гостевой сессии
 * (`guest-panel-profiles.ts`). Разрешения, устройства, показ экрана, файловая система и загрузки — отказ. Вернувшаяся
 * функция снимает слушателей.
 */
export function protectGuestSession(ses: Session): () => void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  const download = (event: { preventDefault(): void }, item: { cancel(): void }): void => {
    event.preventDefault();
    item.cancel();
  };
  const fileAccess = (_event: unknown, _details: unknown, callback: (action: 'allow' | 'deny' | 'tryAgain') => void): void => callback('deny');
  ses.on('will-download', download);
  ses.on('file-system-access-restricted', fileAccess);
  return () => {
    ses.removeListener('will-download', download);
    ses.removeListener('file-system-access-restricted', fileAccess);
  };
}

/** Только страницы временного профиля: обычная клавиатура браузера остаётся прежней. */
export function guardGuestPage(contents: WebContents): void {
  contents.setIgnoreMenuShortcuts(true);
  contents.on('before-input-event', (event, input) => {
    if (!guestInputAllowed(input)) event.preventDefault();
  });
  contents.on('login', (event, _details, _auth, callback) => {
    event.preventDefault();
    callback();
  });
  contents.on('select-client-certificate', (event, _url, _list, callback) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    (callback as (certificate?: Certificate) => void)();
  });
  contents.on('certificate-error', (event, _url, _error, _certificate, callback) => {
    event.preventDefault();
    callback(false);
  });
}

/** Строка консоли, которой документ гостевого профиля сообщает о созданном `RTCPeerConnection` (G51, S2). */
export const GUEST_PEER_MARK = `parley-peer-${randomUUID()}`;
const peers = new WeakSet<WebContents>();
/** Какой-то фрейм нынешнего документа страницы создавал `RTCPeerConnection`. */
export const hasGuestPeer = (contents: WebContents): boolean => peers.has(contents);

/** До скриптов сайта, в основном мире каждого документа; document.open не снимает запрет. */
const GUEST_CLIPBOARD_GUARD = `(() => {
  'use strict';
  const native = Document.prototype.execCommand;
  const apply = Reflect.apply;
  const stringify = String;
  const lower = Function.prototype.call.bind(String.prototype.toLowerCase);
  Object.defineProperty(Document.prototype, 'execCommand', {
    configurable: false, writable: false,
    value: function(command, ...args) {
      const name = stringify(command);
      switch (lower(name)) {
        case 'copy': case 'cut': case 'paste': return false;
        default: return apply(native, this, [name, ...args]);
      }
    }
  });
  const Peer = globalThis.RTCPeerConnection;
  if (Peer) {
    const construct = Reflect.construct;
    const report = console.debug.bind(console);
    let reported = false;
    const Marked = new Proxy(Peer, { construct(target, args, made) {
      if (!reported) { reported = true; report('${GUEST_PEER_MARK}'); }
      return construct(target, args, made);
    } });
    Peer.prototype.constructor = Marked;
    globalThis.RTCPeerConnection = Marked;
    globalThis.webkitRTCPeerConnection = Marked;
  }
})();`;

/** Цель самой страницы, к которой main привязывает вторую сессию (кадры участника, `guest-screencast.ts`). */
const ownTargets = new WeakMap<WebContents, string>();
export function allowPageSession(contents: WebContents, targetId: string): void {
  ownTargets.set(contents, targetId);
}

const protectedGuests = new WeakSet<WebContents>();
/** Гостевые документы под `protectGuestDocuments`: инспектор свою `Target.setAutoAttach` им не шлёт (`frame-docs.ts`). */
export const isGuestProtected = (contents: WebContents): boolean => protectedGuests.has(contents);

/** Приватные фиксированные команды: публичный CDP и обычный браузер не получают этот путь. */
export async function protectGuestDocuments(contents: WebContents, destroy: () => void, timeoutMs: number, isAlive: () => boolean): Promise<void> {
  protectedGuests.add(contents);
  const debuggerHandle = contents.debugger;
  type Child = { sessionId: string; frameId: string | undefined; parent: string | undefined; removed: boolean; cancel?: (error: Error) => void };
  const children = new Map<string, Child>();
  const timers = new Map<NodeJS.Timeout, (error: Error) => void>();
  const command = async (method: string, params: Record<string, unknown>, child?: Child): Promise<void> => {
    if (!isAlive() || contents.isDestroyed()) throw new Error('The guest page is closed.');
    if (child?.removed) throw new Error('The guest frame was removed.');
    let timer: NodeJS.Timeout | undefined;
    const removed = child && new Promise<never>((_resolve, reject) => { child.cancel = reject; });
    try {
      await Promise.race([
        ...(removed ? [removed] : []),
        debuggerHandle.sendCommand(method, params, child?.sessionId),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { destroy(); reject(new Error(`Guest protection timed out: ${method}`)); }, timeoutMs);
          timers.set(timer, reject);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (timer !== undefined) timers.delete(timer);
      if (child) delete child.cancel;
    }
  };
  const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] };
  const protect = async (child?: Child): Promise<void> => {
    await command('Page.addScriptToEvaluateOnNewDocument', { source: GUEST_CLIPBOARD_GUARD, runImmediately: true }, child);
    await command('Target.setAutoAttach', autoAttach, child);
    if (child !== undefined) {
      await command('Page.enable', {}, child);
      await command('Page.setInterceptFileChooserDialog', { enabled: true }, child);
      await command('Runtime.runIfWaitingForDebugger', {}, child);
    }
  };
  const remove = (child: Child): void => {
    children.delete(child.sessionId);
    child.removed = true;
    child.cancel?.(new Error('The guest frame was removed.'));
    // Удаление DOM-предка завершает всё поддерево, включая ожидающие барьеры.
    for (const nested of children.values()) if (nested.parent === child.sessionId) remove(nested);
  };
  const message = (_event: unknown, method: string, params: { sessionId?: string; targetInfo?: { type?: string; targetId?: string }; frameId?: string; reason?: string }, parent?: string): void => {
    if (method === 'Target.detachedFromTarget' && params.sessionId && children.has(params.sessionId)) {
      // Потерянный Page agent снимает перехват файлов; ввод до восстановления не допускается.
      destroy();
      return;
    }
    parent = parent || undefined;
    if (parent && !children.has(parent)) return;
    // Вторая сессия самой страницы (`allowPageSession`) — не защищаемый фрейм: её отсоединение страницу не закрывает.
    const own = ownTargets.get(contents);
    if (method === 'Target.attachedToTarget' && !parent && own !== undefined && params.targetInfo?.targetId === own) return;
    if (method === 'Target.attachedToTarget' && params.sessionId) {
      const child: Child = { sessionId: params.sessionId, parent, frameId: params.targetInfo?.type === 'iframe' ? params.targetInfo.targetId : undefined, removed: false };
      children.set(child.sessionId, child);
      void protect(child).catch(() => { if (!child.removed) destroy(); });
    } else if (method === 'Page.frameDetached' && params.reason === 'remove' && params.frameId) {
      for (const child of children.values()) {
        if (child.frameId === params.frameId && child.parent === parent) remove(child);
      }
    }
  };
  contents.on('console-message', (event) => {
    if (event.message === GUEST_PEER_MARK) peers.add(contents);
  });
  contents.on('did-navigate', () => peers.delete(contents));
  debuggerHandle.on('message', message);
  contents.once('destroyed', () => {
    debuggerHandle.removeListener('message', message);
    for (const [timer, reject] of timers) {
      clearTimeout(timer);
      reject(new Error('The guest page is closed.'));
    }
    timers.clear();
    children.clear();
  });
  await protect();
}

/**
 * Просмотрщик PDF Chromium: при открытии PDF гость грузит его подкадром. Отказ ему (и stop() в
 * did-start-navigation) роняет браузерный процесс Electron 44 по CHECK (SIGTRAP), а с ним — Parley.
 */
const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai';

/**
 * Главный фрейм: только http, https и about:blank. Подфрейм: ещё about:srcdoc, data: и blob: —
 * у них непрозрачное или своё происхождение, к диску доступа нет — и просмотрщик PDF
 * (PDF_VIEWER_ORIGIN, ровно он). file:, javascript:, chrome:, прочие chrome-extension: — deny везде.
 */
export function navigationVerdict(url: string, frame: 'main' | 'sub'): NavVerdict {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'deny';
  }
  switch (parsed.protocol) {
    case 'http:':
    case 'https:':
      return 'allow';
    case 'about:':
      if (parsed.pathname === 'blank') return 'allow';
      return parsed.pathname === 'srcdoc' && frame === 'sub' ? 'allow' : 'deny';
    case 'data:':
    case 'blob:':
      return frame === 'sub' ? 'allow' : 'deny';
    case 'chrome-extension:':
      // Не parsed.origin: у нестандартной схемы он непрозрачный. «/» после origin отсекает userinfo и суффикс id.
      return frame === 'sub' && parsed.href.startsWith(`${PDF_VIEWER_ORIGIN}/`) ? 'allow' : 'deny';
    default:
      return 'deny';
  }
}

const BLANK_PAGE = 'about:blank';

function isHttpUrl(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Правка webPreferences на will-attach-webview; false — подключение запрещено. Тип — интерфейс Electron:
 * без индексной сигнатуры он в Record<string, unknown> не присваивается, а preloadURL в нём нет.
 */
export function sanitizeWebviewAttach(
  webPreferences: WebPreferences & { preloadURL?: string },
  params: { partition?: string; src?: string },
): boolean {
  delete webPreferences.preload;
  delete webPreferences.preloadURL;
  // Атрибут `webpreferences` мог включить и то, чего в списке ниже нет, — снимаем явно.
  delete webPreferences.enableBlinkFeatures;
  delete webPreferences.experimentalFeatures;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  // Иначе alert, confirm и prompt любой страницы шли бы нативным диалогом от имени приложения.
  webPreferences.disableDialogs = true;
  // Пустого src не бывает: <webview> монтируется с about:blank (вариант D: страницу вкладки окно открывает после
  // включения журнала) или с адресом http(s) (9.2a). Точное совпадение: about:blank#x и прочее — отказ.
  return params.partition === BROWSER_PARTITION && (params.src === BLANK_PAGE || isHttpUrl(params.src));
}

/** will-attach-webview главного окна: createMainWindow зовёт до loadFile. */
export function guardWebviewAttach(contents: Pick<WebContents, 'on'>): void {
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    if (!sanitizeWebviewAttach(webPreferences, params)) event.preventDefault();
  });
}

/**
 * Часть клетки, общая для гостя `<webview>` и страницы сервиса (`page-host.ts`): окна, навигация, масштаб, уход со
 * страницы, пустая запись истории и значок сайта. Ставится до первой загрузки. Куда идут просьба об окне и значок,
 * решает вызывающий.
 */
export function guardPage(
  contents: WebContents,
  deps: {
    /** Страница просит окно с адресом http(s). Само окно не открывается ни при каком ответе. */
    popup(url: string): void;
    fetchFavicon(iconUrl: string, pageUrl: string): Promise<string | null>;
    /** Значок текущей страницы в data:. */
    favicon(dataUrl: string): void;
    /** Дополнительная политика main для временного профиля, обычную клетку не заменяет. */
    navigationAllowed?(url: string, frame: 'main' | 'sub'): boolean;
  },
): void {
  const allowed = (url: string, frame: 'main' | 'sub'): boolean =>
    navigationVerdict(url, frame) === 'allow' && (deps.navigationAllowed?.(url, frame) ?? true);
  contents.setWindowOpenHandler(({ url }) => {
    // about:blank вкладки не открывает: вкладка без адреса http(s) — заглушка, а не страница.
    if (isHttpUrl(url) && allowed(url, 'main')) deps.popup(url);
    return { action: 'deny' };
  });

  const checkNavigation = (details: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
    if (!allowed(details.url, details.isMainFrame ? 'main' : 'sub')) details.preventDefault();
  };
  contents.on('will-navigate', checkNavigation);
  contents.on('will-redirect', checkNavigation);
  contents.on('will-frame-navigate', checkNavigation);
  // `did-start-navigation` приходит раньше `will-navigate` и `will-frame-navigate`, а `stop()` прямо внутри него роняет
  // браузерный процесс Electron 44 (SIGTRAP). Здесь останавливается только программная навигация главного кадра (`src`,
  // `loadURL` — у неё нет инициатора, и `will-*` на неё не приходят), и уже после обработчика. Переходы самой страницы
  // отменяют `will-*`: `stop()` на отказ любому кадру оборвал бы и остальную загрузку страницы.
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.initiator != null || allowed(details.url, 'main')) return;
    setImmediate(() => {
      if (!contents.isDestroyed()) contents.stop();
    });
  });

  // Иначе масштаб общий на origin и живёт дольше вкладки, вопреки спеке 12.4.
  contents.setZoomMode('isolated');
  // Иначе beforeunload страницы молча держит её при закрытии вкладки и переходе.
  contents.on('will-prevent-unload', (event) => event.preventDefault());

  // Вариант D (спайк 0.1): гость стартует с about:blank, и первая страница ложится в историю второй записью — «назад»
  // вело бы в пустую страницу. Первая загрузка главного фрейма, состоявшаяся или нет, убирает пустую запись
  // (проверено на Electron 44.4.5: `canGoBack` после этого false). Записи страницы ещё нет — ждём следующего события.
  let blankPruned = false;
  const pruneBlankEntry = (): void => {
    if (blankPruned) return;
    const history = contents.navigationHistory;
    if (history.length() < 2) return;
    blankPruned = true;
    if (history.getEntryAtIndex(0).url === BLANK_PAGE) history.removeEntryAtIndex(0);
  };
  contents.on('did-navigate', (_event, url) => {
    if (url !== BLANK_PAGE) pruneBlankEntry();
  });
  contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) pruneBlankEntry();
  });

  // Favicon качает main (9.2a): CSP окна внешних картинок не пускает. Гость мог умереть, пока значок качался.
  // id гостя у новой страницы тот же: ответ, пришедший после навигации или после более
  // позднего запроса, достался бы не своей странице (перенос 9.2a). Номер запроса его отсекает.
  let faviconSeq = 0;
  contents.on('did-navigate', () => {
    faviconSeq += 1;
  });
  contents.on('page-favicon-updated', (_event, favicons) => {
    const [first] = favicons;
    if (first === undefined) return;
    faviconSeq += 1;
    const seq = faviconSeq;
    void deps.fetchFavicon(first, contents.getURL()).then((dataUrl) => {
      if (dataUrl === null || seq !== faviconSeq || contents.isDestroyed()) return;
      deps.favicon(dataUrl);
    });
  });
}

/** Обработчики гостя `<webview>`: журнал и вход, общая клетка (`guardPage`), фокус и сочетания клавиш окна. */
function guardGuest(
  contents: WebContents,
  deps: Pick<BrowserGuardDeps, 'openTab' | 'forwardShortcuts' | 'fetchFavicon' | 'inspect' | 'agentFocus' | 'basicAuth' | 'clientCert'>,
): void {
  // Журнал консоли и сети — первым: до первой загрузки гостя, иначе её запросы и ранние сообщения прошли бы мимо
  // (спайк 0.1). Сбой журнала клетку не отменяет: исключение отсюда оставило бы гостя с allowpopups без обработчиков
  // ниже — окна и навигация на file: прошли бы.
  try {
    deps.inspect(contents);
  } catch (error) {
    console.warn('[parley] inspector attach failed', error);
  }

  // Basic-auth гостя: без обработчика `login` Electron отменяет вызов, и вкладка остаётся на 401. Сбой не снимает клетку.
  try {
    deps.basicAuth?.attach(contents);
  } catch (error) {
    console.warn('[parley] basic auth attach failed', error);
  }

  // Клиентский сертификат гостя: уход со страницы и закрытие вкладки забывают её запросы выбора. Сбой не снимает клетку.
  try {
    deps.clientCert?.attach(contents);
  } catch (error) {
    console.warn('[parley] client certificate attach failed', error);
  }

  guardPage(contents, {
    popup: (url) => deps.openTab({ url, openerWebContentsId: contents.id }),
    fetchFavicon: deps.fetchFavicon,
    // Значок — окну-хозяину гостя, рендерер находит вкладку по webContentsId.
    favicon: (dataUrl) => contents.hostWebContents?.send('browser:favicon', { webContentsId: contents.id, dataUrl }),
  });

  // Клик в страницу DOM окна не видит: вкладку страницы активной делает окно по этому событию,
  // оно же держит «окно в фокусе» (спека 7.2, 12.2). Ответ — окну-хозяину гостя.
  contents.on('focus', () => {
    // Фокус, одолженный агентом (или от его клика), активную вкладку и «окно в фокусе» не меняет (рецензия M1).
    if (deps.agentFocus?.(contents.id) === true) return;
    contents.hostWebContents?.send('browser:focus', { webContentsId: contents.id });
  });
  // Слушатель клавиш снимается вместе с гостем, а не ждёт сборки мусора.
  contents.once('destroyed', deps.forwardShortcuts(contents));
}

interface BrowserGuardDeps {
  app: Pick<App, 'on'>; // web-contents-created, select-client-certificate
  /** Спрашивается в момент will-attach-webview, а не в web-contents-created (ниже). */
  isMainWindow(contents: WebContents): boolean;
  session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'on'>; // раздел BROWSER_PARTITION
  openTab(e: BrowserOpenTab): void; // → окну-хозяину открывателя, событие browser:open-tab
  forwardShortcuts(contents: WebContents): () => void; // адаптер к forwardGuestShortcuts (6.1a), вернёт отписку
  /**
   * will-download раздела, синхронно: путь загрузки задаётся только внутри события. promptDownload или подмена E2E.
   * `source` — гость, начавший загрузку: по нему index.ts снимает его выбор Design Mode (fix-9b) — страж
   * о Design Mode не знает, связь идёт через эту зависимость, без импорта.
   */
  download(item: DownloadItem, source: WebContents): void;
  /** Favicon гостя в data: (9.2a); index.ts — favicon.ts с fetch сессии раздела. null — значка нет. */
  fetchFavicon(iconUrl: string, pageUrl: string): Promise<string | null>;
  /** Журнал консоли и сети гостя (спека 2026-10-07-browser-devtools-agent-design.md, 3.3): index.ts — `inspector.attach`. */
  inspect(contents: WebContents): void;
  /** Пока `true` (у гостя открыто окно операции агента), `focus` гостя окну не шлётся: `browser:focus` менял бы активную вкладку. */
  agentFocus?(webContentsId: number): boolean;
  /** HTTP basic-auth гостей (`main/browser/basic-auth.ts`): подписка на `login` каждого гостя. */
  basicAuth?: Pick<BasicAuth, 'attach'>;
  /** Клиентский сертификат гостей (`main/browser/client-cert.ts`): решение по `select-client-certificate` и подписка на гостя. */
  clientCert?: Pick<ClientCert, 'select' | 'attach'>;
}

/**
 * Загрузка страницы — только туда, куда укажет человек стандартным диалогом сохранения (спека 12.2).
 * Путь не ставится: без setSavePath Electron 44 сам показывает диалог, а отмена в нём отменяет
 * загрузку. Задаётся лишь папка по умолчанию — базовое имя, чтобы имя из сети не увело из неё.
 */
export function promptDownload(item: Pick<DownloadItem, 'getFilename' | 'setSaveDialogOptions'>, downloadsDir: string): void {
  item.setSaveDialogOptions({ defaultPath: path.join(downloadsDir, path.basename(item.getFilename())) });
}

/**
 * Сессии, на которые страж уже поставлен. Обработчики app копятся (`on`, не сеттер): второй вызов
 * навесил бы второй набор, и одно нажатие в госте приходило бы окну дважды (ревью 9.1).
 */
const guardedSessions = new WeakSet<object>();

/** Один раз на сессию раздела; повторный вызов с той же сессией ничего не делает. */
export function installBrowserGuard(deps: BrowserGuardDeps): void {
  if (guardedSessions.has(deps.session)) return;
  guardedSessions.add(deps.session);
  deps.app.on('web-contents-created', (_event, contents) => {
    // «Главное окно или нет» — в момент события: web-contents-created окна приходит внутри
    // new BrowserWindow(...), до присвоения mainWindow. Проверка здесь отнесла бы окно к «другим»,
    // и ни один <webview> не прикрепился бы. Главное окно стережёт guardWebviewAttach.
    contents.on('will-attach-webview', (event) => {
      if (!deps.isMainWindow(contents)) event.preventDefault();
    });
    if (contents.getType() === 'webview') guardGuest(contents, deps);
  });

  // Камера, микрофон, геолокация, уведомления, буфер обмена и прочее — отказ.
  deps.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  deps.session.setPermissionCheckHandler(() => false);
  deps.session.on('will-download', (_event, item, source) => deps.download(item, source));

  // Событие app, а не разрешение: обработчики сессии его не видят. Без preventDefault Electron отдал бы сайту с mTLS первый
  // сертификат из хранилища — личность человека без вопроса. Сертификат отдаётся только по выбору человека в слое над
  // вкладкой (клиентский модуль решает: не гость — отказ, запомненный выбор — без вопроса); без модуля — отказ, как раньше
  // (спека 2026-11-18-browser-client-certificate-design.md).
  deps.app.on('select-client-certificate', (event, contents, url, list, callback) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (deps.clientCert === undefined) callback();
    else deps.clientCert.select(contents, url, list, callback);
  });
}
