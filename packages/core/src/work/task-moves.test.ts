/** Команды перехода (этап 5, 5.3г.4): перенос человеком, сдача, конец исполнителя и письма. */

import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { readLetters } from './letter-store.js';
import { addSession, transitionSession } from './map.js';
import { resetProjectContextCache } from './project-context.js';
import { addRoom, archiveRoom } from './rooms.js';
import { createWork, readMap, updateMap } from './store.js';
import {
  createTask, dropQueuedRun, moveTask, previewTaskMove, releaseEndedRuns, releaseTask, removeTask, reserveTaskRun, readTaskMoveStates, runTaskCommand, submitTask,
  takeTask, undoTaskMove, updateTask,
  type TaskCommand, type TaskMove, type TaskMoveContext, type TaskOwner,
} from './task-commands.js';
import { deliverTaskLetters } from './task-letters.js';
import type { Task, TaskColumn } from './task-model.js';
import { readAttention } from './task-attention.js';
import { readSubmittedAt } from './task-events.js';
import { readTaskAcceptance } from './task-overview.js';
import { openTaskProject, readLastRun, readOpenRun, readTask, readTaskList, type TaskRun } from './task-store.js';

let root = '';
let db: DatabaseSync;
let projectId = '';
let folder = '';
let workId = '';
let key = 0;

const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const create = async (title = 'Card'): Promise<Task> => (await createTask(db, command(), { title })).task;
const now = (task: Task): Task => readTask(db, projectId, task.id)!;
const session = (sessionId: string): TaskOwner & { sessionId: string } => ({ projectPath: folder, workId, sessionId });
/** Перенос наверх колонки. */
const place = (toColumn: TaskColumn): Pick<TaskMove, 'toColumn' | 'orderVersion' | 'nextTaskId'> => {
  const { tasks, orderVersions } = readTaskList(db, projectId);
  return { toColumn, orderVersion: orderVersions[toColumn], nextTaskId: tasks.find((task) => task.column === toColumn)?.id };
};
/** Назначение, которое окно показало человеку. */
const seen = (task: Task): TaskMove['run'] => {
  const owner = readTaskMoveStates(db, projectId).get(task.id)?.owner;
  return owner ? { id: owner.runId, owner: owner.ref } : null;
};
const move = (task: Task, toColumn: TaskColumn, extra: Partial<TaskMove> = {}, context: Partial<TaskMoveContext> = {}, by = command()) =>
  moveTask(db, by, { taskId: task.id, version: now(task).version }, { ...place(toColumn), run: seen(task), ...extra }, { rule: false, ...context });
const events = (task: Task) => db.prepare('SELECT actor, kind, from_column, to_column, run_id, round, data_json FROM task_events WHERE task_id = ? ORDER BY seq').all(task.id)
  .map(({ data_json, ...row }) => ({ ...row, data: data_json === null ? null : JSON.parse(String(data_json)) as Record<string, unknown> }));
