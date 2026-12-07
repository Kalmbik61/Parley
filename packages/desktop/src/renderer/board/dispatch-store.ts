/**
 * Записи диспетчера доски по проектам карточек. Окно только читает их у хоста (`board.dispatch.list`) и зовёт методы
 * кнопок; `supported` — флаг хоста `board-dispatch` из `hello`. Без флага стор пуст и карточка выглядит как раньше.
 */
import { create } from 'zustand';
import type { UseBoundStore, StoreApi } from 'zustand';
import { toast } from 'sonner';
import type { BoardDispatchMethodName, DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { BoardBridge } from './board-store.js';

export interface DispatchState {
  supported: boolean;
  rows: Map<string, DispatchView[]>;
  refresh(bridge: BoardBridge, projectPath: string): Promise<void>;
}

/** Строки лежат под путём, которым окно СПРОСИЛО (путь сайдбара), а не под `cardProjectPath` записи. Номер последнего запроса по проекту: запоздавший ответ отбрасывается. */
const requests = new Map<string, number>();

export const useDispatchStore: UseBoundStore<StoreApi<DispatchState>> = create<DispatchState>((set, get) => ({
  supported: false,
  rows: new Map(),
  refresh: async (bridge, projectPath) => {
    const ticket = (requests.get(projectPath) ?? 0) + 1;
    requests.set(projectPath, ticket);
    try {
      const rows = await bridge.call('board.dispatch.list', { projectPath });
      if (requests.get(projectPath) !== ticket) return;
      const next = new Map(get().rows);
      next.set(projectPath, rows);
      set({ rows: next });
    } catch { /* прежние записи остаются: следующее событие перечитает */ }
  },
}));

/** Убирает записи проекта (проект ушёл из сайдбара или флаг пропал). */
export function dropDispatchRows(projectPath: string): void {
  const { rows } = useDispatchStore.getState();
  if (!rows.has(projectPath)) return;
  const next = new Map(rows);
  next.delete(projectPath);
  useDispatchStore.setState({ rows: next });
}

type RowMethod = Extract<BoardDispatchMethodName, 'board.dispatch.cancel' | 'board.dispatch.startNow' | 'board.dispatch.retry' | 'board.dispatch.keepWaiting' | 'board.dispatch.clear'>;

/**
 * Кнопка карточки: метод по номеру записи; отказ — тост. Перечитывается проект карточки по пути САЙДБАРА (`projectPath`):
 * `row.cardProjectPath` — написание хоста (корень основной копии), оно может отличаться от пути окна.
 */
export async function dispatchAction(bridge: BoardBridge, method: RowMethod, row: DispatchView, projectPath: string): Promise<void> {
  try {
    await bridge.call(method, { rowId: row.id });
  } catch {
    toast(S.board.changed);
  }
  void useDispatchStore.getState().refresh(bridge, projectPath);
}
