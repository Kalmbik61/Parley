/** Метки, подзадачи, связи и документы (доска, Х6–Х9) на двух соединениях с одной временной базой. */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { resetProjectContextCache } from './project-context.js';
import { taskFilesDir } from './task-attachments.js';
import { createTask, removeTask, transferTask, type TaskCommand } from './task-commands.js';
import { addTaskDocument, addTaskItem, addTaskLink, moveTaskDocument, removeTaskDocument, removeTaskLink, createLabel, moveTaskItem, removeLabel, removeTaskItem, setTaskLabels, updateLabel, updateTaskItem } from './task-extras.js';
import { readDocuments, readItems, readLabels, readLinks, readTaskExtras } from './task-extras-store.js';
import type { Task } from './task-model.js';
import { openTaskProject, readTask, readTaskProject, type TaskProject } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
let a: DatabaseSync;
let b: DatabaseSync;
let project: TaskProject;
let other: TaskProject;
let key = 0;

const open = async (name: string): Promise<TaskProject> => {
  mkdirSync(path.join(root, name));
  const { id } = await openTaskProject(a, path.join(root, name));
  a.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(id);
  return readTaskProject(a, id);
};
const command = (of = project, extra: Partial<TaskCommand> = {}): TaskCommand =>
  ({ projectId: of.id, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const create = async (title: string, of = project): Promise<Task> => (await createTask(a, command(of), { title })).task;
const see = ({ id, version }: Task) => ({ taskId: id, version });
const fresh = (task: Task): Task => readTask(a, task.projectId, task.id)!;
const label = async (name: string, of = project) => (await createLabel(a, command(of), { name, color: 'teal' })).labels.find((item) => item.name === name)!;
const extras = (task: Task) => readTaskExtras(a, task.projectId).get(task.id);
const count = (table: string): number => Number(a.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!['n']);
const code = (value: string) => ({ code: value });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-extras-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  a = workDb();
  b = new Database(path.join(root, 'home', WORK_DB_FILE));
  b.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
  project = await open('one');
  other = await open('two');
});

