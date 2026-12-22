import type { IpcRenderer } from 'electron';
import type { WorksSyncSurfaceBatch, WorksSyncSurfaceStatus } from '@parley/protocol';
import type { WorksSyncBridge } from '../shared/bridge.js';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { EventMessage, EventName, MethodName, NotificationName } from '@parley/protocol';
import type { AboutInfo, AppNote, UpdateCheckResult, CloseAnswer, DiagnosticsSaveResult, FocusTarget, ParleyBridge, HostStatus, UpdateResult, UpdateState } from '../shared/bridge.js';
import type { BrowserAuthCancel, BrowserAuthRequest } from '../shared/basic-auth.js';
import type { BrowserCertCancel, BrowserCertRequest } from '../shared/client-cert.js';
import type { DevtoolsBatch, DevtoolsSnapshot, ResponseBody, ViewportSpec } from '../shared/browser-devtools.js';
import type {
  AgentActivity,
  AgentResize,
  AgentOpenTab,
  AgentOpenTabResult,
  AgentPageRegistration,
  AnnotationPick,
  AnnotationPin,
  AnnotationPosition,
  BrowserFavicon,
  BrowserOpenTab,
  ContextInput, ContextFileBytes,
  HumanResult,
  PageCommand,
  PageFrame,
  PageInputEvent,
  PickResult,
  SavedContext,
  SavedDownload,
  ServicePageState,
  ServicePagesSnapshot,
} from '../shared/browser-types.js';
import type { AssistantShortcutStatus, SessionVisibilityReport, TtsEngineState } from '../shared/island.js';
import type { ActionId } from '../shared/keybindings.js';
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
} from '../shared/files-types.js';
import type { WorkLayout } from '../shared/layout-types.js';
import type { NotesFile } from '../shared/notes-types.js';
import type { RecipeSaveRequest, RecipeSaveResult } from '../shared/recipe-save.js';
import type { RemoteCallName, RemoteCalls, RemoteEvent } from '../shared/remote-types.js';
import type { RelaySetupCallName, RelaySetupCalls, RelaySetupEvent } from '../shared/relay-setup-types.js';
import type { Appearance, UiFile } from '../shared/ui-types.js';
import type {
  DownloadProgress,
  DownloadResult,
  MicStatus,
  TranscribeRequest,
  TranscribeResult,
  VoiceModelId,
} from '../shared/voice-types.js';

const eventListeners = new Map<EventName, Set<(data: unknown) => void>>();
const statusListeners = new Set<(status: HostStatus) => void>();
const menuListeners = new Set<(id: ActionId) => void>();
const appearanceListeners = new Set<(dark: boolean) => void>();
const focusTargetListeners = new Set<(target: FocusTarget) => void>();
const fileChangedListeners = new Set<(e: FileChangedEvent) => void>();
const treeChangedListeners = new Set<(e: TreeChangedEvent) => void>();
const confirmCloseListeners = new Set<() => void>();
const browserOpenTabListeners = new Set<(e: BrowserOpenTab) => void>();
const browserFaviconListeners = new Set<(e: BrowserFavicon) => void>();
const browserFocusListeners = new Set<(e: { webContentsId: number }) => void>();
const browserDevtoolsListeners = new Set<(batch: DevtoolsBatch) => void>();
const browserAgentOpenTabListeners = new Set<(e: AgentOpenTab) => void>();
const browserAgentActivityListeners = new Set<(e: AgentActivity) => void>();
const browserAgentResizeListeners = new Set<(e: AgentResize) => void>();
const browserAuthRequestListeners = new Set<(e: BrowserAuthRequest) => void>();
const browserAuthCancelListeners = new Set<(e: BrowserAuthCancel) => void>();
const browserCertRequestListeners = new Set<(e: BrowserCertRequest) => void>();
const browserCertCancelListeners = new Set<(e: BrowserCertCancel) => void>();
const browserPagesChangedListeners = new Set<(snapshot: ServicePagesSnapshot) => void>();
const browserPageStateListeners = new Set<(state: ServicePageState) => void>();
const browserPageFrameListeners = new Set<(frame: PageFrame) => void>();
const browserDownloadSavedListeners = new Set<(event: SavedDownload) => void>();
const windowFocusListeners = new Set<(focused: boolean) => void>();
const uiChangedListeners = new Set<(ui: UiFile) => void>();
const updateListeners = new Set<(state: UpdateState) => void>();
const voiceProgressListeners = new Set<(progress: DownloadProgress) => void>();
const assistantVoiceStateListeners = new Set<(state: TtsEngineState) => void>();
/** Цель клика, пришедшая, пока у `onFocusTarget` не было слушателей (кусок 4.3). */
let heldFocusTarget: FocusTarget | null = null;
/**
 * Последние статус хоста и тема: main шлёт их на `did-finish-load`, а страница подписывается в
 * эффекте React — уже после первой отрисовки. Пришедшее раньше подписки иначе терялось, и окно
 * навсегда оставалось на «Connecting to host…» (0.1.0, медленный старт под Rosetta). Подписчик
 * сразу получает последнее значение.
 */
