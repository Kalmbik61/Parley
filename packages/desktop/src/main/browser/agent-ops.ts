/**
 * Операции агента над браузером окна в main (спека 2026-10-07-browser-devtools-agent-design.md, 3.7, 5.1–5.2, 7; этап B2:
 * `open`). Событие хоста `browser.agentOp` приходит сюда (`host-connection.ts#answerBrowserAgentOps`), ответ уходит
 * методом `browser.agentResult`.
 *
 * Агент называет только адрес: работу вкладки задаёт хост по токену сессии (`ref` события), а не аргументы. Открыть можно
 * любой http(s) (`openableTarget`), до окна он доходит без учётных данных (пара `user:pass@` остаётся в памяти main, `basic-auth.ts`); читать и действовать можно на любом сайте
 * (решение владельца 2026-10-20: проверка «только loopback» снята), доступ решают хозяин, пауза панели и выключатель.
 * Страницами владеет `PagesPort`: исполнитель не знает, кто их ставит и показывает (страницы окна — `createWindowPages`).
 * По реестру владельца работает `tabs` (этап C), доступ к странице решает хозяин из `owners` и пауза панели (`pageOf`).
 *
 * Чей браузер получает страницу, решает `ownerOf` по правилу спеки 5.1 и по `owners` события — хозяевам, которых хост
 * вложил по карте работы (3.7, 3.10); хозяин вне списка — `access_denied`. Выбранный хозяин уходит окну в `AgentOpenTab`.
 *
 * Вкладку агент называет коротким id (`t1`, `t2`…): у каждой работы свой счёт, id держится, пока жив main. Этапы C и D
 * опираются на те же id.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DownloadItem, WebContents } from 'electron';
import { AGENT_LIMITS, browserAgentArgs } from '@parley/protocol';
import type { BrowserAgentArgs, BrowserAgentAuthResult, BrowserAgentCloseResult, BrowserAgentErrorCode, BrowserAgentDownloadsResult, BrowserAgentNavigateResult, BrowserAgentOpEvent, BrowserAgentOpenResult, BrowserAgentResizeResult, BrowserAgentResult } from '@parley/protocol';
import { presetSpec } from '../../shared/browser-devtools.js';
import type { ViewportSpec } from '../../shared/browser-devtools.js';
import type { AgentActivity, AgentOpenTabResult, AgentPageRegistration } from '../../shared/browser-types.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { S } from '../../shared/strings.js';
import { splitUrlCredentials, type BasicCredentials } from '../../shared/basic-auth.js';
import { redactSecretsInText, redactUrlsInText } from '../../shared/redact.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { AgentOpError } from './agent-errors.js';
import type { AgentDownloads } from './agent-downloads.js';
import type { AgentScripts } from './agent-evaluate.js';
import type { AgentStorage } from './agent-storage.js';
import type { AgentWindow } from './agent-window.js';
import { pendingAuthHint, type BasicAuth } from './basic-auth.js';
import { CLIENT_CERT_HINT, humanWait, type ClientCert } from './client-cert.js';
import type { TypingClock } from './human-typing.js';
import { createAgentCapture } from './agent-capture.js';
import { createAgentActions, settleLoad, withNavigation } from './agent-actions.js';
import { createAgentDom } from './agent-dom.js';
import { createAgentSettle } from './agent-settle.js';
import type { AgentCaptureDeps } from './agent-capture.js';
import { listTabs, pageEmpty, pageKey } from './agent-pages.js';
import type { PageRecord, PageRegistry } from './agent-pages.js';
import { createAgentInput } from './agent-input.js';
import type { InputGuard } from './agent-input.js';
import { createPageQueue } from './agent-queue.js';
import { createAgentReads } from './agent-reads.js';
import { urlForAgent } from './agent-url.js';
import type { Emulation } from './emulation.js';
import type { Inspector } from './inspector.js';

export { AgentOpError } from './agent-errors.js';
export { captureSpec } from './agent-capture.js';
export type { LayoutMetrics } from './agent-pages.js';

/**
 * Операция — переход: упавшего гостя владелец заменяет новым. `'blank'` — переход на новый адрес и перезагрузка: гость
 * поднимается без адреса, его грузит сам переход; `'address'` — назад и вперёд, гостю нужен адрес страницы.
 */
export type PageRestart = 'address' | 'blank';

/** Оживление страницы без гостя — для владельца, который может загрузить её по требованию (`ServicePages`). */
export interface PageRevival {
  /** Гость страницы жив. Зовётся в очереди страницы, в счёт срока операции; отказ — отказ операции. */
  ensureLive(record: PageRecord, signal: AbortSignal, restart?: PageRestart): Promise<void>;
  /** «Страница загружена заново»: истина один раз. */
  takeReloaded(record: PageRecord): boolean;
  /** Операция агента на странице началась. */
  touch(record: PageRecord): void;
  /** Операция на странице кончилась, чем бы ни кончилась: отмечает время, как `touch`, и убирает гостя, оставшегося без документа. */
  finished(record: PageRecord): void;
}

/** Владелец страниц для исполнителя: окно (`createWindowPages`) или сервис main (`createServicePort`). Живёт в `agent-ops.ts`. */
export interface PagesPort {
  registry: PageRegistry;
  /** Оживление страницы внутри операции; `null` — страницу без гостя владелец поднять не может (окно). */
  revival: PageRevival | null;
  /** Тишина клавиатуры человека и гашение его нажатий; `null` — владельцу не нужны. */
  typing: Pick<TypingClock, 'idleFor' | 'lend'> | null;
  /** Ждёт, пока фокус вернётся человеку после операции; `null` — ждать нечего. */
  focusReturned: ((id: string) => Promise<void>) | null;
  /** Шаг перед вводом в страницу: окно одалживает фокус, сервис включает странице эмуляцию фокуса. */
  focus(agentId: string): (contents: WebContents, guard: InputGuard) => Promise<void>;
  /** Документ страницы отрисовал кадр — зовётся перед каждой командой ввода и не отказывает; `null` — владельцу не нужно. */
  ready: ((contents: WebContents) => Promise<void>) | null;
  /** Подсказка агенту, если гость ждёт человека (пароль, сертификат); не ждёт — `null`. `null` вместо функции — не проверять. */
  waits: ((contents: WebContents) => string | null) | null;
  open(request: BrowserAgentOpEvent, args: BrowserAgentArgs<'open'>, run: PageRunner['run']): Promise<BrowserAgentOpenResult>;
  /** Закрытие решает владелец: порт окна — внутри `runner.run`; порт сервиса страницу без гостя закрывает, не загружая её. */
  close(request: BrowserAgentOpEvent, args: BrowserAgentArgs<'close'>, runner: Pick<PageRunner, 'run' | 'access'>): Promise<BrowserAgentCloseResult>;
  resize(contents: WebContents, record: PageRecord, args: BrowserAgentArgs<'resize'>, guard: InputGuard): Promise<BrowserAgentResizeResult>;
  /** Ставит поверхность страницы в размер снимка; может вернуть функцию возврата прежнего размера — снимок зовёт и ждёт её в конце, при любом исходе, поэтому она не бросает. */
  surface(contents: WebContents, request: BrowserAgentOpEvent, view: { width: number; height: number }): Promise<void | (() => void | Promise<void>)>;
  /** Ответы окна; у владельца без окна — `null`. */
  window: {
    openTabResult(requestId: string, result: AgentOpenTabResult): void;
    registerTab(e: AgentPageRegistration): void;
    captureReady(id: string): void;
    focusReady(id: string, ok: boolean): void;
  } | null;
}

