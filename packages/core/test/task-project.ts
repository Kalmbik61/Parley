/** Общая заготовка тестов этапа 8: временный `PARLEY_HOME`, один проект в режиме базы и ключи команд. */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { closeWorkDb, workDb } from '../src/work/db.js';
import { resetProjectContextCache } from '../src/work/project-context.js';
import type { TaskCommand } from '../src/work/task-commands.js';
import { openTaskProject } from '../src/work/task-store.js';

export async function openTaskTestProject() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  const db = workDb();
  const dir = path.join(root, 'one');
  mkdirSync(dir);
  const { id: projectId } = await openTaskProject(db, dir);
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1, time_zone = 'UTC' WHERE id = ?").run(projectId);
  let key = 0;
  const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
  const dispose = async (): Promise<void> => {
    closeWorkDb();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  };
  return { db, projectId, command, dispose };
}
