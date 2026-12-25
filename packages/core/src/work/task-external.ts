/**
 * Правки файлов бэклога у проекта, который уже в базе (этап 5, задача 5.3з.2). Метка не останавливает прежние сборки
 * полностью: сдача и возврат из Review пишут только `board.json`. Найденное показывают человеку; к задачам ничего не применяется.
 */
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { parseItems } from './backlog.js';
import { sql } from './sql-statements.js';
import { current, hash, taskStoreMarker } from './task-export.js';
import { readTaskList } from './task-store.js';
import { Blocked, lastTransfer, parseBoardStrict, transferFiles } from './task-transfers.js';
import type { TransferFile } from './task-transfers.js';

export interface TaskExternalEdit {
  kind: 'submitted' | 'returned' | 'edited' | 'guard-lost';
  path: string; number: string | null; title: string | null;
  /** SHA-256 файла; у нечитаемого — отпечаток отсутствия. */
  digest: string;
}
type Found = Pick<TaskExternalEdit, 'kind' | 'number'>;

/** Что изменилось в `board.json` со времени перевода; `[]` — номер карточки по правке не определить. */
function boardEdits({ before }: TransferFile, text: string | null): Found[] {
  const [was, now] = [parseBoardStrict(before ?? '', before === null).items, parseBoardStrict(text ?? '', text === null).items];
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap((number): Found[] => {
    const [old, next] = [was[number], now[number]];
    if (old?.review !== next?.review) return [{ number, kind: next?.review === undefined ? 'returned' : 'submitted' }];
    return JSON.stringify(old) === JSON.stringify(next) ? [] : [{ number, kind: 'edited' }];
  });
}
/** Строки, которые добавлены, убраны или изменены в файле бэклога. */
function backlogEdits({ before }: TransferFile, text: string | null): Found[] {
  const rows = (source: string | null) => new Map(parseItems(source ?? '').flatMap(({ id, title, details, checked, section, tokens }) =>
    (id === null ? [] : [[id, JSON.stringify([title, details, checked, section, tokens])] as const])));
  const [was, now] = [rows(before), rows(text)];
  return [...new Set([...was.keys(), ...now.keys()])].filter((number) => was.get(number) !== now.get(number)).map((number) => ({ number, kind: 'edited' }));
}

export async function readTaskExternalEdits(db: DatabaseSync, projectId: string): Promise<TaskExternalEdit[]> {
  const base = lastTransfer(db, projectId, 'import', 'active');
  if (!base) return [];
  const files = transferFiles(db, base.id);
  const titles = new Map(readTaskList(db, projectId).tasks.map((task) => [task.number, task.title]));
  const edits: TaskExternalEdit[] = [];
  for (const role of ['suggestions', 'board', 'backlog'] as const) {
    const file = files[role];
    let text: string | null = null;
    let found: Found[] = [];
    try {
      text = await current(file.path);
      if (text === (role === 'suggestions' ? taskStoreMarker(file.before) : file.before)) continue;
      if (role === 'suggestions') found = [{ kind: 'guard-lost', number: null }];
      else found = role === 'board' ? boardEdits(file, text) : backlogEdits(file, text);
    } catch (error) {
      if (!(error instanceof Blocked) && !(error instanceof SyntaxError)) throw error;
    }
    if (found.length === 0) found = [{ kind: role === 'suggestions' ? 'guard-lost' : 'edited', number: null }];
    edits.push(...found.map((row): TaskExternalEdit => ({ ...row, path: file.path, title: row.number === null ? null : titles.get(row.number) ?? null, digest: hash(text) })));
  }
  return edits;
}

/** Меняется, когда у проекта в базе тронули файлы бэклога: повод перечитать `readTaskExternalEdits`. Читает только атрибуты. */
export function taskFilesSignal(db: DatabaseSync, projectId: string): string {
  return JSON.stringify(sql(db, `SELECT f.path FROM task_transfer_files f JOIN task_transfers t ON t.id = f.transfer_id
    WHERE t.project_id = ? AND t.kind = 'import' AND t.state = 'active' AND f.role <> 'preferences' ORDER BY f.path`).all(projectId).map((row) => {
    const stat = statSync(String(row['path']), { throwIfNoEntry: false });
    return stat ? [stat.ino, stat.size, stat.mtimeMs] : null;
  }));
}
