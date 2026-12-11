/**
 * Строка комнаты в карточке работы (кусок 5 плана «Organic», спека окна 2026-09-29, 1.2, 2.6; решения 4, 6, 7).
 * Комната стоит в карточке на месте первого из своих участников (`sort.ts#cardRows`), самих участников отдельными
 * строками карточка не выводит.
 *
 * Облик: radius 14, отступ `4 6 7 8` и сдвиг на уровень `marginLeft: 20·depth` (как у строки сессии: заливка начинается
 * после изгиба линии дерева, `TreeGuides.tsx`), зазор 4, 12px. Шапка 18px, зазор 6: значок вопроса 12 (только
 * когда решение ждёт человека, иначе пустое место), Hash 13, название, один слот справа от названия (после прогресса
 * плана): слово `decision` (`accent-800`), `needs you` или `@you` (упоминание человека `@human`, Parley 0.3.0;
 * `neutral-800`) — а когда слова нет, значок контекста `Ctx NN%` с поповером сжатия (тот же `RoomContextChip`, что в
 * шапке комнаты, вариант `sidebar`; клик по значку комнату не открывает и строку не сворачивает). Приоритет слота:
 * решение → `needs you` → `@you` → значок. Шеврон в кнопке 16px (`Show agents` / `Hide agents`), время последнего
 * события. Название жирное, когда комната выбрана, ждёт человека или в ней назвали человека. Свёрнутая —
 * значки провайдеров участников (отступ 37, зазор 14): значок 14 и в правом нижнем углу кружок-счётчик, обведённый
 * цветом фона карточки; число — агенты провайдера, которых развёрнутая комната показывает строками (`members`): не только запущенные
 * (решение 7), закрытых среди них нет (они в блоке «Closed sessions»), так свёрнутая и развёрнутая
 * комнаты не расходятся; тултип
 * `2 Claude Code agents`. «В комнате» — те, кого сайдбар в неё поставил (`CardRoomRow.sessions`): сессия старой карты,
 * числящаяся в нескольких комнатах, считается только в самой ранней (решение 4). Развёрнутая — строки участников
 * (`SessionRow` с `inRoom`), `★` у ведущего.
 *
 * Фон: решение ждёт — `accent-200`, выбрана — `text 9 %`, развёрнута — `text 4 %` (hover 6 %); подкраска бьёт заливки,
 * как у строки сессии. Той же подкраской, значком вопроса и словом `needs you` комната отмечена, когда живому
 * участнику нужен человек (`need`, спека застрявших 7.3) — если решение не ждёт; у архивной комнаты этого нет. Вторичный текст на этих заливках держит 4.5:1 не везде: на hover свёрнутой строки в неактивной
 * карточке (заливка карточки и строки складываются) `neutral-700` — 3.86:1 в светлой теме, поэтому там, как у строки
 * сессии, на hover весь текст берёт основной цвет; в развёрнутой комнате внутри неактивной карточки под курсором —
 * 4.25:1, поэтому вторичный текст внутри неё — `neutral-800` (пары — `styles/tokens.test.ts`).
 *
 * Значки состояний участников стоят на стопках «заливка комнаты + заливка строки участника» (выбрана 9 % или hover
 * 6 %, поверх — hover или выбор участника, 9 %): значок «нет процесса» (`--state-inactive`, в тёмной `neutral-600`)
 * там — 2.67 и 2.92:1, ниже 3:1, поэтому внутри развёрнутой комнаты токен подменён на `neutral-700` (в светлой это
 * то же значение, что у токена).
 *
 * Развёрнутость — правило 2.6 (`lib/room-view.ts#roomTabState`: вкладка комнаты или участника показана в активной
 * работе) и ручной шеврон поверх него в `store/ui.ts#roomExpanded`, только в памяти. Клик по строке открывает комнату;
 * клик по уже открытой развёрнутой сворачивает. Строка — узел дерева сайдбара, её берёт курсор клавиатуры
 * (`use-sidebar-keys.ts`): ↑↓, → и ← разворачивают и сворачивают, Enter и пробел открывают.
 *
 * Строка — цель броска сессии (кусок 7, 2.5): сессию, которой в комнате нет, бросают на строку — `rooms.addMember`, комната
 * разворачивается. Подсветка — только у цели, на которую бросить можно (`use-drop-target.ts`): в свою комнату нельзя.
 *
 * Меню по правой кнопке — `RoomRowMenu`: «Rename» (поле на месте названия, `RoomInlineRename`) и «Delete…». Его триггер
 * сливается с узлом строки, как у `SessionRowMenu`: ссылка цели броска и обработчики строки остаются, тултип шапки —
 * атрибут `title`. Строки участников — со своим меню («Make lead» у не ведущего): правая кнопка на участнике открывает
 * его меню, а не меню комнаты.
 *
 * Архивная комната (спека архива комнат, 5.1; `CardRoomRow.archived`) стоит под ссылкой внизу карточки и приглушена,
 * как `done`-карточка: `data-dimmed` на строке (правило `dimmed.css`). Остальное то же: она открывается, разворачивается
 * и берёт курсор клавиатуры; внимания (`decision`) и значка контекста у неё нет — его не считает `attention/derive.ts`, а меню другое
 * («Reopen», «Rename», «Delete…»). Целью броска сессии она не бывает (`layout/dnd-sidebar.ts`).
 *
 * Множественный выбор (план 2026-11-30, §2.1, T7): Ctrl/Cmd+клик переключает строку комнаты без открытия и без
 * развёртывания, Shift+клик — диапазон от anchor, обычный клик и Enter/Space — как прежде. Выбор комнаты участников не
 * включает: каждый развёрнутый участник — самостоятельная строка набора.
 */

