/** Команды флоу (7.2г): настоящая база, два соединения там, где важна гонка. */

import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORK_DB_FILE, closeWorkDb, workDb } from './db.js';
import { parseFlowSubmission } from './flow-brief.js';
import type { FlowEffect } from './flow-effects.js';
import {
  acceptFlow, answerFlow, askFlow, beginFlowProcess, beginFlowStage, canResumeFlow, changeFlowCriteria, changeFlowStages, closeFlowFindings, continueFlow, dismissFlowProposal, editFlowProposal, finishFlowStage, finishFlowStop,
  flowAttemptListens, flowCopyLoad, flowHolds, implementFlow, interruptedFlowStarts, keepFlowCopy, publishFlow, readFlowProcessStep, readFlowStep, recordFlowAttempt, recordFlowProcess, redoFlowPart, remindFlow, requestFlow, resumeFlow, returnFlow, splitFlow, startFlow,
  stopFlow, submitFlow, waitFlow,
  type FlowContinue, type FlowLaunch, type FlowReturnSeen, type FlowSubmit,
} from './flow-commands.js';
import {
  flowRemarks, readFlowAttempt, readFlowAttempts, readFlowChecks, readFlowChoice, readFlowCriteria, readFlowDecisions, readFlowDiscussion, readFlowFindings, readFlowProposal, readFlowQuestions, readFlowResult, readFlowRun,
  type FlowProposalContent, type FlowRun, type FlowStage, type FlowVerdict,
} from './flow-store.js';
import { readAttention, snoozeAttention } from './task-attention.js';
import { addSession, transitionSession } from './map.js';
import { resetProjectContextCache } from './project-context.js';
import { createWork, updateMap, writeLocked } from './store.js';
import { createTask, moveTask, readTaskMoveStates, releaseTask, reservePlanTasks, removeTask, takeTask, undoTaskMove, type TaskCommand, type TaskOwner } from './task-commands.js';
import { decideTaskMove } from './task-move.js';
import type { Task } from './task-model.js';
import { endTaskSegments, startTaskSegments } from './task-events.js';
import { openTaskProject, readOpenRun, readTask, readTaskList, readTaskProject } from './task-store.js';

const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let root = '';
let db: DatabaseSync;
/** Второе соединение с тем же файлом: другой процесс. */
let other: DatabaseSync;
let projectId = '';
let folder = '';
let workId = '';
let key = 0;

const command = (actor = 'human', extra: Partial<TaskCommand> = {}): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor, generation: 1, ...extra });
const system = (): TaskCommand => command('system');
/** Личность сессии попытки: одна сессия на попытку. */
const agent = (attemptId: string): TaskCommand => command(`w-90/${attemptId}`);
const now = (taskId: string): Task => readTask(db, projectId, taskId)!;
const change = (taskId: string) => ({ taskId, version: now(taskId).version });
const session = (sessionId: string): TaskOwner => ({ projectPath: folder, workId, sessionId });
const launch = (name = 'dev'): FlowLaunch => ({ attemptId: `a-${++key}`, agent: name, agentHash: null, provider: 'any', model: null, brief: 'Do it' });
const stagePlan = (stage: FlowStage) => ({ stage, agent: 'dev', spares: ['spare'], why: '', namedByHuman: false });
const content = (stages: FlowStage[] = ['develop', 'test', 'review'], texts = ['Works', 'Is fast']): FlowProposalContent =>
  ({ title: 'Team title', route: 'change', criteria: texts.map((text) => ({ text, author: 'team' })), stages: stages.map(stagePlan) });
const conflict = { code: 'task-conflict' };
const staleAttempt = { code: 'stale-attempt' };
const dump = (): unknown => ['tasks', 'task_runs', 'task_attempts', 'flow_proposals', 'task_results', 'task_criteria', 'task_checks', 'task_questions', 'task_decisions',
  'task_events', 'task_commands', 'task_outbox'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
const effects = (kind?: FlowEffect['kind']): FlowEffect[] => db.prepare("SELECT payload_json FROM task_outbox WHERE target LIKE 'flow:%' ORDER BY rowid").all()
  .map((row) => JSON.parse(String(row['payload_json'])) as FlowEffect).filter((effect) => kind === undefined || effect.kind === kind);
const run = (id: string): FlowRun => readFlowRun(db, id)!;
const kinds = (id: string): string[] => run(id).waits.map(({ reason }) => reason);

/** Процесс попытки пошёл. */
async function begin(attemptId: string): Promise<string> {
  await recordFlowAttempt(db, system(), attemptId, 'start', { workId: 'w-90', sessionId: attemptId, copyPath: `/copies/${attemptId}`, branch: attemptId });
  await recordFlowAttempt(db, system(), attemptId, 'started', { turnId: 't-1' });
  return attemptId;
}
const submission = (taskId: string, attemptId: string, extra: Partial<FlowSubmit> = {}): FlowSubmit =>
  ({ taskId, attemptId, criteriaVersion: readFlowAttempt(db, attemptId)!.criteriaVersion, summary: 'Done', artifacts: [], ...extra });

/** Карточка с идущим разбором. */
async function requested(input?: FlowLaunch['input']): Promise<{ taskId: string; parse: string }> {
  const { task } = await createTask(db, command(), { title: 'Request' });
  const start = { ...launch('lead'), ...(input ? { input } : {}) };
  await requestFlow(db, command(), change(task.id), start, 'sha-0');
  return { taskId: task.id, parse: await begin(start.attemptId) };
}
async function proposed(output = content(), input?: FlowLaunch['input']): Promise<{ taskId: string; parse: string }> {
  const flow = await requested(input);
  await recordFlowAttempt(db, system(), flow.parse, null, { conversationId: 'talk-1' });
  await submitFlow(db, agent(flow.parse), submission(flow.taskId, flow.parse, { output }));
  await finishFlowStage(db, system(), flow.parse);
  return flow;
}
const begun = (taskId: string) => ({ proposalVersion: readFlowProposal(db, taskId)!.version, headSha: 'sha-0' });
async function started(stages?: FlowStage[]): Promise<{ taskId: string; runId: string }> {
  const { taskId } = await proposed(content(stages));
  return { taskId, runId: (await startFlow(db, command(), change(taskId), begun(taskId))).run.id };
}
async function stage(runId: string, name: FlowStage): Promise<string> {
  const { attempt } = await beginFlowStage(db, system(), { runId, stage: name, headSha: run(runId).headSha! }, launch());
  return begin(attempt.id);
}
const criteria = (taskId: string) => readFlowCriteria(db, taskId).filter(({ removedAt }) => removedAt === null);
const checks = (taskId: string, verdicts: FlowVerdict[]) => criteria(taskId).map(({ id }, index) => {
  const verdict = verdicts[index] ?? 'pass';
  return { criterionId: id, verdict, ...(verdict === 'fail' ? { expected: 'x', actual: 'y' } : {}), ...(verdict === 'not-checked' ? { reason: 'no device' } : {}) };
});
async function develop(runId: string, sha: string): Promise<string> {
  const id = await stage(runId, 'develop');
  await submitFlow(db, agent(id), submission(run(runId).taskId, id));
  await finishFlowStage(db, system(), id, sha);
  return id;
}
async function test(runId: string, ...verdicts: FlowVerdict[]): Promise<string> {
  const { taskId } = run(runId);
  const id = await stage(runId, 'test');
  await submitFlow(db, agent(id), submission(taskId, id, { checks: checks(taskId, verdicts) }));
  await finishFlowStage(db, system(), id);
  return id;
}
async function review(runId: string, verdict: 'approved' | 'changes' = 'approved'): Promise<string> {
  const id = await stage(runId, 'review');
  await submitFlow(db, agent(id), submission(run(runId).taskId, id, { output: { verdict, notes: verdict === 'changes' ? ['Rename'] : [] } }));
  await finishFlowStage(db, system(), id);
  return id;
}
/** Проверенная карточка в Review. */
async function published(): Promise<{ taskId: string; runId: string; seen: FlowReturnSeen }> {
  const { taskId, runId } = await started();
  await develop(runId, 'sha-1');
  await test(runId);
  await review(runId);
  await publishFlow(db, system(), runId, { branch: 'flow/b-001', sha: 'sha-1' });
  return { taskId, runId, seen: { taskId, runId, codeSha: 'sha-1', criteriaVersion: now(taskId).criteriaVersion, version: now(taskId).version, column: 'review' } };
}
const go = (taskId: string, kind: FlowContinue['kind'], reason: FlowContinue['reason'], attemptId: string | null = null, note?: string) =>
  continueFlow(db, command(), { taskId, kind, reason, attemptId, note });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-flow-commands-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  folder = path.join(root, 'one');
  mkdirSync(folder);
  db = workDb();
  other = new Database(path.join(root, 'home', WORK_DB_FILE));
  other.exec('PRAGMA foreign_keys = ON');
  projectId = (await openTaskProject(db, folder)).id;
  db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  workId = (await createWork(folder, { title: 'Work' })).work.id;
  await updateMap(folder, workId, (map) => {
    transitionSession(map, addSession(map, { provider: 'claude', label: 'One', task: '' }).id, 'active');
  });
});

afterEach(async () => {
  other.close();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('предложение', () => {
  it('разбор карточку не держит; сдача открывает предложение, правка ведёт его версию', async () => {
    const { taskId, parse } = await requested();
    expect(readOpenRun(db, taskId)).toBeNull();
    expect(effects()).toEqual([{ kind: 'launch', attemptId: parse }]);
    await expect(submitFlow(db, agent(parse), submission(taskId, parse, { output: { ...content(), title: '' } })))
      .rejects.toMatchObject({ code: 'flow-invalid', problems: ['output.title must be a non-empty string.'] });
    await submitFlow(db, agent(parse), submission(taskId, parse, { output: content() }));
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'ready', version: 2, content: content() });

    await editFlowProposal(db, command(), { taskId, version: 2 }, content(['develop']));
    await expect(editFlowProposal(db, command(), { taskId, version: 2 }, content())).rejects.toMatchObject(conflict);
    await expect(editFlowProposal(db, command(), { taskId, version: 3 }, { ...content(), stages: [] })).rejects.toMatchObject({ code: 'flow-invalid' });
    await expect(startFlow(db, command(), change(taskId), { proposalVersion: 2, headSha: 'sha-0' })).rejects.toMatchObject(conflict);
    expect(readFlowProposal(db, taskId)).toMatchObject({ version: 3, content: content(['develop']) });
  });

  it('«Do it without a team»: поздняя сдача разбора остаётся в истории и ничего не меняет', async () => {
    const { taskId, parse } = await requested();
    await dismissFlowProposal(db, command(), { taskId, version: 1 });
    expect(effects('cancel')).toEqual([{ kind: 'cancel', attemptId: parse }]);
    await takeTask(db, command(), taskId, session('s-01'));
    const before = [now(taskId), readFlowProposal(db, taskId), readOpenRun(db, taskId)];
    await submitFlow(db, agent(parse), submission(taskId, parse, { output: content() }));
    expect([now(taskId), readFlowProposal(db, taskId), readOpenRun(db, taskId)]).toEqual(before);
    expect(readFlowResult(db, parse)?.output).toEqual(content());
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'dismissed', version: 2 });
  });

  it('новый разбор ждёт конца прежнего; погибший продолжают или начинают заново', async () => {
    const { taskId, parse } = await requested();
    await dismissFlowProposal(db, command(), { taskId, version: 1 });
    await expect(requestFlow(db, command(), change(taskId), launch('lead'), 'sha-0')).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), parse, 'cancel');
    const second = launch('lead');
    await requestFlow(db, command(), change(taskId), second, 'sha-0');
    await begin(second.attemptId);

    await recordFlowAttempt(db, system(), second.attemptId, 'lose');
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'failed', reason: 'unknown', action: 'stop-process' });
    await expect(requestFlow(db, command(), change(taskId), launch('lead'), 'sha-0')).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), second.attemptId, 'die');
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'failed', reason: 'interrupted', action: 'continue' });
    await go(taskId, 'continue', 'interrupted', second.attemptId);
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'parsing', reason: null, attemptId: second.attemptId });
    expect(effects('continue')).toMatchObject([{ attemptId: second.attemptId }]);
    await recordFlowAttempt(db, system(), second.attemptId, 'started');
    await recordFlowAttempt(db, system(), second.attemptId, 'give-up');
    const third = launch('lead');
    await requestFlow(db, command(), change(taskId), third, 'sha-0');
    expect(readFlowAttempts(db, taskId).map(({ state, number }) => [state, number])).toEqual([['cancelled', 1], ['cancelled', 2], ['reserved', 3]]);
  });

  it('исход разбора был неизвестен, а сдача пришла: предложение готово; вопрос разбора виден в нём', async () => {
    const { taskId, parse } = await requested();
    const { questionId } = await askFlow(db, agent(parse), { taskId, attemptId: parse, text: 'Which?' });
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'parsing', reason: 'question' });
    await answerFlow(db, command(), taskId, questionId, 'This');
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'parsing', reason: null });
    await recordFlowAttempt(db, system(), parse, 'lose');
    await submitFlow(db, agent(parse), submission(taskId, parse, { output: content() }));
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'ready', reason: null });
    // Процесс не закрылся: предложение годно, но остановить его может только человек.
    await recordFlowAttempt(db, system(), parse, 'lose');
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'ready', reason: 'unknown', action: 'stop-process' });
    await recordFlowAttempt(db, system(), parse, 'die');
    expect(readFlowProposal(db, taskId)).toMatchObject({ state: 'ready', reason: null, action: null });
  });
});

