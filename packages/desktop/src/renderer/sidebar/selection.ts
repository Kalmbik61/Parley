/**
 * Множественный выбор сайдбара (план 2026-11-30 «Discussion и массовые действия», §2.1, T7):
 * чистая модель набора, диапазонов и видимого порядка. Массовые действия (Sleep/Close/Archive)
 * — в `BatchActions.tsx` (меню выделения); здесь только само выделение и его отметка.
 *
 * Модель: набор живёт в памяти окна, ограничен одной работой и состоит только из строк-сессий
 * и строк-комнат (карточка работы строкой выбора не является). Ключ строки — стабильный
 * `workKey + kind + id`. Обычный клик открывает строку, очищает набор и запоминает anchor;
 * Ctrl/Cmd+клик переключает строку без открытия; Shift+клик заменяет набор диапазоном
 * anchor…строка в видимом порядке, тоже без открытия. Диапазон берётся по видимому порядку
 * данных (`selectionOrder`), а не по DOM: виртуализатор временно размонтирует карточки за
 * краем списка, а набор в этом случае терять нельзя. Строка, пропавшая из карты или скрытая
 * сворачиванием (проект, комната, «Closed sessions», «Archived rooms»), из набора удаляется
 * pruning'ом при синхронизации порядка.
 */

import { create } from 'zustand';
import type { Room, WorkSession } from '@parley/core';
import { workKey } from '../lib/tree-order.js';
import { workRows, type CardRow, type SidebarSection } from './sort.js';

/** Вид строки выбора: только сессии и комнаты — карточка работы в набор не входит. */
export type SelectionKind = 'session' | 'room';

/** Строка набора: работа, вид и id. */
export interface SelectionItem {
  workKey: string;
  kind: SelectionKind;
  id: string;
}

const SEP = '\u001F'; // unit separator: не встречается ни в путях, ни в id сессий и комнат

/** Стабильный ключ строки набора: `workKey + kind + id` (разделитель не встречается ни в путях, ни в id). */
export function selectionId(item: SelectionItem): string {
  return `${item.workKey}${SEP}${item.kind}${SEP}${item.id}`;
}

/** Разбор ключа набора — для подсчёта состава меню выделения. */
export function selectionKindOf(id: string): SelectionKind | null {
  const parts = id.split(SEP);
  return parts.length === 3 && (parts[1] === 'session' || parts[1] === 'room') ? parts[1] : null;
}

/** Набор строк одной работы. */
export interface MultiSelection {
  /** Работа набора; `null` — набор пуст. Переход к строке другой работы набор сбрасывает. */
  workKey: string | null;
  /** Якорь диапазона (ключ строки); `null` — Shift начинает диапазон с текущей строки. */
  anchor: string | null;
  /** Ключи выбранных строк в порядке видимого списка. */
  ids: readonly string[];
}

export function emptySelection(): MultiSelection {
  return { workKey: null, anchor: null, ids: [] };
}

/** Диапазон видимого порядка между двумя ключами включительно; ключа нет в порядке — только сама строка. */
function rangeIds(order: readonly SelectionItem[], fromId: string, to: SelectionItem): string[] {
  const ids = order.map(selectionId);
  const from = ids.indexOf(fromId);
  const toIndex = ids.indexOf(selectionId(to));
  if (toIndex === -1 || from === -1) return [selectionId(to)];
  const [start, end] = from <= toIndex ? [from, toIndex] : [toIndex, from];
  return ids.slice(start, end + 1);
}

/** Обычный клик: набор пуст, anchor — кликнутая строка (для следующего Shift). */
export function selectSingle(item: SelectionItem): MultiSelection {
  return { workKey: item.workKey, anchor: selectionId(item), ids: [] };
}

/** Клик по карточке работы: набор и anchor пусты (карточка строкой диапазона не бывает). */
export function selectReset(): MultiSelection {
  return emptySelection();
}

