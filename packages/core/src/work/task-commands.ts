/**
 * Команды задач в базе (спецификация 2026-12-25, §3; этап 5, задача 5.3б.2). Одна команда — одна транзакция: проверки,
 * изменение, события журнала, квитанция и задания доставки фиксируются вместе. Процессы и письма вызывающий запускает
 * после возврата.
 */
import { readLabels, readTaskLabelIds, writeTaskLabelIds } from './task-extras-store.js';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { validateBacklogInput } from './backlog.js';
import { ALIVE_STATES } from './board-dispatch.js';
import { revokeFlowProposal } from './flow-effects.js';
import { readFlowAttempts, readFlowDecisions, readFlowRun, type FLOW_RUN_STATES, type FlowRoute, type FlowStage, type FlowWaitReason } from './flow-store.js';
import { sql } from './sql-statements.js';
import { isRoomArchived, isRoomClosed } from './rooms.js';
import { SharedStateError, WorkNotFoundError, readTransaction, viewMap, writeLocked } from './store.js';
import { appendTaskEvent, readSubmittedAt, taskProjectPath, type TaskEventInput } from './task-events.js';
import { changeCycle, goalExists, leaveClosedCycle, requireGoal, requireOpenCycle } from './task-cycles.js';
import { TASK_COLUMNS, TASK_PRIORITIES, newTask, type Task, type TaskColumn } from './task-model.js';
import { decideTaskMove, placeTask, type TaskMoveDecision, type TaskMoveRequirement, type TaskPlacement } from './task-move.js';
import {
  TaskStoreError, allocateTaskNumber, bumpColumnOrder, columnOrderVersion, columnSlots, deleteTask, knownTaskProject, readLastRun, readOpenRun, readOpenRuns,
  readRun, readTask, readTaskByNumber, readTaskProject, saveTask, type TaskProject, type TaskRun,
} from './task-store.js';
import { moveTaskExtras } from './task-extras-store.js';
import type { RoomPlan } from './types.js';

/** Автор команд человека. Остальные авторы — агенты и правила. */
export const TASK_HUMAN = 'human';
/** Сам хост: диспетчер доски, расписания, восстановление. */
export const TASK_SYSTEM = 'system';

export interface TaskCommand {
  projectId: string;
  /** Ключ повтора: уникален у автора в проекте. */
  commandId: string;
  /** Проверенная хостом личность, а не поле запроса. */
  actor: string;
  /** Поколение записи, с которым хост открыл проект. */
  generation: number;
}
/** Карточка и версия, которую видел автор. */
export interface TaskChange { taskId: string; version: number }
export interface TaskFields {
  title: string; description?: string | undefined; section?: string | null | undefined; priority?: Task['priority'] | undefined;
  dueDate?: string | null | undefined; workId?: string | null | undefined;
  goalId?: string | null | undefined; cycleId?: string | null | undefined;
}
export type TaskPatch = Partial<TaskFields>;
export interface TaskResult { projectId: string; seq: number; task: Task }
export type TaskSuggestionResult =
  | { projectId: string; seq: number; status: 'added'; taskId: string; number: string }
  /** Такое же предложение ещё ждёт решения. */
  | { projectId: string; seq: number; status: 'duplicate'; suggestionId: string };

/** Внешнее действие, которое нужно довести после фиксации; `key` не даёт выполнить его дважды. */
export interface TaskDelivery { key: string; target: string; payload: unknown }
export interface TaskCommandTx {
  project: TaskProject;
  /** Время команды. */
  at: string;
  actor: string;
  /** Событие этой команды; по умолчанию — в её проекте. Возвращает номер события. */
  event(event: Omit<TaskEventInput, 'projectId' | 'commandId' | 'commandIndex' | 'actor' | 'at'> & { projectId?: string }): number;
  deliver(delivery: TaskDelivery): void;
}
/** Тело команды. Обещание запрещено: транзакция закрывается, как только тело вернулось. */
export type TaskCommandBody<T> = ((tx: TaskCommandTx) => T) & (T extends PromiseLike<unknown> ? never : unknown);

const conflict = (): TaskStoreError => new TaskStoreError('task-conflict');
const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');

/** Отпечаток ввода: порядок ключей не важен, `undefined` равно отсутствию. */
const fingerprint = (input: unknown): string => createHash('sha256').update(JSON.stringify(input, (_key, value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value)).digest('hex');

function requireWritable(project: TaskProject, generation: number): void {
  if (project.mode !== 'db') throw new TaskStoreError('task-project-files', project.path);
  if (project.generation !== generation) throw conflict();
  // Папка исчезла: карточки проекта можно только читать.
  let available: boolean;
  try {
    available = statSync(project.path).isDirectory();
  } catch {
    available = false;
  }
  if (!available) throw new TaskStoreError('task-project-unavailable', project.path);
}

/**
 * Выполняет команду один раз. Повтор ключа тем же автором с тем же вводом возвращает прежний ответ, даже если версии или
 * поколение уже ушли вперёд; другой ввод — конфликт. Исключение тела откатывает всё. После возврата тела `tx` закрыт.
 */
export function runTaskCommand<T>(db: DatabaseSync, command: TaskCommand, input: object, body: TaskCommandBody<T>): Promise<T> {
  return writeLocked(db, () => applyTaskCommand(db, command, input, body));
}

/** Та же команда внутри уже открытой транзакции записи: фиксируется или откатывается вместе с ней (приём плана в `updateMap`). */
export function applyTaskCommand<T>(db: DatabaseSync, command: TaskCommand, input: object, body: TaskCommandBody<T>): T {
  const { projectId, commandId, actor } = command;
  const project = readTaskProject(db, projectId);
  const print = fingerprint(input);
  const receipt = sql(db, 'SELECT fingerprint, result_json FROM task_commands WHERE project_id = ? AND caller = ? AND command_id = ?')
    .get(projectId, actor, commandId);
  if (receipt) {
    if (receipt['fingerprint'] !== print) throw conflict();
    return JSON.parse(String(receipt['result_json'])) as T;
  }
  requireWritable(project, command.generation);
  // Свой ID, а не ключ автора: журнал различает команды только в пределах проекта, а перенос пишет и в чужой.
  const id = randomUUID();
  const at = new Date().toISOString();
  let commandIndex = 0;
  let open = true;
  const requireOpen = (): void => {
    if (!open) throw new Error('The task command has already finished');
  };
  const result = body({
    project, at, actor,
    event: (event) => {
      requireOpen();
      return appendTaskEvent(db, { projectId, ...event, commandId: id, commandIndex: commandIndex++, actor, at });
    },
    deliver: ({ key, target, payload }) => {
      requireOpen();
      sql(db, 'INSERT INTO task_outbox (project_id, effect_key, command_id, target, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(projectId, key, id, target, JSON.stringify(payload), at);
    },
  });
  open = false;
  if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
    // Продолжение тела упрётся в закрытый `tx`; его отказ уже никто не ждёт.
    void Promise.resolve(result).catch(() => undefined);
    throw new Error('A task command body must be synchronous');
  }
  sql(db, 'INSERT INTO task_commands (id, project_id, caller, command_id, fingerprint, result_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, projectId, actor, commandId, print, JSON.stringify(result), at);
  return result;
}

/** Команда уже выполнена: повтор вернёт прежний ответ и ничего не изменит. */
export const isTaskCommandDone = (db: DatabaseSync, { projectId, actor, commandId }: TaskCommand): boolean =>
  sql(db, 'SELECT 1 FROM task_commands WHERE project_id = ? AND caller = ? AND command_id = ?').get(projectId, actor, commandId) !== undefined;

/** Карточками напрямую управляет только человек; у агентов свои команды: предложить, взять, сдать. */
export function requireHuman(command: TaskCommand): void {
  if (command.actor !== TASK_HUMAN) throw new TaskStoreError('task-forbidden');
}

/** Команды, которые кроме человека выполняет и сам хост. Агенту они закрыты. */
export function requireHost(command: TaskCommand): void {
  if (![TASK_HUMAN, TASK_SYSTEM].includes(command.actor)) throw new TaskStoreError('task-forbidden');
}

async function humanCommand<T>(db: DatabaseSync, command: TaskCommand, input: object, body: TaskCommandBody<T>): Promise<T> {
  requireHuman(command);
  return runTaskCommand(db, command, input, body);
}

export function requireTask(db: DatabaseSync, projectId: string, change: TaskChange): Task {
  const task = readTask(db, projectId, change.taskId);
  if (!task) throw new TaskStoreError('task-not-found');
  if (task.version !== change.version) throw conflict();
  return task;
}

/** Настоящий день календаря `YYYY-MM-DD`. */
export const realDate = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> };
/** Проверяет и приводит поля к виду, в котором они хранятся; отсутствующие остаются отсутствующими. */
export function checkedFields<T extends TaskPatch>(fields: T): Defined<T> {
  const { title, description, section, priority, dueDate, workId, goalId, cycleId, ...unknown } = fields;
  try {
    validateBacklogInput({ title: title ?? 'x', ...(description === undefined ? {} : { details: description }), ...(section == null ? {} : { section }) });
  } catch {
    throw invalid();
  }
  if (Object.keys(unknown).length !== 0 || (priority !== undefined && !TASK_PRIORITIES.includes(priority)) ||
      (dueDate != null && !realDate(dueDate)) || (workId != null && !/^w-\d+$/.test(workId)) || goalId === '' || cycleId === '') throw invalid();
  const stored = {
    title: title?.trim(), description: description?.replace(/\r\n|\r/g, '\n'), section: section?.trim() ?? section, priority, dueDate, workId,
    goalId, cycleId,
  };
  return Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined)) as Defined<T>;
}

