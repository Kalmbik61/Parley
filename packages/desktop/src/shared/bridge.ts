import type {
  GuestOwnerParams,
  GuestOwnerResults,
  LinkOwnerParams,
  SessionLinkStatus,
  EventData,
  EventName,
  HostNotice,
  MethodName,
  NotificationName,
  Params,
  Result,
  SessionRef,
  WorksSyncSurfaceBatch,
  WorksSyncSurfaceStatus,
} from '@parley/protocol';
import type { BrowserApi } from './browser-types.js';
import type { AssistantShortcutStatus, SessionVisibilityReport, TtsEngineState } from './island.js';
import type { VoiceApi } from './voice-types.js';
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
  WriteResult,
} from './files-types.js';
import type { ActionId } from './keybindings.js';
import type { WorkLayout } from './layout-types.js';
import type { NotesFile } from './notes-types.js';
import type { RecipeSaveRequest, RecipeSaveResult } from './recipe-save.js';
import type { RemoteCallName, RemoteCalls, RemoteEvent } from './remote-types.js';
import type { RelaySetupCallName, RelaySetupCalls, RelaySetupEvent } from './relay-setup-types.js';
import type { Appearance, UiFile } from './ui-types.js';

/** Результат `app.saveDiagnostics`: путь готового архива и ответил ли хост на запрос снимка (спека диагностики 2026-10-16, A6). */
export interface DiagnosticsSaveResult {
  file: string;
  hostResponded: boolean;
}

/** Состояние связи окна с хостом — источник для диалогов и строки статуса. */
export type HostStatus =
  | { state: 'connecting' }
  /** `methods: null` — хост до этапа 3: ответ `hello` без списка методов (спека 3.2). */
  | { state: 'connected'; hostVersion: string; methods: string[] | null; features?: string[] | null }
  | { state: 'mismatch'; hostVersion: string; liveSessions: number | null }
  | { state: 'disconnected'; reason: string };

/**
 * Куда ведёт клик по уведомлению (спека 3.3, 7.4): вкладка сессии, почты или комнаты.
 * Main шлёт её окну событием `app:focus-target`; окну, которое ещё грузится, — через
 * отложенную (`app:take-focus-target`). У цели-сессии с `cardId` клик открывает сессию в виде «Chat»,
 * прокрученном к этой ждущей карточке (`cardId` — `id` элемента ленты).
 * Явный view:'terminal' меняет и сохранённый вид сессии; с cardId он несовместим.
 */
export type FocusTarget =
  | ({ kind: 'session'; ref: SessionRef } & ({ cardId?: string; view?: never } | { view: 'terminal' | 'chat'; cardId?: never }))
  | { kind: 'mail'; projectPath: string; workId: string }
  | { kind: 'room'; projectPath: string; workId: string; roomId: string };

/** Уведомление macOS (спека 3.3, 7.4): одно на тег — новое закрывает прежнее. */
export interface AppNote {
  title: string;
  body: string;
  tag: string;
  target: FocusTarget;
  silent: boolean;
}

/**
 * Релиз новее запущенной версии, который нашла проверка main (`main/update-check.ts`, V6 плана релиза 0.1.0):
 * `version` — `X.Y.Z` без `v`, `url` — страница релиза на GitHub (`html_url`; main пропускает только https).
 */
export interface UpdateInfo {
  version: string;
  url: string;
}

/** Почему проверка новой версии не ответила. */
export type UpdateCheckFailure =
  | 'network' // нет ответа, обрыв, таймаут, 5xx и прочие не-2xx, кроме ниже
  | 'rate_limited' // 403 или 429: лимит GitHub для запросов без токена
  | 'bad_response'; // ответ пришёл, но не годится: 404, больше предела, не JSON, не стабильный релиз

/** Итог проверки — по кнопке «Check now» или по расписанию. */
export type UpdateCheckResult =
  | { kind: 'current'; latest: string; checkedAt: number } // последний релиз не новее запущенной версии
  | { kind: 'available'; latest: string; checkedAt: number } // есть новее
  | { kind: 'failed'; reason: UpdateCheckFailure; checkedAt: number }
  | { kind: 'unavailable' }; // окно не собрано или PARLEY_UPDATE_CHECK=off