import { displayLocale } from '../../shared/app-locale.js';
import { useState } from 'react';
import { ChevronDown, Globe, Hash, Pause } from 'lucide-react';
import type { WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { ownerKey } from '../../shared/browser-panels.js';
import { providerName, S } from '../../shared/strings.js';
import { roomAwaitsDecision, sessionNeed } from '../attention/derive.js';
import { agentBrowsing, useServicePages } from '../browser/panel/service-feed.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { useLayoutStore } from '../layout/store.js';
import { sessionBranchColor } from '../lib/branch-colors.js';
import { cn } from '../lib/cn.js';
import { liveContext } from '../lib/context-format.js';
import { sessionRowLabel, sessionTag } from '../lib/participant.js';
import { relativeTime } from '../lib/relative-time.js';
import { roomKey, roomTabState } from '../lib/room-view.js';
import type { ActivityEntry } from '../store/activity.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { RoomInlineRename } from './InlineRename.js';
import { RoomRowMenu } from './RoomRowMenu.js';
import { SessionRow } from './SessionRow.js';
import { planAwaitingCount, planProgress } from '../components/rooms/PlanPanel.js';
import { RoomContextChip, type ContextMember } from '../components/rooms/RoomContextChip.js';
import type { RoomPlan } from '@parley/core';
import { NO_GUIDES, type CardRoomRow, type TreeGuide } from './sort.js';
import { TREE_STEP, TreeGuides } from './TreeGuides.js';
import { DROP_TARGET_FILL, DROP_TARGET_INK, useSidebarDropTarget } from './use-drop-target.js';
import { useCursorStop } from './use-sidebar-keys.js';
import {
  MULTI_SELECTED_RING,
  selectionId,
  selectionRange,
  selectionSingleClick,
  selectionToggle,
  useMultiSelectionStore,
} from './selection.js';

export interface RoomRowProps {
  workKey: string;
  /** Работа строки — для строк участников (меню, перетаскивание); строками, а не ref, как у `SessionRow`. */
  projectPath: string;
  workId: string;
  bridge: ParleyBridge;
  row: CardRoomRow;
  ownerSessions?: WorkSession[];
  /** Линии дерева к этой строке и сквозь неё (`sort.ts#treeGuides`); у архивной комнаты их нет. */
  guides?: readonly TreeGuide[];
  plan?: RoomPlan | null;
  /** Среди них есть упоминание человека `@human` (`WorkAttention.roomMentions`). */
  mentioned: boolean;
  /** Срез активности работы (`WorkCard`): по `refKey` сессии. */
  activity: Record<string, ActivityEntry>;
  now: Date;
  /** Карточка — активная работа: участников можно тащить, обводка счётчиков — цвет активной карточки. */
  active: boolean;
  selectedSessionId: string | null;
  /** Открыть вкладку комнаты. */
  onOpen(): void;
  /** Колбэк строки участника — один на сессию на всё время жизни карточки (`SessionRow` — `memo`). */
  openerFor(sessionId: string): () => void;
  /** Цвета значков веток работы (`lib/branch-colors.ts`); нет — значки участников вторичного цвета. */
  branchColors?: ReadonlyMap<string, number>;
}

interface ProviderBadge {
  id: string;
  count: number;
  tip: string;
}

/**
 * Значки свёрнутой комнаты: по провайдеру, число всех его агентов в комнате. Порядок — по id провайдера, а не по
 * порядку участников: набор значков не должен переставляться от того, кто в комнате записан первым.
 */
function providerBadges(sessions: readonly WorkSession[], known: ReadonlyArray<{ id: string; label: string }>): ProviderBadge[] {
  const counts = new Map<string, number>();
  for (const session of sessions) counts.set(session.provider, (counts.get(session.provider) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b, displayLocale()))
    .map(([id, count]) => ({
      id,
      count,
      tip: S.sidebar.roomAgents(count, providerName(id, known.find((provider) => provider.id === id)?.label ?? '')),
    }));
}

export function RoomRow({
  workKey,
  projectPath,
  workId,
  bridge,
  row,
  ownerSessions = [],
  guides = NO_GUIDES,
  plan,
  mentioned,
  activity,
  now,
  active,
  selectedSessionId,
  onOpen,
  openerFor,
  branchColors,
}: RoomRowProps): JSX.Element {
  const { room } = row;
  const stateKey = roomKey(workKey, room.id);
  const awaiting = plan ? planAwaitingCount(plan) : 0;
  const providers = useProvidersStore((state) => state.providers);
  const override = useUiStore((state) => state.roomExpanded[stateKey]);
  const setRoomExpanded = useUiStore((state) => state.setRoomExpanded);
  // Строка примитивом (`'selected' | 'open' | null`): селектор не перерисовывает строку на каждое изменение раскладки.
  const sessionIds = row.sessions.map((session) => session.id);
  const tab = useLayoutStore((state) => (state.activeWorkKey === workKey ? roomTabState(state.layouts[workKey], room.id, sessionIds) : null));
  const stop = useCursorStop(workKey, null, false, room.id);
  // Множественный выбор (план 2026-11-30, §2.1): выбрана сама строка комнаты — участники в
  // набор не входят; развёрнутые участники выбираются своими строками.
  const multi = useMultiSelectionStore((state) => state.ids.includes(selectionId({ workKey, kind: 'room', id: room.id })));
  // Цель броска сессии (кусок 7, 2.5, `rooms.addMember`): вся строка, вместе со строками участников.
  const { setNodeRef: setDropRef, over } = useSidebarDropTarget(workKey, { kind: 'room-row', roomId: room.id });
  const [renaming, setRenaming] = useState(false);
  // Браузер комнаты (страницы сервиса): без пути страниц сервиса панелей нет, и отметок нет.
  const browser = useServicePages((state) => state.panels[workKey]?.[ownerKey({ kind: 'room', roomId: room.id })]);

  const selected = tab === 'selected';
  const expanded = override ?? tab !== null;
  const pending = roomAwaitsDecision(room);
  // Живому участнику нужен человек (`need`, спека застрявших 7.3): комната подсвечена той же подсветкой, что у ждущего
  // решения. Архивная комната внимания не просит (спека архива комнат, 5.3); закрытый и спящий участник `need` не имеет.
  const stuck =
    !row.archived &&
    row.sessions.some((session) => sessionNeed(session, activity[refKey({ projectPath, workId, sessionId: session.id })]?.activity ?? null) !== null);
  const needsYou = pending || stuck;
  const bold = selected || needsYou || mentioned;
  // Решение важнее всего, затем участник, которому нужен человек, затем упоминание человека; значок контекста — только
  // когда слова нет.
  const word = pending ? S.sidebar.roomDecision : stuck ? S.states.blocked : mentioned ? S.sidebar.roomMentioned : '';
  // Участники значка контекста — как в ленте комнаты (`liveContext`); закрытых значок отфильтрует сам.
  const contextMembers: ContextMember[] = row.sessions.map((session) => {
    const sessionRef = { projectPath, workId, sessionId: session.id };
    return {
      id: session.id,
      label: sessionRowLabel(session.id, session.label),
      provider: session.provider,
      lifecycle: session.lifecycle,
      closed: session.lifecycle === 'closed',
      sessionRef,
      ...liveContext(session, activity[refKey(sessionRef)]),
    };
  });
  const title = room.title === '' ? S.rooms.fallbackTitle : room.title;
  const tooltip = S.sidebar.roomTooltip(
    row.lead === null ? null : sessionTag(row.lead),
    row.sessions.map((session) => sessionTag(session.id)),
  );
  const badges = providerBadges(row.members, providers);
  // Обводка счётчика — цвет фона карточки, чтобы кружок читался поверх значка (активная карточка — `neutral-100`).
  const ring = active ? 'shadow-[0_0_0_1.5px_var(--color-neutral-100)]' : 'shadow-[0_0_0_1.5px_var(--color-surface)]';

  // Клик по строке: развернуть и открыть; по уже открытой развёрнутой — свернуть (спека 2.6). Шеврон — только развернуть.
  const activate = (): void => {
    setRoomExpanded(stateKey, !(selected && expanded));
    onOpen();
  };

  return (
    <RoomRowMenu
      workKey={workKey}
      projectPath={projectPath}
      workId={workId}
      row={row}
      ownerSessions={ownerSessions}
      bridge={bridge}
      onRename={() => setRenaming(true)}
      livePlan={Boolean(plan)}
    >
    <div
      ref={setDropRef}
      role="treeitem"
      aria-expanded={expanded}
      aria-selected={multi}
      tabIndex={stop ? 0 : -1}
      data-room-row={room.id}
      data-room-owner-id={room.ownerId ?? undefined}
      data-selected={selected}
      {...(multi ? { 'data-multi-selected': '' } : {})}
      {...(row.archived ? { 'data-dimmed': '' } : {})}
      {...(over ? { 'data-drop-over': '' } : {})}
      onClick={(event) => {
        // Клик по строке — не клик по карточке: карточка сделала бы только работу активной. Клики из порталов меню
        // участников всплывают сюда по дереву React — это не клик по строке комнаты.
        event.stopPropagation();
        if (!event.currentTarget.contains(event.target as Node)) return;
        // Множественный выбор: модифицированный клик строку не открывает и не разворачивает (план 2026-11-30, §2.1).
        const item = { workKey, kind: 'room' as const, id: room.id };
        if (event.ctrlKey || event.metaKey) {
          selectionToggle(item);
          return;
        }
        if (event.shiftKey) {
          selectionRange(item);
          return;
        }
        selectionSingleClick(item);
        activate();
      }}
      onKeyDown={(event) => {
        // Клавиши участников и меню — их собственные обработчики; здесь только сама строка.
        // Модифицированные клавиши — клавиатура списка (Ctrl/Cmd+Space — выбор без открытия).
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        selectionSingleClick({ workKey, kind: 'room', id: room.id });
        activate();
      }}
      style={{ marginLeft: `${row.depth * TREE_STEP}px`, paddingLeft: '8px' }}
      className={cn(
        // Кольцо внутрь: карточка режет выступающее (`overflow-hidden`). `relative` — для линий дерева.
        'relative flex min-w-0 cursor-default flex-col gap-1 rounded-[14px] pb-[7px] pr-1.5 pt-1 text-xs text-work-sidebar-foreground outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-work-sidebar-focus-ring',
        // Цель броска (2.5) бьёт всё, даже подкраску решения. Подкраска бьёт выбор и развёрнутость и не бледнеет
        // под курсором — как у строки сессии.
        over
          ? DROP_TARGET_FILL
          : needsYou
            ? 'bg-accent-200 hover:bg-accent-200'
            : selected
              ? 'bg-work-sidebar-accent hover:bg-work-sidebar-accent'
              : expanded
                ? 'bg-foreground/4 hover:bg-foreground/6'
                : 'hover:bg-work-sidebar-accent',
        // Отметка массового набора поверх подкраски решения (цель броска её по-прежнему бьёт).
        multi && !over ? MULTI_SELECTED_RING : '',
        // Развёрнутая: вторичный текст — neutral-800, значок «нет процесса» (idle, pending, спит, закрыта) — neutral-700
        // вместо `--state-inactive`: на стопках «заливка комнаты + заливка участника» тёмная neutral-600 даёт 2.67–2.92:1.
        expanded
          ? '[--work-sidebar-muted-foreground:var(--color-neutral-800)] [--state-inactive:var(--color-neutral-700)]'
          : !needsYou &&
              !selected &&
              'hover:[--work-sidebar-foreground:var(--color-text)] hover:[--work-sidebar-muted-foreground:var(--color-text)]',
        over && DROP_TARGET_INK,
      )}
    >
      <div title={tooltip} className="flex h-[18px] items-center gap-1.5">
        {needsYou ? <AgentStateDot state="blocked" lifecycle="active" /> : <span className="inline-block size-3 shrink-0" />}
        <Hash className="size-[13px] shrink-0 text-work-sidebar-muted-foreground" aria-hidden="true" />
        {renaming ? (
          <RoomInlineRename projectPath={projectPath} workId={workId} room={room} bridge={bridge} onDone={() => setRenaming(false)} />
        ) : (
          <span className={cn('min-w-0 flex-1 truncate', bold ? 'font-bold' : 'font-normal')}>{title}</span>
        )}
        {plan ? <span data-room-plan-progress="" className="shrink-0 text-[11px]" title={planProgress(plan)}>{planProgress(plan)}</span> : null}
        {agentBrowsing(browser, now.getTime()) ? (
          <span data-agent-browsing role="img" title={S.sidebar.agentBrowsing} aria-label={S.sidebar.agentBrowsing} className="inline-flex shrink-0 text-accent-700">
            <Globe className="size-[11px]" aria-hidden="true" />
          </span>
        ) : null}
        {browser !== undefined && browser.paused && browser.pages > 0 ? (
          <span
            data-agents-paused
            role="img"
            title={S.sidebar.agentsPaused}
            aria-label={S.sidebar.agentsPaused}
            className="inline-flex shrink-0 text-work-sidebar-muted-foreground"
          >
            <Pause className="size-[11px]" aria-hidden="true" />
          </span>
        ) : null}
        {word !== '' ? (
          <span className={cn('shrink-0 text-[11px]', needsYou ? 'text-accent-800' : 'text-neutral-800')}>{word}</span>
        ) : row.archived ? null : (
          <RoomContextChip bridge={bridge} roomTitle={title} participants={contextMembers} variant="sidebar" />
        )}
        <button
          type="button"
          // Шеврон открывается стрелками на самой строке (→ и ←); в порядок Tab он не входит, как остальные строки списка.
          tabIndex={-1}
          title={expanded ? S.sidebar.hideAgents : S.sidebar.showAgents}
          aria-label={expanded ? S.sidebar.hideAgents : S.sidebar.showAgents}
          onClick={(event) => {
            event.stopPropagation();
            setRoomExpanded(stateKey, !expanded);
          }}
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-work-sidebar-muted-foreground hover:bg-foreground/10"
        >
          <ChevronDown className={cn('size-[13px]', !expanded && '-rotate-90')} aria-hidden="true" />
        </button>
        <span className="w-[22px] shrink-0 text-right text-[10px] tabular-nums text-work-sidebar-muted-foreground">
          {relativeTime(row.lastAt, now)}
        </span>
      </div>
      {/* Сданное, но не проверенное: отдельным счётчиком на своей строке, а не в шапке — длинная фраза вытеснила бы название. `verified` в шапке не растёт. */}
      {awaiting > 0 ? (
        <div data-room-plan-awaiting="" title={S.plans.awaiting(awaiting)} className="truncate pl-[37px] text-[11px]">
          {S.plans.awaiting(awaiting)}
        </div>
      ) : null}
      {!expanded && badges.length > 0 ? (
        <div title={tooltip} className="flex items-center gap-3.5 pl-[37px]">
          {badges.map((badge) => (
            <span key={badge.id} data-provider-badge={badge.id} title={badge.tip} className="relative inline-flex size-[14px] shrink-0">
              <AgentIcon provider={badge.id} size={14} label={badge.tip} />
              <span
                data-provider-count
                className={cn(
                  'absolute left-[9px] top-[8px] box-border h-3 min-w-3 rounded-full bg-neutral-300 px-[3px] text-center text-[9px] font-bold leading-3 text-(--color-text)',
                  ring,
                )}
              >
                {badge.count}
              </span>
            </span>
          ))}
        </div>
      ) : null}
      {expanded && row.members.length > 0 ? (
        <div role="group" className="mt-0.5 flex flex-col gap-px">
          {row.members.map((session) => (
            <SessionRow
              key={session.id}
              workKey={workKey}
              projectPath={projectPath}
              workId={workId}
              bridge={bridge}
              session={session}
              depth={0}
              activity={activity[refKey({ projectPath, workId, sessionId: session.id })] ?? null}
              now={now}
              draggable={active}
              selected={session.id === selectedSessionId}
              onOpen={openerFor(session.id)}
              inRoom
              // `roomId` нужен только для «Make lead»; в архивную комнату хост ведущего не пускает (`requireOpenRoom`).
              {...(row.archived ? {} : { roomId: room.id })}
              lead={session.id === row.lead}
              {...(branchColors === undefined ? {} : { branchColor: sessionBranchColor(branchColors, session) })}
            />
          ))}
        </div>
      ) : null}
      {/* Последним: вне потока (absolute), поэтому ни раскладку строки, ни `gap` между её частями не двигает. */}
      <TreeGuides guides={guides} depth={row.depth} />
    </div>
    </RoomRowMenu>
  );
}