/** Цель и цикл, которые карточка получает заново. Чужие и завершённый цикл отклоняются. */
function requirePlanning(db: DatabaseSync, projectId: string, { goalId, cycleId }: Pick<TaskPatch, 'goalId' | 'cycleId'>): void {
  if (goalId != null) requireGoal(db, projectId, goalId);
  if (cycleId != null) requireOpenCycle(db, projectId, cycleId);
}

/** Место наверху колонки: новые карточки видны первыми, как на прежней доске. */
function topPosition(db: DatabaseSync, projectId: string, column: TaskColumn, taskId: string): number {
  const slots = columnSlots(db, projectId, column);
  return placeTask(slots, taskId, undefined, slots[0]?.id)!.position;
}

export function addTask(db: DatabaseSync, tx: TaskCommandTx, { cycleId = null, ...fields }: Defined<TaskFields> & { author?: string }, data?: Record<string, unknown>, newId?: string): TaskResult {
  const projectId = tx.project.id;
  requirePlanning(db, projectId, { goalId: fields.goalId, cycleId });
  const { id, number } = allocateTaskNumber(db, projectId, newId);
  const task = newTask({ ...fields, id, number, projectId, position: topPosition(db, projectId, 'backlog', id), now: tx.at });
  saveTask(db, task);
  bumpColumnOrder(db, projectId, task.column);
  const seq = tx.event({ kind: 'created', taskId: id, toColumn: task.column, ...(data === undefined ? {} : { data }) });
  if (cycleId === null) return { projectId, seq, task };
  // Вход в цикл — после создания: журнал читают по порядку.
  const member = changeCycle(tx, task, cycleId, 'edit');
  saveTask(db, member);
  return { projectId, seq: readTaskProject(db, projectId).seq, task: member };
}

/** Что создаётся вместе с задачей: `input` входит в отпечаток команды, `also` выполняется в её транзакции. */
export interface NewTaskParts { id?: string; input?: object; also?(tx: TaskCommandTx, task: Task): void }
/** Создаёт человек или хост: карточку запуска по расписанию никто не нажимал. */
export async function createTask(db: DatabaseSync, command: TaskCommand, fields: TaskFields, { id, input: parts, also }: NewTaskParts = {}): Promise<TaskResult> {
  requireHost(command);
  const input = checkedFields(fields);
  if (input.title === undefined) throw invalid();
  return runTaskCommand(db, command, { op: 'create', ...input, ...parts }, (tx) => {
    const result = addTask(db, tx, input, undefined, id);
    also?.(tx, result.task);
    return result;
  });
}

export async function updateTask(db: DatabaseSync, command: TaskCommand, change: TaskChange, patch: TaskPatch): Promise<TaskResult> {
  const input = checkedFields(patch);
  if (Object.keys(input).length === 0) throw invalid();
  const { taskId, version } = change;
  return humanCommand(db, command, { op: 'update', taskId, version, patch: input }, (tx) => applyPatch(db, tx, change, input));
}

/** Метки набора: каких добавить и каких снять; остальные метки карточки остаются. */
export interface TaskBulkPatch extends TaskPatch { addLabelIds?: readonly string[] | undefined; removeLabelIds?: readonly string[] | undefined }
interface LabelChange { add: readonly string[]; remove: readonly string[] }

/** Метки должны быть этого проекта и существовать: иначе не меняется ни одна карточка. */
function requireLabels(db: DatabaseSync, projectId: string, labelIds: readonly string[]): void {
  const known = new Set(readLabels(db, projectId).map((label) => label.id));
  if (labelIds.some((id) => !known.has(id))) throw new TaskStoreError('task-not-found');
}

function applyPatch(db: DatabaseSync, tx: TaskCommandTx, change: TaskChange, input: Defined<TaskPatch>, labels?: LabelChange): TaskResult {
  const projectId = tx.project.id;
  const task = requireTask(db, projectId, change);
  const names = (Object.keys(input) as (keyof TaskPatch)[]).filter((name) => input[name] !== task[name]);
  const held = labels === undefined ? [] : readTaskLabelIds(db, task.id);
  const wanted = labels === undefined ? [] : [...new Set([...held, ...labels.add])].filter((id) => !labels.remove.includes(id)).sort();
  const relabel = wanted.join() !== held.join();
  if (names.length === 0 && !relabel) return { projectId, seq: tx.project.seq, task };
  const { cycleId = task.cycleId, ...fields } = input;
  requirePlanning(db, projectId, { goalId: names.includes('goalId') ? fields.goalId : null, cycleId: names.includes('cycleId') ? cycleId : null });
  const next = changeCycle(tx, { ...task, ...fields, version: task.version + 1, updatedAt: tx.at }, cycleId, 'edit');
  saveTask(db, next);
  if (relabel) writeTaskLabelIds(db, projectId, task.id, wanted);
  // У цикла свои события.
  const rest = names.filter((name) => name !== 'cycleId');
  const values = (from: Task, labelIds: string[]): Record<string, unknown> =>
    ({ ...Object.fromEntries(rest.map((name) => [name, from[name]])), ...(relabel ? { labelIds } : {}) });
  if (rest.length > 0 || relabel) tx.event({ kind: 'updated', taskId: task.id, data: { before: values(task, held), after: values(next, wanted) } });
  return { projectId, seq: readTaskProject(db, projectId).seq, task: next };
}

/** `from` — колонка до команды. Самих карточек здесь нет: 200 описаний раздули бы и ответ, и квитанцию. */
export interface TaskBulkResult { projectId: string; seq: number; tasks: { id: string; number: string; version: number; from: TaskColumn }[] }

/** Команда над набором: первая же неподходящая карточка отменяет всё, и отказ называет её. */
function eachTask<T extends TaskChange>(db: DatabaseSync, tx: TaskCommandTx, changes: readonly T[], step: (change: T, task: Task) => TaskResult): TaskBulkResult {
  let seq = tx.project.seq;
  const tasks = changes.map((change) => {
    try {
      const before = requireTask(db, tx.project.id, change);
      const { task, seq: at } = step(change, before);
      seq = Math.max(seq, at);
      return { id: task.id, number: task.number, version: task.version, from: before.column };
    } catch (error) {
      if (!(error instanceof TaskStoreError)) throw error;
      throw new TaskStoreError(error.code, error.projectPath, error.owner, readTask(db, tx.project.id, change.taskId)?.number, error.gone);
    }
  });
  return { projectId: tx.project.id, seq, tasks };
}

/** Одна правка полей для набора: целиком или никак. */
export async function updateTasks(db: DatabaseSync, command: TaskCommand, changes: readonly TaskChange[], patch: TaskBulkPatch): Promise<TaskBulkResult> {
  const { addLabelIds = [], removeLabelIds = [], ...fields } = patch;
  const input = checkedFields(fields);
  const labels: LabelChange | undefined = addLabelIds.length + removeLabelIds.length === 0 ? undefined
    : { add: [...new Set(addLabelIds)].sort(), remove: [...new Set(removeLabelIds)].sort() };
  if (Object.keys(input).length === 0 && labels === undefined) throw invalid();
  if (labels?.add.some((id) => labels.remove.includes(id))) throw invalid();
  return humanCommand(db, command, { op: 'bulk-update', changes, patch: input, ...(labels === undefined ? {} : { labels }) }, (tx) => {
    if (labels !== undefined) requireLabels(db, tx.project.id, [...labels.add, ...labels.remove]);
    return eachTask(db, tx, changes, (change) => applyPatch(db, tx, change, input, labels));
  });
}

/** Место в колонке: `previousTaskId` — выше, `nextTaskId` — ниже, `orderVersion` — порядок, который видел автор. */
export interface TaskPlace { orderVersion: number; previousTaskId?: string | undefined; nextTaskId?: string | undefined }

function requirePlacement(db: DatabaseSync, projectId: string, column: TaskColumn, taskId: string, place: TaskPlace): TaskPlacement {
  if (columnOrderVersion(db, projectId, column) !== place.orderVersion) throw conflict();
  const placement = placeTask(columnSlots(db, projectId, column), taskId, place.previousTaskId, place.nextTaskId);
  if (!placement) throw conflict();
  return placement;
}

/** Перенумерация соседей не меняет их версии: порядок между ними прежний, и чужая правка не должна получить отказ. */
function renumber(db: DatabaseSync, { renumbered }: TaskPlacement): void {
  for (const slot of renumbered) sql(db, 'UPDATE tasks SET position = ? WHERE id = ?').run(slot.position, slot.id);
}

/** Место карточки до переноса: по нему её вернёт отмена. */
function slotBefore(db: DatabaseSync, { projectId, id, column, position }: Task): { position: number; previousTaskId: string | null; nextTaskId: string | null } {
  const slots = columnSlots(db, projectId, column);
  const at = slots.findIndex((slot) => slot.id === id);
  return { position, previousTaskId: slots[at - 1]?.id ?? null, nextTaskId: slots[at + 1]?.id ?? null };
}

function reorder(db: DatabaseSync, tx: TaskCommandTx, task: Task, place: TaskPlace): TaskResult {
  const projectId = tx.project.id;
  const placement = requirePlacement(db, projectId, task.column, task.id, place);
  if (placement.position === task.position && placement.renumbered.length === 0) return { projectId, seq: tx.project.seq, task };
  const before = slotBefore(db, task);
  renumber(db, placement);
  const next: Task = { ...task, position: placement.position, version: task.version + 1, updatedAt: tx.at };
  saveTask(db, next);
  bumpColumnOrder(db, projectId, task.column);
  const seq = tx.event({ kind: 'updated', taskId: task.id, data: { before, after: { position: next.position } } });
  return { projectId, seq, task: next };
}

