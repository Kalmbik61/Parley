/**
 * Идентичность проекта задач, номера и журнал событий (этап 5, задача 5.2а). Записи синхронные и принимают базу
 * вызывающего: событие фиксируется вместе с изменением, о котором оно сообщает.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BacklogState } from './board-card.js';
import { computerZone, workDb } from './db.js';
import { sql } from './sql-statements.js';
import { readMap, sharedProjectPaths } from './store.js';
import type { ProjectContextOptions } from './project-context.js';

export type TaskEventKind =
  | 'created' | 'column' | 'assigned' | 'submitted' | 'closed'
  | 'cycle-entered' | 'cycle-left' | 'attempt-started' | 'attempt-ended' | 'updated' | 'removed';

export interface TaskEventInput {
  projectId: string;
  /** Повтор той же пары «команда, номер внутри неё» в проекте не добавляет событие. */
  commandId: string;
  commandIndex: number;
  actor: string;
  kind: TaskEventKind;
  /** ISO 8601 UTC; по умолчанию — сейчас. Порядок событий задаёт не время, а номер в проекте. */
  at?: string;
  taskId?: string;
  fromColumn?: BacklogState;
  toColumn?: BacklogState;
  cycleId?: string;
  runId?: string;
  round?: number;
  attemptId?: string;
  /** Прочие старые и новые значения. */
  data?: Record<string, unknown>;
}

/** Общая папка проекта: связанные рабочие копии дают один путь и видят одни задачи. */
export async function taskProjectPath(projectPath: string, options: ProjectContextOptions = {}): Promise<string> {
  return (await sharedProjectPaths(projectPath, options)).context.projectPath;
}

/** ID проекта по общей папке (`taskProjectPath`); создаёт запись при первом обращении. */
export function ensureTaskProject(db: DatabaseSync, sharedPath: string): string {
  // Сначала запись: из двух одновременных создателей второй ждёт замок и получает строку первого.
  db.prepare('INSERT INTO task_projects (id, path, created_at, time_zone) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO NOTHING')
    .run(randomUUID(), sharedPath, new Date().toISOString(), computerZone());
  return String(db.prepare('SELECT id FROM task_projects WHERE path = ?').get(sharedPath)!['id']);
}

/** Постоянный ID задачи с номером `b-NNN` в проекте; выдаётся при первом обращении. */
export function bindTaskNumber(db: DatabaseSync, projectId: string, number: string): string {
  db.prepare('INSERT INTO task_numbers (project_id, number, task_id) VALUES (?, ?, ?) ON CONFLICT (project_id, number) DO NOTHING')
    .run(projectId, number, randomUUID());
  return String(db.prepare('SELECT task_id FROM task_numbers WHERE project_id = ? AND number = ?').get(projectId, number)!['task_id']);
}

/**
 * Добавляет событие в открытой транзакции вызывающего и возвращает его номер в проекте. Точный повтор (всё, кроме
 * времени) возвращает прежний номер; тот же ключ с другим содержимым — ошибка.
 */
