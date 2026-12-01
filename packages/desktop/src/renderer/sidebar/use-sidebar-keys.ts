/**
 * Клавиатура сайдбара (кусок 3.4, спека 6.5). Курсор — фокус DOM: карточка
 * `[data-work-key]` или строка сессии `[data-session-id]` внутри неё. Так курсор виден
 * обычной рамкой фокуса, Enter строки работает её собственным обработчиком, а Shift+F10
 * открывает меню того, что под фокусом.
 *
 * - Tab в сайдбар (или клик по пустому месту списка) ставит курсор на активную карточку; клик по пустому
 *   месту ещё и очищает массовый набор (план 2026-11-30, §2.1).
 * - ↑↓ идут по карточкам и строкам сессий в порядке на экране; Enter открывает.
 * - Shift+↑↓ расширяют массовый набор от курсора, Ctrl/Cmd+Space переключают текущую строку без открытия,
 *   Escape набор очищает; обычные Enter/Space и Shift+F10 сохраняют прежнее поведение.
 * - → на карточке разворачивает закрытые сессии и архивные комнаты (`WorkSidebar`), ← сворачивает; ← на строке — к карточке.
 * - Строка комнаты (кусок 5, `[data-room-row]`) — тоже элемент курсора: → разворачивает её, ← сворачивает, а на
 *   свёрнутой уходит к карточке; Enter и пробел открывают комнату (обработчик самой строки). Без этого сессии
 *   свёрнутых комнат и сами комнаты были бы недоступны стрелкам.
 * - Shift+F10 — контекстное меню элемента под курсором.
 * - Ссылка «N archived» внизу группы проекта (`ProjectGroup.tsx`) курсором не становится: как заголовки блоков карточки, это
 *   нативная кнопка — достижима по Tab, Enter и пробел нажимает её сами, а стрелки курсора её пропускают.
 *
 * Порядок берётся из DOM, а не из секций: курсор ходит ровно по тому, что нарисовано, — с
 * отложенным порядком, свёрнутыми группами и раскрытыми закрытыми сессиями. При
 * виртуализации (больше 50 карточек) это только нарисованная часть; `focus()` прокручивает
 * к элементу, и виртуализатор дорисовывает следующие.
 *
 * Раунд исправлений 1: roving tabindex (WAI-ARIA tree). Точка входа в порядке Tab одна —
 * элемент под курсором (`useCursorStop`), остальные карточки и строки −1: Tab с курсора
 * уходит из списка одним нажатием, а не по всем строкам сессий. С T7 (множественный выбор)
 * `aria-selected` у treeitem отражает массовый набор (`selection.ts`), а точку входа
 * обозначает roving tabindex — `tabIndex` 0 у элемента под курсором.
 */

import { useEffect, useRef, type FocusEvent, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { create } from 'zustand';
import { focusContext } from '../keys/focus-context.js';
import { workKey as workKeyOf } from '../lib/tree-order.js';
import { selectionClear, selectionExtend, selectionReset, selectionToggle, type SelectionItem } from './selection.js';
import { useSidebarSectionsStore } from './use-sidebar-sections.js';

export interface SidebarCursor {
  workKey: string;
  sessionId: string | null;
  /** Строка комнаты карточки (кусок 5): `sessionId` у неё `null`, курсор стоит на самой комнате; нет поля — не комната. */
  roomId?: string | null;
}

const sameCursor = (a: SidebarCursor, b: SidebarCursor): boolean =>
  a.workKey === b.workKey && a.sessionId === b.sessionId && (a.roomId ?? null) === (b.roomId ?? null);

/**
 * Следующая позиция курсора. У краёв курсор стоит на месте; курсора нет или его элемент
 * пропал — ↓ на первый, ↑ на последний; порядок пуст — `null`.
 */
export function moveCursor(
  order: SidebarCursor[],
  current: SidebarCursor | null,
  key: 'ArrowUp' | 'ArrowDown',
): SidebarCursor | null {
  if (order.length === 0) return null;
  const index = current === null ? -1 : order.findIndex((item) => sameCursor(item, current));
  if (index === -1) return (key === 'ArrowDown' ? order[0] : order[order.length - 1]) ?? null;
  const next = key === 'ArrowDown' ? Math.min(index + 1, order.length - 1) : Math.max(index - 1, 0);
  return order[next] ?? null;
}

/** Позиция курсора элемента — только сама карточка, сама строка сессии или комнаты, не их потомки. */
function cursorOf(element: Element): SidebarCursor | null {
  if (!(element instanceof HTMLElement)) return null;
  const roomId = element.dataset.roomRow;
  if (roomId !== undefined) {
    const workKey = element.closest<HTMLElement>('[data-work-key]')?.dataset.workKey;
    return workKey === undefined ? null : { workKey, sessionId: null, roomId };
  }
  const sessionId = element.dataset.sessionId;
  if (sessionId !== undefined) {
    const card = element.closest<HTMLElement>('[data-work-key]');
    const workKey = card?.dataset.workKey;
    return workKey === undefined ? null : { workKey, sessionId };
  }
  const workKey = element.dataset.workKey;
  return workKey === undefined ? null : { workKey, sessionId: null };
}

function cursorElements(list: HTMLElement): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>('[data-work-key], [data-work-key] [data-room-row], [data-work-key] [data-session-id]')];
}

