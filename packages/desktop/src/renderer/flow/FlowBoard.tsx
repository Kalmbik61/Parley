/** Доска Flow: четыре колонки по задачам из стора. Данные и записи даёт вызывающий. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { TaskColumn } from '@parley/core';
import { S } from '../../shared/strings.js';
import type { RuleControl } from '../board/BoardColumn.js';
import type { BoardBridge } from '../board/board-store.js';
import { resolveTaken, type BoardProject } from '../board/board-model.js';
import { cardAgentOutcome, cardDispatch } from '../board/dispatch-text.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { targetInfo } from '../board/target-info.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { FlowColumn } from './FlowColumn.js';
import { DraggableTask, FlowDrag, type FlowColumnDrop, type FlowDragControl } from './FlowDrag.js';
import { FlowLanes } from './FlowLanes.js';
import { FlowTable } from './FlowTable.js';
import { columnTitle } from './move-text.js';
import { DisplayMenu } from './DisplayMenu.js';
import { FilterMenu, type WhoOption } from './FilterMenu.js';
import { DEFAULT_DISPLAY, NO_FILTERS, filterTasks, hasFilters, sortColumn, type FlowSort, type TaskWho } from './filters.js';
import { TaskCard, type TaskCardActions } from './TaskCard.js';
import { FLOW_COLUMNS, tasksByColumn, type FlowTask } from './task-model.js';
import type { FlowStatus } from './task-store.js';

export interface FlowBoardProps {
  bridge: BoardBridge;
  projectPath: string;
  tasks: readonly FlowTask[];
  status: FlowStatus;
  /** Подписка на изменения не стоит: список сам не обновится. */
  offline?: boolean | undefined;
  today: string;
  onRefresh(): void;
  /** Должен быть постоянным объектом: от него зависит, перерисуются ли карточки. */
  actions?: TaskCardActions | undefined;
  rules?: Partial<Record<TaskColumn, readonly RuleControl[]>> | undefined;
  /** Агент правила, которое можно запустить по задаче вручную. */
  ruleFor?: ((task: FlowTask) => string | undefined) | undefined;
  /** Полоса предложений над Backlog. */
  suggestions?: ReactNode;
  onAdd?: ((column: TaskColumn) => void) | undefined;
  /** Панель открытой задачи справа; на узком окне — поверх доски. */
  panel?: ReactNode;
  /** Перетаскивание; нужен `DndContext` окна. Постоянный объект, как `actions`. */
  drag?: FlowDragControl | undefined;
  onSortChange?: ((sort: FlowSort) => void) | undefined;
}