const dump = (): unknown => ['tasks', 'task_columns', 'task_events', 'task_commands', 'task_outbox', 'task_runs'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
const letters = () => readLetters(folder, workId, { limit: 100 }).filter((letter) => letter.from === 'human').map(({ to, text, roomId }) => ({ to, text, roomId }));
const conflict = { code: 'task-conflict' };
const lifecycle = (sessionId: string, to: 'sleeping' | 'closed') => updateMap(folder, workId, (map) => { transitionSession(map, sessionId, to); });

/** Карточка у сессии; `submitted` — и сдана ею. */
async function taken(sessionId = 's-01', submitted = false): Promise<{ task: Task; run: TaskRun }> {
  const task = await create();
  const { run } = await takeTask(db, command(), task.id, session(sessionId));
  if (submitted) await submitTask(db, command({ actor: run.owner! }), run);
  return { task, run };
}
/** Запуск, выделенный диспетчером под карточку. */
async function dedicated(sessionId?: string): Promise<{ task: Task; run: TaskRun }> {
  const task = await create();
  const queued = await runTaskCommand(db, command({ actor: 'system' }), { op: 'dispatch' }, (tx) =>
    reserveTaskRun(db, tx, now(task), 'system', { workProjectPath: folder }));
  if (sessionId === undefined) return { task, run: queued };
  return { task, run: (await takeTask(db, command({ actor: 'system' }), task.id, session(sessionId), queued.id)).run };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-moves-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  db = workDb();
  folder = path.join(root, 'project');
  mkdirSync(folder);
  projectId = (await openTaskProject(db, folder)).id;
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  workId = (await createWork(folder, { title: 'Work' })).work.id;
  await updateMap(folder, workId, (map) => {
    for (const label of ['One', 'Two']) transitionSession(map, addSession(map, { provider: 'claude', label, task: '' }).id, 'active');
  });
});
afterEach(async () => {
  vi.useRealTimers();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('перенос карточки без работы агентов', () => {
  it('встаёт между соседями, помнит прежние место и закрытие; порядок и колонка переживают перезапуск', async () => {
    const [third, second, first] = [await create('3'), await create('2'), await create('1')];
    await move(second, 'review');
    await move(third, 'review');
    const { orderVersions } = readTaskList(db, projectId);
    const between = { previousTaskId: third.id, nextTaskId: second.id };
    const moved = await moveTask(db, command(), { taskId: first.id, version: 1 }, { toColumn: 'review', orderVersion: orderVersions.review, ...between }, { rule: false });
    expect(moved).toMatchObject({ from: 'backlog', task: { column: 'review', version: 2, closed: null } });
    expect(events(second).at(-1)).toMatchObject({
      actor: 'human', kind: 'column', from_column: 'backlog', to_column: 'review', run_id: null,
      data: { before: { position: second.position, previousTaskId: first.id, nextTaskId: third.id, closed: null } },
    });

    await move(first, 'done');
    const { closed } = now(first);
    expect(closed).toMatchObject({ kind: 'manual' });
    await move(first, 'backlog');
    expect(events(first).slice(-2)).toMatchObject([
      { kind: 'closed', to_column: 'done', data: { closeAs: 'manual' } }, { kind: 'column', from_column: 'done', data: { before: { closed } } },
    ]);
    expect(events(first).at(-2)!.data).not.toHaveProperty('acceptedBy');
    expect(now(first).closed).toBeNull();

    closeWorkDb();
    db = workDb();
    expect(readTaskList(db, projectId).tasks.map(({ title, column }) => [title, column])).toEqual([['1', 'backlog'], ['3', 'review'], ['2', 'review']]);
  });

  it('в своей колонке это перестановка; повтор команды возвращает прежний ответ', async () => {
    const [low, top] = [await create('low'), await create('top')];
    const by = command();
    const change = { taskId: low.id, version: 1 };
    const to = { toColumn: 'backlog', orderVersion: 2, nextTaskId: top.id } as const;
    const first = await moveTask(db, by, change, to, { rule: false });
    expect(first).toMatchObject({ from: 'backlog', task: { version: 2 } });
    expect(readTaskList(db, projectId).tasks.map((task) => task.title)).toEqual(['low', 'top']);
    const before = dump();
    expect(await moveTask(db, by, change, to, { rule: true })).toEqual(first);
    expect(dump()).toEqual(before);
  });

  it('устаревшие версия, порядок и соседи, правило, о котором не предупредили, и чужой автор — отказ без изменений', async () => {
    const task = await create();
    const other = await create('Other');
    const before = dump();
    await expect(moveTask(db, command(), { taskId: task.id, version: 9 }, place('review'), { rule: false })).rejects.toMatchObject(conflict);
    await expect(move(task, 'review', { orderVersion: 7 })).rejects.toMatchObject(conflict);
    await expect(move(task, 'review', { nextTaskId: other.id })).rejects.toMatchObject(conflict);
    await expect(move(task, 'in-progress', {}, { rule: true })).rejects.toMatchObject(conflict);
    await expect(move(task, 'in-progress', { requires: ['start-rule'] })).rejects.toMatchObject(conflict);
    await expect(move(task, 'done', {}, {}, command({ actor: `${workId}/s-01` }))).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);
    expect((await move(task, 'in-progress', { requires: ['start-rule'] }, { rule: true })).task.column).toBe('in-progress');
  });
});

describe('отмена переноса', () => {
  const undo = (moveCommandId: string, by = command(), queued = (_run: TaskRun, kept: boolean) => kept) => undoTaskMove(db, by, moveCommandId, queued);
  const titles = (column: TaskColumn) => readTaskList(db, projectId).tasks.filter((task) => task.column === column).map((task) => task.title);

  it('возвращает колонку, прежних соседей и закрытие со старой датой; повтор ключа ничего не добавляет', async () => {
    const [low, middle, top] = [await create('low'), await create('middle'), await create('top')];
    await move(middle, 'done');
    const closed = now(middle);
    await move(low, 'done');
    await move(top, 'done');
    const by = command();
    await move(middle, 'in-progress', {}, {}, by);
    expect(now(middle).closed).toBeNull();
    const again = command();
    const result = await undo(by.commandId, again);
    expect(result.task).toMatchObject({ column: 'done', closed: closed.closed, archivedAt: null, lastWorkAt: closed.lastWorkAt, version: closed.version + 2 });
    expect(titles('done')).toEqual(['top', 'low', 'middle']);
    expect(events(middle).at(-1)).toMatchObject({ actor: 'human', kind: 'column', from_column: 'in-progress', to_column: 'done', data: { undo: expect.any(Number) } });
    const before = dump();
    expect(await undo(by.commandId, again)).toEqual(result);
    // Вторая отмена того же переноса и отмена самой отмены.
    for (const id of [by.commandId, again.commandId]) await expect(undo(id)).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
  });

  it('перестановка тоже отменяется, в том числе у работающей сессии', async () => {
    const [low, middle, top] = [await create('low'), await create('middle'), await create('top')];
    for (const task of [low, middle, top]) await move(task, 'in-progress');
    await takeTask(db, command(), middle.id, session('s-01'));
    const by = command();
    await move(middle, 'in-progress', { nextTaskId: top.id }, {}, by);
    expect(titles('in-progress')).toEqual(['middle', 'top', 'low']);
    const run = readOpenRun(db, middle.id);
    await undo(by.commandId);
    expect(titles('in-progress')).toEqual(['top', 'middle', 'low']);
    expect(readOpenRun(db, middle.id)).toEqual(run);
  });

  it.each(['review', 'backlog'] as const)('между прежними соседями встала новая карточка — возвращённая сразу под верхним (из %s)', async (to) => {
    const [low, middle, top] = [await create('low'), await create('middle'), await create('top')];
    const by = command();
    await move(middle, to, to === 'backlog' ? { nextTaskId: top.id } : {}, {}, by);
    const fresh = await create('new');
    await move(fresh, 'backlog', { previousTaskId: top.id, nextTaskId: low.id });
    await undo(by.commandId);
    expect(titles('backlog')).toEqual(['top', 'middle', 'new', 'low']);
  });

  it('соседи разъехались — встаёт рядом с оставшимся, ушли оба — на прежнее место', async () => {
    const [five, four, three, two, one] = [await create('5'), await create('4'), await create('3'), await create('2'), await create('1')];
    const by = [command(), command(), command()];
    await move(three, 'review', {}, {}, by[0]);
    await move(two, 'review');
    await undo(by[0]!.commandId);
    expect(titles('backlog')).toEqual(['1', '3', '4', '5']);
    await move(three, 'review', {}, {}, by[1]);
    await move(four, 'review');
    await undo(by[1]!.commandId);
    expect(titles('backlog')).toEqual(['1', '3', '5']);
    await move(three, 'review', {}, {}, by[2]);
    await move(one, 'review');
    await move(five, 'review');
    const [late] = [await create('late')];
    await undo(by[2]!.commandId);
    expect(titles('backlog').sort()).toEqual(['3', late.title]);
  });

  it('карточку меняли, ключ чужой или не переноса — отказ без изменений', async () => {
    const task = await create();
    const [by, edit] = [command(), command()];
    await move(task, 'review', {}, {}, by);
    await updateTask(db, edit, { taskId: task.id, version: 2 }, { title: 'New' });
    const before = dump();
    for (const id of [by.commandId, edit.commandId, 'missing']) await expect(undo(id)).rejects.toMatchObject(conflict);
    await expect(undo(by.commandId, command({ actor: `${workId}/s-01` }))).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);
  });

  it('после остановки, отзыва и возврата отмены нет', async () => {
    const undone = async (task: Task, to: TaskColumn, extra: Partial<TaskMove>, context: Partial<TaskMoveContext> = {}) => {
      const by = command();
      await move(task, to, extra, context, by);
      const before = dump();
      await expect(undo(by.commandId, command(), () => true)).rejects.toMatchObject(conflict);
      expect(dump()).toEqual(before);
    };
    await undone((await taken('s-01')).task, 'backlog', { requires: ['confirm', 'withdraw'] });
    await undone((await taken('s-01', true)).task, 'in-progress', { requires: ['return-note'], note: 'Fix' });
    const { task, run } = await dedicated();
    await undone(task, 'done', { requires: ['confirm', 'stop-run'] }, { stopped: run.id });
  });

  /** Принимает сданную карточку; возвращает ключ приёмки. */
  const accept = async (task: Task): Promise<string> => {
    const by = command();
    await move(task, 'done', { requires: ['accept'] }, {}, by);
    return by.commandId;
  };

  it('отмена приёмки: та же сдача в Review у прежнего исполнителя, учёт его работы идёт дальше; принять можно снова', async () => {
    const { task, run } = await taken('s-01', true);
    const card = now(task);
    const states = () => readTaskMoveStates(db, projectId).get(task.id);
    const [submittedAt, summary] = [readSubmittedAt(db, projectId, task.id), states()];
    const accepted = await accept(task);
    const again = command();
    const result = await undo(accepted, again);
    expect(result.task).toEqual({ ...card, position: expect.any(Number), version: card.version + 2, updatedAt: expect.any(String) });
    expect([readOpenRun(db, task.id), states(), readSubmittedAt(db, projectId, task.id)]).toEqual([{ ...run, state: expect.any(String) }, summary, submittedAt]);
    expect(events(task).map(({ kind, data }) => [kind, data?.['decision'], data?.['taken']]).slice(-3)).toEqual([
      ['closed', 'accept', undefined], ['column', undefined, undefined], ['assigned', undefined, run.owner]]);
    expect(readAttention(db, projectId).items).toMatchObject([{ kind: 'result', taskId: task.id }]);
    const before = dump();
    expect(await undo(accepted, again)).toEqual(result);
    await expect(undo(accepted)).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
    await accept(task);
    expect(readTaskAcceptance(db, projectId, task.id).get(task.id)).toMatchObject({ returned: false, reopened: false });
    expect(letters()).toEqual([]);
  });

  it('отмена приёмки без исполнителя возвращает карточку без него', async () => {
    const { task } = await taken('s-01', true);
    await lifecycle('s-01', 'closed');
    await undo(await accept(task));
    expect(now(task).column).toBe('review');
    expect(readTaskMoveStates(db, projectId).get(task.id)).toEqual({ owner: null, submitted: true, unaccepted: true, analysis: false });
  });

  it('исполнитель закрылся сразу после приёмки: отмена возвращает сдачу в Review без него', async () => {
    const { task, run } = await taken('s-01', true);
    const at = readSubmittedAt(db, projectId, task.id);
    const accepted = await accept(task);
    await lifecycle('s-01', 'closed');
    await undo(accepted);
    expect(now(task)).toMatchObject({ column: 'review', closed: null });
    expect(readTaskMoveStates(db, projectId).get(task.id)).toEqual({ owner: null, submitted: true, unaccepted: true, analysis: false });
    expect([readOpenRun(db, task.id), readSubmittedAt(db, projectId, task.id)]).toEqual([null, at]);
    expect(events(task).some(({ data }) => data?.['undo'] !== undefined && data['taken'] === run.owner)).toBe(false);
    expect(readAttention(db, projectId).items).toMatchObject([{ kind: 'result', taskId: task.id }]);
    await accept(task);
    expect(now(task).closed?.kind).toBe('accepted');
  });

  it('приёмку не отменить через 8 секунд и после правки карточки', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const refused = async (id: string) => {
      const before = dump();
      await expect(undo(id)).rejects.toMatchObject(conflict);
      expect(dump()).toEqual(before);
    };
    const [late, edited] = [(await taken('s-01', true)).task, (await taken('s-01', true)).task];
    const first = await accept(late);
    vi.setSystemTime(Date.now() + 8_001);
    await refused(first);
    const second = await accept(edited);
    await updateTask(db, command(), { taskId: edited.id, version: now(edited).version }, { title: 'New' });
    await refused(second);
  });

  it('сдача без исполнителя снова ждёт приёмки с прежним временем', async () => {
    const { task } = await taken('s-01', true);
    await lifecycle('s-01', 'closed');
    await releaseEndedRuns(db);
    const at = readSubmittedAt(db, projectId, task.id);
    const by = command();
    await move(task, 'backlog', { requires: ['confirm'] }, {}, by);
    expect(readTaskMoveStates(db, projectId).get(task.id)).toMatchObject({ submitted: false });
    await undo(by.commandId);
    expect(readTaskMoveStates(db, projectId).get(task.id)).toEqual({ owner: null, submitted: true, unaccepted: true, analysis: false });
    expect(readSubmittedAt(db, projectId, task.id)).toEqual(at);
    await move(task, 'done', { requires: ['accept'] });
    expect(now(task).closed?.kind).toBe('accepted');
  });

  it('очередь, стоявшая до переноса, остаётся; взятую карточку отмена не забирает', async () => {
    const { task, run } = await dedicated();
    const by = command();
    await move(task, 'in-progress', {}, {}, by);
    await undo(by.commandId);
    expect([now(task).column, readOpenRun(db, task.id)]).toEqual(['backlog', run]);
    const next = command();
    await move(task, 'in-progress', {}, {}, next);
    await expect(undo(next.commandId, command(), () => false)).rejects.toMatchObject(conflict);
    await takeTask(db, command({ actor: 'system' }), task.id, session('s-01'), run.id);
    await expect(undo(next.commandId, command(), () => true)).rejects.toMatchObject(conflict);
  });
});

