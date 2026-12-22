import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
  webContents,
} from 'electron';
import type { Menu, WebContents } from 'electron';
import { configPath, envValue, loadConfig, migrateHome, parleyHome, readSecret } from '@parley/core';
import type { AssistantLanguage } from '@parley/core/assistant';
import { SYSTEM_LOCALE_ENV } from '@parley/core/desktop-locale';
import { AGENT_LIMITS, type WorksSnapshot } from '@parley/protocol';
import { appI18n, setAppLocale } from '../shared/app-locale.js';
import { nativeWindowStrings } from '../shared/catalogs/system.js';
import { systemAssistantLanguage } from '../shared/assistant-language.js';
import type { AboutInfo, FocusTarget, UpdateCheckResult, HostStatus, UpdateResult } from '../shared/bridge.js';
import { BROWSER_PARTITION, type AgentActivity } from '../shared/browser-types.js';
import { ISLAND_EVENTS, ttsAvailable, type AssistantOpenRequest, type IslandConfig } from '../shared/island.js';
import { S } from '../shared/strings.js';
import { assistantGender, type UiFile } from '../shared/ui-types.js';
import { createAgentDownloads } from './browser/agent-downloads.js';
import { createAgentScripts } from './browser/agent-evaluate.js';
import { createAgentStorage } from './browser/agent-storage.js';
import { routeDownload, type AgentOps, type AgentOpsDeps } from './browser/agent-ops.js';
import { createWindowAgentOps } from './browser/window-pages.js';
import { createServiceAgentOps, servicePopup } from './browser/service-ops.js';
import { createServicePages, PAGE_SWEEP_MS, pageSize } from './browser/service-pages.js';
import { createGuestPanelProfiles } from './browser/guest-panel-profiles.js';
import { createGuestPanels, type GuestPanels } from './browser/guest-panel.js';
import { workKey as workKeyOf } from '../shared/work-keys.js';
import type { BrowserOwner } from '../shared/layout-types.js';
import { createGuestPresenter } from './browser/guest-presenter.js';
import { createGuestScreencast } from './browser/guest-screencast.js';
import { ownerKey } from '../shared/browser-panels.js';
import { createHumanInput } from './browser/agent-input.js';
import { createHumanFiles, routeHumanDownload } from './browser/human-files.js';
import { createPageMirror } from './browser/page-mirror.js';
import { createPagePresenter } from './browser/page-presenter.js';
import { createPageHost, electronShell, eventTarget } from './browser/page-host.js';
import { DISPLAY_P3_PROFILE, tagJpeg } from './browser/frame-color.js';
import { createPageFeed, type PageFeed } from './browser/page-feed.js';
import { createHumanPages } from './browser/human-pages.js';
import { desktopPagesPath, openPageStore } from './browser/page-store.js';
import { createAgentWindow } from './browser/agent-window.js';
import { createTypingClock } from './browser/human-typing.js';
import { createAnnotate } from './browser/annotate.js';
import { contextDir, saveContextFile } from './browser/context-files.js';
import { createDesignMode, PICK_WORLD_ID } from './browser/design-mode.js';
import { createEmulation } from './browser/emulation.js';
import { fetchFavicon } from './browser/favicon.js';
import guestAnnotateScript from './browser/guest-annotate.js?raw';
import guestDomScript from './browser/guest-dom.js?raw';
import guestPickScript from './browser/guest-pick.js?raw';
import { installBrowserGuard, promptDownload } from './browser/guard.js';
import { createBasicAuth } from './browser/basic-auth.js';
import { createCertChoiceStore, createClientCert, humanWait } from './browser/client-cert.js';
import { createInspector, forwardBatches } from './browser/inspector.js';
import { saveDiagnostics } from './diagnostics/bundle.js';
import { AGENT_SHOT_MAX_AGE_MS, AGENT_SHOT_PREFIX, cleanupDrops, cleanupDropsTree, DropTooLargeError, dropsDir, MAX_DROP_IMAGE_BYTES, saveImage } from './drops.js';
import { createGitRunner, isProjectWorktree } from './files/git-api.js';
import createGrepWorker from './files/grep-worker?nodeWorker';
import { registerFilesIpc } from './files/ipc.js';
import { answerBrowserAgentOps, HostConnection } from './host-connection.js';
import { hostPaths, resolveHostEntry, resolveNodeBin, spawnHost } from './host-launcher.js';
import { imageThumbnail } from './image-thumbnail.js';
import { bindWorksSyncWindow, forwardAppearanceToWindow, forwardHostToPages, registerIpc } from './ipc.js';
import { bindHostWorksSync } from './works-sync.js';
import { quietExpectedIpcRefusals } from './ipc-quiet.js';
import { forwardGuestShortcuts } from './guest-shortcuts.js';
import { createAssistantShortcut } from './assistant/shortcut.js';
import { createOpenAiTtsService } from './assistant/openai-tts.js';
import { createFakeTtsService } from './assistant/tts.js';
import { createIslandShortcut } from './island/shortcut.js';
import { registerIslandIpc } from './island/ipc.js';
import { createNotchProbe } from './island/notch-probe.js';
import type { DisplayLike, IslandPlacement, NotchGeometry } from './island/placement.js';
import { createIslandController, islandWindowOptions } from './island/window.js';
import { createSessionVisibility } from './island/visibility.js';
import { createLayoutStore, desktopLayoutsPath } from './layout-store.js';
import { AGENTS_MENU_ID, createAppMenu } from './menu.js';
import { guardAppQuit, quitQuestion } from './quit-guard.js';
import { createQuitIntent } from './quit-intent.js';
import { createNotesStore } from './notes-store.js';
import {
  createLoggedNotification,
  createNotifier,
  createPendingFocusTarget,
  type LoggedNotification,
  type NotificationLike,
} from './notifications.js';
import { createLinkSleepBlocker } from './sleep-blocker.js';
import { createRootsRegistry, createSyncRootsRegistry, worktreeRootPolicy, type RootsRegistry, type RootsSource } from './roots.js';
import { captureShellEnv } from './shell-env.js';
import { testSwitches } from './test-switches.js';
import { createUiStore, desktopUiPath } from './ui-store.js';
import { createRemoteLauncher, bridgeEntryVersion, bridgePaths, resolveBridgeEntry } from './remote-launcher.js';
import { createRemoteService, registerRemoteIpc } from './remote-ipc.js';
import { createGuestBrowserLink } from './guest-browser-link.js';
import { createPhoneActionNotifier } from './phone-actions.js';
import { createAppRelaySetup, fakeSshModulePath, loadFakeSsh, registerRelaySetupIpc } from './relay-setup/ipc.js';
import { loadPreviewImages } from './relay-setup/preview.js';
import { BUILD_INFO, tildify } from './build-info.js';
import { bundleOf } from './update-target.js';
import { createUpdateChecker, updateCheckAllowed } from './update-check.js';
import { spawnRun, systemClock } from './update-download.js';
import {
  createReplaceTarget,
  createUpdateInstaller,
  nodeInstallerFs,
  replaceBundle,
  systemReplaceEnv,
  type SwapIntent,
} from './update-installer.js';
import { isProcessAlive, nodeStartupFs, runUpdateStartup } from './update-startup.js';
import { userDataDir } from './user-data.js';
import { assistantSettingsOf, createAssistantMirror, hostExtraEnv } from './assistant-mirror.js';
import { isFileSync, resolveEngine } from './voice/engine.js';
import { registerVoiceIpc } from './voice/ipc.js';
import { MIC_SETTINGS_URL, normalizeMicStatus } from './voice/mic.js';
import { createModelStore, freeBytes, removeLegacyTtsDir, voiceModelsDir } from './voice/models.js';
import { createFakeVoiceServices, createVoiceServices } from './voice/services.js';
import { killRunningEngines, removeStaleRecordings } from './voice/transcribe.js';
import { createMainWindow, guardNavigation, guardWindowClose, titlebarDoubleClickAction, trackLoadedWindow } from './window.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));

/** Скриншоты в `drops/` живут 7 суток (план, «Числа»). */
const DROPS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Картинка 1×1 для E2E (`PARLEY_DROPS=fake`): тест не трогает настоящий буфер обмена
 * человека — ни читать его, ни писать в него (решение контролёра 5.4).
 */
const FAKE_DROP_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * PNG картинки из буфера обмена; null — картинки нет. `clipboard` Electron 44 — асинхронный,
 * по образцу W3C (`read()` и `ClipboardItem.types`), `readImage` в нём больше нет. Картинку
 * не в PNG (TIFF скриншота macOS) пересобирает `nativeImage`.
 */
async function clipboardPng(): Promise<Buffer | null> {
  for (const item of await clipboard.read()) {
    const type = item.types.includes('image/png') ? 'image/png' : item.types.find((name) => name.startsWith('image/'));
    if (type === undefined) continue;
    const blob = await item.getType(type);
    if (!(blob instanceof Blob)) continue;
    // Огромную картинку не грузим в память целиком: отказ до arrayBuffer. PNG после
    // пересборки nativeImage проверит сам saveImage.
    if (blob.size > MAX_DROP_IMAGE_BYTES) throw new DropTooLargeError(blob.size);
    const bytes = Buffer.from(await blob.arrayBuffer());
    if (type === 'image/png') return bytes;
    const image = nativeImage.createFromBuffer(bytes);
    if (!image.isEmpty()) return image.toPNG();
  }
  return null;
}

// Ожидаемый отказ канала (неверная регулярка поиска и т. п.) — ответ окну, а не сбой main:
// Electron не печатает его в stderr (fix-lane-post, п. 4).
quietExpectedIpcRefusals(console);

// Тестовые переключатели E2E — только в неупакованном окне или при PARLEY_E2E=1 (ревью M5).
const switches = testSwitches(process.env, app.isPackaged);

// userData окна ставится здесь, на верхнем уровне, — до лока одного экземпляра и до первой сессии Chromium.
// При своём доме (тесты, второй дом: задан `PARLEY_HOME` или прежний `HARNAS_HOME`) у окна свой
// userData: лок одного экземпляра тогда привязан к дому так же, как хост, и чужой дом его не
// держит. Дом окно берёт только из core (`parleyHome`), переменных не читает само.
// Без своего дома userData закреплён (R7): Electron считает его от имени пакета, а оно сменилось, и без закрепления
// окно открыло бы пустой `@parley/desktop` вместо данных человека в `@harnas/desktop` (`user-data.ts`).
const explicitHome = envValue(process.env, 'HOME') !== undefined;
if (explicitHome) {
  app.setPath('userData', path.join(parleyHome(), 'desktop', 'electron'));
} else {
  app.setPath('userData', userDataDir(switches.appData ?? app.getPath('appData')));
}

