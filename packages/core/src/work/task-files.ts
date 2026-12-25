/**
 * Карточки проекта из базы в виде прежних файлов (этап 5, задача 5.3ж). Основа — файлы, с которых проект перевели:
 * меняются только строки изменённых карточек, остальные байты остаются. Ничего не пишет.
 */
import type { DatabaseSync } from 'node:sqlite';
import { appendSource, backlogForeignText, insertBlock, localState, parseBacklog, parseItems, patchBlock } from './backlog.js';
import type { BacklogLocalState, BacklogPatch, BacklogSuggestion, ParsedItem, SuggestionKind } from './backlog.js';
import { boardItems } from './board-meta.js';
import type { BoardItem, BoardItemMeta, BoardMeta } from './board-meta.js';
import { sql } from './sql-statements.js';
import { SHARED_FILE_LIMIT, SharedStateError } from './store.js';
import type { Task } from './task-model.js';
import { readTaskList } from './task-store.js';
import { parseBoardStrict, readLastRun, transferFiles } from './task-transfers.js';
import type { LastRun, TaskTransfer, TaskTransferProblem } from './task-transfers.js';

export interface RenderedFiles {
  /** Содержимое файлов; null — файла не должно быть. */
  files: Record<'backlog' | 'board' | 'suggestions', string | null>;
  problems: TaskTransferProblem[];
  /** Поля карточек, которым в файлах нет места: они остаются в базе. */
  losses: { number: string; fields: string[] }[];
}

/**
 * Чья карточка сейчас. Открытое назначение — его владельца. Снятое считается, только если карточка после него не меняла
 * колонку (сессия закрылась, а работа осталась в In progress или Review) либо закрылась: ручной ход после отзыва прежнего
 * владельца не возвращает.
 */
function ownerOf(db: DatabaseSync, task: Task, run: LastRun | null): string | null {
  if (!run || task.column === 'backlog') return null;
  if (run.open) return run.owner;
  const moved = sql(db, `SELECT 1 FROM task_events WHERE project_id = ? AND task_id = ? AND to_column IS NOT NULL AND from_column IS NOT to_column AND to_column <> 'done'
    AND (seq > ? OR (seq = ? AND to_column = 'backlog')) LIMIT 1`);
  const last = Number(sql(db, 'SELECT coalesce(MAX(seq), 0) AS seq FROM task_events WHERE project_id = ? AND task_id = ? AND run_id = ?')
    .get(task.projectId, task.id, run.id)!['seq']);
  return moved.get(task.projectId, task.id, last, last) ? null : run.owner;
}

/** Время последнего прихода в Review после перевода проекта. */
function reviewedAt(db: DatabaseSync, task: Task, journalSeq: number): string | undefined {
  const row = sql(db, "SELECT at FROM task_events WHERE project_id = ? AND task_id = ? AND to_column = 'review' AND seq > ? ORDER BY seq DESC LIMIT 1")
    .get(task.projectId, task.id, journalSeq);
  return row && String(row['at']);
}

/** Строка board.json: у нетронутой карточки прежняя, иначе — даты из базы. Неизвестная дата не выдумывается. */
function metaOf(task: Task, was: BoardItem | undefined, row: BoardItemMeta | undefined, run: LastRun | null, owner: string | null,
  importedAt: string, reviewed: string | undefined): BoardItemMeta | undefined {
  const next: BoardItemMeta = { ...row };
  if (!was && task.createdAt !== null) next.created = task.createdAt;
  if (task.column === 'backlog') {
    if (was?.state !== 'backlog') { delete next.sent; delete next.review; }
  } else {
    // Назначение, перенесённое без времени отправки, получило время переноса: в файл оно не идёт.
    if (owner !== null && run && !(was?.taken === owner && run.createdAt <= importedAt)) next.sent = run.createdAt;
    if (task.column === 'in-progress') delete next.review;
    else if (reviewed !== undefined) next.review = reviewed;
  }
  return Object.keys(next).length === 0 ? row : next;
}

