/**
 * Подставной `ParleyBridge` для тестов рендерера (кусок 1.10 плана окна: «тесты
 * идут на подставном ParleyBridge»). Настоящего `window.parley` в jsdom нет —
 * этот объект его заменяет: `call` отвечает по заранее заданным обработчикам,
 * `emit*` имитирует события и статус, пришедшие от хоста.
 */

import type { BrowserAuthCancel, BrowserAuthRequest } from '../../shared/basic-auth.js';
import type { BrowserCertCancel, BrowserCertRequest } from '../../shared/client-cert.js';
import type {
  ConsentCard,
  EventData,
  EventName,
  HostNotice,
  MethodName,
  NotificationName,
  Params,
  Result,
  TrustRecord,
} from '@parley/protocol';
import type { AppNote, CloseAnswer, DiagnosticsSaveResult, FocusTarget, ParleyBridge, HostStatus, UpdateCheckResult, UpdateResult, UpdateState } from '../../shared/bridge.js';
import type { DevtoolsBatch, DevtoolsSnapshot, ResponseBody } from '../../shared/browser-devtools.js';
import type {
  AgentActivity,
  AgentResize,
  AgentOpenTab,
  AnnotationPick,
  AnnotationPosition,
  BrowserFavicon,
  BrowserOpenTab,
  ContextInput,
  PageFrame,
  PickResult,
  SavedContext,
  SavedDownload,
  ServicePagesSnapshot,
  ServicePageState,
} from '../../shared/browser-types.js';
import { SCREENSHOT_SLOT, contextLabel } from '../../shared/context-markdown.js';
import type { ActionId } from '../../shared/keybindings.js';
import type {
  DiffFile,
  DirEntry,
  FileChangedEvent,
  FileList,
  FileRoot,
  FileStat,
  GitStatusLetter,
  GrepQuery,
  GrepResult,
  Located,
  TextFile,
  TreeChangedEvent,
} from '../../shared/files-types.js';
import type { WorkLayout } from '../../shared/layout-types.js';
import type { NotesFile } from '../../shared/notes-types.js';
import type { RecipeSaveRequest, RecipeSaveResult } from '../../shared/recipe-save.js';
import type { IpcErrorInfo } from '../../shared/ipc-error.js';
import { rootKey } from '../../shared/work-keys.js';
import type { RemoteCallName, RemoteCalls, RemoteEvent } from '../../shared/remote-types.js';
import type { RelaySetupCallName, RelaySetupCalls, RelaySetupEvent, RelaySetupEventBody } from '../../shared/relay-setup-types.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { DEFAULT_UI, normalizeUi, type UiFile } from '../../shared/ui-types.js';
import type { DownloadProgress, TranscribeResult, VoiceModelId } from '../../shared/voice-types.js';
import type { TtsEngineState } from '../../shared/island.js';

type Handler = (params: never) => unknown;

