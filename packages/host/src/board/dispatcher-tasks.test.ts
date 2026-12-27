/**
 * Диспетчер и проект с карточками в базе (этап 5, задачи 5.3г.2 и 5.3г.4): резерв вместе с записью, проверка в Review, старт с
 * неизвестным исходом, изменения без сдачи, сдача и перенос человеком. База, карта, взятие карточки, git и копия — настоящие во временном доме;
 * заменён только запускатель сессий.
 */
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_READ_FAILURES_MAX, BOARD_START_DELAY_MS, BOARD_WAITING_MAX, DEFAULT_RESOURCE_LIMITS, WorkNotFoundError, addRoom, addSession, appendTaskEvent, archiveRoom, attachedFiles, closeWorkDb, createTask,
  createWork, isRoomArchived, moveTask, openTaskProject, readLastRun, readLetters, readMap, readOpenRun, readTaskList, readTaskMoveStates, releaseTask, setResult, takeTask, taskFilesDir,
  transitionSession, updateMap, withAttachments, workDb, workPaths,
} from '@parley/core';
import type { DispatchRow, ParsedAgent, Task, TaskColumn, TaskCommand, TaskMove, WorkMap } from '@parley/core';
import { readProjectCards, returnTakenCard, takeCard } from '../backlog/take-card.js';
import { captureCopy } from '../agents-copy/own-copy.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import { dispatchAgentCard } from '../methods/parley-agents.js';
import type { CreateSessionInput, CreatedSession } from '../sessions/sessions-service.js';
import { createDispatchStore } from './dispatch-store.js';
import { dispatchViewOf } from '../methods/board-dispatch.js';
import { createBoardDispatcher, type BoardDispatcherDeps, type OwnCopyIo } from './dispatcher.js';

