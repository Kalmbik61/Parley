/**
 * Возврат переведённого проекта к файлам (спецификация 2026-12-25, §7.4; этап 5, задача 5.3ж). Файлы заменяются по одному с
 * журналом в `task_transfer_files`; проект остаётся в базе, пока весь набор не сверен. Обрыв на любом шаге
 * доводит до конца повтор `runTaskExport` либо отменяет `cancelTaskExport`. Новые операции на это время закрывает барьер
 * вызывающего (5.3е.1); если база всё же изменилась, набор возвращается к прежним файлам.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parleyHome } from '../home.js';
import { backlogMode, localState } from './backlog.js';
import { ALIVE_STATES } from './board-dispatch.js';
import { workDb } from './db.js';
import { sql } from './sql-statements.js';
import { MISSING_SHARED_VERSION, sharedProjectPaths, withBacklogChoice, withSharedProjectLock, writeLocked, writeSharedFile } from './store.js';
import type { SharedProjectPaths } from './store.js';
import { renderTaskFiles } from './task-files.js';
import type { RenderedFiles } from './task-files.js';
import { openTaskProject, readTaskProject } from './task-store.js';
import { Blocked, checkPreferences, lastTransfer, readSource, readTransfer, saveTransfer, strict, transferFiles } from './task-transfers.js';
import type { TaskTransfer, TaskTransferProblem, TransferFile, TransferRole } from './task-transfers.js';

const { backup } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export interface TaskExportOptions {
  /** Решение человека: карточки в In progress и Review без исполнителя уходят в Backlog. Без него они останавливают выгрузку. */
  ownerless?: 'backlog';
  /** Правки файла мимо Parley, которые человек видел и разрешил заменить: путь → SHA-256 из `detail`. Их байты остаются в журнале. */
  replace?: Readonly<Record<string, string>>;
}

export type TaskExportPlan =
  | { state: 'blocked'; problems: TaskTransferProblem[] }
  | { state: 'prepared'; exportId: string; changed: string[]; losses: RenderedFiles['losses'] }
  /** Прежняя выгрузка оборвалась на замене файлов: сначала её доводят до конца или отменяют. */
  | { state: 'running'; exportId: string }
  /** Проект и так в файлах. */
  | { state: 'files' };

export type TaskExportResult =
  | { state: 'done'; exportId: string }
  /** Файлы прежние, проект в базе: она изменилась после подготовки. */
  | { state: 'cancelled'; exportId: string }
  /** Чужая правка посреди замены: ничего не затёрто, проект остаётся в базе. */
  | { state: 'blocked'; problems: TaskTransferProblem[] };

type FileRole = Exclude<TransferRole, 'preferences'>;
/** Предложения последними: их `version: 1` снова пускает к файлам прежние сборки. */
const ORDER: readonly FileRole[] = ['backlog', 'board', 'suggestions'];
/** Точки остановки для испытаний: сразу после названного шага. */
export type TaskExportStep = 'copied' | FileRole | 'verified' | 'beforeCommit' | 'committed';

const hash = (text: string | null): string => createHash('sha256').update(text ?? '\0missing').digest('hex');
const copyPath = (exportId: string): string => path.join(parleyHome(), 'task-transfers', `${exportId}.db`);

/** `backlog-suggestions.json` переведённого проекта: `version: 2` не читает ни одна прежняя сборка. Ставит его переключение (5.3з). */
export function taskStoreMarker(before: string | null): string {
  return `${JSON.stringify({ ...localState(before ?? '', before === null), version: 2 }, null, 2)}\n`;
}