describe('Start', () => {
  it('берёт резерв, критерии и колонку вместе; первый этап — разработка', async () => {
    const { taskId } = await proposed();
    const { task, run: opened } = await startFlow(db, command(), change(taskId), { ...begun(taskId), rename: true });
    expect(task).toMatchObject({ column: 'in-progress', title: 'Team title', criteriaVersion: 2 });
    expect(opened).toMatchObject({ kind: 'flow', owner: null, state: 'working', queueSeq: 1, headSha: 'sha-0', route: 'change' });
    expect(criteria(taskId)).toMatchObject([{ text: 'Works', author: 'team', sinceVersion: 2 }, { text: 'Is fast', position: 2 }]);
    expect(readFlowStep(db, opened.id)).toEqual({ kind: 'stage', stage: 'develop' });
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ owner: { exclusive: true }, submitted: false, unaccepted: true });
  });

  it('два Start сразу с двух соединений дают один запуск; повтор ключа — тот же ответ', async () => {
    const { taskId } = await proposed();
    const [same, input, start] = [command(), change(taskId), begun(taskId)];
    const results = await Promise.allSettled([startFlow(db, same, input, start), startFlow(other, command(), input, start)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({ reason: conflict });
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_runs').get()).toEqual({ n: 1 });
    if (results[0]!.status === 'fulfilled') expect(await startFlow(other, same, input, start)).toEqual(results[0]!.value);
  });

  it('Start и взятие сессией: карточку получает один', async () => {
    const { taskId } = await proposed();
    const results = await Promise.allSettled([takeTask(other, command(), taskId, session('s-01')), startFlow(db, command(), change(taskId), begun(taskId))]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_runs WHERE released_at IS NULL').get()).toEqual({ n: 1 });
  });
});

describe('этапы', () => {
  it('разработка, тесты, ревью, ветка и приёмка; Accept с другим SHA или условиями — конфликт', async () => {
    const { taskId, runId, seen } = await published();
    expect(now(taskId).column).toBe('review');
    expect(run(runId)).toMatchObject({ state: 'review', branch: 'flow/b-001', branchSha: 'sha-1', headSha: 'sha-1' });
    const before = dump();
    for (const wrong of [{ codeSha: 'sha-2' }, { criteriaVersion: 9 }, { runId: 'none' }]) {
      await expect(acceptFlow(db, command(), { ...seen, ...wrong })).rejects.toMatchObject(conflict);
    }
    await expect(acceptFlow(db, agent('a'), seen)).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);
    const { task } = await acceptFlow(db, command(), seen);
    expect(task).toMatchObject({ column: 'done', closed: { kind: 'accepted' } });
    expect(readOpenRun(db, taskId)).toBeNull();
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ owner: null, submitted: true, unaccepted: false });
  });

  it('этап не по правилам, от чужой головы или с чужим агентом не начинается; второй попытки рядом нет', async () => {
    const { runId } = await started();
    const at = { runId, stage: 'develop' as const, headSha: 'sha-0' };
    await expect(beginFlowStage(db, system(), { ...at, stage: 'test' }, launch())).rejects.toMatchObject(conflict);
    await expect(beginFlowStage(db, system(), { ...at, headSha: 'sha-9' }, launch())).rejects.toMatchObject(conflict);
    await expect(beginFlowStage(db, system(), at, launch('stranger'))).rejects.toMatchObject(conflict);
    await expect(publishFlow(db, system(), runId, { branch: 'x', sha: 'sha-0' })).rejects.toMatchObject(conflict);
    const { attempt } = await beginFlowStage(db, system(), at, { ...launch('spare'), instead: 'Sign in first' });
    expect(run(runId).stages.map(({ agent, why }) => [agent, why])).toEqual([['dev', 'Round 1: spare instead of dev. Sign in first'], ['dev', ''], ['dev', '']]);
    expect(attempt).toMatchObject({ state: 'reserved', permissionMode: 'ask', baseSha: 'sha-0', number: 1 });
    expect(readFlowStep(db, runId)).toBeNull();
    await expect(beginFlowStage(db, system(), at, launch())).rejects.toMatchObject(conflict);
  });

  it('сдаёт только своя сессия и один раз; повтор ключа — та же квитанция даже после смены этапа', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    const input = submission(taskId, id, { artifacts: [{ path: 'a.txt', sha256: 'h', file: 'h' }] });
    await expect(submitFlow(db, agent('someone'), input)).rejects.toMatchObject({ code: 'task-forbidden' });
    await expect(submitFlow(db, agent(id), { ...input, taskId: 'none' })).rejects.toMatchObject({ code: 'task-forbidden' });
    await expect(submitFlow(db, agent(id), { ...input, checks: [] })).rejects.toMatchObject({ code: 'flow-invalid' });
    await expect(submitFlow(db, agent(id), { ...input, criteriaVersion: 1 })).rejects.toMatchObject(conflict);
    const by = agent(id);
    const receipt = await submitFlow(db, by, input);
    await expect(submitFlow(db, agent(id), { ...input, summary: 'Other' })).rejects.toMatchObject(conflict);
    await expect(finishFlowStage(db, system(), id)).rejects.toMatchObject(conflict);
    await finishFlowStage(db, system(), id, 'sha-1');
    expect(await submitFlow(db, by, { ...input, artifacts: [{ path: 'a.txt', sha256: '', file: '' }] })).toEqual(receipt);
    expect(readFlowResult(db, id)!.artifacts).toEqual(input.artifacts);
    await expect(submitFlow(db, by, { ...input, artifacts: [] })).rejects.toMatchObject(conflict);
    await expect(submitFlow(db, by, { ...input, summary: 'Other' })).rejects.toMatchObject(conflict);
    await expect(submitFlow(db, agent(id), input)).rejects.toMatchObject(staleAttempt);
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'test' });
  });

  it('вердикт о коде, который уже не голова запуска, не принимается', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    const id = await stage(runId, 'test');
    db.prepare("UPDATE task_runs SET head_sha = 'sha-2' WHERE id = ?").run(runId);
    await expect(submitFlow(db, agent(id), submission(taskId, id, { checks: checks(taskId, []) }))).rejects.toMatchObject(staleAttempt);
    expect(readFlowChecks(db, taskId)).toEqual([]);
  });

  it('процесс нашёлся живым — запуск идёт дальше; погиб — «Continue» продолжает ту же попытку', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    await recordFlowAttempt(db, system(), id, 'lose');
    expect(run(runId)).toMatchObject({ state: 'paused', waitReason: 'unknown' });
    await expect(go(taskId, 'continue', 'interrupted', id)).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), id, 'started');
    expect(run(runId)).toMatchObject({ state: 'working', waitReason: null });
    await recordFlowAttempt(db, system(), id, 'die');
    await go(taskId, 'continue', 'interrupted', id);
    expect(run(runId).state).toBe('working');
    expect(readFlowAttempt(db, id)?.state).toBe('starting');
    await expect(go(taskId, 'continue', 'interrupted', id)).rejects.toMatchObject(conflict);
  });

  it('исход потерян, а сдача пришла — запуск идёт дальше; потерян после сдачи — сдача не пропадает', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    await recordFlowAttempt(db, system(), id, 'lose');
    await submitFlow(db, agent(id), submission(taskId, id));
    expect(run(runId).state).toBe('working');
    await recordFlowAttempt(db, system(), id, 'lose');
    expect(run(runId)).toMatchObject({ state: 'paused', waitReason: 'unknown' });
    await expect(finishFlowStage(db, system(), id, 'sha-1')).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), id, 'die');
    expect(readFlowAttempt(db, id)?.state).toBe('submitted');
    await finishFlowStage(db, system(), id, 'sha-1');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'test' });
  });

  it('не запустилась — ждём настройки; «Continue» даёт новую попытку, а не повтор прежней', async () => {
    const { taskId, runId } = await started();
    const { attempt } = await beginFlowStage(db, system(), { runId, stage: 'develop', headSha: 'sha-0' }, launch());
    await recordFlowAttempt(db, system(), attempt.id, 'refuse', { reason: 'signed out' });
    expect(run(runId).waits).toEqual([{ reason: 'setup', stage: 'develop', agent: 'dev', detail: 'signed out' }]);
    await go(taskId, 'continue', 'setup');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
  });

  it('спорный снимок: согласие человека просит следующий номер с тем же списком', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    await submitFlow(db, agent(id), submission(taskId, id));
    const items = [{ kind: 'submodule' as const, path: 'sub' }];
    const wait = { reason: 'capture' as const, attemptId: id, number: 1, items };
    await waitFlow(db, system(), { taskId, runId }, wait);
    await expect(waitFlow(db, system(), { taskId, runId }, wait)).rejects.toMatchObject(conflict);
    await go(taskId, 'continue', 'capture', id);
    expect(effects('capture')).toEqual([{ kind: 'capture', attemptId: id, number: 2, accepted: items }]);
    expect(run(runId).state).toBe('working');
    expect(readFlowAttempt(db, id)?.state).toBe('submitted');
  });
});