export function appendTaskEvent(db: DatabaseSync, event: TaskEventInput): number {
  if (!db.isTransaction) throw new Error('appendTaskEvent needs an open transaction');
  const content = [
    event.actor, event.kind, event.taskId ?? null, event.fromColumn ?? null, event.toColumn ?? null, event.cycleId ?? null,
    event.runId ?? null, event.round ?? null, event.attemptId ?? null, event.data === undefined ? null : JSON.stringify(event.data),
  ];
  const previous = db.prepare(`SELECT seq, actor, kind, task_id, from_column, to_column, cycle_id, run_id, round, attempt_id, data_json
    FROM task_events WHERE project_id = ? AND command_id = ? AND command_index = ?`)
    .get(event.projectId, event.commandId, event.commandIndex);
  if (previous) {
    const { seq, ...stored } = previous;
    if (Object.values(stored).some((value, index) => value !== content[index])) {
      throw new Error(`Task event conflict: ${event.commandId}/${event.commandIndex}`);
    }
    return Number(seq);
  }
  const row = db.prepare('UPDATE task_projects SET journal_seq = journal_seq + 1 WHERE id = ? RETURNING journal_seq')
    .get(event.projectId);
  if (!row) throw new Error(`Unknown task project: ${event.projectId}`);
  const seq = Number(row['journal_seq']);
  db.prepare(`INSERT INTO task_events (project_id, seq, command_id, command_index, at, actor, kind, task_id,
      from_column, to_column, cycle_id, run_id, round, attempt_id, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    event.projectId, seq, event.commandId, event.commandIndex, event.at ?? new Date().toISOString(), ...content);
  return seq;
}

const SUBMISSIONS = (where: string): string => `SELECT task_id, MAX(seq), at, to_column,
    json_type(data_json, '$.submittedAt') AS stated, json_extract(data_json, '$.submittedAt') AS submitted,
    json_extract(data_json, '$.from.projectId') AS from_project, json_extract(data_json, '$.from.taskId') AS from_task
  FROM task_events WHERE project_id = ? AND ${where}
    AND ((to_column <> 'done' AND from_column IS NOT to_column) OR json_type(data_json, '$.submittedAt') IS NOT NULL)
  GROUP BY task_id`;
const ALL_SUBMISSIONS = SUBMISSIONS('task_id IS NOT NULL');
const ONE_SUBMISSION = SUBMISSIONS('task_id = ?');

/**
 * Когда карточки сданы: время последнего перехода в Review, после которого их не возвращали. Правка карточки его не
 * меняет. Нет в ответе — не сдана либо время неизвестно. `data.submittedAt` ставит перенос из файлов: по этому времени
 * окно находит отчёт, а событие журнала записано чуть позже. Карточка из другого проекта сохраняет время сдачи там.
 */
export function readSubmittedAt(db: DatabaseSync, projectId: string, taskId?: string): Map<string, string> {
  const rows = taskId === undefined ? sql(db, ALL_SUBMISSIONS).all(projectId) : sql(db, ONE_SUBMISSION).all(projectId, taskId);
  const found = new Map<string, string>();
  for (const row of rows) {
    let at = row['stated'] !== null ? row['submitted'] : row['to_column'] === 'review' ? row['at'] : null;
    if (row['stated'] === null && at !== null && row['from_task'] !== null) {
      at = readSubmittedAt(db, String(row['from_project']), String(row['from_task'])).get(String(row['from_task'])) ?? null;
    }
    if (at !== null) found.set(String(row['task_id']), String(at));
  }
  return found;
}

export interface TaskEvent {
  seq: number; at: string; actor: string; kind: TaskEventKind; taskId: string | null;
  fromColumn: BacklogState | null; toColumn: BacklogState | null; cycleId: string | null;
  runId: string | null; round: number | null; attemptId: string | null; data: Record<string, unknown> | null;
}

/** События проекта или одной задачи после `after`, по возрастанию номера. */
export function readTaskEvents(db: DatabaseSync, projectId: string, { taskId, after = 0, limit }: { taskId?: string | undefined; after?: number | undefined; limit: number }): TaskEvent[] {
  const rows = taskId === undefined
    ? sql(db, 'SELECT * FROM task_events WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(projectId, after, limit)
    : sql(db, 'SELECT * FROM task_events WHERE project_id = ? AND task_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(projectId, taskId, after, limit);
  return rows.map(eventOf);
}

export const eventOf = (row: Record<string, unknown>): TaskEvent => ({
  seq: Number(row['seq']), at: String(row['at']), actor: String(row['actor']), kind: row['kind'] as TaskEventKind, taskId: row['task_id'] as string | null,
  fromColumn: row['from_column'] as BacklogState | null, toColumn: row['to_column'] as BacklogState | null, cycleId: row['cycle_id'] as string | null,
  runId: row['run_id'] as string | null, round: row['round'] as number | null, attemptId: row['attempt_id'] as string | null,
  data: row['data_json'] === null ? null : JSON.parse(String(row['data_json'])) as Record<string, unknown>,
});

export type FileTaskEvent = Omit<TaskEventInput, 'projectId' | 'commandId' | 'commandIndex' | 'taskId' | 'at'>;

/**
 * Событие об уже записанном изменении файла бэклога или board.json (режим файлов). Сбой журнала не отменяет запись
 * карточки и не уходит наверх: в истории остаётся пропуск, который покажет сверка (`taskJournalGaps`).
 */
export function recordFileTaskEvent(sharedPath: string, number: string, event: FileTaskEvent): void {
  try {
    const db = workDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const projectId = ensureTaskProject(db, sharedPath);
      const taskId = bindTaskNumber(db, projectId, number);
      const commandId = randomUUID();
      // Комнату по сессиям не раскладываем: пропуск привязки виден в самом назначении.
      const data = typeof event.data?.['taken'] === 'string' && event.data['taken'].includes('/r-')
        ? { ...event.data, gap: 'room-sessions-unknown' } : event.data;
      // Карточка ушла из работы — её отрезки кончаются здесь, даже если процесс живёт дальше. Читаем их до события:
      // после него прежние отрезки уже за чертой.
      const leaves = event.kind === 'removed' || event.toColumn === 'backlog' || event.toColumn === 'done';
      const open = leaves ? readTask(db, projectId, taskId, number).open : undefined;
      appendTaskEvent(db, { ...event, ...(data ? { data } : {}), projectId, commandId, commandIndex: 0, taskId });
      if (open) {
        [...open].forEach(([attemptId, segment], index) => appendTaskEvent(db, {
          projectId, commandId, commandIndex: index + 1, actor: event.actor, kind: 'attempt-ended', taskId, attemptId,
          data: { session: segment.session, workPath: segment.workPath },
        }));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch { /* пропуск в журнале */ }
}

export interface TaskJournalGap {
  number: string;
  journalColumn: BacklogState;
  column: BacklogState;
  /** Когда карточка сменила колонку, неизвестно. */
  at: null;
}

/** Карточки, чья колонка расходится с последней записанной в журнале. Карточки без событий здесь не видны. */
export function taskJournalGaps(db: DatabaseSync, sharedPath: string, cards: Iterable<{ number: string; column: BacklogState }>): TaskJournalGap[] {
  const last = db.prepare(`SELECT e.to_column FROM task_events e
    JOIN task_numbers n ON n.project_id = e.project_id AND n.task_id = e.task_id
    JOIN task_projects p ON p.id = e.project_id
    WHERE p.path = ? AND n.number = ? AND e.to_column IS NOT NULL ORDER BY e.seq DESC LIMIT 1`);
  const gaps: TaskJournalGap[] = [];
  for (const { number, column } of cards) {
    const journalColumn = last.get(sharedPath, number)?.['to_column'] as BacklogState | undefined;
    if (journalColumn !== undefined && journalColumn !== column) gaps.push({ number, journalColumn, column, at: null });
  }
  return gaps;
}

/** Кто и каким процессом работает над задачей. `session` — `w-NNNN/s-NN`, `workPath` — проект работы. */
type SegmentData = {
  session: string;
  workPath: string;
  agent?: { provider: string; model: string | null; role: string | null };
  process?: { pid: number; startedAt: string | null };
  /** Чего о привязке не известно: начало, конец или чья из нескольких карточек плана. */
  gap?: 'start-unknown' | 'end-unknown' | 'card-shared';
  /** Команда только читает запрос: расход есть, а работы над задачей ещё нет. */
  reading?: true;
};
interface FoldedTask {
  number: string;
  column: BacklogState | null;
  removed: boolean;
  /** `taken` последнего назначения. */
  holder: string | undefined;
  /** Сессии, у которых уже был отрезок по этой задаче: после пробуждения он открывается снова. Передавшая карточку сюда не входит. */
  touched: Set<string>;
  open: Map<string, SegmentData>;
}
const sessionKey = (data: { session: string; workPath: string }): string => `${data.workPath}\0${data.session}`;

/**
 * Состояние задачи по событиям с последнего ухода из работы: всё, что было раньше, на отрезки уже не влияет
 * (ушедшая карточка закрывает их и отменяет назначение).
 */
function readTask(db: DatabaseSync, projectId: string, taskId: string, number: string): FoldedTask {
  const task: FoldedTask = { number, column: null, removed: false, holder: undefined, touched: new Set(), open: new Map() };
  const rows = db.prepare(`SELECT kind, to_column, attempt_id, data_json FROM task_events
    WHERE project_id = ? AND task_id = ? AND seq >= coalesce((SELECT seq FROM task_events
      WHERE project_id = ? AND task_id = ? AND (to_column IN ('backlog', 'done') OR kind = 'removed') ORDER BY seq DESC LIMIT 1), 0)
    ORDER BY seq`).all(projectId, taskId, projectId, taskId);
  for (const row of rows) {
    const data = row['data_json'] === null ? {} : JSON.parse(String(row['data_json'])) as Record<string, unknown>;
    if (row['kind'] === 'attempt-started') {
      const segment = data as SegmentData;
      task.open.set(String(row['attempt_id']), segment);
      task.touched.add(sessionKey(segment));
      continue;
    }
    if (row['kind'] === 'attempt-ended') {
      task.open.delete(String(row['attempt_id']));
      // Права открыть отрезок заново конец не даёт: карточка могла уйти из работы или к другой сессии раньше него.
      if (data['gap'] === 'start-unknown') task.touched.add(sessionKey(data as SegmentData));
      continue;
    }
    if (row['to_column'] !== null) task.column = row['to_column'] as BacklogState;
    if (row['kind'] === 'assigned') {
      const taken = String(data['taken']);
      if (taken !== task.holder) for (const key of task.touched) if (key.endsWith(`\0${task.holder}`)) task.touched.delete(key);
      task.holder = taken;
    }
    if (row['kind'] === 'removed') task.removed = true;
    if (row['kind'] === 'removed' || task.column === 'backlog' || task.column === 'done') {
      task.holder = undefined;
      task.touched.clear();
    }
  }
  return task;
}

/** Задачи, где сессия была назначена или имела отрезок, — по индексу `task_events_session`. */
function sessionTasks(db: DatabaseSync, projectId: string, session: string): Map<string, FoldedTask> {
  const rows = db.prepare(`SELECT DISTINCT e.task_id, n.number FROM task_events e
    JOIN task_numbers n ON n.project_id = e.project_id AND n.task_id = e.task_id
    WHERE e.project_id = ? AND e.session = ?`).all(projectId, session);
  return new Map(rows.map(row => {
    const taskId = String(row['task_id']);
    return [taskId, readTask(db, projectId, taskId, String(row['number']))];
  }));
}

interface BoundCard { number: string; shared: boolean; agent?: string; reading?: boolean }
interface SegmentRef { projectPath: string; workId: string; sessionId: string }

/**
 * Карточки, которыми сессия занята не через `taken`: запуск диспетчера (в том числе проверка), попытки плана и этап команды.
 * Агента этапа знает только его попытка: роли у такой сессии нет.
 */
async function boundCards(db: DatabaseSync, ref: SegmentRef, sharedPath: string): Promise<BoundCard[]> {
  const dispatched = db.prepare(`SELECT card_id FROM board_dispatch WHERE work_project_path = ? AND run_ref = ?
    AND state IN ('starting', 'running', 'needs-you')`).all(ref.projectPath, `${ref.workId}/${ref.sessionId}`)
    .map(row => ({ number: String(row['card_id']), shared: false }));
  const staged = db.prepare(`SELECT n.number, a.agent, a.stage FROM task_attempts a JOIN task_numbers n ON n.project_id = a.project_id AND n.task_id = a.task_id
    JOIN task_projects p ON p.id = a.project_id WHERE p.path = ? AND a.work_id = ? AND a.session_id = ?`)
    .all(sharedPath, ref.workId, ref.sessionId).map(row => ({ number: String(row['number']), shared: false, agent: String(row['agent']), reading: row['stage'] === 'parse' }));
  const map = await readMap(ref.projectPath, ref.workId);
  const planned = (map.plans ?? [])
    .filter(plan => plan.status === 'active' && plan.autonomous?.attempts.some(row => row.worker === ref.sessionId || row.verifier === ref.sessionId))
    .flatMap(plan => plan.backlog.map(number => ({ number, shared: plan.backlog.length > 1 })));
  return [...dispatched, ...staged, ...planned];
}

async function segmentChange(ref: SegmentRef, change: (db: DatabaseSync, projectId: string, key: { session: string; workPath: string }) => void,
  prepare?: (db: DatabaseSync, sharedPath: string) => Promise<void>): Promise<void> {
  try {
    const db = workDb();
    // Пока ни одна карточка не менялась, писать нечего: путь проекта (git) не ищем.
    if (!db.prepare('SELECT 1 FROM task_events LIMIT 1').get()) return;
    const sharedPath = await taskProjectPath(ref.projectPath);
    await prepare?.(db, sharedPath);
    db.exec('BEGIN IMMEDIATE');
    try {
      const projectId = db.prepare('SELECT id FROM task_projects WHERE path = ?').get(sharedPath)?.['id'];
      if (projectId !== undefined) change(db, String(projectId), { session: `${ref.workId}/${ref.sessionId}`, workPath: ref.projectPath });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch { /* пропуск в журнале: запуск и выход сессии он не срывает */ }
}

/**
 * Процесс сессии пошёл: открывает отрезок по каждой её задаче. Отрезок прежнего процесса, чей выход не записан
 * (хост перезапустился), закрывается с пометкой `end-unknown`.
 */
export async function startTaskSegments(ref: SegmentRef): Promise<void> {
  let bound: BoundCard[] = [];
  let worker: Pick<SegmentData, 'agent' | 'process'> = {};
  await segmentChange(ref, (db, projectId, key) => {
    const me = sessionKey(key);
    // Карточка плана или запуска может быть ещё без событий: заводим ей номер.
    for (const card of bound) bindTaskNumber(db, projectId, card.number);
    const tasks = sessionTasks(db, projectId, key.session);
    for (const card of bound) {
      const taskId = bindTaskNumber(db, projectId, card.number);
      if (!tasks.has(taskId)) tasks.set(taskId, readTask(db, projectId, taskId, card.number));
    }
    const commandId = randomUUID();
    let index = 0;
    for (const [taskId, task] of tasks) {
      const card = bound.find(row => row.number === task.number);
      let running = false;
      for (const [attemptId, segment] of task.open) {
        if (sessionKey(segment) !== me) continue;
        if (segment.process?.pid === worker.process?.pid && segment.process?.startedAt === worker.process?.startedAt) { running = true; continue; }
        appendTaskEvent(db, { projectId, commandId, commandIndex: index++, actor: 'system', kind: 'attempt-ended', taskId, attemptId, data: { ...key, gap: 'end-unknown' } });
      }
      if (running || task.removed || !(task.holder === key.session || task.touched.has(me) || (card && task.column !== 'done'))) continue;
      appendTaskEvent(db, { projectId, commandId, commandIndex: index++, actor: 'system', kind: 'attempt-started', taskId,
        attemptId: randomUUID(), data: { ...key, ...worker, ...(card?.shared ? { gap: 'card-shared' } : {}), ...(card?.reading ? { reading: true } : {}) } });
    }
  }, async (db, sharedPath) => {
    bound = await boundCards(db, ref, sharedPath);
    const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(row => row.id === ref.sessionId);
    if (!session) return;
    worker = {
      agent: { provider: session.provider, model: session.model ?? null, role: bound.find(card => card.agent !== undefined)?.agent ?? session.role?.name ?? null },
      ...(session.pid === null ? {} : { process: { pid: session.pid, startedAt: session.startedAtProcess ?? null } }),
    };
  });
}

/** Процесс сессии вышел (сон, смена агента, закрытие). Повтор ничего не добавляет. */
export async function endTaskSegments(ref: SegmentRef): Promise<void> {
  await segmentChange(ref, (db, projectId, key) => {
    const me = sessionKey(key);
    const commandId = randomUUID();
    let index = 0;
    const end = (taskId: string, attemptId: string, gap?: SegmentData['gap']): void => {
      appendTaskEvent(db, { projectId, commandId, commandIndex: index++, actor: 'system', kind: 'attempt-ended', taskId, attemptId,
        data: { ...key, ...(gap ? { gap } : {}) } });
    };
    for (const [taskId, task] of sessionTasks(db, projectId, key.session)) {
      for (const [attemptId, segment] of task.open) if (sessionKey(segment) === me) end(taskId, attemptId);
      // Карточку взяла уже идущая сессия: начала отрезка никто не видел.
      if (task.holder === key.session && !task.touched.has(me)) end(taskId, randomUUID(), 'start-unknown');
    }
  });
}