describe('карточка у сессии', () => {
  it('отзыв требует подтверждения, оставляет сессию живой и пишет ей одно письмо; отказ не пишет ничего', async () => {
    const { task, run } = await taken();
    const before = dump();
    await expect(move(task, 'backlog')).rejects.toMatchObject(conflict);
    await expect(move(task, 'backlog', { requires: ['confirm', 'stop-run'] })).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
    await deliverTaskLetters(db);
    expect(letters()).toEqual([]);

    const by = command();
    const change = { taskId: task.id, version: now(task).version };
    const to = { ...place('backlog'), run, requires: ['withdraw', 'confirm'] } as const;
    const first = await moveTask(db, by, change, to, { rule: false });
    expect(await moveTask(db, by, change, to, { rule: false })).toEqual(first);
    // Тот же ключ с другим показанным исполнителем — другая команда.
    await expect(moveTask(db, by, change, { ...to, run: null }, { rule: false })).rejects.toMatchObject(conflict);
    expect(readOpenRun(db, task.id)).toBeNull();
    expect(events(task).at(-1)).toMatchObject({ kind: 'column', run_id: run.id, data: { released: run.owner, reason: 'withdrawn' } });
    await Promise.all([deliverTaskLetters(db), deliverTaskLetters(db)]);
    await deliverTaskLetters(db);
    expect(letters()).toEqual([{ to: ['s-01'], roomId: null, text: expect.stringContaining(`took card ${task.number}`) }]);
    expect((await readMap(folder, workId)).sessions[0]!.lifecycle).toBe('active');
  });

  it('старый отчёт не двигает ни возвращённую карточку, ни взятую заново', async () => {
    const { task, run } = await taken();
    await move(task, 'backlog', { requires: ['confirm', 'withdraw'] });
    const report = () => submitTask(db, command({ actor: run.owner! }), run);
    await expect(report()).rejects.toMatchObject(conflict);
    const next = (await takeTask(db, command(), task.id, session('s-01'))).run;
    await expect(report()).rejects.toMatchObject(conflict);
    expect(now(task).column).toBe('in-progress');
    await expect(submitTask(db, command({ actor: `${workId}/s-02` }), next)).rejects.toMatchObject({ code: 'task-forbidden' });

    const { task: submitted, seq } = await submitTask(db, command({ actor: next.owner! }), next);
    expect(submitted.column).toBe('review');
    expect(events(task).at(-1)).toMatchObject({ actor: next.owner, kind: 'submitted', from_column: 'in-progress', to_column: 'review', run_id: next.id });
    expect((await submitTask(db, command({ actor: next.owner! }), next)).seq).toBe(seq);
  });

  it('приёмка отличается от закрытия: принятая, непринятая и закрытая повторно без новой работы', async () => {
    const { task, run } = await taken('s-01', true);
    expect(readTaskMoveStates(db, projectId).get(task.id)).toEqual({ owner: { runId: run.id, ref: run.owner, exclusive: false }, submitted: true, unaccepted: true, analysis: false });
    await expect(move(task, 'done')).rejects.toMatchObject(conflict);
    await move(task, 'done', { requires: ['accept'] });
    expect(now(task).closed?.kind).toBe('accepted');
    expect(readOpenRun(db, task.id)).toBeNull();
    expect(events(task).at(-1)).toMatchObject({
      actor: 'human', kind: 'closed', data: { closeAs: 'accepted', acceptedBy: 'human', submission: { runId: run.id, owner: run.owner }, released: run.owner },
    });
    await move(task, 'backlog');
    await move(task, 'done');
    expect(now(task).closed?.kind).toBe('manual');

    const { task: dropped } = await taken();
    await move(dropped, 'backlog', { requires: ['confirm', 'withdraw'] });
    await move(dropped, 'done');
    expect(now(dropped).closed?.kind).toBe('unaccepted');
    expect(events(dropped).at(-1)!.data).not.toHaveProperty('acceptedBy');
    await deliverTaskLetters(db);
    expect(letters()).toHaveLength(1);
  });

  it('возврат требует замечания: назначение прежнее, круг новый, замечание — в письме и в событии', async () => {
    const { task, run } = await taken('s-01', true);
    const before = dump();
    await expect(move(task, 'in-progress', { requires: ['return-note'] })).rejects.toMatchObject(conflict);
    await expect(move(task, 'in-progress', { requires: ['return-note'], note: ' \n ' })).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(move(task, 'in-progress', { note: 'Tests' })).rejects.toMatchObject(conflict);
    await expect(takeTask(db, command(), task.id, session('s-02'))).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);

    await move(task, 'in-progress', { requires: ['return-note'], note: 'Add the tests' });
    expect(readOpenRun(db, task.id)).toEqual({ ...run, round: 2 });
    expect(events(task).at(-1)).toMatchObject({ kind: 'column', round: 2, data: { decision: 'return', note: 'Add the tests', submission: { runId: run.id } } });
    await deliverTaskLetters(db);
    expect(letters()).toEqual([{ to: ['s-01'], roomId: null, text: expect.stringContaining('Add the tests') }]);
    expect(readTaskMoveStates(db, projectId).get(task.id)).toMatchObject({ submitted: false, unaccepted: true });
    await submitTask(db, command({ actor: run.owner! }), run);
    expect(events(task).at(-1)).toMatchObject({ kind: 'submitted', round: 2 });
  });

  it('возврат принятой задачи: исполнителя уже нет, круг засчитан следующему', async () => {
    const { task } = await taken('s-01', true);
    await move(task, 'done', { requires: ['accept'] });
    await move(task, 'in-progress', { requires: ['return-note'], note: 'Broken again' });
    expect(now(task)).toMatchObject({ column: 'in-progress', closed: null });
    await deliverTaskLetters(db);
    expect(letters()).toEqual([]);
    expect((await takeTask(db, command(), task.id, session('s-02'))).run).toMatchObject({ round: 2, generation: 2 });
  });
});

