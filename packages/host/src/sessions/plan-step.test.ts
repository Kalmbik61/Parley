/** Запуск шага плана (спека плана 2026-12-31, 5.1–5.4): настоящий сервис сессий, подставной агент. */

import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSession,
  buildRoleCatalog,
  configPath,
  createParleyServer,
  createWork,
  createWorktree,
  plannedWorktree,
  readStoredMap,
  saveConfig,
  setResult,
  transitionSession,
  updateMap,
  workPaths,
} from '@parley/core';
import type { AgentPlanItem, WorkSession } from '@parley/core';
import { METHODS, type SessionRef } from '@parley/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ActivityService } from '../activity/activity-service.js';
import { createSessionEndpoint } from '../agent/session-endpoint.js';
import type { HostContext } from '../context.js';
import { createSessionHandlers } from '../methods/sessions.js';
import { createPtyManager, type PtyManager } from '../pty/pty-manager.js';
import type { WorksService } from '../works/works-service.js';
import { createSessionsService, type SessionsService } from './sessions-service.js';

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
const run = promisify(execFile);
const git = async (...args: string[]): Promise<string> => (await run('git', args)).stdout.trim();
vi.setConfig({ testTimeout: 30_000 });

const host = (): HostContext => ({
  version: '0.0.0', startedAt: new Date().toISOString(), paths: { dir: '', socket: '', token: '', pid: '', log: '' },
  log: { info: () => {}, warn: () => {}, error: () => {} }, clients: () => [], liveSessions: () => 0,
  broadcast: () => {}, onShutdown: () => {}, shutdown: async () => {}, busy: () => {},
});
const works = (): WorksService => ({
  start: async () => {}, snapshot: () => ({ entries: [], branches: {} }), entry: () => undefined,
  firstReadDone: () => false, onChange: () => () => {}, stop: async () => {},
});
const activity = (): ActivityService => ({
  start: async () => {}, get: () => undefined, markSeen: () => {}, logFile: () => null, onChange: () => () => {},
  watchOwnRoot: () => () => {}, ownLogIndex: () => undefined, stop: async () => {},
});

const STARTED = '2026-10-18T09:00:00.000Z';
const item = (id: string, extra: Partial<AgentPlanItem> = {}): AgentPlanItem =>
  ({ id, subject: `Step ${id}`, description: null, activeForm: null, status: 'pending', task: `brief ${id}`, ...extra });

let project = '';
let workId = '';
let savedBin: string | undefined;
let pty: PtyManager;
let sessions: SessionsService;

