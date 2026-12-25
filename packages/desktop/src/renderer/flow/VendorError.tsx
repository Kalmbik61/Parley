/** Отказ поставщика модели на запуске доски: фраза, его текст целиком и повтор. Один вид на карточке и в панели. */
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { dispatchAction } from '../board/dispatch-store.js';
import type { BoardBridge } from '../board/board-store.js';
import type { useCardRun } from '../board/use-card-run.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { Button } from '../ui/button.js';

type Run = Pick<ReturnType<typeof useCardRun>, 'alive' | 'agentOutcome' | 'retryRow'>;

export const vendorRefusal = ({ alive, agentOutcome, retryRow }: Run): DispatchView | undefined =>
  [alive, agentOutcome, retryRow].find((row): row is DispatchView => row?.reason === 'vendor-error');

export function VendorError({ bridge, projectPath, row }: { bridge: BoardBridge; projectPath: string; row: DispatchView }): JSX.Element {
  // Расписание, чей это запуск, встало на паузу: сказать здесь же, иначе человек ждёт следующего запуска.
  const paused = useParleyAgentsStore(s => s.schedules.some(schedule =>
    schedule.state === 'paused' && (schedule.lastDispatch?.id === row.id || schedule.aliveDispatchId === row.id)));
  const [head, ...rest] = row.detail.split('\n');
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs" data-task-run="vendor-error">
      <span className="font-medium text-destructive">{S.flow.vendorError}</span>
      {row.detail !== '' && (
        // Первая строка — заголовок раскрытия; открытый он переносится целиком, а ниже только остальное.
        <details className="group/error min-w-0 text-muted-foreground">
          <summary className="cursor-pointer truncate group-open/error:whitespace-normal group-open/error:[overflow-wrap:anywhere]">{head}</summary>
          {rest.length > 0 && <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{rest.join('\n')}</p>}
        </details>
      )}
      {paused && <span className="text-muted-foreground" data-vendor-paused="">{S.flow.schedulePaused}</span>}
      <Button type="button" size="sm" variant="outline" className="self-start" data-card-action="dispatch-try-again"
        onClick={() => { void dispatchAction(bridge, 'board.dispatch.retry', row, projectPath); }}>{S.flow.tryAgain}</Button>
    </div>
  );
}