let lastStatus: HostStatus | null = null;
let lastAppearance: boolean | null = null;

/**
 * Цель получают слушатели, подписанные в момент доставки, а не в момент запроса:
 * `StrictMode` в разработке подписывает эффект дважды, и ответ первого запроса иначе
 * достался бы уже отписанному. Слушателей нет — цель ждёт первого подписчика.
 */
function deliverFocusTarget(target: FocusTarget): void {
  if (focusTargetListeners.size === 0) {
    heldFocusTarget = target;
    return;
  }
  for (const listener of focusTargetListeners) listener(target);
}

ipcRenderer.on('host:event', (_event, message: EventMessage) => {
  const listeners = eventListeners.get(message.event);
  if (!listeners) return;
  for (const listener of listeners) listener(message.data);
});

ipcRenderer.on('host:status', (_event, status: HostStatus) => {
  lastStatus = status;
  for (const listener of statusListeners) listener(status);
});

ipcRenderer.on('menu:action', (_event, id: ActionId) => {
  for (const listener of menuListeners) listener(id);
});

ipcRenderer.on('app:appearance', (_event, dark: boolean) => {
  lastAppearance = dark;
  for (const listener of appearanceListeners) listener(dark);
});

ipcRenderer.on('app:focus-target', (_event, target: FocusTarget) => {
  deliverFocusTarget(target);
});

ipcRenderer.on('app:confirm-close', () => {
  for (const listener of confirmCloseListeners) listener();
});

ipcRenderer.on('files:changed', (_event, e: FileChangedEvent) => {
  for (const listener of fileChangedListeners) listener(e);
});

ipcRenderer.on('files:tree-changed', (_event, e: TreeChangedEvent) => {
  for (const listener of treeChangedListeners) listener(e);
});

ipcRenderer.on('browser:open-tab', (_event, e: BrowserOpenTab) => {
  for (const listener of browserOpenTabListeners) listener(e);
});

ipcRenderer.on('browser:favicon', (_event, e: BrowserFavicon) => {
  for (const listener of browserFaviconListeners) listener(e);
});

ipcRenderer.on('browser:focus', (_event, e: { webContentsId: number }) => {
  for (const listener of browserFocusListeners) listener(e);
});

ipcRenderer.on('browser:devtools', (_event, batch: DevtoolsBatch) => {
  for (const listener of browserDevtoolsListeners) listener(batch);
});

ipcRenderer.on('browser:agent-open-tab', (_event, e: AgentOpenTab) => {
  for (const listener of browserAgentOpenTabListeners) listener(e);
});

ipcRenderer.on('browser:agent-activity', (_event, e: AgentActivity) => {
  for (const listener of browserAgentActivityListeners) listener(e);
});

ipcRenderer.on('browser:agent-resize', (_event, e: AgentResize) => {
  for (const listener of browserAgentResizeListeners) listener(e);
});

ipcRenderer.on('browser:auth-request', (_event, e: BrowserAuthRequest) => {
  for (const listener of browserAuthRequestListeners) listener(e);
});

ipcRenderer.on('browser:auth-cancel', (_event, e: BrowserAuthCancel) => {
  for (const listener of browserAuthCancelListeners) listener(e);
});

ipcRenderer.on('browser:cert-request', (_event, e: BrowserCertRequest) => {
  for (const listener of browserCertRequestListeners) listener(e);
});

ipcRenderer.on('browser:cert-cancel', (_event, e: BrowserCertCancel) => {
  for (const listener of browserCertCancelListeners) listener(e);
});

ipcRenderer.on('browser:pages-changed', (_event, snapshot: ServicePagesSnapshot) => {
  for (const listener of browserPagesChangedListeners) listener(snapshot);
});

ipcRenderer.on('browser:page-state', (_event, state: ServicePageState) => {
  for (const listener of browserPageStateListeners) listener(state);
});

ipcRenderer.on('browser:page-frame', (_event, frame: PageFrame) => {
  for (const listener of browserPageFrameListeners) listener(frame);
});

ipcRenderer.on('browser:download-saved', (_event, saved: SavedDownload) => {
  for (const listener of browserDownloadSavedListeners) listener(saved);
});

ipcRenderer.on('app:window-focus', (_event, focused: boolean) => {
  for (const listener of windowFocusListeners) listener(focused);
});

ipcRenderer.on('app:ui-changed', (_event, ui: UiFile) => {
  for (const listener of uiChangedListeners) listener(ui);
});

const relaySetupListeners = new Set<(event: RelaySetupEvent) => void>();
ipcRenderer.on('relay-setup:event', (_event, payload: RelaySetupEvent) => {
  for (const listener of relaySetupListeners) listener(payload);
});
const remoteListeners = new Set<(event: RemoteEvent) => void>();
ipcRenderer.on('remote:event', (_event, payload: RemoteEvent) => {
  for (const listener of remoteListeners) listener(payload);
});