export interface AgentOpsDeps {
  /** Владелец страниц: реестр, фокус, открытие, закрытие, размер и поверхность снимка. */
  pages: PagesPort;
  /**
   * HTTP basic-auth вкладок (`main/browser/basic-auth.ts`): пара из `user:pass@` адреса агента ложится сюда (только память),
   * а вкладка, ждущая логин человека, отвечает агенту подсказкой, а не ожиданием загрузки. Нет — как раньше, без учётных данных.
   */
  basicAuth?: Pick<BasicAuth, 'remember' | 'holdForPage' | 'dropPage' | 'isPending' | 'onPending' | 'requestOf' | 'answerPending'>;
  /** Клиентский сертификат (`main/browser/client-cert.ts`): вкладка, ждущая выбора человека, отвечает агенту подсказкой, а не ожиданием загрузки. */
  clientCert?: Pick<ClientCert, 'isPending' | 'onPending'>;
  /** Перехват выбора файла гостя включён не окном операции (страница сервиса): конец окна его не снимает. */
  keepFileChooser?: boolean;
  /** «Let agents use the browser» (`UiFile.browser.agentsAllowed`): читается на каждую операцию. */
  agentsAllowed(): Promise<boolean>;
  inspector: Pick<Inspector, 'snapshot' | 'send' | 'responseBody' | 'onEvent'>;
  emulation: Pick<Emulation, 'current' | 'withTemporary' | 'fitOf'>;
  /** PNG снимка — в `drops/` (`main/drops.ts#saveImage`); `null` — не сохранился. */
  saveImage(png: Buffer): Promise<string | null>;
  /** Картинки в main — `nativeImage`, в тестах заглушка. */
  image: AgentCaptureDeps['image'];
  /** Агент действует на странице: окно-хозяин показывает это человеку. */
  activity(e: AgentActivity): void;
  /** Сколько ждать операцию на странице; по умолчанию `AGENT_LIMITS.opMs - 2_000`, чтобы очередь освобождалась раньше `timeout` хоста. */
  opTimeoutMs?: number;
  /** Срок одного вызова в госте и окне при снимке, см. `AgentCaptureDeps.guestCallMs`. */
  guestCallMs?: AgentCaptureDeps['guestCallMs'];
  /** Код main в изолированном мире гостя (прокрутка fullPage), см. `AgentCaptureDeps.inGuest`. */
  inGuest: AgentCaptureDeps['inGuest'];
  /** Высота содержимого окна гостя: выше {1,2 × высота} снимок не растят (Chromium тайлит поверхность). */
  windowHeight?: AgentCaptureDeps['windowHeight'];
  /** DPR экрана окна гостя, см. `AgentCaptureDeps.screenDpr`. */
  screenDpr?: AgentCaptureDeps['screenDpr'];
  /** Скрипты агента в мире страницы (11): единственный вход `Inspector.sendAgentScript`. */
  scripts: AgentScripts;
  /** Куки и хранилище страницы агента (12). */
  storage: AgentStorage;
  /** Скачивания агента (10): `downloads` читает список и папку сессии. */
  downloads: Pick<AgentDownloads, 'list' | 'dirOf'>;
  /** Окно операции агента (15b): скачивания и выбор файла в нём принадлежат агенту. */
  agentWindow: AgentWindow;
  /** Домашняя папка для проверки секретных мест при загрузке файла; по умолчанию `os.homedir()`. Тестам — своя. */
  uploadHome?: string;
}

export interface AgentOps {
  run(request: BrowserAgentOpEvent): Promise<BrowserAgentResult>;
  /** Ответ окна на `browser:agent-open-tab` (канал `browser:agent-open-tab-result`); чужой и поздний id молча игнорируется. */
  openTabResult(requestId: string, result: AgentOpenTabResult): void;
  /** Окно сообщает о новом поколении документа, странице панели, её закрытии или паузе панели (спека 3.7, 4.8). */
  registerTab(e: AgentPageRegistration): void;
  /** Окно подтверждает, что `<webview>` стоит в размере снимка (канал `browser:agent-capture-ready`); чужой и поздний id молча игнорируется. */
  captureReady(id: string): void;
  /** Stop на значке агента: пауза панели страницы и обрыв операций всех страниц этой панели (канал `browser:agent-stop`). */
  stop(webContentsId: number): void;
  /** Ответ окна на просьбу о фокусе (канал `browser:agent-focus-ready`): `ok` — фокус на `<webview>`; на `end` с `focus` — фокус вернулся человеку. */
  focusReady(id: string, ok: boolean): void;
  /** Общий выключатель «Let agents use the browser» изменился: при `false` оборвать идущие операции. */
  accessChanged(allowed: boolean): void;
  /** Хост закрыл операцию сам (обрыв запроса агента, срок хоста; событие `browser.agentOpCancel`): обрыв как у Stop, в том числе у операции, что ещё ждёт очереди страницы. Неизвестный и закончившийся `opId` — ничего. */
  cancel(opId: string): void;
  /** Человек нажал кнопку мыши, клавишу или покрутил колесо на странице: идущие на ней операции агента с вводом обрываются `human_busy`. */
  humanInput(workKey: string, pageId: string): void;
  /** Пауза панели страниц сервиса (канал `browser:panel-paused` с `paused: true`): идущие операции этой панели обрываются `access_denied` с текстом `PAUSED`, другие панели идут дальше. */
  pausePanel(workKey: string, owner: BrowserOwner): void;
}

/** Схема аргументов по имени операции: хост другой версии может прислать незнакомую. */
type ArgsSchema = { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } };
const ARGS: Partial<Record<string, ArgsSchema>> = browserAgentArgs;

const ok = (result: unknown): BrowserAgentResult => ({ ok: true, result });
const failure = (code: BrowserAgentErrorCode, message: string): BrowserAgentResult => ({ ok: false, error: { code, message: message.slice(0, 2000) } });

/** Пояснение агенту, когда работа вне LRU окна: вкладка в раскладке есть, гостя пока нет. */
export const NOT_MOUNTED_NOTE = "The workspace is not open in Parley's window, so the page loads when the human opens it.";

/** Отказ при выключенном общем «Let agents use the browser». */
const AGENTS_OFF = `The human turned off agent access to the browser (Settings → Browser → ${S.settings.letAgentsUseBrowser}).`;

/** Заметка агенту первой строкой ответа: перед этой операцией страницу пришлось загрузить заново. */
export const PAGE_RELOADED_NOTE = 'The page was loaded again: its earlier state (form input, scroll position, element refs) is gone.';

/** Пауза панели: общий текст для `pageOf`, `registerTab` и Stop. */
export const PAUSED = 'The human paused agents in this browser panel (paused by the human).';
/** Отказы открытия и закрытия, общие у порта окна и порта сервиса. */
export const NOT_HTTP = 'Only http(s) pages can be opened: pass an absolute URL such as https://example.com/ or http://localhost:5173/.';
export const PANEL_FULL = `This browser panel already has ${AGENT_LIMITS.panelPages} pages, the most Parley allows. Close one of your pages with browser_close, or ask the human to close one.`;
export const openedByHuman = (agentId: string): string => `Page ${agentId} was opened by the human, not by an agent: only the human can close it. Close pages that you opened with browser_open.`;
export const alreadyClosed = (agentId: string): string => `Page ${agentId} is already closed: call browser_tabs.`;