function elementOf(list: HTMLElement, cursor: SidebarCursor): HTMLElement | null {
  return cursorElements(list).find((element) => {
    const found = cursorOf(element);
    return found !== null && sameCursor(found, cursor);
  }) ?? null;
}

interface CursorState {
  /** Элемент под курсором; `null` — курсора ещё нет, точка входа — активная карточка. */
  cursor: SidebarCursor | null;
  /** Курсор, чьё меню открыто по Shift+F10: закрытое меню возвращает фокус ему. */
  menuReturn: SidebarCursor | null;
}

/**
 * Курсор — в отдельном сторе, а не в состоянии сайдбара: карточки и строки — `memo`, и на
 * шаг курсора перерисовываются только два элемента, прежний и новый.
 */
export const useSidebarCursorStore = create<CursorState>(() => ({ cursor: null, menuReturn: null }));

const setCursor = (cursor: SidebarCursor | null): void => {
  const current = useSidebarCursorStore.getState().cursor;
  if (current === cursor || (current !== null && cursor !== null && sameCursor(current, cursor))) return;
  useSidebarCursorStore.setState({ cursor });
};

/**
 * Строка множественного выбора под курсором: сессия или комната. Карточка (`sessionId` и
 * `roomId` оба `null`) строкой выбора не бывает — `null`.
 */
function selectionItemOf(cursor: SidebarCursor): SelectionItem | null {
  if (cursor.sessionId !== null) return { workKey: cursor.workKey, kind: 'session', id: cursor.sessionId };
  if (cursor.roomId != null && cursor.roomId !== undefined) return { workKey: cursor.workKey, kind: 'room', id: cursor.roomId };
  return null;
}

/**
 * Точка входа ли этот элемент (tabIndex 0). Пока курсора нет — активная
 * карточка. Элемент под курсором ушёл из DOM (сессия закрыта, работа удалена, карточка
 * уехала за край виртуального списка) — курсор сбрасывается, иначе в список не войти Tab.
 */
export function useCursorStop(workKey: string, sessionId: string | null, active: boolean, roomId: string | null = null): boolean {
  const stop = useSidebarCursorStore((state) =>
    state.cursor === null ? sessionId === null && roomId === null && active : sameCursor(state.cursor, { workKey, sessionId, roomId }),
  );
  useEffect(
    () => () => {
      const cursor = useSidebarCursorStore.getState().cursor;
      if (cursor !== null && sameCursor(cursor, { workKey, sessionId, roomId })) setCursor(null);
    },
    [workKey, sessionId, roomId],
  );
  return stop;
}

/**
 * `onCloseAutoFocus` меню карточки и строки. Меню, открытое Shift+F10, возвращает фокус
 * элементу под курсором, найденному заново по его ключу: Radix держит ссылку на прежний
 * узел, и после перерисовки карточки (→/← по «+N closed») фокус уходил не туда (раунд
 * исправлений 1, находка 4). Меню, открытое мышью, фокус не трогает — пусть решает Radix.
 */
export function returnCursorFocus(event: Event): void {
  const back = useSidebarCursorStore.getState().menuReturn;
  if (back === null) return;
  useSidebarCursorStore.setState({ menuReturn: null });
  const list = document.querySelector<HTMLElement>('[data-sidebar-list]');
  const element = list === null ? null : elementOf(list, back);
  if (element === null) return;
  event.preventDefault();
  element.focus();
}

