/**
 * Обрывы настоящего хоста на границах движка (спецификация 2026-12-25, §6): хост — отдельный процесс, агенты подставные, после
 * каждого SIGKILL хост поднимают заново, а «человек» нажимает то, что предлагает панель.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentFileText, closeWorkDb, grantTrust, openTaskProject, saveConfig, workDb } from '@parley/core';
import { FLOW_TASKS_FEATURE, type TaskFlowMethodResults, type TaskFlowView, type TaskMethodResults } from '@parley/protocol';
import { connectRaw, hello, waitConnected, type RawMessage, type TestClient } from '../../test/helpers.js';
import { hostPaths } from '../paths.js';

type Results = TaskFlowMethodResults & TaskMethodResults;
interface AgentLine { what: 'start' | 'exit'; pid: number; stage: string; attemptId: string; resumed: boolean }

const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
let root: string;
let project: string;
let projectId: string;
let host: ChildProcess;
let died: Promise<null>;
let client: TestClient;
let lastId = 100;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { encoding: 'utf8' }).trim();
const rows = (sql: string): Record<string, unknown>[] => workDb().prepare(sql).all().map((row) => ({ ...row }));
const agents = (): AgentLine[] => (existsSync(`${root}/agents.log`) ? readFileSync(`${root}/agents.log`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as AgentLine) : []);
const running = (): number[] => {
  const alive = new Set<number>();
  for (const { what, pid } of agents()) if (what === 'start') alive.add(pid); else alive.delete(pid);
  return [...alive];
};

beforeEach(async () => {
  // Путь сокета короче, чем во временной папке системы: у него предел в сотню байт.
  root = realpathSync(mkdtempSync('/tmp/parley-crash-'));
  project = path.join(root, 'project');
  const home = path.join(root, 'h');
  for (const dir of [project, `${home}/agents`, `${root}/tmp`, `${root}/bin`]) mkdirSync(dir, { recursive: true });
  // Настоящих CLI вендоров хост не находит: опрос их версий пережил бы его и писал в уже убранную папку.
  symlinkSync(process.execPath, `${root}/bin/node`);
  vi.stubEnv('PARLEY_HOME', home);
  git('init', '-q', '-b', 'main');
  writeFileSync(`${project}/a.txt`, 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  for (const stem of ['develop', 'test', 'review']) {
    writeFileSync(`${home}/agents/${stem}.md`, agentFileText({ stem, name: stem, description: stem, tools: [], instructions: `Work as ${stem}.`, provider: 'claude' }));
  }
  projectId = (await openTaskProject(workDb(), project)).id;
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  await saveConfig({ worktreeRoot: `${root}/copies` });
  await grantTrust(project, 'window');
});
afterEach(async () => {
  host.kill('SIGKILL');
  await died;
  await vi.waitFor(() => expect(running()).toEqual([]), { timeout: 5000 });
  closeWorkDb();
  vi.unstubAllEnvs();
  // Помощники убитого хоста (git, tsx) ещё могут дописывать временную папку.
  await vi.waitFor(() => rmSync(root, { recursive: true, force: true }), { timeout: 5000 });
});

/** Ещё не случившиеся обрывы. */
const crashes = (list?: [step: string, when: 'before' | 'after'][]): unknown[] => {
  if (list) writeFileSync(`${root}/crashes.json`, JSON.stringify(list));
  return JSON.parse(readFileSync(`${root}/crashes.json`, 'utf8')) as unknown[];
};