function patchOf(task: Task, item: ParsedItem | null, owner: string | null): BacklogPatch {
  const checked = task.column === 'done';
  const done = checked ? task.closed?.at.slice(0, 10) : undefined;
  // У закрытой карточки без назначения в базе строка помнит прежнюю ссылку.
  const taken = owner ?? (checked && item?.checked ? item.taken : undefined);
  return {
    ...(item && item.title !== task.title ? { title: task.title } : {}),
    ...(item && item.details !== task.description ? { details: task.description } : {}),
    ...((item?.checked ?? false) !== checked ? { checked } : {}),
    ...(item?.taken !== taken ? { taken: taken ?? null } : {}),
    ...(item?.done !== done && (checked || item?.checked) ? { done: done ?? null } : {}),
  };
}

function renderSuggestions(db: DatabaseSync, projectId: string, state: BacklogLocalState): void {
  const counters = sql(db, 'SELECT task_seq, suggestion_seq FROM task_projects WHERE id = ?').get(projectId)!;
  state.backlogSeq = Number(counters['task_seq']);
  state.suggestionSeq = Number(counters['suggestion_seq']);
  const rows = sql(db, `SELECT s.*, n.number FROM task_suggestions s LEFT JOIN task_numbers n ON n.project_id = s.project_id AND n.task_id = s.task_id
    WHERE s.project_id = ? ORDER BY s.created_at, s.id`).all(projectId);
  for (const row of rows) {
    const next: BacklogSuggestion = {
      id: String(row['id']), kind: row['kind'] as SuggestionKind, title: String(row['title']), details: String(row['details']), why: String(row['why']),
      workId: String(row['work_id']), sessionId: String(row['session_id']), createdAt: String(row['created_at']),
      status: row['status'] as BacklogSuggestion['status'], ...(row['number'] === null ? {} : { backlogId: String(row['number']) }),
    };
    const known = state.suggestions.find((item) => item.id === next.id);
    if (known) Object.assign(known, next); else state.suggestions.push(next);
  }
}

/**
 * Собирает файлы из текущего состояния базы и читает их обратно прежним парсером: каждая карточка обязана совпасть.
 * `ownerless` — решение человека для карточек в In progress и Review без исполнителя: в файле такой колонки не бывает.
 */
