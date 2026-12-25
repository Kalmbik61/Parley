/**
 * «Ждёт вас» (этап 8, задача 8.1а). Причины внимания считаются из задач, запусков и срока и нигде не хранятся: чтение и
 * перезапуск ничего не снимают, а снятая причина открывает следующую. Хранится только отсрочка конкретной причины; новая
 * причина того же вида имеет другой ключ и видна сразу.
 */
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import { readTransaction } from './store.js';
import { readTaskMoveStates, requireHuman, runTaskCommand, type TaskCommand } from './task-commands.js';
import { readSubmittedAt } from './task-events.js';
import { projectZone } from './task-goals.js';
import { dayInZone } from './task-metrics.js';
import { TaskStoreError, readTaskList, readTaskProject } from './task-store.js';
import type { Task } from './task-model.js';
import { wallClock, zoneClock } from './zone.js';

/** В порядке важности: так же идут строки. */
export const ATTENTION_KINDS = ['question', 'proposal', 'stop', 'result', 'findings', 'due'] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export interface AttentionItem {
  cause: string;
  kind: AttentionKind;
  taskId: string;
  number: string;
  title: string;
  version: number;
  /** `taken` исполнителя — сессия или комната; у срока и свободной задачи `null`. */
  owner: string | null;
  at: string | null;
  /** Код причины остановки. */
  reason: string | null;
  text: string | null;
  options: string[];
  dueDate: string | null;
  snoozedUntil: string | null;
}
export interface AttentionResult { projectId: string; seq: number; items: AttentionItem[] }

type Cause = Pick<AttentionItem, 'cause' | 'kind'> & Partial<Pick<AttentionItem, 'at' | 'reason' | 'text' | 'options' | 'owner'>>;

/**
 * Источники команды: вопросы, ожидания и предложения (`task_questions`, `flow_proposals`). Пока движок не подключён (8.1в),
 * причин от него нет.
 */
const teamCauses = (): Map<string, Cause[]> => new Map();

/** Остановка обычного агента: его запись диспетчера просит человека или упала. Берётся только последний запуск задачи. */
function stopCauses(db: DatabaseSync, projectId: string): Map<string, Cause> {
  const found = new Map<string, Cause>();
  const rows = sql(db, `SELECT r.task_id, r.owner, d.id, d.reason, d.attempts, d.detail, d.detail_text, d.updated_at
    FROM task_runs r JOIN board_dispatch d ON d.task_run_id = r.id
    WHERE r.project_id = ? AND d.state IN ('needs-you', 'failed')
      AND r.generation = (SELECT MAX(generation) FROM task_runs WHERE task_id = r.task_id)
    ORDER BY d.updated_at`).all(projectId);
  for (const row of rows) {
    const reason = row['reason'] as string | null;
    found.set(String(row['task_id']), {
      cause: `stop:${String(row['id'])}:${Number(row['attempts'])}:${reason ?? ''}`, kind: 'stop', owner: row['owner'] as string | null,
      at: String(row['updated_at']), reason, text: (row['detail_text'] as string | null) ?? (String(row['detail']) || null),
    });
  }
  return found;
}

/** Все причины всех задач проекта, по задаче в порядке важности. */
function causesOf(db: DatabaseSync, projectId: string, now: string): { task: Task; causes: Cause[] }[] {
  const today = dayInZone(now, projectZone(db, projectId));
  const states = readTaskMoveStates(db, projectId);
  const submitted = readSubmittedAt(db, projectId);
  const stops = stopCauses(db, projectId);
  const team = teamCauses();
  return readTaskList(db, projectId).tasks.filter((task) => task.archivedAt === null && task.column !== 'done').map((task) => {
    const state = states.get(task.id);
    const at = submitted.get(task.id) ?? null;
    const causes: Cause[] = [...(team.get(task.id) ?? [])];
    const stop = stops.get(task.id);
    if (stop) causes.push(stop);
    // Ручной Review без сдачи сюда не входит: принимать там нечего.
    if (task.column === 'review' && state?.submitted === true && state.unaccepted) {
      const kind = state.analysis ? 'findings' : 'result';
      causes.push({ cause: `${kind}:${at ?? ''}`, kind, at });
    }
    if (task.dueDate !== null && task.dueDate < today) causes.push({ cause: `due:${task.dueDate}`, kind: 'due', at: task.dueDate });
    const owner = state?.owner?.ref ?? null;
    causes.sort((a, b) => ATTENTION_KINDS.indexOf(a.kind) - ATTENTION_KINDS.indexOf(b.kind));
    return { task, causes: causes.map((cause) => ({ owner, ...cause })) };
  });
}

