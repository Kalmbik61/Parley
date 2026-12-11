import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addBacklogItem } from '../work/backlog.js';
import { boardTake, readBoardItems } from '../work/board.js';
import { contextFromEnv, type McpContext } from './context.js';
import { addSession, transitionSession } from '../work/map.js';
import { OWN_SESSION_TOOLS, OWN_TOOL_REFUSED } from '../work/own-session.js';
import { createWork, readStoredMap, updateMap, workPaths } from '../work/store.js';
import { createParleyServer, createToolRunner, type ToolRunner } from './tools.js';

/**
 * Инструменты Parley для сессии `own` (задача 11.3 плана agents v2): граница — запись сессии (доска и копия), а не профиль
 * в окружении. Исполнитель инструментов — один и тот же в хосте (`/agent/tools`) и в процессе MCP без канала.
 */

let root = '';
let project = '';
let workId = '';
let previous: string | undefined;
const clients: Client[] = [];

const textOf = (result: Awaited<ReturnType<ToolRunner['call']>>): string => (result.content[0] as { text: string }).text;

const contextOf = (sessionId: string, extra: Partial<McpContext> = {}): McpContext => ({
  projectPath: project,
  workId,
  workDir: workPaths(project, workId).dir,
  sessionId,
  channel: false,
  pollMs: 40,
  ...extra,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-own-tools-'));
  project = path.join(root, 'project');
  await mkdir(project);
  previous = process.env.PARLEY_HOME;
  process.env.PARLEY_HOME = path.join(root, 'home');
  workId = (await createWork(project, { title: 'Own tools' })).work.id;
  await updateMap(project, workId, (map) => {
    const own = addSession(map, { provider: 'claude', label: 'own', task: 'Fix the bug in the copy' });
    own.origin = 'board';
    own.workspace = { kind: 'clone', path: path.join(project, '.parley', 'copy'), branch: 'agent/b-001-1', sha: 'a'.repeat(40) };
    transitionSession(map, own.id, 'active');
    transitionSession(map, addSession(map, { provider: 'claude', label: 'plain', task: 'Work as usual' }).id, 'active');
  });
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients.length = 0;
  if (previous === undefined) delete process.env.PARLEY_HOME;
  else process.env.PARLEY_HOME = previous;
  await rm(root, { recursive: true, force: true });
});

const REFUSED_CALLS: Array<[string, Record<string, unknown>]> = [
  ['send_message', { to: 's-02', text: 'hello' }],
  ['mcp_call', { server: 'github', tool: 'create_issue', arguments: {} }],
  ['mcp_find', {}],
  ['backlog_list', {}],
  ['backlog_take', { id: 'b-001' }],
  ['backlog_suggest', { kind: 'bug', title: 'Seen', why: 'Because' }],
  ['get_map', {}],
  ['read_guide', {}],
  ['create_room', { title: 'room', members: ['s-01'], lead: 's-01' }],
  ['close_session', { target: 's-02' }],
  ['publish_agent_plan', { steps: [] }],
  ['remember', { kind: 'lesson', fact: 'x', why: 'y' }],
];

