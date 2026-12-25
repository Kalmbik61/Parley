/** Допуск этапов флоу (7.3а): настоящие база, карта, git и процесс-заглушка вместо `claude`. */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  answerFlow, askFlow, beginFlowStage, closeWorkDb, continueFlow, createTask, finishFlowStage, flowWorkId, grantTrust, onMapWritten, openTaskProject, readFlowAttempt,
  readFlowProposal, readFlowQuestions, readFlowRun, readMap, readStoredMap, readTask, recordFlowAttempt, requestFlow, revokeTrust, saveConfig, startFlow, stopFlow, submitFlow,
  updateMap, workDb, type MachineTicket, type TaskCommand, type WorkSession,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityService } from '../activity/activity-service.js';
import type { HostContext } from '../context.js';
import { createPtyManager, type PtyManager } from '../pty/pty-manager.js';
import { findInterrupted } from '../sessions/interrupted.js';
import { createSessionsService, type SessionsFeedOptions, type SessionsService } from '../sessions/sessions-service.js';
import type { WorksService } from '../works/works-service.js';
import { createWorktreesService } from '../worktrees/worktrees-service.js';
import { createFlowLaunches, type FlowLaunches } from './launch.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));

let root = '';
let project = '';
let projectId = '';
let key = 0;
let flow: FlowLaunches;
let pty: PtyManager;
let sessions: SessionsService;
let notices: unknown[] = [];

const db = () => workDb();
const command = (actor = 'human'): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor, generation: 1 });
const system = (): TaskCommand => command('system');
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const host = (): HostContext => ({
  version: '0.0.0', startedAt: '', paths: { dir: '', socket: '', token: '', pid: '', log: '' }, log: { info: () => {}, warn: () => {}, error: () => {} },
  clients: () => [], liveSessions: () => 0, broadcast: (_event, data) => { notices.push(data); }, onShutdown: () => {}, shutdown: async () => {}, busy: () => {}, hold: () => {},
});
const works = (): WorksService => ({
  start: async () => {}, snapshot: () => ({ entries: [], branches: {} }), entry: () => undefined, firstReadDone: () => false, onChange: () => () => {}, stop: async () => {},
}) as unknown as WorksService;
const activity = (): ActivityService => ({
  start: async () => {}, get: () => undefined, markSeen: () => {}, logFile: () => null, onChange: () => () => {}, stop: async () => {},
}) as unknown as ActivityService;

function serve(feed: SessionsFeedOptions = {}): void {
  flow = createFlowLaunches(workDb);
  pty = createPtyManager(host());
  sessions = createSessionsService(host(), works(), pty, activity(), { flow, ...feed });
}

const saved = async (ref: SessionRef): Promise<WorkSession> => (await readMap(ref.projectPath, ref.workId)).sessions.find(({ id }) => id === ref.sessionId)!;
const spoil = (ref: SessionRef, change: (session: WorkSession) => void) =>
  updateMap(ref.projectPath, ref.workId, (map) => { change(map.sessions.find(({ id }) => id === ref.sessionId)!); });
const launchStep = (attemptId: string): string => `flow:${attemptId}:launch:1`;
const lastStep = (attemptId: string, kind: string): string =>
  String(db().prepare('SELECT effect_key FROM task_outbox WHERE effect_key LIKE ? ORDER BY rowid DESC').get(`flow:${attemptId}:${kind}:%`)!['effect_key']);
const start = (ref: SessionRef, flowStep: string) => sessions.launch(ref, 'launch', { by: 'flow', flowStep });
const attemptOf = (id: string) => readFlowAttempt(db(), id)!;

interface Stage { taskId: string; runId: string; id: string; ref: SessionRef }

