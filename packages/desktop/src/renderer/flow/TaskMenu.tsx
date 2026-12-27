/**
 * Меню задачи, одно на «⋯», правую кнопку и строку таблицы: колонка, приоритет, срок, запуски, отправка, назначение и
 * удаление. Действие, которого вызывающий не дал, не рисуется.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { liveTargets, type SendTarget } from '../board/board-send.js';
import type { BoardCard } from '../board/board-model.js';
import type { BoardBridge } from '../board/board-store.js';
import { dispatchAction } from '../board/dispatch-store.js';
import type { useCardRun } from '../board/use-card-run.js';
import { useWorksStore } from '../store/works.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { DUE_PRESETS, dayFromNow } from './due.js';
import { PRIORITIES } from './filters.js';
import { columnTitle, moveOptions } from './move-text.js';
import { openCycles, usePlanningData } from './planning.js';
import { moveState } from './task-actions.js';
import { FLOW_COLUMNS, type FlowTask } from './task-model.js';
import type { TaskCardActions } from './TaskCard.js';

/** Живые сессии и комнаты проекта; читаются, только пока подменю открыто. */
function SendItems({ card, onSend }: { card: BoardCard; onSend(target: SendTarget): void }): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  const targets = useMemo(() => liveTargets(card.project, entries), [card.project, entries]);
  if (targets.length === 0) return <DropdownMenuItem disabled>{S.board.noTargets}</DropdownMenuItem>;
  return (
    <>
      {targets.map(target => (
        <DropdownMenuItem key={`${target.kind}:${target.entry.map.work.id}:${target.id}`}
          data-send-target={`${target.entry.map.work.id}/${target.id}`} onSelect={() => onSend(target)}>
          <span className="truncate">{target.label}</span>
        </DropdownMenuItem>
      ))}
    </>
  );
}

export function TaskMenu({ bridge, projectPath, task, card, run, actions, rule, selected = false }: {
  bridge: BoardBridge; projectPath: string; task: FlowTask; card: BoardCard; run: ReturnType<typeof useCardRun>;
  actions: TaskCardActions; rule?: string | undefined; selected?: boolean | undefined;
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
  const planning = usePlanningData();
  const { onPlan } = actions;
  const { onPriority, onMove, onDue, onSend, onAssign, onDelete } = actions;
  if (rule !== undefined && alive === null && (state === 'backlog' || (state === 'review' && reviewRun === undefined)) && actions.onStartRule !== undefined) {
    items.push({ id: 'start-rule', label: S.board.ruleStart(rule), run: () => actions.onStartRule?.(task) });
  }
  const free = state === 'backlog' && alive === null;
  if (free && onAssign !== undefined) items.push({ id: 'assign', label: S.flow.assign, run: () => onAssign(task) });
  const { onSelect } = actions;
  if (onSelect !== undefined) items.push({ id: 'select', label: selected ? S.flow.bulk.deselect : S.flow.bulk.select, run: () => onSelect(task, false) });

  // Правая кнопка и клавиша меню на карточке или строке открывают то же меню.
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const owner = trigger.current?.closest<HTMLElement>('[data-task], [data-task-row]');
    if (!owner) return;
    const show = (event: MouseEvent): void => {
      // В поле замечания остаётся системное меню правки текста.
      if ((event.target as HTMLElement).closest('input, textarea')) return;
      event.preventDefault();
      setOpen(true);
    };
    owner.addEventListener('contextmenu', show);
    return () => owner.removeEventListener('contextmenu', show);
  });

  if (items.length === 0 && onPriority === undefined && onMove === undefined && onDue === undefined && onDelete === undefined) return null;
  const moves = onMove === undefined ? null : moveOptions(moveState(task, rule !== undefined), { agent: rule, room: task.taken?.includes('/r-') === true });
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button ref={trigger} type="button" aria-label={S.flow.cardMenu(task.number)} title={S.board.cardMenu}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full opacity-0 hover:bg-foreground/10 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100">
          <MoreHorizontal className="size-3.5" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {moves !== null && onMove !== undefined && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-card-action="status">{S.flow.status}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-[320px]">
              {FLOW_COLUMNS.map(to => (
                <DropdownMenuItem key={to} data-status={to} disabled={to === state || !moves[to].allowed} aria-current={to === state ? 'true' : undefined}
                  className="flex-col items-start gap-0" onSelect={() => onMove(task, to)}>
                  <span>{to === state ? `✓ ${columnTitle(to)}` : columnTitle(to)}</span>
                  {to !== state && (!moves[to].allowed || moves[to].question !== null) && (
                    <span className="text-xs whitespace-normal text-muted-foreground">{moves[to].text}</span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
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
        {onPlan !== undefined && ([
          ['goalId', planning.goals, task.goalId, S.flow.view.goal, S.flow.view.noGoal],
          ['cycleId', openCycles(planning), task.cycleId, S.flow.view.cycle, S.flow.view.noCycle],
        ] as const).map(([key, list, value, title, none]) => list !== null && (list.length > 0 || value !== null) && (
          <DropdownMenuSub key={key}>
            <DropdownMenuSubTrigger data-card-action={key}>{title}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={value ?? ''} onValueChange={next => onPlan(task, { [key]: next === '' ? null : next })}>
                <DropdownMenuRadioItem value="">{none}</DropdownMenuRadioItem>
                {list.map(item => <DropdownMenuRadioItem key={item.id} value={item.id}>{item.name}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
        {onDue !== undefined && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-card-action="due">{S.flow.dueMenu.title}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {DUE_PRESETS.map(([name, days]) => (
                <DropdownMenuItem key={name} data-due={name} onSelect={() => onDue(task, dayFromNow(days))}>{S.flow.dueMenu[name]}</DropdownMenuItem>
              ))}
              <DropdownMenuItem data-due="none" disabled={task.dueDate === null} onSelect={() => onDue(task, null)}>{S.flow.dueMenu.none}</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {free && onSend !== undefined && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-card-action="send">{S.board.sendTo}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <SendItems card={card} onSend={target => onSend(task, target)} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {items.map(item => <DropdownMenuItem key={item.id} data-card-action={item.id} onSelect={item.run}>{item.label}</DropdownMenuItem>)}
        {alive === null && onDelete !== undefined && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-card-action="delete" onSelect={() => onDelete(task)}>{S.board.delete}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
