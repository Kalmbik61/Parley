/**
 * Сайдбар работ как у Orca (кусок 3.3, спека 6.1–6.3): сверху «Search» и «New workspace»,
 * ниже — «Закреплённые» и группы проектов с карточками работ.
 *
 * Секции и внимание сайдбар не считает: их пишет `SidebarSectionsWriter` под `AppShell`
 * (`use-sidebar-sections.ts`), здесь только чтение — тот же порядок видят ⌘1–9 и строка
 * статуса. Сайдбар лишь сообщает, что порядок держится (`sidebarHovering`): указатель над
 * списком, открыто меню сайдбара или идёт переименование (кусок 3.4) — тогда пересортировка
 * ждёт, чтобы карточка не уехала из-под курсора (спека 6.2).
 *
 * Своей правой границы у сайдбара нет: шов с центром — ручка `shell/Resizer.tsx` (в облике Organic линия
 * шва проявляется только под указателем).
 *
 * Облик Organic (спека окна 2026-09-29, 1.2): навигация — отступ `4 10 10 10`, зазор 2, строки 32px
 * пилюлями (отступ `0 8 0 12`, зазор 10, 13px, hover `text 7%`), сочетание — пилюля 10px на `neutral-200`;
 * список — отступ `0 10 14 10`, между проектами 16, между карточками 6.
 */

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Plus, Search } from 'lucide-react';
import type { WindowWorkEntry } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { attentionOf } from '../attention/derive.js';
import { selectedSessionOf, useLayoutStore } from '../layout/store.js';
import { cn } from '../lib/cn.js';
import { roomKey, roomTabState } from '../lib/room-view.js';
import { workKey } from '../lib/tree-order.js';
import { useNow } from '../lib/use-now.js';
import { useActivityStore, type ActivityEntry } from '../store/activity.js';
import { usePaletteStore } from '../palette/store.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { BatchActions } from './BatchActions.js';
import { GroupRail, ProjectArchivedLink, ProjectGroup } from './ProjectGroup.js';
import type { SidebarSection } from './sort.js';
import { selectionClear, selectionCounts, selectionOrder, selectionSyncOrder, useMultiSelectionStore } from './selection.js';
import { useSidebarKeys } from './use-sidebar-keys.js';
import { useSidebarAttention, useSidebarSections } from './use-sidebar-sections.js';
import { AgentsNavItem } from './AgentsNavItem.js';
import { BoardNavItem } from './BoardNavItem.js';
import { useAgentGroups } from './agent-groups.js';
import { showArchivedRooms, showClosedSessions, WorkCard, useExpandedArchived, useExpandedClosed } from './WorkCard.js';

export interface WorkSidebarProps {
  /** Мост для меню карточек и строк (кусок 3.4). */
  bridge: ParleyBridge;
  /** Клик по карточке — работа становится активной (спека 6.4). */
  onActivateWork(workKey: string): void;
  /** Клик по строке сессии — работа активна, вкладка терминала открыта или в фокусе. */
  onOpenSession(workKey: string, sessionId: string): void;
  /** Клик по ✉N карточки — вкладка почты работы. */
  onOpenMail(workKey: string): void;
  /** Выбор комнаты в меню `#` карточки — вкладка комнаты (кусок 3.4). */
  onOpenRoom(workKey: string, roomId: string): void;
  /** Пункт Board: без пути — вся доска, с путём — доска с фильтром проекта (меню секции). */
  onOpenBoard?(projectPath?: string): void;
  /** Пункт Agents: вкладка своих агентов Parley. */
  onOpenAgents?(): void;
}

/** С какого числа карточек список виртуализируется (спека 6.1). */
const VIRTUALIZE_ABOVE = 50;
/**
 * Оценка высоты для виртуализатора (план 3.3), под Organic: заголовок проекта 30px и зазор 16 до него;
 * карточка — 8 + 22 (название) + 16 (мета) + 8 и зазор 6 сверху; строка сессии 26px и зазор 1.
 * Настоящую высоту виртуализатор всё равно замеряет по узлу.
 */
