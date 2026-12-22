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
import { createWork, readStoredMap, replaceStoredMap, updateMap, workPaths } from '../work/store.js';
import { createParleyServer, createToolRunner, sessionRoomPacket, STALE_AGENT, takeInlineMail, type ToolRunner } from './tools.js';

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
    transitionSession(map, addSession(map, { provider: 'claude', label: 'manual Board session', task: 'Work as usual', origin: 'board' }).id, 'active');
    transitionSession(map, addSession(map, {
      provider: 'codex', label: 'scheduled', task: 'Report the result', origin: 'board', scheduledAgent: true,
      role: { source: 'builtin', name: 'executor' },
    }).id, 'active');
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

describe('права инструментов сессии по расписанию', () => {
  it('предлагает тот же полный каталог и брокер MCP, что у ручной сессии доски', async () => {
    let brokerCalls = 0;
    const mcpBroker: McpContext['mcpBroker'] = async () => { brokerCalls += 1; return { content: [] }; };
    const options = { skillNavigator: true, mcpBroker };
    const manual = createToolRunner(contextOf('s-02', options));
    const scheduled = createToolRunner(contextOf('s-03', options));
    expect((await scheduled.list()).map((tool) => tool.name)).toEqual((await manual.list()).map((tool) => tool.name));
    expect((await scheduled.call('get_map', {}, undefined)).isError).toBeFalsy();
    expect((await scheduled.call('mcp_call', { server: 'github', tool: 'x', arguments: {} }, undefined)).isError).toBeFalsy();
    expect(brokerCalls).toBe(1);
  });

  it('отказывает прежнему агенту таймера до вызова брокера MCP', async () => {
    await updateMap(project, workId, (map) => {
      map.sessions.find((session) => session.id === 's-03')!.agentRevision = 'new';
    });
    let brokerCalls = 0;
    const mcpBroker: McpContext['mcpBroker'] = async () => { brokerCalls += 1; return { content: [] }; };
    const runner = createToolRunner(contextOf('s-03', { agentRevision: 'old', mcpBroker }));
    const result = await runner.call('mcp_call', { server: 'github', tool: 'x', arguments: {} }, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(STALE_AGENT);
    expect(brokerCalls).toBe(0);
  });

  it('сохраняет почту, ожидание и сдачу карточки обычной сессии доски по расписанию', async () => {
    await addBacklogItem(project, { title: 'Scheduled card' });
    await boardTake(project, 'b-001', `${workId}/s-03`);
    const runner = createToolRunner(contextOf('s-03'));
    expect((await runner.call('check_inbox', {}, undefined)).isError).toBeFalsy();
    expect((await runner.call('wait_for', { target: 's-02', timeoutSec: 0.05 }, undefined)).isError).toBeFalsy();
    const done = await runner.call('report', { status: 'done', summary: 'fixed', backlog: ['b-001'] }, undefined);
    expect(done.isError).toBeFalsy();
    expect(JSON.parse(textOf(done)).backlog).toEqual({ review: ['b-001'], skipped: [] });
    const session = readStoredMap(project, workId).sessions.find((row) => row.id === 's-03');
    expect(session?.workspace).toBeUndefined();
    expect(session?.boardReports).toEqual([
      { cardIds: ['b-001'], reviewAt: expect.any(String), summary: 'fixed', artifacts: [] },
    ]);
  });

  it.each([
    ['нет записи сессии', () => contextOf('s-99'), 'session s-99 is not in the map'],
    ['нет карты', () => contextOf('s-03', { workId: 'w-9999' }), 'workspace w-9999 does not exist'],
    ['нет id сессии с узким профилем', () => contextOf('s-03', { sessionId: null, toolProfile: 'own' }), 'session record'],
  ] as const)('не даёт прав, если %s', async (_case, context, error) => {
    const runner = createToolRunner(context());
    await expect(runner.list()).rejects.toThrow(error);
    const result = await runner.call('get_map', {}, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(error);
  });

  it('выдаёт пакет комнаты для её участника по расписанию, сохраняя запрет для Own', async () => {
    const manual = createToolRunner(contextOf('s-02'));
    const room = await manual.call('create_room', { title: 'Room', members: ['s-01', 's-02', 's-03'], lead: 's-02' }, undefined);
    expect(room.isError).toBeFalsy();
    expect(await sessionRoomPacket(contextOf('s-02'))).toMatchObject({ ok: true });
    expect(await sessionRoomPacket(contextOf('s-03'))).toMatchObject({ ok: true });
    expect(await sessionRoomPacket(contextOf('s-01'))).toBeNull();
  });

  it('доставляет письмо таймеру прямо в ходе с указателем', async () => {
    const manual = createToolRunner(contextOf('s-02'));
    const sent = await manual.call('send_message', { to: 's-03', text: 'Scheduled mail' }, undefined);
    expect(sent.isError).toBeFalsy();
    const context = contextOf('s-03');
    expect(takeInlineMail(context, 's-03')?.text).toContain('Scheduled mail');
    expect(takeInlineMail(context, 's-03')).toBeNull();
  });

  it('не меняет системные чтения MCP без привязки к сессии', async () => {
    const runner = createToolRunner(contextOf('s-02', { sessionId: null }));
    expect((await runner.list()).map((tool) => tool.name)).toContain('get_map');
    expect((await runner.call('get_map', {}, undefined)).isError).toBeFalsy();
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

describe('гостевая сессия: инструменты недоступны по записи', () => {
  it.each([
    { guestLaunch: { version: 1, copyId: 'copy-test', base: 'a'.repeat(40) } },
    { guest: { state: 'prepared' } },
    { guestLaunch: null },
    { guest: { state: 'invalid' } },
    { guest: false },
    { guestLaunch: { version: 1, copyId: 'copy-test', base: 'a'.repeat(40), trusted: false } },
    { guestLaunch: { version: 1, copyId: 'copy-test', mode: 'here', trusted: 'yes' } },
  ])('скрывает список и запрещает прямые методы при метке %j и подмене профиля', async (marker) => {
    const map = readStoredMap(project, workId);
    Object.assign(map.sessions.find((session) => session.id === 's-02')!, marker);
    replaceStoredMap(project, workId, map);
    let brokerCalls = 0;
    for (const toolProfile of [undefined, 'short', 'own'] as const) {
      const runner = createToolRunner(contextOf('s-02', {
        skillNavigator: true, toolProfile,
        mcpBroker: async () => { brokerCalls += 1; return { content: [] }; },
      }));
      expect(await runner.list()).toEqual([]);
      for (const [name, args] of [...REFUSED_CALLS, ['search_history', {}], ['check_inbox', {}], ['wait_for', { target: 's-01', timeoutSec: 0.01 }], ['report', { status: 'done', summary: 'forbidden' }]] as Array<[string, Record<string, unknown>]>) {
        const result = await runner.call(name, args, undefined);
        expect(result.isError, name).toBe(true);
        expect(textOf(result), name).toContain('guest');
      }
    }
    expect(brokerCalls).toBe(0);
    expect(readStoredMap(project, workId).sessions.find((session) => session.id === 's-02')!.result).toBeNull();
  });

  it.each([
    { guestLaunch: { version: 1, copyId: 'copy-test', base: 'a'.repeat(40), trusted: true }, guest: { state: 'shared' }, origin: 'human', workspace: { kind: 'clone', path: '/synthetic/copy', sha: 'a'.repeat(40), branch: 'parley/guest/copy-test' } },
    { guestLaunch: { version: 1, copyId: 'copy-test', mode: 'here', trusted: true }, guest: { state: 'shared' } },
  ])('доверенный гость получает инструменты как обычная сессия: %j', async (marker) => {
    const map = readStoredMap(project, workId);
    Object.assign(map.sessions.find((session) => session.id === 's-02')!, marker);
    replaceStoredMap(project, workId, map);
    const runner = createToolRunner(contextOf('s-02'));
    expect((await runner.list()).map((tool) => tool.name)).toEqual(expect.arrayContaining(['get_map', 'report', 'send_message']));
    const result = await runner.call('get_map', {}, undefined);
    expect(result.isError, textOf(result)).toBeFalsy();
  });

  it('прямой вызов инструментов канала в MCP запрещён без списка и без профиля', async () => {
    await updateMap(project, workId, (map) => {
      map.sessions.find((session) => session.id === 's-02')!.guest = { state: 'shared' };
    });
    const client = await connect(contextOf('s-02', { agent: AGENT }));
    for (const name of ['browser_open', 'browser_snapshot', 'create_session', 'create_swarm', 'start_recipe', 'request_agent_switch']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError, name).toBe(true);
      expect((result.content as { text: string }[])[0]!.text, name).toContain('guest');
    }
    expect((await client.listTools()).tools).toEqual([]);
  });

  it('не отдаёт пакет комнаты гостю, даже если тот указан участником', async () => {
    const manual = createToolRunner(contextOf('s-02'));
    expect((await manual.call('create_room', { title: 'Room', members: ['s-02', 's-03'], lead: 's-02' }, undefined)).isError).toBeFalsy();
    await updateMap(project, workId, (map) => {
      map.sessions.find((session) => session.id === 's-02')!.guest = { state: 'shared' };
    });
    expect(await sessionRoomPacket(contextOf('s-02'))).toBeNull();
  });
});

describe('сессия own: сервер MCP', () => {
  it('сессия по расписанию объявляет те же инструменты канала, что у ручной сессии', async () => {
    const manual = await connect(contextOf('s-02', { agent: AGENT }));
    const scheduled = await connect(contextOf('s-03', { agent: AGENT }));
    const names = (await scheduled.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual((await manual.listTools()).tools.map((tool) => tool.name));
    expect(names).toEqual(expect.arrayContaining(['browser_open', 'create_session', 'start_recipe']));
  });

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
