/** Сдача и вопрос этапа (7.3д) тем путём, которым их зовёт агент: токен сессии, `/agent/tools`, база и копии git настоящие. */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  addSession, beginFlowStage, closeWorkDb, createTask, createWorktree, finishFlowStage, openTaskProject, readFlowAttempt, readFlowChecks, readFlowCriteria, readFlowProposal,
  readFlowQuestions, readFlowResult, readFlowRun, readMap, readTask, recordFlowAttempt, requestFlow, saveConfig, startFlow, stopFlow, updateMap, workDb,
  type FlowStage, type TaskCommand,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserEndpoint } from '../agent/browser-endpoint.js';
import { hostToolContext } from '../agent/tool-context.js';
import { createToolsEndpoint } from '../agent/tools-endpoint.js';
import { createFlowEndpoint, flowArtifactsDir } from './endpoint.js';
import { claimCopy } from './git.js';
import { createFlowLaunches } from './launch.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root = '';
let project = '';
let projectId = '';
let key = 0;
let registry: ReturnType<typeof createBrowserEndpoint>;
let endpoint: ReturnType<typeof createToolsEndpoint>;
const warn = vi.fn();
const proposals = vi.fn<(project: string, attempt: unknown, output: unknown) => Promise<string[]>>(async () => []);
const questions = vi.fn<(project: string, attempt: unknown, question: string) => Promise<string[]>>(async () => []);
const checks = () => ({ proposalProblems: proposals, questionProblems: questions });

const db = () => workDb();
const command = (actor = 'human'): TaskCommand => ({ projectId, commandId: `c-${++key}`, actor, generation: 1 });
const system = (): TaskCommand => command('system');
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha256 = (body: string): string => createHash('sha256').update(body).digest('hex');

interface Stage { taskId: string; attemptId: string; runId: string | null; ref: SessionRef; token: string; copy: string }

/** Процесс попытки «пошёл»: сессия, копия и токен настоящие. */
async function begin(attemptId: string): Promise<Stage> {
  const ref = await createFlowLaunches(workDb).prepare(project, attemptId);
  const worktree = (await readMap(project, ref.workId)).sessions.find(({ id }) => id === ref.sessionId)!.worktree!;
  await createWorktree(project, worktree);
  await claimCopy(project, worktree);
  await recordFlowAttempt(db(), system(), attemptId, 'start');
  await recordFlowAttempt(db(), system(), attemptId, 'started');
  const { taskId, runId } = readFlowAttempt(db(), attemptId)!;
  return { taskId, attemptId, runId, ref, token: registry.register(ref), copy: worktree.path };
}
const launch = () => ({ attemptId: `a-${++key}`, agent: 'dev', agentHash: null, provider: 'any', model: null, brief: 'Do it' });
const proposal = { title: 'Blue button', route: 'change', criteria: [{ text: 'It is blue', author: 'human' }], stages: (['develop', 'test'] as const).map((stage) => ({ stage, agent: 'dev', spares: [], why: '', namedByHuman: false })) };

async function parsing(): Promise<Stage> {
  const { task } = await createTask(db(), command(), { title: 'Request' });
  const parse = launch();
  await requestFlow(db(), command(), { taskId: task.id, version: task.version }, parse, git(project, 'rev-parse', 'HEAD'));
  return begin(parse.attemptId);
}
async function stage(runId: string, name: FlowStage): Promise<Stage> {
  const { attempt } = await beginFlowStage(db(), system(), { runId, stage: name, headSha: readFlowRun(db(), runId)!.headSha! }, launch());
  return begin(attempt.id);
}
async function developing(): Promise<Stage> {
  const parse = await parsing();
  expect(await call(parse, 'task_submit', { output: proposal })).toMatchObject({ resultId: parse.attemptId });
  await finishFlowStage(db(), system(), parse.attemptId);
  const { run } = await startFlow(db(), command(), { taskId: parse.taskId, version: readTask(db(), projectId, parse.taskId)!.version },
    { proposalVersion: readFlowProposal(db(), parse.taskId)!.version, headSha: git(project, 'rev-parse', 'HEAD') });
  return stage(run.id, 'develop');
}
/** Разработка сдана, её снимок стал головой, идут тесты. */
async function testing(): Promise<Stage> {
  const dev = await developing();
  await call(dev, 'task_submit');
  writeFileSync(path.join(dev.copy, 'a.txt'), 'blue\n');
  git(dev.copy, 'commit', '-qam', 'blue');
  await finishFlowStage(db(), system(), dev.attemptId, git(dev.copy, 'rev-parse', 'HEAD'));
  return stage(dev.runId!, 'test');
}
const verdicts = ({ taskId }: Stage) => readFlowCriteria(db(), taskId).map(({ id }) => ({ criterionId: id, verdict: 'pass' }));