/**
 * По одной строке на задачу — самой важной неотложенной причине, и отдельно отложенные с временем возврата. Порядок: по виду,
 * внутри вида старые выше. Время — параметр: отсрочка, истёкшая при выключенном хосте, проверяется заново.
 */
export function readAttention(db: DatabaseSync, projectId: string, now = new Date().toISOString()): AttentionResult {
  return readTransaction(db, () => {
    const { seq } = readTaskProject(db, projectId);
    const snoozed = new Map(sql(db, "SELECT task_id, cause, snoozed_until FROM task_attention WHERE project_id = ? AND cause <> ''").all(projectId)
      .map((row) => [`${String(row['task_id'])}\0${String(row['cause'])}`, row['snoozed_until'] as string | null]));
    const items = causesOf(db, projectId, now).flatMap(({ task, causes }) => {
      let shown = false;
      return causes.flatMap((cause): AttentionItem[] => {
        const until = snoozed.get(`${task.id}\0${cause.cause}`) ?? null;
        const asleep = until !== null && until > now;
        if (!asleep && shown) return [];
        shown ||= !asleep;
        return [{
          at: null, reason: null, text: null, options: [], owner: null, ...cause, taskId: task.id, number: task.number, title: task.title,
          version: task.version, dueDate: task.dueDate, snoozedUntil: asleep ? until : null,
        }];
      });
    });
    items.sort((a, b) => ATTENTION_KINDS.indexOf(a.kind) - ATTENTION_KINDS.indexOf(b.kind)
      || (a.at ?? '').localeCompare(b.at ?? '') || a.number.localeCompare(b.number));
    return { projectId, seq, items };
  });
}

/** 09:00 следующего дня в поясе проекта, моментом времени. */
function tomorrowMorning(now: string, timeZone: string): string {
  const day = new Date(Date.parse(dayInZone(now, timeZone)) + 86_400_000).toISOString().slice(0, 10);
  const wall = Date.parse(`${day}T09:00:00.000Z`);
  const clock = zoneClock(timeZone)!;
  // Смещение берётся у самого момента: вторая подстановка исправляет ошибку в день перевода часов.
  let at = wall - (wallClock(clock, wall) - wall);
  at -= wallClock(clock, at) - wall;
  return new Date(at).toISOString();
}

/** Отложить конкретную причину до завтра 09:00 или вернуть её сейчас. Причины уже нет — `task-conflict`. */
export async function snoozeAttention(db: DatabaseSync, command: TaskCommand, { taskId, cause, snooze }: { taskId: string; cause: string; snooze: boolean }): Promise<AttentionResult> {
  requireHuman(command);
  return runTaskCommand(db, command, { op: 'attention-snooze', taskId, cause, snooze }, (tx) => {
    const projectId = tx.project.id;
    const found = causesOf(db, projectId, tx.at).find((one) => one.task.id === taskId);
    if (!found?.causes.some((one) => one.cause === cause)) throw new TaskStoreError('task-conflict');
    if (snooze) {
      sql(db, `INSERT INTO task_attention (project_id, task_id, cause, snoozed_until) VALUES (?, ?, ?, ?)
        ON CONFLICT (task_id, cause) DO UPDATE SET snoozed_until = excluded.snoozed_until`)
        .run(projectId, taskId, cause, tomorrowMorning(tx.at, projectZone(db, projectId)));
    } else {
      sql(db, 'DELETE FROM task_attention WHERE task_id = ? AND cause = ?').run(taskId, cause);
    }
    // Без `taskId`: в историю задачи отсрочка не идёт, событие нужно только другим окнам.
    tx.event({ kind: 'updated', data: { attention: { taskId, cause, snooze } } });
    return readAttention(db, projectId, tx.at);
  });
}
