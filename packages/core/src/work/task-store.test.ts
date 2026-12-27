/** Хранилище задач (этап 5, 5.3б.1): только временные дома и проекты. */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureBoardInbox } from './board.js';
import { closeWorkDb, workDb } from './db.js';
import { resetProjectContextCache } from './project-context.js';
import { writeLocked } from './store.js';
import { readTaskBacklog } from './task-backlog-view.js';
import { TASK_HUMAN, TASK_SYSTEM, reserveTaskRun, runTaskCommand, takeTask } from './task-commands.js';
import { newTask } from './task-model.js';
import { allocateTaskNumber, bumpColumnOrder, deleteTask, openTaskProject, readOpenRun, readTask, readTaskList, saveTask } from './task-store.js';

let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-store-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
});

afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const folder = (name: string): string => {
  const dir = path.join(root, name);
  mkdirSync(dir);
  return dir;
};
const count = (table: string): number => Number(workDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!['n']);
const add = (projectId: string, title: string, position = 1024) => writeLocked(workDb(), () => {
  const task = newTask({ ...allocateTaskNumber(workDb(), projectId), projectId, title, position, now: '2026-12-25T10:00:00.000Z' });
  saveTask(workDb(), task);
  bumpColumnOrder(workDb(), projectId, 'backlog');
  return task;
});