/**
 * `onCloseAutoFocus` подтверждений из меню карточки и строки (раунд исправлений 2): фокус —
 * элементу, чьё меню открыло диалог, найденному заново по ключу. Сам Radix Dialog
 * возвращает фокус только своему `Dialog.Trigger`, а подтверждение открывает пункт уже
 * закрытого меню — и фокус падал на `<body>`. Элемента нет (работа удалена или архивирована, сессия удалена) —
 * фокус на список: его `onFocus` ставит курсор на активную карточку.
 */
export function focusSidebarItem(event: Event, cursor: SidebarCursor): void {
  const list = document.querySelector<HTMLElement>('[data-sidebar-list]');
  if (list === null) return;
  event.preventDefault();
  const element = elementOf(list, cursor) ?? elementOf(list, { workKey: cursor.workKey, sessionId: null });
  if (element !== null) element.focus();
  else list.focus();
}

/** Показана ли работа в каком-нибудь развёрнутом разделе сайдбара. */
function shownInSidebar(key: string): boolean {
  return useSidebarSectionsStore
    .getState()
    .sections.some((section) => !section.collapsed && section.works.some((entry) => workKeyOf(entry.projectPath, entry.map.work.id) === key));
}

export interface SidebarKeysInput {
  /** Прокручиваемый список сайдбара. */
  listRef: RefObject<HTMLElement>;
  activeWorkKey: string | null;
  onActivateWork(workKey: string): void;
  /** → и ← на карточке: закрытые сессии и архивные комнаты развернуть или свернуть. */
  onShowClosed(workKey: string, shown: boolean): void;
  /** → и ← на строке комнаты (кусок 5): развернуть или свернуть её — то же, что шеврон. */
  onExpandRoom(workKey: string, roomId: string, expanded: boolean): void;
}

export interface SidebarKeyHandlers {
  onFocus(event: FocusEvent<HTMLElement>): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
  onPointerDown(event: PointerEvent<HTMLElement>): void;
  onPointerUp(): void;
}

