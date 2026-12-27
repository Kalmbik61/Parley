/** Агент ставит задачу команде (7.10б.1): кому можно, что даёт повтор и чего агент не может. База настоящая, движок — заглушка. */
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  acceptFlow, closeWorkDb, createTask, moveTask, openTaskProject, readFlowAttempts, readFlowProposal, readTaskBacklog, readTaskByNumber, reserveTaskRun, runTaskCommand, startFlow, stopFlow, workDb,
  type TaskCommand, type TeamTaskRequest, type WorkSession,
} from '@parley/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeHome, tempHome } from '../../test/helpers.js';
import { HostError } from '../errors.js';
import { createTeamTask } from './team-task.js';

let home = '';
let previousHome: string | undefined;
let project = '';
let projectId = '';
let key = 0;
let human: { text: string; at: string } | null;
let session: Partial<WorkSession> | undefined;
let status: string;
const AGENT = 'w-1/s-1';
const planParse = vi.fn();
const wake = vi.fn();
const cardChanged = vi.fn();
const warn = vi.fn();

const make = () => createTeamTask({
  db: workDb, engine: () => ({ planParse, wake }), dispatcher: () => ({ cardChanged }), humanRequests: { begin: () => async () => human }, log: { warn },
  map: () => ({ work: { status }, sessions: session === undefined ? [] : [session] }) as never,
});
const give = (request: TeamTaskRequest, callId = `call-${++key}`) => make()({ projectPath: project, workId: 'w-1', sessionId: 's-1' }, request, callId);
const command = (actor = 'human'): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor, generation: 1 });
const blue = { title: 'Blue button', details: 'Make it blue' };
const card = (number: string) => readTaskByNumber(workDb(), projectId, number)!;
const board = () => { const { items, suggestions } = readTaskBacklog(workDb(), projectId); return [items.map(({ id }) => id), suggestions.map(({ id }) => id)]; };
/** Разбор сдан: предложение ждёт Start. */
const ready = (taskId: string) => {
  const content = { title: 'Blue', route: 'change', criteria: [{ text: 'It is blue', author: 'team' }],
    stages: [{ stage: 'develop', agent: 'dev', spares: [], why: '', namedByHuman: false }] };
  workDb().prepare("UPDATE task_attempts SET state = 'finished', ended_at = created_at WHERE task_id = ?").run(taskId);
  workDb().prepare("UPDATE flow_proposals SET state = 'ready', content_json = ? WHERE task_id = ?").run(JSON.stringify(content), taskId);
};

beforeEach(async () => {
  previousHome = process.env['PARLEY_HOME'];
  closeWorkDb();
  home = await tempHome();
  process.env['PARLEY_HOME'] = home;
  await mkdir(path.join(home, 'project'));
  project = await realpath(path.join(home, 'project'));
  projectId = (await openTaskProject(workDb(), project)).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  human = { text: 'Give it to a team', at: new Date().toISOString() };
  session = { id: 's-1', provider: 'any', lifecycle: 'active' };
  status = 'active';
  for (const mock of [planParse, wake, cardChanged, warn]) mock.mockReset();
  planParse.mockImplementation(async () => ({ baseSha: 'sha-0', launch: { attemptId: `a-${++key}`, agent: 'lead', agentHash: null, provider: 'any', model: null, brief: 'Read it' } }));
});
afterEach(async () => {
  closeWorkDb();
  if (previousHome === undefined) delete process.env['PARLEY_HOME']; else process.env['PARLEY_HOME'] = previousHome;
  await removeHome(home);
});

it('просьба человека: новая задача от имени сессии у команды, карточка ждёт в Backlog', async () => {
  expect(await give(blue)).toMatchObject({ status: 'asked', id: 'b-001' });
  const task = card('b-001');
  expect(task).toMatchObject({ title: 'Blue button', description: 'Make it blue', author: 's-1', column: 'backlog' });
  expect(planParse).toHaveBeenCalledWith(project, task.id, null, { criteria: [], wishes: '' });
  expect(readFlowProposal(workDb(), task.id)).toMatchObject({ state: 'parsing' });
  expect(readFlowAttempts(workDb(), task.id)[0]!.input).toMatchObject({ created: false });
  expect(wake).toHaveBeenCalledWith(project);
  expect(cardChanged).toHaveBeenCalledWith(project, 'b-001');
});

it('повтор даёт одну задачу и один разбор: тем же вызовом, после перезапуска хоста и новым вызовом', async () => {
  const first = await give(blue, 'same');
  human = null;
  closeWorkDb();
  expect(await give(blue, 'same')).toEqual(first);
  human = { text: 'Again', at: '' };
  expect(await give(blue)).toMatchObject({ status: 'already', id: 'b-001' });
  expect(await give({ id: 'b-001' })).toMatchObject({ status: 'already', id: 'b-001' });
  ready(card('b-001').id);
  expect(await give({ id: 'b-001' })).toMatchObject({ status: 'already' });
  expect(board()).toEqual([['b-001'], []]);
  expect(readFlowAttempts(workDb(), card('b-001').id)).toHaveLength(1);
  expect(planParse).toHaveBeenCalledTimes(1);
});

it('два вызова сразу заводят одну задачу и один разбор', async () => {
  const answers = await Promise.allSettled([give(blue), give(blue)]);
  expect(answers.some((one) => one.status === 'fulfilled' && one.value.status === 'asked')).toBe(true);
  expect(board()).toEqual([['b-001'], []]);
  expect(readFlowAttempts(workDb(), card('b-001').id)).toHaveLength(1);
});

