/**
 * Лента вида «Chat» (план 2026-10-01, Task 3, п. 2): виртуальный список элементов разной высоты
 * (`@tanstack/react-virtual`, высота мерится `measureElement` и следит за раскрытием и ростом текста),
 * в DOM — только видимые и запас: лента в 2 000 элементов прокручивается без рывков (Review Focus 3).
 *
 * Прокрутка — как в ленте комнаты 0.2.0 (`components/rooms/RoomPanel.tsx`): стоит ли лента «у низа»
 * (не дальше `AT_BOTTOM_PX` от дна), запоминается по событию `scroll`, а не мерится при отрисовке. У
 * низа — новое и выросшее прижимается к низу; человек читает выше — его не дёргают, а снизу появляется
 * «Jump to latest».
 *
 * Программная прокрутка к низу сама порождает `scroll`, а виртуализатор между ней и событием успевает
 * поправить высоты по замеру — такое событие «не у низа» сорвало бы прилипание без действий человека,
 * поэтому ближайший `scroll` после неё не учитывается.
 *
 * Просьба показать карточку агента (`reveal`: бейдж агентов в сайдбаре и комнате, «N agents running» в тулбаре) —
 * прокрутка к карточке с этим `agentId` (или к элементу с `itemId`) и снятое прилипание к низу; исполненную просьбу лента гасит через `onRevealed`.
 *
 * Поиск ⌘F (`find`, `ChatFindBar`): полоса ищет по модели ленты и говорит, к какому элементу прыгнуть. Лента раскрывает
 * свёрнутую группу с ним (как для `reveal`), раскрывает вызов или карточку агента, если совпадение в их входе, выводе или
 * итоге, прокручивает к строке (по центру), снимает прилипание к низу и подсвечивает вхождения в DOM (`highlight.ts`).
 * Цель с тем же `nonce` исполняется один раз; свой слот `find`, а не `reveal`: тот в сторе один на окно.
 *
 * Раскрытые вызовы и карточки агентов, а также транскрипты субагентов лента помнит по `id`: строку вне
 * экрана виртуальный список размонтирует, и своё состояние элемента пропало бы. В конце — серые
 * сообщения из очереди (`queued`, решение 8), за ними — очередь окна
 * (`outbox`, спека 2026-10-16), последними — письма, которые сессия ещё не забрала (`letters`).
 * Несколько агентов подряд — стопкой: между ними отступ меньше.
 *
 * Строка элемента — `memo`: дельта ленты сохраняет ссылки нетронутых элементов (`applyDelta`), а
 * обработчики раскрытия стабильны, поэтому дельта, меняющая один текст, перерисовывает одну строку.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, Loader2 } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { FeedError, FeedItem } from '@parley/core';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { cn } from '../lib/cn.js';
import { formatDuration } from '../lib/metrics-line.js';
import { useNow } from '../lib/use-now.js';
import type { FindView } from './ChatFindBar.js';
import { imagesExtraPx, isNativeKimiPrompt, mailExtraPx, type SwitchDivider } from './feed-model.js';
import { applyFindHighlights, clearFindHighlights } from './highlight.js';
import { historyRows, HistoryRowView, type ArchivedPrompt, type HistoryRow } from './HistoryRows.js';
import type { ConversationHistory } from './use-conversation-history.js';
import { AgentItem, type Transcript, type TranscriptUpdate } from './items/AgentItem.js';
import { CardItem } from './items/CardItem.js';
import { ErrorItem } from './items/ErrorItem.js';
import { LetterItem } from './items/LetterItem.js';
import { MailItem } from './items/MailItem.js';
import { NoticeItem } from './items/NoticeItem.js';
import { PromptItem, type PromptGuest } from './items/PromptItem.js';
import { TextItem } from './items/TextItem.js';
import { ProcessGroup } from './items/ProcessGroup.js';
import { ToolItem } from './items/ToolItem.js';
import { TurnControl } from './items/TurnControl.js';
import { TurnItem } from './items/TurnItem.js';
import { foldFeed, type FoldMode, type FoldRow, type TurnStatus } from './turn-fold.js';

/** Лента «у низа», если до дна не больше стольких px — как у комнаты. */
const AT_BOTTOM_PX = 48;
/** Высота элемента до замера; вызов с картинками выше на ряды миниатюр (`imagesExtraPx`). */
const ESTIMATE_PX = 56;
/** Размер прокрутчика до первого замера (jsdom и первый кадр). */
const INITIAL_RECT = { width: 800, height: 600 };

