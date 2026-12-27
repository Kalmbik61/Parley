/** Методы команды через настоящий сокет: записи и база настоящие, движок (7.3г) — заглушка, его часть делают команды ядра. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TaskStoreError, acceptFlow, askFlow, beginFlowStage, closeWorkDb, createTask, createWorktree, finishFlowStage, finishFlowStop, keepFlowCopy, openTaskProject, plannedWorktree, publishFlow, readFlowAttempt, readFlowAttempts, readFlowCriteria,
  readFlowDecisions, readFlowRun, readFlowStep, readTask, readTaskProject, recordFlowAttempt, submitFlow, waitFlow, workDb,
} from '@parley/core';
import type { FlowProposalContent, FlowStage, FlowSubmit, TaskCommand } from '@parley/core';
import { FLOW_TASKS_FEATURE, taskFlowMethodSchemas } from '@parley/protocol';
import type { TaskFlowMethodName, TaskFlowMethodResults, TaskFlowView } from '@parley/protocol';
import { connectRaw, hello, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import { createHostContext } from '../context.js';
import type { AnyHandler } from '../context.js';
import { HostError } from '../errors.js';
import { DELIVERY_UNKNOWN, type FlowEngine } from '../flow/actions.js';
import { claimCopy } from '../flow/git.js';
import { hostText } from '../host-text.js';
import { hostPaths } from '../paths.js';
import { createHostServer } from '../server.js';
import { createTaskFlowHandlers } from './task-flow.js';

const HEAD = 'a'.repeat(40);
const DONE = 'b'.repeat(40);
const MOVED = 'c'.repeat(40);

let root: string;
let project: string;
let projectId: string;
let server: Server;
let key = 0;
let branch: string | null;
const clients: TestClient[] = [];
const cardChanged = vi.fn();
const engine = {
  wake: vi.fn<FlowEngine['wake']>(), planParse: vi.fn<FlowEngine['planParse']>(), startCheck: vi.fn<FlowEngine['startCheck']>(),
  candidates: vi.fn<FlowEngine['candidates']>(), stopProcess: vi.fn<FlowEngine['stopProcess']>(), removeCopy: vi.fn<FlowEngine['removeCopy']>(), branchHead: vi.fn<FlowEngine['branchHead']>(),
};
const handlers = createTaskFlowHandlers({ engine, dispatcher: { cardChanged } });

const system = (actor = 'system'): TaskCommand => ({ projectId, commandId: `s-${++key}`, actor, generation: 1 });
const command = (taskId: string) => ({ projectId, commandId: `c-${++key}`, taskId });
const card = (taskId: string) => readTask(workDb(), projectId, taskId)!;
const launch = (agent = 'parley:dev') => ({ attemptId: `a-${++key}`, agent, agentHash: null, provider: 'codex', model: 'm-1', brief: 'Do it' });
const content = (stages: FlowStage[] = ['develop', 'test', 'review']): FlowProposalContent => ({
  title: 'Goal', route: 'change', criteria: [{ text: 'Works', author: 'human' }],
  stages: stages.map((stage) => ({ stage, agent: 'parley:dev', spares: [], why: '', namedByHuman: false })),
});

beforeEach(async () => {
  root = await realpath(await mkdtemp('/private/tmp/pf-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  projectId = (await openTaskProject(workDb(), project)).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  branch = DONE;
  engine.planParse.mockImplementation(async () => ({ launch: launch('parley:lead'), baseSha: HEAD }));
  engine.startCheck.mockImplementation(async () => ({ headSha: HEAD, uncommitted: 2, problems: [] }));
  engine.candidates.mockImplementation(async () => [{ id: 'parley:dev', name: 'Developer', provider: 'claude', model: null, permissionMode: 'ask' }]);
  engine.stopProcess.mockImplementation(async (_path, attemptId) => { await recordFlowAttempt(workDb(), system(), attemptId, 'die', { reason: 'stopped by the person' }); });
  engine.branchHead.mockImplementation(async () => branch);
  const handle = createHostContext({ version: 'fixture', paths: hostPaths(root), locale: () => 'ru', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    onIdleChange: vi.fn(), registerShutdownHook: vi.fn(), requestShutdown: async () => {} });
  server = createHostServer({ context: handle.context, token: 'token', helloTimeoutMs: 1000, notificationHandlers: {},
    methodHandlers: handlers as unknown as Record<string, AnyHandler>, registerClient: handle.addClient, unregisterClient: (client) => { handle.removeClient(client); } });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(`${root}/s`, resolve); });
});
afterEach(async () => {
  clients.splice(0).forEach((client) => client.socket.destroy());
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeWorkDb();
  vi.unstubAllEnvs(); vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function window(features: string[] = [FLOW_TASKS_FEATURE], client = 'desktop') {
  const raw = connectRaw(`${root}/s`); clients.push(raw);
  await waitConnected(raw.socket);
  const greeting = (await hello(raw, 'token', { client, features })).result as { methods: string[] };
  const send = async (method: string, params: object): Promise<RawMessage> => {
    const id = ++key;
    raw.send({ id, method, params });
    for (;;) { const message = await raw.next(); if (message.id === id) return message; }
  };
  const call = async <M extends TaskFlowMethodName>(method: M, params: object): Promise<TaskFlowMethodResults[M]> => {
    const answer = await send(method, params);
    if (answer.error) throw new Error(JSON.stringify(answer.error));
    return answer.result as TaskFlowMethodResults[M];
  };
  return { greeting, send, call };
}
type Window = Awaited<ReturnType<typeof window>>;

// Что делает движок.
async function running(attemptId: string): Promise<string> {
  await recordFlowAttempt(workDb(), system(), attemptId, 'start', { workId: 'w-9', sessionId: attemptId, copyPath: `/copies/${attemptId}`, branch: attemptId });
  await recordFlowAttempt(workDb(), system(), attemptId, 'started', { turnId: 't-1' });
  return attemptId;
}
async function submit(attemptId: string, extra: Partial<FlowSubmit> = {}, codeSha?: string): Promise<void> {
  const { taskId, criteriaVersion } = readFlowAttempt(workDb(), attemptId)!;
  await submitFlow(workDb(), system(`w-9/${attemptId}`), { taskId, attemptId, criteriaVersion, summary: `Done ${attemptId}`, artifacts: [], ...extra });
  await finishFlowStage(workDb(), system(), attemptId, codeSha);
}
async function stage(runId: string, name: FlowStage): Promise<string> {
  return running((await beginFlowStage(workDb(), system(), { runId, stage: name, headSha: readFlowRun(workDb(), runId)!.headSha! }, launch())).attempt.id);
}
/** Карточка из новой задачи с готовым предложением. */
async function proposed({ call }: Window, stages?: FlowStage[]): Promise<TaskFlowView & { taskId: string }> {
  const { task } = await createTask(workDb(), system('human'), { title: 'please fix' });
  const intake = { criteria: ['Works'], wishes: 'Fast', created: true };
  const { proposal } = await call('tasks.flow.request', { ...command(task.id), version: 1, intake });
  await submit(await running(proposal!.attempt!.id), { output: content(stages) });
  return { ...await call('tasks.flow.get', { projectId, taskId: task.id }), taskId: task.id };
}
async function started(open: Window, stages?: FlowStage[]): Promise<{ taskId: string; runId: string }> {
  const { taskId, proposal } = await proposed(open, stages);
  const { run } = await open.call('tasks.flow.start', { ...command(taskId), version: card(taskId).version, proposalVersion: proposal!.version });
  return { taskId, runId: run!.id };
}
/** Проверенный результат в Review. */
async function reviewed(open: Window) {
  const { taskId, runId } = await started(open, ['develop', 'test']);
  await submit(await stage(runId, 'develop'), {}, DONE);
  const { criteria } = await open.call('tasks.flow.get', { projectId, taskId });
  await submit(await stage(runId, 'test'), { checks: criteria.map(({ id }) => ({ criterionId: id, verdict: 'pass' })) });
  await publishFlow(workDb(), system(), runId, { branch: 'flow/b-001', sha: DONE });
  return { taskId, seen: { runId, codeSha: DONE, criteriaVersion: card(taskId).criteriaVersion } };
}
const code = (value: string) => ({ data: { code: value } });

