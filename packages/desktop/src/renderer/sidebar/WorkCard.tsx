/**
 * Карточка работы в сайдбаре (кусок 3.3, спека 6.3): заголовок со значком самого срочного состояния и
 * счётчиками писем и комнат, мета и строки сессий. Внимание карточка не считает — его
 * отдаёт общий расчёт (`use-sidebar-sections.ts`), тот же, что упорядочил список.
 *
 * Счётчик «для тебя» (`WorkAttention.humanUnread`): письма человеку и, с Parley 0.3.0, упоминания `@human` в комнатах.
 * Есть письма — значок конверта и клик в Mail; одни упоминания — значок `@` и клик в комнату самого позднего из них
 * (`attention/derive.ts#forYouTarget`): Mail показывает только письма, упоминание там не найти.
 *
 * Облик Organic (спека окна 2026-09-29, 1.2): радиус 16, отступ `8 8 8 10`, зазор между карточками 6.
 * Активная — фон `neutral-100` и `shadow-sm`; неактивная под курсором — `--card-hover` (`text 4%`, а не 6% из
 * handoff: решение 2, на 6% `neutral-700` даёт 4.4:1). Строка заголовка 22px: значок самого срочного
 * состояния (в порядке прототипа — ждёт тебя, работает, не просмотрено, сбой, простаивает, не запущена,
 * спит, готово; если в работе ждёт решение — значок вопроса), название 13px (700 при непрочитанной почте
 * или `unseen`, иначе 500), `✉N`, `#N`, время. Полосы внимания слева нет — её роль играет значок.
 * `done`-карточка приглушена правилом `dimmed.css` (значки .6, текст вторичным цветом).
 *
 * `memo` (раунд исправлений 1 куска 3.3, ревью A): `activity.changed` приходит на каждое
 * изменение метрик любой сессии, а `WorkSidebar` отдаёт карточке только срез её сессий,
 * прежний объект внимания и устойчивые колбэки — карточка чужой работы не перерисовывается.
 *
 * Кусок 3.4 (спека 6.4): меню карточки по правой кнопке (`CardMenu`), переименование на
 * месте по двойному клику по заголовку (`InlineRename`), меню комнат по `#` (`RoomsMenu`).
 *
 * Кусок 5 плана «Organic» (спека окна 2026-09-29, 1.2): состав строк — `sort.ts#cardRows`: участник комнаты
 * отдельной строкой не выводится, на его месте стоит строка комнаты (`RoomRow`), комнаты без живых участников — в
 * конце. Под строками активной карточки со статусом `active` — `+ New session or room`: она открывает диалог 1.5
 * (кусок 7) этой работы, как ⌘T и пункт палитры.
 *
 * Множественный выбор (план 2026-11-30, §2.1, T7): Ctrl/Cmd+клик переключает строку в наборе без открытия, Shift+клик
 * — диапазон от anchor, обычный клик открывает и очищает набор. Выбранные строки помечены `data-multi-selected`,
 * `aria-selected` и inset-рамкой поверх подкраски needs-you/unseen; карточка строкой выбора не бывает.
 *
 * Закрытые сессии и архивные комнаты (спека архива комнат, 5.1; план 2026-11-15) в основных строках нет: под ними стоят
 * два блока со своими заголовками-переключателями — «Closed sessions» (`sort.ts#closedRows`) и «Archived rooms»
 * (`sort.ts#archivedRows`, приглушённые строки). Клик по заголовку раскрывает и сворачивает блок; у блока длиннее
 * `LONG_BLOCK` строк «Hide …» повторяется внизу. Раскрытие живёт в памяти окна по ключу работы (`showClosedSessions`,
 * `showArchivedRooms`), → и ← клавиатуры сайдбара раскрывают и сворачивают оба блока разом.
 */