/** Вызов инструмента по токену `by.token`; свои ID и новый ключ подставляются, `args` их меняет. Отказ — строкой. */
function call(by: Stage, name: 'task_submit' | 'task_ask', args: Record<string, unknown> = {}): Promise<unknown> {
  const { criteriaVersion } = readFlowAttempt(db(), by.attemptId)!;
  const body = { taskId: by.taskId, attemptId: by.attemptId, commandId: randomUUID(), ...(name === 'task_submit' ? { criteriaVersion, summary: 'Done', artifacts: [] } : { text: 'Which?' }), ...args };
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ op: 'call', name, args: body, callId: randomUUID(), launch: {} }));
    const req = Object.assign(Readable.from([data]), { method: 'POST', headers: { authorization: `Bearer ${by.token}`, 'content-length': String(data.length) } });
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false, destroyed: false,
      writeHead(status: number) { if (status !== 200) reject(new Error(`HTTP ${status}`)); },
      end(this: { writableEnded: boolean }, text = '') {
        this.writableEnded = true;
        if (text === '') return;
        const { result } = JSON.parse(text) as { result: { isError?: boolean; content: { text: string }[] } };
        resolve(result.isError ? result.content[0]!.text : JSON.parse(result.content[0]!.text));
      },
    });
    endpoint.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-flow-endpoint-')));
  project = path.join(root, 'project');
  vi.stubEnv('HOME', root);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(project, 'a.txt'), 'a\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'base');
  projectId = (await openTaskProject(db(), project)).id;
  db().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  await saveConfig({ worktreeRoot: path.join(root, 'copies') });
  warn.mockClear();
  proposals.mockClear();
  questions.mockReset().mockResolvedValue([]);
  const log = { info() {}, warn, error() {} };
  registry = createBrowserEndpoint({ log, clients: () => [], roomsOf: () => [] });
  endpoint = createToolsEndpoint({
    log, authenticate: (req) => registry.authenticate(req),
    contextFor: (ref, snapshot) => hostToolContext(ref, snapshot, { providerRows: async () => [], onWorksChange: () => () => {}, flow: createFlowEndpoint(workDb, log, checks) }),
  });
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('чья попытка', () => {
  it('чужая задача, чужая попытка и обычная сессия — forbidden, даже с верными ID', async () => {
    const [one, two] = [await developing(), await developing()];
    for (const args of [{ taskId: two.taskId, attemptId: two.attemptId }, { attemptId: two.attemptId }, { taskId: two.taskId }, { attemptId: 'none' }]) {
      expect(await call(one, 'task_submit', args)).toMatch(/^forbidden/);
      expect(await call(one, 'task_ask', args)).toMatch(/^forbidden/);
    }
    // Сосед по тому же Workspace с тем же проектом: личность — вся ссылка, а не только проект.
    const other = await updateMap(project, one.ref.workId, (map) => { addSession(map, { provider: 'any', label: 'usual', task: '' }); });
    const usual = { projectPath: project, workId: one.ref.workId, sessionId: other.sessions.at(-1)!.id };
    expect(await call({ ...one, token: registry.register(usual) }, 'task_submit')).toMatch(/^forbidden/);
    expect(readFlowResult(db(), one.attemptId)).toBeNull();
    expect(readFlowResult(db(), two.attemptId)).toBeNull();
    // Снятый токен не говорит ни от чьего имени.
    registry.unregister(one.ref);
    await expect(call(one, 'task_submit')).rejects.toThrow('HTTP 401');
  });

  it('чужая сдача не читает файлов и ничего не кладёт на диск', async () => {
    const [one, two] = [await developing(), await developing()];
    writeFileSync(path.join(two.copy, 'secret.txt'), 'secret');
    expect(await call(one, 'task_submit', { taskId: two.taskId, attemptId: two.attemptId, artifacts: ['secret.txt'] })).toMatch(/^forbidden/);
    await expect(readdir(flowArtifactsDir(two.taskId))).rejects.toThrow('ENOENT');
  });
});

