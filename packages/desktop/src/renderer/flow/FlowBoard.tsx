/** Доска Flow: четыре колонки по задачам из стора. Данные и записи даёт вызывающий. */
import { ChevronLeft, X } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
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
import { BulkBar, type BulkControl } from './BulkBar.js';
import { ColumnCount } from './ColumnCount.js';
import { LabelsContext } from './task-extras.js';
import { usePlanningData } from './planning.js';
import { ViewsMenu } from './ViewsMenu.js';
import { fromSettings, viewSettings, type ViewsControl } from './views.js';
import { FlowColumn } from './FlowColumn.js';
import { useBoardKeys } from './board-keys.js';
import { NO_SELECTION, keepVisible, selectTask } from './selection.js';
import { DraggableTask, FlowDrag, type FlowColumnDrop, type FlowDragControl } from './FlowDrag.js';
import { FlowLanes } from './FlowLanes.js';
import { FlowTable } from './FlowTable.js';
import { columnTitle } from './move-text.js';
import { DisplayMenu } from './DisplayMenu.js';
import { FilterMenu, type WhoOption } from './FilterMenu.js';
import { DEFAULT_DISPLAY, NO_FILTERS, PRIORITIES, filterTasks, hasFilters, laneOf, sortColumn, type FlowFilters, type FlowLane, type FlowRows, type FlowSort, type TaskWho, TEAM_KINDS, teamKind } from './filters.js';
import { TaskCard, type TaskCardActions } from './TaskCard.js';
import { FLOW_COLUMNS, tasksByColumn, type FlowTask } from './task-model.js';
import type { FlowStatus } from './task-store.js';

/** Меню и диалог возвращают фокус сами и не сразу: проверяем после них. */
const FOCUS_BACK_MS = 120;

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
  /** Общие действия с выбранными задачами; без них задачи не выбираются. */
  bulk?: BulkControl | undefined;
  /** Сохранённые виды и лимиты колонок. */
  views?: ViewsControl | undefined;
  /** Вкладка активна: клавиши `N`, `F`, `1`, `2` её. */
  keys?: boolean | undefined;
  /** Фильтр по цели или циклу, заданный извне; новый объект применяется заново. */
  show?: Pick<FlowFilters, 'goalId' | 'cycleId'> | undefined;
  /** Список за числом Overview: доска показывает только его, сверху — название и «назад». */
  metric?: { label: string; ids: ReadonlySet<string>; back(): void; clear(): void } | undefined;
}

