// packages/desktop/src/main/browser/inspector.ts
/**
 * Инспектор вкладок браузера (спека 2026-10-07-browser-devtools-agent-design.md, 3.3; индекс плана, «Общие имена»).
 *
 * `webContents.debugger` подключается к каждому гостю-браузеру на `web-contents-created` (`guard.ts`), пока гость
 * пуст (спайк 0.1, вариант D: `<webview>` стартует с `about:blank`, окно открывает адрес вкладки после `ready`):
 * `Runtime`, `Log`, `Page` и `Network` с буферами раздела 8. События переводит `cdp-entries.ts`; журнал — кольца на
 * вкладку (1000 сообщений, 500 запросов), одинаковые сообщения подряд — одна запись с `count`. Эпоха — номер документа
 * главного фрейма: растёт на `Page.frameNavigated` без `parentId`, и запросы с `loaderId` нового документа (сам
 * документ уходит до коммита) переходят в неё.
 *
 * Окну журнал идёт пачками (`onBatch`) не чаще раза в 150 мс и не больше 200 записей: что не влезло, идёт в
 * следующих пачках по порядку изменений (вытесненное из кольца до отправки отбрасывается), так что окно сходится с
 * журналом, а `snapshot` нужен ему лишь на старте. Команды CDP — только из `CDP_ALLOWED`, у каждой тайм-аут: без
 * страницы `enable` висит (проба 1.4). `ready` отвечает, когда все четыре `enable` отработали — ответом, отказом или
 * тайм-аутом. Не подключился, отцепился или `enable` отказал (тогда инспектор сам отцепляет отладчик) —
 * `capture: 'unavailable'` и новая попытка на следующей навигации главного фрейма; `on`/`late` вернутся только после
 * ответа всех `enable`.
 *
 * Дочерние фреймы и их сеансы CDP ведёт `frame-docs.ts` (спека 2026-12-23-browser-annotate-frames-design.md, 3.2).
 *
 * События CDP — данные страницы: обработчик отладчика не бросает наружу (исключение в main — окно ошибки Electron),
 * сбой разбора одного события пишется в журнал main и не мешает следующим.
 */
import type { WebContents } from 'electron';
import {
  DEVTOOLS_LIMITS,
  type CaptureState,
  type ConsoleEntry,
  type DevtoolsBatch,
  type DevtoolsSnapshot,
  type NetworkEntry,
  type ResponseBody,
} from '../../shared/browser-devtools.js';
import {
  clip,
  consoleFromApi,
  consoleFromException,
  consoleFromLog,
  failureOf,
  headerPairs,
  networkKind,
  postDataOf,
  remoteAddress,
  type ConsoleApiParams,
  type ConsoleDraft,
  type ExceptionParams,
  type LogParams,
} from './cdp-entries.js';
import { createFrameDocs, type FrameDoc, type FrameDocs } from './frame-docs.js';
import { AGENT_LIMITS } from '@parley/protocol';
import { PAGE_FNS } from './page-fns.js';
import { allowPageSession, GUEST_PEER_MARK, isGuestProtected } from './guard.js';

export type CdpMethod = string;

/**
 * Закрытый список команд CDP (спека 3.3). Этап A — включение доменов, тело ответа и эмуляция размера. Этап B добавил
 * DOM, Accessibility, снимки и `Runtime.callFunctionOn` с `REACT_INFO_FN` (вызов этого метода ограничивает
 * `cdpCallAllowed`), этап C — тело запроса. `Runtime.evaluate` здесь не бывает никогда.
 */
export const CDP_ALLOWED: ReadonlySet<CdpMethod> = new Set<CdpMethod>([
  'Runtime.enable',
  'Runtime.disable',
  'Log.enable',
  'Log.disable',
  'Page.enable',
  'Page.disable',
  'Network.enable',
  'Network.disable',
  'Network.getResponseBody',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setTouchEmulationEnabled',
  'Emulation.setUserAgentOverride',
  // Этап B: выбор элемента (спека 3.8) и снимки элемента и аннотаций (4.6, 4.7).
  'DOM.enable',
  'DOM.disable',
  'DOM.getNodeForLocation',
  'DOM.describeNode',
  'DOM.resolveNode',
  'Accessibility.enable',
  'Accessibility.disable',
  'Accessibility.getPartialAXTree',
  'Runtime.callFunctionOn',
  'Runtime.releaseObject',
  'Page.captureScreenshot',
  'Page.getLayoutMetrics',
  // Этап D: управление страницей агентом (ввод, дерево доступности, файлы, хранилище). `Runtime.evaluate` сюда не
  // входит — только `sendAgentScript` (решение владельца 2026-10-20).
  'Accessibility.getFullAXTree',
  'DOM.getBoxModel',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.focus',
  'DOM.setFileInputFiles',
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.setInterceptFileChooserDialog',
  'Emulation.setFocusEmulationEnabled',
  'Runtime.terminateExecution',
  // Этап 1 точности: изолированный мир для пробы изменений страницы (`agent-settle.ts`).
  'Page.getFrameTree',
  'DOM.getFrameOwner',
  'Page.createIsolatedWorld',
  'DOMStorage.enable',
  'DOMStorage.disable',
  'DOMStorage.getDOMStorageItems',
  'DOMStorage.setDOMStorageItem',
  'DOMStorage.removeDOMStorageItem',
  'DOMStorage.clear',
  // Зеркало страниц сервиса: поток кадров гостя (`page-mirror.ts`, проба 0.2).
  'Page.startScreencast',
  'Page.stopScreencast',
  'Page.screencastFrameAck',
]);