const exec = promisify(execFile);
const ROLE = 'parley:reviewer';
let root = '';

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'parley-dispatch-tasks-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function world() {
  const projectPath = path.join(root, 'app');
  await fs.mkdir(projectPath);
  const env = {
    PATH: process.env.PATH, HOME: root, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = async (...args: string[]) => (await exec('git', ['-C', projectPath, ...args], { env })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(projectPath, 'README.md'), 'readme\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'initial');

  const db = workDb();
  const { id: projectId } = await openTaskProject(db, projectPath);
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  const workId = (await createWork(projectPath, { title: 'Work' })).work.id;
  let clock = Date.now();
  let key = 0;
  const command = (): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor: 'human', generation: 1 });
  const { task } = await createTask(db, command(), { title: 'Fix the types', description: 'Fix the types' });
  const schedules = createScheduleStore(db, () => clock);
  const at = new Date(clock).toISOString();
  const schedule = (extra: Partial<AgentSchedule>): AgentSchedule => {
    const row: AgentSchedule = {
      id: 'sc-1', name: 'Nightly', agent: 'reviewer', agentHash: 'hash', projectPath, task: 'Fix the types', provider: 'claude', model: null, workId,
      kind: 'timer', columnKey: null, everyMinutes: 1440, when: { every: 1440 }, expiresDays: 7, state: 'active', pauseReason: null,
      startWithoutMe: false, maxMinutes: 10, failures: 0, nextDueAt: at, expiresAt: new Date(clock + 86_400_000).toISOString(),
      createdAt: at, updatedAt: at, sessionAccess: 'full', ...(extra.kind === 'column' ? { everyMinutes: 0, when: null } : {}), ...extra,
    };
    schedules.insert(row);
    return row;
  };
  return {
    projectPath, projectId, workId, db, git, task, command, schedules, schedule,
    store: createDispatchStore(db, () => clock),
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
    current: (): Task => readTaskList(db, projectId).tasks.find((one) => one.id === task.id)!,
    run: () => readOpenRun(db, task.id),
    events: () => db.prepare('SELECT kind, run_id, data_json FROM task_events WHERE task_id = ? ORDER BY seq').all(task.id)
      .map(({ kind, run_id, data_json }) => ({ kind, run_id, data: data_json === null ? null : JSON.parse(String(data_json)) as unknown })),
    starts: () => Number(db.prepare('SELECT COUNT(*) AS n FROM board_dispatch_starts').get()!['n']),
    map: () => readMap(projectPath, workId),
    copies: path.join(workPaths(projectPath, workId).dir, 'agent-copies'),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Экземпляр хоста: второй на том же мире — «после перезапуска». */
function hostOf(w: World, options: { mode?: 'session' | 'own'; ownCopy?: Partial<OwnCopyIo>; runModel?: BoardDispatcherDeps['runModel'] } = {}) {
  const mode = options.mode ?? 'session';
  const hooks = {
    /** После записи сессии в карту, до ответа диспетчеру. */
    created: (): void => undefined,
    launch: (): void => undefined,
    readMap: (): void => undefined,
  };
  const sessions = {
    create: vi.fn(async (input: CreateSessionInput): Promise<CreatedSession> => {
      let sessionId = '';
      await updateMap(input.projectPath, input.workId!, (map) => {
        sessionId = addSession(map, {
          provider: input.provider, label: input.label, task: input.task, origin: 'board',
          ...(input.role === undefined ? {} : { role: input.role }), ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
          ...(input.scheduledAgent === undefined ? {} : { scheduledAgent: input.scheduledAgent }),
        }).id;
      });
      hooks.created();
      return { projectPath: input.projectPath, workId: input.workId!, sessionId };
    }),
    launch: vi.fn(async (ref: { projectPath: string; workId: string; sessionId: string }) => {
      hooks.launch();
      await updateMap(ref.projectPath, ref.workId, (map) => { transitionSession(map, ref.sessionId, 'active'); });
      return 'started' as const;
    }),
    close: vi.fn(async (ref: { projectPath: string; workId: string; sessionId: string }) => {
      await updateMap(ref.projectPath, ref.workId, (map) => {
        if (map.sessions.find((one) => one.id === ref.sessionId)?.lifecycle !== 'closed') transitionSession(map, ref.sessionId, 'closed');
      });
    }),
  };
  const agent = {
    stem: 'reviewer', id: ROLE, name: 'Reviewer', description: 'Reviews', tools: [], instructions: 'Review.', mode, color: 'slate', hash: 'hash',
  };
  const logs: string[] = [];
  const notices: string[] = [];
  const dispatcher = createBoardDispatcher({
    store: w.store,
    rules: { schedules: w.schedules, readAgent: async () => ({ status: 'valid', agent }) as unknown as ParsedAgent, changed: () => undefined },
    sessions,
    take: takeCard,
    readCards: readProjectCards,
    returnCard: (projectPath, id, taken) => returnTakenCard({ projectPath, id, taken }),
    readMap: async (projectPath, workId): Promise<WorkMap> => {
      hooks.readMap();
      return readMap(projectPath, workId);
    },
    limits: async () => DEFAULT_RESOURCE_LIMITS,
    roleTitle: async () => 'Reviewer',
    startRecipe: async ({ projectPath, workId, key, recipeId }) => {
      let ids: string[] = [];
      let roomId = '';
      await updateMap(projectPath, workId, (map) => {
        ids = [0, 1].map((row) => addSession(map, { provider: 'claude', label: `Member ${row}`, task: '', recipeStart: { key, row, at: new Date().toISOString() } }).id);
        const room = addRoom(map, { title: 'Team', creator: 'human', members: ids, lead: ids[0]! });
        room.start = { by: 'board', key };
        roomId = room.id;
      });
      return { workId, roomId, leadSessionId: ids[0]!, sessionIds: ids, recipeId, mode: 'free', existing: false };
    },
    recipeName: async () => 'Team',
    archiveRoom: async (projectPath, workId, roomId) => { await updateMap(projectPath, workId, (map, tx) => { archiveRoom(map, tx, roomId); }); },
    leanAgents: async () => false,
    markReview: async () => { throw new Error('a stored card is submitted by its assignment'); },
    notify: ({ text }) => notices.push(text.english),
    ownAgent: async () => mode === 'own',
    ...(options.ownCopy === undefined ? {} : { ownCopy: options.ownCopy }),
    ...(options.runModel === undefined ? {} : { runModel: options.runModel }),
    now: w.now,
    stopWaitMs: 50,
    log: (line) => logs.push(line),
  });
  const delegate = (extra: Partial<Parameters<typeof dispatcher.delegate>[0]> = {}): Promise<DispatchRow> => dispatcher.delegate({
    cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: w.task.number, workId: w.workId,
    target: { kind: 'role', role: ROLE }, provider: 'claude', model: null, worktree: false, ...extra,
  });
  const tick = async (): Promise<void> => {
    w.advance(BOARD_START_DELAY_MS);
    await dispatcher.tick();
  };
  /** Перенос наверх колонки, как его пришлёт окно. */
  const move = (toColumn: TaskColumn, extra: Partial<TaskMove & { version: number }> = {}, commandId = w.command().commandId) => {
    const { tasks, orderVersions } = readTaskList(w.db, w.projectId);
    return dispatcher.moveTask({
      projectId: w.projectId, commandId, generation: 1, taskId: w.task.id, version: w.current().version, toColumn, orderVersion: orderVersions[toColumn],
      nextTaskId: tasks.find((one) => one.column === toColumn && one.id !== w.task.id)?.id, run: seenRun(w), ...extra,
    });
  };
  return { dispatcher, sessions, hooks, delegate, tick, logs, notices, move };
}

/** Назначение, которое окно показало человеку. */
function seenRun(w: World): TaskMove['run'] {
  const owner = readTaskMoveStates(w.db, w.projectId).get(w.task.id)?.owner;
  return owner ? { id: owner.runId, owner: owner.ref } : null;
}

/** Карточка у живой сессии, затем в Review: повторный вход в колонку пишет сам тест. */
async function submitted(w: World): Promise<{ owner: string; runId: string }> {
  let sessionId = '';
  await updateMap(w.projectPath, w.workId, (map) => { sessionId = addSession(map, { provider: 'claude', label: 'Author', task: '' }).id; });
  const { run } = await takeTask(w.db, w.command(), w.task.id, { projectPath: w.projectPath, workId: w.workId, sessionId });
  enterReview(w);
  return { owner: run.owner!, runId: run.id };
}
function enterReview(w: World): void {
  const commandId = w.command().commandId;
  w.db.exec('BEGIN IMMEDIATE');
  w.db.prepare("UPDATE tasks SET board_column = 'review', version = version + 1 WHERE id = ?").run(w.task.id);
  appendTaskEvent(w.db, {
    projectId: w.projectId, commandId, commandIndex: 0, actor: 'human', kind: 'column', taskId: w.task.id, fromColumn: 'in-progress', toColumn: 'review',
  });
  w.db.exec('COMMIT');
}

describe('резерв и запись диспетчера', () => {
  it.each([['manual', 'rule', 'timer'], ['rule', 'timer', 'manual'], ['timer', 'manual', 'rule']] as const)(
    'одновременные ручной старт, правило и расписание создают одну запись и одну сессию (%s, %s, %s)', async (...order) => {
      const w = await world();
      const host = hostOf(w);
      const timer = w.schedule({});
      w.schedule({ id: 'sc-2', kind: 'column', columnKey: 'in-progress' });
      const start = {
        manual: () => host.delegate(),
        rule: () => host.dispatcher.startRule(w.task.number, w.projectPath),
        timer: () => host.delegate({ trigger: 'schedule', scheduleId: timer.id }),
      };
      const results = await Promise.allSettled(order.map((name) => start[name]()));

      expect(results.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
      for (const one of results) if (one.status === 'rejected') expect(one.reason).toMatchObject({ code: 'conflict', message: 'This card already waits to start or runs.' });
      const [row, ...others] = w.store.listProject(w.projectPath);
      expect(others).toEqual([]);
      expect(w.run()).toMatchObject({ id: row!.taskRunId, state: 'queued', owner: null, generation: 1 });

      await host.tick();
      await host.tick();
      expect(host.sessions.create).toHaveBeenCalledTimes(1);
      expect(w.starts()).toBe(1);
      expect(w.store.get(row!.id)).toMatchObject({ state: 'running', runRef: `${w.workId}/s-01` });
      expect(w.run()).toMatchObject({ id: row!.taskRunId, state: 'working', owner: `${w.workId}/s-01` });
      expect(w.current().column).toBe('in-progress');
    });

  it('отказ проверки перед вставкой не оставляет ни резерва, ни записи; очередь закрыта для другой сессии, пока старт не отменят', async () => {
    const w = await world();
    const host = hostOf(w);
    await expect(host.delegate({ beforeInsert: () => { throw new Error('boom'); } })).rejects.toThrow('boom');
    expect(w.store.listProject(w.projectPath)).toEqual([]);
    expect(readLastRun(w.db, w.task.id)).toBeNull();

    const row = await host.delegate();
    await updateMap(w.projectPath, w.workId, (map) => { addSession(map, { provider: 'claude', label: 'Other', task: '' }); });
    const other = {
      projectPath: w.projectPath, id: w.task.number, target: { projectPath: w.projectPath, workId: w.workId, sessionId: 's-01' }, commandId: 'other',
    };
    await expect(takeCard(other)).rejects.toMatchObject({ code: 'conflict', data: { code: 'backlog-conflict', owner: null } });
    host.dispatcher.cancel(row.id);
    expect(w.run()).toBeNull();
    await takeCard(other);
    expect(w.run()).toMatchObject({ owner: `${w.workId}/s-01`, generation: 2 });
  });

  it('неудачный подъём держит тот же резерв до повтора; итог его снимает, «Start again» берёт новое поколение', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.launch = () => { throw new Error('no provider'); };
    const row = await host.delegate();
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'waiting', retries: 1 });
    expect(w.run()).toMatchObject({ id: row.taskRunId, state: 'queued', owner: null, generation: 1 });
    expect(w.current().column).toBe('backlog');

    for (let i = 0; i < 4; i += 1) await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'retries-used' });
    expect(w.run()).toBeNull();

    host.hooks.launch = () => undefined;
    const again = await host.dispatcher.retry(row.id);
    expect(again).toMatchObject({ state: 'waiting' });
    expect(w.run()).toMatchObject({ id: again!.taskRunId, state: 'queued', generation: 2 });
    await host.tick();
    expect(w.store.get(row.id)?.state).toBe('running');
    expect(w.run()).toMatchObject({ id: again!.taskRunId, state: 'working' });
  });

  it('отказ вендора, retry: сессия остановлена, прежний запуск снят, новая попытка берёт задачу другой сессией', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    await host.tick();
    const before = w.store.get(row.id)!;
    w.store.update(row.id, { state: 'needs-you', reason: 'vendor-error', detail: 'boom' });
    expect(await host.dispatcher.retry(row.id)).toMatchObject({ state: 'waiting', reason: null, detail: '' });
    expect(host.sessions.close).toHaveBeenCalledTimes(1);
    expect(w.current().column).toBe('backlog');
    expect(w.run()).toMatchObject({ state: 'queued', owner: null });
    for (let i = 0; i < 3 && w.store.get(row.id)?.state !== 'running'; i += 1) await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'running', attempts: 2 });
    expect(w.store.get(row.id)!.runRef).not.toBe(before.runRef);
    expect(w.run()).toMatchObject({ state: 'working', owner: w.store.get(row.id)!.runRef });
  });

  it('перенос с отменой отсчёта: одна команда двигает задачу и снимает запись; повтор и начавшийся запуск', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    const before = w.current();
    const params = {
      projectId: w.projectId, commandId: w.command().commandId, generation: 1, taskId: w.task.id, version: before.version, toColumn: 'in-progress' as const,
      orderVersion: readTaskList(w.db, w.projectId).orderVersions['in-progress'], cancelStart: row.id,
      // Окно не знает о запуске в очереди: его создание не меняет журнал задач.
      run: null,
    };
    expect((await host.dispatcher.moveTask(params)).task.column).toBe('in-progress');
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
    expect(w.run()).toBeNull();
    // Повтор той же команды отвечает тем же, хотя отсчёта уже нет.
    expect((await host.dispatcher.moveTask(params)).task.column).toBe('in-progress');
    await host.tick();
    expect((await w.map()).sessions).toEqual([]);
  });

  it('перенос с отменой отсчёта, который уже кончился запуском: отказ, задача на месте', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    // Отсчёт вышел между вопросом человеку и переносом.
    w.store.update(row.id, { state: 'starting' });
    const column = w.current().column;
    await expect(host.move('in-progress', { cancelStart: row.id, run: null })).rejects.toMatchObject({ data: { code: 'task-conflict' } });
    expect(w.current().column).toBe(column);
  });

  it('запоздалый возврат записи не снимает новое назначение той же сессии', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    await host.tick();
    const running = w.store.get(row.id)!;
    expect(running.state).toBe('running');
    w.store.update(row.id, { state: 'cancelled' });
    await w.store.returnTask(running);
    expect(w.run()).toBeNull();
    expect(w.current().column).toBe('backlog');

    const target = { projectPath: w.projectPath, workId: w.workId, sessionId: running.runRef!.split('/')[1]! };
    await takeCard({ projectPath: w.projectPath, id: w.task.number, target, commandId: 'again' });
    const second = w.run()!;
    expect(second).toMatchObject({ owner: running.runRef, generation: 2 });
    await w.store.returnTask(running);
    expect(w.run()).toEqual(second);
    expect(w.current().column).toBe('in-progress');
  });

  it('отмена посреди подъёма снимает уже взятое назначение и возвращает карточку', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    host.hooks.launch = () => { host.dispatcher.cancel(row.id); };
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
    expect(w.run()).toBeNull();
    expect(w.current().column).toBe('backlog');
    expect((await w.map()).sessions).toMatchObject([{ lifecycle: 'closed' }]);
  });

  it('карточка запуска создаётся в базе и исчезает, если запуск не состоялся', async () => {
    const w = await world();
    const host = hostOf(w);
    const params = { workId: w.workId, projectPath: w.projectPath, task: 'Check the docs\nAll of them', agentId: ROLE, provider: 'claude' };
    const { cardId } = await dispatchAgentCard(host.dispatcher, params, { trigger: 'run', start: 'now' });
    expect(readTaskList(w.db, w.projectId).tasks.find((one) => one.number === cardId)).toMatchObject({ title: 'Check the docs', description: params.task });
    const before = readTaskList(w.db, w.projectId).tasks.length;
    const refusing = { ...host.dispatcher, checkAgentRun: () => undefined };
    await expect(dispatchAgentCard(refusing, params, { trigger: 'run', start: 'now' })).rejects.toMatchObject({ code: 'conflict' });
    expect(readTaskList(w.db, w.projectId).tasks).toHaveLength(before);
    // Агента сменили, пока запуск проверялся: до карточки дело не доходит.
    const changed = async () => { throw new Error('changed'); };
    await expect(dispatchAgentCard({ ...refusing, delegate: vi.fn() }, params, { trigger: 'run', start: 'now' }, changed)).rejects.toThrow('changed');
    expect(readTaskList(w.db, w.projectId).tasks).toHaveLength(before);
    await expect(fs.stat(path.join(w.projectPath, '.parley', 'backlog.md'))).rejects.toThrow('ENOENT');
  });
});