describe('план, деление и отчёт', () => {
  const full: FlowStage[] = ['plan', 'split', 'develop', 'test', 'review', 'report'];
  const step = (runId: string): unknown => readFlowStep(db, runId);
  async function hand(runId: string, name: FlowStage, extra: Partial<FlowSubmit> = {}): Promise<string> {
    const id = await stage(runId, name);
    await submitFlow(db, agent(id), submission(run(runId).taskId, id, extra));
    await finishFlowStage(db, system(), id);
    return id;
  }

  it('план, потом деление; части разрабатываются по порядку, отчёт перед выдачей ветки', async () => {
    const { taskId, runId } = await started(full);
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'plan' });
    await hand(runId, 'plan');
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'split' });
    const [first, second] = criteria(taskId).map(({ id }) => id) as [string, string];
    const split = await stage(runId, 'split');
    const parts = [{ id: 'b', title: 'Second', criterionIds: [second], after: ['a'] }, { id: 'a', title: 'First', criterionIds: [first], after: [] }];
    await submitFlow(db, agent(split), submission(taskId, split, { output: { parts } }));
    await finishFlowStage(db, system(), split);
    expect(run(runId).parts.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'develop', part: 'a' });
    for (const [part, sha] of [['a', 'sha-1'], ['b', 'sha-2']] as const) {
      const { attempt } = await beginFlowStage(db, system(), { runId, stage: 'develop', part, headSha: run(runId).headSha! }, launch());
      await begin(attempt.id);
      await submitFlow(db, agent(attempt.id), submission(taskId, attempt.id));
      await finishFlowStage(db, system(), attempt.id, sha);
    }
    await test(runId);
    await review(runId);
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'report' });
    await hand(runId, 'report');
    expect(step(runId)).toEqual({ kind: 'publish', checked: true });
  });

  it('новые условия останавливают идущее деление, и оно начинается заново', async () => {
    const { taskId, runId } = await started(['split', 'develop']);
    const split = await stage(runId, 'split');
    await changeFlowCriteria(db, command(), change(taskId), [...criteria(taskId).map(({ id, text }) => ({ id, text })), { text: 'Has a test' }]);
    expect(effects('cancel').filter((effect) => 'attemptId' in effect && effect.attemptId === split)).toHaveLength(1);
    await recordFlowAttempt(db, system(), split, 'cancel');
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'split' });
  });

  it('условия сменили после сдачи деления, но до конца хода: части стираются, делят заново, старое задание не сдать', async () => {
    const { taskId, runId } = await started(['split', 'develop']);
    const all = criteria(taskId).map(({ id }) => id);
    const split = await stage(runId, 'split');
    const parts = [{ id: 'a', title: 'A', criterionIds: all, after: [] }];
    const old = submission(taskId, split, { output: { parts } });
    await submitFlow(db, agent(split), old);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: all[0]!, text: 'Works offline' }]);
    expect(run(runId).parts).toEqual([]);
    await recordFlowAttempt(db, system(), split, 'cancel');
    expect(step(runId)).toEqual({ kind: 'stage', stage: 'split' });
    const again = await stage(runId, 'split');
    const late = submission(taskId, again, { output: { parts } });
    await changeFlowCriteria(db, command(), change(taskId), [{ id: all[0]!, text: 'Works' }]);
    await expect(submitFlow(db, agent(again), late)).rejects.toMatchObject(staleAttempt);
  });

  it('части следуют за условиями: снятое уходит, новое получает последняя, а начатую — дополнительная', async () => {
    const { taskId, runId } = await started(['split', 'develop']);
    const [first, second] = criteria(taskId).map(({ id }) => id) as [string, string];
    await splitFlow(db, system(), runId, [{ id: 'a', title: 'A', criterionIds: [first, second], after: [] }, { id: 'b', title: 'B', criterionIds: [], after: ['a'] }]);
    const set = async (list: { id?: string; text: string }[]) => changeFlowCriteria(db, command(), change(taskId), list);
    await set([{ id: first, text: 'Works' }, { text: 'Has a test' }]);
    const added = criteria(taskId).at(-1)!.id;
    expect(run(runId).parts.map(({ criterionIds }) => criterionIds)).toEqual([[first], [added]]);
    const part = async (name: string): Promise<string> =>
      begin((await beginFlowStage(db, system(), { runId, stage: 'develop', part: name, headSha: run(runId).headSha! }, launch())).attempt.id);
    const done = await part('a');
    await submitFlow(db, agent(done), submission(taskId, done));
    await finishFlowStage(db, system(), done, 'sha-1');
    await part('b');
    await set([...criteria(taskId).map(({ id, text }) => ({ id, text })), { text: 'Is documented' }]);
    const last = run(runId).parts.at(-1)!;
    expect(run(runId).parts).toHaveLength(3);
    expect(last).toMatchObject({ title: 'New conditions', criterionIds: [criteria(taskId).at(-1)!.id], after: ['a', 'b'] });
    // Условие сняли раньше, чем часть начали: делать в ней нечего.
    await set(criteria(taskId).slice(0, -1).map(({ id, text }) => ({ id, text })));
    expect(run(runId).parts.map(({ id }) => id)).toEqual(['a', 'b']);
  });

  it('замечание из Return, которое уже делали по всей задаче, в новую часть не попадает; ещё не начатое — попадает', async () => {
    const { taskId, runId } = await started(['develop', 'test']);
    await splitFlow(db, system(), runId, [{ id: 'a', title: 'A', criterionIds: criteria(taskId).map(({ id }) => id), after: [] }]);
    const a = await begin((await beginFlowStage(db, system(), { runId, stage: 'develop', part: 'a', headSha: run(runId).headSha! }, launch())).attempt.id);
    await submitFlow(db, agent(a), submission(taskId, a));
    await finishFlowStage(db, system(), a, 'sha-1');
    const returned = async (sha: string, note: string) => {
      await test(runId);
      await publishFlow(db, system(), runId, { branch: `flow/${sha}`, sha });
      const { criteriaVersion, version } = now(taskId);
      await returnFlow(db, command(), { taskId, runId, codeSha: sha, criteriaVersion, version, column: 'review' }, note);
    };
    const add = async (text: string): Promise<string[]> => {
      await changeFlowCriteria(db, command(), change(taskId), [...criteria(taskId).map((one) => ({ id: one.id, text: one.text })), { text }]);
      return run(runId).parts.at(-1)!.criterionIds.map((id) => criteria(taskId).find((one) => one.id === id)!.text);
    };
    await returned('sha-1', 'Dates too');
    await develop(runId, 'sha-2');
    expect(await add('Is documented')).toEqual(['Is documented']);
    const extra = await begin((await beginFlowStage(db, system(), { runId, stage: 'develop', part: run(runId).parts.at(-1)!.id, headSha: 'sha-2' }, launch())).attempt.id);
    await submitFlow(db, agent(extra), submission(taskId, extra));
    await finishFlowStage(db, system(), extra, 'sha-3');
    await returned('sha-3', 'Times too');
    expect(await add('Is fast')).toEqual(['Times too', 'Is fast']);
  });

  it('деление без критерия или с циклом отклонено и ничего не записывает', async () => {
    const { taskId, runId } = await started(['split', 'develop']);
    const [first, second] = criteria(taskId).map(({ id }) => id) as [string, string];
    const split = await stage(runId, 'split');
    const hand = (parts: unknown) => submitFlow(db, agent(split), submission(taskId, split, { output: { parts } }));
    await expect(hand([{ id: 'a', title: 'A', criterionIds: [first], after: [] }])).rejects.toMatchObject({ code: 'flow-invalid' });
    await expect(hand([
      { id: 'a', title: 'A', criterionIds: [first], after: ['b'] }, { id: 'b', title: 'B', criterionIds: [second], after: ['a'] },
    ])).rejects.toMatchObject({ code: 'flow-invalid' });
    expect(run(runId).parts).toEqual([]);
  });

  it('с утверждением плана сдать можно только тот план, который человек утвердил', async () => {
    const stages = content(['plan', 'develop']);
    const { taskId } = await proposed(stages, { criteria: [], wishes: '', approvePlan: true });
    expect(readFlowProposal(db, taskId)!.content!.stages[0]).toMatchObject({ stage: 'plan', approve: true });
    // Присланная правка отметку не снимает: её ставит настройка.
    await editFlowProposal(db, command(), { taskId, version: readFlowProposal(db, taskId)!.version }, stages);
    expect(readFlowProposal(db, taskId)!.content!.stages[0]).toMatchObject({ approve: true });
    const { run: { id: runId } } = await startFlow(db, command(), change(taskId), begun(taskId));
    // И архитектор, убранный из команды и возвращённый, спрашивает так же.
    await changeFlowStages(db, command(), { taskId, runId, attemptId: null }, [{ stage: 'plan', was: 'dev', agent: null }]);
    await changeFlowStages(db, command(), { taskId, runId, attemptId: null }, [{ stage: 'plan', was: null, agent: 'dev' }]);
    expect(run(runId).stages[0]).toMatchObject({ stage: 'plan', approve: true });
    const plan = await stage(runId, 'plan');
    const hand = (summary: string) => submitFlow(db, agent(plan), submission(taskId, plan, { summary }));
    const ask = async (text: string, answer: string, approval = true): Promise<void> => {
      const { questionId } = await askFlow(db, agent(plan), { taskId, attemptId: plan, text, approval });
      await answerFlow(db, command(), taskId, questionId, answer);
    };
    const refused = { code: 'flow-invalid' };
    await expect(hand('Plan one')).rejects.toMatchObject(refused);
    // Вопрос не про план ничего не утверждает, даже если ответить «Approve».
    await ask('Plan one', 'Approve', false);
    await expect(hand('Plan one')).rejects.toMatchObject(refused);
    await ask('Plan one', 'Rework: use the theme');
    await expect(hand('Plan one')).rejects.toMatchObject(refused);
    await ask('Plan two', 'Approve');
    // Утверждён именно этот текст.
    await expect(hand('Plan three')).rejects.toMatchObject(refused);
    // Новая просьба без ответа «Approve» прежнее согласие отменяет.
    await ask('Plan three', 'no');
    await expect(hand('Plan two')).rejects.toMatchObject(refused);
    await ask('Plan four', 'Approve');
    await hand('Plan four');
    expect(readFlowQuestions(db, taskId).find(({ text }) => text === 'Plan four')!.options).toEqual(['Approve', 'Rework']);
  });
});

describe('процесс этапа', () => {
  const stepKeys = (attemptId: string, kind: string): string[] =>
    db.prepare('SELECT effect_key FROM task_outbox WHERE effect_key LIKE ? ORDER BY rowid').all(`flow:${attemptId}:${kind}:%`).map((row) => String(row['effect_key']));
  const pid = { pid: 41, startedAtProcess: 'then' };
  /** Попытка, которую ещё не запускали. */
  async function reserved(): Promise<{ taskId: string; runId: string; id: string; key: string }> {
    const { taskId, runId } = await started();
    const { attempt } = await beginFlowStage(db, system(), { runId, stage: 'develop', headSha: 'sha-0' }, launch());
    return { taskId, runId, id: attempt.id, key: `flow:${attempt.id}:launch:1` };
  }

  it('намерение запуска записывается один раз, в том числе с двух соединений; PID доказывает старт', async () => {
    const { runId, id, key: step } = await reserved();
    expect(readFlowProcessStep(db, id, step)).toMatchObject({ effect: { kind: 'launch' }, attempt: { id } });
    const both = await Promise.allSettled([beginFlowProcess(db, system(), id, step), beginFlowProcess(other, system(), id, step)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(readFlowAttempt(db, id)!.state).toBe('starting');
    expect(readFlowProcessStep(db, id, step)).toBeNull();
    expect(interruptedFlowStarts(db).map((attempt) => attempt.id)).toEqual([id]);

    await recordFlowProcess(db, system(), id, step, pid, { conversationId: 'talk-1' });
    expect(readFlowAttempt(db, id)).toMatchObject({ state: 'running', conversationId: 'talk-1' });
    expect(interruptedFlowStarts(db)).toEqual([]);
    // Процесс есть, но получил ли агент задание, подтвердит его ход.
    expect(db.prepare('SELECT state, receipt_json FROM task_outbox WHERE effect_key = ?').get(step)).toEqual({ state: 'pending', receipt_json: JSON.stringify(pid) });
    await expect(recordFlowProcess(db, system(), id, step, { pid: 42, startedAtProcess: null })).rejects.toMatchObject(conflict);
    expect(run(runId).state).toBe('working');
  });

  it('сессия этапа открывает отрезок своей задачи от имени агента попытки: по нему считается расход', async () => {
    const { taskId, id } = await reserved();
    await recordFlowAttempt(db, system(), id, null, { workId, sessionId: 's-01' });
    const ref = { projectPath: folder, workId, sessionId: 's-01' };
    await startTaskSegments(ref);
    await startTaskSegments(ref);
    await endTaskSegments(ref);
    const rows = db.prepare("SELECT kind, task_id, data_json FROM task_events WHERE kind LIKE 'attempt-%' ORDER BY seq").all();
    expect(rows.map((row) => [row['kind'], row['task_id']])).toEqual([['attempt-started', taskId], ['attempt-ended', taskId]]);
    expect(JSON.parse(String(rows[0]!['data_json']))).toMatchObject({ session: `${workId}/s-01`, agent: { provider: 'claude', role: 'dev' } });
  });

  it('чтение запроса идёт в расход, но непринятой работой карточку не делает', async () => {
    const { task } = await createTask(db, command(), { title: 'Request' });
    const lead = launch('lead');
    await requestFlow(db, command(), change(task.id), lead, 'sha-0');
    await recordFlowAttempt(db, system(), lead.attemptId, null, { workId, sessionId: 's-01' });
    await startTaskSegments({ projectPath: folder, workId, sessionId: 's-01' });
    expect(db.prepare("SELECT task_id FROM task_events WHERE kind = 'attempt-started'").all()).toEqual([{ task_id: task.id }]);
    expect(readTaskMoveStates(db, projectId).get(task.id)?.unaccepted ?? false).toBe(false);
  });

  it('обрыв между намерением и PID: исход неизвестен, прежний шаг не запускается, «Continue» даёт новый', async () => {
    const { taskId, runId, id, key: step } = await reserved();
    await beginFlowProcess(db, system(), id, step);
    await recordFlowAttempt(db, system(), id, 'lose', { reason: 'host stopped' });
    expect(run(runId)).toMatchObject({ state: 'paused', waitReason: 'unknown' });
    expect(flowAttemptListens(db, id)).toBeNull();
    await recordFlowAttempt(db, system(), id, 'die');
    await go(taskId, 'continue', 'interrupted', id);
    expect(readFlowProcessStep(db, id, step)).toBeNull();
    const [next] = stepKeys(id, 'continue');
    expect(readFlowProcessStep(db, id, next!)).toMatchObject({ effect: { kind: 'continue' }, attempt: { state: 'starting' } });
  });

  it('Stop, чужой ключ и чужая попытка шага не дают; ответ поднимает закрытую сессию', async () => {
    const { taskId, runId, id, key: step } = await reserved();
    expect(readFlowProcessStep(db, 'a-unknown', step)).toBeNull();
    expect(readFlowProcessStep(db, id, 'flow:else:launch:1')).toBeNull();
    await beginFlowProcess(db, system(), id, step);
    await recordFlowProcess(db, system(), id, step, pid);
    await recordFlowAttempt(db, system(), id, null, { workId: 'w-90', sessionId: id });
    await askFlow(db, agent(id), { taskId, attemptId: id, text: 'Which one?' });
    expect(flowAttemptListens(db, id)?.id).toBe(id);
    await answerFlow(db, command(), taskId, readFlowQuestions(db, taskId)[0]!.id, 'The first');
    const [answer] = stepKeys(id, 'answer');
    expect(readFlowProcessStep(db, id, answer!)).toMatchObject({ effect: { kind: 'answer', text: 'The first' } });
    await stopFlow(db, command(), runId, 'backlog');
    expect(readFlowProcessStep(db, id, answer!)).toBeNull();
    expect(flowAttemptListens(db, id)).toBeNull();
  });

  it('отменённый разбор не запускается, даже если процесса ещё не было', async () => {
    const { task } = await createTask(db, command(), { title: 'Request' });
    const start = launch('lead');
    await requestFlow(db, command(), change(task.id), start, 'sha-0');
    const step = `flow:${start.attemptId}:launch:1`;
    expect(readFlowProcessStep(db, start.attemptId, step)).not.toBeNull();
    await dismissFlowProposal(db, command(), { taskId: task.id, version: readFlowProposal(db, task.id)!.version });
    expect(readFlowProcessStep(db, start.attemptId, step)).toBeNull();
    await expect(beginFlowProcess(db, system(), start.attemptId, step)).rejects.toMatchObject(conflict);
  });
});

describe('вопросы и повторы', () => {
  it('два вопроса, два ответа: у каждого свой ключ, дальше идём после второго', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    const by = agent(id);
    const first = await askFlow(db, by, { taskId, attemptId: id, text: 'One?', options: ['a', 'b'] });
    expect(await askFlow(db, by, { taskId, attemptId: id, text: 'One?', options: ['a', 'b'] })).toEqual(first);
    const second = await askFlow(db, agent(id), { taskId, attemptId: id, text: 'Two?' });
    await expect(submitFlow(db, agent(id), submission(taskId, id))).rejects.toMatchObject({ code: 'flow-invalid', problems: [expect.stringContaining('still open')] });
    expect(run(runId).waits).toEqual([first, second].map(({ questionId }) => ({ reason: 'question', questionId })));

    await answerFlow(db, command(), taskId, first.questionId, 'a');
    expect(run(runId)).toMatchObject({ state: 'waiting', waits: [{ questionId: second.questionId }] });
    await expect(answerFlow(db, command(), taskId, first.questionId, 'b')).rejects.toMatchObject(conflict);
    await answerFlow(db, command(), taskId, second.questionId, 'c');
    expect(run(runId)).toMatchObject({ state: 'working', waits: [] });
    expect(effects('answer')).toMatchObject([{ questionId: first.questionId, text: 'a' }, { questionId: second.questionId, text: 'c' }]);
  });

  it('повторное «Ask again» — новый шаг; сдача старой причины не снимает её второй раз', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    for (const reply of ['First', 'Second']) {
      await recordFlowAttempt(db, system(), id, 'give-up', { lastReply: reply });
      expect(run(runId).waits).toEqual([{ reason: 'not-submitted', attemptId: id, lastReply: reply }]);
      await go(taskId, 'ask-again', 'not-submitted', id);
      await recordFlowAttempt(db, system(), id, 'started');
    }
    const steps = effects('ask-again');
    expect(steps).toHaveLength(2);
    expect(steps[0]).not.toEqual(steps[1]);
  });

  it('«Start this stage over» закрывает попытку с её вопросами; живую сессию так не бросить', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    await askFlow(db, agent(id), { taskId, attemptId: id, text: 'One?' });
    await expect(go(taskId, 'start-over', 'interrupted', id)).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), id, 'die');
    expect(run(runId)).toMatchObject({ state: 'paused', waitReason: 'interrupted', waits: [{ reason: 'question' }] });
    await go(taskId, 'start-over', 'interrupted', id);
    // Отменяет движок: сначала он сохранит работу попытки.
    expect([readFlowAttempt(db, id)?.state, effects('cancel')]).toEqual(['interrupted', [{ kind: 'cancel', attemptId: id }]]);
    await recordFlowAttempt(db, system(), id, 'cancel', { reason: 'cancelled' });
    expect(run(runId)).toMatchObject({ state: 'working', waits: [] });
    expect(readFlowQuestions(db, taskId)).toMatchObject([{ state: 'withdrawn' }]);
    await expect(submitFlow(db, agent(id), submission(taskId, id))).rejects.toMatchObject(staleAttempt);
    expect(readFlowAttempt(db, await stage(runId, 'develop'))).toMatchObject({ number: 2 });
  });

  it('лимит: продолжает и человек, и будильник; пауза открытых причин не теряет', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    const limit = { reason: 'limit' as const, attemptId: id, resetAt: null };
    await waitFlow(db, system(), { taskId, runId }, limit);
    await waitFlow(db, system(), { taskId, runId }, limit, false);
    expect(run(runId).state).toBe('working');
    await waitFlow(db, system(), { taskId, runId }, limit);
    await go(taskId, 'continue', 'limit', id);
    expect(effects('continue')).toHaveLength(1);
    expect(readFlowAttempt(db, id)?.state).toBe('running');

    await askFlow(db, agent(id), { taskId, attemptId: id, text: 'One?' });
    await recordFlowAttempt(db, system(), id, 'die');
    await go(taskId, 'continue', 'interrupted', id);
    expect(run(runId)).toMatchObject({ state: 'waiting', waitReason: 'question' });
  });

  it('«не проверено»: ответ снимает прежний итог, и этап проверяется ещё раз', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'not-checked');
    const [question] = readFlowQuestions(db, taskId);
    expect(question?.text).toContain('Is fast: no device');
    expect(kinds(runId)).toEqual(['question']);
    await answerFlow(db, command(), taskId, question!.id, 'The device is on now');
    expect(effects('answer')).toEqual([]);
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'test' });
    await test(runId);
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'review' });
  });
});