export interface FakeBridge extends ParleyBridge {
  /** Обработчик `call` для конкретного метода; без него `call` отклоняется. */
  setHandler<M extends MethodName>(
    method: M,
    handler: (params: Params<M>) => Result<M> | Promise<Result<M>>,
  ): void;
  /** Уведомления, отправленные наружу (`notify`), — для проверки, что дошло. */
  readonly notified: Array<{ method: NotificationName; params: unknown }>;
  /** Handler of a `remote.call` (Settings → Remote access); without one the call is rejected. */
  setRemoteHandler<N extends RemoteCallName>(name: N, handler: (params: RemoteCalls[N]['params']) => RemoteCalls[N]['result'] | Promise<RemoteCalls[N]['result']>): void;
  /** Calls of `remote.call` in order. */
  readonly remoteCalls: Array<{ name: RemoteCallName; params: unknown }>;
  emitRemote(event: RemoteEvent): void;
  /** Handler of a `relaySetup.call` (the relay setup wizard); without one the call is rejected. */
  setRelaySetupHandler<N extends RelaySetupCallName>(name: N, handler: (params: RelaySetupCalls[N]['params']) => RelaySetupCalls[N]['result'] | Promise<RelaySetupCalls[N]['result']>): void;
  readonly relaySetupCalls: Array<{ name: RelaySetupCallName; params: unknown }>;
  /** The fake numbers the events (`seq`) like the service does, unless the test gives one. */
  emitRelaySetup(event: RelaySetupEventBody & { seq?: number }): void;
  /** Вызовы `call` — для проверки, что и с какими параметрами позвали. */
  readonly calls: Array<{ method: MethodName; params: unknown }>;
  emit<E extends EventName>(event: E, data: EventData<E>): void;
  emitStatus(status: HostStatus): void;
  /**
   * Методы хоста в статусе connected; null — хост до этапа 3. По умолчанию REQUIRED_METHODS.
   * Заново рассылает статус подписчикам onStatus, как emitStatus.
   */
  setHostMethods(methods: string[] | null): void;
  /** Что вернёт `activitySnapshot` — будто main запомнил эти события до подписки. */
  setActivitySnapshot(entries: Array<EventData<'activity.changed'>>): void;
  /** Что вернёт `noticesSnapshot` — будто main запомнил эти уведомления хоста до подписки. */
  setNoticesSnapshot(entries: HostNotice[]): void;
  emitMenu(id: ActionId): void;
  readonly appNotified: AppNote[];
  /** Клик по уведомлению: событие `app:focus-target` слушателям `onFocusTarget` (кусок 4.3). */
  emitFocusTarget(target: FocusTarget): void;
  /** Отложенная цель main: первый подписчик onFocusTarget получает её сразу, как через app:take-focus-target. */
  setPendingFocusTarget(target: FocusTarget | null): void;
  /** Состояние самообновления изменилось: событие `app:update-state` слушателям `onUpdateState`; оно же — текущее состояние. */
  emitUpdateState(state: UpdateState): void;
  /** Версия окна, которую отдаёт `app.version` (0.2.0); по умолчанию — та же, что у хоста моста: `0.0.0-test`; `null` — несобранное окно. */
  setAppVersion(version: string | null): void;
  /** Ответ `app.checkForUpdates`; по умолчанию `{ kind: 'unavailable' }`. */
  setCheckForUpdatesResult(result: UpdateCheckResult): void;
  /** Текущее состояние без события (`app:get-update-state`): каждый новый подписчик `onUpdateState` получает его сразу. */
  setUpdateState(state: UpdateState): void;
  /** Итог прошлой замены: `takeUpdateResult` отдаёт его один раз, дальше `null`. */
  setUpdateResult(result: UpdateResult | null): void;
  /** Вызовы `downloadUpdate`, `cancelUpdateDownload`, `installUpdate`, `takeUpdateResult` по порядку (все без параметров). */
  readonly updateCalls: Array<'download' | 'cancel' | 'install' | 'takeResult'>;
  readonly badges: number[];
  /** Вызовы `app.reconnect` и `app.restartHost` по порядку (экран «No connection to host», fix-final-b). */
  readonly hostActions: Array<'reconnect' | 'restartHost'>;
  /** Вызовы `app.saveLayout` — для теста тишины 500 мс (кусок 2.2). */
  readonly layoutSaves: Array<{ workKey: string; layout: WorkLayout }>;
  /** Вызовы `app.removeLayout` — работа пропала из снимка (кусок 2.2, тест 6). */
  readonly layoutRemovals: string[];
  /** Вызовы `app.retainLayouts` — первый снимок после `worksLoaded` (кусок 2.2, тест 13). */
  readonly layoutRetains: string[][];
  /** Ответ app.loadNotes этой сессии; по умолчанию { file: { version: 1, notes: [] }, corruptedTo: null } (кусок 8.4a). */
  setNotes(workKey: string, sessionId: string, answer: { file: NotesFile; corruptedTo: string | null } | IpcErrorInfo): void;
  readonly loadNotesCalls: Array<{ workKey: string; sessionId: string }>;
  /** Вызовы `app.saveNotes`; записанное отдаёт и следующий loadNotes той же сессии. */
  readonly savedNotes: Array<{ workKey: string; sessionId: string; notes: NotesFile }>;
  /** Системная тёмность, будто бы её сообщил `nativeTheme.on('updated')` (кусок 1.1). */
  emitAppearance(dark: boolean): void;
  /** Ответ `app.isDark()` — тёмность `nativeTheme` main (раунд main-r2, п. 1). */
  setDark(dark: boolean): void;
  /** Ответ `app.islandActive()` — есть ли окно острова (спека 2026-10-12). */
  setIslandActive(active: boolean): void;
  /** Журнал вызовов `app.titlebarDoubleClick` (кусок 2.3) — по одной записи на вызов. */
  readonly titlebarDoubleClicks: number[];
  /** Журнал вызовов `app.revealWork` (кусок 3.4). */
  readonly revealedWorks: Array<{ projectPath: string; workId: string }>;
  /** Чем ответит следующий `app.revealWork`: ошибка — отказ, `null` — успех. */
  setRevealWorkError(error: unknown): void;
  /** Ответ `files.locate` для пути в работе workKey; по умолчанию `null` на каждый путь (кусок 5.2). */
  setLocated(workKey: string, absPath: string, located: Located | null): void;
  /** Ответ `files.stat` для пути в корне; по умолчанию `null`. */
  setFileStat(root: FileRoot, path: string, stat: FileStat | null): void;
  /** Вызовы `files.locate` — пачки путей, как их отправил рендерер. */
  readonly locateCalls: Array<{ workKey: string; absPaths: string[]; options?: { external?: boolean } }>;
  /** Чем ответит `app.openPath`: `'opened'` (по умолчанию), `'revealed'` или ошибка — отказ. */
  setOpenPathResult(result: 'opened' | 'revealed' | { error: unknown }): void;
  /** Вызовы `app.saveRecipe` и ответ на них (по умолчанию — `saved`). */
  readonly saveRecipeCalls: RecipeSaveRequest[];
  setSaveRecipeAnswer(answer: (request: RecipeSaveRequest) => RecipeSaveResult | Promise<RecipeSaveResult>): void;
  /**
   * Папки с согласием, которые отдаёт `trust.list`, по которым отвечает `trust.check` (точное совпадение строки пути:
   * realpath в тесте не нужен) и из которых убирает `trust.revoke` (спека 2026-10-21, 4.1); по умолчанию пусто.
   * Явный `setHandler('trust.list' | 'trust.check' | 'trust.revoke', …)` сильнее.
   */
  setTrustFolders(folders: TrustRecord[]): void;
  /**
   * Карточки согласий, которые отдаёт `consents.list` (только ждущие); `consents.decide` переводит карточку в
   * `allowed`/`denied` без рассылки — событие тест шлёт сам: `emit('consents.changed', …)`. По умолчанию пусто.
   * Явный `setHandler('consents.list' | 'consents.decide', …)` сильнее.
   */
  setConsentCards(cards: ConsentCard[]): void;
  /** Вызовы `app.saveDiagnostics` и ответ на них (по умолчанию — архив собран, хост ответил); `Error` — отказ. */
  readonly saveDiagnosticsCalls: Array<{ profile: boolean }>;
  setSaveDiagnosticsAnswer(answer: DiagnosticsSaveResult | Error): void;
  /** Вызовы `app.openAssistant` (палитра): по записи на вызов. */
  readonly assistantOpenCalls: string[];
  /** Вызовы `app.assistantShortcutSuspend` (поле записи сочетания): значение аргумента на каждый вызов. */
  readonly assistantShortcutSuspended: boolean[];
  readonly islandShortcutSuspended: boolean[];
  /**
   * Вызовы нейроголоса помощника по порядку: `voices`, `models` и `download:<id модели>`, `cancel:<id>`,
   * `remove:<id>` — с id, который получил мост.
   */
  /** Состояние движка голоса: что отдаёт `app.assistantVoiceState` и событие `onAssistantVoiceState`; по умолчанию `no-key`. */
  setAssistantVoiceState(state: TtsEngineState): void;
  /** Вызовы `app.openPath` и `app.showInFinder`. */
  readonly openedPaths: string[];
  readonly revealedPaths: string[];
  /** Вызовы `app.openExternal` (кусок 5.3). */
  readonly externalOpened: string[];
  /** Вызовы `app.paste` — по записи на вызов (кусок 5.3). */
  readonly pastes: number[];
  /** Ответ app.saveDropImage: путь, null (картинки нет) или отказ — объект с code, как отказы подставного моста (кусок 5.4). */
  setSaveDropImage(answer: string | null | IpcErrorInfo): void;
  readonly saveDropImageCalls: Array<'clipboard'>;
  /** Чем ответит `app.chooseFiles` (диалог вложений поля ввода «Chat»); по умолчанию `[]`. */
  setChosenFiles(paths: string[]): void;
  /**
   * Ответ `app.imageThumbnail` для пути — data-URL; по умолчанию `null` (миниатюры нет, чип без картинки). С `maxPx` —
   * ответ только на запрос такой стороны (просмотр просит 1600), в том числе `null`; без него ответ годится любой
   * стороне, у которой своего ответа нет.
   */
  setThumbnail(path: string, dataUrl: string | null, maxPx?: number): void;
  /** Вызовы `app.imageThumbnail` — пути по порядку. */
  readonly thumbnailCalls: string[];
  /** Те же вызовы со стороной (`undefined` — без неё), по порядку. */
  readonly thumbnailRequests: Array<{ path: string; maxPx: number | undefined }>;
  /** Ответ `files.list`; по умолчанию `[]`. Отказ — объект с code (кусок 7.1a). */
  setDir(root: FileRoot, dir: string, entries: DirEntry[] | IpcErrorInfo): void;
  /** Ответ `files.readText`; по умолчанию отказ `not_found`. */
  setFile(root: FileRoot, path: string, file: TextFile | IpcErrorInfo): void;
  /** Ответ `files.readBytes`; по умолчанию отказ `not_found`. */
  setBytes(root: FileRoot, path: string, bytes: Uint8Array | IpcErrorInfo): void;
  /** Следующий write этого пути ответит conflict с этим mtimeMs; без него — ok с новым mtimeMs. */
  setWriteConflict(root: FileRoot, path: string, mtimeMs: number): void;
  /** Вызовы `files.write`, в том числе ответившие conflict. */
  readonly writes: Array<{ root: FileRoot; path: string; text: string; expectedMtimeMs: number | null }>;
  readonly readTextCalls: Array<{ root: FileRoot; path: string }>;
  /** Вызовы `files.readBytes` (кусок 7.5): превью картинок и PDF читают байты, а не текст. */
  readonly readBytesCalls: Array<{ root: FileRoot; path: string }>;
  /** Ответ `files.lsFiles` корня; по умолчанию пустой и полный. Отказ — объект с code (кусок 7.1b). */
  setLsFiles(root: FileRoot, answer: FileList | IpcErrorInfo): void;
  /** Ответ следующих `files.grep`; по умолчанию пусто. */
  setGrepResult(result: GrepResult | IpcErrorInfo): void;
  /** Ответ `files.gitShow` ревизии и пути; по умолчанию `null`. Отказ — объект с code (кусок 8.3). */
  setGitShow(root: FileRoot, rev: string, path: string, answer: TextFile | null | IpcErrorInfo): void;
  readonly gitShowCalls: Array<{ root: FileRoot; rev: string; path: string }>;
  /** Ответ `files.gitCommitFiles` коммита; по умолчанию `[]`. Отказ — объект с code (кусок 8.3). */
  setCommitFiles(root: FileRoot, hash: string, answer: DiffFile[] | IpcErrorInfo): void;
  readonly gitCommitFilesCalls: Array<{ root: FileRoot; hash: string }>;
  /** Ответ `files.gitStatus` корня; по умолчанию `{}`. */
  setGitStatus(root: FileRoot, status: Record<string, GitStatusLetter>): void;
  /** `watch` корня → отказ `files:watch-failed`. */
  setWatchFails(root: FileRoot): void;
  emitFileChanged(e: FileChangedEvent): void;
  emitTreeChanged(e: TreeChangedEvent): void;
  readonly grepCalls: Array<{ root: FileRoot; query: GrepQuery; signalId: string }>;
  readonly cancelCalls: string[];
  readonly watchCalls: Array<{ root: FileRoot; path: string; id: string }>;
  readonly unwatchCalls: string[];
  readonly lsFilesCalls: FileRoot[];
  readonly gitStatusCalls: FileRoot[];
  /** Вызовы `app.setDirtyBuffers` — число грязных буферов, как его получил бы main (кусок 7.3a). */
  readonly dirtyBufferCounts: number[];
  /** Main отложил закрытие окна: событие `app:confirm-close` слушателям `onConfirmClose`. */
  emitConfirmClose(): void;
  /** Вызовы `app.answerClose`. */
  readonly closeAnswers: CloseAnswer[];
  /** Вызовы `browser.*` по порядку (кусок 9.1). */
  readonly browserCalls: Array<{ method: string; args: unknown[] }>;
  /** window.open страницы: событие `browser:open-tab` слушателям `browser.onOpenTab`. */
  emitBrowserOpenTab(e: BrowserOpenTab): void;
  /** Favicon гостя: событие `browser:favicon` слушателям `browser.onFavicon` (кусок 9.2a). */
  emitFavicon(e: BrowserFavicon): void;
  /** Фокус гостя: событие `browser:focus` слушателям `browser.onFocus` (кусок 9.2b). */
  emitBrowserFocus(e: { webContentsId: number }): void;
  /** Агент просит открыть вкладку: событие `browser:agent-open-tab` слушателям `browser.onAgentOpenTab` (этап B2). */
  emitAgentOpenTab(e: AgentOpenTab): void;
  /** Агент действует на странице: событие `browser:agent-activity` слушателям `browser.onAgentActivity` (этап C). */
  emitAgentActivity(e: AgentActivity): void;
  /** Снимок панелей работы: событие `browser:pages-changed` слушателям `browser.onPagesChanged` (страницы сервиса). */
  emitPagesChanged(snapshot: ServicePagesSnapshot): void;
  /** Состояние страницы сервиса: событие `browser:page-state` слушателям `browser.onPageState`. */
  emitPageState(state: ServicePageState): void;
  /** Кадр зеркала страницы сервиса: событие `browser:page-frame` слушателям `browser.onPageFrame`. */
  emitPageFrame(frame: PageFrame): void;
  /** Скачивание человека сохранено: событие `browser:download-saved` слушателям `browser.onDownloadSaved`. */
  emitDownloadSaved(event: SavedDownload): void;
  /** Агент поменял размер страницы: событие `browser:agent-resize` слушателям `browser.onAgentResize` (этап D). */
  emitAgentResize(e: AgentResize): void;
  /** Страница просит логин и пароль: событие `browser:auth-request` слушателям `browser.onAuthRequest` (basic-auth). */
  emitAuthRequest(e: BrowserAuthRequest): void;
  /** Запрос снят main'ом: событие `browser:auth-cancel` слушателям `browser.onAuthCancel`. */
  emitAuthCancel(e: BrowserAuthCancel): void;
  /** Сайт просит клиентский сертификат: событие `browser:cert-request` слушателям `browser.onCertRequest`. */
  emitCertRequest(e: BrowserCertRequest): void;
  /** Запрос сертификата снят main'ом: событие `browser:cert-cancel` слушателям `browser.onCertCancel`. */
  emitCertCancel(e: BrowserCertCancel): void;
  /** Фокус окна macOS: событие `app:window-focus` слушателям `app.onWindowFocus` (кусок 9.2b). */
  emitWindowFocus(focused: boolean): void;
  /** `ui.json` изменил main (выключатель агентов в меню): событие `app:ui-changed` слушателям `app.onUiChanged`. */
  emitUiChanged(ui: UiFile): void;
  /** Ответ browser.pickStart; по умолчанию null. Отказ — объект с code, как у прочих отказов подставного моста. */
  setPickResult(answer: PickResult | null | IpcErrorInfo): void;
  /** Вызовы `browser.pickStart` и `browser.pickCancel` по порядку (кусок 9.3a). */
  readonly pickCalls: Array<{ method: 'pickStart' | 'pickCancel'; webContentsId: number }>;
  /**
   * Ответ `browser.saveContext`; `null` — по умолчанию: `/fake/drops/context/<вид>-<метка>-<счётчик>.md` и `.png` рядом,
   * если был снимок. Отказ — объект с code.
   */
  setSaveContextResult(answer: SavedContext | IpcErrorInfo | null): void;
  /** Ответы `browser.annotateStart` по очереди; очередь пуста — промис ждёт, как настоящий скрипт ждёт клика. Отказ — объект с code. */
  setAnnotatePicks(picks: Array<AnnotationPick | null | IpcErrorInfo>): void;
  /** Ответ `browser.annotateSync`; `null` — по умолчанию: у каждой метки прямоугольник 0.1, 0.1, 0.2 × 0.05. */
  setAnnotatePositions(positions: AnnotationPosition[] | null): void;
  /** Путь снимка `browser.annotateCapture`; по умолчанию `/fake/drops/annotate.png`. */
  setAnnotateCapture(path: string | null): void;
  /** Ответ browser.devtoolsSnapshot (спека 2026-10-07, 3.5); по умолчанию пустой журнал с capture 'on'. */
  setDevtoolsSnapshot(snapshot: DevtoolsSnapshot): void;
  /** Пачка журнала: событие `browser:devtools` слушателям `browser.onDevtools`. */
  emitDevtools(batch: DevtoolsBatch): void;
  /** Ответ browser.responseBody; по умолчанию null. Отказ — объект с code, как у прочих отказов. */
  setResponseBody(answer: ResponseBody | null | IpcErrorInfo): void;
  /** scale ответа browser.setViewport; по умолчанию 1. */
  setViewportScale(scale: number): void;
  /** Ответ browser.devtoolsReady (спайк 0.1): промис, который тест разрешает сам, или отказ с code; по умолчанию готово. */
  setDevtoolsReady(answer: Promise<void> | IpcErrorInfo): void;
  /** Вызовы `voice.*` по порядку (голосовой ввод). */
  readonly voiceCalls: Array<{ method: string; args: unknown[] }>;
  /** Скачанные модели Whisper: что отдаёт `voice.listModels`. */
  setVoiceModels(ids: VoiceModelId[]): void;
  /** Ответ `voice.transcribe`; по умолчанию `{ text: 'dictated text' }`. */
  setTranscribeResult(result: TranscribeResult): void;
  /** Прогресс скачивания модели: событие слушателям `voice.onProgress`. */
  emitVoiceProgress(progress: DownloadProgress): void;
}