describe('сессия own: исполнитель инструментов', () => {
  it('отказывает во всём вне report, check_inbox и wait_for — при любом профиле в окружении; брокер не зовётся, карта не меняется', async () => {
    expect([...OWN_SESSION_TOOLS]).toEqual(['report', 'check_inbox', 'wait_for']);
    let brokerCalls = 0;
    const mcpBroker: McpContext['mcpBroker'] = async () => { brokerCalls += 1; return { content: [{ type: 'text', text: 'ran' }] }; };
    const before = readStoredMap(project, workId).messages.length;
    // Профиль подменён: нет профиля, `short` и `own` — отказ один и тот же.
    for (const toolProfile of [undefined, 'short', 'own'] as const) {
      const runner = createToolRunner(contextOf('s-01', { mcpBroker, ...(toolProfile === undefined ? {} : { toolProfile }) }));
      for (const [name, args] of REFUSED_CALLS) {
        const result = await runner.call(name, args, undefined);
        expect(result.isError, `${toolProfile} ${name}`).toBe(true);
        expect(textOf(result), `${toolProfile} ${name}`).toBe(OWN_TOOL_REFUSED);
      }
    }
    expect(brokerCalls).toBe(0);
    const map = readStoredMap(project, workId);
    expect(map.messages).toHaveLength(before);
    expect(map.rooms).toEqual([]);
    expect(map.sessions.find((session) => session.id === 's-02')!.lifecycle).not.toBe('closed');
  });

  it('report(done) проходит и переводит в Review карточку, взятую сессией; check_inbox и wait_for работают', async () => {
    await addBacklogItem(project, { title: 'Bug' });
    await boardTake(project, 'b-001', `${workId}/s-01`);
    const runner = createToolRunner(contextOf('s-01'));
    const inbox = await runner.call('check_inbox', {}, undefined);
    expect(inbox.isError).toBeFalsy();
    const waited = await runner.call('wait_for', { target: 's-02', timeoutSec: 0.05 }, undefined);
    expect(waited.isError).toBeFalsy();
    const progress = await runner.call('report', { status: 'progress', summary: 'half way' }, undefined);
    expect(progress.isError).toBeFalsy();
    const done = await runner.call('report', { status: 'done', summary: 'fixed', backlog: ['b-001'] }, undefined);
    expect(done.isError).toBeFalsy();
    expect(JSON.parse(textOf(done)).backlog).toEqual({ review: ['b-001'], skipped: [] });
    expect((await readBoardItems(project)).items.find((row) => row.id === 'b-001')?.state).toBe('review');
    const own = readStoredMap(project, workId).sessions.find((session) => session.id === 's-01')!;
    expect(own.result).toBe('done');
    expect(own.summary).toBe('fixed');
  });

  it('обычная сессия не затронута: send_message, get_map и backlog_list идут, mcp_call доходит до брокера', async () => {
    let brokerCalls = 0;
    const runner = createToolRunner(contextOf('s-02', { mcpBroker: async () => { brokerCalls += 1; return { content: [{ type: 'text', text: 'ran' }] }; } }));
    for (const [name, args] of [['send_message', { to: 's-01', text: 'hi' }], ['get_map', {}], ['backlog_list', {}], ['mcp_call', { server: 'github', tool: 'x', arguments: {} }]] as const) {
      const result = await runner.call(name, { ...args }, undefined);
      expect(result.isError, name).toBeFalsy();
    }
    expect(brokerCalls).toBe(1);
  });
});

async function connect(context: McpContext): Promise<Client> {
  const server = createParleyServer(context);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  clients.push(client);
  return client;
}

const AGENT = { url: 'http://127.0.0.1:9/agent/browser', token: 'f'.repeat(64) };

describe('сессия own: сервер MCP', () => {
  it('профиль own из окружения разбирается и объявляет только report, check_inbox и wait_for — без браузера, канала и find_skill', async () => {
    const env = { PARLEY_WORK_DIR: workPaths(project, workId).dir, PARLEY_SESSION_ID: 's-01', PARLEY_TOOL_PROFILE: 'own', PARLEY_SKILL_NAVIGATOR: '1', PARLEY_AGENT_URL: AGENT.url, PARLEY_AGENT_TOKEN: AGENT.token };
    const context = contextFromEnv(env);
    expect(context.toolProfile).toBe('own');
    const names = (await (await connect(context)).listTools()).tools.map((tool) => tool.name);
    expect(names.sort()).toEqual([...OWN_SESSION_TOOLS].sort());
  });

  it('при профиле own вызов браузера и create_session отвечает отказом сразу, без обращения к хосту', async () => {
    const client = await connect(contextOf('s-01', { toolProfile: 'own', agent: AGENT }));
    for (const name of ['browser_open', 'browser_snapshot', 'create_session', 'create_swarm', 'start_recipe', 'request_agent_switch']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, name).toBe(true);
      expect((result.content as { text: string }[])[0]!.text, name).toBe(OWN_TOOL_REFUSED);
    }
  });

  it('сессия own без профиля (окружение подменено) получает отказ по записи: send_message и backlog_take', async () => {
    const client = await connect(contextOf('s-01'));
    for (const [name, args] of [['send_message', { to: 's-02', text: 'hi' }], ['backlog_take', { id: 'b-001' }]] as const) {
      const result = await client.callTool({ name, arguments: { ...args } });
      expect(result.isError, name).toBe(true);
      expect((result.content as { text: string }[])[0]!.text, name).toBe(OWN_TOOL_REFUSED);
    }
  });
});
