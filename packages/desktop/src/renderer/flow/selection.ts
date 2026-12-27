/** Выбор нескольких задач (этап 6, 6.6б). Чистые функции. */

export interface Selection { ids: readonly string[]; anchor: string | null }

export const NO_SELECTION: Selection = { ids: [], anchor: null };

/** Щелчок с Shift берёт диапазон от прошлой отметки в видимом порядке, без него — переключает одну. */
export function selectTask(selection: Selection, order: readonly string[], id: string, range: boolean): Selection {
  const from = selection.anchor === null ? -1 : order.indexOf(selection.anchor);
  const to = order.indexOf(id);
  if (range && from >= 0 && to >= 0) {
    const span = order.slice(Math.min(from, to), Math.max(from, to) + 1);
    return { ids: [...new Set([...selection.ids, ...span])], anchor: selection.anchor };
  }
  return { ids: selection.ids.includes(id) ? selection.ids.filter(other => other !== id) : [...selection.ids, id], anchor: id };
}

/** Скрытые фильтром и удалённые задачи из выбора уходят. Ничего не ушло — объект тот же. */
export function keepVisible(selection: Selection, order: readonly string[]): Selection {
  const visible = new Set(order);
  const ids = selection.ids.filter(id => visible.has(id));
  return ids.length === selection.ids.length ? selection : { ids, anchor: ids.length === 0 ? null : selection.anchor };
}
