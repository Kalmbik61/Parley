/**
 * Строка сессии в карточке работы (кусок 3.3, спека 4.2, 6.3): значок состояния, значок
 * агента, `S02 исполнитель`, слово состояния, значок ветки своего worktree и время последнего
 * события. Тултип — задача, сводка агента, итог, модель и метрики.
 *
 * Гостевая сессия (план гостевых сессий, G54) — фиолетовая метка (`UserRound` и короткое состояние гостя, значок залит,
 * пока гость в беседе) и полоса слева поверх любой заливки строки; у `revoked` и `closed` метка приглушена.
 *
 * Облик Organic (спека окна 2026-09-29, 1.2): пилюля 26px, сдвиг на уровень `marginLeft: 20·depth` (заливка начинается
 * после изгиба линии дерева, `TreeGuides.tsx`) и `paddingLeft` 8, зазор 6, 12px; значок состояния 12, значок агента 13,
 * слово 11px строчными, GitBranch 11 (тултип `Own worktree · {branch} ← {base}`; у общей базы — свой цвет, `lib/branch-colors.ts`), время 10px шириной 22. Фон: `blocked` —
 * `accent-200` (слово `accent-800`), `unseen` — `accent-2-200` (слово `accent-2-800`), иначе выбранная и hover — `text 9%`; подкраска бьёт выбор. Выбранная —
 * вес 700. Закрытая — `data-dimmed="row"`: значки .5 при правиле `dimmed.css`. На hover весь текст строки —
 * основной цвет (наследство куска 1: `neutral-700` на заливке hover ниже 4.5:1). Оба цвета задаются явно
 * (`--color-text`): в приглушённом поддереве (done-карточка, закрытая строка) основной цвет сайдбара уже
 * равен вторичному, и подмена «вторичный := основной» на hover ничего не меняла (правки ревью куска 2).
 *
 * Браузер сессии на пути страниц сервиса: глобус (`data-agent-browsing`), пока агент недавно работал в её панели, и значок паузы
 * (`data-agents-paused`) у панели на паузе со страницами; без этого пути панелей нет, и строка прежняя.
 *
 * Живой сессии, которой нужен человек (`need`), слово состояния заменяет слово причины (`approval`, `limit · 19:27`,
 * `starting`…; `attention/derive.ts#needLabel`), а тултип строки добавляет обрамление и `detail` (спека застрявших 7.3).
 *
 * Спящей сессии, которую усыпил хост (`autoSleep`, спека сна агентов 4.1), слово `asleep` заменяет слово причины сна
 * (`asleep · idle`, `asleep · swarm done`; `autoSleepWord` из core), а тултип строки добавляет, зачем она спит и чем её
 * поднять. Итог важнее сна, как в `agentStatus` (единый источник статусов): сессия, сдавшая `done`/`failed`, остаётся со
 * словом итога, а объяснение в тултипе есть у любой усыплённой хостом. Остановленная человеком (`autoSleep` нет) осталась
 * как была. Нужен человек (`need`) — он важнее причины сна.
 *
 * Сессии, чей запуск ждёт слота машины (`queued`, спека ёмкости 4.2 и 4.5), слово очереди с причиной и числами
 * (`queued · limit 18/18`, `queued · low memory`; `queuedWord` из core) заменяет слово состояния, а тултип
 * строки говорит, чего она ждёт. Итог важнее очереди, как в `agentStatus`: сессия с итогом остаётся со словом итога, но
 * тултип очереди есть у любой, чей запуск ждёт. Очередь важнее причины сна: письмо, поднявшее усыплённую в очередь,
 * уже разбудило её, и «Resume wakes it» её не касается.
 *
 * Перетаскивание — контракт 2.6, как у строки прежнего дерева сессий: `DndContext`
 * один на окно (`AppShell`), тащатся только строки активной работы (спека 6.4) — у
 * остальных активатор выключен и курсор `not-allowed`. Атрибуты @dnd-kit (`role`,
 * `tabIndex`, `aria-*`) не ставятся: строка уже кнопка со своей ролью. HTML5-атрибута
 * `draggable` нет — тащит @dnd-kit по указателю.
 *
 * Меню по правой кнопке — `SessionRowMenu` (кусок 3.4): его триггер и триггер тултипа
 * сливаются на одном узле строки. Его «Rename» (спека архива комнат, часть 2, 15) открывает поле на месте ярлыка
 * (`SessionInlineRename`): номер сессии остаётся перед полем, пока поле открыто, строку не тащат и тултип закрыт.
 *
 * Строка вне комнаты — ещё и цель броска другой сессии (кусок 7, 2.5): сессия на сессию — диалог «New room» из двух
 * сессий. Цель подсвечивается, только если бросок возможен (`use-drop-target.ts`); участника комнаты принимает строка
 * комнаты целиком.
 *
 * Множественный выбор (план 2026-11-30, §2.1, T7): Ctrl/Cmd+клик переключает строку в наборе без открытия, Shift+клик
 * — диапазон от anchor, обычный клик и Enter/Space открывают и очищают набор. Выбранная строка — `data-multi-selected`,
 * `aria-selected` и inset-рамка поверх подкраски needs-you/unseen; модель набора — `selection.ts`.
 *
 * Участник развёрнутой комнаты (кусок 5, спека окна 2026-09-29, 1.2) — та же строка, но с отступом слева 18 и без
 * правого поля (его даёт строка комнаты, `RoomRow.tsx`) и без времени последнего события (у ведущего с ролью оно
 * выходило за рамку комнаты); у ведущего после названия `★` 11px `accent-700`,
 * тултип `Lead`. В тесной строке сжимается чип роли (`RoleChip`), название — не уже `5ch` (номер сессии `S02…`).
 *
 * Живые субагенты (`metrics.tasks`, кусок 4b плана 2026-10-01) — бейдж «2 agents» с поповером (клик по агенту ведёт в панель Agents, без места — к карточке) перед словом состояния
 * (`AgentsBadge`): строка поповера открывает сессию на карточке агента. Хост прежней версии списка не присылает —
 * тогда у строки бейджа нет, а счётчик `▤N` остаётся в тултипе, как был.
 *
 * Непрочитанные агентом письма (`metrics.unread`) — значок Mail 11px `accent-700` после названия, мигает
 * (`animate-pulse`, под `prefers-reduced-motion` стоит), тултип и `aria-label` `Has new messages`. Название сессии при
 * этом прежнее: письмо — состояние, а не имя. Агент прочёл почту — значок ушёл. Закрытой сессии письма не доставляются
 * (спецификация 7.1), а рассылки комнаты копятся ей непрочитанными — значка у неё нет.
 */

