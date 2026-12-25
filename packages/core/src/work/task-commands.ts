/**
 * Команды задач в базе (спецификация 2026-12-25, §3; этап 5, задача 5.3б.2). Одна команда — одна транзакция: проверки,
 * изменение, события журнала, квитанция и задания доставки фиксируются вместе. Процессы и письма вызывающий запускает
 * после возврата. Смену колонки человеком добавит 5.3г.4.
 */
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { validateBacklogInput } from './backlog.js';
import { ALIVE_STATES } from './board-dispatch.js';
import { sql } from './sql-statements.js';
import { isRoomArchived, isRoomClosed } from './rooms.js';
import { SharedStateError, WorkNotFoundError, viewMap, writeLocked } from './store.js';
import { appendTaskEvent, taskProjectPath, type TaskEventInput } from './task-events.js';
import { TASK_PRIORITIES, newTask, type Task, type TaskColumn } from './task-model.js';
import { placeTask } from './task-move.js';
import {
  TaskStoreError, allocateTaskNumber, bumpColumnOrder, columnOrderVersion, columnSlots, deleteTask, knownTaskProject, readLastRun, readOpenRun,
  readTask, readTaskProject, saveTask, type TaskProject, type TaskRun,
} from './task-store.js';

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
  const { projectId, commandId, actor } = command;
  return writeLocked(db, () => {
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
      project, at,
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
  });
}

/** Карточками напрямую управляет только человек; у агентов свои команды: предложить, взять, сдать. */
function requireHuman(command: TaskCommand): void {
  if (command.actor !== TASK_HUMAN) throw new TaskStoreError('task-forbidden');
}

/** Команды, которые кроме человека выполняет и сам хост. Агенту они закрыты. */
function requireHost(command: TaskCommand): void {
  if (![TASK_HUMAN, TASK_SYSTEM].includes(command.actor)) throw new TaskStoreError('task-forbidden');
}

async function humanCommand<T>(db: DatabaseSync, command: TaskCommand, input: object, body: TaskCommandBody<T>): Promise<T> {
  requireHuman(command);
  return runTaskCommand(db, command, input, body);
}

function requireTask(db: DatabaseSync, projectId: string, change: TaskChange): Task {
  const task = readTask(db, projectId, change.taskId);
  if (!task) throw new TaskStoreError('task-not-found');
  if (task.version !== change.version) throw conflict();
  return task;
}

const realDate = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> };
/** Проверяет и приводит поля к виду, в котором они хранятся; отсутствующие остаются отсутствующими. */
export function checkedFields<T extends TaskPatch>(fields: T): Defined<T> {
  const { title, description, section, priority, dueDate, workId, ...unknown } = fields;
  try {
    validateBacklogInput({ title: title ?? 'x', ...(description === undefined ? {} : { details: description }), ...(section == null ? {} : { section }) });
  } catch {
    throw invalid();
  }
  if (Object.keys(unknown).length !== 0 || (priority !== undefined && !TASK_PRIORITIES.includes(priority)) ||
      (dueDate != null && !realDate(dueDate)) || (workId != null && !/^w-\d+$/.test(workId))) throw invalid();
  const stored = {
    title: title?.trim(), description: description?.replace(/\r\n|\r/g, '\n'), section: section?.trim() ?? section, priority, dueDate, workId,
  };
  return Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined)) as Defined<T>;
}

/** Место наверху колонки: новые карточки видны первыми, как на прежней доске. */
function topPosition(db: DatabaseSync, projectId: string, column: TaskColumn, taskId: string): number {
  const slots = columnSlots(db, projectId, column);
  return placeTask(slots, taskId, undefined, slots[0]?.id)!.position;
}

export function addTask(db: DatabaseSync, tx: TaskCommandTx, fields: Defined<TaskFields> & { author?: string }, data?: Record<string, unknown>): TaskResult {
  const projectId = tx.project.id;
  const { id, number } = allocateTaskNumber(db, projectId);
  const task = newTask({ ...fields, id, number, projectId, position: topPosition(db, projectId, 'backlog', id), now: tx.at });
  saveTask(db, task);
  bumpColumnOrder(db, projectId, task.column);
  const seq = tx.event({ kind: 'created', taskId: id, toColumn: task.column, ...(data === undefined ? {} : { data }) });
  return { projectId, seq, task };
}