const STOPPED = 'Stopped by the human: agents are paused in this browser panel (paused by the human).';
const HUMAN_TYPING = "The human is typing in Parley's window: retry in a moment.";
const HUMAN_BUSY = 'The human is selecting or annotating on this page: retry in a moment.';
/** D1: нажатие человека пришло в страницу, пока фокус одолжен агенту, — погашено, операция оборвана. */
const HUMAN_KEY = 'The human started typing while you held the keyboard; nothing of theirs reached the page. Your action may be partly done: check the page, wait a moment and retry.';
/** Человек нажал кнопку мыши, клавишу или покрутил колесо на странице, пока агент действовал на ней. */
const HUMAN_INPUT = 'The human used the mouse or keyboard on this page while you were acting on it. Your action may be partly done: check the page, wait a moment and retry.';
/**
 * Хвост D1: сколько после `end` ждать подтверждения окна, что фокус вернулся человеку, пока нажатия в странице агента ещё
 * гасятся. Окно отвечает за миллисекунды; срок — на случай, если ответа нет (окно закрыто, гость без лендера).
 */
const FOCUS_RETURN_MS = 300;
/** B1: клавиатуру окна держит операция ввода другой страницы (другой агент или параллельный вызов того же). */
const KEYBOARD_BUSY = "Another agent is using the keyboard in Parley's window: retry in a moment.";

/** Что операции нужно от страницы: `changes` — меняет страницу (отказ при `human_busy`), `window` — открывает окно операции, `seen` — нужна страница, которую человек видел. */
export interface PageUse {
  changes?: boolean;
  window?: boolean;
  seen?: boolean;
  /** Страницу создал этот же вызов (`open`): заметка «загружена заново» не нужна. */
  created?: boolean;
  /** Переход (`navigate`), см. `PageRestart`. Без `revival` поле ни на что не влияет. */
  restart?: PageRestart;
  /** Операция допустима на странице, ждущей человека: ей не нужен ответ самой страницы. */
  whileWaiting?: boolean;
  /** Операция шлёт ввод: действие человека на этой странице её обрывает (`stopPage`). */
  input?: boolean;
}

/** 15b: окно операции (перехват выбора файла, скачивания, подавление `browser:focus`); в 15a его нет. */
export interface PageWindowHooks {
  begin(contents: WebContents, record: PageRecord, request: BrowserAgentOpEvent): () => void;
}

export interface PageRunner {
  run<T>(request: BrowserAgentOpEvent, agentId: string, task: (contents: WebContents, record: PageRecord, guard: InputGuard) => Promise<T>, use?: PageUse): Promise<T>;
  /** Доступ к странице без гостя и без очереди: выключатель (флаг и `agentsAllowed`), затем `registry.pageOf`. */
  access(request: BrowserAgentOpEvent, agentId: string): Promise<PageRecord>;
  /** Обрыв операций всех страниц панели с этой причиной (Stop, пауза панели). */
  stopPanel(workKey: string, owner: BrowserOwner, reason: AgentOpError): void;
  /** Обрыв идущих операций этой страницы с признаком `input`; остальные операции страницы и других страниц не трогает. */
  stopPage(workKey: string, pageId: string, reason: AgentOpError): void;
  /** Общий выключатель: `false` обрывает все идущие операции. */
  accessChanged(allowed: boolean): void;
  /** Обрыв операции по `opId` с этой причиной — идущей и ждущей очереди страницы; неизвестный `opId` — ничего. */
  cancel(opId: string, reason: AgentOpError): void;
}

const ownerKey = (owner: BrowserOwner): string => (owner.kind === 'session' ? `session:${owner.sessionId}` : `room:${owner.roomId}`);

/** Отказ оборванной операции: причина обрыва (Stop, пауза, выключатель, нажатие человека); без неё это срок очереди. */
const abortFailure = (signal: AbortSignal): AgentOpError =>
  signal.reason instanceof AgentOpError ? signal.reason : new AgentOpError('timeout', 'The operation was cancelled: it took too long.');

/** Ответ операции с заметкой о перезагрузке первой. Ответ — всегда объект, но поле `notes` есть не у всех типов протокола. */
function withReloadedNote<T>(result: T): T {
  const answer = result as T & { notes?: string[] };
  return { ...answer, notes: [PAGE_RELOADED_NOTE, ...(answer.notes ?? [])] };
}