import { memo, useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { GitBranch, Globe, Mail, Pause, Share2, UserRound } from 'lucide-react';
import { useDndContext, useDraggable } from '@dnd-kit/core';
import type { WorkSession } from '@parley/core';
import { sessionDotStateWithNeed } from '@parley/core/session-state';
import type { ParleyBridge } from '../../shared/bridge.js';
import { ownerKey } from '../../shared/browser-panels.js';
import { S, sessionStateText } from '../../shared/strings.js';
import { needTooltip, sessionAttention, sessionNeed } from '../attention/derive.js';
import { openAgentInPanel } from '../agents/open-agents.js';
import { agentBrowsing, useServicePages } from '../browser/panel/service-feed.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { AgentsBadge } from '../components/AgentsBadge.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { dndId, type DragSourceData } from '../layout/dnd.js';
import { BRANCH_COLOR_CLASS } from '../lib/branch-colors.js';
import { RoleChip } from '../lib/role-summary.js';
import { cn } from '../lib/cn.js';
import { formatMetricsLine } from '../lib/metrics-line.js';
import { sessionRowLabel, sessionTag } from '../lib/participant.js';
import { sessionWord } from '../lib/session-word.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { relativeTime } from '../lib/relative-time.js';
import { terminalStatusLabel } from '../lib/terminal-status-label.js';
import type { ActivityEntry } from '../store/activity.js';
import { useNoticesStore } from '../store/notices.js';
import { useProviderMissing } from '../store/provider-missing.js';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/hover-card.js';
import { SessionInlineRename } from './InlineRename.js';
import { SessionRowMenu } from './SessionRowMenu.js';
import { NO_GUIDES, type TreeGuide } from './sort.js';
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

/** Сколько символов задачи показывает тултип (план 3.3). */
const TASK_PREVIEW = 300;

/** Событие `eventAt` строго позже момента `at`; нет времени или оно не разбирается — нет. */
function eventAfter(eventAt: string | null, at: string | undefined): boolean {
  if (eventAt === null || at === undefined) return false;
  const event = Date.parse(eventAt);
  const notice = Date.parse(at);
  return !Number.isNaN(event) && !Number.isNaN(notice) && event > notice;
}

export interface SessionRowProps {
  workKey: string;
  /** Работа строки — для меню (кусок 3.4); строки, а не ref, чтобы `memo` не сбивался. */
  projectPath: string;
  workId: string;
  bridge: ParleyBridge;
  session: WorkSession;
  depth: number;
  activity: ActivityEntry | null;
  now: Date;
  /** Работа строки активна: только тогда строку можно тащить (спека 6.4). */
  draggable: boolean;
  selected: boolean;
  onOpen(): void;
  /** Строка участника комнаты: отступ слева 18 вместо сдвига `20·depth` с отступом 8, без правого поля и без линий дерева. */
  inRoom?: boolean;
  /** Линии дерева к этой строке и сквозь неё (`sort.ts#treeGuides`); у участника комнаты их нет. */
  guides?: readonly TreeGuide[];
  /** Комната участника — для «Make lead» в меню строки; только у участника комнаты. */
  roomId?: string;
  /** Ведущий комнаты — `★` после названия; только у участника комнаты. */
  lead?: boolean;
  /** Слот 0…4 цвета значка ветки (`sessionBranchColor`); `null` или нет — вторичный цвет. */
  branchColor?: number | null;
}

// `memo`: строка перерисовывается, только когда сменились её сессия, её запись активности
// (стор активности заменяет лишь изменённую запись) или её флаги (раунд исправлений 1 куска 3.3).
export const SessionRow = memo(function SessionRow({
  workKey,
  projectPath,
  workId,
  bridge,
  session,
  depth,
  activity,
  now,
  draggable,
  selected,
  onOpen,
  inRoom = false,
  guides = NO_GUIDES,
  roomId,
  lead = false,
  branchColor = null,
}: SessionRowProps): JSX.Element {
  const data: DragSourceData = { item: { kind: 'session', sessionId: session.id } };
  const dragId = dndId.session(workKey, session.id);
  // «Rename» меню: поле на месте ярлыка. Пока оно открыто, строку не тащат — выделение текста в поле мышью не должно
  // начинать перетаскивание.
  const [renaming, setRenaming] = useState(false);
  const { setNodeRef, listeners } = useDraggable({ id: dragId, data, disabled: !draggable || renaming });
  // Цель броска другой сессии (2.5, диалог 1.6): только строка вне комнаты — участника принимает строка комнаты целиком.
  const { setNodeRef: setDropRef, over } = useSidebarDropTarget(workKey, { kind: 'session-row', sessionId: session.id }, !inRoom);
  const stop = useCursorStop(workKey, session.id, false);
  // Множественный выбор (план 2026-11-30, §2.1): строка в массовом наборе — `data-multi-selected`,
  // `aria-selected` и рамка поверх подкраски needs-you/unseen. Подписка вернёт новое значение,
  // только когда членство строки в наборе сменилось (строка — `memo`).
  const multi = useMultiSelectionStore((state) => state.ids.includes(selectionId({ workKey, kind: 'session', id: session.id })));
  // Браузер сессии (страницы сервиса): сам объект панели, он меняется, только когда меняются его поля, — строка (`memo`)
  // не перерисовывается зря. Без пути страниц сервиса панелей нет, и отметок нет.
  const browser = useServicePages((state) => state.panels[workKey]?.[ownerKey({ kind: 'session', sessionId: session.id })]);

  // Тултип под своим управлением (раунд исправлений 1 куска 3.3, ревью B, находка 1): после
  // перетаскивания соседней строки наведение показывало тултип перетащенной. Строка —
  // фокусируемая (`tabIndex`), pointerdown в браузере её фокусирует, а Radix открывает карточку и по
  // фокусу; фокус остаётся на перетащенной строке и после броска, а открытая карточка
  // держится после отпускания, если в документе есть выделение (`hasSelectionRef`).
  // Поэтому во время любого перетаскивания тултипы строк закрыты, после броска тоже закрыты,
  // а перетаскиваемая строка теряет фокус.
  const { active } = useDndContext();
  const dragging = active !== null;
  const draggingThis = active?.id === dragId;
  const [tooltipOpen, setTooltipOpen] = useState(false);
  // Поповер агентов открыт — тултип строки не нужен: оба встают справа от строки и закрыли бы друг друга.
  const [agentsOpen, setAgentsOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      rowRef.current = node;
      setNodeRef(node);
      setDropRef(node);
    },
    [setNodeRef, setDropRef],
  );
  // Раунд исправлений 2: таймер открытия Radix (openDelay) стартует на pointerenter ещё до
  // порога перетаскивания, а pointerleave, который его отменил бы, глотает захват указателя
  // @dnd-kit — таймер срабатывает уже после броска, когда указатель над соседней строкой.
  // Поэтому запрос Radix открыть принимается, только если сейчас нет перетаскивания, после
  // последнего перетаскивания указатель заново входил в строку (или её заново фокусировали),
  // и строка действительно под указателем или в фокусе.
  const staleRef = useRef(false);
  useEffect(() => {
    setTooltipOpen(false);
    if (dragging) staleRef.current = true;
    if (draggingThis && rowRef.current !== null && document.activeElement === rowRef.current) rowRef.current.blur();
  }, [dragging, draggingThis]);
  const onTooltipOpenChange = (open: boolean): void => {
    if (!open) {
      setTooltipOpen(false);
      return;
    }
    const node = rowRef.current;
    if (dragging || staleRef.current || node === null) return;
    if (node.matches(':hover') || document.activeElement === node) setTooltipOpen(true);
  };
  const freshIntent = (): void => {
    if (!dragging) staleRef.current = false;
  };

  // trust-wait (спека 8.3, план worktree 4.3) — то же правило, что было у прежнего дерева сессий:
  // пометка держится, пока в последних уведомлениях есть trust-wait по этой сессии.
  const waitNotice = useNoticesStore((state) => {
    // Codex, не показавший статус за срок после запуска (`startup-wait`), помечается так же, но с
    // другим тултипом: ждёт входа или доверия к папке, а не «молчит» (спека комнат, 3.6).
    const found = state.notices.find(
      (notice) =>
        (notice.kind === 'trust-wait' || notice.kind === 'startup-wait') &&
        notice.ref !== null &&
        notice.ref.sessionId === session.id &&
        workKeyOf(notice.ref.projectPath, notice.ref.workId) === workKey,
    );
    return found ?? null;
  });

  const live = activity?.activity ?? null;
  // У `startup-wait` хост состояние знает: сессия ушла с экрана старта, когда пришёл известный сигнал Codex
  // (`Ready`, `Working`, вопрос) — событие новее уведомления (у самого уведомления время синтетического «нужен
  // ты»). Пометка «may need sign-in» рядом с работающей сессией — ложная, хотя уведомление ещё в буфере из 20.
  // `trust-wait` состояния не знает: он снимается только уходом уведомления из буфера.
  const startupResolved =
    waitNotice?.kind === 'startup-wait' && eventAfter(live?.lastEventAt ?? null, waitNotice.at);
  const waitKind = startupResolved ? null : (waitNotice?.kind ?? null);
  const trustWait = waitKind !== null;
  // Нужен человек — слово причины вместо слова состояния, подсказка в тултипе строки (спека застрявших 7.3); точка
  // такой сессии — `blocked`, даже когда ход закончен (лимит и вход оставляют `unseen`/`idle`).
  const need = sessionNeed(session, live);
  const state = sessionDotStateWithNeed(session, live?.activity ?? null, need);
  // Усыплённая хостом (`hostSleep`): слово причины сна вместо `asleep`, а тултип объясняет сон при любом итоге. `need` у
  // спящей всегда `null` (`sessionNeed`), но первым в выборе слова остаётся он. Итог важнее сна, как у агентов: слово сна —
  // там, где им статус `asleep` (`agentStatus`, единый источник), а сессия с итогом остаётся со словом итога. Нет
  // `autoSleep` (или `null`) — сессию остановил человек: слово состояния, как раньше.
  const hostSleep = need === null && session.lifecycle === 'sleeping' ? (session.autoSleep ?? null) : null;
  // Запуск ждёт слота машины (`queued`): запись очереди решает только у `pending` и `sleeping`, как в `agentStatus` — у
  // живой и закрытой её снимает `transitionSession`, а если она осталась, жизненный цикл главнее. Слово очереди — там,
  // где `agentStatus` называет сессию `queued` (с итогом остаётся слово итога); тултип очереди — при любом итоге, как у сна.
  const queued = session.lifecycle === 'pending' || session.lifecycle === 'sleeping' ? (session.queued ?? null) : null;
  // Слово выбирает `sessionWord` (`lib/session-word.ts`): тот же выбор у карточки доски.
  const word = session.guest?.state === 'closed' ? S.guestAccess.completed : sessionWord(session, live, now);
  const cliStatus = terminalStatusLabel(session, activity);
  const attention = sessionAttention(session, live);
  const closed = session.lifecycle === 'closed';
  // `guestLaunch` без `guest` — копия уже есть, приглашения ещё нет: та же «подготовка».
  const guest = session.guest?.state ?? (session.guestLaunch === undefined ? null : 'prepared');
  const guestTitle = guest === null ? '' : S.guestAccess.mark(S.guestAccess.markState[guest]);
  const label = sessionRowLabel(session.id, session.label);
  const lastEventAt = live?.lastEventAt ?? session.resultAt ?? session.startedAt;
  const time = lastEventAt === null ? '' : relativeTime(lastEventAt, now);
  // Вторичный текст на подсвеченной и выбранной строке — свой токен: `--muted-foreground`
  // там ниже 4.5:1 (tokens.test.ts, тест 14).
  const secondary = 'text-work-sidebar-muted-foreground';
  const blocked = attention === 'needs-you';
  const unseen = attention === 'unseen';
  // Живые субагенты — бейдж с поповером (кусок 4b); хост прежней версии списка не присылает, и счётчик `▤N` остаётся в
  // тултипе. Метрики спящей и закрытой сессии — след прошлого процесса: у них агентов нет, как и на карточке участника комнаты.
  const agents = session.lifecycle === 'active' ? (activity?.metrics?.tasks ?? []) : [];
  const providerMissing = useProviderMissing(session.provider);
  const unreadMail = !closed && (activity?.metrics?.unread ?? 0) > 0;
  // Последний агент закончил при открытом поповере — бейдж ушёл вместе с ним и «закрыто» не сообщил: без сброса тултип
  // строки остался бы спрятан насовсем.
  useEffect(() => {
    if (agents.length === 0) setAgentsOpen(false);
  }, [agents.length]);

  return (
    <HoverCard open={tooltipOpen && !dragging && !agentsOpen && !renaming} onOpenChange={onTooltipOpenChange} openDelay={600} closeDelay={100}>
      <SessionRowMenu
        workKey={workKey}
        projectPath={projectPath}
        workId={workId}
        session={session}
        bridge={bridge}
        onOpen={onOpen}
        onRename={() => setRenaming(true)}
        {...(roomId === undefined ? {} : { room: { id: roomId, lead } })}
      >
      <HoverCardTrigger asChild>
        <div
          ref={setRowRef}
          // Строка — узел дерева сайдбара; в порядке Tab — только под курсором (roving
          // tabindex, раунд исправлений 1): иначе Tab шёл по всем строкам всех карточек.
          role="treeitem"
          aria-selected={multi}
          tabIndex={stop ? 0 : -1}
          data-session-id={session.id}
          data-selected={selected}
          {...(multi ? { 'data-multi-selected': '' } : {})}
          {...(draggable ? { 'data-draggable': '' } : {})}
          {...(over ? { 'data-drop-over': '' } : {})}
          onPointerDown={listeners?.onPointerDown as ((event: PointerEvent<HTMLDivElement>) => void) | undefined}
          onPointerEnter={freshIntent}
          onFocus={freshIntent}
          onClick={(event) => {
            // Клик по строке — не клик по карточке: карточка сделала бы только работу активной.
            event.stopPropagation();
            // Клик и клавиши из порталов меню и диалогов строки всплывают по дереву React
            // сюда же — это не клик по строке (кусок 3.4).
            if (!event.currentTarget.contains(event.target as Node)) return;
            // Множественный выбор: модифицированный клик строку не открывает (план 2026-11-30, §2.1).
            const item = { workKey, kind: 'session' as const, id: session.id };
            if (event.ctrlKey || event.metaKey) {
              selectionToggle(item);
              return;
            }
            if (event.shiftKey) {
              selectionRange(item);
              return;
            }
            selectionSingleClick(item);
            onOpen();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            // Модифицированные клавиши — клавиатура списка: Ctrl/Cmd+Space переключает строку
            // в наборе, не открывая её (обработчик уходит в `use-sidebar-keys`).
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            if (!event.currentTarget.contains(event.target as Node)) return;
            event.preventDefault();
            event.stopPropagation();
            selectionSingleClick({ workKey, kind: 'session', id: session.id });
            onOpen();
          }}
          style={inRoom ? { paddingLeft: '18px' } : { marginLeft: `${depth * TREE_STEP}px`, paddingLeft: '8px' }}
          className={cn(
            // Кольцо внутрь: карточка режет выступающее (`overflow-hidden`). `relative` — для линий дерева.
            'relative flex h-[26px] min-w-0 items-center gap-1.5 rounded-full text-xs text-work-sidebar-foreground outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-work-sidebar-focus-ring',
            inRoom ? 'pr-0' : 'pr-1.5',
            // Гостевая строка тесная: в узкой первыми уходят слово состояния и время, а метка остаётся целой.
            guest !== null && '@container',
            // Текст строки на hover — основной цвет: `neutral-700` на заливке hover ниже 4.5:1. Явный `--color-text`, а не
            // подмена одной переменной другой: внутри `[data-dimmed]` они равны, а на самой закрытой строке
            // неслойное правило `dimmed.css` бьёт утилиту по `--work-sidebar-foreground` и сводит его к
            // вторичному, который на hover — основной текст (цепочка без петли).
            'hover:[--work-sidebar-foreground:var(--color-text)] hover:[--work-sidebar-muted-foreground:var(--color-text)]',
            draggable ? 'cursor-default' : 'cursor-not-allowed',
            // Цель броска (2.5) бьёт всё: человек видит, куда сессия ляжет. Подкраска бьёт выбор и hover: строка,
            // где нужен человек, не бледнеет под курсором.
            over
              ? DROP_TARGET_FILL
              : blocked
                ? 'bg-accent-200 hover:bg-accent-200'
                : unseen
                  ? 'bg-accent-2-200 hover:bg-accent-2-200'
                  : selected
                    ? 'bg-work-sidebar-accent'
                    : 'hover:bg-work-sidebar-accent',
            // Отметка массового набора поверх любой заливки (needs-you/unseen не стирают выбор);
            // цель броска (2.5) по-прежнему бьёт всё — её рамка единственная.
            multi && !over ? MULTI_SELECTED_RING : '',
            over && DROP_TARGET_INK,
          )}
          // Закрытая строка приглушена цветом текста (styles/dimmed.css), не opacity (ревью M12).
          {...(closed ? { 'data-dimmed': 'row' } : {})}
        >
          {/* Спящая сессия (процесса нет, Resume её будит): 💤 вместо значка итога, как у архивной работы. */}
          {session.lifecycle === 'sleeping' ? (
            <span data-sleeping title={S.sidebar.asleepSession} aria-label={S.sidebar.asleepSession} className="inline-flex h-3 w-3 shrink-0 items-center justify-center text-[10px] leading-none">
              💤
            </span>
          ) : (
            <AgentStateDot state={state} lifecycle={session.lifecycle} />
          )}
          <AgentIcon provider={session.provider} size={13} sessionId={session.id} />
          {renaming ? (
            <span className="flex min-w-[12ch] flex-1 items-center gap-1.5">
              <span className={cn('shrink-0', selected && 'font-bold')}>{sessionTag(session.id)}</span>
              <SessionInlineRename projectPath={projectPath} workId={workId} session={session} bridge={bridge} onDone={() => setRenaming(false)} />
            </span>
          ) : (
            <span className={cn(guest === null ? 'min-w-[5ch]' : 'min-w-[4.5ch]', 'flex-1 truncate', selected && 'font-bold')}>{label}</span>
          )}
          {/* В самой узкой гостевой строке чип роли уступает место метке. */}
          <span className={cn('contents', guest !== null && '@max-[180px]:hidden')}>
            <RoleChip cwd={session.worktree?.path ?? projectPath} role={session.role} sessionRef={{ projectPath, workId, sessionId: session.id }} bridge={bridge} />
          </span>
          {guest === null ? null : (
            <span
              data-guest-mark={guest}
              role="img"
              title={guestTitle}
              aria-label={guestTitle}
              // Мелкий текст чистым акцентом не дотягивает до 4.5:1 на заливках строки — он смешан с цветом текста.
              className={cn(
                '-ml-0.5 inline-flex shrink-0 items-center gap-0.5 text-[10px]',
                guest === 'revoked' || guest === 'closed'
                  ? 'text-[color-mix(in_srgb,var(--ai-action-accent)_30%,var(--work-sidebar-muted-foreground))]'
                  : 'text-[color-mix(in_srgb,var(--ai-action-accent)_60%,var(--color-text))]',
              )}
            >
              <UserRound className="size-[11px]" fill={guest === 'shared' ? 'currentColor' : 'none'} aria-hidden="true" />
              {S.guestAccess.markState[guest]}
            </span>
          )}
          {lead ? (
            <span data-lead title={S.sidebar.lead} className="shrink-0 text-[11px] text-accent-700">
              ★
            </span>
          ) : null}
          {unreadMail ? (
            <span
              data-agent-unread
              role="img"
              title={S.sidebar.agentUnread}
              aria-label={S.sidebar.agentUnread}
              className="inline-flex shrink-0 animate-pulse text-accent-700 motion-reduce:animate-none"
            >
              <Mail className="size-[11px]" aria-hidden="true" />
            </span>
          ) : null}
          {session.shared === true ? (
            <span data-shared role="img" title={S.share.mark} aria-label={S.share.mark} className="inline-flex shrink-0 text-accent-700">
              <Share2 className="size-[11px]" aria-hidden="true" />
            </span>
          ) : null}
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
          {providerMissing && !closed ? (
            <span data-provider-missing role="img" title={S.sidebar.providerRemoved} aria-label={S.sidebar.providerRemoved} className="shrink-0 text-status-warning-text">
              ⚠
            </span>
          ) : null}
          {trustWait ? (
            <span
              title={waitKind === 'startup-wait' ? S.sidebar.startupWaitTooltip : S.sidebar.trustWaitTooltip}
              className="shrink-0 text-status-warning-text"
            >
              ⚠
            </span>
          ) : null}
          {agents.length > 0 ? (
            <AgentsBadge
              tasks={agents}
              side="right"
              anchor={rowRef}
              // Tab в списке ведёт курсор строки (roving tabindex): бейдж встаёт в порядок Tab только у строки под курсором.
              tabIndex={stop ? 0 : -1}
              onOpenChange={setAgentsOpen}
              onOpen={(task) => openAgentInPanel({ projectPath, workId, sessionId: session.id }, task.id)}
              className={cn(
                'h-[18px] shrink-0 rounded-full bg-[color-mix(in_srgb,currentColor_10%,transparent)] px-1.5 text-[10px] leading-[18px] hover:bg-[color-mix(in_srgb,currentColor_20%,transparent)]',
                secondary,
              )}
            />
          ) : null}
          {/* У завершённого гостя «Completed» уже в метке — второй раз словом состояния не пишем. */}
          {guest === 'closed' && cliStatus === null ? null : (
            <span
              title={cliStatus ?? undefined}
              className={cn(
                'truncate text-[11px]',
                guest === null ? 'shrink-0' : 'min-w-0 @max-[195px]:hidden',
                cliStatus !== null && 'max-w-[48%]',
                blocked ? 'text-accent-800' : unseen ? 'text-accent-2-800' : secondary,
              )}
            >
              {cliStatus ?? word}
            </span>
          )}
          {session.worktree !== null ? (
            <span
              data-worktree
              {...(branchColor === null ? {} : { 'data-branch-color': branchColor + 1 })}
              title={S.sidebar.ownWorktree(session.worktree.branch, session.worktree.base)}
              className={cn('inline-flex shrink-0', branchColor === null ? secondary : BRANCH_COLOR_CLASS[branchColor])}
            >
              <GitBranch className="size-[11px]" aria-hidden="true" />
            </span>
          ) : null}
          {inRoom ? null : <span className={cn('w-[22px] shrink-0 text-right text-[10px] tabular-nums', guest !== null && '@max-[180px]:hidden', secondary)}>{time}</span>}
          {/* Полоса гостя — поверх заливки строки, в левом отступе: значок состояния она не задевает. */}
          {guest === null ? null : <span data-guest-stripe aria-hidden="true" className="pointer-events-none absolute inset-y-1.5 left-0.5 w-0.5 rounded-full bg-ai-action-accent" />}
          {/* Последним: вне потока (absolute), поэтому раскладку строки не двигает. */}
          {inRoom ? null : <TreeGuides guides={guides} depth={depth} />}
        </div>
      </HoverCardTrigger>
      </SessionRowMenu>
      <HoverCardContent side="right" align="start" className="w-72 space-y-1.5 p-3 text-xs">
        <SessionTooltip
          session={session}
          activity={activity}
          word={word}
          needTip={need === null ? null : needTooltip(need)}
          sleepTip={queued !== null ? S.sidebar.queuedTooltip : hostSleep === null ? null : S.sidebar.autoSleepTooltip}
        />
      </HoverCardContent>
    </HoverCard>
  );
});