export function FlowBoard({ bridge, projectPath, tasks, status, offline = false, today, onRefresh, actions, rules, ruleFor, suggestions, onAdd, panel, drag, onSortChange }: FlowBoardProps): JSX.Element {
  const [filters, setFilters] = useState(NO_FILTERS);
  const [display, setDisplay] = useState(DEFAULT_DISPLAY);
  const rows = useDispatchStore(state => (state.supported ? state.rows.get(projectPath) : undefined));
  const entries = useWorksStore(state => state.entries);
  const whoOf = useCallback((task: FlowTask): TaskWho => {
    const { alive, last } = cardDispatch(rows ?? [], task.number);
    const agent = (alive ?? cardAgentOutcome(rows ?? [], task.number) ?? last)?.agent?.stem;
    return { agent, owner: task.taken };
  }, [rows]);
  const live = useMemo(() => tasks.filter(task => task.archivedAt === null), [tasks]);
  const options = useMemo((): WhoOption[] => {
    const found = new Map<string, string>();
    const project = { inbox: false, paths: [projectPath] } as unknown as BoardProject;
    for (const task of live) {
      const { agent, owner } = whoOf(task);
      if (agent !== undefined) {
        found.set(`agent:${agent}`, rows?.find(row => row.agent?.stem === agent)?.agent?.name ?? agent);
      }
      if (owner !== undefined && !found.has(`owner:${owner}`)) {
        const label = targetInfo(resolveTaken(owner, project, entries), useActivityStore.getState().byRef, new Date())?.label;
        found.set(`owner:${owner}`, label === undefined ? owner : `${label} (${owner})`);
      }
    }
    return [...found].map(([value, label]) => ({ value, label }));
  }, [live, whoOf, rows, entries, projectPath]);
  const filtered = useMemo(() => filterTasks(live, filters, whoOf), [live, filters, whoOf]);
  const columns = useMemo(() => {
    const full = tasksByColumn(filtered);
    for (const column of FLOW_COLUMNS) full[column] = sortColumn(full[column], display.sort) as FlowTask[];
    return full;
  }, [filtered, display.sort]);
  const [dragged, setDragged] = useState<string | null>(null);
  const dropPath = drag?.projectPath;
  const renderCard = useCallback((task: FlowTask) => {
    const card = <TaskCard bridge={bridge} projectPath={projectPath} task={task} today={today} actions={actions} rule={ruleFor?.(task)} fields={display.fields} />;
    return dropPath === undefined ? card : <DraggableTask task={task} projectPath={dropPath}>{card}</DraggableTask>;
  }, [bridge, projectPath, today, actions, ruleFor, display.fields, dropPath]);
  const orderOf = (to: FlowColumnDrop): string[] =>
    columns[to.column].filter(task => to.priority === undefined || display.rows !== 'priority' || task.priority === to.priority).map(task => task.id);
  const problem = status === 'stale' ? S.flow.stale : status === 'error' ? S.flow.failed : offline ? S.flow.offline : null;
  // Пока первого списка нет, пустые колонки утверждали бы, что задач нет.
  const unread = tasks.length === 0 && status !== 'ready';
  // Клавиши переноса (6.3г): Alt+↑/↓ меняет место, Alt+←/→ — колонку. Путь записи тот же, что у перетаскивания.
  const [announced, setAnnounced] = useState('');
  const [refocus, setRefocus] = useState<{ id: string; number: string } | null>(null);
  const latest = useRef(columns);
  latest.current = columns;
  useEffect(() => {
    if (refocus === null) return;
    const card = document.querySelector<HTMLElement>(`[data-task="${refocus.number}"]`);
    (card?.querySelector<HTMLElement>('button') ?? card)?.focus();
    const column = FLOW_COLUMNS.find(name => latest.current[name].some(task => task.id === refocus.id));
    if (column !== undefined) {
      const rows = latest.current[column];
      setAnnounced(S.flow.announce(refocus.number, columnTitle(column), rows.findIndex(task => task.id === refocus.id) + 1, rows.length));
    }
    setRefocus(null);
    setDragged(null);
  }, [refocus]);
  const onMoveKey = (event: KeyboardEvent): void => {
    if (drag === undefined || !event.altKey || !event.key.startsWith('Arrow')) return;
    const target = event.target as HTMLElement;
    const number = target.closest<HTMLElement>('[data-task]')?.dataset['task'];
    const task = tasks.find(row => row.number === number);
    if (task === undefined || target.matches('input, textarea, select')) return;
    event.preventDefault();
    const sideways = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
    const column = sideways ? FLOW_COLUMNS[FLOW_COLUMNS.indexOf(task.column) + step] : task.column;
    if (column === undefined) return;
    const to: FlowColumnDrop = { kind: 'flow-column', projectPath: drag.projectPath, column, priority: display.rows === 'priority' && display.layout === 'board' ? task.priority : undefined };
    const order = orderOf(to);
    const at = order.indexOf(task.id);
    // В другую колонку карточка встаёт первой: так её видно.
    const before = sideways ? order[0] ?? null : order[at + (step < 0 ? -1 : 2)] ?? null;
    if (!sideways && (step < 0 ? at <= 0 : at >= order.length - 1)) return;
    const plan = drag.plan(task, to);
    if (!plan.allowed || (!sideways && !plan.placed)) { setAnnounced(plan.text); return; }
    // Карточка остаётся в разметке, пока не получит фокус на новом месте.
    setDragged(task.id);
    void Promise.resolve(drag.drop(task, to, before)).then(() => setRefocus({ id: task.id, number: task.number }));
  };
  return (
    <div className="@container relative flex h-full min-h-0" onKeyDown={onMoveKey}>
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-(--space-3)">
      {problem !== null && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{problem}</span>
          <Button type="button" size="sm" onClick={onRefresh}>{S.board.refresh}</Button>
        </div>
      )}
      {!unread && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FilterMenu filters={filters} onChange={setFilters} options={options} shown={filtered.length} total={live.length} />
          <DisplayMenu display={display} onChange={next => { setDisplay(next); if (next.sort !== display.sort) onSortChange?.(next.sort); }} />
        </div>
      )}
      {unread
        ? status === 'loading' && <p className="text-sm text-muted-foreground">{S.flow.loading}</p>
        : display.layout === 'table' ? (
          <FlowTable bridge={bridge} projectPath={projectPath} tasks={FLOW_COLUMNS.flatMap(column => columns[column])} today={today}
            empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn.backlog} actions={actions} ruleFor={ruleFor} />
        ) : display.rows === 'priority' ? (
          <FlowLanes columns={columns} renderCard={renderCard} rules={rules} top={suggestions} onAdd={onAdd}
            empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn.backlog} dropPath={dropPath} dragged={dragged} />
        ) : (
          <div className="scrollbar-sleek flex min-h-0 flex-1 gap-3 overflow-x-auto" data-flow-board="">
            {FLOW_COLUMNS.map(column => (
              <FlowColumn key={column} title={S.board.columns[column === 'in-progress' ? 'inProgress' : column]}
                empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn[column]}
                tasks={columns[column]} renderCard={renderCard} rules={rules?.[column]} top={column === 'backlog' ? suggestions : undefined}
                onAdd={onAdd === undefined || column !== 'backlog' ? undefined : () => onAdd(column)} dragged={dragged}
                drop={dropPath === undefined ? undefined : { kind: 'flow-column', projectPath: dropPath, column }} />
            ))}
          </div>
        )}
    </div>
    {panel}
    <div aria-live="polite" className="sr-only" data-flow-announce="">{announced}</div>
    {drag !== undefined && <FlowDrag control={drag} tasks={tasks} orderOf={orderOf} onDragged={setDragged} />}
    </div>
  );
}
