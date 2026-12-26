/** Сохранённые виды доски, мягкие лимиты колонок (доска, Х10) и порог застоя (8.4г). Меняет их только человек: ключ команды, версия, событие. */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import { requireHuman, runTaskCommand, type TaskCommand, type TaskCommandTx } from './task-commands.js';
import type { TaskColumn, TaskPriority } from './task-model.js';
import { TaskStoreError } from './task-store.js';

/** Что вид помнит. Удалённая метка в `labelIds` остаётся: окно показывает такой фильтр недоступным, а не прячет задачи молча. */
export interface TaskViewSettings {
  layout: 'board' | 'table';
  rows: 'none' | 'priority' | 'goal' | 'cycle';
  sort: 'manual' | 'priority' | 'due';
  /** Состав карточки: поле → показывать ли. */
  fields: Record<string, boolean>;
  filters: { priorities: TaskPriority[]; labelIds: string[]; who: string | null; query: string; goalId?: string | null | undefined; cycleId?: string | null | undefined };
}
export interface TaskView { id: string; name: string; version: number; settings: TaskViewSettings }
/** Лимит ничего не запрещает, окно только предупреждает; null — лимита нет. */
export type TaskColumnLimits = Record<TaskColumn, number | null>;
/** Настройки Flow проекта (план, §7.8). Действуют на новые разборы; идущие задачи не трогают. */
export interface TaskFlowSettings {
  /** Агент, который ведёт разбор; null — выбирает Оркестратор. */
  lead: string | null;
  /** Вендор и модель самого Оркестратора; null — как у первого готового агента. */
  provider: string | null;
  model: string | null;
  /** Каких вендоров Оркестратору предлагать; null — всех доступных. */
  vendors: string[] | null;
  /** Команда ждёт Start; false — начинает сразу после разбора. */
  checkBeforeStart: boolean;
  /** Человек утверждает план до работы. */
  approvePlan: boolean;
  /** Обсудить перед планом (маршрут `analysis-change`). Переключателя в окне нет, пока маршрут закрыт. */
  discussBeforePlan: boolean;
}
export const DEFAULT_FLOW_SETTINGS: TaskFlowSettings = { lead: null, provider: null, model: null, vendors: null, checkBeforeStart: true, approvePlan: false, discussBeforePlan: false };
export interface TaskViews { views: TaskView[]; limits: TaskColumnLimits; stallHours: number; flow: TaskFlowSettings }
export interface TaskViewsResult extends TaskViews { projectId: string; seq: number }

/** Видов в проекте не больше этого: список читается целиком. */
const VIEWS_MAX = 100;
const LIMIT_MAX = 9999;
/** Тридцать дней; тот же предел держит схема. */
const STALL_MAX = 720;

const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');

/** Виды в порядке создания, лимиты всех колонок и порог застоя. */
export function readTaskViews(db: DatabaseSync, projectId: string): TaskViews {
  const limits: TaskColumnLimits = { backlog: null, 'in-progress': null, review: null, done: null };
  for (const row of sql(db, 'SELECT board_column, soft_limit FROM task_columns WHERE project_id = ? AND soft_limit IS NOT NULL').all(projectId)) {
    limits[row['board_column'] as TaskColumn] = Number(row['soft_limit']);
  }
  const views = sql(db, 'SELECT id, name, version, settings_json FROM task_views WHERE project_id = ? ORDER BY position, id').all(projectId)
    .map((row) => ({ id: String(row['id']), name: String(row['name']), version: Number(row['version']), settings: JSON.parse(String(row['settings_json'])) as TaskViewSettings }));
  const project = sql(db, 'SELECT stall_hours, flow_settings FROM task_projects WHERE id = ?').get(projectId)!;
  const stored = project['flow_settings'] === null ? {} : JSON.parse(String(project['flow_settings'])) as Partial<TaskFlowSettings>;
  return { views, limits, stallHours: Number(project['stall_hours']), flow: { ...DEFAULT_FLOW_SETTINGS, ...stored } };
}

/** Один порядок ключей: настройки сравниваются строкой. */
const flowKey = ({ lead, provider, model, vendors, checkBeforeStart, approvePlan, discussBeforePlan }: TaskFlowSettings): string =>
  JSON.stringify({ lead, provider, model, vendors: vendors && [...vendors].sort(), checkBeforeStart, approvePlan, discussBeforePlan });

/** `change` возвращает данные события или null, если менять нечего. */
async function edit(db: DatabaseSync, command: TaskCommand, input: object, change: (tx: TaskCommandTx) => Record<string, unknown> | null): Promise<TaskViewsResult> {
  requireHuman(command);
  return runTaskCommand(db, command, input, (tx) => {
    const data = change(tx);
    return { projectId: tx.project.id, seq: data === null ? tx.project.seq : tx.event({ kind: 'updated', data }), ...readTaskViews(db, tx.project.id) };
  });
}

function viewName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > 64 || /[\r\n\0]/.test(trimmed)) throw invalid();
  return trimmed;
}

