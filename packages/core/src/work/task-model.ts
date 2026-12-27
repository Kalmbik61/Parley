/**
 * Карточка задачи (спецификация 2026-12-25, §2.1). Метки, связи, подзадачи и предложение команды отложены:
 * их добавят свои этапы вместе с таблицами.
 */
import type { BacklogState } from './board-card.js';

/** По убыванию. */
export const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type TaskColumn = BacklogState;
/** Слева направо, как на доске. */
export const TASK_COLUMNS = ['backlog', 'in-progress', 'review', 'done'] as const satisfies readonly TaskColumn[];
/** Приёмка; закрытие без приёмки результата агентов; ручное закрытие; прочитанный анализ. */
export type TaskCloseKind = 'accepted' | 'unaccepted' | 'manual' | 'analysis';

export interface Task {
  id: string;
  projectId: string;
  /** `b-NNN`, уникален в проекте и не переиспользуется. */
  number: string;
  title: string;
  description: string;
  section: string | null;
  author: string | null;
  workId: string | null;
  /** `YYYY-MM-DD` в часовом поясе проекта. */
  dueDate: string | null;
  priority: TaskPriority;
  column: TaskColumn;
  /** Место в колонке: целые с промежутками. */
  position: number;
  goalId: string | null;
  cycleId: string | null;
  cycleEnteredAt: string | null;
  criteriaVersion: number;
  lastWorkAt: string | null;
  closed: { at: string; kind: TaskCloseKind } | null;
  archivedAt: string | null;
  version: number;
  /** null — дата перенесённой задачи неизвестна. */
  createdAt: string | null;
  updatedAt: string;
}

export type NewTaskInput = Pick<Task, 'id' | 'projectId' | 'number' | 'title' | 'position'> &
  Partial<Pick<Task, 'description' | 'section' | 'author' | 'workId' | 'dueDate' | 'priority' | 'goalId'>> & { now: string };

/** Новая ручная задача: Backlog, приоритет none, без цикла. */
export function newTask({ now, ...input }: NewTaskInput): Task {
  return {
    description: '', section: null, author: null, workId: null, dueDate: null, priority: 'none', goalId: null, ...input,
    column: 'backlog', cycleId: null, cycleEnteredAt: null, criteriaVersion: 1, lastWorkAt: null,
    closed: null, archivedAt: null, version: 1, createdAt: now, updatedAt: now,
  };
}
