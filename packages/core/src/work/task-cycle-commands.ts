/**
 * Старт, завершение и отчёт цикла (этап 8, задача 8.3в). Завершение — одна транзакция: сверка со списком, который видел
 * человек, снимок отчёта, судьба каждой открытой задачи и, если просили, старт следующего цикла. Колонок, исполнителей и
 * писем оно не касается: работающий агент ничего не замечает.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { foldCycle, type CycleEvent, type CyclePoint } from './cycle-report.js';
import { computerZone } from './db.js';
import { sql } from './sql-statements.js';
import { readTransaction } from './store.js';
import { readTaskMoveStates, realDate, requireHuman, runTaskCommand, type TaskCommand, type TaskCommandTx, type TaskMoveSummary } from './task-commands.js';
import { changeCycle, requireGoal, type CycleState } from './task-cycles.js';
import { dayInZone, daysBetween } from './task-metrics.js';
import type { Task, TaskCloseKind, TaskColumn } from './task-model.js';
import { TaskStoreError, readCycleTasks, readTask, readTaskProject, saveTask } from './task-store.js';

export interface TaskCycle {
  id: string; projectId: string; name: string; purpose: string; goalId: string | null;
  /** `YYYY-MM-DD` в поясе проекта, обе даты входят в цикл. */
  startDate: string; endDate: string;
  state: CycleState;
  startedAt: string | null; finishedAt: string | null;
  /** Номера событий старта и завершения: граница отчёта — номер, а не время. */
  startedSeq: number | null; finishedSeq: number | null;
  version: number; createdAt: string; updatedAt: string;
}
export interface CycleFields { name: string; purpose?: string | undefined; goalId?: string | null | undefined; startDate: string; endDate: string }
export interface CycleChange { cycleId: string; version: number }
export interface CycleResult { projectId: string; seq: number; cycle: TaskCycle }

/** `member` — отчёт ещё не закрыт; `moved` и `no-cycle` — судьба открытой задачи при завершении; `left` — вышла раньше. */
export type CycleOutcome = 'member' | 'done' | 'moved' | 'no-cycle' | 'left';
export interface CycleReportTask {
  taskId: string; number: string; title: string; column: TaskColumn; closedKind: TaskCloseKind | null;
  enteredAt: string | null; added: boolean; outcome: CycleOutcome; targetCycleId: string | null;
  /** День последнего выхода; только у `left`. */
  leftAt: string | null;
}
export interface CycleTotals {
  total: number;
  done: number;
  /** Сделанные по видам закрытия; карточка с неизвестным закрытием — в `manual`. */
  closed: Record<TaskCloseKind, number>;
  moved: number; noCycle: number; added: number; left: number;
}
export interface CycleReport {
  /** Когда построен: завершение или «сейчас». */
  at: string;
  startDate: string; endDate: string; timeZone: string;
  totals: CycleTotals;
  /** Утро каждого дня; `end` — момент `at`. */
  days: { day: string; scope: number; done: number }[];
  end: CyclePoint;
  /** Журнал сошёлся с задачами; нет — дневная история неполная, а итоги верны. */
  complete: boolean;
  tasks: CycleReportTask[];
}

/** Правила счёта в снимке: сменятся — прежние отчёты останутся понятны. */
const CALC_VERSION = 1;
/** Ряд отчёта строится по дням: опечатка в годе не должна растянуть его на века. */
const CYCLE_DAYS_MAX = 366;
const CLOSE_KINDS = ['accepted', 'unaccepted', 'manual', 'analysis'] as const satisfies readonly TaskCloseKind[];

const invalid = (): TaskStoreError => new TaskStoreError('task-invalid');
const conflict = (number?: string): TaskStoreError => new TaskStoreError('task-conflict', undefined, undefined, number);
type Row = Record<string, unknown>;
const text = (value: unknown): string | null => (value === null ? null : String(value));
const count = (value: unknown): number | null => (value === null ? null : Number(value));

