/**
 * Таблица задач Flow (этап 6, 6.5б). Настоящая разметка таблицы; в ней только видимые строки, а высоту остальных держат
 * две пустые строки. Значения меняются тем же меню, что на карточке.
 */
import { dayText } from './day-text.js';
import { memo, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { S } from '../../shared/strings.js';
import { resolveTaken } from '../board/board-model.js';
import type { BoardBridge } from '../board/board-store.js';
import { providerName } from '../board/dispatch-text.js';
import { targetInfo } from '../board/target-info.js';
import { useCardRun } from '../board/use-card-run.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { columnTitle } from './move-text.js';
import { usePlanningData } from './planning.js';
import { taskCard } from './task-activity.js';
import { isOverdue, type FlowTask } from './task-model.js';
import { selectionProps, type TaskCardActions } from './TaskCard.js';
import { TaskMenu } from './TaskMenu.js';
import { laidOut } from './laid-out.js';

export interface FlowTableProps {
  bridge: BoardBridge;
  projectPath: string;
  tasks: readonly FlowTask[];
  today: string;
  empty: string;
  actions?: TaskCardActions | undefined;
  ruleFor?: ((task: FlowTask) => string | undefined) | undefined;
  /** Отмеченные задачи. */
  selected?: ReadonlySet<string> | undefined;
}

const ROW_PX = 40;
const NO_ACTIONS: TaskCardActions = {};

/** С какого момента задача в нынешней колонке; где хост этого не отдаёт, времени нет. */
const since = (task: FlowTask): string | null =>
  task.column === 'review' ? task.submittedAt ?? null : task.column === 'done' ? task.closed?.at ?? null : task.column === 'in-progress' ? task.lastWorkAt : null;

const Row = memo(function Row({ bridge, projectPath, task, today, actions, rule, index, measure, selected }: {
  bridge: BoardBridge; projectPath: string; task: FlowTask; today: string; actions: TaskCardActions; rule: string | undefined;
  index: number; measure(node: Element | null): void; selected: boolean;
}): JSX.Element {
  const card = taskCard(task, projectPath);
  const planning = usePlanningData();
  const entries = useWorksStore(s => s.entries);
  const byRef = useActivityStore(s => s.byRef);
  const run = useCardRun(bridge, card, task.column === 'review' ? null : targetInfo(resolveTaken(task.taken, card.project, entries), byRef, new Date()));
  const { agent, dispatch, target } = run;
  const who = agent != null && dispatch !== null ? `${agent.name} · ${providerName(dispatch.provider)}` : target?.label ?? '';
  const started = since(task);
  const cell = 'px-2 py-1.5 align-middle';
  return (
    <tr ref={measure} data-index={index} aria-rowindex={index + 2} data-task-row={task.number} className="group border-b border-border data-[selected]:bg-primary/10"
      {...selectionProps(task, actions.onSelect)} data-selected={selected ? '' : undefined}>
      <td className={`${cell} whitespace-nowrap text-muted-foreground`}>{task.number}</td>
      <th scope="row" className={`${cell} w-full min-w-48 max-w-0 text-left font-medium`}>
        {actions.onOpen === undefined
          ? <span className="block truncate" title={task.title}>{task.title}</span>
          : <button type="button" className="block w-full truncate text-left" title={task.title} onClick={() => actions.onOpen?.(task)}>{task.title}</button>}
      </th>
      <td className={`${cell} whitespace-nowrap`}>{columnTitle(task.column)}</td>
      <td className={`${cell} whitespace-nowrap`}>{task.priority === 'none' ? '' : S.flow.priority[task.priority]}</td>
      <td className={`${cell} whitespace-nowrap ${isOverdue(task, today) ? 'text-destructive' : ''}`}>
        {task.dueDate === null ? '' : dayText(task.dueDate)}
      </td>
      {([[planning.goals, task.goalId], [planning.cycles, task.cycleId]] as const).map(([list, id], at) => {
        const found = list?.find(item => item.id === id)?.name ?? '';
        return list !== null && <td key={at} className={`${cell} max-w-40 truncate`} title={found}>{found}</td>;
      })}
      <td className={`${cell} max-w-48 truncate`} title={who}>{who}</td>
      <td className={`${cell} whitespace-nowrap text-muted-foreground`}>{started === null ? '' : relativeTimeAgo(started, new Date())}</td>
      <td className={cell}><TaskMenu bridge={bridge} projectPath={projectPath} task={task} card={card} run={run} actions={actions} rule={rule} selected={selected} /></td>
    </tr>
  );
});

export function FlowTable({ bridge, projectPath, tasks, today, empty, actions = NO_ACTIONS, ruleFor, selected }: FlowTableProps): JSX.Element {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: tasks.length,
    getScrollElement: () => scroller,
    estimateSize: () => ROW_PX,
    measureElement: laidOut(ROW_PX),
    getItemKey: index => tasks[index]?.id ?? index,
    initialRect: { width: 800, height: 640 },
    overscan: 6,
  });
  const rows = virtualizer.getVirtualItems();
  const before = rows[0]?.start ?? 0;
  const after = virtualizer.getTotalSize() - (rows.at(-1)?.end ?? 0);
  const words = S.flow.table;
  const planning = usePlanningData();
  const names = [words.number, words.title, words.status, S.flow.panel.priority, S.flow.panel.due,
    ...(planning.goals === null ? [] : [S.flow.view.goal]), ...(planning.cycles === null ? [] : [S.flow.view.cycle]), words.agent, words.since];
  const head = 'sticky top-0 z-10 bg-background px-2 py-1.5 text-left text-xs font-medium text-muted-foreground whitespace-nowrap';
  const gap = (height: number): JSX.Element | null => (height > 0 ? <tr aria-hidden="true"><td colSpan={names.length + 1} style={{ height }} /></tr> : null);
  return (
    <div ref={setScroller} data-flow-table="" className="scrollbar-sleek min-h-0 flex-1 overflow-auto">
      <table className="w-full min-w-[720px] border-collapse text-sm" aria-label={words.label} aria-rowcount={tasks.length + 1}>
        <thead>
          <tr aria-rowindex={1}>
            {names.map(name => (
              <th key={name} scope="col" className={head}>{name}</th>
            ))}
            <th scope="col" className={head}><span className="sr-only">{S.board.cardMenu}</span></th>
          </tr>
        </thead>
        <tbody>
          {gap(before)}
          {rows.map(row => {
            const task = tasks[row.index]!;
            return (
              <Row key={row.key} bridge={bridge} projectPath={projectPath} task={task} today={today} actions={actions} selected={selected?.has(task.id) === true}
                rule={ruleFor?.(task)} index={row.index} measure={virtualizer.measureElement} />
            );
          })}
          {gap(after)}
        </tbody>
      </table>
      {tasks.length === 0 && <p className="px-2 py-2 text-xs text-muted-foreground">{empty}</p>}
    </div>
  );
}