beforeEach(async () => {
  project = await mkdtemp(path.join(tmpdir(), 'parley-plan-step-'));
  savedBin = process.env['PARLEY_CLAUDE_BIN'];
  process.env['PARLEY_CLAUDE_BIN'] = STUB;
  workId = (await createWork(project, { title: 'Plan' })).work.id;
  await updateMap(project, workId, (map) => {
    const owner = addSession(map, { provider: 'claude', label: 'lead', task: 'lead' });
    transitionSession(map, owner.id, 'active');
    owner.agentPlan = {
      items: [item('1'), item('2'), item('3', { after: ['1', '2'] }), item('4', { task: undefined }), item('5', { status: 'completed' })],
      explanation: null, updatedAt: STARTED, partial: false, startedAt: STARTED,
    };
  });
  pty = createPtyManager(host());
  sessions = createSessionsService(host(), works(), pty, activity());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await sessions.stopAll();
  if (savedBin === undefined) delete process.env['PARLEY_CLAUDE_BIN'];
  else process.env['PARLEY_CLAUDE_BIN'] = savedBin;
  await rm(configPath(), { force: true });
  await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const launch = async (step: string, extra: Record<string, unknown> = {}): Promise<SessionRef> => {
  const params = METHODS['sessions.launchPlanStep'].parse({
    ref: { projectPath: project, workId, sessionId: 's-01' }, step, provider: 'claude', task: `edited ${step}`, ...extra,
  });
  const handlers = createSessionHandlers({ sessions } as unknown as Parameters<typeof createSessionHandlers>[0]);
  return (await handlers.sessionsLaunchPlanStep(params, {} as never)).ref;
};
const map = () => readStoredMap(project, workId);
const row = (id: string): WorkSession => map().sessions.find((session) => session.id === id)!;
const change = (edit: Parameters<typeof updateMap>[2]) => updateMap(project, workId, edit);
const ownerPlan = () => row('s-01').agentPlan!;

async function mcp(sessionId: string): Promise<Client> {
  const server = createParleyServer({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId, channel: false });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return client;
}

async function ownerCopy(): Promise<string> {
  await git('init', '-b', 'main', project);
  await git('-C', project, 'config', 'user.email', 'test@parley');
  await git('-C', project, 'config', 'user.name', 'test');
  await writeFile(path.join(project, 'README.md'), 'start\n');
  await git('-C', project, 'add', 'README.md');
  await git('-C', project, 'commit', '-m', 'first');
  const info = plannedWorktree(project, workId, 's-01', 'main', path.join(project, '..', `${path.basename(project)}-copies`));
  await createWorktree(project, info);
  await writeFile(path.join(info.path, 'done.txt'), 'step done\n');
  await git('-C', info.path, 'add', 'done.txt');
  await git('-C', info.path, 'commit', '-m', 'step');
  await change((current) => { current.sessions[0]!.worktree = { ...info, createdAt: STARTED }; });
  return info.branch;
}

describe('sessions.launchPlanStep', () => {
  it('a human launch: a child of the owner, named after the step, outside agent limits', async () => {
    await saveConfig({ workNewSessions: 1, leanAgents: true });
    const first = await launch('1');
    await launch('2');
    expect(row(first.sessionId)).toMatchObject({
      createdBy: 's-01', label: 'Step 1', task: 'edited 1', lean: true, planStep: { plan: STARTED, step: '1' },
    });
    expect(row(first.sessionId).origin).toBeUndefined();
    expect(pty.get(first)).toBeDefined();
    expect(map().resources?.spawned ?? 0).toBe(0);
    expect(map().resources?.attempts.every((attempt) => attempt.actor === 'human')).toBe(true);
    // Текст плана правка формы не меняет; писем о запуске нет.
    expect(ownerPlan().items[0]!.task).toBe('brief 1');
    expect(map().messages).toEqual([]);

    const owner = await mcp('s-01');
    const closed = await owner.callTool({ name: 'close_session', arguments: { target: first.sessionId } });
    expect(closed.isError).not.toBe(true);
    expect(row(first.sessionId).lifecycle).toBe('closed');
  });

  it('two launches of one step at once create one session, the second is told which', async () => {
    const results = await Promise.allSettled([launch('1'), launch('1')]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(map().sessions).toHaveLength(2);
    const refused = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: 'conflict', data: { session: 's-02' }, message: expect.stringContaining('s-02') });
  });

  it.each<[string, string, RegExp, (() => Promise<unknown>)?]>([
    ['unknown step', '9', /no step 9/],
    ['no task', '4', /no task/],
    ['done step', '5', /already done/],
    ['unfinished dependencies', '3', /waits for steps 1, 2/],
    ['owner closed', '1', /is closed/, () => change((current) => { transitionSession(current, 's-01', 'closed'); })],
    ['archived workspace', '1', /archived/, () => change((current) => { current.work.status = 'archived'; })],
    ['no plan with tasks', '1', /no step 1/, () => change((current) => { delete current.sessions[0]!.agentPlan; })],
  ])('refuses and leaves no session: %s', async (_name, step, message, arrange) => {
    await arrange?.();
    await expect(launch(step)).rejects.toMatchObject({ message: expect.stringMatching(message) });
    expect(map().sessions).toHaveLength(1);
  });

  it('refuses an empty task', () => {
    expect(() => METHODS['sessions.launchPlanStep'].parse({
      ref: { projectPath: project, workId, sessionId: 's-01' }, step: '1', provider: 'claude', task: '  ',
    })).toThrow(/task/);
  });

  it('launching a failed step again closes the previous executor first; a refusal by provider keeps it', async () => {
    const first = await launch('1');
    await change((current) => { setResult(current, first.sessionId, 'failed'); });
    await expect(launch('1', { provider: 'nobody' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(row(first.sessionId).lifecycle).toBe('active');

    const second = await launch('1');
    expect(row(first.sessionId).lifecycle).toBe('closed');
    expect(pty.get(first)).toBeUndefined();
    expect(Date.parse(row(first.sessionId).closedAt!)).toBeLessThanOrEqual(Date.parse(row(second.sessionId).startedAt!));
  });

  it('two people retrying a failed step at once get one new session', async () => {
    const first = await launch('1');
    await change((current) => { setResult(current, first.sessionId, 'failed'); });
    const results = await Promise.allSettled([launch('1'), launch('1')]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(map().sessions.filter((session) => session.planStep?.step === '1' && session.lifecycle !== 'closed')).toHaveLength(1);
  });

  it('a refusal by the record keeps the previous executor and the step as they were', async () => {
    const first = await launch('1');
    await change((current) => { setResult(current, first.sessionId, 'failed'); });
    // Каталог ролей читается после предварительной проверки и до записи: отсюда хозяин закрывается раньше неё.
    const racing = createSessionsService(host(), works(), pty, activity(), {
      roleCatalog: async () => {
        await change((current) => { transitionSession(current, 's-01', 'closed'); });
        return buildRoleCatalog();
      },
    });
    await expect(racing.create({
      projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null, planStep: { owner: 's-01', step: '1' },
    })).rejects.toMatchObject({ message: expect.stringContaining('is closed') });
    expect(row(first.sessionId)).toMatchObject({ lifecycle: 'active', planStep: { step: '1' } });
    expect(pty.get(first)).toBeDefined();
    expect(map().sessions).toHaveLength(2);
  });

  const byAgent = (): Promise<unknown> => sessions.create({
    projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null,
    requestedBy: 's-01', planStep: { owner: 's-01', step: '1' },
  });

  it('a refusal by the agent limit keeps the previous executor and the step as they were', async () => {
    await saveConfig({ workNewSessions: 1 });
    await byAgent();
    await change((current) => { setResult(current, 's-02', 'failed'); });
    const before = row('s-02');
    await expect(byAgent()).rejects.toThrow(/new-session limit/);
    expect(row('s-02')).toEqual(before);
    expect(pty.get({ projectPath: project, workId, sessionId: 's-02' })).toBeDefined();
    expect(map().sessions).toHaveLength(2);
  });

  it('a retry closes the previous executor before the new one starts', async () => {
    await byAgent();
    await change((current) => { setResult(current, 's-02', 'failed'); });
    const start = pty.start.bind(pty);
    let previous: string | undefined;
    vi.spyOn(pty, 'start').mockImplementation((...args) => {
      previous = row('s-02').lifecycle;
      return start(...args);
    });
    await byAgent();
    expect(previous).toBe('closed');
    expect(row('s-03')).toMatchObject({ lifecycle: 'active', planStep: { step: '1' } });
  });

  it('a failing close of the previous executor starts nothing and leaves the step to it', async () => {
    await byAgent();
    await change((current) => { setResult(current, 's-02', 'failed'); });
    const get = pty.get.bind(pty);
    let broken = true;
    vi.spyOn(pty, 'get').mockImplementation((ref) => {
      if (broken && ref.sessionId === 's-02') { broken = false; throw new Error('close broke'); }
      return get(ref);
    });
    const start = vi.spyOn(pty, 'start');
    await expect(byAgent()).rejects.toThrow(/close broke/);
    expect(start).not.toHaveBeenCalled();
    expect(row('s-02').lifecycle).toBe('active');
    expect(row('s-03')).toMatchObject({ lifecycle: 'closed' });
    expect(row('s-03').planStep).toBeUndefined();
    expect(map().resources?.attempts.find((attempt) => attempt.session === 's-03')?.state).toBe('released');

    await byAgent();
    expect(row('s-02').lifecycle).toBe('closed');
    expect(row('s-04')).toMatchObject({ lifecycle: 'active', planStep: { step: '1' } });
  });

  it('a launch and a plan update that drops the step never both succeed', async () => {
    const owner = await mcp('s-01');
    const without = ownerPlan().items.filter((step) => step.id !== '2')
      .map((step) => ({ id: Number(step.id), step: step.subject, status: step.status, ...(step.id === '3' ? { after: [1] } : {}) }));
    const [launched, published] = await Promise.all([
      launch('2').then(() => true, () => false),
      owner.callTool({ name: 'publish_agent_plan', arguments: { steps: without } }).then((answer) => answer.isError !== true),
    ]);
    expect([launched, published].filter(Boolean)).toHaveLength(1);
    expect(map().sessions.length).toBe(launched ? 2 : 1);
    expect(ownerPlan().items.some((step) => step.id === '2')).toBe(launched);
  });

  it('an owner with its own copy: the executor starts from the tip of its branch and must have a copy', async () => {
    const branch = await ownerCopy();
    await expect(launch('1', { worktree: false })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('own copy') });
    expect(map().sessions).toHaveLength(1);

    const first = await launch('1');
    const copy = row(first.sessionId).worktree!;
    expect(copy.base).toBe(branch);
    expect(existsSync(path.join(copy.path, 'done.txt'))).toBe(true);

    await change((current) => { setResult(current, first.sessionId, 'failed'); });
    await launch('1');
    expect(row(first.sessionId).lifecycle).toBe('closed');
    expect(existsSync(copy.path)).toBe(true);
    await rm(path.join(project, '..', `${path.basename(project)}-copies`), { recursive: true, force: true });
  });

  it.each(['human', 'agent'])('a start that fails after the record leaves the step free to launch again (%s)', async (by) => {
    const attempt = (): Promise<unknown> => by === 'human' ? launch('1') : sessions.create({
      projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null,
      requestedBy: 's-01', planStep: { owner: 's-01', step: '1' },
    });
    vi.spyOn(pty, 'start').mockImplementationOnce(() => { throw new Error('spawn refused'); });
    await expect(attempt()).rejects.toThrow(/spawn refused/);
    expect(row('s-02')).toMatchObject({ lifecycle: 'closed', result: null, planStep: { step: '1' } });
    await attempt();
    expect(row('s-03')).toMatchObject({ lifecycle: 'active', createdBy: 's-01', planStep: { plan: STARTED, step: '1' } });
  });

  it('a failing close of the unstarted executor keeps the launch error', async () => {
    const get = pty.get.bind(pty);
    let broken = false;
    vi.spyOn(pty, 'start').mockImplementationOnce(() => { broken = true; throw new Error('spawn refused'); });
    vi.spyOn(pty, 'get').mockImplementation((ref) => {
      // Первым после отказа `get` зовёт остановка внутри `close`.
      if (broken) { broken = false; throw new Error('close broke'); }
      return get(ref);
    });
    await expect(launch('1')).rejects.toThrow('spawn refused');
    expect(row('s-02').lifecycle).toBe('pending');
  });
});

describe('create_session with planStep: the tool, the /agent/sessions route and the service', () => {
  let server: Server;
  let url = '';
  let service: SessionsService;

  beforeEach(async () => {
    service = sessions;
    const endpoint = createSessionEndpoint({
      authenticate: () => ({ projectPath: project, workId, sessionId: 's-01' }),
      create: (input) => service.create(input),
    });
    server = createServer((req, res) => endpoint.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent/browser`;
  });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function createByAgent(args: Record<string, unknown>): Promise<{ error: boolean; text: string }> {
    const parley = createParleyServer({
      projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId: 's-01', channel: false,
      agent: { url, token: 'ab'.repeat(32) },
    });
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), parley.connect(b)]);
    const tool = (await client.listTools()).tools.find((row) => row.name === 'create_session')!;
    expect(tool.inputSchema.properties).toHaveProperty('planStep');
    const result = await client.callTool({ name: 'create_session', arguments: args });
    await client.close();
    return { error: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
  }

  it('takes the name and the brief from the step; explicit ones win; agent limits are spent', async () => {
    expect((await createByAgent({ provider: 'claude', planStep: 1 })).error).toBe(false);
    expect(row('s-02')).toMatchObject({ label: 'Step 1', task: 'brief 1', createdBy: 's-01', origin: 'agent', planStep: { plan: STARTED, step: '1' } });
    await createByAgent({ provider: 'claude', planStep: 2, label: 'Mine', task: 'My brief' });
    expect(row('s-03')).toMatchObject({ label: 'Mine', task: 'My brief', planStep: { step: '2' } });
    expect(map().resources?.spawned).toBe(2);
  });

  it('refuses a taken step naming the session, and a launch over the agent limit', async () => {
    await saveConfig({ workNewSessions: 1 });
    await launch('1');
    expect(await createByAgent({ provider: 'claude', planStep: 1 })).toEqual({
      error: true, text: expect.stringMatching(/^conflict: .*Step 1 .*s-02/),
    });
    await createByAgent({ provider: 'claude', planStep: 2 });
    await change((current) => { setResult(current, 's-03', 'failed'); });
    expect((await createByAgent({ provider: 'claude', planStep: 2 })).text).toContain('limit');
    expect(map().sessions).toHaveLength(3);
  });

  it('passes the window refusals to the agent as text', async () => {
    for (const [planStep, message] of [
      [3, 'conflict: Step 3 waits for steps 1, 2.'], [4, 'Step 4 has no task'], [5, 'Step 5 is already done'], [9, 'has no step 9'],
    ] as const) {
      const refused = await createByAgent({ provider: 'claude', planStep });
      expect(refused).toMatchObject({ error: true, text: expect.stringContaining(message) });
    }
    expect(map().sessions).toHaveLength(1);
  });

  it('waits in the machine queue and holds the step meanwhile', async () => {
    service = createSessionsService(host(), works(), pty, activity(), {
      capacity: { admit: async () => ({ kind: 'queue', reason: 'machine-limit', live: 2, limit: 2 }), settle: () => {}, pump: () => {} },
    });
    const queued = await createByAgent({ provider: 'claude', planStep: 1 });
    expect(queued.text).toContain('"queued":"machine-limit"');
    expect(row('s-02')).toMatchObject({ lifecycle: 'pending', planStep: { step: '1' } });
    await expect(launch('1')).rejects.toMatchObject({ data: { session: 's-02' } });
  });

  it('the human and the agent launching one step at once create one session', async () => {
    const [human, agent] = await Promise.all([launch('1').then(() => true, () => false), createByAgent({ provider: 'claude', planStep: 1 })]);
    expect([human, !agent.error].filter(Boolean)).toHaveLength(1);
    expect(map().sessions).toHaveLength(2);
  });

  it('refuses without planStep as before', async () => {
    expect(await createByAgent({ provider: 'claude', task: 't' })).toEqual({ error: true, text: 'bad_request: label must be a nonempty string.' });
    expect(map().sessions).toHaveLength(1);
  });
});
