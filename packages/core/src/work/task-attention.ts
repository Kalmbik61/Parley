/**
 * «Ждёт вас» (этап 8, задача 8.1а). Причины внимания считаются из задач, запусков и срока и нигде не хранятся: чтение и
 * перезапуск ничего не снимают, а снятая причина открывает следующую. Хранится только отсрочка конкретной причины; новая
 * причина того же вида имеет другой ключ и видна сразу.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DispatchText } from './board-dispatch.js';
import { FLOW_APPROVAL, readFlowFindings, readFlowProposal, readFlowRun, type FlowWait } from './flow-store.js';
import { sql } from './sql-statements.js';
import { readTransaction } from './store.js';
import { readTaskMoveStates, requireHuman, runTaskCommand, type TaskCommand } from './task-commands.js';
import { eventOf, readSubmittedAt, type TaskEvent } from './task-events.js';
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
  /** Причина ключом каталога хоста: переводит её хост, `text` тогда не нужен. */
  textKey: DispatchText | null;
  options: string[];
  /** Вопрос — просьба утвердить план: кнопки и замечание окно ставит свои. */
  approval?: boolean;
  /** Попытка остановленной команды: её просит `tasks.flow.continue`. */
  attemptId: string | null;
  dueDate: string | null;
  snoozedUntil: string | null;
}
export interface AttentionResult { projectId: string; seq: number; items: AttentionItem[] }

type Cause = Pick<AttentionItem, 'cause' | 'kind'> & Partial<Pick<AttentionItem, 'at' | 'reason' | 'text' | 'textKey' | 'options' | 'approval' | 'owner' | 'attemptId'>>;

/** Что сказать об ожидании своими словами движка; остальное окно называет по коду причины. */
function waitText(wait: FlowWait | undefined): string | null {
  switch (wait?.reason) {
    case 'setup': return wait.detail || null;
    case 'not-submitted': return wait.lastReply;
    case 'criterion': return wait.failures.at(-1)?.actual ?? null;
    default: return null;
  }
}

/**
 * Источники команды: открытые вопросы, ожидания и паузы запуска, предложение и застрявший разбор. Ключи начинаются с `team:`
 * или `question:`: их причины хост не переводит как записи диспетчера.
 */
function teamCauses(db: DatabaseSync, projectId: string): Map<string, Cause[]> {
  const found = new Map<string, Cause[]>();
  const add = (taskId: unknown, cause: Cause): void => {
    const list = found.get(String(taskId));
    if (list) list.push(cause);
    else found.set(String(taskId), [cause]);
  };
  for (const row of sql(db, "SELECT id, task_id, question_key, text, options_json, created_at FROM task_questions WHERE project_id = ? AND state = 'open' ORDER BY created_at, rowid").all(projectId)) {
    add(row['task_id'], {
      cause: `question:${String(row['id'])}`, kind: 'question', at: String(row['created_at']), text: String(row['text']),
      options: row['options_json'] === null ? [] : JSON.parse(String(row['options_json'])) as string[],
      ...(String(row['question_key']).startsWith(FLOW_APPROVAL) ? { approval: true } : {}),
    });
  }
  // Ждущий и вставший запуск. Вопрос — отдельная строка выше, поэтому остановкой становится первая причина не вопрос.
  const runs = sql(db, `SELECT id FROM task_runs WHERE project_id = ? AND kind = 'flow' AND released_at IS NULL AND state IN ('waiting', 'paused')`).all(projectId);
  for (const { id } of runs) {
    const run = readFlowRun(db, String(id))!;
    const wait = run.waits.find((one) => one.reason !== 'question');
    const reason = run.state === 'paused' ? run.waitReason : wait?.reason;
    if (!reason) continue;
    const since = sql(db, 'SELECT waiting_since FROM task_runs WHERE id = ?').get(run.id)?.['waiting_since'] as string | null;
    add(run.taskId, { cause: `team:${run.id}:${reason}:${since ?? ''}`, kind: 'stop', at: since, reason, text: waitText(wait), attemptId: wait !== undefined && 'attemptId' in wait ? wait.attemptId : null });
  }
  // Предложение и разбор — только пока карточка не начата.
  const proposals = sql(db, `SELECT p.task_id FROM flow_proposals p JOIN tasks t ON t.id = p.task_id AND t.project_id = p.project_id
    WHERE p.project_id = ? AND p.state <> 'dismissed' AND t.board_column = 'backlog'
      AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = p.task_id AND r.released_at IS NULL)`).all(projectId);
  for (const { task_id: taskId } of proposals) {
    const proposal = readFlowProposal(db, String(taskId))!;
    if (proposal.state === 'ready') {
      add(taskId, { cause: `team:proposal:${proposal.version}`, kind: 'proposal', at: proposal.updatedAt, text: proposal.content!.title });
    } else if (proposal.state === 'failed' || (proposal.reason !== null && proposal.reason !== 'question')) {
      add(taskId, { cause: `team:parse:${proposal.attemptId}:${proposal.reason}:${proposal.updatedAt}`, kind: 'stop', at: proposal.updatedAt, reason: proposal.reason });
    }
  }
  return found;
}

function dispatchText(json: string | null): DispatchText | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as DispatchText;
  } catch {
    return null;
  }
}

