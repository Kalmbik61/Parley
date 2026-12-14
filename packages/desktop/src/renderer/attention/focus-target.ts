/**
 * Переход по клику на уведомление (кусок 4.3, спека 7.4): работа становится активной, вкладка
 * открывается или получает фокус; когда вкладка показана — вспышка, а у терминала прокрутка
 * вниз и фокус ввода. Только переход: ни ввода в терминал, ни ответов агенту от имени человека.
 */

import type { WindowWorkEntry } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { FocusTarget } from '../../shared/bridge.js';
import type { TabSpec } from '../../shared/layout-types.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { groups, openTab, updateTab } from '../layout/tree.js';
import { roomKey } from '../lib/room-view.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { builderHiddenKey, useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { useAgentGroups } from '../sidebar/agent-groups.js';
import { isLiveOwnSession, workRows, type CardRow } from '../sidebar/sort.js';
import { showSwarm } from '../sidebar/SwarmRow.js';
import { sidebarEntry } from '../sidebar/use-sidebar-sections.js';
import { showArchivedRooms, showClosedSessions } from '../sidebar/WorkCard.js';
import { terminalSurfaces, type TerminalSurfaceHandle } from '../terminal/surface-registry.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { flashTab } from './flash.js';

/** Сколько ждём вкладку и поверхность (план, «Числа»). */
const SHOWN_TIMEOUT_MS = 2000;
/**
 * Опрос в дополнение к подпискам: реестр поверхностей и DOM вкладки — не сторы, а вкладка
 * попадает в DOM коммитом React уже после записи в стор.
 */
const SHOWN_POLL_MS = 50;

export interface FocusTargetDeps {
  works: readonly WindowWorkEntry[];
  setActiveWork(workKey: string): void;
  openTab(workKey: string, tab: TabSpec): void; // apply(workKey, l => openTab(l, tab)); до hydrate — очередь (2.2)
  revealSession?(entry: WindowWorkEntry, workKey: string, sessionId: string): void;
  /**
   * true, когда вкладка — активная в своей группе отрисованной раскладки активной работы, а у терминала
   * поверхность видима (visibleSessionRefs: inert уже снят) и есть в terminalSurfaces. Подписка на сторы,
   * не дольше 2 с; не дождалась — false.
   */
  whenShown(workKey: string, tab: TabSpec): Promise<boolean>;
  surface(ref: SessionRef): TerminalSurfaceHandle | undefined; // terminalSurfaces.get(refKey(ref))
  flash(workKey: string, tabId: string): void;
}

/** Вкладка цели; null — работы, сессии или комнаты уже нет. */
function targetTab(target: FocusTarget, works: readonly WindowWorkEntry[]): { entry: WindowWorkEntry; workKey: string; tab: TabSpec } | null {
  const projectPath = target.kind === 'session' ? target.ref.projectPath : target.projectPath;
  const workId = target.kind === 'session' ? target.ref.workId : target.workId;
  const entry = works.find((item) => item.projectPath === projectPath && item.map.work.id === workId);
  if (entry === undefined) return null;
  const key = workKeyOf(projectPath, workId);
  switch (target.kind) {
    case 'session': {
      const { sessionId } = target.ref;
      const session = entry.map.sessions.find((session) => session.id === sessionId);
      if (session === undefined || isLiveOwnSession(session)) return null;
      return { entry, workKey: key, tab: { kind: 'terminal', id: tabId.terminal(sessionId), sessionId, ...(target.view !== undefined ? { view: target.view } : {}) } };
    }
    case 'mail':
      return { entry, workKey: key, tab: { kind: 'mail', id: tabId.mail() } };
    case 'room':
      if (!entry.map.rooms.some((room) => room.id === target.roomId)) return null;
      return { entry, workKey: key, tab: { kind: 'room', id: tabId.room(target.roomId), roomId: target.roomId } };
  }
}

/** Сразу — setActiveWork и openTab; после whenShown — flash, у терминала scrollToBottom и focus. false — цели больше нет. */
export function applyFocusTarget(target: FocusTarget, deps: FocusTargetDeps): boolean {
  const found = targetTab(target, deps.works);
  if (found === null) return false;
  const { workKey, tab } = found;
  if (target.kind === 'session') deps.revealSession?.(found.entry, workKey, target.ref.sessionId);
  deps.setActiveWork(workKey);
  // Работа ещё не показывалась — операция ждёт её `hydrate` в очереди (2.2).
  deps.openTab(workKey, tab);
  // Вспышка и фокус раньше, чем вкладка показана, бесполезны: работа могла быть вне LRU
  // (поверхностей нет), раскладка — не гидрирована, контейнер до коммита React — `inert`.
  void deps.whenShown(workKey, tab).then((shown) => {
    if (!shown) return;
    deps.flash(workKey, tab.id);
    if (target.kind !== 'session') return;
    const surface = deps.surface(target.ref);
    surface?.scrollToBottom();
    surface?.focus();
  });
  return true;
}

