/**
 * Перевод подготовленного бэклога в базу (спецификация 2026-12-25, §7.2; этап 5, задача 5.3з.1). В файлах меняется только
 * `backlog-suggestions.json`: его `version: 2` лишает прежние сборки права записи. Пока база не зафиксировала перевод,
 * источником остаются файлы, и обрыв на любом шаге возвращает прежний файл. Барьер держит вызывающий.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { workDb } from './db.js';
import { sql } from './sql-statements.js';
import { sharedProjectPaths, withSharedProjectLock, writeLocked, writeSharedFile } from './store.js';
import type { SharedProjectPaths } from './store.js';
import { COPIES, copyPath, current, foreignEdit, look, sameBacklogFile, taskStoreMarker } from './task-export.js';
import { applyTaskImport, prepareTaskImport } from './task-import.js';
import { readTaskProject } from './task-store.js';
import { Blocked, readSource, readTransfer, transferFiles } from './task-transfers.js';
import type { TaskTransferProblem, TransferRole } from './task-transfers.js';

export type TaskSwitchResult =
  | { state: 'done' }
  /** Подтверждённая сверка устарела: файлы, назначения или журнал уже другие. */
  | { state: 'changed' }
  | { state: 'blocked'; problems: TaskTransferProblem[] };
/** Точки остановки для испытаний, сразу после названного шага. `beforeCommit` — внутри транзакции, ждать в нём нельзя. */
export type TaskSwitchStep = 'staged' | 'marked' | 'beforeCommit' | 'committed';

const setState = (db: DatabaseSync, importId: string, state: 'staged' | 'running'): unknown =>
  sql(db, 'UPDATE task_transfers SET state = ? WHERE id = ?').run(state, importId);

/** Выполняет перевод `importId`. Замок проекта `locked` уже у вызывающего. Повтор законченного перевода ничего не делает. */
export async function switchTasksToDb(locked: SharedProjectPaths, importId: string,
  options: { onStep?: (step: TaskSwitchStep) => void | Promise<void> } = {}): Promise<TaskSwitchResult> {
  const db = workDb();
  const transfer = readTransfer(db, importId);
  if (transfer?.state === 'active' || transfer?.state === 'returned') return { state: 'done' };
  if (transfer?.state !== 'staged') return { state: 'changed' };
  // Всё сверяется заново под замком: с проверки, которую видел человек, могла закрыться и сессия-исполнитель.
  const again = await prepareTaskImport(locked.context.projectPath, { locked, confirmedRemoved: (transfer.data as { confirmed: string[] }).confirmed });
  if (again.state === 'blocked') return again;
  if (again.importId !== importId) return { state: 'changed' };
  await options.onStep?.('staged');

  const files = transferFiles(db, importId);
  const { path: guarded, before } = files.suggestions;
  const marker = taskStoreMarker(before);
  const requireSources = async (suggestions: string | null): Promise<void> => {
    for (const role of Object.keys(files) as TransferRole[]) {
      const text = await current(files[role].path);
      if (text !== (role === 'suggestions' ? suggestions : files[role].before)) throw new Blocked([{ code: 'source-changed', path: files[role].path }]);
    }
    if (!await sameBacklogFile(locked, files.backlog.path)) throw new Blocked([{ code: 'source-changed', path: locked.preferences }]);
  };
  try {
    const copy = copyPath(importId, COPIES.suggestions);
    await mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
    if (before !== null) await writeFile(copy, before, { mode: 0o600 });
    await requireSources(before);
    // Состояние — раньше файла: обрыв между ними восстановление узнает по журналу.
    await writeLocked(db, () => setState(db, importId, 'running'));
    await writeSharedFile(guarded, marker, await readSource(guarded));
    await options.onStep?.('marked');
    // Прежние сборки ещё могли писать до метки, а редактор замка не знает.
    const seen = look(locked, files);
    await requireSources(marker);
    await writeLocked(db, () => {
      if (look(locked, files) !== seen) throw new Blocked([{ code: 'source-changed', path: locked.context.projectPath }]);
      applyTaskImport(db, importId);
      sql(db, "UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(transfer.projectId);
      void options.onStep?.('beforeCommit');
    });
  } catch (error) {
    try { await restore(db, importId); } catch (failure) {
      if (failure instanceof Blocked) return { state: 'blocked', problems: failure.problems };
      throw failure;
    }
    if (error instanceof Blocked) return { state: 'blocked', problems: error.problems };
    throw error;
  }
  await options.onStep?.('committed');
  await dropCopy(importId);
  return { state: 'done' };
}

/** Отменяет перевод, оборванный до фиксации: прежний файл предложений возвращается, подготовленный снимок остаётся годным. */
export async function recoverTaskSwitch(importId: string): Promise<{ state: 'cancelled' } | { state: 'blocked'; problems: TaskTransferProblem[] }> {
  const db = workDb();
  const paths = await sharedProjectPaths(readTaskProject(db, readTransfer(db, importId)!.projectId).path);
  try {
    await withSharedProjectLock(paths, () => restore(db, importId));
    return { state: 'cancelled' };
  } catch (error) {
    if (error instanceof Blocked) return { state: 'blocked', problems: error.problems };
    throw error;
  }
}

async function restore(db: DatabaseSync, importId: string): Promise<void> {
  if (readTransfer(db, importId)?.state !== 'running') return;
  const { suggestions: file } = transferFiles(db, importId);
  const text = await current(file.path);
  if (text !== file.before) {
    // Не метка и не прежний файл — чужая запись: затирать её нельзя. Исчезнувший файл затереть невозможно.
    if (text !== null && text !== taskStoreMarker(file.before)) throw new Blocked([foreignEdit(importId, file, text)]);
    if (file.before === null) await rm(file.path);
    else await writeSharedFile(file.path, file.before, await readSource(file.path));
  }
  await writeLocked(db, () => setState(db, importId, 'staged'));
  await dropCopy(importId);
}

/** Прежний файл есть и в журнале перевода: сбой уборки копии ничего не меняет. */
const dropCopy = (importId: string): Promise<void> => rm(copyPath(importId, COPIES.suggestions), { force: true }).catch(() => undefined);