/** Сообщение, переданное в CLI, — серым до настоящего промпта. */
export interface QueuedPrompt {
  id: string;
  text: string;
  state?: 'queued' | 'submitted' | 'awaiting-kimi' | 'local';
  /** For completed local-only prompts, keep the send at its turn rather than at the tail. */
  placement?: { afterId: string | null; since: number; attemptedAt: number };
  guest?: PromptGuest;
  /** Подпись состояния вместо обычной (исход доставки гостевого журнала). */
  status?: string;
}

/** Сообщение в очереди окна (`chat-outbox.ts`): ждёт отправки или не ушло; `flying` — отправка уже идёт. */
export interface OutboxPrompt {
  id: string;
  text: string;
  failed: boolean;
  flying: boolean;
  /** Хост отклонил попытку (агент занят или показывает диалог), окно повторяет: строку можно убрать. */
  retrying: boolean;
  guest?: PromptGuest;
  /** Не ушло и повторять нельзя: причина вместо Retry. */
  reason?: string;
}

/** Письмо, которое сессия ещё не забрала (`metrics.pendingLetters`): подписи уже готовы, кнопок нет. */
export interface PendingLetterRow {
  id: string;
  from: string;
  room: string | null;
  text: string;
  reason: string | null;
}

const NO_DIVIDERS: readonly SwitchDivider[] = [];
const NO_OUTBOX: readonly OutboxPrompt[] = [];
const NO_LETTERS: readonly PendingLetterRow[] = [];

/** Ключ раскрытия группы в `expanded`: ключ группы — `id` её первого элемента, а у вызова тот же `id` занят его собственным раскрытием. */
const identity = (id: string): string => id;
const groupOpenKey = (key: string): string => `group:${key}`;

type ConversationDivider = { text: string; current?: true };

type Row =
  | HistoryRow
  | { key: string; item: FeedItem }
  | { key: string; divider: ConversationDivider }
  | { key: string; queued: QueuedPrompt }
  | { key: string; outbox: OutboxPrompt }
  | { key: string; letter: PendingLetterRow }
  | { key: string; control: { status: TurnStatus; durationMs: number | null; groupKeys: string[] } }
  | { key: string; group: Extract<FoldRow, { kind: 'group' }> };

export interface FeedListProps {
  items: readonly FeedItem[];
  queued: readonly QueuedPrompt[];
  /** Очередь окна — после «Queued»: ждёт отправки (`waiting`) или не ушло (`failed`, с Retry и ×). */
  outbox?: readonly OutboxPrompt[];
  /** Связь id промпта в ленте с локальной строкой, чтобы сменить её оформление без перемонтирования. */
  localPromptIds?: ReadonlyMap<string, string>;
  onRetryOutbox?: (id: string) => void;
  onSendNowOutbox?: (id: string) => void;
  onRemoveOutbox?: (id: string) => void;
  /** Письма, которые сессия ещё не забрала, — после очереди окна, только чтобы видеть. */
  letters?: readonly PendingLetterRow[];
  /** Подпись пустой ленты: загрузка, пусто, ошибка; `null` — не нужна. */
  note: string | null;
  /** Есть — рядом с подписью кнопка «Retry» (лента не загрузилась). */
  onRetry?: () => void;
  /** Есть — под лентой строка «Working…» (агент работает, а текста ещё нет); `since` — начало хода, ISO, или `null`. */
  working?: { since: string | null };
  /**
   * Просьба показать карточку агента (`ui-store.ts`, кусок 4b): лента прокручивает к ней и зовёт `onRevealed` с её
   * `nonce`. Карточки ещё нет — просьба ждёт, пока она появится в ленте (снимок только что открытой вкладки).
   */
  reveal?: ({ agentId: string } | { itemId: string }) & { nonce: number };
  onRevealed?: (nonce: number) => void;
  /** Разделители замен агента сессии (`switchDividers`): встают в ленту по времени `at`. */
  dividers?: readonly SwitchDivider[];
  /** Separates the history from live rows regardless of row timestamps. */
  liveBoundary?: ConversationDivider;
  history?: ConversationHistory;
  providerLabel?: (id: string) => string;
  /** Id промптов, которые отправил помощник (`viaAssistantIds`): над пузырём «via assistant». */
  viaIds?: ReadonlySet<string>;
  /** Гостевая сессия: автор, пометка и вложения промптов по `id`. */
  promptGuests?: ReadonlyMap<string, PromptGuest>;
  /** Гостевая сессия: раунды прежних разговоров. */
  archivedPrompt?: ArchivedPrompt;
  /** Свёртка законченных ходов (настройка «Finished turns»); по умолчанию — `replies`. */
  fold?: FoldMode;
  /** Поиск ⌘F: запрос для подсветки и цель прокрутки (`ChatFindBar`); нет — поиск закрыт. */
  find?: FindView;
  /** Лежит поверх ленты в её рамке (`relative`): полоса поиска. */
  children?: ReactNode;
}

