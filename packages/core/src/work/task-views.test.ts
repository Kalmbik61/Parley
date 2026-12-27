/** Сохранённые виды доски и мягкие лимиты колонок (доска, Х10). */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { resetProjectContextCache } from './project-context.js';
import { createTask, moveTask, type TaskCommand } from './task-commands.js';
import { openTaskProject, readTaskList, readTaskProject } from './task-store.js';
import { createTaskView, readTaskViews, removeTaskView, setColumnLimit, setTaskSettings, updateTaskView, DEFAULT_FLOW_SETTINGS, type TaskViewSettings } from './task-views.js';

let root = '';
let db: DatabaseSync;
/** Второе окно или другой процесс. */
let other: DatabaseSync;
let projectId = '';
let key = 0;

const settings: TaskViewSettings = {
  layout: 'table', rows: 'none', sort: 'due', fields: { priority: true, due: false },
  filters: { priorities: ['urgent', 'high'], labelIds: ['a-removed-label'], who: 'nobody', query: 'types' },
};
const NO_LIMITS = { backlog: null, 'in-progress': null, review: null, done: null };
const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const dump = (): unknown => ['task_projects', 'task_views', 'task_columns', 'task_events', 'task_commands'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
const names = () => readTaskViews(db, projectId).views.map((view) => view.name);
async function project(name: string): Promise<string> {
  mkdirSync(path.join(root, name));
  const { id } = await openTaskProject(db, path.join(root, name));
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(id);
  return id;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-views-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  db = workDb();
  projectId = await project('project');
  const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  other = new Database(path.join(root, 'home', 'parley.db'));
});
afterEach(async () => {
  other.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('сохранённые виды', () => {
  it('сохраняются целиком, переименовываются и удаляются; видны другому соединению и после перезапуска', async () => {
    const first = await createTaskView(db, command(), { name: ' Urgent ', settings });
    expect(first.views).toEqual([{ id: expect.any(String), name: 'Urgent', version: 1, settings }]);
    const { views: [urgent, second] } = await createTaskView(db, command(), { name: 'All', settings: { ...settings, layout: 'board' } });
    expect(readTaskViews(other, projectId).views).toEqual([urgent, second]);
    const renamed = await updateTaskView(db, command(), { viewId: urgent!.id, version: 1 }, { name: 'Zeta' });
    expect(renamed.views).toEqual([{ ...urgent, name: 'Zeta', version: 2 }, second]);
    await updateTaskView(db, command(), { viewId: urgent!.id, version: 2 }, { settings: { ...settings, sort: 'manual' } });
    closeWorkDb();
    db = workDb();
    expect(readTaskViews(db, projectId).views).toEqual([{ ...urgent, name: 'Zeta', version: 3, settings: { ...settings, sort: 'manual' } }, second]);
    await removeTaskView(db, command(), { viewId: urgent!.id, version: 3 });
    expect(readTaskViews(db, projectId)).toEqual({ views: [second], limits: NO_LIMITS, stallHours: 72, flow: DEFAULT_FLOW_SETTINGS });
  });

  it('повтор ключа возвращает прежний ответ и ничего не пишет; каждая правка двигает журнал', async () => {
    const by = command();
    const made = await createTaskView(db, by, { name: 'One', settings });
    expect(readTaskProject(db, projectId).seq).toBe(made.seq);
    const change = { viewId: made.views[0]!.id, version: 1 };
    const removal = command();
    const removed = await removeTaskView(db, removal, change);
    expect(removed).toMatchObject({ seq: made.seq + 1, views: [] });
    const before = dump();
    expect(await createTaskView(db, by, { name: 'One', settings })).toEqual(made);
    expect(await removeTaskView(db, removal, change)).toEqual(removed);
    await expect(createTaskView(db, by, { name: 'Two', settings })).rejects.toMatchObject({ code: 'task-conflict' });
    expect(dump()).toEqual(before);
  });

  it('из двух правок одного вида с разных соединений проходит одна', async () => {
    const { views: [view] } = await createTaskView(db, command(), { name: 'One', settings });
    const change = { viewId: view!.id, version: 1 };
    const settled = await Promise.allSettled([updateTaskView(db, command(), change, { name: 'Left' }), updateTaskView(other, command(), change, { name: 'Right' })]);
    expect(settled.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(settled.find((one) => one.status === 'rejected')).toMatchObject({ reason: { code: 'task-conflict' } });
    expect(names()).toEqual([settled[0]!.status === 'fulfilled' ? 'Left' : 'Right']);
  });

  it('чужой вид, агент, плохое имя, лишний вид и сбой записи не оставляют ни строк, ни событий', async () => {
    const foreign = await project('other');
    const { views: [stranger] } = await createTaskView(db, command({ projectId: foreign }), { name: 'Stranger', settings });
    for (let index = 0; index < 100; index++) await createTaskView(db, command(), { name: `V${index}`, settings });
    const own = readTaskViews(db, projectId).views[0]!;
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON task_commands WHEN NEW.command_id = 'broken' BEGIN SELECT RAISE(ABORT, 'disk'); END");
    const before = dump();
    const change = { viewId: own.id, version: 1 };
    await expect(updateTaskView(db, command(), { viewId: stranger!.id, version: 1 }, { name: 'Mine' })).rejects.toMatchObject({ code: 'task-not-found' });
    await expect(removeTaskView(db, command(), { viewId: stranger!.id, version: 1 })).rejects.toMatchObject({ code: 'task-not-found' });
    await expect(createTaskView(db, command(), { name: 'One more', settings })).rejects.toMatchObject({ code: 'task-invalid' });
    for (const name of ['  ', 'a\nb', 'x'.repeat(65)]) await expect(updateTaskView(db, command(), change, { name })).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(updateTaskView(db, command(), change, {})).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(removeTaskView(db, command({ actor: 'w-0001/s-01' }), change)).rejects.toMatchObject({ code: 'task-forbidden' });
    await expect(removeTaskView(db, command({ generation: 2 }), change)).rejects.toMatchObject({ code: 'task-conflict' });
    await expect(removeTaskView(db, command({ commandId: 'broken' }), change)).rejects.toThrow('disk');
    expect(dump()).toEqual(before);
  });
});

describe('лимит колонки', () => {
  it('ставится, меняется и снимается; порядок колонки и переносы сверх лимита не трогает', async () => {
    const limit = (column: 'review' | 'done', next: number | null, previous: number | null, by = command()) => setColumnLimit(db, by, column, { limit: next, previous });
    const place = async (title: string) => {
      const { task } = await createTask(db, command(), { title });
      const { orderVersions, tasks } = readTaskList(db, projectId);
      await moveTask(db, command(), { taskId: task.id, version: 1 }, { toColumn: 'done', orderVersion: orderVersions.done, nextTaskId: tasks.find((one) => one.column === 'done')?.id }, { rule: false });
    };
    // Колонка, в которой ещё ничего не было, и колонка со своим порядком.
    expect((await limit('done', 1, null)).limits).toEqual({ ...NO_LIMITS, done: 1 });
    await place('one');
    await place('two');
    expect(readTaskList(db, projectId).orderVersions.done).toBe(2);
    await limit('done', 3, 1);
    await limit('review', 5, null);
    expect(readTaskList(db, projectId).orderVersions).toMatchObject({ review: 0, done: 2 });
    expect(readTaskViews(other, projectId).limits).toEqual({ ...NO_LIMITS, review: 5, done: 3 });
    const before = dump();
    await expect(limit('done', 4, 1)).rejects.toMatchObject({ code: 'task-conflict' });
    for (const bad of [0, -1, 1.5, 10_000]) await expect(limit('done', bad, 3)).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(limit('done', 4, 3, command({ actor: 'w-0001/s-01' }))).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);
    const { seq } = readTaskProject(db, projectId);
    expect((await limit('done', 3, 3)).seq).toBe(seq);
    const by = command();
    const off = await limit('done', null, 3, by);
    expect(off).toMatchObject({ seq: seq + 1, limits: { ...NO_LIMITS, review: 5 } });
    expect(await limit('done', null, 3, by)).toEqual(off);
  });

  it('из двух правок с разных соединений проходит одна; лимит другого проекта свой', async () => {
    const foreign = await project('other');
    const settled = await Promise.allSettled([setColumnLimit(db, command(), 'review', { limit: 2, previous: null }), setColumnLimit(other, command(), 'review', { limit: 7, previous: null })]);
    expect(settled.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(readTaskViews(db, projectId).limits.review).toBe(settled[0]!.status === 'fulfilled' ? 2 : 7);
    expect(readTaskViews(db, foreign).limits).toEqual(NO_LIMITS);
  });
});

describe('порог застоя', () => {
  it('меняется от увиденного значения и только в пределах 1–720 часов', async () => {
    expect(readTaskViews(db, projectId).stallHours).toBe(72);
    const result = await setTaskSettings(db, command(), { stallHours: 24, previous: 72 });
    expect(result.stallHours).toBe(24);
    await expect(setTaskSettings(other, command(), { stallHours: 48, previous: 72 })).rejects.toMatchObject({ code: 'task-conflict' });
    for (const stallHours of [0, 721, 1.5]) await expect(setTaskSettings(db, command(), { stallHours, previous: 24 })).rejects.toMatchObject({ code: 'task-invalid' });
    expect(readTaskViews(db, projectId).stallHours).toBe(24);

    const flow = { ...DEFAULT_FLOW_SETTINGS, lead: 'developer', vendors: ['claude', 'codex'], checkBeforeStart: false };
    const saved = await setTaskSettings(db, command(), { stallHours: 24, previous: 24, flow, previousFlow: DEFAULT_FLOW_SETTINGS });
    expect(saved.flow).toEqual(flow);
    // Порядок вендоров значения не имеет, а чужая правка — конфликт.
    await expect(setTaskSettings(db, command(), { stallHours: 24, previous: 24, flow: DEFAULT_FLOW_SETTINGS, previousFlow: DEFAULT_FLOW_SETTINGS }))
      .rejects.toMatchObject({ code: 'task-conflict' });
    await setTaskSettings(db, command(), { stallHours: 24, previous: 24, flow: DEFAULT_FLOW_SETTINGS, previousFlow: { ...flow, vendors: ['codex', 'claude'] } });
    expect(readTaskViews(db, projectId).flow).toEqual(DEFAULT_FLOW_SETTINGS);
  });
});