/** Перестановка внутри своей колонки. Ничего не запускает. */
export async function orderTask(db: DatabaseSync, command: TaskCommand, change: TaskChange, place: TaskPlace): Promise<TaskResult> {
  const { taskId, version } = change;
  const { orderVersion, previousTaskId, nextTaskId } = place;
  return humanCommand(db, command, { op: 'order', taskId, version, orderVersion, previousTaskId, nextTaskId }, (tx) =>
    reorder(db, tx, requireTask(db, tx.project.id, change), place));
}

/** Папки работ, чьи планы и предложенные комнатами планы ссылаются на номер (тот же набор, что `planBacklogIds`). */
const planLinkPaths = (db: DatabaseSync, number: string): string[] => sql(db, `SELECT DISTINCT e.project_path AS path
  FROM works w CROSS JOIN entries e ON e.project_path = w.project_path AND e.work_id = w.id AND e.kind IN ('plan', 'room'),
    json_each(e.json, CASE e.kind WHEN 'plan' THEN '$.backlog' ELSE '$.proposal.plan.backlog' END) link
  WHERE link.value = ?`).all(number).map((row) => String(row['path']));

/** Открытый резерв или живая запись диспетчера на карточке, от очереди до захвата изменений. */
const isBusy = (db: DatabaseSync, project: TaskProject, task: Task): boolean => readOpenRun(db, task.id) !== null || sql(db, `SELECT 1 FROM board_dispatch
  WHERE card_project_path = ? AND card_id = ? AND state IN (${[...ALIVE_STATES].map(() => '?').join(', ')}) LIMIT 1`)
  .get(project.path, task.number, ...ALIVE_STATES) !== undefined;

/**
 * Готовит проверку «карточка не занята и не связана с планом». Общую папку работы можно узнать только через git, поэтому
 * папки со ссылкой на номер разбираются до транзакции, а сама проверка внутри неё читает ссылки заново: появилась
 * неразобранная — конфликт. Номера в разных проектах совпадают, и ссылка чужого проекта карточку не держит.
 */
async function freeCardCheck(db: DatabaseSync, command: TaskCommand, change: TaskChange): Promise<(tx: TaskCommandTx, task: Task) => void> {
  const project = readTaskProject(db, command.projectId);
  const task = readTask(db, project.id, change.taskId);
  const foreign = new Set<string>();
  for (const path of task ? planLinkPaths(db, task.number) : []) {
    let shared: string | undefined;
    try {
      shared = await taskProjectPath(path);
    } catch (error) {
      if (!(error instanceof SharedStateError)) throw error;
      shared = knownTaskProject(db, path)?.path;
      // Git не ответил, и папку раньше не открывали: чужой её считать нельзя. Исчезнувшая папка плана не исполняет.
      if (shared === undefined && error.code === 'git-context-unverified') continue;
    }
    if (shared !== project.path) foreign.add(path);
  }
  return (tx, current) => {
    if (isBusy(db, tx.project, current) || planLinkPaths(db, current.number).some((path) => !foreign.has(path))) throw conflict();
  };
}

/** Удаляет человек; хост — карточку запуска, который не состоялся. */
export async function removeTask(db: DatabaseSync, command: TaskCommand, change: TaskChange): Promise<{ projectId: string; seq: number }> {
  requireHost(command);
  const requireFree = await freeCardCheck(db, command, change);
  const { taskId, version } = change;
  return runTaskCommand(db, command, { op: 'remove', taskId, version }, (tx) => {
    const projectId = tx.project.id;
    const task = requireTask(db, projectId, change);
    requireFree(tx, task);
    revokeFlowProposal(db, tx, taskId);
    deleteTask(db, task);
    bumpColumnOrder(db, projectId, task.column);
    return { projectId, seq: tx.event({ kind: 'removed', taskId, fromColumn: task.column, data: { number: task.number, title: task.title } }) };
  });
}

/**
 * Переносит свободную открытую карточку в другой переведённый проект одной транзакцией. В цели у неё новые ID и номер, в
 * источнике номер остаётся занятым и ссылается на неё, а история не переезжает. Раздел, Workspace, цель и цикл
 * принадлежат прежнему проекту и не переносятся: их прежние значения остаются в событии источника. Возвращает карточку цели.
 */
export async function transferTask(db: DatabaseSync, command: TaskCommand, change: TaskChange,
  target: { projectId: string; generation: number }): Promise<TaskResult> {
  requireHuman(command);
  if (target.projectId === command.projectId) throw invalid();
  const requireFree = await freeCardCheck(db, command, change);
  const { taskId, version } = change;
  return humanCommand(db, command, { op: 'transfer', taskId, version, toProjectId: target.projectId }, (tx) => {
    const to = readTaskProject(db, target.projectId);
    requireWritable(to, target.generation);
    const source = requireTask(db, tx.project.id, change);
    if (source.column === 'done') throw conflict();
    requireFree(tx, source);
    revokeFlowProposal(db, tx, taskId);

    const { id, number } = allocateTaskNumber(db, to.id);
    const { title, description, author, priority, dueDate, column, lastWorkAt, createdAt } = source;
    const { section, workId, goalId, cycleId, cycleEnteredAt } = source;
    const task: Task = {
      ...newTask({ id, number, projectId: to.id, title, description, author, priority, dueDate, position: topPosition(db, to.id, column, id), now: tx.at }),
      column, lastWorkAt, createdAt,
    };
    saveTask(db, task);
    bumpColumnOrder(db, to.id, column);
    const { links, documents } = moveTaskExtras(db, tx, source, task);
    const seq = tx.event({
      projectId: to.id, kind: 'created', taskId: id, toColumn: column,
      data: { from: { projectId: source.projectId, taskId, number: source.number } },
    });

    deleteTask(db, source);
    sql(db, 'UPDATE task_numbers SET moved_to = ? WHERE project_id = ? AND task_id = ?').run(id, source.projectId, taskId);
    bumpColumnOrder(db, source.projectId, column);
    tx.event({
      kind: 'removed', taskId, fromColumn: column,
      data: {
        number: source.number, title, to: { projectId: to.id, taskId: id, number },
        before: { section, workId, goalId, cycleId, cycleEnteredAt, ...(links.length === 0 ? {} : { links: links.map(({ number: other, kind }) => ({ number: other, kind })) }),
          ...(documents.length === 0 ? {} : { documents }) },
      },
    });
    return { projectId: to.id, seq, task };
  });
}

export const normalizedTitle = (title: string): string => title.trim().toLowerCase();

/**
 * Принимает предложение агента по прежним правилам (`acceptBacklogSuggestion`): уже принятое возвращает свой номер, открытая
 * карточка с тем же названием засчитывается вместо новой, такое же ждущее предложение — `duplicate`.
 */
export async function acceptTaskSuggestion(db: DatabaseSync, command: TaskCommand, suggestionId: string,
  edit: { title?: string | undefined; details?: string | undefined } = {}): Promise<TaskSuggestionResult> {
  const { title: newTitle, details: newDetails } = edit;
  return humanCommand(db, command, { op: 'accept', suggestionId, title: newTitle, details: newDetails }, (tx) => {
    const projectId = tx.project.id;
    const row = sql(db, 'SELECT * FROM task_suggestions WHERE project_id = ? AND id = ?').get(projectId, suggestionId);
    if (!row) throw new TaskStoreError('task-not-found');
    const added = (taskId: string, seq: number): TaskSuggestionResult => ({
      projectId, seq, status: 'added', taskId,
      number: String(sql(db, 'SELECT number FROM task_numbers WHERE project_id = ? AND task_id = ?').get(projectId, taskId)!['number']),
    });
    if (row['status'] === 'accepted') return added(String(row['task_id']), tx.project.seq);
    if (row['status'] !== 'pending') throw conflict();

    const { title, description } = checkedFields({ title: newTitle ?? String(row['title']), description: newDetails ?? String(row['details']) });
    const same = (other: Record<string, unknown>): boolean => normalizedTitle(String(other['title'])) === normalizedTitle(title);
    const waiting = sql(db, "SELECT id, title FROM task_suggestions WHERE project_id = ? AND id <> ? AND status = 'pending'")
      .all(projectId, suggestionId).find(same);
    if (waiting) return { projectId, seq: tx.project.seq, status: 'duplicate', suggestionId: String(waiting['id']) };

    const data = { suggestionId };
    const open = sql(db, "SELECT id, title FROM tasks WHERE project_id = ? AND board_column <> 'done' ORDER BY number").all(projectId).find(same);
    const taskId = open ? String(open['id']) : undefined;
    const result = taskId === undefined
      ? addTask(db, tx, { title, description, author: String(row['session_id']) }, data)
      : { seq: tx.event({ kind: 'updated', taskId, data }), task: { id: taskId } };
    sql(db, "UPDATE task_suggestions SET status = 'accepted', title = ?, details = ?, task_id = ? WHERE project_id = ? AND id = ?")
      .run(title, description, result.task.id, projectId, suggestionId);
    return added(result.task.id, result.seq);
  });
}

/** Сессия или комната работы, которой отдают карточку. */
export type TaskOwner = { projectPath: string; workId: string } & ({ sessionId: string } | { roomId: string });
export interface TaskRunResult extends TaskResult { run: TaskRun }

/** Может ли адресат работать сейчас: читается под замком записи, поэтому закрыться между проверкой и резервом он не успеет. */
function isLive(owner: TaskOwner): boolean {
  try {
    return viewMap(owner.projectPath, owner.workId, (map) => {
      if (map.work.status !== 'active') return false;
      if ('sessionId' in owner) return map.sessions.some((row) => row.id === owner.sessionId && row.lifecycle !== 'closed');
      const room = map.rooms.find((row) => row.id === owner.roomId);
      return room !== undefined && !isRoomClosed(map, room) && !isRoomArchived(room);
    });
  } catch (error) {
    if (error instanceof WorkNotFoundError) return false;
    throw error;
  }
}