function SessionTooltip({
  session,
  activity,
  word,
  needTip,
  sleepTip,
}: {
  session: WorkSession;
  activity: ActivityEntry | null;
  word: string;
  /** Чего ждёт сессия от человека (`needTooltip`); `null` — ничего. */
  needTip: string | null;
  /** Почему у сессии нет процесса и чем её поднять: её усыпил хост или её запуск ждёт слота машины; `null` — объяснять нечего. */
  sleepTip: string | null;
}): JSX.Element {
  const task = session.task.length > TASK_PREVIEW ? `${session.task.slice(0, TASK_PREVIEW)}…` : session.task;
  // Слово итога: у сессии с итогом — он сам (`result` — только 'done' | 'failed'), иначе
  // текущее состояние строки (при `need` — слово причины).
  const outcome = session.result === null ? word : sessionStateText(session.result, session.lifecycle);
  const metrics = activity?.metrics ?? null;
  return (
    <div data-session-tooltip className="space-y-1.5">
      <div className="font-medium">{sessionRowLabel(session.id, session.label)}</div>
      {task !== '' ? <p className="whitespace-pre-wrap break-words">{task}</p> : null}
      {session.summary !== null && session.summary !== '' ? (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{session.summary}</p>
      ) : null}
      <div>{outcome}</div>
      {needTip === null ? null : <div className="break-words">{needTip}</div>}
      {sleepTip === null ? null : <div className="break-words">{sleepTip}</div>}
      {metrics?.model !== null && metrics?.model !== undefined ? <div className="font-mono">{metrics.model}</div> : null}
      {metrics !== null ? <div className="text-muted-foreground">{formatMetricsLine(metrics)}</div> : null}
      {session.worktree !== null ? <div className="font-mono">⎇ {session.worktree.branch} ← {session.worktree.base}</div> : null}
    </div>
  );
}