/** Остановка обычного агента: его запись диспетчера просит человека или упала. Берётся только последний запуск задачи. */
function stopCauses(db: DatabaseSync, projectId: string): Map<string, Cause> {
  const found = new Map<string, Cause>();
  const rows = sql(db, `SELECT r.task_id, r.owner, d.id, d.reason, d.detail, d.detail_text, d.waiting_since, d.updated_at
    FROM task_runs r JOIN board_dispatch d ON d.task_run_id = r.id
    WHERE r.project_id = ? AND d.state IN ('needs-you', 'failed')
      AND r.generation = (SELECT MAX(generation) FROM task_runs WHERE task_id = r.task_id)
    ORDER BY d.updated_at`).all(projectId);
  for (const row of rows) {
    const reason = row['reason'] as string | null;
    const since = row['waiting_since'] as string | null;
    found.set(String(row['task_id']), {
      cause: `stop:${String(row['id'])}:${since ?? ''}:${reason ?? ''}`, kind: 'stop', owner: row['owner'] as string | null,
      at: since ?? String(row['updated_at']), reason, text: String(row['detail']) || null, textKey: dispatchText(row['detail_text'] as string | null),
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
  const team = teamCauses(db, projectId);
  return readTaskList(db, projectId).tasks.filter((task) => task.archivedAt === null && task.column !== 'done').map((task) => {
    const state = states.get(task.id);
    const at = submitted.get(task.id) ?? null;
    const causes: Cause[] = [...(team.get(task.id) ?? [])];
    const stop = stops.get(task.id);
    if (stop) causes.push(stop);
    // Ручной Review без сдачи сюда не входит: принимать там нечего.
    if (task.column === 'review' && state?.submitted === true && state.unaccepted) {
      const kind = state.analysis ? 'findings' : 'result';
      causes.push({ cause: `${kind}:${at ?? ''}`, kind, at, ...(state.analysis ? { text: readFlowFindings(db, task.id)?.findings.answer ?? null } : {}) });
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
          at: null, reason: null, text: null, textKey: null, options: [], owner: null, attemptId: null, ...cause, taskId: task.id, number: task.number, title: task.title,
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

// «Изменилось» (8.1г).

/** Ни разу не читанная задача показывает только неделю: весь журнал с переноса был бы шумом. */
const UNREAD_WINDOW_MS = 7 * 86_400_000;
const CHANGED_TASKS_MAX = 100;
const CHANGED_EVENTS_MAX = 20;

export interface ChangedTask { taskId: string; number: string; title: string; events: TaskEvent[] }
/** `more` — задач с новым, не поместившихся в ответ. */
export interface ChangedResult { projectId: string; seq: number; rows: ChangedTask[]; more: number }

/** Назначения и смены колонки после позиции чтения, по строке на задачу; свежие выше. Своих действий человека нет (Р2). */
export function readChanged(db: DatabaseSync, projectId: string, now = new Date().toISOString()): ChangedResult {
  return readTransaction(db, () => {
    const { seq } = readTaskProject(db, projectId);
    // Обрезка — по задачам: одна шумная не вытесняет остальные.
    const rows = sql(db, `SELECT * FROM (SELECT e.*, t.number, t.title,
        ROW_NUMBER() OVER (PARTITION BY e.task_id ORDER BY e.seq DESC) AS nth, MAX(e.seq) OVER (PARTITION BY e.task_id) AS newest
      FROM task_events e
      JOIN tasks t ON t.id = e.task_id AND t.project_id = e.project_id
      LEFT JOIN task_attention a ON a.task_id = e.task_id AND a.cause = ''
      WHERE e.project_id = ? AND e.actor <> 'human' AND t.archived_at IS NULL
        AND (e.kind = 'assigned' OR (e.from_column IS NOT NULL AND e.to_column IS NOT NULL AND e.from_column <> e.to_column))
        AND ((a.read_seq IS NULL AND e.at > ?) OR e.seq > a.read_seq))
      WHERE nth <= ? ORDER BY newest DESC, seq`).all(projectId, new Date(Date.parse(now) - UNREAD_WINDOW_MS).toISOString(), CHANGED_EVENTS_MAX);
    const found = new Map<string, ChangedTask>();
    const left = new Set<string>();
    for (const row of rows) {
      const taskId = String(row['task_id']);
      let task = found.get(taskId);
      if (!task) {
        if (found.size === CHANGED_TASKS_MAX) { left.add(taskId); continue; }
        task = { taskId, number: String(row['number']), title: String(row['title']), events: [] };
        found.set(taskId, task);
      }
      task.events.push(eventOf(row));
    }
    return { projectId, seq, rows: [...found.values()], more: left.size };
  });
}

/** Прочитано до `seq` включительно — до показанного события, а не до конца журнала; назад позиция не ходит. */
export async function markChangedRead(db: DatabaseSync, command: TaskCommand, { taskId, seq }: { taskId: string; seq: number }): Promise<ChangedResult> {
  requireHuman(command);
  return runTaskCommand(db, command, { op: 'changed-read', taskId, seq }, (tx) => {
    const projectId = tx.project.id;
    if (seq > tx.project.seq) throw new TaskStoreError('task-invalid');
    if (!sql(db, 'SELECT 1 FROM tasks WHERE project_id = ? AND id = ?').get(projectId, taskId)) throw new TaskStoreError('task-not-found');
    sql(db, `INSERT INTO task_attention (project_id, task_id, cause, read_seq) VALUES (?, ?, '', ?)
      ON CONFLICT (task_id, cause) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)`).run(projectId, taskId, seq);
    tx.event({ kind: 'updated', data: { attention: { taskId, read: seq } } });
    return readChanged(db, projectId, tx.at);
  });
}