function requireView(db: DatabaseSync, projectId: string, viewId: string, version: number): TaskView {
  const view = readTaskViews(db, projectId).views.find((one) => one.id === viewId);
  if (!view) throw new TaskStoreError('task-not-found');
  if (view.version !== version) throw new TaskStoreError('task-conflict');
  return view;
}

export async function createTaskView(db: DatabaseSync, command: TaskCommand, fields: { name: string; settings: TaskViewSettings }): Promise<TaskViewsResult> {
  const name = viewName(fields.name);
  const { settings } = fields;
  return edit(db, command, { op: 'view-create', name, settings }, (tx) => {
    if (readTaskViews(db, tx.project.id).views.length >= VIEWS_MAX) throw invalid();
    const view: TaskView = { id: randomUUID(), name, version: 1, settings };
    sql(db, `INSERT INTO task_views (id, project_id, name, position, settings_json, version, created_at, updated_at)
      SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, 1, ?, ? FROM task_views WHERE project_id = ?`)
      .run(view.id, tx.project.id, name, JSON.stringify(settings), tx.at, tx.at, tx.project.id);
    return { after: { view } };
  });
}

export async function updateTaskView(db: DatabaseSync, command: TaskCommand, { viewId, version }: { viewId: string; version: number },
  patch: { name?: string | undefined; settings?: TaskViewSettings | undefined }): Promise<TaskViewsResult> {
  const name = patch.name === undefined ? undefined : viewName(patch.name);
  const { settings } = patch;
  if (name === undefined && settings === undefined) throw invalid();
  return edit(db, command, { op: 'view-update', viewId, version, name, settings }, (tx) => {
    const before = requireView(db, tx.project.id, viewId, version);
    const view: TaskView = { ...before, name: name ?? before.name, settings: settings ?? before.settings, version: version + 1 };
    sql(db, 'UPDATE task_views SET name = ?, settings_json = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(view.name, JSON.stringify(view.settings), view.version, tx.at, viewId);
    return { before: { view: before }, after: { view } };
  });
}

export async function removeTaskView(db: DatabaseSync, command: TaskCommand, { viewId, version }: { viewId: string; version: number }): Promise<TaskViewsResult> {
  return edit(db, command, { op: 'view-remove', viewId, version }, (tx) => {
    const view = requireView(db, tx.project.id, viewId, version);
    sql(db, 'DELETE FROM task_views WHERE id = ?').run(viewId);
    return { removed: { view } };
  });
}

/**
 * Лимит колонки. `previous` — лимит, который видел человек: его успели сменить — `task-conflict`. Версия порядка здесь не
 * подходит: её двигает каждый перенос.
 */
export async function setColumnLimit(db: DatabaseSync, command: TaskCommand, column: TaskColumn,
  { limit, previous }: { limit: number | null; previous: number | null }): Promise<TaskViewsResult> {
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX)) throw invalid();
  return edit(db, command, { op: 'column-limit', column, limit, previous }, (tx) => {
    if (readTaskViews(db, tx.project.id).limits[column] !== previous) throw new TaskStoreError('task-conflict');
    if (limit === previous) return null;
    sql(db, `INSERT INTO task_columns (project_id, board_column, order_version, soft_limit) VALUES (?, ?, 0, ?)
      ON CONFLICT (project_id, board_column) DO UPDATE SET soft_limit = excluded.soft_limit`).run(tx.project.id, column, limit);
    return { before: { column, limit: previous }, after: { column, limit } };
  });
}

/** Порог застоя проекта в часах и настройки Flow. `previous*` — значения, которые видел человек, как у лимита колонки. */
export async function setTaskSettings(db: DatabaseSync, command: TaskCommand,
  { stallHours, previous, flow, previousFlow }: { stallHours: number; previous: number; flow?: TaskFlowSettings | undefined; previousFlow?: TaskFlowSettings | undefined }): Promise<TaskViewsResult> {
  if (!Number.isInteger(stallHours) || stallHours < 1 || stallHours > STALL_MAX) throw invalid();
  if ((flow === undefined) !== (previousFlow === undefined)) throw invalid();
  return edit(db, command, { op: 'settings', stallHours, previous, ...(flow === undefined ? {} : { flow, previousFlow }) }, (tx) => {
    const now = readTaskViews(db, tx.project.id);
    if (now.stallHours !== previous || (previousFlow !== undefined && flowKey(now.flow) !== flowKey(previousFlow))) throw new TaskStoreError('task-conflict');
    const changed = flow !== undefined && flowKey(flow) !== flowKey(now.flow);
    if (stallHours === previous && !changed) return null;
    sql(db, 'UPDATE task_projects SET stall_hours = ? WHERE id = ?').run(stallHours, tx.project.id);
    if (changed) sql(db, 'UPDATE task_projects SET flow_settings = ? WHERE id = ?').run(flowKey(flow), tx.project.id);
    return { before: { stallHours: previous, ...(changed ? { flow: now.flow } : {}) }, after: { stallHours, ...(changed ? { flow } : {}) } };
  });
}