describe('правило Review', () => {
  it('пока карточку ведёт флоу, правило молчит, а прямая постановка отклоняется', async () => {
    const w = await world();
    const host = hostOf(w);
    const rule = w.schedule({ kind: 'column', columnKey: 'review' });
    await submitted(w);
    w.db.prepare("UPDATE task_runs SET kind = 'flow', owner = NULL, state = 'review' WHERE task_id = ?").run(w.task.id);
    expect(await host.dispatcher.startRule(w.task.number, w.projectPath, 'in-progress')).toBeNull();
    await expect(host.delegate({ trigger: 'rule:review', scheduleId: rule.id })).rejects.toMatchObject({ code: 'conflict' });
    expect(w.store.listProject(w.projectPath)).toEqual([]);
  });

  it('привязано к сдавшему назначению, второго владельца нет; одно перемещение — один запуск, новое — новый', async () => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: 'review' });
    const { owner, runId } = await submitted(w);
    const move = () => host.dispatcher.startRule(w.task.number, w.projectPath, 'in-progress');
    const [first, second] = await Promise.all([move(), move()]);
    expect(second?.id).toBe(first?.id);
    expect(first).toMatchObject({ trigger: 'rule:review', taskRunId: runId });

    await host.tick();
    expect(w.store.get(first!.id)?.state).toBe('running');
    expect(w.run()).toMatchObject({ id: runId, owner, state: 'working' });
    // Проверка закончилась: то же перемещение её не повторяет, владелец прежний.
    w.store.update(first!.id, { state: 'done' });
    expect((await move())?.id).toBe(first!.id);
    expect(w.run()).toMatchObject({ id: runId, owner });
    expect(host.sessions.create).toHaveBeenCalledTimes(1);

    enterReview(w);
    expect((await move())?.id).not.toBe(first!.id);
  });

  it('у карточки сменилось назначение — ждущая проверка прежнего не стартует', async () => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: 'review' });
    await submitted(w);
    const row = await host.dispatcher.startRule(w.task.number, w.projectPath, 'in-progress');
    await releaseTask(w.db, w.command(), w.run()!);
    await submitted(w);
    await host.tick();
    expect(w.store.get(row!.id)).toMatchObject({ state: 'cancelled', reason: 'card-gone' });
    expect(host.sessions.create).not.toHaveBeenCalled();
    expect(w.run()).toMatchObject({ generation: 2, state: 'working' });
  });
});

describe('новая задача сразу с агентом', () => {
  const agentOf = (w: World) => ({ role: ROLE, provider: 'claude', model: 'model-1', workId: w.workId, workProjectPath: w.projectPath, worktree: false });

  it('задача, резерв и запись появляются вместе и стартуют без отсчёта; повтор команды второго запуска не даёт', async () => {
    const w = await world();
    const host = hostOf(w);
    const seen: string[] = [];
    host.dispatcher.onChanged((_path, row) => { seen.push(row.state); });
    const command = w.command();
    const create = () => host.dispatcher.createTask(command, { title: 'New', description: 'Do it' }, agentOf(w));
    const [first, second] = await Promise.all([create(), create()]);
    expect(second).toEqual(first);
    const rows = w.store.listProject(w.projectPath);
    expect(rows).toMatchObject([{ cardId: first.task.number, trigger: 'delegate', state: 'waiting', startAt: new Date(w.now()).toISOString(), model: 'model-1' }]);
    expect(readOpenRun(w.db, first.task.id)).toMatchObject({ id: rows[0]!.taskRunId, state: 'queued', initiator: 'human' });
    expect(seen).toEqual(['waiting']);
    await host.dispatcher.tick();
    expect(host.sessions.create).toHaveBeenCalledTimes(1);
    expect(w.store.get(rows[0]!.id)).toMatchObject({ state: 'running' });
    expect(readTaskList(w.db, w.projectId).tasks.find((task) => task.id === first.task.id)).toMatchObject({ column: 'in-progress' });
    expect(await create()).toEqual(first);
    expect(w.store.listProject(w.projectPath)).toHaveLength(1);
    // Тот же ключ, другой агент.
    await expect(host.dispatcher.createTask(command, { title: 'New', description: 'Do it' }, { ...agentOf(w), model: null })).rejects.toMatchObject({ code: 'task-conflict' });
  });

  it('«As agent»: в записи и в сессии модель агента, как и при назначении готовой карточки', async () => {
    const w = await world();
    const host = hostOf(w, { runModel: async (_role, _provider, choice) => choice ?? 'agent-model' });
    const { task } = await host.dispatcher.createTask(w.command(), { title: 'New' }, { ...agentOf(w), model: null });
    expect(w.store.listProject(w.projectPath)).toMatchObject([{ cardId: task.number, model: 'agent-model' }]);
    await host.dispatcher.tick();
    expect(host.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ model: 'agent-model' }));
  });

  it('после перезапуска хоста первый тик, который ничего не стартует сам, эту задачу не держит', async () => {
    const w = await world();
    const host = hostOf(w);
    await host.dispatcher.recover();
    await host.dispatcher.createTask(w.command(), { title: 'New' }, agentOf(w));
    await host.dispatcher.tick();
    expect(host.sessions.create).toHaveBeenCalledTimes(1);
  });

  it('очередь полна, роль неизвестна или запись не вставилась — задачи нет', async () => {
    const w = await world();
    const host = hostOf(w);
    const before = readTaskList(w.db, w.projectId);
    const create = (extra = {}) => host.dispatcher.createTask(w.command(), { title: 'New' }, { ...agentOf(w), ...extra });
    await expect(create({ role: 'nobody' })).rejects.toMatchObject({ code: 'bad_request' });
    const waiting = vi.spyOn(w.store, 'waiting').mockReturnValue(1000);
    await expect(create()).rejects.toMatchObject({ code: 'conflict' });
    waiting.mockRestore();
    const insert = vi.spyOn(w.store, 'insert').mockImplementation(() => { throw new Error('disk full'); });
    await expect(create()).rejects.toThrow('disk full');
    insert.mockRestore();
    expect(readTaskList(w.db, w.projectId)).toEqual(before);
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM task_runs').get()).toEqual({ n: 0 });
    expect(w.store.listProject(w.projectPath)).toEqual([]);
  });

  it('приложенные файлы стоят в задании агента первыми и не теряются за длинным описанием', async () => {
    const w = await world();
    const host = hostOf(w);
    const file = path.join(taskFilesDir('t-1'), 'shot.png');
    await host.dispatcher.createTask(w.command(), { title: 'New', description: withAttachments('x'.repeat(20_000), [file]) }, agentOf(w));
    await host.dispatcher.tick();
    const { task } = host.sessions.create.mock.calls[0]![0];
    expect(attachedFiles(task!)).toEqual([file]);
    expect(task!.indexOf(file)).toBeLessThan(task!.indexOf('xxx'));
  });
});