ipcRenderer.on('app:update-state', (_event, state: UpdateState) => {
  for (const listener of updateListeners) listener(state);
});

ipcRenderer.on('voice:progress', (_event, progress: DownloadProgress) => {
  for (const listener of voiceProgressListeners) listener(progress);
});

ipcRenderer.on('app:assistant-voice-state', (_event, state: TtsEngineState) => {
  for (const listener of assistantVoiceStateListeners) listener(state);
});


/**
 * Единственный выход рендерера наружу. Всё идёт через `ipcRenderer.invoke`/`send`
 * на белый список каналов, который проверяет `ipc.ts` в основном процессе —
 * рендерер не может позвать ничего произвольного, даже зная имя канала.
 */
// Реализация ниже нарочно нетипизирована по дженерику `M`: мост через IPC
// стирает связь между методом и его параметрами/результатом на границе
// процессов, а вызывающая сторона (`ParleyBridge`) типизирована как раз для
// того, чтобы эту связь вернуть на стороне рендерера.
// Песочница не умеет require локального shared CJS chunk: initializer намеренно
// повторён из works-sync.ts, иначе два preload-входа выделяют его в общий chunk.
function createWorksSyncBridge(ipc: Pick<IpcRenderer, 'on' | 'send'>): WorksSyncBridge {
  let nextStream = 0;
  type Consumer = { stream: number; batch: Parameters<WorksSyncBridge['subscribe']>[0];
    status: Parameters<WorksSyncBridge['subscribe']>[1]; last: WorksSyncSurfaceStatus | null; failed: boolean };
  let consumer: Consumer | null = null;
  ipc.on('works-sync:batch', async (_event, stream: number, delivery: number, batch: WorksSyncSurfaceBatch) => {
    const current = consumer;
    if (current === null || current.stream !== stream || current.failed) return;
    try {
      await current.batch(batch);
      if (consumer === current && current.stream === stream && !current.failed) ipc.send('works-sync:ack', stream, delivery);
    } catch {
      if (consumer !== current || current.stream !== stream) return;
      current.failed = true;
      const failure: WorksSyncSurfaceStatus = { state: 'error', epoch: current.last?.epoch ?? batch.transaction.epoch,
        applied: current.last?.applied ?? batch.transaction.base, error: 'protocol', retryable: true };
      current.last = failure;
      ipc.send('works-sync:unsubscribe', stream);
      // Ошибка сохраняется до явного ремонта; callback остаётся для новой подписки.
      try { current.status(failure); } catch { /* Consumer status callback also failed. */ }
    }
  });
  ipc.on('works-sync:status', (_event, stream: number, status: WorksSyncSurfaceStatus) => {
    if (consumer?.stream !== stream || consumer.failed) return;
    consumer.last = status;
    consumer.status(status);
  });
  return {
    subscribe(batch, status) {
      if (consumer !== null) ipc.send('works-sync:unsubscribe', consumer.stream);
      const current: Consumer = { stream: ++nextStream, batch, status, last: null, failed: false };
      consumer = current;
      ipc.send('works-sync:subscribe', current.stream);
      return () => {
        if (consumer !== current) return;
        consumer = null;
        ipc.send('works-sync:unsubscribe', current.stream);
      };
    },
    retry: () => {
      if (consumer?.failed) {
        consumer.stream = ++nextStream;
        consumer.failed = false;
        ipc.send('works-sync:subscribe', consumer.stream);
      }
      ipc.send('works-sync:retry');
    },
  };
}


