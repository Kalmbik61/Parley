/**
 * Тело вкладки «Flow»: пока внутри прежняя доска — одна на всю работу, подписками на бэклоги занят `BoardSync`. Доска по
 * задачам из базы встанет сюда для переведённых проектов вместе с методами `tasks.*`.
 */
import type { ParleyBridge } from '../../../shared/bridge.js';
import { BoardView } from '../../board/BoardView.js';

export function FlowBody({ bridge }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  return <BoardView bridge={bridge} />;
}