/**
 * Методы скриптов агента: только `Inspector.sendAgentScript`, его зовёт только `agent-evaluate.ts` (чужой код в мире
 * страницы — решение владельца 2026-10-20). `Runtime.evaluate` — единственный вход, которого нет в `CDP_ALLOWED`.
 */
export const CDP_AGENT_SCRIPT: ReadonlySet<CdpMethod> = new Set<CdpMethod>(['Runtime.evaluate', 'Runtime.callFunctionOn']);

/**
 * Можно ли так позвать CDP (спека браузера 3.3): метод — из закрытого списка, а `Runtime.callFunctionOn` — только с
 * функциями Parley (`PAGE_FNS`: `REACT_INFO_FN` 3.8, `SELECT_OPTION_FN`). JS агента сюда не попадает — для него
 * `sendAgentScript`.
 */
export function cdpCallAllowed(method: string, params?: Record<string, unknown>): boolean {
  if (!CDP_ALLOWED.has(method)) return false;
  if (method === 'Runtime.callFunctionOn') return typeof params?.functionDeclaration === 'string' && PAGE_FNS.has(params.functionDeclaration);
  return true;
}

/** Тайм-аут команды CDP (спайк 0.1): без страницы `enable` висит; дольше него `ready` страницу вкладки не держит. */
export const CDP_COMMAND_MS = 10_000;

/** Срок команды скрипта агента: главный таймер `evalMs` в `agent-evaluate.ts` срабатывает раньше (решения плана D). */
export const AGENT_SCRIPT_COMMAND_MS = AGENT_LIMITS.evalMs + 5_000;

const SESSION_METHODS = ['Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck'] as const;

/** Отдельная сессия той же страницы: только свой screencast (кадры участника, G53b), рядом с сессией инспектора. */
export interface CdpSession {
  send(method: (typeof SESSION_METHODS)[number], params?: Record<string, unknown>): Promise<unknown>;
  /** Один слушатель кадров сессии; следующий заменяет прежнего. */
  onFrame(listener: (params: unknown) => void): void;
  /** Отцепить сессию: её screencast кончается. Не бросает. */
  close(): void;
}

export interface Inspector {
  attach(contents: WebContents): void;
  openSession(id: number): Promise<CdpSession>;
  /** Явное действие человека: включает диагностику только этой страницы отложенного инспектора. */
  startCapture(id: number): Promise<void>;
  /** Отзыв согласия: сразу очищает журнал и отменяет незавершённое включение, сохраняя Page. */
  stopCapture(id: number): Promise<void>;
  /**
   * Подключение закончено: все `enable` ответили, отказали или вышли по `CDP_COMMAND_MS` (спайк 0.1, вариант D).
   * Окно открывает адрес вкладки после этого. Журнала нет или гость уничтожен — готово сразу; не бросает.
   */
  ready(id: number): Promise<void>;
  snapshot(id: number): DevtoolsSnapshot | null;
  clear(id: number): void;
  responseBody(id: number, requestId: string, limit: number): Promise<ResponseBody | null>;
  /** `session` — сеанс фрейма из `frames`; без него и с `null` — сеанс страницы. Чужой или пропавший сеанс — отказ. */
  send<T = unknown>(id: number, method: CdpMethod, params?: Record<string, unknown>, session?: string | null): Promise<T>;
  /**
   * `Runtime.callFunctionOn` с `awaitPromise: true` и функцией из `PAGE_FNS`, без срока `CDP_COMMAND_MS`. Отклоняется, когда
   * пропал сеанс или его предок, сменился документ главного кадра или отцепился отладчик.
   */
  sendAwait<T = unknown>(id: number, params: Record<string, unknown>, session?: string | null): Promise<T>;
  /** Дочерние фреймы гостя сейчас, в порядке дерева; не больше `AGENT_LIMITS.frames` и `frameDepth`. Не бросает. */
  frames(id: number): Promise<FrameDoc[]>;
  /** Состав или документы фреймов гостя изменились. */
  onFrames(id: number, listener: () => void): () => void;
  /** Скрипт агента: `Runtime.evaluate` и `Runtime.callFunctionOn` с любой функцией. Зовёт только `agent-evaluate.ts`. */
  sendAgentScript<T = unknown>(id: number, method: 'Runtime.evaluate' | 'Runtime.callFunctionOn', params?: Record<string, unknown>): Promise<T>;
  onBatch(listener: (batch: DevtoolsBatch) => void): () => void;
  /** Гость уничтожен, журнал снят: тем, у кого есть состояние по id гостя (размер вкладки), пора его забыть. */
  onDestroyed(listener: (id: number) => void): () => void;
  onEvent(id: number, method: string, listener: (params: unknown) => void): () => void;
}