/** Ctrl/Cmd+клик и Ctrl/Cmd+Space: переключить строку без открытия. Строка другой работы начинает новый набор. */
export function selectToggle(state: MultiSelection, item: SelectionItem): MultiSelection {
  const id = selectionId(item);
  if (state.workKey !== item.workKey) return { workKey: item.workKey, anchor: id, ids: [id] };
  return {
    workKey: item.workKey,
    anchor: id,
    ids: state.ids.includes(id) ? state.ids.filter((existing) => existing !== id) : [...state.ids, id],
  };
}

/**
 * Shift+клик: диапазон anchor…строка, заменяет набор, не открывает. Якоря нет (или он скрыт) —
 * диапазон начинается с кликнутой строки. Строка другой работы — новый набор из одной строки.
 */
export function selectRange(state: MultiSelection, item: SelectionItem, order: readonly SelectionItem[]): MultiSelection {
  const id = selectionId(item);
  if (state.workKey !== item.workKey) return { workKey: item.workKey, anchor: id, ids: [id] };
  const anchorId = state.anchor !== null ? state.anchor : id;
  return { workKey: item.workKey, anchor: anchorId, ids: rangeIds(order, anchorId, item) };
}

/**
 * Shift+↑/↓: расширение от keyboard cursor. Якорь прежний, если он той же работы; иначе им
 * становится прежняя позиция курсора (`from`), если она строка этой же работы, — иначе сама
 * цель. Переход курсора на карточку (`to === null`) набор не меняет.
 */
export function selectExtend(
  state: MultiSelection,
  from: SelectionItem | null,
  to: SelectionItem | null,
  order: readonly SelectionItem[],
): MultiSelection {
  if (to === null) return state;
  if (state.workKey !== null && state.workKey !== to.workKey && state.ids.length > 0) {
    // Набор другой работы: как и Shift+клик, расширение начинает набор заново.
    return selectRange(emptySelection(), to, order);
  }
  const anchorId =
    state.anchor !== null && state.workKey === to.workKey
      ? state.anchor
      : from !== null && from.workKey === to.workKey
        ? selectionId(from)
        : selectionId(to);
  return { workKey: to.workKey, anchor: anchorId, ids: rangeIds(order, anchorId, to) };
}

/** Pruning: строки, которых нет в видимом порядке (удалены из карты или скрыты сворачиванием), из набора уходят. */
export function selectPrune(state: MultiSelection, order: readonly SelectionItem[]): MultiSelection {
  if (state.ids.length === 0 && state.anchor === null) return state;
  const visible = new Set(order.map(selectionId));
  const ids = state.ids.filter((id) => visible.has(id));
  const anchor = state.anchor !== null && visible.has(state.anchor) ? state.anchor : null;
  if (ids.length === state.ids.length && anchor === state.anchor) return state;
  return { workKey: ids.length === 0 ? null : state.workKey, anchor, ids };
}

/** Состав набора для меню выделения: сколько сессий и сколько комнат. */
export function selectionCounts(ids: readonly string[]): { sessions: number; rooms: number } {
  let sessions = 0;
  let rooms = 0;
  for (const id of ids) {
    if (selectionKindOf(id) === 'room') rooms += 1;
    else sessions += 1;
  }
  return { sessions, rooms };
}

/**
 * Визуальная отметка строки в массовом наборе: inset-рамка поверх любой заливки, чтобы
 * подкраска needs-you/unseen выбор не стирала (образец рамки — `DROP_TARGET_FILL` в
 * `use-drop-target.ts`, цвет — существующий токен `--color-text`). Строка-цель броска
 * (`data-drop-over`) отметку перекрывает — её рамка приоритетнее, как её заливка.
 */
export const MULTI_SELECTED_RING = 'shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-text)_35%,transparent)]';

// ---------------------------------------------------------------------------
// Стор окна и действия поверх модели.
// ---------------------------------------------------------------------------

interface MultiSelectionState extends MultiSelection {
  /**
   * Последний известный видимый порядок строк (сессии и комнаты, как в DOM). Синхронизирует
   * `WorkSidebar` каждый рендер; диапазоны и pruning считаются по нему, поэтому временный
   * unmount виртуализатора набор не роняет.
   */
  order: SelectionItem[];
}

export const useMultiSelectionStore = create<MultiSelectionState>(() => ({ ...emptySelection(), order: [] }));