describe('неудачи и условия', () => {
  it('третья неудача зовёт человека, подсказка начинает счёт заново', async () => {
    const { taskId, runId } = await started();
    for (const sha of ['sha-1', 'sha-2', 'sha-3']) {
      expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
      await develop(runId, sha);
      await test(runId, 'pass', 'fail');
    }
    const id = criteria(taskId)[1]!.id;
    expect(run(runId).waits).toMatchObject([{ reason: 'criterion', criterionId: id, failures: [{ expected: 'x', actual: 'y' }, {}, {}] }]);
    expect(run(runId).waits[0]).not.toHaveProperty('unchanged');
    await expect(go(taskId, 'hint', 'criterion')).rejects.toMatchObject({ code: 'task-invalid' });
    await go(taskId, 'hint', 'criterion', null, 'Look at the cache');
    for (const sha of ['sha-4', 'sha-5']) {
      await develop(runId, sha);
      await test(runId, 'pass', 'fail');
    }
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
  }, 20_000);

  it('сдача без изменений тоже считается, и человеку об этом сказано; повторная проверка той же сдачи — нет', async () => {
    const { taskId, runId } = await started(['develop', 'test']);
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'fail');
    const [works, fast] = criteria(taskId);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: works!.id, text: 'Works offline' }, { id: fast!.id, text: fast!.text }]);
    await test(runId, 'pass', 'fail');
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'fail');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'fail');
    expect(run(runId).waits).toMatchObject([{ reason: 'criterion', criterionId: fast!.id, unchanged: true }]);
  });

  it('Stop и новый Start начинают счёт неудач заново', async () => {
    const { taskId, runId } = await started(['develop', 'test']);
    const fail = async (id: string, sha: string): Promise<void> => {
      await develop(id, sha);
      await test(id, 'pass', 'fail');
    };
    await fail(runId, 'sha-1');
    await fail(runId, 'sha-2');
    await stopFlow(db, command(), runId, 'backlog');
    await finishFlowStop(db, system(), runId);
    const again = (await startFlow(db, command(), change(taskId), begun(taskId))).run.id;
    await fail(again, 'sha-3');
    await fail(again, 'sha-4');
    expect(readFlowStep(db, again)).toEqual({ kind: 'stage', stage: 'develop' });
    await fail(again, 'sha-5');
    expect(kinds(again)).toEqual(['criterion']);
  });

  it('шестой возврат в круге — своя причина; человек разрешает ещё шесть', async () => {
    const { taskId, runId } = await started(['develop', 'test']);
    for (let n = 1; n <= 7; n += 1) {
      await develop(runId, `sha-${n}`);
      await (n % 2 === 0 ? test(runId, 'pass', 'fail') : test(runId, 'fail', 'pass'));
    }
    expect(run(runId).waits).toEqual([{ reason: 'rework', reworks: 6 }]);
    await go(taskId, 'allow-rework', 'rework');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
    expect(readFlowDecisions(db, taskId).map(({ kind }) => kind)).toEqual(['start', 'allow-rework']);
  }, 20_000);

  it('условия изменились во время проверки: её сдача устарела, проверка начинается заново один раз', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    const id = await stage(runId, 'test');
    const old = submission(taskId, id, { checks: checks(taskId, []) });
    const list = criteria(taskId);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: list[0]!.id, text: 'Works offline' }, { text: 'Has a test' }]);
    expect(readFlowCriteria(db, taskId).map(({ text, author, sinceVersion, removedAt }) => [text, author, sinceVersion, removedAt === null])).toEqual(expect.arrayContaining([
      ['Works offline', 'team', 3, true], ['Has a test', 'human', 3, true], ['Is fast', 'team', 2, false]]));
    await expect(submitFlow(db, agent(id), old)).rejects.toMatchObject(staleAttempt);
    expect(effects('cancel').filter((effect) => 'attemptId' in effect && effect.attemptId === id)).toHaveLength(1);
    expect(readFlowStep(db, runId)).toBeNull();
    // Процесс погиб раньше, чем его остановили: закрытая попытка не оставляет запуск на паузе.
    await recordFlowAttempt(db, system(), id, 'die');
    await recordFlowAttempt(db, system(), id, 'cancel');
    expect(run(runId).state).toBe('working');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'test' });
  });

  it('разработчику идёт только то, что ещё исправлять: без изменённых условий и без того, что повторная проверка засчитала', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    const first = await test(runId, 'fail', 'fail');
    const [works, fast] = criteria(taskId);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: works!.id, text: 'Works offline' }, { id: fast!.id, text: fast!.text }]);
    const names = (...args: [string[], boolean?]): string[] => flowRemarks(db, taskId, ...args).map((remark) => remark.split(':')[0]!);
    expect([names([first]), names([first], true)]).toEqual([['Works offline', 'Is fast'], ['Is fast']]);
    const second = await test(runId, 'fail', 'pass');
    expect(names([first, second], true)).toEqual(['Works offline']);
  });

  it('«не проверено» прежний провал не отменяет', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    const first = await test(runId, 'fail', 'fail');
    const [works, fast] = criteria(taskId);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: works!.id, text: 'Works offline' }, { id: fast!.id, text: fast!.text }]);
    const second = await test(runId, 'fail', 'not-checked');
    expect(flowRemarks(db, taskId, [first, second], true)).toEqual(['Is fast: expected x, got y', 'Works offline: expected x, got y']);
  });

  it('замечания рецензента: до смены условий — с пометкой, после новой рецензии — только её', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    await test(runId);
    const first = await review(runId, 'changes');
    expect(flowRemarks(db, taskId, [first], true)).toEqual(['Rename']);
    const [works, fast] = criteria(taskId);
    await changeFlowCriteria(db, command(), change(taskId), [{ id: works!.id, text: 'Works offline' }, { id: fast!.id, text: fast!.text }]);
    expect(flowRemarks(db, taskId, [first], true)).toEqual(['(said before the criteria changed) Rename']);
    await test(runId);
    const second = await review(runId, 'changes');
    expect([flowRemarks(db, taskId, [first, second], true), flowRemarks(db, taskId, [first, second])]).toEqual([['Rename'], ['Rename', 'Rename']]);
  });

  it('правка условий в Review возвращает карточку в работу к проверкам; тот же список ничего не меняет', async () => {
    const { taskId, runId } = await published();
    const before = dump();
    const list = criteria(taskId).map(({ id, text }) => ({ id, text }));
    await changeFlowCriteria(db, command(), change(taskId), list);
    expect((dump() as unknown[][]).slice(0, 10)).toEqual((before as unknown[][]).slice(0, 10));
    const { task } = await changeFlowCriteria(db, command(), change(taskId), [...list, { text: 'Has docs' }]);
    expect(task.column).toBe('in-progress');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'test' });
  });
});

