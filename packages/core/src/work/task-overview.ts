/**
 * Числа Overview из журнала (этап 8, задача 8.4а): история решений по задачам и шесть недель «добавлено / сделано».
 * Журнал проекта читается одним проходом, а не запросом на каждую карточку.
 */
import type { DatabaseSync } from 'node:sqlite';
import { computerZone } from './db.js';
import { sql } from './sql-statements.js';
import { closedDay, dayInZone, daysBetween, isDoneThisWeek, type TaskAcceptance } from './task-metrics.js';
import type { Task, TaskCloseKind, TaskColumn } from './task-model.js';

interface Row {
  seq: number; at: string; kind: string; taskId: string; fromColumn: TaskColumn | null; toColumn: TaskColumn | null;
  decision: string | null; closeAs: string | null; undo: number | null; fromProject: string | null; fromTask: string | null;
  imported: string | null; gap: string | null; wasClosed: string | null;
}

const EVENTS = (where: string): string => `SELECT seq, at, kind, task_id AS taskId, from_column AS fromColumn, to_column AS toColumn,
    json_extract(data_json, '$.decision') AS decision, json_extract(data_json, '$.closeAs') AS closeAs, json_extract(data_json, '$.undo') AS undo,
    json_extract(data_json, '$.from.projectId') AS fromProject, json_extract(data_json, '$.from.taskId') AS fromTask,
    json_extract(data_json, '$.import') AS imported, json_extract(data_json, '$.gap') AS gap, json_extract(data_json, '$.before.closed.at') AS wasClosed
  FROM task_events WHERE project_id = ? AND ${where} ORDER BY seq`;
const ALL_EVENTS = EVENTS('task_id IS NOT NULL');
const TASK_EVENTS = EVENTS('task_id = ?');

const eventsOf = (db: DatabaseSync, projectId: string, taskId?: string): Row[] => (taskId === undefined
  ? sql(db, ALL_EVENTS).all(projectId) : sql(db, TASK_EVENTS).all(projectId, taskId)) as unknown as Row[];

function byTask(rows: readonly Row[]): Map<string, Row[]> {
  const found = new Map<string, Row[]>();
  for (const row of rows) {
    const list = found.get(row.taskId);
    if (list === undefined) found.set(row.taskId, [row]);
    else list.push(row);
  }
  return found;
}

/** Отменённое и саму отмену история решений не видит. Номера событий свои в каждом проекте. */
function standing(rows: readonly Row[]): Row[] {
  const undone = new Set(rows.flatMap((row) => (row.undo === null ? [] : [row.undo])));
  return rows.filter((row) => row.undo === null && !undone.has(row.seq));
}

function acceptanceOf(db: DatabaseSync, own: readonly Row[]): TaskAcceptance {
  // Задача из другого проекта продолжает свою историю там.
  let history = standing(own);
  let oldest = history;
  for (let from = oldest.find((row) => row.fromTask !== null); from !== undefined; from = oldest.find((row) => row.fromTask !== null)) {
    oldest = standing(eventsOf(db, from.fromProject!, from.fromTask!));
    history = [...oldest, ...history];
  }
  let accepted = false;
  let reopened = false;
  for (const row of history) {
    if (row.closeAs === 'accepted') accepted = true;
    else if (accepted && row.fromColumn === 'done' && row.toColumn !== null && row.toColumn !== 'done') reopened = true;
  }
  return {
    returned: history.some((row) => row.decision === 'return'),
    reopened,
    complete: oldest.some((row) => row.kind === 'created' && row.fromTask === null && row.imported === null),
  };
}

/** По задачам проекта или одной из них; нет в ответе — журнал о задаче молчит. */
export function readTaskAcceptance(db: DatabaseSync, projectId: string, taskId?: string): Map<string, TaskAcceptance> {
  return new Map([...byTask(eventsOf(db, projectId, taskId))].map(([id, rows]) => [id, acceptanceOf(db, rows)]));
}

/** Приёмку окно считает за неделю; запас в день — на разницу поясов окна и проекта. */
const RECENT_DAYS = 8;

/**
 * История решений только тех из названных задач, что приняты за последние дни: остальным она не нужна, а чтение всего
 * журнала на каждой странице списка заметно задерживает хост.
 */