/** Карточка в другой колонке встаёт наверх; назначение и его снятие — рабочие события. */
export function reassigned(db: DatabaseSync, tx: TaskCommandTx, task: Task, column: TaskColumn): Task {
  const moved = task.column !== column;
  const next = leaveClosedCycle(db, tx, task, {
    ...task, column, position: moved ? topPosition(db, task.projectId, column, task.id) : task.position,
    lastWorkAt: tx.at, version: task.version + 1, updatedAt: tx.at,
  });
  saveTask(db, next);
  if (moved) for (const changed of [task.column, column]) bumpColumnOrder(db, task.projectId, changed);
  return next;
}

/**
 * Закрытая сессия и архивная комната карточку больше не держат. Сон, уход одного участника комнаты и архив всей работы
 * назначение сохраняют. Пока запуск ведёт диспетчер, его конец разбирает он сам: сначала сохраняет изменения.
 * Карточку плана отпускает только план: отменённый, удалённый или принятый заново уже без неё.
 */
function hasEnded(db: DatabaseSync, project: TaskProject, run: TaskRun): boolean {
  if (run.owner === null || run.workProjectPath === null) return false;
  const [workId, target] = run.owner.split('/') as [string, string];
  let ended: boolean;
  try {
    ended = viewMap(run.workProjectPath, workId, (map) => {
      if (run.kind === 'plan') {
        const plan = map.plans?.find((row) => row.id === run.initiator);
        return !plan || plan.status === 'cancelled' || !plan.backlog.includes(readTask(db, project.id, run.taskId)!.number);
      }
      if (!target.startsWith('r-')) return !map.sessions.some((row) => row.id === target && row.lifecycle !== 'closed');
      const room = map.rooms.find((row) => row.id === target);
      return room === undefined || isRoomArchived(room) || isRoomClosed(map, room);
    });
  } catch (error) {
    // Работу не прочесть — исполнитель считается живым: чужая поломка не снимает назначений и не прячет доску.
    ended = error instanceof WorkNotFoundError;
  }
  return ended && sql(db, `SELECT 1 FROM board_dispatch d JOIN task_numbers n ON n.project_id = ? AND n.number = d.card_id
    WHERE d.card_project_path = ? AND n.task_id = ? AND d.trigger <> 'rule:review' AND d.state IN (${[...ALIVE_STATES].map(() => '?').join(', ')}) LIMIT 1`)
    .get(project.id, project.path, run.taskId, ...ALIVE_STATES) === undefined;
}

/** Запуск, выделенный под карточку: её перенос его останавливает. Общая сессия и комната карточку только отдают. */
const isExclusive = ({ kind }: TaskRun): boolean => kind !== 'session' && kind !== 'room' && kind !== 'plan';

const setReleased = (db: DatabaseSync, runId: string, at: string): unknown =>
  sql(db, 'UPDATE task_runs SET released_at = ? WHERE id = ? AND released_at IS NULL').run(at, runId);

/** Действующее назначение. Кончившегося исполнителя снимает здесь же: колонка, сдача и версия карточки прежние. */
export function currentRun(db: DatabaseSync, tx: TaskCommandTx, taskId: string): TaskRun | null {
  const run = readOpenRun(db, taskId);
  if (!run || !hasEnded(db, tx.project, run)) return run;
  setReleased(db, run.id, tx.at);
  tx.event({ kind: 'updated', taskId, runId: run.id, round: run.round, data: { released: run.owner, reason: run.kind === 'plan' ? 'plan-ended' : 'owner-closed' } });
  return null;
}

/** Освобождает карточки закрытых сессий и архивных комнат. Повтор ничего не меняет: нового исполнителя проверяют заново. */
export async function releaseEndedRuns(db: DatabaseSync): Promise<void> {
  for (const run of readOpenRuns(db)) {
    const project = readTaskProject(db, run.projectId);
    if (project.mode !== 'db' || !hasEnded(db, project, run)) continue;
    const command = { projectId: project.id, commandId: randomUUID(), actor: TASK_SYSTEM, generation: project.generation };
    await runTaskCommand(db, command, { op: 'ended', id: run.id }, (tx) => currentRun(db, tx, run.taskId)?.id ?? null).catch((error: unknown) => {
      // Папки проекта нет или он только что сменил режим: его карточки пока лишь читают.
      if (!(error instanceof TaskStoreError)) throw error;
    });
  }
}

/** Что агенты сделали с карточкой: от этого зависят последствия её переноса (`decideTaskMove`). */
export interface TaskWork {
  /** Есть сдача, после которой карточку не возвращали в работу. */
  submitted: boolean;
  /** Агенты работали после последней приёмки. */
  unaccepted: boolean;
}
const TASK_WORK = (where: string): string => `SELECT task_id,
    MAX(CASE WHEN to_column IN ('backlog', 'in-progress') AND from_column IS NOT to_column THEN seq END) AS restarted,
    MAX(CASE WHEN kind = 'submitted' OR json_extract(data_json, '$.submittedAt') IS NOT NULL THEN seq END) AS submitted,
    MAX(CASE WHEN json_extract(data_json, '$.closeAs') = 'accepted' THEN seq END) AS accepted,
    MAX(CASE WHEN kind IN ('assigned', 'submitted') OR (kind = 'attempt-started' AND json_extract(data_json, '$.reading') IS NULL)
      OR json_extract(data_json, '$.taken') IS NOT NULL OR json_extract(data_json, '$.unaccepted') IS NOT NULL THEN seq END) AS worked
  FROM task_events WHERE project_id = ? AND ${where} GROUP BY task_id`;
const ALL_TASK_WORK = TASK_WORK('task_id IS NOT NULL');
const ONE_TASK_WORK = TASK_WORK('task_id = ?');
const workOf = (row: Record<string, unknown> | undefined): TaskWork => ({
  submitted: Number(row?.['submitted'] ?? 0) > Number(row?.['restarted'] ?? 0), unaccepted: Number(row?.['worked'] ?? 0) > Number(row?.['accepted'] ?? 0),
});
const readTaskWork = (db: DatabaseSync, { projectId, id }: Task): TaskWork => workOf(sql(db, ONE_TASK_WORK).get(projectId, id));

/** Сводка исполнения для окна: из неё оно считает те же последствия, что и `moveTask`. */
export interface TaskMoveSummary extends TaskWork {
  /** `ref: null` — запуск ещё в очереди. `exclusive` — запуск выделен под карточку. `runId` с `ref` окно вернёт в `TaskMove.run`. */
  owner: { runId: string; ref: string | null; exclusive: boolean } | null;
  /** Последней карточку вела команда, и вела анализ: принимать и возвращать в нём нечего. */
  analysis: boolean;
  /** Чем занята команда: по готовому предложению, а без него — по её последнему запуску, в том числе закрытому. */
  route?: FlowRoute | undefined;
  /** Команда агентов на карточке: открытый запуск, а у карточки в Done — ещё и принятый (Return требует его) или прочитанный анализ (из него делают «Implement»). */
  flow?: TaskFlowSummary | undefined;
  /** Команду остановили, и карточка вернулась в Backlog: запуск закрыт, но его можно продолжить. */
  stopped?: { runId: string } | undefined;
  /** Команда до Start: Оркестратор читает запрос или предложение готово. */
  /** `asks` — разбор задал человеку вопрос и ждёт ответа. */
  proposal?: { state: 'parsing' | 'ready' | 'failed'; version: number; asks?: true | undefined; reason?: string | undefined } | undefined;
}

export interface TaskFlowSummary {
  runId: string;
  state: (typeof FLOW_RUN_STATES)[number] | 'released';
  round: number;
  /** Этап последней попытки запуска, пока их нет — первый из плана. */
  stage: FlowStage | null;
  waitReason: FlowWaitReason | null;
  /** Место в очереди проекта с единицы: запуск работает, а его этап ещё не начат. */
  queue: number | null;
  /** Выданный на проверку коммит: его называют Accept и Return. */
  branchSha: string | null;
}

function flowSummaries(db: DatabaseSync, projectId: string): Map<string, TaskFlowSummary> {
  const found = new Map<string, TaskFlowSummary>();
  const waiting: { taskId: string; queueSeq: number }[] = [];
  const rows = sql(db, `SELECT id FROM task_runs r WHERE project_id = ? AND kind = 'flow'
    AND generation = (SELECT MAX(generation) FROM task_runs WHERE task_id = r.task_id)
    AND (released_at IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id AND t.board_column = 'done' AND t.closed_kind IN ('accepted', 'analysis')))`).all(projectId);
  for (const row of rows) {
    const run = readFlowRun(db, String(row['id']))!;
    const attempt = readFlowAttempts(db, run.taskId).findLast((item) => item.runId === run.id);
    const stage = attempt === undefined || attempt.stage === 'parse' ? run.stages[0]?.stage ?? null : attempt.stage;
    const state = run.releasedAt === null ? run.state as TaskFlowSummary['state'] : 'released';
    found.set(run.taskId, { runId: run.id, state, round: run.round, stage, waitReason: run.waitReason, queue: null, branchSha: run.branchSha });
    if (state === 'working' && (attempt === undefined || attempt.state === 'reserved')) waiting.push({ taskId: run.taskId, queueSeq: run.queueSeq ?? 0 });
  }
  waiting.sort((a, b) => a.queueSeq - b.queueSeq).forEach((item, index) => { found.get(item.taskId)!.queue = index + 1; });
  return found;
}
/** Вела ли карточку последней команда с маршрутом «Анализ». */
const analysedLast = (db: DatabaseSync, last: TaskRun | null): boolean => last?.kind === 'flow' && readFlowRun(db, last.id)?.route === 'analysis';

