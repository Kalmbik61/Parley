/** Доска Flow: четыре колонки по задачам из стора. Данные и записи даёт вызывающий. */
import { useCallback, useMemo, type ReactNode } from 'react';
import type { TaskColumn } from '@parley/core';
import { S } from '../../shared/strings.js';
import type { RuleControl } from '../board/BoardColumn.js';
import type { BoardBridge } from '../board/board-store.js';
import { Button } from '../ui/button.js';
import { FlowColumn } from './FlowColumn.js';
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
}

export function FlowBoard({ bridge, projectPath, tasks, status, offline = false, today, onRefresh, actions, rules, ruleFor, suggestions, onAdd, panel }: FlowBoardProps): JSX.Element {
  const columns = useMemo(() => tasksByColumn(tasks), [tasks]);
  const renderCard = useCallback((task: FlowTask) => (
    <TaskCard bridge={bridge} projectPath={projectPath} task={task} today={today} actions={actions} rule={ruleFor?.(task)} />
  ), [bridge, projectPath, today, actions, ruleFor]);
  const problem = status === 'stale' ? S.flow.stale : status === 'error' ? S.flow.failed : offline ? S.flow.offline : null;
  // Пока первого списка нет, пустые колонки утверждали бы, что задач нет.
  const unread = tasks.length === 0 && status !== 'ready';
  return (
    <div className="@container relative flex h-full min-h-0">
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-(--space-3)">
      {problem !== null && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{problem}</span>
          <Button type="button" size="sm" onClick={onRefresh}>{S.board.refresh}</Button>
        </div>
      )}
      {unread
        ? status === 'loading' && <p className="text-sm text-muted-foreground">{S.flow.loading}</p>
        : (
          <div className="scrollbar-sleek flex min-h-0 flex-1 gap-3 overflow-x-auto" data-flow-board="">
            {FLOW_COLUMNS.map(column => (
              <FlowColumn key={column} title={S.board.columns[column === 'in-progress' ? 'inProgress' : column]} empty={S.flow.emptyColumn[column]}
                tasks={columns[column]} renderCard={renderCard} rules={rules?.[column]} top={column === 'backlog' ? suggestions : undefined}
                onAdd={onAdd === undefined ? undefined : () => onAdd(column)} />
            ))}
          </div>
        )}
    </div>
    {panel}
    </div>
  );
}