import { memo, useMemo, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { AtSign, Bot, ChevronDown, ChevronUp, Hash, Mail, Plus } from 'lucide-react';
import type { SessionLifecycle, WindowWorkEntry } from '@parley/core';
import { sessionDotStateWithNeed, type DotState } from '@parley/core/session-state';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { forYouTarget, roomAwaitsDecision, sessionNeed, type WorkAttention } from '../attention/derive.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { SwarmIcon } from '../components/SwarmIcon.js';
import { useHostSupports } from '../lib/capabilities.js';
import { branchColors, sessionBranchColor } from '../lib/branch-colors.js';
import { cn } from '../lib/cn.js';
import { isRoomArchived } from '../lib/room-archive.js';
import { nominalSwarm, swarmBadge, swarmBadgeView } from '../lib/swarm-view.js';
import { workTitleText } from '../lib/participant.js';
import { relativeTime } from '../lib/relative-time.js';
import { useSwarmIconMotion } from '../lib/use-swarm-icon-motion.js';
import { useSwarmIconTheme } from '../lib/use-swarm-icon-theme.js';
import { treeOrder, workKey } from '../lib/tree-order.js';
import type { ActivityEntry } from '../store/activity.js';
import { useUiStore } from '../store/ui.js';
import { CardMenu } from './CardMenu.js';
import { InlineRename } from './InlineRename.js';
import { RoomRow } from './RoomRow.js';
import { RoomsMenu } from './RoomsMenu.js';
import { SessionRow } from './SessionRow.js';
import { SwarmRow } from './SwarmRow.js';
import { useAgentGroups } from './agent-groups.js';
import { ScheduledAgents } from './ScheduledAgents.js';
import { NO_GUIDES, treeGuides, workRows, type CardRoomRow, type CardRow, type TreeGuide } from './sort.js';
import { useCursorStop } from './use-sidebar-keys.js';
import { selectionReset } from './selection.js';

export interface WorkCardProps {
  entry: WindowWorkEntry;
  attention: WorkAttention;
  activity: Record<string, ActivityEntry>;
  active: boolean;
  pinned: boolean;
  branch: string | null;
  now: Date;
  /** Выбранная сессия (selectedSessionOf, 2.7), если она в этой работе. */
  selectedSessionId: string | null;
  onActivate(): void;
  onOpenSession(sessionId: string): void;
  /** Клик по ✉N и пункт «Open mail» меню карточки. */
  onOpenMail(): void;
  /** Выбор в RoomsMenu — вкладка room (кусок 3.4). */
  onOpenRoom(roomId: string): void;
  /** Мост для меню карточки, строк и переименования; один на всё окно. */
  bridge: ParleyBridge;
}

/**
 * Порядок срочности значка карточки — как в прототипе handoff: ждёт тебя, работает, не просмотрено, сбой,
 * простаивает, не запущена, спит, готово. Не порядок сайдбара (`attention/derive.ts`): там `unseen`
 * выше `working`.
 */
const URGENCY: readonly DotState[] = ['blocked', 'working', 'unseen', 'failed', 'idle', 'pending', 'exited', 'done'];

/** Значок самого срочного состояния среди живых (не закрытых) сессий; `null` — живых нет. */
function urgentGlyph(
  entry: WindowWorkEntry,
  activity: Record<string, ActivityEntry>,
): { state: DotState; lifecycle: SessionLifecycle } | null {
  let best: { state: DotState; lifecycle: SessionLifecycle; rank: number } | null = null;
  for (const session of entry.map.sessions) {
    if (session.lifecycle === 'closed') continue;
    const ref = refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id });
    // Сессия с `need` (лимит, вход…) — `blocked`, даже когда ход закончен (спека подписок 7): значок карточки тот же, что у строки.
    const live = activity[ref]?.activity ?? null;
    const state = sessionDotStateWithNeed(session, live?.activity ?? null, sessionNeed(session, live));
    const rank = URGENCY.indexOf(state);
    if (best === null || rank < best.rank) best = { state, lifecycle: session.lifecycle, rank };
  }
  return best;
}

/** Блок длиннее этого числа строк повторяет кнопку «Hide …» под собой. */
const LONG_BLOCK = 10;

/**
 * Раскрытый блок «Closed sessions» — до конца сеанса окна (спека 6.3). Не состояние карточки:
 * виртуализатор размонтирует карточку за краем списка, и раскрытие пропало бы. Пишет `showClosedSessions`.
 */
export const useExpandedClosed = create<{ keys: Record<string, true> }>(() => ({ keys: {} }));

/** Заголовок «Closed sessions» и «Hide closed» карточки, → и ← клавиатуры сайдбара (кусок 3.4, спека 6.5): блок закрытых сессий раскрыть или свернуть. */
export function showClosedSessions(key: string, shown: boolean): void {
  useExpandedClosed.setState((state) => {
    if (shown === (state.keys[key] === true)) return state;
    return { keys: shown ? { ...state.keys, [key]: true } : Object.fromEntries(Object.entries(state.keys).filter(([item]) => item !== key)) };
  });
}

