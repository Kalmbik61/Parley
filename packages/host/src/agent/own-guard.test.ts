/**
 * Сессия `own` на маршрутах канала агента (задача 11.3 плана agents v2): отказ по записи сессии, а не по профилю из
 * окружения. Настоящие `node:http`, реестр токенов `createBrowserEndpoint`, маршруты `/agent/sessions`, `/agent/browser`
 * и `/agent/tools` с настоящим `createToolRunner` на временной работе: `s-01` — сессия доски с копией, `s-02` — обычная.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AGENT_TOOLS_PATH,
  OWN_TOOL_REFUSED,
  addBacklogItem,
  addSession,
  boardTake,
  createWork,
  readBoardItems,
  readStoredMap,
  transitionSession,
  updateMap,
  type ToolLaunch,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostText } from '../host-text.js';
import { createBrowserEndpoint } from './browser-endpoint.js';
import { hasRestrictedSessionToolsRef, refuseRestrictedSessions } from './own-guard.js';
import { AGENT_SESSIONS_PATH, createSessionEndpoint } from './session-endpoint.js';
import { AGENT_BROWSER_PATH } from './browser-endpoint.js';
import { hostToolContext } from './tool-context.js';
import { createToolsEndpoint } from './tools-endpoint.js';

let servers: Server[] = [];
let home = '';
let project = '';
let workId = '';

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-own-guard-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-own-guard-project-'));
  process.env['PARLEY_HOME'] = home;
  workId = (await createWork(project, { title: 'Own guard' })).work.id;
  await updateMap(project, workId, (map) => {
    const own = addSession(map, { provider: 'claude', label: 'own', task: 'Fix the bug in the copy' });
    own.origin = 'board';
    own.workspace = { kind: 'clone', path: path.join(project, '.parley', 'copy'), branch: 'agent/b-001-1', sha: 'a'.repeat(40) };
    transitionSession(map, own.id, 'active');
    transitionSession(map, addSession(map, { provider: 'claude', label: 'plain', task: 'Work as usual' }).id, 'active');
  });
});

afterEach(async () => {
  await Promise.all(servers.map((server) => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  servers = [];
  delete process.env['PARLEY_HOME'];
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Маршруты собраны, как в `host.ts`: прямые маршруты проверяют запись, `/agent/tools` вызывает исполнитель. */
async function boot() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const registry = createBrowserEndpoint({ log, clients: () => [], roomsOf: () => [] });
  const create = vi.fn(async (input: { projectPath: string; workId: string }) => ({ projectPath: input.projectPath, workId: input.workId, sessionId: 's-09' }));
  const sessions = createSessionEndpoint({ authenticate: (req) => registry.authenticate(req), create });
  const tools = createToolsEndpoint({
    authenticate: (req) => registry.authenticate(req),
    contextFor: (ref: SessionRef, launch: ToolLaunch) =>
      hostToolContext(ref, launch, { providerRows: async () => [], onWorksChange: () => () => {} }),
    log,
  });
  const guard = { authenticate: (req: Parameters<typeof registry.authenticate>[0]) => registry.authenticate(req), hasRestrictedTools: hasRestrictedSessionToolsRef };
  const routes: Record<string, (req: Parameters<typeof registry.handle>[0], res: Parameters<typeof registry.handle>[1]) => void> = {
    [AGENT_SESSIONS_PATH]: refuseRestrictedSessions((req, res) => sessions.handle(req, res), guard),
    [AGENT_BROWSER_PATH]: refuseRestrictedSessions((req, res) => registry.handle(req, res), guard),
    [AGENT_TOOLS_PATH]: (req, res) => tools.handle(req, res),
  };
  const server = createServer((req, res) => routes[req.url ?? '']!(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const tokens = {
    own: registry.register({ projectPath: project, workId, sessionId: 's-01' }),
    plain: registry.register({ projectPath: project, workId, sessionId: 's-02' }),
    missingSession: registry.register({ projectPath: project, workId, sessionId: 's-99' }),
    missingMap: registry.register({ projectPath: project, workId: 'w-9999', sessionId: 's-01' }),
  };
  const post = (route: string, token: string, body: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ hostname: '127.0.0.1', port, path: route, method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
  let callN = 0;
  const callTool = async (token: string, name: string, args: Record<string, unknown>, launch: ToolLaunch = {}) => {
    const reply = await post(AGENT_TOOLS_PATH, token, { op: 'call', launch, name, args, callId: `c-${callN += 1}` });
    expect(reply.status).toBe(200);
    const envelope = JSON.parse(reply.body) as { ok: boolean; result: { isError?: boolean; content: { text: string }[] } };
    expect(envelope.ok).toBe(true);
    return { isError: envelope.result.isError === true, text: envelope.result.content[0]!.text };
  };
  return { post, callTool, tokens, create };
}

const CREATE = { provider: 'claude', label: 'Peer', task: 'Implement' };

describe('сессия own на маршрутах канала агента', () => {
  it('create_session и браузер: 403 по записи сессии, до исполнения; обычная сессия создаёт как прежде', async () => {
    const { post, tokens, create } = await boot();
    const refused = { ok: false, error: { code: 'forbidden', message: hostText('ownSessionToolRefused').english } };
    const created = await post(AGENT_SESSIONS_PATH, tokens.own, CREATE);
    expect(created.status).toBe(403);
    expect(JSON.parse(created.body)).toEqual(refused);
    const browser = await post(AGENT_BROWSER_PATH, tokens.own, { op: 'open', args: { url: 'https://example.com' } });
    expect(browser.status).toBe(403);
    expect(JSON.parse(browser.body)).toEqual(refused);
    expect(create).not.toHaveBeenCalled();

    const plain = await post(AGENT_SESSIONS_PATH, tokens.plain, CREATE);
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.body)).toMatchObject({ ok: true, result: { sessionId: 's-09' } });
    expect(create).toHaveBeenCalledTimes(1);
    // Чужой токен — маршрут отвечает сам, как прежде.
    expect((await post(AGENT_SESSIONS_PATH, '0'.repeat(64), CREATE)).status).toBe(401);
  });

  it('/agent/tools: send_message, mcp_call и доска — отказ, даже с профилем short или без профиля в снимке запуска', async () => {
    const { callTool, tokens } = await boot();
    await addBacklogItem(project, { title: 'Other card' });
    const before = readStoredMap(project, workId).messages.length;
    for (const launch of [{}, { toolProfile: 'short' as const }]) {
      for (const [name, args] of [
        ['send_message', { to: 's-02', text: 'hello' }],
        ['mcp_call', { server: 'github', tool: 'create_issue', arguments: {} }],
        ['backlog_take', { id: 'b-001' }],
        ['backlog_list', {}],
        ['get_map', {}],
      ] as const) {
        const result = await callTool(tokens.own, name, { ...args }, launch);
        expect(result, `${JSON.stringify(launch)} ${name}`).toEqual({ isError: true, text: OWN_TOOL_REFUSED });
      }
    }
    expect(readStoredMap(project, workId).messages).toHaveLength(before);
    expect((await readBoardItems(project)).items.find((row) => row.id === 'b-001')?.taken).toBeUndefined();
  });

  it('токен без записи сессии или работы не даёт прав ни на прямой маршрут, ни на инструменты MCP', async () => {
    const { post, callTool, tokens, create } = await boot();
    for (const token of [tokens.missingSession, tokens.missingMap]) {
      expect((await post(AGENT_SESSIONS_PATH, token, CREATE)).status).toBe(503);
      expect(JSON.parse((await post(AGENT_TOOLS_PATH, token, { op: 'list', launch: {} })).body)).toMatchObject({ ok: false });
      expect((await callTool(token, 'get_map', {})).isError).toBe(true);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('/agent/tools: список сессии own — по записи, а не по снимку; report(done) двигает её карточку в Review', async () => {
    const { post, callTool, tokens } = await boot();
    const listed = JSON.parse((await post(AGENT_TOOLS_PATH, tokens.own, { op: 'list', launch: {} })).body) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name).sort()).toEqual(['check_inbox', 'report', 'wait_for']);

    await addBacklogItem(project, { title: 'Bug' });
    await boardTake(project, 'b-001', `${workId}/s-01`);
    const done = await callTool(tokens.own, 'report', { status: 'done', summary: 'fixed', backlog: ['b-001'] });
    expect(done.isError).toBe(false);
    expect(JSON.parse(done.text).backlog).toEqual({ review: ['b-001'], skipped: [] });
    expect((await readBoardItems(project)).items.find((row) => row.id === 'b-001')?.state).toBe('review');
    expect((await callTool(tokens.own, 'check_inbox', {})).isError).toBe(false);
  });

  it('обычная сессия не затронута: полный список и send_message', async () => {
    const { post, callTool, tokens } = await boot();
    const listed = JSON.parse((await post(AGENT_TOOLS_PATH, tokens.plain, { op: 'list', launch: {} })).body) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['get_map', 'send_message', 'mcp_call', 'backlog_take', 'report']));
    expect((await callTool(tokens.plain, 'send_message', { to: 's-01', text: 'hi' })).isError).toBe(false);
  });
});