export function createPageRunner(deps: {
  registry: PageRegistry;
  agentsAllowed(): Promise<boolean>;
  activity(e: AgentActivity): void;
  opTimeoutMs?: number;
  window?: PageWindowHooks;
  /**
   * Тишина клавиатуры человека: пока он печатает, `guard.keyboardQuiet()` отказывает `human_busy` (15b, рецензия пачки 3);
   * `guard.lendFocus()` до конца операции гасит нажатия человека в странице и обрывает операцию `human_busy` (D1).
   */
  typing?: Pick<TypingClock, 'idleFor' | 'lend'>;
  /** Ждёт, пока окно подтвердит возврат фокуса человеку по `end` с этим id (`FocusBorrower.focusReturned`); без него одолжение снимается сразу. */
  focusReturned?(id: string): Promise<void>;
  /** Оживление страницы без гостя внутри операции; без него такая страница отклоняется сразу, до очереди. */
  revival?: PageRevival;
  /** См. `PagesPort.waits`: операция без `whileWaiting` на ждущей странице отказывает этой подсказкой сразу. */
  waits?(contents: WebContents): string | null;
}): PageRunner {
  const { registry, revival } = deps;
  const opTimeoutMs = deps.opTimeoutMs ?? AGENT_LIMITS.opMs - 2_000;
  const queue = createPageQueue();
  /** Синхронный флаг выключателя для `guard.check()`; `agentsAllowed` читает файл настроек и асинхронен. */
  let allowed = true;
  /** Идущие операции: свой обрыв у каждой, ключ панели — работа и хозяин. */
  const running = new Set<{ panel: string; page: string; input: boolean; abort(reason: AgentOpError): void }>();
  /** Обрыв операции по `opId` для отмены от хоста: живёт с постановки в очередь до конца вызова `run`, на любом исходе. У операции может быть несколько вызовов `run`. */
  const cancellable = new Map<string, Set<AbortController>>();

  /** Страница по id агента: выключатель и доступ (`pageOf`). */
  function accessible(request: BrowserAgentOpEvent, agentId: string): PageRecord {
    // Синхронный флаг: чтение файла настроек, начатое до сохранения, может отдать `true` уже после выключения (финальная рецензия m6).
    if (!allowed) throw new AgentOpError('access_denied', AGENTS_OFF);
    return registry.pageOf(request, agentId);
  }

  /** Гость доступной страницы и его состояние. */
  function guestOf(record: PageRecord, agentId: string, use: PageUse): WebContents {
    const contents = registry.live(record);
    if (contents === null) throw new AgentOpError('tab_not_loaded', `Page ${agentId} is not loaded: its panel or workspace is not open in the window.`);
    if (contents.isCrashed()) throw new AgentOpError('tab_not_loaded', `The page ${agentId} crashed.`);
    if (use.seen === true && !record.seen) throw new AgentOpError('tab_hidden', `Page ${agentId} has not been shown to the human yet: ask the human to show the page.`);
    if (use.changes === true && record.humanBusy) throw new AgentOpError('human_busy', HUMAN_BUSY);
    return contents;
  }

  /** Страница по id агента: выключатель, доступ (`pageOf`), состояние гостя. */
  function checked(request: BrowserAgentOpEvent, agentId: string, use: PageUse): { record: PageRecord; contents: WebContents } {
    const record = accessible(request, agentId);
    return { record, contents: guestOf(record, agentId, use) };
  }

  /**
   * Гость страницы под `revival`: оживление наперегонки с обрывом (Stop, пауза, выключатель, срок очереди), затем те же
   * проверки гостя. Оживление на странице ничего не делает от имени агента, поэтому, в отличие от задачи, и срок очереди
   * отпускает её сразу.
   */
  async function revivedGuest(record: PageRecord, agentId: string, use: PageUse, signal: AbortSignal): Promise<WebContents> {
    // До `ensureLive` и без `await` между ними: живая страница с истёкшей арендой отвечает сразу, и параллельное оживление
    // другой страницы успело бы выгрузить её как самую давнюю.
    revival?.touch(record);
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    try {
      // Не переход — третьего аргумента нет совсем.
      const restart: [restart?: PageRestart] = use.restart === undefined ? [] : [use.restart];
      // `race` остаётся подписан на оживление и после обрыва: его поздний отказ не будет необработанным.
      await Promise.race([revival?.ensureLive(record, signal, ...restart), aborted]);
      // Обрыв мог прийти между концом оживления и этой строкой, а подписка задачи на уже оборванный сигнал не сработает.
      signal.throwIfAborted();
    } catch (error) {
      throw signal.aborted ? abortFailure(signal) : error;
    }
    return guestOf(record, agentId, use);
  }

  /** Ошибка не `AgentOpError` внутри страницы: оборвали — причина обрыва; записи нет — `no_tab`; гость уничтожен или упал — `tab_not_loaded`; иначе `unsupported`. */
  function pageFailure(record: PageRecord, contents: WebContents, signal: AbortSignal, error: unknown): AgentOpError {
    if (error instanceof AgentOpError) return error;
    if (signal.aborted) return abortFailure(signal);
    const message = error instanceof Error ? error.message : String(error);
    if (registry.fresh(record) === undefined) return new AgentOpError('no_tab', `Page ${record.agentId} was closed during the operation: call browser_tabs.`);
    let gone = false;
    try {
      gone = contents.isDestroyed() || contents.isCrashed();
    } catch {
      gone = true;
    }
    if (gone) return new AgentOpError('tab_not_loaded', `Page ${record.agentId} went away during the operation (${message.slice(0, 200)}).`);
    return new AgentOpError('unsupported', message.slice(0, 2000));
  }

  /**
   * Операция на странице в её очереди. Срок — с постановки (`deadline`), а не со старта: в очереди ждут до `opTimeoutMs`.
   * Проверки — сразу (быстрый отказ) и ещё раз перед запуском; `activity end` — в `finally` самой задачи, по её настоящему концу.
   * Stop, пауза панели и выключатель обрывают идущую задачу: она получает `guard.signal`, а результат отбрасывается.
   * С `revival` гостя до очереди может не быть: сначала проверяется только доступ, а гость поднимается уже внутри операции.
   */
  async function run<T>(request: BrowserAgentOpEvent, agentId: string, task: (contents: WebContents, record: PageRecord, guard: InputGuard) => Promise<T>, use: PageUse = {}): Promise<T> {
    const deadline = Date.now() + opTimeoutMs;
    const first = revival === undefined ? checked(request, agentId, use).record : accessible(request, agentId);
    // Обрыв операции создаётся до очереди: отмена от хоста должна достать и операцию, что ещё ждёт своей очереди.
    const control = new AbortController();
    const own = cancellable.get(request.opId) ?? new Set<AbortController>();
    own.add(control);
    cancellable.set(request.opId, own);
    return queue.run(`${first.workKey}\n${first.pageId}`, deadline, async (queueSignal) => {
      // Пока операция ждала, человек мог выключить доступ, поставить панель на паузу или занять страницу.
      if (!(await deps.agentsAllowed())) throw new AgentOpError('access_denied', AGENTS_OFF);
      const found = revival === undefined ? checked(request, agentId, use) : { record: accessible(request, agentId), contents: null };
      const { record } = found;
      queueSignal.throwIfAborted();
      // Отмена от хоста, пришедшая, пока операция ждала очереди: задача не начинается.
      control.signal.throwIfAborted();
      const signal = AbortSignal.any([queueSignal, control.signal]);
      const entry = { panel: `${record.workKey}\n${ownerKey(record.owner)}`, page: pageKey(record.workKey, record.pageId), input: use.input === true, abort: (reason: AgentOpError): void => control.abort(reason) };
      running.add(entry);
      // Гостя ещё нет — поднимаем его, уже числясь в идущих: Stop, пауза и выключатель обрывают и загрузку. Всё, чему нужен
      // гость (окно операции, `activity`, фокус), начинается ниже.
      const contents =
        found.contents ??
        (await revivedGuest(record, agentId, use, signal).catch((error: unknown) => {
          running.delete(entry);
          // Гость мог уже появиться, а операция отказала до задачи (`human_busy`, Stop сразу после создания).
          revival?.finished(record);
          throw error;
        }));
      // Страница ждёт человека: пока он не ответил, отладчик на команды в неё молчит, и операция только выждала бы срок.
      const waiting = use.whileWaiting === true ? null : (deps.waits?.(contents) ?? null);
      if (waiting !== null) {
        running.delete(entry);
        revival?.finished(record);
        throw new AgentOpError('tab_not_loaded', waiting);
      }
      // Одолженный фокус (D1) и аренда клавиатуры окна (B1): держатся до конца операции, пока окно не вернуло фокус человеку.
      // Тип — приведением: присваивает его замыкание `lendFocus`, иначе TS сузит переменную до `null` в `finally`.
      let lent = null as { unlend(): void; release(): void } | null;
      const guard: InputGuard = {
        signal,
        deadline,
        check() {
          if (!allowed) throw new AgentOpError('access_denied', AGENTS_OFF);
          if (registry.isPaused(record.workKey, record.owner)) throw new AgentOpError('access_denied', PAUSED);
          if (use.changes === true && registry.fresh(record)?.humanBusy === true) throw new AgentOpError('human_busy', HUMAN_BUSY);
          signal.throwIfAborted();
        },
        keyboardQuiet() {
          if (deps.typing?.idleFor(AGENT_LIMITS.typingIdleMs) === false) throw new AgentOpError('human_busy', HUMAN_TYPING);
        },
        lendFocus(release) {
          // Одалживание — одно на операцию (`AgentInput` помнит его по signal): повтор вторую аренду не держит.
          if (lent !== null) {
            release();
            return;
          }
          const unlend = deps.typing?.lend(contents.id, () => control.abort(new AgentOpError('human_busy', HUMAN_KEY))) ?? ((): void => undefined);
          lent = { unlend, release };
        },
      };
      const endWindow = use.window === true ? (deps.window?.begin(contents, record, request) ?? null) : null;
      deps.activity({ webContentsId: contents.id, session: request.label, op: request.op, phase: 'start' });
      try {
        // Только обрыв человека (Stop, пауза, выключатель) отпускает очередь сразу; срок очереди держит её до настоящего конца задачи.
        const aborted = new Promise<never>((_resolve, reject) => {
          control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true });
        });
        // Незавершённая задача после обрыва не должна оставить необработанный отказ.
        const working = task(contents, record, guard);
        working.catch(() => undefined);
        const result = await Promise.race([working, aborted]);
        // Признак перезагрузки забирает только ответ, который дойдёт до агента: после срока очереди он уже получил `timeout`.
        if (revival === undefined || signal.aborted || !revival.takeReloaded(record) || use.created === true) return result;
        return withReloadedNote(result);
      } catch (error) {
        throw pageFailure(record, contents, signal, error);
      } finally {
        running.delete(entry);
        const held = lent;
        const free = (): void => {
          held?.unlend();
          held?.release();
        };
        let returned: Promise<unknown> | null = null;
        // Сбой окна или журнала в конце операции не должен держать общую аренду клавиатуры навсегда (повторная рецензия,
        // minor-1): освобождение назначается во внутреннем finally при любом исходе.
        try {
          endWindow?.();
          // Окно возвращает фокус человеку по `end` и подтверждает это ответом на `focus.id`. До подтверждения (не дольше
          // `focusReturnMs`) нажатие в странице агента всё ещё чужое: оно гасится, а обрывать уже нечего (финальная рецензия
          // m1). Аренда клавиатуры — тогда же: просьба о фокусе следующей операции придёт окну после возврата этой.
          const back = held === null || deps.focusReturned === undefined ? null : randomUUID();
          // Ожидание ставится до `end`: окно может ответить раньше, чем main вернётся сюда.
          returned = back === null || deps.focusReturned === undefined ? null : deps.focusReturned(back);
          deps.activity({ webContentsId: contents.id, session: request.label, op: request.op, phase: 'end', ...(back === null ? {} : { focus: { id: back } }) });
        } finally {
          if (returned === null) free();
          else void returned.then(free, free);
          revival?.finished(record);
        }
      }
    }).finally(() => {
      // Запись живёт, пока идёт вызов: отмена после конца операции ничего не находит, реестр не растёт.
      own.delete(control);
      if (own.size === 0 && cancellable.get(request.opId) === own) cancellable.delete(request.opId);
    });
  }

  return {
    run,
    async access(request, agentId) {
      if (!(await deps.agentsAllowed())) throw new AgentOpError('access_denied', AGENTS_OFF);
      return accessible(request, agentId);
    },
    stopPanel(workKey, owner, reason) {
      const panel = `${workKey}\n${ownerKey(owner)}`;
      for (const entry of [...running]) if (entry.panel === panel) entry.abort(reason);
    },
    stopPage(workKey, pageId, reason) {
      const page = pageKey(workKey, pageId);
      for (const entry of [...running]) if (entry.input && entry.page === page) entry.abort(reason);
    },
    accessChanged(next) {
      allowed = next;
      if (next) return;
      const reason = new AgentOpError('access_denied', AGENTS_OFF);
      for (const entry of [...running]) entry.abort(reason);
    },
    cancel(opId, reason) {
      for (const control of [...(cancellable.get(opId) ?? [])]) control.abort(reason);
    },
  };
}