// E2E (`PARLEY_DOWNLOADS=log`): диалог сохранения загрузок браузера подменён журналом main, а папка
// загрузок — в доме теста: настоящий диалог не встаёт на экране человека, его Downloads не трогаются.
const logDownloads = switches.downloads;
if (logDownloads && explicitHome) {
  app.setPath('downloads', path.join(parleyHome(), 'desktop', 'downloads'));
}

// Второй экземпляр не поднимает второй хост: фокусирует живое окно или
// пересоздаёт закрытое на macOS через уже готовую связь.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let openMainWindow: (() => BrowserWindow) | null = null;

  const focusMainWindow = (): void => {
    if (mainWindow === null || mainWindow.isDestroyed()) {
      // Пока асинхронный старт не закончен, первое окно создаст он сам.
      mainWindow = openMainWindow?.() ?? null;
    }
    const window = mainWindow;
    if (window === null) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };

  app.on('second-instance', focusMainWindow);

  app.whenReady().then(async () => {
    // Открытому из Finder окну launchd отдаёт урезанное окружение: без `~/.local/bin` и nvm хост не найдёт
    // ни `claude`, ни `codex`, а прокси, `CLAUDE_CONFIG_DIR` и `PARLEY_*` (прежние `HARNAS_*` тоже) из rc-файлов человека не придут
    // вовсе. Окружение login-оболочки снимается один раз, до хоста, и уходит в хост окружением его запуска,
    // в поиск `node`, git и конфиг; агенты наследуют его от хоста.
    // E2E (`PARLEY_LOGIN_SHELL=skip`): оболочку человека с её rc-файлами не зовём, окружение — то, с которым
    // запущен тест; разбор настоящего вывода оболочки держат тесты `shell-env.test.ts` с заглушкой в файле.
    const shellEnv = await captureShellEnv({ skip: switches.loginShell });
    if (shellEnv.warning) {
      console.warn(`[parley] captureShellEnv: ${shellEnv.warning}`);
    }

    // Перенос дома `~/.harnas` → `~/.parley` (R6) — до поиска и запуска хоста: пути хоста считаются от дома, и окно
    // сперва решает, какой из двух домов настоящий. Заданный дом (у окна или в окружении оболочки, с которым
    // стартует хост) не переносится; живой хост старого дома, блокировка записи и живая сессия в проекте из
    // индекса (и та, что поднята из терминала) — тоже: окно подключится к старому дому, как раньше, а перенос
    // повторится при следующем запуске.
    const homeMigration = await migrateHome({ env: explicitHome ? process.env : shellEnv.env });
    if (homeMigration.status === 'moved') {
      console.info(`[parley] home moved: ${homeMigration.from} -> ${homeMigration.to}`);
    } else if (homeMigration.reason !== 'no-legacy' && homeMigration.reason !== 'explicit-home') {
      const detail = homeMigration.detail === undefined ? '' : `: ${homeMigration.detail}`;
      console.warn(`[parley] home not moved (${homeMigration.reason}${detail}): ${homeMigration.from}`);
    }

    // Самообновление (спека self-update §5.6): итог замены, каталоги подготовки и загрузок — до создания окон и только
    // там, где заменить себя можно (§5.2). Ответ `lockf` старту не нужен. Итог отдаётся окну один раз (`takeResult`).
    const updatesDir = path.join(parleyHome(), 'desktop', 'updates');
    const replaceEnv = systemReplaceEnv({ packaged: app.isPackaged, exePath: () => app.getPath('exe'), updatesDir });
    let startupResult: UpdateResult | null = null;
    const startupBundle = replaceBundle(replaceEnv);
    if (startupBundle !== null) {
      startupResult = runUpdateStartup({
        bundle: startupBundle,
        version: app.getVersion(),
        pid: process.pid,
        isAlive: isProcessAlive,
        downloadsDir: updatesDir,
        fs: nodeStartupFs,
        log: (message, error) => console.warn(`[parley] ${message}`, error ?? ''),
      });
    }
    // Читаем выбор после переноса дома и до запуска хоста, меню и обоих окон.
    const systemLocale = app.getPreferredSystemLanguages()[0] ?? app.getLocale();
    const uiStore = createUiStore(desktopUiPath(), { systemLocale });
    const ui = await uiStore.load();
    const locale = ui.locale;
    setAppLocale(locale);
    ipcMain.on('app:locale', (event) => {
      event.returnValue = locale;
    });
    nativeTheme.themeSource = ui.appearance;

    const paths = hostPaths();
    const connection = new HostConnection({
      paths,
      env: shellEnv.env,
      worksSync: true,
      // Процесс хоста — соединению: пока он жив, второй не запускается (раунд lane-r4).
      spawn: async () => {
        // Собранное окно запускает хост своим встроенным node 22 (`Resources/node`), разработка и сборка
        // без него — node из PATH login-shell. Бинарь Electron не годится: хост — обычный node-процесс.
        const nodeBin = await resolveNodeBin(shellEnv.env, {
          packaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
        });
        if (nodeBin === null) {
          const reason = S.connection.reasonNodeNotFound;
          console.error(`[parley] ${reason}`);
          connection.reportUnavailable(reason);
          return null;
        }
        try {
          const entry = resolveHostEntry({
            packaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
          });
          // Пути движка Whisper (бинарник и модель VAD) — для ответов хоста из Telegram (голос).
          const engine = resolveEngine({
            isPackaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
            devDir: path.resolve(dirname, '../../build/whisper', `darwin-${process.arch}`),
            pathEnv: shellEnv.env.PATH,
            isFile: isFileSync,
          });
          return spawnHost({
            env: { ...shellEnv.env, ...hostExtraEnv({ engine }), [SYSTEM_LOCALE_ENV]: systemLocale },
            entry,
            nodeBin,
            stderrFile: path.join(paths.dir, 'host.err'),
          });
        } catch (err) {
          console.error('[parley] failed to start host', err);
          return null;
        }
      },
    });

    const worksBinding = bindHostWorksSync(connection);

    // A link to a session works only while this Mac is awake. A Host without works sync pushes changes only, so its
    // list is also read on every connection.
    const holdSleep = createLinkSleepBlocker(powerSaveBlocker);
    worksBinding?.sync.onCommit(change => holdSleep(change.complete));
    connection.onEvent((message) => {
      if (!worksBinding?.supported && message.event === 'works.changed') holdSleep(message.data as WorksSnapshot);
    });
    connection.onStatus((status) => {
      if (status.state !== 'connected' || worksBinding?.supported) return;
      void (connection.call('works.list', {}) as Promise<WorksSnapshot>).then(holdSleep, (error: unknown) => console.warn('[parley] works.list for sleep', error));
    });

    // Операции агента над браузером (спека браузера 2026-10-07, 3.7; этап B2). Подписка — до первого подключения: операция,
    // пришедшая, пока окно поднимается, получает внятный отказ, а не тайм-аут хоста.
    let agentOps: AgentOps | null = null;
    answerBrowserAgentOps(connection, async (event) =>
      agentOps === null
        ? { ok: false, error: { code: 'window_not_connected', message: nativeWindowStrings[appI18n.locale].windowStarting } }
        : agentOps.run(event),
      (opId) => agentOps?.cancel(opId),
    );

    try {
      await connection.connect();
    } catch (err) {
      console.error('[parley] failed to connect to host', err);
    }

    // Выход из приложения (Dock → «Завершить», ⌘Q, меню) гасит хост со всеми сессиями; закрытие окна — нет.
    // Вопрос — системный диалог без родительского окна: на `will-quit` окон уже нет. Тестовый режим — по-старому.
    // Намерение «Restart now» (спека self-update §5.4): живёт только на повторах этого же выхода. `before-quit` без
    // отметки «свой вызов» (⌘Q, меню, Dock) сбрасывает его; свои — клик и три повтора сторожей ниже.
    const quitIntent = createQuitIntent<SwapIntent>();
    app.on('before-quit', () => quitIntent.onBeforeQuit());
    const quitGuard = guardAppQuit(app, {
      liveSessions: () => connection.liveSessions(),
      ask: async (count) => {
        const question = quitQuestion(count);
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message: question.message,
          detail: question.detail,
          buttons: question.buttons,
          defaultId: 0,
          cancelId: 1,
        });
        return response === 0 ? 'stop' : 'cancel';
      },
      stopHost: async () => {
        // Поставленные записи списка страниц сервиса доходят до диска раньше конца выхода; без переключателя хранилища нет.
        try {
          await pageStore?.flushed();
        } catch {
          // Хранилище ещё не создано (выход раньше его объявления ниже): записывать нечего. Сама запись не отклоняется.
        }
        // Идущая загрузка или распаковка обновления отменяется до конца выхода: дочерний `ditto` не должен пережить
        // main (спека self-update §13, п. 14). Не бросает и ждёт не дольше 5 с; `try` — только на выход до того, как
        // установщик создан ниже: он не должен оставить хост живым.
        try {
          await updateInstaller.stopForQuit();
        } catch {
          // Установщика ещё нет: отменять нечего.
        }
        await connection.stopHost();
      },
      onCancel: focusMainWindow,
      keepHost: switches.dialogs,
      log: (line) => console.warn(`[parley] ${line}`),
      retryQuit: (quit) => quitIntent.ownQuit(quit),
    });
    // Перезагрузка или выключение системы — без вопроса (событие есть на macOS и Linux): хост гасится сразу.
    // Типы Electron объявляют слушатель без аргумента, а само событие отменяемое: задерживаем выключение, пока гасится хост.
    powerMonitor.on('shutdown', (event?: { preventDefault(): void }) => {
      event?.preventDefault();
      // Выключение системы посреди выхода «Restart now» не должно запустить сценарий: `app.quit()` во время идущего
      // выхода `before-quit` не порождает, и намерение сбрасывается здесь (спека self-update §5.4).
      quitIntent.clear();
      quitGuard.systemShutdown();
      app.quit();
    });

    const preloadPath = path.join(dirname, '../preload/index.js');
    const indexHtmlPath = path.join(dirname, '../renderer/index.html');
    const islandPreloadPath = path.join(dirname, '../preload/island.js');
    const islandHtmlPath = path.join(dirname, '../renderer/island.html');

    // Флаги окна из `search` (`location.search` рендерера читает их сама, `main/window.ts`
    // просто грузит файл с готовой строкой запроса): `renderer=dom` — E2E читают текст
    // экрана терминала, им нужен DOM-рендер xterm вместо WebGL.
    const searchFlags = [
      envValue(process.env, 'TERMINAL_RENDERER') === 'dom' ? 'renderer=dom' : null,
      'worksSync=1',
    ].filter((flag): flag is string => flag !== null);

    // Нативные вопросы main в E2E — в журнал (`globalThis.__parleyDialogs`), ответ «ждать».
    const logDialogs = switches.dialogs;
    const dialogLog: string[] = [];
    if (logDialogs) (globalThis as { __parleyDialogs?: string[] }).__parleyDialogs = dialogLog;

    // Окна, у которых был did-finish-load: только им событие `app:focus-target` дойдёт —
    // раньше прелоад ещё не слушает. Перезагрузка страницы снимает признак до нового конца, загрузка <webview> — нет
    // (`trackLoadedWindow`).
    const loadedWindows = new WeakSet<BrowserWindow>();
    const pendingFocusTarget = createPendingFocusTarget();
    // Вопрос о несохранённых буферах при закрытии окна и ⌘Q (кусок 7.3a) — по окну-отправителю.
    const closeGuards = new WeakMap<WebContents, ReturnType<typeof guardWindowClose>>();
    let sessionVisibility: ReturnType<typeof createSessionVisibility> | null = null;

    const openWindow = (): BrowserWindow => {
      const window = createMainWindow({
        dark: nativeTheme.shouldUseDarkColors,
        preloadPath,
        indexHtmlPath,
        ...(searchFlags.length > 0 ? { search: searchFlags.join('&') } : {}),
      });
      // Раньше did-finish-load слать события в это окно бессмысленно и вредно:
      // прелоад ещё может не успеть навесить свои `ipcRenderer.on` (первая,
      // самая важная навигация — с about:blank на наш index.html), и самое
      // первое сообщение (обычно «хост подключён») уйдёт в пустоту. Статус хоста —
      // каждой загрузке: после перезагрузки страница иначе осталась бы на «Connecting…».
      forwardHostToPages(connection, window);
      if (worksBinding !== null) bindWorksSyncWindow(ipcMain, window, worksBinding.sync, false, () => connection.retryMailRecovery());
      // Тишина клавиатуры человека (15b): нажатия в окне Parley; гости подписываются в адаптере стража.
      typing.track(window.webContents);
      window.webContents.once('did-finish-load', () => {
        forwardAppearanceToWindow(nativeTheme, window);
      });
      trackLoadedWindow(window, loadedWindows);
      sessionVisibility?.track(window);
      const closeGuard = guardWindowClose(window, app, {
        retryQuit: (quit) => quitIntent.ownQuit(quit),
        askUnresponsive: async () => {
          // E2E (`PARLEY_DIALOGS=log`): настоящий системный диалог на экране человека не встаёт.
          if (logDialogs) {
            dialogLog.push('unresponsive');
            return 'wait';
          }
          const { response } = await dialog.showMessageBox(window, {
            type: 'warning',
            message: S.files.unresponsive,
            buttons: [S.files.quitAnyway, S.files.wait],
            defaultId: 1,
            cancelId: 1,
          });
          return response === 0 ? 'quit' : 'wait';
        },
      });
      closeGuards.set(window.webContents, closeGuard);
      // Новая страница — по did-navigate, а не did-start-loading: тот приходит и перед
      // перезагрузкой, которую потом отменит вопрос о правках (fix-7.3 п. 4б), и сбросил бы счёт.
      window.webContents.on('did-navigate', () => {
        closeGuard.reset();
        service?.presenter.reset();
      });
      window.webContents.on('render-process-gone', () => {
        closeGuard.reset();
        service?.presenter.reset();
      });
      window.on('closed', () => {
        closeGuard.dispose();
        service?.presenter.reset();
        if (mainWindow === window) mainWindow = null;
        // Вне macOS приложение выходит по `window-all-closed`, а оно не приходит, пока живы скрытые окна страниц сервиса.
        if (process.platform !== 'darwin') service?.pages.prune(() => false);
      });
      // Фокус окна macOS (кусок 9.2b, спека 7.2): при фокусе в странице <webview> уход в другое
      // приложение DOM окна не показывает, а focus и blur WebContents при смене окон не приходят.
      const sendWindowFocus = (focused: boolean): void => {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('app:window-focus', focused);
      };
      window.on('focus', () => sendWindowFocus(true));
      window.on('blur', () => sendWindowFocus(false));
      return window;
    };

    // Клетка встроенного браузера (кусок 9.1, спека 12.2) — до первого окна: его
    // web-contents-created приходит внутри new BrowserWindow, а session.fromPartition до ready бросает.
    const browserSession = session.fromPartition(BROWSER_PARTITION);
    // Журнал загрузок E2E; ответ «диалога» тест кладёт в `__parleySaveAnswer`: путь или null — «Отмена».
    const downloadLog: Array<{ filename: string; url: string }> = [];
    const testGlobals = globalThis as { __parleyDownloads?: typeof downloadLog; __parleySaveAnswer?: string | null };
    if (logDownloads) testGlobals.__parleyDownloads = downloadLog;
    // Журнал консоли и сети вкладок браузера (спека 2026-10-07-browser-devtools-agent-design.md, 3.3): инспектор CDP на
    // каждого гостя — до стража, тот подключает гостя на web-contents-created. Пачки — окну-хозяину гостя. Создаётся
    // до выбора элемента: Select берёт у него снимок, роль и React (спека 3.8).
    const inspector = createInspector({ fromId: (id) => webContents.fromId(id) ?? null });
    // HTTP basic-auth гостей: пара из адреса — только память; запрос логина идёт окну-хозяину гостя (страж подписывает гостя).
    // Запросы страниц сервиса окну-хозяину не уходят (его нет): отвечать на них вправе только главное окно.
    const mainContents = () => mainWindow?.webContents ?? null;
    // Получатель событий гостя: у `<webview>` — окно-хозяин, у страницы сервиса — главное окно. `service` создаётся ниже,
    // позже `forwardBatches`: замыкание читает его при вызове; без страниц сервиса получатель прежний, `hostWebContents`.
    const eventTargetOf = (guest: WebContents): WebContents | null =>
      service === null
        ? (guest.hostWebContents ?? null)
        : eventTarget(guest, { isServicePage: (id) => service.host.isServicePage(id), mainWindow: mainContents });
    forwardBatches(inspector, (id) => webContents.fromId(id) ?? null, eventTargetOf);
    const basicAuth = createBasicAuth({ mainWindow: mainContents });
    // Клиентский сертификат гостей (SSO с mTLS): выбирает человек в слое над вкладкой; с галочкой выбор лежит в файле
    // (отпечаток по `хост:порт`), без неё его помнит сам Chromium до выхода. Страж подписывает гостя и передаёт модулю событие.
    const certChoices = createCertChoiceStore({ file: path.join(parleyHome(), 'desktop', 'browser-client-certs.json') });
    void certChoices.load();
    const clientCert = createClientCert({
      isGuest: (contents) => contents.getType() === 'webview' && contents.session === browserSession,
      store: certChoices,
      log: (line) => console.info('[parley] client certificate', JSON.stringify(line)),
      mainWindow: mainContents,
    });
    const typing = createTypingClock();
    const emulation = createEmulation({ inspector });
    // Значок страницы — сессией раздела браузера, а не окна: куки и прокси — страницы, а не приложения.
    const pageFavicon = (iconUrl: string, pageUrl: string): Promise<string | null> =>
      fetchFavicon(iconUrl, pageUrl, (url, init) => browserSession.fetch(url, init));
    // Страницы агента в main (план 2026-12-11-browser-service-pages, задача 1.5b) — по умолчанию; прежний путь только по
    // тестовому `PARLEY_SERVICE_PAGES=0`. Хранилище открывается до первого окна: импорт из раскладок идёт раньше, чем окно начнёт
    // их переписывать. Не открылось — на этот запуск остаются вкладки окна.
    const pageStore = switches.servicePages
      ? await openPageStore({
          file: desktopPagesPath(),
          layoutsFile: desktopLayoutsPath(),
          onWriteError: (error) => console.error('[parley] failed to save browser pages', error),
        }).catch((error: unknown) => {
          console.error('[parley] failed to open browser pages, agents keep using the window tabs', error);
          return null;
        })
      : null;
    // Окно операции агента, скачивания агента и тишина клавиатуры человека (15b): до стража, он их читает. Окно операции —
    // и до страниц сервиса: по нему решается, добавить ли страницу по `window.open`.
    const agentWindow = createAgentWindow();
    const serviceOf = (store: NonNullable<typeof pageStore>) => {
      // Выбор файла человеком на странице сервиса: системный диалог поверх главного окна; окна нет — не показываем.
      const humanFiles = createHumanFiles({
        inspector,
        pick: async (multiple) => {
          const window = mainWindow;
          if (window === null || window.isDestroyed()) return null;
          const result = await dialog.showOpenDialog(window, { properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'] });
          return result.canceled ? null : result.filePaths;
        },
      });
      inspector.onDestroyed((id) => humanFiles.forget(id));
      const host = createPageHost({
        shell: electronShell,
        inspector,
        basicAuth,
        clientCert,
        fetchFavicon: pageFavicon,
        fileChooser: (contents, params) => humanFiles.fileChooser(contents, params),
      });
      // Лента создаётся после реестра: замыкание `changed` читает её при вызове.
      let feed: PageFeed | null = null;
      // Гостевая сессия и сессия с общим браузером по ссылке получают в панели свой непостоянный профиль; признаки — из
      // карт хоста.
      const profiles = createGuestPanelProfiles({
        store,
        snapshot: () => worksBinding.snapshotForLookup(),
        closing: (workKey, sessionId) => {
          for (const page of store.panels(workKey)[ownerKey({ kind: 'session', sessionId })]?.pages ?? []) pages.unload(workKey, page.id);
          // Отложенных страниц в панели уже нет: их гостей находит `prune`.
          pages.prune();
        },
      });
      worksBinding.sync.onCommit(() => void profiles.reconcile());
      connection.onEvent((message) => {
        if (!worksBinding.supported && message.event === 'works.changed') void profiles.reconcile();
      });
      // Первый снимок мог прийти до подписки: панель, отданную под ссылку до перезапуска, сверяют и без изменения карт.
      void profiles.reconcile();
      // Popup страницы, которую смотрит приглашённый участник, достаётся ему; остальные — агенту, как прежде.
      let panels: GuestPanels | null = null;
      const agentPopup = servicePopup({ store, agentWindow });
      const popup: typeof agentPopup = (record, url) => {
        if (panels?.popup(record, url) !== true) agentPopup(record, url);
      };
      const pages = createServicePages({ store, host, profiles, emulation, basicAuth, humanWait: humanWait(basicAuth, clientCert), popup, changed: (record) => feed?.changed(record), agentSeen: (workKey) => feed?.agentSeen(workKey) });
      feed = createPageFeed({ store, pages, basicAuth, clientCert });
      setInterval(() => {
        try {
          pages.sweep();
        } catch (error) {
          console.warn('[parley] sweepServicePages', error);
        }
      }, PAGE_SWEEP_MS).unref();
      // События — только текущему главному окну. Окна нет — событие пропадает: окно спросит снимок при создании.
      const send = (channel: string, payload: unknown): void => {
        const contents = mainContents();
        if (contents !== null && !contents.isDestroyed()) contents.send(channel, payload);
      };
      const human = createHumanPages({ store, pages, basicAuth, emulation });
      // Кадры CDP приходят числами цветового пространства дисплея: на дисплее P3 они метятся его профилем. Файл
      // читается при первой надобности и один раз; `undefined` — ещё не читали.
      let p3Profile: Uint8Array | null | undefined;
      const displayProfile = (): Uint8Array | null => {
        if (p3Profile === undefined) {
          try {
            p3Profile = readFileSync(DISPLAY_P3_PROFILE);
          } catch (error) {
            console.warn('[parley] failed to read the display colour profile', error);
            p3Profile = null;
          }
        }
        return p3Profile;
      };
      // Зеркало показанных страниц: кадры и ввод человека. Исполнитель операций агента создаётся ниже: `acted` читает
      // `agentOps` при вызове, как `eventTargetOf` читает `service`.
      const mirror = createPageMirror({ inspector, profile: (id) => (host.wideGamut(id) ? displayProfile() : null) });
      const humanInput = createHumanInput({
        inspector,
        viewSize: (contents) => {
          const record = pages.recordOf(contents.id);
          const stored = record === null ? null : store.page(record.workKey, record.pageId);
          return stored === null ? null : pageSize(stored.page);
        },
        fitOf: (id) => emulation.fitOf(id),
        acted: (contents) => {
          humanFiles.acted(contents.id);
          const record = pages.recordOf(contents.id);
          if (record !== null) agentOps?.humanInput(record.workKey, record.pageId);
        },
      });
      const scaleFactor = (): number => {
        const window = mainWindow;
        return window === null || window.isDestroyed() ? 1 : screen.getDisplayMatching(window.getBounds()).scaleFactor;
      };
      const presenter = createPagePresenter({
        mirror,
        input: humanInput,
        page: (workKey, pageId) => {
          const record = pages.record(workKey, pageId);
          const stored = store.page(workKey, pageId);
          if (record === null || stored === null) return null;
          return { guest: pages.live(record), size: pageSize(stored.page), area: stored.page.size ?? pageSize(stored.page) };
        },
        scaleFactor,
        send: (frame) => send('browser:page-frame', frame),
        unpresent: (workKey, pageId) => human.unpresent(workKey, pageId),
      });
      feed.subscribe({
        pages: (snapshot) => {
          send('browser:pages-changed', snapshot);
          presenter.sync(snapshot.workKey);
        },
        state: (state) => {
          send('browser:page-state', state);
          presenter.sync(state.workKey, state.pageId);
        },
      });
      panels = createGuestPanels({ store, pages, human, feed, profiles, screenDpr: scaleFactor });
      return {
        store, host, pages, profiles, feed, human, presenter, humanFiles, send, panels,
        tag: (id: number, jpeg: Buffer): Buffer => {
          const icc = host.wideGamut(id) ? displayProfile() : null;
          return icc === null ? jpeg : (tagJpeg(jpeg, icc) as Buffer);
        },
      };
    };
    const service = pageStore === null ? null : serviceOf(pageStore);
    const agentDownloads = createAgentDownloads({ root: path.join(parleyHome(), 'desktop', 'agent-downloads') });
    // Снимок элемента Design Mode (кусок 9.3a) — в drops/, как скриншоты из буфера (5.4). Создаётся до
    // стража: загрузка из гостя снимает его выбор (fix-9b).
    const designMode = createDesignMode({
      fromId: (id) => webContents.fromId(id) ?? null,
      saveImage: (png) => saveImage({ png, dir: dropsDir() }),
      // Помощники DOM (guest-dom.js, по Orca) — в той же строке перед скриптом выбора: значение строки — промис выбора.
      guestScript: `${guestDomScript}\n${guestPickScript}`,
      inspector,
    });
    // Аннотации (этап B, спека браузера 4.7): снимок видимой части с метками — в drops/, как у выбора.
    const annotate = createAnnotate({
      fromId: (id) => webContents.fromId(id) ?? null,
      saveImage: (png) => saveImage({ png, dir: dropsDir() }),
      // Помощники DOM (guest-dom.js) — в той же строке перед скриптом меток, как у выбора (задача 2).
      guestScript: `${guestDomScript}\n${guestAnnotateScript}`,
      inspector,
    });
    // Журнал снят вместе с гостем — размер его вкладки тоже.
    inspector.onDestroyed((id) => emulation.forget(id));
    installBrowserGuard({
      app,
      // К моменту will-attach-webview mainWindow уже присвоен — и у окна, пересозданного на activate.
      isMainWindow: (contents) => contents === mainWindow?.webContents,
      session: browserSession,
      // Окну-хозяину открывателя; куда встаёт вкладка — решает окно (9.2b).
      openTab: (e) => {
        webContents.fromId(e.openerWebContentsId)?.hostWebContents?.send('browser:open-tab', e);
      },
      // hostWebContents читается в момент нажатия: окно пересоздаётся на activate, ссылка устарела бы.
      forwardShortcuts: (contents) => {
        const untrack = typing.track(contents);
        const unforward = forwardGuestShortcuts(contents, (id) => contents.hostWebContents?.send('menu:action', id));
        return () => {
          untrack();
          unforward();
        };
      },
      // Пока у гостя окно операции агента, его `focus` (одолженный или от CDP-клика) активную вкладку не меняет (M1).
      agentFocus: (id) => agentWindow.activeFor(id) !== null,
      download: (item, source) => {
        designMode.downloadStarted(source.id);
        // Скачивание в окне операции агента — в папку его сессии без диалога; остальные — диалог человека.
        if (routeDownload(item, source, { agentWindow, downloads: agentDownloads })) return;
        // Диалог сохранения сделал бы скрытое окно страницы сервиса видимым: вне операции агента её скачивание
        // сохраняется в папку загрузок без диалога, если его начал человек (клик на зеркале), иначе отменяется.
        if (service?.host.isServicePage(source.id) === true) {
          const routed = routeHumanDownload(item, source, {
            files: service.humanFiles,
            downloadsDir: app.getPath('downloads'),
            saved: (saved) => service.send('browser:download-saved', saved),
          });
          if (!routed) item.cancel();
          return;
        }
        if (!logDownloads) {
          promptDownload(item, app.getPath('downloads'));
          return;
        }
        downloadLog.push({ filename: item.getFilename(), url: item.getURL() });
        const answer = testGlobals.__parleySaveAnswer ?? null;
        if (answer === null) item.cancel();
        else item.setSavePath(answer);
      },
      fetchFavicon: pageFavicon,
      inspect: (contents) => inspector.attach(contents),
      basicAuth,
      clientCert,
    });

    mainWindow = openWindow();
    openMainWindow = openWindow;

    // E2E (`PARLEY_NOTIFICATIONS=log`): уведомления — в журнал main, а не на экран
    // человека; тест читает и кликает их через `app.evaluate` (`globalThis.__parleyNotifications`).
    const notificationLog: LoggedNotification[] = [];
    const logNotifications = switches.notifications;
    if (logNotifications) {
      (globalThis as { __parleyNotifications?: LoggedNotification[] }).__parleyNotifications = notificationLog;
    }
    /** Цель клика (уведомление, остров): окну, если оно загружено, иначе — в отложенные. */
    const sendFocusTarget = (target: FocusTarget): void => {
      const window = mainWindow;
      if (window !== null && !window.isDestroyed() && loadedWindows.has(window)) {
        window.webContents.send('app:focus-target', target);
      } else {
        // Окно ещё грузится — в том числе созданное `activate` за миг до клика.
        pendingFocusTarget.put(target);
      }
    };
    const notifier = createNotifier({
      create: (options): NotificationLike =>
        logNotifications ? createLoggedNotification(notificationLog, options) : new Notification(options),
      focusWindow: focusMainWindow,
      sendFocusTarget,
    });

    // Остров одобрений (спека 2026-10-12): окно по настройке «Island»; место — кеш из ui.json (читается один раз на старте), запись асинхронная.
    let islandPlacement: IslandPlacement = { displayId: ui.island.displayId, anchor: ui.island.anchor };
    // Вырез дисплея (#9 §12.2): датчик `osascript` только на macOS; `PARLEY_NOTCH` (E2E) — подменный вырез посередине
    // каждого дисплея, датчик тогда не запускается.
    const notchProbe =
      switches.notch === undefined && process.platform === 'darwin'
        ? createNotchProbe({
            execFile: (file, args, options, callback) => {
              execFile(file, [...args], { ...options, encoding: 'utf8' }, (error, stdout) => callback(error, stdout));
            },
            displays: () => screen.getAllDisplays(),
            onChange: () => relayoutIsland(),
            warn: (message) => console.warn('[parley]', message),
          })
        : null;
    const notchOf = (display: DisplayLike): NotchGeometry | null => {
      const fake = switches.notch;
      if (fake !== undefined) return { ...fake, centerX: display.bounds.width / 2 };
      return notchProbe?.geometry(display.id) ?? null;
    };
    const island = createIslandController<BrowserWindow>({
      createWindow: () => {
        const window = new BrowserWindow(islandWindowOptions(islandPreloadPath));
        guardNavigation(window.webContents, `file://${islandHtmlPath}`);
        void window.loadFile(islandHtmlPath, { search: 'worksSync=1' }).catch((error: unknown) => console.warn('[parley] island load failed', error));
        return window;
      },
      displays: () => screen.getAllDisplays(),
      primaryDisplayId: () => screen.getPrimaryDisplay().id,
      placement: () => islandPlacement,
      savePlacement: (placement) => {
        islandPlacement = placement;
        void uiStore.save({ island: { ...placement } } as Partial<Omit<UiFile, 'version'>>).catch(() => undefined);
      },
      notch: notchOf,
      cursor: () => screen.getCursorScreenPoint(),
      onHover: (hovered) => {
        const window = island.current();
        if (window !== null) window.webContents.send('island:hover', hovered);
      },
      onKeyboardLost: () => blurKeyboard(),
      onCreated: (window) => {
        // Острову — только нужные ему события хоста: `pty.output` всех сессий в его renderer не нужен.
        forwardHostToPages(connection, window, { events: ISLAND_EVENTS, island: true });
        if (worksBinding !== null) bindWorksSyncWindow(ipcMain, window, worksBinding.sync, true, () => connection.retryMailRecovery());
        // Как у главного окна (`trackLoadedWindow`): «страница загружена» — для `islandActive`; перезагрузка снимает
        // признак до нового конца. С каждым концом загрузки — свежие настройки острова.
        trackLoadedWindow(window, loadedWindows);
        window.webContents.on('did-finish-load', pushIslandConfig);
      },
      log: (message) => console.warn('[parley]', message),
    });
    const visibility = createSessionVisibility((snapshot) => {
      const window = island.current();
      if (window !== null && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('island:session-visibility', snapshot);
    });
    sessionVisibility = visibility;
    visibility.track(mainWindow);
    const assistantShortcut = createAssistantShortcut({
      registry: globalShortcut,
      onTrigger: () => openAssistant({ listen: true }),
      log: (line) => console.warn('[parley]', line),
    });
    let hostConnected = false;
    let applyIslandSync: ((current: UiFile) => void) | null = null;
    const islandShortcut = createIslandShortcut({
      registry: globalShortcut,
      onTrigger: () => {
        const window = island.current();
        if (window === null || window.isDestroyed()) return;
        island.setKeyboard(true);
        window.webContents.send('island:navigate-pending');
      },
      log: (line) => console.warn('[parley]', line),
    });
    function openAssistant(request: AssistantOpenRequest): void {
      const window = island.current();
      if (window === null || window.isDestroyed()) return;
      window.webContents.send('island:assistant-open', request);
    }
    function blurKeyboard(): void {
      const window = island.current();
      if (window === null || window.isDestroyed()) return;
      window.webContents.send('island:keyboard-blur');
    }
    const assistantLanguage = (current: UiFile): AssistantLanguage =>
      current.assistant.language ?? systemAssistantLanguage(app.getLocale());
    // Озвучка помощника: PARLEY_TTS=fake (E2E) — подмена без сети; иначе OpenAI с ключом из хранилища секретов.
    // Веса прежнего локального нейроголоса (до 3,5 ГБ) убираем при первом запуске новой версии (S-del), на каждом — no-op.
    void removeLegacyTtsDir().catch((error: unknown) => console.warn('[parley] legacy tts cleanup failed', error));
    const tts = switches.tts
      ? createFakeTtsService()
      : createOpenAiTtsService({
          fetch: (url, init) => net.fetch(url, init),
          readKey: () => readSecret('voice:openai'),
          log: (line) => console.warn('[parley]', line),
        });
    // Выход приложения: отмена речи. На `quit`, а не `before-quit`: отменённый вопрос о выходе не должен обрывать речь.
    app.on('quit', () => tts.stop());
    // Настройки помощника — хосту для ответов из Telegram: при каждом подключении и сохранении ui.json.
    const mirrorModels = createModelStore({ dir: voiceModelsDir(), fetch: (url, init) => net.fetch(url, init), freeBytes });
    let hostMethods: readonly string[] | null = null;
    const assistantMirror = createAssistantMirror({
      call: (method, params) => connection.call(method, params),
      methods: () => hostMethods,
      log: (line) => console.warn('[parley]', line),
    });
    const pushAssistantSettings = async (current: UiFile): Promise<void> => {
      const downloaded = new Set(await mirrorModels.list());
      await assistantMirror.push(assistantSettingsOf(current, { downloaded: (id) => downloaded.has(id), path: (id) => mirrorModels.path(id) }, assistantLanguage));
    };
    connection.onStatus((status) => {
      hostConnected = status.state === 'connected';
      if (applyIslandSync !== null) void uiStore.load().then(applyIslandSync).catch((error: unknown) => console.warn('[parley] island sync failed', error));
      if (status.state !== 'connected') return;
      hostMethods = status.methods;
      void uiStore.load().then(pushAssistantSettings).catch((error: unknown) => console.warn('[parley] assistant mirror', error));
    });
    const islandConfig = async (): Promise<IslandConfig> => {
      const current = await uiStore.load();
      return {
        islandEnabled: current.island.enabled,
        assistant: {
          enabled: current.assistant.enabled,
          provider: current.assistant.provider,
          model: current.assistant.model,
          language: assistantLanguage(current),
          hotkey: current.assistant.hotkey,
          voice: { enabled: current.voice.enabled, model: current.voice.model },
          speech: {
            enabled: current.assistant.speak,
            voice: current.assistant.apiVoice,
            gender: assistantGender(current.assistant),
            available: ttsAvailable(await tts.warmup()),
          },
        },
        islandSound: {
          needs: current.notifications.sound,
          finished: current.notifications.finishedSound,
          palette: current.island.sound.palette,
          volume: current.island.sound.volume,
          ui: current.island.sound.ui,
        },
        motion: current.island.motion,
        topInset: island.topInset(),
        anchor: island.anchor(),
        notch: island.notch(),
      };
    };
    const pushIslandConfig = (): void => {
      void islandConfig().then((config) => {
        const window = island.current();
        if (window !== null) window.webContents.send('island:config', config);
      });
    };
    // Ключ сохранён, удалён или движок отказал: доступность речи — острову, состояние — настройкам главного окна.
    tts.onState((state) => {
      pushIslandConfig();
      const window = mainWindow;
      if (window !== null && !window.isDestroyed()) window.webContents.send('app:assistant-voice-state', state);
    });
    /**
     * Настройка решает, есть ли окно; `PARLEY_ISLAND=off` (E2E) — острова нет в любом случае. Место отсюда не читается:
     * его пишет только main (`savePlacement`), и чтение файла, обогнавшее незавершённую запись, откатило бы место назад.
     */
    const syncIsland = (current: UiFile): void => {
      if ((current.island.enabled || current.assistant.enabled) && !switches.islandOff) island.open();
      else island.close();
      // The assistant owns a shared accelerator when both settings request it. Release only the island's
      // registered copy before asking Electron to register the assistant; the reverse conflict stays visible.
      if (current.assistant.enabled && current.island.pendingHotkey !== null &&
        current.assistant.hotkey === current.island.pendingHotkey) islandShortcut.sync(false, null);
      assistantShortcut.sync(current.assistant.enabled && !switches.islandOff, current.assistant.hotkey);
      islandShortcut.sync(current.island.enabled && hostConnected && !switches.islandOff, current.island.pendingHotkey);
      pushIslandConfig();
    };
    applyIslandSync = syncIsland;
    // Второстепенное окно не должно ронять старт: сбой создания — в журнал, остальное приложение работает.
    try {
      syncIsland(ui);
    } catch (error) {
      console.warn('[parley] island sync failed', error);
    }
    // Мониторы подключили, отключили, сменили разрешение — место заново из сохранённой точки, отступ под чёлку заново.
    // Новый замер выреза (`notchProbe.onChange`) переставляет остров так же.
    const relayoutIsland = (): void => {
      island.relayout();
      pushIslandConfig();
    };
    // Датчик выреза: замер при старте; на событиях `screen` — по правилам `displaysChanged` (один `workArea` замера не даёт).
    notchProbe?.measure();
    screen.on('display-added', () => {
      relayoutIsland();
      notchProbe?.displaysChanged();
    });
    screen.on('display-removed', () => {
      relayoutIsland();
      notchProbe?.displaysChanged();
    });
    screen.on('display-metrics-changed', (_event, _display, changedMetrics) => {
      relayoutIsland();
      notchProbe?.displaysChanged(changedMetrics);
    });
    registerIslandIpc({
      ipcMain,
      controller: island,
      config: islandConfig,
      visibility: () => visibility.snapshot(),
      pushConfig: pushIslandConfig,
      keyboard: (on) => island.setKeyboard(on),
      openTarget: (target) => {
        focusMainWindow();
        sendFocusTarget(target);
      },
      // Тот же `activity.seen`, что шлёт главное окно, когда видит сессию. Методы хоста из приветствия тут не сверяются: хост
      // без `activity.seen` молча отбрасывает уведомление (сервер хоста вызывает `handler?.()`, а неизвестное протоколу
      // только пишет в журнал), и окно само предлагает перезапустить такой хост.
      markSeen: (refs) => {
        for (const ref of refs) connection.notify('activity.seen', { ref });
      },
      onFailed: () => {
        // Упал рендер острова: страница не считается загруженной (системные уведомления снова идут), окно прячется.
        const window = island.current();
        if (window === null) return;
        loadedWindows.delete(window);
        window.hide();
        console.warn('[parley] island render failed');
      },
      tts,
      ttsChannel: () => new MessageChannelMain(),
      uiStore,
      onUiSaved: () => handleUiSaved(),
    });

    // Реестр корней файлов (кусок 5.2, спека 10.8). `works.list` — на каждое (пере)подключение:
    // снимок работ новому клиенту хост не шлёт, а первый `connect()` выше мог упасть.
    // `onStatus` отдаёт текущий статус сразу при подписке — уже поднятая связь читается тут же.
    // Старые скриншоты `drops/` (кусок 5.4) и файлы-контексты браузера в `drops/context/` (спека браузера 3.6):
    // только обычные файлы и сами ссылки, по lstat.
    // В фоне — старт окна их не ждёт.
    void cleanupDropsTree(dropsDir(), DROPS_MAX_AGE_MS).catch((error: unknown) => console.warn('[parley] cleanupDrops', error));
    // Снимки агента (`agent-*`) живут сутки: раз в час старше суток убираются (спека, S8).
    setInterval(() => {
      void cleanupDrops(dropsDir(), AGENT_SHOT_MAX_AGE_MS, Date.now(), (name) => name.startsWith(AGENT_SHOT_PREFIX)).catch((error: unknown) => console.warn('[parley] cleanupAgentShots', error));
    }, 60 * 60 * 1000).unref();
    // Скачанное агентом хранится `downloadDays` суток (15b): та же почасовая уборка.
    setInterval(() => {
      void agentDownloads.sweep(AGENT_LIMITS.downloadDays * 24 * 60 * 60 * 1000).catch((error: unknown) => console.warn('[parley] sweepAgentDownloads', error));
    }, 60 * 60 * 1000).unref();
    const fakeDrops = switches.drops;

    const rootsSource: RootsSource = {
      list: () => connection.call('works.list', {}) as Promise<WorksSnapshot>,
      onChange: (listener) =>
        connection.onEvent((message) => {
          if (!worksBinding?.supported && message.event === 'works.changed') listener(message.data as WorksSnapshot);
        }),
      onConnected: (listener) =>
        connection.onStatus((status) => {
          if (status.state === 'connected' && !worksBinding?.supported) listener();
        }),
    };
    // git — с PATH login-shell, как хост; один раннер у файлового API и проверки корней.
    const gitRunner = createGitRunner(shellEnv.env);
    // Корень worktree — только в каталоге worktree харнесса (настройки core с окружением хоста) или
    // зарегистрированный worktree проекта: карту переписывает и агент (раунд fix-final-a, M6).
    const rootsOptions = {
      acceptWorktree: worktreeRootPolicy({
        home: os.homedir(),
        worktreeRoot: async () => (await loadConfig(configPath(), shellEnv.env)).config.worktreeRoot,
        isRegistered: (projectPath, dir) => isProjectWorktree(gitRunner, projectPath, dir),
      }),
    };
    const syncRoots = worksBinding === null ? null : createSyncRootsRegistry(worksBinding.sync, rootsOptions);
    let legacyRoots: RootsRegistry | null = null;
    const activeRoots = (): RootsRegistry => worksBinding?.supported && syncRoots !== null ? syncRoots
      : (legacyRoots ??= createRootsRegistry(rootsSource, rootsOptions));
    const roots: RootsRegistry = {
      resolve: (...args) => activeRoots().resolve(...args),
      locate: (...args) => activeRoots().locate(...args),
      insideAnyRoot: (...args) => activeRoots().insideAnyRoot(...args),
      roots: (...args) => activeRoots().roots(...args),
      expandHome: (...args) => activeRoots().expandHome(...args),
      rootPath: (...args) => activeRoots().rootPath(...args),
    };
    // Start the legacy registry eagerly only for the existing legacy path.
    if (!worksBinding?.supported) activeRoots();
    // `quit`, not `will-quit`: the quit guard answers its question on `will-quit` and a cancelled question keeps the app
    // running, so the window must still be bound to the host then. `preventDefault` there does not stop other listeners.
    app.on('quit', () => { syncRoots?.dispose(); worksBinding?.dispose(); connection.close(); });

    // E2E (`PARLEY_SHELL=log`): «открыть в приложении», «показать в Finder» и внешний адрес —
    // в журнал main, а не на экран человека (настоящие открыли бы приложение, Finder и браузер);
    // тест читает журнал через `app.evaluate` (`globalThis.__parleyShell`).
    const shellLog: Array<{ action: 'openPath' | 'showItemInFolder'; path: string } | { action: 'openExternal'; url: string }> = [];
    const logShell = switches.shell;
    if (logShell) {
      (globalThis as { __parleyShell?: typeof shellLog }).__parleyShell = shellLog;
    }

    // Проверка новой версии (V6 плана релиза 0.1.0): при старте и раз в сутки main спрашивает GitHub о последнем
    // релизе (`main/update-check.ts`). Окно получает состояние самообновления событием `app:update-state`, а то, что
    // найдено до его подписки (окно ещё грузилось или показывало «Connecting…»), — по запросу `app:get-update-state`. Сеть — стеком
    // Chromium (`net.fetch`: системный прокси), без токенов и куки. Идёт только у собранного окна: в разработке
    // `app.getVersion()` — версия `package.json` ветки, и `pnpm dev:desktop` ходил бы на GitHub зря. Выключена
    // `PARLEY_UPDATE_CHECK=off` (E2E: `playwright.config.ts`; значение — из окружения login-shell, как прочие
    // `PARLEY_*`; не снялось окружение оболочки — из окружения окна) или переключателем в настройках (`ui.json`);
    // оба читаются перед каждой проверкой. Включённый переключатель проверяет сразу: `onUiSaved` ниже.
    // Установщик (`update-installer.ts`): состояние самообновления, загрузка по клику и запуск сценария замены на
    // событии `quit`.
    const updateInstaller = createUpdateInstaller({
      version: app.getVersion(),
      arch: process.arch,
      pid: process.pid,
      updatesDir,
      target: createReplaceTarget(replaceEnv),
      fetch: (url, init) => net.fetch(url, init),
      run: spawnRun,
      clock: systemClock,
      fs: nodeInstallerFs,
      intent: quitIntent,
      quit: () => app.quit(),
      spawn: (command, args, options) => spawn(command, args, options),
      startupResult,
      log: (message, error) => console.warn(`[parley] ${message}`, error ?? ''),
    });
    // Переключатель «Check for updates» из сохранённых настроек: до запуска проверки, чтобы запоздалый ответ не принялся.
    if (ui.checkForUpdates) updateInstaller.checksEnabled();
    else void updateInstaller.checksDisabled();
    // Слушатель синхронный и срабатывает один раз: сценарий запускается, только если намерение дожило до конца выхода.
    app.once('quit', () => updateInstaller.onQuit());
    // Состояние — окну, чья страница загружена: до этого прелоад не подписан, и окно спросит само (`app:get-update-state`).
    updateInstaller.onState((state) => {
      const window = mainWindow;
      if (window !== null && !window.isDestroyed() && loadedWindows.has(window)) {
        window.webContents.send('app:update-state', state);
      }
    });
    const updates = createUpdateChecker({
      currentVersion: app.getVersion(),
      fetch: (url, init) => net.fetch(url, init),
      isEnabled: async () =>
        updateCheckAllowed(shellEnv.env, app.isPackaged) && (await uiStore.load()).checkForUpdates,
      onUpdate: (info) => {
        // Установщик узнаёт о каждом найденном релизе; окно получает его состоянием (`onState` выше).
        void updateInstaller.onFound(info);
      },
    });

    // Общее для обоих путей операций агента: со вкладками окна и со страницами сервиса.
    const opsDeps = {
      basicAuth,
      clientCert,
      scripts: createAgentScripts({ inspector }),
      storage: createAgentStorage({ cookies: browserSession.cookies, inspector }),
      downloads: agentDownloads,
      agentsAllowed: async () => (await uiStore.load()).browser.agentsAllowed,
      inspector,
      emulation,
      saveImage: (png) => saveImage({ png, dir: dropsDir(), prefix: AGENT_SHOT_PREFIX }),
      image: {
        resize: (png, width, height) => nativeImage.createFromBuffer(png).resize({ width, height, quality: 'good' }).toPNG(),
        // Полосы одной ширины склеиваются побайтно: битмапы строка за строкой подряд (спайк 0.7).
        stitch: (parts) => {
          const images = parts.map((part) => nativeImage.createFromBuffer(part));
          const { width } = images[0]?.getSize() ?? { width: 0 };
          const height = images.reduce((sum, image) => sum + image.getSize().height, 0);
          return nativeImage.createFromBitmap(Buffer.concat(images.map((image) => image.toBitmap())), { width, height }).toPNG();
        },
        crop: (png, top, height) => {
          const image = nativeImage.createFromBuffer(png);
          return image.crop({ x: 0, y: top, width: image.getSize().width, height }).toPNG();
        },
        cropRect: (png, rect) => nativeImage.createFromBuffer(png).crop(rect).toPNG(),
      },
      inGuest: (guest, code) => guest.executeJavaScriptInIsolatedWorld(PICK_WORLD_ID, [{ code }]),
      // У страницы сервиса хозяина нет: отметка уходит главному окну.
      activity: (e) => {
        const guest = webContents.fromId(e.webContentsId);
        if (guest !== undefined) eventTargetOf(guest)?.send('browser:agent-activity', e);
      },
      agentWindow,
    } satisfies Omit<AgentOpsDeps, 'pages'>;
    // Вкладку агента ставит окно (спека браузера 3.7): место, предел, повтор страницы и тост — его дело. Окно, у которого
    // страница ещё грузится (прелоад не подписан) или которое закрыто, просьбу не получит: агенту сразу window_not_connected.
    // `loadedWindows` тут не годится: первый же `<webview>` даёт окну `did-start-loading` (а `did-finish-load` — нет), и признак
    // снимался бы насовсем; главный кадр окна от гостей не зависит.
    const windowOps = (): AgentOps => createWindowAgentOps({
      ...opsDeps,
      openTab: (e) => {
        const window = mainWindow;
        if (window === null || window.isDestroyed() || window.webContents.isLoadingMainFrame()) return false;
        window.webContents.send('browser:agent-open-tab', e);
        return true;
      },
      // Размер от агента: вкладку ставит окно (раскладка и эмуляция — его дело); ответа нет, main смотрит `emulation.current`.
      resize: (e) => {
        const host = webContents.fromId(e.webContentsId)?.hostWebContents;
        if (host === undefined || host === null || host.isDestroyed()) return false;
        host.send('browser:agent-resize', e);
        return true;
      },
      fromId: (id) => webContents.fromId(id) ?? null,
      screenDpr: async (guest) => {
        const host = guest.hostWebContents;
        if (host === undefined || host === null) return null;
        // Изолированный мир окна: рамочный тест запрещает executeJavaScript мира страницы во всём main.
        const dpr: unknown = await host.executeJavaScriptInIsolatedWorld(PICK_WORLD_ID, [{ code: 'window.devicePixelRatio' }]);
        return typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? dpr : null;
      },
      windowHeight: (guest) => {
        const host = guest.hostWebContents;
        return host === undefined || host === null ? null : (BrowserWindow.fromWebContents(host)?.getContentSize()[1] ?? null);
      },
      typing,
      // Только просьба окну: ответ приходит каналом `browser:agent-focus-ready`. `focus()` main не зовёт (спайк В4 (2)).
      requestFocus: (contents, id) => {
        const host = contents.hostWebContents;
        if (host === undefined || host === null || host.isDestroyed()) return false;
        host.send('browser:agent-activity', { webContentsId: contents.id, session: '', op: 'focus', phase: 'step', focus: { id } } satisfies AgentActivity);
        return true;
      },
    });
    const ops = service === null ? windowOps() : createServiceAgentOps({ ...opsDeps, store: service.store, pages: service.pages, profiles: service.profiles });
    agentOps = ops;
    // Синхронный флаг выключателя для идущих операций: при старте и в `onUiSaved` (ниже).
    void uiStore.load().then((current) => ops.accessChanged(current.browser.agentsAllowed));

    // Версия окна и последний статус хоста — для `app-info.json` архива диагностики; `onStatus` отдаёт текущий статус сразу.
    const appVersion = app.isPackaged ? app.getVersion() : null;
    let hostStatus: HostStatus = { state: 'connecting' };
    connection.onStatus((status) => {
      hostStatus = status;
    });

    // Меню приложения: флажок «Let agents use the browser» всегда показывает то, что в ui.json (создание меню — ниже).
    let appMenu: Menu | null = null;
    const syncAgentsMenu = (allowed: boolean): void => {
      const item = appMenu?.getMenuItemById(AGENTS_MENU_ID);
      if (item) item.checked = allowed;
    };

    // Сохранение ui.json из Settings и значком динамика острова (`island:assistant-speak`).
    function handleUiSaved(): void {
      void updates.settingsChanged();
      // Окна об изменениях ui.json не узнают — main перечитывает файл сам (спека 2026-10-12, 5.1).
      void uiStore.load().then((current) => {
        // Выключенный переключатель «Check for updates»: идущая попытка отменяется, готовая удаляется.
        if (current.checkForUpdates) updateInstaller.checksEnabled();
        else void updateInstaller.checksDisabled();
        ops.accessChanged(current.browser.agentsAllowed);
        syncAgentsMenu(current.browser.agentsAllowed);
        void pushAssistantSettings(current).catch((error: unknown) => console.warn('[parley] assistant mirror', error));
        // Сбой острова не должен ломать сохранение настроек.
        try {
          syncIsland(current);
        } catch (error) {
          console.warn('[parley] island sync failed', error);
        }
      });
    }
    // Settings → Remote access: the bridge is a separate process started like the host; the window talks to it only
    // through the local control socket (mobile spec 5.1, 12).
    const bridge = bridgePaths();
    let guestBridgeRunning = false;
    let guestHostConnected = false;
    const guestBrowserLink = createGuestBrowserLink({
      dir: bridge.dir,
      verify: (grant, pageId) => connection.callLink('link.browser.verify', { grant, ...(pageId === undefined ? {} : { pageId }) }),
      // Участник видит страницы панели своей сессии; без страниц сервиса общей панели нет — браузера участнику нет.
      createPresenter: async ({ ref, ...options }) => {
        if (service === null) throw new Error('The guest browser needs the browser panel of the service.');
        // Клетка встаёт до первой команды участника и снимается после того, как его показ остановлен. Чей браузер включён,
        // спрашивают у Host: снимок работ может отставать от допуска.
        const release = await service.profiles.grant(workKeyOf(ref.projectPath, ref.workId), ref.sessionId, options.browser, async () => {
          const status = await connection.callLink('link.status', { ref });
          return status.state === 'on' && status.browser ? status.linkId : null;
        });
        const lift = () => release().catch((error: unknown) => console.warn('[parley] failed to lift the guest network', error));
        try {
          const presenter = await createGuestPresenter({ ...options, panel: await service.panels.open(ref), mirror: createGuestScreencast({ inspector, tag: service.tag }), inspector });
          return { command: presenter.command, dispose: async () => { try { await presenter.dispose(); } finally { await lift(); } } };
        } catch (error) {
          await lift();
          throw error;
        }
      },
    });
    // Окончание гостевой сессии видно в картах: кэш разрешений её участника сбрасывается сразу (G53b, G53c).
    worksBinding.sync.onCommit(change => guestBrowserLink.works(change.complete));
    connection.onEvent((message) => {
      if (!worksBinding.supported && message.event === 'works.changed') guestBrowserLink.works(message.data as WorksSnapshot);
    });
    const offGuestHost = connection.onStatus(status => {
      guestHostConnected = status.state === 'connected';
      guestBrowserLink.setEnabled(guestBridgeRunning && guestHostConnected);
    });
    const phoneTexts = S.settings.remote.phoneAction;
    const confirmRevoke = async (deviceName: string): Promise<boolean> => {
      const parent = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : null;
      const options = {
        type: 'warning' as const,
        message: phoneTexts.confirmTitle(deviceName),
        detail: phoneTexts.confirmBody,
        buttons: [phoneTexts.confirmRevoke, phoneTexts.confirmCancel],
        defaultId: 1,
        cancelId: 1,
      };
      const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
      return response === 0;
    };
    const phoneActions = createPhoneActionNotifier({
      create: (options) => new Notification(options),
      deviceName: async (deviceId) =>
        (await remoteService.call('devices.list', {})).find((device) => device.deviceId === deviceId)?.name ?? null,
      workTitle: async (ref) => {
        const snapshot = await worksBinding.snapshotForLookup();
        return snapshot.entries.find((entry) => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)?.map.work.title ?? null;
      },
      focusWindow: focusMainWindow,
      confirmRevoke,
      revoke: async (deviceId) => {
        await remoteService.call('devices.revoke', { deviceId });
      },
    });
    const remoteService = createRemoteService({
      confirmRevoke,
      onPhoneAction: (data) => phoneActions.handle(data),
      launcher: createRemoteLauncher({
        paths: bridge,
        expectedVersion: () => {
          // An overridden entry (the e2e stub) has its own version: no check.
          if (switches.bridgeEntry) return null;
          try {
            return bridgeEntryVersion(resolveBridgeEntry({ packaged: app.isPackaged, resourcesPath: process.resourcesPath }));
          } catch {
            return null;
          }
        },
        spawn: async () => {
          const nodeBin = await resolveNodeBin(shellEnv.env, { packaged: app.isPackaged, resourcesPath: process.resourcesPath });
          if (nodeBin === null) return null;
          try {
            const entry =
              switches.bridgeEntry ?? resolveBridgeEntry({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
            return spawnHost({ env: shellEnv.env, entry, nodeBin, stderrFile: path.join(bridge.dir, 'bridge.err') });
          } catch (err) {
            console.error('[parley] failed to start the bridge', err);
            return null;
          }
        },
      }),
      powerMonitor,
      loadEnabled: async () => (await uiStore.load()).remoteAccess,
      saveEnabled: async (enabled) => {
        await uiStore.save({ remoteAccess: enabled });
      },
      broadcast: (event) => {
        if (event.event === 'state') {
          guestBridgeRunning = event.data.enabled && event.data.process === 'running';
          guestBrowserLink.setEnabled(guestBridgeRunning && guestHostConnected);
        }
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('remote:event', event);
        }
      },
    });
    registerRemoteIpc(ipcMain, remoteService);
    // Settings → Remote access → «Set up on my server…»: SSH from this process only (mobile spec 6.7).
    // E2E of the window screenshots: a scripted server instead of ssh2, never in a packaged app (spec 10).
    const fakeSsh = fakeSshModulePath(process.env, app.isPackaged);
    const relayPreview = loadPreviewImages(process.env, app.isPackaged);
    const relaySetup = createAppRelaySetup({
      remoteDir: bridge.dir,
      net,
      ...(relayPreview !== undefined ? { preview: relayPreview } : {}),
      ...(fakeSsh !== null ? { overrides: await loadFakeSsh(fakeSsh) } : {}),
      configureBridge: async (address) => {
        await remoteService.call('configure', { relayUrl: address });
      },
      emit: (event) => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('relay-setup:event', event);
        }
      },
    });
    registerRelaySetupIpc(ipcMain, relaySetup);
    // `quit`, not `before-quit`: guards on `before-quit` and `will-quit` can cancel the exit, and a cancelled exit must
    // not touch a run in progress (the server-side commands outlive the app anyway, spec 7.3).
    app.on('quit', () => relaySetup.dispose());
    void remoteService.init();
    // Same reason: disposing on `before-quit` would leave a window that survives a cancelled exit without remote updates.
    app.on('quit', () => remoteService.dispose());
    app.on('quit', () => { offGuestHost(); guestBrowserLink.dispose(); });
    registerIpc({
      mainWindow: mainContents,
      ipcMain,
      connection,
      ...(worksBinding === null ? {} : { worksSync: worksBinding }),
      layoutStore: createLayoutStore(desktopLayoutsPath()),
      uiStore,
      onUiSaved: () => handleUiSaved(),
      tts,
      isIslandSender: (sender) => island.isIsland(sender),
      reportSessionVisibility: (event, report) => visibility.report(event, report),
      openAssistant: () => openAssistant({ listen: false }),
      assistantShortcut: () => assistantShortcut.status(),
      suspendAssistantShortcut: (on) => assistantShortcut.suspend(on),
      islandShortcut: () => islandShortcut.status(),
      suspendIslandShortcut: (on) => islandShortcut.suspend(on),
      // «Страница острова загружена», а не просто «окно есть»: пока она грузится или не загрузилась, системные уведомления не глушатся.
      islandActive: () => {
        const window = island.current();
        return window !== null && loadedWindows.has(window);
      },
      notesStore: createNotesStore(),
      setAppearance: (mode) => {
        nativeTheme.themeSource = mode;
      },
      isDark: () => nativeTheme.shouldUseDarkColors,
      openExternal: async (url) => {
        if (!logShell) return shell.openExternal(url);
        shellLog.push({ action: 'openExternal', url });
      },
      showItemInFolder: (path) => {
        if (logShell) shellLog.push({ action: 'showItemInFolder', path });
        else shell.showItemInFolder(path);
      },
      roots,
      openPath: async (path) => {
        if (!logShell) return shell.openPath(path);
        shellLog.push({ action: 'openPath', path });
        return '';
      },
      browser: {
        fromId: (id) => webContents.fromId(id) ?? null,
        session: browserSession,
        designMode,
        saveContext: (input) => saveContextFile({ ...input, dir: contextDir(), dropsDir: dropsDir() }),
        annotate,
        inspector,
        emulation,
        agent: ops,
        basicAuth,
        clientCert,
        ...(service === null
          ? {}
          : {
              pages: {
                feed: service.feed,
                human: service.human,
                mirror: service.presenter,
                mainWindow: mainContents,
                isPage: (id: number) => service.pages.recordOf(id) !== null,
                // Адрес, который владелец открыл сам, открыт и участнику гостевой сессии (G48).
                ownerOpened: async (workKey: string, target: { owner: BrowserOwner } | { pageId: string }, url: string) => {
                  const owner = 'owner' in target ? target.owner : service.pages.record(workKey, target.pageId)?.owner;
                  if (owner?.kind === 'session') await service.profiles.opened(workKey, owner.sessionId, url);
                },
                guestSessions: () => service.profiles.sessions(),
                removeWork: (workKey: string) => {
                  service.store.removeWork(workKey);
                  service.pages.prune();
                },
                retainWorks: (workKeys: string[]) => {
                  service.store.retainWorks(workKeys);
                  service.pages.prune();
                },
              },
            }),
      },
      saveDropImage: async () => {
        if (fakeDrops) return saveImage({ png: FAKE_DROP_PNG, dir: dropsDir() });
        // Есть текст — вставляется текст (спека 8.5): рендерер это уже проверил, main — для надёжности.
        if ((await clipboard.readText()) !== '') return null;
        return saveImage({ png: await clipboardPng(), dir: dropsDir() });
      },
      saveDiagnostics: (options) =>
        saveDiagnostics(
          {
            call: (method, params) => connection.call(method, params),
            recentCalls: () => connection.recentCalls(),
            hostDir: paths.dir,
            // Тесты и E2E подменяют каталог, чтобы не писать в настоящие Downloads человека.
            outDir: process.env.PARLEY_DIAGNOSTICS_DIR ?? app.getPath('downloads'),
            appInfo: () => ({
              appVersion,
              electron: process.versions.electron,
              chrome: process.versions.chrome,
              node: process.versions.node,
              platform: process.platform,
              release: os.release(),
              arch: process.arch,
              windows: BrowserWindow.getAllWindows().length,
              uptimeSec: Math.round(process.uptime()),
              host: {
                state: hostStatus.state,
                hostVersion: 'hostVersion' in hostStatus ? hostStatus.hostVersion : null,
              },
            }),
            readme: S.diagnostics.readme,
          },
          options,
        ),
      imageThumbnail: (absPath, maxPx) => imageThumbnail(absPath, nativeImage, maxPx),
      setDirtyBuffers: (sender, count) => closeGuards.get(sender)?.setDirtyCount(count),
      answerClose: (sender, answer) => closeGuards.get(sender)?.answer(answer),
      chooseFolder: async () => {
        const window = mainWindow;
        const result = window
          ? await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
          : await dialog.showOpenDialog({ properties: ['openDirectory'] });
        if (result.canceled || result.filePaths.length === 0) return null;
        return result.filePaths[0] ?? null;
      },
      chooseFiles: async () => {
        const window = mainWindow;
        const options = { properties: ['openFile', 'multiSelections'] } satisfies Electron.OpenDialogOptions;
        const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
        return result.canceled ? [] : result.filePaths;
      },
      showNotification: (note) => notifier.notify(note),
      takeFocusTarget: () => pendingFocusTarget.take(),
      getUpdateState: () => updateInstaller.state(),
      downloadUpdate: () => updateInstaller.download(),
      cancelUpdateDownload: () => updateInstaller.cancel(),
      installUpdate: () => updateInstaller.install(),
      takeUpdateResult: () => updateInstaller.takeResult(),
      // Только у собранного окна: несобранное (E2E, `pnpm dev`) отдало бы версию Electron, и любой хост
      // показался бы хостом другой сборки — с тостом поверх окна.
      appVersion,
      checkForUpdates: async (): Promise<UpdateCheckResult> => {
        if (!updateCheckAllowed(shellEnv.env, app.isPackaged)) return { kind: 'unavailable' };
        updateInstaller.manualCheck();
        return updates.checkNow();
      },
      aboutInfo: (): AboutInfo => {
        const home = os.homedir();
        const bundle = bundleOf(app.getPath('exe'));
        return {
          version: appVersion,
          ...BUILD_INFO,
          arch: process.arch,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
          os: `macOS ${process.getSystemVersion()}`,
          // Не собранное окно (dev, E2E): `bundleOf` нашёл бы Electron.app — это неверные сведения.
          appPath: !app.isPackaged || bundle === null ? null : tildify(bundle.app, home),
          dataDir: tildify(parleyHome(), home),
          updateChecks: updateCheckAllowed(shellEnv.env, app.isPackaged),
          lastCheck: updates.lastCheck(),
        };
      },
      setBadge: (count) => {
        app.dock?.setBadge(count > 0 ? String(count) : '');
      },
      titlebarDoubleClick: () => {
        const window = mainWindow;
        if (window === null || window.isDestroyed()) return;
        // Как ведёт себя родной заголовок macOS на двойной клик — настройка
        // системы, а не наша (спека 5.1). 'None' (или незнакомое значение) —
        // ничего не делать, а не молчаливый maximize (раунд исправлений 1, Minor A2).
        const action = titlebarDoubleClickAction(
          systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string'),
        );
        if (action === 'minimize') window.minimize();
        else if (action === 'maximize') {
          if (window.isMaximized()) window.unmaximize();
          else window.maximize();
        }
      },
    });
    // Воркер поиска — отдельный бандл electron-vite. Слежение и поиски окна снимаются его
    // перезагрузкой и закрытием (files/ipc.ts).
    registerFilesIpc({
      ipcMain,
      roots,
      git: gitRunner,
      spawnGrepWorker: () => createGrepWorker({}),
    });
    // Голосовой ввод (спека 2026-10-06-voice-input-design.md, 4.2): модели в ~/.parley/desktop/voice/models, движок —
    // Resources/whisper или build/whisper (dev). PARLEY_VOICE=fake (E2E) — подменные службы без движка и сети.
    const voiceServices = switches.voice
      ? createFakeVoiceServices(envValue(process.env, 'VOICE_TEXT') ?? 'hello from voice')
      : createVoiceServices({
          models: createModelStore({ dir: voiceModelsDir(), fetch: (url, init) => net.fetch(url, init), freeBytes }),
          engine: () =>
            resolveEngine({
              isPackaged: app.isPackaged,
              resourcesPath: process.resourcesPath,
              devDir: path.resolve(dirname, '../../build/whisper', `darwin-${process.arch}`),
              pathEnv: shellEnv.env.PATH,
              isFile: isFileSync,
            }),
          mic: {
            status: () => normalizeMicStatus(systemPreferences.getMediaAccessStatus('microphone')),
            request: () => systemPreferences.askForMediaAccess('microphone'),
            openSettings: async () => {
              if (logShell) shellLog.push({ action: 'openExternal', url: MIC_SETTINGS_URL });
              else await shell.openExternal(MIC_SETTINGS_URL);
            },
          },
          log: (message) => console.warn('[parley] voice', message),
        });
    registerVoiceIpc({ ipcMain, services: voiceServices });
    void removeStaleRecordings(tmpdir());
    // Выключатель агентов из меню: работает и при закрытом главном окне. Идущие операции обрываются сразу,
    // не дожидаясь файла; в файл уходит патч одного поля `browser.agentsAllowed`.
    const setAgentsAllowed = (allowed: boolean): void => {
      agentOps?.accessChanged(allowed);
      uiStore
        .save({ browser: { agentsAllowed: allowed } } as Partial<Omit<UiFile, 'version'>>)
        .then(
          (saved) => {
            handleUiSaved();
            const window = mainWindow;
            if (window !== null && !window.isDestroyed() && !window.webContents.isDestroyed()) {
              window.webContents.send('app:ui-changed', saved);
            }
          },
          async (error: unknown) => {
            console.warn('[parley] agent browser switch not saved', error);
            // Файл не изменился: флажок и идущие операции возвращаются к его значению.
            const current = await uiStore.load().then((file) => file.browser.agentsAllowed, () => !allowed);
            agentOps?.accessChanged(current);
            syncAgentsMenu(current);
          },
        );
    };
    appMenu = createAppMenu(() => mainWindow, { allowed: true, set: setAgentsAllowed });
    void uiStore.load().then((current) => syncAgentsMenu(current.browser.agentsAllowed)).catch(() => undefined);

    // Последним: к первому ответу GitHub обработчики каналов уже стоят.
    updates.start();

    // Клик по уведомлению без окон: macOS может прислать `activate` раньше клика. Окно
    // тогда создаёт этот обработчик, а цель клика ждёт его загрузки в отложенных.
    app.on('activate', () => {
      // Остров — тоже окно: «окон нет совсем» больше не значит «главного окна нет».
      if (mainWindow === null || mainWindow.isDestroyed()) {
        focusMainWindow();
      }
    });
  });

  // Хост — отдельный, отсоединённый процесс: закрытие окна его не трогает. Выход из приложения — другое дело:
  // его сторож (`guardAppQuit`) спрашивает и гасит хост.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Идущее распознавание не должно пережить приложение: `whisper-cli` — дочерний процесс окна, не хоста.
  // Глобальное сочетание помощника не должно пережить приложение. Оба — на `quit`: вопрос о выходе (`guardAppQuit`) может
  // быть отменён, и приложение продолжит работать с живым распознаванием и рабочим сочетанием.
  app.on('quit', killRunningEngines);
  app.on('quit', () => globalShortcut.unregisterAll());
}