const cycleOf = (row: Row): TaskCycle => ({
  id: String(row['id']), projectId: String(row['project_id']), name: String(row['name']), purpose: String(row['purpose']), goalId: text(row['goal_id']),
  startDate: String(row['start_date']), endDate: String(row['end_date']), state: row['state'] as CycleState,
  startedAt: text(row['started_at']), finishedAt: text(row['finished_at']), startedSeq: count(row['started_seq']), finishedSeq: count(row['finished_seq']),
  version: Number(row['version']), createdAt: String(row['created_at']), updatedAt: String(row['updated_at']),
});
export function readCycle(db: DatabaseSync, projectId: string, cycleId: string): TaskCycle {
  const row = sql(db, 'SELECT * FROM cycles WHERE project_id = ? AND id = ?').get(projectId, cycleId);
  if (!row) throw new TaskStoreError('task-not-found');
  return cycleOf(row);
}
/** Циклы проекта по датам. */
export const readCycles = (db: DatabaseSync, projectId: string): TaskCycle[] =>
  sql(db, 'SELECT * FROM cycles WHERE project_id = ? ORDER BY start_date, created_at, id').all(projectId).map(cycleOf);

function requireCycle(db: DatabaseSync, projectId: string, { cycleId, version }: CycleChange, state: CycleState): TaskCycle {
  const cycle = readCycle(db, projectId, cycleId);
  if (cycle.version !== version || cycle.state !== state) throw conflict();
  return cycle;
}

const zoneOf = (db: DatabaseSync, projectId: string): string =>
  text(sql(db, 'SELECT time_zone FROM task_projects WHERE id = ?').get(projectId)!['time_zone']) ?? computerZone();

/** Поля цикла в том виде, в каком хранятся. */
export function checkedCycle({ name, purpose = '', goalId = null, startDate, endDate }: CycleFields): Required<{ [K in keyof CycleFields]: Exclude<CycleFields[K], undefined> }> {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > 256 || /[\r\n\0]/.test(trimmed) || purpose.length > 4096 || purpose.includes('\0')) throw invalid();
  if (!realDate(startDate) || !realDate(endDate) || endDate < startDate || daysBetween(startDate, endDate) >= CYCLE_DAYS_MAX) throw invalid();
  return { name: trimmed, purpose: purpose.trim(), goalId, startDate, endDate };
}

/** Новый запланированный цикл внутри команды. */
export function addCycle(db: DatabaseSync, tx: TaskCommandTx, fields: ReturnType<typeof checkedCycle>): TaskCycle {
  const projectId = tx.project.id;
  if (fields.goalId !== null) requireGoal(db, projectId, fields.goalId);
  const id = randomUUID();
  sql(db, `INSERT INTO cycles (id, project_id, name, purpose, goal_id, start_date, end_date, state, version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', 1, ?, ?)`).run(id, projectId, fields.name, fields.purpose, fields.goalId, fields.startDate, fields.endDate, tx.at, tx.at);
  tx.event({ kind: 'updated', cycleId: id, data: { cycle: 'created', after: fields } });
  return readCycle(db, projectId, id);
}

// Отчёт.

/** Журнал задач, которые когда-либо были в цикле: описания из правок здесь не нужны. */
const cycleEvents = (db: DatabaseSync, projectId: string, cycleId: string): CycleEvent[] =>
  sql(db, `SELECT seq, at, kind, task_id, from_column, to_column, cycle_id FROM task_events
    WHERE project_id = ? AND task_id IN (SELECT task_id FROM task_events WHERE project_id = ? AND cycle_id = ?) ORDER BY seq`).all(projectId, projectId, cycleId)
    .map((row) => ({
      seq: Number(row['seq']), at: String(row['at']), kind: row['kind'] as CycleEvent['kind'], taskId: text(row['task_id']),
      fromColumn: row['from_column'] as TaskColumn | null, toColumn: row['to_column'] as TaskColumn | null, cycleId: text(row['cycle_id']),
    }));