/** Раскрывает путь до строки Parley-агента, в том числе когда его строка находится в комнате или рое. */
function revealAgentSession(entry: WindowWorkEntry, key: string, sessionId: string): void {
  const listed = sidebarEntry(entry, builderHiddenKey(useParleyAgentsStore.getState()));
  if (!listed.map.sessions.some((session) => session.id === sessionId && session.role?.source === 'parley')) return;
  const { main, agents, closedAgents, closed, archived } = workRows(listed.map);
  const contains = (row: CardRow): boolean => {
    switch (row.kind) {
      case 'session': return row.session.id === sessionId;
      case 'room': return row.members.some((member) => member.id === sessionId);
      case 'swarm': return row.members.some((member) => member.session?.id === sessionId);
    }
  };
  const inClosedAgents = closedAgents.some(contains);
  const inAgents = inClosedAgents || agents.some(contains);
  const mainRow = main.find(contains);
  const closedRow = mainRow === undefined && !inAgents ? closed.find(contains) : undefined;
  const archivedRow = mainRow === undefined && !inAgents && closedRow === undefined ? archived.find(contains) : undefined;
  const row = mainRow ?? closedRow ?? archivedRow;
  if (!inAgents && row === undefined) return;

  const { projectPath, map } = entry;
  const { ui, patchUi, setProjectArchivedShown, setRoomExpanded } = useUiStore.getState();
  if (ui.collapsedProjects.includes(projectPath)) {
    patchUi({ collapsedProjects: ui.collapsedProjects.filter((project) => project !== projectPath) });
  }
  if (map.work.status === 'done' && !ui.showDoneWorks) patchUi({ showDoneWorks: true });
  if (map.work.status === 'archived') {
    if (ui.hiddenProjects.includes(projectPath)) {
      patchUi({ hiddenProjects: ui.hiddenProjects.filter((project) => project !== projectPath) });
    }
    setProjectArchivedShown(projectPath, true);
  }
  if (inAgents) useAgentGroups.getState().showAgents(key, true);
  if (inClosedAgents) useAgentGroups.getState().showClosedAgents(key, true);
  if (closedRow !== undefined) showClosedSessions(key, true);
  if (archivedRow !== undefined) showArchivedRooms(key, true);
  if (row?.kind === 'room') setRoomExpanded(roomKey(key, row.room.id), true);
  if (row?.kind === 'swarm') showSwarm(`${key}/${row.swarm.id}`, true);
}

function tabElement(workKey: string, id: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="tab"][data-work-key][data-tab-id]')].find(
    (element) => element.dataset.workKey === workKey && element.dataset.tabId === id,
  );
}

/** Условие `whenShown` по сторам, реестру поверхностей и DOM. */
function isShown(workKey: string, tab: TabSpec): boolean {
  const layoutState = useLayoutStore.getState();
  const layout = layoutState.layouts[workKey];
  if (layoutState.activeWorkKey !== workKey || layout === undefined) return false;
  if (!groups(layout).some((group) => group.activeTabId === tab.id)) return false;
  // Вкладка отрисована в контейнере, который уже не `inert`.
  const element = tabElement(workKey, tab.id);
  if (element === undefined || element.closest('[inert]') !== null) return false;
  if (tab.kind !== 'terminal') return true;
  const entry = useWorksStore.getState().entries.find((item) => workKeyOf(item.projectPath, item.map.work.id) === workKey);
  if (entry === undefined) return false;
  const key = refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: tab.sessionId });
  return useUiStore.getState().visibleSessionRefs[key] === true && terminalSurfaces.has(key);
}

/**
 * `whenShown` для App: подписка на сторы раскладки и окна плюс опрос, не дольше 2 с.
 * `signal` — отмена при размонтировании App: иначе опрос DOM переживал окно (в тестах — среду
 * jsdom: «document is not defined» из таймера после конца файла).
 */
export function whenShown(workKey: string, tab: TabSpec, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (shown: boolean): void => {
      if (done) return;
      done = true;
      offLayout();
      offUi();
      clearInterval(poll);
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      resolve(shown);
    };
    const onAbort = (): void => finish(false);
    const check = (): void => {
      if (isShown(workKey, tab)) finish(true);
    };
    const offLayout = useLayoutStore.subscribe(check);
    const offUi = useUiStore.subscribe(check);
    const poll = setInterval(check, SHOWN_POLL_MS);
    const timeout = setTimeout(() => finish(false), SHOWN_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    check();
  });
}

/**
 * Зависимости перехода из сторов окна — одна сборка на клик по уведомлению (`App.tsx`) и на
 * «Open S02» тоста отправки (`TerminalSurface.tsx`): поле, добавленное в `FocusTargetDeps`,
 * меняется здесь, а не в двух литералах. `works` — снимок на момент вызова. `signal` — отмена
 * ожидания показа (`whenShown`): App снимает её при размонтировании.
 */
export function buildFocusTargetDeps(signal?: AbortSignal): FocusTargetDeps {
  return {
    works: useWorksStore.getState().entries,
    revealSession: revealAgentSession,
    setActiveWork: (key) => useLayoutStore.getState().setActiveWork(key),
    openTab: (key, tab) => {
      useLayoutStore.getState().apply(key, (layout) => {
        const next = openTab(layout, tab);
        return tab.kind === 'terminal' && tab.view !== undefined ? updateTab(next, tab.id, { view: tab.view }) : next;
      });
    },
    whenShown: (key, tab) => whenShown(key, tab, signal),
    surface: (ref) => terminalSurfaces.get(refKey(ref)),
    flash: (key, id) => flashTab(key, id),
  };
}
