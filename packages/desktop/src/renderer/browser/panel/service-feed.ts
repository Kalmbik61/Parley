/**
 * Лента страниц сервиса в окне (спека страниц сервиса, этап 2): окно узнаёт о панелях от main — снимки работы, состояние
 * каждой страницы, открытие страницы агентом. Прежний реестр окна (`agent-registry.ts`) на этом пути молчит.
 *
 * Путь выключен (`servicePages()` ответил `false` или отказал) — модуль не делает ничего: ни подписок, ни запросов.
 * Включён — `setServicePath(bridge)`, подписки на раскладки и события main. Остановка снимает подписки и забывает всё.
 */
import { toast } from 'sonner';
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { ParleyBridge } from '../../../shared/bridge.js';
import type { AgentActivity, ServicePagesSnapshot, ServicePageState } from '../../../shared/browser-types.js';
import { S } from '../../../shared/strings.js';
import { withServicePanels } from '../../layout/panels.js';
import { useLayoutStore } from '../../layout/store.js';
import { useBrowserStore, type BrowserTabState } from '../store.js';
import { agentOpenedPage } from './actions.js';
import { setServicePath, wantedPages } from './service-path.js';

export interface ServicePagesState {
  /** Состояние страниц по id страницы (id один на всё окно). */
  states: Record<string, ServicePageState>;
}

export const useServicePages: UseBoundStore<StoreApi<ServicePagesState>> = create<ServicePagesState>(() => ({ states: {} }));

/** Работы, о которых спросил main; последний снимок каждой; идущие запросы состояния (`workKey\npageId`). */
const asked = new Set<string>();
const snapshots = new Map<string, ServicePagesSnapshot>();
const pending = new Set<string>();

/** Id страниц последнего снимка работы. */
function pageIdsOf(snapshot: ServicePagesSnapshot | undefined): Set<string> {
  const ids = new Set<string>();
  for (const panel of Object.values(snapshot?.panels ?? {})) for (const page of panel.pages) ids.add(page.id);
  return ids;
}

/** Убрать состояние страницы и запись окна о ней. */
function forgetPage(pageId: string): void {
  if (pageId in useServicePages.getState().states) {
    const rest = { ...useServicePages.getState().states };
    delete rest[pageId];
    useServicePages.setState({ states: rest });
  }
  useBrowserStore.getState().remove(pageId);
}

/** Поля состояния страницы сервиса, которые окно держит в записи вкладок (`useBrowserStore`). */
export function tabStateOf(state: ServicePageState): Partial<BrowserTabState> {
  return {
    title: state.title === '' ? null : state.title,
    favicon: state.favicon,
    loading: state.loading,
    canGoBack: state.canGoBack,
    canGoForward: state.canGoForward,
    crashed: state.crashed,
    webContentsId: state.webContentsId,
    loadFailed: state.loadError !== null,
  };
}

function applyState(workKey: string, state: ServicePageState): void {
  if (!asked.has(workKey) || !pageIdsOf(snapshots.get(workKey)).has(state.pageId)) return;
  useServicePages.setState((current) => ({ states: { ...current.states, [state.pageId]: state } }));
  useBrowserStore.getState().update(state.pageId, tabStateOf(state));
}

function applySnapshot(bridge: ParleyBridge, snapshot: ServicePagesSnapshot): void {
  const { workKey } = snapshot;
  if (!asked.has(workKey)) return;
  const before = pageIdsOf(snapshots.get(workKey));
  snapshots.set(workKey, snapshot);
  const now = pageIdsOf(snapshot);
  if (useLayoutStore.getState().hydrated[workKey] === true) {
    useLayoutStore.getState().apply(workKey, (layout) => withServicePanels(layout, snapshot.panels, wantedPages));
  }
  for (const id of now) wantedPages.delete(id);
  for (const id of before) if (!now.has(id)) forgetPage(id);
  for (const id of now) {
    if (id in useServicePages.getState().states || pending.has(`${workKey}\n${id}`)) continue;
    const key = `${workKey}\n${id}`;
    pending.add(key);
    bridge.browser.pageStateOf(workKey, id).then(
      (state) => {
        pending.delete(key);
        applyState(workKey, state);
      },
      () => {
        // Страницу успели закрыть.
        pending.delete(key);
      },
    );
  }
}

/** Работа пропала из раскладок окна: main о ней больше не спрашивается, её страницы забываются. */
function forgetWork(workKey: string): void {
  for (const id of pageIdsOf(snapshots.get(workKey))) forgetPage(id);
  asked.delete(workKey);
  snapshots.delete(workKey);
  for (const key of [...pending]) if (key.startsWith(`${workKey}\n`)) pending.delete(key);
}

function syncWorks(bridge: ParleyBridge): void {
  const hydrated = useLayoutStore.getState().hydrated;
  for (const workKey of [...asked]) if (hydrated[workKey] !== true) forgetWork(workKey);
  for (const workKey of Object.keys(hydrated)) {
    if (asked.has(workKey)) continue;
    asked.add(workKey);
    bridge.browser.pagesOf(workKey).then(
      (snapshot) => applySnapshot(bridge, snapshot),
      (error: unknown) => console.warn('[parley] pagesOf failed', error),
    );
  }
}

function onActivity(event: AgentActivity): void {
  if (event.op !== 'open' || event.phase !== 'start') return;
  const found = Object.values(useServicePages.getState().states).find((state) => state.webContentsId === event.webContentsId);
  if (found !== undefined) agentOpenedPage(found.workKey, found.pageId, event.session);
}

/** Тесты: окно начинает с пустого состояния. */
export function resetServiceFeed(): void {
  asked.clear();
  snapshots.clear();
  pending.clear();
  wantedPages.clear();
  useServicePages.setState({ states: {} });
}

/** Запуск ленты (`AppShell`). Возвращает остановку. */
export function startServiceFeed(bridge: ParleyBridge): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  bridge.browser.servicePages().then(
    (enabled) => {
      if (stopped || !enabled) return;
      setServicePath(bridge);
      const offLayouts = useLayoutStore.subscribe(() => syncWorks(bridge));
      const offPages = bridge.browser.onPagesChanged((snapshot) => applySnapshot(bridge, snapshot));
      const offState = bridge.browser.onPageState((state) => applyState(state.workKey, state));
      const offActivity = bridge.browser.onAgentActivity(onActivity);
      // Скачивание, начатое человеком на зеркале страницы, main сохранил без диалога: сообщаем, куда оно легло.
      const offSaved = bridge.browser.onDownloadSaved((saved) => toast(S.browser.panel.downloadSaved(saved.name)));
      unsubscribe = () => {
        offLayouts();
        offPages();
        offState();
        offActivity();
        offSaved();
      };
      syncWorks(bridge);
    },
    () => undefined,
  );
  return () => {
    stopped = true;
    unsubscribe?.();
    unsubscribe = null;
    setServicePath(null);
    resetServiceFeed();
  };
}
