import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { RUN_GONE, RUN_UNREACHABLE, agentRunServerFromEnv, createAgentRunServer, mcpModeFromEnv } from './run-server.js';
import { AGENT_RUN_TOOLS } from './run-tools.js';

const URL = 'http://127.0.0.1:1/agent-run';
const TOKEN = 'run_secret-token-value';

const reply = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function link(server: ReturnType<typeof createAgentRunServer>): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}
const connect = (fetch: typeof globalThis.fetch): Promise<Client> => link(createAgentRunServer({ url: URL, token: TOKEN, fetch }));
const text = (result: Awaited<ReturnType<Client['callTool']>>): string => (result.content as Array<{ text: string }>)[0]!.text;

describe('parley-mcp в режиме запуска', () => {
  it('показывает только определения, которые назвал хост, в порядке определений', async () => {
    const fetch = vi.fn(async () => reply(200, { tools: ['finish', 'read_file'] }));
    const client = await connect(fetch);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['read_file', 'finish']);
    expect(tools[0]).toMatchObject({ name: 'read_file', inputSchema: AGENT_RUN_TOOLS[0]!.inputSchema });
    expect(fetch).toHaveBeenCalledWith(`${URL}/list`, expect.objectContaining({ method: 'POST' }));
  });
  it('имена вне списка запуска и не строки из ответа хоста не превращаются в инструменты', async () => {
    const client = await connect(vi.fn(async () => reply(200, { tools: ['bash', 7, null, 'git_log'] })));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['git_log']);
  });
  it('любой сбой списка даёт пустой список', async () => {
    for (const fetch of [
      vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }),
      vi.fn(async () => reply(401, { error: 'no' })),
      vi.fn(async () => reply(500, { tools: ['finish'] })),
      vi.fn(async () => reply(200, { tools: 'finish' })),
      vi.fn(async () => reply(200, {})),
      vi.fn(async () => new Response('not json', { status: 200 })),
    ]) {
      const client = await connect(fetch);
      expect((await client.listTools()).tools).toEqual([]);
    }
  });
  it('вызов — один POST с заголовком авторизации и аргументами; ответ text возвращается как есть', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reply(200, { text: '1: hello' }));
    const client = await connect(fetch);
    const result = await client.callTool({ name: 'read_file', arguments: { path: 'a.txt', limit: 5 } });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toBe('1: hello');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${URL}/read_file`);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
    expect(JSON.parse(init?.body as string)).toEqual({ path: 'a.txt', limit: 5 });
  });
  it('вызов без аргументов уходит с пустым объектом', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reply(200, { text: 'ok' }));
    const client = await connect(fetch);
    await client.callTool({ name: 'list_files' });
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({});
  });
  it('имя вне инструментов запуска — ошибка и ни одного запроса', async () => {
    const fetch = vi.fn();
    const client = await connect(fetch);
    for (const name of ['bash', 'parley_overview', 'list', '../finish', 'read_file/x']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('ответ { error } и ответ без текста становятся ошибкой инструмента', async () => {
    const client = await connect(vi.fn()
      .mockResolvedValueOnce(reply(403, { error: 'Not allowed.' }))
      .mockResolvedValueOnce(reply(500, {}))
      .mockResolvedValueOnce(reply(200, {})));
    expect(text(await client.callTool({ name: 'git_log', arguments: {} }))).toBe('Not allowed.');
    const second = await client.callTool({ name: 'git_log', arguments: {} });
    expect(second.isError).toBe(true);
    expect(text(second)).toBe('Parley answered 500');
    const third = await client.callTool({ name: 'git_log', arguments: {} });
    expect(third.isError).toBe(true);
    expect(text(third)).toBe('Parley answered 200');
  });
  it('недоступный хост: первая ошибка одним текстом, вторая подряд другим, успех сбрасывает счёт', async () => {
    const fail = (): Promise<Response> => Promise.reject(new Error(`connect ECONNREFUSED ${URL} ${TOKEN}`));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce(reply(200, { text: 'ok' }))
      .mockImplementationOnce(fail);
    const client = await connect(fetch);
    const call = async (): Promise<string> => text(await client.callTool({ name: 'finish', arguments: { outcome: 'done', summary: 's' } }));
    expect(await call()).toBe(RUN_UNREACHABLE);
    expect(await call()).toBe(RUN_GONE);
    expect(await call()).toBe(RUN_GONE);
    expect(await call()).toBe('ok');
    expect(await call()).toBe(RUN_UNREACHABLE);
  });
  it('ответ 401 считается недоступностью так же, как сбой сети', async () => {
    const client = await connect(vi.fn(async () => reply(401, { error: 'x' })));
    expect(text(await client.callTool({ name: 'read_file', arguments: { path: 'a' } }))).toBe(RUN_UNREACHABLE);
    expect(text(await client.callTool({ name: 'read_file', arguments: { path: 'a' } }))).toBe(RUN_GONE);
  });
  it('ответ хоста с отказом (403, 409) счёт недоступности сбрасывает: хост жив', async () => {
    const client = await connect(vi.fn()
      .mockResolvedValueOnce(reply(401, {}))
      .mockResolvedValueOnce(reply(409, { error: 'The run has already finished.' }))
      .mockResolvedValueOnce(reply(401, {})));
    await client.callTool({ name: 'git_log', arguments: {} });
    expect(text(await client.callTool({ name: 'git_log', arguments: {} }))).toBe('The run has already finished.');
    expect(text(await client.callTool({ name: 'git_log', arguments: {} }))).toBe(RUN_UNREACHABLE);
  });
  it('токен не попадает ни в тексты ошибок, ни в список инструментов', async () => {
    const client = await connect(vi.fn(async () => { throw new Error(`boom ${TOKEN}`); }));
    const call = text(await client.callTool({ name: 'read_file', arguments: {} }));
    expect(call).not.toContain(TOKEN);
    expect(JSON.stringify(await client.listTools())).not.toContain(TOKEN);
  });
});

describe('режим запуска по окружению', () => {
  it('выбор режима: запуск выигрывает у помощника и сессии под обоими префиксами', () => {
    const run = { PARLEY_AGENT_RUN_URL: URL, PARLEY_AGENT_RUN_TOKEN: TOKEN };
    const inherited = { PARLEY_ASSISTANT_URL: URL, HARNAS_ASSISTANT_URL: URL, PARLEY_SESSION_ID: 's-1', HARNAS_SESSION_ID: 's-1' };
    expect(mcpModeFromEnv({ ...inherited, ...run })).toBe('run');
    expect(mcpModeFromEnv({ HARNAS_ASSISTANT_URL: URL, ...run })).toBe('run');
    expect(mcpModeFromEnv({ ...inherited, HARNAS_AGENT_RUN_URL: URL })).toBe('run');
    expect(mcpModeFromEnv(inherited)).toBe('assistant');
    expect(mcpModeFromEnv({ PARLEY_SESSION_ID: 's-1' })).toBe('session');
    expect(mcpModeFromEnv({})).toBe('session');
  });
  it('без PARLEY_AGENT_RUN_URL сервера нет: процесс остаётся в режиме сессии', () => {
    expect(agentRunServerFromEnv({})).toBeUndefined();
    expect(agentRunServerFromEnv({ PARLEY_AGENT_RUN_URL: '', PARLEY_AGENT_RUN_TOKEN: 't' })).toBeUndefined();
    expect(agentRunServerFromEnv({ PARLEY_ASSISTANT_URL: URL })).toBeUndefined();
  });
  it('с адресом сервер есть; прежний префикс HARNAS_ тоже читается', async () => {
    const server = agentRunServerFromEnv({ PARLEY_AGENT_RUN_URL: URL, PARLEY_AGENT_RUN_TOKEN: TOKEN });
    expect(server).toBeDefined();
    expect(agentRunServerFromEnv({ HARNAS_AGENT_RUN_URL: URL })).toBeDefined();
    await server!.close();
  });
  it('сервер из окружения шлёт токен из PARLEY_AGENT_RUN_TOKEN на адрес из PARLEY_AGENT_RUN_URL', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reply(200, { tools: [] }));
    vi.stubGlobal('fetch', fetch);
    try {
      const client = await link(agentRunServerFromEnv({ PARLEY_AGENT_RUN_URL: URL, PARLEY_AGENT_RUN_TOKEN: TOKEN })!);
      await client.listTools();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetch.mock.calls[0]![0]).toBe(`${URL}/list`);
    expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
  });
});
