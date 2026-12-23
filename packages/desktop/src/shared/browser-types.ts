/**
 * Встроенный браузер (кусок 9.1, спека 12.2, 12.5): общие для main, прелоада и рендерера
 * раздел, форма данных и мост `browser.*`.
 */
import type { DevtoolsBatch, DevtoolsSnapshot, ResponseBody, ViewportSpec } from './browser-devtools.js';
import type { ContextKind } from './context-markdown.js';
import type { BrowserAuthCancel, BrowserAuthRequest } from './basic-auth.js';
import type { BrowserCertCancel, BrowserCertRequest } from './client-cert.js';
import type { BrowserOwner } from './layout-types.js';

/** Единственный раздел `<webview>`: страж main (`main/browser/guard.ts`) другой не пускает. */
export const BROWSER_PARTITION = 'persist:harnas-browser';

/** Компонент React выбранного элемента (спека браузера 3.8): имя до 100 знаков, источник до 300, `approx` — у React 19. */
export interface ReactComponentInfo {
  name: string;
  source: string | null;
  approx: boolean;
}

/** Вьюпорт страницы в момент выбора или метки: CSS-пиксели и devicePixelRatio (спека 3.6, строка Viewport). */
export interface PickViewport {
  width: number;
  height: number;
  dpr: number;
}

/**
 * Точка как доля вьюпорта страницы (0…1). Окно переводит её в свои пиксели по прямоугольнику `<webview>`: масштаб
 * страницы и эмуляция размера в доле не участвуют.
 */
