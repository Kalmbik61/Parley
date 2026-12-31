import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkRecipeCaller, recipeToolHidden } from '../recipes/start-rules.js';
import { deleteSession } from '../work/launch.js';
import { addSession, transitionSession } from '../work/map.js';
import { createWork, readStoredMap, updateMap, workPaths, workVersion } from '../work/store.js';
import { TASK_PLAN_TOOL } from './agent-plan-tool.js';
import { viewBytes } from '../work/context-pages.js';
import { createParleyServer } from './tools.js';

let root: string;
let project: string;
let workId: string;
let previous: string | undefined;
const clients: Client[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-personal-plan-'));
  project = path.join(root, 'project');
  await mkdir(project);
  previous = process.env.PARLEY_HOME;
  process.env.PARLEY_HOME = path.join(root, 'home');
  workId = (await createWork(project, { title: 'Personal plans' })).work.id;
  await updateMap(project, workId, map => {
    for (const provider of ['codex', 'claude']) {
      const session = addSession(map, { provider, label: provider, task: 'Implement and verify' });
      transitionSession(map, session.id, 'active');
    }
  });
});
afterEach(async () => {
  await Promise.all(clients.map(client => client.close()));
  clients.length = 0;
  if (previous === undefined) delete process.env.PARLEY_HOME;
  else process.env.PARLEY_HOME = previous;
  await rm(root, { recursive: true, force: true });
});
async function connect(sessionId: string | null = 's-01'): Promise<Client> {
  const server = createParleyServer({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId, channel: false });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  clients.push(client);
  return client;
}
const steps = [{ step: 'Implement', status: 'in_progress', description: 'Change the bounded flow' }, { step: 'Verify', status: 'pending' }];

it.each(['s-01', 's-02'])('publishes and replaces only the caller’s plan without messages (%s)', async sessionId => {
  const client = await connect(sessionId);
  expect((await client.listTools()).tools.some(tool => tool.name === 'publish_agent_plan')).toBe(true);
  const before = readStoredMap(project, workId);
  expect((await client.callTool({ name: 'publish_agent_plan', arguments: { steps } })).isError).not.toBe(true);
  let map = readStoredMap(project, workId);
  expect(map.sessions.find(s => s.id === sessionId)?.agentPlan?.items[0]).toMatchObject({ subject: 'Implement', status: 'in_progress', description: 'Change the bounded flow' });
  expect(map.sessions.find(s => s.id !== sessionId)?.agentPlan).toBeUndefined();
  expect(map.messages).toEqual(before.messages);
  expect(map.plans).toEqual(before.plans);
  const completed = steps.map(step => ({ ...step, status: 'completed' }));
  await client.callTool({ name: 'publish_agent_plan', arguments: { steps: completed, explanation: 'Checks passed' } });
  map = readStoredMap(project, workId);
  expect(map.sessions.find(s => s.id === sessionId)?.agentPlan?.items.every(item => item.status === 'completed')).toBe(true);
  await client.callTool({ name: 'publish_agent_plan', arguments: { steps: [] } });
  expect((readStoredMap(project, workId)).sessions.find(s => s.id === sessionId)?.agentPlan?.items).toEqual([]);
});
it.each([
  { steps, sessionId: 's-02' },
  { steps, projectPath: '/tmp/elsewhere' },
  { steps: [{ step: ' ', status: 'pending' }] },
  { steps: [{ step: 'Bad', status: 'done' }] },
  { steps: [{ step: 'A', status: 'in_progress' }, { step: 'B', status: 'in_progress' }] },
  { steps: Array.from({ length: 51 }, () => steps[0]) },
  { steps: [{ ...steps[0], description: 'x'.repeat(4097) }] },
])('rejects invalid or redirected input atomically', async args => {
  const client = await connect();
  // Версия строки работы растёт с каждой записью: не сдвинулась — карту не переписывали.
  const before = workVersion(project, workId);
  expect((await client.callTool({ name: 'publish_agent_plan', arguments: args })).isError).toBe(true);
  expect(workVersion(project, workId)).toBe(before);
});
it.each([null, 'missing', 'closed', 'archived'])('refuses a caller without an open work/session: %s', async condition => {
  await updateMap(project, workId, map => {
    if (condition === 'closed') transitionSession(map, 's-01', 'closed');
    if (condition === 'archived') map.work.status = 'archived';
  });
  const client = await connect(condition === null || condition === 'missing' ? condition : 's-01');
  expect((await client.callTool({ name: 'publish_agent_plan', arguments: { steps } })).isError).toBe(true);
});

