/** Меню задачи, одно на карточку и строку таблицы. Действие, которого вызывающий не дал, не рисуется. */
import { MoreHorizontal } from 'lucide-react';
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { BoardBridge } from '../board/board-store.js';
import { dispatchAction } from '../board/dispatch-store.js';
import type { useCardRun } from '../board/use-card-run.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub,
  DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { PRIORITIES } from './filters.js';
import type { FlowTask } from './task-model.js';
import type { TaskCardActions } from './TaskCard.js';

export function TaskMenu({ bridge, projectPath, task, run, actions, rule }: {
  bridge: BoardBridge; projectPath: string; task: FlowTask; run: ReturnType<typeof useCardRun>;
  actions: TaskCardActions; rule?: string | undefined;
}): JSX.Element | null {
  const { alive, reviewRun, retryRow } = run;
  const state = task.column;
  const act = (method: Parameters<typeof dispatchAction>[1], row: DispatchView): void => { void dispatchAction(bridge, method, row, projectPath); };
  const items: { id: string; label: string; run(): void }[] = [];
  if (state === 'backlog' && alive?.state === 'waiting') {
    items.push({ id: 'dispatch-start-now', label: S.board.dispatch.startNow, run: () => act('board.dispatch.startNow', alive) });
    items.push({ id: 'dispatch-cancel', label: S.board.dispatch.cancel, run: () => act('board.dispatch.cancel', alive) });
  }
  if (state === 'backlog' && alive === null && retryRow !== null) {
    items.push({ id: 'dispatch-clear', label: S.board.dispatch.clear, run: () => act('board.dispatch.clear', retryRow) });
  }
  if (alive?.state === 'needs-you') items.push({ id: 'dispatch-keep-waiting', label: S.board.dispatch.keepWaiting, run: () => act('board.dispatch.keepWaiting', alive) });
  const move = (id: string, label: string, apply: ((task: FlowTask) => void) | undefined): void => {
    if (apply !== undefined) items.push({ id, label, run: () => apply(task) });
  };
  if (rule !== undefined && alive === null && (state === 'backlog' || (state === 'review' && reviewRun === undefined))) {
    move('start-rule', S.board.ruleStart(rule), actions.onStartRule);
  }
  if (state === 'backlog') move('done', S.board.markDone, actions.onMarkDone);
  if (state === 'in-progress') move('review', S.board.moveToReview, actions.onToReview);
  if (state !== 'backlog') move('backlog', S.board.backToBacklog, actions.onBackToBacklog);
  const { onPriority } = actions;
  if (items.length === 0 && onPriority === undefined) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={S.flow.cardMenu(task.number)} title={S.board.cardMenu}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10">
          <MoreHorizontal className="size-3.5" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onPriority !== undefined && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-card-action="priority">{S.flow.panel.priority}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={task.priority} onValueChange={value => onPriority(task, value as FlowTask['priority'])}>
                {PRIORITIES.map(value => (
                  <DropdownMenuRadioItem key={value} value={value}>{value === 'none' ? S.flow.view.noPriority : S.flow.priority[value]}</DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {items.map(item => <DropdownMenuItem key={item.id} data-card-action={item.id} onSelect={item.run}>{item.label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