describe('Return и Stop', () => {
  it('Return: замечание — критерий человека, круг растёт, проверки и ветка новые', async () => {
    const { taskId, runId, seen } = await published();
    await expect(returnFlow(db, command(), seen, ' ')).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(returnFlow(db, command(), { ...seen, codeSha: 'sha-0' }, 'Dates too')).rejects.toMatchObject(conflict);
    const { task, run: next } = await returnFlow(db, command(), seen, 'Dates too', 'sha-human');
    expect(task).toMatchObject({ column: 'in-progress', criteriaVersion: 3 });
    expect(next).toMatchObject({ id: runId, state: 'working', round: 2, headSha: 'sha-human' });
    expect(criteria(taskId).at(-1)).toMatchObject({ text: 'Dates too', author: 'human', sinceVersion: 3 });
    expect(effects('head')).toEqual([{ kind: 'head', from: 'sha-1', to: 'sha-human' }]);
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop' });
    await expect(acceptFlow(db, command(), seen)).rejects.toMatchObject(conflict);
  });

  it.each([['active', 'cy'], ['closed', null]] as const)('возврат принятой карточки: цикл %s — остаётся %s', async (state, cycleId) => {
    const { taskId, seen } = await published();
    db.prepare(`INSERT INTO cycles (id, project_id, name, purpose, start_date, end_date, state, version, created_at, updated_at)
      VALUES ('cy', ?, 'C', '', '2026-12-21', '2026-12-27', ?, 1, '', '')`).run(projectId, state);
    db.prepare("UPDATE tasks SET cycle_id = 'cy', cycle_entered_at = 'e' WHERE id = ?").run(taskId);
    await acceptFlow(db, command(), seen);
    expect(now(taskId).cycleId).toBe('cy');
    const { task } = await returnFlow(db, command(), { ...seen, version: now(taskId).version, column: 'done' }, 'Dates too');
    expect(task).toMatchObject({ column: 'in-progress', cycleId, cycleEnteredAt: cycleId && 'e' });
    expect(now(taskId)).toEqual(task);
  });

  it('Return после Done — новый запуск того же круга правок, прежний остаётся закрытым', async () => {
    const { taskId, runId, seen } = await published();
    await acceptFlow(db, command(), seen);
    const { task, run: next } = await returnFlow(db, command(), { ...seen, version: now(taskId).version, column: 'done' }, 'Dates too');
    expect(task).toMatchObject({ column: 'in-progress', closed: null });
    expect(next).toMatchObject({ previousRunId: runId, round: 2, generation: 2, headSha: 'sha-1', state: 'working' });
    expect(next.stages.map((one) => one.stage)).toEqual(['develop', 'test', 'review']);
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'develop' });
    expect(run(runId).releasedAt).not.toBeNull();
    expect(readOpenRun(db, taskId)?.id).toBe(next.id);
  });

  it('отмена приёмки возвращает в Review тот же запуск, ничего не запуская: дальше можно принять или вернуть', async () => {
    const { taskId, runId, seen } = await published();
    const [task, before, summary, planned] = [now(taskId), run(runId), readTaskMoveStates(db, projectId).get(taskId), effects()];
    const by = command();
    await acceptFlow(db, by, seen);
    closeWorkDb();
    db = workDb();
    const { task: back } = await undoTaskMove(db, command(), by.commandId, () => false);
    expect(back).toEqual({ ...task, position: expect.any(Number), version: task.version + 2, updatedAt: expect.any(String) });
    expect([run(runId), readTaskMoveStates(db, projectId).get(taskId), effects(), readFlowStep(db, runId)]).toEqual([before, summary, planned, null]);
    const [accept, undo] = readFlowDecisions(db, taskId).slice(-2);
    expect([accept, undo]).toMatchObject([{ kind: 'accept', undoUntil: expect.any(String) }, { kind: 'undo', undoesId: accept!.id, codeSha: 'sha-1', actor: 'human' }]);
    expect(readAttention(db, projectId).items).toMatchObject([{ kind: 'result', taskId }]);
    const second = command();
    await acceptFlow(db, second, seen);
    await undoTaskMove(db, command(), second.commandId, () => false);
    expect(readFlowDecisions(db, taskId).slice(-2).map(({ id, kind, undoesId }) => [kind, kind === 'undo' ? undoesId : id])).toEqual(
      ['accept', 'undo'].map((kind) => [kind, readFlowDecisions(db, taskId).findLast((one) => one.kind === 'accept')!.id]));
    expect((await returnFlow(db, command(), { ...seen, version: now(taskId).version }, 'Dates too')).run).toMatchObject({ id: runId, round: 2, state: 'working' });
  });

  it('возврат после приёмки начал новый запуск — приёмку уже не отменить', async () => {
    const { taskId, seen } = await published();
    const by = command();
    await acceptFlow(db, by, seen);
    const { run: next } = await returnFlow(db, command(), { ...seen, version: now(taskId).version, column: 'done' }, 'Dates too');
    const before = dump();
    await expect(undoTaskMove(db, command(), by.commandId, () => true)).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
    expect(readOpenRun(db, taskId)?.id).toBe(next.id);
  });

  it('Accept и Return одной сдачи с двух соединений: проходит один, Return из старого вида круг не открывает', async () => {
    const { seen } = await published();
    const results = await Promise.allSettled([acceptFlow(db, command(), seen), returnFlow(other, command(), seen, 'Dates too')]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);

    const second = await published();
    await stopFlow(db, command(), second.runId, 'done');
    await finishFlowStop(db, system(), second.runId);
    const before = dump();
    await expect(returnFlow(db, command(), second.seen, 'Dates too')).rejects.toMatchObject(conflict);
    await expect(returnFlow(db, command(), { ...second.seen, column: 'done' }, 'Dates too')).rejects.toMatchObject(conflict);
    expect(dump()).toEqual(before);
  });

  it('после Stop и отказа от команды новый запуск процесса отклонён, поздний факт о начатом учтён', async () => {
    const { runId } = await started();
    const at = { runId, stage: 'develop' as const, headSha: 'sha-0' };
    const { attempt } = await beginFlowStage(db, system(), at, launch());
    await stopFlow(db, command(), runId, 'backlog');
    await expect(recordFlowAttempt(db, system(), attempt.id, 'start', { workId: 'w-90', sessionId: 's' })).rejects.toMatchObject(conflict);
    await finishFlowStop(db, system(), runId);

    const again = await started();
    const begun = (await beginFlowStage(db, system(), { ...at, runId: again.runId }, launch())).attempt.id;
    await recordFlowAttempt(db, system(), begun, 'start');
    await stopFlow(db, command(), again.runId, 'backlog');
    await recordFlowAttempt(db, system(), begun, 'started');
    expect(readFlowAttempt(db, begun)?.state).toBe('running');

    const { task } = await createTask(db, command(), { title: 'Request' });
    const parse = launch('lead');
    await requestFlow(db, command(), change(task.id), parse, 'sha-0');
    await dismissFlowProposal(db, command(), { taskId: task.id, version: 1 });
    await expect(recordFlowAttempt(db, system(), parse.attemptId, 'start')).rejects.toMatchObject(conflict);
  });

  it('Stop: поздняя сдача отклонена, `releaseTask` и чужое взятие ждут выхода процесса', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    const { questionId } = await askFlow(db, agent(id), { taskId, attemptId: id, text: 'One?' });
    await stopFlow(db, command(), runId, 'backlog');
    expect(run(runId)).toMatchObject({ state: 'stopping', waits: [] });
    expect(effects('stop')).toEqual([{ kind: 'stop', to: 'backlog' }]);
    await expect(answerFlow(db, command(), taskId, questionId, 'a')).rejects.toMatchObject(conflict);
    await expect(submitFlow(db, agent(id), submission(taskId, id))).rejects.toMatchObject(staleAttempt);
    await expect(releaseTask(db, system(), readOpenRun(db, taskId)!)).rejects.toMatchObject(conflict);
    await expect(takeTask(db, command(), taskId, session('s-01'))).rejects.toMatchObject(conflict);
    await expect(stopFlow(db, command(), runId, 'done')).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), id, 'lose');
    await expect(finishFlowStop(db, system(), runId)).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), id, 'die');
    expect((await finishFlowStop(db, system(), runId, { [readFlowAttempts(db, run(runId).taskId).at(-1)!.id]: 'capture: sub' })).task).toMatchObject({ column: 'backlog', closed: null });
    expect(readFlowAttempt(db, id)).toMatchObject({ state: 'cancelled', reason: 'capture: sub' });
    expect((await takeTask(db, command(), taskId, session('s-01'))).run.kind).toBe('session');
    expect(readFlowProposal(db, taskId)?.state).toBe('dismissed');
  });

  it('Stop между снимком и переходом: голова сохраняется, следующий этап не начинается', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    await submitFlow(db, agent(id), submission(taskId, id));
    await stopFlow(db, command(), runId, 'done');
    await finishFlowStage(db, system(), id, 'sha-1');
    expect(run(runId)).toMatchObject({ state: 'stopping', headSha: 'sha-1' });
    expect(readFlowStep(db, runId)).toBeNull();
    expect((await finishFlowStop(db, system(), runId)).task).toMatchObject({ column: 'done', closed: { kind: 'unaccepted' } });
  });

  it('после Stop готовое предложение запускают снова, а возврат карточки в Backlog его снимает', async () => {
    const { taskId, runId } = await started();
    await stopFlow(db, command(), runId, 'backlog');
    await finishFlowStop(db, system(), runId);
    const { run: again } = await startFlow(db, command(), change(taskId), begun(taskId));
    expect(again).toMatchObject({ generation: 2, queueSeq: 2, round: 1 });
    expect(criteria(taskId).map(({ sinceVersion }) => sinceVersion)).toEqual([2, 2]);
    await stopFlow(db, command(), again.id, 'done');
    await finishFlowStop(db, system(), again.id);
    const { orderVersions, tasks } = readTaskList(db, projectId);
    await moveTask(db, command(), change(taskId), { toColumn: 'backlog', orderVersion: orderVersions.backlog, nextTaskId: tasks.find((one) => one.column === 'backlog')?.id }, { rule: false });
    expect(readFlowProposal(db, taskId)?.state).toBe('dismissed');
    await removeTask(db, command(), change(taskId));
  });

  it('план комнаты берёт карточку с готовым предложением и снимает его, а карточку идущего флоу не берёт', async () => {
    const offered = await proposed();
    const running = await started();
    const reserve = (...taskIds: string[]) => writeLocked(db, () => reservePlanTasks(db, readTaskProject(db, projectId), {
      projectPath: folder, workId, plan: { id: 'p-01', rev: 1, roomId: 'r-01', backlog: taskIds.map((id) => now(id).number) },
    }));
    await expect(reserve(offered.taskId, running.taskId)).rejects.toMatchObject(conflict);
    expect(readFlowProposal(db, offered.taskId)!.state).toBe('ready');
    await reserve(offered.taskId);
    expect(readOpenRun(db, offered.taskId)!.kind).toBe('plan');
    expect(readFlowProposal(db, offered.taskId)!.state).toBe('dismissed');
  });

  it('действия движка закрыты человеку и агенту, решения человека — всем остальным', async () => {
    const { taskId, runId } = await started();
    const forbidden = { code: 'task-forbidden' };
    for (const by of [command(), agent('a')]) {
      await expect(beginFlowStage(db, by, { runId, stage: 'develop', headSha: 'sha-0' }, launch())).rejects.toMatchObject(forbidden);
      await expect(finishFlowStop(db, by, runId)).rejects.toMatchObject(forbidden);
    }
    for (const by of [system(), agent('a')]) {
      await expect(stopFlow(db, by, runId, 'done')).rejects.toMatchObject(forbidden);
      await expect(changeFlowCriteria(db, by, change(taskId), [{ text: 'x' }])).rejects.toMatchObject(forbidden);
    }
  });
});

describe('правка идущей команды (7.8а)', () => {
  const swap = (stage: FlowStage, was: string | null, agent: string | null) => ({ stage, was, agent });
  const edit = (runId: string, attemptId: string | null, ...changes: ReturnType<typeof swap>[]) =>
    changeFlowStages(db, command(), { taskId: run(runId).taskId, runId, attemptId }, changes);
  const team = (runId: string) => run(runId).stages.map(({ stage: name, agent: by }) => `${name}:${by}`);

  it('меняются только не начатые этапы: идущий и увиденный не таким — отказ без следов', async () => {
    const { runId } = await started();
    const id = await stage(runId, 'develop');
    expect(flowHolds(db, run(runId))).toEqual([{ attemptId: id, stages: ['develop'], droppable: false }]);
    const before = dump();
    await expect(edit(runId, null, swap('develop', 'dev', 'ann'))).rejects.toMatchObject(conflict);
    await expect(edit(runId, id, swap('develop', 'dev', 'ann'))).rejects.toMatchObject(conflict);
    await expect(edit(runId, null, swap('test', 'other', 'ann'))).rejects.toMatchObject(conflict);
    await expect(edit(runId, null, swap('develop', 'dev', null))).rejects.toMatchObject({ code: 'task-invalid' });
    await expect(changeFlowStages(db, system(), { taskId: run(runId).taskId, runId, attemptId: null }, [swap('test', 'dev', null)])).rejects.toMatchObject({ code: 'task-forbidden' });
    expect(dump()).toEqual(before);

    // «Ревью поручи Аналитику, без тестов».
    await edit(runId, null, swap('review', 'dev', 'ann'), swap('test', 'dev', null));
    expect(team(runId)).toEqual(['develop:dev', 'review:ann']);
    expect(run(runId).stages[1]).toMatchObject({ namedByHuman: true, spares: [] });
    await submitFlow(db, agent(id), submission(run(runId).taskId, id));
    await finishFlowStage(db, system(), id, 'sha-1');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'review' });
  });

  it('правка в момент начала этапа: проходит либо она, либо начало', async () => {
    for (const editFirst of [true, false]) {
      const { runId } = await started();
      const begin = () => beginFlowStage(db, system(), { runId, stage: 'develop', headSha: 'sha-0' }, launch());
      const change = () => changeFlowStages(other, command(), { taskId: run(runId).taskId, runId, attemptId: null }, [swap('develop', 'dev', 'ann')]);
      const results = await Promise.allSettled(editFirst ? [change(), begin()] : [begin(), change()]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      const began = readFlowAttempts(db, run(runId).taskId).some(({ runId: of }) => of === runId);
      expect(team(runId)[0]).toBe(began ? 'develop:dev' : 'develop:ann');
    }
  });

  it('остановившийся этап отдают другому: прежняя попытка закрывается, новую ведёт новый агент', async () => {
    const { runId } = await started();
    const id = await stage(runId, 'develop');
    await recordFlowAttempt(db, system(), id, 'die');
    await expect(edit(runId, null, swap('develop', 'dev', 'ann'))).rejects.toMatchObject(conflict);
    await edit(runId, id, swap('develop', 'dev', 'ann'));
    expect(effects('cancel')).toEqual([{ kind: 'cancel', attemptId: id }]);
    expect(flowHolds(db, run(runId))).toEqual([]);
    await recordFlowAttempt(db, system(), id, 'cancel');
    expect(run(runId)).toMatchObject({ state: 'working', waits: [] });
    const at = { runId, stage: 'develop' as const, headSha: 'sha-0' };
    await expect(beginFlowStage(db, system(), at, launch('dev'))).rejects.toMatchObject(conflict);
    // Задание писали, а карточку или состав тем временем поменяли.
    const written = { version: now(run(runId).taskId).version, stages: run(runId).stages };
    for (const old of [{ ...written, version: written.version - 1 }, { ...written, stages: [] }]) {
      await expect(beginFlowStage(db, system(), { ...at, written: old }, launch('ann'))).rejects.toMatchObject(conflict);
    }
    expect((await beginFlowStage(db, system(), { ...at, written, baseSha: 'sha-half' }, launch('ann'))).attempt).toMatchObject({ agent: 'ann', number: 2, baseSha: 'sha-half' });
  });

  it('ждём лимит — тоже можно; неготовый агент заменён — ожидание снято', async () => {
    const { taskId, runId } = await started();
    const id = await stage(runId, 'develop');
    const at = { taskId, runId };
    await waitFlow(db, system(), at, { reason: 'limit', attemptId: id, resetAt: null });
    expect(flowHolds(db, run(runId))[0]?.droppable).toBe(true);
    await waitFlow(db, system(), at, { reason: 'limit', attemptId: id, resetAt: null }, false);
    await submitFlow(db, agent(id), submission(taskId, id));
    await finishFlowStage(db, system(), id, 'sha-1');
    await waitFlow(db, system(), at, { reason: 'setup', stage: 'test', agent: 'dev', detail: 'Sign in' });
    await edit(runId, null, swap('review', 'dev', 'ann'));
    expect(kinds(runId)).toEqual(['setup']);
    await edit(runId, null, swap('test', 'dev', 'ann'));
    expect(run(runId)).toMatchObject({ state: 'working', waits: [] });
  });

  it('идёт ревью: тесты не добавить и не убрать; вопрос о непроверенном снимает уход тестировщика', async () => {
    const { runId } = await started();
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'not-checked');
    expect(kinds(runId)).toEqual(['question']);
    await edit(runId, null, swap('test', 'dev', null));
    expect(run(runId)).toMatchObject({ state: 'working', waits: [] });
    expect(readFlowQuestions(db, run(runId).taskId)[0]).toMatchObject({ state: 'withdrawn', withdrawnReason: 'stages-changed' });
    await stage(runId, 'review');
    await expect(edit(runId, null, swap('test', null, 'ann'))).rejects.toMatchObject(conflict);
  });

  it('условие добавили во время тестов: проверка повторяется один раз, состав прежний', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    const id = await stage(runId, 'test');
    await changeFlowCriteria(db, command(), change(taskId), [...criteria(taskId).map(({ id: known, text }) => ({ id: known, text })), { text: 'Dates' }]);
    expect(effects('cancel')).toEqual([{ kind: 'cancel', attemptId: id }]);
    await recordFlowAttempt(db, system(), id, 'cancel');
    await test(runId);
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'review' });
  });
});