/**
 * Раскрытый блок «Archived rooms» — до конца сеанса окна, по ключу работы, как «Closed sessions». Не состояние карточки
 * по той же причине: виртуализатор размонтирует карточку за краем списка.
 */
export const useExpandedArchived = create<{ keys: Record<string, true> }>(() => ({ keys: {} }));

/** Заголовок «Archived rooms» и «Hide archived rooms» карточки, → и ← клавиатуры сайдбара: блок архивных комнат раскрыть или свернуть. */
export function showArchivedRooms(key: string, shown: boolean): void {
  useExpandedArchived.setState((state) => {
    if (shown === (state.keys[key] === true)) return state;
    return { keys: shown ? { ...state.keys, [key]: true } : Object.fromEntries(Object.entries(state.keys).filter(([item]) => item !== key)) };
  });
}

/** Имя папки — последний сегмент пути (как заголовок группы, `sort.ts`). */
function folderName(projectPath: string): string {
  return projectPath.split('/').filter((part) => part !== '').at(-1) ?? projectPath;
}

export const WorkCard = memo(function WorkCard({
  entry,
  attention,
  activity,
  active,
  pinned,
  branch,
  now,
  selectedSessionId,
  onActivate,
  onOpenSession,
  onOpenMail,
  onOpenRoom,
  bridge,
}: WorkCardProps): JSX.Element {
  const { projectPath, map } = entry;
  const key = workKey(projectPath, map.work.id);
  const expanded = useExpandedClosed((state) => state.keys[key] === true);
  const archivedShown = useExpandedArchived((state) => state.keys[key] === true);
  const agentsShown = useAgentGroups((state) => state.collapsed[key] !== true);
  const closedAgentsShown = useAgentGroups((state) => state.closedShown[key] === true);
  const [renaming, setRenaming] = useState(false);
  const stop = useCursorStop(key, null, active);
  // Без `works.rename` у хоста нет ни пункта меню, ни двойного клика (спека 3.2).
  const canRename = useHostSupports('works.rename');

  // Колбэк строки — один на сессию на всё время жизни карточки (строка — `memo`), а зовёт
  // он всегда свежий `onOpenSession`.
  const openSession = useRef(onOpenSession);
  openSession.current = onOpenSession;
  const rowOpeners = useRef(new Map<string, () => void>());
  // Колбэки ушедших из карты сессий не копятся (решение контролёра 3 куска 3.4).
  const sessionIds = new Set(map.sessions.map((session) => session.id));
  for (const id of rowOpeners.current.keys()) {
    if (!sessionIds.has(id)) rowOpeners.current.delete(id);
  }
  const openerFor = (sessionId: string): (() => void) => {
    let opener = rowOpeners.current.get(sessionId);
    if (opener === undefined) {
      opener = () => openSession.current(sessionId);
      rowOpeners.current.set(sessionId, opener);
    }
    return opener;
  };

  const tree = treeOrder(map.sessions);
  const closedCount = tree.filter(({ session }) => session.lifecycle === 'closed').length;
  const { main: rows, agents, closedAgents, closed, archived } = useMemo(() => workRows(map), [map]);
  const guides = useMemo(() => treeGuides(rows), [rows]);
  const agentGuides = useMemo(() => treeGuides(agents), [agents]);
  const hasAgents = agents.length + closedAgents.length > 0;
  // «N сессий» — открытые, как в макете спеки 6.3: закрытые считает заголовок «Closed sessions».
  const openCount = tree.length - closedCount;

  const bold = attention.unseen > 0 || attention.humanUnread > 0;
  // Куда ведёт кнопка «для тебя»; без цели (расчёт опередил карту) — Mail, как прежде.
  const forYou = attention.humanUnread > 0 ? forYouTarget(map) : null;
  const ForYouIcon = forYou?.kind === 'room' ? AtSign : Mail;
  const roomsWithUnread = Object.keys(attention.roomsUnread).length;
  const time = relativeTime(attention.lastEventAt, now);
  // Вторичный текст — свой токен: на активной карточке `--muted-foreground` ниже 4.5:1.
  const secondary = 'text-work-sidebar-muted-foreground';
  // Решение ждёт человека — значок вопроса, как у blocked; правило то же, что у строки комнаты и ранга работы.
  const swarmView = swarmBadgeView(swarmBadge(map));
  const reducedMotion = useSwarmIconMotion();
  const iconTheme = useSwarmIconTheme();
  const awaitingDecision = map.rooms.some(roomAwaitsDecision);
  const glyph = awaitingDecision ? { state: 'blocked' as const, lifecycle: 'active' as const } : urgentGlyph(entry, activity);

  // Цвета значков веток: общая база двух и более открытых worktree-сессий работы — один слот (`lib/branch-colors.ts`).
  const colors = useMemo(() => branchColors(map.sessions), [map.sessions]);

  // Строка комнаты — и в основных строках, и в блоке архивных: одни пропсы, у архивной приглушение делает сама строка.
  const renderRoomRow = (row: CardRoomRow, rowGuides: readonly TreeGuide[] = NO_GUIDES): JSX.Element => (
    <RoomRow
      key={`room ${row.room.id}`}
      guides={rowGuides}
      workKey={key}
      projectPath={projectPath}
      workId={map.work.id}
      bridge={bridge}
      row={row}
      ownerSessions={map.sessions}
      plan={(map.plans ?? []).find(plan => plan.roomId === row.room.id && (plan.status === 'active' || plan.status === 'completing')) ?? null}
      mentioned={(attention.roomMentions[row.room.id] ?? 0) > 0}
      activity={activity}
      now={now}
      active={active}
      selectedSessionId={selectedSessionId}
      onOpen={() => onOpenRoom(row.room.id)}
      openerFor={openerFor}
      branchColors={colors}
    />
  );

  // Строка основных строк и блока закрытых: сессия, рой или комната.
  const renderRow = (row: CardRow, rowGuides: readonly TreeGuide[]): JSX.Element =>
    row.kind === 'session' ? (
      <SessionRow
        key={row.session.id}
        workKey={key}
        projectPath={projectPath}
        workId={map.work.id}
        bridge={bridge}
        session={row.session}
        depth={row.depth}
        activity={activity[refKey({ projectPath, workId: map.work.id, sessionId: row.session.id })] ?? null}
        now={now}
        draggable={active}
        selected={row.session.id === selectedSessionId}
        onOpen={openerFor(row.session.id)}
        guides={rowGuides}
        branchColor={sessionBranchColor(colors, row.session)}
      />
    ) : row.kind === 'swarm' ? (
      <SwarmRow
        key={`swarm ${row.swarm.id}`}
        workKey={key}
        projectPath={projectPath}
        workId={map.work.id}
        bridge={bridge}
        row={row}
        guides={rowGuides}
        selectedSessionId={selectedSessionId}
        openerFor={openerFor}
      />
    ) : (
      renderRoomRow(row, rowGuides)
    );

  // Блок под основными строками: заголовок-переключатель (шеврон, название, число), строки, у длинного — «Hide …» внизу.
  const toggleClass = cn(
    // Основной цвет на hover — явно: в done-карточке `--work-sidebar-foreground` равен вторичному (dimmed.css).
    'flex h-6 w-full items-center rounded-full pl-7 text-left text-[11px] hover:bg-foreground/6 hover:text-(--color-text)',
    secondary,
  );
  const renderBlock = (
    id: 'closed-sessions' | 'archived-rooms' | 'agent-sessions' | 'closed-agent-sessions',
    title: string,
    hideLabel: string,
    count: number,
    shown: boolean,
    after: boolean,
    toggle: (shown: boolean) => void,
    blockRows: ReactNode,
  ): JSX.Element => (
    <>
      <button
        type="button"
        {...{ [`data-${id}`]: '' }}
        aria-expanded={shown}
        onClick={(event) => {
          event.stopPropagation();
          toggle(!shown);
        }}
        className={cn(toggleClass, after ? 'mt-px' : 'mt-1.5')}
      >
        <ChevronDown className={cn('mr-1 size-[13px] shrink-0', !shown && '-rotate-90')} aria-hidden="true" />
        {id === 'agent-sessions' ? <Bot className="mr-1 size-[13px] shrink-0 text-(--color-accent-2-700)" aria-hidden="true" /> : null}
        <span className="min-w-0 truncate">{title}</span>
        <span className="ml-1 shrink-0 tabular-nums">{count}</span>
      </button>
      {shown ? (
        <div role="group" {...{ [`data-${id}-list`]: '' }} className={cn('mt-px flex flex-col gap-px', id === 'agent-sessions' && 'pl-2')}>
          {blockRows}
        </div>
      ) : null}
      {shown && count > LONG_BLOCK ? (
        <button
          type="button"
          {...{ [`data-${id}-hide`]: '' }}
          onClick={(event) => {
            event.stopPropagation();
            toggle(false);
          }}
          className={cn(toggleClass, 'mt-px')}
        >
          <ChevronUp className="mr-1 size-[13px] shrink-0" aria-hidden="true" />
          {hideLabel}
        </button>
      ) : null}
    </>
  );

  return (
    <CardMenu entry={entry} pinned={pinned} bridge={bridge} onRename={() => setRenaming(true)} onOpenMail={onOpenMail}>
    <div
      data-work-key={key}
      data-active={active}
      // Курсор клавиатуры сайдбара — фокус (`use-sidebar-keys.ts`); в порядке Tab — только
      // элемент под курсором (roving tabindex, раунд исправлений 1).
      role="treeitem"
      aria-selected={false}
      tabIndex={stop ? 0 : -1}
      onClick={(event) => {
        // События меню и диалогов карточки идут из порталов, но всплывают по дереву React —
        // выбор пункта меню не должен заодно активировать работу (кусок 3.4).
        if (!event.currentTarget.contains(event.target as Node)) return;
        // Клик по карточке — не по строке: массовый набор сбрасывается, anchor не запоминается
        // (карточка строкой диапазона не бывает; план 2026-11-30, §2.1).
        selectionReset();
        onActivate();
      }}
      className={cn(
        'relative mt-1.5 flex cursor-default flex-col overflow-hidden rounded-md py-2 pl-2.5 pr-2 outline-none focus-visible:ring-1 focus-visible:ring-work-sidebar-focus-ring',
        active ? 'bg-neutral-100 shadow-sm' : 'hover:bg-card-hover',
      )}
      // Показанная архивная (кусок 6.3, спека 6.7) приглушена, как done. Приглушение — styles/dimmed.css:
      // цветом текста, а не opacity всей карточки (ревью M12, WCAG AA).
      {...(map.work.status === 'done' || map.work.status === 'archived' ? { 'data-dimmed': '' } : {})}
    >
      <div className="flex h-[22px] min-w-0 items-center gap-2 pr-1">
        <span data-work-glyph className="inline-flex h-3 w-3 shrink-0 items-center justify-center">
          {/* Архивная работа спит: 💤 вместо точки, как 📌 у закреплённой. */}
          {map.work.status === 'archived' ? (
            <span data-sleeping title={S.sidebar.archivedWork} aria-label={S.sidebar.archivedWork} className="text-[10px] leading-none">
              💤
            </span>
          ) : glyph === null ? null : (
            <AgentStateDot state={glyph.state} lifecycle={glyph.lifecycle} />
          )}
        </span>
        {renaming ? (
          <InlineRename entry={entry} bridge={bridge} onDone={() => setRenaming(false)} />
        ) : (
          // Обрезает CSS, а не строка: браузер режет по графемам, в DOM название целиком.
          <span
            data-work-title
            onDoubleClick={canRename ? () => setRenaming(true) : undefined}
            className={cn('min-w-0 flex-1 truncate text-[13px] leading-5 text-work-sidebar-foreground', bold ? 'font-bold' : 'font-medium')}
          >
            {workTitleText(map.work.title)}
          </span>
        )}
        {attention.humanUnread > 0 ? (
          <button
            type="button"
            title={S.sidebar.unreadMail(attention.humanUnread)}
            aria-label={S.sidebar.unreadMail(attention.humanUnread)}
            onClick={(event) => {
              event.stopPropagation();
              if (forYou?.kind === 'room') onOpenRoom(forYou.roomId);
              else onOpenMail();
            }}
            className="inline-flex shrink-0 items-center gap-[3px] text-[11px] font-semibold text-accent-700 hover:text-accent-800"
          >
            <ForYouIcon className="size-3" aria-hidden="true" />
            <span className="tabular-nums">{attention.humanUnread}</span>
          </button>
        ) : null}
        {swarmView === null ? null : (
          // Значок считается из `map.swarms`, а не из строк: виден и когда рои свёрнуты, и у свёрнутой карточки группы.
          <span
            data-swarm-badge={swarmView.status}
            title={swarmView.title}
            aria-label={swarmView.title}
            className={cn('inline-flex shrink-0 items-center gap-[3px] text-[11px] font-semibold tabular-nums', secondary)}
          >
            <SwarmIcon status={swarmView.status} size={14} {...nominalSwarm(swarmView.status)} theme={iconTheme} reducedMotion={reducedMotion} />
            <span data-swarm-count="">{swarmView.count === null ? '✓' : swarmView.count}</span>
          </span>
        )}
        {map.rooms.some((room) => !isRoomArchived(room)) ? (
          <RoomsMenu map={map} onOpenRoom={onOpenRoom}>
            <button
              type="button"
              data-rooms
              aria-label={S.sidebar.roomsMenu}
              title={roomsWithUnread > 0 ? S.sidebar.roomsWithUnread(roomsWithUnread) : S.sidebar.roomsMenu}
              // Клик по `#` — не клик по карточке: меню открывается, работа не переключается.
              onClick={(event) => event.stopPropagation()}
              className={cn('inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold hover:text-work-sidebar-foreground', secondary)}
            >
              <Hash className="size-3" aria-hidden="true" />
              {roomsWithUnread > 0 ? <span className="tabular-nums">{roomsWithUnread}</span> : null}
            </button>
          </RoomsMenu>
        ) : null}
        {pinned ? <span className="shrink-0 text-[10px]">📌</span> : null}
        <span className={cn('min-w-[22px] shrink-0 text-right text-[10px] tabular-nums', secondary)}>{time}</span>
      </div>
      <div
        data-work-meta
        className={cn('flex h-4 min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap pl-5 pr-1 text-[11px] leading-4', secondary)}
      >
        <span className="min-w-0 truncate">{folderName(projectPath)}</span>
        <span className="shrink-0">·</span>
        <span className="shrink-0">{S.sidebar.sessionCount(openCount)}</span>
        {branch !== null ? (
          <>
            <span className="shrink-0">·</span>
            {/* Ветка держит своё место (потолок — половина строки): имя папки то же, что заголовок группы над
                карточкой, и при длинном имени сжимается оно, а не ветка (`main` не должна становиться `m…`). */}
            <span className="max-w-[50%] shrink-0 truncate font-mono">{branch}</span>
          </>
        ) : null}
      </div>
      {rows.length > 0 ? (
        <div role="group" className="mt-1.5 flex flex-col gap-px">
          {rows.map((row, index) => renderRow(row, guides[index] ?? NO_GUIDES))}
        </div>
      ) : null}
      {hasAgents ? renderBlock('agent-sessions', S.sidebar.agentSessions, S.sidebar.hideAgents, agents.length + closedAgents.length, agentsShown, rows.length > 0, (shown) => useAgentGroups.getState().showAgents(key, shown), (
        <>
          {agents.map((row, index) => renderRow(row, agentGuides[index] ?? NO_GUIDES))}
          {closedAgents.length > 0 ? renderBlock('closed-agent-sessions', S.sidebar.closedAgentSessions, S.sidebar.hideClosed, closedAgents.length, closedAgentsShown, agents.length > 0, (shown) => useAgentGroups.getState().showClosedAgents(key, shown), closedAgents.map((row) => renderRow(row, NO_GUIDES))) : null}
        </>
      )) : null}
      {closed.length > 0 ? renderBlock('closed-sessions', S.sidebar.closedSessions, S.sidebar.hideClosed, closed.length, expanded, rows.length > 0 || hasAgents, (shown) => showClosedSessions(key, shown), closed.map((row) => renderRow(row, NO_GUIDES))) : null}
      {archived.length > 0 ? renderBlock('archived-rooms', S.sidebar.archivedRooms, S.sidebar.hideArchivedRooms, archived.length, archivedShown, rows.length > 0 || hasAgents || closed.length > 0, (shown) => showArchivedRooms(key, shown), archived.map((row) => renderRoomRow(row))) : null}
      <ScheduledAgents bridge={bridge} projectPath={projectPath} map={map} canAdd={active && map.work.status === 'active'} />
      {active && map.work.status === 'active' ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            // Как ⌘T (`AppShell`, `session.new`): диалог 1.5; работа — эта, она же активная.
            useUiStore.getState().openNewSessionDialog({ projectPath, workId: map.work.id });
          }}
          className={cn(
            // Основной цвет на hover — явно, как у заголовков блоков выше: в приглушённом поддереве он равен вторичному.
            'flex h-6 w-full items-center gap-1.5 rounded-full pl-[26px] text-left text-[11px] hover:bg-foreground/6 hover:text-(--color-text)',
            rows.length > 0 || hasAgents || closed.length > 0 || archived.length > 0 ? 'mt-px' : 'mt-1.5',
            secondary,
          )}
        >
          <span className="inline-flex w-[13px] shrink-0 justify-center">
            <Plus className="size-[11px]" aria-hidden="true" />
          </span>
          {S.sidebar.newSessionOrRoom}
        </button>
      ) : null}
    </div>
    </CardMenu>
  );
});