interface NetRecord {
  entry: NetworkEntry;
  /** Документ запроса: по нему запрос переходит в эпоху нового документа. */
  loaderId: string;
  /** Монотонное время CDP начала, секунды: для длительности. */
  started: number;
}

interface Journal {
  id: number;
  attached: boolean;
  captureEnabled: boolean;
  starting: Promise<void> | null;
  stopping: Promise<void>;
  captureVersion: number;
  /** Номер попытки подключения: запоздалый отказ прежней попытки новую не трогает. */
  attempt: number;
  /** Все `enable` последнего подключения отработали; до подключения и после его отказа — уже готово. */
  ready: Promise<void>;
  epoch: number;
  capture: CaptureState;
  nextId: number;
  console: ConsoleEntry[];
  network: Map<string, NetRecord>;
  /** Изменённое с прошлой пачки: `c<id>` или `n<requestId>` → номер изменения. */
  pending: Map<string, number>;
  seq: number;
  reset: boolean;
  dirty: boolean;
  cancelFlush: (() => void) | null;
  frames: FrameDocs;
}

const ENABLE: ReadonlyArray<readonly [CdpMethod, Record<string, unknown>?]> = [
  ['Runtime.enable'],
  ['Log.enable'],
  ['Page.enable'],
  [
    'Network.enable',
    {
      maxResourceBufferSize: DEVTOOLS_LIMITS.resourceBuffer,
      maxTotalBufferSize: DEVTOOLS_LIMITS.totalBuffer,
      // Самое длинное тело запроса, которое Chromium кладёт в requestWillBeSent; сверх предела postData режет и cdp-entries.
      maxPostDataSize: DEVTOOLS_LIMITS.postData,
    },
  ],
];

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function isHttp(url: string | undefined): boolean {
  return url !== undefined && /^https?:/i.test(url);
}

/** Данные страницы и слушатели чужого кода не должны ронять main: сбой — в журнал, дальше всё идёт как шло. */
function guarded(label: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    console.warn(`[parley] devtools ${label} failed`, error);
  }
}

function sameMessage(entry: ConsoleEntry, draft: ConsoleDraft): boolean {
  return (
    entry.level === draft.level &&
    entry.origin === draft.origin &&
    entry.text === draft.text &&
    entry.location?.url === draft.location?.url &&
    entry.location?.line === draft.location?.line &&
    entry.location?.column === draft.location?.column
  );
}

function durationOf(record: NetRecord, timestamp: unknown): number | null {
  const end = num(timestamp);
  return end === undefined || record.started <= 0 ? null : Math.max(0, Math.round((end - record.started) * 1000));
}

function respond(record: NetRecord, data: Record<string, unknown>): void {
  const response = fields(data.response);
  const entry = record.entry;
  entry.status = num(response.status) ?? null;
  entry.statusText = clip(str(response.statusText) ?? '', DEVTOOLS_LIMITS.headerValue);
  const mimeType = str(response.mimeType);
  entry.mimeType = mimeType === undefined ? null : clip(mimeType, DEVTOOLS_LIMITS.headerValue);
  entry.responseHeaders = headerPairs(response.headers);
  entry.remoteAddress = remoteAddress(response);
  entry.fromCache = entry.fromCache || response.fromDiskCache === true || response.fromPrefetchCache === true;
  const type = str(data.type);
  if (type !== undefined) entry.kind = networkKind(type);
}