describe('продолжение остановленного (7.8а)', () => {
  async function stop(runId: string, to: 'backlog' | 'done' = 'backlog'): Promise<void> {
    await stopFlow(db, command(), runId, to);
    await finishFlowStop(db, system(), runId);
  }

  it('идёт дальше с того же места тем же составом; счёт неудач новый, повторно прежний запуск не продолжить', async () => {
    const { taskId, runId } = await started();
    await expect(resumeFlow(db, command(), change(taskId), runId)).rejects.toMatchObject({ code: 'task-conflict' });
    for (const sha of ['sha-1', 'sha-2']) {
      await develop(runId, sha);
      await test(runId, 'pass', 'fail');
    }
    await develop(runId, 'sha-3');
    await stop(runId);
    expect(canResumeFlow(db, run(runId))).toBe(true);
    // Карточка в Backlog зовёт продолжить; открытой командой она не считается.
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ stopped: { runId } });
    expect(readTaskMoveStates(db, projectId).get(taskId)!.flow).toBeUndefined();
    const { run: next, task } = await resumeFlow(db, command(), change(taskId), runId);
    expect(task).toMatchObject({ column: 'in-progress', closed: null });
    expect(next).toMatchObject({ previousRunId: runId, round: 1, headSha: 'sha-3', state: 'working', stages: run(runId).stages });
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'test' });
    await test(next.id, 'pass', 'fail');
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'develop' });
    await expect(resumeFlow(db, command(), change(taskId), runId)).rejects.toMatchObject(conflict);
  });

  it('непроверенное проверяется снова; принятое и новый Start не продолжают; закрытую карточку открывает', async () => {
    const { taskId, runId } = await started();
    await develop(runId, 'sha-1');
    await test(runId, 'pass', 'not-checked');
    await stop(runId, 'done');
    const { run: next } = await resumeFlow(db, command(), change(taskId), runId);
    expect(now(taskId)).toMatchObject({ column: 'in-progress', closed: null });
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'test' });
    await stop(next.id);
    await startFlow(db, command(), change(taskId), begun(taskId));
    await expect(resumeFlow(db, command(), change(taskId), next.id)).rejects.toMatchObject({ code: 'task-conflict' });
    const accepted = await published();
    await acceptFlow(db, command(), accepted.seen);
    expect(canResumeFlow(db, run(accepted.runId))).toBe(false);
    await expect(resumeFlow(db, command(), change(accepted.taskId), accepted.runId)).rejects.toMatchObject(conflict);
  });
});

describe('части (7.9а.1)', () => {
  const part = (id: string, ...after: string[]) => ({ id, title: `Part ${id}`, criterionIds: [], after });
  async function build(runId: string, id: string, sha: string): Promise<void> {
    const { attempt } = await beginFlowStage(db, system(), { runId, stage: 'develop', part: id, headSha: run(runId).headSha! }, launch());
    await begin(attempt.id);
    await submitFlow(db, agent(attempt.id), submission(run(runId).taskId, attempt.id));
    await finishFlowStage(db, system(), attempt.id, sha);
  }

  it('идут по порядку, готовая не повторяется и после Stop; проверки — после последней, возврат — по всей задаче', async () => {
    const { taskId, runId } = await started();
    await expect(splitFlow(db, system(), runId, [part('a', 'b'), part('b', 'a')])).rejects.toMatchObject({ code: 'flow-invalid' });
    await splitFlow(db, system(), runId, [part('b', 'a'), part('a')]);
    await expect(splitFlow(db, system(), runId, [part('c')])).rejects.toMatchObject(conflict);
    const at = { runId, stage: 'develop' as const, headSha: 'sha-0' };
    for (const wrong of [at, { ...at, part: 'b' }]) await expect(beginFlowStage(db, system(), wrong, launch())).rejects.toMatchObject(conflict);
    await build(runId, 'a', 'sha-1');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'develop', part: 'b' });

    await stopFlow(db, command(), runId, 'backlog');
    await finishFlowStop(db, system(), runId);
    const { run: next } = await resumeFlow(db, command(), change(taskId), runId);
    expect(next.parts.map(({ id }) => id)).toEqual(['a', 'b']);
    await build(next.id, 'b', 'sha-2');
    await test(next.id, 'fail');
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'develop' });
    await develop(next.id, 'sha-3');
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'test' });
  });
});

describe('части одновременно (7.9в)', () => {
  const part = (id: string, ...after: string[]) => ({ id, title: `Part ${id}`, criterionIds: [], after });
  const split = async (...parts: ReturnType<typeof part>[]) => {
    const flow = await started(['develop', 'test']);
    await splitFlow(db, system(), flow.runId, parts);
    return flow;
  };
  const open = async (runId: string, id: string): Promise<string> =>
    begin((await beginFlowStage(db, system(), { runId, stage: 'develop', part: id, headSha: run(runId).headSha! }, launch())).attempt.id);
  const submit = (id: string) => submitFlow(db, agent(id), submission(readFlowAttempt(db, id)!.taskId, id));
  const build = async (id: string, sha: string) => { await submit(id); await finishFlowStage(db, system(), id, sha, 2_000); };
  const next = (runId: string) => { const step = readFlowStep(db, runId); return step?.kind === 'stage' ? [step.stage, step.part, step.beside] : step; };

  it('одна ждёт ответа, другая погибла: остальные доделывают, новые не начинаются; каждая причина снимается отдельно', async () => {
    const { taskId, runId } = await split(part('a'), part('b'), part('c'), part('d'));
    expect(flowCopyLoad(db, projectId)).toEqual({ open: 0, bytes: null });
    const a = await open(runId, 'a');
    expect(next(runId)).toEqual(['develop', 'b', true]);
    const [b, c] = [await open(runId, 'b'), await open(runId, 'c')];
    expect([next(runId), flowCopyLoad(db, projectId).open]).toEqual([null, 3]);
    await recordFlowAttempt(db, system(), b, 'die');
    const { questionId } = await askFlow(db, agent(a), { taskId, attemptId: a, text: 'Which one?' });
    const limit = { reason: 'limit' as const, attemptId: c, resetAt: null };
    await waitFlow(db, system(), { taskId, runId }, limit);
    expect([run(runId).state, run(runId).waitReason, kinds(runId)]).toEqual(['paused', 'interrupted', ['question', 'limit']]);
    expect(flowHolds(db, run(runId)).map(({ attemptId, droppable }) => [attemptId, droppable])).toEqual([[a, false], [b, true], [c, true]]);
    await waitFlow(db, system(), { taskId, runId }, limit, false);

    await build(c, 'sha-c');
    expect([run(runId).headSha, next(runId), flowCopyLoad(db, projectId)]).toEqual(['sha-c', null, { open: 2, bytes: 2_000 }]);
    // Ответ доходит до своей части, хотя соседняя всё ещё стоит.
    await answerFlow(db, command(), taskId, questionId, 'This one');
    expect(readFlowProcessStep(db, a, `flow:${a}:answer:${questionId}`)).not.toBeNull();
    expect(run(runId)).toMatchObject({ state: 'paused', waits: [] });
    await go(taskId, 'continue', 'interrupted', b);
    expect([run(runId).state, next(runId)]).toEqual(['working', ['develop', 'd', true]]);
    // Потерянная держит паузу, даже когда погибшую уже продолжили.
    await recordFlowAttempt(db, system(), a, 'lose');
    await recordFlowAttempt(db, system(), b, 'started');
    await recordFlowAttempt(db, system(), b, 'die');
    expect(run(runId).waitReason).toBe('unknown');
    await go(taskId, 'continue', 'interrupted', b);
    expect(run(runId).waitReason).toBe('unknown');
    await recordFlowAttempt(db, system(), a, 'started');
    expect(run(runId).state).toBe('working');
  });

  it('часть ждёт разрешения или ответа — независимая начинается рядом; лимит новых не пускает', async () => {
    const { taskId, runId } = await split(part('a'), part('b'), part('c'), part('d', 'a'));
    const a = await open(runId, 'a');
    await waitFlow(db, system(), { taskId, runId }, { reason: 'permission', attemptId: a });
    expect([run(runId).state, next(runId)]).toEqual(['waiting', ['develop', 'b', true]]);
    const b = await open(runId, 'b');
    expect([run(runId).state, kinds(runId), next(runId)]).toEqual(['waiting', ['permission'], ['develop', 'c', true]]);
    const limit = { reason: 'limit' as const, attemptId: b, resetAt: null };
    await waitFlow(db, system(), { taskId, runId }, limit);
    expect(next(runId)).toBeNull();
    await waitFlow(db, system(), { taskId, runId }, limit, false);
    const { questionId } = await askFlow(db, agent(b), { taskId, attemptId: b, text: 'Which one?' });
    expect([kinds(runId), next(runId)]).toEqual([['permission', 'question'], ['develop', 'c', true]]);
    await answerFlow(db, command(), taskId, questionId, 'This one');
    await build(await open(runId, 'c'), 'sha-c');
    // Осталась только зависимая: она ждёт свою.
    expect(next(runId)).toBeNull();
  });

  it('несошедшаяся часть ждёт идущих и делается одна; это не неудача, а проверки — после последней', async () => {
    const { runId } = await split(part('a'), part('b'), part('c'));
    const [a, b] = [await open(runId, 'a'), await open(runId, 'b')];
    await build(b, 'sha-b');
    await expect(redoFlowPart(db, system(), a, ['x.txt'])).rejects.toMatchObject(conflict);
    await submit(a);
    const c = await open(runId, 'c');
    await redoFlowPart(db, system(), a, ['x.txt']);
    expect([readFlowAttempt(db, a)!.state, run(runId).headSha, next(runId)]).toEqual(['cancelled', 'sha-b', null]);
    await build(c, 'sha-c');
    expect(next(runId)).toEqual(['develop', 'a', undefined]);
    await build(await open(runId, 'a'), 'sha-a');
    await test(runId, 'fail');
    expect([next(runId), run(runId).state]).toEqual([['develop', undefined, undefined], 'working']);
  });

  it('занятую часть отдают другому агенту, соседнюю не трогают; Stop закрывает все, продолжение не повторяет слитую', async () => {
    const { taskId, runId } = await split(part('a'), part('b'), part('c', 'a'));
    const [a, b] = [await open(runId, 'a'), await open(runId, 'b')];
    const swap = (attemptId: string | null) => changeFlowStages(db, command(), { taskId, runId, attemptId }, [{ stage: 'develop', was: run(runId).stages[0]!.agent, agent: 'other' }]);
    for (const wrong of [null, a]) await expect(swap(wrong)).rejects.toMatchObject(conflict);
    await recordFlowAttempt(db, system(), b, 'die');
    await swap(b);
    expect(effects('cancel').at(-1)).toEqual({ kind: 'cancel', attemptId: b });
    await recordFlowAttempt(db, system(), b, 'cancel');
    expect([run(runId).state, next(runId)]).toEqual(['working', ['develop', 'b', true]]);
    await build(a, 'sha-a');
    const again = (await beginFlowStage(db, system(), { runId, stage: 'develop', part: 'b', headSha: 'sha-a', baseSha: 'sha-half' }, launch('other'))).attempt;
    expect([again.baseSha, again.number]).toEqual(['sha-half', 2]);
    const third = (await beginFlowStage(db, system(), { runId, stage: 'develop', part: 'c', headSha: 'sha-a' }, launch('other'))).attempt;
    await stopFlow(db, command(), runId, 'backlog');
    await finishFlowStop(db, system(), runId, { [third.id]: 'copy kept' });
    expect([again, third].map(({ id }) => readFlowAttempt(db, id)!.reason)).toEqual(['stopped', 'copy kept']);
    const { run: resumed } = await resumeFlow(db, command(), change(taskId), runId);
    expect(next(resumed.id)).toEqual(['develop', 'b', undefined]);
  });
});

