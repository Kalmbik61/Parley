/**
 * Файлы, приложенные к задаче при создании. Копии лежат в доме Parley, а в описании стоят упоминаниями `@"путь"`, как в чате:
 * их одинаково читают окно, агент и файл бэклога, а отдельной таблицы не нужно.
 */
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parleyHome } from '../home.js';
import { sql } from './sql-statements.js';

export const taskFilesRoot = (): string => path.join(parleyHome(), 'task-files');
export const taskFilesDir = (taskId: string): string => path.join(taskFilesRoot(), taskId);

/** Папка чья-то: задача с этим ID есть или была, либо на папку ссылается описание другой. */
export const isTaskFilesLinked = (db: DatabaseSync, taskId: string): boolean =>
  sql(db, 'SELECT 1 FROM task_numbers WHERE task_id = ?').get(taskId) !== undefined
  || sql(db, 'SELECT 1 FROM tasks WHERE instr(description, ?) > 0 LIMIT 1').get(taskFilesDir(taskId)) !== undefined;

export const withAttachments = (description: string, files: readonly string[]): string =>
  [description.trimEnd(), files.map((file) => `@"${file}"`).join(' ')].filter((part) => part !== '').join('\n\n');

/** Файлы задач, упомянутые в тексте. Прочие пути — слова автора, а не вложения. */
export function attachedFiles(text: string): string[] {
  const root = taskFilesRoot() + path.sep;
  const files = [...text.matchAll(/@"([^"\n]+)"/g)].map((match) => match[1]!);
  return [...new Set(files)].filter((file) => file.startsWith(root) && path.normalize(file) === file);
}