const HEADER_HEIGHT = 46;
const CARD_HEIGHT = 60;
const SESSION_ROW_HEIGHT = 27;
/** Ссылка «N archived» под карточками группы: 24px и зазор 6 сверху. */
const ARCHIVED_LINK_HEIGHT = 30;
/** Раз в сколько обновляется относительное время (план 3.3). */
const NOW_PERIOD_MS = 30_000;
/**
 * Высота списка до первого замера: первый кадр уже с карточками, а не пустой. Сразу после
 * монтирования virtual-core берёт настоящий `offsetHeight` списка.
 */
const INITIAL_LIST_RECT = { width: 288, height: 800 };

type Row =
  | { kind: 'header'; section: SidebarSection }
  | { kind: 'card'; section: SidebarSection; entry: WindowWorkEntry }
  | { kind: 'archived'; section: SidebarSection };

/** Строка навигации (1.2): пилюля 32px, значок 14, сочетание справа; hover — `text 7%`. */
const NAV_ROW =
  'flex h-8 w-full cursor-default items-center gap-2.5 rounded-full pl-3 pr-2 text-[13px] hover:bg-foreground/7';
/** Сочетание клавиш — пилюля 10px на `neutral-200`, текст `neutral-800`. */
const SHORTCUT = 'rounded-full bg-neutral-200 px-[7px] py-0.5 font-sans text-[10px] text-neutral-800';

function rowsOf(sections: SidebarSection[]): Row[] {
  return sections.flatMap((section) => [
    { kind: 'header' as const, section },
    ...(section.collapsed ? [] : section.works.map((entry) => ({ kind: 'card' as const, section, entry }))),
    // Ссылка «N archived» — своя строка под карточками группы (ProjectGroup.tsx).
    ...(section.collapsed || section.archived === undefined ? [] : [{ kind: 'archived' as const, section }]),
  ]);
}

/** Строки сессий, которые карточка покажет свёрнутой: закрытые спрятаны. */
function estimateCard(entry: WindowWorkEntry): number {
  const open = entry.map.sessions.filter((session) => session.lifecycle !== 'closed').length;
  return CARD_HEIGHT + SESSION_ROW_HEIGHT * open;
}

/**
 * Срез активности одной работы: только записи её сессий. Прежний объект, если все записи
 * те же по ссылке (стор активности заменяет лишь изменённую), — тогда `memo`-карточка этой
 * работы не перерисовывается на событие чужой (раунд исправлений 1 куска 3.3).
 */
function activitySlice(
  entry: WindowWorkEntry,
  byRef: Record<string, ActivityEntry>,
  previous: Record<string, ActivityEntry> | undefined,
): Record<string, ActivityEntry> {
  const next: Record<string, ActivityEntry> = {};
  let same = previous !== undefined;
  for (const session of entry.map.sessions) {
    const key = refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id });
    const value = byRef[key];
    if (value !== undefined) next[key] = value;
    if (same && previous?.[key] !== value) same = false;
  }
  if (same && previous !== undefined && Object.keys(previous).length === Object.keys(next).length) return previous;
  return next;
}

interface CardHandlers {
  onActivate(): void;
  onOpenSession(sessionId: string): void;
  onOpenMail(): void;
  onOpenRoom(roomId: string): void;
}