/** Строка «Working…» с прошедшим временем (живая проверка 2026-10-02: терминал показывает спиннер, чат был пуст). */
function WorkingRow({ since, retry }: { since: string | null; retry: FeedError | null }): JSX.Element {
  const now = useNow(1000);
  const started = since === null ? Number.NaN : Date.parse(since);
  const elapsed = Number.isNaN(started) ? null : Math.max(0, now.getTime() - started);
  const details = retry?.retry;
  const seconds = details === undefined || retry === null ? 0
    : Math.max(0, Math.ceil((Date.parse(retry.at) + details.delayMs - now.getTime()) / 1000));
  return (
    <div data-testid="chat-working" className="px-4 pb-3 pt-1">
      <div className="mx-auto flex w-full max-w-[860px] items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        <span role="status">{details === undefined
          ? elapsed === null ? S.chat.working : `${S.chat.working} ${formatDuration(elapsed)}`
          : `${S.chat.retryDelay(seconds)} · ${S.chat.retryAttempt(details.attempt, details.maxAttempts)}`}</span>
      </div>
    </div>
  );
}

interface ItemViewProps {
  item: Exclude<FeedItem, { kind: 'prompt' }>;
  expanded: boolean;
  /** Транскрипт карточки агента; у прочих элементов — `null`. */
  transcript: Transcript | null;
  onToggle: (id: string) => void;
  onTranscript: (id: string, update: TranscriptUpdate) => void;
}

const ItemView = memo(function ItemView({ item, expanded, transcript, onToggle, onTranscript }: ItemViewProps): JSX.Element {
  switch (item.kind) {
    case 'text':
      return <TextItem item={item} />;
    case 'tool':
      return <ToolItem item={item} expanded={expanded} onToggle={() => onToggle(item.id)} />;
    case 'permission':
    case 'question':
    case 'plan':
      return <CardItem item={item} />;
    case 'agent':
      return (
        <AgentItem
          item={item}
          expanded={expanded}
          onToggle={() => onToggle(item.id)}
          transcript={transcript}
          onTranscript={(update) => onTranscript(item.id, update)}
        />
      );
    case 'mail':
      return <MailItem item={item} />;
    case 'notice':
      return <NoticeItem item={item} />;
    case 'error':
      return <ErrorItem item={item} />;
    case 'turn':
      return <TurnItem item={item} />;
  }
});

function revealPendingCard(scroller: HTMLElement | null, id: string): boolean {
  const card = Array.from(scroller?.closest('[data-chat-feed-root]')?.querySelectorAll<HTMLElement>('[data-pending-card]') ?? [])
    .find(element => element.dataset.feedId === id);
  card?.scrollIntoView?.({ block: 'nearest' });
  return card !== undefined;
}

