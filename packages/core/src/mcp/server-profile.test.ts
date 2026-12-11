import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addSession, transitionSession } from '../work/map.js';
import { createWork, updateMap, workPaths } from '../work/store.js';
import { createParleyServer } from './tools.js';
import { contextFromEnv, type McpContext } from './context.js';

let root: string;
let project: string;
let workId: string;
let previous: string | undefined;
const clients: Client[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-tool-profile-'));
  project = path.join(root, 'project');
  await mkdir(project);
  previous = process.env.PARLEY_HOME;
  process.env.PARLEY_HOME = path.join(root, 'home');
  workId = (await createWork(project, { title: 'Tool profile' })).work.id;
  await updateMap(project, workId, (map) => {
    transitionSession(map, addSession(map, { provider: 'codex', label: 'codex', task: 'Check the profile' }).id, 'active');
  });
});
afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients.length = 0;
  if (previous === undefined) delete process.env.PARLEY_HOME;
  else process.env.PARLEY_HOME = previous;
  await rm(root, { recursive: true, force: true });
});

async function connect(extra: Partial<McpContext> = {}): Promise<Client> {
  const server = createParleyServer({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId: 's-01', channel: false, ...extra });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  clients.push(client);
  return client;
}

const MEMORY_TOOLS = ['remember', 'memory_read', 'search_history'];

describe('переменная снятого профиля short в окружении сервера', () => {
  it('сервер с оставшейся PARLEY_TOOL_PROFILE=short объявляет remember, memory_read и search_history и отдаёт гид с памятью', async () => {
    const context = contextFromEnv({ PARLEY_WORK_DIR: workPaths(project, workId).dir, PARLEY_SESSION_ID: 's-01', PARLEY_TOOL_PROFILE: 'short', HARNAS_TOOL_PROFILE: 'short' });
    const client = await connect(context);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of MEMORY_TOOLS) expect(names, name).toContain(name);
    const result = await client.callTool({ name: 'read_guide', arguments: { topic: 'tools' } });
    const guide = (result.content as { text: string }[]).map((part) => part.text).join('');
    for (const name of MEMORY_TOOLS) expect(guide, name).toContain(name);
  });
});