export function renderTaskFiles(db: DatabaseSync, projectId: string, base: TaskTransfer, options: { ownerless?: 'backlog' | undefined } = {}): RenderedFiles {
  const files = transferFiles(db, base.id);
  const template = files.backlog.after;
  const board = parseBoardStrict(files.board.before ?? '', files.board.before === null);
  const importedAt = base.finishedAt!;
  const { journalSeq } = base.data as { journalSeq: number };
  const problems: TaskTransferProblem[] = [];
  const losses: RenderedFiles['losses'] = [];

  const source = template ?? '';
  const blocks = parseItems(source);
  const before = new Map(boardItems({ source, version: '', items: parseBacklog(source) }, board).map((item) => [item.id!, item]));
  const meta: BoardMeta = { ...board, items: { ...board.items } };
  const targets = new Map<string, { task: Task; owner: string | null }>();
  for (const stored of readTaskList(db, projectId).tasks.sort((a, b) => Number(a.number.slice(2)) - Number(b.number.slice(2)))) {
    const run = readLastRun(db, stored.id);
    // Место в очереди: исполнитель ещё не известен.
    if (run?.open && run.owner === null) problems.push({ code: 'card-busy', number: stored.number, detail: stored.title });
    const owner = ownerOf(db, stored, run);
    const ownerless = owner === null && (stored.column === 'in-progress' || stored.column === 'review');
    if (ownerless && options.ownerless === undefined) problems.push({ code: 'column-without-owner', number: stored.number, detail: stored.title });
    const task: Task = ownerless ? { ...stored, column: 'backlog' } : stored;
    targets.set(task.number, { task, owner });

    const was = before.get(task.number);
    const row = metaOf(task, was, board.items[task.number], run, owner, importedAt, reviewedAt(db, task, journalSeq));
    if (row) meta.items[task.number] = row;
    const lost = [
      ...(ownerless ? ['column'] : []), ...(task.priority === 'none' ? [] : ['priority']),
      ...(['dueDate', 'workId', 'goalId', 'cycleId', 'archivedAt'] as const).filter((name) => task[name] !== null),
      ...(task.closed && task.closed.kind !== 'manual' ? ['closed'] : []), ...(task.section === null && was?.section ? ['section'] : []),
    ];
    if (lost.length > 0) losses.push({ number: task.number, fields: lost });
  }

  let text = source;
  // Снизу вверх: смещения блоков выше ещё верны.
  for (const block of [...blocks].reverse()) {
    const target = targets.get(block.id!);
    text = patchBlock(text, block, target ? patchOf(target.task, block, target.owner) : null);
  }
  try {
    for (const { task, owner } of targets.values()) {
      const was = before.get(task.number);
      if (!was) {
        text = appendSource(text, task.number, { title: task.title, details: task.description,
          ...(task.section === null ? {} : { section: task.section }), ...(task.author === null ? {} : { by: task.author }) });
        text = patchBlock(text, parseItems(text).find((item) => item.id === task.number)!, patchOf(task, null, owner));
      } else if (task.section !== null && task.section !== was.section) {
        const block = parseItems(text).find((item) => item.id === task.number)!;
        const raw = text.slice(block.start, block.end).replace(/^\uFEFF/, '');
        text = insertBlock(text.slice(0, block.start) + text.slice(block.end), /[\r\n]$/.test(raw) ? raw : raw + (/\r\n|\n|\r/.exec(text)?.[0] ?? '\n'), task.section);
      }
    }
    if (blocks.length === targets.size && blocks.every((block) => targets.get(block.id!)?.task.section === block.section) &&
        backlogForeignText(text) !== backlogForeignText(source)) problems.push({ code: 'verification-failed', path: files.backlog.path });
  } catch (error) {
    if (!(error instanceof SharedStateError)) throw error;
    problems.push({ code: 'card-unrepresentable', path: files.backlog.path, detail: error.code });
  }

  const state = JSON.parse(files.suggestions.after!) as BacklogLocalState;
  renderSuggestions(db, projectId, state);
  const result: RenderedFiles['files'] = {
    backlog: template === null && targets.size === 0 ? null : text,
    board: same(meta, board) ? files.board.before : `${JSON.stringify(meta, null, 2)}\n`,
    // Файл без единого изменения возвращается теми же байтами, а пустое состояние не заводит нового файла.
    suggestions: files.suggestions.before === null
      ? (same(state, localState('', true)) ? null : `${JSON.stringify(state, null, 2)}\n`)
      : same(state, JSON.parse(files.suggestions.before)) ? files.suggestions.before : `${JSON.stringify(state, null, 2)}\n`,
  };
  problems.push(...readBack(result, files, targets));
  return { files: result, problems, losses };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Прежний парсер читает собранное: каждая карточка совпадает с базой, лишних и пропавших нет. */
function readBack(result: RenderedFiles['files'], files: ReturnType<typeof transferFiles>, targets: ReadonlyMap<string, { task: Task; owner: string | null }>): TaskTransferProblem[] {
  const problems: TaskTransferProblem[] = [];
  const check = <T>(path: string, read: () => T): T | null => {
    try { return read(); } catch (error) {
      if (!(error instanceof SharedStateError || error instanceof SyntaxError)) throw error;
      problems.push({ code: 'card-unrepresentable', path, detail: error.message });
      return null;
    }
  };
  for (const role of ['backlog', 'board', 'suggestions'] as const) {
    if (Buffer.byteLength(result[role] ?? '', 'utf8') > SHARED_FILE_LIMIT) problems.push({ code: 'card-unrepresentable', path: files[role].path, detail: 'shared-file-too-large' });
  }
  check(files.suggestions.path, () => localState(result.suggestions ?? '', result.suggestions === null));
  const meta = check(files.board.path, () => parseBoardStrict(result.board ?? '', result.board === null));
  const text = result.backlog ?? '';
  const items = check(files.backlog.path, () => parseBacklog(text));
  if (!meta || !items) return problems;
  const read = new Map(boardItems({ source: text, version: '', items }, meta).map((item) => [item.id, item]));
  for (const { task, owner } of targets.values()) {
    const item = read.get(task.number);
    if (!item || item.title !== task.title || item.details !== task.description || item.state !== task.column || (item.by ?? null) !== task.author ||
        (task.section !== null && item.section !== task.section) || (task.column !== 'done' && (item.taken ?? null) !== owner) ||
        (task.column === 'done' && item.done !== task.closed?.at.slice(0, 10)) ||
        (item.created !== undefined && item.created !== task.createdAt)) {
      problems.push({ code: 'card-unrepresentable', number: task.number, detail: task.title });
    }
  }
  if (items.length !== targets.size) problems.push({ code: 'verification-failed', path: files.backlog.path });
  return problems;
}