describe('откат запуска держит карточку до конца сессии', () => {
  /** Другая живая сессия работы пробует взять карточку. */
  async function rival(w: World): Promise<() => Promise<unknown>> {
    let sessionId = '';
    await updateMap(w.projectPath, w.workId, (map) => { sessionId = addSession(map, { provider: 'claude', label: 'Rival', task: '' }).id; });
    return () => takeTask(w.db, w.command(), w.task.id, { projectPath: w.projectPath, workId: w.workId, sessionId });
  }
  const started = async (w: World) => (await w.map()).sessions.filter((one) => one.origin === 'board').map((one) => one.lifecycle);

  it.each(['отмена', 'ошибка запуска'] as const)('%s: пока сессия не закрылась, карточку не берёт никто, в том числе после перезапуска', async (cause) => {
    const w = await world();
    const take = await rival(w);
    const host = hostOf(w);
    const row = await host.delegate();
    host.sessions.launch.mockImplementationOnce(async (ref) => {
      await updateMap(ref.projectPath, ref.workId, (map) => { transitionSession(map, ref.sessionId, 'active'); });
      if (cause === 'отмена') host.dispatcher.cancel(row.id); else throw new Error('the provider failed');
      return 'started';
    });
    const refuse = async (): Promise<void> => {
      await expect(take()).rejects.toMatchObject({ code: 'task-conflict' });
      throw new Error('the process does not stop');
    };
    host.sessions.close.mockImplementation(refuse);
    await host.tick();
    const next = hostOf(w);
    next.sessions.close.mockImplementation(refuse);
    await next.dispatcher.recover();
    for (let i = 0; i < 3; i += 1) await next.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning' });
    expect(w.run()).toMatchObject({ state: 'working', owner: w.store.get(row.id)!.runRef });
    expect(await started(w)).toEqual(['active']);
    expect(next.sessions.close.mock.calls.length).toBeGreaterThanOrEqual(3);

    const last = hostOf(w);
    await last.dispatcher.recover();
    await last.dispatcher.tick();
    expect(await started(w)).toEqual(['closed']);
    expect(w.store.get(row.id)).toMatchObject({ state: cause === 'отмена' ? 'cancelled' : 'waiting' });
    expect(w.current().column).toBe('backlog');
    if (cause === 'отмена') await take(); else await expect(take()).rejects.toMatchObject({ code: 'task-conflict' });
  });

  it.each(['вопрос агента', 'неудачный захват'] as const)('агент own (%s): карточка свободна только после остановки', async (cause) => {
    const w = await world();
    const take = await rival(w);
    const host = hostOf(w, { mode: 'own', ownCopy: { capture: async () => { throw new Error('git failed'); } } });
    const row = await host.delegate({ trigger: 'run' });
    await host.tick();
    const sessionId = w.store.get(row.id)!.runRef!.split('/')[1]!;
    const close = host.sessions.close.getMockImplementation()!;
    host.sessions.close.mockRejectedValue(new Error('the process does not stop'));
    if (cause === 'вопрос агента') await host.dispatcher.need({ projectPath: w.projectPath, workId: w.workId, sessionId }, 'question');
    else {
      await updateMap(w.projectPath, w.workId, (map) => { setResult(map, sessionId, 'done'); });
      for (let i = 0; i < 10 && w.store.get(row.id)?.state !== 'returning'; i += 1) await host.tick();
    }
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning' });
    expect(w.run()).toMatchObject({ state: 'working', owner: `${w.workId}/${sessionId}` });
    await expect(take()).rejects.toMatchObject({ code: 'task-conflict' });
    // Уборка копий при запуске хоста живую копию не трогает.
    const next = hostOf(w, { mode: 'own' });
    await next.dispatcher.recover();
    await fs.access(w.store.get(row.id)!.copyPath!);
    host.sessions.close.mockImplementation(close);
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: cause === 'вопрос агента' ? 'asked-question' : 'capture-failed' });
    expect(w.current().column).toBe('backlog');
    await take();
  });

  it('отмена рецепта: карточку держит его комната, пока не закрыты все участники', async () => {
    const w = await world();
    const take = await rival(w);
    const host = hostOf(w);
    const row = await host.delegate({ target: { kind: 'recipe', recipeId: 'team' } });
    let locked = true;
    host.hooks.readMap = () => { if (w.store.get(row.id)?.runRef != null && locked) throw new Error('database is locked'); };
    const update = w.store.update.bind(w.store);
    w.store.update = (id, patch, expect) => {
      const done = update(id, patch, expect);
      if (patch.runRef != null) host.dispatcher.cancel(id);
      return done;
    };
    await host.tick();
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning' });
    await expect(take()).rejects.toMatchObject({ code: 'task-conflict' });
    locked = false;
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
    expect((await w.map()).sessions.filter((one) => one.recipeStart !== undefined).map((one) => one.lifecycle)).toEqual(['closed', 'closed']);
    await take();
  });

  it('процесс не выходит вовсе: тик не встаёт, через минуту человек один раз узнаёт сессию, перезапуск не повторяет', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    await host.tick();
    const [workId, sessionId] = w.store.get(row.id)!.runRef!.split('/') as [string, string];
    await updateMap(w.projectPath, workId, (map) => { map.sessions.find((one) => one.id === sessionId)!.label = 'Stubborn'; });
    host.dispatcher.cancel(row.id);
    w.store.update(row.id, { state: 'returning', returnTo: { state: 'cancelled', reason: null } });
    // Так ведёт себя настоящее закрытие, когда процесс не умирает и после SIGKILL.
    host.sessions.close.mockImplementation(() => new Promise(() => {}));
    await host.dispatcher.tick();
    expect(host.notices).toEqual([]);
    expect(dispatchViewOf(w.store.get(row.id)!, 'en')).not.toHaveProperty('held');
    w.advance(60_000);
    await host.dispatcher.tick();
    const text = `Card ${w.task.number} is still held: Parley cannot stop "Stubborn" (${sessionId}). It keeps trying and frees the card when the process ends.`;
    expect(host.notices).toEqual([text]);
    expect(dispatchViewOf(w.store.get(row.id)!, 'en')).toMatchObject({ state: 'returning', held: text });
    expect(dispatchViewOf(w.store.get(row.id)!, 'ru').held).toContain('Stubborn');
    await host.tick();
    const next = hostOf(w);
    next.sessions.close.mockRejectedValueOnce(new Error('still alive'));
    await next.dispatcher.recover();
    await next.tick();
    expect([host.notices, next.notices]).toEqual([[text], []]);
    await next.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled', returnTo: null });
    expect(dispatchViewOf(w.store.get(row.id)!, 'en')).not.toHaveProperty('held');
    expect(w.run()).toBeNull();
  });

  it('названы только живые сессии рецепта', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate({ target: { kind: 'recipe', recipeId: 'team' } });
    await host.tick();
    w.store.update(row.id, { state: 'returning', returnTo: { state: 'cancelled', reason: null } });
    const close = host.sessions.close.getMockImplementation()!;
    host.sessions.close.mockImplementation(async (ref) => {
      if (ref.sessionId === (await w.map()).sessions.find((one) => one.label === 'Member 1')!.id) throw new Error('alive');
      await close(ref);
    });
    await host.tick();
    await host.tick();
    expect(host.notices).toEqual([expect.stringMatching(/cannot stop "Member 1" \(s-\d+\)\./)]);
  });

  it('работа не читается — человек узнаёт и об этом; остановка вышла, а возврат карточки нет — слова о процессе уходят', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate({ target: { kind: 'recipe', recipeId: 'team' } });
    await host.tick();
    w.store.update(row.id, { state: 'returning', returnTo: { state: 'cancelled', reason: null } });
    host.hooks.readMap = () => { throw new Error('database is locked'); };
    await host.tick();
    expect(host.notices).toEqual([expect.stringContaining('cannot confirm that everything its run started has stopped')]);
    host.hooks.readMap = () => undefined;
    vi.spyOn(w.store, 'returnTask').mockRejectedValueOnce(new Error('database is locked'));
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning', returnTries: 1, returnTo: { state: 'cancelled', reason: null } });
    expect(w.store.get(row.id)!.returnTo).not.toHaveProperty('stuck');
  });

  it('удалённую работу ждать не нужно: запись завершается', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    host.hooks.launch = () => {
      host.dispatcher.cancel(row.id);
      host.hooks.readMap = () => { throw new WorkNotFoundError('gone'); };
    };
    host.sessions.close.mockRejectedValue(new Error('gone'));
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
  });

  /** Хост в отдельном процессе: старт обрывает настоящий SIGKILL в названной точке. */
  async function killedHost(w: World, rowId: string, at: string): Promise<void> {
    const url = (file: string): string => JSON.stringify(new URL(file, import.meta.url).href);
    const { projectPath, workId } = w;
    const child = spawn(process.execPath, ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, '--input-type=module', '-e', `
      import { DEFAULT_RESOURCE_LIMITS, addSession, readMap, transitionSession, updateMap, workDb } from '@parley/core';
      import { createBoardDispatcher } from ${url('./dispatcher.ts')};
      import { createDispatchStore } from ${url('./dispatch-store.ts')};
      import { readProjectCards, takeCard } from ${url('../backlog/take-card.ts')};
      const at = ${JSON.stringify(at)};
      const die = (point) => { if (at === point) { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); } };
      const now = () => ${w.now() + BOARD_START_DELAY_MS};
      const store = createDispatchStore(workDb(), now);
      const move = (ref, to) => updateMap(ref.projectPath, ref.workId, (map) => { transitionSession(map, ref.sessionId, to); });
      const dispatcher = createBoardDispatcher({
        store, now, readMap, take: takeCard, readCards: readProjectCards,
        returnCard: async () => { throw new Error('files'); }, markReview: async () => { throw new Error('files'); },
        limits: async () => DEFAULT_RESOURCE_LIMITS, roleTitle: async () => 'Reviewer', recipeName: async () => null,
        startRecipe: async () => { throw new Error('no recipes'); }, archiveRoom: async () => {}, leanAgents: async () => false,
        ownAgent: async () => false, notify: () => {},
        sessions: {
          create: async (input) => {
            let sessionId = '';
            await updateMap(input.projectPath, input.workId, (map) => {
              sessionId = addSession(map, { provider: input.provider, label: input.label, task: input.task, origin: 'board', role: input.role }).id;
            });
            return { projectPath: input.projectPath, workId: input.workId, sessionId };
          },
          launch: async (ref) => {
            if (!at.endsWith('pending')) await move(ref, 'active');
            if (at.startsWith('cancel')) { dispatcher.cancel(${JSON.stringify(rowId)}); await die('cancel'); return 'started'; }
            throw new Error('the provider failed');
          },
          close: async (ref) => {
            await die(at);
            await move(ref, 'closed');
          },
        },
      });
      await dispatcher.tick();
      console.log(JSON.stringify(store.get(${JSON.stringify(rowId)})));
    `], { cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...process.env, PARLEY_HOME: path.join(root, 'home') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += String(chunk); });
    const signal = await new Promise((resolve) => { child.once('close', (_code, by) => resolve(by)); });
    expect(signal, output).toBe('SIGKILL');
    expect((await readMap(projectPath, workId)).sessions.filter((one) => one.origin === 'board')).toHaveLength(1);
  }

  it.each(['cancel', 'cancel-close', 'fail-close', 'fail-close-pending'])('SIGKILL (%s): следующий хост доводит остановку, карточка и сессия не расходятся', async (at) => {
    const w = await world();
    const take = await rival(w);
    const row = await hostOf(w).delegate();
    await killedHost(w, row.id, at);
    const lifecycle = at.endsWith('pending') ? 'pending' : 'active';
    expect(await started(w)).toEqual([lifecycle]);
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning' });
    expect(w.run()).toMatchObject({ state: 'working', owner: w.store.get(row.id)!.runRef });
    await expect(take()).rejects.toMatchObject({ code: 'task-conflict' });

    const next = hostOf(w);
    await next.dispatcher.recover();
    expect(next.sessions.launch).not.toHaveBeenCalled();
    await next.dispatcher.tick();
    expect(await started(w)).toEqual(['closed']);
    expect(w.current().column).toBe('backlog');
    if (at.startsWith('cancel')) {
      expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
      await take();
      return;
    }
    // Ошибка запуска: та же запись начинает заново и берёт карточку новой сессией.
    expect(w.run()).toMatchObject({ state: 'queued', owner: null });
    await next.tick();
    await next.tick();
    expect(await started(w)).toEqual(['closed', 'active']);
    expect(w.run()).toMatchObject({ state: 'working', owner: w.store.get(row.id)!.runRef });
    expect(w.store.get(row.id)).toMatchObject({ state: 'running' });
  }, 30_000);

  it.each(['pending', 'active'] as const)('запись прежней версии, оборванная после возврата карточки (%s): сессия без карточки не работает', async (lifecycle) => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    host.hooks.launch = () => { throw new Error('the provider failed'); };
    host.sessions.close.mockRejectedValue(new Error('still there'));
    await host.tick();
    // Так оставлял базу хост до этой правки: карточка уже возвращена, а запись всё ещё «starting».
    w.store.update(row.id, { state: 'starting', returnTo: null, reason: null, detail: '' });
    await w.store.returnTask(w.store.get(row.id)!);
    if (lifecycle === 'active') await updateMap(w.projectPath, w.workId, (map) => { transitionSession(map, w.store.get(row.id)!.runRef!.split('/')[1]!, 'active'); });
    expect(w.run()).toMatchObject({ state: 'queued', owner: null });

    const next = hostOf(w);
    await next.dispatcher.recover();
    await next.dispatcher.tick();
    expect(next.sessions.launch).not.toHaveBeenCalled();
    expect(await started(w)).toEqual(['closed']);
    // Карточка ждёт ту же запись, и новая попытка берёт её новой сессией.
    await next.tick();
    await next.tick();
    expect(await started(w)).toEqual(['closed', 'active']);
    expect(w.store.get(row.id)).toMatchObject({ state: 'running' });
    expect(w.run()).toMatchObject({ state: 'working', owner: w.store.get(row.id)!.runRef });
  });

  it('отмена, пока сессия создаётся: ссылки в записи ещё нет, а сессия всё равно закрыта', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    host.hooks.created = () => { host.dispatcher.cancel(row.id); };
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled', runRef: null });
    expect(await started(w)).toEqual(['closed']);
    expect(w.run()).toBeNull();
    expect(host.sessions.launch).not.toHaveBeenCalled();
  });

  it('возвращённая попытка меняет номер только вместе с итогом: по прежнему номеру ищется созданное', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate({ target: { kind: 'recipe', recipeId: 'team' } });
    // Хост остановился, когда комната уже создана, а карточка ещё не взята.
    const update = w.store.update.bind(w.store);
    w.store.update = (id, patch, expect) => {
      const done = update(id, patch, expect);
      if (patch.runRef != null) throw new Error('the host stopped');
      return done;
    };
    await host.tick();
    w.store.update = update;
    const members = async () => (await w.map()).sessions.filter((one) => one.recipeStart !== undefined).map((one) => one.lifecycle);
    expect(await members()).toEqual(['pending', 'pending']);

    const next = hostOf(w);
    next.hooks.readMap = () => { throw new Error('database is locked'); };
    await next.dispatcher.recover();
    for (let i = 0; i <= BOARD_READ_FAILURES_MAX; i += 1) await next.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'returning', attempts: 1 });
    next.hooks.readMap = () => undefined;
    await next.dispatcher.tick();
    expect(await members()).toEqual(['closed', 'closed']);
    expect(w.store.get(row.id)!.attempts).toBeLessThanOrEqual(1);
    expect(['waiting', 'starting', 'running']).toContain(w.store.get(row.id)!.state);
  });
});

