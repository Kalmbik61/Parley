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
import { PAGE_LEASE_MS } from '../../../shared/browser-panels.js';
import type { AgentActivity, ServicePagesSnapshot, ServicePageState } from '../../../shared/browser-types.js';
import { S } from '../../../shared/strings.js';
import { withServicePanels } from '../../layout/panels.js';
import { useLayoutStore } from '../../layout/store.js';
import { useBrowserStore, type BrowserTabState } from '../store.js';
import { agentOpenedPage } from './actions.js';
import { setServicePath, wantedPages } from './service-path.js';

/** Панель хозяина глазами окна: пауза, время последней операции агента, число страниц. */
export interface OwnerBrowser {
  paused: boolean;
  agentAt: number | null;
  pages: number;
}

export interface ServicePagesState {
  /** Состояние страниц по id страницы (id один на всё окно). */
  states: Record<string, ServicePageState>;
  /** Панели хозяев по работе и ключу хозяина (`ownerKey`); объект панели меняется, только когда меняются его поля. */
  panels: Record<string, Record<string, OwnerBrowser>>;
}

export const useServicePages: UseBoundStore<StoreApi<ServicePagesState>> = create<ServicePagesState>(() => ({ states: {}, panels: {} }));

/** Агент работал в этой панели меньше `PAGE_LEASE_MS` назад, и панель не на паузе. */
export function agentBrowsing(info: OwnerBrowser | undefined, now: number): boolean {
  return info !== undefined && !info.paused && info.agentAt !== null && now - info.agentAt < PAGE_LEASE_MS;
}

/** Панели работы из снимка; панель с теми же тремя полями остаётся прежним объектом, работа без перемен — прежней записью. */
function ownerPanelsOf(before: Record<string, OwnerBrowser> | undefined, snapshot: ServicePagesSnapshot): Record<string, OwnerBrowser> | undefined {
  const next: Record<string, OwnerBrowser> = {};
  let same = before !== undefined;
  for (const [key, panel] of Object.entries(snapshot.panels)) {
    const old = before?.[key];
    if (old !== undefined && old.paused === panel.paused && old.agentAt === panel.agentAt && old.pages === panel.pages.length) {
      next[key] = old;
    } else {
      next[key] = { paused: panel.paused, agentAt: panel.agentAt, pages: panel.pages.length };
      same = false;
    }
  }
  if (before !== undefined && Object.keys(before).length !== Object.keys(next).length) same = false;
  if (same) return before;
  return Object.keys(next).length === 0 ? undefined : next;
}

/** Записать панели работы в стор; ничего не изменилось — стор не трогается. */
function setPanels(snapshot: ServicePagesSnapshot): void {
  const { workKey } = snapshot;
  const before = useServicePages.getState().panels[workKey];
  const next = ownerPanelsOf(before, snapshot);
  if (next === before) return;
  const rest = { ...useServicePages.getState().panels };
  if (next === undefined) delete rest[workKey];
  else rest[workKey] = next;
  useServicePages.setState({ panels: rest });
}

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
  setPanels(snapshot);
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
  if (workKey in useServicePages.getState().panels) setPanels({ workKey, panels: {} });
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
  useServicePages.setState({ states: {}, panels: {} });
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