describe('проект', () => {
  it('повтор регистрации и открытия базы даёт тот же проект; чтение не переводит его и не трогает папку', async () => {
    const dir = folder('one');
    const first = await openTaskProject(workDb(), dir);
    expect(first).toMatchObject({ path: dir, kind: 'project', mode: 'files', generation: 0, seq: 0, available: true });
    expect(readTaskList(workDb(), first.id)).toEqual({
      project: { id: first.id, path: dir, kind: 'project', mode: 'files', generation: 0, seq: 0 },
      tasks: [], orderVersions: { backlog: 0, 'in-progress': 0, review: 0, done: 0 },
    });
    closeWorkDb();

    expect(await openTaskProject(workDb(), dir)).toEqual(first);
    expect(count('task_projects')).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it('связанные рабочие копии — один проект; помнятся обе папки, и пропавшая остаётся доступной для чтения', async () => {
    const main = folder('main');
    const linked = path.join(root, 'linked');
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
    };
    git('init');
    git('commit', '--allow-empty', '-m', 'init');
    git('worktree', 'add', linked);

    const project = await openTaskProject(workDb(), linked);
    expect(project.path).toBe(main);
    expect((await openTaskProject(workDb(), main)).id).toBe(project.id);
    expect(workDb().prepare('SELECT path FROM task_project_paths ORDER BY path').all()).toEqual([{ path: linked }, { path: main }]);

    rmSync(linked, { recursive: true });
    resetProjectContextCache();
    expect(existsSync(linked)).toBe(false);
    expect(await openTaskProject(workDb(), linked)).toEqual({ ...project, available: false });
    await expect(openTaskProject(workDb(), path.join(root, 'never'))).rejects.toThrow('project-unavailable');
  });

  it('входящие — отдельный проект своего вида', async () => {
    const inbox = await openTaskProject(workDb(), await ensureBoardInbox());
    const project = await openTaskProject(workDb(), folder('one'));
    expect(inbox).toMatchObject({ kind: 'inbox', mode: 'files' });
    expect(project.kind).toBe('project');
    expect(project.id).not.toBe(inbox.id);
  });
});

describe('карточки', () => {
  it('одинаковые номера разных проектов независимы; все поля переживают повторное открытие', async () => {
    const one = await openTaskProject(workDb(), folder('one'));
    const two = await openTaskProject(workDb(), folder('two'));
    const first = await add(one.id, 'Same');
    const second = await add(two.id, 'Same');
    expect([first.number, second.number]).toEqual(['b-001', 'b-001']);
    const full = {
      ...first, description: 'D', section: 'S', author: 's-01', workId: 'w-01', dueDate: '2026-12-31', priority: 'high' as const,
      column: 'done' as const, position: -5, goalId: 'g', cycleId: 'c', cycleEnteredAt: 'e', criteriaVersion: 3, lastWorkAt: 'l',
      closed: { at: 'x', kind: 'accepted' as const }, archivedAt: 'a', version: 9, createdAt: null, updatedAt: 'u',
    };
    await writeLocked(workDb(), () => saveTask(workDb(), full));
    closeWorkDb();

    expect(readTask(workDb(), one.id, first.id)).toEqual(full);
    expect(readTask(workDb(), two.id, second.id)).toEqual(second);
    expect(readTask(workDb(), two.id, first.id)).toBeNull();
  });

  it('номер удалённой карточки не выдаётся снова', async () => {
    const { id } = await openTaskProject(workDb(), folder('one'));
    await add(id, 'First');
    const last = await add(id, 'Last');
    await writeLocked(workDb(), () => deleteTask(workDb(), last));

    expect((await add(id, 'Next', 2048)).number).toBe('b-003');
    expect(workDb().prepare('SELECT number FROM task_numbers ORDER BY number').all().map((row) => row['number'])).toEqual(['b-001', 'b-002', 'b-003']);
    expect(readTaskList(workDb(), id)).toMatchObject({ tasks: [{ number: 'b-001' }, { number: 'b-003' }], orderVersions: { backlog: 3, done: 0 } });
  });

  it('карточку нельзя записать под номером или ID другого проекта и под чужим номером своего', async () => {
    const one = await openTaskProject(workDb(), folder('one'));
    const two = await openTaskProject(workDb(), folder('two'));
    const task = await add(one.id, 'Mine');
    await expect(writeLocked(workDb(), () => saveTask(workDb(), { ...task, projectId: two.id }))).rejects.toThrow('FOREIGN KEY');
    // Номер удалённой карточки того же проекта занят её ID.
    const removed = await add(one.id, 'Removed');
    await writeLocked(workDb(), () => deleteTask(workDb(), removed));
    await expect(writeLocked(workDb(), () => saveTask(workDb(), { ...task, number: removed.number }))).rejects.toThrow('FOREIGN KEY');
    expect(readTask(workDb(), one.id, task.id)).toEqual(task);
  });
});

it('флоу держит карточку без владельца-сессии: взять её нельзя, прежний вид доски показывает её занятой', async () => {
  const db = workDb();
  const { id, path: projectPath } = await openTaskProject(db, folder('one'));
  db.prepare("UPDATE task_projects SET mode = 'db' WHERE id = ?").run(id);
  const [held, queued] = [await add(id, 'Flow'), await add(id, 'Queued', 2048)];
  const insert = db.prepare(`INSERT INTO task_runs (id, project_id, task_id, kind, initiator, round, generation, state, created_at)
    VALUES (?, ?, ?, ?, 'human', 1, 1, ?, '2026-12-25T10:00:00.000Z')`);
  insert.run('f1', id, held.id, 'flow', 'waiting');
  db.prepare("UPDATE tasks SET board_column = 'in-progress' WHERE id = ?").run(held.id);
  insert.run('r1', id, queued.id, 'session', 'queued');

  expect(readOpenRun(db, held.id)).toMatchObject({ id: 'f1', kind: 'flow', owner: null, state: 'waiting' });
  const items = readTaskBacklog(db, id).items;
  expect(items.map((item) => item.taken)).toEqual(['flow', undefined]);

  const command = (commandId: string) => ({ projectId: id, commandId, actor: TASK_HUMAN, generation: 0 });
  await expect(takeTask(db, command('take'), held.id, { projectPath, workId: 'w-01', sessionId: 's-01' })).rejects.toMatchObject({ code: 'task-conflict', owner: null });
  await expect(runTaskCommand(db, command('reserve'), {}, (tx) => reserveTaskRun(db, tx, held, TASK_SYSTEM, { kind: 'session', workProjectPath: projectPath })))
    .rejects.toMatchObject({ code: 'task-conflict' });
});