export function WorkSidebar({ bridge, onActivateWork, onOpenSession, onOpenMail, onOpenRoom, onOpenBoard, onOpenAgents }: WorkSidebarProps): JSX.Element {
  const sections = useSidebarSections();
  const attention = useSidebarAttention();
  const entries = useWorksStore((state) => state.entries);
  const branches = useWorksStore((state) => state.branches);
  const activity = useActivityStore((state) => state.byRef);
  const activeWorkKey = useLayoutStore((state) => state.activeWorkKey);
  const layouts = useLayoutStore((state) => state.layouts);
  const selected = selectedSessionOf({ activeWorkKey, layouts }, entries);
  const pinnedWorks = useUiStore((state) => state.ui.pinnedWorks);
  const collapsedProjects = useUiStore((state) => state.ui.collapsedProjects);
  const patchUi = useUiStore((state) => state.patchUi);
  const openPalette = usePaletteStore((state) => state.openWith);
  const openNewWorkDialog = useUiStore((state) => state.openNewWorkDialog);
  const setSidebarHovering = useUiStore((state) => state.setSidebarHovering);
  const holding = useUiStore((state) => Object.keys(state.sidebarHolds).length > 0);
  const now = useNow(NOW_PERIOD_MS);
  const listRef = useRef<HTMLDivElement>(null);

  // Множественный выбор (план 2026-11-30, §2.1): видимый порядок строк по данным — диапазоны Shift
  // и pruning набора. Порядок данных, а не DOM: виртуальный unmount карточки набор не роняет.
  const closedKeys = useExpandedClosed((state) => state.keys);
  const archivedKeys = useExpandedArchived((state) => state.keys);
  const agentGroups = useAgentGroups();
  const roomExpanded = useUiStore((state) => state.roomExpanded);
  const selection = useMemo(
    () =>
      selectionOrder(
        sections,
        (key) => closedKeys[key] === true,
        (key) => archivedKeys[key] === true,
        (key, room, members) => {
          // Тот же признак, что у `RoomRow`: ручной шеврон поверх правила вкладок.
          const override = roomExpanded[roomKey(key, room.id)];
          const tab = activeWorkKey === key ? roomTabState(layouts[key], room.id, members.map((member) => member.id)) : null;
          return override ?? tab !== null;
        },
        agentGroups,
      ),
    [sections, closedKeys, archivedKeys, roomExpanded, layouts, activeWorkKey, agentGroups],
  );
  useEffect(() => {
    selectionSyncOrder(selection);
  }, [selection]);
  const multiIds = useMultiSelectionStore((state) => state.ids);
  const multiCounts = selectionCounts(multiIds);

  // Порядок держат указатель над списком и открытые меню или переименование (кусок 3.4):
  // уход указателя в портал меню — не уход с сайдбара.
  const [pointerOver, setPointerOver] = useState(false);
  const hovering = pointerOver || holding;
  useEffect(() => setSidebarHovering(hovering), [hovering, setSidebarHovering]);
  // ⌘B прячет сайдбар под указателем без `pointerleave`: флаг залип бы, и каждая
  // пересортировка ждала бы 3 с.
  useEffect(() => () => setSidebarHovering(false), [setSidebarHovering]);

  // Колбэки карточек устойчивы (карточка — `memo`): один набор на работу, а зовёт он всегда
  // свежие пропсы сайдбара — `AppShell` передаёт их стрелками.
  const props = useRef({ onActivateWork, onOpenSession, onOpenMail, onOpenRoom });
  props.current = { onActivateWork, onOpenSession, onOpenMail, onOpenRoom };
  const handlers = useRef(new Map<string, CardHandlers>());
  const handlersFor = (key: string): CardHandlers => {
    let found = handlers.current.get(key);
    if (found === undefined) {
      found = {
        onActivate: () => props.current.onActivateWork(key),
        onOpenSession: (sessionId) => props.current.onOpenSession(key, sessionId),
        onOpenMail: () => props.current.onOpenMail(key),
        onOpenRoom: (roomId) => props.current.onOpenRoom(key, roomId),
      };
      handlers.current.set(key, found);
    }
    return found;
  };
  // Срезы активности прошлого рендера — по workKey.
  const slices = useRef(new Map<string, Record<string, ActivityEntry>>());
  // Записи работ, ушедших из снимка, не копятся (решение контролёра 3 куска 3.4): иначе
  // кеши росли бы за всю жизнь окна, а вернувшаяся работа получила бы устаревший срез.
  const liveKeys = new Set(entries.map((entry) => workKey(entry.projectPath, entry.map.work.id)));
  for (const cache of [handlers.current, slices.current]) {
    for (const key of cache.keys()) {
      if (!liveKeys.has(key)) cache.delete(key);
    }
  }

  const keys = useSidebarKeys({
    listRef,
    activeWorkKey,
    onActivateWork: (key) => props.current.onActivateWork(key),
    // → и ← на карточке раскрывают и сворачивают закрытые сессии и архивные комнаты разом.
    onShowClosed: (key, shown) => {
      showClosedSessions(key, shown);
      showArchivedRooms(key, shown);
      const { showAgents, showClosedAgents } = useAgentGroups.getState();
      showAgents(key, shown);
      if (shown) showClosedAgents(key, true);
    },
    // → и ← на строке комнаты — тот же ручной шеврон, что и клик по нему (правило 2.6 уступает).
    onExpandRoom: (key, roomId, expanded) => useUiStore.getState().setRoomExpanded(roomKey(key, roomId), expanded),
  });

  const pinned = new Set(pinnedWorks);
  const toggleCollapsed = (projectPath: string): void => {
    const next = collapsedProjects.includes(projectPath)
      ? collapsedProjects.filter((path) => path !== projectPath)
      : [...collapsedProjects, projectPath];
    patchUi({ collapsedProjects: next });
  };

  const renderCard = (entry: WindowWorkEntry): JSX.Element => {
    const key = workKey(entry.projectPath, entry.map.work.id);
    const slice = activitySlice(entry, activity, slices.current.get(key));
    slices.current.set(key, slice);
    const cardHandlers = handlersFor(key);
    return (
      <WorkCard
        key={key}
        entry={entry}
        attention={attentionOf(attention, entry)}
        activity={slice}
        active={key === activeWorkKey}
        pinned={pinned.has(key)}
        branch={branches[entry.projectPath] ?? null}
        now={now}
        selectedSessionId={selected?.workKey === key ? selected.ref.sessionId : null}
        onActivate={cardHandlers.onActivate}
        onOpenSession={cardHandlers.onOpenSession}
        onOpenMail={cardHandlers.onOpenMail}
        onOpenRoom={cardHandlers.onOpenRoom}
        bridge={bridge}
      />
    );
  };

  const cardCount = sections.reduce((sum, section) => sum + (section.collapsed ? 0 : section.works.length), 0);

  return (
    <div data-work-sidebar className="flex h-full w-full min-w-0 flex-col bg-work-sidebar text-work-sidebar-foreground">
      <div data-sidebar-nav className="flex shrink-0 flex-col gap-0.5 px-2.5 pb-2.5 pt-1">
        <button type="button" onClick={() => openPalette('default')} className={NAV_ROW}>
          <Search className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="flex-1 text-left">{S.sidebar.search}</span>
          <kbd className={SHORTCUT}>⌘J</kbd>
        </button>
        <button
          type="button"
          // Без проекта: обработчик напрямую получил бы событие клика вместо пути.
          onClick={() => openNewWorkDialog()}
          className={NAV_ROW}
        >
          <Plus className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="flex-1 text-left">{S.sidebar.addWorkspace}</span>
          <kbd className={SHORTCUT}>⌘N</kbd>
        </button>
        <BoardNavItem onOpen={() => onOpenBoard?.()} className={NAV_ROW} />
        <AgentsNavItem onOpen={() => onOpenAgents?.()} className={NAV_ROW} />
      </div>
      {/* Панель множественного выбора (план 2026-11-30, §2.2): при непустом наборе над списком —
          состав, массовые Sleep/Close сессий (T8, `BatchActions`) и Clear; Archive комнат — T9. */}
      {multiIds.length > 0 ? (
        <div data-multi-panel className="mx-2.5 mb-1 flex items-center gap-1.5 rounded-md bg-work-sidebar-accent px-2 py-1 text-[11px]">
          <span className="min-w-0 flex-1 truncate text-work-sidebar-muted-foreground">
            {S.sidebar.selectionSummary(multiCounts.sessions, multiCounts.rooms)}
          </span>
          <BatchActions bridge={bridge} />
          <button
            type="button"
            onClick={() => selectionClear()}
            className="shrink-0 rounded-full px-2 py-0.5 font-medium text-work-sidebar-foreground hover:bg-foreground/10"
          >
            {S.sidebar.clearSelection}
          </button>
        </div>
      ) : null}
      {/* Один и тот же узел списка по обе стороны порога виртуализации: иначе при переходе
          через 50 карточек под указателем старый узел пропадал без `pointerleave`, и флаг
          `sidebarHovering` залипал (раунд исправлений 1 куска 3.3). */}
      <div
        ref={listRef}
        data-sidebar-list
        // Дерево WAI-ARIA: ↑↓ по карточкам и строкам, →/← — раскрыть и свернуть (спека 6.5).
        // `aria-multiselectable`: массовый набор строк — `aria-selected` у treeitem (план 2026-11-30, §2.1).
        role="tree"
        aria-label={S.sidebar.workspaceList}
        aria-multiselectable={true}
        // Клик по пустому месту списка — фокус сайдбара (спека 6.5), курсор на активной карточке.
        tabIndex={-1}
        onFocus={keys.onFocus}
        onKeyDown={keys.onKeyDown}
        onPointerDown={keys.onPointerDown}
        onPointerUp={keys.onPointerUp}
        onPointerEnter={() => setPointerOver(true)}
        onPointerLeave={() => setPointerOver(false)}
        className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-2.5 pb-3.5 outline-none"
      >
        {cardCount > VIRTUALIZE_ABOVE ? (
          <VirtualList
            scrollRef={listRef}
            rows={rowsOf(sections)}
            renderCard={renderCard}
            onToggleCollapsed={toggleCollapsed}
            onNewWork={openNewWorkDialog}
            {...(onOpenBoard === undefined ? {} : { onOpenBoard })}
          />
        ) : (
          // Между проектами 16 (спека 1.2); зазор между карточками — верхний отступ самой карточки.
          <div data-projects className="flex flex-col gap-4">
            {sections.map((section) => (
              <ProjectGroup
                key={section.key}
                section={section}
                onToggleCollapsed={() => toggleCollapsed(section.key)}
                onNewWork={openNewWorkDialog}
                {...(onOpenBoard === undefined ? {} : { onOpenBoard })}
              >
                {section.collapsed ? null : section.works.map(renderCard)}
              </ProjectGroup>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

interface VirtualListProps {
  /** Прокручиваемый список `WorkSidebar` — он же ловит наведение. */
  scrollRef: RefObject<HTMLDivElement>;
  rows: Row[];
  renderCard(entry: WindowWorkEntry): JSX.Element;
  onToggleCollapsed(projectPath: string): void;
  onNewWork(projectPath: string): void;
  onOpenBoard?(projectPath?: string): void;
}

/** Больше 50 карточек (спека 6.1): в DOM — только видимые строки и запас по краям. */
function VirtualList({ scrollRef, rows, renderCard, onToggleCollapsed, onNewWork, onOpenBoard }: VirtualListProps): JSX.Element {
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      if (row === undefined || row.kind === 'header') return HEADER_HEIGHT;
      return row.kind === 'archived' ? ARCHIVED_LINK_HEIGHT : estimateCard(row.entry);
    },
    getItemKey: (index) => {
      const row = rows[index];
      if (row === undefined) return index;
      if (row.kind === 'header') return `h ${row.section.key}`;
      if (row.kind === 'archived') return `a ${row.section.key}`;
      return `c ${row.section.key} ${workKey(row.entry.projectPath, row.entry.map.work.id)}`;
    },
    initialRect: INITIAL_LIST_RECT,
    overscan: 4,
  });

  return (
    <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        if (row === undefined) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            // Между проектами 16: у виртуальных строк зазор — верхний отступ заголовка (кроме первого).
            className={cn('absolute left-0 top-0 w-full', row.kind === 'header' && item.index > 0 && 'pt-4')}
            style={{ transform: `translateY(${item.start}px)` }}
          >
            {row.kind === 'header' ? (
              <ProjectGroup
                section={row.section}
                onToggleCollapsed={() => onToggleCollapsed(row.section.key)}
                onNewWork={onNewWork}
                {...(onOpenBoard === undefined ? {} : { onOpenBoard })}
                headerOnly
              />
            ) : (
              <GroupRail section={row.section}>
                {row.kind === 'archived' ? <ProjectArchivedLink section={row.section} /> : renderCard(row.entry)}
              </GroupRail>
            )}
          </div>
        );
      })}
    </div>
  );
}