/** Карточка с этапом разработки, который ещё не запускали; у сессии есть запись и план копии. */
async function stage(): Promise<Stage> {
  const { task } = await createTask(db(), command(), { title: 'Blue button' });
  const base = git('rev-parse', 'HEAD');
  const launch = (attemptId: string) => ({ attemptId, agent: 'dev', agentHash: null, provider: 'claude', model: null, brief: `## Task\nMake it blue: ${attemptId}` });
  const parse = `parse-${++key}`;
  await requestFlow(db(), command(), { taskId: task.id, version: task.version }, launch(parse), base);
  await recordFlowAttempt(db(), system(), parse, 'start', { workId: 'w-90', sessionId: parse });
  await recordFlowAttempt(db(), system(), parse, 'started');
  await submitFlow(db(), command(`w-90/${parse}`), {
    taskId: task.id, attemptId: parse, criteriaVersion: attemptOf(parse).criteriaVersion, summary: 'Plan', artifacts: [],
    output: { title: 'Blue button', route: 'change', criteria: [{ text: 'It is blue', author: 'team' }], stages: [{ stage: 'develop', agent: 'dev', spares: [], why: '', namedByHuman: false }] },
  });
  await finishFlowStage(db(), system(), parse);
  const { run } = await startFlow(db(), command(), { taskId: task.id, version: readTask(db(), projectId, task.id)!.version },
    { proposalVersion: readFlowProposal(db(), task.id)!.version, headSha: base });
  const id = `dev-${++key}`;
  await beginFlowStage(db(), system(), { runId: run.id, stage: 'develop', headSha: base }, launch(id));
  return { taskId: task.id, runId: run.id, id, ref: await flow.prepare(project, id) };
}
async function running(): Promise<Stage> {
  const step = await stage();
  expect(await start(step.ref, launchStep(step.id))).toBe('started');
  return step;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-flow-launch-')));
  project = path.join(root, 'project');
  notices = [];
  vi.stubEnv('HOME', root);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', STUB);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('STUB_ARGS_FILE', path.join(root, 'args.json'));
  execFileSync('git', ['init', '-q', '-b', 'main', project]);
  await writeFile(path.join(project, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  projectId = (await openTaskProject(db(), project)).id;
  db().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  await saveConfig({ worktreeRoot: path.join(root, 'copies') });
  await grantTrust(project, 'window');
  serve();
});
afterEach(async () => {
  await sessions.stopAll();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const stale = { code: 'conflict', message: expect.stringContaining('no longer current') as string };
const mismatch = { code: 'conflict', message: expect.stringContaining('does not match') as string };
const panel = { code: 'conflict', message: expect.stringContaining('A team of agents') as string };

describe('подготовка', () => {
  it('сессия, путь, ветка и точная база появляются одной записью; повтор и второй этап берут тот же Workspace', async () => {
    const writes: (string | null | undefined)[] = [];
    const off = onMapWritten(({ projectPath, workId }) => { writes.push(...readStoredMap(projectPath, workId).sessions.map(({ worktree }) => worktree?.base)); });
    const { taskId, id, ref } = await stage();
    off();
    const base = git('rev-parse', 'HEAD');
    expect(writes.length).toBeGreaterThan(0);
    expect(new Set(writes)).toEqual(new Set([base]));
    const session = await saved(ref);
    expect(session).toMatchObject({ origin: 'flow', flowAttempt: id, role: null, lifecycle: 'pending', worktree: { base, branch: `parley/${ref.workId}/${ref.sessionId}`, createdAt: null } });
    expect(attemptOf(id)).toMatchObject({ workId: ref.workId, sessionId: ref.sessionId, copyPath: session.worktree!.path, branch: session.worktree!.branch, state: 'reserved' });
    expect(await Promise.all([flow.prepare(project, id), flow.prepare(project, id)])).toEqual([ref, ref]);
    expect((await readMap(project, ref.workId)).sessions).toHaveLength(1);
    expect(flowWorkId(project, taskId)).toBe(ref.workId);
  });

  it('две сессии одной попытки — исход неизвестен, третьей нет', async () => {
    const { id, runId, ref } = await stage();
    await updateMap(project, ref.workId, (map) => { map.sessions.push({ ...structuredClone(map.sessions[0]!), id: 's-02' }); });
    await expect(flow.prepare(project, id)).rejects.toMatchObject(mismatch);
    expect(attemptOf(id).state).toBe('unknown');
    expect(readFlowRun(db(), runId)).toMatchObject({ state: 'paused', waitReason: 'unknown' });
  });
});

describe('запуск', () => {
  it('агент стартует в своей копии с заданием попытки, а повтор шага отклонён', async () => {
    const { id, ref } = await running();
    await vi.waitFor(() => expect(existsSync(path.join(root, 'args.json'))).toBe(true), 20_000);
    const { argv, cwd } = JSON.parse(readFileSync(path.join(root, 'args.json'), 'utf8')) as { argv: string[]; cwd: string };
    const session = await saved(ref);
    expect(argv.at(-1)).toBe(attemptOf(id).brief);
    expect(await realpath(cwd)).toBe(await realpath(session.worktree!.path));
    expect(attemptOf(id)).toMatchObject({ state: 'running', conversationId: session.providerSessionId });
    expect(flow.mayType(ref, session)).toBe(true);
    await expect(start(ref, launchStep(id))).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('already running') as string });
    await sessions.stop(ref);
    await expect(start(ref, launchStep(id))).rejects.toMatchObject(stale);
  });

  it('Resume, «поднять всех», будильник и запуск с чужим шагом сессию не поднимают', async () => {
    const { ref } = await stage();
    const spawn = vi.spyOn(pty, 'start');
    for (const mode of ['launch', 'resume', 'new'] as const) await expect(sessions.launch(ref, mode)).rejects.toMatchObject(panel);
    await expect(sessions.launch(ref, 'resume', { by: 'wake', prompt: 'New messages' })).rejects.toMatchObject(panel);
    await expect(start(ref, 'flow:else:launch:1')).rejects.toMatchObject(stale);
    await spoil(ref, (session) => { session.lifecycle = 'sleeping'; });
    const events = vi.fn(async () => [{ name: 'UserPromptSubmit', at: new Date().toISOString() }] as never);
    expect(await findInterrupted([{ projectPath: project, map: await readMap(project, ref.workId) }] as never, events)).toEqual([]);
    expect(events).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each<[string, (session: WorkSession) => void]>([
    ['путь', (session) => { session.worktree!.path = path.join(root, 'elsewhere'); }],
    ['ветку', (session) => { session.worktree!.branch = 'main'; }],
    ['базу', (session) => { session.worktree!.base = 'b'.repeat(40); }],
    ['копию', (session) => { session.worktree = null; }],
    ['задание', (session) => { session.task = 'Something else'; }],
    ['модель', (session) => { session.model = 'other'; }],
    ['вендора', (session) => { session.provider = 'codex'; }],
    ['роль', (session) => { session.role = { source: 'builtin', name: 'reviewer' }; }],
    ['гостя', (session) => { session.guest = { state: 'prepared' }; }],
    ['усилие', (session) => { session.effort = 'high'; }],
  ])('подмену (%s) отклоняет до процесса', async (_name, change) => {
    const { id, ref } = await stage();
    const spawn = vi.spyOn(pty, 'start');
    await spoil(ref, change);
    await expect(start(ref, launchStep(id))).rejects.toMatchObject({ code: 'conflict' });
    expect(spawn).not.toHaveBeenCalled();
    expect(attemptOf(id).state).toBe('reserved');
  });

  it('подмена посреди подготовки замечена последней сверкой; режим «без запросов» в попытке не проходит', async () => {
    const { id, ref } = await stage();
    const spawn = vi.spyOn(pty, 'start');
    const begin = flow.begin;
    vi.spyOn(flow, 'begin').mockImplementationOnce(async (...args) => {
      await spoil(ref, (session) => { session.task = 'Something else'; });
      return begin(...args);
    });
    await expect(start(ref, launchStep(id))).rejects.toMatchObject(mismatch);
    await spoil(ref, (session) => { session.task = attemptOf(id).brief; });
    db().prepare("UPDATE task_attempts SET permission_mode = 'auto' WHERE id = ?").run(id);
    await expect(start(ref, launchStep(id))).rejects.toMatchObject(mismatch);
    db().prepare("UPDATE task_attempts SET permission_mode = 'ask' WHERE id = ?").run(id);
    expect(spawn).not.toHaveBeenCalled();
    // Копия уже создана и помечена: тот же шаг доводит запуск до конца.
    expect(await start(ref, launchStep(id))).toBe('started');
  });

  it.each(['ссылка на проект', 'другая папка', 'другой git-каталог'])('папку подменили после последней проверки (%s): процесса нет', async (kind) => {
    const { id, ref } = await stage();
    const begin = flow.begin;
    const { path: copy } = (await saved(ref)).worktree!;
    vi.spyOn(flow, 'begin').mockImplementationOnce(async (...args) => {
      const verify = await begin(...args);
      if (kind === 'другой git-каталог') writeFileSync(path.join(copy, '.git'), `gitdir: ${path.join(project, '.git')}\n`);
      else {
        renameSync(copy, `${copy}-away`);
        if (kind === 'другая папка') cpSync(`${copy}-away`, copy, { recursive: true });
        else symlinkSync(project, copy);
      }
      return verify;
    });
    await expect(start(ref, launchStep(id))).rejects.toMatchObject({ message: expect.stringContaining('not the copy Parley created') as string });
    expect([pty.get(ref), existsSync(path.join(root, 'args.json'))]).toEqual([undefined, false]);
    expect(attemptOf(id).state).toBe('unknown');
    await expect(start(ref, launchStep(id))).rejects.toMatchObject(stale);
  });

  it('чужая папка, чужая ветка в копии и пропавшая копия начатой попытки останавливают запуск', async () => {
    const taken = await stage();
    const { path: folder, branch } = (await saved(taken.ref)).worktree!;
    git('worktree', 'add', '-q', '-b', branch, folder);
    await expect(start(taken.ref, launchStep(taken.id))).rejects.toMatchObject({ message: expect.stringContaining('not the copy Parley created') as string });

    const { taskId, id, ref } = await running();
    await sessions.stop(ref);
    await recordFlowAttempt(db(), system(), id, 'die');
    await continueFlow(db(), command(), { taskId, kind: 'continue', reason: 'interrupted', attemptId: id });
    const step = lastStep(id, 'continue');
    const copy = (await saved(ref)).worktree!;
    execFileSync('git', ['-C', copy.path, 'checkout', '-q', '-b', 'mine']);
    await expect(start(ref, step)).rejects.toMatchObject({ message: expect.stringContaining('not the copy Parley created') as string });
    execFileSync('git', ['-C', copy.path, 'checkout', '-q', copy.branch]);
    rmSync(copy.path, { recursive: true });
    await expect(start(ref, step)).rejects.toMatchObject({ message: expect.stringContaining('is gone') as string });
    expect(existsSync(copy.path)).toBe(false);
  });

  it('без доверия к проекту агент не стартует, карточки согласия нет', async () => {
    const { id, ref } = await stage();
    await revokeTrust(project);
    await expect(start(ref, launchStep(id))).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Trust the project folder') as string });
    expect(attemptOf(id).state).toBe('reserved');
    expect(notices).toEqual([]);
  });
});

describe('сбой и продолжение', () => {
  it('обрыв между намерением и процессом — `unknown`, в том числе после перезапуска; второго старта нет', async () => {
    const first = await stage();
    vi.spyOn(pty, 'start').mockImplementationOnce(() => { throw new Error('spawn failed'); });
    await expect(start(first.ref, launchStep(first.id))).rejects.toThrow('spawn failed');
    expect(attemptOf(first.id)).toMatchObject({ state: 'unknown', reason: 'spawn failed' });

    const second = await stage();
    const crashed = vi.spyOn(flow, 'lost').mockRejectedValue(new Error('host is gone'));
    vi.spyOn(pty, 'start').mockImplementationOnce(() => { throw new Error('host is gone'); });
    await expect(start(second.ref, launchStep(second.id))).rejects.toThrow('host is gone');
    expect(attemptOf(second.id).state).toBe('starting');
    crashed.mockRestore();
    serve();
    await flow.recover();
    expect(attemptOf(second.id).state).toBe('unknown');
    const spawn = vi.spyOn(pty, 'start');
    await expect(start(second.ref, launchStep(second.id))).rejects.toMatchObject(stale);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('ответ человека поднимает ту же сессию со словами из базы; после Stop — отказ', async () => {
    const { taskId, runId, id, ref } = await running();
    await askFlow(db(), command(`${ref.workId}/${ref.sessionId}`), { taskId, attemptId: id, text: 'Which blue?' });
    await sessions.stop(ref);
    await answerFlow(db(), command(), taskId, readFlowQuestions(db(), taskId)[0]!.id, 'Navy');
    rmSync(path.join(root, 'args.json'), { force: true });
    expect(await sessions.launch(ref, 'launch', { by: 'flow', flowStep: lastStep(id, 'answer'), prompt: 'Forged', model: 'forged' })).toBe('started');
    await vi.waitFor(() => expect(existsSync(path.join(root, 'args.json'))).toBe(true), 20_000);
    const { argv } = JSON.parse(readFileSync(path.join(root, 'args.json'), 'utf8')) as { argv: string[] };
    expect(argv.at(-1)).toContain('Answer: Navy');
    expect(argv.join(' ')).not.toMatch(/forged/i);
    await stopFlow(db(), command(), runId, 'backlog');
    expect(flow.mayType(ref, await saved(ref))).toBe(false);
  });

  it('очередь машины хранит шаг, и после неё допуск сверяет всё заново', async () => {
    let ticket: MachineTicket = { kind: 'queue', reason: 'machine-limit', live: 2, limit: 2 };
    serve({ capacity: { admit: async () => ticket, settle: () => {}, pump: () => {} } });
    const { id, runId, ref } = await stage();
    expect(await start(ref, launchStep(id))).toBe('queued');
    const { queued, worktree } = await saved(ref);
    expect(queued).toMatchObject({ class: 'agent', flowStep: launchStep(id) });
    expect(existsSync(worktree!.path)).toBe(false);
    expect(attemptOf(id).state).toBe('reserved');
    ticket = { kind: 'start', live: 0, limit: 2 };
    await stopFlow(db(), command(), runId, 'backlog');
    await expect(sessions.launch(ref, queued!.mode, { by: queued!.by, flowStep: queued!.flowStep! })).rejects.toMatchObject(stale);
  });
});

it('слить, сбросить, закоммитить, удалить, сменить модель или агента этапа нельзя: причина ведёт в панель задачи', async () => {
  const { ref } = await running();
  const worktrees = createWorktreesService(sessions);
  const { path: copy } = (await saved(ref)).worktree!;
  for (const refused of [
    () => worktrees.merge(ref), () => worktrees.discard(ref, true), () => worktrees.commit(ref, 'Done'), () => sessions.delete(ref, true),
    () => sessions.setModel(ref, 'opus'), () => sessions.switchAgent(ref, { requestId: 'r-1', provider: 'codex' } as never),
  ]) await expect(refused()).rejects.toMatchObject(panel);
  expect(existsSync(copy)).toBe(true);
  expect(sessions.live(ref)).toBe(true);
});