/** Выбывшей задачи в проекте уже может не быть: тогда о ней помнит событие удаления. */
function leftTask(db: DatabaseSync, projectId: string, taskId: string): Pick<CycleReportTask, 'number' | 'title' | 'column' | 'closedKind'> {
  const task = readTask(db, projectId, taskId);
  if (task) return { number: task.number, title: task.title, column: task.column, closedKind: task.closed?.kind ?? null };
  const row = sql(db, "SELECT from_column, data_json FROM task_events WHERE project_id = ? AND task_id = ? AND kind = 'removed' ORDER BY seq DESC LIMIT 1").get(projectId, taskId);
  const data = JSON.parse(String(row?.['data_json'] ?? '{}')) as { number?: string; title?: string };
  return { number: data.number ?? '', title: data.title ?? '', column: (row?.['from_column'] ?? 'backlog') as TaskColumn, closedKind: null };
}

/**
 * Итоги — из самих задач, дневные ряды — из журнала: пропуск в журнале портит историю, но не итоги. `fate` решает судьбу
 * задачи состава; без неё отчёт живой.
 */
function buildReport(db: DatabaseSync, cycle: TaskCycle, tasks: readonly Task[], at: string,
  fate: (task: Task) => Pick<CycleReportTask, 'outcome' | 'targetCycleId'> = () => ({ outcome: 'member', targetCycleId: null })): CycleReport {
  const { projectId, startDate, endDate } = cycle;
  const timeZone = zoneOf(db, projectId);
  const fold = foldCycle({
    cycleId: cycle.id, startDate, timeZone, startedSeq: cycle.startedSeq, finishedSeq: cycle.finishedSeq, until: at,
    events: cycleEvents(db, projectId, cycle.id), columns: new Map(tasks.map((task) => [task.id, task.column])),
  });
  const added = new Set(fold.added);
  const done = tasks.filter((task) => task.column === 'done');
  const same = (ids: readonly string[], rows: readonly Task[]): boolean => ids.length === rows.length && rows.every((task) => ids.includes(task.id));
  const members = tasks.map((task): CycleReportTask => ({
    taskId: task.id, number: task.number, title: task.title, column: task.column, closedKind: task.closed?.kind ?? null,
    enteredAt: task.cycleEnteredAt, added: added.has(task.id), leftAt: null, ...fate(task),
  }));
  const present = new Set(tasks.map((task) => task.id));
  const left = fold.left.filter(({ taskId }) => !present.has(taskId)).map(({ taskId, day }): CycleReportTask => ({
    taskId, ...leftTask(db, projectId, taskId), enteredAt: null, added: added.has(taskId), outcome: 'left', targetCycleId: null, leftAt: day,
  }));
  const outcomes = (outcome: CycleOutcome): number => members.filter((task) => task.outcome === outcome).length;
  return {
    at, startDate, endDate, timeZone,
    totals: {
      total: tasks.length, done: done.length,
      closed: Object.fromEntries(CLOSE_KINDS.map((kind) => [kind, done.filter((task) => (task.closed?.kind ?? 'manual') === kind).length])) as CycleTotals['closed'],
      moved: outcomes('moved'), noCycle: outcomes('no-cycle'), added: added.size, left: left.length,
    },
    days: fold.days, end: fold.end, complete: same(fold.members, tasks) && same(fold.done, done), tasks: [...members, ...left],
  };
}