async function boot(): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PARLEY|HARNAS|CLAUDE|ANTHROPIC|VITEST)/.test(name)));
  const child = spawn(process.execPath, ['--no-warnings', '--import', tsx, '--import', here('../../test/flow-crash-hooks.mjs'), here('../main.ts')], {
    cwd: here('../..'), stdio: 'ignore',
    env: {
      ...env, PATH: `${root}/bin:/usr/bin:/bin:/usr/sbin`, HOME: root, TMPDIR: `${root}/tmp`, PARLEY_HOME: `${root}/h`, PARLEY_CLAUDE_BIN: here('../../test/flow-crash-agent.mjs'),
      PARLEY_SKIP_VERSION_PROBE: '1', PARLEY_SKILL_NAVIGATOR: '0', PARLEY_LIMITS_POLL_MS: '2000000000', FLOW_LAB: root,
    },
  });
  host = child;
  died = new Promise((resolve) => { child.once('exit', () => resolve(null)); });
  const paths = hostPaths(`${root}/h`);
  // Обрыв мог случиться раньше, чем хост ответил: тогда его заметит первый же вызов.
  for (const until = Date.now() + 30_000; child.exitCode === null && child.signalCode === null; await sleep(50)) {
    if (Date.now() > until) throw new Error('The host did not start');
    const next = connectRaw(paths.socket);
    if (await waitConnected(next.socket).then(() => true, () => false)) {
      next.socket.on('error', () => {});
      client = next;
      await Promise.race([hello(next, readFileSync(paths.token, 'utf8').trim(), { client: 'window', features: [FLOW_TASKS_FEATURE] }), died]);
      return;
    }
  }
  if (child.exitCode !== null) throw new Error(`The host exited with ${child.exitCode}`);
}

/** Вызов окна. Хост погиб — поднимает его и повторяет с тем же ключом команды. */
async function call<M extends keyof Results>(method: M, params: object): Promise<Results[M]> {
  const command = ['tasks.flow.get', 'tasks.get', 'tasks.flow.stopProcess'].includes(method) ? {} : { commandId: randomUUID() };
  for (;;) {
    const id = ++lastId;
    client.send({ id, method, params: { projectId, ...command, ...params } });
    let answer: RawMessage | null;
    do answer = await Promise.race([client.next(), died]); while (answer !== null && answer.id !== id);
    if (answer?.error) throw Object.assign(new Error(`${method}: ${answer.error.message}`), { code: answer.error.code });
    if (answer !== null) return answer.result as Results[M];
    await boot();
  }
}

/** Ведёт карточку действиями панели, пока не выполнится `goal`. */
async function drive(taskId: string, goal: (view: TaskFlowView) => boolean): Promise<TaskFlowView> {
  const acted = new Set<string>();
  for (const until = Date.now() + 90_000; ; await sleep(50)) {
    const view = await call('tasks.flow.get', { taskId });
    if (goal(view)) return view;
    if (Date.now() > until) throw new Error(`Stuck: ${JSON.stringify({ run: view.run, proposal: view.proposal?.reason, attempts: rows('SELECT stage, state, reason FROM task_attempts'), left: crashes() })}`);
    const { proposal, run } = view;
    const stuck = run?.state === 'paused' ? view.attempts.findLast(({ state }) => state === 'unknown' || state === 'interrupted') : undefined;
    let next: [keyof TaskFlowMethodResults, object];
    if (run === null && proposal?.state === 'ready') next = ['tasks.flow.start', { version: (await call('tasks.get', { taskId })).task.version, proposalVersion: proposal.version }];
    else if (stuck?.state === 'unknown') next = ['tasks.flow.stopProcess', { attemptId: stuck.id }];
    else if (stuck) next = ['tasks.flow.continue', { kind: 'continue', reason: 'interrupted', attemptId: stuck.id }];
    else continue;
    const key = JSON.stringify([next, crashes().length]);
    if (acted.has(key)) continue;
    acted.add(key);
    // Пока человек нажимал, попытка могла сдвинуться сама: следующий взгляд покажет новое.
    await call(next[0], { taskId, ...next[1] }).catch((error: unknown) => { if ((error as { code?: string }).code !== 'conflict') throw error; });
  }
}

async function request(): Promise<string> {
  const { task } = await call('tasks.create', { title: 'Blue button' });
  await call('tasks.flow.request', { taskId: task.id, version: task.version, intake: { criteria: ['It is blue'], wishes: '', created: false } });
  return task.id;
}

