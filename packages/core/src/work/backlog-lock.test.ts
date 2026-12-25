/** Право писать файлы бэклога (этап 5, 5.3д.1): писатель, который выбрал файлы до перехода проекта, получает отказ. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptBacklogSuggestion, dismissBacklogSuggestion, suggestBacklog } from './backlog-suggestions.js';
import { addBacklogItem, completeBacklogItem, readBacklog, removeBacklogItem, takeBacklogItem, updateBacklogItem } from './backlog.js';
import { boardMove, boardTake, boardTransfer, markBoardReview } from './board.js';
import { closeWorkDb, workDb } from './db.js';
import { setBacklogFile, setBacklogRule } from './project-preferences.js';
import { sharedProjectPaths, withSharedProjectLock } from './store.js';
import { openTaskProject } from './task-store.js';

const WHO = 'w-1/s-2';
let root = '';
let project = '';
let other = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-backlog-lock-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  other = path.join(root, 'other');
  for (const dir of [project, other]) {
    await mkdir(dir);
    expect((await sharedProjectPaths(dir)).context.projectPath).toBe(dir);
  }
  // b-001 свободна, b-002 взята, b-003 в Review, b-004 закрыта, sg-01 ждёт решения.
  for (const title of ['Free', 'Taken', 'Reviewed', 'Closed']) await addBacklogItem(project, { title });
  await boardTake(project, 'b-002', WHO);
  await boardTake(project, 'b-003', WHO);
  await boardMove(project, 'b-003', 'review');
  await boardMove(project, 'b-004', 'done');
  await suggestBacklog(project, { kind: 'idea', title: 'Idea', why: 'Why', workId: 'w-1', sessionId: 's-2' });
  await addBacklogItem(other, { title: 'Elsewhere' });
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function switchTo(dir: string, mode: 'files' | 'db'): Promise<void> {
  const { id } = await openTaskProject(workDb(), dir);
  workDb().prepare('UPDATE task_projects SET mode = ?, generation = generation + 1 WHERE id = ?').run(mode, id);
}
/** Все файлы проектов байт в байт. */
async function bytes(dirs = [project, other]): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const dir of dirs) {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'backlog.lock') continue;
      const file = path.join(entry.parentPath, entry.name);
      files[file] = await readFile(file, 'base64');
    }
  }
  return files;
}
const moved = { code: 'backlog-moved' };

const WRITERS: [string, () => Promise<unknown>][] = [
  ['addBacklogItem', () => addBacklogItem(project, { title: 'Late' })],
  ['updateBacklogItem', () => updateBacklogItem(project, 'b-001', { title: 'Late' })],
  ['removeBacklogItem', () => removeBacklogItem(project, 'b-001')],
  ['takeBacklogItem', () => takeBacklogItem(project, 'b-001', WHO)],
  ['completeBacklogItem', () => completeBacklogItem(project, 'b-001', '2026-12-25')],
  ['suggestBacklog', () => suggestBacklog(project, { kind: 'bug', title: 'Late', why: 'Why', workId: 'w-1', sessionId: 's-2' })],
  ['acceptBacklogSuggestion', () => acceptBacklogSuggestion(project, 'sg-01')],
  ['dismissBacklogSuggestion', () => dismissBacklogSuggestion(project, 'sg-01')],
  ['boardTake', () => boardTake(project, 'b-001', WHO)],
  ['boardMove в Review', () => boardMove(project, 'b-002', 'review')],
  ['boardMove из Review', () => boardMove(project, 'b-003', 'in-progress')],
  ['boardMove в Backlog', () => boardMove(project, 'b-002', 'backlog')],
  ['boardMove в Done', () => boardMove(project, 'b-001', 'done')],
  ['boardMove из Done', () => boardMove(project, 'b-004', 'backlog')],
  ['markBoardReview', () => markBoardReview(project, ['b-002'], [WHO])],
  ['boardTransfer из проекта', () => boardTransfer(project, 'b-001', other)],
  ['boardTransfer в проект', () => boardTransfer(other, 'b-001', project)],
  ['setBacklogFile', () => setBacklogFile(project, 'todos')],
  ['setBacklogRule', () => setBacklogRule(project, 'everything')],
];

describe('писатель выбрал файлы и ждёт замок, пока проект переводят', () => {
  it.each(WRITERS)('%s получает отказ, файлы неизменны', async (_name, write) => {
    const before = await bytes([project]);
    let pending: Promise<unknown> = Promise.resolve();
    await withSharedProjectLock(await sharedProjectPaths(project), async () => {
      pending = write();
      pending.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      await switchTo(project, 'db');
    });
    await expect(pending).rejects.toMatchObject(moved);
    expect(await bytes([project])).toEqual(before);
  });

  // По одному писателю на каждое место, где берут замок.
  const locks = WRITERS.filter(([name]) => ['addBacklogItem', 'boardMove в Review', 'markBoardReview', 'setBacklogRule'].includes(name));
  it.each(locks)('%s получает отказ и после перехода туда и обратно', async (_name, write) => {
    const before = await bytes([project]);
    let pending: Promise<unknown> = Promise.resolve();
    await withSharedProjectLock(await sharedProjectPaths(project), async () => {
      pending = write();
      pending.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      await switchTo(project, 'db');
      await switchTo(project, 'files');
    });
    await expect(pending).rejects.toMatchObject(moved);
    expect(await bytes([project])).toEqual(before);
  });
});

describe('проект уже переведён', () => {
  it.each([...WRITERS, ['boardMove в ту же колонку', () => boardMove(project, 'b-001', 'backlog')] as (typeof WRITERS)[number]])(
    '%s отказывает сразу', async (_name, write) => {
      await switchTo(project, 'db');
      const before = await bytes();
      await expect(write()).rejects.toMatchObject(moved);
      expect(await bytes()).toEqual(before);
    });
  it('возвращённый в файлы проект снова пишется, соседний не задет', async () => {
    await switchTo(project, 'db');
    expect((await addBacklogItem(other, { title: 'Neighbour' })).id).toBe('b-002');
    await switchTo(project, 'files');
    expect((await addBacklogItem(project, { title: 'Back' })).id).toBe('b-005');
  });
});

describe('переход между шагами одной операции', () => {
  /** Переводит проект, пока операция держит замок первой записи: её следующий шаг берёт замок заново. */
  const between = (dir: string) => ({ beforeCommit: () => switchTo(dir, 'db') });
  it('boardTake не дописывает board.json', async () => {
    const paths = await sharedProjectPaths(project);
    const board = await readFile(path.join(paths.dir, 'board.json'), 'utf8');
    await expect(boardTake(project, 'b-001', WHO, between(project))).rejects.toMatchObject(moved);
    expect(await readFile(path.join(paths.dir, 'board.json'), 'utf8')).toBe(board);
  });
  it('boardMove в Backlog не снимает метки в board.json', async () => {
    const paths = await sharedProjectPaths(project);
    const board = await readFile(path.join(paths.dir, 'board.json'), 'utf8');
    await expect(boardMove(project, 'b-003', 'backlog', between(project))).rejects.toMatchObject(moved);
    expect(await readFile(path.join(paths.dir, 'board.json'), 'utf8')).toBe(board);
  });
  it('перенос не начинается, если переведена любая из сторон', async () => {
    await switchTo(other, 'db');
    const before = await bytes();
    await expect(boardTransfer(project, 'b-001', other)).rejects.toMatchObject(moved);
    expect(await bytes()).toEqual(before);
    expect((await readBacklog(project)).items.some(item => item.id === 'b-001')).toBe(true);
  });
});