function saveSnapshot(db: DatabaseSync, cycle: TaskCycle, kind: 'start' | 'finish', seq: number, report: CycleReport): void {
  const id = randomUUID();
  const { projectId } = cycle;
  sql(db, `INSERT INTO cycle_snapshots (id, project_id, cycle_id, kind, at, seq, start_date, end_date, time_zone, calc_version, totals_json, days_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, cycle.id, kind, report.at, seq, report.startDate, report.endDate, report.timeZone, CALC_VERSION,
    JSON.stringify(report.totals), JSON.stringify({ days: report.days, end: report.end, complete: report.complete }));
  const insert = sql(db, `INSERT INTO cycle_snapshot_tasks (snapshot_id, project_id, task_id, number, title, board_column, closed_kind, entered_at, added, outcome, target_cycle_id, left_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const task of report.tasks) {
    insert.run(id, projectId, task.taskId, task.number, task.title, task.column, task.closedKind, task.enteredAt, task.added ? 1 : 0, task.outcome, task.targetCycleId, task.leftAt);
  }
}

export interface CycleReportResult { projectId: string; seq: number; cycle: TaskCycle; report: CycleReport }
/** Страница цикла: завершённый читает только снимок, остальные считаются из нынешних задач. */
export function readCycleReport(db: DatabaseSync, projectId: string, cycleId: string, now = new Date().toISOString()): CycleReportResult {
  return readTransaction(db, () => {
    const cycle = readCycle(db, projectId, cycleId);
    const { seq } = readTaskProject(db, projectId);
    if (cycle.state !== 'closed') return { projectId, seq, cycle, report: buildReport(db, cycle, readCycleTasks(db, projectId, cycleId), now) };
    const row = sql(db, "SELECT * FROM cycle_snapshots WHERE cycle_id = ? AND kind = 'finish'").get(cycleId)!;
    return { projectId, seq, cycle, report: {
      at: String(row['at']), startDate: String(row['start_date']), endDate: String(row['end_date']), timeZone: String(row['time_zone']),
      totals: JSON.parse(String(row['totals_json'])) as CycleTotals,
      ...JSON.parse(String(row['days_json'])) as Pick<CycleReport, 'days' | 'end' | 'complete'>,
      tasks: sql(db, 'SELECT * FROM cycle_snapshot_tasks WHERE snapshot_id = ? ORDER BY rowid').all(String(row['id'])).map((task) => ({
        taskId: String(task['task_id']), number: String(task['number']), title: String(task['title']), column: task['board_column'] as TaskColumn,
        closedKind: task['closed_kind'] as TaskCloseKind | null, enteredAt: text(task['entered_at']), added: task['added'] === 1,
        outcome: task['outcome'] as CycleOutcome, targetCycleId: text(task['target_cycle_id']), leftAt: text(task['left_at']),
      })),
    } };
  });
}

// Старт.

function start(db: DatabaseSync, tx: TaskCommandTx, planned: TaskCycle): TaskCycle {
  const { projectId, id } = planned;
  if (sql(db, "SELECT 1 FROM cycles WHERE project_id = ? AND state = 'active'").get(projectId)) throw conflict();
  const today = dayInZone(tx.at, zoneOf(db, projectId));
  // Срок уже прошёл: даты правит человек, а не старт.
  if (planned.endDate < today) throw invalid();
  // Ранний старт сдвигает начало на сегодня, поздний дат не меняет.
  const startDate = planned.startDate < today ? planned.startDate : today;
  const moved = startDate !== planned.startDate;
  const seq = tx.event({
    kind: 'updated', cycleId: id, data: { cycle: 'started', ...(moved ? { before: { startDate: planned.startDate }, after: { startDate } } : {}) },
  });
  sql(db, `UPDATE cycles SET state = 'active', start_date = ?, started_at = ?, started_seq = ?, version = version + 1, updated_at = ? WHERE id = ?`)
    .run(startDate, tx.at, seq, tx.at, id);
  const cycle = readCycle(db, projectId, id);
  saveSnapshot(db, cycle, 'start', seq, buildReport(db, cycle, readCycleTasks(db, projectId, id), tx.at));
  return cycle;
}

export async function startCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version }: CycleChange): Promise<CycleResult> {
  requireHuman(command);
  return runTaskCommand(db, command, { op: 'cycle-start', cycleId, version }, (tx) => {
    const cycle = start(db, tx, requireCycle(db, tx.project.id, { cycleId, version }, 'planned'));
    return { projectId: tx.project.id, seq: cycle.startedSeq!, cycle };
  });
}

// Завершение.