/** Правила, которых обрыв нарушить не может. */
function expectSound(): void {
  const alive = new Map<string, number>();
  const firsts = new Set<string>();
  for (const { what, pid, attemptId, resumed } of agents()) {
    if (what === 'exit') { alive.delete(attemptId); continue; }
    expect(alive.get(attemptId), `two processes of one attempt: ${pid}`).toBeUndefined();
    alive.set(attemptId, pid);
    if (resumed) continue;
    expect(firsts.has(attemptId), 'a second first start').toBe(false);
    firsts.add(attemptId);
  }
  expect([...alive]).toEqual([]);
  expect(rows("SELECT effect_key FROM task_outbox WHERE state = 'pending' AND target LIKE 'flow:%'")).toEqual([]);
  expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  expect(git('branch', '--list', 'parley/*')).toBe('');
}

it('brings a task to Done through a SIGKILL at every boundary', { timeout: 120_000 }, async () => {
  crashes([]);
  await boot();
  const taskId = await request();
  await vi.waitFor(() => expect(rows('SELECT state FROM task_attempts')).toEqual([{ state: 'finished' }]), { timeout: 20_000 });
  crashes([
    ['beginFlowStage', 'after'], ['createPendingSession', 'after'], ['claimCopy', 'after'], ['beginFlowProcess', 'after'], ['settleFlowStep', 'after'],
    ['saveArtifacts', 'after'], ['submitFlow', 'after'], ['closeFlowProcess', 'after'], ['beginFlowCapture', 'after'], ['takeSnapshot', 'after'],
    ['moveFlowHead', 'after'], ['finishFlowStage', 'after'], ['removeFlowCopy', 'before'], ['issueBranch', 'after'], ['publishFlow', 'after'],
  ]);
  const { run, checks, criteriaVersion } = await drive(taskId, (view) => view.run?.state === 'review');

  expect(crashes()).toEqual([]);
  expect(rows('SELECT stage, state FROM task_attempts ORDER BY created_at')).toEqual(['parse', 'develop', 'test', 'review'].map((stage) => ({ stage, state: 'finished' })));
  expect(git('ls-tree', '--name-only', run!.branch!).split('\n')).toEqual(['a.txt', 'b.txt', 'notes.txt']);
  expect(checks.map(({ verdict, codeSha }) => [verdict, codeSha])).toEqual([['pass', run!.branchSha]]);
  await call('tasks.flow.accept', { taskId, runId: run!.id, codeSha: run!.branchSha, criteriaVersion });
  await vi.waitFor(expectSound, { timeout: 5000 });
  expect(rows('SELECT board_column FROM tasks')).toEqual([{ board_column: 'done' }]);
});

it('finishes Stop after a SIGKILL at each of its steps and keeps the work', { timeout: 60_000 }, async () => {
  crashes([]);
  writeFileSync(`${root}/hang`, '');
  await boot();
  const taskId = await request();
  const { run } = await drive(taskId, ({ attempts }) => attempts.some(({ stage, state }) => stage === 'develop' && state === 'running'));
  await vi.waitFor(() => expect(existsSync(`${String(rows("SELECT copy_path FROM task_attempts WHERE stage = 'develop'")[0]!['copy_path'])}/notes.txt`)).toBe(true), { timeout: 5000 });
  crashes([['closeFlowProcess', 'before'], ['takeSnapshot', 'after'], ['finishFlowStop', 'before'], ['finishFlowStop', 'after'], ['removeFlowCopy', 'before']]);
  await call('tasks.flow.stop', { taskId, runId: run!.id, to: 'backlog' });
  await drive(taskId, (view) => view.run?.releasedAt !== null && crashes().length === 0);

  await vi.waitFor(expectSound, { timeout: 5000 });
  expect(git('for-each-ref', '--format=%(refname)', 'refs/parley/flow').split('\n').filter((ref) => ref.endsWith('/1')).map((ref) => git('show', `${ref}:b.txt`))).toEqual(['blue']);
  expect(rows('SELECT board_column FROM tasks')).toEqual([{ board_column: 'backlog' }]);
});
