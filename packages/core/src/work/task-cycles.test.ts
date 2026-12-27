/** Цель и цикл задачи (этап 8, 8.0а): два соединения с одной временной базой. */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { resetProjectContextCache } from './project-context.js';
import {
  createTask, moveTask, moveTasks, transferTask, undoTaskMove, undoTaskMoves, updateTask, updateTasks, type TaskCommand, type TaskFields,
} from './task-commands.js';
import type { Task, TaskColumn } from './task-model.js';
import { columnOrderVersion, columnSlots, openTaskProject, readTask } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
let a: DatabaseSync;
let b: DatabaseSync;
let projectId = '';
let otherId = '';
let key = 0;

const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const create = async (fields: Partial<TaskFields> = {}): Promise<Task> => (await createTask(a, command(), { title: 'Task', ...fields })).task;
const see = ({ id, version }: Task) => ({ taskId: id, version });
const now = (id: string): Task => readTask(a, projectId, id)!;
const goal = (id: string, project = projectId): void => {
  a.prepare(`INSERT INTO goals (id, project_id, name, result, start_date, due_date, version, created_at, updated_at)
    VALUES (?, ?, 'G', 'R', '2026-12-01', '2026-12-31', 1, '', '')`).run(id, project);
};
const cycle = (id: string, state = 'planned', project = projectId): void => {
  a.prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
    VALUES (?, ?, 'C', '', '2026-12-21', '2026-12-27', ?, 1, '', '')`).run(id, project, state);
};
const setState = (id: string, state: string): unknown => a.prepare('UPDATE cycles SET state = ? WHERE id = ?').run(state, id);
const events = (id: string) => a.prepare('SELECT kind, cycle_id, data_json FROM task_events WHERE task_id = ? ORDER BY seq').all(id)
  .map((row) => ({ kind: row['kind'], cycle: row['cycle_id'], data: row['data_json'] === null ? null : JSON.parse(String(row['data_json'])) as unknown }));
const dump = (): unknown => ['tasks', 'task_events', 'task_commands', 'task_numbers'].map((table) => a.prepare(`SELECT * FROM ${table}`).all());
/** Наверх колонки. */
const top = (toColumn: TaskColumn) => ({ toColumn, orderVersion: columnOrderVersion(a, projectId, toColumn), nextTaskId: columnSlots(a, projectId, toColumn)[0]?.id });
const move = async (task: Task, toColumn: TaskColumn) => {
  const commandId = `m-${++key}`;
  const result = await moveTask(a, command({ commandId }), see(now(task.id)), top(toColumn), { rule: false });
  return { ...result, commandId };
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-cycles-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  a = workDb();
  b = new Database(path.join(root, 'home', WORK_DB_FILE));
  const open = async (name: string): Promise<string> => {
    mkdirSync(path.join(root, name));
    const project = await openTaskProject(a, path.join(root, name));
    expect(project.path).toBe(path.join(root, name));
    a.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(project.id);
    return project.id;
  };
  projectId = await open('one');
  otherId = await open('two');
});
afterEach(async () => {
  // После любой команды у задач нет чужих и отсутствующих целей и циклов.
  const lost = a.prepare(`SELECT t.id FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id AND g.project_id = t.project_id
    LEFT JOIN cycles c ON c.id = t.cycle_id AND c.project_id = t.project_id
    WHERE (t.goal_id IS NOT NULL AND g.id IS NULL) OR (t.cycle_id IS NOT NULL AND c.id IS NULL)`).all();
  b.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
  expect(lost).toEqual([]);
});

it('новый проект помнит пояс компьютера', () => {
  expect(a.prepare('SELECT time_zone, stall_hours FROM task_projects WHERE id = ?').get(projectId))
    .toEqual({ time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, stall_hours: 72 });
});

describe('правка и создание', () => {
  beforeEach(() => { goal('g-1'); cycle('p-1'); cycle('a-1', 'active'); });

  it('создание с целью и циклом: сначала карточка, потом вход', async () => {
    const task = await create({ goalId: 'g-1', cycleId: 'a-1' });
    expect(task).toMatchObject({ goalId: 'g-1', cycleId: 'a-1', cycleEnteredAt: task.createdAt, version: 1 });
    expect(now(task.id)).toEqual(task);
    expect(events(task.id)).toEqual([{ kind: 'created', cycle: null, data: null }, { kind: 'cycle-entered', cycle: 'a-1', data: { reason: 'edit' } }]);
  });

  it('смена цикла пишет выход и вход и одну версию; остальное в карточке прежнее', async () => {
    const task = await create({ cycleId: 'p-1' });
    const { task: next, seq } = await updateTask(a, command(), see(task), { cycleId: 'a-1', goalId: 'g-1' });
    expect(next).toEqual({ ...task, goalId: 'g-1', cycleId: 'a-1', cycleEnteredAt: next.updatedAt, version: 2, updatedAt: next.updatedAt });
    expect(events(task.id).slice(2)).toEqual([
      { kind: 'cycle-left', cycle: 'p-1', data: { reason: 'edit', enteredAt: task.cycleEnteredAt } },
      { kind: 'cycle-entered', cycle: 'a-1', data: { reason: 'edit' } },
      { kind: 'updated', cycle: null, data: { before: { goalId: null }, after: { goalId: 'g-1' } } },
    ]);
    expect(seq).toBe(a.prepare('SELECT journal_seq FROM task_projects WHERE id = ?').get(projectId)!['journal_seq']);
    // Тот же цикл ещё раз — ни версии, ни событий.
    const before = events(task.id);
    expect((await updateTask(a, command(), see(next), { cycleId: 'a-1' })).task).toEqual(next);
    expect(events(task.id)).toEqual(before);
    const { task: out } = await updateTask(a, command(), see(next), { cycleId: null });
    expect(out).toMatchObject({ cycleId: null, cycleEnteredAt: null, goalId: 'g-1', lastWorkAt: null });
    expect(events(task.id).slice(before.length).map(({ kind }) => kind)).toEqual(['cycle-left']);
  });

  it('чужая, неизвестная цель и завершённый цикл отклонены без следов — в правке, наборе и создании', async () => {
    goal('g-other', otherId);
    cycle('c-other', 'active', otherId);
    cycle('closed', 'closed');
    const [one, two] = [await create(), await create()];
    const before = dump();
    for (const [patch, code] of [
      [{ goalId: 'g-other' }, 'task-not-found'], [{ goalId: 'none' }, 'task-not-found'], [{ goalId: '' }, 'task-invalid'],
      [{ cycleId: 'c-other' }, 'task-not-found'], [{ cycleId: 'none' }, 'task-not-found'], [{ cycleId: 'closed' }, 'task-conflict'],
    ] as const) {
      await expect(updateTask(a, command(), see(one), patch)).rejects.toMatchObject({ code });
      await expect(updateTasks(a, command(), [see(one), see(two)], patch)).rejects.toMatchObject({ code });
      await expect(create(patch)).rejects.toMatchObject({ code });
    }
    expect(dump()).toEqual(before);
  });

  it('набор входит в цикл целиком; Done не мешает', async () => {
    const [one, two] = [await create(), await create()];
    const done = (await move(two, 'done')).task;
    const result = await updateTasks(a, command(), [see(one), see(done)], { cycleId: 'a-1' });
    expect(result.tasks.map(({ version }) => version)).toEqual([2, 3]);
    expect(now(two.id)).toMatchObject({ column: 'done', cycleId: 'a-1', closed: done.closed, lastWorkAt: done.lastWorkAt, position: done.position });
  });

  it('два соединения меняют цикл одной задачи — проходит одно', async () => {
    const task = await create();
    const results = await Promise.allSettled([updateTask(a, command(), see(task), { cycleId: 'p-1' }), updateTask(b, command(), see(task), { cycleId: 'a-1' })]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((row) => row.status === 'rejected')).toMatchObject({ reason: { code: 'task-conflict' } });
    expect(events(task.id).filter(({ kind }) => kind === 'cycle-entered')).toHaveLength(1);
    expect(now(task.id).version).toBe(2);
  });
});

describe('уход из Done', () => {
  /** Задача закрыта в цикле, потом цикл дошёл до `state`. */
  const finished = async (state: string): Promise<Task> => {
    cycle('cy', 'active');
    const task = (await move(await create({ cycleId: 'cy' }), 'done')).task;
    setState('cy', state);
    return task;
  };
  const single = (task: Task) => move(task, 'backlog');
  const bulk = async (task: Task) => {
    await moveTasks(a, command(), [see(task)], top('backlog'), { rule: false });
  };

  it.each([
    ['перенос', 'active', single], ['перенос', 'closed', single], ['перенос набора', 'active', bulk], ['перенос набора', 'closed', bulk],
  ] as const)('%s, цикл %s', async (_name, state, leave) => {
    const task = await finished(state);
    await leave(task);
    const closed = state === 'closed';
    expect(now(task.id)).toMatchObject({ column: 'backlog', cycleId: closed ? null : 'cy', cycleEnteredAt: closed ? null : task.cycleEnteredAt });
    expect(events(task.id).filter(({ kind }) => kind === 'cycle-left'))
      .toEqual(closed ? [{ kind: 'cycle-left', cycle: 'cy', data: { reason: 'reopened', enteredAt: task.cycleEnteredAt } }] : []);
  });

  it('отмена повторного открытия возвращает цикл и время входа, одна и в наборе', async () => {
    const task = await finished('closed');
    const { commandId } = await single(task);
    const { task: back } = await undoTaskMove(a, command(), commandId, () => true);
    expect(back).toMatchObject({ column: 'done', cycleId: 'cy', cycleEnteredAt: task.cycleEnteredAt, closed: task.closed, lastWorkAt: task.lastWorkAt });
    expect(now(task.id)).toEqual(back);
    const again = command();
    await moveTasks(a, again, [see(back)], top('backlog'), { rule: false });
    expect(now(task.id).cycleId).toBeNull();
    await undoTaskMoves(a, command(), again.commandId, () => true);
    expect(now(task.id)).toMatchObject({ column: 'done', cycleId: 'cy', cycleEnteredAt: task.cycleEnteredAt });
  });

  it.each([['active', 'cy'], ['closed', null]])('отмена закрытия, цикл %s — остаётся %s', async (state, cycleId) => {
    cycle('cy', 'active');
    const task = await create({ cycleId: 'cy' });
    const { commandId } = await move(task, 'done');
    setState('cy', state);
    expect((await undoTaskMove(a, command(), commandId, () => true)).task).toMatchObject({ column: 'backlog', cycleId });
  });

  it('перестановка внутри Done цикл не трогает', async () => {
    const task = await finished('closed');
    await move(await create(), 'done');
    await moveTask(a, command(), see(now(task.id)), top('done'), { rule: false });
    expect(now(task.id)).toMatchObject({ cycleId: 'cy', version: task.version + 1 });
  });
});

it('перенос в другой проект цикл и цель не уносит', async () => {
  goal('g-1');
  cycle('a-1', 'active');
  const task = await create({ goalId: 'g-1', cycleId: 'a-1' });
  const { task: moved } = await transferTask(a, command(), see(task), { projectId: otherId, generation: 1 });
  expect(moved).toMatchObject({ goalId: null, cycleId: null, cycleEnteredAt: null });
});