export interface CyclePreview {
  projectId: string; seq: number; cycle: TaskCycle;
  /** Весь состав. `owner` — кто над задачей работает: завершение его не остановит. */
  tasks: { taskId: string; number: string; title: string; column: TaskColumn; version: number; owner: TaskMoveSummary['owner'] }[];
  planned: TaskCycle[];
}
/** Всё, что человек видит перед завершением; из этого же окно собирает команду. */
export function previewCycleFinish(db: DatabaseSync, projectId: string, cycleId: string): CyclePreview {
  return readTransaction(db, () => {
    const cycle = readCycle(db, projectId, cycleId);
    if (cycle.state !== 'active') throw conflict();
    const states = readTaskMoveStates(db, projectId);
    return {
      projectId, seq: readTaskProject(db, projectId).seq, cycle,
      tasks: readCycleTasks(db, projectId, cycleId).map(({ id, number, title, column, version }) => ({ taskId: id, number, title, column, version, owner: states.get(id)?.owner ?? null })),
      planned: readCycles(db, projectId).filter(({ state }) => state === 'planned'),
    };
  });
}

export interface CycleFinish extends CycleChange {
  /** Весь состав с версиями, которые видел человек. `to` — у каждой открытой задачи и ни у одной закрытой. */
  tasks: readonly { taskId: string; version: number; to?: 'next' | 'none' | undefined }[];
  next: CycleChange | { create: CycleFields } | null;
  startNext: boolean;
}
export interface CycleFinishResult extends CycleResult { next: TaskCycle | null }

/** Состав тот же, что видел человек: ни одной лишней, пропавшей или изменённой задачи. */
function requireSameTasks(tasks: readonly Task[], seen: CycleFinish['tasks']): Map<string, 'next' | 'none' | undefined> {
  const wanted = new Map(seen.map((row) => [row.taskId, row]));
  if (wanted.size !== seen.length) throw invalid();
  for (const task of tasks) if (wanted.get(task.id)?.version !== task.version) throw conflict(task.number);
  if (tasks.length !== seen.length) throw conflict();
  // Версии совпали, значит и колонки те же: лишнее или забытое решение — ошибка запроса, а не чужая правка.
  if (tasks.some((task) => (task.column === 'done') !== (wanted.get(task.id)!.to === undefined))) throw invalid();
  return new Map(seen.map(({ taskId, to }) => [taskId, to]));
}

export async function finishCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version, tasks: seen, next: wanted, startNext }: CycleFinish): Promise<CycleFinishResult> {
  requireHuman(command);
  const create = wanted !== null && 'create' in wanted ? checkedCycle(wanted.create) : null;
  const known = wanted !== null && !('create' in wanted) ? { cycleId: wanted.cycleId, version: wanted.version } : null;
  const input = { op: 'cycle-finish', cycleId, version, tasks: seen, next: create ? { create } : known, startNext };
  return runTaskCommand(db, command, input, (tx) => {
    const projectId = tx.project.id;
    const active = requireCycle(db, projectId, { cycleId, version }, 'active');
    const tasks = readCycleTasks(db, projectId, cycleId);
    const to = requireSameTasks(tasks, seen);
    if (wanted === null && (startNext || [...to.values()].includes('next'))) throw invalid();
    const planned = create ? addCycle(db, tx, create) : known ? requireCycle(db, projectId, known, 'planned') : null;

    // Всё, что случится с задачами дальше, в отчёт уже не входит.
    const finishedSeq = tx.event({ kind: 'updated', cycleId, data: { cycle: 'finished' } });
    saveSnapshot(db, active, 'finish', finishedSeq, buildReport(db, { ...active, finishedSeq }, tasks, tx.at, (task) =>
      task.column === 'done' ? { outcome: 'done', targetCycleId: null }
        : to.get(task.id) === 'next' ? { outcome: 'moved', targetCycleId: planned!.id } : { outcome: 'no-cycle', targetCycleId: null }));
    sql(db, "UPDATE cycles SET state = 'closed', finished_at = ?, finished_seq = ?, version = version + 1, updated_at = ? WHERE id = ?").run(tx.at, finishedSeq, tx.at, cycleId);
    for (const task of tasks) {
      if (task.column === 'done') continue;
      const target = to.get(task.id) === 'next' ? planned!.id : null;
      saveTask(db, changeCycle(tx, { ...task, version: task.version + 1, updatedAt: tx.at }, target, 'finished'));
    }
    const next = planned && startNext ? start(db, tx, planned) : planned;
    return { projectId, seq: readTaskProject(db, projectId).seq, cycle: readCycle(db, projectId, cycleId), next };
  });
}