const bridge = {
  worksSync: createWorksSyncBridge(ipcRenderer),
  guest: {
    previewStatus: (params: Parameters<ParleyBridge['guest']['previewStatus']>[0]) => ipcRenderer.invoke('guest:previewStatus', params),
    previewStart: (params: Parameters<ParleyBridge['guest']['previewStart']>[0]) => ipcRenderer.invoke('guest:previewStart', params),
    previewStop: (params: Parameters<ParleyBridge['guest']['previewStop']>[0]) => ipcRenderer.invoke('guest:previewStop', params),
    availability: (params: Parameters<ParleyBridge['guest']['availability']>[0]) => ipcRenderer.invoke('guest:availability', params),
    create: (params: Parameters<ParleyBridge['guest']['create']>[0]) => ipcRenderer.invoke('guest:create', params),
    status: (params: Parameters<ParleyBridge['guest']['status']>[0]) => ipcRenderer.invoke('guest:status', params),
    resume: (params: Parameters<ParleyBridge['guest']['resume']>[0]) => ipcRenderer.invoke('guest:resume', params),
    finish: (params: Parameters<ParleyBridge['guest']['finish']>[0]) => ipcRenderer.invoke('guest:finish', params),
    reopen: (params: Parameters<ParleyBridge['guest']['reopen']>[0]) => ipcRenderer.invoke('guest:reopen', params),
    restart: (params: Parameters<ParleyBridge['guest']['restart']>[0]) => ipcRenderer.invoke('guest:restart', params),
    dismiss: (params: Parameters<ParleyBridge['guest']['dismiss']>[0]) => ipcRenderer.invoke('guest:dismiss', params),
    invite: (params: Parameters<ParleyBridge['guest']['invite']>[0]) => ipcRenderer.invoke('guest:invite', params),
    replace: (params: Parameters<ParleyBridge['guest']['replace']>[0]) => ipcRenderer.invoke('guest:replace', params),
    inviteStatus: (params: Parameters<ParleyBridge['guest']['inviteStatus']>[0]) => ipcRenderer.invoke('guest:inviteStatus', params),
    revoke: (params: Parameters<ParleyBridge['guest']['revoke']>[0]) => ipcRenderer.invoke('guest:revoke', params),
    request: (params: Parameters<ParleyBridge['guest']['request']>[0]) => ipcRenderer.invoke('guest:request', params),
  },
  link: {
    create: (params: Parameters<ParleyBridge['link']['create']>[0]) => ipcRenderer.invoke('link:create', params),
    status: (params: Parameters<ParleyBridge['link']['status']>[0]) => ipcRenderer.invoke('link:status', params),
    update: (params: Parameters<ParleyBridge['link']['update']>[0]) => ipcRenderer.invoke('link:update', params),
    close: (params: Parameters<ParleyBridge['link']['close']>[0]) => ipcRenderer.invoke('link:close', params),
    personRights: (params: Parameters<ParleyBridge['link']['personRights']>[0]) => ipcRenderer.invoke('link:personRights', params),
    personRemove: (params: Parameters<ParleyBridge['link']['personRemove']>[0]) => ipcRenderer.invoke('link:personRemove', params),
  },
  locale: (): unknown => ipcRenderer.sendSync('app:locale'),
  call: (method: MethodName, params: unknown) => ipcRenderer.invoke('host:call', method, params),
  notify: (method: NotificationName, params: unknown) => {
    ipcRenderer.send('host:notify', method, params);
  },
  on: (event: EventName, listener: (data: unknown) => void) => {
    let set = eventListeners.get(event);
    if (!set) {
      set = new Set();
      eventListeners.set(event, set);
    }
    set.add(listener);
    return () => eventListeners.get(event)?.delete(listener);
  },
  onStatus: (listener: (status: HostStatus) => void) => {
    statusListeners.add(listener);
    if (lastStatus !== null) listener(lastStatus);
    return () => statusListeners.delete(listener);
  },
  activitySnapshot: () => ipcRenderer.invoke('host:activity-snapshot'),
  noticesSnapshot: () => ipcRenderer.invoke('host:notices-snapshot'),
  app: {
    openExternal: (url: string) => ipcRenderer.invoke('app:open-external', url) as Promise<void>,
    notify: (note: AppNote) => {
      ipcRenderer.send('app:notify', note);
    },
    onFocusTarget: (listener: (target: FocusTarget) => void) => {
      focusTargetListeners.add(listener);
      if (heldFocusTarget !== null) {
        const target = heldFocusTarget;
        heldFocusTarget = null;
        listener(target);
      } else {
        // Цель, отложенная main, пока окно грузилось (клик при закрытом окне).
        void (ipcRenderer.invoke('app:take-focus-target') as Promise<FocusTarget | null>)
          .then((target) => {
            if (target !== null) deliverFocusTarget(target);
          })
          .catch(() => {});
      }
      return () => focusTargetListeners.delete(listener);
    },
    reportSessionVisibility: (report: SessionVisibilityReport) => ipcRenderer.send('app:session-visibility', report),
    setBadge: (count: number) => {
      ipcRenderer.send('app:set-badge', count);
    },
    chooseFolder: () => ipcRenderer.invoke('app:choose-folder') as Promise<string | null>,
    chooseFiles: () => ipcRenderer.invoke('app:choose-files') as Promise<string[]>,
    version: () => ipcRenderer.invoke('app:version') as Promise<string | null>,
    checkForUpdates: () => ipcRenderer.invoke('app:check-for-updates') as Promise<UpdateCheckResult>,
    aboutInfo: () => ipcRenderer.invoke('app:about-info') as Promise<AboutInfo>,
    restartHost: () => ipcRenderer.invoke('app:restart-host') as Promise<void>,
    reconnect: () => ipcRenderer.invoke('app:reconnect') as Promise<void>,
    loadLayout: (workKey: string) =>
      ipcRenderer.invoke('app:load-layout', workKey) as Promise<WorkLayout | null>,
    saveLayout: (workKey: string, layout: WorkLayout) =>
      ipcRenderer.invoke('app:save-layout', workKey, layout) as Promise<void>,
    removeLayout: (workKey: string) => ipcRenderer.invoke('app:remove-layout', workKey) as Promise<void>,
    retainLayouts: (workKeys: string[]) =>
      ipcRenderer.invoke('app:retain-layouts', workKeys) as Promise<void>,
    loadUi: () => ipcRenderer.invoke('app:load-ui') as Promise<UiFile>,
    saveUi: (patch: Partial<Omit<UiFile, 'version'>>) =>
      ipcRenderer.invoke('app:save-ui', patch) as Promise<UiFile>,
    openAssistant: () => ipcRenderer.send('app:assistant-open'),
    assistantShortcut: () => ipcRenderer.invoke('app:assistant-shortcut') as Promise<AssistantShortcutStatus>,
    assistantShortcutSuspend: (on: boolean) => ipcRenderer.send('app:assistant-shortcut-suspend', on),
    islandShortcut: () => ipcRenderer.invoke('app:island-shortcut') as Promise<AssistantShortcutStatus>,
    islandShortcutSuspend: (on: boolean) => ipcRenderer.send('app:island-shortcut-suspend', on),
    assistantVoiceState: () => ipcRenderer.invoke('app:assistant-voice-state') as Promise<TtsEngineState>,
    onAssistantVoiceState: (listener: (state: TtsEngineState) => void) => {
      assistantVoiceStateListeners.add(listener);
      return () => assistantVoiceStateListeners.delete(listener);
    },
    loadNotes: (workKey: string, sessionId: string) =>
      ipcRenderer.invoke('app:load-notes', workKey, sessionId) as Promise<{ file: NotesFile; corruptedTo: string | null }>,
    saveNotes: (workKey: string, sessionId: string, notes: NotesFile) =>
      ipcRenderer.invoke('app:save-notes', workKey, sessionId, notes) as Promise<void>,
    setAppearance: (mode: Appearance) =>
      ipcRenderer.invoke('app:set-appearance', mode) as Promise<void>,
    onAppearance: (listener: (dark: boolean) => void) => {
      appearanceListeners.add(listener);
      if (lastAppearance !== null) listener(lastAppearance);
      return () => appearanceListeners.delete(listener);
    },
    // Синхронно: окно ставит `.dark` до первого кадра React, без белой вспышки (спека 4.7).
    isDark: () => ipcRenderer.sendSync('app:is-dark') === true,
    islandActive: () => ipcRenderer.sendSync('app:island-active') === true,
    onMenu: (listener: (id: ActionId) => void) => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
    onWindowFocus: (listener: (focused: boolean) => void) => {
      windowFocusListeners.add(listener);
      return () => windowFocusListeners.delete(listener);
    },
    onUiChanged: (listener: (ui: UiFile) => void) => {
      uiChangedListeners.add(listener);
      return () => uiChangedListeners.delete(listener);
    },
    titlebarDoubleClick: () => {
      ipcRenderer.send('app:titlebar-double-click');
    },
    openBacklog: (projectPath: string) => ipcRenderer.invoke('app:open-backlog', projectPath),
    openDecision: (projectPath: string, file: string) => ipcRenderer.invoke('app:open-decision', projectPath, file),
    openSharedFile: (projectPath: string, file: string) => ipcRenderer.invoke('app:open-shared-file', projectPath, file),
    parleyMd: (projectPath: string, create: boolean) =>
      ipcRenderer.invoke('app:parley-md', projectPath, create) as Promise<{ exists: boolean; created: boolean }>,
    saveRecipe: (request: RecipeSaveRequest) => ipcRenderer.invoke('app:save-recipe', request) as Promise<RecipeSaveResult>,
    saveDiagnostics: (options: { profile: boolean }) =>
      ipcRenderer.invoke('app:save-diagnostics', options) as Promise<DiagnosticsSaveResult>,
    revealWork: (projectPath: string, workId: string) =>
      ipcRenderer.invoke('app:reveal-work', projectPath, workId) as Promise<void>,
    openPath: (absPath: string) => ipcRenderer.invoke('app:open-path', absPath) as Promise<'opened' | 'revealed'>,
    showInFinder: (absPath: string) => ipcRenderer.invoke('app:show-in-finder', absPath) as Promise<void>,
    paste: () => {
      ipcRenderer.send('app:paste');
    },
    pathForFile: (file: File) => webUtils.getPathForFile(file),
    saveDropImage: (source: 'clipboard') =>
      ipcRenderer.invoke('app:save-drop-image', source) as Promise<string | null>,
    importDropImage: (absPath: string) => ipcRenderer.invoke('app:import-drop-image', absPath) as Promise<string>,
    imageThumbnail: (path: string, maxPx?: number) =>
      ipcRenderer.invoke('app:image-thumbnail', path, maxPx) as Promise<string | null>,
    setDirtyBuffers: (count: number) => {
      ipcRenderer.send('app:dirty-buffers', count);
    },
    onConfirmClose: (listener: () => void) => {
      confirmCloseListeners.add(listener);
      return () => confirmCloseListeners.delete(listener);
    },
    answerClose: (answer: CloseAnswer) => {
      ipcRenderer.send('app:close-answer', answer);
    },
    getUpdateState: () => ipcRenderer.invoke('app:get-update-state') as Promise<UpdateState>,
    onUpdateState: (listener: (state: UpdateState) => void) => {
      // Событие, пришедшее раньше ответа на запрос, новее ответа: ответ его не затирает.
      let fresh = false;
      const wrapped = (state: UpdateState): void => {
        fresh = true;
        listener(state);
      };
      updateListeners.add(wrapped);
      // Состояние до подписки (окно ещё грузилось или показывало «Connecting…»); отписавшемуся ответ не нужен.
      void (ipcRenderer.invoke('app:get-update-state') as Promise<UpdateState>)
        .then((state) => {
          if (!fresh && updateListeners.has(wrapped)) listener(state);
        })
        .catch(() => {});
      return () => updateListeners.delete(wrapped);
    },
    downloadUpdate: () => ipcRenderer.invoke('app:download-update') as Promise<void>,
    cancelUpdateDownload: () => ipcRenderer.invoke('app:cancel-update-download') as Promise<void>,
    installUpdate: () => ipcRenderer.invoke('app:install-update') as Promise<void>,
    takeUpdateResult: () => ipcRenderer.invoke('app:take-update-result') as Promise<UpdateResult | null>,
  },
  remote: {
    call: <N extends RemoteCallName>(name: N, params: RemoteCalls[N]['params']) =>
      ipcRenderer.invoke('remote:call', name, params) as Promise<RemoteCalls[N]['result']>,
    on: (listener: (event: RemoteEvent) => void) => {
      remoteListeners.add(listener);
      return () => remoteListeners.delete(listener);
    },
  },
  relaySetup: {
    call: <N extends RelaySetupCallName>(name: N, params: RelaySetupCalls[N]['params']) =>
      ipcRenderer.invoke('relay-setup:call', name, params) as Promise<RelaySetupCalls[N]['result']>,
    on: (listener: (event: RelaySetupEvent) => void) => {
      relaySetupListeners.add(listener);
      return () => relaySetupListeners.delete(listener);
    },
  },
  files: {
    stat: (root: FileRoot, paths: string[]) =>
      ipcRenderer.invoke('files:stat', root, paths) as Promise<Array<FileStat | null>>,
    locate: (workKey: string, absPaths: string[], options?: { external?: boolean }) =>
      ipcRenderer.invoke('files:locate', workKey, absPaths, options) as Promise<Array<Located | null>>,
    list: (root: FileRoot, dir: string) => ipcRenderer.invoke('files:list', root, dir) as Promise<DirEntry[]>,
    readText: (root: FileRoot, path: string) => ipcRenderer.invoke('files:read-text', root, path) as Promise<TextFile>,
    readBytes: (root: FileRoot, path: string, limit?: number) =>
      ipcRenderer.invoke('files:read-bytes', root, path, limit) as Promise<Uint8Array>,
    write: (root: FileRoot, path: string, text: string, expectedMtimeMs: number | null) =>
      ipcRenderer.invoke('files:write', root, path, text, expectedMtimeMs) as Promise<WriteResult>,
    watch: (root: FileRoot, path: string) => ipcRenderer.invoke('files:watch', root, path) as Promise<string>,
    unwatch: (id: string) => ipcRenderer.invoke('files:unwatch', id) as Promise<void>,
    onChanged: (listener: (e: FileChangedEvent) => void) => {
      fileChangedListeners.add(listener);
      return () => fileChangedListeners.delete(listener);
    },
    onTreeChanged: (listener: (e: TreeChangedEvent) => void) => {
      treeChangedListeners.add(listener);
      return () => treeChangedListeners.delete(listener);
    },
    lsFiles: (root: FileRoot) => ipcRenderer.invoke('files:ls-files', root) as Promise<FileList>,
    grep: (root: FileRoot, query: GrepQuery, signalId: string) =>
      ipcRenderer.invoke('files:grep', root, query, signalId) as Promise<GrepResult>,
    cancel: (signalId: string) => ipcRenderer.invoke('files:cancel', signalId) as Promise<void>,
    gitShow: (root: FileRoot, rev: string, path: string) =>
      ipcRenderer.invoke('files:git-show', root, rev, path) as Promise<TextFile | null>,
    gitCommitFiles: (root: FileRoot, hash: string) =>
      ipcRenderer.invoke('files:git-commit-files', root, hash) as Promise<DiffFile[]>,
    gitStatus: (root: FileRoot) =>
      ipcRenderer.invoke('files:git-status', root) as Promise<Record<string, GitStatusLetter>>,
  },
  browser: {
    openDevTools: (webContentsId: number) => ipcRenderer.invoke('browser:open-devtools', webContentsId) as Promise<void>,
    find: (webContentsId: number, text: string, forward: boolean) =>
      ipcRenderer.invoke('browser:find', webContentsId, text, forward) as Promise<{ matches: number; active: number }>,
    stopFind: (webContentsId: number) => ipcRenderer.invoke('browser:stop-find', webContentsId) as Promise<void>,
    zoom: (webContentsId: number, step: 1 | -1 | 0) =>
      ipcRenderer.invoke('browser:zoom', webContentsId, step) as Promise<void>,
    clearData: () => ipcRenderer.invoke('browser:clear-data') as Promise<void>,
    pickStart: (webContentsId: number) =>
      ipcRenderer.invoke('browser:pick-start', webContentsId) as Promise<PickResult | null>,
    pickCancel: (webContentsId: number) => ipcRenderer.invoke('browser:pick-cancel', webContentsId) as Promise<void>,
    onOpenTab: (listener: (e: BrowserOpenTab) => void) => {
      browserOpenTabListeners.add(listener);
      return () => browserOpenTabListeners.delete(listener);
    },
    onFavicon: (listener: (e: BrowserFavicon) => void) => {
      browserFaviconListeners.add(listener);
      return () => browserFaviconListeners.delete(listener);
    },
    onFocus: (listener: (e: { webContentsId: number }) => void) => {
      browserFocusListeners.add(listener);
      return () => browserFocusListeners.delete(listener);
    },
    saveContext: (input: ContextInput) => ipcRenderer.invoke('browser:save-context', input) as Promise<SavedContext>,
    readContext: (filePath: string) => ipcRenderer.invoke('browser:read-context', filePath) as Promise<ContextFileBytes>,
    annotateStart: (webContentsId: number) => ipcRenderer.invoke('browser:annotate-start', webContentsId) as Promise<AnnotationPick | null>,
    annotateCancel: (webContentsId: number) => ipcRenderer.invoke('browser:annotate-cancel', webContentsId) as Promise<void>,
    annotateSync: (webContentsId: number, pins: AnnotationPin[]) =>
      ipcRenderer.invoke('browser:annotate-sync', webContentsId, pins) as Promise<AnnotationPosition[]>,
    annotateCapture: (webContentsId: number) => ipcRenderer.invoke('browser:annotate-capture', webContentsId) as Promise<{ path: string | null }>,
    devtoolsSnapshot: (webContentsId: number) =>
      ipcRenderer.invoke('browser:devtools-snapshot', webContentsId) as Promise<DevtoolsSnapshot>,
    devtoolsClear: (webContentsId: number) => ipcRenderer.invoke('browser:devtools-clear', webContentsId) as Promise<void>,
    devtoolsReady: (webContentsId: number) => ipcRenderer.invoke('browser:devtools-ready', webContentsId) as Promise<void>,
    responseBody: (webContentsId: number, requestId: string) =>
      ipcRenderer.invoke('browser:response-body', webContentsId, requestId) as Promise<ResponseBody | null>,
    onDevtools: (listener: (batch: DevtoolsBatch) => void) => {
      browserDevtoolsListeners.add(listener);
      return () => browserDevtoolsListeners.delete(listener);
    },
    setViewport: (webContentsId: number, spec: ViewportSpec | null, area: { width: number; height: number }) =>
      ipcRenderer.invoke('browser:set-viewport', webContentsId, spec, area) as Promise<{ scale: number }>,
    onAgentOpenTab: (listener: (e: AgentOpenTab) => void) => {
      browserAgentOpenTabListeners.add(listener);
      return () => browserAgentOpenTabListeners.delete(listener);
    },
    agentOpenTabResult: (requestId: string, result: AgentOpenTabResult) =>
      ipcRenderer.invoke('browser:agent-open-tab-result', requestId, result) as Promise<void>,
    registerTab: (e: AgentPageRegistration) => ipcRenderer.invoke('browser:register-tab', e) as Promise<void>,
    onAgentActivity: (listener: (e: AgentActivity) => void) => {
      browserAgentActivityListeners.add(listener);
      return () => browserAgentActivityListeners.delete(listener);
    },
    agentCaptureReady: (id: string) => ipcRenderer.invoke('browser:agent-capture-ready', id) as Promise<void>,
    onAgentResize: (listener: (e: AgentResize) => void) => {
      browserAgentResizeListeners.add(listener);
      return () => browserAgentResizeListeners.delete(listener);
    },
    rememberCredentials: (webContentsId: number, url: string) => ipcRenderer.invoke('browser:remember-credentials', webContentsId, url) as Promise<void>,
    claimCredentials: (webContentsId: number, pageId: string) => ipcRenderer.invoke('browser:claim-credentials', webContentsId, pageId) as Promise<void>,
    onAuthRequest: (listener: (e: BrowserAuthRequest) => void) => {
      browserAuthRequestListeners.add(listener);
      return () => browserAuthRequestListeners.delete(listener);
    },
    onAuthCancel: (listener: (e: BrowserAuthCancel) => void) => {
      browserAuthCancelListeners.add(listener);
      return () => browserAuthCancelListeners.delete(listener);
    },
    authResponse: (requestId: string, credentials: { username: string; password: string } | null) =>
      ipcRenderer.invoke('browser:auth-response', requestId, credentials === null ? null : credentials.username, credentials?.password) as Promise<void>,
    onCertRequest: (listener: (e: BrowserCertRequest) => void) => {
      browserCertRequestListeners.add(listener);
      return () => browserCertRequestListeners.delete(listener);
    },
    onCertCancel: (listener: (e: BrowserCertCancel) => void) => {
      browserCertCancelListeners.add(listener);
      return () => browserCertCancelListeners.delete(listener);
    },
    certResponse: (requestId: string, answer: { fingerprint: string; remember: boolean } | null) =>
      ipcRenderer.invoke('browser:cert-response', requestId, answer === null ? null : answer.fingerprint, answer?.remember === true) as Promise<void>,
    agentStop: (webContentsId: number) => ipcRenderer.invoke('browser:agent-stop', webContentsId) as Promise<void>,
    agentFocusReady: (id: string, ok: boolean) => ipcRenderer.invoke('browser:agent-focus-ready', id, ok) as Promise<void>,
    servicePages: () => ipcRenderer.invoke('browser:service-pages') as Promise<boolean>,
    pagesOf: (workKey: string) => ipcRenderer.invoke('browser:pages-of', workKey) as Promise<ServicePagesSnapshot>,
    pageStateOf: (workKey: string, pageId: string) =>
      ipcRenderer.invoke('browser:page-state-of', workKey, pageId) as Promise<ServicePageState>,
    onPagesChanged: (listener: (snapshot: ServicePagesSnapshot) => void) => {
      browserPagesChangedListeners.add(listener);
      return () => browserPagesChangedListeners.delete(listener);
    },
    onPageState: (listener: (state: ServicePageState) => void) => {
      browserPageStateListeners.add(listener);
      return () => browserPageStateListeners.delete(listener);
    },
    pageOpen: (workKey: string, ownerKey: string, page: { id: string; url: string; viewport?: ViewportSpec }) =>
      ipcRenderer.invoke('browser:page-open', workKey, ownerKey, page) as Promise<HumanResult>,
    pageClose: (workKey: string, pageId: string) => ipcRenderer.invoke('browser:page-close', workKey, pageId) as Promise<HumanResult>,
    pageCommand: (workKey: string, pageId: string, command: PageCommand) =>
      ipcRenderer.invoke('browser:page-command', workKey, pageId, command) as Promise<HumanResult>,
    pagePresent: (workKey: string, pageId: string, size: { width: number; height: number }) =>
      ipcRenderer.invoke('browser:page-present', workKey, pageId, size) as Promise<HumanResult>,
    pageUnpresent: (workKey: string, pageId: string) => ipcRenderer.invoke('browser:page-unpresent', workKey, pageId) as Promise<void>,
    pageBusy: (workKey: string, pageId: string, busy: boolean) => ipcRenderer.invoke('browser:page-busy', workKey, pageId, busy) as Promise<void>,
    onPageFrame: (listener: (frame: PageFrame) => void) => {
      browserPageFrameListeners.add(listener);
      return () => browserPageFrameListeners.delete(listener);
    },
    onDownloadSaved: (listener: (event: SavedDownload) => void) => {
      browserDownloadSavedListeners.add(listener);
      return () => browserDownloadSavedListeners.delete(listener);
    },
    pageFrameAck: (workKey: string, pageId: string, seq: number) => ipcRenderer.invoke('browser:page-frame-ack', workKey, pageId, seq) as Promise<void>,
    pageInput: (workKey: string, pageId: string, events: PageInputEvent[]) => ipcRenderer.invoke('browser:page-input', workKey, pageId, events) as Promise<void>,
    panelPaused: (workKey: string, ownerKey: string, paused: boolean) =>
      ipcRenderer.invoke('browser:panel-paused', workKey, ownerKey, paused) as Promise<void>,
    panelDrop: (workKey: string, ownerKey: string) => ipcRenderer.invoke('browser:panel-drop', workKey, ownerKey) as Promise<void>,
  },
  voice: {
    listModels: () => ipcRenderer.invoke('voice:list-models') as Promise<VoiceModelId[]>,
    downloadModel: (id: VoiceModelId) => ipcRenderer.invoke('voice:download-model', id) as Promise<DownloadResult>,
    cancelDownload: (id: VoiceModelId) => ipcRenderer.invoke('voice:cancel-download', id) as Promise<void>,
    removeModel: (id: VoiceModelId) => ipcRenderer.invoke('voice:remove-model', id) as Promise<void>,
    onProgress: (listener: (progress: DownloadProgress) => void) => {
      voiceProgressListeners.add(listener);
      return () => {
        voiceProgressListeners.delete(listener);
      };
    },
    transcribe: (request: TranscribeRequest) => ipcRenderer.invoke('voice:transcribe', request) as Promise<TranscribeResult>,
    micStatus: () => ipcRenderer.invoke('voice:mic-status') as Promise<MicStatus>,
    requestMic: () => ipcRenderer.invoke('voice:request-mic') as Promise<boolean>,
    openMicSettings: () => ipcRenderer.invoke('voice:open-mic-settings') as Promise<void>,
  },
};

contextBridge.exposeInMainWorld('parley', bridge as unknown as ParleyBridge);