describe('предложение и Start', () => {
  it('запрос несёт условия и пожелания, повтор ключа нового разбора не заводит, разбор заново берёт прежние', async () => {
    const { call, send } = await window();
    const { task } = await createTask(workDb(), system('human'), { title: 'please fix' });
    const ask = { ...command(task.id), version: 1, intake: { criteria: ['Works'], wishes: 'Fast', created: true } };
    const first = await call('tasks.flow.request', ask);
    expect(first).toMatchObject({ projectId, run: null, attempts: [], result: null, proposal: { version: 1, state: 'parsing', content: null, attempt: { stage: 'parse', state: 'reserved', agent: 'parley:lead' } } });
    expect(await call('tasks.flow.request', ask)).toEqual(first);
    expect(engine.planParse.mock.calls).toEqual([[project, task.id, null, { criteria: ['Works'], wishes: 'Fast', chosen: undefined }]]);
    expect((await send('tasks.flow.request', { ...ask, commandId: 'other' })).error).toMatchObject(code('task-conflict'));

    const parse = await running(first.proposal!.attempt!.id);
    await askFlow(workDb(), system(`w-9/${parse}`), { taskId: task.id, attemptId: parse, text: 'Which?' });
    expect((await call('tasks.flow.get', { projectId, taskId: task.id })).questions).toMatchObject([{ attemptId: parse, text: 'Which?' }]);
    await recordFlowAttempt(workDb(), system(), parse, 'die');
    const again = await call('tasks.flow.request', { ...command(task.id), version: 1 });
    expect(again.questions).toEqual([]);
    expect(engine.planParse).toHaveBeenLastCalledWith(project, task.id, null, { criteria: ['Works'], wishes: 'Fast', chosen: undefined });
    expect(readFlowAttempt(workDb(), again.proposal!.attempt!.id)?.input).toEqual({ criteria: ['Works'], wishes: 'Fast', created: true });
    expect(engine.wake.mock.calls.at(-1)).toEqual([project]);
    expect(cardChanged.mock.calls.at(-1)).toEqual([project, task.number]);
  });

  it('агент не готов к разбору: причина человеку, следов в базе нет', async () => {
    const { send } = await window();
    const { task } = await createTask(workDb(), system('human'), { title: 'x' });
    engine.planParse.mockRejectedValue(new HostError('conflict', hostText('flowAgentLimit', { provider: 'Vendor' }), { code: 'flow-not-ready' }));
    expect((await send('tasks.flow.request', { ...command(task.id), version: 1 })).error).toMatchObject({ message: 'Vendor исчерпал лимит.', ...code('flow-not-ready') });
    expect(readFlowAttempts(workDb(), task.id)).toEqual([]);
    expect(engine.wake).not.toHaveBeenCalled();
  });

  it('правка по версии предложения; Start сверяет готовность, даёт название новой карточке и повторяется без второго запуска', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, proposal } = await proposed(open);
    const edited = await call('tasks.flow.edit', { ...command(taskId), version: proposal!.version, content: content(['develop']) });
    expect(edited.proposal).toMatchObject({ version: proposal!.version + 1, state: 'ready', content: content(['develop']) });
    expect((await send('tasks.flow.edit', { ...command(taskId), version: proposal!.version, content: content() })).error)
      .toMatchObject({ code: 'conflict', message: hostText('flowChanged').in('ru'), ...code('task-conflict') });
    expect((await send('tasks.flow.edit', { ...command(taskId), version: edited.proposal!.version, content: content([]) })).error).toMatchObject({ code: 'bad_request', ...code('flow-invalid') });

    const start = { ...command(taskId), version: card(taskId).version, proposalVersion: edited.proposal!.version };
    engine.startCheck.mockResolvedValueOnce({ headSha: HEAD, uncommitted: 0, problems: [{ stage: 'develop', text: hostText('flowAgentLimit', { provider: 'Vendor' }) }, { stage: null, text: 'no git' }] });
    expect((await send('tasks.flow.start', start)).error).toMatchObject({ code: 'conflict', message: 'Vendor исчерпал лимит.', data: { code: 'flow-not-ready', problems: [{ stage: 'develop' }, { stage: null }] } });
    expect(card(taskId)).toMatchObject({ column: 'backlog', title: 'please fix' });
    // Предложение успели сменить: готовность прежних этапов ничего не значит.
    engine.startCheck.mockClear();
    expect((await send('tasks.flow.start', { ...start, proposalVersion: 1 })).error).toMatchObject(code('task-conflict'));
    expect(engine.startCheck).not.toHaveBeenCalled();

    const begun = await call('tasks.flow.start', start);
    expect(engine.startCheck).toHaveBeenLastCalledWith(project, content(['develop']).stages);
    expect(begun).toMatchObject({ run: { state: 'working', headSha: HEAD, round: 1, releasedAt: null, stages: content(['develop']).stages }, criteria: [{ text: 'Works', author: 'human', removedAt: null }] });
    expect(card(taskId)).toMatchObject({ column: 'in-progress', title: 'Goal' });
    engine.startCheck.mockResolvedValue({ headSha: MOVED, uncommitted: 0, problems: [] });
    expect((await call('tasks.flow.start', start)).run).toEqual(begun.run);
    // Решения записаны человеком, а не тем, что прислало окно.
    expect(readFlowDecisions(workDb(), taskId).map(({ kind, actor }) => [kind, actor])).toEqual([['start', 'human']]);
  });

  it('готовая карточка хранит своё название; «Do it without a team» закрывает предложение', async () => {
    const { call } = await window();
    const { task } = await createTask(workDb(), system('human'), { title: 'Mine' });
    const { proposal } = await call('tasks.flow.request', { ...command(task.id), version: 1 });
    await submit(await running(proposal!.attempt!.id), { output: content() });
    await call('tasks.flow.start', { ...command(task.id), version: 1, proposalVersion: (await call('tasks.flow.get', { projectId, taskId: task.id })).proposal!.version });
    expect(card(task.id).title).toBe('Mine');
    const second = (await createTask(workDb(), system('human'), { title: 'Other' })).task;
    await call('tasks.flow.request', { ...command(second.id), version: 1 });
    expect((await call('tasks.flow.dismiss', { ...command(second.id), version: 1 })).proposal).toMatchObject({ state: 'dismissed' });
  });

  it('до Start видно, что мешает и сколько файлов не попадёт в копию: у проекта и у этапов предложения', async () => {
    const open = await window();
    const { taskId } = await proposed(open, ['develop']);
    engine.startCheck.mockImplementation(async (_path, stages) => ({ headSha: '', uncommitted: 3, problems: [{ stage: stages[0]?.stage ?? null, text: hostText('flowAgentLimit', { provider: 'Vendor' }) }, { stage: null, text: 'as is' }] }));
    const problems = (stage: string | null) => ({ uncommitted: 3, problems: [{ stage, text: 'Vendor исчерпал лимит.' }, { stage: null, text: 'as is' }] });
    expect(await open.call('tasks.flow.check', { projectId })).toEqual(problems(null));
    expect(await open.call('tasks.flow.check', { projectId, taskId })).toEqual(problems('develop'));
  });
});

