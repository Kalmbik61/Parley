/** Время сдачи карточки в снимке бэклога переведённого проекта: из журнала, а не из времени последней правки. */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addBacklogItem, readBacklogLocal } from './backlog.js';
import { boardMove, boardTake, markBoardReview, readBoardItems } from './board.js';
import type { BacklogState } from './board-card.js';
import { closeWorkDb, workDb } from './db.js';
import { addSession } from './map.js';
import { createWork, sharedProjectPaths, updateMap, writeLocked } from './store.js';
import { readTaskBacklog } from './task-backlog-view.js';
import { TASK_HUMAN, createTask, transferTask, updateTask } from './task-commands.js';
import { appendTaskEvent, readSubmittedAt } from './task-events.js';
import { applyTaskImport, prepareTaskImport } from './task-import.js';
import { openTaskProject, readTaskByNumber } from './task-store.js';

let root = '';
let key = 0;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-view-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function folder(name: string): Promise<string> {
  const project = path.join(root, name);
  await mkdir(project);
  expect((await sharedProjectPaths(project)).context.projectPath).toBe(project);
  return project;
}
async function dbProject(name: string): Promise<string> {
  const { id } = await openTaskProject(workDb(), await folder(name));
  workDb().prepare("UPDATE task_projects SET mode = 'db' WHERE id = ?").run(id);
  return id;
}
const command = (projectId: string) => ({ projectId, commandId: `c-${++key}`, actor: TASK_HUMAN,
  generation: Number(workDb().prepare('SELECT generation FROM task_projects WHERE id = ?').get(projectId)!['generation']) });
const task = (projectId: string, number: string) => readTaskByNumber(workDb(), projectId, number)!;
/** Смена колонки с известным временем: команды для неё ещё нет (5.3г.4). */
const move = (projectId: string, number: string, toColumn: BacklogState, at: string): Promise<void> => writeLocked(workDb(), () => {
  const { id, column } = task(projectId, number);
  workDb().prepare('UPDATE tasks SET board_column = ? WHERE id = ?').run(toColumn, id);
  appendTaskEvent(workDb(), { projectId, commandId: `m-${++key}`, commandIndex: 0, actor: TASK_HUMAN, kind: 'column', taskId: id, fromColumn: column, toColumn, at });
});
const rename = (projectId: string, number: string) => updateTask(workDb(), command(projectId),
  { taskId: task(projectId, number).id, version: task(projectId, number).version }, { title: 'Renamed' });
const review = (projectId: string, number: string): string | undefined =>
  readTaskBacklog(workDb(), projectId).items.find((item) => item.id === number)!.review;
const [FIRST, SECOND] = ['2026-11-01T10:00:00.000Z', '2026-11-02T10:00:00.000Z'];

it('сдано → переименовано → время прежнее; возврат его снимает, новая сдача ставит своё', async () => {
  const id = await dbProject('one');
  const { task: { number } } = await createTask(workDb(), command(id), { title: 'Card' });
  await createTask(workDb(), command(id), { title: 'Never submitted' });
  expect(review(id, number)).toBeUndefined();
  await move(id, number, 'in-progress', FIRST);
  await move(id, number, 'review', FIRST);
  await rename(id, number);
  expect(task(id, number).updatedAt).not.toBe(FIRST);
  expect(review(id, number)).toBe(FIRST);
  expect(readSubmittedAt(workDb(), id)).toEqual(new Map([[task(id, number).id, FIRST]]));

  await move(id, number, 'in-progress', SECOND);
  expect(review(id, number)).toBeUndefined();
  await move(id, number, 'review', SECOND);
  await move(id, number, 'done', '2026-11-03T10:00:00.000Z');
  expect(review(id, number)).toBe(SECOND);
  expect(readSubmittedAt(workDb(), id, task(id, number).id).get(task(id, number).id)).toBe(SECOND);
});

it('перенос в другой проект сохраняет время сдачи', async () => {
  const [from, to] = [await dbProject('from'), await dbProject('to')];
  const { task: { number, id: taskId } } = await createTask(workDb(), command(from), { title: 'Card' });
  await move(from, number, 'review', FIRST);
  const moved = await transferTask(workDb(), command(from), { taskId, version: task(from, number).version }, { projectId: to, generation: command(to).generation });
  await rename(to, moved.task.number);
  expect(review(to, moved.task.number)).toBe(FIRST);
});

it('после перевода время совпадает со временем отчёта до миллисекунды, а неизвестное не выдумывается', async () => {
  const project = await folder('files');
  const workId = (await createWork(project, { title: 'Work' })).work.id;
  await updateMap(project, workId, (map) => { addSession(map, { provider: 'claude', label: 'Agent', task: '' }); });
  for (const title of ['Submitted', 'By hand', 'Returned']) await addBacklogItem(project, { title });
  const ref = `${workId}/s-01`;
  for (const number of ['b-001', 'b-002', 'b-003']) await boardTake(project, number, ref);
  const { reviewAt } = await markBoardReview(project, ['b-001', 'b-003'], [ref]);
  // Событие журнала записано позже отметки: по нему окно не нашло бы отчёт.
  workDb().prepare("UPDATE task_events SET at = '2027-01-01T00:00:00.000Z' WHERE to_column = 'review'").run();
  await boardMove(project, 'b-003', 'in-progress');
  await boardMove(project, 'b-002', 'review');
  const before = new Map((await readBoardItems(project)).items.map((item) => [item.id, item.review]));
  expect((await readBacklogLocal(await sharedProjectPaths(project))).state.backlogSeq).toBe(3);

  const staged = await prepareTaskImport(project);
  if (staged.state !== 'staged') throw new Error(JSON.stringify(staged));
  const { id } = await openTaskProject(workDb(), project);
  await writeLocked(workDb(), () => {
    applyTaskImport(workDb(), staged.importId);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
  });
  await rename(id, 'b-001');
  expect(review(id, 'b-001')).toBe(reviewAt);
  expect(review(id, 'b-002')).toBe(before.get('b-002'));
  expect(review(id, 'b-003')).toBeUndefined();
});

it('смена колонки, которую журнал не застал и файл не датирует, остаётся без времени', async () => {
  const id = await dbProject('gap');
  const { task: { id: taskId, number } } = await createTask(workDb(), command(id), { title: 'Card' });
  await writeLocked(workDb(), () => {
    workDb().prepare("UPDATE tasks SET board_column = 'review' WHERE id = ?").run(taskId);
    appendTaskEvent(workDb(), { projectId: id, commandId: 'import', commandIndex: 0, actor: 'system', kind: 'column', taskId, fromColumn: 'backlog', toColumn: 'review',
      data: { gap: 'time-unknown', submittedAt: null } });
  });
  expect(review(id, number)).toBeUndefined();
});