describe('старт с неизвестным исходом', () => {
  const lost = (): never => { throw new Error('the answer was lost'); };

  it('запускатель создал сессию и упал до записи связи — та же сессия привязана, старт один', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.created = lost;
    const row = await host.delegate();
    await host.tick();
    await host.tick();
    expect(host.sessions.create).toHaveBeenCalledTimes(1);
    expect(w.starts()).toBe(1);
    expect(w.store.get(row.id)).toMatchObject({ state: 'running', attempts: 1, runRef: `${w.workId}/s-01` });
    expect(w.run()).toMatchObject({ id: row.taskRunId, owner: `${w.workId}/s-01` });
    expect((await w.map()).sessions).toMatchObject([{ lifecycle: 'active' }]);
  });

  it('карта не читается — пауза с причиной и резервом, в том числе после перезапуска; прочиталась — привязка, старт один', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.created = () => {
      host.hooks.readMap = () => { throw new Error('database is locked'); };
      lost();
    };
    const row = await host.delegate();
    for (let i = 0; i <= BOARD_READ_FAILURES_MAX; i += 1) await host.tick();
    const paused = { state: 'needs-you', reason: 'start-failed', runRef: null, attempts: 1 };
    expect(w.store.get(row.id)).toMatchObject({ ...paused, detail: expect.stringContaining('cannot confirm') });
    expect(w.run()).toMatchObject({ id: row.taskRunId, state: 'queued' });
    await expect(host.delegate({ trigger: 'run' })).rejects.toMatchObject({ code: 'conflict' });
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject(paused);

    const next = hostOf(w);
    await next.dispatcher.recover();
    await next.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'running', runRef: `${w.workId}/s-01` });
    expect(w.starts()).toBe(1);
    expect(host.sessions.create.mock.calls.length + next.sessions.create.mock.calls.length).toBe(1);
  });

  it('под ключом старта две сессии — пауза без третьей; закрылись обе — старт доказанно не состоялся, резерв тот же', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.created = lost;
    const create = host.sessions.create.getMockImplementation()!;
    host.sessions.create.mockImplementationOnce(async (input) => {
      await create(input).catch(() => undefined);
      return create(input);
    });
    const row = await host.delegate();
    for (let i = 0; i < 6; i += 1) await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'needs-you', runRef: null });
    expect((await w.map()).sessions).toHaveLength(2);
    expect(w.starts()).toBe(1);
    // Правка карточки паузу не снимает.
    host.dispatcher.cardChanged(w.projectPath, w.task.number);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.store.get(row.id)?.state).toBe('needs-you');

    await updateMap(w.projectPath, w.workId, (map) => { for (const one of map.sessions) transitionSession(map, one.id, 'closed'); });
    await host.dispatcher.tick();
    expect(w.store.get(row.id)?.state).toMatch(/waiting|running/);
    expect(w.run()?.id).toBe(row.taskRunId);
  });

  it('паузу снимает только человек: отмена освобождает карточку, «Keep waiting» сверяет сразу', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.created = () => {
      host.hooks.readMap = () => { throw new Error('database is locked'); };
      lost();
    };
    const row = await host.delegate();
    for (let i = 0; i <= BOARD_READ_FAILURES_MAX; i += 1) await host.tick();
    expect(host.dispatcher.keepWaiting(row.id)).toMatchObject({ state: 'starting' });
    for (let i = 0; i <= BOARD_READ_FAILURES_MAX; i += 1) await host.tick();
    expect(w.store.get(row.id)?.state).toBe('needs-you');
    // Что успел создать старт, неизвестно: карточку освобождает закрытие, а не сама отмена.
    expect(host.dispatcher.cancel(row.id)).toMatchObject({ state: 'returning' });
    await host.tick();
    expect(w.run()).toMatchObject({ state: 'queued' });
    host.hooks.readMap = () => undefined;
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled' });
    expect(w.run()).toBeNull();
    expect((await w.map()).sessions).toMatchObject([{ lifecycle: 'closed' }]);
    expect(host.sessions.launch).not.toHaveBeenCalled();
  });
});