export interface ViewportFraction {
  fx: number;
  fy: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Метка на элементе (спека 4.7): данные на момент метки; роль, имя и React дочитывает main. */
export interface AnnotationElementTarget {
  kind: 'element';
  /**
   * Id цели в мире скрипта меток (`a1`, `a2`…): по нему скрипт рисует номер и идёт за элементом. Уникален только в
   * пределах одного документа: в новом документе скрипт нумерует с `a1` заново, поэтому лоток в `annotateSync` шлёт
   * метки одного, текущего документа — ключ прежнего документа в новом мире назвал бы чужую цель. У метки фрейма перед
   * ключом скрипта стоит `f<номер документа>` (`f7a3`): номер выдаёт main, для окна ключ — непрозрачная строка.
   */
  key: string;
  selector: string;
  text: string;
  html: string;
  styles: Record<string, string>;
  role?: string;
  name?: string;
  react?: ReactComponentInfo[];
  anchor: ViewportFraction;
  viewport: PickViewport;
  /** Метка во фрейме: адрес его документа без query и hash. У метки главного кадра поля нет. */
  frame?: string;
}

/** Рамка области (спека 4.7): прямоугольник в CSS-пикселях документа и до трёх элементов под ней. */
export interface AnnotationRegionTarget {
  kind: 'region';
  /** Как у метки на элементе: уникален только в пределах одного документа. */
  key: string;
  rect: Rect;
  elements: Array<{ selector: string; text: string }>;
  anchor: ViewportFraction;
  viewport: PickViewport;
  /** Как у метки на элементе; `rect` рамки из фрейма — в координатах его документа. */
  frame?: string;
}

export type AnnotationTarget = AnnotationElementTarget | AnnotationRegionTarget;

/** Ответ `annotateStart`: новая метка или клик по номеру готовой — её правка. */
export type AnnotationPick = AnnotationTarget | { kind: 'edit'; n: number };

/** Метка лотка для перерисовки в странице. */
export interface AnnotationPin {
  n: number;
  key: string;
}

/** Положение метки после перерисовки: прямоугольник цели в долях вьюпорта (`Rect` из долей); `null` — элемента нет. */
export interface AnnotationPosition {
  n: number;
  rect: Rect | null;
}

export interface PickResult {
  url: string;
  selector: string;
  text: string;
  html: string;
  styles: Record<string, string>;
  imagePath: string | null;
  /** Точка, по которой main нашёл узел через CDP (CSS-пиксели вьюпорта; main прибавляет прокрутку); `null` — под точкой не выбранный элемент. */
  point: { x: number; y: number } | null;
  /** Клик с ⇧: Select остаётся включённым (спека браузера 4.6). */
  shift: boolean;
  /** Вьюпорт страницы в момент выбора: строка Viewport файла `element`. */
  viewport: PickViewport;
  /** Роль и доступное имя из дерева доступности (спека 3.8). */
  role?: string;
  name?: string;
  /** До трёх компонентов React снизу вверх. */
  react?: ReactComponentInfo[];
}

/** Favicon гостя (событие browser:favicon, 9.2a): main скачал значок и отдаёт его окну как data:. */
export interface BrowserFavicon {
  webContentsId: number;
  dataUrl: string;
}

/** window.open страницы (событие browser:open-tab): вкладка встаёт рядом с открывателем (9.2b). */
export interface BrowserOpenTab {
  url: string;
  openerWebContentsId: number;
}

export interface ContextFileBytes {
  mime: 'text/plain' | 'image/png';
  data: Uint8Array;
}

/** Файл-контекст для `saveContext` (спека браузера 3.6): готовый Markdown и снимок в `drops/` (или нет). */
export interface ContextInput {
  kind: ContextKind;
  label: string;
  markdown: string;
  imagePath: string | null;
}

/** Где лёг файл-контекст: `.md` и, если был снимок, `.png` рядом. */
export interface SavedContext {
  mdPath: string;
  pngPath: string | null;
}

/**
 * Агент просит окно открыть вкладку (событие `browser:agent-open-tab`, спека браузера 2026-10-07, 3.5, 5.1 `browser_open`;
 * этап B2). Адрес main уже проверил: http(s) без учётных данных, хост любой (открывать, читать и действовать можно на любом
 * сайте, решение владельца 2026-10-20). Работу называет хост по токену сессии, а не агент.
 */
export interface AgentOpenTab {
  requestId: string;
  workKey: string;
  url: string;
  /** Сессия-агент: справа от её вкладки встаёт новая, если браузерных вкладок в работе нет. */
  sessionId: string;
  /** Короткий номер сессии для тоста «S02 opened …». */
  session: string;
  /** Чей браузер получает страницу: выбран по правилу 5.1 и входит в `owners` операции (спека 3.10). */
  owner: BrowserOwner;
  /** `browser_close`: вместо открытия окно закрывает страницу панели с этим id (она открыта агентом); `url` пуст. Ответ — `AgentOpenTabResult`. */
  closePage?: string;
}

/**
 * Ответ окна на `AgentOpenTab` (канал `browser:agent-open-tab-result`): id вкладки раскладки (новой или уже показывавшей эту
 * страницу — `reused`) и смонтирована ли работа (LRU: у размонтированной гостя нет, страница загрузится, когда человек её
 * откроет); или почему вкладки нет — предел 10 вкладок или работы нет в окне.
 */
export type AgentOpenTabResult =
  | { tabId: string; reused: boolean; mounted: boolean }
  | { closed: true }
  | { error: 'limit' | 'no_work' | 'not_agent' | 'no_page' };

/**
 * Запись реестра страниц панелей для агента (спека браузера 3.5, 3.7, 3.10). Вкладки человека не регистрируются.
 * `generation` — поколение документа окна (случайная строка, меняется при каждой перезагрузке): `hello` идёт первым и
 * сбрасывает реестр main; записи другого поколения main пропускает. `webContentsId: null` — у страницы в раскладке нет
 * гостя (панель выгружена); `gone` — страница закрыта; `paused` — пауза панели хозяина (4.8).
 */
export type AgentPageRegistration =
  | { kind: 'hello'; generation: string }
  | { kind: 'page'; generation: string; webContentsId: number | null; workKey: string; owner: BrowserOwner; pageId: string; visible: boolean;
      /** D: человек занят Select или Annotate на странице; нет поля — false. */
      humanBusy?: boolean }
  | { kind: 'gone'; generation: string; workKey: string; pageId: string }
  | { kind: 'paused'; generation: string; workKey: string; owner: BrowserOwner; paused: boolean };

/** Агент действует на странице — событие `browser:agent-activity` окну-хозяину гостя. */
export interface AgentActivity {
  webContentsId: number;
  /** Короткий номер сессии-агента: `S02`. */
  session: string;
  op: string;
  /** `step` (этап D): точка клика или просьба о фокусе. */
  phase: 'start' | 'step' | 'end';
  /**
   * Снимок в чужом размере или у невидимой страницы: окно ставит `<webview>` в этот размер (слева-сверху), рисует подпись
   * «Agent capture W×H» и `opacity: 0` у скрытой страницы, затем подтверждает `id` через `agentCaptureReady`.
   */
  capture?: { width: number; height: number; id: string };
  /** D: точка клика в пикселях элемента `<webview>` (масштаб страницы и `scale` эмуляции уже учтены). */
  point?: { x: number; y: number };
  /**
   * D (путь А, решение владельца 7): с `step` — поставить фокус на `<webview>` и ответить `agentFocusReady(id, ok)`; с `end`
   * (хвост D1) — вернуть фокус человеку и подтвердить `agentFocusReady(id, true)`: до этого main гасит нажатия в странице агента.
   */
  focus?: { id: string };
}

/** Агент поменял размер страницы (событие `browser:agent-resize`, этап D): окно ставит вьюпорт вкладки. */
export interface AgentResize {
  webContentsId: number;
  viewport: ViewportSpec | null;
}

/** Страница панели, как её хранит main (страницы сервиса). */
export interface ServicePageInfo {
  id: string;
  agentId: string;
  url: string;
  viewport?: ViewportSpec;
  openedBy?: 'agent';
}

/** Панель хозяина. `agentAt` — время последней операции агента в панели, мс эпохи; не было — `null`. */
export interface ServicePanelInfo {
  paused: boolean;
  agentAt: number | null;
  pages: ServicePageInfo[];
}

/** Панели одной работы по ключу хозяина (`ownerKey`). */
export interface ServicePagesSnapshot {
  workKey: string;
  panels: Record<string, ServicePanelInfo>;
}

/** Состояние страницы: то, что знает только её гость, и ждущие запросы к человеку. */
export interface ServicePageState {
  workKey: string;
  pageId: string;
  /** Гость страницы; `null` — страница не загружена. */
  webContentsId: number | null;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  crashed: boolean;
  /** Главный кадр не загрузился; `null` — ошибки нет. */
  loadError: { code: number; description: string; url: string } | null;
  /** Значок сайта в `data:`; `null` — нет. */
  favicon: string | null;
  authRequest: BrowserAuthRequest | null;
  certRequest: BrowserCertRequest | null;
}

/** Команда человека странице сервиса; `viewport: null` снимает размер. */
export type PageCommand =
  | { kind: 'navigate'; url: string }
  | { kind: 'back' }
  | { kind: 'forward' }
  | { kind: 'reload' }
  | { kind: 'stop' }
  | { kind: 'viewport'; viewport: ViewportSpec | null };

/** Отказ действию человека: `unknown` — страницы нет в хранилище; остальное — текст причины для окна. */
export type HumanResult = { ok: true } | { ok: false; reason: 'unknown' | 'limit' | 'bad-id' | 'bad-url' | 'not-loaded'; message?: string };

// Интерфейс растёт вместе с мостом: pickStart и pickCancel — с 9.3a.
export interface BrowserApi {
  /** null — выбор отменён: Esc, pickCancel, навигация главного фрейма, падение или закрытие страницы. */
  pickStart(webContentsId: number): Promise<PickResult | null>;
  pickCancel(webContentsId: number): Promise<void>;
  openDevTools(webContentsId: number): Promise<void>;
  /** Ответ — found-in-page своего requestId с finalUpdate, не дольше 2 с (план); иначе последний промежуточный. */
  find(webContentsId: number, text: string, forward: boolean): Promise<{ matches: number; active: number }>;
  stopFind(webContentsId: number): Promise<void>;
  zoom(webContentsId: number, step: 1 | -1 | 0): Promise<void>;
  clearData(): Promise<void>;
  onOpenTab(listener: (e: BrowserOpenTab) => void): () => void;
  onFavicon(listener: (e: BrowserFavicon) => void): () => void; // спека 12.1
  /** Гость получил фокус (focus его WebContents): окно делает его вкладку активной — клик в страницу DOM окна не видит. */
  onFocus(listener: (e: { webContentsId: number }) => void): () => void;
  /** Файл-контекст в `drops/context/` (спека браузера 3.6): main проверяет форму и снимок, сам выбирает имя. */
  saveContext(input: ContextInput): Promise<SavedContext>;
  /** Байты файла, который `saveContext` записал для этого окна; любой другой путь — `bad_request`. */
  readContext(filePath: string): Promise<ContextFileBytes>;
  /** Одна метка аннотаций (спека браузера 4.7); окно зовёт снова, пока режим включён. null — Esc, навигация, отмена. */
  annotateStart(webContentsId: number): Promise<AnnotationPick | null>;
  annotateCancel(webContentsId: number): Promise<void>;
  /** Перерисовать метки страницы по лотку (пункты её документа) и узнать, где они (доли вьюпорта) и какие элементы пропали. */
  annotateSync(webContentsId: number, pins: AnnotationPin[]): Promise<AnnotationPosition[]>;
  /** Снимок страницы с номерами меток в `drops/`; меток на странице нет — `null`. */
  annotateCapture(webContentsId: number): Promise<{ path: string | null }>;
  /**
   * Журнал консоли и сети гостя (спека 2026-10-07-browser-devtools-agent-design.md, 3.5). Журнала нет (захват не
   * подключался) — пустой с `capture: 'unavailable'`.
   */
  devtoolsSnapshot(webContentsId: number): Promise<DevtoolsSnapshot>;
  devtoolsClear(webContentsId: number): Promise<void>;
  /**
   * Захват включён (спайк 0.1, вариант D): все `enable` ответили, отказали или вышли по тайм-ауту. `<webview>` стартует
   * с about:blank; окно зовёт это на его первый `dom-ready` и только потом открывает адрес вкладки, иначе подресурсы
   * первой загрузки прошли бы мимо журнала. Журнала нет — готово сразу.
   */
  devtoolsReady(webContentsId: number): Promise<void>;
  /** Тело ответа до 1 МБ (`DEVTOOLS_LIMITS.panelBody`); null — Chromium его уже вытеснил. */
  responseBody(webContentsId: number, requestId: string): Promise<ResponseBody | null>;
  /** Пачки журнала всех гостей окна (событие browser:devtools); вкладка берёт свои по webContentsId. */
  onDevtools(listener: (batch: DevtoolsBatch) => void): () => void;
  /** Размер вьюпорта (спека 4.2), null — Fit; area — место под страницу в поле вкладки. Ответ — вписывание. */
  setViewport(webContentsId: number, spec: ViewportSpec | null, area: { width: number; height: number }): Promise<{ scale: number }>;
  /** Агент просит открыть вкладку (`browser:agent-open-tab`, этап B2): окно ставит её и отвечает `agentOpenTabResult`. */
  onAgentOpenTab(listener: (e: AgentOpenTab) => void): () => void;
  /** Ответ окна main на просьбу агента (`browser:agent-open-tab-result`): id вкладки раскладки или причина отказа. */
  agentOpenTabResult(requestId: string, result: AgentOpenTabResult): Promise<void>;
  /** Реестр страниц панелей для агента (`browser:register-tab`, спека браузера 3.5, 3.10): страница, её закрытие, пауза панели. */
  registerTab(e: AgentPageRegistration): Promise<void>;
  /** Агент действует на странице (`browser:agent-activity`): подпись снимка в чужом размере, перевод скрытой поверхности в `opacity: 0`. */
  onAgentActivity(listener: (e: AgentActivity) => void): () => void;
  /** Окно поставило `<webview>` в размер снимка (`capture.id` события `browser:agent-activity`): main снимает только после этого. */
  agentCaptureReady(id: string): Promise<void>;
  /** Агент поменял размер страницы (`browser:agent-resize`, этап D). */
  onAgentResize(listener: (e: AgentResize) => void): () => void;
  /** Человек нажал Stop на значке агента (`browser:agent-stop`): пауза панели страницы и обрыв операций её панели. */
  agentStop(webContentsId: number): Promise<void>;
  /**
   * Человек ввёл `user:pass@host` в адресной строке: окно грузит адрес без пары, а пару отдаёт сюда — она остаётся в памяти main
   * на вкладку и origin и отвечает на первый вызов basic-auth. Другого пути пары нет: ни в раскладку, ни на диск.
   */
  rememberCredentials(webContentsId: number, url: string): Promise<void>;
  /**
   * Окно смонтировало гостя страницы `pageId` и сейчас откроет её адрес: пара из `browser_open` агента, ждавшая эту страницу,
   * привязывается в main к гостю. Зовётся до первой загрузки; пароль через мост не ходит — только id страницы.
   */
  claimCredentials(webContentsId: number, pageId: string): Promise<void>;
  /** Страница вкладки просит логин и пароль (`browser:auth-request`): окно показывает оверлей над вкладкой. */
  onAuthRequest(listener: (e: BrowserAuthRequest) => void): () => void;
  /** Запрос снят main'ом (вкладка ушла со страницы или закрыта): окно убирает оверлей (`browser:auth-cancel`). */
  onAuthCancel(listener: (e: BrowserAuthCancel) => void): () => void;
  /** Ответ оверлея: логин и пароль или `null` — отмена. Пароль идёт только main ↔ окно этой вкладки. */
  authResponse(requestId: string, credentials: { username: string; password: string } | null): Promise<void>;
  /** Сайт просит клиентский сертификат (`browser:cert-request`): окно показывает слой выбора над вкладкой. */
  onCertRequest(listener: (e: BrowserCertRequest) => void): () => void;
  /** Запрос снят main'ом (вкладка ушла со страницы или закрыта): окно убирает слой (`browser:cert-cancel`). */
  onCertCancel(listener: (e: BrowserCertCancel) => void): () => void;
  /** Ответ слоя: отпечаток выбранного сертификата и «запомнить для сайта» или `null` — «не сейчас». */
  certResponse(requestId: string, answer: { fingerprint: string; remember: boolean } | null): Promise<void>;
  /** Окно ответило на `focus` события активности (`browser:agent-focus-ready`); `ok` — фокус на `<webview>`, видимость не требуется. */
  agentFocusReady(id: string, ok: boolean): Promise<void>;
  /** Страницы панелей живут в main (`browser:service-pages`). `false` — путь выключен или спрашивает не главное окно. */
  servicePages(): Promise<boolean>;
  /** Панели работы, как их хранит main (`browser:pages-of`). */
  pagesOf(workKey: string): Promise<ServicePagesSnapshot>;
  /** Состояние одной страницы (`browser:page-state-of`); неизвестная страница — отказ. */
  pageStateOf(workKey: string, pageId: string): Promise<ServicePageState>;
  /** Панели работы изменились (`browser:pages-changed`): приходит новый снимок целиком. */
  onPagesChanged(listener: (snapshot: ServicePagesSnapshot) => void): () => void;
  /** Состояние страницы изменилось (`browser:page-state`). */
  onPageState(listener: (state: ServicePageState) => void): () => void;
  /**
   * Команды человека страницам сервиса: main принимает их только от главного окна и только при включённом пути.
   * `ownerKey` — ключ панели (`session:<id>` или `room:<id>`).
   */
  pageOpen(workKey: string, ownerKey: string, page: { id: string; url: string; viewport?: ViewportSpec }): Promise<HumanResult>;
  pageClose(workKey: string, pageId: string): Promise<HumanResult>;
  pageCommand(workKey: string, pageId: string, command: PageCommand): Promise<HumanResult>;
  /** Окно показывает страницу в области этого размера. */
  pagePresent(workKey: string, pageId: string, size: { width: number; height: number }): Promise<HumanResult>;
  pageUnpresent(workKey: string, pageId: string): Promise<void>;
  /** Человек занят на странице Select или Annotate. */
  pageBusy(workKey: string, pageId: string, busy: boolean): Promise<void>;
  /** Кадр зеркала показанной страницы (`browser:page-frame`); следующий придёт после `pageFrameAck`. */
  onPageFrame(listener: (frame: PageFrame) => void): () => void;
  /** Скачивание, начатое человеком на странице сервиса, сохранено в папку загрузок (`browser:download-saved`). */
  onDownloadSaved(listener: (event: SavedDownload) => void): () => void;
  /** Окно нарисовало кадр с этим номером (`browser:page-frame-ack`). */
  pageFrameAck(workKey: string, pageId: string, seq: number): Promise<void>;
  /** Ввод человека на зеркале страницы (`browser:page-input`): пачка до 64 событий. */
  pageInput(workKey: string, pageId: string, events: PageInputEvent[]): Promise<void>;
  panelPaused(workKey: string, ownerKey: string, paused: boolean): Promise<void>;
  /** Хозяин панели исчез: панель и её страницы убираются. */
  panelDrop(workKey: string, ownerKey: string): Promise<void>;
}

/** Кадр зеркала страницы сервиса (`browser:page-frame`). Следующий кадр main шлёт после `browser:page-frame-ack` с этим `seq`. */
export interface PageFrame { workKey: string; pageId: string; seq: number; jpeg: Uint8Array }

/** Файл, который человек скачал со страницы сервиса в папку загрузок (`browser:download-saved`). */
export interface SavedDownload { name: string; path: string }

/** Ввод человека на зеркале страницы. `fx`, `fy` — доли кадра. `modifiers`: Alt 1, Control 2, Meta 4, Shift 8. */
export type PageInputEvent =
  | { kind: 'mouse'; type: 'move' | 'down' | 'up'; fx: number; fy: number; button: 0 | 1 | 2; buttons: number; clickCount: number; modifiers: number }
  | { kind: 'wheel'; fx: number; fy: number; dx: number; dy: number; modifiers: number }
  | { kind: 'key'; type: 'down' | 'up'; key: string; code: string; keyCode: number; modifiers: number }
  | { kind: 'text'; text: string };
