/**
 * Файлы, приложенные к задаче при создании. Копии лежат в доме Parley, а в описании стоят упоминаниями `@"путь"`, как в чате:
 * их одинаково читают окно, агент и файл бэклога, а отдельной таблицы не нужно.
 */
import path from 'node:path';
import { parleyHome } from '../home.js';

export const taskFilesDir = (taskId: string): string => path.join(parleyHome(), 'task-files', taskId);

export const withAttachments = (description: string, files: readonly string[]): string =>
  [description.trimEnd(), files.map((file) => `@"${file}"`).join(' ')].filter((part) => part !== '').join('\n\n');

/** Файлы задач, упомянутые в тексте. Прочие пути — слова автора, а не вложения. */
export function attachedFiles(text: string): string[] {
  const root = path.join(parleyHome(), 'task-files') + path.sep;
  const files = [...text.matchAll(/@"([^"\n]+)"/g)].map((match) => match[1]!);
  return [...new Set(files)].filter((file) => file.startsWith(root) && path.normalize(file) === file);
}