export function readRecentAcceptance(db: DatabaseSync, projectId: string, tasks: readonly Pick<Task, 'id' | 'column' | 'closed'>[], now = Date.now()): Map<string, TaskAcceptance> {
  const timeZone = zoneOf(db, projectId);
  const today = dayInZone(now, timeZone);
  return new Map(tasks
    .filter((task) => task.column === 'done' && task.closed?.kind === 'accepted' && daysBetween(closedDay(task.closed.at, timeZone), today) < RECENT_DAYS)
    .map((task) => [task.id, acceptanceOf(db, eventsOf(db, projectId, task.id))]));
}

export interface TaskWeek { start: string; end: string; added: number; done: number }

const zoneOf = (db: DatabaseSync, projectId: string): string => {
  const stored = sql(db, 'SELECT time_zone FROM task_projects WHERE id = ?').get(projectId)?.['time_zone'];
  return typeof stored === 'string' ? stored : computerZone();
};

const WEEKS = 6;
const dayBefore = (day: string, days: number): string => new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10);

/** Где задача стояла после очередной смены колонки. `closed` — день закрытия в Done; `null` — не в Done или неизвестен. */
interface Step { day: string; column: TaskColumn | null; closed: string | null }

/**
 * Шесть соседних окон по семь дней, последнее кончается сегодня. Отдаются только окна, целиком покрытые журналом. Последнее
 * «сделано» считается по самим карточкам той же функцией, что и «Сделано за неделю».
 */
export function readTaskWeeks(db: DatabaseSync, projectId: string, now = Date.now()): TaskWeek[] {
  const first = sql(db, 'SELECT MIN(at) AS at FROM task_events WHERE project_id = ?').get(projectId)?.['at'];
  if (typeof first !== 'string') return [];
  const timeZone = zoneOf(db, projectId);
  const today = dayInZone(now, timeZone);
  const since = dayInZone(first, timeZone);
  const closed = new Map((sql(db, "SELECT id, closed_at, closed_kind FROM tasks WHERE project_id = ? AND board_column = 'done' AND closed_at IS NOT NULL")
    .all(projectId)).map((row) => [String(row['id']), { at: String(row['closed_at']), kind: String(row['closed_kind']) as TaskCloseKind }]));

  const tasks = [...byTask(eventsOf(db, projectId))].map(([taskId, rows]) => {
    const steps: Step[] = [];
    const bySeq = new Map(rows.map((row) => [row.seq, row]));
    let added: string | null = null;
    for (const row of rows) {
      if (row.toColumn === null && row.kind !== 'removed') continue;
      const day = dayInZone(row.at, timeZone);
      if (row.kind === 'created' && row.fromTask === null && row.imported === null) added = day;
      const column = row.kind === 'removed' ? null : row.toColumn;
      let closedOn: string | null = null;
      if (column === 'done') {
        // Переезд внутри Done даты не меняет; отмена возвращает прежнюю; загрузка из файла её не знает.
        if (row.fromColumn === 'done') closedOn = steps.at(-1)?.closed ?? null;
        else if (row.undo !== null) {
          const was = bySeq.get(row.undo)?.wasClosed;
          closedOn = was == null ? null : closedDay(was, timeZone);
        } else if (row.gap === null) closedOn = day;
      }
      steps.push({ day, column, closed: closedOn });
    }
    // Загрузка записана без времени: день берём из карточки, если она с тех пор не двигалась.
    const last = steps.at(-1);
    const card = closed.get(taskId);
    if (last?.column === 'done' && last.closed === null && card !== undefined) {
      last.closed = closedDay(card.at, timeZone);
      last.day = last.closed;
    }
    return { added, steps };
  });
  const thisWeek = [...closed.values()].filter((card) => isDoneThisWeek({ column: 'done', closed: card }, today, timeZone)).length;

  return Array.from({ length: WEEKS }, (_, index) => {
    const end = dayBefore(today, 7 * (WEEKS - 1 - index));
    const start = dayBefore(end, 6);
    const inside = (day: string | null): boolean => day !== null && day >= start && day <= end;
    return {
      start, end,
      // Удалённая и потом вернувшаяся на конец окна снова на доске: спрашиваем, где она стояла тогда.
      added: tasks.filter((task) => inside(task.added) && task.steps.findLast((step) => step.day <= end)?.column !== null).length,
      done: end === today ? thisWeek : tasks.filter((task) => {
        const state = task.steps.findLast((step) => step.day <= end);
        return state?.column === 'done' && inside(state.closed);
      }).length,
    };
  }).filter((week) => week.start > since);
}
