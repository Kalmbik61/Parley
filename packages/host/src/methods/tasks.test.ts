/** Методы задач через настоящий сокет: два окна, прежнее окно без признака и телефон. Проект и база — во временной папке. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLOW_TASKS_FEATURE, METHODS, taskBulkResult, taskCycleFinishResult, taskCyclePreviewResult, taskCycleReportResult, taskCycleResult, taskGetResult, taskGoalsResult, taskNeedsResult, taskHistoryResult, taskListResult, taskViewsResult } from '@parley/protocol';
import type { TaskMethodResults } from '@parley/protocol';
import { addBacklogItem, addSession, attachedFiles, closeWorkDb, createWork, moveTask, moveTasks, openTaskProject, prepareTaskImport, readTaskByNumber, sharedProjectPaths, suggestBacklog, takeTask, switchTasksToDb, undoTaskMove, undoTaskMoves, updateMap, withSharedProjectLock, workDb } from '@parley/core';
import { connectRaw, hello, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import { createBacklogService } from '../backlog/backlog-service.js';
import type { BacklogService } from '../backlog/backlog-service.js';
import { createTasksService } from '../backlog/tasks-service.js';
import type { TasksService } from '../backlog/tasks-service.js';
import type { TaskTransitions } from '../backlog/task-transition.js';
import { createHostContext } from '../context.js';
import type { AnyHandler } from '../context.js';
import { hostPaths } from '../paths.js';
import { createHostServer } from '../server.js';
import { createBacklogHandlers } from './backlog.js';
import { createTaskTransitionHandlers } from './task-transition.js';
import { createTaskHandlers } from './tasks.js';

/** Перевод проверен в `task-transition.test.ts`; здесь важно, что без признака до него не доходит. */
const transitions: TaskTransitions = { get: vi.fn(), check: vi.fn(), run: vi.fn(), recover: vi.fn() };
let root: string;
let project: string;
let server: Server;
let services: { tasks: TasksService; backlog: BacklogService };
const cardChanged = vi.fn();
/** Диспетчер без запусков: сам переход настоящий, остановка и правила колонок проверены в его тестах. */
const dispatcher: NonNullable<Parameters<typeof createTaskHandlers>[1]> = { cardChanged,
  moveTask: ({ projectId, commandId, generation, taskId, version, ...move }) =>
    moveTask(workDb(), { projectId, commandId, generation, actor: 'human' }, { taskId, version }, move, { rule: false }),
  createTask: async () => { throw new Error('created with an agent'); },
  moveTasks: (command, moves, place) => moveTasks(workDb(), command, moves, place, { rule: false }),
  undoMoves: (command, moveCommandId) => undoTaskMoves(workDb(), command, moveCommandId, () => false),
  undoMove: ({ moveCommandId, ...command }) => undoTaskMove(workDb(), { ...command, actor: 'human' }, moveCommandId, () => false) };
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp('/private/tmp/pt-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  expect((await sharedProjectPaths(project)).context.projectPath).toBe(project);
  services = { tasks: createTasksService({ pollMs: 10 }), backlog: createBacklogService({ debounceMs: 0, minIntervalMs: 0, pollMs: 10 }) };
  const handle = createHostContext({ version: 'fixture', paths: hostPaths(root), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    onIdleChange: vi.fn(), registerShutdownHook: vi.fn(), requestShutdown: async () => {} });
  server = createHostServer({ context: handle.context, token: 'token', helloTimeoutMs: 1000, notificationHandlers: {},
    methodHandlers: { ...createBacklogHandlers(services.backlog), ...createTaskHandlers(services.tasks, dispatcher), ...createTaskTransitionHandlers(transitions) } as Record<string, AnyHandler>,
    registerClient: handle.addClient, unregisterClient: (client) => { handle.removeClient(client); services.tasks.removeClient(client.id); services.backlog.removeClient(client.id); } });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(`${root}/s`, resolve); });
});
afterEach(async () => {
  clients.splice(0).forEach((client) => client.socket.destroy());
  services.tasks.close(); services.backlog.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeWorkDb();
  vi.unstubAllEnvs(); cardChanged.mockReset();
  await rm(root, { recursive: true, force: true });
});

/** Окно: ответы по id, события — отдельно. */
async function window(features: string[] = [FLOW_TASKS_FEATURE], client = 'desktop') {
  const raw = connectRaw(`${root}/s`); clients.push(raw);
  await waitConnected(raw.socket);
  const greeting = (await hello(raw, 'token', { client, features })).result as { features: string[]; methods: string[] };
  const events: RawMessage[] = [];
  const waiting = new Map<number, (message: RawMessage) => void>();
  void (async () => {
    for (;;) {
      const message = await raw.next();
      if (message.event !== undefined) events.push(message); else waiting.get(message.id!)?.(message);
    }
  })();
  let id = 100;
  const send = (method: string, params: object): Promise<RawMessage> => new Promise((resolve) => {
    id += 1; waiting.set(id, resolve); raw.send({ id, method, params });
  });
  const call = async <M extends keyof TaskMethodResults>(method: M, params: object): Promise<TaskMethodResults[M]> => {
    const answer = await send(method, params);
    if (answer.error) throw new Error(JSON.stringify(answer.error));
    return answer.result as TaskMethodResults[M];
  };
  return { greeting, events, send, call };
}
async function stored(at = project): Promise<string> {
  const { id } = await openTaskProject(workDb(), at);
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
  return id;
}
let key = 0;
const command = (projectId: string) => ({ projectId, commandId: `c-${++key}` });

