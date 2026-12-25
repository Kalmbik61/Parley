/** Старт, завершение и отчёт цикла (этап 8, 8.3в): два соединения с одной временной базой. */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { addSession, transitionSession } from './map.js';
import { resetProjectContextCache } from './project-context.js';
import { createWork, updateMap } from './store.js';
import { createTask, moveTask, removeTask, submitTask, takeTask, transferTask, updateTask, type TaskCommand, type TaskFields } from './task-commands.js';
import { finishCycle, previewCycleFinish, readCycle, readCycleReport, startCycle, type CycleFinish } from './task-cycle-commands.js';
import { dayInZone } from './task-metrics.js';
import type { Task, TaskColumn } from './task-model.js';
import { columnOrderVersion, columnSlots, openTaskProject, readOpenRun, readTask } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
let a: DatabaseSync;
let b: DatabaseSync;
let projectId = '';
let otherId = '';
let folder = '';
let key = 0;

const command = (extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1, ...extra });
const create = async (title: string, fields: Partial<TaskFields> = {}): Promise<Task> => (await createTask(a, command(), { title, ...fields })).task;
const now = (id: string): Task => readTask(a, projectId, id)!;
const see = (id: string) => ({ taskId: id, version: now(id).version });
const top = (toColumn: TaskColumn) => ({ toColumn, orderVersion: columnOrderVersion(a, projectId, toColumn), nextTaskId: columnSlots(a, projectId, toColumn)[0]?.id });
const move = (id: string, column: TaskColumn) => moveTask(a, command(), see(id), top(column), { rule: false });
const day = (offset: number): string => new Date(Date.parse(dayInZone(Date.now(), 'UTC')) + offset * 86_400_000).toISOString().slice(0, 10);
const cycle = (id: string, start = day(-2), end = day(5)): void => {
  a.prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
    VALUES (?, ?, ?, '', ?, ?, 'planned', 1, '', '')`).run(id, projectId, id, start, end);
};
const launch = (id: string) => startCycle(a, command(), { cycleId: id, version: readCycle(a, projectId, id).version });
const TABLES = ['tasks', 'cycles', 'cycle_snapshots', 'cycle_snapshot_tasks', 'task_events', 'task_commands', 'task_runs', 'task_outbox', 'task_projects', 'task_columns'];
const dump = (tables = TABLES): unknown => tables.map((table) => a.prepare(`SELECT * FROM ${table}`).all());
/** Команда из предпросмотра: открытые — `to`. */
const decided = (cycleId: string, to: 'next' | 'none' = 'none'): CycleFinish => {
  const preview = previewCycleFinish(a, projectId, cycleId);
  return { cycleId, version: preview.cycle.version, next: null, startNext: false,
    tasks: preview.tasks.map(({ taskId, version, column }) => ({ taskId, version, ...(column === 'done' ? {} : { to }) })) };
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-cycle-commands-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  a = workDb();
  b = new Database(path.join(root, 'home', WORK_DB_FILE));
  b.exec('PRAGMA foreign_keys = ON');
  const open = async (name: string): Promise<string> => {
    mkdirSync(path.join(root, name));
    const project = await openTaskProject(a, path.join(root, name));
    expect(project.path).toBe(path.join(root, name));
    a.prepare("UPDATE task_projects SET mode = 'db', generation = 1, time_zone = 'UTC' WHERE id = ?").run(project.id);
    return project.id;
  };
  projectId = await open('one');
  otherId = await open('two');
  folder = path.join(root, 'one');
});
afterEach(async () => {
  b.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('старт', () => {
  it('вовремя и с опозданием даты прежние, раньше срока начало — сегодня; снимок хранит состав', async () => {
    cycle('late');
    const task = await create('A', { cycleId: 'late' });
    const { cycle: late, seq } = await launch('late');
    expect(late).toMatchObject({ state: 'active', startDate: day(-2), endDate: day(5), version: 2, startedSeq: seq, finishedSeq: null });
    expect(a.prepare('SELECT kind, seq FROM cycle_snapshots').all()).toEqual([{ kind: 'start', seq }]);
    expect(a.prepare('SELECT task_id, board_column, outcome, added FROM cycle_snapshot_tasks').all())
      .toEqual([{ task_id: task.id, board_column: 'backlog', outcome: 'member', added: 0 }]);
    await finishCycle(a, command(), decided('late'));
    cycle('early', day(3), day(9));
    expect((await launch('early')).cycle).toMatchObject({ startDate: day(0), endDate: day(9) });
  });

  it('срок прошёл, чужая версия, агент, другой идущий и уже завершённый цикл — отказ без записи', async () => {
    cycle('past', day(-9), day(-1));
    cycle('ok');
    const before = dump();
    await expect(launch('past')).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(startCycle(a, command(), { cycleId: 'ok', version: 2 })).rejects.toMatchObject({ code: 'task-conflict' });
    await expect(startCycle(a, command(), { cycleId: 'none', version: 1 })).rejects.toMatchObject({ code: 'task-not-found' });
    await expect(startCycle(a, command({ actor: 'w-1/s-1' }), { cycleId: 'ok', version: 1 })).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);
    await launch('ok');
    cycle('second');
    await expect(launch('second')).rejects.toMatchObject({ code: 'task-conflict' });
    await finishCycle(a, command(), decided('ok'));
    await expect(launch('ok')).rejects.toMatchObject({ code: 'task-conflict' });
  });

  it('два одновременных старта — один идущий цикл', async () => {
    cycle('one');
    cycle('two');
    const results = await Promise.allSettled([startCycle(a, command(), { cycleId: 'one', version: 1 }), startCycle(b, command(), { cycleId: 'two', version: 1 })]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(a.prepare("SELECT COUNT(*) AS n FROM cycles WHERE state = 'active'").get()).toEqual({ n: 1 });
    expect(a.prepare('SELECT COUNT(*) AS n FROM cycle_snapshots').get()).toEqual({ n: 1 });
  });
});

describe('завершение', () => {
  let done: Task;
  let open: Task;
  let loose: Task;
  beforeEach(async () => {
    cycle('cy');
    [done, open, loose] = [await create('Done', { cycleId: 'cy' }), await create('Open', { cycleId: 'cy' }), await create('Loose', { cycleId: 'cy' })];
    await launch('cy');
    await move(done.id, 'done');
    await move(open.id, 'in-progress');
  });

  it('отчёт до переноса, решения по каждой задаче, новый цикл запущен с полным составом; колонки прежние', async () => {
    const late = await create('Late', { cycleId: 'cy' });
    const gone = await create('Gone', { cycleId: 'cy' });
    await removeTask(a, command(), see(gone.id));
    const before = new Map([done, open, loose, late].map(({ id }) => [id, now(id)]));
    const finish = decided('cy', 'next');
    const input: CycleFinish = { ...finish, tasks: finish.tasks.map((row) => (row.taskId === loose.id ? { ...row, to: 'none' } : row)),
      next: { create: { name: ' Next ', startDate: day(6), endDate: day(12) } }, startNext: true };
    const ask = command();
    const result = await finishCycle(a, ask, input);
    expect(result.cycle).toMatchObject({ state: 'closed', version: 3 });
    expect(result.next).toMatchObject({ name: 'Next', state: 'active', startDate: day(0), endDate: day(12) });
    const next = result.next!.id;
    for (const [task, cycleId] of [[done, 'cy'], [open, next], [loose, null], [late, next]] as const) {
      const was = before.get(task.id)!;
      const moved = cycleId !== 'cy';
      expect(now(task.id)).toEqual({ ...was, cycleId, ...(moved ? { version: was.version + 1, updatedAt: result.cycle.finishedAt, cycleEnteredAt: cycleId && result.cycle.finishedAt } : {}) });
    }
    expect(a.prepare('SELECT s.cycle_id, s.kind, COUNT(t.task_id) AS n FROM cycle_snapshots s LEFT JOIN cycle_snapshot_tasks t ON t.snapshot_id = s.id GROUP BY s.id ORDER BY s.rowid').all())
      .toEqual([{ cycle_id: 'cy', kind: 'start', n: 3 }, { cycle_id: 'cy', kind: 'finish', n: 5 }, { cycle_id: next, kind: 'start', n: 2 }]);

    const { report } = readCycleReport(a, projectId, 'cy');
    expect(report).toMatchObject({ complete: true, end: { scope: 4, done: 1 }, timeZone: 'UTC', startDate: day(-2),
      totals: { total: 4, done: 1, closed: { accepted: 0, unaccepted: 0, manual: 1, analysis: 0 }, moved: 2, noCycle: 1, added: 2, left: 1 } });
    expect(new Map(report.tasks.map((task) => [task.title, [task.outcome, task.targetCycleId, task.added]]))).toEqual(new Map<string, unknown>([
      ['Done', ['done', null, false]], ['Open', ['moved', next, false]], ['Loose', ['no-cycle', null, false]], ['Late', ['moved', next, true]], ['Gone', ['left', null, true]],
    ]));
    expect(report.days.map((point) => point.day)).toEqual([day(-2), day(-1), day(0)]);
    // Повтор ключа — прежний ответ, второго цикла и снимка нет.
    const after = dump();
    expect(await finishCycle(a, ask, input)).toEqual(result);
    expect(dump()).toEqual(after);
  });

  it('готовый следующий цикл: чужая версия — конфликт, без startNext остаётся запланированным', async () => {
    cycle('nx', day(6), day(12));
    const input = { ...decided('cy', 'next'), next: { cycleId: 'nx', version: 2 } };
    const before = dump();
    await expect(finishCycle(a, command(), input)).rejects.toMatchObject({ code: 'task-conflict' });
    await expect(finishCycle(a, command(), { ...input, next: { cycleId: 'cy', version: 2 } })).rejects.toMatchObject({ code: 'task-conflict' });
    expect(dump()).toEqual(before);
    const { next } = await finishCycle(a, command(), { ...input, next: { cycleId: 'nx', version: 1 } });
    expect(next).toMatchObject({ id: 'nx', state: 'planned', startDate: day(6) });
    expect(now(open.id).cycleId).toBe('nx');
  });

  it.each([
    ['закрыта', async () => { await move(open.id, 'done'); }],
    ['добавлена', async () => { await create('New', { cycleId: 'cy' }); }],
    ['удалена', async () => { await removeTask(a, command(), see(loose.id)); }],
    ['перенесена в другой проект', async () => { await transferTask(a, command(), see(loose.id), { projectId: otherId, generation: 1 }); }],
    ['изменена', async () => { await updateTask(a, command(), see(open.id), { title: 'Renamed' }); }],
  ])('задача %s после предпросмотра — конфликт без единой записи', async (_name, change) => {
    const input = decided('cy');
    await change();
    const before = dump();
    await expect(finishCycle(a, command(), input)).rejects.toMatchObject({ code: 'task-conflict' });
    expect(dump()).toEqual(before);
  });

  it('неполные решения, «next» без цикла, повтор задачи и чужой автор отклонены без записи', async () => {
    const input = decided('cy');
    const before = dump();
    const all = (to: 'next' | 'none' | undefined) => input.tasks.map((row) => ({ ...row, to }));
    for (const bad of [{ tasks: all(undefined) }, { tasks: all('none') }, { tasks: decided('cy', 'next').tasks }, { startNext: true }, { tasks: [...input.tasks, input.tasks[0]!] },
      { next: { create: { name: ' ', startDate: day(6), endDate: day(12) } } }, { next: { create: { name: 'N', startDate: day(6), endDate: day(5) } } },
      { next: { create: { name: 'N', startDate: day(6), endDate: day(500) } } }]) {
      await expect(finishCycle(a, command(), { ...input, ...bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: 'task-invalid' });
    }
    await expect(finishCycle(a, command({ actor: 'system' }), input)).rejects.toMatchObject({ code: 'task-forbidden' });
    await expect(finishCycle(a, command(), { ...input, version: 1 })).rejects.toMatchObject({ code: 'task-conflict' });
    expect(dump()).toEqual(before);
  });

  it.each([
    ['создание следующего', 'BEFORE INSERT ON cycles'],
    ['событие завершения', "BEFORE INSERT ON task_events WHEN json_extract(NEW.data_json, '$.cycle') = 'finished'"],
    ['снимок', "BEFORE INSERT ON cycle_snapshots WHEN NEW.kind = 'finish'"],
    ['строка снимка', "BEFORE INSERT ON cycle_snapshot_tasks WHEN NEW.outcome = 'done'"],
    ['закрытие цикла', "BEFORE UPDATE ON cycles WHEN NEW.state = 'closed'"],
    ['выход второй задачи', "BEFORE INSERT ON task_events WHEN NEW.kind = 'cycle-left' AND (SELECT COUNT(*) FROM task_events WHERE kind = 'cycle-left') = 1"],
    ['запись задачи', 'BEFORE UPDATE ON tasks'],
    ['старт следующего', "BEFORE UPDATE ON cycles WHEN NEW.state = 'active'"],
    ['снимок следующего', "BEFORE INSERT ON cycle_snapshots WHEN NEW.kind = 'start'"],
    ['квитанция', 'BEFORE INSERT ON task_commands'],
  ])('сбой на шаге «%s» оставляет прежнее состояние, повтор проходит', async (_name, when) => {
    const input: CycleFinish = { ...decided('cy', 'next'), next: { create: { name: 'Next', startDate: day(6), endDate: day(12) } }, startNext: true };
    const ask = command();
    const before = dump();
    const [head, condition] = when.split(' WHEN ');
    a.exec(`CREATE TRIGGER broken ${head} ${condition === undefined ? '' : `WHEN ${condition}`} BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    await expect(finishCycle(a, ask, input)).rejects.toThrow('disk');
    expect(dump()).toEqual(before);
    a.exec('DROP TRIGGER broken');
    expect((await finishCycle(a, ask, input)).next).toMatchObject({ state: 'active' });
  });

  it('снимок побайтно прежний после повторного открытия, переименования, удаления и переноса', async () => {
    await finishCycle(a, command(), decided('cy'));
    const snapshot = dump(['cycle_snapshots', 'cycle_snapshot_tasks']);
    const report = readCycleReport(a, projectId, 'cy').report;
    await move(done.id, 'backlog');
    expect(now(done.id).cycleId).toBeNull();
    await updateTask(a, command(), see(done.id), { title: 'Renamed' });
    await transferTask(a, command(), see(loose.id), { projectId: otherId, generation: 1 });
    await removeTask(a, command(), see(open.id));
    expect(dump(['cycle_snapshots', 'cycle_snapshot_tasks'])).toEqual(snapshot);
    expect(readCycleReport(a, projectId, 'cy').report).toEqual(report);
  });

  it('агент работает во время завершения и сдаёт после: назначение прежнее, писем нет, сдача принята', async () => {
    const workId = (await createWork(folder, { title: 'Work' })).work.id;
    await updateMap(folder, workId, (map) => { transitionSession(map, addSession(map, { provider: 'claude', label: 'One', task: '' }).id, 'active'); });
    const owner = { projectPath: folder, workId, sessionId: 's-01' };
    await takeTask(a, command(), loose.id, owner);
    const run = readOpenRun(a, loose.id);
    const { lastWorkAt } = now(loose.id);
    expect(previewCycleFinish(a, projectId, 'cy').tasks.find(({ taskId }) => taskId === loose.id)?.owner).toMatchObject({ ref: `${workId}/s-01` });
    const letters = dump(['task_outbox']);
    await finishCycle(a, command(), decided('cy'));
    expect(readOpenRun(a, loose.id)).toEqual(run);
    expect(dump(['task_outbox'])).toEqual(letters);
    expect(now(loose.id)).toMatchObject({ column: 'in-progress', cycleId: null, lastWorkAt });
    await submitTask(a, command({ actor: `${workId}/s-01` }), run!);
    expect(now(loose.id).column).toBe('review');
  });

  it('пропуск в журнале завершению не мешает: итоги верны, история помечена неполной', async () => {
    a.prepare("UPDATE tasks SET board_column = 'done' WHERE id = ?").run(loose.id);
    await finishCycle(a, command(), decided('cy'));
    expect(readCycleReport(a, projectId, 'cy').report).toMatchObject({ complete: false, totals: { total: 3, done: 2 }, end: { done: 1 } });
  });
});

it('500 задач завершаются одной командой', async () => {
  cycle('cy');
  await launch('cy');
  for (let n = 0; n < 500; n += 1) await create(`Task ${n}`, { cycleId: 'cy' });
  const input: CycleFinish = { ...decided('cy', 'next'), next: { create: { name: 'Next', startDate: day(6), endDate: day(12) } }, startNext: true };
  const at = performance.now();
  await finishCycle(a, command(), input);
  const spent = performance.now() - at;
  if (process.env['PARLEY_MEASURE']) console.log(`500 tasks: ${Math.round(spent)} ms`);
  expect(spent).toBeLessThan(5_000);
  expect(a.prepare('SELECT cycle_id, COUNT(*) AS n FROM tasks GROUP BY cycle_id').all()).toEqual([{ cycle_id: expect.not.stringMatching('^cy$') as string, n: 500 }]);
}, 60_000);