const publish = async (client: Client, list: unknown[]) => {
  const result = await client.callTool({ name: 'publish_agent_plan', arguments: { steps: list } });
  return { error: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
};
const stored = (id = 's-01') => readStoredMap(project, workId).sessions.find(s => s.id === id)!.agentPlan!;
const planned = [
  { id: 3, step: 'Schema', status: 'pending', task: 'Write the schema', description: 'Tables', executor: { provider: 'codex', model: 'm1' } },
  { id: 7, step: 'Screen', status: 'pending', task: 'Build the screen', after: [3] },
];
const bare = (rows: typeof planned) => rows.map(({ id, step, status }) => ({ id, step, status }));

async function addExecutor(step: string): Promise<string> {
  let id = '';
  await updateMap(project, workId, map => {
    const session = addSession(map, { provider: 'codex', label: 'executor', task: 'brief', createdBy: 's-01' });
    session.planStep = { plan: map.sessions.find(s => s.id === 's-01')!.agentPlan!.startedAt!, step };
    id = session.id;
  });
  return id;
}

it('keeps omitted fields on a status update and removes them with empty values', async () => {
  const client = await connect();
  expect((await publish(client, planned)).error).toBe(false);
  const first = stored();
  expect(first.items[1]).toMatchObject({ id: '7', after: ['3'] });
  await publish(client, bare(planned).map(row => ({ ...row, status: row.id === 3 ? 'completed' : 'pending' })));
  expect(stored().startedAt).toBe(first.startedAt);
  expect(stored().items).toEqual([{ ...first.items[0], status: 'completed' }, first.items[1]]);
  await publish(client, [
    { id: 3, step: 'Schema', status: 'completed', description: '', executor: {} },
    { id: 7, step: 'Screen', status: 'pending', after: [] },
  ]);
  expect(stored().items[0]).toEqual({ id: '3', subject: 'Schema', status: 'completed', description: null, activeForm: null, task: 'Write the schema' });
  expect(stored().items[1]!.after).toBeUndefined();
});

it('stores a plain plan exactly as before', async () => {
  const client = await connect();
  await publish(client, steps);
  expect(Object.keys(stored()).sort()).toEqual(['explanation', 'items', 'partial', 'updatedAt']);
  expect(stored().items[1]).toEqual({ id: '2', subject: 'Verify', status: 'pending', description: null, activeForm: null });
});

it('inserting a step keeps the numbers and their executors', async () => {
  const client = await connect();
  await publish(client, planned);
  const executorId = await addExecutor('7');
  const answer = await publish(client, [planned[0], { id: 9, step: 'Migration', status: 'in_progress' }, ...bare([planned[1]!])]);
  expect(JSON.parse(answer.text).steps).toEqual([
    { id: 3, status: 'pending' }, { id: 9, status: 'in_progress' }, { id: 7, status: 'pending', session: executorId },
  ]);
  // Шаг с исполнителем в счёт «не больше одного in_progress» не идёт.
  expect((await publish(client, [
    { id: 3, step: 'Schema', status: 'pending' }, { id: 9, step: 'Migration', status: 'in_progress' }, { id: 7, step: 'Screen', status: 'in_progress' },
  ])).error).toBe(false);
});

it.each<[string, unknown[], RegExp]>([
  ['repeated number', [planned[0], { ...planned[1], id: 3, after: [] }], /repeated/],
  ['missing number', [planned[0], { step: 'Screen', status: 'pending' }], /needs its id/],
  ['update without numbers', [{ step: 'Schema', status: 'completed' }], /id of every step/],
  ['step below', [{ ...planned[0], after: [7] }, planned[1]], /listed above/],
  ['itself', [planned[0], { ...planned[1], after: [7] }], /listed above/],
  ['removing a busy step', [planned[0]], /Step 7 cannot be removed: session s-03/],
  ['clearing with a busy step', [], /cannot be removed/],
])('refuses: %s', async (_name, list, message) => {
  const client = await connect();
  await publish(client, planned);
  await addExecutor('7');
  const before = workVersion(project, workId);
  const answer = await publish(client, list);
  expect(answer).toMatchObject({ error: true, text: expect.stringMatching(message) });
  expect(workVersion(project, workId)).toBe(before);
});

it('a new plan after a finished one does not inherit executors or briefs', async () => {
  const client = await connect();
  await publish(client, planned);
  await addExecutor('3');
  const first = stored().startedAt;
  await publish(client, bare(planned).map(row => ({ ...row, status: 'completed' })));
  expect(stored().startedAt).toBe(first);
  await new Promise(resolve => setTimeout(resolve, 5));
  const answer = await publish(client, [{ id: 3, step: 'Next', status: 'pending', task: 'Other' }]);
  expect(JSON.parse(answer.text).steps).toEqual([{ id: 3, status: 'pending' }]);
  expect(stored().startedAt).not.toBe(first);
  expect(stored().items[0]!.executor).toBeUndefined();
});

const foreign: Record<string, (map: Parameters<Parameters<typeof updateMap>[2]>[0]) => void> = {
  origin: map => { map.sessions[0]!.origin = 'agent'; },
  createdBy: map => { map.sessions[0]!.createdBy = 's-02'; },
  recipeStart: map => { map.sessions[0]!.recipeStart = { key: 'k', row: 0, at: new Date().toISOString() }; },
  swarm: map => {
    map.swarms = [{
      id: 'sw-01', tag: 'Research', creator: { kind: 'human' }, objective: 'o', queen: 's-02', status: 'running',
      createdAt: new Date().toISOString(), endedAt: null,
      members: [{ sessionId: 's-02', role: 'queen' }, { sessionId: 's-01', role: 'drone' }],
    }] as unknown as typeof map.swarms;
  },
};

it.each(Object.keys(foreign))('a session with %s gets the old schema and a refusal', async kind => {
  await updateMap(project, workId, foreign[kind]!);
  const client = await connect();
  const tool = (await client.listTools()).tools.find(t => t.name === 'publish_agent_plan')!;
  expect(JSON.stringify(tool)).not.toContain('"task"');
  for (const list of [planned, [{ id: 1, step: 'A', status: 'pending' }]])
    expect(await publish(client, list)).toMatchObject({ error: true, text: expect.stringMatching(/only for a session the human started/) });
  expect((await publish(client, steps)).error).toBe(false);
});

it('a human session gets the wider schema and reads its own plan back', async () => {
  const client = await connect();
  const tool = (await client.listTools()).tools.find(t => t.name === 'publish_agent_plan')!;
  expect(JSON.stringify(tool)).toContain('"task"');
  await publish(client, planned);
  const executorId = await addExecutor('7');
  const read = async (from: Client, args: Record<string, unknown>) =>
    ((await from.callTool({ name: 'get_map', arguments: args })).content as { text: string }[])[0]!.text;
  const own = JSON.parse(await read(client, { session: 's-01' })).session;
  expect(own.agentPlan.items[1]).toMatchObject({ id: '7', task: 'Build the screen', session: executorId });
  const other = await connect('s-02');
  expect(JSON.parse(await read(other, { session: 's-01' })).session.agentPlan).toBeUndefined();
  expect(await read(other, { session: 's-01', field: 'agentPlan' })).toContain('only for your own session');

  await publish(client, Array.from({ length: 50 }, (_, i) => ({ id: i + 1, step: 'S', status: 'pending', task: 'x'.repeat(4096) })));
  await updateMap(project, workId, map => { map.sessions.find(s => s.id === executorId)!.lifecycle = 'closed'; });
  const cut = await read(client, { session: 's-01' });
  expect(cut.length).toBeLessThan(48 * 1024);
  expect(JSON.parse(cut).session.agentPlanFull).toContain('agentPlan');
  expect(JSON.parse(await read(client, { session: 's-01', field: 'agentPlan', maxBytes: 262144 })).text).toContain('x'.repeat(4096));
});

// Claude Code обрезает описание инструмента на 2 КБ: всё дальше агент не увидит.
it('the wider description says when to give a task, how to brief, start and close, and is not cut off', () => {
  const text = TASK_PLAN_TOOL.description!;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
  for (const phrase of [
    'at least two parts can go to other sessions', 'does not see this conversation', 'only real dependencies',
    'No step starts by itself', 'show the plan and let them choose', 'only then mark the step completed', 'without tasks',
    'a local commit for each accepted step, never a push', 'Before the first launch tell the human', 'If they asked you to run it all, say this too, but do not wait for a reply; otherwise wait for their choice', 'mark the steps it waits for completed', 'also when it worked in the project folder', 'Do not tell executors to leave work uncommitted', 'If the human asked for no commits or the project has no git, run the steps one at a time in the project folder, without worktree',
  ]) expect(text).toContain(phrase);
});

it('an executor of a human-launched step gets no plan with tasks and no recipes after its owner is deleted', async () => {
  const owner = await connect();
  await publish(owner, planned);
  const executorId = await addExecutor('3');
  await deleteSession(project, workId, 's-01');
  const map = readStoredMap(project, workId);
  const executor = map.sessions.find(s => s.id === executorId)!;
  expect(executor).toMatchObject({ createdBy: null, planStep: { step: '3' } });

  const client = await connect(executorId);
  const tool = (await client.listTools()).tools.find(t => t.name === 'publish_agent_plan')!;
  expect(JSON.stringify(tool)).not.toContain('"task"');
  expect(await publish(client, planned)).toMatchObject({ error: true, text: expect.stringMatching(/only for a session the human started/) });
  expect(recipeToolHidden(executor)).toBe(true);
  expect(checkRecipeCaller(map, executorId)).toEqual({
    code: 'origin',
    message: `origin: ${executorId} was created for a step of another session's plan; only a session the human started may start a recipe. Ask the human.`,
  });
});

it('refuses the number of a removed step that had an executor and names a free one', async () => {
  const client = await connect();
  await publish(client, planned);
  const executorId = await addExecutor('7');
  await updateMap(project, workId, map => { map.sessions.find(s => s.id === executorId)!.result = 'failed'; });
  await publish(client, [planned[0]]);
  const before = workVersion(project, workId);
  expect(await publish(client, [planned[0], { id: 7, step: 'Other', status: 'pending', task: 'Other' }])).toEqual({
    error: true,
    text: `Step id 7 belonged to a removed step that session ${executorId} worked on: give the new step an unused id, for example 1`,
  });
  expect(workVersion(project, workId)).toBe(before);
  expect((await publish(client, [planned[0], { id: 1, step: 'Other', status: 'pending', task: 'Other' }])).error).toBe(false);
  // Новый план — новые номера: прежние исполнители к нему не относятся.
  await publish(client, []);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await publish(client, planned)).error).toBe(false);
});

