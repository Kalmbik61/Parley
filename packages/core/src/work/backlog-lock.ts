/**
 * Право писать файлы бэклога (этап 5, задача 5.3д.1). Карточки переведённого проекта живут в базе: старый писатель,
 * выбравший файлы до перехода, получает отказ. В базу его вызов не перенаправляется — версия и место карточки, которые он
 * видел, относятся к файлу.
 */
import { workDb } from './db.js';
import { SharedStateError, withSharedProjectLock } from './store.js';
import type { SharedProjectPaths, SharedWriteOptions } from './store.js';

/** Поколение записи проекта, чьи карточки ещё в файлах; у переведённого — отказ. Проект без записи в базе не переводили. */
export function fileBacklogGeneration(paths: SharedProjectPaths): number {
  const row = workDb().prepare('SELECT mode, generation FROM task_projects WHERE path = ?').get(paths.context.projectPath);
  if (row?.['mode'] === 'db') throw new SharedStateError('backlog-moved');
  return Number(row?.['generation'] ?? 0);
}

/**
 * Замок проекта для записи файлов бэклога. `generation` вызывающий прочитал до ожидания замка: режим переключают под этим
 * же замком, поэтому проверка внутри него видит и уже завершённый переход, и переход туда и обратно.
 */
export function withBacklogFilesLock<T>(paths: SharedProjectPaths, generation: number, body: () => Promise<T>, options: SharedWriteOptions = {}): Promise<T> {
  return withSharedProjectLock(paths, async () => {
    if (fileBacklogGeneration(paths) !== generation) throw new SharedStateError('backlog-moved');
    return body();
  }, options);
}

/** Тот же замок для настроек проекта, чьи карточки в базе; поколение сменилось или проект в файлах — отказ. */
export function withStoredProjectLock<T>(paths: SharedProjectPaths, generation: number, body: () => Promise<T>, options: SharedWriteOptions = {}): Promise<T> {
  return withSharedProjectLock(paths, async () => {
    const row = workDb().prepare('SELECT mode, generation FROM task_projects WHERE path = ?').get(paths.context.projectPath);
    if (row?.['mode'] !== 'db' || Number(row['generation']) !== generation) throw new SharedStateError('backlog-moved');
    return body();
  }, options);
}
