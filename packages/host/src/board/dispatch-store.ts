/**
 * Хранилище записей диспетчера доски (план доски, задача 1.3): тонкий слой над SQLite без таймеров и правил.
 *
 * Идентификатор строки — `bd<n>`: n = наибольший номер среди строк + 1, считается в том же запросе, что и вставка.
 * Номер не переиспользуется, потому что `prune` — единственное место, где строки удаляются, и оно никогда не удаляет
 * строку с наибольшим номером.
 * Строка с неизвестным состоянием или битым `target_json` не роняет хост: читается как `cancelled: start-failed`
 * (как `parley-agents/schedules.ts`).
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ALIVE_STATES, BOARD_FINISHED_PER_CARD, TASK_HUMAN, TASK_SYSTEM, TaskStoreError, dbTaskProject, dropQueuedRun, ensureBoardDispatchSchema,
  readLastRun, readRun, readTaskByNumber, releaseTask, reserveTaskRun, runTaskCommand, submitTask,
} from '@parley/core';
import type {
  DispatchReason, DispatchRow, DispatchState, DispatchTarget, DispatchText, DispatchTrigger, TaskCommand, TaskCommandTx, TaskProject,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';

/** Поля копии агента `own` (задача 11.4): новая запись их не знает, пишет их старт и захват. */
type CopyFields = 'copyPath' | 'copyBase' | 'captureAt' | 'branch' | 'filesChanged';

export type NewDispatch = Omit<DispatchRow, 'id' | 'createdAt' | 'updatedAt' | CopyFields> & Partial<Pick<DispatchRow, CopyFields>>;

export interface DispatchStore {
  /** База записей: в ней же лежат задачи. */
  readonly db: DatabaseSync;
  insert(row: NewDispatch): DispatchRow;
  /**
   * Новая запись очереди. Проект в базе — резерв задачи и запись одной транзакцией: занятая карточка отвечает
   * `task-conflict`; у `rule:review` второго владельца нет, запись помнит проверяемое назначение. `check` выполняется прямо
   * перед вставкой. `onMove` — старт вызвало перемещение карточки: повтор того же перемещения возвращает прежнюю запись.
   */
  /** То же внутри чужой команды: задача, её резерв и запись появляются вместе. */
  attach(tx: TaskCommandTx, row: NewDispatch): DispatchRow;
  enqueue(row: NewDispatch, options?: { check?: () => void; onMove?: boolean }): Promise<DispatchRow>;
  /** Завершённая запись снова ждёт старта; в базе — с новым резервом. `null` — состояние уже другое. */
  requeue(row: DispatchRow, patch: Partial<DispatchRow>): Promise<DispatchRow | null>;
  /** Возвращает в Backlog задачу, взятую этой записью: резерв живой записи остаётся в очереди, у завершённой снимается. */
  returnTask(row: DispatchRow): Promise<void>;
  /** Сдаёт в Review задачу, которую держит эта запись; назначение остаётся за исполнителем. */
  submitTask(row: DispatchRow): Promise<void>;
  /** Запись, ведущая этот выделенный запуск (проверка в Review — не она). */
  forRun(taskRunId: string): DispatchRow | null;
  /** Назначение записи всё ещё последнее у задачи; у своего запуска оно ещё и не снято. Проект на файлах — `true`. */
  isCurrent(row: DispatchRow): boolean;
  /** Карточка сейчас у исполнителя записи, а не просто за ней в очереди. Проверка в Review и проект на файлах — `true`. */
  holds(row: DispatchRow): boolean;
  /**
   * `null` — строки нет или её состояние уже другое (при `expect`): тогда ничего не записано. Итоговое состояние той же
   * транзакцией снимает резерв, если карточку так и не взяли.
   */
  update(id: string, patch: Partial<DispatchRow>, expect?: { state: DispatchState }): DispatchRow | null;
  get(id: string): DispatchRow | null;
  scheduledForSession(ref: SessionRef): DispatchRow | null;
  capturing(projectPath: string, cardId: string): boolean;
  scheduleName(id: string): string | null;
  aliveFor(cardProjectPath: string, cardId: string, trigger: DispatchTrigger): DispatchRow | null;
  /** Живые и последние 20 завершённых на карточку. */
  listProject(cardProjectPath: string): DispatchRow[];
  /** Записи своих агентов по всем проектам. */
  listAgentActivity(): DispatchRow[];
  /** История только одного расписания, новые записи сверху. */
  listSchedule(scheduleId: string, limit: number): DispatchRow[];
  listByState(states: readonly DispatchState[]): DispatchRow[];
  noteStart(rowId: string, workId: string, attempt: number, at: string): void;
  startsSince(workId: string, sinceIso: string): number;
  /** starting + running + needs-you + returning + capturing. */
  aliveRuns(workId: string): { cardId: string; needsYou: boolean }[];
  tickedAt(): string | null;
  markTick(at: string): void;
  waiting(workId: string): number;
  /** Последний старт, кроме запусков со сдачей (`done`): паузу между стартами они уже не держат. */
  lastStartAt(): string | null;
  /** Оставляет на карточку `keepPerCard` последних завершённых строк; живые и строка с наибольшим номером целы; строки starts старше суток удаляются. */
  prune(keepPerCard: number): void;
}