describe('анализ', () => {
  const FINDINGS = { answer: 'Take the first', options: [{ title: 'First', text: 'Less work' }], disagreements: [], unknown: ['The price'] };
  async function speak(runId: string): Promise<void> {
    const step = readFlowStep(workDb(), runId);
    if (step?.kind !== 'stage') throw new Error('no stage');
    const { attempt } = await beginFlowStage(workDb(), system(), { runId, stage: step.stage, part: step.part, headSha: HEAD }, launch());
    await submit(await running(attempt.id), step.stage === 'findings' ? { output: FINDINGS } : {});
  }
  async function analysed(open: Window) {
    const { taskId, proposal } = await proposed(open);
    const edited = await open.call('tasks.flow.edit', { ...command(taskId), version: proposal!.version, content: { ...content(['discuss', 'discuss']), route: 'analysis' } });
    const { run } = await open.call('tasks.flow.start', { ...command(taskId), version: card(taskId).version, proposalVersion: edited.proposal!.version });
    return { taskId, runId: run!.id };
  }

  it('состояние несёт реплики по порядку, сколько их всего, вендоров и выводы; после «Implement» они остаются', async () => {
    const open = await window();
    const { taskId, runId } = await analysed(open);
    const get = () => open.call('tasks.flow.get', { projectId, taskId });
    expect(await get()).toMatchObject({ run: { route: 'analysis' }, discussion: null });
    await speak(runId);
    expect((await get()).discussion).toMatchObject({ runId, total: 3, remarks: [{ part: 'position:1', agent: 'parley:dev' }], findings: null });
    for (let i = 0; i < 3; i += 1) await speak(runId);
    const { discussion } = await get();
    expect(discussion).toMatchObject({ remarks: [{ part: 'position:1' }, { part: 'position:2' }, { part: 'reply:2' }], findings: FINDINGS });
    expect(discussion!.vendors).toHaveLength(1);

    const seen = { version: card(taskId).version, runId };
    const go = { ...command(taskId), ...seen, column: 'review', attemptId: discussion!.findings!.attemptId, option: 0, note: 'Today' };
    engine.planParse.mockRejectedValueOnce(new HostError('conflict', hostText('flowAgentLimit', { provider: 'Vendor' }), { code: 'flow-not-ready' }));
    expect((await open.send('tasks.flow.implement', go)).error).toMatchObject(code('flow-not-ready'));
    expect(card(taskId).column).toBe('review');
    const next = await open.call('tasks.flow.implement', go);
    expect(await open.call('tasks.flow.implement', go)).toEqual(next);
    const chosen = { attemptId: go.attemptId, option: 0, note: 'Today' };
    expect(engine.planParse).toHaveBeenLastCalledWith(project, taskId, null, { criteria: [], wishes: 'Fast', chosen });
    expect(next).toMatchObject({ proposal: { state: 'parsing' }, run: { id: runId, releasedAt: expect.any(String) }, discussion: { findings: FINDINGS } });
    expect(card(taskId)).toMatchObject({ column: 'backlog', closed: null });
    // Разбор сорвался: заново — по тем же выводам, а новый запрос человека их отменяет.
    await recordFlowAttempt(workDb(), system(), await running(next.proposal!.attempt!.id), 'die');
    const again = await open.call('tasks.flow.request', { ...command(taskId), version: card(taskId).version });
    expect(engine.planParse).toHaveBeenLastCalledWith(project, taskId, null, { criteria: [], wishes: 'Fast', chosen });
    expect(readFlowAttempt(workDb(), again.proposal!.attempt!.id)?.input).toMatchObject({ chosen });
  });

  it('обсуждение перед планом: счёт только по участникам, а новые условия после плана разговор не открывают', async () => {
    const open = await window();
    const { taskId, proposal } = await proposed(open);
    const edited = await open.call('tasks.flow.edit', { ...command(taskId), version: proposal!.version, content: { ...content(['discuss', 'discuss', 'plan', 'develop']), route: 'analysis-change' } });
    const { run } = await open.call('tasks.flow.start', { ...command(taskId), version: card(taskId).version, proposalVersion: edited.proposal!.version });
    const get = () => open.call('tasks.flow.get', { projectId, taskId });
    for (let i = 0; i < 4; i += 1) await speak(run!.id);
    expect(await get()).toMatchObject({ run: { state: 'working', route: 'analysis-change' }, discussion: { total: 3, findings: FINDINGS } });
    await speak(run!.id);
    const before = (await get()).discussion;
    const known = readFlowCriteria(workDb(), taskId).filter(({ removedAt }) => removedAt === null).map(({ id, text }) => ({ id, text }));
    await open.call('tasks.flow.criteria', { ...command(taskId), version: card(taskId).version, criteria: [...known, { text: 'And fast' }] });
    expect((await get()).discussion).toEqual(before);
    expect(readFlowStep(workDb(), run!.id)).toMatchObject({ stage: 'develop' });
  });

  it('прочитанный анализ закрывают без приёмки; устаревшая версия карточки не пройдёт', async () => {
    const open = await window();
    const { taskId, runId } = await analysed(open);
    for (let i = 0; i < 4; i += 1) await speak(runId);
    const version = card(taskId).version;
    expect((await open.send('tasks.flow.closeFindings', { ...command(taskId), version: version - 1, runId })).error).toMatchObject(code('task-conflict'));
    await open.call('tasks.flow.closeFindings', { ...command(taskId), version, runId });
    expect(card(taskId)).toMatchObject({ column: 'done', closed: { kind: 'analysis' } });
  });
});

