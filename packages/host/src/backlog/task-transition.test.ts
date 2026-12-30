/** Перевод бэклога в базу и обратно на синтетических проектах: служба в своём процессе и настоящий хост с обрывом SIGKILL. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TASK_HUMAN, addRoom, addSession, closeWorkDb, createTask, createWork, flushDecisionJournal, flushPlanEffects, knownTaskProject, moveTask, readBoardItems, readMap, readOpenRun, readTaskBacklog, readTaskByNumber, readTaskList, readTaskProject,
  reservePlanEffects, reservePlanTasks, resolveProposal, setProposal, sharedProjectPaths, submitPlanItem, transitionSession, updateMap, workDb,
} from '@parley/core';
import { FLOW_TASKS_FEATURE, taskTransitionCheck, taskTransitionRunResult, taskTransitionState } from '@parley/protocol';
import type { TaskTransitionMethodResults } from '@parley/protocol';
import { connectRaw, hello, waitConnected, type RawMessage } from '../../test/helpers.js';
import { createDispatchStore } from '../board/dispatch-store.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import { hostPaths } from '../paths.js';
import { aliveDispatches, createTaskGate } from './task-migration.js';
import { createTaskTransitions, type TaskTransitionStep } from './task-transition.js';

let root = '';
let home = '';
let project = '';
let workId = '';
const FILES = ['backlog.md', 'board.json', 'backlog-suggestions.json', 'preferences.json'];
const file = (name: string): string => path.join(project, '.parley', name);
const read = (name: string): Promise<string | null> => readFile(file(name), 'utf8').catch(() => null);
const contents = async (): Promise<Record<string, string | null>> => Object.fromEntries(await Promise.all(FILES.map(async (name) => [name, await read(name)] as const)));
const T = (day: number): string => `2026-11-0${day}T10:00:00.123Z`;

beforeEach(async () => {
  root = await realpath(await mkdtemp('/private/tmp/tt-'));
  [home, project] = [path.join(root, 'h'), path.join(root, 'project')];
  vi.stubEnv('PARLEY_HOME', home);
  await mkdir(path.join(project, '.parley'), { recursive: true });
  expect((await sharedProjectPaths(project)).context.projectPath).toBe(project);
  workId = (await createWork(project, { title: 'Work' })).work.id;
  await updateMap(project, workId, (map) => {
    for (const label of ['Sleeping', 'Closed']) addSession(map, { provider: 'claude', label, task: '' });
    transitionSession(map, 's-01', 'active'); transitionSession(map, 's-01', 'sleeping');
    transitionSession(map, 's-02', 'closed');
  });
  await writeFile(file('backlog.md'), ['# Backlog', 'Intro', '- [ ] First <!-- b-001 · by: s-07 -->', '  Details', `- [ ] Taken <!-- b-002 · taken: ${workId}/s-01 -->`,
    `- [ ] Handed in <!-- b-003 · taken: ${workId}/s-02 -->`, '- [x] Closed <!-- b-004 · done: 2026-11-03 -->', '- [ ] No number', ''].join('\n'));
  await writeFile(file('board.json'), JSON.stringify({ version: 1, items: { 'b-002': { created: T(1), sent: T(2) }, 'b-003': { created: T(1), sent: T(2), review: T(3) } } }));
  await writeFile(file('backlog-suggestions.json'), JSON.stringify({ version: 1, backlogSeq: 4, suggestionSeq: 1, operations: [], suggestions: [
    { id: 'sg-01', kind: 'idea', title: 'Idea', details: 'Text', why: 'Why', workId, sessionId: 's-01', createdAt: T(1), status: 'pending' }] }));
  columnRule();
});
/** Действующее правило In progress: появление карточек в колонке при переводе — не повод его выполнить. */
function columnRule(): void {
  createScheduleStore(workDb()).insert({
    id: 'sc-1', name: 'Rule', agent: 'reviewer', agentHash: 'hash', projectPath: project, task: 'Work', provider: 'claude', model: null, workId, kind: 'column', columnKey: 'in-progress',
    everyMinutes: 0, when: null, expiresDays: 7, state: 'active', pauseReason: null, startWithoutMe: false, maxMinutes: 10, failures: 0, nextDueAt: '', expiresAt: '', createdAt: T(1), updatedAt: T(1), sessionAccess: 'full',
  });
}
const hosts: ChildProcess[] = [];
afterEach(async () => {
  hosts.splice(0).forEach((host) => host.kill('SIGKILL'));
  closeWorkDb(); vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const mode = () => knownTaskProject(workDb(), project)!.mode;
const states = () => workDb().prepare('SELECT kind, state FROM task_transfers ORDER BY rowid').all();
/** Ничего не запускалось и не рассылалось. */
const effects = () => ['board_dispatch', 'board_dispatch_starts', 'task_outbox'].map((table) => Number(workDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!['n']));

describe('служба', () => {
  const service = (onStep?: (step: TaskTransitionStep) => void) => createTaskTransitions({ log: () => {}, ...(onStep ? { onStep } : {}),
    gate: createTaskGate({ holdsHostLock: async () => true, liveSessions: () => [], starting: () => false, dispatches: () => aliveDispatches(createDispatchStore(workDb())) }) });

  it('сверка называет всё до перехода и ничего не меняет; переход выполняет её один раз, возврат отдаёт те же карточки', async () => {
    const before = await contents();
    const steps: string[] = [];
    const { check, run, get } = service((step) => { steps.push(step); });
    const ready = taskTransitionCheck.parse(await check({ projectPath: project, to: 'db' }));
    expect(ready).toMatchObject({
      state: 'ready', to: 'db', cards: { total: 5, backlog: 2, 'in-progress': 1, review: 1, done: 1 }, suggestions: 1, files: [file('backlog-suggestions.json')], problems: [], blockers: [],
      inbox: { mode: 'files' },
    });
    expect(ready.notices.find((row) => row.code === 'number-assigned')).toEqual({ code: 'number-assigned', total: 1, cards: [{ number: 'b-005', title: 'No number' }] });
    expect(ready.notices.find((row) => row.code === 'owner-ended')).toEqual({ code: 'owner-ended', total: 1, cards: [{ number: 'b-003', title: 'Handed in' }] });
    expect((await check({ projectPath: project, to: 'db' })).checkId).toBe(ready.checkId);
    expect([await contents(), mode()]).toEqual([before, 'files']);

    const done = taskTransitionRunResult.parse(await run(ready.projectId, ready.checkId!));
    expect(done).toMatchObject({ state: 'done', receipt: { id: ready.checkId, to: 'db', cards: 5 } });
    expect(steps).toEqual(['drained', 'staged', 'marked', 'beforeCommit', 'committed', 'resumed']);
    const moved = await contents();
    expect({ ...moved, 'backlog-suggestions.json': null }).toEqual({ ...before, 'backlog-suggestions.json': null });
    expect(JSON.parse(moved['backlog-suggestions.json']!)).toMatchObject({ version: 2 });
    const version = readTaskBacklog(workDb(), ready.projectId).version;
    expect(await run(ready.projectId, ready.checkId!)).toEqual(done);
    expect(readTaskBacklog(workDb(), ready.projectId).version).toBe(version);
    expect((await check({ projectPath: project, to: 'db' })).state).toBe('current');
    expect(taskTransitionState.parse(await get(project))).toMatchObject({ mode: 'db', interrupted: null, external: [] });

    await createTask(workDb(), { projectId: ready.projectId, commandId: 'c-1', actor: TASK_HUMAN, generation: 1 }, { title: 'Born in the database', priority: 'high' });
    // Ручной Review без исполнителя в файле не выразить.
    const { task: card, seen } = { task: readTaskByNumber(workDb(), ready.projectId, 'b-001')!, seen: readTaskList(workDb(), ready.projectId) };
    await moveTask(workDb(), { projectId: ready.projectId, commandId: 'c-2', actor: TASK_HUMAN, generation: 1 }, { taskId: card.id, version: card.version },
      { toColumn: 'review', orderVersion: seen.orderVersions.review, nextTaskId: seen.tasks.find((task) => task.column === 'review')!.id }, { rule: false });
    const back = taskTransitionCheck.parse(await check({ projectPath: project, to: 'files' }));
    expect(back).toMatchObject({ state: 'blocked', problems: [{ code: 'column-without-owner', number: 'b-001' }], checkId: null });
    const agreed = await check({ projectPath: project, to: 'files', decisions: { ownerless: 'backlog' } });
    expect(agreed).toMatchObject({ state: 'ready', cards: { total: 6 }, suggestions: 1, notices: expect.arrayContaining([{ code: 'field-lost', field: 'priority', total: 1, cards: [{ number: 'b-006', title: 'Born in the database' }] }]) });
    expect(await run(ready.projectId, agreed.checkId!)).toMatchObject({ state: 'done', receipt: { to: 'files', cards: 6 } });
    expect((await readBoardItems(project)).items.map((row) => [row.id, row.state]).sort()).toEqual(
      [['b-001', 'backlog'], ['b-002', 'in-progress'], ['b-003', 'review'], ['b-004', 'done'], ['b-005', 'backlog'], ['b-006', 'backlog']]);
    // Квитанция первого перехода не меняется и после возврата.
    expect(await run(ready.projectId, ready.checkId!)).toEqual(done);
    expect(mode()).toBe('files');
    expect(effects()).toEqual([0, 0, 0]);
  });

  it('занятый проект не подтвердить; освободился — новая сверка разрешает переход', async () => {
    const { check } = service();
    await updateMap(project, workId, (map) => { transitionSession(map, 's-01', 'active'); });
    expect(await check({ projectPath: project, to: 'db' })).toMatchObject({ state: 'blocked', checkId: null, cards: { total: 5 }, blockers: [{ code: 'session-live', workId, sessionId: 's-01' }] });
    await updateMap(project, workId, (map) => { transitionSession(map, 's-01', 'sleeping'); });
    expect(await check({ projectPath: project, to: 'db' })).toMatchObject({ state: 'ready', blockers: [] });
  });

  it('после сверки изменился файл или исполнитель, номер сверки чужой — отказ со свежей сверкой, проект прежний', async () => {
    const { check, run } = service();
    const { projectId, checkId } = await check({ projectPath: project, to: 'db' });
    await writeFile(file('backlog.md'), (await read('backlog.md'))!.replace('First', 'Edited'));
    const refused = await run(projectId, checkId!);
    expect(refused).toMatchObject({ state: 'refused', check: { state: 'ready' } });
    const next = (refused as { check: { checkId: string } }).check.checkId;
    expect(next).not.toBe(checkId);
    await updateMap(project, workId, (map) => { transitionSession(map, 's-01', 'closed'); });
    expect(await run(projectId, next)).toMatchObject({ state: 'refused', check: { state: 'ready', notices: expect.arrayContaining([expect.objectContaining({ code: 'owner-ended', total: 2 })]) } });
    expect(await run(projectId, 'unknown')).toMatchObject({ state: 'refused' });
    expect([mode(), JSON.parse((await read('backlog-suggestions.json'))!).version]).toEqual(['files', 1]);
  });

  it.each(['staged', 'marked', 'beforeCommit'] as const)('ошибка на шаге %s возвращает прежние файлы и открывает проект', async (at) => {
    const before = await contents();
    const { check, run } = service((step) => { if (step === at) throw new Error('boom'); });
    const { projectId, checkId } = await check({ projectPath: project, to: 'db' });
    await expect(run(projectId, checkId!)).rejects.toThrow('boom');
    expect([await contents(), mode(), states()]).toEqual([before, 'files', [{ kind: 'import', state: 'staged' }]]);
    expect(await check({ projectPath: project, to: 'db' })).toMatchObject({ state: 'ready', checkId });
  });

  it('правка карточек извне посреди перехода прерывает его и остаётся на месте', async () => {
    const edited = `${await read('backlog.md')}- [ ] From an editor\n`;
    const { check, run } = service((step) => { if (step === 'marked') void writeFile(file('backlog.md'), edited); });
    const { projectId, checkId } = await check({ projectPath: project, to: 'db' });
    const result = await run(projectId, checkId!);
    expect(result).toMatchObject({ state: 'refused', check: { state: 'ready', cards: { total: 6 } } });
    expect([await read('backlog.md'), mode(), JSON.parse((await read('backlog-suggestions.json'))!).version]).toEqual([edited, 'files', 1]);
  });

  it('сдача и возврат прежней сборкой, правка Markdown и потеря метки видны с номером и ничего не меняют в задачах', async () => {
    const { check, run, get } = service();
    const { projectId, checkId } = await check({ projectPath: project, to: 'db' });
    await run(projectId, checkId!);
    const version = readTaskBacklog(workDb(), projectId).version;
    const meta = JSON.parse((await read('board.json'))!) as { items: Record<string, Record<string, string>> };
    meta.items['b-002']!['review'] = T(5);
    delete meta.items['b-003']!['review'];
    await writeFile(file('board.json'), JSON.stringify(meta));
    await writeFile(file('backlog.md'), (await read('backlog.md'))!.replace('- [ ] First', '- [x] First'));
    const { external } = taskTransitionState.parse(await get(project));
    expect(external.map(({ kind, number, title }) => [kind, number, title])).toEqual([['submitted', 'b-002', 'Taken'], ['returned', 'b-003', 'Handed in'], ['edited', 'b-001', 'First']]);
    await writeFile(file('backlog-suggestions.json'), '{"version":1}');
    await writeFile(file('board.json'), 'broken');
    expect((await get(project)).external.map(({ kind, number }) => [kind, number])).toEqual([['guard-lost', null], ['edited', null], ['edited', 'b-001']]);
    expect(readTaskBacklog(workDb(), projectId).version).toBe(version);
    expect(effects()).toEqual([0, 0, 0]);
    // Вернуться к файлам поверх правки можно только с разрешением на каждый файл.
    const back = await check({ projectPath: project, to: 'files', decisions: { ownerless: 'backlog' } });
    expect(back.problems.map(({ code }) => code)).toEqual(['source-changed', 'source-changed', 'source-changed']);
    const replace = Object.fromEntries(back.problems.map((row) => [row.path!, row.detail!]));
    const edited = await read('backlog.md');
    const ready = await check({ projectPath: project, to: 'files', decisions: { ownerless: 'backlog', replace } });
    expect(ready).toMatchObject({ state: 'ready' });
    // Человек заранее видит, где останется его правка; после возврата она там и лежит.
    const saved = ready.copies!.find((row) => row.path === file('backlog.md'))!.saved;
    await expect(readFile(saved, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await run(projectId, ready.checkId!)).toMatchObject({ state: 'done' });
    expect(await readFile(saved, 'utf8')).toBe(edited);
  });
});

describe('перевод всех проектов хостом', () => {
  const lines: string[] = [];
  const service = () => createTaskTransitions({ log: (line) => { lines.push(line); },
    gate: createTaskGate({ holdsHostLock: async () => true, liveSessions: () => [], starting: () => false, dispatches: () => [] }) });
  beforeEach(() => { lines.length = 0; });

  it('испорченный, пропавший и занятый проекты остаются как были и не мешают остальным; повтор ничего не меняет', async () => {
    const [broken, busy] = [path.join(root, 'broken'), path.join(root, 'busy')];
    for (const dir of [broken, busy]) {
      await mkdir(path.join(dir, '.parley'), { recursive: true });
      await writeFile(path.join(dir, '.parley', 'backlog.md'), '- [ ] One <!-- b-001 -->\n');
    }
    await writeFile(path.join(broken, '.parley', 'backlog.md'), '- [ ] One <!-- b-001 -->\n- [ ] Twin <!-- b-001 -->\n');
    const work = (await createWork(busy, { title: 'Busy' })).work.id;
    await updateMap(busy, work, (map) => { addSession(map, { provider: 'claude', label: 'Live', task: '' }); transitionSession(map, 's-01', 'active'); });
    const all = [path.join(root, 'gone'), broken, busy, project];
    await service().moveToDb(all);

    const modeOf = (dir: string) => knownTaskProject(workDb(), dir)?.mode;
    expect([broken, busy, project].map(modeOf)).toEqual(['files', 'files', 'db']);
    expect(await readFile(path.join(broken, '.parley', 'backlog.md'), 'utf8')).toContain('Twin');
    expect(readTaskBacklog(workDb(), knownTaskProject(workDb(), project)!.id)).toMatchObject({ items: { length: 5 }, suggestions: [{ id: 'sg-01' }] });
    expect(lines).toEqual([expect.stringContaining('gone'), expect.stringContaining('number-duplicate'), expect.stringContaining('session-live')]);

    const before = states();
    await updateMap(busy, work, (map) => { transitionSession(map, 's-01', 'sleeping'); });
    await service().moveToDb(all);
    expect([broken, busy, project].map(modeOf)).toEqual(['files', 'db', 'db']);
    expect(states().filter((row) => row['state'] === 'active')).toHaveLength(before.filter((row) => row['state'] === 'active').length + 1);
  });

  it('карточку удалили из файла мимо Parley: проект переводится без вопроса, номер не выдаётся снова', async () => {
    await writeFile(file('board.json'), JSON.stringify({ version: 1, items: { 'b-009': { created: T(1) } } }));
    await service().moveToDb([project]);
    const { id } = knownTaskProject(workDb(), project)!;
    expect([mode(), readTaskBacklog(workDb(), id).items.map((row) => row.id).sort()]).toEqual(['db', ['b-001', 'b-002', 'b-003', 'b-004', 'b-010']]);
    expect(readTaskBacklog(workDb(), id).suggestions).toHaveLength(1);
  });

  it('проект, который раньше вернули в файлы, переводится снова с теми же карточками', async () => {
    const { check, run, moveToDb } = service();
    await moveToDb([project]);
    const back = await check({ projectPath: project, to: 'files', decisions: { ownerless: 'backlog' } });
    expect(await run(back.projectId, back.checkId!)).toMatchObject({ state: 'done' });
    expect(mode()).toBe('files');
    await moveToDb([project]);
    expect([mode(), readTaskBacklog(workDb(), back.projectId).items.length]).toEqual(['db', 5]);
  });
});

describe('настоящий хост и SIGKILL', () => {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const script = fileURLToPath(new URL('../../test/task-transition-host.ts', import.meta.url));
  /** Окружение сеанса с настоящим домом сюда не попадает. */
  function launch(stopAt: string) {
    closeWorkDb();
    const host = spawn(process.execPath, ['--import', tsx, script, home, stopAt], { stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: '/usr/bin:/bin', HOME: root, PARLEY_HOME: home, HARNAS_HOME: home, TMPDIR: root } });
    hosts.push(host);
    return { host, exited: new Promise<string | null>((resolve) => host.once('exit', (_code, signal) => resolve(signal))) };
  }
  /** Хост гибнет посреди перевода, который начал сам на старте. */
  const crash = async (at: string): Promise<void> => expect(await launch(at).exited).toBe('SIGKILL');
  async function boot(stopAt = '') {
    const { host, exited } = launch(stopAt);
    await new Promise<void>((resolve, reject) => { host.stdout!.once('data', () => resolve()); void exited.then(() => reject(new Error('the host did not start'))); });
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    await hello(client, (await readFile(hostPaths(home).token, 'utf8')).trim(), { client: 'desktop', features: [FLOW_TASKS_FEATURE] });
    let id = 10;
    const call = async <M extends keyof TaskTransitionMethodResults>(method: M, params: object): Promise<TaskTransitionMethodResults[M]> => {
      const wanted = ++id;
      client.send({ id: wanted, method, params });
      let answer: RawMessage;
      do answer = await client.next(); while (answer.id !== wanted);
      if (answer.error) throw new Error(JSON.stringify(answer.error));
      return answer.result as TaskTransitionMethodResults[M];
    };
    return { call, exited, stop: async () => { client.socket.destroy(); host.kill('SIGKILL'); await exited; },
      /** Просит о переходе, посреди которого хост погибнет. */
      doomed: async (projectId: string, checkId: string) => {
        client.socket.on('error', () => {});
        client.send({ id: ++id, method: 'tasks.transition.run', params: { projectId, checkId } });
        expect(await exited).toBe('SIGKILL');
        client.socket.destroy();
      } };
  }

  it.each(['drained', 'staged', 'marked', 'beforeCommit', 'committed', 'resumed'] as const)('старт переводит проект сам; обрыв на шаге %s: следующий старт заканчивает перевод без потерь и повторов', async (at) => {
    await crash(at);
    const { id: checkId, projectId } = workDb().prepare('SELECT id, project_id AS projectId FROM task_transfers ORDER BY rowid').get() as { id: string; projectId: string };

    const second = await boot();
    expect(await second.call('tasks.transition.get', { projectPath: project })).toMatchObject({ mode: 'db', interrupted: null, external: [], inbox: { mode: 'db' } });
    // Повтор той же команды возвращает квитанцию перевода, который закончил старт.
    expect(await second.call('tasks.transition.run', { projectId, checkId })).toMatchObject({ state: 'done', receipt: { id: checkId, cards: 5 } });
    await second.stop();
    // Проект и «Входящие» переведены по одному разу.
    expect(states()).toEqual([{ kind: 'import', state: 'active' }, { kind: 'import', state: 'active' }]);
    expect(JSON.parse((await read('backlog-suggestions.json'))!)).toMatchObject({ version: 2 });
    expect(readTaskBacklog(workDb(), projectId).items.map((row) => row.id).sort()).toEqual(['b-001', 'b-002', 'b-003', 'b-004', 'b-005']);
    expect(effects()).toEqual([0, 0, 0]);
  }, 60_000);

  it.each(['pending', 'conflict'] as const)('карточку отозвали у плана, пункт завершили (намерение %s): два запуска хоста — и проект возвращается в файлы', async (left) => {
    const ready = await createTaskTransitions({ log: () => {}, gate: createTaskGate({ holdsHostLock: async () => true, liveSessions: () => [], starting: () => false, dispatches: () => [] }) });
    const { projectId, checkId } = await ready.check({ projectPath: project, to: 'db' });
    expect(await ready.run(projectId, checkId!)).toMatchObject({ state: 'done' });
    const db = workDb();
    const now = new Date().toISOString();
    const card = () => readTaskByNumber(workDb(), projectId, 'b-001')!;
    await updateMap(project, workId, (map, letters) => {
      addSession(map, { provider: 'claude', label: 'Owner', task: '' });
      addRoom(map, { title: 'Plan', creator: 'human', members: ['s-01', 's-03'], lead: 's-01', mode: 'checklist' }, now);
      const draft = { mode: 'checklist' as const, goal: 'Done', backlog: ['b-001'], items: [{ id: 1, title: 'Item', owner: 's-03', scope: 'src' }] };
      const made = setProposal(map, 'r-01', 's-01', 'Decision', now, { plan: draft });
      resolveProposal(map, letters, 'r-01', made.proposalId, 'accept', { rev: made.rev, planId: 'pl-01', planRev: 0 }, now);
      reservePlanTasks(db, readTaskProject(db, projectId), { projectPath: project, workId, plan: map.plans![0]! });
    });
    const { orderVersions, tasks } = readTaskList(db, projectId);
    await moveTask(db, { projectId, commandId: 'back', actor: TASK_HUMAN, generation: readTaskProject(db, projectId).generation }, { taskId: card().id, version: card().version },
      { toColumn: 'backlog', orderVersion: orderVersions.backlog, nextTaskId: tasks.find((row) => row.column === 'backlog')?.id, requires: ['confirm', 'withdraw'], run: readOpenRun(db, card().id) }, { rule: false });
    await updateMap(project, workId, (map, letters) => {
      submitPlanItem(map, letters, 'pl-01', 0, 1, 's-03', { text: 'Measured', artifacts: [] }, now);
      reservePlanEffects(map, letters, 20, now);
    });
    if (left === 'conflict') {
      // Так работу оставляла прежняя сборка: всё прочее записано, ждать нечего.
      await flushPlanEffects(project, workId);
      await flushDecisionJournal(project, workId);
      await updateMap(project, workId, (map) => {
        expect([...map.planExports!, ...map.decisionExports!].map((row) => row.status)).not.toContain('pending');
        Object.assign(map.planBacklogIntents![0]!, { status: 'conflict', code: 'backlog-conflict' });
      });
    }
    const files = { projectPath: project, to: 'files', decisions: { ownerless: 'backlog' } };
    for (let start = 0; start < 2; start += 1) {
      const host = await boot();
      await vi.waitFor(async () => expect(await host.call('tasks.transition.check', files)).toMatchObject({ state: 'ready', blockers: [] }), { timeout: 15_000, interval: 200 });
      await host.stop();
    }
    expect((await readMap(project, workId)).planBacklogIntents).toMatchObject([{ backlogId: 'b-001', status: 'withdrawn' }]);
    expect(card()).toMatchObject({ column: 'backlog', closed: null });
  }, 60_000);

  it('чужая запись поверх метки держит проект закрытым, пока человек её не уберёт', async () => {
    const before = await contents();
    await crash('marked');
    const { id: checkId, projectId } = workDb().prepare('SELECT id, project_id AS projectId FROM task_transfers ORDER BY rowid').get() as { id: string; projectId: string };
    const foreign = '{"version":1,"backlogSeq":9,"suggestionSeq":1,"operations":[],"suggestions":[]}';
    await writeFile(file('backlog-suggestions.json'), foreign);

    const second = await boot();
    const { interrupted, mode: now } = await second.call('tasks.transition.get', { projectPath: project });
    expect([now, interrupted]).toMatchObject(['files', { to: 'db', checkId, problems: [{ code: 'source-changed', path: file('backlog-suggestions.json') }] }]);
    expect(await readFile(interrupted!.problems[0]!.saved!, 'utf8')).toBe(before['backlog-suggestions.json']);
    expect(await read('backlog-suggestions.json')).toBe(foreign);
    await expect(second.call('backlog.add' as never, { projectPath: project, title: 'Late' })).rejects.toThrow('task-project-moving');
    await rm(file('backlog-suggestions.json'));
    expect(await second.call('tasks.transition.run', { projectId, checkId })).toMatchObject({ state: 'refused', check: { state: 'ready', checkId } });
    expect(await contents()).toEqual(before);
    await second.call('backlog.add' as never, { projectPath: project, title: 'Allowed again' });
    await second.stop();
  }, 60_000);

  it('возврат оборвался после замены последнего файла, прежняя сборка дописала карточку: запись цела и показана', async () => {
    const first = await boot('suggestions');
    const ready = await first.call('tasks.transition.get', { projectPath: project });
    expect(ready.mode).toBe('db');
    const back = await first.call('tasks.transition.check', { projectPath: project, to: 'files', decisions: { ownerless: 'backlog' } });
    await first.doomed(ready.projectId, back.checkId!);
    // Метки уже нет, а проект ещё в базе: 0.48 пишет в файл как прежде.
    const written = `${await read('backlog.md')}- [ ] Written by the old build <!-- b-006 -->\n`;
    await writeFile(file('backlog.md'), written);

    const second = await boot();
    const { mode: now, interrupted } = await second.call('tasks.transition.get', { projectPath: project });
    expect([now, interrupted]).toMatchObject(['db', { to: 'files', checkId: back.checkId, problems: [{ code: 'source-changed', path: file('backlog.md') }] }]);
    expect(await read('backlog.md')).toBe(written);
    expect(await readFile(interrupted!.problems[0]!.saved!, 'utf8')).toContain('First');
    await expect(second.call('tasks.create' as never, { projectId: ready.projectId, commandId: 'c-9', title: 'Late' })).rejects.toThrow('task-project-moving');
    // Человек убрал правку в сторону: тот же переход заканчивается.
    await rm(file('backlog.md'));
    expect(await second.call('tasks.transition.run', { projectId: ready.projectId, checkId: back.checkId! })).toMatchObject({ state: 'done', receipt: { to: 'files' } });
    await second.stop();
    expect([mode(), (await readBoardItems(project)).items.length]).toEqual(['files', 5]);
  }, 60_000);
});