describe('методы', () => {
  it('признак и методы видит окно, но не телефон', async () => {
    expect((await window()).greeting).toMatchObject({ features: expect.arrayContaining([FLOW_TASKS_FEATURE]), methods: expect.arrayContaining(['tasks.list']) });
    const phone = await window([], 'remote');
    expect(phone.greeting.features).not.toContain(FLOW_TASKS_FEATURE);
    expect(phone.greeting.methods.filter((name) => name.startsWith('tasks.'))).toEqual([]);
    expect((await phone.send('tasks.list', { projectPath: project })).error).toMatchObject({ code: 'unknown_method' });
  });

  it('проект в файлах отвечает кодом task-project-files, список не читается из устаревших таблиц', async () => {
    const { send, call } = await window();
    expect((await send('tasks.list', { projectPath: project })).error).toMatchObject({ code: 'conflict', data: { code: 'task-project-files' } });
    const id = await stored();
    const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
    workDb().prepare("UPDATE task_projects SET mode = 'files' WHERE id = ?").run(id);
    for (const [method, params] of [['tasks.get', { projectId: id, taskId: task.id }], ['tasks.create', { ...command(id), title: 'Late' }],
      ['tasks.update', { ...command(id), taskId: task.id, version: 1, patch: { title: 'Late' } }]] as const) {
      expect((await send(method, params)).error, method).toMatchObject({ data: { code: 'task-project-files' } });
    }
    // Ни пути, ни текста в ошибке нет.
    expect(JSON.stringify((await send('tasks.list', { projectPath: project })).error)).not.toContain(root);
  });

  it('создание, правка, перенос, удаление и история; повтор ключа не создаёт второй карточки', async () => {
    const { call, send } = await window();
    const id = await stored();
    const create = { ...command(id), title: 'Card', priority: 'high' };
    const created = await call('tasks.create', create);
    expect(taskGetResult.parse(created).task).toMatchObject({ number: 'b-001', author: null, priority: 'high', column: 'backlog', submittedAt: null });
    expect(await call('tasks.create', create)).toEqual(created);
    // История решений нужна только принятым на этой неделе.
    expect(created.task).not.toHaveProperty('acceptance');
    // Журнал моложе недели: окон для графика ещё нет.
    expect(await call('tasks.overview', { projectId: id })).toEqual({ projectId: id, seq: created.seq, timeZone: expect.any(String), stallHours: 72, weeks: [], usage: [] });
    const { task } = await call('tasks.update', { ...command(id), taskId: created.task.id, version: 1, patch: { description: 'Text' } });
    expect(cardChanged.mock.calls).toEqual([[project, 'b-001']]);
    expect((await send('tasks.update', { ...command(id), taskId: task.id, version: 1, patch: { title: 'Stale' } })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict' } });
    expect(await call('tasks.get', { projectId: id, taskId: task.id })).toMatchObject({ task });

    const other = path.join(root, 'other');
    await mkdir(other);
    const { id: otherId } = await openTaskProject(workDb(), other);
    const transfer = { ...command(id), taskId: task.id, version: 2, toProjectId: otherId };
    expect((await send('tasks.transfer', transfer)).error).toMatchObject({ data: { code: 'task-project-files' } });
    expect((await call('tasks.get', { projectId: id, taskId: task.id })).task).toEqual(task);
    await stored(other);
    const moved = await call('tasks.transfer', transfer);
    expect(moved).toMatchObject({ projectId: otherId, task: { title: 'Card', description: 'Text' } });
    await call('tasks.remove', { ...command(otherId), taskId: moved.task.id, version: moved.task.version });
    expect((await send('tasks.get', { projectId: otherId, taskId: moved.task.id })).error).toMatchObject({ code: 'not_found', data: { code: 'task-not-found' } });
    const history = await call('tasks.history', { projectId: id, taskId: task.id });
    expect(taskHistoryResult.parse(history).events.map((row) => row.kind)).toEqual(['created', 'updated', 'removed']);
    expect((await call('tasks.history', { projectId: id, after: 1 })).events[0]).toMatchObject({ seq: 2 });
  });

  it('цель и цикл проходят через создание, правку и набор; завершённый цикл — конфликт', async () => {
    const { call, send } = await window();
    const id = await stored();
    workDb().prepare(`INSERT INTO goals (id, project_id, name, result, start_date, due_date, version, created_at, updated_at)
      VALUES ('g', ?, 'G', 'R', '2026-12-01', '2026-12-31', 1, '', '')`).run(id);
    for (const state of ['active', 'closed']) workDb().prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
      VALUES (?, ?, 'C', '', '2026-12-21', '2026-12-27', ?, 1, '', '')`).run(state, id, state);
    const { task } = await call('tasks.create', { ...command(id), title: 'Card', goalId: 'g', cycleId: 'active' });
    expect(task).toMatchObject({ goalId: 'g', cycleId: 'active' });
    const out = await call('tasks.update', { ...command(id), taskId: task.id, version: task.version, patch: { goalId: null, cycleId: null } });
    expect(out.task).toMatchObject({ goalId: null, cycleId: null, cycleEnteredAt: null });
    const tasks = [{ taskId: task.id, version: out.task.version }];
    expect((await send('tasks.bulk', { ...command(id), tasks, patch: { cycleId: 'closed' } })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict' } });
    await call('tasks.bulk', { ...command(id), tasks, patch: { cycleId: 'active' } });
    expect((await call('tasks.get', { projectId: id, taskId: task.id })).task.cycleId).toBe('active');
  });

  it('цикл: старт, предпросмотр, завершение и отчёт; одно событие, диспетчер не вызван', async () => {
    const { call, send, events } = await window();
    const id = await stored();
    workDb().prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
      VALUES ('one', ?, 'One', '', '2020-01-01', '2999-01-01', 'planned', 1, '', '')`).run(id);
    const { task } = await call('tasks.create', { ...command(id), title: 'Card', cycleId: 'one' });
    const started = taskCycleResult.parse(await call('tasks.cycle.start', { ...command(id), cycleId: 'one', version: 1 }));
    const preview = taskCyclePreviewResult.parse(await call('tasks.cycle.preview', { projectId: id, cycleId: 'one' }));
    expect(preview).toMatchObject({ cycle: started.cycle, planned: [], tasks: [{ taskId: task.id, version: 1, column: 'backlog', owner: null }] });
    const finish = { cycleId: 'one', version: 2, next: null, startNext: false };
    expect((await send('tasks.cycle.finish', { ...command(id), ...finish, tasks: [] })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict', number: 'b-001' } });
    await call('tasks.subscribe', { projectId: id });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    cardChanged.mockReset();
    const done = taskCycleFinishResult.parse(await call('tasks.cycle.finish', { ...command(id), ...finish, tasks: [{ taskId: task.id, version: 1, to: 'none' }] }));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    expect(events.slice(1)).toEqual([{ event: 'tasks.changed', data: { projectId: id, seq: done.seq } }]);
    expect(cardChanged).not.toHaveBeenCalled();
    expect(taskCycleReportResult.parse(await call('tasks.cycle.report', { projectId: id, cycleId: 'one' })))
      .toMatchObject({ cycle: { state: 'closed' }, report: { totals: { total: 1, noCycle: 1 }, tasks: [{ number: 'b-001', outcome: 'no-cycle' }] } });
  });

  it('перенос: карточка отдаёт, из чего считаются последствия; неподтверждённые и устаревшие отклонены, повтор ключа — прежний ответ', async () => {
    const { call, send } = await window();
    const id = await stored();
    const { work } = await createWork(project, { title: 'Work' });
    await updateMap(project, work.id, (map) => { addSession(map, { provider: 'claude', label: 'Agent', task: '' }); });
    const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
    expect(task.execution).toEqual({ owner: null, submitted: false, unaccepted: false, analysis: false });
    await takeTask(workDb(), { ...command(id), actor: 'human', generation: 1 }, task.id, { projectPath: project, workId: work.id, sessionId: 's-01' });
    const list = taskListResult.parse(await call('tasks.list', { projectPath: project }));
    const card = list.tasks[0]!;
    expect(card).toMatchObject({ column: 'in-progress', execution: { owner: { runId: expect.any(String), ref: `${work.id}/s-01`, exclusive: false }, submitted: false, unaccepted: true, analysis: false } });
    expect((await call('tasks.get', { projectId: id, taskId: task.id })).task).toEqual(card);
    const move = { projectId: id, taskId: task.id, version: card.version, toColumn: 'backlog', orderVersion: list.orderVersions.backlog, run: { id: card.execution.owner!.runId, owner: card.execution.owner!.ref } };
    const refused = { code: 'conflict', data: { code: 'task-conflict' } };
    // Снять исполнителя без подтверждения нельзя; лишнее подтверждение — тоже расхождение.
    const requires = ['confirm', 'withdraw'];
    for (const extra of [{}, { requires: ['confirm'] }, { requires: ['confirm', 'stop-run'] }, { requires, version: 1 }, { requires, run: null }, { requires, run: { ...move.run, owner: null } }, { requires, orderVersion: move.orderVersion + 1 }]) {
      expect((await send('tasks.move', { ...move, ...command(id), ...extra })).error, JSON.stringify(extra)).toMatchObject(refused);
    }
    expect((await call('tasks.get', { projectId: id, taskId: task.id })).task).toEqual(card);
    const confirmed = { ...move, ...command(id), requires };
    const moved = await call('tasks.move', confirmed);
    expect(taskGetResult.parse(moved).task).toMatchObject({ column: 'backlog', execution: { owner: null } });
    expect(await call('tasks.move', confirmed)).toEqual(moved);
    expect(readTaskByNumber(workDb(), id, 'b-001')!.version).toBe(moved.task.version);
  });

  it('файлы копируются до записи, агент проверяется раньше файлов; отказ не оставляет ни задачи, ни копий', async () => {
    const { call, send } = await window();
    const id = await stored();
    const file = path.join(root, 'note.txt');
    await writeFile(file, 'text');
    const chosen = async (at: string) => { const { size, mtimeMs } = await stat(at); return { path: at, size, mtimeMs }; };
    const picked = await chosen(file);
    const create = { ...command(id), title: 'Card', description: 'Look', attachments: [picked] };
    const created = await call('tasks.create', create);
    const [copy] = attachedFiles(created.task.description);
    expect(copy).toBe(path.join(root, 'home', 'task-files', created.task.id, 'note.txt'));
    await rm(file);
    const again = await chosen(copy!);
    expect(await call('tasks.create', create)).toEqual(created);

    const agent = { role: 'parley:reviewer', provider: 'claude', model: null, workId: 'w-9999', workProjectPath: project, worktree: false };
    expect((await send('tasks.create', { ...command(id), title: 'Late', attachments: [picked] })).error).toMatchObject({ code: 'bad_request', message: expect.stringContaining('note.txt'), data: { code: 'task-file-unreadable', file } });
    expect((await send('tasks.create', { ...command(id), title: 'Late', attachments: [{ ...picked, path: 'note.txt' }] })).error).toMatchObject({ data: { code: 'task-invalid' } });
    expect((await send('tasks.create', { ...command(id), title: 'Late', attachments: [again], agent })).error).toMatchObject({ code: 'not_found' });
    // Предел описания — вместе с дописанными путями; отказ диспетчера приходит уже после копирования.
    expect((await send('tasks.create', { ...command(id), title: 'Late', description: 'x'.repeat(65_536), attachments: [again] })).error).toMatchObject({ data: { code: 'task-invalid' } });
    const { work } = await createWork(project, { title: 'Work' });
    expect((await send('tasks.create', { ...command(id), title: 'Late', attachments: [again], agent: { ...agent, workId: work.id } })).error).toMatchObject({ code: 'internal' });
    const other = path.join(root, 'other');
    await mkdir(other);
    expect((await send('tasks.create', { ...command(id), title: 'Late', agent: { ...agent, workProjectPath: other } })).error).toMatchObject({ code: 'bad_request' });
    expect((await call('tasks.list', { projectPath: project })).tasks).toHaveLength(1);
    expect(await readdir(path.join(root, 'home', 'task-files'))).toEqual([created.task.id]);
  });

  it('отмена переноса по ключу его команды возвращает карточку целиком; повтор — прежний ответ, чужой ключ — конфликт', async () => {
    const { call, send } = await window();
    const id = await stored();
    const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
    const { orderVersions } = taskListResult.parse(await call('tasks.list', { projectPath: project }));
    await call('tasks.move', { projectId: id, commandId: 'move-1', taskId: task.id, version: 1, toColumn: 'done', orderVersion: orderVersions.done });
    const undo = { ...command(id), moveCommandId: 'move-1' };
    const undone = await call('tasks.undoMove', undo);
    expect(taskGetResult.parse(undone).task).toMatchObject({ column: 'backlog', closed: null, version: 3 });
    expect(await call('tasks.undoMove', undo)).toEqual(undone);
    for (const moveCommandId of ['move-1', 'missing']) {
      expect((await send('tasks.undoMove', { ...command(id), moveCommandId })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict' } });
    }
  });

  it('набор правится и переносится целиком, отказ называет карточку, отмена возвращает всех', async () => {
    const { call, send } = await window();
    const id = await stored();
    const made = [];
    for (const title of ['One', 'Two']) made.push((await call('tasks.create', { ...command(id), title })).task);
    const tasks = (version: number) => made.map((task) => ({ taskId: task.id, version }));
    const patched = await call('tasks.bulk', { ...command(id), tasks: tasks(1), patch: { priority: 'high' } });
    expect(taskBulkResult.parse(patched).tasks).toEqual(made.map((task) => ({ id: task.id, version: 2 })));
    expect(cardChanged.mock.calls).toEqual(made.map((task) => [project, task.number]));
    expect((await send('tasks.bulk', { ...command(id), tasks: [tasks(2)[0], tasks(1)[1]], patch: { priority: 'low' } })).error)
      .toMatchObject({ code: 'conflict', data: { code: 'task-conflict', number: made[1]!.number } });
    const { orderVersions } = await call('tasks.list', { projectPath: project });
    await call('tasks.bulk', { projectId: id, commandId: 'bulk-1', tasks: tasks(2), move: { toColumn: 'done', orderVersion: orderVersions.done } });
    const columns = async () => (await call('tasks.list', { projectPath: project })).tasks.map((task) => [task.title, task.column, task.priority]);
    expect(await columns()).toEqual([['Two', 'done', 'high'], ['One', 'done', 'high']]);
    await call('tasks.undoBulk', { ...command(id), moveCommandId: 'bulk-1' });
    expect(await columns()).toEqual([['Two', 'backlog', 'high'], ['One', 'backlog', 'high']]);

    // Возвращать нечего: отказ называет, что удалили.
    const label = async (name: string) => (await call('tasks.label.create', { ...command(id), name, color: 'teal' })).labels.find((one) => one.name === name)!;
    const old = await label('Old');
    const [{ id: taskId, version }] = (await call('tasks.list', { projectPath: project })).tasks as [{ id: string; version: number }];
    const labelled = (await call('tasks.bulk', { ...command(id), tasks: [{ taskId, version }], patch: { addLabelIds: [old.id] } })).tasks[0]!;
    await call('tasks.bulk', { projectId: id, commandId: 'bulk-2', tasks: [{ taskId, version: labelled.version }], patch: { removeLabelIds: [old.id] } });
    await call('tasks.label.remove', { ...command(id), labelId: old.id, version: old.version });
    expect((await send('tasks.undoBulk', { ...command(id), moveCommandId: 'bulk-2' })).error)
      .toMatchObject({ code: 'conflict', message: expect.stringContaining('label'), data: { code: 'task-conflict', gone: 'label' } });
  });

  it('вид и лимит одного окна видны другому вместе с событием; чужая правка вида — конфликт', async () => {
    const [one, two] = [await window(), await window()];
    const id = await stored();
    const settings = { layout: 'board', rows: 'none', sort: 'manual', fields: { priority: true }, filters: { priorities: ['high'], labelIds: [], who: null, query: '' } } as const;
    await two.call('tasks.subscribe', { projectId: id });
    const made = taskViewsResult.parse(await one.call('tasks.view.create', { ...command(id), name: 'Urgent', settings }));
    // Порог застоя виден другому окну тем же чтением, что и лимит.
    await one.call('tasks.settings', { ...command(id), stallHours: 48, previous: 72 });
    expect((await two.call('tasks.views', { projectId: id })).stallHours).toBe(48);
    const limited = await one.call('tasks.column.limit', { ...command(id), column: 'review', limit: 3, previous: null });
    await vi.waitFor(() => expect(two.events).toContainEqual({ event: 'tasks.changed', data: { projectId: id, seq: limited.seq } }));
    const seen = await two.call('tasks.views', { projectId: id });
    expect(taskViewsResult.parse(seen)).toEqual(limited);
    expect(seen).toMatchObject({ views: [{ name: 'Urgent', version: 1, settings }], limits: { backlog: null, 'in-progress': null, review: 3, done: null } });
    const change = { viewId: made.views[0]!.id, version: 1 };
    await two.call('tasks.view.update', { ...command(id), ...change, name: 'Mine' });
    expect((await one.send('tasks.view.remove', { ...command(id), ...change })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict' } });
    expect((await two.call('tasks.view.remove', { ...command(id), ...change, version: 2 })).views).toEqual([]);
  });

  it('цели: все окна получают событие, конфликт версии — отказ, задачи переживают удаление', async () => {
    const id = await stored();
    const one = await window();
    const two = await window();
    await two.call('tasks.subscribe', { projectId: id });
    const made = taskGoalsResult.parse(await one.call('tasks.goal.create', { ...command(id), name: 'Fast search', result: 'Under a second', dueDate: '2099-01-10' }));
    await vi.waitFor(() => expect(two.events).toContainEqual({ event: 'tasks.changed', data: { projectId: id, seq: made.seq } }));
    const goalId = made.goals[0]!.id;
    const task = await one.call('tasks.create', { ...command(id), title: 'Cache the index', goalId });
    expect((await two.send('tasks.goal.remove', { ...command(id), goalId, version: 9 })).error).toMatchObject({ code: 'conflict' });
    expect((await two.call('tasks.goal.update', { ...command(id), goalId, version: 1, assessment: 'reached' })).goals[0]).toMatchObject({ assessment: 'reached', version: 2 });
    expect((await two.call('tasks.goal.remove', { ...command(id), goalId, version: 2 })).goals).toEqual([]);
    expect((await one.call('tasks.get', { projectId: id, taskId: task.task.id })).task).toMatchObject({ goalId: null, number: task.task.number });
  });

  it('«Ждёт вас»: ответ проходит строгую схему, отсрочка видна второму окну', async () => {
    const id = await stored();
    const one = await window();
    const two = await window();
    await two.call('tasks.subscribe', { projectId: id });
    const { task } = await one.call('tasks.create', { ...command(id), title: 'Late', dueDate: '2000-01-01' });
    const before = taskNeedsResult.parse(await one.call('tasks.needs', { projectId: id }));
    expect(before.items).toMatchObject([{ kind: 'due', taskId: task.id, snoozedUntil: null }]);
    const after = taskNeedsResult.parse(await one.call('tasks.needs.snooze', { ...command(id), taskId: task.id, cause: before.items[0]!.cause, snooze: true }));
    expect(after.items[0]!.snoozedUntil).not.toBeNull();
    await vi.waitFor(() => expect(two.events).toContainEqual({ event: 'tasks.changed', data: { projectId: id, seq: after.seq } }));
  });

  it('остановка в «Ждёт вас» приходит словами, а не ключом каталога', async () => {
    const id = await stored();
    const { call } = await window();
    const { task } = await call('tasks.create', { ...command(id), title: 'Stopped' });
    const at = '2026-12-26T10:00:00.000Z';
    workDb().prepare("INSERT INTO task_runs (id, project_id, task_id, kind, initiator, round, generation, state, created_at) VALUES ('run-1', ?, ?, 'agent', 'human', 1, 1, 'open', ?)").run(id, task.id, at);
    workDb().prepare(`INSERT INTO board_dispatch (id, card_project_path, work_project_path, card_id, work_id, trigger, target_json, provider, worktree, state, reason, detail_text, start_at, created_at, updated_at, task_run_id, waiting_since)
      VALUES ('bd-1', ?, ?, ?, 'w-01', 'delegate', '{}', 'claude', 0, 'needs-you', 'silent', '{"key":"boardStartUnclear","values":{}}', ?, ?, ?, 'run-1', ?)`)
      .run(project, project, task.number, at, at, at, at);
    const { items } = taskNeedsResult.parse(await call('tasks.needs', { projectId: id }));
    expect(items).toMatchObject([{ kind: 'stop', cause: `stop:bd-1:${at}:silent` }]);
    expect(items[0]!.text).toMatch(/^[^{]+$/);
  });

  it('страницы списка читаются на одной позиции журнала; изменение между ними требует нового чтения', async () => {
    const { call, send } = await window();
    const id = await stored();
    // Страница ограничена и размером: 40 описаний по 64 КиБ не влезают в одну.
    for (let index = 0; index < 40; index++) await call('tasks.create', { ...command(id), title: `T${index}`, description: 'x'.repeat(65_536) });
    const read = async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const answer: TaskMethodResults['tasks.list'] = await call('tasks.list', { projectPath: project, ...(cursor === null ? {} : { cursor }) });
        taskListResult.parse(answer);
        seen.push(...answer.tasks.map((task) => task.number)); cursor = answer.nextCursor; pages += 1;
      } while (cursor !== null);
      return { seen, pages };
    };
    const full = await read();
    expect(new Set(full.seen).size).toBe(40);
    expect(full.pages).toBe(2);
    const { nextCursor: cursor } = await call('tasks.list', { projectPath: project });
    await call('tasks.create', { ...command(id), title: 'Between pages' });
    expect((await send('tasks.list', { projectPath: project, cursor })).error).toMatchObject({ code: 'conflict', data: { code: 'task-cursor-stale' } });
    expect((await send('tasks.list', { projectPath: project, cursor: 'garbage' })).error).toMatchObject({ code: 'bad_request', data: { code: 'task-invalid' } });
    const events = [];
    let after: number | null = 0;
    do { const answer: TaskMethodResults['tasks.history'] = await call('tasks.history', { projectId: id, after }); events.push(...answer.events); after = answer.nextAfter; } while (after !== null);
    expect(events.map((row) => row.seq)).toEqual(Array.from({ length: 41 }, (_, index) => index + 1));
  }, 20_000);
});

it('ни один записывающий метод задач не проходит без признака или без запроса; новый метод закрыт сразу', async () => {
  const id = await stored();
  const { call } = await window();
  const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
  const other = path.join(root, 'other');
  await mkdir(other);
  const otherId = await stored(other);
  const before = await call('tasks.list', { projectPath: project });
  const change = { projectId: id, taskId: task.id, version: 1 };
  const params: Record<string, object> = {
    'tasks.create': { projectId: id, title: 'Late' }, 'tasks.update': { ...change, patch: { title: 'Late' } }, 'tasks.remove': change,
    'tasks.transfer': { ...change, toProjectId: otherId }, 'tasks.move': { ...change, toColumn: 'done', orderVersion: 0 },
    'tasks.undoMove': { projectId: id, moveCommandId: 'move-1' }, 'tasks.undoBulk': { projectId: id, moveCommandId: 'move-1' },
    'tasks.bulk': { projectId: id, tasks: [{ taskId: task.id, version: 1 }], patch: { priority: 'high' } },
    'tasks.view.create': { projectId: id, name: 'Late', settings: { layout: 'board', rows: 'none', sort: 'manual', fields: { priority: true }, filters: { priorities: ['high'], labelIds: [], who: null, query: '' } } },
    'tasks.view.update': { projectId: id, viewId: 'x', version: 1, name: 'Late' }, 'tasks.view.remove': { projectId: id, viewId: 'x', version: 1 },
    'tasks.column.limit': { projectId: id, column: 'done', limit: 1, previous: null },
    'tasks.settings': { projectId: id, stallHours: 24, previous: 72 },
    'tasks.needs.snooze': { projectId: id, taskId: 'x', cause: 'due:2099-01-01', snooze: true },
    'tasks.updates.read': { projectId: id, taskId: 'x', seq: 1 },
    'tasks.goal.create': { projectId: id, name: 'Late', result: 'Late', dueDate: '2099-01-01' },
    'tasks.goal.update': { projectId: id, goalId: 'x', version: 1, assessment: null }, 'tasks.goal.remove': { projectId: id, goalId: 'x', version: 1 },
    'tasks.goal.document.add': { projectId: id, goalId: 'x', version: 1, path: '/x.md' },
    'tasks.goal.document.relink': { projectId: id, goalId: 'x', version: 1, documentId: 'x', path: '/x.md' },
    'tasks.goal.document.move': { projectId: id, goalId: 'x', version: 1, documentId: 'x', afterDocumentId: null },
    'tasks.goal.document.remove': { projectId: id, goalId: 'x', version: 1, documentId: 'x' },
    'tasks.cycle.create': { projectId: id, name: 'Late', purpose: '', goalId: null, startDate: '2099-01-01', endDate: '2099-01-07' },
    'tasks.cycle.update': { projectId: id, cycleId: 'x', version: 1, name: 'Late' }, 'tasks.cycle.remove': { projectId: id, cycleId: 'x', version: 1 },
    'tasks.cycle.start': { projectId: id, cycleId: 'x', version: 1 },
    'tasks.cycle.finish': { projectId: id, cycleId: 'x', version: 1, tasks: [], next: null, startNext: false },
    'tasks.item.add': { ...change, text: 'Late' }, 'tasks.item.update': { ...change, itemId: 'x', done: true },
    'tasks.item.move': { ...change, itemId: 'x', afterItemId: null }, 'tasks.item.remove': { ...change, itemId: 'x' },
    'tasks.link.add': { ...change, otherTaskId: 'x', kind: 'blocks' }, 'tasks.link.remove': { ...change, otherTaskId: 'x', kind: 'blocks' },
    'tasks.document.add': { ...change, kind: 'project', path: '/x' }, 'tasks.document.move': { ...change, documentId: 'x', afterDocumentId: null },
    'tasks.document.remove': { ...change, documentId: 'x' },
    'tasks.label.create': { projectId: id, name: 'Late', color: 'teal' }, 'tasks.label.update': { projectId: id, labelId: 'x', version: 1, name: 'Late' },
    'tasks.label.remove': { projectId: id, labelId: 'x', version: 1 }, 'tasks.labels.set': { ...change, labelIds: [] },
    'tasks.transition.check': { projectPath: project, to: 'files' }, 'tasks.transition.run': { projectId: id, checkId: 'x' },
  };
  const reads = ['tasks.list', 'tasks.get', 'tasks.history', 'tasks.subscribe', 'tasks.unsubscribe', 'tasks.transition.get', 'tasks.views', 'tasks.labels', 'tasks.details', 'tasks.goals', 'tasks.cycles', 'tasks.needs', 'tasks.updates', 'tasks.cycle.preview', 'tasks.cycle.report', 'tasks.overview'];
  const writers = Object.keys(METHODS).filter((name) => name.startsWith('tasks.') && !name.startsWith('tasks.flow.') && !reads.includes(name));
  // Появился новый пишущий метод — здесь нужен его ввод.
  expect(writers.sort()).toEqual(Object.keys(params).sort());
  const old = await window([]);
  const handlers = { ...createTaskHandlers(services.tasks, dispatcher), ...createTaskTransitionHandlers(transitions) } as unknown as Record<string, (params: object, request?: unknown) => Promise<unknown>>;
  const denied = { code: 'bad_request', data: { code: 'task-forbidden' } };
  for (const name of writers) {
    const input = { ...params[name], ...(name.startsWith('tasks.transition.') ? {} : { commandId: `denied-${name}` }) };
    expect((await old.send(name, input)).error, name).toMatchObject(denied);
    await expect(handlers[name]!(input), name).rejects.toMatchObject(denied);
    await expect(handlers[name]!(input, { client: { features: new Set() } }), name).rejects.toMatchObject(denied);
  }
  expect(await call('tasks.list', { projectPath: project })).toEqual(before);
  expect((await call('tasks.list', { projectPath: other })).tasks).toEqual([]);
  expect((await old.call('tasks.list', { projectPath: project })).tasks).toHaveLength(1);
  expect([transitions.check, transitions.run].flatMap((method) => vi.mocked(method).mock.calls)).toEqual([]);
});

describe('подписки', () => {
  it('два окна видят одно изменение, запись другого соединения тоже; отписка и уход окна снимают подписку', async () => {
    const [one, two] = [await window(), await window()];
    const id = await stored();
    for (const client of [one, two]) await client.call('tasks.subscribe', { projectId: id });
    // Позиция на момент подписки: изменение между чтением списка и подпиской не потеряется.
    expect(one.events).toEqual([{ event: 'tasks.changed', data: { projectId: id, seq: 0 } }]);
    const { seq } = await one.call('tasks.create', { ...command(id), title: 'Card' });
    for (const client of [one, two]) await vi.waitFor(() => expect(client.events.at(-1)).toEqual({ event: 'tasks.changed', data: { projectId: id, seq } }));

    await two.call('tasks.unsubscribe', { projectId: id });
    const count = two.events.length;
    // Мимо методов: так пишут диспетчер и другие процессы. Возврат в файлы события журнала не даёт, но поколение растёт.
    workDb().prepare("UPDATE task_projects SET mode = 'files', generation = generation + 1 WHERE id = ?").run(id);
    await vi.waitFor(() => expect(one.events).toHaveLength(3));
    expect(two.events).toHaveLength(count);
    expect((await one.send('tasks.subscribe', { projectId: 'unknown' })).error).toMatchObject({ data: { code: 'task-not-found' } });
  });

  it('правка файла переведённого проекта мимо Parley приходит тем же событием', async () => {
    const { call, events } = await window();
    await addBacklogItem(project, { title: 'Card' });
    const plan = await prepareTaskImport(project);
    if (plan.state !== 'staged') throw new Error(JSON.stringify(plan));
    const { id } = await openTaskProject(workDb(), project);
    const paths = await sharedProjectPaths(project);
    expect(await withSharedProjectLock(paths, () => switchTasksToDb(paths, plan.importId))).toEqual({ state: 'done' });
    await call('tasks.subscribe', { projectId: id });
    const count = events.length;
    await writeFile(path.join(project, '.parley', 'board.json'), '{"version":1,"items":{}}');
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(count));
    expect(events.at(-1)).toMatchObject({ event: 'tasks.changed', data: { projectId: id } });
  });

  it('прежняя подписка backlog.changed узнаёт об изменениях базы, в том числе о предложениях', async () => {
    const old = await window([]);
    const id = await stored();
    expect((await old.send('backlog.subscribe', { projectPath: project })).error).toBeUndefined();
    const { call } = await window();
    await call('tasks.create', { ...command(id), title: 'Card' });
    await vi.waitFor(() => expect(old.events).toHaveLength(1));
    workDb().prepare(`INSERT INTO task_suggestions (project_id, id, kind, title, details, why, work_id, session_id, created_at, status)
      VALUES (?, 'sg-01', 'idea', 'Idea', '', 'Why', 'w-1', 's-1', '2026-12-25T10:00:00.000Z', 'pending')`).run(id);
    await vi.waitFor(() => expect(old.events).toHaveLength(2));
    expect(old.events[1]).toEqual({ event: 'backlog.changed', data: { projectPath: project } });
  });
});

describe('прежние методы для проекта в базе', () => {
  async function converted() {
    const { work } = await createWork(project, { title: 'Work' });
    await updateMap(project, work.id, (map) => { addSession(map, { provider: 'claude', label: 'Agent', task: '' }); });
    await addBacklogItem(project, { title: 'In the file' });
    await suggestBacklog(project, { kind: 'idea', title: 'Waiting', why: 'Why', workId: work.id, sessionId: 's-01' });
    const id = await stored();
    workDb().prepare('UPDATE task_projects SET task_seq = 1, suggestion_seq = 2 WHERE id = ?').run(id);
    for (const suggestion of ['sg-01', 'sg-02']) workDb().prepare(`INSERT INTO task_suggestions (project_id, id, kind, title, details, why, work_id, session_id, created_at, status)
      VALUES (?, ?, 'idea', ?, '', 'Why', ?, 's-01', '2026-12-25T10:00:00.000Z', 'pending')`).run(id, suggestion, `Idea ${suggestion}`, work.id);
    const files = () => Promise.all(['backlog.md', 'board.json', 'backlog-suggestions.json', 'preferences.json'].map((name) => readFile(path.join(project, '.parley', name), 'utf8').catch(() => null)));
    return { id, files, target: { projectPath: project, workId: work.id, sessionId: 's-01' } };
  }

  it('прежнее окно читает, но ни одно его изменение не доходит ни до файлов, ни до базы', async () => {
    const { id, files, target } = await converted();
    const { call } = await window();
    const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
    const { send } = await window([]);
    const snapshot = (await send('backlog.get', { projectPath: project })).result as { version: string; items: { id: string }[] };
    expect(snapshot.items.map((item) => item.id)).toEqual([task.number]);
    const before = [await files(), await call('tasks.list', { projectPath: project })];
    const at = { projectPath: project, id: task.number, version: snapshot.version };
    const other = path.join(root, 'other');
    await mkdir(other);
    for (const [method, params] of [
      ['backlog.add', { projectPath: project, title: 'Late' }], ['backlog.update', { ...at, patch: { checked: true } }], ['backlog.remove', at],
      ['backlog.move', { ...at, to: 'review' }], ['backlog.prepareTake', at], ['backlog.take', { ...at, target, commandId: 'c-take' }],
      ['backlog.transfer', { ...at, toProjectPath: other }], ['backlog.suggestions.accept', { projectPath: project, id: 'sg-01' }],
      ['backlog.suggestions.dismiss', { projectPath: project, id: 'sg-01' }], ['backlog.preferences.set', { projectPath: project, rule: 'everything' }],
      ['backlog.file.set', { projectPath: project, file: 'todos' }],
    ] as const) {
      expect((await send(method, params)).error, method).toMatchObject({ code: 'conflict', data: { code: 'backlog-moved' } });
    }
    expect([await files(), await call('tasks.list', { projectPath: project })]).toEqual(before);
    // И в обратную сторону: карточка проекта в файлах не уходит в файлы переведённого.
    await addBacklogItem(other, { title: 'Stays' });
    const from = (await send('backlog.get', { projectPath: other })).result as { version: string };
    expect((await send('backlog.transfer', { projectPath: other, id: 'b-001', version: from.version, toProjectPath: project })).error).toMatchObject({ data: { code: 'backlog-moved' } });
    expect(await files()).toEqual(before[0]);
    expect(((await send('backlog.get', { projectPath: other })).result as { items: unknown[] }).items).toHaveLength(1);
  });

  it('новое окно берёт карточку и решает предложения через базу, повтор с тем же ключом тих', async () => {
    const { id, files, target } = await converted();
    const { call, send } = await window();
    const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
    const before = await files();
    const { result } = await send('backlog.prepareTake', { projectPath: project, id: task.number, version: 'any' });
    expect(result).toMatchObject({ id: task.number });
    const take = { projectPath: project, id: task.number, version: (result as { snapshot: { version: string } }).snapshot.version, target, commandId: 'c-take' };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await send('backlog.take', take)).result).toMatchObject({ items: [{ id: task.number, state: 'in-progress', taken: `${target.workId}/s-01` }] });
    }
    await updateMap(project, target.workId, (map) => { addSession(map, { provider: 'claude', label: 'Second', task: '' }); });
    expect((await send('backlog.take', { ...take, target: { ...target, sessionId: 's-02' }, commandId: 'c-other' })).error)
      .toMatchObject({ code: 'conflict', data: { code: 'backlog-conflict', owner: `${target.workId}/s-01` } });

    expect((await send('backlog.suggestions.accept', { projectPath: project, id: 'sg-01', title: 'Accepted' })).result).toMatchObject({ suggestions: [{ id: 'sg-02' }] });
    for (let attempt = 0; attempt < 2; attempt++) expect((await send('backlog.suggestions.dismiss', { projectPath: project, id: 'sg-02' })).result).toMatchObject({ suggestions: [] });
    expect((await send('backlog.suggestions.dismiss', { projectPath: project, id: 'sg-01' })).error).toMatchObject({ code: 'conflict', data: { code: 'task-conflict' } });
    expect((await call('tasks.list', { projectPath: project })).tasks.map((row) => row.title).sort()).toEqual(['Accepted', 'Card']);
    expect(await files()).toEqual(before);
  });

  it('правило предложений меняется и у проекта в базе: прочие настройки и файлы карточек прежние, подписка узнаёт', async () => {
    const { files } = await converted();
    await writeFile(path.join(project, '.parley', 'preferences.json'), '{"version":1,"backlogFile":"state","note":"kept"}');
    const [backlog, board, suggestions] = await files();
    const { send, events } = await window();
    await send('backlog.subscribe', { projectPath: project });
    expect((await send('backlog.preferences.set', { projectPath: project, rule: 'everything' })).result).toMatchObject({ rule: 'everything' });
    expect(JSON.parse((await files())[3]!)).toEqual({ version: 1, backlogFile: 'state', note: 'kept', backlogRule: 'everything' });
    expect((await files()).slice(0, 3)).toEqual([backlog, board, suggestions]);
    await vi.waitFor(() => expect(events.map((row) => row.event)).toContain('backlog.changed'));
    // Выбор файла остаётся закрыт.
    expect((await send('backlog.file.set', { projectPath: project, file: 'todos' })).error).toMatchObject({ data: { code: 'backlog-moved' } });
  });
});

it('документ: вложение копируется один раз на ключ, пропавший файл остаётся в списке с пометкой', async () => {
  const id = await stored();
  const { call } = await window();
  let { task } = await call('tasks.create', { ...command(id), title: 'Card' });
  const source = path.join(root, 'report.txt');
  await writeFile(source, 'r');
  await writeFile(path.join(project, 'spec.md'), 's');
  const add = { projectId: id, commandId: 'doc-1', taskId: task.id, version: task.version, kind: 'attachment' as const, path: source };
  task = (await call('tasks.document.add', add)).task;
  expect((await call('tasks.document.add', add)).task.version).toBe(task.version);
  task = (await call('tasks.document.add', { ...command(id), taskId: task.id, version: task.version, kind: 'project', path: path.join(project, 'spec.md') })).task;
  const list = async () => (await call('tasks.details', { projectId: id, taskId: task.id })).documents;
  expect((await list()).map((item) => [item.kind, item.missing])).toEqual([['attachment', false], ['project', false]]);
  await rm(path.join(project, 'spec.md'));
  expect((await list()).map((item) => item.missing)).toEqual([false, true]);
  expect(await readdir(path.dirname((await list())[0]!.path))).toHaveLength(1);
});

it('документ: команда другого проекта с тем же ключом и ID задачи не трогает копию настоящей задачи', async () => {
  const id = await stored();
  const other = path.join(root, 'other');
  await mkdir(other);
  const otherId = await stored(other);
  const { call, send } = await window();
  const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
  const source = path.join(root, 'report.txt');
  await writeFile(source, 'first');
  const add = { projectId: id, commandId: 'doc-1', taskId: task.id, version: task.version, kind: 'attachment', path: source };
  await call('tasks.document.add', add);
  const [copy] = (await call('tasks.details', { projectId: id, taskId: task.id })).documents;
  const folder = path.dirname(copy!.path);
  const files = await readdir(folder);
  await writeFile(source, 'second');
  // Повтор выполненной команды копию не переписывает.
  await call('tasks.document.add', add);
  expect((await send('tasks.document.add', { ...add, projectId: otherId })).error).toMatchObject({ data: { code: 'task-not-found' } });
  // Чужая задача без папки: отказ её не заводит.
  const bare = (await call('tasks.create', { ...command(id), title: 'Bare' })).task;
  expect((await send('tasks.document.add', { ...add, projectId: otherId, taskId: bare.id })).error).toMatchObject({ data: { code: 'task-not-found' } });
  // Устаревшая версия под новым ключом убирает только свою копию.
  expect((await send('tasks.document.add', { ...add, commandId: 'doc-2' })).error).toMatchObject({ data: { code: 'task-conflict' } });
  await rm(source);
  expect((await send('tasks.document.add', { ...add, commandId: 'doc-3' })).error).toMatchObject({ data: { code: 'task-file-unreadable' } });
  expect([await readdir(folder), await readFile(copy!.path, 'utf8'), await readdir(path.dirname(folder))]).toEqual([files, 'first', [task.id]]);
  expect((await call('tasks.details', { projectId: id, taskId: task.id })).documents).toEqual([copy]);
});

it('документ: копия вложения, ставшая ссылкой, помечена; имя «..draft.md» обычное, перенос копию не теряет', async () => {
  const id = await stored();
  const other = path.join(root, 'other');
  await mkdir(other);
  const otherId = await stored(other);
  const { call } = await window();
  let { task } = await call('tasks.create', { ...command(id), title: 'Card' });
  const secret = path.join(other, 'secret.txt');
  for (const file of [secret, path.join(root, 'a.txt'), path.join(root, 'b.txt'), path.join(project, '..draft.md')]) await writeFile(file, 'x');
  for (const [kind, file] of [['attachment', path.join(root, 'a.txt')], ['attachment', path.join(root, 'b.txt')], ['project', path.join(project, '..draft.md')]]) {
    task = (await call('tasks.document.add', { ...command(id), taskId: task.id, version: task.version, kind, path: file })).task;
  }
  const missing = async (projectId: string) => (await call('tasks.details', { projectId, taskId: task.id })).documents.map((item) => item.missing);
  expect(await missing(id)).toEqual([false, false, false]);
  const draft = path.join(project, '..draft.md');
  await rm(draft);
  await symlink(secret, draft);
  expect(await missing(id)).toEqual([false, false, true]);
  await rm(draft);
  await mkdir(draft);
  expect(await missing(id)).toEqual([false, false, true]);
  await rm(draft, { recursive: true });
  await writeFile(draft, 'x');
  const [first, second] = (await call('tasks.details', { projectId: id, taskId: task.id })).documents;
  for (const target of [secret, second!.path]) {
    await rm(first!.path);
    await symlink(target, first!.path);
    expect(await missing(id), target).toEqual([true, false, false]);
  }
  task = (await call('tasks.transfer', { ...command(id), taskId: task.id, version: task.version, toProjectId: otherId })).task;
  expect(await missing(otherId)).toEqual([true, false]);
  // Подменили всю папку копий.
  const folder = path.dirname(second!.path);
  await rename(folder, path.join(other, 'moved'));
  await symlink(path.join(other, 'moved'), folder);
  expect(await missing(otherId)).toEqual([true, true]);
});

it('документ: два одновременных вызова с одним ключом дают одну копию с содержимым первого', async () => {
  const id = await stored();
  const { call } = await window();
  const { task } = await call('tasks.create', { ...command(id), title: 'Card' });
  const source = path.join(root, 'report.txt');
  await writeFile(source, 'r');
  const add = { projectId: id, commandId: 'doc-1', taskId: task.id, version: task.version, kind: 'attachment', path: source };
  const [one, two] = await Promise.all([call('tasks.document.add', add), call('tasks.document.add', add)]);
  expect(two.task.version).toBe(one.task.version);
  const { documents } = await call('tasks.details', { projectId: id, taskId: task.id });
  expect([documents.length, documents[0]!.missing, (await readdir(path.dirname(documents[0]!.path))).length]).toEqual([1, false, 1]);
});