/** Сведения для раздела Settings → About (`app:about-info`). */
export interface AboutInfo {
  /** `app.getVersion()` собранного окна; `null` — разработка (как `appVersion` в `ipc.ts`). */
  version: string | null;
  /** Сборка: короткий SHA (8 знаков), дата коммита `YYYY-MM-DD`, правки отслеживаемых файлов. Нет git — `null`. */
  commit: string | null;
  commitDate: string | null;
  dirty: boolean;
  arch: string; // process.arch
  electron: string; // process.versions.electron
  chrome: string; // process.versions.chrome
  node: string; // process.versions.node
  os: string; // `macOS ${process.getSystemVersion()}`
  /** Путь `.app`; не из `.app` и не собранное окно — `null`. Домашний каталог заменён на `~`. */
  appPath: string | null;
  /** `parleyHome()`; домашний каталог заменён на `~`. */
  dataDir: string;
  /** Проверка возможна вообще: `updateCheckAllowed(env, app.isPackaged)`. */
  updateChecks: boolean;
  /** Последняя завершённая проверка, ручная или по расписанию; `null` — ещё не было. */
  lastCheck: UpdateCheckResult | null;
}

/** Почему попытка самообновления отказала (спека self-update §5.1). */
export type UpdateFailure =
  | 'network' // нет ответа, не 2xx, обрыв, вышло время ожидания
  | 'too_large' // файл больше предела
  | 'checksum' // архива нет в SHA256SUMS.txt или хэш не совпал
  | 'bad_archive' // не распаковался, нет Parley.app, чужая версия или идентификатор, не снялся карантин
  | 'disk' // ошибка записи: каталог загрузки, каталог рядом с приложением, файл сценария
  | 'cannot_replace'; // к моменту установки заменить себя уже нельзя

/** Состояние самообновления; живёт в main, окно получает его событием (спека self-update §5.1). */
export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'available'; version: string; url: string; canInstall: boolean }
  | { phase: 'downloading'; version: string; url: string; received: number; total: number | null }
  | { phase: 'verifying'; version: string; url: string }
  | { phase: 'ready'; version: string; url: string }
  | { phase: 'failed'; version: string; url: string; reason: UpdateFailure };

/** Код отказа в файле итога замены: пять от сценария и `helper` от main (спека self-update §5.5). */
export type UpdateResultFailure =
  | 'still_running'
  | 'no_app'
  | 'swap_failed'
  | 'restore_failed'
  | 'launch_failed'
  | 'helper';

/** Итог замены, прочитанный новым окном при старте. */
export type UpdateResult =
  | { kind: 'updated'; version: string }
  | { kind: 'failed'; version: string; reason: UpdateResultFailure };

/**
 * Ответ окна на `app:confirm-close` (кусок 7.3a): `close` — «Don't save» или «Save all», у
 * которого удались все записи; `cancel` — «Cancel» или ошибка записи, окно остаётся.
 */
export type CloseAnswer = 'close' | 'cancel';

/**
 * Единственный мост между рендерером и хостом. Рендерер не видит ни Node, ни
 * Electron напрямую — только это, отданное прелоадом через `contextBridge`.
 */
/** Локальные bounded-пачки P1; подписка запрашивает coherent replay, не works.list. */
export interface WorksSyncBridge {
  subscribe(batch: (batch: WorksSyncSurfaceBatch) => void | Promise<void>, status: (status: WorksSyncSurfaceStatus) => void): () => void;
  retry(): void;
}