describe('отмена паузы', () => {
  it('убирает созданное сразу, не дожидаясь тика', async () => {
    const w = await world();
    const host = hostOf(w);
    host.hooks.created = () => {
      host.hooks.readMap = () => { throw new Error('database is locked'); };
      throw new Error('the answer was lost');
    };
    const row = await host.delegate();
    for (let i = 0; i <= BOARD_READ_FAILURES_MAX; i += 1) await host.tick();
    expect(w.store.get(row.id)?.state).toBe('needs-you');
    host.hooks.readMap = () => undefined;
    host.dispatcher.cancel(row.id);
    await vi.waitFor(() => { expect(w.store.get(row.id)?.state).toBe('cancelled'); });
    expect((await w.map()).sessions).toMatchObject([{ lifecycle: 'closed' }]);
    expect(w.run()).toBeNull();
  });
});

describe('агент own', () => {
  const branch = (task: Task, attempt = 1) => `agent/${task.number}-${attempt}`;
  async function working(w: World, host: ReturnType<typeof hostOf>) {
    const row = await host.delegate({ trigger: 'run' });
    await host.tick();
    const started = w.store.get(row.id)!;
    expect(started).toMatchObject({ state: 'running' });
    await fs.writeFile(path.join(started.copyPath!, 'fix.txt'), 'half done\n');
    const sessionId = started.runRef!.split('/')[1]!;
    return { row: started, ref: { projectPath: w.projectPath, workId: w.workId, sessionId } };
  }

  it('изменения уходят в ветку, карточка — не в Review, копия удалена', async () => {
    const w = await world();
    const host = hostOf(w, { mode: 'own' });
    const { row, ref } = await working(w, host);
    await host.sessions.close(ref);
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'session-closed', branch: branch(w.task), filesChanged: 1 });
    expect(await w.git('show', `${branch(w.task)}:fix.txt`)).toBe('half done');
    expect(w.current().column).toBe('backlog');
    expect(w.run()).toBeNull();
    await expect(fs.stat(path.join(w.copies, row.id))).rejects.toThrow('ENOENT');
  });

  it('сборка не удалась — копия остаётся и после тиков; следующий хост собирает её и только потом удаляет', async () => {
    const w = await world();
    const host = hostOf(w, { mode: 'own', ownCopy: { capture: async () => { throw new Error('disk is full'); } } });
    const { row, ref } = await working(w, host);
    await host.sessions.close(ref);
    await host.tick();
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', branch: null });
    expect(host.logs.join('\n')).toContain('disk is full');
    expect(await fs.readFile(path.join(row.copyPath!, 'fix.txt'), 'utf8')).toBe('half done\n');

    const capture = vi.fn(captureCopy);
    const next = hostOf(w, { mode: 'own', ownCopy: { capture } });
    await next.dispatcher.recover();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', branch: branch(w.task), filesChanged: 1 });
    await expect(fs.stat(path.join(w.copies, row.id))).rejects.toThrow('ENOENT');
  });

  it('сдал — карточку в Review переводит его назначение, оно остаётся за ним; повторный тик ничего не добавляет', async () => {
    const w = await world();
    const host = hostOf(w, { mode: 'own' });
    const { row, ref } = await working(w, host);
    await updateMap(w.projectPath, w.workId, (map) => { setResult(map, ref.sessionId, 'done'); });
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: branch(w.task) });
    expect(w.current().column).toBe('review');
    expect(w.events().filter((one) => one.kind === 'submitted')).toEqual([{ kind: 'submitted', run_id: row.taskRunId, data: null }]);
    await host.tick();
    expect(w.events().filter((one) => one.kind === 'submitted')).toHaveLength(1);
  });

  it('перенос в Backlog останавливает агента, изменения сначала уходят в ветку', async () => {
    const w = await world();
    const host = hostOf(w, { mode: 'own' });
    const { row } = await working(w, host);
    await host.move('backlog', { requires: ['confirm', 'stop-run'] });
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled', branch: branch(w.task), filesChanged: 1 });
    expect(await w.git('show', `${branch(w.task)}:fix.txt`)).toBe('half done');
    expect(w.run()).toBeNull();
    expect(w.current().column).toBe('backlog');
  });

  it('копию прошлой попытки, которую не собрали, следующая попытка не удаляет: она названа человеку и собирается после перезапуска', async () => {
    const w = await world();
    let broken = true;
    const capture = vi.fn<OwnCopyIo['capture']>(async (input) => {
      if (broken) throw new Error('disk is full');
      return captureCopy(input);
    });
    const host = hostOf(w, { mode: 'own', ownCopy: { capture } });
    const { row, ref } = await working(w, host);
    await host.sessions.close(ref);
    await host.tick();
    expect(host.notices).toContainEqual(expect.stringContaining(row.copyPath!));

    broken = false;
    await host.dispatcher.retry(row.id);
    await host.tick();
    const second = w.store.get(row.id)!;
    expect(second).toMatchObject({ state: 'running', attempts: 2 });
    await fs.writeFile(path.join(second.copyPath!, 'fix.txt'), 'complete\n');
    await updateMap(w.projectPath, w.workId, (map) => { setResult(map, second.runRef!.split('/')[1]!, 'done'); });
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: branch(w.task, 2) });
    expect(await fs.readFile(path.join(row.copyPath!, 'fix.txt'), 'utf8')).toBe('half done\n');
    await expect(fs.stat(second.copyPath!)).rejects.toThrow('ENOENT');

    // Собрать снова не вышло, а сама запись уже вычищена из истории: копия на месте, человеку напоминают.
    broken = true;
    w.db.prepare('DELETE FROM board_dispatch WHERE id = ?').run(row.id);
    await w.store.enqueue({ ...second, taskRunId: null, trigger: 'delegate', state: 'done', cardProjectPath: '/elsewhere' });
    w.db.prepare("UPDATE board_dispatch SET id = 'bd99'").run();
    const failing = hostOf(w, { mode: 'own', ownCopy: { capture } });
    await failing.dispatcher.recover();
    expect(failing.notices).toEqual([expect.stringContaining(row.copyPath!)]);
    expect(await fs.readFile(path.join(row.copyPath!, 'fix.txt'), 'utf8')).toBe('half done\n');

    broken = false;
    const next = hostOf(w, { mode: 'own', ownCopy: { capture } });
    await next.dispatcher.recover();
    expect(next.notices).toEqual([expect.stringContaining(branch(w.task))]);
    expect(await w.git('show', `${branch(w.task)}:fix.txt`)).toBe('half done');
    expect(await w.git('show', `${branch(w.task, 2)}:fix.txt`)).toBe('complete');
    await expect(fs.stat(path.join(w.copies, row.id))).rejects.toThrow('ENOENT');
  });
});

