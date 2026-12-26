/** Команды над набором карточек (этап 6, Х4): правка и перенос целиком или никак, отмена группы. */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { addSession, transitionSession } from './map.js';
import { resetProjectContextCache } from './project-context.js';
import { createWork, updateMap } from './store.js';
import {
  createTask, moveTask, moveTasks, readTaskMoveStates, submitTask, takeTask, undoTaskMove, undoTaskMoves, updateTask, updateTasks,
  type TaskBulkMove, type TaskCommand,
} from './task-commands.js';
import { createCycle, finishCycle, removeCycle, startCycle } from './task-cycle-commands.js';
import { createLabel, removeLabel, setTaskLabels } from './task-extras.js';
import { createGoal, removeGoal } from './task-goals.js';
import type { Task, TaskColumn } from './task-model.js';
import { openTaskProject, readTask, readTaskList } from './task-store.js';

let root = '';
let db: DatabaseSync;
let projectId = '';
let folder = '';
let workId = '';
let key = 0;

const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const now = (task: Task): Task => readTask(db, projectId, task.id)!;
const change = (task: Task) => ({ taskId: task.id, version: now(task).version });
const conflict = { code: 'task-conflict' };
/** Карточки `titles` сверху вниз в колонке. */
async function fill(column: TaskColumn, ...titles: string[]): Promise<Task[]> {
  const made: Task[] = [];
  for (const title of [...titles].reverse()) {
    const { task } = await createTask(db, command(), { title });
    if (column !== 'backlog') await moveTask(db, command(), change(task), { ...top(column) }, { rule: false });
    made.unshift(now(task));
  }
  return made;
}
const top = (toColumn: TaskColumn) => {
  const { tasks, orderVersions } = readTaskList(db, projectId);
  return { toColumn, orderVersion: orderVersions[toColumn], nextTaskId: tasks.find((task) => task.column === toColumn)?.id };
};
const titles = (column: TaskColumn) => readTaskList(db, projectId).tasks.filter((task) => task.column === column).map((task) => task.title);
const board = () => (['backlog', 'in-progress', 'review', 'done'] as const).map(titles);
const dump = (): unknown => ['tasks', 'task_columns', 'task_events', 'task_commands', 'task_outbox', 'task_runs'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
const move = (tasks: readonly TaskBulkMove[], place: Parameters<typeof moveTasks>[3], by = command(), rule = false) => moveTasks(db, by, tasks, place, { rule });
const undo = (moveCommandId: string, by = command()) => undoTaskMoves(db, by, moveCommandId, () => false);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-bulk-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  db = workDb();
  folder = path.join(root, 'project');
  mkdirSync(folder);
  projectId = (await openTaskProject(db, folder)).id;
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  workId = (await createWork(folder, { title: 'Work' })).work.id;
  await updateMap(folder, workId, (map) => { transitionSession(map, addSession(map, { provider: 'claude', label: 'One', task: '' }).id, 'active'); });
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('правка набора', () => {
  it('меняет всех одной командой; кому менять нечего, прежней версии; повтор возвращает прежний ответ', async () => {
    const [a, b, c] = await fill('backlog', 'a', 'b', 'c') as [Task, Task, Task];
    await updateTask(db, command(), change(b), { priority: 'high' });
    const by = command();
    const changes = [a, b, c].map(change);
    const patch = { priority: 'high', dueDate: null } as const;
    const result = await updateTasks(db, by, changes, patch);
    expect(result.tasks).toEqual([[a, 2], [b, 2], [c, 2]].map(([task, version]) => ({ id: (task as Task).id, number: (task as Task).number, version, from: 'backlog' })));
    expect([a, b, c].map((task) => now(task).priority)).toEqual(['high', 'high', 'high']);
    const before = dump();
    expect(await updateTasks(db, by, changes, patch)).toEqual(result);
    expect(dump()).toEqual(before);
    await expect(updateTasks(db, by, changes, { priority: 'low' })).rejects.toMatchObject(conflict);
  });

  it('одна устаревшая, чужая или пропавшая карточка отменяет всё и названа в отказе', async () => {
    const [a, b] = await fill('backlog', 'a', 'b') as [Task, Task];
    const other = path.join(root, 'other');
    mkdirSync(other);
    const foreign = (await openTaskProject(db, other)).id;
    db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(foreign);
    const { task: stranger } = await createTask(db, command({ projectId: foreign }), { title: 'Stranger' });
    const before = dump();
    const attempt = (last: { taskId: string; version: number }) => updateTasks(db, command(), [change(a), last], { priority: 'high' });
    await expect(attempt({ taskId: b.id, version: 9 })).rejects.toMatchObject({ ...conflict, number: b.number });
    await expect(attempt({ taskId: stranger.id, version: 1 })).rejects.toMatchObject({ code: 'task-not-found', number: undefined });
    await expect(updateTasks(db, command({ actor: `${workId}/s-01` }), [change(a)], { priority: 'high' })).rejects.toMatchObject({ code: 'task-forbidden' });
    await expect(updateTasks(db, command(), [change(a)], {})).rejects.toMatchObject({ code: 'task-invalid' });
    expect(dump()).toEqual(before);
  });
});

describe('перенос набора', () => {
  it('ставит набор подряд в указанное место в порядке доски, а не запроса; кто уже там, не двигается', async () => {
    const [a, , c] = await fill('backlog', 'a', 'b', 'c') as [Task, Task, Task];
    const [d] = await fill('review', 'd') as [Task];
    const [x, y, z] = await fill('in-progress', 'x', 'y', 'z') as [Task, Task, Task];
    const { orderVersions } = readTaskList(db, projectId);
    const result = await move([d, z, c, a].map(change), { toColumn: 'in-progress', orderVersion: orderVersions['in-progress'], previousTaskId: x.id, nextTaskId: y.id });
    expect(board()).toEqual([['b'], ['x', 'a', 'c', 'd', 'y', 'z'], [], []]);
    expect(result.tasks.map(({ id, from }) => [id, from])).toEqual([[a.id, 'backlog'], [c.id, 'backlog'], [z.id, 'in-progress'], [d.id, 'review']]);
    expect(now(z).version).toBe(z.version);
  });

  it('карточка, о которой надо спросить, отменяет весь перенос; порядок, соседи и правило сверяются', async () => {
    const [a, held, submitted] = await fill('backlog', 'a', 'held', 'submitted') as [Task, Task, Task];
    const session = { projectPath: folder, workId, sessionId: 's-01' };
    await takeTask(db, command(), held.id, session);
    const { run } = await takeTask(db, command(), submitted.id, session);
    await submitTask(db, command({ actor: run.owner! }), run);
    const seen = (task: Task) => { const owner = readTaskMoveStates(db, projectId).get(task.id)!.owner!; return { id: owner.runId, owner: owner.ref }; };
    const before = dump();
    for (const task of [held, submitted]) {
      const [one, two] = [change(a), { ...change(task), run: seen(task) }];
      await expect(move([one, two], top('done')), task.title).rejects.toMatchObject({ ...conflict, number: task.number });
      await expect(move([one, { ...two, requires: ['confirm', 'withdraw'] }], top('done')), task.title).rejects.toMatchObject({ code: 'task-invalid' });
    }
    await expect(move([change(a)], { ...top('done'), orderVersion: 99 })).rejects.toMatchObject(conflict);
    await expect(move([change(a)], { ...top('done'), previousTaskId: held.id })).rejects.toMatchObject(conflict);
    await expect(move([change(a)], top('in-progress'), command(), true)).rejects.toMatchObject({ ...conflict, number: a.number });
    await expect(moveTasks(db, command(), [change(a)], top('done'), { rule: false, check: () => { throw new Error('the queue is full'); } })).rejects.toThrow('the queue is full');
    expect(dump()).toEqual(before);
    await move([{ ...change(a), requires: ['start-rule'] }], top('in-progress'), command(), true);
    expect(titles('in-progress')).toContain('a');
  });

  it('из двух переносов с разных соединений проходит один', async () => {
    const [a, b, c] = await fill('backlog', 'a', 'b', 'c') as [Task, Task, Task];
    const second = new (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(path.join(root, 'home', 'parley.db'));
    try {
      const [upper, lower, done, review] = [[a, b].map(change), [b, c].map(change), top('done'), top('review')];
      const attempts = [moveTasks(db, command(), upper, done, { rule: false }), moveTasks(second, command(), lower, review, { rule: false })];
      const settled = await Promise.allSettled(attempts);
      expect(settled.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(board()).toEqual(settled[0]!.status === 'fulfilled' ? [['c'], [], [], ['a', 'b']] : [['a'], [], ['b', 'c'], []]);
    } finally { second.close(); }
  });

  it('200 карточек между двумя соседями: порядок цел, повтор и отмена возвращают доску целиком', async () => {
    const names = Array.from({ length: 200 }, (_, index) => `t${index}`);
    const tasks = await fill('backlog', ...names);
    const [upper, lower] = await fill('done', 'upper', 'lower') as [Task, Task];
    const place = { toColumn: 'done', orderVersion: readTaskList(db, projectId).orderVersions.done, previousTaskId: upper.id, nextTaskId: lower.id } as const;
    const [by, moves] = [command(), tasks.map(change)];
    const result = await move(moves, place, by);
    expect(board()).toEqual([[], [], [], ['upper', ...names, 'lower']]);
    expect(await move(moves, place, by)).toEqual(result);
    const again = command();
    const undone = await undo(by.commandId, again);
    expect(board()).toEqual([names, [], [], ['upper', 'lower']]);
    expect(tasks.map((task) => now(task).closed)).toEqual(tasks.map(() => null));
    expect(await undo(by.commandId, again)).toEqual(undone);
  }, 30_000);
});

describe('отмена набора', () => {
  it('возвращает каждую в свою колонку и на своё место; кого перенос не касался, не трогает', async () => {
    const [a, , c] = await fill('backlog', 'a', 'b', 'c') as [Task, Task, Task];
    const [d, , f] = await fill('review', 'd', 'e', 'f') as [Task, Task, Task];
    const [x] = await fill('done', 'x', 'y') as [Task];
    const before = board();
    const by = command();
    await move([a, c, d, f, x].map(change), top('done'), by);
    expect(board()).toEqual([['b'], [], ['e'], ['a', 'c', 'd', 'f', 'x', 'y']]);
    await undo(by.commandId);
    expect(board()).toEqual(before);
    expect(now(x).version).toBe(x.version);
  });

  it('одну карточку с тех пор меняли или вернули руками — не возвращается никто; чужой, одиночный и пустой ключи — отказ', async () => {
    const [a, b] = await fill('backlog', 'a', 'b') as [Task, Task];
    const by = command();
    await move([a, b].map(change), top('done'), by);
    await moveTask(db, command(), change(b), top('backlog'), { rule: false });
    const single = command();
    await moveTask(db, single, change(b), top('review'), { rule: false });
    await moveTask(db, command(), change(b), top('backlog'), { rule: false });
    const empty = command();
    await move([change(a)], top('done'), empty);
    const patch = command();
    await updateTasks(db, patch, [change(b)], { priority: 'high' });
    const before = dump();
    await expect(undo(by.commandId)).rejects.toMatchObject({ ...conflict, number: b.number });
    for (const id of [single.commandId, empty.commandId, patch.commandId, 'missing']) await expect(undo(id), id).rejects.toMatchObject(conflict);
    await expect(undoTaskMove(db, command(), by.commandId, () => false)).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
  });
});

describe('метки в общих действиях', () => {
  const label = async (name: string): Promise<string> => (await createLabel(db, command(), { name, color: 'teal' })).labels.find((item) => item.name === name)!.id;
  const cycle = async (name: string) => (await createCycle(db, command(), { name, startDate: day(0), endDate: day(7) })).cycles.find((one) => one.name === name)!;
  const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const labelsOf = (task: Task): string[] => (db.prepare('SELECT label_id FROM task_labels WHERE task_id = ? ORDER BY label_id').all(task.id) as { label_id: string }[]).map((row) => row.label_id);
  const edit = (tasks: readonly Task[], patch: Parameters<typeof updateTasks>[3], by = command()) => updateTasks(db, by, tasks.map(change), patch);

  it('добавляет и снимает вместе с полями одной правкой, а отмена возвращает каждой её прежние метки', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const [bug, ui, old] = [await label('Bug'), await label('UI'), await label('Old')];
    await setTaskLabels(db, command(), change(first), [old, ui]);
    const by = command();
    const before = now(second).version;
    await edit([first, second], { priority: 'high', addLabelIds: [bug], removeLabelIds: [old] }, by);
    expect([labelsOf(first), labelsOf(second)]).toEqual([[bug, ui].sort(), [bug]]);
    expect([now(second).priority, now(second).version]).toEqual(['high', before + 1]);
    await undo(by.commandId);
    expect([labelsOf(first), labelsOf(second)]).toEqual([[old, ui].sort(), []]);
    expect([now(first).priority, now(second).priority]).toEqual(['none', 'none']);
  });

  it('карточку, где менять нечего, не трогает ни правка, ни отмена', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const bug = await label('Bug');
    await setTaskLabels(db, command(), change(first), [bug]);
    const version = now(first).version;
    const by = command();
    await edit([first, second], { addLabelIds: [bug] }, by);
    await undo(by.commandId);
    expect([now(first).version, labelsOf(first), labelsOf(second)]).toEqual([version, [bug], []]);
  });

  it('чужая и удалённая метка, конфликт версии у одной — не меняется ничего', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const [bug, gone] = [await label('Bug'), await label('Gone')];
    const other = path.join(root, 'other');
    mkdirSync(other);
    const otherId = (await openTaskProject(db, other)).id;
    db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(otherId);
    const foreign = (await createLabel(db, command({ projectId: otherId }), { name: 'Theirs', color: 'clay' })).labels[0]!.id;
    await removeLabel(db, command(), { labelId: gone, version: 1 });
    const stale = { taskId: second.id, version: now(second).version - 1 };
    const before = dump();
    await expect(edit([first, second], { addLabelIds: [foreign] })).rejects.toMatchObject({ code: 'task-not-found' });
    await expect(edit([first, second], { addLabelIds: [bug, gone] })).rejects.toMatchObject({ code: 'task-not-found' });
    await expect(updateTasks(db, command(), [change(first), stale], { addLabelIds: [bug] })).rejects.toMatchObject({ code: 'task-conflict', number: second.number });
    expect(dump()).toEqual(before);
    expect(labelsOf(first)).toEqual([]);
  });

  it('отмена отказывает целиком, если карточку с тех пор меняли или прежнюю метку удалили', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const [bug, old] = [await label('Bug'), await label('Old')];
    await setTaskLabels(db, command(), change(first), [old]);
    const by = command();
    await edit([first, second], { addLabelIds: [bug], removeLabelIds: [old] }, by);
    await updateTask(db, command(), change(second), { title: 'Changed' });
    await expect(undo(by.commandId)).rejects.toMatchObject(conflict);
    const again = command();
    await edit([first, second], { removeLabelIds: [bug] }, again);
    await removeLabel(db, command(), { labelId: bug, version: 1 });
    await expect(undo(again.commandId)).rejects.toMatchObject(conflict);
    expect([labelsOf(first), labelsOf(second)]).toEqual([[], []]);
  });

  it('цикл и цель вместе с меткой: отмена возвращает и их; у кого метка уже была — только их', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const bug = await label('Bug');
    await setTaskLabels(db, command(), change(second), [bug]);
    const [from, to] = [await cycle('From'), await cycle('To')];
    const aim = (await createGoal(db, command(), { name: 'Aim', result: 'r', dueDate: '2030-01-01' })).goals[0]!;
    await updateTask(db, command(), change(first), { cycleId: from.id });
    const entered = now(first).cycleEnteredAt;
    const by = command();
    await edit([first, second], { addLabelIds: [bug], cycleId: to.id, goalId: aim.id }, by);
    expect([now(first).cycleId, now(second).cycleId]).toEqual([to.id, to.id]);
    await undo(by.commandId);
    expect([now(first), now(second)]).toMatchObject([{ cycleId: from.id, cycleEnteredAt: entered, goalId: null }, { cycleId: null, cycleEnteredAt: null, goalId: null }]);
    expect([labelsOf(first), labelsOf(second)]).toEqual([[], [bug]]);
  });

  it('прежние цель, цикл или метку удалили, цикл завершили — отказ целиком и с причиной', async () => {
    const [first, second] = await fill('backlog', 'A', 'B') as [Task, Task];
    const [bug, old] = [await label('Bug'), await label('Old')];
    const aim = (await createGoal(db, command(), { name: 'Aim', result: 'r', dueDate: '2030-01-01' })).goals[0]!;
    const [dropped, finished] = [await cycle('Dropped'), await cycle('Finished')];
    /** Правка снимает прежнее у второй карточки, потом прежнее исчезает: обе карточки остаются какими были. */
    const refused = async (patch: Parameters<typeof updateTasks>[3], away: () => Promise<unknown>, error: object): Promise<void> => {
      const by = command();
      await edit([first, second], { addLabelIds: [bug], ...patch }, by);
      await away();
      const before = dump();
      await expect(undo(by.commandId)).rejects.toMatchObject({ ...conflict, number: second.number, ...error });
      expect(dump()).toEqual(before);
      await edit([first, second], { removeLabelIds: [bug] });
    };
    await updateTask(db, command(), change(second), { goalId: aim.id });
    await refused({ goalId: null }, () => removeGoal(db, command(), { goalId: aim.id, version: 1 }), { gone: 'goal' });
    await updateTask(db, command(), change(second), { cycleId: dropped.id });
    await refused({ cycleId: null }, () => removeCycle(db, command(), { cycleId: dropped.id, version: 1 }), { gone: 'cycle' });
    await setTaskLabels(db, command(), change(second), [old]);
    await refused({ removeLabelIds: [old] }, () => removeLabel(db, command(), { labelId: old, version: 1 }), { gone: 'label' });
    await updateTask(db, command(), change(second), { cycleId: finished.id });
    const started = (await startCycle(db, command(), { cycleId: finished.id, version: 1 })).cycle;
    await refused({ cycleId: null }, () => finishCycle(db, command(), { cycleId: finished.id, version: started.version, tasks: [], next: null }), { gone: undefined });
  });

  it('200 карточек одной командой и отменой', async () => {
    const many: Task[] = [];
    for (let index = 0; index < 200; index += 1) many.push((await createTask(db, command(), { title: `T${index}` })).task);
    const bug = await label('Bug');
    const by = command();
    await edit(many, { addLabelIds: [bug] }, by);
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_labels').get()).toEqual({ n: 200 });
    await undo(by.commandId);
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_labels').get()).toEqual({ n: 0 });
  }, 30_000);
});
