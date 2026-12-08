import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createParleyServer, sessionMcpExtraToolNames } from './tools.js';
import { START_RECIPE_TOOL } from './recipe-tools.js';

const TOKEN = 'ab'.repeat(32);
const opened: Array<{ client: Client; server: ReturnType<typeof createParleyServer> }> = [];
let endpoint: Server | undefined;
let answer: { status: number; body: unknown };
const requests: Array<{ url: string | undefined; authorization: string | undefined; body: unknown }> = [];
const RESULT = { workId: 'w-1', roomId: 'r-43', leadSessionId: 's-901', sessionIds: ['s-901', 's-902'], recipeId: 'builtin:plan-build', mode: 'verified', existing: false };
const ARGS = { recipe: 'builtin:plan-build', goal: 'Ship it' };

async function startEndpoint(): Promise<string> {
  answer = { status: 200, body: { ok: true, result: RESULT } };
  endpoint = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => endpoint!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/agent/browser`;
}

async function connect(url?: string, sessionId: string | null = 's-01'): Promise<Client> {
  const server = createParleyServer({
    projectPath: '/fixture', workId: 'w-01', workDir: '/fixture/.parley/works/w-01', sessionId, channel: false,
    ...(url === undefined ? {} : { agent: { url, token: TOKEN } }),
  });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  opened.push({ client, server });
  return client;
}

async function call(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool({ name: 'start_recipe', arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return { isError: result.isError, blocks: content.filter(item => item.type === 'text').map(item => item.text as string) };
}

afterEach(async () => {
  for (const { client, server } of opened.splice(0)) { await client.close(); await server.close(); }
  if (endpoint) await new Promise<void>((resolve, reject) => endpoint!.close(error => error ? reject(error) : resolve()));
  endpoint = undefined;
  requests.length = 0;
});

describe('start_recipe MCP', () => {
  it('есть в sessionMcpExtraToolNames и в списке с каналом агента; без sessionId — нет', async () => {
    expect(sessionMcpExtraToolNames()).toContain('start_recipe');
    const url = await startEndpoint();
    expect((await (await connect(url)).listTools()).tools.map(tool => tool.name)).toContain('start_recipe');
    expect((await (await connect(url, null)).listTools()).tools.map(tool => tool.name)).not.toContain('start_recipe');
    expect((await (await connect()).listTools()).tools.map(tool => tool.name)).not.toContain('start_recipe');
  });

  it('recipeTool=off: start_recipe не в списке, а вызов по имени идёт на хост и возвращает его отказ', async () => {
    const url = await startEndpoint();
    const server = createParleyServer({
      projectPath: '/fixture', workId: 'w-01', workDir: '/fixture/.parley/works/w-01', sessionId: 's-01', channel: false,
      agent: { url, token: TOKEN }, recipeTool: 'off',
    });
    const client = new Client({ name: 'test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    opened.push({ client, server });
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).not.toContain('start_recipe');
    expect(names).toContain('create_session');
    answer.body = { ok: false, error: { code: 'role', message: 'the built-in executor role may not start a recipe.' } };
    expect(await call(client, ARGS)).toEqual({ isError: true, blocks: ['role: the built-in executor role may not start a recipe.'] });
    expect(requests).toHaveLength(1);
  });

  it('sessionMcpExtraToolNames({ recipeHidden }) — те же добавки, что объявляет сервер с recipeTool=off, без start_recipe', async () => {
    const url = await startEndpoint();
    const server = createParleyServer({
      projectPath: '/fixture', workId: 'w-01', workDir: '/fixture/.parley/works/w-01', sessionId: 's-01', channel: false,
      agent: { url, token: TOKEN }, recipeTool: 'off',
    });
    const client = new Client({ name: 'test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    opened.push({ client, server });
    const listed = (await client.listTools()).tools.map(tool => tool.name);
    const hidden = sessionMcpExtraToolNames({ recipeHidden: true });
    expect(hidden).not.toContain('start_recipe');
    expect(listed).toEqual(expect.arrayContaining(hidden));
    expect(sessionMcpExtraToolNames().filter(name => !hidden.includes(name))).toEqual(['start_recipe']);
  });

  it('успех: JSON и фраза про письмо ведущего, одна фраза без existing, queued и held', async () => {
    const client = await connect(await startEndpoint());
    const result = await call(client, ARGS);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.blocks[0]!)).toEqual(RESULT);
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks[1]).toContain('wait for it with wait_for("inbox", 1500).');
    expect(requests).toEqual([{ url: '/agent/recipes', authorization: `Bearer ${TOKEN}`, body: ARGS }]);
  });

  it('existing, queued и held дают фразы в порядке спеки', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: true, result: { ...RESULT, existing: true, queued: { 's-12': 'machine-limit' }, held: { 's-13': 'folder-trust' } } };
    const result = await call(client, ARGS);
    expect(result.blocks).toHaveLength(5);
    expect(result.blocks[1]).toMatch(/^The lead proposes a room plan/);
    expect(result.blocks[2]).toMatch(/^This recipe was already started/);
    expect(result.blocks[3]).toMatch(/^Some sessions are queued/);
    expect(result.blocks[4]).toMatch(/^Some sessions wait for the human/);
  });

  it('пустой словарь и строка в queued и held фраз не дают', async () => {
    const client = await connect(await startEndpoint());
    for (const value of [{}, 'machine-limit']) {
      answer.body = { ok: true, result: { ...RESULT, queued: value, held: value } };
      expect((await call(client, ARGS)).blocks).toHaveLength(2);
    }
  });

  it('отказ хоста — isError и code: message', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: false, error: { code: 'mode', message: 'x' } };
    expect(await call(client, ARGS)).toEqual({ isError: true, blocks: ['mode: x'] });
  });

  it('текст отказа уже с кодом — код не повторяется', async () => {
    const client = await connect(await startEndpoint());
    const message = 'mode: recipe builtin:review runs in free mode, where work starts without a plan the human accepts; ask the human to start it from the New session or room dialog.';
    answer.body = { ok: false, error: { code: 'mode', message } };
    expect(await call(client, ARGS)).toEqual({ isError: true, blocks: [message] });
  });

  it('сбой связи, HTTP не 200 и нечитаемый ответ — один текст про повтор без дублей', async () => {
    const client = await connect(await startEndpoint());
    for (const change of [() => { answer = { status: 500, body: {} }; }, () => { answer = { status: 200, body: { ok: true, result: { roomId: 'r-1' } } }; }]) {
      change();
      const result = await call(client, ARGS);
      expect(result.isError).toBe(true);
      expect(result.blocks[0]).toContain('Call start_recipe again with the same recipe and goal');
      expect(result.blocks[0]).toContain('Do not put these sessions in a room yourself.');
    }
    await endpoint!.close();
    endpoint = undefined;
    const down = await call(client, ARGS);
    expect(down.isError).toBe(true);
    expect(down.blocks[0]).toContain('Do not put these sessions in a room yourself.');
  });

  it('401 и 404 — фразы с start_recipe; без канала — совет перезапустить', async () => {
    const client = await connect(await startEndpoint());
    answer.status = 401;
    expect((await call(client, ARGS)).blocks[0]).toContain('token');
    answer.status = 404;
    expect((await call(client, ARGS)).blocks[0]).toContain('does not support start_recipe');
    const offline = await call(await connect(), ARGS);
    expect(offline.isError).toBe(true);
    expect(offline.blocks[0]).toContain('Starting recipes requires an identified Parley session');
  });

  it('описание называет «Parley workflow», не Workflow CLI и list_roles {recipes: ""}; без слов сторожа 2', () => {
    const description = START_RECIPE_TOOL.description ?? '';
    expect(description).toContain('"Parley workflow"');
    expect(description).toContain("not your CLI's Workflow tool");
    expect(description).toContain('list_roles {recipes: ""}');
    expect(description).not.toMatch(/never|dangerous|yolo|full-auto|danger-full|hooks/);
  });
});