afterEach(async () => {
  b.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('метки', () => {
  it('имя в проекте одно без учёта регистра; цвет из набора; правка идёт по версии', async () => {
    const bug = await label('Bug');
    await expect(createLabel(a, command(), { name: ' bug ', color: 'teal' })).rejects.toMatchObject(code('task-conflict'));
    await expect(createLabel(a, command(), { name: 'x', color: 'red' })).rejects.toMatchObject(code('task-invalid'));
    await label('Bug', other);
    await updateLabel(a, command(), { labelId: bug.id, version: 1 }, { name: 'Defect' });
    await expect(updateLabel(b, command(), { labelId: bug.id, version: 1 }, { color: 'clay' })).rejects.toMatchObject(code('task-conflict'));
    expect(readLabels(a, project.id)).toMatchObject([{ name: 'Defect', color: 'teal', version: 2 }]);
  });

  it('набор на карточке поднимает её версию; из двух правок проходит одна, повтор ключа — прежний ответ, чужой метки нет', async () => {
    const task = await create('A');
    const [bug, ui, foreign] = [await label('Bug'), await label('UI'), await label('Else', other)];
    const by = command();
    const first = await setTaskLabels(a, by, see(task), [ui.id, bug.id]);
    expect(first.task.version).toBe(task.version + 1);
    expect(extras(task)!.labelIds).toEqual([bug.id, ui.id]);
    await expect(setTaskLabels(b, command(), see(task), [bug.id])).rejects.toMatchObject(code('task-conflict'));
    expect(await setTaskLabels(a, by, see(task), [ui.id, bug.id])).toEqual(first);
    await expect(setTaskLabels(a, command(), see(first.task), [foreign.id])).rejects.toMatchObject(code('task-not-found'));
    const same = await setTaskLabels(a, command(), see(first.task), [bug.id, ui.id]);
    expect(same.task.version).toBe(first.task.version);
    await expect(setTaskLabels(a, command(project, { actor: 'w-01/s-01' }), see(first.task), [])).rejects.toMatchObject(code('task-forbidden'));
    expect(extras(task)!.labelIds).toEqual([bug.id, ui.id]);
  });

  it('удаление метки снимает её с карточек; удаление карточки убирает её строки; в другой проект метки идут по имени', async () => {
    const task = await create('A');
    const [bug, ui] = [await label('Bug'), await label('UI')];
    await label('ui', other);
    await setTaskLabels(a, command(), see(task), [bug.id, ui.id]);
    await removeLabel(a, command(), { labelId: bug.id, version: 1 });
    expect(fresh(task).version).toBe(task.version + 2);
    expect(extras(task)!.labelIds).toEqual([ui.id]);
    await setTaskLabels(a, command(), see(fresh(task)), [ui.id, (await label('Bug')).id]);

    const moved = (await transferTask(a, command(), see(fresh(task)), { projectId: other.id, generation: 1 })).task;
    const names = new Map(readLabels(a, other.id).map((item) => [item.id, item.name]));
    expect(extras(moved)!.labelIds.map((id) => names.get(id))).toEqual(['Bug', 'ui']);
    await removeTask(a, command(other), see(moved));
    expect(count('task_labels')).toBe(0);
  });
});

describe('подзадачи', () => {
  it('добавить, отметить, переставить, удалить; карточка считает прогресс и растёт версией; пустой правки нет', async () => {
    let task = await create('A');
    for (const text of ['one', 'two', 'three']) task = (await addTaskItem(a, command(), see(task), text)).task;
    const [one, two, three] = readItems(a, task.id);
    task = (await updateTaskItem(a, command(), see(task), two!.id, { done: true })).task;
    expect((await updateTaskItem(a, command(), see(task), two!.id, { done: true })).task.version).toBe(task.version);
    expect(extras(task)!.items).toEqual({ done: 1, total: 3 });
    task = (await moveTaskItem(a, command(), see(task), three!.id, null)).task;
    task = (await moveTaskItem(a, command(), see(task), one!.id, two!.id)).task;
    expect(readItems(a, task.id).map((item) => item.text)).toEqual(['three', 'two', 'one']);
    await expect(removeTaskItem(b, command(), { taskId: task.id, version: 1 }, one!.id)).rejects.toMatchObject(code('task-conflict'));
    task = (await removeTaskItem(a, command(), see(task), one!.id)).task;
    await expect(updateTaskItem(a, command(), see(task), one!.id, { done: true })).rejects.toMatchObject(code('task-not-found'));
    await expect(addTaskItem(a, command(), see(task), 'a\nb')).rejects.toMatchObject(code('task-invalid'));
    expect(task.version).toBe(8);
  });

  it('пункт другой карточки не тронуть; в другой проект пункты едут вместе с отметками', async () => {
    const first = (await addTaskItem(a, command(), see(await create('A')), 'mine')).task;
    const second = await create('B');
    const [item] = readItems(a, first.id);
    await expect(removeTaskItem(a, command(), see(second), item!.id)).rejects.toMatchObject(code('task-not-found'));
    const done = (await updateTaskItem(a, command(), see(first), item!.id, { done: true })).task;
    const moved = (await transferTask(a, command(), see(done), { projectId: other.id, generation: 1 })).task;
    expect(readItems(a, moved.id)).toEqual([{ id: item!.id, text: 'mine', done: true }]);
  });
});

describe('связи', () => {
  const links = (task: Task) => readLinks(a, task.id).map((link) => `${link.kind} ${link.number}`);

  it('видны с обеих сторон и без дублей; блокировка держится, пока блокирующая не закрыта; взаимная не мешает', async () => {
    const [one, two] = [await create('A'), await create('B')];
    let task = (await addTaskLink(a, command(), see(one), two.id, 'blocked-by')).task;
    expect(links(task)).toEqual([`blocked-by ${two.number}`]);
    expect(links(two)).toEqual([`blocks ${one.number}`]);
    expect(fresh(two).version).toBe(two.version + 1);
    expect(extras(task)!.blockedBy).toEqual([two.number]);
    expect((await addTaskLink(a, command(), see(fresh(two)), one.id, 'blocks')).task.version).toBe(fresh(two).version);
    await addTaskLink(a, command(), see(fresh(two)), one.id, 'related');
    await addTaskLink(a, command(), see(fresh(one)), two.id, 'related');
    expect(count('task_links')).toBe(2);
    task = (await addTaskLink(a, command(), see(fresh(one)), two.id, 'blocks')).task;
    expect(extras(fresh(two))!.blockedBy).toEqual([one.number]);
    a.prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(two.id);
    expect(extras(task)?.blockedBy ?? []).toEqual([]);
    await expect(addTaskLink(a, command(), see(task), task.id, 'related')).rejects.toMatchObject(code('task-invalid'));
    await expect(addTaskLink(a, command(), see(task), (await create('C', other)).id, 'related')).rejects.toMatchObject(code('task-not-found'));
    await removeTaskLink(a, command(), see(task), two.id, 'blocked-by');
    expect(links(fresh(one))).toEqual([`blocks ${two.number}`, `related ${two.number}`]);
  });

  it('перенос в другой проект снимает связи и пишет об этом; сосед растёт версией', async () => {
    const [one, two] = [await create('A'), await create('B')];
    const linked = (await addTaskLink(a, command(), see(one), two.id, 'blocks')).task;
    const before = fresh(two).version;
    await transferTask(a, command(), see(linked), { projectId: other.id, generation: 1 });
    expect(count('task_links')).toBe(0);
    expect(fresh(two).version).toBe(before + 1);
    const removed = a.prepare("SELECT data_json FROM task_events WHERE project_id = ? AND kind = 'removed'").get(project.id)!;
    expect(JSON.parse(String(removed['data_json'])).before.links).toEqual([{ number: two.number, kind: 'blocks' }]);
  });
});

describe('документы', () => {
  const file = (name: string, dir = project.path): string => {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, 'x');
    return full;
  };

  it('путь хранится внутри проекта; наружу не пускает ни путь, ни ссылка; порядок и снятие', async () => {
    let task = await create('A');
    const add = async (source: string) => (await addTaskDocument(a, command(), see(task), { kind: 'project', source })).task;
    task = await add(file('docs/spec.md'));
    task = await add(file('notes.md'));
    expect((await add(path.join(project.path, 'notes.md'))).version).toBe(task.version);
    const outside = file('secret.md', other.path);
    symlinkSync(outside, path.join(project.path, 'leak.md'));
    for (const source of [outside, path.join(project.path, 'leak.md'), path.join(project.path, '..', 'two', 'secret.md'), project.path, path.join(project.path, 'gone.md'), 'notes.md']) {
      await expect(add(source), source).rejects.toMatchObject(code('task-invalid'));
    }
    const [spec, notes] = readDocuments(a, task.id);
    expect([spec!.path, notes!.path]).toEqual(['docs/spec.md', 'notes.md']);
    task = (await moveTaskDocument(a, command(), see(task), notes!.id, null)).task;
    task = (await removeTaskDocument(a, command(), see(task), spec!.id)).task;
    expect(readDocuments(a, task.id).map((item) => item.path)).toEqual(['notes.md']);
  });

  it('вложение берётся только из папки задачи и едет в другой проект; файл проекта снимается с записью', async () => {
    let task = await create('A');
    await expect(addTaskDocument(a, command(), see(task), { kind: 'attachment', source: file('a.md') })).rejects.toMatchObject(code('task-invalid'));
    const copy = file('a.md', taskFilesDir(task.id));
    task = (await addTaskDocument(a, command(), see(task), { kind: 'attachment', source: copy, label: ' Report ' })).task;
    task = (await addTaskDocument(a, command(), see(task), { kind: 'project', source: file('p.md') })).task;
    const moved = (await transferTask(a, command(), see(task), { projectId: other.id, generation: 1 })).task;
    expect(readDocuments(a, moved.id)).toMatchObject([{ kind: 'attachment', label: 'Report' }]);
    const removed = a.prepare("SELECT data_json FROM task_events WHERE project_id = ? AND kind = 'removed'").get(project.id)!;
    expect(JSON.parse(String(removed['data_json'])).before.documents).toEqual(['p.md']);
  });
});