/** Сводки по ID карточек проекта. Нет в ответе — агенты карточку не трогали. */
export function readTaskMoveStates(db: DatabaseSync, projectId: string): Map<string, TaskMoveSummary> {
  return readTransaction(db, () => {
    const states = new Map<string, TaskMoveSummary>();
    for (const row of sql(db, ALL_TASK_WORK).all(projectId)) states.set(String(row['task_id']), { owner: null, ...workOf(row), analysis: false });
    const project = readTaskProject(db, projectId);
    for (const run of readOpenRuns(db, projectId)) {
      if (hasEnded(db, project, run)) continue;
      const { submitted = false, unaccepted = false } = states.get(run.taskId) ?? {};
      states.set(run.taskId, { owner: { runId: run.id, ref: run.owner, exclusive: isExclusive(run) }, submitted, unaccepted, analysis: false });
    }
    const summary = (taskId: string): TaskMoveSummary => {
      const known = states.get(taskId) ?? { owner: null, submitted: false, unaccepted: false, analysis: false };
      states.set(taskId, known);
      return known;
    };
    for (const [taskId, flow] of flowSummaries(db, projectId)) summary(taskId).flow = flow;
    for (const row of sql(db, `SELECT r.id, r.task_id FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.project_id = ? AND r.kind = 'flow'
      AND r.released_at IS NOT NULL AND t.board_column = 'backlog' AND r.generation = (SELECT MAX(generation) FROM task_runs WHERE task_id = r.task_id)`).all(projectId)) {
      const taskId = String(row['task_id']);
      if (readFlowDecisions(db, taskId).some(({ kind, runId }) => kind === 'stop' && runId === row['id'])) summary(taskId).stopped = { runId: String(row['id']) };
    }
    for (const row of sql(db, `SELECT task_id, route, generation = (SELECT MAX(generation) FROM task_runs WHERE task_id = r.task_id) AS last FROM task_runs r
      WHERE project_id = ? AND kind = 'flow' ORDER BY generation`).all(projectId)) {
      const known = summary(String(row['task_id']));
      known.route = (row['route'] ?? undefined) as FlowRoute | undefined;
      known.analysis = row['last'] === 1 && row['route'] === 'analysis';
    }
    for (const row of sql(db, "SELECT task_id, state, version, reason, CASE WHEN state = 'ready' THEN json_extract(content_json, '$.route') END AS route FROM flow_proposals WHERE project_id = ? AND state IN ('parsing', 'ready', 'failed')").all(projectId)) {
      const state = row['state'] as 'parsing' | 'ready' | 'failed';
      const known = summary(String(row['task_id']));
      if (row['route'] !== null) known.route = row['route'] as FlowRoute;
      known.proposal = {
        state, version: Number(row['version']), ...(row['reason'] === 'question' ? { asks: true as const } : {}),
        // Разбор стоит или не состоялся: карточка называет причину, а не молчит.
        ...(row['reason'] !== 'question' && typeof row['reason'] === 'string' ? { reason: row['reason'] } : {}),
      };
    }
    return states;
  });
}

export const busy = (run: TaskRun): TaskStoreError => new TaskStoreError('task-conflict', undefined, run.owner);