it('команда не взялась: причина у агента, карточка осталась, повтор продолжает с неё', async () => {
  planParse.mockRejectedValueOnce(new HostError('conflict', 'Sign in first.'));
  await expect(give(blue, 'same')).rejects.toThrow(/^unavailable: .*b-001: Sign in first\. /);
  expect(cardChanged).toHaveBeenCalledWith(project, 'b-001');
  expect(wake).not.toHaveBeenCalled();
  expect(await give(blue)).toMatchObject({ status: 'exists', id: 'b-001' });
  human = null;
  expect(await give(blue, 'same')).toMatchObject({ status: 'asked', id: 'b-001' });
  expect(board()).toEqual([['b-001'], []]);
});

it('просьба не подтверждена: новая остаётся предложением, готовую карточку команда не получает', async () => {
  human = null;
  expect(await give(blue, 'same')).toMatchObject({ status: 'suggested', id: 'sg-01' });
  human = { text: 'Late', at: '' };
  expect(await give(blue, 'same')).toMatchObject({ status: 'suggested', id: 'sg-01' });
  human = null;
  expect(await give(blue)).toMatchObject({ status: 'exists', id: 'sg-01' });
  await createTask(workDb(), command(), { title: 'Ready card' });
  await expect(give({ id: 'b-001' })).rejects.toThrow(/^forbidden: .*b-001/);
  expect(board()).toEqual([['b-001'], ['sg-01']]);
  expect(planParse).not.toHaveBeenCalled();
});

it('ждущая запуска, начатая и неизвестная карточки, проект в файлах — отказ', async () => {
  const { task } = await createTask(workDb(), command(), { title: 'Busy' });
  await runTaskCommand(workDb(), command(), { op: 'reserve' }, (tx) => { reserveTaskRun(workDb(), tx, task, 'human', { workProjectPath: null }); return {}; });
  await expect(give({ id: 'b-001' })).rejects.toThrow(/^conflict: /);
  workDb().prepare("UPDATE tasks SET board_column = 'in-progress' WHERE id = ?").run(task.id);
  await expect(give({ id: 'b-001' })).rejects.toThrow(/^conflict: /);
  await expect(give({ id: 'b-999' })).rejects.toThrow(/^not_found: /);
  workDb().prepare("UPDATE task_projects SET mode = 'files' WHERE id = ?").run(projectId);
  await expect(give(blue)).rejects.toThrow(/^unavailable: a team needs/);
  expect(planParse).not.toHaveBeenCalled();
});

it('этап команды, гость, закрытая и чужая сессии и остановленный Workspace задачу не ставят', async () => {
  const live = session!;
  for (const other of [{ ...live, origin: 'flow' }, { ...live, flowAttempt: 'a-1' }, { ...live, guest: { state: 'shared' } }, { ...live, lifecycle: 'closed' }, undefined]) {
    session = other as Partial<WorkSession> | undefined;
    await expect(give(blue)).rejects.toThrow(/^forbidden: /);
  }
  session = live;
  status = 'archived';
  await expect(give(blue)).rejects.toThrow(/^forbidden: /);
  expect(board()).toEqual([[], []]);
});

it('Start, приёмка, остановка и Done агенту закрыты', async () => {
  await give(blue);
  const { id: taskId } = card('b-001');
  ready(taskId);
  const at = () => ({ taskId, version: card('b-001').version });
  const start = { proposalVersion: readFlowProposal(workDb(), taskId)!.version, headSha: 'sha-0' };
  const forbidden = { code: 'task-forbidden' };
  await expect(startFlow(workDb(), command(AGENT), at(), start)).rejects.toMatchObject(forbidden);
  await expect(moveTask(workDb(), command(AGENT), at(), { toColumn: 'done' } as never)).rejects.toMatchObject(forbidden);
  const { run } = await startFlow(workDb(), command(), at(), start);
  await expect(acceptFlow(workDb(), command(AGENT), { taskId, runId: run.id, codeSha: 'sha-0', criteriaVersion: 1 })).rejects.toMatchObject(forbidden);
  await expect(stopFlow(workDb(), command(AGENT), run.id, 'done')).rejects.toMatchObject(forbidden);
  await expect(moveTask(workDb(), command(AGENT), at(), { toColumn: 'done' } as never)).rejects.toMatchObject(forbidden);
  expect(card('b-001').column).toBe('in-progress');
});

it('ход команды по id: что видит панель — без подтверждённой просьбы и ничего не меняя', async () => {
  await give(blue);
  human = null;
  expect(await give({ id: 'b-001' })).toMatchObject({ status: 'already', team: { state: 'parsing', reasons: [] } });
  const taskId = card('b-001').id;
  ready(taskId);
  expect(await give({ id: 'b-001' })).toMatchObject({ team: { state: 'ready', reasons: [] } });
  await startFlow(workDb(), command(), { taskId, version: card('b-001').version }, { proposalVersion: readFlowProposal(workDb(), taskId)!.version, headSha: 'sha-0' });
  expect((await give({ id: 'b-001' })).team).toEqual({ state: 'working', reasons: [] });
  expect(board()).toEqual([['b-001'], []]);
  expect(planParse).toHaveBeenCalledTimes(1);
});
