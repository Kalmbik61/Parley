/** Фильтр и порядок задач доски и таблицы (этап 6, 6.5а). Чистые функции. */
import type { TaskPriority } from '@parley/core';
import type { FlowTask } from './task-model.js';

export interface FlowFilters {
  priorities: readonly TaskPriority[];
  /** Любая из меток. */
  labelIds: readonly string[];
  /** `null` — любой; `nobody`, `agent:<stem>` или `owner:<taken>`. */
  who: string | null;
  query: string;
  goalId?: string | null | undefined;
  cycleId?: string | null | undefined;
  /** Вид «With a team»: только задачи команды, все или одного рода. В сохранённый вид не входит. */
  team?: TeamKind | undefined;
}

export type TeamKind = 'all' | 'change' | 'analysis';
export const TEAM_KINDS: readonly TeamKind[] = ['all', 'change', 'analysis'];

/** Род задачи, которую ведёт команда; null — сейчас она не у команды и ею не сделана. */
export function teamKind(task: FlowTask): Exclude<TeamKind, 'all'> | null {
  const { column, execution: { flow, proposal } } = task;
  // Маршрут отдаёт хост с анализом (7.9б); без него всё — изменения.
  const route = (task.execution as { route?: string }).route;
  const team = (flow !== undefined && flow.state !== 'released') || (column === 'done' && (flow !== undefined || route !== undefined))
    || (column === 'backlog' && proposal !== undefined);
  return !team ? null : route === 'analysis' ? 'analysis' : 'change';
}

export const NO_FILTERS: FlowFilters = { priorities: [], labelIds: [], who: null, query: '' };

export type FlowSort = 'manual' | 'priority' | 'due';

/** Что показывает карточка сверх номера и названия. */
export interface CardFields { priority: boolean; due: boolean; agent: boolean; result: boolean; goal: boolean; cycle: boolean }

export type FlowLayout = 'board' | 'table';

/** Полосы доски поперёк колонок. */
export type FlowRows = 'none' | 'priority' | 'goal' | 'cycle';

export interface FlowDisplay { layout: FlowLayout; rows: FlowRows; sort: FlowSort; fields: CardFields }

export const DEFAULT_DISPLAY: FlowDisplay = { layout: 'board', rows: 'none', sort: 'manual', fields: { priority: true, due: true, agent: true, result: true, goal: true, cycle: true } };

export const PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'medium', 'low', 'none'];

/** Кто делает задачу: агент её запуска и сессия или комната-владелец. */
export interface TaskWho { agent?: string | undefined; owner?: string | undefined }

export const hasFilters = (filters: FlowFilters): boolean =>
  filters.priorities.length > 0 || filters.labelIds.length > 0 || filters.who !== null || filters.query.trim() !== '' || filters.goalId != null || filters.cycleId != null || filters.team !== undefined;

export function filterTasks(tasks: readonly FlowTask[], filters: FlowFilters, whoOf: (task: FlowTask) => TaskWho): FlowTask[] {
  const query = filters.query.trim().toLowerCase();
  return tasks.filter(task => {
    if (filters.priorities.length > 0 && !filters.priorities.includes(task.priority)) return false;
    if (filters.labelIds.length > 0 && !filters.labelIds.some(label => task.labelIds.includes(label))) return false;
    if (filters.goalId != null && task.goalId !== filters.goalId) return false;
    if (filters.cycleId != null && task.cycleId !== filters.cycleId) return false;
    if (filters.team !== undefined) {
      const kind = teamKind(task);
      if (kind === null || (filters.team !== 'all' && kind !== filters.team)) return false;
    }
    if (query !== '' && !`${task.number} ${task.title}`.toLowerCase().includes(query)) return false;
    if (filters.who === null) return true;
    const who = whoOf(task);
    if (filters.who === 'nobody') return who.agent === undefined && who.owner === undefined;
    return filters.who === `agent:${who.agent}` || filters.who === `owner:${who.owner}`;
  });
}

const rank = (task: FlowTask): number => PRIORITIES.indexOf(task.priority);

/** Полоса доски. У цели и цикла пустой ключ — «без цели» и «без цикла». */
export interface FlowLane { key: string; name: string }

/** В какой полосе стоит задача; цель или цикл, которых в списке нет, идут к пустым. */
export function laneOf(task: FlowTask, rows: FlowRows, lanes: readonly FlowLane[]): string {
  if (rows === 'priority') return task.priority;
  const id = (rows === 'goal' ? task.goalId : task.cycleId) ?? '';
  return lanes.some(lane => lane.key === id) ? id : '';
}

/** Порядок внутри колонки; при равенстве остаётся ручной. */
export function sortColumn(column: readonly FlowTask[], sort: FlowSort): readonly FlowTask[] {
  if (sort === 'manual') return column;
  return [...column].sort((a, b) => (sort === 'priority' ? rank(a) - rank(b) : (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999')));
}

/**
 * Соседи для `tasks.move`, когда часть колонки скрыта фильтром: задачу ставят перед видимой `before` (или в конец),
 * а соседи берутся из полного порядка — скрытые карточки не перескакивают.
 */
export function moveNeighbours(full: readonly FlowTask[], movedId: string, before: string | null): { previousTaskId?: string; nextTaskId?: string } {
  const column = full.filter(task => task.id !== movedId);
  const at = before === null ? column.length : column.findIndex(task => task.id === before);
  const index = at < 0 ? column.length : at;
  const previous = column[index - 1]?.id;
  const next = column[index]?.id;
  return { ...(previous === undefined ? {} : { previousTaskId: previous }), ...(next === undefined ? {} : { nextTaskId: next }) };
}