export function addRun(db: DatabaseSync, tx: TaskCommandTx, taskId: string, initiator: string,
  { kind, workProjectPath, owner, state }: Pick<TaskRun, 'kind' | 'workProjectPath' | 'owner' | 'state'>): TaskRun {
  const last = readLastRun(db, taskId);
  // Круг растёт в пределах задачи: возврат без исполнителя засчитывается следующему.
  const returns = Number(sql(db, "SELECT COUNT(*) AS n FROM task_events WHERE project_id = ? AND task_id = ? AND json_extract(data_json, '$.decision') = 'return'")
    .get(tx.project.id, taskId)!['n']);
  const run: TaskRun = {
    id: randomUUID(), taskId, kind, initiator, workProjectPath, owner, round: Math.max(last?.round ?? 1, returns + 1), generation: (last?.generation ?? 0) + 1,
    state, createdAt: tx.at, releasedAt: null,
  };
  sql(db, `INSERT INTO task_runs (id, project_id, task_id, kind, initiator, work_project_path, owner, round, generation, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(run.id, tx.project.id, taskId, kind, initiator, workProjectPath, owner, run.round, run.generation, state, tx.at);
  return run;
}

/**
 * Резервирует свободную карточку Backlog или In progress под запуск, у которого ещё нет сессии. Живёт внутри команды вызывающего
 * (`runTaskCommand`): запись о запуске фиксируется вместе с резервом. Карточка не двигается, пока её не взяли (`takeTask`).
 */
export function reserveTaskRun(db: DatabaseSync, tx: TaskCommandTx, task: Task, initiator: string,
  place: Pick<TaskRun, 'workProjectPath'>): TaskRun {
  const open = currentRun(db, tx, task.id);
  if (open) throw busy(open);
  if (task.column !== 'backlog' && task.column !== 'in-progress') throw conflict();
  revokeFlowProposal(db, tx, task.id);
  return addRun(db, tx, task.id, initiator, { ...place, kind: 'agent', owner: null, state: 'queued' });
}

/** Снимает резерв запуска, который кончился, так и не взяв карточку. Взятую освобождает `releaseTask`. Внутри чужой транзакции. */
export function dropQueuedRun(db: DatabaseSync, runId: string): void {
  sql(db, "UPDATE task_runs SET released_at = ? WHERE id = ? AND state = 'queued' AND released_at IS NULL").run(new Date().toISOString(), runId);
}

/**
 * Отдаёт карточку живой сессии или комнате и ставит её в In progress. Повтор для того же адресата возвращает прежнее
 * назначение, другой получает конфликт со ссылкой на владельца. Сессия может взять карточку только себе. `queuedRunId` —
 * резерв, под который сессию создали: он получает владельца, а без него или по снятому резерву карточка не достаётся.
 */
export async function takeTask(db: DatabaseSync, command: TaskCommand, taskId: string, owner: TaskOwner, queuedRunId?: string): Promise<TaskRunResult> {
  const { projectPath, workId } = owner;
  const ref = `${workId}/${'sessionId' in owner ? owner.sessionId : owner.roomId}`;
  if (![TASK_HUMAN, TASK_SYSTEM, ref].includes(command.actor)) throw new TaskStoreError('task-forbidden');
  return runTaskCommand(db, command, { op: 'take', taskId, projectPath, owner: ref, queuedRunId }, (tx) => {
    const projectId = tx.project.id;
    const task = readTask(db, projectId, taskId);
    if (!task) throw new TaskStoreError('task-not-found');
    const open = currentRun(db, tx, taskId);
    const queued = open?.state === 'queued' && open.id === queuedRunId ? open : null;
    if (open && !queued) {
      if (open.owner !== ref || open.workProjectPath !== projectPath) throw busy(open);
      return { projectId, seq: tx.project.seq, task, run: open };
    }
    if ((queuedRunId !== undefined && !queued) || task.column === 'done' || !isLive(owner)) throw conflict();
    // Сданное возвращает в работу человек, с замечанием.
    if (task.column === 'review' && readTaskWork(db, task).submitted) throw conflict();

    revokeFlowProposal(db, tx, taskId);
    const working = { workProjectPath: projectPath, owner: ref, state: 'working' } as const;
    const run: TaskRun = queued ? { ...queued, ...working }
      : addRun(db, tx, taskId, command.actor, { ...working, kind: 'sessionId' in owner ? 'session' : 'room' });
    if (queued) sql(db, 'UPDATE task_runs SET work_project_path = ?, owner = ?, state = ? WHERE id = ?').run(projectPath, ref, run.state, run.id);
    const next = reassigned(db, tx, task, 'in-progress');
    const seq = tx.event({
      kind: 'assigned', taskId, fromColumn: task.column, toColumn: next.column, runId: run.id, round: run.round, data: { taken: ref },
    });
    return { projectId, seq, task: next, run };
  });
}

type SeenRun = Pick<TaskRun, 'id' | 'taskId' | 'generation' | 'owner'>;
/** Назначение, которое видел вызывающий, всё ещё действует: поздний ответ прежнего исполнителя нового не трогает. */
function requireRun(db: DatabaseSync, { id, taskId, generation, owner }: SeenRun): TaskRun {
  const open = readOpenRun(db, taskId);
  if (open?.id !== id || open.generation !== generation || open.owner !== owner) throw conflict();
  return open;
}

/**
 * Сдача назначения в Review внутри чужой транзакции: резерв остаётся за исполнителем. Повтор в Review ничего не меняет;
 * прежний исполнитель получает конфликт. `owners` — от чьего имени сдаёт автор: сам он и комнаты, где он состоит.
 */
export function submitTaskRun(db: DatabaseSync, tx: TaskCommandTx, run: SeenRun, owners: readonly string[] = [tx.actor]): TaskResult {
  const projectId = tx.project.id;
  const task = readTask(db, projectId, run.taskId);
  if (!task) throw new TaskStoreError('task-not-found');
  const { id, owner, round } = requireRun(db, run);
  if (owner === null || (tx.actor !== TASK_SYSTEM && !owners.includes(owner))) throw new TaskStoreError('task-forbidden');
  if (task.column === 'review') return { projectId, seq: tx.project.seq, task };
  if (task.column !== 'in-progress') throw conflict();
  const next = reassigned(db, tx, task, 'review');
  const seq = tx.event({ kind: 'submitted', taskId: task.id, fromColumn: task.column, toColumn: 'review', runId: id, round });
  return { projectId, seq, task: next };
}

export async function submitTask(db: DatabaseSync, command: TaskCommand, run: SeenRun): Promise<TaskResult> {
  const { id, taskId, generation, owner } = run;
  return runTaskCommand(db, command, { op: 'submit', id, taskId, generation, owner }, (tx) => submitTaskRun(db, tx, run));
}

/**
 * Снимает назначение и возвращает карточку в Backlog. `run` — назначение, которое видел вызывающий: ответ прежнего
 * исполнителя с другим ID, поколением или владельцем получает конфликт и нового владельца не трогает. `keepsQueue` решает
 * под замком, ждёт ли запуск новой попытки: тогда тот же резерв остаётся за ним без владельца, а поколение не растёт.
 */
export async function releaseTask(db: DatabaseSync, command: TaskCommand, run: SeenRun,
  keepsQueue: () => boolean = () => false): Promise<TaskResult> {
  requireHost(command);
  const { id, taskId, generation, owner } = run;
  return runTaskCommand(db, command, { op: 'release', id, taskId, generation, owner }, (tx) => {
    const projectId = tx.project.id;
    const task = readTask(db, projectId, taskId);
    if (!task) throw new TaskStoreError('task-not-found');
    const open = requireRun(db, run);
    // Карточку флоу отпускают только его команды: завершение остановки и Accept.
    if (open.kind === 'flow') throw busy(open);
    if (keepsQueue()) sql(db, "UPDATE task_runs SET owner = NULL, state = 'queued' WHERE id = ?").run(id);
    else sql(db, 'UPDATE task_runs SET released_at = ? WHERE id = ?').run(tx.at, id);
    const next = reassigned(db, tx, task, 'backlog');
    const seq = tx.event({
      kind: 'column', taskId, fromColumn: task.column, toColumn: next.column, runId: id, round: open.round, data: { released: open.owner },
    });
    return { projectId, seq, task: next };
  });
}

/**
 * Перенос человеком. `requires` — последствия, которые он видел и подтвердил, `note` — замечание к возврату. `run` — чьё
 * назначение он видел; нет — исполнителя не было. Версия карточки его не заменяет: очередь и закрытие сессии её не меняют.
 */
export interface TaskMove extends TaskPlace {
  toColumn: TaskColumn;
  run?: Pick<TaskRun, 'id' | 'owner'> | null | undefined;
  requires?: readonly TaskMoveRequirement[] | undefined;
  note?: string | undefined;
}
/** Что о переносе знает хост, а не автор команды. */
export interface TaskMoveContext {
  /** У колонки In progress есть действующее правило запуска. */
  rule: boolean;
  /** ID выделенного запуска, который хост уже остановил ради этого переноса. */
  stopped?: string | undefined;
  /** ID запуска в очереди, отсчёт которого человек отменил вместе с переносом: он снимается той же транзакцией. */
  unscheduled?: string | undefined;
}
export interface TaskMoveResult extends TaskResult { from: TaskColumn }
type AllowedMove = Extract<TaskMoveDecision, { allowed: true }>;

/** Последствия считаются заново. Запрещено или не то, что подтвердил человек, — конфликт. */
function planMove(db: DatabaseSync, project: TaskProject, change: TaskChange, move: TaskMove, { rule, stopped, unscheduled }: TaskMoveContext):
  { task: Task; run: TaskRun | null; decision: AllowedMove; work: TaskWork } {
  const task = requireTask(db, project.id, change);
  const last = readLastRun(db, task.id);
  // Остановка закрывает сессию, и снять её назначение могли раньше самого переноса.
  const held = last && (last.id === stopped || (last.releasedAt === null && !hasEnded(db, project, last))) ? last : null;
  // Отменяемый отсчёт ещё никому не отдал карточку: для переноса исполнителя нет.
  const run = held !== null && held.id === unscheduled && held.state === 'queued' ? null : held;
  // Карточку флоу двигают его команды: Stop, Accept и Return сверяют SHA и сами ведут резерв.
  if (run?.kind === 'flow' && move.toColumn !== task.column) throw busy(run);
  // У ID назначения одно поколение, поэтому пары достаточно. Перестановка в своей колонке исполнителя не касается.
  if (task.column !== move.toColumn && ((move.run?.id ?? null) !== (run?.id ?? null) || (move.run?.owner ?? null) !== (run?.owner ?? null))) throw conflict();
  const work = readTaskWork(db, task);
  const stored = sql(db, "SELECT state FROM flow_proposals WHERE task_id = ? AND state IN ('parsing', 'ready')").get(task.id)?.['state'];
  const proposal = (stored ?? null) as 'parsing' | 'ready' | null;
  const decision = decideTaskMove(
    { from: task.column, owner: run && { exclusive: isExclusive(run) }, ...work, analysis: analysedLast(db, last), proposal, rule }, move.toColumn);
  const set = (values: readonly string[]): string => [...new Set(values)].sort().join();
  if (!decision.allowed || set(decision.requires) !== set(move.requires ?? [])) throw conflict();
  if (decision.requires.includes('return-note') !== (move.note !== undefined)) throw conflict();
  // Готовое предложение запускает Start, а возврат после флоу — его Return.
  if (decision.requires.includes('start-proposal') || (decision.requires.includes('return-note') && last?.kind === 'flow')) throw conflict();
  return { task, run, decision, work };
}

/**
 * Проверяет перенос, ничего не меняя: `stop` — выделенный запуск, который хост обязан остановить до `moveTask`. `null` —
 * команда уже выполнена, останавливать нечего.
 */
export function previewTaskMove(db: DatabaseSync, command: TaskCommand, change: TaskChange, move: TaskMove, context: TaskMoveContext):
  { stop: TaskRun | null } | null {
  requireHuman(command);
  return readTransaction(db, () => {
    if (isTaskCommandDone(db, command)) return null;
    const project = readTaskProject(db, command.projectId);
    requireWritable(project, command.generation);
    const { task, run, decision } = planMove(db, project, change, move, context);
    requirePlacement(db, project.id, move.toColumn, task.id, move);
    return { stop: decision.requires.includes('stop-run') ? run : null };
  });
}

/**
 * Переносит карточку в выбранное место колонки. Назначение снимается вместе с переносом, письмо исполнителю ставится в
 * доставку той же транзакцией. Событие хранит прежние место и закрытие (их вернёт отмена) и отдельно — кто закрыл и кто принял.
 */
export async function moveTask(db: DatabaseSync, command: TaskCommand, change: TaskChange, move: TaskMove, context: TaskMoveContext): Promise<TaskMoveResult> {
  const { taskId, version } = change;
  const { toColumn, orderVersion, previousTaskId, nextTaskId, requires = [] } = move;
  const note = move.note?.trim();
  if (note !== undefined && (note === '' || note.length > 65536 || note.includes('\0'))) throw invalid();
  const input = { op: 'move', taskId, version, toColumn, orderVersion, previousTaskId, nextTaskId, requires: [...requires].sort(), note, run: move.run ?? undefined };
  return humanCommand(db, command, input, (tx) => applyMove(db, tx, change, { ...move, note }, context));
}

function applyMove(db: DatabaseSync, tx: TaskCommandTx, change: TaskChange, move: TaskMove, context: TaskMoveContext): TaskMoveResult {
  const { taskId } = change;
  const { toColumn, note } = move;
  const projectId = tx.project.id;
  const { task, run, decision, work } = planMove(db, tx.project, change, move, context);
  const from = task.column;
  if (from === toColumn) return { ...reorder(db, tx, task, move), from };
  const { closeAs } = decision;
  const needs = (name: TaskMoveRequirement): boolean => decision.requires.includes(name);
  if (needs('stop-run') && context.stopped !== run!.id) throw conflict();
  if (context.unscheduled !== undefined) dropQueuedRun(db, context.unscheduled);
  const last = readLastRun(db, taskId);
  if (!run) currentRun(db, tx, taskId);
  revokeFlowProposal(db, tx, taskId);

  const state = stateBefore(db, task, work);
  const placement = requirePlacement(db, projectId, toColumn, taskId, move);
  renumber(db, placement);
  const next = leaveClosedCycle(db, tx, task, {
    ...task, column: toColumn, position: placement.position, closed: closeAs && { at: tx.at, kind: closeAs }, archivedAt: null,
    lastWorkAt: tx.at, version: task.version + 1, updatedAt: tx.at,
  });
  const before: MovedFromState = {
    ...state, ...(next.cycleId === task.cycleId ? {} : { cycleId: task.cycleId, cycleEnteredAt: task.cycleEnteredAt }),
  };
  saveTask(db, next);
  for (const changed of [from, toColumn]) bumpColumnOrder(db, projectId, changed);

  const returned = needs('return-note');
  const released = run !== null && (toColumn === 'backlog' || toColumn === 'done');
  if (released) setReleased(db, run.id, tx.at);
  const round = run && returned ? run.round + 1 : run?.round;
  if (run && returned) sql(db, 'UPDATE task_runs SET round = ? WHERE id = ?').run(run.round + 1, run.id);

  const submission = work.submitted && last ? { runId: last.id, owner: last.owner } : null;
  const seq = tx.event({
    kind: toColumn === 'done' ? 'closed' : 'column', taskId, fromColumn: from, toColumn, ...(run ? { runId: run.id } : {}), ...(round === undefined ? {} : { round }),
    data: {
      before, ...(closeAs ? { closeAs } : {}),
      ...(needs('accept') ? { decision: 'accept', acceptedBy: tx.actor, submission, undoUntil: acceptUndoUntil(tx) } : {}),
      ...(returned ? { decision: 'return', note, submission } : {}),
      ...(released ? { released: run.owner, reason: needs('stop-run') ? 'stopped' : needs('withdraw') ? 'withdrawn' : 'accepted' } : {}),
    },
  });
  const text = returned ? `The human returned card ${task.number} "${task.title}" to you with a note:\n\n${note}\n\nContinue the work and report the card again when it is done.`
    : needs('withdraw') ? `The human took card ${task.number} "${task.title}" back. Stop working on it: a later report will not move the card. Your session stays open.` : null;
  if (text !== null && run?.owner) tx.deliver({ key: `move:${seq}`, target: run.owner, payload: { projectPath: run.workProjectPath, text } });
  return { projectId, seq, task: next, from };
}

export type TaskBulkMove = TaskChange & Pick<TaskMove, 'run' | 'requires'>;

/**
 * Переносит набор подряд в одно место колонки: целиком или никак. Взаимный порядок прежний — как на доске, а не как в
 * запросе; кто уже в этой колонке, остаётся на своём месте. Карточка, о которой надо спросить (остановка, отзыв, приёмка,
 * замечание), отменяет весь перенос. `check` получает готовый набор внутри транзакции.
 */
export async function moveTasks(db: DatabaseSync, command: TaskCommand, moves: readonly TaskBulkMove[], place: TaskPlace & Pick<TaskMove, 'toColumn'>,
  { rule, check }: { rule: boolean; check?: (moved: TaskBulkResult['tasks']) => void }): Promise<TaskBulkResult> {
  if (moves.some(({ requires = [] }) => requires.some((name) => name !== 'start-rule'))) throw invalid();
  const { toColumn, orderVersion, previousTaskId, nextTaskId } = place;
  return humanCommand(db, command, { op: 'bulk-move', moves, toColumn, orderVersion, previousTaskId, nextTaskId }, (tx) => {
    const projectId = tx.project.id;
    if (columnOrderVersion(db, projectId, toColumn) !== orderVersion) throw conflict();
    const at = new Map(TASK_COLUMNS.flatMap((column) => columnSlots(db, projectId, column)).map((slot, index) => [slot.id, index]));
    const ordered = [...moves].sort((a, b) => (at.get(a.taskId) ?? -1) - (at.get(b.taskId) ?? -1));
    let above = previousTaskId;
    const result = eachTask(db, tx, ordered, (move, task) => {
      if (task.column === toColumn) return { projectId, seq: tx.project.seq, task };
      const done = applyMove(db, tx, move, { toColumn, orderVersion: columnOrderVersion(db, projectId, toColumn), previousTaskId: above, nextTaskId, run: move.run, requires: move.requires }, { rule });
      above = task.id;
      return done;
    });
    check?.(result.tasks);
    return result;
  });
}

type MovedFromState = ReturnType<typeof slotBefore> & Pick<Task, 'closed' | 'archivedAt' | 'lastWorkAt'> &
  /** Цикл записан, только если перенос его снял. */
  Partial<Pick<Task, 'cycleId' | 'cycleEnteredAt'>> & { submittedAt?: string };

/** Что вернёт отмена, кроме цикла: место, закрытие и время сдачи. */
export function stateBefore(db: DatabaseSync, task: Task, work = readTaskWork(db, task)): MovedFromState {
  const { closed, archivedAt, lastWorkAt } = task;
  const submittedAt = work.submitted ? readSubmittedAt(db, task.projectId, task.id).get(task.id) : undefined;
  return { ...slotBefore(db, task), closed, archivedAt, lastWorkAt, ...(submittedAt === undefined ? {} : { submittedAt }) };
}

const ACCEPT_UNDO_MS = 8_000;
/** До какого времени приёмку этой команды можно отменить. */
export const acceptUndoUntil = ({ at }: Pick<TaskCommandTx, 'at'>): string => new Date(Date.parse(at) + ACCEPT_UNDO_MS).toISOString();

/**
 * Отменяет перенос, перестановку или приёмку по ключу их команды: возвращает колонку, место рядом с прежними соседями и
 * закрытие. Приёмку — только до `undoUntil`: сдача снова ждёт решения, назначение прежнее. Ничего не запускает. Отказ —
 * карточку с тех пор меняли, её взял исполнитель, прежний закрылся, перенос кого-то остановил, отозвал или вернул. `queued`
 * решает судьбу резерва, который карточка держит сейчас: `kept` — он ждал в очереди и до переноса; `false` — отменять
 * поздно. Взятие карточки меняет её версию и до этого вопроса не доходит. Вызывается внутри транзакции.
 */
export async function undoTaskMove(db: DatabaseSync, command: TaskCommand, moveCommandId: string,
  queued: (run: TaskRun, kept: boolean) => boolean): Promise<TaskResult> {
  return humanCommand(db, command, { op: 'undo-move', moveCommandId }, (tx) => {
    const { id, result } = doneCommand<TaskResult>(db, tx, moveCommandId);
    if (!result.task) throw conflict();
    return undoOne(db, tx, id, { taskId: result.task.id, version: result.task.version }, queued);
  });
}

/** Отмена правки меток `updateTasks`: прежние поля, метки и цикл карточки, которую правка тронула. */
function undoEdit(db: DatabaseSync, tx: TaskCommandTx, editId: string, task: Task): TaskResult {
  const projectId = tx.project.id;
  const events = sql(db, 'SELECT seq, kind, cycle_id, data_json FROM task_events WHERE project_id = ? AND command_id = ? AND task_id = ?').all(projectId, editId, task.id)
    .map((row) => ({ seq: Number(row['seq']), kind: row['kind'], cycleId: row['cycle_id'] as string | null, data: JSON.parse(String(row['data_json'])) as Record<string, unknown> }));
  // У смены цикла свои события, и других правка могла не оставить.
  const [edit, left, entered] = ['updated', 'cycle-left', 'cycle-entered'].map((kind) => events.find((event) => event.kind === kind));
  const { labelIds, ...fields } = (edit?.data['before'] ?? {}) as Defined<TaskPatch> & { labelIds?: string[] };
  // Прежнее с тех пор удалили: вернуть его карточке уже нельзя.
  const gone = (what: TaskStoreError['gone']): TaskStoreError => new TaskStoreError('task-conflict', undefined, undefined, undefined, what);
  if (labelIds !== undefined && labelIds.some((id) => !readLabels(db, projectId).some((label) => label.id === id))) throw gone('label');
  if (fields.goalId != null && !goalExists(db, projectId, fields.goalId)) throw gone('goal');
  if (left) {
    const cycle = sql(db, 'SELECT finished_seq FROM cycles WHERE project_id = ? AND id = ?').get(projectId, left.cycleId);
    if (!cycle) throw gone('cycle');
    // Цикл завершили уже без этой карточки: в закрытый отчёт её не вписать.
    if (Number(cycle['finished_seq'] ?? 0) > left.seq) throw conflict();
  }
  let next: Task = { ...task, ...fields, version: task.version + 1, updatedAt: tx.at };
  if (left) next = { ...changeCycle(tx, next, left.cycleId, 'undo'), cycleEnteredAt: left.data['enteredAt'] as string | null };
  else if (entered) next = changeCycle(tx, next, null, 'undo');
  saveTask(db, next);
  if (labelIds !== undefined) writeTaskLabelIds(db, projectId, task.id, labelIds);
  if (edit) tx.event({ kind: 'updated', taskId: task.id, data: { undo: edit.seq, before: edit.data['after'], after: edit.data['before'] } });
  return { projectId, seq: readTaskProject(db, projectId).seq, task: next };
}

/** Та же отмена для `moveTasks` и `updateTasks`: возвращаются все тронутые или никто. */
export async function undoTaskMoves(db: DatabaseSync, command: TaskCommand, moveCommandId: string,
  queued: (run: TaskRun, kept: boolean) => boolean): Promise<TaskBulkResult> {
  return humanCommand(db, command, { op: 'undo-bulk', moveCommandId }, (tx) => {
    const { id, result } = doneCommand<TaskBulkResult>(db, tx, moveCommandId);
    // Событие переноса несёт прежнее место, событие правки полей — нет.
    const events = sql(db, `SELECT task_id, from_column IS NOT NULL AS moved, json_type(data_json, '$.before.position') IS NULL AS edit,
      json_type(data_json, '$.before.labelIds') IS NOT NULL AS relabelled FROM task_events WHERE project_id = ? AND command_id = ?`).all(tx.project.id, id);
    const edited = new Set(events.filter((row) => row['edit'] === 1).map((row) => row['task_id']));
    // Кто уже стоял в той колонке, того перенос не касался: события о нём нет.
    const touched = new Set(events.filter((row) => row['moved'] === 1).map((row) => row['task_id']));
    const rows = result.tasks ?? [];
    // Отменяется только правка, что трогала метки: прочие поля человек возвращает той же общей правкой.
    if (events.some((row) => row['relabelled'] === 1)) {
      const changed = rows.filter((task) => edited.has(task.id));
      return eachTask(db, tx, changed.map((task) => ({ taskId: task.id, version: task.version })), (_, task) => undoEdit(db, tx, id, task));
    }
    const moved = rows.filter((task) => touched.has(task.id));
    if (moved.length === 0) throw conflict();
    // С конца: каждая находит соседей такими, какими они были до её переноса.
    return eachTask(db, tx, moved.reverse().map((task) => ({ taskId: task.id, version: task.version })), (change) => undoOne(db, tx, id, change, queued));
  });
}

function doneCommand<T>(db: DatabaseSync, tx: TaskCommandTx, commandId: string): { id: string; result: Partial<T> } {
  const done = sql(db, 'SELECT id, result_json FROM task_commands WHERE project_id = ? AND caller = ? AND command_id = ?').get(tx.project.id, tx.actor, commandId);
  if (!done) throw conflict();
  return { id: String(done['id']), result: (JSON.parse(String(done['result_json'])) as Partial<T> | null) ?? {} };
}

/**
 * Возвращает карточке назначение, снятое приёмкой, и записывает отмену решения о команде. Исполнитель успел закрыться —
 * `null`: сдача ждёт человека без него, как и после обычного закрытия в Review.
 */
function reopenRun(db: DatabaseSync, tx: TaskCommandTx, runId: string): TaskRun | null {
  const run = readRun(db, runId)!;
  if (hasEnded(db, tx.project, run)) return null;
  sql(db, 'UPDATE task_runs SET released_at = NULL WHERE id = ?').run(runId);
  sql(db, `INSERT INTO task_decisions (id, project_id, task_id, run_id, round, kind, code_sha, criteria_version, undoes_id, actor, at)
    SELECT ?, project_id, task_id, run_id, round, 'undo', code_sha, criteria_version, id, ?, ? FROM task_decisions
    WHERE run_id = ? AND kind = 'accept' ORDER BY rowid DESC LIMIT 1`).run(randomUUID(), tx.actor, tx.at, runId);
  return run;
}

function undoOne(db: DatabaseSync, tx: TaskCommandTx, moveId: string, change: TaskChange, queued: (run: TaskRun, kept: boolean) => boolean): TaskResult {
  const projectId = tx.project.id;
  const task = readTask(db, projectId, change.taskId);
  if (!task || task.version !== change.version) throw conflict();
  const event = sql(db, `SELECT seq, from_column, run_id, data_json FROM task_events
    WHERE project_id = ? AND command_id = ? AND task_id = ? AND json_type(data_json, '$.before.position') IS NOT NULL`).get(projectId, moveId, task.id);
  if (!event) throw conflict();
  const { before, decision, released, undoUntil } = JSON.parse(String(event['data_json'])) as
    { before: MovedFromState; decision?: string; released?: string | null; undoUntil?: string };
  const accepted = undoUntil !== undefined && tx.at <= undoUntil;
  if (!accepted && (decision !== undefined || released !== undefined)) throw conflict();
  // Перестановка колонку не меняла и исполнителя не касалась.
  const column = (event['from_column'] ?? task.column) as TaskColumn;
  if (column !== task.column) {
    const run = readOpenRun(db, task.id);
    if (run && (accepted || !queued(run, run.id === event['run_id']))) throw conflict();
    // После переноса карточку отдали команде: разбор и готовое предложение отмена не снимает. Принятая команда своё хранит.
    if (!accepted && sql(db, "SELECT 1 FROM flow_proposals WHERE task_id = ? AND state <> 'dismissed'").get(task.id)) throw conflict();
  }

  const reopened = accepted && event['run_id'] !== null ? reopenRun(db, tx, String(event['run_id'])) : null;

  const others = columnSlots(db, projectId, column).filter((slot) => slot.id !== task.id);
  const [above, below] = [before.previousTaskId, before.nextTaskId].map((id) => others.findIndex((slot) => slot.id === id)) as [number, number];
  // Соседи разъехались — рядом с оставшимся; ушли оба — по прежнему номеру места.
  const later = others.findIndex((slot) => slot.position > before.position);
  const at = above !== -1 ? above + 1 : below !== -1 ? below : later !== -1 ? later : others.length;
  const placement = placeTask(others, task.id, others[at - 1]?.id, others[at]?.id)!;
  renumber(db, placement);
  const back = leaveClosedCycle(db, tx, task, {
    ...task, position: placement.position, version: task.version + 1, updatedAt: tx.at,
    ...(column === task.column ? {} : { column, closed: before.closed, archivedAt: before.archivedAt, lastWorkAt: before.lastWorkAt }),
  });
  // Возвращается и связь с завершённым циклом: его отчёт её помнит, новым составом она не становится.
  const next: Task = before.cycleId == null ? back
    : { ...changeCycle(tx, back, before.cycleId, 'undo'), cycleEnteredAt: before.cycleEnteredAt ?? null };
  saveTask(db, next);
  for (const changed of new Set([task.column, column])) bumpColumnOrder(db, projectId, changed);
  // Сдача, которую перенос снял с приёмки, снова ждёт решения с прежним временем.
  const data = {
    undo: Number(event['seq']), after: { position: next.position }, ...(before.submittedAt === undefined ? {} : { submittedAt: before.submittedAt }),
    ...(accepted ? { unaccepted: true } : {}),
  };
  const held = reopened ? { runId: reopened.id, round: reopened.round } : {};
  let seq = tx.event({ taskId: task.id, ...held, data, ...(column === task.column ? { kind: 'updated' } : { kind: 'column', fromColumn: task.column, toColumn: column }) });
  // Уход в Done закончил учёт работы исполнителя над карточкой: назначаем его снова.
  if (reopened?.owner) seq = tx.event({ kind: 'assigned', taskId: task.id, ...held, data: { taken: reopened.owner } });
  return { projectId, seq, task: next };
}

/** Принятый план и работа, где он живёт. Карточками плана владеет его комната. */
export interface TaskPlan { projectPath: string; workId: string; plan: Pick<RoomPlan, 'id' | 'rev' | 'roomId' | 'backlog'> }
const planOwner = ({ workId, plan }: TaskPlan): string => `${workId}/${plan.roomId}`;
const heldBy = (run: TaskRun, held: TaskPlan): boolean => run.kind === 'plan' && run.initiator === held.plan.id
  && run.owner === planOwner(held) && run.workProjectPath === held.projectPath;

/**
 * Резервирует карточки принятого плана внутри транзакции приёма: недоступная карточка отклоняет весь набор вместе с приёмом.
 * Свои карточки прежней ревизии остаются за планом, выбывшие отпускает `hasEnded`.
 */
export function reservePlanTasks(db: DatabaseSync, project: TaskProject, held: TaskPlan): void {
  const { id: planId, rev, backlog } = held.plan;
  const command = { projectId: project.id, commandId: randomUUID(), actor: TASK_HUMAN, generation: project.generation };
  applyTaskCommand(db, command, { op: 'reserve-plan', planId, rev, backlog }, (tx) => {
    for (const number of backlog) {
      const task = readTaskByNumber(db, project.id, number);
      const open = task && currentRun(db, tx, task.id);
      if (open && heldBy(open, held)) continue;
      if (!task || open || task.column === 'done' || (task.column === 'review' && readTaskWork(db, task).submitted)) {
        throw new TaskStoreError('task-conflict', undefined, open?.owner, number);
      }
      revokeFlowProposal(db, tx, task.id);
      const owner = planOwner(held);
      const run = addRun(db, tx, task.id, planId, { kind: 'plan', workProjectPath: held.projectPath, owner, state: 'working' });
      const next = reassigned(db, tx, task, 'in-progress');
      tx.event({
        kind: 'assigned', taskId: task.id, fromColumn: task.column, toColumn: next.column, runId: run.id, round: run.round, data: { taken: owner, planId, rev },
      });
    }
    return null;
  });
}

/** Последнее назначение карточки этому плану человек отозвал. С тех пор её мог взять кто угодно. */
export function isPlanTaskWithdrawn(db: DatabaseSync, project: TaskProject, held: TaskPlan, number: string): boolean {
  const run = sql(db, `SELECT r.id FROM task_runs r JOIN task_numbers n ON n.project_id = r.project_id AND n.task_id = r.task_id
    WHERE n.project_id = ? AND n.number = ? AND r.kind = 'plan' AND r.initiator = ? AND r.owner = ? AND r.work_project_path = ?
    ORDER BY r.generation DESC LIMIT 1`).get(project.id, number, held.plan.id, planOwner(held), held.projectPath);
  return run !== undefined && sql(db, `SELECT 1 FROM task_events WHERE project_id = ? AND run_id = ? AND json_extract(data_json, '$.reason') = 'withdrawn'`)
    .get(project.id, String(run['id'])) !== undefined;
}

/**
 * Итог завершённого плана для одной его карточки, внутри чужой транзакции. Карточка сдаётся в Review; если завершение
 * подтвердил человек (`accepted`), той же транзакцией она принята. Без решения человека её дальше ведёт комната плана, и
 * назначение становится обычным. Карточка, которую план уже не держит, — конфликт: новый круг не закрывается.
 */
export function finishPlanTask(db: DatabaseSync, project: TaskProject, held: TaskPlan, number: string, accepted: boolean): void {
  const { id: planId, rev } = held.plan;
  const command = (actor: string): TaskCommand => ({ projectId: project.id, commandId: randomUUID(), actor, generation: project.generation });
  const input = { planId, rev, number };
  const { task: submitted, run } = applyTaskCommand(db, command(TASK_SYSTEM), { op: 'submit-plan', ...input }, (tx) => {
    const task = readTaskByNumber(db, project.id, number);
    const run = task && readOpenRun(db, task.id);
    if (!run || !heldBy(run, held)) throw new TaskStoreError('task-conflict', undefined, run?.owner, number);
    if (!accepted) sql(db, "UPDATE task_runs SET kind = 'room' WHERE id = ?").run(run.id);
    return { task: submitTaskRun(db, tx, run).task, run };
  });
  if (!accepted) return;
  applyTaskCommand(db, command(TASK_HUMAN), { op: 'accept-plan', ...input }, (tx) => applyMove(db, tx, { taskId: submitted.id, version: submitted.version }, {
    toColumn: 'done', orderVersion: columnOrderVersion(db, project.id, 'done'), nextTaskId: columnSlots(db, project.id, 'done')[0]?.id, requires: ['accept'], run,
  }, { rule: false }));
}