describe('остановки', () => {
  it('причины возврата от тестов и рецензента видны по кругам, и пока новой разработки ещё нет', async () => {
    const open = await window();
    const { taskId, runId } = await started(open);
    const { criteria } = await open.call('tasks.flow.get', { projectId, taskId });
    const checks = (verdict: 'pass' | 'fail') => criteria.map(({ id }) => ({ criterionId: id, verdict, expected: 'blue', actual: verdict === 'fail' ? 'red' : 'blue' }));
    await submit(await stage(runId, 'develop'), {}, DONE);
    const test = await stage(runId, 'test');
    await submit(test, { checks: checks('fail') });
    const first = { round: 1, attemptId: test, stage: 'test', remarks: [`${criteria[0]!.text}: expected blue, got red`] };
    expect((await open.call('tasks.flow.get', { projectId, taskId })).returns).toEqual([first]);
    await submit(await stage(runId, 'develop'), {}, DONE);
    await submit(await stage(runId, 'test'), { checks: checks('pass') });
    const review = await stage(runId, 'review');
    await submit(review, { output: { verdict: 'changes', notes: ['Rename it'] } });
    expect((await open.call('tasks.flow.get', { projectId, taskId })).returns).toEqual([first, { round: 1, attemptId: review, stage: 'review', remarks: ['Rename it'] }]);
    // Ход по кругам: все попытки запуска без разбора, с частью и временем.
    const { runAttempts } = await open.call('tasks.flow.get', { projectId, taskId });
    expect(runAttempts.slice(0, 2)).toMatchObject([{ round: 1, stage: 'develop', part: '', state: 'finished' }, { id: test, round: 1, stage: 'test' }]);
    expect(runAttempts.map(({ stage }) => stage)).not.toContain('parse');
    expect(runAttempts[0]).toMatchObject({ startedAt: expect.any(String), endedAt: expect.any(String) });
  });

  it('состояние несёт этапы текущего круга с сессиями, вердикты, итог разработчика и агентов', async () => {
    const open = await window();
    const { taskId, runId } = await started(open);
    const develop = await stage(runId, 'develop');
    await submit(develop, {}, DONE);
    const test = await stage(runId, 'test');
    const view = await open.call('tasks.flow.get', { projectId, taskId });
    // Поставщик — свой у попытки (Codex): у агента с тех пор он мог смениться.
    expect(view.attempts).toEqual([
      { id: develop, stage: 'develop', part: '', state: 'finished', agent: 'parley:dev', vendor: 'Codex', model: 'm-1', copyPath: `/copies/${develop}`, workId: 'w-9', sessionId: develop, reason: null },
      { id: test, stage: 'test', part: '', state: 'running', agent: 'parley:dev', vendor: 'Codex', model: 'm-1', copyPath: `/copies/${test}`, workId: 'w-9', sessionId: test, reason: null },
    ]);
    expect(view.result).toBe(`Done ${develop}`);
    // Агент разбора из списка пропал, но свою работу сделал.
    expect(view.agents).toEqual([
      { id: 'parley:dev', name: 'Developer', vendor: 'Claude', model: null, permission: 'ask', reportsHelpers: true },
      { id: 'parley:lead', name: 'parley:lead', vendor: 'Codex', model: 'm-1', permission: 'ask', reportsHelpers: true },
    ]);
    const criterionId = view.criteria[0]!.id;
    await submit(test, { checks: [{ criterionId, verdict: 'fail', expected: 'x', actual: 'y' }] });
    const failed = await open.call('tasks.flow.get', { projectId, taskId });
    expect(failed.checks).toEqual([{ criterionId, verdict: 'fail', codeSha: DONE, criteriaVersion: view.criteriaVersion, expected: 'x', actual: 'y' }]);
  });

  it('ответ, «Continue» и правка условий; устаревшее нажатие и чужая задача — конфликт', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, runId } = await started(open);
    const develop = await stage(runId, 'develop');
    const { questionId } = await askFlow(workDb(), system(`w-9/${develop}`), { taskId, attemptId: develop, text: 'Which?', options: ['A', 'B'] });
    const asked = await call('tasks.flow.get', { projectId, taskId });
    expect(asked).toMatchObject({ run: { state: 'waiting', waitReason: 'question', waits: [{ questionId }] }, questions: [{ id: questionId, attemptId: develop, text: 'Which?', options: ['A', 'B'], state: 'open', answer: null }] });
    const answer = { ...command(taskId), questionId, answer: 'A' };
    expect(await call('tasks.flow.answer', answer)).toMatchObject({ run: { state: 'working' }, questions: [{ state: 'answered', answer: 'A' }] });
    await call('tasks.flow.answer', answer);
    expect((await send('tasks.flow.answer', { ...answer, commandId: 'other' })).error).toMatchObject(code('task-conflict'));

    await waitFlow(workDb(), system(), { taskId, runId }, { reason: 'limit', attemptId: develop, resetAt: null });
    const go = { ...command(taskId), kind: 'continue', reason: 'limit', attemptId: develop };
    expect((await send('tasks.flow.continue', { ...go, reason: 'interrupted' })).error).toMatchObject(code('task-conflict'));
    expect((await send('tasks.flow.continue', { ...go, kind: 'hint' })).error).toMatchObject(code('task-invalid'));
    expect(await call('tasks.flow.continue', go)).toMatchObject({ run: { state: 'working', waits: [] } });

    const { version } = card(taskId);
    const criteria = [{ id: asked.criteria[0]!.id, text: 'Works better' }, { text: 'Is fast' }];
    expect((await call('tasks.flow.criteria', { ...command(taskId), version, criteria })).criteria).toMatchObject([{ text: 'Works better' }, { text: 'Is fast', author: 'human' }]);
    expect((await send('tasks.flow.criteria', { ...command(taskId), version, criteria })).error).toMatchObject(code('task-conflict'));

    const other = (await createTask(workDb(), system('human'), { title: 'Other' })).task.id;
    for (const [method, params] of [['tasks.flow.stop', { ...command(other), runId, to: 'backlog' }], ['tasks.flow.stopProcess', { projectId, taskId: other, attemptId: develop }],
      ['tasks.flow.copy', { projectId, taskId: other, attemptId: develop }], ['tasks.flow.accept', { ...command(other), runId, codeSha: DONE, criteriaVersion: 1 }]] as const) {
      expect((await send(method, params)).error, method).toMatchObject(code('task-conflict'));
    }
    expect(engine.stopProcess).not.toHaveBeenCalled();
    expect(readFlowRun(workDb(), runId)?.state).toBe('working');
  });

  it('«Stop the process» — только пока процесс есть; не подтверждён — состояние прежнее. Затем начать этап заново и Stop', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, runId } = await started(open);
    const { attempt } = await beginFlowStage(workDb(), system(), { runId, stage: 'develop', headSha: HEAD }, launch());
    const at = { projectId, taskId, attemptId: attempt.id };
    expect((await send('tasks.flow.stopProcess', at)).error).toMatchObject(code('task-conflict'));
    expect(engine.stopProcess).not.toHaveBeenCalled();
    await running(attempt.id);
    engine.stopProcess.mockRejectedValueOnce(new HostError('conflict', 'still alive'));
    expect((await send('tasks.flow.stopProcess', at)).error).toMatchObject({ message: 'still alive' });
    await recordFlowAttempt(workDb(), system(), attempt.id, 'lose');
    expect(await call('tasks.flow.stopProcess', at)).toMatchObject({ run: { state: 'paused', waitReason: 'interrupted' }, attempts: [{ state: 'interrupted', reason: null }] });
    expect(engine.stopProcess).toHaveBeenLastCalledWith(project, attempt.id);
    expect((await send('tasks.flow.stopProcess', at)).error).toMatchObject(code('task-conflict'));
    // Свои слова Parley не выдаёт за ответ провайдера: панель говорит их на языке окна.
    await recordFlowAttempt(workDb(), system(), attempt.id, null, { reason: DELIVERY_UNKNOWN });
    expect(await call('tasks.flow.get', { projectId, taskId })).toMatchObject({ attempts: [{ state: 'interrupted', reason: null, deliveryUnknown: true }] });
    expect(await call('tasks.flow.continue', { ...command(taskId), kind: 'start-over', reason: 'interrupted', attemptId: attempt.id })).toMatchObject({ run: { state: 'working' }, attempts: [{ state: 'interrupted', reason: null }] });
    // Отменяет попытку движок, когда сохранит её работу.
    await recordFlowAttempt(workDb(), system(), attempt.id, 'cancel', { reason: 'cancelled' });

    expect((await call('tasks.flow.stop', { ...command(taskId), runId, to: 'backlog' })).run).toMatchObject({ state: 'stopping', releasedAt: null });
    await finishFlowStop(workDb(), system(), runId);
    expect((await call('tasks.flow.get', { projectId, taskId })).run?.releasedAt).toEqual(expect.any(String));
    expect(card(taskId).column).toBe('backlog');
  });

  it('состав меняют, пока этап не начат; неготовый агент — отказ. Остановленный запуск продолжают с несданной работы', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, runId } = await started(open);
    const develop = await stage(runId, 'develop');
    expect((await call('tasks.flow.get', { projectId, taskId })).run).toMatchObject({ held: [{ attemptId: develop, stages: ['develop'], droppable: false }], canResume: false, parts: [] });
    const change = (stage: FlowStage, agent: string | null, was: string | null = 'parley:dev') => ({ ...command(taskId), runId, attemptId: null, stages: [{ stage, was, agent }] });
    engine.startCheck.mockResolvedValueOnce({ headSha: HEAD, uncommitted: 0, problems: [{ stage: null, text: 'No commit' }, { stage: 'review', text: 'Sign in first' }] });
    expect((await send('tasks.flow.change', change('review', 'parley:ann'))).error).toMatchObject({ message: 'Sign in first', data: { code: 'flow-not-ready', problems: [{ stage: 'review' }] } });
    const input = change('review', 'parley:ann');
    expect((await call('tasks.flow.change', input)).run?.stages.at(-1)).toMatchObject({ stage: 'review', agent: 'parley:ann', namedByHuman: true });
    expect((await call('tasks.flow.change', input)).run?.stages).toHaveLength(3);
    expect((await call('tasks.flow.change', change('test', null))).run?.stages.map((one) => one.stage)).toEqual(['develop', 'review']);
    for (const stale of [change('develop', 'parley:ann'), change('test', null)]) expect((await send('tasks.flow.change', stale)).error).toMatchObject(code('task-conflict'));

    await call('tasks.flow.stop', { ...command(taskId), runId, to: 'backlog' });
    await finishFlowStop(workDb(), system(), runId);
    expect((await call('tasks.flow.get', { projectId, taskId })).run).toMatchObject({ held: [], canResume: true });
    const resume = { ...command(taskId), version: card(taskId).version, runId };
    engine.startCheck.mockResolvedValueOnce({ headSha: '', uncommitted: 0, problems: [{ stage: null, text: 'No commit' }] });
    expect((await send('tasks.flow.resume', resume)).error).toMatchObject({ message: 'No commit', data: { code: 'flow-not-ready' } });
    const { run, attempts } = await call('tasks.flow.resume', resume);
    expect(run).toMatchObject({ headSha: HEAD, state: 'working', canResume: false });
    expect(attempts).toMatchObject([{ id: develop, state: 'cancelled', part: '' }]);
    expect((await call('tasks.flow.resume', resume)).run?.id).toBe(run!.id);
    expect((await send('tasks.flow.resume', { ...resume, commandId: 'again', version: card(taskId).version })).error).toMatchObject(code('task-conflict'));
  });

  it('оставленная копия видна с причиной и файлами; убирает её только подтверждение человека и только у своей задачи', async () => {
    const open = await window();
    const { taskId, runId } = await started(open);
    const develop = await stage(runId, 'develop');
    await submit(develop, {}, DONE);
    const at = { projectId, taskId, attemptId: develop };
    const folder = path.join(root, 'copy');
    workDb().prepare('UPDATE task_attempts SET copy_path = ? WHERE id = ?').run(folder, develop);
    await keepFlowCopy(workDb(), system(), develop, 'copy kept: excluded .env', { why: 'excluded', files: ['.env'], total: 1, bytes: 4096 });
    expect((await open.call('tasks.flow.get', { projectId, taskId })).copies).toEqual([]);
    await mkdir(folder);
    expect((await open.send('tasks.flow.removeCopy', { ...at, attemptId: 'other' })).error).toMatchObject(code('task-conflict'));
    expect((await open.call('tasks.flow.get', { projectId, taskId })).copies)
      .toEqual([{ attemptId: develop, stage: 'develop', round: 1, why: 'excluded', files: ['.env'], total: 1, path: folder, bytes: 4096 }]);
    const { task } = await createTask(workDb(), system('human'), { title: 'other' });
    expect((await open.send('tasks.flow.removeCopy', { ...at, taskId: task.id })).error).toMatchObject(code('task-conflict'));
    expect(engine.removeCopy).not.toHaveBeenCalled();
    engine.removeCopy.mockResolvedValueOnce({ removed: false, path: folder, files: ['.env'], total: 1, bytes: 4096, seen: 's1' });
    expect(await open.call('tasks.flow.removeCopy', at)).toMatchObject({ removed: false, seen: 's1' });
    engine.removeCopy.mockResolvedValueOnce({ removed: true });
    expect(await open.call('tasks.flow.removeCopy', { ...at, seen: 's1' })).toEqual({ removed: true });
    expect(engine.removeCopy.mock.calls).toEqual([[project, develop, null], [project, develop, 's1']]);
  });

  it('копию этапа открывает по попытке: пропавшая и подменённая — отказ', async () => {
    const { call, send } = await window();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const info = plannedWorktree(project, 'w-9', 's-01', git('rev-parse', 'HEAD'), path.join(root, 'copies'));
    await createWorktree(project, info);
    await claimCopy(project, info);
    engine.planParse.mockResolvedValue({ launch: launch('parley:lead'), baseSha: info.base });
    const { task } = await createTask(workDb(), system('human'), { title: 'x' });
    const { proposal } = await call('tasks.flow.request', { ...command(task.id), version: 1 });
    const at = { projectId, taskId: task.id, attemptId: proposal!.attempt!.id };
    expect((await send('tasks.flow.copy', at)).error).toMatchObject(code('task-conflict'));
    await recordFlowAttempt(workDb(), system(), at.attemptId, 'start', { workId: 'w-9', sessionId: 's-01', copyPath: info.path, branch: info.branch });
    expect(await call('tasks.flow.copy', at)).toEqual({ path: path.resolve(project, info.path) });
    await rename(path.resolve(project, info.path), path.join(root, 'away'));
    expect((await send('tasks.flow.copy', at)).error).toMatchObject({ code: 'not_found', message: expect.stringContaining('пропала') });
    await mkdir(path.resolve(project, info.path));
    await writeFile(path.join(path.resolve(project, info.path), 'x'), 'x');
    expect((await send('tasks.flow.copy', at)).error).toMatchObject({ code: 'not_found', message: expect.stringContaining('не та копия') });
  });
});