/** Заметка агенту: страница открыла выбор файла, человеку ничего не показано. */
const FILE_CHOOSER_NOTE =
  'The page opened a file chooser; nothing was shown to the human. Take a browser_snapshot and use browser_action with action upload on the file input.';

/**
 * Окно операции для `createPageRunner` (15b): учёт окна (`agentWindow`) и перехват выбора файла на время окна и хвоста.
 * Перехват включается один раз на окно, а не на каждую операцию, и снимается, когда окно и хвост кончились. Гость агента
 * из тишины клавиатуры человека не исключается: CDP-ввод агента `before-input-event` не порождает (проба D1), и нажатие в
 * его странице до одалживания — человека, одалживание должно его подождать (финальная рецензия m5).
 */
export function createWindowHooks(deps: {
  agentWindow: AgentWindow;
  inspector: Pick<Inspector, 'send' | 'onEvent'>;
  /** Перехват выбора файла включён у гостя всегда (страница сервиса): по концу окна снимается только подписка на заметку. */
  keepFileChooser?: boolean;
}): PageWindowHooks {
  const { agentWindow, inspector } = deps;
  /** Гости с включённым перехватом → отписка от `Page.fileChooserOpened`. */
  const intercepted = new Map<number, () => void>();
  agentWindow.onIdle((id) => {
    const unsubscribe = intercepted.get(id);
    if (unsubscribe === undefined) return;
    intercepted.delete(id);
    unsubscribe();
    if (deps.keepFileChooser === true) return;
    // Гость мог исчезнуть вместе с окном: снимать нечего.
    void Promise.resolve(inspector.send(id, 'Page.setInterceptFileChooserDialog', { enabled: false })).catch(() => undefined);
  });
  return {
    begin(contents, record, request) {
      const id = contents.id;
      const end = agentWindow.begin({
        pageKey: `${record.workKey}\n${record.pageId}`,
        webContentsId: id,
        workKey: record.workKey,
        sessionId: request.ref.sessionId,
        agentId: record.agentId,
      });
      if (!intercepted.has(id)) {
        intercepted.set(id, inspector.onEvent(id, 'Page.fileChooserOpened', () => agentWindow.note(id, FILE_CHOOSER_NOTE)));
        void Promise.resolve(inspector.send(id, 'Page.setInterceptFileChooserDialog', { enabled: true })).catch(() => undefined);
      }
      return end;
    },
  };
}

/**
 * Скачивание во время окна операции агента (или 2 с после) — в папку сессии без диалога, заметка в ответ операции; вне окна
 * `false`, и страж ведёт скачивание как у человека. В `claim` уходит страница-источник (`tN`).
 */
export function routeDownload(
  item: DownloadItem,
  source: Pick<WebContents, 'id'>,
  deps: { agentWindow: Pick<AgentWindow, 'activeFor' | 'note'>; downloads: Pick<AgentDownloads, 'claim'> },
): boolean {
  const owner = deps.agentWindow.activeFor(source.id);
  if (owner === null) return false;
  const record = deps.downloads.claim(item, { workKey: owner.workKey, sessionId: owner.sessionId, tab: owner.agentId });
  // Имя файла задаёт сервер — это данные страницы, а заметка идёт агенту вне ограды: имя и путь — только в огороженном
  // списке `browser_downloads` (финальная рецензия m2).
  deps.agentWindow.note(source.id, `The page started download ${record.id} into ${path.dirname(record.path)}: browser_downloads shows its file name.`);
  return true;
}

export interface FocusBorrower {
  /** Одалживание фокуса для страницы `agentId` — это `borrowFocus` из `createAgentInput`. Бросает `human_busy`, `window_not_connected`, `tab_hidden`, `timeout` (клавиатуру держит другая операция). */
  borrow(agentId: string): (contents: WebContents, guard: InputGuard) => Promise<void>;
  /** Ответ окна на просьбу о фокусе и на `end` с `focus` (фокус вернулся человеку); чужой и поздний id молча игнорируется. */
  focusReady(id: string, ok: boolean): void;
  /** Ждёт, пока окно подтвердит возврат фокуса по `end` с этим id, не дольше `focusReturnMs`; не отказывает. */
  focusReturned(id: string): Promise<void>;
}

/** Аренда по очереди: `acquire` ждёт не дольше `limitMs`, `null` — не дождались; обрыв `signal` — отказ с его причиной. */
interface Lease {
  acquire(signal: AbortSignal, limitMs: number): Promise<(() => void) | null>;
}