export function useSidebarKeys({ listRef, activeWorkKey, onActivateWork, onShowClosed, onExpandRoom }: SidebarKeysInput): SidebarKeyHandlers {
  // Фокус от указателя остаётся там, куда кликнули: курсор на активную карточку ставит
  // только вход с клавиатуры (или клик по пустому месту списка).
  const pointer = useRef(false);
  /** Идёт свой перевод фокуса: вложенный `onFocus` от него — не новый вход. */
  const redirecting = useRef(false);

  // Элемент с фокусом ушёл из DOM (раунд исправлений 2): подтверждение Archive/Delete
  // вернуло фокус карточке, а следующий снимок хоста её убрал — фокус падал на `<body>`, и
  // Tab начинался с начала окна. Тот же элемент перерисован заново (карточка переехала в
  // Pinned) — фокус ему; пропала строка — её карточке; пропала работа — списку, то есть
  // активной карточке. Работа ещё показана, но её узла нет — это край виртуального списка:
  // фокус не трогаем, иначе прокрутка колесом дёргала бы список к активной карточке.
  useEffect(() => {
    const list = listRef.current;
    if (list === null) return undefined;
    let last: { element: HTMLElement; cursor: SidebarCursor } | null = null;
    const onFocusIn = (event: globalThis.FocusEvent): void => {
      const target = event.target;
      const cursor = target instanceof Element ? cursorOf(target) : null;
      last = cursor === null ? null : { element: target as HTMLElement, cursor };
    };
    const onFocusOut = (event: globalThis.FocusEvent): void => {
      // Без `relatedTarget` фокус уходит в никуда — так же выглядит и удаление узла.
      if (event.relatedTarget !== null) last = null;
    };
    const observer = new MutationObserver(() => {
      if (last === null || last.element.isConnected) return;
      const { cursor } = last;
      last = null;
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      const element = elementOf(list, cursor) ?? elementOf(list, { workKey: cursor.workKey, sessionId: null });
      if (element !== null) element.focus();
      else if (!shownInSidebar(cursor.workKey)) list.focus();
    });
    list.addEventListener('focusin', onFocusIn);
    list.addEventListener('focusout', onFocusOut);
    observer.observe(list, { childList: true, subtree: true });
    return () => {
      list.removeEventListener('focusin', onFocusIn);
      list.removeEventListener('focusout', onFocusOut);
      observer.disconnect();
    };
  }, [listRef]);

  return {
    onPointerDown: (event) => {
      pointer.current = true;
      // Клик по пустому месту списка очищает массовый набор (план 2026-11-30, §2.1).
      if (event.target === listRef.current) selectionClear();
    },
    onPointerUp: () => {
      pointer.current = false;
    },
    onFocus: (event) => {
      const list = listRef.current;
      if (list === null) return;
      const target = event.target;
      // Фокус в порталах меню и диалогов всплывает сюда по дереву React, но это не список.
      // Прежде курсор уводил фокус из меню на карточку, ловушка фокуса меню возвращала
      // его — и так до переполнения стека (раунд исправлений 1, находка 2).
      if (!list.contains(target) || redirecting.current) return;
      const own = cursorOf(target);
      const related = event.relatedTarget;
      // Клик по пустому месту списка — всегда курсор на активную карточку, откуда бы ни
      // пришёл фокус (находка 3). Вход с клавиатуры (Tab, Shift+Tab) — только снаружи: не
      // из списка, не из меню или диалога (они возвращают фокус своему триггеру) и не без
      // источника (окно снова стало активным, программный `focus()`).
      const entered =
        target === list ||
        (!pointer.current &&
          related instanceof Element &&
          !list.contains(related) &&
          related.closest('[role="menu"], [role="dialog"]') === null &&
          !(target instanceof Element && focusContext(target) === 'input'));
      if (!entered) {
        if (own !== null) setCursor(own);
        return;
      }
      const cards = [...list.querySelectorAll<HTMLElement>('[data-work-key]')];
      const card = cards.find((item) => item.dataset.workKey === activeWorkKey) ?? cards[0];
      if (card === undefined) return;
      setCursor(cursorOf(card));
      if (card === target) return;
      redirecting.current = true;
      try {
        card.focus();
      } finally {
        redirecting.current = false;
      }
    },
    onKeyDown: (event) => {
      const list = listRef.current;
      if (list === null || event.defaultPrevented) return;
      pointer.current = false;
      const current = cursorOf(event.target as Element);
      if (current === null) return;
      const roomId = current.roomId ?? null;
      const element = event.target as HTMLElement;

      if (event.key === 'F10' && event.shiftKey) {
        // Строка комнаты без своего меню (хост не знает `rooms.rename` и `rooms.delete`, `RoomRowMenu`): `menuReturn`
        // остался бы висеть, и закрытие чужого меню вернуло бы фокус ей.
        if (roomId !== null && !element.hasAttribute('data-room-menu')) return;
        event.preventDefault();
        useSidebarCursorStore.setState({ menuReturn: current });
        const rect = element.getBoundingClientRect();
        element.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 8, clientY: rect.bottom }),
        );
        return;
      }

      // Множественный выбор (план 2026-11-30, §2.1): модифицированные стрелки и пробел — до общего
      // возврата с модификаторами ниже; меню и диалоги в порталах сюда не доходят.
      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        selectionClear();
        return;
      }
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const next = moveCursor(cursorElements(list).flatMap((item) => cursorOf(item) ?? []), current, event.key);
        if (next !== null) {
          setCursor(next);
          elementOf(list, next)?.focus();
          selectionExtend(selectionItemOf(current), selectionItemOf(next));
        }
        return;
      }
      if (event.key === ' ' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        // Ctrl/Cmd+Space — переключить строку под курсором без открытия.
        event.preventDefault();
        const item = selectionItemOf(current);
        if (item !== null) selectionToggle(item);
        return;
      }
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = moveCursor(cursorElements(list).flatMap((item) => cursorOf(item) ?? []), current, event.key);
        if (next !== null) {
          setCursor(next);
          elementOf(list, next)?.focus();
        }
      } else if (roomId !== null) {
        // Строка комнаты: Enter и пробел — её собственный обработчик (он же гасит событие раньше этого).
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          onExpandRoom(current.workKey, roomId, true);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          if (element.getAttribute('aria-expanded') === 'true') {
            onExpandRoom(current.workKey, roomId, false);
          } else {
            const card = { workKey: current.workKey, sessionId: null };
            setCursor(card);
            elementOf(list, card)?.focus();
          }
        }
      } else if (current.sessionId === null && event.key === 'Enter') {
        event.preventDefault();
        selectionReset();
        onActivateWork(current.workKey);
      } else if (current.sessionId === null && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
        event.preventDefault();
        onShowClosed(current.workKey, event.key === 'ArrowRight');
      } else if (current.sessionId !== null && event.key === 'ArrowLeft') {
        event.preventDefault();
        const card = { workKey: current.workKey, sessionId: null };
        setCursor(card);
        elementOf(list, card)?.focus();
      }
    },
  };
}