/** Отпечаток всего, что уходит в файлы: сменился — подготовленная выгрузка устарела. */
function fingerprint(db: DatabaseSync, projectId: string): string {
  const rows = [
    sql(db, 'SELECT mode, generation, task_seq, suggestion_seq FROM task_projects WHERE id = ?').get(projectId),
    ...['tasks', 'task_runs', 'task_suggestions'].map((table) => sql(db, `SELECT * FROM ${table} WHERE project_id = ? ORDER BY id`).all(projectId)),
  ];
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

const current = async (file: string): Promise<string | null> => {
  const snapshot = await readSource(file);
  return snapshot.version === MISSING_SHARED_VERSION ? null : snapshot.text;
};

/** Сверяет файлы с последней известной версией и готовит выгрузку, ничего в них не меняя. */
export async function prepareTaskExport(projectPath: string, options: TaskExportOptions = {}): Promise<TaskExportPlan> {
  const db = workDb();
  const project = await openTaskProject(db, projectPath);
  if (project.mode === 'files') return { state: 'files' };
  const locked = await sharedProjectPaths(projectPath);
  try {
    return await withSharedProjectLock(locked, () => plan(db, project.id, locked, options));
  } catch (error) {
    if (error instanceof Blocked) return { state: 'blocked', problems: error.problems };
    throw error;
  }
}

async function plan(db: DatabaseSync, projectId: string, locked: SharedProjectPaths, options: TaskExportOptions): Promise<TaskExportPlan> {
  const running = lastTransfer(db, projectId, 'export', 'running');
  if (running) return { state: 'running', exportId: running.id };
  const base = lastTransfer(db, projectId, 'import', 'active');
  if (!base) throw new Blocked([{ code: 'source-missing', path: locked.context.projectPath }]);
  const files = transferFiles(db, base.id);
  const problems: TaskTransferProblem[] = [];

  // Настройки выгрузка не трогает, но по ним прежний код найдёт файл бэклога: он обязан остаться тем же.
  const preferences = await readSource(files.preferences.path);
  strict(files.preferences.path, () => checkPreferences(preferences.text, preferences.version === MISSING_SHARED_VERSION));
  if ((await withBacklogChoice(locked)).backlog !== files.backlog.path) problems.push({ code: 'source-changed', path: files.preferences.path });

  const now = {} as Record<FileRole, string | null>;
  for (const role of ORDER) {
    const file = files[role];
    now[role] = await current(file.path);
    const known = now[role] === file.before || (role === 'suggestions' && now[role] === taskStoreMarker(file.before));
    if (!known && options.replace?.[file.path] !== hash(now[role])) problems.push({ code: 'source-changed', path: file.path, detail: hash(now[role]) });
  }
  const sharedPath = locked.context.projectPath;
  for (const row of sql(db, `SELECT DISTINCT card_id FROM board_dispatch WHERE card_project_path = ? AND state IN (${[...ALIVE_STATES].map(() => '?').join(', ')})`)
    .all(sharedPath, ...ALIVE_STATES)) problems.push({ code: 'card-busy', number: String(row['card_id']) });

  const rendered = renderTaskFiles(db, projectId, base, options);
  problems.push(...rendered.problems);
  if (problems.length > 0) throw new Blocked(problems);

  const exportId = randomUUID();
  const next = ORDER.map((role): TransferFile => ({ role, path: files[role].path, before: now[role], after: rendered.files[role] }));
  await writeLocked(db, () => {
    const mark = fingerprint(db, projectId);
    saveTransfer(db, { id: exportId, projectId, kind: 'export', state: 'prepared', generation: readTaskProject(db, projectId).generation,
      digest: mark, data: { importId: base.id, losses: rendered.losses } }, next);
  });
  return { state: 'prepared', exportId, losses: rendered.losses, changed: next.filter((file) => file.before !== file.after).map((file) => file.path) };
}

function requireExport(db: DatabaseSync, exportId: string): TaskTransfer & { path: string } {
  const transfer = readTransfer(db, exportId);
  if (!transfer) throw new Error('Unknown task export');
  return { ...transfer, path: readTaskProject(db, transfer.projectId).path };
}

const setState = (db: DatabaseSync, exportId: string, state: string): void => {
  sql(db, "UPDATE task_transfers SET state = ?, finished_at = CASE WHEN ? = 'running' THEN NULL ELSE ? END WHERE id = ?")
    .run(state, state, new Date().toISOString(), exportId);
};

/**
 * Приводит набор к одной стороне журнала. Файл, который не совпал ни с одной, чужой: замена останавливается до первой записи.
 * Исчезнувший файл затереть нельзя, и он не мешает: свою правку человек убирает в сторону и повторяет.
 */
async function replaceAll(files: Record<TransferRole, TransferFile>, side: 'before' | 'after', step?: (role: FileRole) => Promise<void>): Promise<void> {
  const foreign: TaskTransferProblem[] = [];
  for (const role of ORDER) {
    const text = await current(files[role].path);
    if (text !== null && text !== files[role].before && text !== files[role].after) foreign.push({ code: 'source-changed', path: files[role].path, detail: hash(text) });
  }
  if (foreign.length > 0) throw new Blocked(foreign);
  // Обратно — в обратном порядке: прежние сборки теряют право записи раньше, чем меняются карточки.
  for (const role of side === 'after' ? ORDER : [...ORDER].reverse()) {
    const file = files[role];
    const snapshot = await readSource(file.path);
    const text = snapshot.version === MISSING_SHARED_VERSION ? null : snapshot.text;
    if (text !== file[side]) {
      if (text !== null && text !== file.before && text !== file.after) throw new Blocked([{ code: 'source-changed', path: file.path, detail: hash(text) }]);
      if (file[side] === null) await rm(file.path);
      else await writeSharedFile(file.path, file[side], snapshot, role === 'backlog' ? await backlogMode(file.path) : 0o600);
    }
    await step?.(role);
  }
  for (const role of ORDER) {
    const text = await current(files[role].path);
    if (text !== files[role][side]) throw new Blocked([{ code: 'source-changed', path: files[role].path, detail: hash(text) }]);
  }
}

async function underLock(exportId: string, body: (db: DatabaseSync, transfer: TaskTransfer) => Promise<TaskExportResult>): Promise<TaskExportResult> {
  const db = workDb();
  const paths = await sharedProjectPaths(requireExport(db, exportId).path);
  try {
    // Состояние читается под замком: параллельный повтор увидит уже законченную выгрузку.
    return await withSharedProjectLock(paths, () => body(db, requireExport(db, exportId)));
  } catch (error) {
    if (error instanceof Blocked) return { state: 'blocked', problems: error.problems };
    throw error;
  }
}

/** Заменяет файлы и возвращает проекту режим файлов. Повтор продолжает с места обрыва, законченную выгрузку не выполняет снова. */
export function runTaskExport(exportId: string, options: { onStep?: (step: TaskExportStep) => void | Promise<void> } = {}): Promise<TaskExportResult> {
  const step = async (name: TaskExportStep): Promise<void> => { await options.onStep?.(name); };
  return underLock(exportId, async (db, transfer) => {
    const { projectId, state } = transfer;
    if (state === 'done' || state === 'cancelled') return { state, exportId };
    const files = transferFiles(db, exportId);
    if (fingerprint(db, projectId) !== transfer.digest) return cancel(db, exportId, files);
    if (state === 'prepared') {
      await copyDatabase(db, exportId);
      await step('copied');
      await writeLocked(db, () => setState(db, exportId, 'running'));
    }
    await replaceAll(files, 'after', step);
    await step('verified');
    await options.onStep?.('beforeCommit');
    const committed = await writeLocked(db, () => {
      if (fingerprint(db, projectId) !== transfer.digest) return false;
      sql(db, "UPDATE task_projects SET mode = 'files', generation = generation + 1 WHERE id = ?").run(projectId);
      setState(db, exportId, 'done');
      setState(db, (transfer.data as { importId: string }).importId, 'returned');
      return true;
    });
    if (!committed) return cancel(db, exportId, files);
    await step('committed');
    await pruneCopies(db, projectId);
    return { state: 'done', exportId };
  });
}

/** Возвращает прежние файлы по журналу; проект остаётся в базе. Законченную выгрузку не отменяет. */
export function cancelTaskExport(exportId: string): Promise<TaskExportResult> {
  return underLock(exportId, async (db, { state }) =>
    (state === 'done' || state === 'cancelled' ? { state, exportId } : cancel(db, exportId, transferFiles(db, exportId))));
}

async function cancel(db: DatabaseSync, exportId: string, files: Record<TransferRole, TransferFile>): Promise<TaskExportResult> {
  await replaceAll(files, 'before');
  await writeLocked(db, () => setState(db, exportId, 'cancelled'));
  await pruneCopies(db, readTransfer(db, exportId)!.projectId);
  return { state: 'cancelled', exportId };
}

/** Оставляет копию последней успешной выгрузки проекта и всех неоконченных. Выгрузка уже закончена: сбой уборки её не отменяет. */
async function pruneCopies(db: DatabaseSync, projectId: string): Promise<void> {
  const ended = sql(db, "SELECT id, state FROM task_transfers WHERE project_id = ? AND kind = 'export' AND state IN ('done', 'cancelled') ORDER BY rowid DESC").all(projectId);
  const kept = ended.find((row) => row['state'] === 'done');
  for (const row of ended) if (row !== kept) await rm(copyPath(String(row['id'])), { force: true }).catch(() => undefined);
}

/** Согласованная копия всей базы вместе с WAL: в ней остаётся то, чему в файлах нет места. */
async function copyDatabase(db: DatabaseSync, exportId: string): Promise<void> {
  const file = copyPath(exportId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // Обрыв посреди копии оставляет непригодный файл: повтор начинает её заново.
  await rm(file, { force: true });
  await backup(db, file);
  await chmod(file, 0o600);
}