/** Создаёт человек или хост: карточку запуска по расписанию никто не нажимал. */
export async function createTask(db: DatabaseSync, command: TaskCommand, fields: TaskFields): Promise<TaskResult> {
  requireHost(command);
  const input = checkedFields(fields);
  if (input.title === undefined) throw invalid();
  return runTaskCommand(db, command, { op: 'create', ...input }, (tx) => addTask(db, tx, input));
}

export async function updateTask(db: DatabaseSync, command: TaskCommand, change: TaskChange, patch: TaskPatch): Promise<TaskResult> {
  const input = checkedFields(patch);
  if (Object.keys(input).length === 0) throw invalid();
  const { taskId, version } = change;
  return humanCommand(db, command, { op: 'update', taskId, version, patch: input }, (tx) => {
    const projectId = tx.project.id;
    const task = requireTask(db, projectId, change);
    const names = (Object.keys(input) as (keyof TaskPatch)[]).filter((name) => input[name] !== task[name]);
    if (names.length === 0) return { projectId, seq: tx.project.seq, task };
    const next: Task = { ...task, ...input, version: task.version + 1, updatedAt: tx.at };
    saveTask(db, next);
    const values = (from: Task): Record<string, unknown> => Object.fromEntries(names.map((name) => [name, from[name]]));
    return { projectId, seq: tx.event({ kind: 'updated', taskId, data: { before: values(task), after: values(next) } }), task: next };
  });
}

