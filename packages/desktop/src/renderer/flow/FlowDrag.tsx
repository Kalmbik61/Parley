/**
 * Перетаскивание по доске: линия показывает место, полоса — последствие или причину запрета. Движение указателя
 * перерисовывает только этот слой. Запись — после броска; Esc отменяет (датчик dnd-kit).
 */
import { useState, type ReactNode } from 'react';
import { useDndMonitor, useDraggable, type DragMoveEvent } from '@dnd-kit/core';
import type { TaskColumn, TaskPriority } from '@parley/core';
import { dndId, dragItemOf } from '../layout/dnd.js';
import { dropBefore } from './drop-index.js';
import type { FlowTask } from './task-model.js';

export interface FlowColumnDrop { kind: 'flow-column'; projectPath: string; column: TaskColumn; priority?: TaskPriority | undefined }

export interface FlowDragPlan {
  /** Что произойдёт или почему нельзя. */
  text: string;
  allowed: boolean;
  /** Показывать линию места: в отсортированной колонке место не выбирают. */
  placed: boolean;
}

export interface FlowDragControl {
  /** Путь проекта, под которым карточки ищет остальное окно. */
  projectPath: string;
  plan(task: FlowTask, to: FlowColumnDrop): FlowDragPlan;
  drop(task: FlowTask, to: FlowColumnDrop, before: string | null): void | Promise<void>;
}

/**
 * Прокрутка при переносе карточки Flow: только у самого края (4 % ширины, а не 20 %) и медленнее обычной. Иначе доска
 * уезжает из-под указателя, и карточка попадает в соседнюю колонку. По вертикали зона прежняя.
 */
export const FLOW_AUTO_SCROLL = { threshold: { x: 0.04, y: 0.2 }, acceleration: 4 };

/** Обёртка карточки: сама карточка при перетаскивании не перерисовывается. */
export function DraggableTask({ task, projectPath, children }: { task: FlowTask; projectPath: string; children: ReactNode }): JSX.Element {
  const { setNodeRef, listeners, isDragging } = useDraggable({
    id: dndId.card(`${projectPath}\u0000${task.id}`),
    data: { item: { kind: 'card', projectPath, id: task.number, index: 0, title: task.title, flow: { taskId: task.id, column: task.column } } },
  });
  return (
    // Без `select-none` движение выделяет текст страницы, и следующее нажатие тащит выделение, а не карточку.
    <div ref={setNodeRef} className={`select-none [&_textarea]:select-text [&_input]:select-text ${isDragging ? 'opacity-50' : ''}`}
      onPointerDown={event => {
        // Выделение текста в замечании — не перетаскивание.
        if (!(event.target as HTMLElement).closest('input, textarea')) listeners?.['onPointerDown']?.(event);
      }}>
      {children}
    </div>
  );
}

export function FlowDrag({ control, tasks, orderOf, onDragged }: {
  control: FlowDragControl;
  tasks: readonly FlowTask[];
  /** Видимый порядок ячейки, куда целятся. */
  orderOf(to: FlowColumnDrop): readonly string[];
  onDragged(taskId: string | null): void;
}): JSX.Element {
  const [shown, setShown] = useState<(FlowDragPlan & { line: { left: number; top: number; width: number } | null }) | null>(null);
  const target = (event: DragMoveEvent): { task: FlowTask; to: FlowColumnDrop; before: string | null; line: { left: number; top: number; width: number } } | null => {
    const item = dragItemOf(event.active.data.current);
    const to = event.over?.data.current as FlowColumnDrop | undefined;
    const start = event.activatorEvent as PointerEvent;
    if (item?.kind !== 'card' || item.flow === undefined || to?.kind !== 'flow-column' || to.projectPath !== control.projectPath) return null;
    const task = tasks.find(row => row.id === item.flow!.taskId);
    const rect = event.over!.rect;
    if (task === undefined) return null;
    const node = document.querySelector<HTMLElement>(`[data-flow-drop="${event.over!.id}"]`);
    const rows = [...(node?.querySelectorAll<HTMLElement>('[data-flow-item]') ?? [])]
      .filter(row => row.dataset['flowItem'] !== task.id)
      .map(row => { const box = row.getBoundingClientRect(); return { id: row.dataset['flowItem']!, top: box.top, height: box.height, left: box.left, width: box.width }; });
    const before = dropBefore(start.clientY + event.delta.y, rows, orderOf(to).filter(id => id !== task.id));
    const next = rows.find(row => row.id === before);
    const last = rows.reduce<number>((bottom, row) => Math.max(bottom, row.top + row.height), rect.top);
    return { task, to, before, line: { left: next?.left ?? rect.left, width: next?.width ?? rect.width, top: next === undefined ? last : next.top - 4 } };
  };
  const show = (event: DragMoveEvent): void => {
    const found = target(event);
    if (found === null) { setShown(null); return; }
    const plan = control.plan(found.task, found.to);
    setShown({ ...plan, line: plan.allowed && plan.placed ? found.line : null });
  };
  const finish = (): void => { setShown(null); onDragged(null); };
  useDndMonitor({
    onDragStart: event => {
      const item = dragItemOf(event.active.data.current);
      if (item?.kind === 'card' && item.flow !== undefined) onDragged(item.flow.taskId);
    },
    onDragMove: show,
    onDragOver: show,
    onDragCancel: finish,
    onDragEnd: event => {
      const found = target(event);
      finish();
      if (found !== null && control.plan(found.task, found.to).allowed) control.drop(found.task, found.to, found.before);
    },
  });
  return (
    <>
      {shown?.line && (
        <div data-flow-line="" className="pointer-events-none fixed z-50 h-0.5 rounded-full bg-primary"
          style={{ left: shown.line.left, top: shown.line.top, width: shown.line.width }} />
      )}
      {shown !== null && (
        <div role="status" data-flow-consequence={shown.allowed ? 'allowed' : 'refused'}
          className={`pointer-events-none fixed bottom-10 left-1/2 z-50 -translate-x-1/2 rounded-full border bg-background px-3 py-1 text-xs shadow-lg ${shown.allowed ? 'border-border' : 'border-destructive text-destructive'}`}>
          {shown.text}
        </div>
      )}
    </>
  );
}