describe('Accept и Return', () => {
  it('Accept берёт показанный код; сдвинутую ветку без решения человека не принимает', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, seen } = await reviewed(open);
    expect(await call('tasks.flow.get', { projectId, taskId })).toMatchObject({ run: { state: 'review', headSha: DONE, branch: 'flow/b-001', branchSha: DONE } });
    expect((await send('tasks.flow.accept', { ...command(taskId), ...seen, criteriaVersion: seen.criteriaVersion + 1 })).error).toMatchObject(code('task-conflict'));
    branch = MOVED;
    const accept = { ...command(taskId), ...seen };
    expect((await send('tasks.flow.accept', accept)).error).toMatchObject({ code: 'conflict', message: hostText('flowBranchMoved', { branch: 'flow/b-001' }).in('ru'), data: { code: 'flow-branch-moved', branch: 'flow/b-001', branchSha: MOVED } });
    const other = (await createTask(workDb(), system('human'), { title: 'Other' })).task.id;
    expect((await send('tasks.flow.accept', { ...accept, taskId: other })).error).toMatchObject(code('task-conflict'));
    // Решение было о другом коммите.
    branch = null;
    expect((await send('tasks.flow.accept', { ...accept, branchSha: MOVED })).error).toMatchObject({ data: { code: 'flow-branch-moved', branchSha: null } });
    expect(card(taskId).column).toBe('review');
    const done = await call('tasks.flow.accept', { ...accept, branchSha: null });
    expect(done.run?.releasedAt).toEqual(expect.any(String));
    expect(card(taskId)).toMatchObject({ column: 'done', closed: { kind: 'accepted' } });
    expect(readFlowDecisions(workDb(), taskId).at(-1)).toMatchObject({ kind: 'accept', actor: 'human', codeSha: DONE });
    // Повтор после новых изменений ветки отвечает прежним.
    branch = MOVED;
    expect((await call('tasks.flow.accept', { ...accept, branchSha: null })).run).toEqual(done.run);
  });

  it('Return спрашивает, от чего продолжать, и после Done открывает новый запуск', async () => {
    const open = await window();
    const { call, send } = open;
    const { taskId, seen } = await reviewed(open);
    const back = () => ({ ...command(taskId), ...seen, version: card(taskId).version, column: card(taskId).column, remark: 'Rename it' });
    branch = MOVED;
    expect((await send('tasks.flow.return', back())).error).toMatchObject(code('flow-branch-moved'));
    const returned = await call('tasks.flow.return', { ...back(), branchSha: MOVED, from: 'branch' });
    expect(returned).toMatchObject({ run: { id: seen.runId, round: 2, state: 'working', headSha: MOVED }, attempts: [], checks: [], result: null, criteria: [{ text: 'Works' }, { text: 'Rename it', author: 'human' }] });
    expect(card(taskId).column).toBe('in-progress');

    branch = DONE;
    const second = await reviewed(open);
    await call('tasks.flow.accept', { ...command(second.taskId), ...second.seen });
    branch = null;
    const { version } = card(second.taskId);
    const again = await call('tasks.flow.return', { ...command(second.taskId), ...second.seen, version, column: 'done', remark: 'More', branchSha: null, from: 'checked' });
    expect(again.run).toMatchObject({ headSha: DONE, state: 'working', releasedAt: null });
    expect(again.run?.id).not.toBe(second.seen.runId);
  });

  it('сессии принять свою работу нечем: ни команда с её личностью, ни автор в запросе, ни клиент без признака окна', async () => {
    const open = await window();
    const { taskId, seen } = await reviewed(open);
    const before = readTaskProject(workDb(), projectId).seq;
    await expect(acceptFlow(workDb(), system('w-9/s-01'), { taskId, ...seen })).rejects.toEqual(new TaskStoreError('task-forbidden'));
    await expect(acceptFlow(workDb(), system(), { taskId, ...seen })).rejects.toEqual(new TaskStoreError('task-forbidden'));
    for (const extra of [{ actor: 'human' }, { generation: 1 }]) expect((await open.send('tasks.flow.accept', { ...command(taskId), ...seen, ...extra })).error).toMatchObject({ code: 'bad_request' });
    expect((await (await window([])).send('tasks.flow.accept', { ...command(taskId), ...seen })).error).toMatchObject(code('task-forbidden'));
    expect(readTaskProject(workDb(), projectId).seq).toBe(before);
    expect(card(taskId).column).toBe('review');
  });
});