describe('исполнитель кончился', () => {
  it('сон сохраняет назначение; закрытие снимает его один раз, колонка, версия и сдача прежние', async () => {
    const { task, run } = await taken();
    const { task: handed } = await taken('s-01', true);
    await lifecycle('s-01', 'sleeping');
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toEqual(run);

    const versions = [now(task).version, now(handed).version];
    await lifecycle('s-01', 'closed');
    await releaseEndedRuns(db);
    const before = dump();
    await releaseEndedRuns(db);
    expect(dump()).toEqual(before);
    expect(readOpenRun(db, task.id)).toBeNull();
    expect([now(task).version, now(handed).version]).toEqual(versions);
    expect([now(task).column, now(handed).column]).toEqual(['in-progress', 'review']);
    expect(events(task).at(-1)).toMatchObject({ actor: 'system', kind: 'updated', run_id: run.id, from_column: null, data: { released: run.owner, reason: 'owner-closed' } });

    // Сданное ждёт человека, а не нового исполнителя.
    await expect(takeTask(db, command(), handed.id, session('s-02'))).rejects.toMatchObject(conflict);
    await move(handed, 'done', { requires: ['accept'] });
    expect(events(handed).at(-1)!.data).toMatchObject({ acceptedBy: 'human', submission: { owner: run.owner } });
    const next = (await takeTask(db, command(), task.id, session('s-02'))).run;
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toEqual(next);
  });

  it('закрылся между показом и переносом: другие последствия — конфликт; взять карточку можно, не дожидаясь уборки', async () => {
    const { task } = await taken();
    await lifecycle('s-01', 'closed');
    const before = dump();
    await expect(move(task, 'backlog', { requires: ['confirm', 'withdraw'] })).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
    expect((await takeTask(db, command(), task.id, session('s-02'))).run).toMatchObject({ owner: `${workId}/s-02`, generation: 2 });
    expect(events(task).slice(-2)).toMatchObject([{ kind: 'updated', data: { reason: 'owner-closed' } }, { kind: 'assigned' }]);
  });

  it('письмо возврата закрывшейся сессии не доставляется и не ждёт вечно', async () => {
    const { task } = await taken('s-01', true);
    await move(task, 'in-progress', { requires: ['return-note'], note: 'Again' });
    await lifecycle('s-01', 'closed');
    await deliverTaskLetters(db);
    expect(letters()).toEqual([]);
    expect(db.prepare('SELECT state, attempts FROM task_outbox').all()).toEqual([{ state: 'undeliverable', attempts: 1 }]);
  });

  it('комната: сон и закрытие одного участника не снимают карточку, архив снимает; письмо уходит ведущему в комнату', async () => {
    let roomId = '';
    await updateMap(folder, workId, (map) => { roomId = addRoom(map, { title: 'Room', creator: 'human', members: ['s-01', 's-02'], lead: 's-02' }).id; });
    const task = await create();
    const { run } = await takeTask(db, command(), task.id, { projectPath: folder, workId, roomId });
    await lifecycle('s-01', 'closed');
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toEqual(run);
    await submitTask(db, command({ actor: 'system' }), run);
    await move(task, 'in-progress', { requires: ['return-note'], note: 'Again' });
    await deliverTaskLetters(db);
    expect(letters()).toMatchObject([{ to: ['s-02'], roomId }]);

    await updateMap(folder, workId, (map, tx) => { archiveRoom(map, tx, roomId); });
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toBeNull();
    expect(now(task).column).toBe('in-progress');
  });

  it('пока запуск ведёт диспетчер, его карточку освобождает он', async () => {
    const { task, run } = await dedicated('s-01');
    db.prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, worktree, state, start_at, created_at, updated_at)
      VALUES ('bd1', ?, ?, ?, ?, 'delegate', '{}', 'claude', 0, 'running', '', '', '')`).run(folder, folder, task.number, workId);
    await lifecycle('s-01', 'closed');
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toEqual(run);
    db.exec("UPDATE board_dispatch SET state = 'done'");
    await releaseEndedRuns(db);
    expect(readOpenRun(db, task.id)).toBeNull();
  });
});

describe('подтверждение относится к показанному назначению', () => {
  it('исполнитель сменился, появился или исчез — отказ без изменений и писем, даже если версия карточки прежняя', async () => {
    const { task, run } = await taken('s-01', true);
    const { version } = now(task);
    const note = { requires: ['return-note'], note: 'Fix it' } as const;
    for (const other of [null, undefined, { id: 'other', owner: run.owner }, { id: run.id, owner: `${workId}/s-02` }, { id: run.id, owner: null }]) {
      const before = dump();
      await expect(move(task, 'in-progress', { ...note, run: other })).rejects.toMatchObject(conflict);
      expect(dump()).toEqual(before);
    }
    // Сессию закрыли, пока человек писал замечание: версия та же, а получателя уже нет.
    await lifecycle('s-01', 'closed');
    const before = dump();
    await expect(move(task, 'in-progress', { ...note, run })).rejects.toMatchObject(conflict);
    expect([dump(), now(task).version]).toEqual([before, version]);
    // Он увидел, что исполнителя нет, и подтвердил это: замечание остаётся в истории.
    await move(task, 'in-progress', { ...note, run: null });
    expect(events(task).at(-1)).toMatchObject({ data: { decision: 'return', note: 'Fix it' } });
    await deliverTaskLetters(db);
    expect(letters()).toEqual([]);
  });

  it('очередь заменили другой: прежнее подтверждение новую не снимает', async () => {
    const { task, run } = await dedicated();
    const change = { taskId: task.id, version: now(task).version };
    const to = { ...place('done'), run, requires: ['confirm', 'stop-run'] } as const;
    dropQueuedRun(db, run.id);
    await runTaskCommand(db, command({ actor: 'system' }), { op: 'dispatch' }, (tx) => reserveTaskRun(db, tx, now(task), 'system', { workProjectPath: folder }));
    expect(now(task).version).toBe(change.version);
    const before = dump();
    expect(() => previewTaskMove(db, command(), change, to, { rule: false })).toThrow('task-conflict');
    expect(dump()).toEqual(before);
    // Место в своей колонке исполнителя не касается.
    const other = await create('Other');
    await move(task, 'backlog', { run: null, orderVersion: place('backlog').orderVersion, nextTaskId: other.id });
  });
});

describe('выделенный запуск', () => {
  it.each([['работает', 's-01'], ['в очереди', undefined]])('%s: перенос проходит только после остановки, проверка ничего не меняет', async (_name, sessionId) => {
    const { task, run } = await dedicated(sessionId);
    const by = command();
    const change = { taskId: task.id, version: now(task).version };
    const to = { ...place('done'), run, requires: ['confirm', 'stop-run'] } as const;
    const before = dump();
    expect(previewTaskMove(db, by, change, to, { rule: false })).toEqual({ stop: run });
    expect(() => previewTaskMove(db, by, change, { ...to, requires: [] }, { rule: false })).toThrow('task-conflict');
    await expect(moveTask(db, by, change, to, { rule: false })).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);

    // Остановка закрывает сессию, и уборка может снять назначение раньше переноса.
    if (sessionId !== undefined) await lifecycle(sessionId, 'closed');
    await releaseEndedRuns(db);
    const moved = await moveTask(db, by, change, to, { rule: false, stopped: run.id });
    expect(moved.task).toMatchObject({ column: 'done', closed: { kind: sessionId === undefined ? 'manual' : 'unaccepted' } });
    expect(events(task).at(-1)).toMatchObject({ run_id: run.id, data: { released: run.owner, reason: 'stopped' } });
    expect(readLastRun(db, task.id)!.releasedAt).not.toBeNull();
    expect(previewTaskMove(db, by, change, to, { rule: false })).toBeNull();
    expect(await moveTask(db, by, change, to, { rule: false })).toEqual(moved);
    await deliverTaskLetters(db);
    expect(letters()).toEqual([]);
  });

  it('очередь входит в In progress вместе с карточкой и резерв сохраняет', async () => {
    const { task, run } = await dedicated();
    await move(task, 'in-progress');
    expect(readOpenRun(db, task.id)).toEqual(run);
    expect((await takeTask(db, command({ actor: 'system' }), task.id, session('s-01'), run.id)).task).toMatchObject({ column: 'in-progress' });
  });
});

describe('карточка флоу', () => {
  const AT = '2026-12-25T10:00:00.000Z';
  /** Флоу держит карточку в колонке `column`. */
  const held = async (column: TaskColumn): Promise<{ task: Task; run: TaskRun }> => {
    const task = await create();
    db.prepare('UPDATE tasks SET board_column = ? WHERE id = ?').run(column, task.id);
    db.prepare(`INSERT INTO task_runs (id, project_id, task_id, kind, initiator, round, generation, state, created_at)
      VALUES (?, ?, ?, 'flow', 'human', 1, 1, 'working', ?)`).run(`flow-${task.id}`, projectId, task.id, AT);
    return { task, run: readOpenRun(db, task.id)! };
  };
  const proposal = (task: Task, state: string): void => {
    db.prepare(`INSERT INTO task_attempts (id, project_id, task_id, round, stage, number, start_key, brief, criteria_version, agent, provider,
        permission_mode, state, created_at, updated_at) VALUES (?, ?, ?, 1, 'parse', 1, ?, 'Read it', 1, 'lead', 'any', 'ask', 'running', ?, ?)`)
      .run(`parse-${task.id}`, projectId, task.id, `parse-${task.id}`, AT, AT);
    db.prepare(`INSERT INTO flow_proposals (task_id, project_id, version, attempt_id, state, content_json, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, '{}', ?, ?)`).run(task.id, projectId, `parse-${task.id}`, state, AT, AT);
  };
  const right = (task: Task) => db.prepare('SELECT state, version, content_json FROM flow_proposals WHERE task_id = ?').get(task.id);
  const steps = () => db.prepare("SELECT state, payload_json FROM task_outbox WHERE target LIKE 'flow:%'").all()
    .map((row) => [row['state'], JSON.parse(String(row['payload_json'])) as unknown]);

  it('снять назначение и перенести её прежними командами нельзя, переставить внутри колонки можно', async () => {
    const { task, run } = await held('in-progress');
    const review = (await held('review')).task;
    const before = dump();
    await expect(releaseTask(db, command({ actor: 'system' }), run)).rejects.toMatchObject(conflict);
    for (const [one, to, requires] of [[task, 'backlog', ['confirm', 'stop-run']], [task, 'done', ['confirm', 'stop-run']], [review, 'in-progress', []], [review, 'done', []]] as const) {
      await expect(move(one, to, { requires: [...requires] }, { stopped: run.id })).rejects.toMatchObject(conflict);
    }
    expect(dump()).toEqual(before);
    expect((await move(task, 'in-progress', { nextTaskId: undefined })).task.column).toBe('in-progress');
    expect(readOpenRun(db, task.id)).toEqual(run);
  });

  it('взятие, резерв, перенос и удаление карточки снимают право разбора и просят его остановить один раз', async () => {
    const actions: [string, (task: Task) => Promise<unknown>][] = [
      ['взятие', (task) => takeTask(db, command(), task.id, session('s-01'))],
      ['резерв', (task) => runTaskCommand(db, command({ actor: 'system' }), {}, (tx) => reserveTaskRun(db, tx, now(task), 'system', { workProjectPath: folder }))],
      ['закрытие', (task) => move(task, 'done')],
      ['удаление', (task) => removeTask(db, command(), { taskId: task.id, version: now(task).version })],
    ];
    for (const [name, act] of actions) {
      const task = await create(name);
      proposal(task, 'ready');
      await act(task);
      expect(right(task), name).toEqual({ state: 'dismissed', version: 2, content_json: '{}' });
      expect(steps().filter(([, step]) => (step as { attemptId: string }).attemptId === `parse-${task.id}`), name)
        .toEqual([['pending', { kind: 'cancel', attemptId: `parse-${task.id}` }]]);
    }
  });

  it('отданную команде карточку отмена переноса не возвращает, а перестановку отменяет', async () => {
    const [task, reordered] = [await create(), await create()];
    await move(task, 'done');
    const back = command();
    await move(now(task), 'backlog', {}, {}, back);
    const order = command();
    await move(reordered, 'backlog', {}, {}, order);
    for (const one of [task, reordered]) proposal(one, 'ready');
    const before = dump();
    await expect(undoTaskMove(db, command(), back.commandId, () => true)).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
    await undoTaskMove(db, command(), order.commandId, () => true);
    expect([task, reordered].map((one) => right(one)?.['state'])).toEqual(['ready', 'ready']);
  });

  it('пока идёт разбор, перенос закрыт; готовое предложение запускает Start, а не перенос', async () => {
    const [parsing, ready] = [await create(), await create()];
    proposal(parsing, 'parsing');
    proposal(ready, 'ready');
    await expect(move(parsing, 'done')).rejects.toMatchObject(conflict);
    for (const requires of [[], ['start-proposal']] as const) await expect(move(ready, 'in-progress', { requires: [...requires] })).rejects.toMatchObject(conflict);
    expect([right(parsing), right(ready)]).toMatchObject([{ state: 'parsing', version: 1 }, { state: 'ready', version: 1 }]);
  });

  it('доставка писем не трогает шаги движка', async () => {
    const task = await create();
    proposal(task, 'ready');
    await move(task, 'done');
    await deliverTaskLetters(db);
    expect(steps()).toEqual([['pending', { kind: 'cancel', attemptId: `parse-${task.id}` }]]);
  });
});