export interface ParleyBridge {
  worksSync: WorksSyncBridge;
  /** Resolved interface language for this launch, available before the first render. */
  locale(): import('@parley/core/i18n').AppLocale;
  /** Local owner RPC only; every method takes the protocol's single request object. */
  guest: {
    previewStatus(params: GuestOwnerParams<'guest.preview.status'>): Promise<GuestOwnerResults['guest.preview.status']>;
    previewStart(params: GuestOwnerParams<'guest.preview.start'>): Promise<GuestOwnerResults['guest.preview.start']>;
    previewStop(params: GuestOwnerParams<'guest.preview.stop'>): Promise<GuestOwnerResults['guest.preview.stop']>;
    availability(params: GuestOwnerParams<'guest.sessions.availability'>): Promise<GuestOwnerResults['guest.sessions.availability']>;
    create(params: GuestOwnerParams<'guest.sessions.create'>): Promise<GuestOwnerResults['guest.sessions.create']>;
    status(params: GuestOwnerParams<'guest.sessions.status'>): Promise<GuestOwnerResults['guest.sessions.status']>;
    resume(params: GuestOwnerParams<'guest.sessions.resume'>): Promise<GuestOwnerResults['guest.sessions.resume']>;
    finish(params: GuestOwnerParams<'guest.sessions.finish'>): Promise<GuestOwnerResults['guest.sessions.finish']>;
    reopen(params: GuestOwnerParams<'guest.sessions.reopen'>): Promise<GuestOwnerResults['guest.sessions.reopen']>;
    restart(params: GuestOwnerParams<'guest.sessions.restart'>): Promise<GuestOwnerResults['guest.sessions.restart']>;
    dismiss(params: GuestOwnerParams<'guest.turns.dismiss'>): Promise<GuestOwnerResults['guest.turns.dismiss']>;
    invite(params: GuestOwnerParams<'guest.invite.create'>): Promise<GuestOwnerResults['guest.invite.create']>;
    replace(params: GuestOwnerParams<'guest.invite.replace'>): Promise<GuestOwnerResults['guest.invite.replace']>;
    inviteStatus(params: GuestOwnerParams<'guest.invite.status'>): Promise<GuestOwnerResults['guest.invite.status']>;
    revoke(params: GuestOwnerParams<'guest.invite.revoke'>): Promise<GuestOwnerResults['guest.invite.revoke']>;
    request(params: GuestOwnerParams<'guest.chat.request'>): Promise<GuestOwnerResults['guest.chat.request']>;
  };
  /** Access to an ordinary session by a link; the desktop owner only. The address holds the link secret. */
  link: {
    create(params: LinkOwnerParams<'link.create'>): Promise<SessionLinkStatus>;
    status(params: LinkOwnerParams<'link.status'>): Promise<SessionLinkStatus>;
    update(params: LinkOwnerParams<'link.update'>): Promise<SessionLinkStatus>;
    close(params: LinkOwnerParams<'link.close'>): Promise<SessionLinkStatus>;
    personRights(params: LinkOwnerParams<'link.person.rights'>): Promise<SessionLinkStatus>;
    personRemove(params: LinkOwnerParams<'link.person.remove'>): Promise<SessionLinkStatus>;
  };
  call<M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>>;
  notify<N extends NotificationName>(method: N, params: Params<N>): void;
  on<E extends EventName>(event: E, listener: (data: EventData<E>) => void): () => void;
  onStatus(listener: (status: HostStatus) => void): () => void;
  /**
   * Последняя активность каждой сессии, которую main видел на текущем
   * подключении, — в том числе повтор хоста после `hello`, пришедший раньше
   * подписки рендерера (`main/host-connection.ts#activitySnapshot`).
   */
  activitySnapshot(): Promise<Array<EventData<'activity.changed'>>>;
  /**
   * Уведомления хоста текущего подключения, в том числе стартовые, которые хост повторяет после `hello` раньше подписки
   * рендерера (`main/host-connection.ts#noticesSnapshot`): от старых к новым, не больше 20.
   */
  noticesSnapshot(): Promise<HostNotice[]>;
  app: {
    /** Desktop-only: main перепроверяет sender/frame и нативное состояние окна. */
    reportSessionVisibility(report: SessionVisibilityReport): void;
    openExternal(url: string): Promise<void>;
    notify(note: AppNote): void;
    /** При подписке отдаёт слушателю отложенную цель: сначала ту, что держит прелоад, иначе из app:take-focus-target. */
    onFocusTarget(listener: (target: FocusTarget) => void): () => void;
    setBadge(count: number): void;
    chooseFolder(): Promise<string | null>;
    /** Диалог выбора файлов для вложений поля ввода «Chat»: пути выбранных, [] — отмена. */
    chooseFiles(): Promise<string[]>;
    /**
     * Версия окна (`app.getVersion()`, 0.2.0): с ней страница сверяет версию хоста — хост другой сборки
     * перезапускают. `null` — окно не собрано (`pnpm dev`, E2E), и сверять нечего.
     */
    version(): Promise<string | null>;
    /** Сведения о сборке и окружении для Settings → About (`app:about-info`). */
    aboutInfo(): Promise<AboutInfo>;
    /** «Check now»: проверка новой версии с итогом; ответ всегда приходит, исключений нет. */
    checkForUpdates(): Promise<UpdateCheckResult>;
    restartHost(): Promise<void>;
    /** «Retry» экрана «No connection to host»: подключение заново, с короткой паузой (fix-final-b). */
    reconnect(): Promise<void>;
    /** Клик мышью по пункту меню (кусок 6.1b): `ActionId` реестра, канал `menu:action` прежний. */
    onMenu(listener: (id: ActionId) => void): () => void;
    /** Фокус окна macOS (BrowserWindow focus/blur): при фокусе в странице DOM-события окна его не показывают. */
    onWindowFocus(listener: (focused: boolean) => void): () => void;
    /** `ui.json` изменил не рендерер (выключатель агентов в меню приложения): main шлёт сохранённый файл целиком. */
    onUiChanged(listener: (ui: UiFile) => void): () => void;
    /**
     * Раскладка работы в `layouts.json` (`main/layout-store.ts`, формат v2 —
     * по одной `WorkLayout` на `workKey`, спека 5.8). Файл пишет не только
     * это окно, поэтому рендерер всё равно проверяет прочитанное
     * (`layout/tree.ts#parseWorkLayout`).
     */
    loadLayout(workKey: string): Promise<WorkLayout | null>;
    saveLayout(workKey: string, layout: WorkLayout): Promise<void>;
    /** Работа исчезла из снимка — стирает её раскладку из `layouts.json` (спека 5.8). */
    removeLayout(workKey: string): Promise<void>;
    /** Первый снимок после старта: раскладки работ, которых в нём нет, стираются (спека 5.8). */
    retainLayouts(workKeys: string[]): Promise<void>;
    /** `ui.json` (кусок 1.1 плана окна, спека 3.4) — хранилище в `main/ui-store.ts`. */
    loadUi(): Promise<UiFile>;
    saveUi(patch: Partial<Omit<UiFile, 'version'>>): Promise<UiFile>;
    /** Палитра открывает помощника на острове (печать, без голоса); окно острова получает `island:assistant-open`. */
    openAssistant(): void;
    /** Глобальный хоткей помощника: какое сочетание держим и удалось ли его занять (настройки показывают отказ). */
    assistantShortcut(): Promise<AssistantShortcutStatus>;
    /** Поле записи сочетания в настройках: `true` — снять глобальный хоткей на время записи, `false` — вернуть. */
    assistantShortcutSuspend(on: boolean): void;
    islandShortcut(): Promise<AssistantShortcutStatus>;
    islandShortcutSuspend(on: boolean): void;
    /** Состояние движка: `no-key` — ключ OpenAI не сохранён. */
    assistantVoiceState(): Promise<TtsEngineState>;
    onAssistantVoiceState(listener: (state: TtsEngineState) => void): () => void;
    /**
     * Заметки к диффу сессии (кусок 8.4a, спека 11.4), `main/notes-store.ts`. Битый файл — пустые
     * заметки, а corruptedTo — имя, под которым его сохранили рядом: путь `notes/` лежит вне корней
     * работы и в окно не уходит (спека 15.2).
     */
    loadNotes(workKey: string, sessionId: string): Promise<{ file: NotesFile; corruptedTo: string | null }>;
    saveNotes(workKey: string, sessionId: string, notes: NotesFile): Promise<void>;
    /** Меняет `nativeTheme.themeSource` в главном процессе и пишет `ui.json` (спека 4.7). */
    setAppearance(mode: Appearance): Promise<void>;
    /** Системная тёмность подхватывается при `nativeTheme.on('updated')` (спека 4.7). */
    onAppearance(listener: (dark: boolean) => void): () => void;
    /**
     * `nativeTheme.shouldUseDarkColors` main — синхронно (`app:is-dark`), чтобы `.dark` встал до
     * первого кадра и на каждой перезагрузке страницы (раунд main-r2, п. 1).
     */
    isDark(): boolean;
    /** Есть ли окно острова (спека 2026-10-12): пока есть, уведомление о запросе с карточкой не шлётся. */
    islandActive(): boolean;
    /** Двойной клик по пустому месту заголовка (кусок 2.3, спека 5.1). */
    titlebarDoubleClick(): void;
    /**
     * «Reveal in Finder» (кусок 3.4): main сверяет работу с `works.list` и показывает
     * папку проекта; незнакомая работа — отказ с кодом `not_found`.
     */
    revealWork(projectPath: string, workId: string): Promise<void>;
    /** Main-only status/exclusive creation in a known project's root. */
    openBacklog: (projectPath: string) => Promise<{ opened: boolean }>;
    /** Main-only: opens one accepted journal revision (`file` is a journal file name, never a path) of a known project. */
    openDecision: (projectPath: string, file: string) => Promise<{ opened: boolean }>;
    /**
     * Main-only: opens one known file of the project's shared state directory (`file` is a path relative to it, such as
     * `memory.md` or `plans/<name>.md`, never absolute) when that directory lives outside the project folder.
     */
    openSharedFile: (projectPath: string, file: string) => Promise<{ opened: boolean }>;
    parleyMd(projectPath: string, create: boolean): Promise<{ exists: boolean; created: boolean }>;
    /** Save as recipe: main пишет только `.parley/recipes/<имя>.md` известного проекта и открывает файл; занятое имя — `exists`. */
    saveRecipe(request: RecipeSaveRequest): Promise<RecipeSaveResult>;
    /**
     * Собирает архив диагностики в Downloads и показывает его в Finder; `profile` — перед сборкой записать 20-секундный
     * профиль CPU хоста. Без ответа хоста архив всё равно собирается (`hostResponded: false`).
     */
    saveDiagnostics(options: { profile: boolean }): Promise<DiagnosticsSaveResult>;
    /**
     * Только внутри корней любой работы; открывается только белый список, остальное
     * показывается в Finder (кусок 5.2, спека 10.8). Вне корней — отказ `files:denied`.
     */
    openPath(absPath: string): Promise<'opened' | 'revealed'>;
    /** Только внутри корней любой работы, иначе отказ `files:denied`; `~` раскрывает main. */
    showInFinder(absPath: string): Promise<void>;
    /**
     * Пункт «Paste» меню терминала (кусок 5.3, спека 8.4). Main: webContents.paste() окна — то же
     * событие paste, что у ⌘V; execCommand('paste') в песочнице не работает.
     */
    paste(): void;
    /**
     * Путь файла на диске, брошенного на терминал (кусок 5.4, спека 8.5): `webUtils.getPathForFile`
     * прелоада — в песочнице рендерер пути `File` не видит. '' — у `File` нет пути (синтетический).
     */
    pathForFile(file: File): string;
    /**
     * Картинка буфера обмена → PNG в `~/.parley/desktop/drops` (кусок 5.4). Источник — только
     * 'clipboard'; null — картинки нет или в буфере есть текст.
     */
    saveDropImage(source: 'clipboard'): Promise<string | null>;
    /** Копия внешнего изображения в drops/: доступна CLI независимо от прав на исходный каталог. */
    importDropImage(absPath: string): Promise<string>;
    /**
     * Миниатюра картинки «Chat» для чипов поля ввода и ленты, для картинок из результатов инструментов и их просмотра
     * (`main/image-thumbnail.ts`): data-URL по длинной стороне не больше `maxPx`. `maxPx` — целое 64–2048, без него и вне
     * пределов main берёт 320. `null` — не картинка (расширение, не обычный файл, больше 20 МБ) или файл не читается.
     * Путь любой: вложения лежат где угодно, не только в корнях работ.
     */
    imageThumbnail(path: string, maxPx?: number): Promise<string | null>;
    /**
     * Число несохранённых буферов редактора → main (`app:dirty-buffers`, кусок 7.3a) при каждом
     * изменении: на закрытии окна и ⌘Q main спрашивает, только если оно больше нуля.
     */
    setDirtyBuffers(count: number): void;
    /** Main отложил закрытие окна или выход (`app:confirm-close`): окно спрашивает и отвечает `answerClose`. */
    onConfirmClose(listener: () => void): () => void;
    /** Ответ на `app:confirm-close` (`app:close-answer`). */
    answerClose(answer: CloseAnswer): void;
    /**
     * Самообновление (спека self-update §5.1). Состояние живёт в main (`app:get-update-state`): окно получает его
     * событием `app:update-state` и по запросу. Подписчик получает текущее состояние сразу, как прежде получал
     * найденное, дальше — каждое изменение (`idle`, если проверка выключена или ничего не найдено). Ни один вызов
     * ниже не принимает версию, адрес или путь: выбранный релиз держит main.
     */
    getUpdateState(): Promise<UpdateState>;
    onUpdateState(listener: (state: UpdateState) => void): () => void;
    /** `available` (с `canInstall`) или `failed` → `downloading`; из прочих состояний — ничего. */
    downloadUpdate(): Promise<void>;
    /** `downloading` и `verifying` → `available` с последней найденной версией. */
    cancelUpdateDownload(): Promise<void>;
    /** `ready` → намерение замены и обычный выход («Restart now»); из прочих состояний — ничего. */
    installUpdate(): Promise<void>;
    /** Итог прошлой замены, прочитанный при старте: отдаётся один раз, дальше `null`. */
    takeUpdateResult(): Promise<UpdateResult | null>;
  };
  /**
   * Settings → Remote access (mobile spec 12): the local control socket of the bridge, through main. The window
   * never goes through the relay. Refusals of the bridge keep their code (`decodeIpcError`: `stale_request`, …).
   */
  remote: {
    call<N extends RemoteCallName>(name: N, params: RemoteCalls[N]['params']): Promise<RemoteCalls[N]['result']>;
    on(listener: (event: RemoteEvent) => void): () => void;
  };
  /** The relay setup wizard over SSH (mobile spec 6.7). Credentials go to main and never come back. */
  relaySetup: {
    call<N extends RelaySetupCallName>(name: N, params: RelaySetupCalls[N]['params']): Promise<RelaySetupCalls[N]['result']>;
    on(listener: (event: RelaySetupEvent) => void): () => void;
  };
  /**
   * Файловый API main (спека 10.7): `stat` и `locate` — с этапа 5, `list`, `readText`,
   * `readBytes` и `write` — с 7.1a, git, поиск и слежение — с 7.1b. Отказы — коды
   * `files:denied`, `files:too-large`, `files:watch-failed`, `not_found`, `bad_request`
   * (`decodeIpcError`).
   */
  files: {
    /** До 200 путей; `null` — пути нет или он вне корня. */
    stat(root: FileRoot, paths: string[]): Promise<Array<FileStat | null>>;
    /**
     * До 200 путей; корень ищется только среди корней работы workKey; `~` раскрывает main.
     * `options.external` (2026-10-31): существующий путь вне корней отдаётся с корнем `external` и абсолютным
     * `relPath` (только чтение); без флага — `null`, как раньше.
     */
    locate(workKey: string, absPaths: string[], options?: { external?: boolean }): Promise<Array<Located | null>>;
    /** dir относительный, '' — корень; без `.git` и каталога состояния (`.parley`, `.harnas`), только файлы, папки и симлинки. */
    list(root: FileRoot, dir: string): Promise<DirEntry[]>;
    /** Больше 20 МБ — `files:too-large`; не обычный файл — `bad_request`. */
    readText(root: FileRoot, path: string): Promise<TextFile>;
    /** limit — 1 байт … 20 МБ, по умолчанию 20 МБ; больше — `files:too-large`. */
    readBytes(root: FileRoot, path: string, limit?: number): Promise<Uint8Array>;
    /** expectedMtimeMs: null — файла быть не должно: создать; уже есть — conflict. */
    write(root: FileRoot, path: string, text: string, expectedMtimeMs: number | null): Promise<WriteResult>;
    /** id подписки; path '' — дерево корня. Не запустилось — `files:watch-failed`. */
    watch(root: FileRoot, path: string): Promise<string>;
    unwatch(id: string): Promise<void>;
    /** Файл подписки изменился: дроссель 100 мс; `deleted` — файла нет. */
    onChanged(listener: (e: FileChangedEvent) => void): () => void;
    /** Пачка раз в 300 мс; rootKey — `shared/work-keys.ts`. */
    onTreeChanged(listener: (e: TreeChangedEvent) => void): () => void;
    /** Для ⌘P: git — отслеживаемые и новые без игнорируемых; не git — обход до 50 000. */
    lsFiles(root: FileRoot): Promise<FileList>;
    /** До 2000 совпадений и 200 файлов; отменён, остановлен по пределу — найденное с truncated. */
    grep(root: FileRoot, query: GrepQuery, signalId: string): Promise<GrepResult>;
    cancel(signalId: string): Promise<void>;
    /** rev — HEAD или 7–40 hex с ^; null — файла или ревизии нет. */
    gitShow(root: FileRoot, rev: string, path: string): Promise<TextFile | null>;
    /** Файлы коммита от первого родителя (у merge-коммита тоже), у корневого — от пустого дерева (8.3). */
    gitCommitFiles(root: FileRoot, hash: string): Promise<DiffFile[]>;
    /** Пути от папки корня; не git — {}. */
    gitStatus(root: FileRoot): Promise<Record<string, GitStatusLetter>>;
  };
  /**
   * Встроенный браузер (кусок 9.1, спека 12.5): main пускает только живого гостя `<webview>`
   * раздела `BROWSER_PARTITION`, иначе отказ `bad_request`.
   */
  browser: BrowserApi;
  /** Голосовой ввод (спека 2026-10-06-voice-input-design.md, 4.2): модели, распознавание, микрофон. */
  voice: VoiceApi;
}

declare global {
  interface Window {
    parley: ParleyBridge;
  }
}