/** Порядок как предикат членства: pruning и диапазоны уходят в чистую модель. */
const setSelection = (next: MultiSelection): void => {
  useMultiSelectionStore.setState(next);
};

/** Обычный клик по строке: открытие — ответственность строки, здесь anchor и сброс набора. */
export function selectionSingleClick(item: SelectionItem): void {
  setSelection(selectSingle(item));
}

/** Клик по карточке работы: набор и anchor очищены. */
export function selectionReset(): void {
  setSelection(selectReset());
}

/** Ctrl/Cmd+клик, Ctrl/Cmd+Space. */
export function selectionToggle(item: SelectionItem): void {
  setSelection(selectToggle(useMultiSelectionStore.getState(), item));
}

/** Shift+клик. */
export function selectionRange(item: SelectionItem): void {
  const state = useMultiSelectionStore.getState();
  setSelection(selectRange(state, item, state.order));
}

/** Shift+↑/↓ по курсору сайдбара. */
export function selectionExtend(from: SelectionItem | null, to: SelectionItem | null): void {
  const state = useMultiSelectionStore.getState();
  setSelection(selectExtend(state, from, to, state.order));
}

/** Escape и клик по пустому месту списка. */
export function selectionClear(): void {
  setSelection(emptySelection());
}

/** Синхронизация видимого порядка из `WorkSidebar`: порядок обновлён, набор подвергнут pruning'у. */
export function selectionSyncOrder(order: SelectionItem[]): void {
  const state = useMultiSelectionStore.getState();
  useMultiSelectionStore.setState({ ...selectPrune(state, order), order });
}

// ---------------------------------------------------------------------------
// Видимый порядок строк по данным (не по DOM).
// ---------------------------------------------------------------------------

/**
 * Видимый порядок строк выбора по секциям сайдбара — тот же порядок, что рисуют карточки
 * (`workRows` и участники развёрнутых комнат сразу под своей строкой), поэтому
 * диапазон по нему совпадает с экранным. Порядок данных, а не DOM: виртуализация строки не
 * убирает, и pruning по ней набор переживает прокрутку. Выбор комнаты участников не включает:
 * участник — самостоятельная строка и попадает в порядок только развёрнутой комнатой.
 */
export function selectionOrder(
  sections: readonly SidebarSection[],
  isClosedShown: (workKey: string) => boolean,
  isArchivedShown: (workKey: string) => boolean,
  /** Тот же признак развёрнутости, что у `RoomRow`: ручной шеврон поверх правила вкладок. */
  isRoomExpanded: (workKey: string, room: Room, members: readonly WorkSession[]) => boolean,
  agents: { collapsed: Record<string, boolean>; closedShown: Record<string, boolean> } = { collapsed: {}, closedShown: {} },
): SelectionItem[] {
  const order: SelectionItem[] = [];
  for (const section of sections) {
    if (section.collapsed) continue;
    for (const entry of section.works) {
      const key = workKey(entry.projectPath, entry.map.work.id);
      const closedShown = isClosedShown(key);
      const pushRoom = (room: CardRoomRowLike): void => {
        order.push({ workKey: key, kind: 'room', id: room.room.id });
        if (isRoomExpanded(key, room.room, room.sessions)) {
          for (const member of room.members) order.push({ workKey: key, kind: 'session', id: member.id });
        }
      };
      const pushRow = (row: CardRow): void => {
        if (row.kind === 'session') order.push({ workKey: key, kind: 'session', id: row.session.id });
        else if (row.kind === 'room') pushRoom(row);
      };
      const rows = workRows(entry.map);
      rows.main.forEach(pushRow);
      if (agents.collapsed[key] !== true) {
        rows.agents.forEach(pushRow);
        if (agents.closedShown[key] === true) rows.closedAgents.forEach(pushRow);
      }
      if (closedShown) rows.closed.forEach(pushRow);
      if (isArchivedShown(key)) rows.archived.forEach(pushRoom);
    }
  }
  return order;
}

/** Комната как в `cardRows`/`archivedRows` — только поля порядка. */
interface CardRoomRowLike {
  room: Room;
  members: readonly WorkSession[];
  sessions: readonly WorkSession[];
}