export function createInspector(deps: {
  fromId(id: number): WebContents | null;
  /** false — только Page для зеркала и запрета файлов; Console/Network включаются через startCapture. */
  capture?: boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}): Inspector {
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number): (() => void) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });
  const journals = new Map<number, Journal>();
  const batchListeners = new Set<(batch: DevtoolsBatch) => void>();
  const destroyedListeners = new Set<(id: number) => void>();
  const eventListeners = new Map<number, Map<string, Set<(params: unknown) => void>>>();
  /** Кадры отдельных сессий по их `sessionId`. */
  const sessionFrames = new Map<string, (params: unknown) => void>();

  /** Проверка и срок — параметрами: у `send` это `cdpCallAllowed` и `CDP_COMMAND_MS`, у `sendAgentScript` — свои. */
  function command<T>(
    contents: WebContents,
    method: CdpMethod,
    params?: Record<string, unknown>,
    options: { allowed: boolean; timeoutMs: number; sessionId?: string } = { allowed: cdpCallAllowed(method, params), timeoutMs: CDP_COMMAND_MS },
  ): Promise<T> {
    if (!options.allowed) return Promise.reject(new Error(`CDP method not allowed: ${method}`));
    const timeoutMs = options.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const cancel = setTimer(() => reject(new Error(`CDP command timed out: ${method}`)), timeoutMs);
      const sent = options.sessionId === undefined ? contents.debugger.sendCommand(method, params) : contents.debugger.sendCommand(method, params, options.sessionId);
      sent.then(
        (result: unknown) => {
          cancel();
          resolve(result as T);
        },
        (error: unknown) => {
          cancel();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /** Запись, чьё изменение ждёт пачки, ещё в кольце? Консоль — подряд идущие id, сеть — по requestId. */
  function inRing(journal: Journal, key: string): boolean {
    if (key.startsWith('c')) {
      const first = journal.console[0];
      return first !== undefined && Number(key.slice(1)) >= first.id;
    }
    return journal.network.has(key.slice(1));
  }

  function flush(journal: Journal): void {
    journal.cancelFlush = null;
    if (!journal.dirty) return;
    journal.dirty = false;
    // Вытесненное из кольца отправлять уже нечего.
    for (const key of journal.pending.keys()) if (!inRing(journal, key)) journal.pending.delete(key);
    // Не больше 200 записей за пачку, самые давние изменения первыми: остаток остаётся в `pending` и уходит в
    // следующих пачках по порядку (Фокус ревью 1) — окно не отстаёт от журнала, упавший запрос посреди всплеска
    // не теряется.
    const keys = new Set(
      [...journal.pending.entries()]
        .sort((a, b) => a[1] - b[1])
        .slice(0, DEVTOOLS_LIMITS.batchMax)
        .map(([key]) => key),
    );
    for (const key of keys) journal.pending.delete(key);
    const batch: DevtoolsBatch = {
      webContentsId: journal.id,
      epoch: journal.epoch,
      capture: journal.capture,
      reset: journal.reset,
      // Порядок колец: окно дописывает новые записи в конец.
      console: journal.console.filter((entry) => keys.has(`c${entry.id}`)).map((entry) => ({ ...entry })),
      network: [...journal.network.values()].filter((record) => keys.has(`n${record.entry.id}`)).map((record) => ({ ...record.entry })),
    };
    journal.reset = false;
    if (journal.pending.size > 0) schedule(journal);
    for (const listener of batchListeners) guarded('batch listener', () => listener(batch));
  }

  function schedule(journal: Journal): void {
    if (!journal.captureEnabled) return;
    journal.dirty = true;
    if (journal.cancelFlush !== null) return;
    journal.cancelFlush = setTimer(() => flush(journal), DEVTOOLS_LIMITS.batchMs);
  }

  function touch(journal: Journal, key: string): void {
    // Номер ставится по самому раннему неотправленному изменению: ответ на запрос, пришедший раньше первой отправки,
    // не должен уводить запись в хвост очереди — иначе окно получит id не в порядке создания.
    if (!journal.pending.has(key)) {
      journal.seq += 1;
      journal.pending.set(key, journal.seq);
    }
    schedule(journal);
  }

  function setCapture(journal: Journal, capture: CaptureState): void {
    if (journal.capture === capture) return;
    journal.capture = capture;
    schedule(journal);
  }

  function addConsole(journal: Journal, draft: ConsoleDraft | null): void {
    if (draft === null) return;
    const last = journal.console.at(-1);
    if (last !== undefined && last.epoch === journal.epoch && sameMessage(last, draft)) {
      last.count += 1;
      touch(journal, `c${last.id}`);
      return;
    }
    const entry: ConsoleEntry = { id: journal.nextId, epoch: journal.epoch, ts: now(), ...draft, count: 1 };
    journal.nextId += 1;
    journal.console.push(entry);
    if (journal.console.length > DEVTOOLS_LIMITS.consoleEntries) {
      journal.console.splice(0, journal.console.length - DEVTOOLS_LIMITS.consoleEntries);
    }
    touch(journal, `c${entry.id}`);
  }

  function startRequest(journal: Journal, data: Record<string, unknown>): void {
    const id = str(data.requestId);
    if (id === undefined) return;
    const request = fields(data.request);
    const previous = journal.network.get(id);
    const entry: NetworkEntry = {
      id,
      epoch: previous?.entry.epoch ?? journal.epoch,
      ts: previous?.entry.ts ?? now(),
      method: clip(str(request.method) ?? 'GET', DEVTOOLS_LIMITS.headerValue),
      url: clip(str(request.url) ?? '', DEVTOOLS_LIMITS.url),
      kind: networkKind(data.type),
      status: null,
      statusText: '',
      failure: null,
      mimeType: null,
      encodedBytes: null,
      durationMs: null,
      fromCache: false,
      remoteAddress: null,
      requestHeaders: headerPairs(request.headers),
      responseHeaders: [],
      hasPostData: request.hasPostData === true || typeof request.postData === 'string',
      postData: postDataOf(request),
    };
    if (previous !== undefined) {
      // Редирект — тот же requestId: запись продолжается с новым адресом, ответ прежнего шага стирается.
      previous.entry = entry;
    } else {
      journal.network.set(id, { entry, loaderId: str(data.loaderId) ?? '', started: num(data.timestamp) ?? 0 });
      if (journal.network.size > DEVTOOLS_LIMITS.networkEntries) {
        const oldest = journal.network.keys().next();
        if (oldest.done !== true) journal.network.delete(oldest.value);
      }
    }
    touch(journal, `n${id}`);
  }

  function updateRequest(journal: Journal, data: Record<string, unknown>, change: (record: NetRecord) => void): void {
    const id = str(data.requestId);
    const record = id === undefined ? undefined : journal.network.get(id);
    if (record === undefined) return;
    change(record);
    touch(journal, `n${record.entry.id}`);
  }

  function navigated(journal: Journal, data: Record<string, unknown>): void {
    const frame = fields(data.frame);
    // Подфрейм эпоху не меняет; переход внутри документа сюда не приходит (Page.navigatedWithinDocument).
    if (data.frame === undefined || frame.parentId !== undefined) return;
    journal.epoch += 1;
    const loaderId = str(frame.loaderId);
    let sawDocument = false;
    for (const record of journal.network.values()) {
      if (loaderId === undefined || record.loaderId !== loaderId) continue;
      // Запрос документа уходит до коммита: он и запросы его загрузки — уже новая эпоха (Фокус ревью 5).
      record.entry.epoch = journal.epoch;
      if (record.entry.kind === 'document') sawDocument = true;
      touch(journal, `n${record.entry.id}`);
    }
    // Документ из bfcache приходит без запроса, about:blank — без сети: это не пропуск захвата.
    // `unavailable` снимает только успешное подключение: навигация сама по себе не доказывает, что домены включены.
    if (data.type !== 'BackForwardCacheRestore' && isHttp(str(frame.url)) && journal.capture !== 'unavailable') {
      setCapture(journal, sawDocument ? 'on' : 'late');
    }
    schedule(journal);
  }

  function record(journal: Journal, method: string, data: Record<string, unknown>): void {
    switch (method) {
      case 'Runtime.consoleAPICalled':
        // Служебная строка защиты гостевого документа — не сообщение страницы.
        if ((data as ConsoleApiParams).args?.[0]?.value === GUEST_PEER_MARK) break;
        addConsole(journal, consoleFromApi(data as ConsoleApiParams));
        break;
      case 'Runtime.exceptionThrown':
        addConsole(journal, consoleFromException(data as ExceptionParams));
        break;
      case 'Log.entryAdded':
        addConsole(journal, consoleFromLog(data as LogParams));
        break;
      case 'Page.frameNavigated':
        navigated(journal, data);
        break;
      case 'Network.requestWillBeSent':
        startRequest(journal, data);
        break;
      case 'Network.webSocketCreated':
        // У WebSocket своя пара событий; в журнале он — запрос вида websocket.
        startRequest(journal, { ...data, type: 'WebSocket', request: { url: data.url, method: 'GET' } });
        break;
      case 'Network.responseReceived':
      case 'Network.webSocketHandshakeResponseReceived':
        updateRequest(journal, data, (record) => respond(record, data));
        break;
      case 'Network.requestServedFromCache':
        updateRequest(journal, data, (record) => {
          record.entry.fromCache = true;
        });
        break;
      case 'Network.loadingFinished':
        updateRequest(journal, data, (record) => {
          record.entry.encodedBytes = num(data.encodedDataLength) ?? record.entry.encodedBytes;
          record.entry.durationMs = durationOf(record, data.timestamp);
        });
        break;
      case 'Network.loadingFailed':
        updateRequest(journal, data, (record) => {
          record.entry.failure = failureOf(data);
          record.entry.durationMs = durationOf(record, data.timestamp);
        });
        break;
      default:
        break;
    }
  }

  function receive(journal: Journal, method: string, params: unknown): void {
    if (!journals.has(journal.id)) return;
    if (!journal.captureEnabled && !method.startsWith('Page.')) return;
    if (journal.captureEnabled) guarded(method, () => record(journal, method, fields(params)));
    // Слушатели этапов B и D получают событие, даже если журнал его не разобрал; сбой одного не трогает соседей.
    const listeners = eventListeners.get(journal.id)?.get(method);
    if (listeners !== undefined) for (const listener of listeners) guarded(`${method} listener`, () => listener(params));
  }

  /** Отказ или тайм-аут `enable`: отладчик отцепляем (иначе повторный attach упрётся в «уже подключён») и ждём навигации. */
  function enableFailed(journal: Journal, contents: WebContents, attempt: number, method: CdpMethod, error: unknown): void {
    // Остальные `enable` той же попытки отказывают следом; отказ прежней попытки новую не касается.
    if (journal.attempt !== attempt || !journal.attached) return;
    console.warn(`[parley] devtools ${method} failed`, error);
    journal.attached = false;
    journal.frames.reset();
    try {
      contents.debugger.detach();
    } catch {
      // Уже отцеплен или гость уничтожен.
    }
    setCapture(journal, 'unavailable');
  }

  function connect(journal: Journal, contents: WebContents): void {
    try {
      contents.debugger.attach('1.3');
    } catch (error) {
      console.warn('[parley] devtools attach failed', error);
      setCapture(journal, 'unavailable');
      return;
    }
    journal.attached = true;
    journal.attempt += 1;
    journal.frames.reset();
    const attempt = journal.attempt;
    const captureVersion = journal.captureVersion;
    // Первое подключение — к пустому гостю (адрес '' или about:blank): страница ещё не грузилась. Повторное — к
    // живой странице: её запросы до этого прошли мимо.
    const url = contents.getURL();
    const target: CaptureState = url === '' || url === 'about:blank' ? 'on' : 'late';
    // Первое подключение показывает захват сразу; повторное после отказа — `unavailable` до ответа всех `enable`.
    if (journal.capture !== 'unavailable') setCapture(journal, target);
    // Отказ и тайм-аут `enable` не бросают, а отцепляют отладчик и ставят `unavailable`: ready не держит страницу вкладки.
    journal.ready = Promise.all(
      ENABLE.filter(([method]) => journal.captureEnabled || method === 'Page.enable').map(([method, params]) =>
        command(contents, method, params).then(
          () => true,
          (error: unknown) => {
            if (method === 'Page.enable' || journal.captureVersion === captureVersion) enableFailed(journal, contents, attempt, method, error);
            return false;
          },
        ),
      ),
    ).then((answers) => {
      if (answers.every(Boolean) && journal.attempt === attempt && journal.attached && journal.capture === 'unavailable') {
        setCapture(journal, target);
      }
    });
  }

  function attach(contents: WebContents): void {
    if (journals.has(contents.id)) return;
    const journal: Journal = {
      id: contents.id,
      attached: false,
      captureEnabled: deps.capture !== false,
      starting: null,
      stopping: Promise.resolve(),
      captureVersion: 0,
      attempt: 0,
      ready: Promise.resolve(),
      epoch: 0,
      capture: 'on',
      nextId: 1,
      console: [],
      network: new Map(),
      pending: new Map(),
      seq: 0,
      reset: false,
      dirty: false,
      cancelFlush: null,
      frames: createFrameDocs({
        // Команды самого учёта фреймов: параметры фиксированы, `Target.setAutoAttach` в закрытый список не входит.
        send: (method, params, sessionId) =>
          command(contents, method, params, { allowed: true, timeoutMs: CDP_COMMAND_MS, ...(sessionId === null ? {} : { sessionId }) }),
        isProtected: () => isGuestProtected(contents),
      }),
    };
    journals.set(contents.id, journal);
    const debuggerHandle = contents.debugger;
    const message = (_event: unknown, method: string, params: unknown, sessionId?: string): void => {
      // Учёт фреймов — до фильтров журнала: от записи Console и Network он не зависит.
      if (method.startsWith('Page.frame') || method === 'Target.attachedToTarget' || method === 'Target.detachedFromTarget') {
        guarded(method, () => journal.frames.event(method, params, sessionId || null));
      }
      // События отдельных сессий в журнал и поток окна не идут: у них свой получатель.
      if (!sessionId) receive(journal, method, params);
      else if (method === 'Page.screencastFrame') guarded('session frame', () => sessionFrames.get(sessionId)?.(params));
    };
    const detached = (_event: unknown, reason: string): void => {
      journal.attached = false;
      journal.frames.reset();
      console.warn('[parley] devtools detached', reason);
      setCapture(journal, 'unavailable');
    };
    debuggerHandle.on('message', message);
    debuggerHandle.on('detach', detached);
    // Не подключился или отцепился — новая попытка на следующей навигации главного фрейма (спека 3.3).
    const navigation = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      if (details.isMainFrame && !details.isSameDocument && !journal.attached && !contents.isDestroyed()) connect(journal, contents);
    };
    contents.on('did-start-navigation', navigation);
    contents.once('destroyed', () => {
      journal.cancelFlush?.();
      debuggerHandle.removeListener('message', message);
      debuggerHandle.removeListener('detach', detached);
      contents.removeListener('did-start-navigation', navigation);
      journal.attempt += 1;
      journal.attached = false;
      journal.console = [];
      journal.network.clear();
      journal.pending.clear();
      journals.delete(journal.id);
      journal.frames.dispose();
      eventListeners.delete(journal.id);
      for (const listener of destroyedListeners) guarded('destroyed listener', () => listener(journal.id));
    });
    connect(journal, contents);
  }

  function live(id: number): WebContents | null {
    const contents = deps.fromId(id);
    return contents === null || contents.isDestroyed() ? null : contents;
  }

  return {
    attach,
    async startCapture(id) {
      const journal = journals.get(id);
      const contents = live(id);
      if (journal === undefined || contents === null) throw new Error(`no browser guest: ${id}`);
      if (journal.starting !== null) return journal.starting;
      const version = journal.captureVersion;
      const current = () => journals.get(id) === journal && journal.captureVersion === version && !contents.isDestroyed();
      const starting = (async () => {
        await journal.stopping;
        if (!current()) return;
        await journal.ready;
        if (!current()) return;
        if (!journal.attached) throw new Error(`capture unavailable: ${id}`);
        if (journal.captureEnabled) return;
        // Runtime/Log могут отдать накопленные до согласия сообщения при enable — сначала удаляем их у Chromium.
        for (const method of ['Runtime.discardConsoleEntries', 'Log.clear']) {
          await command(contents, method, undefined, { allowed: true, timeoutMs: CDP_COMMAND_MS });
          if (!current()) return;
        }
        journal.captureEnabled = true;
        journal.capture = 'late';
        const attempt = journal.attempt;
        journal.ready = Promise.all(ENABLE.filter(([method]) => method !== 'Page.enable').map(async ([method, params]) => {
          try {
            await command(contents, method, params);
          } catch (error) {
            if (current()) enableFailed(journal, contents, attempt, method, error);
          }
        })).then(() => {});
        await journal.ready;
        if (!current()) return;
        if (!journal.attached || !journals.has(id)) throw new Error(`capture unavailable: ${id}`);
      })();
      journal.starting = starting;
      try {
        await starting;
      } finally {
        if (journal.starting === starting) journal.starting = null;
      }
    },
    stopCapture(id) {
      const journal = journals.get(id);
      if (!journal) return Promise.resolve();
      journal.captureVersion += 1;
      journal.captureEnabled = false;
      journal.starting = null;
      journal.cancelFlush?.(); journal.cancelFlush = null;
      journal.console = []; journal.network.clear(); journal.pending.clear();
      journal.dirty = false; journal.reset = true;
      journal.stopping = journal.stopping.then(async () => {
        const contents = live(id);
        if (!contents || journals.get(id) !== journal || !journal.attached) return;
        await Promise.all(['Runtime.disable', 'Log.disable', 'Network.disable'].map(method => command(contents, method).catch(() => {})));
      });
      return journal.stopping;
    },
    async ready(id) {
      await journals.get(id)?.ready;
    },
    snapshot(id) {
      const journal = journals.get(id);
      if (journal === undefined || !journal.captureEnabled) return null;
      return {
        epoch: journal.epoch,
        capture: journal.capture,
        console: journal.console.map((entry) => ({ ...entry })),
        network: [...journal.network.values()].map((record) => ({ ...record.entry })),
      };
    },
    clear(id) {
      const journal = journals.get(id);
      if (journal === undefined) return;
      journal.console = [];
      journal.network.clear();
      journal.pending.clear();
      journal.reset = true;
      schedule(journal);
    },
    async responseBody(id, requestId, limit) {
      const contents = live(id);
      const journal = journals.get(id);
      if (contents === null || journal?.attached !== true) return null;
      const version = journal.captureVersion;
      const epoch = journal.epoch;
      try {
        const result = fields(await command(contents, 'Network.getResponseBody', { requestId }));
        if (journals.get(id) !== journal || !journal.attached || journal.captureVersion !== version || journal.epoch !== epoch || contents.isDestroyed()) return null;
        if (typeof result.body !== 'string') return null;
        const base64 = result.base64Encoded === true;
        // Предел — в байтах тела: у base64 четыре знака на три байта.
        const max = base64 ? Math.floor(limit / 3) * 4 : limit;
        if (result.body.length <= max) return { text: result.body, base64, truncated: false };
        return { text: base64 ? result.body.slice(0, max) : clip(result.body, max), base64, truncated: true };
      } catch {
        // Chromium уже вытеснил тело из буфера, запрос ещё идёт или страница ушла — тела нет.
        return null;
      }
    },
    async openSession(id) {
      const contents = live(id);
      if (contents === null) throw new Error(`no browser guest: ${id}`);
      if (journals.get(id)?.attached !== true) throw new Error(`capture unavailable: ${id}`);
      // `Target.*` нужны только здесь и в закрытый список не входят: привязка — лишь к самой этой странице.
      const own = { allowed: true, timeoutMs: CDP_COMMAND_MS };
      const { targetInfo } = await command<{ targetInfo: { targetId: string } }>(contents, 'Target.getTargetInfo', undefined, own);
      allowPageSession(contents, targetInfo.targetId);
      const { sessionId } = await command<{ sessionId: string }>(contents, 'Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true }, own);
      return {
        // Список проверяется и при выполнении: сессия не становится обходом `CDP_ALLOWED`.
        send: (method, params) => contents.isDestroyed() ? Promise.reject(new Error(`no browser guest: ${id}`))
          : command(contents, method, params, { allowed: SESSION_METHODS.includes(method), timeoutMs: CDP_COMMAND_MS, sessionId }),
        onFrame: (listener) => { sessionFrames.set(sessionId, listener); },
        close() {
          sessionFrames.delete(sessionId);
          if (!contents.isDestroyed()) void command(contents, 'Target.detachFromTarget', { sessionId }, own).catch(() => {});
        },
      };
    },
    send<T>(id: number, method: CdpMethod, params?: Record<string, unknown>, session?: string | null): Promise<T> {
      if (!cdpCallAllowed(method, params)) return Promise.reject(new Error(`CDP method not allowed: ${method}`));
      const contents = live(id);
      if (contents === null) return Promise.reject(new Error(`no browser guest: ${id}`));
      const journal = journals.get(id);
      if (journal?.attached !== true) return Promise.reject(new Error(`capture unavailable: ${id}`));
      if (session === undefined || session === null) return command<T>(contents, method, params);
      return journal.frames.inSession(session, () => command<T>(contents, method, params, { allowed: true, timeoutMs: CDP_COMMAND_MS, sessionId: session }));
    },
    sendAwait<T>(id: number, params: Record<string, unknown>, session?: string | null): Promise<T> {
      const method = 'Runtime.callFunctionOn';
      if (!cdpCallAllowed(method, params) || params.awaitPromise !== true) return Promise.reject(new Error(`CDP method not allowed: ${method}`));
      const contents = live(id);
      if (contents === null) return Promise.reject(new Error(`no browser guest: ${id}`));
      const journal = journals.get(id);
      if (journal?.attached !== true) return Promise.reject(new Error(`capture unavailable: ${id}`));
      const sessionId = session ?? null;
      return journal.frames.inSession(sessionId, async () => {
        const sent: unknown = await (sessionId === null ? contents.debugger.sendCommand(method, params) : contents.debugger.sendCommand(method, params, sessionId));
        return sent as T;
      });
    },
    async frames(id) {
      const journal = journals.get(id);
      return live(id) !== null && journal?.attached === true ? journal.frames.list() : [];
    },
    onFrames(id, listener) {
      return journals.get(id)?.frames.onChange(listener) ?? (() => {});
    },
    sendAgentScript<T>(id: number, method: 'Runtime.evaluate' | 'Runtime.callFunctionOn', params?: Record<string, unknown>): Promise<T> {
      if (!CDP_AGENT_SCRIPT.has(method)) return Promise.reject(new Error(`not an agent script method: ${method}`));
      const contents = live(id);
      if (contents === null) return Promise.reject(new Error(`no browser guest: ${id}`));
      if (journals.get(id)?.attached !== true) return Promise.reject(new Error(`capture unavailable: ${id}`));
      return command<T>(contents, method, params, { allowed: true, timeoutMs: AGENT_SCRIPT_COMMAND_MS });
    },
    onBatch(listener) {
      batchListeners.add(listener);
      return () => {
        batchListeners.delete(listener);
      };
    },
    onDestroyed(listener) {
      destroyedListeners.add(listener);
      return () => {
        destroyedListeners.delete(listener);
      };
    },
    onEvent(id, method, listener) {
      const byMethod = eventListeners.get(id) ?? new Map<string, Set<(params: unknown) => void>>();
      eventListeners.set(id, byMethod);
      const listeners = byMethod.get(method) ?? new Set<(params: unknown) => void>();
      byMethod.set(method, listeners);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Пачки — окну-хозяину гостя событием `browser:devtools`, как favicon и `browser:open-tab` (`guard.ts`). `target` —
 * необязательная замена хозяина (у страницы сервиса его нет): без неё получатель прежний, `guest.hostWebContents`;
 * с ней — тот, кого она назвала, а при `null` пачка не уходит никуда.
 */
export function forwardBatches(
  inspector: Pick<Inspector, 'onBatch'>,
  fromId: (id: number) => WebContents | null,
  target?: (guest: WebContents) => WebContents | null,
): () => void {
  return inspector.onBatch((batch) => {
    const guest = fromId(batch.webContentsId);
    if (guest === null || guest.isDestroyed()) return;
    const receiver = target === undefined ? guest.hostWebContents : target(guest);
    receiver?.send('browser:devtools', batch);
  });
}