// Запланированные циклы (8.3б).

export interface CyclesResult { projectId: string; seq: number; cycles: TaskCycle[] }
export type CyclePatch = { [K in keyof CycleFields]?: CycleFields[K] | undefined };

async function planCommand(db: DatabaseSync, command: TaskCommand, input: object, body: (tx: TaskCommandTx) => void): Promise<CyclesResult> {
  requireHuman(command);
  return runTaskCommand(db, command, input, (tx) => {
    body(tx);
    const projectId = tx.project.id;
    return { projectId, seq: readTaskProject(db, projectId).seq, cycles: readCycles(db, projectId) };
  });
}

/** Новый цикл всегда запланированный: даты его сами не запускают. */
export async function createCycle(db: DatabaseSync, command: TaskCommand, fields: CycleFields): Promise<CyclesResult> {
  const clean = checkedCycle(fields);
  return planCommand(db, command, { op: 'cycle-create', ...clean }, (tx) => { addCycle(db, tx, clean); });
}

/** У идущего меняются только название и цель периода: от дат зависит темп за прошедшие дни. */
export async function updateCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version }: CycleChange, patch: CyclePatch): Promise<CyclesResult> {
  if (Object.values(patch).every((value) => value === undefined)) throw invalid();
  return planCommand(db, command, { op: 'cycle-update', cycleId, version, ...patch }, (tx) => {
    const before = readCycle(db, tx.project.id, cycleId);
    const fixed = [patch.goalId, patch.startDate, patch.endDate].some((value) => value !== undefined);
    if (before.version !== version || before.state === 'closed' || (before.state === 'active' && fixed)) throw conflict();
    const next = checkedCycle({
      name: patch.name ?? before.name, purpose: patch.purpose ?? before.purpose, goalId: patch.goalId === undefined ? before.goalId : patch.goalId,
      startDate: patch.startDate ?? before.startDate, endDate: patch.endDate ?? before.endDate,
    });
    if (next.goalId !== null) requireGoal(db, tx.project.id, next.goalId);
    sql(db, 'UPDATE cycles SET name = ?, purpose = ?, goal_id = ?, start_date = ?, end_date = ?, version = ?, updated_at = ? WHERE id = ?')
      .run(next.name, next.purpose, next.goalId, next.startDate, next.endDate, version + 1, tx.at, cycleId);
    tx.event({ kind: 'updated', cycleId, data: { cycle: 'updated', after: next } });
  });
}

/** Удалить можно только запланированный: задачи выходят из него, оставаясь в своих колонках. */
export async function removeCycle(db: DatabaseSync, command: TaskCommand, { cycleId, version }: CycleChange): Promise<CyclesResult> {
  return planCommand(db, command, { op: 'cycle-remove', cycleId, version }, (tx) => {
    const projectId = tx.project.id;
    requireCycle(db, projectId, { cycleId, version }, 'planned');
    for (const task of readCycleTasks(db, projectId, cycleId)) {
      saveTask(db, changeCycle(tx, { ...task, version: task.version + 1, updatedAt: tx.at }, null, 'edit'));
    }
    sql(db, 'DELETE FROM cycles WHERE project_id = ? AND id = ?').run(projectId, cycleId);
    tx.event({ kind: 'updated', cycleId, data: { cycle: 'removed' } });
  });
}