describe('доступ', () => {
  /** Ввод каждого метода. Появился новый — здесь нужна его строка, иначе не соберётся. */
  const inputs = (taskId: string): Record<TaskFlowMethodName, object> => {
    const at = { projectId, commandId: 'late', taskId };
    const seen = { runId: 'r', codeSha: DONE, criteriaVersion: 1 };
    return {
      'tasks.flow.get': { projectId, taskId }, 'tasks.flow.check': { projectId }, 'tasks.flow.copy': { projectId, taskId, attemptId: 'a' },
      'tasks.flow.request': { ...at, version: 1 }, 'tasks.flow.edit': { ...at, version: 1, content: content() }, 'tasks.flow.dismiss': { ...at, version: 1 },
      'tasks.flow.start': { ...at, version: 1, proposalVersion: 1 }, 'tasks.flow.answer': { ...at, questionId: 'q', answer: 'A' },
      'tasks.flow.continue': { ...at, kind: 'continue', reason: 'limit', attemptId: 'a' }, 'tasks.flow.criteria': { ...at, version: 1, criteria: [{ text: 'x' }] },
      'tasks.flow.change': { ...at, runId: 'r', attemptId: null, stages: [{ stage: 'test', was: 'a', agent: null }] }, 'tasks.flow.resume': { ...at, version: 1, runId: 'r' },
      'tasks.flow.stopProcess': { projectId, taskId, attemptId: 'a' }, 'tasks.flow.removeCopy': { projectId, taskId, attemptId: 'a' }, 'tasks.flow.stop': { ...at, runId: 'r', to: 'done' },
      'tasks.flow.accept': { ...at, ...seen }, 'tasks.flow.return': { ...at, ...seen, version: 1, column: 'review', remark: 'x' },
    };
  };
  const reads = ['tasks.flow.get', 'tasks.flow.check', 'tasks.flow.copy'];

  it('телефон методов не видит и вызвать не может; окно без признака и вызов без запроса только читают', async () => {
    const { task } = await createTask(workDb(), system('human'), { title: 'x' });
    const phone = await window([FLOW_TASKS_FEATURE], 'remote');
    expect(phone.greeting.methods.filter((name) => name.startsWith('tasks.'))).toEqual([]);
    const old = await window([]);
    for (const [name, input] of Object.entries(inputs(task.id))) {
      expect(taskFlowMethodSchemas[name as TaskFlowMethodName].safeParse(input).success, name).toBe(true);
      expect((await phone.send(name, input)).error, name).toMatchObject({ code: 'unknown_method' });
      if (reads.includes(name)) continue;
      expect((await old.send(name, input)).error, name).toMatchObject(code('task-forbidden'));
      await expect((handlers[name as TaskFlowMethodName] as (params: object) => Promise<unknown>)(input), name).rejects.toMatchObject(code('task-forbidden'));
    }
    expect((await old.call('tasks.flow.get', { projectId, taskId: task.id })).run).toBeNull();
    for (const mock of [engine.planParse, engine.stopProcess, engine.wake, cardChanged]) expect(mock).not.toHaveBeenCalled();
  });

  it('движка нет — действия отвечают причиной, состояние видно; проект в файлах закрыт целиком', async () => {
    const { task } = await createTask(workDb(), system('human'), { title: 'x' });
    const alone = createTaskFlowHandlers({}) as unknown as Record<string, (params: object, request: object) => Promise<unknown>>;
    const request = { client: { features: new Set([FLOW_TASKS_FEATURE]) } };
    for (const [name, input] of Object.entries(inputs(task.id))) {
      if (name === 'tasks.flow.get' || name === 'tasks.flow.copy') continue;
      await expect(alone[name]!(input, request), name).rejects.toMatchObject(code('flow-unavailable'));
    }
    expect(await alone['tasks.flow.get']!({ projectId, taskId: task.id }, request)).toMatchObject({ run: null, proposal: null, agents: [] });
    workDb().prepare("UPDATE task_projects SET mode = 'files' WHERE id = ?").run(projectId);
    const { send } = await window();
    for (const [name, input] of Object.entries(inputs(task.id))) expect((await send(name, input)).error, name).toMatchObject(code('task-project-files'));
    expect(engine.planParse).not.toHaveBeenCalled();
  });
});
