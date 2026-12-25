/** Команды задач (этап 5, 5.3б.2) на двух соединениях с одной временной базой. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { resetProjectContextCache } from './project-context.js';
import { addSession, transitionSession } from './map.js';
import { createWork, updateMap } from './store.js';
import {
  acceptTaskSuggestion, createTask, dropQueuedRun, orderTask, releaseTask, removeTask, reserveTaskRun, runTaskCommand, takeTask, transferTask, updateTask,
  type TaskCommand, type TaskCommandTx, type TaskFields, type TaskOwner,
} from './task-commands.js';
import { readTaskBacklog } from './task-backlog-view.js';
import type { Task } from './task-model.js';
import { openTaskProject, readOpenRun, readTask, readTaskList, type TaskProject } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
/** Первое соединение — `workDb()`, второе открыто тем же файлом. */
let a: DatabaseSync;
let b: DatabaseSync;
let project: TaskProject;
let key = 0;

const folder = (name: string): string => {
  const dir = path.join(root, name);
  mkdirSync(dir);
  return dir;
};
const open = async (dir: string, mode: 'files' | 'db' = 'db'): Promise<TaskProject> => {
  const { id } = await openTaskProject(a, dir);
  a.prepare('UPDATE task_projects SET mode = ?, generation = 1 WHERE id = ?').run(mode, id);
  return readTaskList(a, id).project;
};
const command = (extra: Partial<TaskCommand> = {}): TaskCommand =>
  ({ projectId: project.id, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const create = async (title: string, fields: Partial<TaskFields> = {}, of = project): Promise<Task> =>
  (await createTask(a, command({ projectId: of.id }), { title, ...fields })).task;
const see = ({ id, version }: Task) => ({ taskId: id, version });
const list = (of = project) => readTaskList(a, of.id);
const titles = (of = project): string[] => list(of).tasks.map((task) => task.title);
const events = (of = project) => a.prepare('SELECT seq, actor, kind, task_id, from_column, to_column, data_json FROM task_events WHERE project_id = ? ORDER BY seq')
  .all(of.id).map((row) => ({ ...row, data_json: row['data_json'] === null ? null : JSON.parse(String(row['data_json'])) as unknown }));
/** Всё, что могла тронуть команда. */
const dump = (): unknown => ['task_projects', 'task_numbers', 'tasks', 'task_columns', 'task_suggestions', 'task_events', 'task_commands', 'task_outbox', 'task_runs']
  .map((table) => a.prepare(`SELECT * FROM ${table}`).all());
const code = (value: string, projectPath?: string) => ({ code: value, ...(projectPath === undefined ? {} : { projectPath }) });
const suggest = (id: string, title: string, status = 'pending'): void => {
  a.prepare(`INSERT INTO task_suggestions (project_id, id, kind, title, details, why, work_id, session_id, created_at, status)
    VALUES (?, ?, 'bug', ?, 'Details', 'Why', 'w-01', 's-07', '2026-12-25T10:00:00.000Z', ?)`).run(project.id, id, title, status);
};
const plan = (projectPath: string, kind: 'plan' | 'room', json: unknown): void => {
  a.prepare(`INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, 'w-01', 'W', 'active', '', '{}', '{}')`).run(projectPath);
  a.prepare(`INSERT INTO entries (project_path, work_id, kind, key, ord, json) VALUES (?, 'w-01', ?, 'k', 0, ?)`).run(projectPath, kind, JSON.stringify(json));
};
const dispatch = (state: string, card = 'b-001'): void => {
  a.prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, worktree, state, start_at, created_at, updated_at)
    VALUES ('bd1', ?, ?, ?, 'w-01', 'manual', '{}', 'claude', 0, ?, '', '', '')`).run(project.path, project.path, card, state);
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-commands-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  a = workDb();
  b = new Database(path.join(root, 'home', WORK_DB_FILE));
  project = await open(folder('one'));
});

afterEach(async () => {
  b.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('одна команда — одна транзакция', () => {
  it('из двух правок одной версии проходит одна', async () => {
    const task = await create('First');
    const results = await Promise.allSettled([
      updateTask(a, command(), see(task), { title: 'From A' }),
      updateTask(b, command(), see(task), { title: 'From B' }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: code('task-conflict') });
    expect(list().tasks).toMatchObject([{ version: 2, title: results[0]!.status === 'fulfilled' ? 'From A' : 'From B' }]);
    expect(events().map((event) => event.kind)).toEqual(['created', 'updated']);
  });

  it('ждавшая замок команда сверяет версию заново, а не по состоянию до ожидания', async () => {
    const task = await create('First');
    b.exec('BEGIN IMMEDIATE');
    const waiting = updateTask(a, command(), see(task), { title: 'Late' });
    const refused = expect(waiting).rejects.toMatchObject(code('task-conflict'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    b.prepare("UPDATE tasks SET title = 'Early', version = 2 WHERE id = ?").run(task.id);
    b.exec('COMMIT');

    await refused;
    expect(titles()).toEqual(['Early']);
  });

  it('повтор ключа возвращает прежний ответ с любого соединения; другой ввод — конфликт; ключи авторов раздельны', async () => {
    const same = command();
    const [first, second] = await Promise.all([createTask(a, same, { title: 'Once' }), createTask(b, same, { title: 'Once' })]);
    expect(second).toEqual(first);
    await updateTask(a, command(), see(first.task), { title: 'Renamed' });
    a.exec('UPDATE task_projects SET generation = 2');

    expect(await createTask(b, same, { description: undefined, title: 'Once' })).toEqual(first);
    const before = dump();
    await expect(createTask(a, same, { title: 'Other' })).rejects.toMatchObject(code('task-conflict'));
    await expect(removeTask(a, same, see(first.task))).rejects.toMatchObject(code('task-conflict'));
    expect(dump()).toEqual(before);
    // Тот же ключ у другого автора — другая команда со своим событием.
    const seq = await runTaskCommand(a, { ...same, actor: 'w-01/s-01', generation: 2 }, { op: 'x' }, (tx) => tx.event({ kind: 'assigned', taskId: first.task.id }));
    expect(seq).toBe(3);
  });

  it('откат не оставляет карточки, события, квитанции и письма; тот же ключ затем проходит', async () => {
    const task = await create('First');
    const before = dump();
    const again = command();
    const body = (fail: boolean) => runTaskCommand(a, again, { op: 'x' }, (tx) => {
      a.prepare("UPDATE tasks SET title = 'Changed' WHERE id = ?").run(task.id);
      const seq = tx.event({ kind: 'updated', taskId: task.id });
      tx.deliver({ key: 'letter-1', target: 'w-01/s-01', payload: { text: 'Hi' } });
      if (fail) throw new Error('boom');
      return seq;
    });
    await expect(body(true)).rejects.toThrow('boom');
    expect(dump()).toEqual(before);

    expect(await body(false)).toBe(2);
    expect(await body(false)).toBe(2);
    expect(b.prepare('SELECT effect_key, target, payload_json, state, attempts FROM task_outbox').all())
      .toEqual([{ effect_key: 'letter-1', target: 'w-01/s-01', payload_json: '{"text":"Hi"}', state: 'pending', attempts: 0 }]);
  });

  it('тело с обещанием откатывается целиком, а его продолжение ничего не пишет', async () => {
    const task = await create('First');
    const before = dump();
    let late: unknown;
    const body = async (tx: TaskCommandTx): Promise<void> => {
      tx.event({ kind: 'updated', taskId: task.id });
      tx.deliver({ key: 'letter-1', target: 'w-01/s-01', payload: {} });
      await Promise.resolve();
      try {
        tx.deliver({ key: 'letter-2', target: 'w-01/s-01', payload: {} });
      } catch (error) {
        late = error;
      }
      throw new Error('boom');
    };
    // @ts-expect-error тело команды обязано быть синхронным
    await expect(runTaskCommand(a, command(), { op: 'x' }, body)).rejects.toThrow('must be synchronous');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(late).toMatchObject({ message: 'The task command has already finished' });
    expect(dump()).toEqual(before);
  });

  it('проект без папки только читается: отказ и своей команде, и переносу в него, но прежний ответ повторяется', async () => {
    const other = await open(folder('two'));
    const same = command();
    const first = await createTask(a, same, { title: 'First' });
    const there = await create('There', {}, other);
    const before = dump();
    rmSync(project.path, { recursive: true });
    const refused = code('task-project-unavailable', project.path);
    await expect(updateTask(a, command(), see(first.task), { title: 'X' })).rejects.toMatchObject(refused);
    await expect(removeTask(a, command(), see(first.task))).rejects.toMatchObject(refused);
    await expect(transferTask(a, command(), see(first.task), { projectId: other.id, generation: 1 })).rejects.toMatchObject(refused);
    await expect(transferTask(a, command({ projectId: other.id }), see(there), { projectId: project.id, generation: 1 })).rejects.toMatchObject(refused);
    expect(await createTask(a, same, { title: 'First' })).toEqual(first);
    expect(titles()).toEqual(['First']);
    expect(dump()).toEqual(before);
  });

  it('агент получает один и тот же отказ, есть карточка или нет', async () => {
    const task = await create('First');
    const agent = () => command({ actor: 'w-01/s-01' });
    for (const seen of [see(task), { taskId: 'none', version: 1 }]) {
      await expect(removeTask(a, agent(), seen)).rejects.toMatchObject(code('task-forbidden'));
      await expect(transferTask(a, agent(), seen, { projectId: 'none', generation: 1 })).rejects.toMatchObject(code('task-forbidden'));
    }
    await expect(removeTask(a, command({ actor: 'w-01/s-01', projectId: 'none' }), see(task))).rejects.toMatchObject(code('task-forbidden'));
  });

  it('агент, прежнее поколение, проект на файлах и неизвестный проект ничего не пишут', async () => {
    const task = await create('First');
    const files = await open(folder('files'), 'files');
    const before = dump();
    await expect(createTask(a, command({ actor: 'w-01/s-01' }), { title: 'X' })).rejects.toMatchObject(code('task-forbidden'));
    await expect(removeTask(a, command({ generation: 0 }), see(task))).rejects.toMatchObject(code('task-conflict'));
    await expect(createTask(a, command({ projectId: files.id }), { title: 'X' })).rejects.toMatchObject(code('task-project-files', files.path));
    await expect(createTask(a, command({ projectId: 'none' }), { title: 'X' })).rejects.toMatchObject(code('task-not-found'));
    expect(dump()).toEqual(before);
  });
});

describe('создание и правка', () => {
  it('новая карточка — наверху Backlog; правка пишет прежние и новые значения, пустая ничего не меняет', async () => {
    await create('Old');
    const task = await create(' New ', { description: 'a\r\nb', section: 'S', priority: 'high', dueDate: '2026-12-31', workId: 'w-01' });
    expect(task).toMatchObject({
      number: 'b-002', title: 'New', description: 'a\nb', section: 'S', priority: 'high', dueDate: '2026-12-31', workId: 'w-01',
      author: null, column: 'backlog', version: 1,
    });
    expect(titles()).toEqual(['New', 'Old']);

    const { task: next, seq } = await updateTask(a, command(), see(task), { priority: 'low', dueDate: null, title: 'New' });
    expect(next).toMatchObject({ version: 2, priority: 'low', dueDate: null });
    expect(events().at(-1)).toMatchObject({
      seq, actor: 'human', kind: 'updated', task_id: task.id,
      data_json: { before: { priority: 'high', dueDate: '2026-12-31' }, after: { priority: 'low', dueDate: null } },
    });
    expect(await updateTask(a, command(), see(next), { title: 'New' })).toEqual({ projectId: project.id, seq, task: next });
    expect(readTask(b, project.id, task.id)).toEqual(next);
  });

  it('негодный ввод и подмена чужих полей отклонены', async () => {
    const task = await create('First');
    const before = dump();
    for (const patch of [{ title: ' ' }, { title: 'a\nb' }, { dueDate: '2026-02-30' }, { workId: 'x' }, { priority: 'huge' }, { column: 'done' }, { author: 'x' }, {}]) {
      await expect(updateTask(a, command(), see(task), patch as Partial<TaskFields>)).rejects.toMatchObject(code('task-invalid'));
    }
    await expect(updateTask(a, command(), { taskId: 'none', version: 1 }, { title: 'X' })).rejects.toMatchObject(code('task-not-found'));
    expect(dump()).toEqual(before);
  });
});

describe('порядок', () => {
  it('ставит карточку между соседями и переживает повторное открытие; устаревший порядок — конфликт', async () => {
    const [low, middle, top] = [await create('Low'), await create('Middle'), await create('Top')];
    const { orderVersions } = list();
    const place = { orderVersion: orderVersions.backlog, previousTaskId: top.id, nextTaskId: middle.id };
    const { task } = await orderTask(a, command(), see(low), place);
    expect(titles()).toEqual(['Top', 'Low', 'Middle']);
    expect(task.version).toBe(2);
    expect(list().orderVersions.backlog).toBe(orderVersions.backlog + 1);

    await expect(orderTask(b, command(), see(middle), place)).rejects.toMatchObject(code('task-conflict'));
    const { backlog } = list().orderVersions;
    await expect(orderTask(b, command(), see(middle), { orderVersion: backlog, previousTaskId: top.id })).rejects.toMatchObject(code('task-conflict'));
    // Карточка уже на месте: ни события, ни новой версии.
    const seq = list().project.seq;
    expect((await orderTask(b, command(), see(task), { orderVersion: backlog, previousTaskId: top.id, nextTaskId: middle.id })).seq).toBe(seq);
    closeWorkDb();
    a = workDb();
    expect(titles()).toEqual(['Top', 'Low', 'Middle']);
  });

  it('кончившийся промежуток перенумеровывает колонку, не меняя версии соседей', async () => {
    const [low, middle, top] = [await create('Low'), await create('Middle'), await create('Top')];
    a.prepare('UPDATE tasks SET position = 1 WHERE id = ?').run(top.id);
    a.prepare('UPDATE tasks SET position = 2 WHERE id = ?').run(middle.id);
    a.prepare('UPDATE tasks SET position = 3 WHERE id = ?').run(low.id);
    await orderTask(a, command(), see(low), { orderVersion: list().orderVersions.backlog, previousTaskId: top.id, nextTaskId: middle.id });
    expect(list().tasks.map(({ title, position, version }) => [title, position, version])).toEqual([['Top', 1024, 1], ['Low', 2048, 2], ['Middle', 3072, 1]]);
  });
});

describe('удаление и защита', () => {
  it('удаляет карточку, сохраняя номер и историю', async () => {
    const task = await create('First');
    const result = await removeTask(a, command(), see(task));
    expect(result).toEqual({ projectId: project.id, seq: 2 });
    expect(events().at(-1)).toMatchObject({ kind: 'removed', task_id: task.id, from_column: 'backlog', data_json: { number: 'b-001', title: 'First' } });
    expect((await create('Second')).number).toBe('b-002');
  });

  it('занятую и связанную с планом карточку не удалить и не перенести; закрытую — только не перенести', async () => {
    const other = await open(folder('two'));
    const task = await create('First');
    const target = { projectId: other.id, generation: 1 };
    const refused = async (): Promise<void> => {
      const before = dump();
      await expect(removeTask(a, command(), see(task))).rejects.toMatchObject(code('task-conflict'));
      await expect(transferTask(a, command(), see(task), target)).rejects.toMatchObject(code('task-conflict'));
      expect(dump()).toEqual(before);
    };
    for (const state of ['waiting', 'running', 'capturing']) {
      dispatch(state);
      await refused();
      a.exec('DELETE FROM board_dispatch');
    }
    dispatch('done');
    plan(project.path, 'plan', { backlog: ['b-001'] });
    await refused();
    a.exec('DELETE FROM works');
    plan(project.path, 'room', { proposal: { plan: { backlog: ['b-002', 'b-001'] } } });
    await refused();
    a.exec('DELETE FROM works');
    // Тот же номер в плане другого проекта карточку не держит.
    plan(other.path, 'plan', { backlog: ['b-001'] });
    a.prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(task.id);
    await expect(transferTask(a, command(), see(task), target)).rejects.toMatchObject(code('task-conflict'));
    await removeTask(a, command(), see(task));
    expect(list().tasks).toEqual([]);
  });

  it('план работы из связанной копии защищает карточку, в том числе появившись, пока команда ждала замок', async () => {
    const main = folder('main');
    const linked = path.join(root, 'linked');
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
    };
    git('init');
    git('commit', '--allow-empty', '-m', 'init');
    git('worktree', 'add', linked);
    project = await open(main);
    const task = await create('First');

    b.exec('BEGIN IMMEDIATE');
    const refused = expect(removeTask(a, command(), see(task))).rejects.toMatchObject(code('task-conflict'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    b.prepare(`INSERT INTO works (project_path, id, title, status, updated_at, work_json, extra_json) VALUES (?, 'w-01', 'W', 'active', '', '{}', '{}')`).run(linked);
    b.prepare(`INSERT INTO entries (project_path, work_id, kind, key, ord, json) VALUES (?, 'w-01', 'plan', 'k', 0, '{"backlog":["b-001"]}')`).run(linked);
    b.exec('COMMIT');
    await refused;
    await expect(removeTask(a, command(), see(task))).rejects.toMatchObject(code('task-conflict'));
    expect(titles()).toEqual(['First']);
  });
});

describe('перенос между проектами', () => {
  it('атомарно выдаёт номер цели и оставляет ссылку в источнике; повтор не создаёт вторую карточку', async () => {
    const other = await open(folder('two'));
    await create('There', {}, other);
    const task = await create('Moving', { description: 'D', section: 'S', priority: 'high', dueDate: '2026-12-31', workId: 'w-01' });
    // Команд для целей и циклов ещё нет: поля ставит сам тест.
    a.prepare("UPDATE tasks SET goal_id = 'g-1', cycle_id = 'c-1', cycle_entered_at = 'e' WHERE id = ?").run(task.id);
    const same = command();
    const target = { projectId: other.id, generation: 1 };
    const [moved, repeated] = await Promise.all([transferTask(a, same, see(task), target), transferTask(b, same, see(task), target)]);

    expect(repeated).toEqual(moved);
    expect(moved).toMatchObject({
      projectId: other.id, seq: 2,
      task: { number: 'b-002', projectId: other.id, title: 'Moving', description: 'D', priority: 'high', dueDate: '2026-12-31',
        section: null, workId: null, goalId: null, cycleId: null, cycleEnteredAt: null, column: 'backlog', version: 1, createdAt: task.createdAt },
    });
    expect(moved.task.id).not.toBe(task.id);
    expect(list().tasks).toEqual([]);
    expect(titles(other)).toEqual(['Moving', 'There']);
    expect(a.prepare('SELECT task_id, moved_to FROM task_numbers WHERE project_id = ?').all(project.id)).toEqual([{ task_id: task.id, moved_to: moved.task.id }]);
    expect(events().at(-1)).toMatchObject({ kind: 'removed', task_id: task.id, data_json: {
      number: 'b-001', before: { section: 'S', workId: 'w-01', goalId: 'g-1', cycleId: 'c-1', cycleEnteredAt: 'e' }, to: { projectId: other.id, taskId: moved.task.id, number: 'b-002' } } });
    expect(events(other).at(-1)).toMatchObject({ kind: 'created', task_id: moved.task.id, data_json: { from: { projectId: project.id, taskId: task.id, number: 'b-001' } } });
  });

  it('два одновременных переноса в разные проекты: карточка окажется в одном', async () => {
    const [second, third] = [await open(folder('two')), await open(folder('three'))];
    const task = await create('Moving');
    const results = await Promise.allSettled([
      transferTask(a, command(), see(task), { projectId: second.id, generation: 1 }),
      transferTask(b, command(), see(task), { projectId: third.id, generation: 1 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect([...titles(), ...titles(second), ...titles(third)]).toEqual(['Moving']);
  });

  it('разные режимы, прежнее поколение цели и сам проект — отказ до первой записи с путём непереведённого', async () => {
    const files = await open(folder('files'), 'files');
    const other = await open(folder('two'));
    const task = await create('Moving');
    const before = dump();
    await expect(transferTask(a, command(), see(task), { projectId: files.id, generation: 1 })).rejects.toMatchObject(code('task-project-files', files.path));
    await expect(transferTask(a, command({ projectId: files.id }), see(task), { projectId: other.id, generation: 1 }))
      .rejects.toMatchObject(code('task-project-files', files.path));
    await expect(transferTask(a, command(), see(task), { projectId: other.id, generation: 0 })).rejects.toMatchObject(code('task-conflict'));
    await expect(transferTask(a, command(), see(task), { projectId: project.id, generation: 1 })).rejects.toMatchObject(code('task-invalid'));
    expect(dump()).toEqual(before);
  });
});

describe('принятие предложения', () => {
  it('двойное принятие даёт одну карточку и один номер, даже после её удаления', async () => {
    suggest('sg-01', 'Fix it');
    const [first, second] = await Promise.all([
      acceptTaskSuggestion(a, command(), 'sg-01', { title: 'Fix it now' }), acceptTaskSuggestion(b, command(), 'sg-01'),
    ]);
    expect(first).toMatchObject({ status: 'added', number: 'b-001', seq: 1 });
    expect(second).toEqual(first);
    expect(list().tasks).toMatchObject([{ number: 'b-001', title: 'Fix it now', description: 'Details', author: 's-07' }]);
    expect(events()).toMatchObject([{ kind: 'created', data_json: { suggestionId: 'sg-01' } }]);

    await removeTask(a, command(), see(list().tasks[0]!));
    expect(await acceptTaskSuggestion(a, command(), 'sg-01')).toMatchObject({ status: 'added', number: 'b-001' });
    expect(list().tasks).toEqual([]);
  });

  it('засчитывает открытую карточку с тем же названием, но не закрытую; ждущий двойник и отклонённое не принимаются', async () => {
    const closed = await create('Same');
    a.prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(closed.id);
    const opened = await create(' same ');
    suggest('sg-01', 'SAME');
    expect(await acceptTaskSuggestion(a, command(), 'sg-01')).toMatchObject({ status: 'added', taskId: opened.id, number: 'b-002' });

    suggest('sg-02', 'Twin');
    suggest('sg-03', 'twin');
    suggest('sg-04', 'No', 'dismissed');
    expect(await acceptTaskSuggestion(a, command(), 'sg-02')).toMatchObject({ status: 'duplicate', suggestionId: 'sg-03' });
    await expect(acceptTaskSuggestion(a, command(), 'sg-04')).rejects.toMatchObject(code('task-conflict'));
    await expect(acceptTaskSuggestion(a, command(), 'sg-05')).rejects.toMatchObject(code('task-not-found'));
    expect(list().tasks).toHaveLength(2);
  });
});

describe('резерв', () => {
  /** Работа с двумя живыми сессиями. */
  const owners = async (projectPath = project.path): Promise<[TaskOwner, TaskOwner]> => {
    const { work } = await createWork(projectPath, { title: 'Work' });
    await updateMap(projectPath, work.id, (map) => {
      for (const label of ['One', 'Two']) transitionSession(map, addSession(map, { provider: 'claude', label, task: '' }).id, 'active');
    });
    return [{ projectPath, workId: work.id, sessionId: 's-01' }, { projectPath, workId: work.id, sessionId: 's-02' }];
  };
  const ref = (owner: TaskOwner): string => `${owner.workId}/${'sessionId' in owner ? owner.sessionId : owner.roomId}`;
  const runs = () => a.prepare('SELECT owner, generation, round, released_at IS NULL AS open FROM task_runs ORDER BY generation').all();

  it('из двух одновременных взятий проходит одно, второй видит владельца', async () => {
    const [one, two] = await owners();
    await create('Above');
    const task = await create('Card');
    const results = await Promise.allSettled([
      takeTask(a, command({ actor: ref(one) }), task.id, one), takeTask(b, command({ actor: ref(two) }), task.id, two),
    ]);

    const won = results.find((result) => result.status === 'fulfilled')!;
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'task-conflict', owner: won.value.run.owner } });
    expect(won.value).toMatchObject({
      task: { column: 'in-progress', version: 2 }, run: { taskId: task.id, kind: 'session', workProjectPath: project.path, generation: 1, round: 1, state: 'working' },
    });
    expect(readOpenRun(a, task.id)).toEqual(won.value.run);
    expect(runs()).toHaveLength(1);
    expect(events().at(-1)).toMatchObject({ actor: won.value.run.owner, kind: 'assigned', from_column: 'backlog', to_column: 'in-progress', data_json: { taken: won.value.run.owner } });
    expect(list().orderVersions).toMatchObject({ backlog: 3, 'in-progress': 1 });
  });

  it('повтор своего вызова возвращает то же назначение; занятую карточку не удалить и не перенести', async () => {
    const [one] = await owners();
    const other = await open(folder('two'));
    const task = await create('Card');
    const taken = await takeTask(a, command(), task.id, one);
    const before = list();
    expect(await takeTask(b, command({ actor: ref(one) }), task.id, one)).toEqual(taken);
    expect(list()).toEqual(before);

    await expect(removeTask(a, command(), see(taken.task))).rejects.toMatchObject(code('task-conflict'));
    await expect(transferTask(a, command(), see(taken.task), { projectId: other.id, generation: 1 })).rejects.toMatchObject(code('task-conflict'));
    expect(list()).toEqual(before);
  });

  it('очередь без сессии уже занимает карточку, и второй открытый резерв не пускает сама база', async () => {
    const [one] = await owners();
    const task = await create('Card');
    const queue = (generation: number) => a.prepare(`INSERT INTO task_runs (id, project_id, task_id, kind, initiator, round, generation, state, created_at)
      VALUES (?, ?, ?, 'session', 'system', 1, ?, 'queued', '')`).run(`run-${generation}`, project.id, task.id, generation);
    queue(1);
    await expect(takeTask(a, command(), task.id, one)).rejects.toMatchObject(code('task-conflict'));
    expect(() => queue(2)).toThrow('UNIQUE');
    expect(runs()).toHaveLength(1);
  });

  it('резерв запуска: берёт карточку только он, возврат на новую попытку оставляет его в очереди, снятый не берёт', async () => {
    const [one, two] = await owners();
    const task = await create('Card');
    const reserve = () => runTaskCommand(a, command({ actor: 'system' }), { op: 'dispatch' }, (tx) =>
      reserveTaskRun(a, tx, readTask(a, project.id, task.id)!, 'system', { kind: 'session', workProjectPath: project.path }));
    const queued = await reserve();
    expect(queued).toMatchObject({ owner: null, state: 'queued', generation: 1 });
    expect(list().tasks).toMatchObject([{ column: 'backlog', version: 1 }]);
    expect(readTaskBacklog(a, project.id).items[0]).not.toHaveProperty('taken');
    await expect(reserve()).rejects.toMatchObject(code('task-conflict'));
    await expect(takeTask(a, command(), task.id, two)).rejects.toMatchObject(code('task-conflict'));

    const { run } = await takeTask(b, command({ actor: 'system' }), task.id, one, queued.id);
    expect(run).toMatchObject({ id: queued.id, owner: ref(one), state: 'working', generation: 1 });
    expect(readTaskBacklog(a, project.id).items[0]).toMatchObject({ state: 'in-progress', taken: ref(one) });
    // Взятый резерв второй раз владельца не меняет, а «снять из очереди» его не касается.
    await expect(takeTask(a, command(), task.id, two, queued.id)).rejects.toMatchObject({ ...code('task-conflict'), owner: ref(one) });
    dropQueuedRun(a, queued.id);
    expect(readOpenRun(a, task.id)).toEqual(run);

    await releaseTask(a, command(), run, () => true);
    expect(readOpenRun(a, task.id)).toMatchObject({ id: queued.id, owner: null, state: 'queued' });
    // Новая попытка держит тот же резерв того же поколения: возврат прежней отличается только владельцем.
    const next = await takeTask(b, command({ actor: 'system' }), task.id, two, queued.id);
    await expect(releaseTask(a, command(), run)).rejects.toMatchObject(code('task-conflict'));
    expect(readOpenRun(a, task.id)).toEqual(next.run);
    await releaseTask(a, command(), next.run, () => true);
    expect(list().tasks).toMatchObject([{ column: 'backlog' }]);
    dropQueuedRun(a, queued.id);
    expect(readOpenRun(a, task.id)).toBeNull();
    await expect(takeTask(a, command(), task.id, one, queued.id)).rejects.toMatchObject(code('task-conflict'));
    expect((await reserve()).generation).toBe(2);
  });

  it('поздний ответ прежнего назначения не снимает новое, даже если владелец тот же', async () => {
    const [one] = await owners();
    const task = await create('Card');
    const first = (await takeTask(a, command(), task.id, one)).run;
    const released = await releaseTask(a, command({ actor: 'system' }), first);
    expect(released.task).toMatchObject({ column: 'backlog', version: 3 });
    expect(events().at(-1)).toMatchObject({ actor: 'system', kind: 'column', from_column: 'in-progress', to_column: 'backlog', data_json: { released: ref(one) } });

    const second = (await takeTask(a, command(), task.id, one)).run;
    expect(second.generation).toBe(2);
    const before = dump();
    await expect(releaseTask(b, command({ actor: 'system' }), first)).rejects.toMatchObject(code('task-conflict'));
    await expect(releaseTask(b, command({ actor: 'system' }), { ...second, generation: 1 })).rejects.toMatchObject(code('task-conflict'));
    expect(dump()).toEqual(before);
    expect(runs()).toEqual([{ owner: ref(one), generation: 1, round: 1, open: 0 }, { owner: ref(one), generation: 2, round: 1, open: 1 }]);
  });

  it('сессия, закрытая пока взятие ждало замок, чужая сессия, закрытая карточка и неизвестный адресат получают отказ', async () => {
    const [one, two] = await owners();
    const task = await create('Card');
    const done = await create('Done');
    a.prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(done.id);
    await expect(takeTask(a, command({ actor: ref(two) }), task.id, one)).rejects.toMatchObject(code('task-forbidden'));
    await expect(takeTask(a, command(), done.id, one)).rejects.toMatchObject(code('task-conflict'));
    await expect(takeTask(a, command(), task.id, { ...one, sessionId: 's-09' })).rejects.toMatchObject(code('task-conflict'));
    await expect(takeTask(a, command(), task.id, { projectPath: one.projectPath, workId: one.workId, roomId: 'r-01' })).rejects.toMatchObject(code('task-conflict'));
    await expect(takeTask(a, command(), task.id, { ...one, workId: 'w-9999' })).rejects.toMatchObject(code('task-conflict'));

    b.exec('BEGIN IMMEDIATE');
    const refused = expect(takeTask(a, command(), task.id, one)).rejects.toMatchObject(code('task-conflict'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    b.prepare("UPDATE entries SET json = json_set(json, '$.lifecycle', 'closed') WHERE work_id = ? AND kind = 'session' AND key = 's-01'").run(one.workId);
    b.prepare('UPDATE works SET version = version + 1 WHERE id = ?').run(one.workId);
    b.exec('COMMIT');
    await refused;
    expect(runs()).toEqual([]);
  });
});