it('the detail of the largest own plan fits its budget and points at the full text', async () => {
  const client = await connect();
  const long = (length: number) => 'ш'.repeat(length);
  const largest = Array.from({ length: 50 }, (_, i) => ({
    id: 900 + i, step: long(512), status: 'pending', task: long(4096), description: long(4096),
    after: Array.from({ length: i }, (_, j) => 900 + j),
    executor: { provider: long(200), model: long(200), effort: long(200) },
  }));
  const published = await client.callTool({ name: 'publish_agent_plan', arguments: { steps: largest, explanation: long(4096) } });
  expect(published.isError).not.toBe(true);
  const executorId = await addExecutor('900');
  const result = await client.callTool({ name: 'get_map', arguments: { session: 's-01' } });
  const { session } = JSON.parse((result.content as { text: string }[])[0]!.text);
  expect(viewBytes(session.agentPlan)).toBeLessThanOrEqual(32 * 1024);
  expect(session.agentPlan.items).toHaveLength(50);
  expect(session.agentPlan.items[0]).toMatchObject({ id: '900', status: 'pending', session: executorId });
  expect(session.agentPlan.items[2]).toMatchObject({ after: '900,901' });
  expect(session.agentPlan.items[0].subject).toMatch(/^ш+/);
  expect(session.agentPlanFull).toContain('field: "agentPlan"');
});
