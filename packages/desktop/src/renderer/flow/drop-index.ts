/** Место броска в колонке по указателю и измеренным карточкам. Чистая функция. */
export interface DropRow { id: string; top: number; height: number }

/**
 * Перед какой задачей встанет карточка; `null` — в конец. `rows` — нарисованные карточки без тащимой (список
 * виртуализирован), `order` — весь порядок колонки без неё.
 */
export function dropBefore(pointerY: number, rows: readonly DropRow[], order: readonly string[]): string | null {
  const sorted = [...rows].sort((a, b) => a.top - b.top);
  const below = sorted.find(row => pointerY < row.top + row.height / 2);
  if (below !== undefined) return below.id;
  const last = sorted.at(-1);
  if (last === undefined) return order[0] ?? null;
  return order[order.indexOf(last.id) + 1] ?? null;
}