export function FlowBoard({ bridge, projectPath, tasks, status, offline = false, today, onRefresh, actions, rules, ruleFor, suggestions, onAdd, panel, drag, onSortChange, bulk, views, keys = false, show, metric }: FlowBoardProps): JSX.Element {
  const [filters, setFilters] = useState(NO_FILTERS);
  // «Show on the board» со страницы цели или цикла: один фильтр вместо прежних.
  useEffect(() => { if (show !== undefined) setFilters({ ...NO_FILTERS, ...show }); }, [show]);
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
  const labels = useContext(LabelsContext);
  // Удалённая метка из фильтра не участвует.
  const matching = useMemo(() => filterTasks(live, { ...filters, labelIds: filters.labelIds.filter(id => labels.some(label => label.id === id)) }, whoOf),
    [live, filters, labels, whoOf]);
  const filtered = useMemo(() => (metric === undefined ? matching : matching.filter(task => metric.ids.has(task.id))), [matching, metric]);
  const totals = useMemo(() => tasksByColumn(live), [live]);
  const teamCount = useMemo(() => live.filter(task => teamKind(task) !== null).length, [live]);
  const [viewId, setViewId] = useState<string | null>(null);
  const columns = useMemo(() => {
    const full = tasksByColumn(filtered);
    for (const column of FLOW_COLUMNS) full[column] = sortColumn(full[column], display.sort) as FlowTask[];
    return full;
  }, [filtered, display.sort]);
  const planning = usePlanningData();
  // Вид мог помнить полосы по целям, а хост их уже не отдаёт.
  const laneRows: FlowRows = (display.rows === 'goal' && planning.goals === null) || (display.rows === 'cycle' && planning.cycles === null) ? 'none' : display.rows;
  const lanes = useMemo((): FlowLane[] => {
    if (laneRows === 'priority') return PRIORITIES.map(value => ({ key: value, name: value === 'none' ? S.flow.view.noPriority : S.flow.priority[value] }));
    if (laneRows === 'goal') return [...(planning.goals ?? []).map(goal => ({ key: goal.id, name: goal.name })), { key: '', name: S.flow.view.noGoal }];
    // Идущий и запланированные выше завершённых.
    const cycles = [...(planning.cycles ?? [])].sort((a, b) => Number(a.state === 'closed') - Number(b.state === 'closed'));
    return [...cycles.map(cycle => ({ key: cycle.id, name: cycle.name })), { key: '', name: S.flow.view.noCycle }];
  }, [laneRows, planning]);
  const currentCycle = planning.cycles?.find(cycle => cycle.state === 'active');
  const [dragged, setDragged] = useState<string | null>(null);
  const [selection, setSelection] = useState(NO_SELECTION);
  // Видимый порядок, по нему идёт диапазон: колонки по очереди, а в полосах — полоса за полосой.
  const visible = useMemo(() => {
    const flat = FLOW_COLUMNS.flatMap(column => columns[column]);
    const ordered = display.layout === 'board' && laneRows !== 'none'
      ? lanes.flatMap(lane => flat.filter(task => laneOf(task, laneRows, lanes) === lane.key)) : flat;
    return ordered.map(task => task.id);
  }, [columns, display.layout, laneRows, lanes]);
  const order = useRef(visible);
  order.current = visible;
  // Смена фильтра снимает выбор со скрытых; до первого списка снимать нечего.
  useEffect(() => { setSelection(current => keepVisible(current, visible)); }, [visible]);
  const chosen = useMemo(() => new Set(selection.ids), [selection.ids]);
  const selectable = bulk !== undefined;
  const shown = useRef<typeof columns | null>(null);
  shown.current = columns;
  const taskActions = useMemo((): TaskCardActions | undefined => {
    if (actions === undefined) return undefined;
    // После переноса, удаления или отказа в вопросе фокус не остаётся нигде: он идёт на карточку, а нет её — на соседнюю.
    const keep = (task: FlowTask, result: unknown): void => {
      const column = shown.current?.[task.column] ?? [];
      const at = column.findIndex(row => row.id === task.id);
      const near = [task, column[at + 1], column[at - 1]].flatMap(row => (row === undefined ? [] : [row.number]));
      void Promise.resolve(result).finally(() => setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        // Соседнюю карточку мог сфокусировать сам список, когда перенесённая из него ушла: это не выбор человека.
        if (active !== null && active !== document.body && !(active.tagName === 'ARTICLE' && near.includes(active.dataset['task'] ?? ''))) return;
        for (const number of near) {
          const card = document.querySelector<HTMLElement>(`[data-task="${number}"], [data-task-row="${number}"]`);
          if (card === null) continue;
          (card.tagName === 'ARTICLE' ? card : card.querySelector<HTMLElement>('button:not([aria-label])') ?? card).focus();
          return;
        }
      }, FOCUS_BACK_MS));
    };
    const { onMove, onAccept, onReturn, onDelete } = actions;
    const kept: TaskCardActions = {
      ...actions,
      ...(onMove === undefined ? {} : { onMove: (task, to) => keep(task, onMove(task, to)) }),
      ...(onAccept === undefined ? {} : { onAccept: task => keep(task, onAccept(task)) }),
      ...(onDelete === undefined ? {} : { onDelete: task => keep(task, onDelete(task)) }),
      ...(onReturn === undefined ? {} : { onReturn: (task, note) => { const result = onReturn(task, note); keep(task, result); return result; } }),
    };
    return selectable ? { ...kept, onSelect: (task, range) => setSelection(current => selectTask(current, order.current, task.id, range)) } : kept;
  }, [actions, selectable]);
  const dropPath = drag?.projectPath;
  const renderCard = useCallback((task: FlowTask) => {
    const card = <TaskCard bridge={bridge} projectPath={projectPath} task={task} today={today} actions={taskActions} rule={ruleFor?.(task)}
      fields={display.fields} selected={chosen.has(task.id)} />;
    return dropPath === undefined ? card : <DraggableTask task={task} projectPath={dropPath}>{card}</DraggableTask>;
  }, [bridge, projectPath, today, taskActions, ruleFor, display.fields, dropPath, chosen]);
  const countOf = (column: TaskColumn): ReactNode => views === undefined ? undefined : (
    <ColumnCount title={columnTitle(column)} shown={columns[column].length} total={totals[column].length} limit={views.limits[column]}
      onLimit={limit => { void views.setLimit(column, limit); }} />
  );
  const [filterOpen, setFilterOpen] = useState(false);
  useBoardKeys(keys, {
    newTask: onAdd === undefined ? undefined : () => onAdd('backlog'),
    filter: () => setFilterOpen(true),
    board: () => setDisplay(current => ({ ...current, layout: 'board' })),
    table: () => setDisplay(current => ({ ...current, layout: 'table' })),
  });
  const orderOf = (to: FlowColumnDrop): string[] =>
    columns[to.column].filter(task => to.priority === undefined || laneRows !== 'priority' || task.priority === to.priority).map(task => task.id);
  const problem = status === 'stale' ? S.flow.stale : status === 'error' ? S.flow.failed : offline ? S.flow.offline : null;
  // Пока первого списка нет, пустые колонки утверждали бы, что задач нет.
  const unread = tasks.length === 0 && status !== 'ready';
  // Клавиши переноса (6.3г): Alt+↑/↓ меняет место, Alt+←/→ — колонку. Путь записи тот же, что у перетаскивания.
  const [announced, setAnnounced] = useState('');
  const [refocus, setRefocus] = useState<{ id: string; number: string } | null>(null);
  const latest = useRef(columns);
  latest.current = columns;
  /** Перенос клавишами ещё идёт: фокус в это время может стоять на соседней карточке, и второе нажатие двинуло бы её. */
  const moving = useRef(false);
  useEffect(() => {
    if (refocus === null) return;
    const card = document.querySelector<HTMLElement>(`[data-task="${refocus.number}"]`);
    card?.focus();
    const column = FLOW_COLUMNS.find(name => latest.current[name].some(task => task.id === refocus.id));
    if (column !== undefined) {
      const rows = latest.current[column];
      setAnnounced(S.flow.announce(refocus.number, columnTitle(column), rows.findIndex(task => task.id === refocus.id) + 1, rows.length));
    }
    setRefocus(null);
    setDragged(null);
    moving.current = false;
  }, [refocus]);
  const onMoveKey = (event: KeyboardEvent): void => {
    if (drag === undefined || !event.altKey || !event.key.startsWith('Arrow')) return;
    const target = event.target as HTMLElement;
    const number = target.closest<HTMLElement>('[data-task]')?.dataset['task'];
    const task = tasks.find(row => row.number === number);
    if (task === undefined || target.matches('input, textarea, select')) return;
    event.preventDefault();
    if (moving.current) return;
    const sideways = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
    const column = sideways ? FLOW_COLUMNS[FLOW_COLUMNS.indexOf(task.column) + step] : task.column;
    if (column === undefined) return;
    const to: FlowColumnDrop = { kind: 'flow-column', projectPath: drag.projectPath, column, priority: laneRows === 'priority' && display.layout === 'board' ? task.priority : undefined };
    // Вверх и вниз — в пределах своей полосы.
    const lane = display.layout === 'board' && laneRows !== 'none' && !sideways ? laneOf(task, laneRows, lanes) : null;
    const order = orderOf(to).filter(id => lane === null || laneOf(columns[to.column].find(row => row.id === id)!, laneRows, lanes) === lane);
    const at = order.indexOf(task.id);
    // В другую колонку карточка встаёт первой: так её видно.
    const before = sideways ? order[0] ?? null : order[at + (step < 0 ? -1 : 2)] ?? null;
    if (!sideways && (step < 0 ? at <= 0 : at >= order.length - 1)) return;
    const plan = drag.plan(task, to);
    if (!plan.allowed || (!sideways && !plan.placed)) { setAnnounced(plan.text); return; }
    // Карточка остаётся в разметке, пока не получит фокус на новом месте.
    setDragged(task.id);
    moving.current = true;
    void Promise.resolve(drag.drop(task, to, before)).finally(() => setRefocus({ id: task.id, number: task.number }));
  };
  return (
    <div className="@container flex h-full min-h-0 flex-col [&:has([data-task-panel-wide])_[data-board-toolbar]]:hidden" onKeyDown={event => {
      // Esc, который уже забрали меню или перетаскивание, выбор не снимает.
      if (event.key === 'Escape' && !event.defaultPrevented && selection.ids.length > 0) { event.preventDefault(); setSelection(NO_SELECTION); }
      else onMoveKey(event);
    }}>
    {/* Панель задачи — под этим рядом: на узкой ширине она лежит поверх колонок, но не поверх этого ряда. */}
    {/* Раскрытой на всю область задаче фильтры доски не нужны. */}
    <div data-board-toolbar="" className="flex min-w-0 flex-col gap-2 px-(--space-3) pt-(--space-3) empty:hidden">
      {problem !== null && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{problem}</span>
          <Button type="button" size="sm" onClick={onRefresh}>{S.board.refresh}</Button>
        </div>
      )}
      {!unread && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FilterMenu open={filterOpen} onOpenChange={setFilterOpen} filters={filters} onChange={setFilters} options={options} labels={labels} shown={filtered.length} total={live.length} />
          {currentCycle !== undefined && (
            <Button type="button" size="sm" variant={filters.cycleId === currentCycle.id ? 'default' : 'secondary'} data-current-cycle=""
              aria-pressed={filters.cycleId === currentCycle.id} title={currentCycle.name}
              onClick={() => setFilters(current => ({ ...current, cycleId: current.cycleId === currentCycle.id ? null : currentCycle.id }))}>
              {S.flow.view.currentCycle}
            </Button>
          )}
          <Button type="button" size="sm" variant={filters.team !== undefined ? 'default' : 'secondary'} data-with-team="" aria-pressed={filters.team !== undefined}
            onClick={() => setFilters(current => ({ ...current, team: current.team === undefined ? 'all' : undefined }))}>
            {S.flow.view.withTeam}{teamCount > 0 && <span className="opacity-70" data-team-count="">{teamCount}</span>}
          </Button>
          {filters.team !== undefined && (
            <div role="group" aria-label={S.flow.view.teamKind} className="flex gap-1">
              {TEAM_KINDS.map(kind => (
                <Button key={kind} type="button" size="sm" variant={filters.team === kind ? 'secondary' : 'ghost'} data-team-kind={kind} aria-pressed={filters.team === kind}
                  onClick={() => setFilters(current => ({ ...current, team: kind }))}>{S.flow.view.teamKinds[kind]}</Button>
              ))}
            </div>
          )}
          <DisplayMenu display={display} onChange={next => { setDisplay(next); if (next.sort !== display.sort) onSortChange?.(next.sort); }} />
          {views !== undefined && (
            <ViewsMenu control={views} current={viewSettings(display, filters)} selected={viewId} onSelect={view => {
              setViewId(view.id);
              if (!('settings' in view)) return;
              const next = fromSettings(view.settings);
              setFilters(next.filters);
              setDisplay(next.display);
              onSortChange?.(next.display.sort);
            }} />
          )}
        </div>
      )}
      {!unread && metric !== undefined && (
        <div className="flex flex-wrap items-center gap-1.5" data-metric-filter="">
          <Button type="button" size="sm" variant="secondary" data-back-to-overview="" onClick={metric.back}><ChevronLeft aria-hidden="true" />{S.flow.overview.back}</Button>
          <span className="inline-flex items-center gap-1 rounded-full bg-foreground/10 px-2.5 py-0.5 text-xs">
            {metric.label}
            <button type="button" className="inline-flex" aria-label={S.flow.view.remove(metric.label)} title={S.flow.view.remove(metric.label)} onClick={metric.clear}><X className="size-3" aria-hidden="true" /></button>
          </span>
          <span className="text-xs text-muted-foreground" data-metric-count="">{S.flow.view.shown(filtered.length, live.length)}</span>
        </div>
      )}
      {bulk !== undefined && selection.ids.length > 0 && (
        <BulkBar ids={selection.ids} tasks={live} control={bulk} onClear={() => setSelection(NO_SELECTION)}
          onDeselect={ids => setSelection(current => keepVisible(current, order.current.filter(id => !ids.includes(id))))} />
      )}
    </div>
    <div className="relative flex min-h-0 flex-1">
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-(--space-3)">
      {unread
        ? status === 'loading' && <p className="text-sm text-muted-foreground">{S.flow.loading}</p>
        : display.layout === 'table' ? (
          <FlowTable bridge={bridge} projectPath={projectPath} tasks={FLOW_COLUMNS.flatMap(column => columns[column])} today={today}
            empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn.backlog} actions={taskActions} ruleFor={ruleFor} selected={chosen} />
        ) : laneRows !== 'none' ? (
          <FlowLanes lanes={lanes} laneOf={task => laneOf(task, laneRows, lanes)} byPriority={laneRows === 'priority'} columns={columns} renderCard={renderCard} rules={rules} top={suggestions} onAdd={onAdd}
            empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn.backlog} dropPath={dropPath} dragged={dragged} countOf={countOf} />
        ) : (
          <div className="scrollbar-sleek flex min-h-0 flex-1 gap-3 overflow-x-auto" data-flow-board="">
            {FLOW_COLUMNS.map(column => (
              <FlowColumn key={column} title={S.board.columns[column === 'in-progress' ? 'inProgress' : column]}
                empty={hasFilters(filters) ? S.flow.view.noMatch : S.flow.emptyColumn[column]}
                tasks={columns[column]} renderCard={renderCard} count={countOf(column)} rules={rules?.[column]} top={column === 'backlog' ? suggestions : undefined}
                onAdd={onAdd === undefined || column !== 'backlog' ? undefined : () => onAdd(column)} dragged={dragged}
                drop={dropPath === undefined ? undefined : { kind: 'flow-column', projectPath: dropPath, column }} />
            ))}
          </div>
        )}
    </div>
    {/* Панель поверх колонок на время переноса прячется: иначе карточка падает в колонку, которой не видно. */}
    <div className={dragged === null ? 'contents' : 'contents @max-[900px]:[&>[data-task-panel]]:invisible'}>{panel}</div>
    </div>
    <div aria-live="polite" className="sr-only" data-flow-announce="">{announced}</div>
    {drag !== undefined && <FlowDrag control={drag} tasks={tasks} orderOf={orderOf} onDragged={setDragged} />}
    </div>
  );
}
