/**
 * Доска полосами по приоритету (Display → Rows): одна вертикальная прокрутка на всё, заголовки колонок закреплены сверху.
 * У каждой ячейки полосы свой виртуализатор поверх общего прокручиваемого элемента (`scrollMargin`); в разметке только
 * карточки из окна прокрутки. `data-lane-priority` понадобится переносу между полосами (6.3б).
 */
import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useDroppable } from '@dnd-kit/core';
import { Plus } from 'lucide-react';
import type { TaskColumn } from '@parley/core';
import { S } from '../../shared/strings.js';
import { ColumnRuleMenu, ColumnRuleStrips, type RuleControl } from '../board/BoardColumn.js';
import type { FlowLane } from './filters.js';
import { FLOW_COLUMNS, type FlowTask, type TasksByColumn } from './task-model.js';
import { useKeptFocus } from './use-kept-focus.js';
import type { FlowColumnDrop } from './FlowDrag.js';
import { laidOut } from './laid-out.js';

const ESTIMATE_PX = 104;
const GAP_PX = 8;
/** Запас нарисованного за краями окна; шаг перерисовки по прокрутке меньше него. */
const SLACK_PX = 300;
const STEP_PX = 100;
const FALLBACK_HEIGHT = 640;

const row = 'flex gap-3';
const cellSize = 'min-w-0 flex-[1_0_264px] @max-[560px]:flex-[0_0_85%]';