export function FeedList({ items, queued, outbox = NO_OUTBOX, localPromptIds, onRetryOutbox, onSendNowOutbox, onRemoveOutbox, letters = NO_LETTERS, note, onRetry, working, reveal, onRevealed, viaIds, dividers = NO_DIVIDERS, liveBoundary, history, providerLabel = identity, fold = 'replies', find, promptGuests, archivedPrompt, children }: FeedListProps): JSX.Element {
  // Строки гостевого журнала — прошлые раунды: идущий повтор запроса они не заслоняют.
  const latest = items.findLast((item) => !item.id.startsWith('guest-journal:'));
  const activeRetry = latest?.kind === 'error' && latest.retry !== undefined && latest.retry.resolved !== true ? latest : null;
  // Прокрутчик — элементом в состоянии: виртуализатор должен увидеть его уже при монтировании.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string): void => {
    setExpanded((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const { index, placed, breakGroupsBefore } = useMemo(() => {
    const index = new Map(items.map((item, at) => [item.id, at]));
    const placed = queued.flatMap(entry => {
      const placement = entry.placement;
      if (placement === undefined) return [];
      const anchor = placement.afterId === null ? undefined : index.get(placement.afterId);
      const position = anchor !== undefined && Date.parse(items[anchor]!.at) === placement.since
        ? anchor + 1 : items.findIndex(item => Date.parse(item.at) >= placement.attemptedAt);
      return [{ entry, position: position < 0 ? items.length : position }];
    }).sort((a, b) => a.position - b.position);
    // Локальный промпт разрывает группу вызовов, но не открывает новый ход в ленте.
    const breakGroupsBefore = placed.length === 0 ? undefined : new Set(placed.flatMap(({ position }) => {
      const item = items[position];
      return item === undefined ? [] : [item.id];
    }));
    return { index, placed, breakGroupsBefore };
  }, [items, queued]);
  const { foldRows, forcedKey } = useMemo(() => {
    const open = new Set<string>();
    for (const id of expanded) if (id.startsWith('group:')) open.add(id.slice('group:'.length));
    const first = foldFeed(items, fold, open, breakGroupsBefore);
    // Фокус читаем из DOM в момент расчёта: размонтированная строка blur не шлёт, и запомненный id устарел бы.
    const active = document.activeElement;
    const focused = scroller !== null && active !== null && scroller.contains(active)
      ? active.closest('[data-feed-id]')?.getAttribute('data-feed-id') ?? null
      : null;
    const hiding = focused === null ? undefined : first.find((row) => row.kind === 'group' && !row.open && row.items.some((item) => item.id === focused));
    if (hiding === undefined) return { foldRows: first, forcedKey: null };
    return { foldRows: foldFeed(items, fold, new Set([...open, hiding.key]), breakGroupsBefore), forcedKey: hiding.key };
  }, [items, fold, expanded, scroller, breakGroupsBefore]);
  useLayoutEffect(() => {
    if (forcedKey !== null) setExpanded((was) => new Set(was).add(groupOpenKey(forcedKey)));
  }, [forcedKey]);

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    let control: Extract<Row, { control: unknown }> | null = null;
    let nextLocal = 0;
    const flushLocal = (position: number): void => {
      while (placed[nextLocal] !== undefined && placed[nextLocal]!.position <= position) {
        const { entry } = placed[nextLocal++]!;
        out.push({ key: `outbox:${entry.id}`, queued: entry });
      }
    };
    // Разделитель замены встаёт по времени `at` перед первой строкой с элементами, что появилась позже него;
    // строка-управление времени не имеет — разделитель ждёт следующую.
    const pending = [...dividers].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const flushDividers = (at: string): void => {
      while (pending.length > 0 && Date.parse(pending[0]!.at) < Date.parse(at)) {
        const divider = pending.shift()!;
        out.push({ key: divider.id, divider });
      }
    };
    for (const row of foldRows) {
      if (row.kind === 'item') {
        flushDividers(row.item.at);
        flushLocal(index.get(row.item.id)!);
        if (row.item.kind === 'prompt') control = null;
        const localId = localPromptIds?.get(row.item.id);
        out.push({ key: localId === undefined ? row.key : `outbox:${localId}`, item: row.item });
      } else if (row.kind === 'control') {
        control = { key: row.key, control: { status: row.status, durationMs: row.durationMs, groupKeys: [] } };
        out.push(control);
      } else {
        flushDividers(row.items[0]!.at);
        flushLocal(index.get(row.items[0]!.id)!);
        control?.control.groupKeys.push(row.key);
        out.push({ key: `group:${row.key}`, group: row });
      }
    }
    for (const divider of pending) out.push({ key: divider.id, divider });
    flushLocal(items.length);
    return out;
  }, [foldRows, index, items.length, dividers, localPromptIds, placed]);
  const [historyExpanded, setHistoryExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const archivedRows = useMemo(() => historyRows(history?.key ?? '', history?.sections ?? [], historyExpanded), [history?.key, history?.sections, historyExpanded]);
  const liveRows: Row[] = [
    ...rows,
    ...queued.filter(entry => entry.placement === undefined).map((entry) => ({ key: `outbox:${entry.id}`, queued: entry })),
    ...outbox.map((entry) => ({ key: `outbox:${entry.id}`, outbox: entry })),
    ...letters.map((entry) => ({ key: `letter:${entry.id}`, letter: entry })),
  ];
  const allRows: Row[] = [
    ...archivedRows,
    ...(liveBoundary === undefined ? [] : [{ key: 'current-conversation', divider: liveBoundary }]),
    ...liveRows,
  ];
  // «У низа» — по последнему `scroll`: после роста ленты по DOM уже не понять, где стоял человек.
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const keepScroll = useCallback((): void => {
    atBottomRef.current = false;
    setAtBottom(false);
  }, []);
  const toggleArchived = useCallback((key: string): void => {
    keepScroll();
    setHistoryExpanded((was) => {
      const next = new Set(was);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, [keepScroll]);
  const toggleGroups = useCallback((keys: readonly string[], open: boolean): void => {
    // Раскрытая группа добавляет строки ниже заголовка: у низа лента прилипла бы к новому дну и унесла заголовок с
    // фокусом за экран — человек, раскрывший группу, остаётся на месте (под кнопкой фокус, виртуализатор её не снимет).
    if (!open) {
      atBottomRef.current = false;
      setAtBottom(false);
    }
    setExpanded((was) => {
      const next = new Set(was);
      for (const key of keys) {
        if (open) next.delete(groupOpenKey(key));
        else next.add(groupOpenKey(key));
      }
      return next;
    });
  }, []);
  const [transcripts, setTranscripts] = useState<Readonly<Record<string, Transcript>>>({});
  const updateTranscript = useCallback((id: string, update: TranscriptUpdate): void => {
    setTranscripts((was) => {
      const next = update(was[id] ?? null);
      if (next === (was[id] ?? null)) return was;
      const copy = { ...was };
      if (next === null) delete copy[id];
      else copy[id] = next;
      return copy;
    });
  }, []);

  const virtualizer = useVirtualizer({
    count: allRows.length,
    getScrollElement: () => scroller,
    estimateSize: (index) => {
      const row = allRows[index];
      return ESTIMATE_PX + (row !== undefined && 'item' in row ? imagesExtraPx(row.item) + mailExtraPx(row.item) : 0);
    },
    getItemKey: (index) => {
      const row = allRows[index];
      return row === undefined ? index : `${'history' in row ? 'history' : 'live'}:${row.key}`;
    },
    initialRect: INITIAL_RECT,
    overscan: 6,
    paddingEnd: 12,
  });

  /** Ближайший `scroll` вызван нашей же прокруткой к низу — его не учитываем. */
  const ownScrollRef = useRef(false);
  const onScroll = useCallback((): void => {
    if (scroller === null) return;
    if (ownScrollRef.current) {
      ownScrollRef.current = false;
      return;
    }
    const next = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_PX;
    atBottomRef.current = next;
    setAtBottom(next);
  }, [scroller]);

  const pinToBottom = useCallback((): void => {
    if (scroller === null) return;
    const before = scroller.scrollTop;
    scroller.scrollTop = scroller.scrollHeight;
    // Флаг — только на сдвиг: без него события не будет, и флаг съел бы следующую прокрутку человека.
    // Событие браузера приходит позже записи, поэтому флаг ставится после неё.
    if (scroller.scrollTop !== before) ownScrollRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
  }, [scroller]);

  const total = virtualizer.getTotalSize();
  const last = items.at(-1);
  // Новый элемент, выросший текст, замер высоты — у низа лента остаётся у низа.
  useLayoutEffect(() => {
    if (atBottomRef.current) pinToBottom();
  }, [pinToBottom, total, allRows.length, last, working !== undefined]);

  // Просьба показать карточку агента (`agentId`) или любой элемент по `id` (`itemId`, например ждущая карточка
  // разрешения из уведомления). Идёт после прилипания к низу: если в одном коммите пришёл и новый элемент,
  // и просьба, последним остаётся переход к карточке. Прилипание снимается — иначе следующий элемент увёл бы
  // ленту обратно к низу; доехала лента до дна сама — `scroll` вернёт его. Просьба гаснет, когда карточка найдена.
  useLayoutEffect(() => {
    if (reveal === undefined) return;
    if ('itemId' in reveal && revealPendingCard(scroller, reveal.itemId)) {
      onRevealed?.(reveal.nonce);
      return;
    }
    const matches = (item: FeedItem): boolean =>
      'agentId' in reveal ? item.kind === 'agent' && item.agentId === reveal.agentId : item.id === reveal.itemId;
    const at = allRows.findIndex((row) => 'item' in row && matches(row.item));
    if (at === -1) {
      // Элемент может лежать в свёрнутой группе: раскрываем её, просьба сработает на следующей отрисовке.
      const hiding = foldRows.find((row) => row.kind === 'group' && !row.open && row.items.some(matches));
      if (hiding !== undefined) setExpanded((was) => new Set(was).add(groupOpenKey(hiding.key)));
      return;
    }
    atBottomRef.current = false;
    setAtBottom(false);
    virtualizer.scrollToIndex(at, { align: 'start' });
    onRevealed?.(reveal.nonce);
  }, [reveal, items, foldRows, onRevealed, scroller, archivedRows.length]);

  // Поиск: цель исполняется один раз на `nonce` (шаг человека), а закрытая полоса забывает исполненный.
  const handledFind = useRef(0);
  const findTarget = find?.target ?? null;
  useLayoutEffect(() => {
    if (findTarget === null) {
      if (find === undefined) handledFind.current = 0;
      return;
    }
    if (findTarget.nonce === handledFind.current) return;
    if (revealPendingCard(scroller, findTarget.itemId)) {
      handledFind.current = findTarget.nonce;
      return;
    }
    const at = allRows.findIndex((row) => 'item' in row && row.item.id === findTarget.itemId);
    if (at === -1) {
      // Совпадение в свёрнутой группе: раскрываем её, цель сработает на следующей отрисовке.
      const hiding = foldRows.find((row) => row.kind === 'group' && !row.open && row.items.some((item) => item.id === findTarget.itemId));
      if (hiding !== undefined) setExpanded((was) => new Set(was).add(groupOpenKey(hiding.key)));
      return;
    }
    handledFind.current = findTarget.nonce;
    const row = allRows[at]!;
    // Вывод и вход вызова, итог и вложенные вызовы агента в DOM только у раскрытого.
    if ('item' in row && ((row.item.kind === 'tool' && findTarget.part !== 'tool-name') || (row.item.kind === 'agent' && findTarget.part === 'agent'))) {
      const id = row.item.id;
      setExpanded((was) => (was.has(id) ? was : new Set(was).add(id)));
    }
    atBottomRef.current = false;
    setAtBottom(false);
    virtualizer.scrollToIndex(at, { align: 'center' });
  }, [find, findTarget, items, foldRows, scroller, archivedRows.length]);

  // Подсветка идёт за DOM: после каждой отрисовки, пока поиск открыт (строки приходят и уходят с прокруткой).
  const lit = useRef(false);
  useLayoutEffect(() => {
    if (find === undefined || find.query.trim() === '') {
      // Подсветка общая на окно: гасит только тот, кто её зажёг.
      if (lit.current) clearFindHighlights();
      lit.current = false;
      return;
    }
    if (scroller === null) return;
    lit.current = true;
    applyFindHighlights(scroller.closest<HTMLElement>('[data-chat-feed-root]') ?? scroller, find.query, findTarget === null ? null : { itemId: findTarget.itemId, nth: findTarget.itemNth });
  });
  useEffect(
    () => () => {
      if (lit.current) clearFindHighlights();
    },
    [],
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Прокрутчик берёт фокус программно: просмотр картинки возвращает его сюда, если строки с миниатюрой уже нет
          (виртуальный список её убрал). Кольца фокуса у него нет — это область, а не кнопка. */}
      <div
        ref={setScroller}
        onScroll={onScroll}
        data-testid="chat-feed"
        data-preview-return=""
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto outline-none"
      >
        <div className="relative w-full" style={{ height: total }}>
          {virtualizer.getVirtualItems().map((virtual) => {
            const row = allRows[virtual.index];
            if (row === undefined) return null;
            const previous = allRows[virtual.index - 1];
            const stacked =
              'item' in row && row.item.kind === 'agent' && previous !== undefined && 'item' in previous && previous.item.kind === 'agent';
            return (
              <div
                key={virtual.key}
                data-index={virtual.index}
                data-feed-id={'item' in row ? row.item.id : undefined}
                data-history-segment={'history' in row ? row.segmentId : undefined}
                ref={virtualizer.measureElement}
                className={cn('absolute left-0 top-0 w-full px-4', stacked ? 'pt-1' : 'pt-3')}
                style={{ transform: `translateY(${virtual.start}px)` }}
              >
                <div className="mx-auto w-full max-w-[860px]">
                  {'history' in row ? (
                    history === undefined ? null : <HistoryRowView
                      row={row}
                      controls={history}
                      providerLabel={providerLabel}
                      expanded={historyExpanded.has(row.key)}
                      toggle={() => toggleArchived(row.key)}
                      keepScroll={keepScroll}
                      archivedPrompt={archivedPrompt}
                    />
                  ) : 'item' in row ? (
                    row.item.kind === 'prompt' ? (
                      <PromptItem text={row.item.text} nativeKimi={isNativeKimiPrompt(row.item.id)} images={row.item.images} via={viaIds?.has(row.item.id) === true} {...(promptGuests?.has(row.item.id) === true ? { guest: promptGuests.get(row.item.id)! } : {})} />
                    ) : (
                      <ItemView
                        item={row.item}
                        expanded={expanded.has(row.item.id)}
                        transcript={transcripts[row.item.id] ?? null}
                        onToggle={toggle}
                        onTranscript={updateTranscript}
                      />
                    )
                  ) : 'divider' in row ? (
                    <div data-testid={row.divider.current ? 'chat-current-divider' : 'chat-switch-divider'} className="flex items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="h-px flex-1 bg-border" />
                      <span className="min-w-0 text-center [overflow-wrap:anywhere]">{row.divider.text}</span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  ) : 'control' in row ? (
                    <TurnControl
                      status={row.control.status}
                      durationMs={row.control.durationMs}
                      hasGroups={row.control.groupKeys.length > 0}
                      open={row.control.groupKeys.length > 0 && row.control.groupKeys.every((key) => expanded.has(groupOpenKey(key)))}
                      onToggle={() => {
                        const keys = row.control.groupKeys;
                        toggleGroups(keys, keys.every((key) => expanded.has(groupOpenKey(key))));
                      }}
                    />
                  ) : 'group' in row ? (
                    <ProcessGroup
                      title={row.group.title}
                      open={row.group.open}
                      items={row.group.items}
                      onToggle={() => toggleGroups([row.group.key], row.group.open)}
                    />
                  ) : 'queued' in row ? (
                    <PromptItem text={row.queued.text} {...(row.queued.state === 'local' ? {} : { state: row.queued.state ?? 'queued' })} {...(row.queued.guest === undefined ? {} : { guest: row.queued.guest })} {...(row.queued.status === undefined ? {} : { status: row.queued.status })} />
                  ) : 'letter' in row ? (
                    <LetterItem from={row.letter.from} room={row.letter.room} text={row.letter.text} reason={row.letter.reason} />
                  ) : (
                    <PromptItem
                      text={row.outbox.text}
                      state={row.outbox.failed ? 'failed' : 'waiting'}
                      {...(row.outbox.guest === undefined ? {} : { guest: row.outbox.guest })}
                      {...(row.outbox.reason === undefined ? {} : { reason: row.outbox.reason })}
                      {...(row.outbox.retrying && !row.outbox.failed ? { retrying: true } : {})}
                      {...(row.outbox.failed && onRetryOutbox !== undefined ? { onRetry: () => onRetryOutbox?.(row.outbox.id) } : {})}
                      {...(row.outbox.failed || row.outbox.retrying || !row.outbox.flying ? { onRemove: () => onRemoveOutbox?.(row.outbox.id) } : {})}
                      {...(!row.outbox.failed && !row.outbox.retrying && !row.outbox.flying && onSendNowOutbox !== undefined ? { onSendNow: () => onSendNowOutbox?.(row.outbox.id) } : {})}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {note === null || liveRows.length > 0 ? null : (
          <div className="flex items-center gap-2 px-4 py-3">
            <p className="m-0 text-sm text-muted-foreground">{note}</p>
            {onRetry === undefined ? null : (
              <Button type="button" size="xs" variant="outline" onClick={onRetry}>
                {S.common.retry}
              </Button>
            )}
          </div>
        )}
        {working === undefined ? null : <WorkingRow since={working.since} retry={activeRetry} />}
      </div>
      {atBottom ? null : (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          onClick={pinToBottom}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
        >
          <ArrowDown className="size-3.5" aria-hidden="true" />
          {S.chat.jumpToLatest}
        </Button>
      )}
      {children}
    </div>
  );
}