function createLease(): Lease {
  let busy = false;
  /** Ждущие по порядку постановки: вызов отдаёт аренду следующему. */
  const waiting: Array<() => void> = [];
  const grant = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiting.shift();
      if (next === undefined) busy = false;
      else next();
    };
  };
  return {
    acquire(signal, limitMs) {
      if (signal.aborted) return Promise.reject(signal.reason as Error);
      if (!busy) {
        busy = true;
        return Promise.resolve(grant());
      }
      return new Promise((resolve, reject) => {
        function leave(): void {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          const at = waiting.indexOf(turn);
          if (at >= 0) waiting.splice(at, 1);
        }
        function turn(): void {
          leave();
          resolve(grant());
        }
        function onAbort(): void {
          leave();
          reject(signal.reason as Error);
        }
        const timer = setTimeout(() => {
          leave();
          resolve(null);
        }, limitMs);
        waiting.push(turn);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/**
 * Одалживание фокуса `<webview>` для ввода агента (путь А, решения владельца 7 и 8): ждём тишину клавиатуры человека,
 * просим окно поставить фокус и ждём его ответ. `ok` не требует видимости: у скрытой страницы, которую человек видел,
 * фокус встаёт; `tab_hidden` — только отказ фокуса. `host.focus()` и `guest.focus()` не зовутся (спайк В4 (2)).
 * Фокус считается одолженным (`guard.lendFocus`, D1) с просьбы окну: окно может поставить его раньше, чем main узнает ответ.
 *
 * Клавиатура окна одна (финальная рецензия B1): две операции ввода сразу (две сессии, комната с двумя агентами, два
 * параллельных `browser_action` одного агента) перекладывали бы фокус друг у друга — шаги одной уходили бы в страницу
 * другой, а возврат фокуса человеку шёл бы по цепочке в страницу агента. Поэтому одалживание берёт аренду (одну на
 * `createFocusBorrower`, а он один на main) до тишины и просьбы окну, ждёт её не дольше `focusMs` и отдаёт в `guard.lendFocus`: runner
 * отпускает её вместе с одолжением.
 */
export function createFocusBorrower(deps: {
  typing: Pick<TypingClock, 'waitIdle'>;
  requestFocus?(contents: WebContents, id: string): boolean;
  focusMs?: number;
  /** Запасной срок подтверждения возврата фокуса; по умолчанию `FOCUS_RETURN_MS`. Тестам — меньше. */
  focusReturnMs?: number;
}): FocusBorrower {
  const focusMs = deps.focusMs ?? AGENT_LIMITS.focusMs;
  const focusReturnMs = deps.focusReturnMs ?? FOCUS_RETURN_MS;
  const pending = new Map<string, (ok: boolean) => void>();
  const keyboard = createLease();

  /** Просьба окну поставить фокус и ожидание ответа не дольше `focusMs`. */
  async function askFocus(agentId: string, contents: WebContents, signal: AbortSignal): Promise<void> {
    const id = randomUUID();
    const answered = new Promise<boolean>((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        pending.delete(id);
        resolve(ok);
      };
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(false), focusMs);
      pending.set(id, done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    let sent = false;
    try {
      sent = deps.requestFocus?.(contents, id) ?? false;
    } catch {
      // Окно закрыто посреди вызова — как будто его нет.
    }
    if (!sent) {
      pending.get(id)?.(false);
      throw new AgentOpError('window_not_connected', "Parley's window is not ready: ask the human to open it.");
    }
    const ok = await answered;
    signal.throwIfAborted();
    if (!ok) throw new AgentOpError('tab_hidden', `Page ${agentId} could not take keyboard focus: ask the human to show the page.`);
  }

  return {
    focusReady(id, ok) {
      pending.get(id)?.(ok);
    },
    focusReturned(id) {
      return new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          pending.delete(id);
          resolve();
        };
        const timer = setTimeout(done, focusReturnMs);
        pending.set(id, done);
      });
    },
    borrow: (agentId) => async (contents, guard) => {
      const { signal } = guard;
      const release = await keyboard.acquire(signal, focusMs);
      if (release === null) throw new AgentOpError('timeout', KEYBOARD_BUSY);
      let handed = false;
      try {
        if (!(await deps.typing.waitIdle(AGENT_LIMITS.typingIdleMs, focusMs, signal))) throw new AgentOpError('human_busy', HUMAN_TYPING);
        signal.throwIfAborted();
        if (guard.lendFocus !== undefined) {
          guard.lendFocus(release);
          handed = true;
        }
        await askFocus(agentId, contents, signal);
      } finally {
        // Аренду не взял runner (отказ до одолжения или вызов без него): она кончается здесь.
        if (!handed) release();
      }
    },
  };
}

/** Адрес, который агент может открыть, и пара `user:pass` из него (если была). Адрес — без учётных данных. */
export interface OpenableTarget {
  href: string;
  credentials: BasicCredentials | null;
}

/**
 * Адрес, который агент может открыть: любой http(s); иначе `null` (`file:`, `javascript:`, `data:` и прочие схемы, не-адрес).
 * Учётные данные `user:pass@` из адреса отделяются: `href` их не содержит (он идёт в окно, раскладку, историю и ответ агенту),
 * а пара возвращается отдельно — её держит только `basic-auth` в памяти main. Фрагмент (#…) остаётся: им бывают маршруты SPA.
 * Читать и управлять можно на любом http(s) (решение владельца 2026-10-20).
 */
export function openableTarget(raw: string): OpenableTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const { credentials } = splitUrlCredentials(parsed.href);
  parsed.username = '';
  parsed.password = '';
  return { href: parsed.href, credentials };
}

/** Адрес из `openableTarget` без пары: учётные данные из него убраны (не доходят ни до окна, ни до агента). */
export function openableHref(raw: string): string | null {
  return openableTarget(raw)?.href ?? null;
}

/**
 * Адрес для `navigate`: абсолютный http(s) как есть, путь от `/` — от адреса страницы; иное (`file:`, `javascript:`, `chrome:`,
 * не-адрес, страница без http(s)-адреса) — `null`. Пара `user:pass@` отделяется, как в `openableTarget`.
 */
export function resolveAgentTarget(raw: string, base: string): OpenableTarget | null {
  const direct = openableTarget(raw);
  if (direct !== null) return direct;
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  try {
    return openableTarget(new URL(raw, base).href);
  } catch {
    return null;
  }
}

export function resolveAgentUrl(raw: string, base: string): string | null {
  return resolveAgentTarget(raw, base)?.href ?? null;
}

/** Размер для окна по аргументам `resize`: пресет (DPR — правило меню), свой размер (не мобильный, DPR текущий или 1) или `fit` (`null`). */
export function agentViewport(args: BrowserAgentArgs<'resize'>, current: ViewportSpec | null): ViewportSpec | null {
  if (args.fit === true) return null;
  if (args.preset !== undefined) return presetSpec(args.preset, args.rotated === true, current);
  return { width: args.width ?? 0, height: args.height ?? 0, mobile: false, dpr: current?.dpr ?? 1 };
}

/** Один и тот же размер: `current` отдаёт спеку как есть, но порядок полей не гарантирован. */
export function sameViewport(a: ViewportSpec | null, b: ViewportSpec | null): boolean {
  if (a === null || b === null) return a === b;
  if ('preset' in a || 'preset' in b) return 'preset' in a && 'preset' in b && a.preset === b.preset && a.rotated === b.rotated && a.dpr === b.dpr;
  return a.width === b.width && a.height === b.height && a.mobile === b.mobile && a.dpr === b.dpr;
}

/** Заголовок страницы для ответа: маска и не длиннее 200 знаков (как в `tabs`). */
export const titleForAgent = (title: string): string => redactSecretsInText(redactUrlsInText(title)).slice(0, 200);

/** Заметка агенту: окно ответило, но страница ещё не появилась в реестре. */
export const NOT_STARTED_NOTE = 'The page has not started yet; call browser_tabs in a moment.';

/**
 * Хозяин для `open` (спека 5.1): с `room` — браузер этой комнаты, если она в `owners`; с `own` — браузер чата сессии;
 * без обоих — браузер комнаты, когда сессия участник ровно одной, иначе браузер чата. Пока браузер чата отдан ссылке
 * (`sharedOwn`), без обоих — он: комнатный живёт в основном профиле и гостю не виден. `own` вместе с `room` схема
 * протокола отвергает раньше, здесь это тоже `bad_request`: проверка у каждой стороны своя.
 */
export function ownerOf(request: BrowserAgentOpEvent, args: BrowserAgentArgs<'open'>, sharedOwn = false): BrowserOwner {
  if (args.own === true && args.room !== undefined) throw new AgentOpError('bad_request', 'Pass either own or room, not both.');
  const rooms = request.owners.flatMap((owner) => (owner.kind === 'room' ? [owner.roomId] : []));
  const own = { kind: 'session', sessionId: request.ref.sessionId } as const;
  if (!request.owners.some((owner) => owner.kind === 'session' && owner.sessionId === own.sessionId)) {
    throw new AgentOpError('access_denied', 'This session has no browser of its own right now.');
  }
  if (args.room !== undefined) {
    if (!rooms.includes(args.room)) {
      throw new AgentOpError('access_denied', `You are not a member of room ${args.room}, so you cannot use its browser. Use own: true for the browser of your own chat.`);
    }
    return { kind: 'room', roomId: args.room };
  }
  if (args.own === true || sharedOwn) return own;
  const [only] = rooms;
  return rooms.length === 1 && only !== undefined ? { kind: 'room', roomId: only } : own;
}

export function createAgentOps(deps: AgentOpsDeps): AgentOps {
  const { pages } = deps;
  const { registry } = pages;
  const runner = createPageRunner({
    registry,
    agentsAllowed: deps.agentsAllowed,
    activity: deps.activity,
    window: createWindowHooks({ agentWindow: deps.agentWindow, inspector: deps.inspector, ...(deps.keepFileChooser === true ? { keepFileChooser: true } : {}) }),
    ...(pages.typing === null ? {} : { typing: pages.typing }),
    ...(pages.focusReturned === null ? {} : { focusReturned: pages.focusReturned }),
    ...(pages.revival === null ? {} : { revival: pages.revival }),
    ...(pages.waits === null ? {} : { waits: pages.waits }),
    ...(deps.opTimeoutMs === undefined ? {} : { opTimeoutMs: deps.opTimeoutMs }),
  });
  const reads = createAgentReads({ inspector: deps.inspector });
  const dom = createAgentDom({ inspector: deps.inspector });
  const settle = createAgentSettle({ inspector: deps.inspector });
  const capture = createAgentCapture({ inspector: deps.inspector, emulation: deps.emulation, registry, dom, saveImage: deps.saveImage, image: deps.image, surface: pages.surface, inGuest: deps.inGuest, ...(deps.guestCallMs === undefined ? {} : { guestCallMs: deps.guestCallMs }), ...(deps.windowHeight === undefined ? {} : { windowHeight: deps.windowHeight }), ...(deps.screenDpr === undefined ? {} : { screenDpr: deps.screenDpr }) });

  /** `navigate`: переход методом `webContents`; загрузку ждёт `withNavigation` до `loadMs`. */
  async function navigateOf(contents: WebContents, record: PageRecord, args: BrowserAgentArgs<'navigate'>, guard: InputGuard): Promise<BrowserAgentNavigateResult> {
    /** Гость сервиса без документа: поднят под этот переход или его первая загрузка ждёт человека. */
    const documentless = (): boolean => {
      const url = contents.getURL();
      return pages.revival !== null && (url === '' || url === 'about:blank');
    };
    /** От чего считать путь с `/`: у гостя без документа — от адреса страницы. */
    const base = (): string => (documentless() ? record.lastUrl : contents.getURL());
    const resolved = args.url === undefined ? null : resolveAgentTarget(args.url, base());
    const target = resolved?.href ?? null;
    if (args.url !== undefined && target === null) {
      throw new AgentOpError('bad_request', 'Only http(s) pages can be opened: pass an absolute URL such as https://example.com/, or a path starting with / on the current site.');
    }
    const notes: string[] = [];
    const failure = { text: null as string | null };
    const history = contents.navigationHistory;
    const act = async (): Promise<void> => {
      guard.check();
      // `reload` у гостя без документа перезагрузил бы пустую страницу и снял бы запрос пароля: грузим адрес страницы. Так
      // же перезагружается страница без гостя и упавшая: гость поднят пустым, и адрес запрашивается один раз.
      const reloading = args.url === undefined && args.back !== true && args.forward !== true;
      const loadOwn = reloading && documentless();
      if (loadOwn && record.lastUrl === '') throw new AgentOpError('tab_not_loaded', pageEmpty(record.agentId));
      const address = target ?? (loadOwn ? record.lastUrl : null);
      if (address !== null) {
        if (resolved?.credentials != null) deps.basicAuth?.remember(contents.id, new URL(address).origin, resolved.credentials);
        // ERR_ABORTED — не ошибка: так отвечает переход, ставший скачиванием. Загрузку ждёт withNavigation, а не обещание.
        contents.loadURL(address).catch((error: unknown) => {
          const text = error instanceof Error ? error.message : String(error);
          if (!/ERR_ABORTED/.test(text)) failure.text = text;
        });
      } else if (args.back === true) {
        if (history.canGoBack()) history.goBack();
        else notes.push('There is no page to go back to.');
      } else if (args.forward === true) {
        if (history.canGoForward()) history.goForward();
        else notes.push('There is no page to go forward to.');
      } else if (args.hard === true) {
        contents.reloadIgnoringCache();
      } else {
        contents.reload();
      }
    };
    const outcome = await withNavigation(contents, act, guard.signal, humanWait(deps.basicAuth, deps.clientCert));
    const auth = pendingAuthHint(deps.basicAuth, contents.id);
    if (auth !== null) notes.push(auth);
    if (deps.clientCert?.isPending(contents.id) === true) notes.push(CLIENT_CERT_HINT);
    if (failure.text !== null) notes.push(`The page failed to load: ${titleForAgent(failure.text)}`);
    // Повторный `loadURL` ждущей страницы нового перехода не начинает, и `withNavigation` счёл бы её загруженной.
    const waiting = (pages.waits?.(contents) ?? null) !== null;
    return {
      tab: args.tab,
      url: urlForAgent(contents.getURL()),
      title: titleForAgent(contents.getTitle()),
      loaded: outcome.loaded && failure.text === null && !waiting,
      notes: [...notes, ...deps.agentWindow.take(`${record.workKey}\n${record.pageId}`)],
    };
  }

  /** `auth`: пара агента — ответом на ждущий запрос страницы, затем конец загрузки. Пару ни ответ, ни отказ не повторяют. */
  async function authOf(contents: WebContents, record: PageRecord, args: BrowserAgentArgs<'auth'>, guard: InputGuard): Promise<BrowserAgentAuthResult> {
    guard.check();
    // Проверка хоста и ответ — без `await` между ними: иначе запрос мог бы смениться, и пара ушла бы другому хосту.
    const asked = deps.basicAuth?.requestOf(contents.id) ?? null;
    const noRequest = `Page ${args.tab} does not ask for HTTP basic auth now: take a browser_snapshot to see what it shows.`;
    if (asked === null) throw new AgentOpError('bad_request', noRequest);
    if (asked.host.toLowerCase() !== args.host.trim().toLowerCase()) {
      throw new AgentOpError('bad_request', `Page ${args.tab} asks for HTTP basic auth for ${asked.host}, not for the host you passed: nothing was sent.`);
    }
    const answered = deps.basicAuth?.answerPending(contents.id, { username: args.username, password: args.password }) ?? null;
    if (answered === null) throw new AgentOpError('bad_request', noRequest);
    const settled = await settleLoad(contents, AGENT_LIMITS.loadMs, guard.signal, humanWait(deps.basicAuth, deps.clientCert));
    const next = deps.basicAuth?.requestOf(contents.id) ?? null;
    const auth = pendingAuthHint(deps.basicAuth, contents.id);
    const cert = deps.clientCert?.isPending(contents.id) === true;
    const waiting = auth !== null || cert;
    return {
      tab: args.tab,
      url: urlForAgent(contents.getURL()),
      title: titleForAgent(contents.getTitle()),
      host: answered.host,
      rejected: next !== null && next.retry && next.host === answered.host && next.isProxy === answered.isProxy,
      loaded: settled && !waiting,
      notes: [
        ...(auth === null ? [] : [auth]),
        ...(cert ? [CLIENT_CERT_HINT] : []),
        ...(!waiting && !settled ? ['The page is still loading.'] : []),
        ...deps.agentWindow.take(`${record.workKey}\n${record.pageId}`),
      ],
    };
  }

  return {
    async run(request) {
      const schema = ARGS[request.op];
      if (schema === undefined) {
        return failure('unsupported', `This window does not know the operation ${String(request.op)}: ask the human to restart Parley.`);
      }
      const parsed = schema.safeParse(request.args ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue === undefined || issue.path.length === 0 ? 'args' : issue.path.map(String).join('.');
        return failure('bad_request', `Invalid arguments for ${request.op}: ${where} — ${issue?.message ?? 'invalid'}.`);
      }
      if (!(await deps.agentsAllowed())) {
        return failure('access_denied', AGENTS_OFF);
      }
      try {
        switch (request.op) {
          case 'open':
            return ok(await pages.open(request, parsed.data as BrowserAgentArgs<'open'>, runner.run));
          case 'tabs':
            return ok(await listTabs(registry, deps, request));
          case 'console': {
            const args = parsed.data as BrowserAgentArgs<'console'>;
            return ok(await runner.run(request, args.tab, async (contents, record) => reads.consoleOf(contents, record, args)));
          }
          case 'network': {
            const args = parsed.data as BrowserAgentArgs<'network'>;
            return ok(await runner.run(request, args.tab, (contents, record) => reads.networkOf(contents, record, args)));
          }
          case 'screenshot': {
            const args = parsed.data as BrowserAgentArgs<'screenshot'>;
            return ok(await runner.run(request, args.tab, (contents, record, guard) => capture.screenshotOf(contents, record, request, args, guard.signal)));
          }
          case 'snapshot': {
            const args = parsed.data as BrowserAgentArgs<'snapshot'>;
            return ok(await runner.run(request, args.tab, async (contents, record) => {
              // Вкладка ждёт логин человека: дерево страницы — пустая заглушка, вместо него — подсказка, сразу.
              const auth = pendingAuthHint(deps.basicAuth, contents.id);
              if (auth !== null) return { tab: args.tab, url: urlForAgent(contents.getURL()), text: auth, refs: 0, truncated: false };
              return dom.snapshotOf(contents, record, args);
            }));
          }
          case 'wait_for': {
            const args = parsed.data as BrowserAgentArgs<'wait_for'>;
            return ok(await runner.run(request, args.tab, (contents, record, guard) => dom.waitFor(contents, record, args, guard.signal)));
          }
          case 'action': {
            const args = parsed.data as BrowserAgentArgs<'action'>;
            // Ввод агента: одалживание фокуса знает страницу (`borrow(agentId)`), поэтому ввод и действия — на вызов.
            const actions = createAgentActions({
              inspector: deps.inspector,
              input: createAgentInput({ inspector: deps.inspector, borrowFocus: pages.focus(args.tab), ...(pages.ready === null ? {} : { ready: pages.ready }) }),
              dom,
              emulation: deps.emulation,
              window: deps.agentWindow,
              activity: deps.activity,
              settle,
              ...(deps.basicAuth === undefined ? {} : { basicAuth: deps.basicAuth }),
              ...(deps.clientCert === undefined ? {} : { clientCert: deps.clientCert }),
              ...(deps.uploadHome === undefined ? {} : { home: deps.uploadHome }),
            });
            return ok(await runner.run(request, args.tab, (contents, record, guard) => actions.actionOf(contents, record, request, args, guard), { changes: true, window: true, seen: true, input: true }));
          }
          case 'navigate': {
            const args = parsed.data as BrowserAgentArgs<'navigate'>;
            const restart: PageRestart = args.back === true || args.forward === true ? 'address' : 'blank';
            return ok(await runner.run(request, args.tab, (contents, record, guard) => navigateOf(contents, record, args, guard), { changes: true, window: true, restart, whileWaiting: true }));
          }
          case 'auth': {
            const args = parsed.data as BrowserAgentArgs<'auth'>;
            return ok(await runner.run(request, args.tab, (contents, record, guard) => authOf(contents, record, args, guard), { changes: true, window: true, whileWaiting: true }));
          }
          case 'resize': {
            const args = parsed.data as BrowserAgentArgs<'resize'>;
            return ok(await runner.run(request, args.tab, (contents, record, guard) => pages.resize(contents, record, args, guard), { changes: true }));
          }
          case 'evaluate': {
            const args = parsed.data as BrowserAgentArgs<'evaluate'>;
            return ok(await runner.run(request, args.tab, (contents, record, guard) => {
              // Ссылка — из текущего снимка страницы; устаревшая — stale_ref до всякого скрипта.
              const element = args.ref === undefined ? null : dom.nodeOf(contents, record, args.ref);
              return deps.scripts.evaluateOf(contents, record.agentId, args, element, guard.signal);
            }, { changes: true, window: true }));
          }
          case 'cookies': {
            const args = parsed.data as BrowserAgentArgs<'cookies'>;
            return ok(await runner.run(request, args.tab, (contents, record) => deps.storage.cookiesOf(contents, record.agentId, args)));
          }
          case 'storage': {
            const args = parsed.data as BrowserAgentArgs<'storage'>;
            return ok(await runner.run(request, args.tab, (contents, record) => deps.storage.storageOf(contents, record.agentId, args)));
          }
          case 'close': {
            const args = parsed.data as BrowserAgentArgs<'close'>;
            return ok(await pages.close(request, args, runner));
          }
          case 'downloads': {
            // Без страницы, как `tabs`: список и папка сессии запроса.
            const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
            return ok({ dir: deps.downloads.dirOf(workKey, request.ref.sessionId), downloads: deps.downloads.list(workKey, request.ref.sessionId), notes: [] } satisfies BrowserAgentDownloadsResult);
          }
          default:
            // Остаётся защитой от операции новее окна.
            return failure('unsupported', `This window does not run ${String(request.op)} yet.`);
        }
      } catch (error) {
        if (error instanceof AgentOpError) return failure(error.code, error.message);
        return failure('unsupported', error instanceof Error ? error.message : String(error));
      }
    },
    openTabResult(requestId, result) {
      pages.window?.openTabResult(requestId, result);
    },
    registerTab(e) {
      pages.window?.registerTab(e);
      // «Pause agents» посреди операции: идущие операции панели обрываются, как при Stop.
      if (e.kind === 'paused' && e.paused) runner.stopPanel(e.workKey, e.owner, new AgentOpError('access_denied', PAUSED));
    },
    captureReady(id) {
      pages.window?.captureReady(id);
    },
    stop(webContentsId) {
      const record = registry.pauseFor(webContentsId);
      if (record !== null) runner.stopPanel(record.workKey, record.owner, new AgentOpError('access_denied', STOPPED));
    },
    focusReady(id, ok) {
      pages.window?.focusReady(id, ok);
    },
    accessChanged(allowed) {
      runner.accessChanged(allowed);
    },
    humanInput(workKey, pageId) {
      runner.stopPage(workKey, pageId, new AgentOpError('human_busy', HUMAN_INPUT));
    },
    pausePanel(workKey, owner) {
      runner.stopPanel(workKey, owner, new AgentOpError('access_denied', PAUSED));
    },
    cancel(opId) {
      // Текст тот же, что у хоста в ответе агенту.
      runner.cancel(opId, new AgentOpError('timeout', 'The agent cancelled the request.'));
    },
  };
}