function LaneCell({ id, scroller, offset, tasks, label, renderCard, drop, dragged }: {
  /** Колонка и полоса: цель броска у каждой ячейки своя. */
  id: string;
  scroller: HTMLDivElement | null; offset: number; tasks: readonly FlowTask[]; label: string; renderCard(task: FlowTask): ReactNode;
  drop: FlowColumnDrop | undefined; dragged: string | null;
}): JSX.Element {
  const [list, setList] = useState<HTMLUListElement | null>(null);
  const [margin, setMargin] = useState(0);
  const focus = useKeptFocus(tasks, list, dragged);
  const dropId = `flow-column\u0001${id}`;
  const { setNodeRef } = useDroppable({ id: dropId, data: drop as unknown as Record<string, unknown>, disabled: drop === undefined });
  const setNode = useCallback((node: HTMLUListElement | null) => { setList(node); setNodeRef(node); }, [setNodeRef]);
  // Место ячейки меняется, когда меряются карточки выше: сверяем после каждой перерисовки.
  useLayoutEffect(() => {
    if (list === null || scroller === null) return;
    const next = Math.round(list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    if (next !== margin) setMargin(next);
  });
  const virtualizer = useVirtualizer({
    count: tasks.length,
    getScrollElement: () => scroller,
    estimateSize: () => ESTIMATE_PX,
    measureElement: laidOut(ESTIMATE_PX),
    getItemKey: index => tasks[index]?.id ?? index,
    initialRect: { width: 264, height: FALLBACK_HEIGHT },
    scrollMargin: margin,
    gap: GAP_PX,
    overscan: 2,
    rangeExtractor: range => {
      const visible = defaultRangeExtractor(range);
      const kept = focus.keptIndex();
      return kept < 0 || visible.includes(kept) ? visible : [...visible, kept].sort((a, b) => a - b);
    },
  });
  const height = scroller?.clientHeight || FALLBACK_HEIGHT;
  const kept = focus.keptIndex();
  // Ячейка за краем окна не рисует ничего: иначе двадцать ячеек держали бы по нескольку карточек каждая.
  const items = virtualizer.getVirtualItems()
    .filter(item => item.index === kept || (item.end >= offset - SLACK_PX && item.start <= offset + height + SLACK_PX));
  return (
    <ul ref={setNode} data-flow-drop={dropId} aria-label={label} className={`relative min-h-10 ${cellSize}`} style={{ height: virtualizer.getTotalSize() }}
      onFocus={focus.onFocus} onBlur={focus.onBlur}>
      {items.map(item => {
        const task = tasks[item.index]!;
        return (
          <li key={item.key} ref={virtualizer.measureElement} data-index={item.index} data-flow-item={task.id}
            aria-setsize={tasks.length} aria-posinset={item.index + 1}
            className="absolute left-0 top-0 w-full" style={{ transform: `translateY(${item.start - margin}px)` }}>
            {renderCard(task)}
          </li>
        );
      })}
    </ul>
  );
}

export function FlowLanes({ lanes: all, laneOf, byPriority, columns, renderCard, rules, top, onAdd, empty, dropPath, dragged = null, countOf }: {
  lanes: readonly FlowLane[];
  laneOf(task: FlowTask): string;
  /** Бросок в другую полосу меняет приоритет; полосы цели и цикла бросок не меняет. */
  byPriority: boolean;
  columns: TasksByColumn;
  renderCard(task: FlowTask): ReactNode;
  rules?: Partial<Record<TaskColumn, readonly RuleControl[]>> | undefined;
  /** Полоса предложений: в полосах она стоит над первой полосой. */
  top?: ReactNode;
  onAdd?: ((column: TaskColumn) => void) | undefined;
  /** Что написать, когда задач нет совсем. */
  empty: string;
  /** Путь проекта для бросков; без него карточки не принимаются. */
  dropPath?: string | undefined;
  dragged?: string | null | undefined;
  countOf?: ((column: TaskColumn) => ReactNode) | undefined;
}): JSX.Element {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [offset, setOffset] = useState(0);
  const [, setSize] = useState(0);
  // Полоса выше выросла — ячейки ниже сдвинулись и должны перемерить своё место.
  useEffect(() => {
    if (content === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setSize(Math.round(entries[0]?.contentRect.height ?? 0)));
    observer.observe(content);
    return () => observer.disconnect();
  }, [content]);
  const title = (column: TaskColumn): string => S.board.columns[column === 'in-progress' ? 'inProgress' : column];
  const lanes = all.map(lane => ({
    ...lane,
    cells: Object.fromEntries(FLOW_COLUMNS.map(column => [column, columns[column].filter(task => laneOf(task) === lane.key)])) as TasksByColumn,
  })).filter(lane => FLOW_COLUMNS.some(column => lane.cells[column].length > 0));
  const onScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    setOffset(Math.floor(event.currentTarget.scrollTop / STEP_PX) * STEP_PX);
  }, []);
  return (
    <div ref={setScroller} data-flow-board="" data-flow-lanes="" className="scrollbar-sleek min-h-0 flex-1 overflow-auto" onScroll={onScroll}>
      <div className={`sticky top-0 z-10 bg-background pb-2 ${row}`}>
        {FLOW_COLUMNS.map(column => (
          <div key={column} className={`flex flex-col gap-2 ${cellSize}`}>
            <div className="flex min-h-6 items-center gap-1 px-1">
              <h3 className="flex min-w-0 flex-1 items-baseline gap-1.5 text-sm font-medium">
                <span className="truncate">{title(column)}</span>
                {countOf?.(column) ?? <span className="text-xs text-muted-foreground" data-flow-count="">{columns[column].length}</span>}
              </h3>
              <ColumnRuleMenu title={title(column)} rules={rules?.[column] ?? []} />
              {onAdd !== undefined && column === 'backlog' && (
                <button type="button" aria-label={S.flow.add(title(column))} title={S.flow.add(title(column))} onClick={() => onAdd(column)}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10">
                  <Plus className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <ColumnRuleStrips rules={rules?.[column] ?? []} />
          </div>
        ))}
      </div>
      <div ref={setContent} className="flex flex-col gap-3">
        {top !== undefined && (
          // Пустые ячейки держат ширину: полоса предложений остаётся над Backlog.
          <div className={row}>{FLOW_COLUMNS.map(column => <div key={column} className={`flex flex-col [&>section]:max-h-none ${cellSize}`}>{column === 'backlog' && top}</div>)}</div>
        )}
        {lanes.map(lane => (
          <section key={lane.key} aria-label={lane.name} data-lane={lane.key} data-lane-priority={byPriority ? lane.key : undefined} className="flex flex-col gap-2">
            <h4 className="sticky left-0 flex items-baseline gap-1.5 self-start px-1 text-xs font-medium">
              {lane.name}
              <span className="text-muted-foreground" data-lane-count="">{FLOW_COLUMNS.reduce((sum, column) => sum + lane.cells[column].length, 0)}</span>
            </h4>
            <div className={row}>
              {FLOW_COLUMNS.map(column => (
                <LaneCell key={column} id={`${column}\u0001${lane.key}`} scroller={scroller} offset={offset} tasks={lane.cells[column]}
                  label={`${title(column)}, ${lane.name}`} renderCard={renderCard} dragged={dragged}
                  drop={dropPath === undefined ? undefined : { kind: 'flow-column', projectPath: dropPath, column, priority: byPriority ? lane.key as FlowTask['priority'] : undefined }} />
              ))}
            </div>
          </section>
        ))}
        {lanes.length === 0 && <p className="px-1 text-xs text-muted-foreground">{empty}</p>}
      </div>
    </div>
  );
}