/** Место внутри своей колонки: `previousTaskId` — выше, `nextTaskId` — ниже. Ничего не запускает. */
export async function orderTask(db: DatabaseSync, command: TaskCommand, change: TaskChange,
  place: { orderVersion: number; previousTaskId?: string | undefined; nextTaskId?: string | undefined }): Promise<TaskResult> {
  const { taskId, version } = change;
  const { orderVersion, previousTaskId, nextTaskId } = place;
  return humanCommand(db, command, { op: 'order', taskId, version, orderVersion, previousTaskId, nextTaskId }, (tx) => {
    const projectId = tx.project.id;
    const task = requireTask(db, projectId, change);
    if (columnOrderVersion(db, projectId, task.column) !== orderVersion) throw conflict();
    const placement = placeTask(columnSlots(db, projectId, task.column), taskId, previousTaskId, nextTaskId);
    if (!placement) throw conflict();
    if (placement.position === task.position && placement.renumbered.length === 0) return { projectId, seq: tx.project.seq, task };
    // Перенумерация соседей не меняет их версии: порядок между ними прежний, и чужая правка не должна получить отказ.
    for (const slot of placement.renumbered) sql(db, 'UPDATE tasks SET position = ? WHERE id = ?').run(slot.position, slot.id);
    const next: Task = { ...task, position: placement.position, version: task.version + 1, updatedAt: tx.at };
    saveTask(db, next);
    bumpColumnOrder(db, projectId, task.column);
    const seq = tx.event({ kind: 'updated', taskId, data: { before: { position: task.position }, after: { position: next.position } } });
    return { projectId, seq, task: next };
  });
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

    const { id, number } = allocateTaskNumber(db, to.id);
    const { title, description, author, priority, dueDate, column, lastWorkAt, createdAt } = source;
    const { section, workId, goalId, cycleId, cycleEnteredAt } = source;
    const task: Task = {
      ...newTask({ id, number, projectId: to.id, title, description, author, priority, dueDate, position: topPosition(db, to.id, column, id), now: tx.at }),
      column, lastWorkAt, createdAt,
    };
    saveTask(db, task);
    bumpColumnOrder(db, to.id, column);
    const seq = tx.event({
      projectId: to.id, kind: 'created', taskId: id, toColumn: column,
      data: { from: { projectId: source.projectId, taskId, number: source.number } },
    });

    deleteTask(db, source);
    sql(db, 'UPDATE task_numbers SET moved_to = ? WHERE project_id = ? AND task_id = ?').run(id, source.projectId, taskId);
    bumpColumnOrder(db, source.projectId, column);
    tx.event({
      kind: 'removed', taskId, fromColumn: column,
      data: { number: source.number, title, before: { section, workId, goalId, cycleId, cycleEnteredAt }, to: { projectId: to.id, taskId: id, number } },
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
function reassigned(db: DatabaseSync, tx: TaskCommandTx, task: Task, column: TaskColumn): Task {
  const moved = task.column !== column;
  const next: Task = {
    ...task, column, position: moved ? topPosition(db, task.projectId, column, task.id) : task.position,
    lastWorkAt: tx.at, version: task.version + 1, updatedAt: tx.at,
  };
  saveTask(db, next);
  if (moved) for (const changed of [task.column, column]) bumpColumnOrder(db, task.projectId, changed);
  return next;
}

const busy = (run: TaskRun): TaskStoreError => new TaskStoreError('task-conflict', undefined, run.owner);

function addRun(db: DatabaseSync, tx: TaskCommandTx, taskId: string, initiator: string,
  { kind, workProjectPath, owner, state }: Pick<TaskRun, 'kind' | 'workProjectPath' | 'owner' | 'state'>): TaskRun {
  const last = readLastRun(db, taskId);
  const run: TaskRun = {
    id: randomUUID(), taskId, kind, initiator, workProjectPath, owner, round: last?.round ?? 1, generation: (last?.generation ?? 0) + 1,
    state, createdAt: tx.at, releasedAt: null,
  };
  sql(db, `INSERT INTO task_runs (id, project_id, task_id, kind, initiator, work_project_path, owner, round, generation, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(run.id, tx.project.id, taskId, kind, initiator, workProjectPath, owner, run.round, run.generation, state, tx.at);
  return run;
}

/**
 * Резервирует свободную карточку Backlog под запуск, у которого ещё нет сессии. Живёт внутри команды вызывающего
 * (`runTaskCommand`): запись о запуске фиксируется вместе с резервом. Карточка не двигается, пока её не взяли (`takeTask`).
 */
export function reserveTaskRun(db: DatabaseSync, tx: TaskCommandTx, task: Task, initiator: string,
  place: Pick<TaskRun, 'kind' | 'workProjectPath'>): TaskRun {
  const open = readOpenRun(db, task.id);
  if (open) throw busy(open);
  if (task.column !== 'backlog') throw conflict();
  return addRun(db, tx, task.id, initiator, { ...place, owner: null, state: 'queued' });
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
    const open = readOpenRun(db, taskId);
    const queued = open?.state === 'queued' && open.id === queuedRunId ? open : null;
    if (open && !queued) {
      if (open.owner !== ref || open.workProjectPath !== projectPath) throw busy(open);
      return { projectId, seq: tx.project.seq, task, run: open };
    }
    if ((queuedRunId !== undefined && !queued) || task.column === 'done' || !isLive(owner)) throw conflict();

    const working = { kind: 'sessionId' in owner ? 'session' : 'room', workProjectPath: projectPath, owner: ref, state: 'working' } as const;
    const run: TaskRun = queued ? { ...queued, ...working } : addRun(db, tx, taskId, command.actor, working);
    if (queued) {
      sql(db, 'UPDATE task_runs SET kind = ?, work_project_path = ?, owner = ?, state = ? WHERE id = ?')
        .run(run.kind, projectPath, ref, run.state, run.id);
    }
    const next = reassigned(db, tx, task, 'in-progress');
    const seq = tx.event({
      kind: 'assigned', taskId, fromColumn: task.column, toColumn: next.column, runId: run.id, round: run.round, data: { taken: ref },
    });
    return { projectId, seq, task: next, run };
  });
}

/**
 * Снимает назначение и возвращает карточку в Backlog. `run` — назначение, которое видел вызывающий: ответ прежнего
 * исполнителя с другим ID, поколением или владельцем получает конфликт и нового владельца не трогает. `keepsQueue` решает
 * под замком, ждёт ли запуск новой попытки: тогда тот же резерв остаётся за ним без владельца, а поколение не растёт.
 */
export async function releaseTask(db: DatabaseSync, command: TaskCommand, run: Pick<TaskRun, 'id' | 'taskId' | 'generation' | 'owner'>,
  keepsQueue: () => boolean = () => false): Promise<TaskResult> {
  requireHost(command);
  const { id, taskId, generation, owner } = run;
  return runTaskCommand(db, command, { op: 'release', id, taskId, generation, owner }, (tx) => {
    const projectId = tx.project.id;
    const task = readTask(db, projectId, taskId);
    if (!task) throw new TaskStoreError('task-not-found');
    const open = readOpenRun(db, taskId);
    if (open?.id !== id || open.generation !== generation || open.owner !== owner) throw conflict();
    if (keepsQueue()) sql(db, "UPDATE task_runs SET owner = NULL, state = 'queued' WHERE id = ?").run(id);
    else sql(db, 'UPDATE task_runs SET released_at = ? WHERE id = ?').run(tx.at, id);
    const next = reassigned(db, tx, task, 'backlog');
    const seq = tx.event({
      kind: 'column', taskId, fromColumn: task.column, toColumn: next.column, runId: id, round: open.round, data: { released: open.owner },
    });
    return { projectId, seq, task: next };
  });
}
