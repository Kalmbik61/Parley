/**
 * Колонка доски Flow: рисуются только видимые карточки, их высота меряется. Карточка с фокусом остаётся в разметке,
 * даже если обновление данных унесло её за край.
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { Plus } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { ColumnRuleMenu, ColumnRuleStrips, type RuleControl } from '../board/BoardColumn.js';
import type { FlowTask } from './task-model.js';

interface FlowColumnProps {
  title: string;
  empty: string;
  tasks: readonly FlowTask[];
  renderCard(task: FlowTask): ReactNode;
  rules?: readonly RuleControl[] | undefined;
  top?: ReactNode;
  onAdd?: (() => void) | undefined;
}

const ESTIMATE_PX = 104;
const GAP_PX = 8;
/** До первого замера списка: сколько карточек нарисовать сразу. */
const INITIAL_RECT = { width: 264, height: 640 };

export function FlowColumn({ title, empty, tasks, renderCard, rules = [], top, onAdd }: FlowColumnProps): JSX.Element {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const focused = useRef<string | null>(null);
  const virtualizer = useVirtualizer({
    count: tasks.length,
    getScrollElement: () => scroller,
    estimateSize: () => ESTIMATE_PX,
    getItemKey: index => tasks[index]?.id ?? index,
    initialRect: INITIAL_RECT,
    gap: GAP_PX,
    overscan: 4,
    rangeExtractor: useCallback((range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const visible = defaultRangeExtractor(range);
      const index = focused.current === null ? -1 : tasks.findIndex(task => task.id === focused.current);
      return index < 0 || visible.includes(index) ? visible : [...visible, index].sort((a, b) => a - b);
    }, [tasks]),
  });
  return (
    <section aria-label={title} data-flow-column="" className="flex min-h-0 min-w-0 flex-[1_0_264px] flex-col gap-2 @max-[560px]:flex-[0_0_85%]">
      <div className="flex min-h-6 items-center gap-1 px-1">
        <h3 className="flex min-w-0 flex-1 items-baseline gap-1.5 text-sm font-medium">
          <span className="truncate">{title}</span>
          <span className="text-xs text-muted-foreground" data-flow-count="">{tasks.length}</span>
        </h3>
        <ColumnRuleMenu title={title} rules={rules} />
        {onAdd !== undefined && (
          <button type="button" aria-label={S.flow.add(title)} title={S.flow.add(title)} onClick={onAdd}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10">
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <ColumnRuleStrips rules={rules} />
      {top}
      {tasks.length === 0 && <p className="px-1 text-xs text-muted-foreground">{empty}</p>}
      <div ref={setScroller} data-flow-scroll="" className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto"
        onFocus={event => { focused.current = (event.target as HTMLElement).closest<HTMLElement>('[data-flow-item]')?.dataset['flowItem'] ?? null; }}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) focused.current = null; }}>
        <ul className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map(row => {
            const task = tasks[row.index]!;
            return (
              <li key={row.key} ref={virtualizer.measureElement} data-index={row.index} data-flow-item={task.id}
                className="absolute left-0 top-0 w-full" style={{ transform: `translateY(${row.start}px)` }}>
                {renderCard(task)}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