describe('сдача', () => {
  it('повтор ключа — та же квитанция и без копии на диске; другие данные — conflict, новый вызов старой попытки — stale_attempt', async () => {
    const dev = await developing();
    writeFileSync(path.join(dev.copy, 'report.md'), 'report');
    const args = { commandId: 'k-1', artifacts: ['report.md'] };
    const receipt = await call(dev, 'task_submit', args);
    expect(receipt).toMatchObject({ resultId: dev.attemptId, commandId: 'k-1' });
    const hash = sha256('report');
    expect(readFlowResult(db(), dev.attemptId)).toMatchObject({ text: 'Done', codeSha: null, artifacts: [{ path: 'report.md', sha256: hash, file: hash }] });
    expect(readFileSync(path.join(flowArtifactsDir(dev.taskId), hash), 'utf8')).toBe('report');
    expect(readTask(db(), projectId, dev.taskId)!.column).toBe('in-progress');

    expect(await call(dev, 'task_submit', { commandId: 'k-2' })).toMatch(/^conflict/);
    await finishFlowStage(db(), system(), dev.attemptId, git(dev.copy, 'rev-parse', 'HEAD'));
    rmSync(dev.copy, { recursive: true });
    expect(await call(dev, 'task_submit', args)).toEqual(receipt);
    expect(await call(dev, 'task_submit', { ...args, summary: 'Other' })).toMatch(/^conflict/);
    expect(await call(dev, 'task_submit', { ...args, artifacts: ['other.md'] })).toMatch(/^conflict/);
    expect(await call(dev, 'task_submit', { commandId: 'k-3' })).toMatch(/^stale_attempt/);
    expect(await call(dev, 'task_ask')).toMatch(/^stale_attempt/);
  });

  it('предложение проверяет хост: отказ — словами, сдачи нет; повтор квитанции и другие этапы его не спрашивают', async () => {
    const parse = await parsing();
    proposals.mockResolvedValueOnce(['output.stages must include "review".']);
    expect(await call(parse, 'task_submit', { output: proposal })).toBe('invalid: output.stages must include "review".');
    expect(proposals).toHaveBeenLastCalledWith(project, expect.objectContaining({ id: parse.attemptId }), proposal);
    expect(readFlowProposal(db(), parse.taskId)).toMatchObject({ state: 'parsing', content: null });
    const args = { commandId: 'k-1', output: proposal };
    const receipt = await call(parse, 'task_submit', args);
    proposals.mockResolvedValue(['the agent is gone']);
    expect(await call(parse, 'task_submit', args)).toEqual(receipt);
    proposals.mockResolvedValue([]);
    proposals.mockClear();
    await call(await developing(), 'task_submit');
    // Один раз — у своего разбора, у разработки — ни разу.
    expect(proposals).toHaveBeenCalledTimes(1);
  });

  it('после Stop не принимается ничего', async () => {
    const dev = await developing();
    await stopFlow(db(), command(), dev.runId!, 'backlog');
    expect(await call(dev, 'task_submit')).toMatch(/^stale_attempt/);
    expect(await call(dev, 'task_ask')).toMatch(/^stale_attempt/);
  });

  it('файл вне копии и пропавший файл — invalid с именем каждого, сдачи нет; исправить может та же сессия', async () => {
    const dev = await developing();
    writeFileSync(path.join(root, 'secret.txt'), 'secret');
    symlinkSync(path.join(root, 'secret.txt'), path.join(dev.copy, 'link.txt'));
    writeFileSync(path.join(dev.copy, 'huge.bin'), '');
    truncateSync(path.join(dev.copy, 'huge.bin'), 100 * 1024 * 1024 + 1);
    const names = [path.join(root, 'secret.txt'), '../../secret.txt', 'link.txt', 'none.txt', 'huge.bin'];
    const refused = String(await call(dev, 'task_submit', { artifacts: [...names, 'a.txt'] }));
    expect(refused).toMatch(/^invalid/);
    for (const name of names) expect(refused).toContain(`"${name}"`);
    expect(refused).toContain('"huge.bin" is larger than 100 MB');
    expect(refused).not.toContain('"a.txt"');
    expect(readFlowResult(db(), dev.attemptId)).toBeNull();
    expect(await readdir(flowArtifactsDir(dev.taskId))).toEqual([sha256('a\n')]);
    expect(await call(dev, 'task_submit', { artifacts: ['a.txt'] })).toMatchObject({ resultId: dev.attemptId });
  });

  it('подменённая копия: файлов из неё не берём', async () => {
    const dev = await developing();
    rmSync(dev.copy, { recursive: true });
    mkdirSync(dev.copy);
    writeFileSync(path.join(dev.copy, 'a.txt'), 'other');
    expect(await call(dev, 'task_submit', { artifacts: ['a.txt'] })).toMatch(/^invalid.*no longer the copy/);
    expect(readFlowResult(db(), dev.attemptId)).toBeNull();
  });
});