interface Raw {
  id: string;
  card_project_path: string;
  work_project_path: string;
  card_id: string;
  work_id: string;
  trigger: string;
  schedule_id: string | null;
  target_json: string;
  provider: string;
  model: string | null;
  worktree: number;
  prompt: string;
  state: string;
  reason: string | null;
  detail: string;
  start_at: string;
  attempts: number;
  retries: number;
  label: string | null;
  run_ref: string | null;
  return_to_json: string | null;
  return_tries: number;
  seen_result: string | null;
  seen_summary_hash: string | null;
  last_seen_at: string | null;
  ack_at: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
  copy_path: string | null;
  copy_base: string | null;
  capture_at: string | null;
  branch: string | null;
  files_changed: number | null;
  detail_text: string | null;
  task_run_id: string | null;
}

const STATES: readonly string[] = [...ALIVE_STATES, 'done', 'failed', 'cancelled', 'expired'];
const DAY_MS = 24 * 60 * 60_000;

/** Поле строки → колонка (без `id`; `target`, `returnTo` и `detailText` пишутся как JSON). */
const COLUMNS = {
  cardProjectPath: 'card_project_path',
  workProjectPath: 'work_project_path',
  cardId: 'card_id',
  workId: 'work_id',
  trigger: 'trigger',
  scheduleId: 'schedule_id',
  target: 'target_json',
  provider: 'provider',
  model: 'model',
  worktree: 'worktree',
  prompt: 'prompt',
  state: 'state',
  reason: 'reason',
  detail: 'detail',
  startAt: 'start_at',
  attempts: 'attempts',
  retries: 'retries',
  returnTo: 'return_to_json',
  returnTries: 'return_tries',
  seenResult: 'seen_result',
  seenSummaryHash: 'seen_summary_hash',
  label: 'label',
  runRef: 'run_ref',
  lastSeenAt: 'last_seen_at',
  ackAt: 'ack_at',
  doneAt: 'done_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  copyPath: 'copy_path',
  copyBase: 'copy_base',
  captureAt: 'capture_at',
  branch: 'branch',
  filesChanged: 'files_changed',
  detailText: 'detail_text',
  taskRunId: 'task_run_id',
} as const satisfies Record<Exclude<keyof DispatchRow, 'id'>, string>;

type Param = string | number | null;

function toParam(field: string, value: unknown): Param {
  if (field === 'target' || field === 'returnTo' || field === 'detailText') return value == null ? null : JSON.stringify(value);
  if (field === 'worktree') return value ? 1 : 0;
  return value as Param;
}