export function createFakeBridge(): FakeBridge {
  const handlers = new Map<MethodName, Handler>();
  let trustFolders: TrustRecord[] = [];
  let consentCards: ConsentCard[] = [];
  /** Ответы без `setHandler`: у остальных методов обработчик обязателен, у согласий на папки хватает списка в памяти. */
  const defaultHandlers: Partial<Record<MethodName, Handler>> = {
    'worktrees.hold': () => ({ ok: true }),
    'trust.list': () => ({ folders: trustFolders.map((record) => ({ ...record })) }),
    'trust.check': (({ folder }: { folder: string }) => ({ trusted: trustFolders.some((record) => record.folder === folder) })) as Handler,
    'trust.grant': (({ folder, by }: { folder: string; by: TrustRecord['by'] }) => {
      const record: TrustRecord = { folder, grantedAt: new Date(0).toISOString(), by };
      trustFolders = [...trustFolders.filter((item) => item.folder !== folder), record];
      return { folder: { ...record } };
    }) as Handler,
    'consents.list': () => ({ items: consentCards.filter((card) => card.state === 'pending').map((card) => ({ ...card })) }),
    'consents.decide': (({ id, decision }: { id: string; decision: 'allow' | 'deny' }) => {
      const card = consentCards.find((item) => item.id === id);
      if (card === undefined) return { applied: false, state: 'denied' };
      if (card.state !== 'pending') return { applied: false, state: card.state };
      card.state = decision === 'allow' ? 'allowed' : 'denied';
      return { applied: true, state: card.state };
    }) as Handler,
    'trust.revoke': (({ folder }: { folder: string }) => {
      const removed = trustFolders.some((record) => record.folder === folder);
      trustFolders = trustFolders.filter((record) => record.folder !== folder);
      return { removed };
    }) as Handler,
  };
  const eventListeners = new Map<EventName, Set<(data: unknown) => void>>();
  const statusListeners = new Set<(status: HostStatus) => void>();
  const menuListeners = new Set<(id: ActionId) => void>();
  const appearanceListeners = new Set<(dark: boolean) => void>();
  let dark = false;
  let islandActive = false;
  const notified: Array<{ method: NotificationName; params: unknown }> = [];
  const calls: Array<{ method: MethodName; params: unknown }> = [];
  const appNotified: AppNote[] = [];
  const focusTargetListeners = new Set<(target: FocusTarget) => void>();
  let pendingFocusTarget: FocusTarget | null = null;
  const updateListeners = new Set<(state: UpdateState) => void>();
  const updateCalls: Array<'download' | 'cancel' | 'install' | 'takeResult'> = [];
  let updateState: UpdateState = { phase: 'idle' };
  let updateResult: UpdateResult | null = null;
  let appVersion: string | null = '0.0.0-test';
  let checkForUpdatesResult: UpdateCheckResult = { kind: 'unavailable' };
  const badges: number[] = [];
  const hostActions: Array<'reconnect' | 'restartHost'> = [];
  const layoutSaves: Array<{ workKey: string; layout: WorkLayout }> = [];
  const layoutRemovals: string[] = [];
  const layoutRetains: string[][] = [];
  const titlebarDoubleClicks: number[] = [];
  const revealedWorks: Array<{ projectPath: string; workId: string }> = [];
  let revealWorkError: unknown = null;
  const located = new Map<string, Located | null>();
  const fileStats = new Map<string, FileStat | null>();
  const locateCalls: Array<{ workKey: string; absPaths: string[]; options?: { external?: boolean } }> = [];
  const saveRecipeCalls: RecipeSaveRequest[] = [];
  let saveRecipeAnswer: (request: RecipeSaveRequest) => RecipeSaveResult | Promise<RecipeSaveResult> = (request) => ({ status: 'saved', id: `project:${request.file}`, opened: true });
  const saveDiagnosticsCalls: Array<{ profile: boolean }> = [];
  const assistantOpenCalls: string[] = [];
  const assistantShortcutSuspended: boolean[] = [];
  const islandShortcutSuspended: boolean[] = [];
  let assistantVoiceState: TtsEngineState = { state: 'no-key' };
  const assistantVoiceStateListeners = new Set<(state: TtsEngineState) => void>();
  let saveDiagnosticsAnswer: DiagnosticsSaveResult | Error = { file: '/Users/test/Downloads/parley-diagnostics-20261016-123456.zip', hostResponded: true };
  let openPathResult: 'opened' | 'revealed' | { error: unknown } = 'opened';
  const openedPaths: string[] = [];
  const revealedPaths: string[] = [];
  const externalOpened: string[] = [];
  const pastes: number[] = [];
  let saveDropImageAnswer: string | null | IpcErrorInfo = null;
  const saveDropImageCalls: Array<'clipboard'> = [];
  let chosenFiles: string[] = [];
  const thumbnails = new Map<string, string | null>();
  /** Ключ ответа: просто путь — для любой стороны, `путь\0сторона` — для запроса этой стороны. */
  const thumbnailKey = (path: string, maxPx: number | undefined): string => (maxPx === undefined ? path : `${path}\0${maxPx}`);
  const thumbnailCalls: string[] = [];
  const thumbnailRequests: Array<{ path: string; maxPx: number | undefined }> = [];
  const dirs = new Map<string, DirEntry[] | IpcErrorInfo>();
  const textFiles = new Map<string, TextFile | IpcErrorInfo>();
  const byteFiles = new Map<string, Uint8Array | IpcErrorInfo>();
  const writeConflicts = new Map<string, number>();
  const writes: Array<{ root: FileRoot; path: string; text: string; expectedMtimeMs: number | null }> = [];
  const readTextCalls: Array<{ root: FileRoot; path: string }> = [];
  const readBytesCalls: Array<{ root: FileRoot; path: string }> = [];
  const lsFilesAnswers = new Map<string, FileList | IpcErrorInfo>();
  let grepAnswer: GrepResult | IpcErrorInfo = { files: [], truncated: false };
  const gitStatuses = new Map<string, Record<string, GitStatusLetter>>();
  const gitShows = new Map<string, TextFile | null | IpcErrorInfo>();
  const gitShowCalls: Array<{ root: FileRoot; rev: string; path: string }> = [];
  const commitFiles = new Map<string, DiffFile[] | IpcErrorInfo>();
  const gitCommitFilesCalls: Array<{ root: FileRoot; hash: string }> = [];
  const watchFails = new Set<string>();
  const changedListeners = new Set<(e: FileChangedEvent) => void>();
  const treeListeners = new Set<(e: TreeChangedEvent) => void>();
  const grepCalls: Array<{ root: FileRoot; query: GrepQuery; signalId: string }> = [];
  const cancelCalls: string[] = [];
  const watchCalls: Array<{ root: FileRoot; path: string; id: string }> = [];
  const unwatchCalls: string[] = [];
  const lsFilesCalls: FileRoot[] = [];
  const gitStatusCalls: FileRoot[] = [];
  const dirtyBufferCounts: number[] = [];
  const confirmCloseListeners = new Set<() => void>();
  const closeAnswers: CloseAnswer[] = [];
  const browserCalls: Array<{ method: string; args: unknown[] }> = [];
  const browserOpenTabListeners = new Set<(e: BrowserOpenTab) => void>();
  const browserFaviconListeners = new Set<(e: BrowserFavicon) => void>();
  const browserFocusListeners = new Set<(e: { webContentsId: number }) => void>();
  const agentOpenTabListeners = new Set<(e: AgentOpenTab) => void>();
  const agentActivityListeners = new Set<(e: AgentActivity) => void>();
  const pagesChangedListeners = new Set<(snapshot: ServicePagesSnapshot) => void>();
  const pageStateListeners = new Set<(state: ServicePageState) => void>();
  const pageFrameListeners = new Set<(frame: PageFrame) => void>();
  const downloadSavedListeners = new Set<(event: SavedDownload) => void>();
  const agentResizeListeners = new Set<(e: AgentResize) => void>();
  const authRequestListeners = new Set<(e: BrowserAuthRequest) => void>();
  const authCancelListeners = new Set<(e: BrowserAuthCancel) => void>();
  const certRequestListeners = new Set<(e: BrowserCertRequest) => void>();
  const certCancelListeners = new Set<(e: BrowserCertCancel) => void>();
  const windowFocusListeners = new Set<(focused: boolean) => void>();
  const uiChangedListeners = new Set<(ui: UiFile) => void>();
  let voiceModels: VoiceModelId[] = [];
  let transcribeResult: TranscribeResult = { text: 'dictated text' };
  const voiceCalls: Array<{ method: string; args: unknown[] }> = [];
  const voiceProgressListeners = new Set<(progress: DownloadProgress) => void>();
  let pickAnswer: PickResult | null | IpcErrorInfo = null;
  const pickCalls: Array<{ method: 'pickStart' | 'pickCancel'; webContentsId: number }> = [];
  let saveContextAnswer: SavedContext | IpcErrorInfo | null = null;
  let savedContexts = 0;
  let annotatePicks: Array<AnnotationPick | null | IpcErrorInfo> = [];
  let annotatePositions: AnnotationPosition[] | null = null;
  let annotateCapturePath: string | null = '/fake/drops/annotate.png';
  let devtoolsSnapshot: DevtoolsSnapshot = { epoch: 0, capture: 'on', console: [], network: [] };
  const devtoolsListeners = new Set<(batch: DevtoolsBatch) => void>();
  let responseBodyAnswer: ResponseBody | null | IpcErrorInfo = null;
  let viewportScale = 1;
  let devtoolsReadyAnswer: Promise<void> | IpcErrorInfo = Promise.resolve();
  let watchSeq = 0;
  /** mtimeMs ответа write: растёт с каждой записью, как на диске. */
  let writeMtimeMs = 1_700_000_000_000;
  const fileKey = (root: FileRoot, path: string): string => `${rootKey(root)}\n${path}`;
  const notFound = (path: string): IpcErrorInfo => ({ code: 'not_found', message: `fake-bridge: no file ${path}` });
  const layouts = new Map<string, WorkLayout>();
  const notesAnswers = new Map<string, { file: NotesFile; corruptedTo: string | null } | IpcErrorInfo>();
  const notesKey = (workKey: string, sessionId: string): string => `${workKey}\0${sessionId}`;
  const loadNotesCalls: Array<{ workKey: string; sessionId: string }> = [];
  const savedNotes: Array<{ workKey: string; sessionId: string; notes: NotesFile }> = [];
  let status: HostStatus = {
    state: 'connected',
    hostVersion: '0.0.0-test',
    methods: [...REQUIRED_METHODS],
  };
  let ui: UiFile = DEFAULT_UI;
  let activitySnapshot: Array<EventData<'activity.changed'>> = [];
  let noticesSnapshot: HostNotice[] = [];

  const remoteHandlers = new Map<string, (params: never) => unknown>();
  const remoteListeners = new Set<(event: RemoteEvent) => void>();
  const remoteCalls: Array<{ name: RemoteCallName; params: unknown }> = [];
  const setupHandlers = new Map<string, (params: never) => unknown>();
  const setupListeners = new Set<(event: RelaySetupEvent) => void>();
  const relaySetupCalls: Array<{ name: RelaySetupCallName; params: unknown }> = [];
  let setupSeq = 0;
  const guestUnavailable = async (): Promise<never> => { throw new Error('No guest handler'); };
  const linkUnavailable = async (): Promise<never> => { throw new Error('No link handler'); };
  const bridge: FakeBridge = {
    link: { create: linkUnavailable, status: linkUnavailable, update: linkUnavailable, close: linkUnavailable, personRights: linkUnavailable, personRemove: linkUnavailable },
    guest: {
      previewStatus: guestUnavailable, previewStart: guestUnavailable, previewStop: guestUnavailable,
      availability: guestUnavailable, create: guestUnavailable, status: guestUnavailable,
      finish: guestUnavailable, resume: guestUnavailable, reopen: guestUnavailable, restart: guestUnavailable, dismiss: guestUnavailable, invite: guestUnavailable, replace: guestUnavailable,
      inviteStatus: guestUnavailable, revoke: guestUnavailable, request: guestUnavailable,
    },
    // P4a: типизированный мост доступен, но fake не запускает renderer sync до P6.
    worksSync: { subscribe: () => () => {}, retry: () => {} },
    setRelaySetupHandler: (name, handler) => {
      setupHandlers.set(name, handler as (params: never) => unknown);
    },
    relaySetupCalls,
    emitRelaySetup: (event) => {
      setupSeq = event.seq ?? setupSeq + 1;
      for (const listener of setupListeners) listener({ ...event, seq: setupSeq });
    },
    relaySetup: {
      call: async (name, params) => {
        relaySetupCalls.push({ name, params });
        const handler = setupHandlers.get(name);
        if (!handler) throw new Error(`no relay setup handler for ${name}`);
        return (await handler(params as never)) as never;
      },
      on: (listener) => {
        setupListeners.add(listener);
        return () => setupListeners.delete(listener);
      },
    },
    setRemoteHandler: (name, handler) => {
      remoteHandlers.set(name, handler as (params: never) => unknown);
    },
    remoteCalls,
    emitRemote: (event) => {
      for (const listener of remoteListeners) listener(event);
    },
    remote: {
      call: async (name, params) => {
        remoteCalls.push({ name, params });
        const handler = remoteHandlers.get(name);
        if (!handler) throw new Error(`no remote handler for ${name}`);
        return (await handler(params as never)) as never;
      },
      on: (listener) => {
        remoteListeners.add(listener);
        return () => remoteListeners.delete(listener);
      },
    },
    locale: () => 'en',
    setHandler: (method, handler) => {
      handlers.set(method, handler as Handler);
    },
    setTrustFolders: (folders) => {
      trustFolders = folders.map((record) => ({ ...record }));
    },
    setConsentCards: (cards) => {
      consentCards = cards.map((card) => ({ ...card }));
    },
    notified,
    calls,
    appNotified,
    badges,
    hostActions,
    layoutSaves,
    layoutRemovals,
    layoutRetains,
    setNotes: (workKey, sessionId, answer) => {
      notesAnswers.set(notesKey(workKey, sessionId), answer);
    },
    loadNotesCalls,
    savedNotes,
    titlebarDoubleClicks,
    revealedWorks,
    setRevealWorkError: (error) => {
      revealWorkError = error;
    },
    setLocated: (workKey, absPath, answer) => {
      located.set(`${workKey}\n${absPath}`, answer);
    },
    setFileStat: (root, path, stat) => {
      fileStats.set(`${rootKey(root)}\n${path}`, stat);
    },
    locateCalls,
    saveRecipeCalls,
    setSaveRecipeAnswer: (answer) => {
      saveRecipeAnswer = answer;
    },
    saveDiagnosticsCalls,
    assistantOpenCalls,
    assistantShortcutSuspended,
    islandShortcutSuspended,
    setSaveDiagnosticsAnswer: (answer) => {
      saveDiagnosticsAnswer = answer;
    },
    setOpenPathResult: (result) => {
      openPathResult = result;
    },
    openedPaths,
    revealedPaths,
    externalOpened,
    pastes,
    setSaveDropImage: (answer) => {
      saveDropImageAnswer = answer;
    },
    saveDropImageCalls,
    setChosenFiles: (paths) => {
      chosenFiles = paths;
    },
    setThumbnail: (path, dataUrl, maxPx) => {
      thumbnails.set(thumbnailKey(path, maxPx), dataUrl);
    },
    thumbnailCalls,
    thumbnailRequests,
    setDir: (root, dir, entries) => {
      dirs.set(fileKey(root, dir), entries);
    },
    setFile: (root, path, file) => {
      textFiles.set(fileKey(root, path), file);
    },
    setBytes: (root, path, bytes) => {
      byteFiles.set(fileKey(root, path), bytes);
    },
    setWriteConflict: (root, path, mtimeMs) => {
      writeConflicts.set(fileKey(root, path), mtimeMs);
    },
    writes,
    readTextCalls,
    readBytesCalls,
    setLsFiles: (root, answer) => {
      lsFilesAnswers.set(rootKey(root), answer);
    },
    setGrepResult: (result) => {
      grepAnswer = result;
    },
    setGitShow: (root, rev, path, answer) => {
      gitShows.set(`${rootKey(root)}\n${rev}\n${path}`, answer);
    },
    gitShowCalls,
    setCommitFiles: (root, hash, answer) => {
      commitFiles.set(`${rootKey(root)}\n${hash}`, answer);
    },
    gitCommitFilesCalls,
    setGitStatus: (root, status) => {
      gitStatuses.set(rootKey(root), status);
    },
    setWatchFails: (root) => {
      watchFails.add(rootKey(root));
    },
    emitFileChanged: (e) => {
      for (const listener of changedListeners) listener(e);
    },
    emitTreeChanged: (e) => {
      for (const listener of treeListeners) listener(e);
    },
    grepCalls,
    cancelCalls,
    watchCalls,
    unwatchCalls,
    lsFilesCalls,
    gitStatusCalls,
    dirtyBufferCounts,
    closeAnswers,
    emitConfirmClose: () => {
      for (const listener of confirmCloseListeners) listener();
    },
    browserCalls,
    emitBrowserOpenTab: (e) => {
      for (const listener of browserOpenTabListeners) listener(e);
    },
    emitFavicon: (e) => {
      for (const listener of browserFaviconListeners) listener(e);
    },
    emitBrowserFocus: (e) => {
      for (const listener of browserFocusListeners) listener(e);
    },
    emitAgentOpenTab: (e) => {
      for (const listener of agentOpenTabListeners) listener(e);
    },
    emitAgentActivity: (e) => {
      for (const listener of agentActivityListeners) listener(e);
    },
    emitPagesChanged: (snapshot) => {
      for (const listener of pagesChangedListeners) listener(snapshot);
    },
    emitPageState: (state) => {
      for (const listener of pageStateListeners) listener(state);
    },
    emitPageFrame: (frame) => {
      for (const listener of pageFrameListeners) listener(frame);
    },
    emitDownloadSaved: (event) => {
      for (const listener of downloadSavedListeners) listener(event);
    },
    emitAuthRequest: (e) => {
      for (const listener of authRequestListeners) listener(e);
    },
    emitCertRequest: (e) => {
      for (const listener of certRequestListeners) listener(e);
    },
    emitCertCancel: (e) => {
      for (const listener of certCancelListeners) listener(e);
    },
    emitAuthCancel: (e) => {
      for (const listener of authCancelListeners) listener(e);
    },
    emitAgentResize: (e) => {
      for (const listener of agentResizeListeners) listener(e);
    },
    emitWindowFocus: (focused) => {
      for (const listener of windowFocusListeners) listener(focused);
    },
    emitUiChanged: (next) => {
      ui = normalizeUi(next);
      for (const listener of uiChangedListeners) listener(next);
    },
    setPickResult: (answer) => {
      pickAnswer = answer;
    },
    pickCalls,
    setSaveContextResult: (answer) => {
      saveContextAnswer = answer;
    },
    setAnnotatePicks: (picks) => {
      annotatePicks = [...picks];
    },
    setAnnotatePositions: (positions) => {
      annotatePositions = positions;
    },
    setAnnotateCapture: (path) => {
      annotateCapturePath = path;
    },
    setDevtoolsSnapshot: (snapshot) => {
      devtoolsSnapshot = snapshot;
    },
    emitDevtools: (batch) => {
      for (const listener of devtoolsListeners) listener(batch);
    },
    setResponseBody: (answer) => {
      responseBodyAnswer = answer;
    },
    setViewportScale: (scale) => {
      viewportScale = scale;
    },
    setDevtoolsReady: (answer) => {
      devtoolsReadyAnswer = answer;
    },
    voice: {
      listModels: async () => {
        voiceCalls.push({ method: 'listModels', args: [] });
        return [...voiceModels];
      },
      downloadModel: async (id) => {
        voiceCalls.push({ method: 'downloadModel', args: [id] });
        if (!voiceModels.includes(id)) voiceModels = [...voiceModels, id];
        return { ok: true };
      },
      cancelDownload: async (id) => {
        voiceCalls.push({ method: 'cancelDownload', args: [id] });
      },
      removeModel: async (id) => {
        voiceCalls.push({ method: 'removeModel', args: [id] });
        voiceModels = voiceModels.filter((model) => model !== id);
      },
      onProgress: (listener) => {
        voiceProgressListeners.add(listener);
        return () => {
          voiceProgressListeners.delete(listener);
        };
      },
      transcribe: async (request) => {
        voiceCalls.push({ method: 'transcribe', args: [request] });
        return transcribeResult;
      },
      micStatus: async () => 'granted',
      requestMic: async () => true,
      openMicSettings: async () => {
        voiceCalls.push({ method: 'openMicSettings', args: [] });
      },
    },
    voiceCalls,
    setVoiceModels: (ids) => {
      voiceModels = [...ids];
    },
    setTranscribeResult: (result) => {
      transcribeResult = result;
    },
    emitVoiceProgress: (progress) => {
      for (const listener of voiceProgressListeners) listener(progress);
    },
    setAssistantVoiceState: (state) => {
      assistantVoiceState = state;
      for (const listener of assistantVoiceStateListeners) listener(state);
    },
    // Безвредные заглушки: поиск ничего не находит, остальное — успех.
    browser: {
      openDevTools: async (webContentsId) => {
        browserCalls.push({ method: 'openDevTools', args: [webContentsId] });
      },
      find: async (webContentsId, text, forward) => {
        browserCalls.push({ method: 'find', args: [webContentsId, text, forward] });
        return { matches: 0, active: 0 };
      },
      stopFind: async (webContentsId) => {
        browserCalls.push({ method: 'stopFind', args: [webContentsId] });
      },
      zoom: async (webContentsId, step) => {
        browserCalls.push({ method: 'zoom', args: [webContentsId, step] });
      },
      clearData: async () => {
        browserCalls.push({ method: 'clearData', args: [] });
      },
      pickStart: async (webContentsId) => {
        pickCalls.push({ method: 'pickStart', webContentsId });
        const answer = pickAnswer;
        if (answer !== null && 'code' in answer) throw answer;
        return answer;
      },
      pickCancel: async (webContentsId) => {
        pickCalls.push({ method: 'pickCancel', webContentsId });
      },
      onOpenTab: (listener) => {
        browserOpenTabListeners.add(listener);
        return () => browserOpenTabListeners.delete(listener);
      },
      onFavicon: (listener) => {
        browserFaviconListeners.add(listener);
        return () => browserFaviconListeners.delete(listener);
      },
      onFocus: (listener) => {
        browserFocusListeners.add(listener);
        return () => browserFocusListeners.delete(listener);
      },
      saveContext: async (input: ContextInput) => {
        browserCalls.push({ method: 'saveContext', args: [input] });
        const answer = saveContextAnswer;
        if (answer !== null && 'code' in answer) throw answer;
        if (answer !== null) return answer;
        savedContexts += 1;
        const base = `/fake/drops/context/${input.kind}-${contextLabel(input.label)}-${savedContexts.toString(16).padStart(4, '0')}`;
        return { mdPath: `${base}.md`, pngPath: input.imagePath === null ? null : `${base}.png` };
      },
      readContext: async (filePath) => {
        browserCalls.push({ method: 'readContext', args: [filePath] });
        return filePath.endsWith('.png')
          ? { mime: 'image/png' as const, data: new Uint8Array([137, 80, 78, 71]) }
          // Как main: вместо пути снимка — слот, и только у видов со снимком.
          : { mime: 'text/plain' as const, data: new TextEncoder().encode(`# context\n${/\/(element|annotations)-/.test(filePath) ? `Screenshot: ${SCREENSHOT_SLOT}\n` : ''}`) };
      },
      annotateStart: async (webContentsId) => {
        browserCalls.push({ method: 'annotateStart', args: [webContentsId] });
        const next = annotatePicks.shift();
        if (next === undefined) return new Promise<AnnotationPick | null>(() => {});
        if (next !== null && 'code' in next) throw next;
        return next;
      },
      annotateCancel: async (webContentsId) => {
        browserCalls.push({ method: 'annotateCancel', args: [webContentsId] });
      },
      annotateSync: async (webContentsId, pins) => {
        browserCalls.push({ method: 'annotateSync', args: [webContentsId, pins] });
        return annotatePositions ?? pins.map(({ n }) => ({ n, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 } }));
      },
      annotateCapture: async (webContentsId) => {
        browserCalls.push({ method: 'annotateCapture', args: [webContentsId] });
        return { path: annotateCapturePath };
      },
      devtoolsSnapshot: async (webContentsId) => {
        browserCalls.push({ method: 'devtoolsSnapshot', args: [webContentsId] });
        return devtoolsSnapshot;
      },
      devtoolsClear: async (webContentsId) => {
        browserCalls.push({ method: 'devtoolsClear', args: [webContentsId] });
      },
      devtoolsReady: async (webContentsId) => {
        browserCalls.push({ method: 'devtoolsReady', args: [webContentsId] });
        const answer = devtoolsReadyAnswer;
        if ('code' in answer) throw answer;
        await answer;
      },
      responseBody: async (webContentsId, requestId) => {
        browserCalls.push({ method: 'responseBody', args: [webContentsId, requestId] });
        const answer = responseBodyAnswer;
        if (answer !== null && 'code' in answer) throw answer;
        return answer;
      },
      onDevtools: (listener) => {
        devtoolsListeners.add(listener);
        return () => devtoolsListeners.delete(listener);
      },
      setViewport: async (webContentsId, spec, area) => {
        browserCalls.push({ method: 'setViewport', args: [webContentsId, spec, area] });
        return { scale: viewportScale };
      },
      onAgentOpenTab: (listener) => {
        agentOpenTabListeners.add(listener);
        return () => agentOpenTabListeners.delete(listener);
      },
      agentOpenTabResult: async (requestId, result) => {
        browserCalls.push({ method: 'agentOpenTabResult', args: [requestId, result] });
      },
      registerTab: async (e) => {
        browserCalls.push({ method: 'registerTab', args: [e] });
      },
      onAgentActivity: (listener) => {
        agentActivityListeners.add(listener);
        return () => agentActivityListeners.delete(listener);
      },
      agentCaptureReady: async (id) => {
        browserCalls.push({ method: 'agentCaptureReady', args: [id] });
      },
      onAgentResize: (listener) => {
        agentResizeListeners.add(listener);
        return () => agentResizeListeners.delete(listener);
      },
      rememberCredentials: async (webContentsId, url) => {
        browserCalls.push({ method: 'rememberCredentials', args: [webContentsId, url] });
      },
      // Не пишется в browserCalls: вызов есть у каждой первой загрузки, и тесты, сверяющие журнал целиком, о нём не знают.
      claimCredentials: async () => undefined,
      onAuthRequest: (listener) => {
        authRequestListeners.add(listener);
        return () => authRequestListeners.delete(listener);
      },
      onAuthCancel: (listener) => {
        authCancelListeners.add(listener);
        return () => authCancelListeners.delete(listener);
      },
      authResponse: async (requestId, credentials) => {
        browserCalls.push({ method: 'authResponse', args: [requestId, credentials] });
      },
      onCertRequest: (listener) => {
        certRequestListeners.add(listener);
        return () => certRequestListeners.delete(listener);
      },
      onCertCancel: (listener) => {
        certCancelListeners.add(listener);
        return () => certCancelListeners.delete(listener);
      },
      certResponse: async (requestId, answer) => {
        browserCalls.push({ method: 'certResponse', args: [requestId, answer] });
      },
      agentStop: async (webContentsId) => {
        browserCalls.push({ method: 'agentStop', args: [webContentsId] });
      },
      agentFocusReady: async (id, ok) => {
        browserCalls.push({ method: 'agentFocusReady', args: [id, ok] });
      },
      // Страницы сервиса: ответы — заглушки выключенного пути, тесты подменяют их сами; события идут через emitPagesChanged / emitPageState.
      servicePages: async () => false,
      pagesOf: async (workKey) => ({ workKey, panels: {} }),
      pageStateOf: async () => {
        throw new Error('unknown browser page');
      },
      onPagesChanged: (listener) => {
        pagesChangedListeners.add(listener);
        return () => pagesChangedListeners.delete(listener);
      },
      onPageState: (listener) => {
        pageStateListeners.add(listener);
        return () => pageStateListeners.delete(listener);
      },
      pageOpen: async () => ({ ok: false, reason: 'unknown' }),
      pageClose: async () => ({ ok: false, reason: 'unknown' }),
      pageCommand: async (workKey, pageId, command) => {
        browserCalls.push({ method: 'pageCommand', args: [workKey, pageId, command] });
        return { ok: false, reason: 'unknown' };
      },
      pagePresent: async (workKey, pageId, size) => {
        browserCalls.push({ method: 'pagePresent', args: [workKey, pageId, size] });
        return { ok: false, reason: 'unknown' };
      },
      pageUnpresent: async (workKey, pageId) => {
        browserCalls.push({ method: 'pageUnpresent', args: [workKey, pageId] });
      },
      pageBusy: async (workKey, pageId, busy) => {
        browserCalls.push({ method: 'pageBusy', args: [workKey, pageId, busy] });
      },
      onPageFrame: (listener) => {
        pageFrameListeners.add(listener);
        return () => pageFrameListeners.delete(listener);
      },
      onDownloadSaved: (listener) => {
        downloadSavedListeners.add(listener);
        return () => downloadSavedListeners.delete(listener);
      },
      pageFrameAck: async (workKey, pageId, seq) => {
        browserCalls.push({ method: 'pageFrameAck', args: [workKey, pageId, seq] });
      },
      pageInput: async (workKey, pageId, events) => {
        browserCalls.push({ method: 'pageInput', args: [workKey, pageId, events] });
      },
      panelPaused: async () => {},
      panelDrop: async () => {},
    },
    files: {
      stat: async (root, paths) => paths.map((path) => fileStats.get(`${rootKey(root)}\n${path}`) ?? null),
      locate: async (workKey, absPaths, options) => {
        locateCalls.push({ workKey, absPaths: [...absPaths], ...(options === undefined ? {} : { options }) });
        return absPaths.map((absPath) => located.get(`${workKey}\n${absPath}`) ?? null);
      },
      list: async (root, dir) => {
        const answer = dirs.get(fileKey(root, dir)) ?? [];
        if (!Array.isArray(answer)) throw answer;
        return answer.map((entry) => ({ ...entry }));
      },
      readText: async (root, path) => {
        readTextCalls.push({ root, path });
        const answer = textFiles.get(fileKey(root, path)) ?? notFound(path);
        if ('code' in answer) throw answer;
        return { ...answer };
      },
      readBytes: async (root, path) => {
        readBytesCalls.push({ root, path });
        const answer = byteFiles.get(fileKey(root, path)) ?? notFound(path);
        if (!(answer instanceof Uint8Array)) throw answer;
        return answer.slice();
      },
      write: async (root, path, text, expectedMtimeMs) => {
        writes.push({ root, path, text, expectedMtimeMs });
        const key = fileKey(root, path);
        const conflict = writeConflicts.get(key);
        if (conflict !== undefined) {
          writeConflicts.delete(key);
          return { ok: false, conflict: { mtimeMs: conflict } };
        }
        writeMtimeMs += 1000;
        return { ok: true, mtimeMs: writeMtimeMs };
      },
      watch: async (root, path) => {
        if (path === '' && watchFails.has(rootKey(root))) {
          throw { code: 'files:watch-failed', message: 'fake-bridge: watch failed' } satisfies IpcErrorInfo;
        }
        watchSeq += 1;
        const id = `watch-${watchSeq}`;
        watchCalls.push({ root, path, id });
        return id;
      },
      unwatch: async (id) => {
        unwatchCalls.push(id);
      },
      onChanged: (listener) => {
        changedListeners.add(listener);
        return () => changedListeners.delete(listener);
      },
      onTreeChanged: (listener) => {
        treeListeners.add(listener);
        return () => treeListeners.delete(listener);
      },
      lsFiles: async (root) => {
        lsFilesCalls.push(root);
        const answer = lsFilesAnswers.get(rootKey(root)) ?? { paths: [], truncated: false };
        if ('code' in answer) throw answer;
        return { paths: [...answer.paths], truncated: answer.truncated };
      },
      grep: async (root, query, signalId) => {
        grepCalls.push({ root, query: { ...query }, signalId });
        const answer = grepAnswer;
        if ('code' in answer) throw answer;
        return structuredClone(answer);
      },
      cancel: async (signalId) => {
        cancelCalls.push(signalId);
      },
      gitShow: async (root, rev, path) => {
        gitShowCalls.push({ root, rev, path });
        const answer = gitShows.get(`${rootKey(root)}\n${rev}\n${path}`) ?? null;
        if (answer !== null && 'code' in answer) throw answer;
        return answer === null ? null : { ...answer };
      },
      gitCommitFiles: async (root, hash) => {
        gitCommitFilesCalls.push({ root, hash });
        const answer = commitFiles.get(`${rootKey(root)}\n${hash}`) ?? [];
        if (!Array.isArray(answer)) throw answer;
        return answer.map((file) => ({ ...file }));
      },
      gitStatus: async (root) => {
        gitStatusCalls.push(root);
        return { ...(gitStatuses.get(rootKey(root)) ?? {}) };
      },
    },

    call: async (method, params) => {
      calls.push({ method, params });
      const handler = handlers.get(method) ?? defaultHandlers[method];
      if (handler === undefined) throw new Error(`fake-bridge: нет обработчика для ${method}`);
      return handler(params as never) as never;
    },
    notify: (method, params) => {
      notified.push({ method, params });
    },
    on: (event, listener) => {
      let set = eventListeners.get(event);
      if (set === undefined) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(listener as (data: unknown) => void);
      return () => eventListeners.get(event)?.delete(listener as (data: unknown) => void);
    },
    onStatus: (listener) => {
      statusListeners.add(listener);
      listener(status);
      return () => statusListeners.delete(listener);
    },
    activitySnapshot: async () => [...activitySnapshot],
    setActivitySnapshot: (entries) => {
      activitySnapshot = [...entries];
    },
    noticesSnapshot: async () => [...noticesSnapshot],
    setNoticesSnapshot: (entries) => {
      noticesSnapshot = [...entries];
    },
    app: {
      openExternal: async (url) => {
        externalOpened.push(url);
      },
      notify: (note) => {
        appNotified.push(note);
      },
      onFocusTarget: (listener) => {
        focusTargetListeners.add(listener);
        if (pendingFocusTarget !== null) {
          const target = pendingFocusTarget;
          pendingFocusTarget = null;
          listener(target);
        }
        return () => focusTargetListeners.delete(listener);
      },
      setBadge: (count) => {
        badges.push(count);
      },
      chooseFolder: async () => null,
      chooseFiles: async () => chosenFiles,
      version: async () => appVersion,
      checkForUpdates: async () => checkForUpdatesResult,
      aboutInfo: async () => ({
        version: '0.0.0-test',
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
        updateChecks: false,
        lastCheck: null,
      }),
      restartHost: async () => {
        hostActions.push('restartHost');
      },
      reconnect: async () => {
        hostActions.push('reconnect');
      },
      loadLayout: async (workKey) => layouts.get(workKey) ?? null,
      saveLayout: async (workKey, layout) => {
        layouts.set(workKey, layout);
        layoutSaves.push({ workKey, layout });
      },
      removeLayout: async (workKey) => {
        layouts.delete(workKey);
        layoutRemovals.push(workKey);
      },
      retainLayouts: async (workKeys) => {
        const keep = new Set(workKeys);
        for (const key of [...layouts.keys()]) {
          if (!keep.has(key)) layouts.delete(key);
        }
        layoutRetains.push([...workKeys]);
      },
      loadUi: async () => ui,
      saveUi: async (patch) => {
        ui = normalizeUi({ ...ui, ...patch });
        return ui;
      },
      openAssistant: () => {
        assistantOpenCalls.push('open');
      },
      assistantShortcut: async () => ({ accelerator: null, ok: true }),
      assistantShortcutSuspend: (on) => {
        assistantShortcutSuspended.push(on);
      },
      islandShortcut: async () => ({ accelerator: 'Control+Alt+I', ok: true }),
      islandShortcutSuspend: (on) => { islandShortcutSuspended.push(on); },
      assistantVoiceState: async () => assistantVoiceState,
      onAssistantVoiceState: (listener) => {
        assistantVoiceStateListeners.add(listener);
        return () => assistantVoiceStateListeners.delete(listener);
      },
      loadNotes: async (workKey, sessionId) => {
        loadNotesCalls.push({ workKey, sessionId });
        const answer = notesAnswers.get(notesKey(workKey, sessionId)) ?? { file: { version: 1, notes: [] }, corruptedTo: null };
        if ('code' in answer) throw answer;
        return structuredClone(answer);
      },
      saveNotes: async (workKey, sessionId, notes) => {
        const copy = structuredClone(notes);
        savedNotes.push({ workKey, sessionId, notes: copy });
        notesAnswers.set(notesKey(workKey, sessionId), { file: structuredClone(copy), corruptedTo: null });
      },
      setAppearance: async (mode) => {
        ui = { ...ui, appearance: mode };
      },
      onAppearance: (listener) => {
        appearanceListeners.add(listener);
        return () => appearanceListeners.delete(listener);
      },
      isDark: () => dark,
      islandActive: () => islandActive,
      reportSessionVisibility: () => {},
      onMenu: (listener) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
      onWindowFocus: (listener) => {
        windowFocusListeners.add(listener);
        return () => windowFocusListeners.delete(listener);
      },
      onUiChanged: (listener) => {
        uiChangedListeners.add(listener);
        return () => uiChangedListeners.delete(listener);
      },
      titlebarDoubleClick: () => {
        titlebarDoubleClicks.push(titlebarDoubleClicks.length);
      },
      openBacklog: async () => ({ opened: true }),
      openDecision: async () => ({ opened: true }),
      openSharedFile: async () => ({ opened: true }),
      parleyMd: async () => ({ exists: true, created: false }),
      saveRecipe: async (request) => {
        saveRecipeCalls.push(request);
        return saveRecipeAnswer(request);
      },
      saveDiagnostics: async (options) => {
        saveDiagnosticsCalls.push(options);
        if (saveDiagnosticsAnswer instanceof Error) throw saveDiagnosticsAnswer;
        return saveDiagnosticsAnswer;
      },
      revealWork: async (projectPath, workId) => {
        revealedWorks.push({ projectPath, workId });
        if (revealWorkError !== null) throw revealWorkError;
      },
      openPath: async (absPath) => {
        openedPaths.push(absPath);
        if (typeof openPathResult === 'object') throw openPathResult.error;
        return openPathResult;
      },
      showInFinder: async (absPath) => {
        revealedPaths.push(absPath);
      },
      paste: () => {
        pastes.push(pastes.length);
      },
      // Подставной путь по имени файла: у `File` jsdom пути на диске нет (кусок 5.4).
      pathForFile: (file) => (file.name === '' ? '' : `/fake/${file.name}`),
      importDropImage: async (path) => path,
      saveDropImage: async (source) => {
        saveDropImageCalls.push(source);
        const answer = saveDropImageAnswer;
        if (answer !== null && typeof answer === 'object') throw answer;
        return answer;
      },
      imageThumbnail: async (path, maxPx) => {
        thumbnailCalls.push(path);
        thumbnailRequests.push({ path, maxPx });
        const sized = thumbnailKey(path, maxPx);
        // Ответ на сторону, в том числе `null`, важнее общего ответа для пути.
        return (thumbnails.has(sized) ? thumbnails.get(sized) : thumbnails.get(path)) ?? null;
      },
      setDirtyBuffers: (count) => {
        dirtyBufferCounts.push(count);
      },
      onConfirmClose: (listener) => {
        confirmCloseListeners.add(listener);
        return () => confirmCloseListeners.delete(listener);
      },
      answerClose: (answer) => {
        closeAnswers.push(answer);
      },
      getUpdateState: async () => updateState,
      onUpdateState: (listener) => {
        updateListeners.add(listener);
        listener(updateState);
        return () => updateListeners.delete(listener);
      },
      downloadUpdate: async () => {
        updateCalls.push('download');
      },
      cancelUpdateDownload: async () => {
        updateCalls.push('cancel');
      },
      installUpdate: async () => {
        updateCalls.push('install');
      },
      takeUpdateResult: async () => {
        updateCalls.push('takeResult');
        const result = updateResult;
        updateResult = null;
        return result;
      },
    },

    emit: (event, data) => {
      for (const listener of eventListeners.get(event) ?? []) listener(data);
    },
    emitStatus: (next) => {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    setHostMethods: (methods) => {
      bridge.emitStatus({ state: 'connected', hostVersion: '0.0.0-test', methods });
    },
    emitMenu: (id) => {
      for (const listener of menuListeners) listener(id);
    },
    emitFocusTarget: (target) => {
      for (const listener of focusTargetListeners) listener(target);
    },
    setPendingFocusTarget: (target) => {
      pendingFocusTarget = target;
    },
    emitUpdateState: (state) => {
      updateState = state;
      for (const listener of updateListeners) listener(state);
    },
    setAppVersion: (version) => {
      appVersion = version;
    },
    setCheckForUpdatesResult: (result) => {
      checkForUpdatesResult = result;
    },
    setUpdateState: (state) => {
      updateState = state;
    },
    setUpdateResult: (result) => {
      updateResult = result;
    },
    updateCalls,
    emitAppearance: (next) => {
      for (const listener of appearanceListeners) listener(next);
    },
    setDark: (next) => {
      dark = next;
    },
    setIslandActive: (next) => {
      islandActive = next;
    },
  };

  return bridge;
}
