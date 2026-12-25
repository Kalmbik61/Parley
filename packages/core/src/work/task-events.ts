/**
 * Идентичность проекта задач, номера и журнал событий (этап 5, задача 5.2а). Записи синхронные и принимают базу
 * вызывающего: событие фиксируется вместе с изменением, о котором оно сообщает.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BacklogState } from './board-card.js';
import { workDb } from './db.js';
import { sharedProjectPaths } from './store.js';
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
  db.prepare('INSERT INTO task_projects (id, path, created_at) VALUES (?, ?, ?) ON CONFLICT (path) DO NOTHING')
    .run(randomUUID(), sharedPath, new Date().toISOString());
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
      appendTaskEvent(db, { ...event, projectId, commandId: randomUUID(), commandIndex: 0, taskId: bindTaskNumber(db, projectId, number) });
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