function parse<T>(text: string | null): T | undefined {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function fromRaw(row: Raw): DispatchRow {
  const target = parse<DispatchTarget>(row.target_json);
  const broken = !STATES.includes(row.state) || target === undefined || target === null || typeof target !== 'object';
  const returnTo = parse<DispatchRow['returnTo']>(row.return_to_json) ?? null;
  return {
    id: row.id,
    cardProjectPath: row.card_project_path,
    workProjectPath: row.work_project_path,
    cardId: row.card_id,
    workId: row.work_id,
    trigger: row.trigger as DispatchTrigger,
    scheduleId: row.schedule_id,
    target: (broken ? { kind: 'role', role: '' } : target) as DispatchTarget,
    provider: row.provider,
    model: row.model,
    worktree: row.worktree !== 0,
    prompt: row.prompt,
    state: broken ? 'cancelled' : (row.state as DispatchState),
    reason: broken ? 'start-failed' : (row.reason as DispatchReason | null),
    detail: row.detail,
    startAt: row.start_at,
    attempts: row.attempts,
    retries: row.retries,
    returnTo: broken ? null : returnTo,
    returnTries: row.return_tries,
    seenResult: row.seen_result,
    seenSummaryHash: row.seen_summary_hash,
    label: row.label,
    runRef: row.run_ref,
    lastSeenAt: row.last_seen_at,
    ackAt: row.ack_at,
    doneAt: row.done_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    copyPath: row.copy_path ?? null,
    copyBase: row.copy_base ?? null,
    captureAt: row.capture_at ?? null,
    branch: row.branch ?? null,
    filesChanged: row.files_changed ?? null,
    detailText: parse<DispatchText>(row.detail_text ?? null) ?? null,
    taskRunId: row.task_run_id ?? null,
  };
}

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');
const ALIVE_LIST = [...ALIVE_STATES];

export function createDispatchStore(db: DatabaseSync, now: () => number = Date.now): DispatchStore {
  // База с уже поднятым `user_version`, но без таблиц или новых столбцов (шаг пропущен другой веткой): тот же
  // повторяемый шаг, что у миграции 23, — `IF NOT EXISTS` и проверка каждого столбца.
  ensureBoardDispatchSchema(db);
  const iso = (): string => new Date(now()).toISOString();
  const get = (id: string): DispatchRow | null => {
    const row = db.prepare('SELECT * FROM board_dispatch WHERE id = ?').get(id) as unknown as Raw | undefined;
    return row === undefined ? null : fromRaw(row);
  };
  const many = (sql: string, ...params: Param[]): DispatchRow[] =>
    (db.prepare(sql).all(...params) as unknown as Raw[]).map(fromRaw);

  const commandOf = (project: TaskProject, actor: string, commandId: string = randomUUID()): TaskCommand =>
    ({ projectId: project.id, commandId, actor, generation: project.generation });
  const initiatorOf = ({ trigger }: Pick<DispatchRow, 'trigger'>): string => (trigger === 'delegate' || trigger === 'run' ? TASK_HUMAN : TASK_SYSTEM);
  /** Ключ перемещения — событие, которым карточка в последний раз вошла в колонку правила: у одного входа один запуск. */
  const moveKey = (project: TaskProject, row: NewDispatch): string => {
    const entered = db.prepare(`SELECT MAX(e.seq) AS seq FROM task_events e JOIN task_numbers n ON n.project_id = e.project_id AND n.task_id = e.task_id
      WHERE e.project_id = ? AND n.number = ? AND e.to_column = ? AND e.from_column IS NOT e.to_column`)
      .get(project.id, row.cardId, row.trigger === 'rule:review' ? 'review' : 'in-progress');
    return `${row.trigger}:${row.scheduleId ?? ''}:${row.cardId}:${String(entered?.['seq'] ?? 'import')}`;
  };
  /** Назначение для записи: свой запуск резервирует карточку, проверка запоминает последнее. */
  const bindRun = (tx: TaskCommandTx, row: NewDispatch): string | null => {
    const task = readTaskByNumber(db, tx.project.id, row.cardId);
    if (!task) throw new TaskStoreError('task-not-found');
    if (row.trigger === 'rule:review') {
      if (task.column !== 'review') throw new TaskStoreError('task-conflict');
      // Пока карточку ведёт флоу, проверки идут внутри него.
      const last = readLastRun(db, task.id);
      if (last?.kind === 'flow' && last.releasedAt === null) throw new TaskStoreError('task-conflict');
      return last?.id ?? null;
    }
    return reserveTaskRun(db, tx, task, initiatorOf(row), { workProjectPath: row.workProjectPath }).id;
  };

  return {
    db,
    insert(row) {
      const at = iso();
      const full: Record<string, unknown> = {
        copyPath: null, copyBase: null, captureAt: null, branch: null, filesChanged: null,
        ...row, scheduleId: row.scheduleId ?? null, taskRunId: row.taskRunId ?? null, createdAt: at, updatedAt: at,
      };
      const fields = Object.keys(COLUMNS) as (keyof typeof COLUMNS)[];
      const sql = `INSERT INTO board_dispatch (id, ${fields.map((f) => COLUMNS[f]).join(', ')})
        SELECT 'bd' || (COALESCE(MAX(CAST(SUBSTR(id, 3) AS INTEGER)), 0) + 1), ${placeholders(fields.length)} FROM board_dispatch
        RETURNING id`;
      const out = db.prepare(sql).get(...fields.map((f) => toParam(f, full[f]))) as unknown as { id: string };
      return get(out.id)!;
    },
    attach(tx, row) {
      return this.insert({ ...row, taskRunId: bindRun(tx, row) });
    },
    async enqueue(row, { check, onMove = false } = {}) {
      const project = dbTaskProject(db, row.cardProjectPath);
      if (project === null) {
        check?.();
        return this.insert(row);
      }
      const { cardId, trigger, scheduleId } = row;
      const command = commandOf(project, initiatorOf(row), onMove ? moveKey(project, row) : undefined);
      const id = await runTaskCommand(db, command, { op: 'dispatch', cardId, trigger, scheduleId: scheduleId ?? null }, (tx) => {
        check?.();
        return this.attach(tx, row).id;
      });
      const saved = get(id);
      // Прежнюю запись этого перемещения уже вычистили из истории.
      if (saved === null) throw new TaskStoreError('task-conflict');
      return saved;
    },
    async requeue(row, patch) {
      const project = dbTaskProject(db, row.cardProjectPath);
      if (project === null) return this.update(row.id, patch, { state: row.state });
      const id = await runTaskCommand(db, commandOf(project, TASK_HUMAN), { op: 'dispatch-again', id: row.id }, (tx) => {
        const again = this.update(row.id, { ...patch, taskRunId: bindRun(tx, row) }, { state: row.state });
        if (again === null) throw new TaskStoreError('task-conflict');
        return again.id;
      });
      return get(id);
    },
    async returnTask(row) {
      const project = dbTaskProject(db, row.cardProjectPath);
      const run = row.taskRunId == null ? null : readRun(db, row.taskRunId);
      if (project === null || run === null || run.releasedAt !== null || run.owner === null || run.owner !== row.runRef) return;
      await releaseTask(db, commandOf(project, TASK_SYSTEM), run, () => ALIVE_STATES.has(get(row.id)?.state ?? 'cancelled'));
    },
    async submitTask(row) {
      const project = dbTaskProject(db, row.cardProjectPath);
      const run = row.taskRunId == null ? null : readRun(db, row.taskRunId);
      if (project === null || run === null) throw new TaskStoreError('task-conflict');
      await submitTask(db, commandOf(project, TASK_SYSTEM, `submit:${row.id}:${row.attempts}`), run);
    },
    forRun(taskRunId) {
      return many("SELECT * FROM board_dispatch WHERE task_run_id = ? AND trigger <> 'rule:review' ORDER BY rowid DESC LIMIT 1", taskRunId)[0] ?? null;
    },
    isCurrent(row) {
      if (row.taskRunId == null) return true;
      const run = readRun(db, row.taskRunId);
      return run !== null && readLastRun(db, run.taskId)?.id === run.id && (row.trigger === 'rule:review' || run.releasedAt === null);
    },
    holds(row) {
      if (row.taskRunId == null || row.trigger === 'rule:review') return true;
      const run = readRun(db, row.taskRunId);
      return run !== null && run.releasedAt === null && run.owner !== null && run.owner === row.runRef;
    },
    update(id, given, expect) {
      // Новый `detail` без своего ключа: прежний ключ относился к прежней причине.
      const patch = given.detail !== undefined && given.detailText === undefined ? { ...given, detailText: null } : given;
      const sets: string[] = [];
      const values: Param[] = [];
      for (const [field, column] of Object.entries(COLUMNS)) {
        const value = (patch as Record<string, unknown>)[field];
        if (value === undefined || field === 'updatedAt') continue;
        sets.push(`${column} = ?`);
        values.push(toParam(field, value));
      }
      sets.push('updated_at = ?');
      values.push(patch.updatedAt ?? iso());
      // Справа от `=` — прежнее состояние: повторная запись той же остановки время не двигает.
      if (patch.state === 'needs-you' || patch.state === 'failed') {
        sets.push("waiting_since = CASE WHEN state IN ('needs-you', 'failed') THEN waiting_since ELSE ? END");
        values.push(patch.updatedAt ?? iso());
      }
      const where = expect === undefined ? 'id = ?' : 'id = ? AND state = ?';
      const args = expect === undefined ? [id] : [id, expect.state];
      const write = (): DispatchRow | null => {
        const result = db.prepare(`UPDATE board_dispatch SET ${sets.join(', ')} WHERE ${where}`).run(...values, ...args);
        const row = result.changes === 0 ? null : get(id);
        if (row?.taskRunId != null && row.trigger !== 'rule:review' && !ALIVE_STATES.has(row.state)) dropQueuedRun(db, row.taskRunId);
        return row;
      };
      if (db.isTransaction || patch.state === undefined || ALIVE_STATES.has(patch.state)) return write();
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = write();
        db.exec('COMMIT');
        return row;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    get,
    scheduledForSession({ projectPath, workId, sessionId }) {
      return many(`SELECT * FROM board_dispatch
        WHERE work_project_path = ? AND work_id = ? AND run_ref = ? AND trigger = 'schedule'
        ORDER BY rowid DESC LIMIT 1`, projectPath, workId, `${workId}/${sessionId}`)[0] ?? null;
    },
    capturing(projectPath, cardId) {
      return db.prepare("SELECT 1 FROM board_dispatch WHERE card_project_path = ? AND card_id = ? AND state = 'capturing' LIMIT 1").get(projectPath, cardId) !== undefined;
    },
    scheduleName(id) {
      // В 0.43 у расписания ещё нет колонки name.
      const row = db.prepare('SELECT * FROM agent_schedules WHERE id = ?').get(id);
      return typeof row?.['name'] === 'string' ? row['name'].trim() || null : null;
    },
    aliveFor(cardProjectPath, cardId, trigger) {
      return (
        many(
          `SELECT * FROM board_dispatch WHERE card_project_path = ? AND card_id = ? AND trigger = ? AND state IN (${placeholders(ALIVE_LIST.length)}) ORDER BY rowid DESC LIMIT 1`,
          cardProjectPath, cardId, trigger, ...ALIVE_LIST,
        )[0] ?? null
      );
    },
    listProject(cardProjectPath) {
      const rows = many('SELECT * FROM board_dispatch WHERE card_project_path = ? ORDER BY created_at DESC, rowid DESC', cardProjectPath);
      const finishedSeen = new Map<string, number>();
      return rows.filter((r) => {
        if (ALIVE_STATES.has(r.state)) return true;
        const n = (finishedSeen.get(r.cardId) ?? 0) + 1;
        finishedSeen.set(r.cardId, n);
        return n <= BOARD_FINISHED_PER_CARD;
      });
    },
    listAgentActivity() {
      return many(`SELECT * FROM board_dispatch
        WHERE CASE WHEN json_valid(target_json) THEN
          json_extract(target_json, '$.kind') = 'role' AND json_extract(target_json, '$.role') GLOB 'parley:*'
        END
        ORDER BY rowid DESC`);
    },
    listSchedule(scheduleId, limit) {
      return many('SELECT * FROM board_dispatch WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', scheduleId, limit);
    },
    listByState(states) {
      if (states.length === 0) return [];
      return many(`SELECT * FROM board_dispatch WHERE state IN (${placeholders(states.length)}) ORDER BY start_at, rowid`, ...states);
    },
    noteStart(rowId, workId, attempt, at) {
      db.prepare('INSERT INTO board_dispatch_starts (row_id, work_id, attempt, at) VALUES (?, ?, ?, ?)').run(rowId, workId, attempt, at);
    },
    startsSince(workId, sinceIso) {
      const r = db.prepare('SELECT COUNT(*) AS n FROM board_dispatch_starts WHERE work_id = ? AND at >= ?').get(workId, sinceIso) as unknown as { n: number };
      return r.n;
    },
    aliveRuns(workId) {
      return many(
        `SELECT * FROM board_dispatch WHERE work_id = ? AND state IN ('starting', 'running', 'needs-you', 'returning', 'capturing') ORDER BY start_at, rowid`,
        workId,
      ).map((r) => ({ cardId: r.cardId, needsYou: r.state === 'needs-you' }));
    },
    tickedAt() {
      const r = db.prepare('SELECT ticked_at FROM board_dispatch_clock WHERE id = 1').get() as unknown as { ticked_at: string } | undefined;
      return r?.ticked_at ?? null;
    },
    markTick(at) {
      db.prepare('INSERT INTO board_dispatch_clock (id, ticked_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET ticked_at = excluded.ticked_at').run(at);
    },
    waiting(workId) {
      const r = db.prepare("SELECT COUNT(*) AS n FROM board_dispatch WHERE work_id = ? AND state = 'waiting'").get(workId) as unknown as { n: number };
      return r.n;
    },
    lastStartAt() {
      const r = db.prepare("SELECT MAX(at) AS at FROM board_dispatch_starts WHERE row_id NOT IN (SELECT id FROM board_dispatch WHERE state = 'done')").get() as unknown as { at: string | null };
      return r.at;
    },
    prune(keepPerCard) {
      const keep = Math.max(0, Math.floor(keepPerCard));
      const finished = many(
        `SELECT * FROM board_dispatch WHERE state NOT IN (${placeholders(ALIVE_LIST.length)}) ORDER BY created_at DESC, rowid DESC`,
        ...ALIVE_LIST,
      );
      const top = db.prepare("SELECT id FROM board_dispatch ORDER BY CAST(SUBSTR(id, 3) AS INTEGER) DESC LIMIT 1").get() as unknown as { id: string } | undefined;
      const seen = new Map<string, number>();
      const del = db.prepare('DELETE FROM board_dispatch WHERE id = ?');
      for (const r of finished) {
        const key = `${r.cardProjectPath}\u0000${r.cardId}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        // По записи человек останавливает выделенный запуск: пока он держит карточку, она нужна.
        const holds = r.taskRunId != null && r.trigger !== 'rule:review' && readRun(db, r.taskRunId)?.releasedAt === null;
        if (n > keep && r.id !== top?.id && !holds) del.run(r.id);
      }
      db.prepare('DELETE FROM board_dispatch_starts WHERE at < ?').run(new Date(now() - DAY_MS).toISOString());
    },
  };
}