describe('перенос человеком', () => {
  const sessionsOf = async (w: World) => (await w.map()).sessions.map((one) => one.lifecycle);

  it('работающий запуск сначала останавливается; не остановился — карточка и назначение прежние, повтор доводит', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate();
    await host.tick();
    const run = w.run()!;
    await expect(host.move('backlog')).rejects.toMatchObject({ code: 'task-conflict' });
    expect(w.store.get(row.id)?.state).toBe('running');

    host.sessions.close.mockRejectedValueOnce(new Error('the process is stuck'));
    const move = { run: seenRun(w), requires: ['confirm', 'stop-run'] } as const;
    await expect(host.move('backlog', move)).rejects.toMatchObject({ code: 'conflict' });
    expect(w.run()).toEqual(run);
    expect(w.current().column).toBe('in-progress');
    await host.tick();
    expect(w.run()).toEqual(run);

    const commandId = 'move-1';
    const first = await host.move('backlog', move, commandId);
    expect(first).toMatchObject({ from: 'in-progress', task: { column: 'backlog' } });
    expect(await sessionsOf(w)).toEqual(['closed']);
    expect(w.store.get(row.id)?.state).toBe('cancelled');
    expect(w.run()).toBeNull();
    const closes = host.sessions.close.mock.calls.length;
    const version = w.current().version - 1;
    const orderVersion = readTaskList(w.db, w.projectId).orderVersions.backlog - 1;
    expect(await host.move('backlog', { ...move, orderVersion, version }, commandId)).toEqual(first);
    expect(host.sessions.close).toHaveBeenCalledTimes(closes);
  });

  it('подтверждение прежнего запуска не снимает другой, поставленный вместо него', async () => {
    const w = await world();
    const host = hostOf(w);
    const first = await host.delegate();
    const run = seenRun(w);
    const { version } = w.current();
    host.dispatcher.cancel(first.id);
    const second = await host.delegate({ model: 'other' });
    expect(w.current().version).toBe(version);
    await expect(host.move('done', { run, requires: ['confirm', 'stop-run'] })).rejects.toMatchObject({ code: 'task-conflict' });
    expect(w.store.get(second.id)).toMatchObject({ state: 'waiting' });
    expect(w.run()).toMatchObject({ id: second.taskRunId, generation: 2 });
    expect(w.current().column).toBe('backlog');
  });

  it('ждущий запуск снимается без сессии; посреди старта — отказ', async () => {
    const w = await world();
    const host = hostOf(w);
    const requires = ['confirm', 'stop-run'] as const;
    const waiting = await host.delegate();
    await host.move('done', { requires });
    expect(w.store.get(waiting.id)).toMatchObject({ state: 'cancelled' });
    expect(w.current()).toMatchObject({ column: 'done', closed: { kind: 'manual' } });
    await host.move('backlog');

    const row = await host.delegate();
    let refused: unknown;
    host.sessions.launch.mockImplementationOnce(async (ref) => {
      refused = await host.move('backlog', { requires }).catch((error: unknown) => error);
      await updateMap(ref.projectPath, ref.workId, (map) => { transitionSession(map, ref.sessionId, 'active'); });
      return 'started' as const;
    });
    await host.tick();
    expect(refused).toMatchObject({ code: 'conflict' });
    expect(w.store.get(row.id)?.state).toBe('running');
    expect(w.run()).toMatchObject({ id: row.taskRunId, state: 'working' });
  });

  it('команда рецепта останавливается целиком, её комната уходит в архив', async () => {
    const w = await world();
    const host = hostOf(w);
    const row = await host.delegate({ target: { kind: 'recipe', recipeId: 'team' } });
    await host.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'running', runRef: `${w.workId}/r-01` });
    await host.move('done', { requires: ['confirm', 'stop-run'] });
    expect(await sessionsOf(w)).toEqual(['closed', 'closed']);
    expect((await w.map()).rooms.every((room) => isRoomArchived(room))).toBe(true);
    expect(w.current()).toMatchObject({ column: 'done', closed: { kind: 'unaccepted' } });
    expect(w.run()).toBeNull();
  });

  it('карточка общей сессии: возврат доставляет замечание сразу, сессия живёт', async () => {
    const w = await world();
    const host = hostOf(w);
    const { owner } = await submitted(w);
    w.db.prepare("UPDATE task_events SET kind = 'submitted' WHERE to_column = 'review'").run();
    await host.move('in-progress', { requires: ['return-note'], note: 'Add the tests' });
    const letters = readLetters(w.projectPath, w.workId, { limit: 10 });
    expect(letters).toMatchObject([{ from: 'human', to: [owner.split('/')[1]], text: expect.stringContaining('Add the tests') }]);
    expect(w.run()).toMatchObject({ owner, round: 2 });
    expect(host.sessions.close).not.toHaveBeenCalled();
    await host.tick();
    expect(readLetters(w.projectPath, w.workId, { limit: 10 })).toHaveLength(1);
  });

  it('правило In progress стартует после подтверждённого переноса один раз, карточка остаётся в колонке', async () => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: 'in-progress' });
    await expect(host.move('in-progress')).rejects.toMatchObject({ code: 'task-conflict' });
    const before = w.current().version;
    const orderVersion = readTaskList(w.db, w.projectId).orderVersions['in-progress'];
    const again = () => host.dispatcher.moveTask({
      projectId: w.projectId, commandId: 'move-1', generation: 1, taskId: w.task.id, version: before, toColumn: 'in-progress', orderVersion, requires: ['start-rule'],
    });
    await Promise.all([again(), again()]);
    await again();
    const rows = w.store.listProject(w.projectPath);
    expect(rows).toMatchObject([{ trigger: 'rule:in-progress', state: 'waiting' }]);
    expect(w.current().column).toBe('in-progress');
    await host.tick();
    await again();
    expect(w.store.listProject(w.projectPath)).toMatchObject([{ id: rows[0]!.id, state: 'running' }]);
    expect(host.sessions.create).toHaveBeenCalledTimes(1);
    expect(w.run()).toMatchObject({ id: rows[0]!.taskRunId, state: 'working' });

    await host.move('backlog', { requires: ['confirm', 'stop-run'] });
    await again();
    expect(w.store.listProject(w.projectPath)).toHaveLength(1);
    await host.move('in-progress', { requires: ['start-rule'] });
    expect(w.store.listProject(w.projectPath)).toMatchObject([{ state: 'waiting' }, { id: rows[0]!.id, state: 'cancelled' }]);
  });

  it('отмена переноса снимает правило, пока идёт отсчёт, и сама ничего не запускает', async () => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: 'in-progress' });
    const undo = (moveCommandId: string) => host.dispatcher.undoMove({ projectId: w.projectId, commandId: w.command().commandId, generation: 1, moveCommandId });
    const seen: string[] = [];
    host.dispatcher.onChanged((_path, row) => { seen.push(row.state); });
    await host.move('in-progress', { requires: ['start-rule'] }, 'move-1');
    await undo('move-1');
    expect(w.current().column).toBe('backlog');
    expect(w.store.listProject(w.projectPath)).toMatchObject([{ trigger: 'rule:in-progress', state: 'cancelled', runRef: null }]);
    expect(seen.at(-1)).toBe('cancelled');
    expect(w.run()).toBeNull();
    await host.tick();
    expect(host.sessions.create).not.toHaveBeenCalled();

    // Отмена выхода из In progress возвращает карточку в колонку правила, но правило молчит.
    await host.move('done', {}, 'move-2');
    await undo('move-2');
    await host.move('in-progress', { requires: ['start-rule'] }, 'move-3');
    host.dispatcher.cancel(w.store.listProject(w.projectPath)[0]!.id);
    await host.move('backlog', {}, 'move-4');
    const count = w.store.listProject(w.projectPath).length;
    await undo('move-4');
    expect(w.current().column).toBe('in-progress');
    await host.tick();
    expect(w.store.listProject(w.projectPath)).toHaveLength(count);
    expect(host.sessions.create).not.toHaveBeenCalled();
  });

  it('набор: правило стартует на каждой карточке один раз, отмена снимает всю очередь', async () => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: 'in-progress' });
    const second = (await createTask(w.db, w.command(), { title: 'Second' })).task;
    const place = { toColumn: 'in-progress', orderVersion: readTaskList(w.db, w.projectId).orderVersions['in-progress'] } as const;
    const moves = [w.current(), second].map(({ id, version }) => ({ taskId: id, version, requires: ['start-rule'] as const }));
    const command = w.command();
    await expect(host.dispatcher.moveTasks(w.command(), [moves[0]!, { ...moves[1]!, requires: [] }], place)).rejects.toMatchObject({ code: 'task-conflict', number: second.number });
    expect(w.store.listProject(w.projectPath)).toEqual([]);
    const result = await host.dispatcher.moveTasks(command, moves, place);
    expect(await host.dispatcher.moveTasks(command, moves, place)).toEqual(result);
    const rows = () => w.store.listProject(w.projectPath).map((row) => [row.cardId, row.trigger, row.state]).sort();
    expect(rows()).toEqual([[w.task.number, 'rule:in-progress', 'waiting'], [second.number, 'rule:in-progress', 'waiting']]);
    const seen: [number | null, string][] = [];
    host.dispatcher.onChanged((_path, row) => { seen.push([row.cardId, row.state]); });
    await host.dispatcher.undoMoves(w.command(), command.commandId);
    expect(seen.sort()).toEqual([[w.task.number, 'cancelled'], [second.number, 'cancelled']]);
    expect(rows()).toEqual([[w.task.number, 'rule:in-progress', 'cancelled'], [second.number, 'rule:in-progress', 'cancelled']]);
    expect(readTaskList(w.db, w.projectId).tasks.map((task) => task.column)).toEqual(['backlog', 'backlog']);
    await host.tick();
    expect(host.sessions.create).not.toHaveBeenCalled();
  });

  it.each(['in-progress', 'review'] as const)('набор: правило %s не помещается в очередь работы — не переносится никто', async (column) => {
    const w = await world();
    const host = hostOf(w);
    w.schedule({ kind: 'column', columnKey: column });
    if (column === 'review') await host.move('in-progress');
    const second = (await createTask(w.db, w.command(), { title: 'Second' })).task;
    if (column === 'review') await moveTask(w.db, w.command(), { taskId: second.id, version: 1 }, { toColumn: 'in-progress', orderVersion: 1, nextTaskId: w.task.id }, { rule: false });
    const { tasks, orderVersions } = readTaskList(w.db, w.projectId);
    const move = () => host.dispatcher.moveTasks(w.command(), tasks.map(({ id, version }) => ({ taskId: id, version, ...(column === 'review' ? {} : { requires: ['start-rule'] as const }) })), { toColumn: column, orderVersion: orderVersions[column] });
    // Место есть только для одной.
    const waiting = vi.spyOn(w.store, 'waiting').mockReturnValue(BOARD_WAITING_MAX - 1);
    await expect(move()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Too many cards') });
    expect(readTaskList(w.db, w.projectId).tasks).toEqual(tasks);
    expect(w.store.listProject(w.projectPath)).toEqual([]);
    waiting.mockReturnValue(BOARD_WAITING_MAX - 2);
    await move();
    expect(w.store.listProject(w.projectPath).map((row) => row.trigger)).toEqual([`rule:${column}`, `rule:${column}`]);
    expect(host.notices).toEqual([]);
  });

  it('правило уже начало старт или человек поставил другого агента — отмены переноса нет', async () => {
    const w = await world();
    const host = hostOf(w);
    const rule = w.schedule({ kind: 'column', columnKey: 'in-progress' });
    const undo = (moveCommandId: string) => host.dispatcher.undoMove({ projectId: w.projectId, commandId: w.command().commandId, generation: 1, moveCommandId });
    await host.move('in-progress', { requires: ['start-rule'] }, 'move-1');
    let refused: unknown;
    host.sessions.create.mockImplementationOnce(async () => {
      refused = await undo('move-1').catch((error: unknown) => error);
      throw new Error('the provider failed');
    });
    await host.tick();
    expect(refused).toMatchObject({ code: 'task-conflict' });
    expect(w.current().column).toBe('in-progress');

    host.dispatcher.cancel(w.store.listProject(w.projectPath)[0]!.id);
    w.schedules.update(rule.id, { state: 'paused' });
    await host.move('backlog', {}, 'move-2');
    const row = await host.delegate();
    await expect(undo('move-2')).rejects.toMatchObject({ code: 'task-conflict' });
    expect(w.store.get(row.id)).toMatchObject({ state: 'waiting' });
    expect(w.current().column).toBe('backlog');
  });

  it('агент, ждавший ещё до переноса, остаётся в очереди; его старт начался — отмены нет', async () => {
    const w = await world();
    const host = hostOf(w);
    const undo = (moveCommandId: string) => host.dispatcher.undoMove({ projectId: w.projectId, commandId: w.command().commandId, generation: 1, moveCommandId });
    const row = await host.delegate();
    await host.move('in-progress', {}, 'move-1');
    await undo('move-1');
    expect(w.current().column).toBe('backlog');
    expect(w.store.get(row.id)).toMatchObject({ state: 'waiting' });
    await host.move('in-progress', {}, 'move-2');
    let refused: unknown;
    const create = host.sessions.create.getMockImplementation()!;
    host.sessions.create.mockImplementationOnce(async (input) => {
      refused = await undo('move-2').catch((error: unknown) => error);
      return create(input);
    });
    await host.tick();
    expect(refused).toMatchObject({ code: 'task-conflict' });
    expect(w.store.get(row.id)).toMatchObject({ state: 'running' });
  });

  it('карточку закрытой сессии освобождает тик, и её можно запустить прямо из In progress', async () => {
    const w = await world();
    const host = hostOf(w);
    const { owner } = await submitted(w);
    await moveTask(w.db, w.command(), { taskId: w.task.id, version: w.current().version },
      { toColumn: 'done', orderVersion: 0, run: seenRun(w), requires: ['confirm', 'withdraw'] }, { rule: false });
    await host.move('in-progress');
    await takeCard({ projectPath: w.projectPath, id: w.task.number, target: { projectPath: w.projectPath, workId: w.workId, sessionId: owner.split('/')[1]! }, commandId: 'take' });
    await host.sessions.close({ projectPath: w.projectPath, workId: w.workId, sessionId: owner.split('/')[1]! });
    expect(w.run()).not.toBeNull();
    await host.tick();
    expect(w.run()).toBeNull();
    expect(w.current().column).toBe('in-progress');
    const row = await host.delegate();
    await host.tick();
    expect(w.store.get(row.id)?.state).toBe('running');
    expect(w.current().column).toBe('in-progress');
  });
});
