/**
 * Фокус в виртуализированном списке карточек: карточка с фокусом остаётся в разметке, а когда она уходит из списка
 * (приняли, перенесли), фокус переходит на соседнюю.
 */
import { useEffect, useRef, type FocusEvent } from 'react';
import type { FlowTask } from './task-model.js';

/** `dragged` — тащимая карточка: она тоже остаётся в разметке, иначе её данные пропадут к броску. */
export function useKeptFocus(tasks: readonly FlowTask[], list: HTMLElement | null, dragged: string | null = null): {
  keptIndex(): number;
  onFocus(event: FocusEvent): void;
  onBlur(event: FocusEvent): void;
} {
  const focused = useRef<{ id: string; index: number } | null>(null);
  /** Карточка, на которую надо перенести фокус, как только она появится в разметке. */
  const wanted = useRef<string | null>(null);
  useEffect(() => {
    const last = focused.current;
    if (last !== null && !tasks.some(task => task.id === last.id) &&
        (document.activeElement === null || document.activeElement === document.body)) {
      focused.current = null;
      wanted.current = tasks[Math.min(last.index, tasks.length - 1)]?.id ?? null;
    }
  }, [tasks]);
  useEffect(() => {
    if (wanted.current === null) return;
    const card = list?.querySelector<HTMLElement>(`[data-flow-item="${wanted.current}"] article`);
    if (card) { wanted.current = null; card.focus(); }
  });
  return {
    keptIndex: () => {
      const id = dragged ?? wanted.current ?? focused.current?.id;
      return id === undefined ? -1 : tasks.findIndex(task => task.id === id);
    },
    onFocus: event => {
      const item = (event.target as HTMLElement).closest<HTMLElement>('[data-flow-item]');
      focused.current = item === null ? null : { id: item.dataset['flowItem']!, index: Number(item.dataset['index']) };
    },
    onBlur: event => {
      // Без `relatedTarget` элемент мог просто уйти из разметки: место фокуса запоминаем.
      if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget as Node)) focused.current = null;
    },
  };
}
