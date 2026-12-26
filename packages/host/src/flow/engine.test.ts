/** Движок флоу (7.3г): настоящие база, git, карта и процессы-заглушки; обрыв хоста до и после каждой границы. */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  answerFlow, askFlow, changeFlowCriteria, changeFlowStages, closeWorkDb, continueFlow, createTask, implementFlow, grantTrust, isAlive, openTaskProject, processStartedAt, readFlowAttempt, readFlowAttempts, readFlowCriteria, readFlowFindings, readFlowKeptCopies, readFlowProcess,
  readFlowProposal, readFlowQuestions, readFlowRun, readFlowSteps, readMap, readTask, recordFlowAttempt, requestFlow, resumeFlow, returnFlow, saveConfig, splitFlow, startFlow, stopFlow, submitFlow, workDb,
  type FlowAttempt, type FlowRun, type FlowStage, type FlowStagePlan, type ParleyAgent, type SessionActivity, type TaskCommand, DEFAULT_FLOW_SETTINGS, setTaskSettings,
} from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityService } from '../activity/activity-service.js';
import type { HostContext } from '../context.js';
import { createPtyManager, type PtyManager } from '../pty/pty-manager.js';
import { createSessionsService, type SessionsService } from '../sessions/sessions-service.js';
import type { WorksService } from '../works/works-service.js';
import { DELIVERY_UNKNOWN } from './actions.js';
import { createFlowEngine, type RunningFlowEngine } from './engine.js';
import { createFlowLaunches } from './launch.js';
import { copyProcesses } from './processes.js';
import type { FlowAgentProblem } from './ready.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Где «умирает хост»: до или после вызова. После смерти ни запись, ни git больше не проходят. */
const crash = vi.hoisted(() => ({ at: '', when: 'before', dead: false }));
const mortal = vi.hoisted(() => (names: string[], module: Record<string, unknown>): Record<string, unknown> => ({
  ...module,
  ...Object.fromEntries(names.map((name) => [name, async (...args: unknown[]) => {
    const die = (): never => { crash.dead = true; throw new Error('the host is dead'); };
    if (crash.dead || (crash.at === name && crash.when === 'before')) die();
    const result = await (module[name] as (...all: unknown[]) => unknown)(...args);
    if (crash.dead || (crash.at === name && crash.when === 'after')) die();
    return result;
  }])),
}));
vi.mock('@parley/core', async (original) => mortal([
  'createPendingSession', 'recordFlowAttempt', 'beginFlowProcess', 'recordFlowProcess', 'settleFlowStep', 'beginFlowStage', 'beginFlowCapture', 'finishFlowStage', 'publishFlow', 'finishFlowStop', 'redoFlowPart',
], await original()));
vi.mock('./git.js', async (original) => mortal(['claimCopy', 'takeSnapshot', 'mergePart', 'moveFlowHead', 'issueBranch', 'removeFlowCopy', 'discardFlowCopy'], await original()));

/** Система, где не узнать, кто работает в папке. */
const blind = vi.hoisted(() => ({ on: false }));
vi.mock('./processes.js', async (original) => {
  const real = await original<typeof import('./processes.js')>();
  return { ...real, copyProcesses: async (copy: string) => (blind.on ? null : real.copyProcesses(copy)), closeLostProcess: async (copy: string, since: string) => !blind.on && real.closeLostProcess(copy, since) };
});

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
let root = '';
let project = '';
let projectId = '';
let key = 0;
let pty: PtyManager;
let sessions: SessionsService;
let engine: RunningFlowEngine;
let live: Map<string, SessionActivity>;
let listeners: Set<(ref: SessionRef) => void>;
let sent: string[] = [];
let launched: string[] = [];
let logged: unknown[] = [];
let problems: Record<string, FlowAgentProblem> = {};
/** Что случилось, пока движок проверял готовность этого агента. */
let meanwhile: { agent: string; act: () => Promise<unknown> } | null = null;
let free = 0;
let slow: (() => Promise<unknown>) | null = null;
let typing: ((ref: SessionRef) => Promise<{ inserted: boolean; submitted: boolean; reason: null }>) | null = null;

const db = () => workDb();
const command = (actor = 'human'): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor, generation: 1 });
const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const host = (): HostContext => ({
  version: '0.0.0', startedAt: '', paths: { dir: '', socket: '', token: '', pid: '', log: '' }, log: { info: () => {}, warn: () => {}, error: () => {} },
  clients: () => [], liveSessions: () => 0, broadcast: () => {}, onShutdown: () => {}, shutdown: async () => {}, busy: () => {}, hold: () => {},
});
const agent = (stem: string): ParleyAgent => ({ stem, id: `parley:${stem}`, name: stem, description: '', tools: [], instructions: `Work as ${stem}.`, mode: 'reads', color: 'blue', provider: 'claude', hash: stem }) as unknown as ParleyAgent;
const still: SessionActivity = {
  activity: 'idle', subagents: 0, tasks: [], waitingFor: null, heldByBackground: false, runningBackground: [], turnEndedAt: null, turnBoundaryAt: null, lastEventAt: null,
  source: 'hooks', hooksMissing: false, need: null,
} as unknown as SessionActivity;