describe('сводка флоу для доски (7.10а)', () => {
  const summary = (taskId: string) => readTaskMoveStates(db, projectId).get(taskId);

  it('предложение до Start, затем этап, круг и место в очереди', async () => {
    const first = await proposed();
    expect(summary(first.taskId)?.proposal).toMatchObject({ state: 'ready', version: readFlowProposal(db, first.taskId)!.version });
    expect(summary(first.taskId)?.flow).toBeUndefined();
    const one = await started();
    const two = await started();
    expect(summary(one.taskId)?.flow).toMatchObject({ runId: one.runId, state: 'working', round: 1, stage: 'develop', waitReason: null, queue: 1, branchSha: null });
    expect(summary(two.taskId)?.flow).toMatchObject({ queue: 2 });
  });

  it('после сдачи — SHA ветки для Accept, после приёмки запуск остаётся для Return из Done', async () => {
    const { taskId, runId, seen } = await published();
    expect(summary(taskId)?.flow).toMatchObject({ runId, state: 'review', queue: null, branchSha: seen.codeSha });
    await acceptFlow(db, command(), seen);
    expect(summary(taskId)).toMatchObject({ owner: null, submitted: true, flow: { runId, state: 'released', branchSha: seen.codeSha } });
  });
});

describe('рабочее событие: `lastWorkAt` без роста версии', () => {
  const OLD = '2030-01-01T00:00:00.000Z';
  const lastNote = (taskId: string): unknown => (JSON.parse(String(db.prepare('SELECT data_json FROM task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(taskId)!['data_json'])) as { flow?: string }).flow;
  /** Действие пишет событие `flow`; работа ли это — видно по времени карточки, версия прежняя в обоих случаях. */
  async function step(taskId: string, flow: string, works: boolean, action: () => Promise<unknown>): Promise<void> {
    db.prepare('UPDATE tasks SET last_work_at = ? WHERE id = ?').run(OLD, taskId);
    const { version } = now(taskId);
    await action();
    expect({ flow: lastNote(taskId), works: now(taskId).lastWorkAt !== OLD, version: now(taskId).version }).toEqual({ flow, works, version });
  }

  it('этап, вопрос, ответ и сдача — работа; процесс, ожидание, напоминание, выход и копия — нет; повтор команды — тоже нет', async () => {
    const { taskId, runId } = await started(['develop']);
    let id = '';
    await step(taskId, 'stage', true, async () => { id = (await beginFlowStage(db, system(), { runId, stage: 'develop', headSha: 'sha-0' }, launch())).attempt.id; });
    const key = `flow:${id}:launch:1`;
    await step(taskId, 'process', false, () => beginFlowProcess(db, system(), id, key));
    await step(taskId, 'attempt', false, () => recordFlowProcess(db, system(), id, key, { pid: 41, startedAtProcess: null }));
    await step(taskId, 'attempt', false, () => recordFlowAttempt(db, system(), id, null, { workId: 'w-90', sessionId: id, turnId: 't-1' }));
    await step(taskId, 'remind', false, () => remindFlow(db, system(), id));
    const limit = { reason: 'limit' as const, attemptId: id, resetAt: null };
    await step(taskId, 'wait', false, () => waitFlow(db, system(), { taskId, runId }, limit));
    await step(taskId, 'wait-over', false, () => waitFlow(db, system(), { taskId, runId }, limit, false));
    await step(taskId, 'question', true, () => askFlow(db, agent(id), { taskId, attemptId: id, text: 'One?' }));
    await step(taskId, 'answer', true, () => answerFlow(db, command(), taskId, readFlowQuestions(db, taskId)[0]!.id, 'Yes'));
    const [by, result] = [agent(id), submission(taskId, id)];
    await step(taskId, 'handed-in', true, () => submitFlow(db, by, result));
    await step(taskId, 'handed-in', false, () => submitFlow(db, by, result));
    await step(taskId, 'stage-finished', false, () => finishFlowStage(db, system(), id, 'sha-1'));
    await step(taskId, 'copy-kept', false, () => keepFlowCopy(db, system(), id, 'busy'));
  });

  it('проверка — работа; решения человека продолжить и остановить — тоже', async () => {
    const { taskId, runId } = await started(['develop', 'test']);
    const first = await stage(runId, 'develop');
    await recordFlowAttempt(db, system(), first, 'give-up', { lastReply: 'Done' });
    await step(taskId, 'ask-again', true, () => go(taskId, 'ask-again', 'not-submitted', first));
    await recordFlowAttempt(db, system(), first, 'started');
    await recordFlowAttempt(db, system(), first, 'die');
    await step(taskId, 'continue', true, () => go(taskId, 'continue', 'interrupted', first));
    await recordFlowAttempt(db, system(), first, 'started');
    await recordFlowAttempt(db, system(), first, 'die');
    await step(taskId, 'start-over', true, () => go(taskId, 'start-over', 'interrupted', first));
    await recordFlowAttempt(db, system(), first, 'cancel', { reason: 'cancelled' });
    await develop(runId, 'sha-1');
    const checker = await stage(runId, 'test');
    await step(taskId, 'handed-in', true, () => submitFlow(db, agent(checker), submission(taskId, checker, { checks: checks(taskId, []) })));
    await step(taskId, 'stop', true, () => stopFlow(db, command(), runId, 'backlog'));
  });

  it('подсказка после третьей неудачи и разрешение новых возвратов — работа', async () => {
    const one = await started(['develop', 'test']);
    for (const sha of ['sha-1', 'sha-2', 'sha-3']) {
      await develop(one.runId, sha);
      await test(one.runId, 'pass', 'fail');
    }
    await step(one.taskId, 'hint', true, () => go(one.taskId, 'hint', 'criterion', null, 'Look at the cache'));
    const two = await started(['develop', 'test']);
    for (let n = 1; n <= 7; n += 1) {
      await develop(two.runId, `sha-${n}`);
      await (n % 2 === 0 ? test(two.runId, 'pass', 'fail') : test(two.runId, 'fail', 'pass'));
    }
    await step(two.taskId, 'allow-rework', true, () => go(two.taskId, 'allow-rework', 'rework'));
  }, 20_000);

  it('разбор запроса, правка и отказ от предложения — не работа', async () => {
    const { task } = await createTask(db, command(), { title: 'Request' });
    const lead = launch('lead');
    await step(task.id, 'parse', false, () => requestFlow(db, command(), change(task.id), lead, 'sha-0'));
    await begin(lead.attemptId);
    await step(task.id, 'handed-in', false, () => submitFlow(db, agent(lead.attemptId), submission(task.id, lead.attemptId, { output: content() })));
    await finishFlowStage(db, system(), lead.attemptId);
    const seen = () => ({ taskId: task.id, version: readFlowProposal(db, task.id)!.version });
    await step(task.id, 'proposal-edited', false, () => editFlowProposal(db, command(), seen(), content(['develop'])));
    await step(task.id, 'proposal-dismissed', false, () => dismissFlowProposal(db, command(), seen()));
  });
});

describe('«Ждёт вас» команды (8.1в)', () => {
  const needs = (taskId: string) => readAttention(db, projectId).items.filter((item) => item.taskId === taskId && item.snoozedUntil === null);

  it('предложение, затем вопрос; ответ убирает строку', async () => {
    const { taskId } = await proposed();
    expect(needs(taskId)).toMatchObject([{ kind: 'proposal', text: 'Team title', cause: 'team:proposal:2' }]);
    const { runId } = await started();
    const developer = await stage(runId, 'develop');
    const flow = run(runId).taskId;
    const { questionId } = await askFlow(db, agent(developer), { taskId: flow, attemptId: developer, text: 'Which one?', options: ['A', 'B'] });
    expect(needs(flow)).toMatchObject([{ kind: 'question', cause: `question:${questionId}`, text: 'Which one?', options: ['A', 'B'] }]);
    await answerFlow(db, command(), flow, questionId, 'A');
    expect(needs(flow)).toEqual([]);
  });

  it('новая остановка той же причины не прячется за отсрочкой прежней', async () => {
    const { runId, taskId } = await started();
    const developer = await stage(runId, 'develop');
    const limit = { reason: 'limit', attemptId: developer, resetAt: null } as const;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await waitFlow(db, system(), { taskId, runId }, limit);
      const first = needs(taskId)[0]!;
      expect(first).toMatchObject({ kind: 'stop', reason: 'limit' });
      await snoozeAttention(db, command(), { taskId, cause: first.cause, snooze: true });
      expect(needs(taskId)).toEqual([]);
      await waitFlow(db, system(), { taskId, runId }, limit, false);
      vi.setSystemTime(Date.now() + 1000);
      await waitFlow(db, system(), { taskId, runId }, limit);
      expect(needs(taskId)).toMatchObject([{ kind: 'stop', reason: 'limit' }]);
      expect(needs(taskId)[0]!.cause).not.toBe(first.cause);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('анализ (7.9б)', () => {
  const talkers = (count = 2) => Array.from({ length: count }, () => stagePlan('discuss'));
  const question = (count = 2, texts: string[] = []): FlowProposalContent => ({ title: 'Which way', route: 'analysis', criteria: texts.map((text) => ({ text, author: 'human' })), stages: talkers(count) });
  const FINDINGS = { answer: 'Take the first', options: [{ title: 'First', text: 'Less work' }, { title: 'Second', text: 'Cleaner' }], disagreements: ['Two wants to wait'], unknown: [] };
  async function analysed(count = 2, texts: string[] = []): Promise<{ taskId: string; runId: string }> {
    const { taskId } = await proposed(question(count, texts));
    return { taskId, runId: (await startFlow(db, command(), change(taskId), begun(taskId))).run.id };
  }
  /** Ход того, чья сейчас очередь. */
  async function turn(runId: string, output?: unknown): Promise<string> {
    const step = readFlowStep(db, runId);
    if (step?.kind !== 'stage') throw new Error(`no stage: ${JSON.stringify(step)}`);
    const { attempt } = await beginFlowStage(db, system(), { runId, stage: step.stage, part: step.part, headSha: 'sha-0' }, launch());
    await begin(attempt.id);
    // Говорят по одному: пока реплика идёт, следующую не начинают.
    expect(readFlowStep(db, runId)).toBeNull();
    await submitFlow(db, agent(attempt.id), submission(run(runId).taskId, attempt.id, { summary: `${step.stage} ${step.part ?? ''}`, ...(step.stage === 'findings' ? { output: output ?? FINDINGS } : {}) }));
    await finishFlowStage(db, system(), attempt.id);
    return attempt.id;
  }
  async function found(texts?: string[]): Promise<{ taskId: string; runId: string; attemptId: string }> {
    const flow = await analysed(2, texts);
    for (let i = 0; i < 3; i += 1) await turn(flow.runId);
    return { ...flow, attemptId: await turn(flow.runId) };
  }
  const chosen = (attemptId: string, option: number | null = 0): FlowLaunch => ({ ...launch('lead'), input: { chosen: { attemptId, option } } });

  it('реплики идут по очереди, выводы сразу кладут карточку в Review без ветки', async () => {
    const { taskId, runId } = await analysed(3);
    for (let i = 0; i < 6; i += 1) {
      expect(readFlowStep(db, runId)?.kind).toBe('stage');
      expect(now(taskId).column).toBe('in-progress');
      await turn(runId);
    }
    const attempts = readFlowAttempts(db, taskId).filter((one) => one.runId === runId);
    expect(attempts.map((one) => one.part || one.stage)).toEqual(['position:1', 'position:2', 'position:3', 'reply:2', 'reply:3', 'findings']);
    // Один агент и один вендор, а сессии у всех разные.
    expect(new Set(attempts.map((one) => one.sessionId)).size).toBe(6);
    expect(now(taskId).column).toBe('review');
    expect(run(runId)).toMatchObject({ state: 'review', route: 'analysis', branch: null, branchSha: null, headSha: 'sha-0' });
    expect(readFlowFindings(db, taskId)).toMatchObject({ runId, findings: FINDINGS });
    expect(readFlowDiscussion(db, readFlowRun(db, runId)!).map(({ part }) => part)).toEqual(['position:1', 'position:2', 'position:3', 'reply:2', 'reply:3']);
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ analysis: true, route: 'analysis', submitted: true });
    expect(readAttention(db, projectId).items).toMatchObject([{ taskId, kind: 'findings', text: 'Take the first' }]);
  });

  it('чужую очередь занять нельзя, а сданное с ошибками не принято', async () => {
    const { taskId, runId } = await analysed();
    await expect(beginFlowStage(db, system(), { runId, stage: 'discuss', part: 'position:2', headSha: 'sha-0' }, launch())).rejects.toMatchObject(conflict);
    await expect(beginFlowStage(db, system(), { runId, stage: 'findings', headSha: 'sha-0' }, launch())).rejects.toMatchObject(conflict);
    for (let i = 0; i < 3; i += 1) await turn(runId);
    await expect(turn(runId, { answer: '', options: [{ title: 'A' }] })).rejects.toMatchObject({ code: 'flow-invalid', problems: expect.arrayContaining([expect.stringContaining('output.answer'), expect.stringContaining('output.options[0].text'), expect.stringContaining('output.disagreements')]) });
    expect(now(taskId).column).toBe('in-progress');
  });

  it('новое условие начинает обсуждение заново, в том числе из Review', async () => {
    const { taskId, runId } = await found(['Compare the cost']);
    expect(run(runId).state).toBe('review');
    const kept = criteria(taskId).map(({ id, text }) => ({ id, text }));
    await changeFlowCriteria(db, command(), change(taskId), [...kept, { text: 'And the time' }]);
    expect(now(taskId).column).toBe('in-progress');
    expect(readFlowStep(db, runId)).toEqual({ kind: 'stage', stage: 'discuss', part: 'position:1' });
  });

  it('принять и вернуть анализ нельзя, прочитанный закрыт своим видом', async () => {
    const { taskId, runId } = await found();
    const seen = { taskId, runId, codeSha: 'sha-0', criteriaVersion: now(taskId).criteriaVersion };
    await expect(acceptFlow(db, command(), seen)).rejects.toMatchObject(conflict);
    await expect(returnFlow(db, command(), { ...seen, version: now(taskId).version, column: 'review' }, 'More')).rejects.toMatchObject(conflict);
    await expect(closeFlowFindings(db, agent('x'), { ...change(taskId), runId })).rejects.toMatchObject({ code: 'task-forbidden' });
    const read = command();
    const at = { ...change(taskId), runId };
    await closeFlowFindings(db, read, at);
    await closeFlowFindings(db, read, at);
    expect(now(taskId)).toMatchObject({ column: 'done', closed: { kind: 'analysis' } });
    expect(run(runId).releasedAt).not.toBeNull();
    expect(readFlowDecisions(db, taskId).map(({ kind }) => kind)).toEqual(['start', 'read']);
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ analysis: true, route: 'analysis', flow: { runId, state: 'released' } });
    const state = { ...readTaskMoveStates(db, projectId).get(taskId)!, from: 'done' as const, proposal: null, rule: false };
    expect(decideTaskMove(state, 'in-progress')).toMatchObject({ allowed: true, requires: [], offers: ['implement'] });
  });

  it.each(['review', 'done'] as const)('«Implement» из %s: та же карточка, новый разбор, до Start ничего не идёт', async (column) => {
    const { taskId, runId, attemptId } = await found(['Compare the cost']);
    if (column === 'done') await closeFlowFindings(db, command(), { ...change(taskId), runId });
    const { number } = now(taskId);
    const seen = () => ({ ...change(taskId), runId, column });
    await expect(implementFlow(db, agent('x'), seen(), chosen(attemptId), 'sha-0')).rejects.toMatchObject({ code: 'task-forbidden' });
    for (const wrong of [chosen(attemptId, 2), chosen(attemptId, null), chosen('other'), launch('lead')]) await expect(implementFlow(db, command(), seen(), wrong, 'sha-0')).rejects.toMatchObject(conflict);
    await expect(implementFlow(db, command(), { ...seen(), column: column === 'review' ? 'done' : 'review' }, chosen(attemptId), 'sha-0')).rejects.toMatchObject(conflict);
    const go = command();
    const start = chosen(attemptId, 1);
    const at = seen();
    await implementFlow(db, go, at, start, 'sha-0');
    await implementFlow(db, go, at, start, 'sha-0');
    expect(now(taskId)).toMatchObject({ number, column: 'backlog', closed: null });
    expect(readOpenRun(db, taskId)).toBeNull();
    expect(readFlowAttempts(db, taskId).filter(({ stage }) => stage === 'parse')).toHaveLength(2);
    expect(readFlowDecisions(db, taskId).at(-1)).toMatchObject({ kind: 'implement', attemptId, note: 'Second' });
    expect(readFlowChoice(db, taskId)).toMatchObject({ choice: { option: 1 }, findings: FINDINGS });

    await begin(start.attemptId);
    await submitFlow(db, agent(start.attemptId), submission(taskId, start.attemptId, { output: content() }));
    await finishFlowStage(db, system(), start.attemptId);
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ route: 'change' });
    const { run: next } = await startFlow(db, command(), change(taskId), begun(taskId));
    expect(next).toMatchObject({ route: 'change', state: 'working' });
    expect(next.id).not.toBe(runId);
    expect(criteria(taskId).map(({ text }) => text)).toEqual(['Works', 'Is fast']);
    expect(readFlowStep(db, next.id)).toEqual({ kind: 'stage', stage: 'develop' });
    // Выводы остались у задачи.
    expect(readFlowFindings(db, taskId)).toMatchObject({ runId, findings: FINDINGS });
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ analysis: false, route: 'change' });
  });

  it('остановленный анализ закрыт человеком, а не «без приёмки»', async () => {
    const { taskId, runId } = await analysed();
    await turn(runId);
    await stopFlow(db, command(), runId, 'done');
    await finishFlowStop(db, system(), runId);
    expect(now(taskId)).toMatchObject({ column: 'done', closed: { kind: 'manual' } });
    expect(readTaskMoveStates(db, projectId).get(taskId)).toMatchObject({ route: 'analysis' });
  });

  it('продолженный анализ не повторяет сказанного, а готовые выводы сразу возвращаются в Review', async () => {
    const { taskId, runId } = await analysed();
    const halt = async (id: string, to: 'backlog' | 'done') => {
      await stopFlow(db, command(), id, to);
      await finishFlowStop(db, system(), id);
    };
    const resume = async (id: string) => (await resumeFlow(db, command(), change(taskId), id));
    await turn(runId);
    await turn(runId);
    await halt(runId, 'backlog');
    const second = (await resume(runId)).run.id;
    expect(run(second)).toMatchObject({ route: 'analysis', previousRunId: runId });
    expect(readFlowStep(db, second)).toEqual({ kind: 'stage', stage: 'discuss', part: 'reply:2' });
    await turn(second);
    expect(readFlowDiscussion(db, run(second)).map(({ part }) => part)).toEqual(['position:1', 'position:2', 'reply:2']);
    const attemptId = await turn(second);
    await halt(second, 'done');

    const third = await resume(second);
    expect(third).toMatchObject({ task: { column: 'review', closed: null }, run: { state: 'review' } });
    const seen = { ...change(taskId), runId: third.run.id, column: 'review' as const };
    await implementFlow(db, command(), seen, chosen(attemptId), 'sha-0');
    expect(now(taskId).column).toBe('backlog');
  });

  it('состав идущего анализа не меняют и на части его не делят', async () => {
    const { taskId, runId } = await analysed();
    await expect(changeFlowStages(db, command(), { taskId, runId, attemptId: null }, [{ stage: 'test', was: null, agent: 'dev' }])).rejects.toMatchObject(conflict);
    await expect(splitFlow(db, system(), runId, [{ id: 'a', title: 'A', criterionIds: [], after: [] }])).rejects.toMatchObject(conflict);
    expect(run(runId)).toMatchObject({ stages: talkers(), parts: [] });
  });

  describe('обсудить перед планом', () => {
    const both = (stages: FlowStage[] = ['plan', 'develop', 'test', 'review']): FlowProposalContent => ({ ...content(stages), route: 'analysis-change', stages: [...talkers(), ...content(stages).stages] });
    const next = (runId: string): string => {
      const step = readFlowStep(db, runId);
      return step?.kind === 'stage' ? step.part ?? step.stage : String(step?.kind);
    };
    async function discussed(stages?: FlowStage[]): Promise<{ taskId: string; runId: string }> {
      const { taskId } = await proposed(both(stages));
      const { run: { id: runId } } = await startFlow(db, command(), change(taskId), begun(taskId));
      for (let i = 0; i < 4; i += 1) await turn(runId);
      return { taskId, runId };
    }
    async function planned(runId: string): Promise<void> {
      const id = await stage(runId, 'plan');
      await submitFlow(db, agent(id), submission(run(runId).taskId, id));
      await finishFlowStage(db, system(), id);
    }

    it('после выводов человека не ждут: план, разработка и обычная приёмка', async () => {
      const { taskId, runId } = await discussed();
      expect([next(runId), now(taskId).column, run(runId).waits]).toEqual(['plan', 'in-progress', []]);
      expect(readFlowFindings(db, taskId)).toMatchObject({ runId, findings: FINDINGS });
      await planned(runId);
      await develop(runId, 'sha-1');
      await test(runId);
      await review(runId);
      await publishFlow(db, system(), runId, { branch: 'flow/b-001', sha: 'sha-1' });
      expect(readTaskMoveStates(db, projectId).get(taskId)?.analysis).toBeFalsy();
      const seen = { taskId, runId, codeSha: 'sha-1', criteriaVersion: now(taskId).criteriaVersion };
      await returnFlow(db, command(), { ...seen, version: now(taskId).version, column: 'review' }, 'More');
      // Возврат ни говорить, ни планировать заново не просит.
      expect(next(runId)).toBe('develop');
    });

    it('Stop посреди разговора и после выводов сказанного не теряет', async () => {
      const { taskId } = await proposed(both());
      const { run: { id: first } } = await startFlow(db, command(), change(taskId), begun(taskId));
      await turn(first);
      const again = async (runId: string): Promise<string> => {
        await stopFlow(db, command(), runId, 'backlog');
        await finishFlowStop(db, system(), runId);
        return (await resumeFlow(db, command(), change(taskId), runId)).run.id;
      };
      const second = await again(first);
      expect(next(second)).toBe('position:2');
      for (let i = 0; i < 3; i += 1) await turn(second);
      expect(next(await again(second))).toBe('plan');
    });

    it('новое условие до готового плана начинает разговор заново, после него — нет', async () => {
      const { taskId, runId } = await discussed();
      const add = (text: string) => changeFlowCriteria(db, command(), change(taskId), [...criteria(taskId).map(({ id, text: known }) => ({ id, text: known })), { text }]);
      await add('Third');
      expect(next(runId)).toBe('position:1');
      for (let i = 0; i < 4; i += 1) await turn(runId);
      await planned(runId);
      await add('Fourth');
      expect(next(runId)).toBe('develop');
    });

    it('команду правят и делят на части, участники разговора остаются', async () => {
      const { taskId, runId } = await discussed();
      await changeFlowStages(db, command(), { taskId, runId, attemptId: null }, [{ stage: 'plan', was: 'dev', agent: null }]);
      expect(run(runId).stages.map((one) => one.stage)).toEqual(['discuss', 'discuss', 'develop', 'test', 'review']);
      expect(next(runId)).toBe('develop');
      await splitFlow(db, system(), runId, [{ id: 'a', title: 'A', criterionIds: [], after: [] }, { id: 'b', title: 'B', criterionIds: [], after: [] }]);
      expect(next(runId)).toBe('a');
      // Часть ждёт ответа человека — независимая начинает, как в обычном изменении.
      const { attempt } = await beginFlowStage(db, system(), { runId, stage: 'develop', part: 'a', headSha: 'sha-0' }, launch());
      await askFlow(db, agent(await begin(attempt.id)), { taskId, attemptId: attempt.id, text: 'Which one?' });
      expect([run(runId).state, next(runId)]).toEqual(['waiting', 'b']);
    });

    it('без разговора, с одним участником и с повтором этапа предложение не принято', () => {
      const errors = (output: FlowProposalContent) => { const parsed = parseFlowSubmission({ stage: 'parse', output, criteria: [] }); return parsed.ok ? [] : parsed.errors; };
      expect(errors(both())).toEqual([]);
      expect(errors({ ...both(), stages: content().stages })).toEqual([expect.stringContaining('"discuss" 2 or 3 times')]);
      expect(errors({ ...both(), stages: [stagePlan('discuss'), ...content().stages] })).toEqual([expect.stringContaining('"discuss" 2 or 3 times')]);
      expect(errors({ ...both(), stages: [...both().stages, stagePlan('develop')] })).toEqual([expect.stringContaining('listed twice')]);
      expect(errors({ ...both(), stages: talkers() })).toEqual([expect.stringContaining('"develop"')]);
    });
  });

  it('человек сам меняет маршрут предложения', async () => {
    const { taskId } = await proposed();
    const edit = (next: FlowProposalContent) => editFlowProposal(db, command(), { taskId, version: readFlowProposal(db, taskId)!.version }, next);
    for (const wrong of [{ ...question(), stages: talkers(1) }, { ...question(), stages: talkers(4) }, { ...question(), stages: content().stages }, { ...content(), stages: talkers() }, { ...content(), route: 'analysis-change' as const }]) {
      await expect(edit(wrong)).rejects.toMatchObject({ code: 'flow-invalid' });
    }
    await edit(question());
    expect(readFlowProposal(db, taskId)!.content).toMatchObject({ route: 'analysis', criteria: [] });
  });
});