describe('вердикты', () => {
  it('разработчик их не присылает', async () => {
    const dev = await developing();
    expect(await call(dev, 'task_submit', { checks: verdicts(dev) })).toMatch(/^invalid.*takes no checks/);
    expect(await call(dev, 'task_submit', { output: { verdict: 'approved', notes: [] } })).toMatch(/^invalid.*takes no output/);
    expect(readFlowChecks(db(), dev.taskId)).toEqual([]);
  });

  it('проверяющий — только о коде своего этапа', async () => {
    const tester = await testing();
    const { baseSha } = readFlowAttempt(db(), tester.attemptId)!;
    git(tester.copy, 'checkout', '-q', '--detach', 'HEAD~1');
    expect(await call(tester, 'task_submit', { checks: verdicts(tester) })).toMatch(new RegExp(`^invalid.*${baseSha!}`));
    expect(readFlowChecks(db(), tester.taskId)).toEqual([]);
    git(tester.copy, 'checkout', '-q', baseSha!);
    // Правка без коммита, в том числе спрятанная от его индекса и стёртый файл: проверяли не тот код.
    const refused = async (): Promise<string> => String(await call(tester, 'task_submit', { checks: verdicts(tester) }));
    writeFileSync(path.join(tester.copy, 'a.txt'), 'fixed\n');
    expect(await refused()).toMatch(/^invalid.*"a\.txt".*Restore/);
    git(tester.copy, 'update-index', '--assume-unchanged', 'a.txt');
    expect(await refused()).toContain('"a.txt"');
    git(tester.copy, 'update-index', '--no-assume-unchanged', 'a.txt');
    git(tester.copy, 'add', 'a.txt');
    expect(await refused()).toContain('"a.txt"');
    rmSync(path.join(tester.copy, 'a.txt'));
    expect(await refused()).toContain('"a.txt"');
    git(tester.copy, 'checkout', '-qf', baseSha!, '--', 'a.txt');
    expect(readFlowChecks(db(), tester.taskId)).toEqual([]);
    // Сборка и отчёты проверяющего коду не мешают.
    writeFileSync(path.join(tester.copy, 'log.txt'), 'ok');
    expect(await call(tester, 'task_submit', { checks: verdicts(tester), artifacts: ['log.txt'] })).toMatchObject({ resultId: tester.attemptId });
    expect(readFlowChecks(db(), tester.taskId)).toMatchObject([{ verdict: 'pass', codeSha: baseSha }]);
  });
});

describe('вопрос', () => {
  it('повтор ключа второго вопроса не создаёт; сдать с открытым вопросом нельзя', async () => {
    const dev = await developing();
    const args = { commandId: 'q-1', text: 'Which blue?', options: ['Sky', 'Navy'] };
    const asked = await call(dev, 'task_ask', args);
    expect(asked).toMatchObject({ state: 'open', questionId: expect.any(String) });
    expect(await call(dev, 'task_ask', args)).toEqual(asked);
    expect(await call(dev, 'task_ask', { ...args, text: 'Other?' })).toMatch(/^conflict/);
    expect(readFlowQuestions(db(), dev.taskId)).toMatchObject([{ text: 'Which blue?', options: ['Sky', 'Navy'], state: 'open' }]);
    expect(await call(dev, 'task_submit')).toMatch(/^invalid.*still open/);
    expect(questions).not.toHaveBeenCalled();
  });

  it('вопрос разбора, который не для человека, возвращается автору и человека не зовёт', async () => {
    const parse = await parsing();
    questions.mockResolvedValueOnce(['Choose the agent yourself.']);
    const args = { commandId: 'q-1', text: 'May dev test it?', options: ['Yes', 'No'] };
    expect(await call(parse, 'task_ask', args)).toMatch(/^invalid: Choose the agent yourself/);
    expect(questions).toHaveBeenCalledWith(project, expect.objectContaining({ id: parse.attemptId }), 'May dev test it?\nYes\nNo');
    expect(readFlowQuestions(db(), parse.taskId)).toEqual([]);
  });

  it('второй раз тот же вопрос доходит до человека как есть; у другого разбора счёт свой', async () => {
    const [parse, other] = [await parsing(), await parsing()];
    questions.mockResolvedValue(['Choose the agent yourself.']);
    const args = { commandId: 'q-1', text: 'Who sees the button: developer or admin?', options: ['Developer', 'Admin'] };
    expect(await call(parse, 'task_ask', args)).toMatch(/^invalid/);
    expect(await call(parse, 'task_ask', args)).toMatchObject({ state: 'open' });
    expect(readFlowQuestions(db(), parse.taskId)).toMatchObject([{ text: args.text, options: args.options, state: 'open' }]);
    expect(await call(other, 'task_ask', { ...args, commandId: 'q-2' })).toMatch(/^invalid/);
  });
});

describe('сбой', () => {
  it('причина идёт в журнал, агенту — повторить тем же ключом', async () => {
    const dev = await developing();
    const perform = createFlowEndpoint(() => { throw new Error('disk I/O error at /private/db'); }, { warn }, checks);
    const failed = await perform(dev.ref, { tool: 'task_ask', taskId: dev.taskId, attemptId: dev.attemptId, commandId: 'k', text: 'Which?' }).catch((error: unknown) => String(error));
    expect(failed).toMatch(/unavailable.*same commandId/);
    expect(failed).not.toContain('disk');
    expect(warn).toHaveBeenCalledWith('flow tool failed', expect.objectContaining({ error: expect.stringContaining('disk I/O error') }));
  });
});