/** Хост поднимается на том же диске: в памяти у него ничего нет. */
async function boot(): Promise<void> {
  Object.assign(crash, { at: '', dead: false });
  live = new Map();
  listeners = new Set();
  const activity = {
    start: async () => {}, stop: async () => {}, markSeen: () => {}, logFile: () => null, onChange: (listener: (ref: SessionRef) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    get: (ref: SessionRef) => ({ activity: live.get(refKey(ref)) ?? (pty.get(ref) ? still : undefined) }),
  } as unknown as ActivityService;
  const works = { start: async () => {}, snapshot: () => ({ entries: [], branches: {} }), entry: () => undefined, firstReadDone: () => false, onChange: () => () => {}, stop: async () => {} } as unknown as WorksService;
  const launches = createFlowLaunches(workDb);
  pty = createPtyManager(host());
  sessions = createSessionsService(host(), works, pty, activity, { flow: launches });
  await launches.recover();
  engine = createFlowEngine({
    database: workDb, launches: { ...launches, prepare: async (...at) => { await slow?.(); return launches.prepare(...at); } }, pty, activity,
    sessions: { ...sessions, launch: async (ref, ...rest) => { if (crash.dead) throw new Error('the host is dead'); launched.push(ref.sessionId); return sessions.launch(ref, ...rest); } },
    send: async ({ ref, text }) => { sent.push(text); return typing === null ? { inserted: true, submitted: true, reason: null } : typing(ref); },
    ready: async (_project, { provider, model }) => {
      const now = meanwhile;
      if (now?.agent === (model ?? provider)) {
        meanwhile = null;
        await now.act();
      }
      return problems[model ?? provider] ?? null;
    },
    readAgent: async (stem) => (stem === 'gone' ? null : { status: 'valid', agent: { ...agent(stem), model: stem } }),
    listAgents: async () => ({ agents: [agent('dev')] }), lastReply: async () => 'I think it is done',
    log: { warn: (line, data) => { logged.push([line, data]); } }, tickMs: 60_000, freeBytes: async () => free,
  });
  engine.start();
  await engine.settled(project);
}
/** Хост умер: его процессы тоже. */
async function reboot(): Promise<void> {
  await engine.stop();
  crash.dead = false;
  crash.at = '';
  await sessions.stopAll();
  await boot();
}

const plan = (stage: FlowStage, extra: Partial<FlowStagePlan> = {}): FlowStagePlan => ({ stage, agent: stage, spares: [], why: '', namedByHuman: false, ...extra });
const ALL = [plan('develop'), plan('test'), plan('review')];
const runOf = (id: string): FlowRun => readFlowRun(db(), id)!;
const attemptsOf = (id: string): FlowAttempt[] => readFlowAttempts(db(), runOf(id).taskId).filter(({ runId }) => runId === id);
const last = (id: string): FlowAttempt => attemptsOf(id).at(-1)!;
const refOf = ({ workId, sessionId }: FlowAttempt): SessionRef => ({ projectPath: project, workId: workId!, sessionId: sessionId! });
const waitsOf = (id: string): string[] => runOf(id).waits.map(({ reason }) => reason);

/** Карточка, которую команда уже разобрала, и её Start. */
async function start(stages = ALL, route: FlowRun['route'] = 'change'): Promise<string> {
  const { task } = await createTask(db(), command(), { title: 'Blue button' });
  const { launch, baseSha } = await engine.planParse(project, task.id, 'planner', { criteria: ['It is blue'], wishes: 'Be quick' });
  await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
  const parse = await running(() => readFlowAttempts(db(), task.id)[0]!);
  await submitFlow(db(), command(`${parse.workId}/${parse.sessionId}`), {
    taskId: task.id, attemptId: parse.id, criteriaVersion: parse.criteriaVersion, summary: 'Plan', artifacts: [],
    output: { title: 'Blue button', route, criteria: [{ text: 'It is blue', author: 'human' }], stages },
  });
  await turn(parse);
  await until(() => readFlowAttempts(db(), task.id)[0]!.state === 'finished');
  const { run } = await startFlow(db(), command(), { taskId: task.id, version: readTask(db(), projectId, task.id)!.version }, { proposalVersion: readFlowProposal(db(), task.id)!.version, headSha: baseSha });
  return run.id;
}
async function until(done: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; ; await sleep(10)) {
    await engine.settled(project);
    if (done()) return;
    if (Date.now() > end) throw new Error(`Timed out. ${JSON.stringify([db().prepare('SELECT stage, state, reason FROM task_attempts ORDER BY created_at').all(), readFlowSteps(db(), projectId).map(({ key: step, begun }) => [step, begun]), launched, logged.slice(-3)])}`);
  }
}
/** Ждёт, пока у попытки появится живой процесс. */
async function running(read: () => FlowAttempt): Promise<FlowAttempt> {
  await until(() => read()?.state === 'running' && pty.get(refOf(read())) !== undefined);
  return read();
}
async function signal(attempt: FlowAttempt, change: Partial<SessionActivity>): Promise<void> {
  const ref = refOf(attempt);
  live.set(refKey(ref), { ...still, ...live.get(refKey(ref)), ...change });
  for (const listener of listeners) listener(ref);
  await engine.settled(project);
}
/** Агент закончил ход. */
async function turn(attempt: FlowAttempt, change: Partial<SessionActivity> = {}): Promise<void> {
  await sleep(5);
  const at = new Date().toISOString();
  await signal(attempt, { activity: 'idle', turnEndedAt: at, turnBoundaryAt: at, need: null, ...change });
}
async function handIn(attempt: FlowAttempt, verdict: 'pass' | 'fail' = 'pass'): Promise<void> {
  const { taskId, id, stage, criteriaVersion } = attempt;
  const criterionId = readFlowCriteria(db(), taskId).find(({ removedAt }) => removedAt === null)!.id;
  if (stage === 'develop') await writeFile(path.join(attempt.copyPath!, 'b.txt'), `blue ${attempt.number}\n`);
  await submitFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), {
    taskId, attemptId: id, criteriaVersion, summary: 'Done', artifacts: [],
    ...(stage === 'test' ? { checks: [verdict === 'pass' ? { criterionId, verdict, evidence: 'Seen' } : { criterionId, verdict, expected: 'blue', actual: 'red' }] } : {}),
    ...(stage === 'review' ? { output: { verdict: 'approved', notes: [] } } : {}),
  });
}
async function finish(attempt: FlowAttempt, verdict?: 'pass' | 'fail'): Promise<void> {
  await handIn(attempt, verdict);
  await turn(attempt);
}
const stageOf = async (runId: string, stage: FlowStage, number = 1): Promise<FlowAttempt> => running(() => attemptsOf(runId).find((one) => one.stage === stage && one.number === number)!);

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-flow-engine-')));
  project = path.join(root, 'project');
  blind.on = false;
  meanwhile = null;
  free = 1e12;
  [sent, launched, logged, problems, slow, typing] = [[], [], [], {}, null, null];
  for (const [name, value] of Object.entries({ HOME: root, PARLEY_HOME: path.join(root, 'home'), PARLEY_CLAUDE_BIN: STUB, PARLEY_SKILL_NAVIGATOR: '0', CLAUDE_CONFIG_DIR: undefined })) vi.stubEnv(name, value);
  execFileSync('git', ['init', '-q', '-b', 'main', project]);
  await writeFile(path.join(project, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  // Правила команды Parley кладёт в проект сам.
  await writeFile(path.join(project, '.git', 'info', 'exclude'), 'PARLEY.md\n');
  projectId = (await openTaskProject(db(), project)).id;
  db().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  await saveConfig({ worktreeRoot: path.join(root, 'копии') });
  await grantTrust(project, 'window');
  await boot();
});
afterEach(async () => {
  await engine.stop();
  Object.assign(crash, { at: '', dead: false });
  await sessions.stopAll();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('путь задачи', () => {
  it('разбор, разработка, тесты и ревью доводят до ветки; каждый этап в своей копии, мусор проверки в результат не попал, копии убраны', async () => {
    const runId = await start();
    const develop = await stageOf(runId, 'develop');
    expect(develop.brief).toContain('Work as develop.');
    await finish(develop);
    const test = await stageOf(runId, 'test');
    expect(readFileSync(path.join(test.copyPath!, 'b.txt'), 'utf8')).toBe('blue 1\n');
    await writeFile(path.join(test.copyPath!, 'junk.txt'), 'junk');
    await finish(test);
    await finish(await stageOf(runId, 'review'));
    await until(() => runOf(runId).state === 'review');
    const run = runOf(runId);
    expect(git('show', `${run.branch}:b.txt`)).toBe('blue 1');
    expect(git('ls-tree', '--name-only', run.branch!)).toBe('a.txt\nb.txt');
    expect(git('rev-parse', run.branch!)).toBe(run.branchSha);
    expect(attemptsOf(runId).map(({ stage, state }) => [stage, state])).toEqual([['develop', 'finished'], ['test', 'finished'], ['review', 'finished']]);
    expect(attemptsOf(runId).filter(({ copyPath }) => existsSync(copyPath!))).toEqual([]);
    expect(readFlowSteps(db(), projectId)).toEqual([]);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('провал возвращает разработчика с тем, что увидел тестировщик; Return — с замечанием человека', async () => {
    const runId = await start([plan('develop'), plan('test')]);
    await finish(await stageOf(runId, 'develop'));
    await finish(await stageOf(runId, 'test'), 'fail');
    const again = await stageOf(runId, 'develop', 2);
    expect(again.input?.remarks).toEqual(['It is blue: expected blue, got red']);
    await finish(again);
    await finish(await stageOf(runId, 'test', 2));
    await until(() => runOf(runId).state === 'review');
    const run = runOf(runId);
    const task = readTask(db(), projectId, run.taskId)!;
    await returnFlow(db(), command(), { taskId: task.id, runId, codeSha: run.branchSha!, criteriaVersion: task.criteriaVersion, version: task.version, column: 'review' }, 'Make it darker');
    engine.wake(project);
    await until(() => last(runId).round === 2 && last(runId).state === 'running');
    expect([last(runId).input, last(runId).brief.includes('Make it darker')]).toEqual([null, true]);
  });

  it('агент не готов: берётся запасной, а названного человеком не заменяют', async () => {
    problems = { develop: { reason: 'setup', text: 'Sign in first' } };
    const spare = await start([plan('develop', { spares: ['gone', 'other'] })]);
    expect((await stageOf(spare, 'develop')).agent).toBe('other');
    expect(runOf(spare).stages[0]!.why).toBe('Round 1: other instead of develop. Sign in first');
    const named = await start([plan('develop', { spares: ['other'], namedByHuman: true })]);
    await until(() => runOf(named).state === 'waiting');
    expect(runOf(named).waits).toEqual([{ reason: 'setup', stage: 'develop', agent: 'develop', detail: 'Sign in first' }]);
    expect(await engine.startCheck(project, [plan('develop', { namedByHuman: true }), plan('test')])).toMatchObject({ uncommitted: 0, problems: [{ stage: 'develop', text: 'Sign in first' }] });
  });
});

describe('анализ', () => {
  const FINDINGS = { answer: 'Blue is taken', options: [{ title: 'Use navy', text: 'Close to blue' }, { title: 'Keep it', text: 'No work' }], disagreements: [], unknown: [] };
  /** Очередной участник говорит и заканчивает ход; черновики в его копии никуда не попадут. */
  async function speak(runId: string, part: string): Promise<FlowAttempt> {
    const attempt = await running(() => attemptsOf(runId).find((one) => (one.part || one.stage) === part)!);
    await writeFile(path.join(attempt.copyPath!, 'a.txt'), `rewritten by ${part}\n`);
    await writeFile(path.join(attempt.copyPath!, 'draft.txt'), 'draft');
    await submitFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), {
      taskId: attempt.taskId, attemptId: attempt.id, criteriaVersion: attempt.criteriaVersion, summary: `Words of ${part}`, artifacts: [], ...(part === 'findings' ? { output: FINDINGS } : {}),
    });
    await turn(attempt);
    return attempt;
  }

  it('мнения вслепую, потом ответы и выводы; хост перезапускали, а проект не изменился', async () => {
    const before = git('for-each-ref');
    const runId = await start([plan('discuss', { agent: 'one' }), plan('discuss', { agent: 'one' })], 'analysis');
    const first = await speak(runId, 'position:1');
    const second = await speak(runId, 'position:2');
    expect(first.brief).toContain('You are one (1).');
    expect(second.brief).toContain('You are one (2).');
    expect(second.brief).not.toContain('Words of');
    await until(() => last(runId).part === 'reply:2' && last(runId).state === 'running');
    await reboot();
    if (runOf(runId).state === 'paused') {
      await continueFlow(db(), command(), { taskId: first.taskId, kind: 'continue', reason: 'interrupted', attemptId: last(runId).id });
      engine.wake(project);
    }
    const reply = await speak(runId, 'reply:2');
    expect(reply.brief).toContain('### one (1)\nWords of position:1');
    const findings = await speak(runId, 'findings');
    expect(findings.brief).toContain('Words of reply:2');
    await until(() => runOf(runId).state === 'review' && attemptsOf(runId).every(({ copyPath }) => !existsSync(copyPath!)));

    expect(attemptsOf(runId).map(({ part, state }) => [part, state])).toEqual([['position:1', 'finished'], ['position:2', 'finished'], ['reply:2', 'finished'], ['', 'finished']]);
    expect(new Set(attemptsOf(runId).map(({ sessionId }) => sessionId)).size).toBe(4);
    expect(runOf(runId)).toMatchObject({ branch: null, branchSha: null });
    expect(readTask(db(), projectId, first.taskId)!.column).toBe('review');
    expect(readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('a\n');
    expect(git('status', '--porcelain')).toBe('');
    // Внутренний указатель запуска остаётся, ветки — нет.
    expect(git('for-each-ref', 'refs/heads')).toBe(before);
  });

  it('обсудить перед планом: выводы сами идут в план, а разработчик начинает с чистого кода', async () => {
    const on = { ...DEFAULT_FLOW_SETTINGS, discussBeforePlan: true };
    await setTaskSettings(db(), command(), { stallHours: 72, previous: 72, flow: on, previousFlow: DEFAULT_FLOW_SETTINGS });
    const runId = await start([plan('discuss', { agent: 'one' }), plan('discuss', { agent: 'two' }), plan('plan'), plan('develop')], 'analysis-change');
    const parse = readFlowAttempts(db(), runOf(runId).taskId)[0]!;
    expect(parse).toMatchObject({ input: { discussBeforePlan: true }, brief: expect.stringContaining('"analysis-change"') });
    expect((await speak(runId, 'position:1')).brief).toContain('You are one.');
    expect((await speak(runId, 'position:2')).brief).toContain('The team will make this change after the discussion');
    expect((await speak(runId, 'reply:2')).agent).toBe('two');
    expect((await speak(runId, 'findings')).agent).toBe('one');
    const planned = await stageOf(runId, 'plan');
    for (const words of ['Blue is taken', '- Use navy: Close to blue\n- Keep it: No work']) expect(planned.brief).toContain(words);
    await submitFlow(db(), command(`${planned.workId}/${planned.sessionId}`), {
      taskId: planned.taskId, attemptId: planned.id, criteriaVersion: planned.criteriaVersion, summary: 'Paint it navy', artifacts: [],
    });
    await turn(planned);
    const develop = await stageOf(runId, 'develop');
    expect(develop.brief).toContain('Paint it navy');
    expect(develop.brief).not.toContain('Blue is taken');
    expect(readFileSync(path.join(develop.copyPath!, 'a.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(path.join(develop.copyPath!, 'draft.txt'))).toBe(false);
  });

  it('план из команды убрали — выводы обсуждения читают и тот, кто делит, и разработчик', async () => {
    const runId = await start([plan('discuss', { agent: 'one' }), plan('discuss', { agent: 'two' }), plan('split'), plan('develop')], 'analysis-change');
    for (const part of ['position:1', 'position:2', 'reply:2', 'findings']) await speak(runId, part);
    const split = await stageOf(runId, 'split');
    expect(split.brief).toContain('Blue is taken');
    const [criterion] = readFlowCriteria(db(), split.taskId);
    await submitFlow(db(), command(`${split.workId}/${split.sessionId}`), {
      taskId: split.taskId, attemptId: split.id, criteriaVersion: split.criteriaVersion, summary: 'One part', artifacts: [], output: { parts: [{ id: 'a', title: 'Theme', criterionIds: [criterion!.id], after: [] }] },
    });
    await turn(split);
    expect((await stageOf(runId, 'develop')).brief).toContain('Blue is taken');
  });

  it('за участника говорил запасной — ему и остальным называют его имя', async () => {
    problems = { two: { reason: 'setup', text: 'Sign in first' } as unknown as FlowAgentProblem };
    const runId = await start([plan('discuss', { agent: 'one' }), plan('discuss', { agent: 'two', spares: ['three'] })], 'analysis');
    await speak(runId, 'position:1');
    const second = await speak(runId, 'position:2');
    expect([second.agent, second.brief]).toEqual(['three', expect.stringContaining('You are three.')]);
    expect((await speak(runId, 'reply:2')).brief).toContain('### three\nWords of position:2');
    expect((await speak(runId, 'findings')).brief).toContain('### three\nWords of reply:2');
  });

  it('«Implement»: разбор и разработчик читают выводы, выбранный вариант и прежние ответы человека', async () => {
    const runId = await start([plan('discuss', { agent: 'one' }), plan('discuss', { agent: 'two' })], 'analysis');
    const asked = await running(() => attemptsOf(runId)[0]!);
    await askFlow(db(), command(`${asked.workId}/${asked.sessionId}`), { taskId: asked.taskId, attemptId: asked.id, text: 'Which shade?' });
    await turn(asked);
    await answerFlow(db(), command(), asked.taskId, readFlowQuestions(db(), asked.taskId)[0]!.id, 'A dark one');
    engine.wake(project);
    for (const part of ['position:1', 'position:2', 'reply:2', 'findings']) await speak(runId, part);
    await until(() => runOf(runId).state === 'review');
    const { attemptId } = readFlowFindings(db(), asked.taskId)!;
    const chosen = { attemptId, option: 0, note: 'Only the button' };
    const { launch, baseSha } = await engine.planParse(project, asked.taskId, null, { criteria: [], wishes: '', chosen });
    for (const words of ['Blue is taken', 'Use navy', 'Only the button', 'A dark one']) expect(launch.brief).toContain(words);
    expect(launch.brief).not.toContain('It is blue');
    await expect(engine.planParse(project, asked.taskId, null, { criteria: [], wishes: '', chosen: { ...chosen, option: 5 } })).rejects.toThrow();
    const task = readTask(db(), projectId, asked.taskId)!;
    await implementFlow(db(), command(), { taskId: task.id, version: task.version, runId, column: 'review' }, { ...launch, input: { criteria: [], wishes: '', chosen } }, baseSha);
    engine.wake(project);
    const parse = await running(() => readFlowAttempts(db(), task.id).findLast(({ stage }) => stage === 'parse')!);
    expect(await engine.proposalProblems(project, parse, { title: 'Navy', route: 'analysis', criteria: [], stages: [plan('discuss', { agent: 'dev' }), plan('discuss', { agent: 'dev' })] })).toEqual([expect.stringContaining('"change"')]);
    await submitFlow(db(), command(`${parse.workId}/${parse.sessionId}`), {
      taskId: task.id, attemptId: parse.id, criteriaVersion: parse.criteriaVersion, summary: 'Plan', artifacts: [],
      output: { title: 'Navy', route: 'change', criteria: [{ text: 'It is navy', author: 'team' }], stages: ALL },
    });
    await turn(parse);
    await until(() => readFlowProposal(db(), task.id)!.state === 'ready');
    const { run } = await startFlow(db(), command(), { taskId: task.id, version: readTask(db(), projectId, task.id)!.version }, { proposalVersion: readFlowProposal(db(), task.id)!.version, headSha: baseSha });
    engine.wake(project);
    const develop = await stageOf(run.id, 'develop');
    for (const words of ['Use navy', 'Only the button', 'It is navy']) expect(develop.brief).toContain(words);
  });
});

describe('вмешательство человека (7.8а)', () => {
  const stop = async (runId: string): Promise<void> => {
    await stopFlow(db(), command(), runId, 'backlog');
    engine.wake(project);
    await until(() => runOf(runId).releasedAt !== null);
  };
  const resume = async (runId: string): Promise<string> => {
    const { taskId } = runOf(runId);
    const { run } = await resumeFlow(db(), command(), { taskId, version: readTask(db(), projectId, taskId)!.version }, runId);
    engine.wake(project);
    return run.id;
  };

  it('прерванный этап отдают другому агенту: он продолжает с правок прежнего, а заново — с головы', async () => {
    const runId = await start([plan('develop')]);
    const first = await stageOf(runId, 'develop');
    await writeFile(path.join(first.copyPath!, 'b.txt'), 'half\n');
    await engine.stopProcess(project, first.id);
    await changeFlowStages(db(), command(), { taskId: first.taskId, runId, attemptId: first.id }, [{ stage: 'develop', was: 'develop', agent: 'other' }]);
    engine.wake(project);
    const second = await stageOf(runId, 'develop', 2);
    expect([second.agent, readFileSync(path.join(second.copyPath!, 'b.txt'), 'utf8'), second.brief.includes('## Unfinished work')]).toEqual(['other', 'half\n', true]);
    expect(attemptsOf(runId)[0]).toMatchObject({ state: 'cancelled' });
    expect(git('show', `refs/parley/flow/${runId}/${first.id}/1:b.txt`)).toBe('half');
    await engine.stopProcess(project, second.id);
    await continueFlow(db(), command(), { taskId: first.taskId, kind: 'start-over', reason: 'interrupted', attemptId: second.id });
    engine.wake(project);
    const third = await stageOf(runId, 'develop', 3);
    expect([existsSync(path.join(third.copyPath!, 'b.txt')), third.brief.includes('## Unfinished work')]).toEqual([false, false]);
    await finish(third);
    await until(() => runOf(runId).state === 'review');
  });

  it('правки прерванного доходят до нового разработчика, когда бы тот ни начал: замена не готова, Stop, продолжение', async () => {
    const runId = await start([plan('develop')]);
    const first = await stageOf(runId, 'develop');
    await writeFile(path.join(first.copyPath!, 'half.txt'), 'half\n');
    await engine.stopProcess(project, first.id);
    problems = { other: { reason: 'setup', text: 'Sign in first' } as unknown as FlowAgentProblem };
    await changeFlowStages(db(), command(), { taskId: first.taskId, runId, attemptId: first.id }, [{ stage: 'develop', was: 'develop', agent: 'other' }]);
    engine.wake(project);
    await until(() => waitsOf(runId).includes('setup'));
    await stop(runId);
    problems = {};
    const next = await resume(runId);
    // Ни правок, ни сдачи от него нет: снимок прежнего не теряется и во второй раз.
    await stageOf(next, 'develop');
    await stop(next);
    const again = await stageOf(await resume(next), 'develop');
    expect([again.agent, existsSync(path.join(again.copyPath!, 'half.txt')), again.brief.includes('## Unfinished work')]).toEqual(['other', true, true]);
  });

  it('агента, который ждёт лимит, сменяет другой: двух процессов сразу нет, работа доходит', async () => {
    const runId = await start([plan('develop')]);
    const first = await stageOf(runId, 'develop');
    await writeFile(path.join(first.copyPath!, 'half.txt'), 'half\n');
    await turn(first, { need: { kind: 'limit', since: new Date().toISOString(), resetsAt: '2032-01-01T00:00:00.000Z' } as SessionActivity['need'] });
    await until(() => waitsOf(runId).includes('limit'));
    const { pid } = readFlowProcess(db(), first).process!;
    expect(isAlive(pid)).toBe(true);
    await changeFlowStages(db(), command(), { taskId: first.taskId, runId, attemptId: first.id }, [{ stage: 'develop', was: 'develop', agent: 'other' }]);
    engine.wake(project);
    await until(() => attemptsOf(runId).length > 1);
    expect(isAlive(pid)).toBe(false);
    expect(readFileSync(path.join((await stageOf(runId, 'develop', 2)).copyPath!, 'half.txt'), 'utf8')).toBe('half\n');
  });

  it.each(['develop', 'test'])('условие сменили, пока готовился этап %s: задание — по новому, и сдача проходит', async (name) => {
    const change = async (runId: string): Promise<void> => {
      const { taskId } = runOf(runId);
      await changeFlowCriteria(db(), command(), { taskId, version: readTask(db(), projectId, taskId)!.version }, [{ text: 'It is green' }]);
    };
    if (name === 'develop') meanwhile = { agent: 'develop', act: () => change(String(db().prepare('SELECT id FROM task_runs').get()!['id'])) };
    const runId = await start([plan('develop'), plan('test')]);
    const developer = await stageOf(runId, 'develop');
    if (name === 'test') meanwhile = { agent: 'test', act: () => change(runId) };
    await finish(developer);
    const tester = await stageOf(runId, 'test');
    const { brief, criteriaVersion } = name === 'develop' ? developer : tester;
    expect([meanwhile, brief.includes('It is green'), brief.includes(`criteriaVersion ${criteriaVersion},`)]).toEqual([null, true, true]);
    await finish(tester);
    await until(() => runOf(runId).state === 'review');
  });

  it('тесты сняли, пока готовилось ревью: рецензенту сказано судить критерии', async () => {
    const runId = await start();
    await finish(await stageOf(runId, 'develop'));
    meanwhile = { agent: 'review', act: () => changeFlowStages(db(), command(), { taskId: runOf(runId).taskId, runId, attemptId: null }, [{ stage: 'test', was: 'test', agent: null }]) };
    await finish(await stageOf(runId, 'test'));
    expect((await stageOf(runId, 'review')).brief).toContain('There is no tester, so you also judge the criteria.');
    expect(attemptsOf(runId)).toHaveLength(3);
  });

  it('продолжение после Stop: разработчик получает несданную работу, а сделанное до остановки не повторяется', async () => {
    const runId = await start([plan('develop'), plan('test')]);
    const first = await stageOf(runId, 'develop');
    await writeFile(path.join(first.copyPath!, 'half.txt'), 'half\n');
    await stop(runId);
    const next = await resume(runId);
    const second = await stageOf(next, 'develop');
    expect(readFileSync(path.join(second.copyPath!, 'half.txt'), 'utf8')).toBe('half\n');
    expect(second.brief).toContain('## Unfinished work');
    // Сдал без новых правок: прерванной его работа больше не считается.
    await submitFlow(db(), command(`${second.workId}/${second.sessionId}`), { taskId: second.taskId, attemptId: second.id, criteriaVersion: second.criteriaVersion, summary: 'Done', artifacts: [] });
    await turn(second);
    await finish(await stageOf(next, 'test'), 'fail');
    expect((await stageOf(next, 'develop', 2)).brief).not.toContain('## Unfinished work');
    await stop(next);

    // Остановили сразу после старта этапа: правок нет, продолжать надо с замечания проверки.
    const third = await resume(next);
    const again = await stageOf(third, 'develop');
    expect(again.input?.remarks).toEqual(['It is blue: expected blue, got red']);
    await finish(again);
    await stop(third);
    const fourth = await resume(third);
    await finish(await stageOf(fourth, 'test'));
    await until(() => runOf(fourth).state === 'review');
    expect(attemptsOf(fourth).map(({ stage }) => stage)).toEqual(['test']);
    expect(git('ls-tree', '--name-only', runOf(fourth).branch!)).toBe('a.txt\nb.txt\nhalf.txt');
  });
});

describe('части (7.9а.1)', () => {
  it.each([['finishFlowStage', 'before'], ['finishFlowStage', 'after'], ['beginFlowStage', 'after']])('обрыв между частями (%s, %s): дальше идёт следующая, готовая не повторяется', async (at, when) => {
    const runId = await start([plan('develop'), plan('test')]);
    const [criterion] = readFlowCriteria(db(), runOf(runId).taskId);
    await splitFlow(db(), command('system'), runId, [{ id: 'b', title: 'Screen', criterionIds: [criterion!.id], after: ['a'] }, { id: 'a', title: 'Store', criterionIds: [], after: [] }]);
    const partOf = (part: string) => running(() => attemptsOf(runId).find((one) => one.part === part)!);
    const first = await partOf('a');
    expect(first.brief).toContain('You do part 1: Store.');
    await handIn(first);
    Object.assign(crash, { at, when });
    await turn(first);
    await until(() => crash.dead);
    await reboot();
    for (const end = Date.now() + 20_000; !attemptsOf(runId).some(({ part, state }) => part === 'b' && state === 'running');) {
      if (Date.now() > end) throw new Error('Part b did not start');
      await engine.settled(project);
      await sleep(10);
    }
    const second = await partOf('b');
    expect(second.brief).toContain(`It has to meet [${criterion!.id}].\nAlready in your folder: Store.`);
    expect(readFileSync(path.join(second.copyPath!, 'b.txt'), 'utf8')).toBe('blue 1\n');
    await writeFile(path.join(second.copyPath!, 'c.txt'), 'c\n');
    await finish(second);
    await finish(await stageOf(runId, 'test'));
    await until(() => runOf(runId).state === 'review');
    expect(attemptsOf(runId).map(({ stage, part, state }) => [stage, part, state])).toEqual([['develop', 'a', 'finished'], ['develop', 'b', 'finished'], ['test', '', 'finished']]);
    expect(git('ls-tree', '--name-only', runOf(runId).branch!)).toBe('a.txt\nb.txt\nc.txt');
  });
});

describe('части одновременно (7.9в)', () => {
  const partOf = (runId: string, part: string, number = 1) => running(() => attemptsOf(runId).find((one) => one.part === part && one.number === number)!);
  const write = (attempt: FlowAttempt, name: string, text: string) => writeFile(path.join(attempt.copyPath!, name), text);
  /** Сдаёт часть с тем, что уже лежит в её копии. */
  const submit = (attempt: FlowAttempt) => submitFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), {
    taskId: attempt.taskId, attemptId: attempt.id, criteriaVersion: attempt.criteriaVersion, summary: 'Done', artifacts: [],
  });
  const done = async (attempt: FlowAttempt): Promise<void> => {
    await submit(attempt);
    await turn(attempt);
  };
  const files = (sha: string): string => git('ls-tree', '--name-only', sha);
  /** Первая часть идёт одна: места рядом нет; дальше — остальные. */
  async function parallel(...ids: string[]): Promise<string> {
    const space = free;
    free = 0;
    const runId = await start([plan('develop'), plan('test')]);
    await splitFlow(db(), command('system'), runId, ['base', ...ids].map((id) => ({ id, title: `Part ${id}`, criterionIds: [], after: [] })));
    const base = await partOf(runId, 'base');
    expect(attemptsOf(runId)).toHaveLength(1);
    await write(base, 'base.txt', 'base\n');
    free = space;
    await done(base);
    return runId;
  }

  it('первая же большая задача проекта: части начинают вместе, даже пока одна ждёт разрешения; тесты — после всех', async () => {
    const runId = await start([plan('develop'), plan('test')]);
    free = 0;
    await splitFlow(db(), command('system'), runId, ['a', 'b', 'c'].map((id) => ({ id, title: `Part ${id}`, criterionIds: [], after: [] })));
    const a = await partOf(runId, 'a');
    await signal(a, { activity: 'blocked', turnEndedAt: null, need: { kind: 'approval', since: new Date().toISOString(), detail: null, resetsAt: null, window: null, account: null } });
    expect([waitsOf(runId), attemptsOf(runId).length]).toEqual([['permission'], 1]);
    free = 1e12;
    engine.wake(project);
    const [b, c] = [await partOf(runId, 'b'), await partOf(runId, 'c')];
    for (const one of [b, c]) { await write(one, `${one.part}2.txt`, 'x\n'); await done(one); }
    await until(() => attemptsOf(runId).filter(({ state }) => state === 'finished').length === 2);
    expect([waitsOf(runId), attemptsOf(runId).length]).toEqual([['permission'], 3]);
    await signal(a, { activity: 'working', need: null });
    await write(a, 'a2.txt', 'x\n');
    await done(a);
    await stageOf(runId, 'test');
    expect(files(runOf(runId).headSha!)).toBe('a.txt\na2.txt\nb2.txt\nc2.txt');
  });

  it('идут в своих копиях и сливаются; без запаса места на диске — по очереди; тест — один, по общему коду', async () => {
    const runId = await parallel('a', 'b', 'c');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    const c = await partOf(runId, 'c');
    expect(new Set([a, b, c].map(({ copyPath }) => copyPath)).size).toBe(3);
    await Promise.all([write(a, 'a2.txt', 'a\n'), write(b, 'b2.txt', 'b\n'), write(c, 'c2.txt', 'c\n')]);
    for (const one of [b, a, c]) await done(one);
    await finish(await stageOf(runId, 'test'));
    await until(() => runOf(runId).state === 'review');
    expect(files(runOf(runId).branch!)).toBe('a.txt\na2.txt\nb2.txt\nbase.txt\nc2.txt');
    expect(attemptsOf(runId).map(({ part, copyPath }) => [part, existsSync(copyPath!)])).toEqual([['base', false], ['a', false], ['b', false], ['c', false], ['', false]]);
    expect(git('status', '--porcelain')).toBe('');

    free = 10e9;
    const tight = await parallel('a', 'b');
    const first = await partOf(tight, 'a');
    await engine.settled(project);
    expect(attemptsOf(tight).map(({ part }) => part)).toEqual(['base', 'a']);
    await done(first);
    await partOf(tight, 'b');
  });

  it('конфликт: голова прежняя, часть переделывают одну от новой головы и показывают ей прежнюю работу', async () => {
    const runId = await parallel('a', 'b', 'c');
    const [a, b, c] = [await partOf(runId, 'a'), await partOf(runId, 'b'), await partOf(runId, 'c')];
    await Promise.all([write(a, 'a.txt', 'one\n'), write(b, 'a.txt', 'two\n'), write(c, 'c.txt', 'c\n')]);
    await done(a);
    const { headSha } = runOf(runId);
    await done(b);
    await until(() => attemptsOf(runId).find(({ id }) => id === b.id)!.state === 'cancelled');
    expect([runOf(runId).headSha, runOf(runId).state, attemptsOf(runId).length]).toEqual([headSha, 'working', 4]);
    await done(c);
    const again = await partOf(runId, 'b', 2);
    const sha = git('rev-parse', `refs/parley/flow/${runId}/${b.id}/1`);
    expect(again.brief).toContain(`conflicts with the parts that are in your folder now, in: a.txt.\nSee it with \`git diff HEAD...${sha}\``);
    expect(git('show', `${sha}:a.txt`)).toBe('two');
    expect(readFileSync(path.join(again.copyPath!, 'a.txt'), 'utf8')).toBe('one\n');
    await write(again, 'a.txt', 'one two\n');
    await done(again);
    await stageOf(runId, 'test');
    expect(git('show', `${runOf(runId).headSha}:a.txt`)).toBe('one two');
  });

  it('одну из трёх остановили: две сливаются, тестов нет; Stop и продолжение начинают её с несданного', async () => {
    const runId = await parallel('a', 'b', 'c');
    const [a, b, c] = [await partOf(runId, 'a'), await partOf(runId, 'b'), await partOf(runId, 'c')];
    await write(b, 'half.txt', 'half\n');
    await engine.stopProcess(project, b.id);
    await write(a, 'a2.txt', 'a\n');
    await write(c, 'c2.txt', 'c\n');
    await done(a);
    await done(c);
    await until(() => attemptsOf(runId).filter(({ state }) => state === 'finished').length === 3);
    expect([runOf(runId).state, runOf(runId).waitReason, files(runOf(runId).headSha!)]).toEqual(['paused', 'interrupted', 'a.txt\na2.txt\nbase.txt\nc2.txt']);

    await stopFlow(db(), command(), runId, 'backlog');
    engine.wake(project);
    await until(() => runOf(runId).releasedAt !== null);
    const { taskId } = runOf(runId);
    const { run } = await resumeFlow(db(), command(), { taskId, version: readTask(db(), projectId, taskId)!.version }, runId);
    engine.wake(project);
    const again = await partOf(run.id, 'b');
    expect([existsSync(path.join(again.copyPath!, 'half.txt')), again.brief.includes('## Unfinished work')]).toEqual([true, true]);
    await done(again);
    await stageOf(run.id, 'test');
    expect(files(runOf(run.id).headSha!)).toBe('a.txt\na2.txt\nbase.txt\nc2.txt\nhalf.txt');
  });

  it('обрыв сразу после сдвига головы, а рядом сдана часть, начатая раньше: сливаются обе', async () => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    await write(a, 'a2.txt', 'a\n');
    await write(b, 'b2.txt', 'b\n');
    await submit(a);
    await submit(b);
    Object.assign(crash, { at: 'moveFlowHead', when: 'after' });
    await turn(b);
    await until(() => crash.dead);
    await reboot();
    expect(files((await stageOf(runId, 'test')).baseSha!)).toBe('a.txt\na2.txt\nb2.txt\nbase.txt');
  });

  it.each([['сдвинул Parley: слитая часть сделана, продолжение начинает с тестов', false], ['сдвинули помимо Parley слиянием с теми же родителями, но без её работы: часть делают снова', true]])('обрыв, а потом Stop, голову %s', async (_name, foreign) => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    await write(a, 'a2.txt', 'a\n');
    await write(b, 'b2.txt', 'b\n');
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    await submit(b);
    Object.assign(crash, { at: 'moveFlowHead', when: foreign ? 'before' : 'after' });
    await turn(b);
    await until(() => crash.dead);
    await engine.stop();
    crash.dead = false;
    if (foreign) {
      const head = runOf(runId).headSha!;
      git('update-ref', `refs/parley/flow/${runId}/head`, git('commit-tree', `${head}^{tree}`, '-p', head, '-p', `refs/parley/flow/${runId}/${b.id}/1`, '-m', 'ours'));
    }
    await stopFlow(db(), command(), runId, 'backlog');
    await reboot();
    await until(() => runOf(runId).releasedAt !== null);
    expect([attemptsOf(runId).map(({ part, state }) => [part, state]), files(runOf(runId).headSha!)]).toEqual([[['base', 'finished'], ['a', 'finished'], ['b', foreign ? 'cancelled' : 'finished']], `a.txt\na2.txt\n${foreign ? '' : 'b2.txt\n'}base.txt`]);
    const { taskId } = runOf(runId);
    const { run } = await resumeFlow(db(), command(), { taskId, version: readTask(db(), projectId, taskId)!.version }, runId);
    engine.wake(project);
    if (foreign) await done(await partOf(run.id, 'b'));
    await stageOf(run.id, 'test');
    expect(attemptsOf(run.id).map(({ stage }) => stage)).toEqual(foreign ? ['develop', 'test'] : ['test']);
    expect(files(runOf(run.id).headSha!)).toBe('a.txt\na2.txt\nb2.txt\nbase.txt');
    expect(readFlowSteps(db(), projectId).filter(({ effect }) => effect.kind === 'capture')).toEqual([]);
  });

  it('прерванная часть продолжает со своего снимка: готовыми в её папке названы только те, что там есть', async () => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    await write(b, 'half.txt', 'half\n');
    await engine.stopProcess(project, b.id);
    await write(a, 'a2.txt', 'a\n');
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    await changeFlowStages(db(), command(), { taskId: b.taskId, runId, attemptId: b.id }, [{ stage: 'develop', was: 'develop', agent: 'other' }]);
    engine.wake(project);
    const again = await partOf(runId, 'b', 2);
    expect(existsSync(path.join(again.copyPath!, 'half.txt'))).toBe(true);
    expect(/Already in your folder: .*Part a/.test(again.brief)).toBe(existsSync(path.join(again.copyPath!, 'a2.txt')));
  });

  it('снимок прерванной не сходится со слитыми: папка от снимка, а готовые части названы отдельно', async () => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    await write(b, 'a.txt', 'half\n');
    await engine.stopProcess(project, b.id);
    await write(a, 'a.txt', 'other\n');
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    await changeFlowStages(db(), command(), { taskId: b.taskId, runId, attemptId: b.id }, [{ stage: 'develop', was: 'develop', agent: 'other' }]);
    engine.wake(project);
    const again = await partOf(runId, 'b', 2);
    expect(readFileSync(path.join(again.copyPath!, 'a.txt'), 'utf8')).toBe('half\n');
    expect(again.brief).toContain('Already in your folder: Part base.\nAlready done, but not in your folder: Part a.');
    const [, range] = /git diff (\S+)`/.exec(again.brief)!;
    expect(execFileSync('git', ['-C', again.copyPath!, 'diff', '--name-only', range!], { encoding: 'utf8' })).toBe('a.txt\n');
  });

  it('голову сдвинул не Parley: ждёт только сданная часть, после «Продолжить» она сливается', async () => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    await write(b, 'b2.txt', 'b\n');
    const head = runOf(runId).headSha!;
    git('update-ref', `refs/parley/flow/${runId}/head`, git('commit-tree', `${head}^{tree}`, '-p', head, '-m', 'stranger'));
    await done(b);
    await until(() => waitsOf(runId).includes('setup'));
    expect([runOf(runId).waits, runOf(runId).headSha]).toEqual([[expect.objectContaining({ reason: 'setup', saving: b.id })], head]);
    git('update-ref', `refs/parley/flow/${runId}/head`, head);
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    expect(attemptsOf(runId).find(({ id }) => id === b.id)!.state).toBe('submitted');
    await continueFlow(db(), command(), { taskId: b.taskId, kind: 'continue', reason: 'setup', attemptId: null });
    engine.wake(project);
    await stageOf(runId, 'test');
  });

  it('агент новой части не готов: сданная соседняя всё равно сливается', async () => {
    free = 10e9;
    const runId = await parallel('a', 'b');
    const a = await partOf(runId, 'a');
    await engine.settled(project);
    problems = { develop: { reason: 'setup', text: 'Sign in first' } as unknown as FlowAgentProblem };
    free = 1e12;
    engine.wake(project);
    await until(() => waitsOf(runId).includes('setup'));
    await write(a, 'a2.txt', 'a\n');
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    expect(files(runOf(runId).headSha!)).toBe('a.txt\na2.txt\nbase.txt');
  });

  it.each([['mergePart', 'after'], ['moveFlowHead', 'after'], ['finishFlowStage', 'after'], ['redoFlowPart', 'after']])('обрыв посреди слияния (%s, %s): работа обеих частей цела и слита один раз', async (at, when) => {
    const runId = await parallel('a', 'b');
    const [a, b] = [await partOf(runId, 'a'), await partOf(runId, 'b')];
    const clash = at === 'redoFlowPart';
    await write(a, 'a.txt', 'one\n');
    await write(b, clash ? 'a.txt' : 'b2.txt', 'two\n');
    await done(a);
    await until(() => attemptsOf(runId).find(({ id }) => id === a.id)!.state === 'finished');
    await submit(b);
    Object.assign(crash, { at, when });
    await turn(b);
    await until(() => crash.dead);
    await reboot();
    const next = clash ? await partOf(runId, 'b', 2) : await stageOf(runId, 'test');
    expect(attemptsOf(runId)).toHaveLength(4);
    expect(git('show', `${next.baseSha}:a.txt`)).toBe('one');
    if (!clash) {
      expect(git('show', `${next.baseSha}:b2.txt`)).toBe('two');
      expect(git('rev-list', '--merges', '--count', next.baseSha!)).toBe('1');
    }
  });
});

describe('план, деление и отчёт (7.9а.2)', () => {
  it('план доходит до деления и разработчика, отчёт идёт последним и с тем, что сдал разработчик', async () => {
    const runId = await start([plan('plan'), plan('split'), plan('develop'), plan('report')]);
    const hand = async (attempt: FlowAttempt, summary: string, output?: unknown): Promise<void> => {
      await submitFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), {
        taskId: attempt.taskId, attemptId: attempt.id, criteriaVersion: attempt.criteriaVersion, summary, artifacts: [], ...(output === undefined ? {} : { output }),
      });
      await turn(attempt);
    };
    await hand(await stageOf(runId, 'plan'), 'Paint it in theme.css');
    const split = await stageOf(runId, 'split');
    expect(split.brief).toContain('Paint it in theme.css');
    const [criterion] = readFlowCriteria(db(), runOf(runId).taskId);
    await hand(split, 'One part', { parts: [{ id: 'a', title: 'Theme', criterionIds: [criterion!.id], after: [] }] });
    const develop = await stageOf(runId, 'develop');
    expect(develop.brief).toContain('Paint it in theme.css');
    expect(develop.brief).toContain('You do part 1: Theme.');
    await writeFile(path.join(develop.copyPath!, 'b.txt'), 'blue\n');
    await hand(develop, 'Painted the button');
    const report = await stageOf(runId, 'report');
    expect(report.brief).toContain('Painted the button');
    await hand(report, 'The button is blue');
    await until(() => runOf(runId).state === 'review');
    expect(attemptsOf(runId).map(({ stage, state }) => [stage, state])).toEqual([['plan', 'finished'], ['split', 'finished'], ['develop', 'finished'], ['report', 'finished']]);
  });
});

describe('Оркестратор', () => {
  it('встроенный ведёт разбор без чужой инструкции; условия человека из формы и с карточки в предложении обязательны', async () => {
    const runId = await start([plan('develop')]);
    const { task } = await createTask(db(), command(), { title: 'Second' });
    const { launch, baseSha } = await engine.planParse(project, task.id, null, { criteria: ['Fast'], wishes: '' });
    expect(launch).toMatchObject({ agent: 'Orchestrator', agentHash: null, provider: 'claude', model: null });
    expect(launch.brief).not.toContain('Work as');
    expect(launch.brief).toContain('- dev (');
    await requestFlow(db(), command(), { taskId: task.id, version: task.version }, { ...launch, input: { criteria: ['Fast'] } }, baseSha);
    const dev = (stage: FlowStage) => plan(stage, { agent: 'dev' });
    const output = { title: 'Goal', route: 'change', criteria: [{ text: 'Works', author: 'human' }], stages: [dev('develop'), dev('test'), dev('review')] };
    const [fresh, known] = [readFlowAttempts(db(), task.id)[0]!, readFlowAttempts(db(), runOf(runId).taskId)[0]!];
    expect(await engine.proposalProblems(project, fresh, output)).toEqual([expect.stringContaining('"Fast"')]);
    expect(await engine.proposalProblems(project, known, output)).toEqual([expect.stringContaining('"It is blue"')]);
    expect(await engine.proposalProblems(project, fresh, { ...output, criteria: [{ text: 'Fast', author: 'human' }] })).toEqual([]);
    expect(await engine.questionProblems(project, fresh, 'May dev test it?')).toHaveLength(1);
    expect(await engine.questionProblems(project, { ...fresh, input: { wishes: 'Let dev build it' } }, 'May dev test it?')).toEqual([]);
  });

  it('«Check before the start» выключен: готовое предложение стартует само и один раз; включённую проверку смена настройки не отменяет', async () => {
    const off = { ...DEFAULT_FLOW_SETTINGS, checkBeforeStart: false };
    const ask = async (): Promise<FlowAttempt> => {
      const { task } = await createTask(db(), command(), { title: 'Blue button' });
      const { launch, baseSha } = await engine.planParse(project, task.id, 'planner', { criteria: ['It is blue'], wishes: '' });
      await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
      return running(() => readFlowAttempts(db(), task.id)[0]!);
    };
    const answer = async (parse: FlowAttempt): Promise<void> => {
      await submitFlow(db(), command(`${parse.workId}/${parse.sessionId}`), {
        taskId: parse.taskId, attemptId: parse.id, criteriaVersion: parse.criteriaVersion, summary: 'Plan', artifacts: [],
        output: { title: 'Blue button', route: 'change', criteria: [{ text: 'It is blue', author: 'human' }], stages: [plan('develop')] },
      });
      await turn(parse);
      await until(() => readFlowAttempts(db(), parse.taskId)[0]!.state === 'finished');
    };
    const checked = await ask();
    await setTaskSettings(db(), command(), { stallHours: 72, previous: 72, flow: off, previousFlow: DEFAULT_FLOW_SETTINGS });
    await answer(checked);
    expect(readTask(db(), projectId, checked.taskId)!.column).toBe('backlog');

    const unchecked = await ask();
    await answer(unchecked);
    await until(() => readTask(db(), projectId, unchecked.taskId)!.column === 'in-progress');
    expect(readTask(db(), projectId, checked.taskId)!.column).toBe('backlog');

    // Не стартовало само — ждёт человека и после перезапуска хоста, даже когда помехи уже нет.
    const refused = await ask();
    problems = { develop: { reason: 'setup', text: 'Sign in first' } };
    await answer(refused);
    await engine.settled(project);
    problems = {};
    await reboot();
    await engine.settled(project);
    expect(readTask(db(), projectId, refused.taskId)!.column).toBe('backlog');
  });
});

describe('обрыв хоста', () => {
  const BORDERS = ['createPendingSession', 'recordFlowAttempt', 'claimCopy', 'beginFlowProcess', 'recordFlowProcess', 'beginFlowStage', 'beginFlowCapture', 'takeSnapshot', 'moveFlowHead', 'settleFlowStep', 'finishFlowStage', 'removeFlowCopy', 'issueBranch', 'publishFlow'];
  it.each(BORDERS.flatMap((at) => [[at, 'before'], [at, 'after']]).filter((border) => border.join() !== 'claimCopy,before'))('%s, %s: второй попытки и второй проверки нет, работа цела', async (at, when) => {
    const runId = await start([plan('develop'), plan('test')]);
    Object.assign(crash, { at, when });
    engine.wake(project);
    let died = 0;
    for (const end = Date.now() + 30_000; crash.dead || runOf(runId).state !== 'review';) {
      if (Date.now() > end) throw new Error(`Stuck: ${JSON.stringify([runOf(runId).waits, attemptsOf(runId).map(({ stage, state, reason }) => [stage, state, reason]), logged.slice(-2)])}`);
      await engine.settled(project);
      if (crash.dead) { died += 1; await reboot(); continue; }
      const run = runOf(runId);
      const attempt = last(runId);
      if (run.state === 'paused' && run.waitReason === 'interrupted') await continueFlow(db(), command(), { taskId: run.taskId, kind: 'continue', reason: 'interrupted', attemptId: attempt.id });
      else if (run.state === 'waiting') throw new Error(`Waits for ${JSON.stringify(run.waits)}`);
      else if (attempt?.state === 'running' && pty.get(refOf(attempt))) await finish(attempt);
      else await sleep(10);
      engine.wake(project);
    }
    await engine.settled(project);
    expect(died).toBe(1);
    const run = runOf(runId);
    expect(attemptsOf(runId).map(({ stage, state, number }) => [stage, state, number])).toEqual([['develop', 'finished', 1], ['test', 'finished', 1]]);
    expect(git('show', `${run.branch}:b.txt`)).toBe('blue 1');
    expect(git('for-each-ref', '--format=%(refname:short)', 'refs/heads/flow')).toBe(run.branch);
    // Повторно поднимают только после доказанного конца прежнего процесса, и той же сессией.
    expect(new Set(launched).size).toBe(3);
    const { workId } = attemptsOf(runId)[0]!;
    expect((await readMap(project, workId!)).sessions).toHaveLength(3);
    await reboot();
    expect(attemptsOf(runId).filter(({ copyPath }) => existsSync(copyPath!))).toEqual([]);
    expect(git('for-each-ref', '--format=%(refname:short)', 'refs/heads/parley')).toBe('');
    expect(readFlowSteps(db(), projectId)).toEqual([]);
  });

  it.each([['нетронутую убираем', false], ['с правкой оставляем', true]])('копию создали, а пометить не успели: агента в ней не запускаем, человек продолжает новой попыткой, %s', async (_, edited) => {
    const runId = await start([plan('develop')]);
    Object.assign(crash, { at: 'claimCopy', when: 'before' });
    engine.wake(project);
    await until(() => crash.dead);
    await reboot();
    await until(() => runOf(runId).state === 'waiting');
    expect(waitsOf(runId)).toEqual(['setup']);
    expect(readFlowProcess(db(), last(runId))).toEqual({ process: null, lost: null });
    expect([last(runId).state, last(runId).reason, existsSync(last(runId).copyPath!)]).toEqual(['refused', 'copy kept: replaced', true]);
    const { copyPath } = last(runId);
    if (edited) writeFileSync(path.join(copyPath!, 'mine.txt'), 'mine\n');
    await continueFlow(db(), command(), { taskId: last(runId).taskId, kind: 'continue', reason: 'setup', attemptId: null });
    engine.wake(project);
    await finish(await stageOf(runId, 'develop', 2));
    await until(() => runOf(runId).state === 'review');
    expect([existsSync(copyPath!), attemptsOf(runId)[0]!.reason]).toEqual(edited ? [true, 'copy kept: replaced'] : [false, 'unused copy removed']);
  });

  it.each([['takeSnapshot', 'after'], ['moveFlowHead', 'after'], ['finishFlowStop', 'after'], ['finishFlowStop', 'before']])('Stop вокруг границы %s (%s): работа сохранена, следующий этап не начат', async (at, when) => {
    const runId = await start();
    const attempt = await stageOf(runId, 'develop');
    Object.assign(crash, { at, when });
    if (at.startsWith('finish')) await writeFile(path.join(attempt.copyPath!, 'b.txt'), 'half\n');
    else {
      await finish(attempt);
      expect(crash.dead).toBe(true);
      await engine.stop();
      crash.dead = false;
    }
    await stopFlow(db(), command(), runId, 'backlog');
    engine.wake(project);
    await engine.settled(project);
    await reboot();
    await until(() => runOf(runId).releasedAt !== null);
    // Голову уже сдвинули — разработка сделана, хотя записать это хост не успел.
    const landed = at === 'moveFlowHead';
    expect(attemptsOf(runId).map(({ stage, state }) => [stage, state])).toEqual([['develop', landed ? 'finished' : 'cancelled']]);
    expect(git('show', `refs/parley/flow/${runId}/${attempt.id}/1:b.txt`)).toBe(at.startsWith('finish') ? 'half' : 'blue 1');
    expect(readTask(db(), projectId, runOf(runId).taskId)!.column).toBe('backlog');
    expect(readFlowSteps(db(), projectId)).toEqual([]);
    expect(existsSync(attempt.copyPath!)).toBe(false);
    const { taskId } = runOf(runId);
    const { run } = await resumeFlow(db(), command(), { taskId, version: readTask(db(), projectId, taskId)!.version }, runId);
    engine.wake(project);
    expect((await running(() => last(run.id))).stage).toBe(landed ? 'test' : 'develop');
  });

  it('между квитанцией и концом хода: ждём конца того же хода, а погибший процесс её не отменяет', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await turn(attempt, { activity: 'working', turnEndedAt: null });
    const early = new Date().toISOString();
    await sleep(5);
    await handIn(attempt);
    // Конец прежнего хода, пришедший после сдачи.
    await signal(attempt, { turnEndedAt: early });
    expect(last(runId).state).toBe('submitted');
    expect(pty.get(refOf(attempt))).toBeDefined();
    await reboot();
    await until(() => runOf(runId).state === 'review');
    expect(git('show', `${runOf(runId).branch}:b.txt`)).toBe('blue 1');
  });

  it('после «Continue» ход, закрытый новым процессом, не конец нового: ни просьбы сдать, ни остановки, пока агент сам не кончит', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    // Агент погиб посреди хода, оба раза; новый процесс закрывает прежний ход своим временем старта.
    for (let round = 0; round < 2; round += 1) {
      await turn(attempt, { activity: 'working', turnEndedAt: null });
      process.kill(pty.get(refOf(attempt))!.pid, 'SIGKILL');
      await until(() => last(runId).state === 'interrupted');
      await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'continue', reason: 'interrupted', attemptId: attempt.id });
      engine.wake(project);
      await until(() => last(runId).state === 'running' && pty.get(refOf(attempt)) !== undefined);
      await turn(attempt, { activity: 'unseen', endedByRestart: true });
      await sleep(50);
      await engine.settled(project);
      expect([last(runId).state, readFlowSteps(db(), projectId).some(({ effect }) => effect.kind === 'remind')]).toEqual(['running', false]);
      expect(pty.get(refOf(attempt))).toBeDefined();
    }
    await handIn(attempt);
    await turn(attempt, { endedByRestart: undefined as never });
    await until(() => runOf(runId).state === 'review');
  });

  it.each([['на ходу', false], ['после перезапуска хоста', true]])('«Start this stage over» сначала сохраняет работу погибшего агента (%s)', async (_name, restart) => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await writeFile(path.join(attempt.copyPath!, 'only-here.txt'), 'unique');
    process.kill(pty.get(refOf(attempt))!.pid, 'SIGKILL');
    await until(() => last(runId).state === 'interrupted');
    if (restart) await engine.stop();
    await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'start-over', reason: 'interrupted', attemptId: attempt.id });
    if (restart) await boot();
    engine.wake(project);
    await until(() => attemptsOf(runId).length === 2 && !existsSync(attempt.copyPath!));
    expect(attemptsOf(runId)[0]!.state).toBe('cancelled');
    expect(git('show', `refs/parley/flow/${runId}/${attempt.id}/1:only-here.txt`)).toBe('unique');
  });

  it('уборка без снимка не трогает копию разработки, в которой есть работа, и называет причину', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await writeFile(path.join(attempt.copyPath!, 'only-here.txt'), 'unique');
    await engine.stop();
    await sessions.stopAll();
    // Так отменяла попытку прежняя версия: мимо движка и без снимка.
    await recordFlowAttempt(db(), { ...command(), actor: 'system' }, attempt.id, 'die', { reason: 'gone' });
    await recordFlowAttempt(db(), { ...command(), actor: 'system' }, attempt.id, 'cancel', { reason: 'started-over' });
    await boot();
    await until(() => attemptsOf(runId)[0]!.reason === 'copy kept: unsaved only-here.txt');
    expect(readFlowKeptCopies(db(), attempt.projectId, attempt.taskId).get(attempt.id)).toMatchObject({ why: 'unsaved', files: ['only-here.txt'], total: 1, bytes: expect.any(Number) });

    // Человек согласился на список, а в копии появилось ещё: убирают только после нового согласия.
    const first = await engine.removeCopy(project, attempt.id, null);
    expect(first).toMatchObject({ removed: false, files: ['only-here.txt'] });
    await writeFile(path.join(attempt.copyPath!, 'late.txt'), 'late');
    const second = await engine.removeCopy(project, attempt.id, first.removed ? null : first.seen);
    expect(second).toMatchObject({ removed: false, files: ['late.txt', 'only-here.txt'] });
    // Те же имена, но другое содержимое: согласие тоже новое.
    await writeFile(path.join(attempt.copyPath!, 'late.txt'), 'edited');
    const third = await engine.removeCopy(project, attempt.id, second.removed ? null : second.seen);
    expect(third).toMatchObject({ removed: false, files: ['late.txt', 'only-here.txt'], total: 2 });
    const seen = third.removed ? null : third.seen;
    blind.on = true;
    await expect(engine.removeCopy(project, attempt.id, seen)).rejects.toThrow(/could not check which programs work in/);
    blind.on = false;
    expect(await Promise.all([engine.removeCopy(project, attempt.id, seen), engine.removeCopy(project, attempt.id, seen)])).toEqual([{ removed: true }, { removed: true }]);
    expect([existsSync(attempt.copyPath!), readFlowKeptCopies(db(), attempt.projectId, attempt.taskId).size]).toEqual([false, 0]);
  });

  describe('оставленная копия', () => {
    /** Копия разработки, оставленная из-за файла под .gitignore. */
    async function leftover(prepare: (local: string) => void = () => {}): Promise<{ attempt: FlowAttempt; local: string }> {
      await appendFile(path.join(project, '.git', 'info', 'exclude'), 'local/\n');
      const runId = await start([plan('develop')]);
      const { copyPath, ...develop } = await stageOf(runId, 'develop');
      const local = path.join(copyPath!, 'local');
      mkdirSync(local);
      writeFileSync(path.join(local, 'data.json'), 'only here');
      prepare(local);
      await finish({ copyPath, ...develop });
      await until(() => attemptsOf(runId)[0]!.reason?.startsWith('copy kept') === true);
      return { attempt: attemptsOf(runId)[0]!, local };
    }
    async function listed(attempt: FlowAttempt, seen: string | null = null) {
      const answer = await engine.removeCopy(project, attempt.id, seen);
      if (answer.removed) throw new Error('The copy is gone');
      return answer;
    }

    it('показаны первые 200 имён, а согласия заново просит и правка непоказанного файла, и правка того же размера', async () => {
      const { attempt, local } = await leftover((at) => { for (let i = 0; i < 300; i += 1) writeFileSync(path.join(at, `f${String(i).padStart(3, '0')}`), 'x'); });
      const first = await listed(attempt);
      expect([first.files.length, first.total, first.files.includes('local/f299')]).toEqual([200, 301, false]);
      writeFileSync(path.join(local, 'f299'), 'xy');
      const second = await listed(attempt, first.seen);
      writeFileSync(path.join(local, 'data.json'), 'ONLY HERE');
      const third = await listed(attempt, second.seen);
      expect(await engine.removeCopy(project, attempt.id, third.seen)).toEqual({ removed: true });
    });

    it('новая версия только в индексе названа и просит согласия заново, даже если имя файла уже показано', async () => {
      const { attempt } = await leftover();
      const first = await listed(attempt);
      const file = path.join(attempt.copyPath!, 'a.txt');
      const original = readFileSync(file);
      const { atime, mtime } = statSync(file);
      const stage = (text: string): void => {
        writeFileSync(file, text);
        execFileSync('git', ['-C', attempt.copyPath!, 'add', 'a.txt']);
        writeFileSync(file, original);
        utimesSync(file, atime, mtime);
      };
      stage('one\n');
      const second = await listed(attempt, first.seen);
      expect(second.files).toEqual(['a.txt', 'local/data.json']);
      stage('two\n');
      const third = await listed(attempt, second.seen);
      expect(await engine.removeCopy(project, attempt.id, third.seen)).toEqual({ removed: true });
    });

    it('новый коммит во вложенном репозитории просит согласия заново', async () => {
      const inner = (local: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', path.join(local, 'repo'), ...args], { stdio: 'ignore' });
      const { attempt, local } = await leftover((at) => { mkdirSync(path.join(at, 'repo')); inner(at, 'init', '-q'); inner(at, 'commit', '-q', '--allow-empty', '-m', '1'); });
      const { files, seen } = await listed(attempt);
      expect(files).toEqual(['local/data.json', 'local/repo/.git']);
      await sleep(20);
      inner(local, 'commit', '-q', '--allow-empty', '-m', '2');
      expect((await listed(attempt, seen)).seen).not.toBe(seen);
    });

    it('папку, которую не прочесть, называет и не начинает удалять то, что не сотрёт', async () => {
      const closed = path.join('local', 'closed');
      const { attempt, local } = await leftover((at) => { mkdirSync(path.join(at, 'closed')); writeFileSync(path.join(at, 'closed/x'), 'x'); chmodSync(path.join(at, 'closed'), 0); });
      try {
        const { files, seen } = await listed(attempt);
        expect(files).toEqual([closed, 'local/data.json']);
        expect(readFlowKeptCopies(db(), attempt.projectId, attempt.taskId).get(attempt.id)?.files).toEqual(files);
        await expect(engine.removeCopy(project, attempt.id, seen)).rejects.toThrow(/could not remove .*EACCES/);
        expect(existsSync(path.join(local, 'data.json'))).toBe(true);
      } finally {
        chmodSync(path.join(attempt.copyPath!, closed), 0o755);
      }
    });

    it.each(['before', 'after'] as const)('обрыв хоста вокруг удаления (%s): повтор доводит до конца', async (when) => {
      const { attempt } = await leftover();
      const { seen } = await listed(attempt);
      crash.at = 'discardFlowCopy';
      crash.when = when;
      await expect(engine.removeCopy(project, attempt.id, seen)).rejects.toThrow();
      await reboot();
      expect(existsSync(attempt.copyPath!)).toBe(when === 'before');
      expect(await engine.removeCopy(project, attempt.id, seen)).toEqual({ removed: true });
      expect(existsSync(attempt.copyPath!)).toBe(false);
    });
  });

  it('две готовые задачи идут в порядке Start при медленной подготовке первой и после перезапуска', async () => {
    let open = (): void => {};
    const [first, second] = [await start([plan('develop')]), await start([plan('develop')])];
    await engine.stop();
    await sessions.stopAll();
    // Обе ждут запуска: у второй шаг записан раньше.
    db().exec("DELETE FROM task_outbox WHERE state = 'pending'");
    db().prepare("DELETE FROM task_attempts WHERE stage = 'develop'").run();
    launched = [];
    slow = () => new Promise<void>((resolve) => { open = resolve; });
    void boot();
    await vi.waitFor(() => expect(attemptsOf(second)).toHaveLength(1));
    await sleep(100);
    expect(launched).toEqual([]);
    slow = null;
    open();
    await until(() => last(second).state === 'running');
    expect(launched).toEqual([last(first).sessionId, last(second).sessionId]);
  });
});

describe('конец хода', () => {
  it('без сдачи: одна просьба, потом остановка со снимком и последней репликой; «Ask again» поднимает ту же сессию', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await writeFile(path.join(attempt.copyPath!, 'b.txt'), 'half\n');
    await turn(attempt);
    await until(() => sent.length === 1);
    expect(sent[0]).toContain('Call task_submit now');
    // Конец хода, который был до просьбы, её не закрывает.
    await engine.settled(project);
    expect(last(runId).state).toBe('running');
    await turn(attempt);
    await until(() => runOf(runId).state === 'waiting');
    expect(runOf(runId).waits).toEqual([{ reason: 'not-submitted', attemptId: attempt.id, lastReply: 'I think it is done' }]);
    expect(pty.get(refOf(attempt))).toBeUndefined();
    expect(git('show', `refs/parley/flow/${runId}/${attempt.id}/1:b.txt`)).toBe('half');
    expect(runOf(runId).headSha).toBe(git('rev-parse', 'HEAD'));
    await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'ask-again', reason: 'not-submitted', attemptId: attempt.id });
    engine.wake(project);
    const same = await stageOf(runId, 'develop');
    expect(same.sessionId).toBe(attempt.sessionId);
    await finish(same);
    await until(() => runOf(runId).state === 'review');
    expect(sent).toHaveLength(1);
  });

  it('фоновая работа и открытый вопрос ход не кончают; ответ уходит той же сессии один раз', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await turn(attempt, { runningBackground: ['shell'] });
    const { questionId } = await askFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), { taskId: attempt.taskId, attemptId: attempt.id, text: 'Which blue?' });
    await turn(attempt, { runningBackground: [] });
    expect([sent, runOf(runId).state, readFlowQuestions(db(), attempt.taskId)[0]!.state]).toEqual([[], 'waiting', 'open']);
    await answerFlow(db(), command(), attempt.taskId, questionId, 'Navy');
    engine.wake(project);
    await until(() => sent.length === 1);
    expect(sent[0]).toContain('Navy');
    await engine.settled(project);
    expect(sent).toHaveLength(1);
  });

  it('чужой черновик в терминале: ответ ждёт, человек видит причину, а отклонённая вставка повторяется с паузой', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    const { questionId } = await askFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), { taskId: attempt.taskId, attemptId: attempt.id, text: 'Which blue?' });
    await turn(attempt);
    pty.input(refOf(attempt), 'wait, I');
    await answerFlow(db(), command(), attempt.taskId, questionId, 'Navy');
    engine.wake(project);
    await until(() => waitsOf(runId).length > 0);
    expect([waitsOf(runId), sent]).toEqual([['draft'], []]);
    typing = async () => { typing = null; return { inserted: false, submitted: false, reason: null }; };
    pty.input(refOf(attempt), '\x15');
    await until(() => waitsOf(runId).length === 0 && sent.length === 1);
    for (let i = 0; i < 5; i += 1) { engine.wake(project); await engine.settled(project); }
    expect(sent).toHaveLength(1);
    await until(() => sent.length === 2, 8_000);
    expect(sent[1]).toContain('Navy');
  });

  it('агент вышел, пока ответ печатали: дошёл ли он, неизвестно, поэтому продолжает человек', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    const { questionId } = await askFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), { taskId: attempt.taskId, attemptId: attempt.id, text: 'Which blue?' });
    await turn(attempt);
    typing = async (ref) => {
      typing = null;
      process.kill(pty.get(ref)!.pid, 'SIGKILL');
      while (pty.get(ref) !== undefined) await sleep(5);
      throw new Error('The session is not running.');
    };
    await answerFlow(db(), command(), attempt.taskId, questionId, 'Navy');
    engine.wake(project);
    await until(() => last(runId).state === 'interrupted', 10_000);
    expect([runOf(runId).waitReason, last(runId).reason, launched.length]).toEqual(['interrupted', DELIVERY_UNKNOWN, 2]);
  });

  it('агент вышел, и начал ли он ход по ответу, не видно: сам Parley ответ не повторяет, даже если журнал дочитали поздно; его несёт «Continue» и каждое следующее поручение', async () => {
    const runId = await start([plan('develop'), plan('review')]);
    const attempt = await stageOf(runId, 'develop');
    const { questionId } = await askFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), { taskId: attempt.taskId, attemptId: attempt.id, text: 'Which blue?' });
    // Человек ответил, пока ход с вопросом ещё идёт.
    await answerFlow(db(), command(), attempt.taskId, questionId, 'Navy');
    await turn(attempt);
    await until(() => sent.length === 1);
    process.kill(pty.get(refOf(attempt))!.pid, 'SIGKILL');
    await until(() => last(runId).state === 'interrupted' || launched.length > 2, 10_000);
    // Журнал дочитали: ход по ответу всё-таки был.
    await turn(attempt);
    await engine.settled(project);
    expect([runOf(runId).waitReason, last(runId).reason, launched.length, sent.length]).toEqual(['interrupted', DELIVERY_UNKNOWN, 2, 1]);
    await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'continue', reason: 'interrupted', attemptId: attempt.id });
    const [step] = readFlowSteps(db(), projectId).filter(({ effect }) => effect.kind === 'continue');
    const session = (await readMap(project, attempt.workId!)).sessions.find(({ id }) => id === attempt.sessionId)!;
    expect((await createFlowLaunches(workDb).check(refOf(attempt), session, step!.key)).prompt).toContain('Answer: Navy');
    engine.wake(project);
    await until(() => pty.get(refOf(attempt)) !== undefined);
    await finish(attempt);
    expect((await stageOf(runId, 'review')).brief).toContain('## Answers from the person\nQuestion: Which blue?\nAnswer: Navy');
  });

  it.each([['кончил ход', 'до выхода', 'running'], ['кончил ход', 'после выхода', 'running'], ['вышел посреди хода', 'до выхода', 'interrupted'], ['вышел на запросе разрешения', 'до выхода', 'interrupted']])('агент получил ответ и %s, хост узнал об этом %s: второй раз ответ не уходит', async (how, when, state) => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    const ref = refOf(attempt);
    const { questionId } = await askFlow(db(), command(`${attempt.workId}/${attempt.sessionId}`), { taskId: attempt.taskId, attemptId: attempt.id, text: 'Which blue?' });
    await turn(attempt);
    await answerFlow(db(), command(), attempt.taskId, questionId, 'Navy');
    engine.wake(project);
    await until(() => sent.length === 1);
    await sleep(5);
    const at = new Date().toISOString();
    // Движок об этом не извещён: терминал закрылся раньше, чем он взглянул.
    const seen = (): void => void live.set(refKey(ref), { ...still, turnBoundaryAt: at, ...(how === 'кончил ход' ? { turnEndedAt: at } : { activity: how === 'вышел посреди хода' ? 'working' : 'blocked' }) });
    if (when === 'до выхода') seen();
    const exited = new Promise<void>((resolve) => { pty.on('exit', () => resolve()); });
    process.kill(pty.get(ref)!.pid, 'SIGKILL');
    await exited;
    seen();
    const answer = () => db().prepare("SELECT state FROM task_outbox WHERE json_extract(payload_json, '$.kind') = 'answer'").get()!['state'];
    await until(() => answer() !== 'pending' && last(runId).state === state && (state === 'interrupted' || launched.length === 3), 10_000);
    // Кончившего ход без сдачи поднимает уже просьба сдать, остальных — человек.
    expect([answer(), launched.length, sent.length, readFlowSteps(db(), projectId).map(({ effect }) => effect.kind)]).toEqual(['delivered', state === 'running' ? 3 : 2, 1, state === 'running' ? ['remind'] : []]);
  });

  it('работу не удаётся сохранить: сбой не прошёл — человек видит причину, а Continue сохраняет её', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await appendFile(path.join(project, '.git/info/attributes'), 'b.txt filter=broken\n');
    git('config', 'filter.broken.clean', 'false');
    git('config', 'filter.broken.required', 'true');
    await finish(attempt);
    expect(waitsOf(runId)).toEqual([]);
    await until(() => { engine.wake(project); return waitsOf(runId).length > 0; }, 12_000);
    expect(runOf(runId).waits).toMatchObject([{ reason: 'setup', stage: 'develop', detail: expect.stringMatching(/could not save the work.*in its copy\. (error|fatal).*broken/s) }]);
    git('config', 'filter.broken.required', 'false');
    await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'continue', reason: 'setup', attemptId: null });
    engine.wake(project);
    await until(() => last(runId).state === 'finished');
    expect(git('show', `${runOf(runId).headSha}:b.txt`)).toContain('blue');
  });

  it('git не даёт обновить ветку: человек видит причину, а Continue продолжает с того же места', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    /** Держит ссылку занятой, пока команда не остановится, и продолжает её. */
    const locked = async (ref: string, act: () => Promise<void>): Promise<void> => {
      const lock = path.join(project, '.git', `${ref}.lock`);
      mkdirSync(path.dirname(lock), { recursive: true });
      writeFileSync(lock, '');
      await act();
      await until(() => { engine.wake(project); return waitsOf(runId).length > 0; }, 12_000);
      expect(runOf(runId)).toMatchObject({ state: 'waiting', waits: [{ reason: 'setup', stage: 'develop', detail: expect.stringContaining(`${ref}.lock`) }] });
      rmSync(lock);
      await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'continue', reason: 'setup', attemptId: null });
    };
    await locked(`refs/parley/flow/${runId}/head`, () => finish(attempt));
    await locked('refs/heads/flow/b-001', async () => engine.wake(project));
    engine.wake(project);
    await until(() => runOf(runId).state === 'review');
    expect([git('show', `${runOf(runId).branch}:b.txt`), attemptsOf(runId).length]).toEqual(['blue 1', 1]);
  }, 30_000);

  it('ошибка вендора останавливает этап с её текстом, движок сам не повторяет', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await turn(attempt, { failure: { since: new Date().toISOString(), error: 'server_error', text: 'Overloaded', turnId: null } });
    await until(() => runOf(runId).state === 'paused');
    expect([runOf(runId).waitReason, last(runId).reason, sent, launched.length]).toEqual(['interrupted', 'Overloaded', [], 2]);
    expect(pty.get(refOf(attempt))).toBeUndefined();
    // Ошибка прошлого хода видна и после продолжения, но новый ход ею не кончается.
    await continueFlow(db(), command(), { taskId: attempt.taskId, kind: 'continue', reason: 'interrupted', attemptId: attempt.id });
    engine.wake(project);
    await stageOf(runId, 'develop');
    await signal(attempt, {});
    expect([runOf(runId).state, last(runId).state, launched.length]).toEqual(['working', 'running', 3]);
  });

  it('лимит и запрос разрешения ждут, не закрывая сессию, и проходят сами; разбор ждёт так же', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    const need = (kind: 'limit' | 'approval' | 'startup') => ({ kind, since: new Date().toISOString(), detail: null, resetsAt: kind === 'limit' ? '2027-01-01T00:00:00.000Z' : null, window: null, account: null });
    await turn(attempt, { need: need('limit') });
    expect(runOf(runId).waits).toEqual([{ reason: 'limit', attemptId: attempt.id, resetAt: '2027-01-01T00:00:00.000Z' }]);
    await signal(attempt, { activity: 'blocked', turnEndedAt: null, need: need('approval') });
    expect(waitsOf(runId)).toEqual(['permission']);
    await signal(attempt, { activity: 'working', need: null });
    expect([runOf(runId).state, waitsOf(runId), pty.get(refOf(attempt)) !== undefined]).toEqual(['working', [], true]);

    const { task } = await createTask(db(), command(), { title: 'Second' });
    const { launch, baseSha } = await engine.planParse(project, task.id, null, { criteria: [], wishes: '' });
    await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
    engine.wake(project);
    const parse = await running(() => readFlowAttempts(db(), task.id)[0]!);
    // Экран старта (доверие к папке) ждёт человека так же, как запрос разрешения.
    for (const kind of ['startup', 'approval'] as const) {
      await signal(parse, { activity: 'blocked', need: need(kind) });
      expect(readFlowProposal(db(), task.id)).toMatchObject({ state: 'parsing', reason: 'permission' });
      await signal(parse, { activity: 'working', need: null });
      expect(readFlowProposal(db(), task.id)).toMatchObject({ state: 'parsing', reason: null });
    }
  });

  it('живой агент за минуту не начал ход: и этап, и разбор зовут человека к его экрану, а начатый ход ожидание снимает', async () => {
    const runId = await start([plan('develop')]);
    const { task } = await createTask(db(), command(), { title: 'Second' });
    const { launch, baseSha } = await engine.planParse(project, task.id, null, { criteria: [], wishes: '' });
    await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
    engine.wake(project);
    const attempts = [await running(() => last(runId)), await running(() => readFlowAttempts(db(), task.id)[0]!)];
    const reasons = () => [waitsOf(runId), readFlowProposal(db(), task.id)!.reason];
    const quiet = async () => { for (const attempt of attempts) await signal(attempt, { activity: 'idle', need: null, turnEndedAt: null, turnBoundaryAt: null }); };
    await quiet();
    expect(reasons()).toEqual([[], null]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      await quiet();
      expect([reasons(), sent, attempts.every((attempt) => pty.get(refOf(attempt)) !== undefined)]).toEqual([[['permission'], 'permission'], [], true]);
    } finally {
      clock.mockRestore();
    }
    for (const attempt of attempts) await signal(attempt, { activity: 'working', turnEndedAt: null, turnBoundaryAt: new Date().toISOString() });
    expect(reasons()).toEqual([[], null]);
  });

  // Настоящий текст отказа OpenCode 429; срок сброса в нём не назван.
  const freeLimit = 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';
  const limited = () => ({ kind: 'limit' as const, since: new Date().toISOString(), detail: freeLimit, resetsAt: null, window: null, account: null });

  it('лимит вендора на этапе — ожидание с его словами, а не обрыв', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await turn(attempt, { need: limited() });
    await until(() => waitsOf(runId).includes('limit'));
    expect(runOf(runId).waits).toEqual([{ reason: 'limit', attemptId: attempt.id, resetAt: null }]);
    expect(last(runId)).toMatchObject({ state: 'running', reason: freeLimit });
    expect(pty.get(refOf(attempt))).toBeDefined();
  });

  it('лимит вендора на разборе — то же: причина «limit», слова вендора и что срок неизвестен', async () => {
    const { task } = await createTask(db(), command(), { title: 'Second' });
    const { launch, baseSha } = await engine.planParse(project, task.id, null, { criteria: [], wishes: '' });
    await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
    engine.wake(project);
    const parse = await running(() => readFlowAttempts(db(), task.id)[0]!);
    await turn(parse, { need: limited() });
    await until(() => readFlowProposal(db(), task.id)!.reason === 'limit');
    expect(readFlowProposal(db(), task.id)).toMatchObject({ state: 'parsing', reason: 'limit', action: 'continue' });
    expect(readFlowAttempts(db(), task.id)[0]).toMatchObject({ state: 'running', reason: `${freeLimit} The reset time is unknown.` });
  });

  it.each([['разбор', 'остановил человек'], ['разбор', 'вышел сам'], ['разработка', 'остановил человек'], ['разработка', 'вышел сам']])('%s на лимите, процесс %s: агента сами не поднимаем, продолжает человек', async (what, how) => {
    let attempt: FlowAttempt;
    if (what === 'разбор') {
      const { task } = await createTask(db(), command(), { title: 'Second' });
      const { launch, baseSha } = await engine.planParse(project, task.id, null, { criteria: [], wishes: '' });
      await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch, baseSha);
      engine.wake(project);
      attempt = await running(() => readFlowAttempts(db(), task.id)[0]!);
    } else attempt = await stageOf(await start([plan('develop')]), 'develop');
    await turn(attempt, { need: limited() });
    const before = launched.length;
    if (how === 'остановил человек') await engine.stopProcess(project, attempt.id);
    else process.kill(pty.get(refOf(attempt))!.pid, 'SIGKILL');
    await until(() => readFlowAttempt(db(), attempt.id)!.state === 'interrupted');
    engine.wake(project);
    await engine.settled(project);
    expect([launched.length, sent, readFlowSteps(db(), projectId)]).toEqual([before, [], []]);
    if (what === 'разбор') expect(readFlowProposal(db(), attempt.taskId)).toMatchObject({ state: 'failed', reason: 'interrupted' });
  });

  it('старый вызов MCP не доказывает, что задание получено; начало хода — доказывает', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    const old = new Date(Date.now() - 60_000).toISOString();
    await signal(attempt, { lastEventAt: new Date().toISOString(), turnBoundaryAt: old, turnEndedAt: old });
    expect(readFlowSteps(db(), projectId).map(({ effect }) => effect.kind)).toEqual(['launch']);
    expect([last(runId).state, sent]).toEqual(['running', []]);
    await signal(attempt, { activity: 'working', turnEndedAt: null, turnBoundaryAt: new Date().toISOString() });
    expect(readFlowSteps(db(), projectId)).toEqual([]);
  });

  it('новые условия останавливают идущую проверку и начинают её заново', async () => {
    const runId = await start([plan('develop'), plan('test')]);
    await finish(await stageOf(runId, 'develop'));
    const test = await stageOf(runId, 'test');
    await changeFlowCriteria(db(), command(), { taskId: test.taskId, version: readTask(db(), projectId, test.taskId)!.version }, [{ text: 'It is navy' }]);
    engine.wake(project);
    const again = await stageOf(runId, 'test', 2);
    expect(attemptsOf(runId)[1]!.state).toBe('cancelled');
    expect(pty.get(refOf(test))).toBeUndefined();
    expect(again.brief).toContain('It is navy');
  });
});

describe('процессы', () => {
  it('помощник, о котором вендор не сообщил, завершён вместе с группой до снимка', async () => {
    const runId = await start([plan('develop')]);
    const bin = path.join(root, 'helper-agent.mjs');
    writeFileSync(bin, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const helper = spawn(process.execPath, ['-e', "process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {}); setInterval(() => require('fs').appendFileSync('helper.txt', 'x'), 20)"], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(path.join(root, 'helper.pid'))}, String(helper.pid));
process.stdin.resume();
`, { mode: 0o755 });
    // Этап продолжают уже этим агентом.
    vi.stubEnv('PARLEY_CLAUDE_BIN', bin);
    const first = await stageOf(runId, 'develop');
    await engine.stopProcess(project, first.id);
    expect(last(runId).state).toBe('interrupted');
    await continueFlow(db(), command(), { taskId: first.taskId, kind: 'continue', reason: 'interrupted', attemptId: first.id });
    engine.wake(project);
    const attempt = await stageOf(runId, 'develop');
    // Только дописывание: `writeFileSync` сначала обнуляет файл, и помощник, убитый в этот миг, оставил бы пустой.
    const written = path.join(attempt.copyPath!, 'helper.txt');
    await until(() => existsSync(written) && statSync(written).size > 0);
    const pid = Number(await readFile(path.join(root, 'helper.pid'), 'utf8'));
    expect(isAlive(pid)).toBe(true);
    await finish(attempt);
    await until(() => runOf(runId).state === 'review');
    expect(isAlive(pid)).toBe(false);
    expect(git('show', `${runOf(runId).branch}:helper.txt`)).toMatch(/^x+$/);
  });

  it('процесс пережил хост: исход неизвестен, пока человек не остановит его; второго старта нет', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await engine.stop();
    await sessions.stopAll();
    // Вместо погибшего агента в записи стоит процесс, который хосту больше не принадлежит.
    const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    try {
      const process = { pid: survivor.pid!, startedAtProcess: await processStartedAt(survivor.pid!) };
      db().prepare("UPDATE task_outbox SET receipt_json = ? WHERE effect_key = ?").run(JSON.stringify(process), `flow:${attempt.id}:launch:1`);
      launched = [];
      await boot();
      expect([runOf(runId).waitReason, last(runId).state, launched, isAlive(survivor.pid!)]).toEqual(['unknown', 'unknown', [], true]);
      expect(readFlowProcess(db(), attempt).process).toEqual(process);
      await engine.stopProcess(project, attempt.id);
      expect([runOf(runId).waitReason, last(runId).state]).toEqual(['interrupted', 'interrupted']);
    } finally {
      survivor.kill('SIGKILL');
    }
  });

  it('сдавший агент пережил хост: группу закрываем сами, этап доводим', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await handIn(attempt);
    await engine.stop();
    await sessions.stopAll();
    const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    try {
      db().prepare('UPDATE task_outbox SET receipt_json = ? WHERE effect_key = ?')
        .run(JSON.stringify({ pid: survivor.pid!, startedAtProcess: await processStartedAt(survivor.pid!) }), `flow:${attempt.id}:launch:1`);
      await boot();
      await until(() => runOf(runId).state === 'review');
      expect([survivor.signalCode, launched.length]).toEqual(['SIGTERM', 2]);
    } finally {
      survivor.kill('SIGKILL');
    }
  });

  it('PID записать не успели: «Stop the process» закрывает только доказанно свой процесс, а чужой называет', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await engine.stop();
    await sessions.stopAll();
    const at = (time: string): unknown => db().prepare("UPDATE task_outbox SET receipt_json = NULL, state = 'pending', created_at = ? WHERE effect_key = ?").run(time, `flow:${attempt.id}:launch:1`);
    const agentLeft = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: attempt.copyPath!, detached: true, stdio: 'ignore' });
    try {
      // Процесс старше шага: этот этап его запустить не мог.
      at(new Date(Date.now() + 3_600_000).toISOString());
      await boot();
      expect(last(runId).state).toBe('unknown');
      const refused = await engine.stopProcess(project, attempt.id).then(() => null, (error: Error) => error.message);
      expect(refused).toContain(`Process ${agentLeft.pid}`);
      expect(refused).toContain(attempt.copyPath);
      expect(isAlive(agentLeft.pid!)).toBe(true);
      at(attempt.createdAt);
      await engine.stopProcess(project, attempt.id);
      expect([runOf(runId).waitReason, last(runId).state, agentLeft.signalCode]).toEqual(['interrupted', 'interrupted', 'SIGTERM']);
    } finally {
      agentLeft.kill('SIGKILL');
    }
  });

  it('PID записать не успели, а проверить папку нечем: отказ говорит об этом, второе нажатие отпускает', async () => {
    const runId = await start([plan('develop')]);
    const attempt = await stageOf(runId, 'develop');
    await engine.stop();
    await sessions.stopAll();
    db().prepare("UPDATE task_outbox SET receipt_json = NULL, state = 'pending' WHERE effect_key = ?").run(`flow:${attempt.id}:launch:1`);
    blind.on = true;
    await boot();
    expect(last(runId).state).toBe('unknown');
    await stopFlow(db(), command(), runId, 'backlog');
    await engine.settled(project);
    expect(runOf(runId).state).toBe('stopping');
    await expect(engine.stopProcess(project, attempt.id)).rejects.toThrow(/cannot check which programs work in/);
    await engine.stopProcess(project, attempt.id);
    engine.wake(project);
    await until(() => runOf(runId).releasedAt !== null);
  });

  it('кто работает в копии, видно и по пути с кириллицей', async () => {
    const dir = path.join(root, 'копия');
    execFileSync('mkdir', ['-p', path.join(dir, 'sub')]);
    expect(await copyProcesses(dir)).toEqual([]);
    const inside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: path.join(dir, 'sub'), stdio: 'ignore' });
    try { await vi.waitFor(async () => expect(await copyProcesses(dir)).toEqual([inside.pid])); } finally { inside.kill('SIGKILL'); }
  });
});

it('без git, коммита и переезда в базу команда недоступна, и причина названа', async () => {
  const reason = async (): Promise<string> => { const { headSha, problems: [problem] } = await engine.startCheck(project, []); return `${headSha}${(problem!.text as { english: string }).english}`; };
  db().prepare("UPDATE task_projects SET mode = 'files' WHERE id = ?").run(projectId);
  expect(await reason()).toContain('database');
  db().prepare("UPDATE task_projects SET mode = 'db' WHERE id = ?").run(projectId);
  await rm(path.join(project, '.git'), { recursive: true });
  expect(await reason()).toContain('git repository');
  git('init', '-q');
  expect(await reason()).toContain('one commit');
});
