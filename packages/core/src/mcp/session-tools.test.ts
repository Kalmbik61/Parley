import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { AGENT_PLAN_TOOL, TASK_PLAN_TOOL } from './agent-plan-tool.js';
import { PLAN_STEP_SESSION_TOOL } from './session-tools.js';
import { createParleyServer, createToolRunner } from './tools.js';

const TOKEN = 'ab'.repeat(32);
const opened: Array<{ client: Client; server: ReturnType<typeof createParleyServer> }> = [];
let endpoint: Server | undefined;
let answer: { status: number; body: unknown };
const REPORT_ARRIVES = 'Its report (done or failed) reaches you as a letter: wait for it with wait_for("inbox", 1500).';
const requests: Array<{ url: string | undefined; authorization: string | undefined; body: unknown }> = [];

async function startEndpoint(): Promise<string> {
  answer = { status: 200, body: { ok: true, result: { sessionId: 's-02', provider: 'codex' } } };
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
  const context = {
    projectPath: '/fixture', workId: 'w-01', workDir: '/fixture/.parley/works/w-01', sessionId, channel: false,
    ...(url === undefined ? {} : { agent: { url, token: TOKEN } }),
  };
  const server = createParleyServer(context, createToolRunner({ ...context, sessionId: null }));
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  opened.push({ client, server });
  return client;
}

async function call(client: Client, args: Record<string, unknown> = { provider: 'codex', label: 'Review', task: 'Review changes' }) {
  const result = await client.callTool({ name: 'create_session', arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return { isError: result.isError, text: content.filter(item => item.type === 'text').map(item => item.text).join('\n') };
}

afterEach(async () => {
  for (const { client, server } of opened.splice(0)) { await client.close(); await server.close(); }
  if (endpoint) await new Promise<void>((resolve, reject) => endpoint!.close(error => error ? reject(error) : resolve()));
  endpoint = undefined;
  requests.length = 0;
});

describe('create_session MCP', () => {
  it('advertises root session creation only with an identified host-connected session', async () => {
    const url = await startEndpoint();
    for (const client of [await connect(), await connect(url, null)]) {
      expect((await client.listTools()).tools.some(tool => tool.name === 'create_session')).toBe(false);
    }
    const client = await connect(url);
    const tool = (await client.listTools()).tools.find(tool => tool.name === 'create_session');
    expect(tool).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: { required: ['provider', 'label', 'task'], additionalProperties: false },
    });
    expect(tool?.inputSchema.properties).not.toHaveProperty('parent');
    expect(tool?.inputSchema.properties).not.toHaveProperty('workId');
    expect(tool?.description).toContain('same workspace');
  });

  it('forwards model choices to the authenticated host and returns the created peer id', async () => {
    const client = await connect(await startEndpoint());
    const args = { provider: 'codex', label: 'Review', task: 'Review changes', model: 'gpt-6-astra', effort: 'high', role: 'builtin:reviewer', worktree: true };
    const result = await call(client, args);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.text.split('\n')[0]!)).toEqual({ sessionId: 's-02', provider: 'codex' });
    expect(result.text.split('\n').at(-1)).toBe(REPORT_ARRIVES);
    expect(requests).toEqual([{ url: '/agent/sessions', authorization: `Bearer ${TOKEN}`, body: args }]);
  });

  it('held: folder-trust — ответ хоста и фраза про ожидание согласия человека', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: true, result: { sessionId: 's-02', provider: 'codex', held: 'folder-trust' } };
    const result = await call(client);
    expect(result.isError).not.toBe(true);
    const [json, sentence, arrives] = result.text.split('\n');
    expect(JSON.parse(json!)).toEqual({ sessionId: 's-02', provider: 'codex', held: 'folder-trust' });
    expect(sentence).toBe('The session waits for the human to trust the folder; it starts by itself after that.');
    expect(arrives).toBe(REPORT_ARRIVES);
  });

  it('без held фразы про ожидание нет', async () => {
    const client = await connect(await startEndpoint());
    expect((await call(client)).text).not.toContain('trust the folder');
  });

  it('queued — ответ хоста и вторым блоком фраза про очередь машины, на обе причины', async () => {
    const client = await connect(await startEndpoint());
    for (const queued of ['machine-limit', 'memory-critical']) {
      answer.body = { ok: true, result: { sessionId: 's-07', provider: 'claude', queued } };
      const result = await call(client);
      expect(result.isError).not.toBe(true);
      const [json, sentence, ...rest] = result.text.split('\n');
      expect(JSON.parse(json!)).toEqual({ sessionId: 's-07', provider: 'claude', queued });
      expect(sentence).toBe(
        'The session is queued: this machine is at its agent limit or low on memory. It starts by itself when a slot frees; wait_for on its id waits for it as for a running session.',
      );
      expect(rest).toEqual([REPORT_ARRIVES]);
    }
  });

  it('без queued, и с незнакомой причиной, фразы про очередь нет', async () => {
    const client = await connect(await startEndpoint());
    expect((await call(client)).text).not.toContain('queued');
    answer.body = { ok: true, result: { sessionId: 's-07', provider: 'claude', queued: 'something-new' } };
    expect((await call(client)).text.split('\n')).toHaveLength(2);
  });

  it('explains unavailable host support without mutating a map', async () => {
    const result = await call(await connect());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('host connection');
    expect(requests).toEqual([]);
  });

  it('preserves validation and budget refusals from the host', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: false, error: { code: 'resource-budget', message: 'The workspace new-session limit is exhausted.' } };
    const refused = await call(client);
    expect(refused).toEqual({ isError: true, text: 'resource-budget: The workspace new-session limit is exhausted.' });
    expect(refused.text).not.toContain(REPORT_ARRIVES);
    expect(requests).toHaveLength(1);
  });

  it('reports expired authorization and unsupported hosts without retrying creation', async () => {
    const client = await connect(await startEndpoint());
    answer.status = 401;
    expect((await call(client)).text).toContain('token');
    answer.status = 404;
    expect((await call(client)).text).toContain('does not support');
    expect(requests).toHaveLength(2);
  });

  it('rejects malformed success responses instead of reporting a created session', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: true, result: {} };
    const result = await call(client);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('get_map');
  });
});

describe('request_agent_switch MCP', () => {
  const args = { session: 's-03', provider: 'codex', model: 'gpt-6-astra', reason: 'its Claude limit is near' };
  const callSwitch = async (client: Client) => {
    const result = await client.callTool({ name: 'request_agent_switch', arguments: args });
    const content = result.content as Array<{ type: string; text?: string }>;
    return { isError: result.isError, text: content.map((item) => item.text).join('\n') };
  };

  it('is advertised only to an identified host-connected session, with a closed schema', async () => {
    const url = await startEndpoint();
    for (const client of [await connect(), await connect(url, null)]) {
      expect((await client.listTools()).tools.some((tool) => tool.name === 'request_agent_switch')).toBe(false);
    }
    const tool = (await (await connect(url)).listTools()).tools.find((item) => item.name === 'request_agent_switch');
    expect(tool).toMatchObject({ inputSchema: { required: ['session', 'provider', 'reason'], additionalProperties: false } });
    expect(tool?.description).toContain('Only the creator, a live lead or the owner of a room it takes part in, or the session itself may ask.');
    expect(tool?.inputSchema.properties).not.toHaveProperty('workId');
  });

  it('forwards the request to /agent/switch and returns the host answer', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: true, result: { message: 'asked @human; the switch happens only after their answer' } };
    expect(await callSwitch(client)).toEqual({ isError: undefined, text: 'asked @human; the switch happens only after their answer' });
    expect(requests).toEqual([{ url: '/agent/switch', authorization: `Bearer ${TOKEN}`, body: args }]);
  });

  it('passes the host refusal through and explains a missing host connection', async () => {
    const client = await connect(await startEndpoint());
    answer.body = { ok: false, error: { code: 'forbidden', message: 'only the creator may ask' } };
    expect(await callSwitch(client)).toEqual({ isError: true, text: 'forbidden: only the creator may ask' });
    const result = await callSwitch(await connect());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('host connection');
  });

  it('planStep: the description says how to start a step and is not cut off', () => {
    const text = PLAN_STEP_SESSION_TOOL.description!;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
    expect(text).toContain('pass provider and planStep');
    expect(text).toContain('executor suggestion is not applied');
    expect(text).toContain('including steps you start back to back, pass worktree: true to each (git projects only; not when the human asked for no commits)');
  });

  it('planStep: only the step number is required, and it reaches the host as is', async () => {
    const client = await connect(await startEndpoint());
    expect((await call(client, { provider: 'codex', planStep: 2 })).isError).not.toBe(true);
    expect(requests.map(item => item.body)).toEqual([{ provider: 'codex', planStep: 2 }]);
    for (const args of [{ provider: 'codex', task: 't' }, { provider: 'codex', label: 'l', task: ' ' }]) {
      expect((await call(client, args)).text).toMatch(/^bad_request: (label|task) must be a nonempty string\.$/);
    }
    expect(requests).toHaveLength(1);
  });

  it('planStep against a host that does not know it asks for a restart', async () => {
    const client = await connect(await startEndpoint());
    answer = { status: 200, body: { ok: false, error: { code: 'bad_request', message: 'Unknown session argument.' } } };
    expect((await call(client, { provider: 'codex', planStep: 2 })).text).toContain('Restart the Parley app');
    expect((await call(client)).text).toBe('bad_request: Unknown session argument.');
  });

  it.each([['the old', AGENT_PLAN_TOOL, false], ['the wider', TASK_PLAN_TOOL, true]])(
    'follows the plan schema of the session: %s one', async (_name, planTool, offered) => {
      const url = await startEndpoint();
      const context = {
        projectPath: '/fixture', workId: 'w-01', workDir: '/fixture/.parley/works/w-01', sessionId: 's-01', channel: false,
        agent: { url, token: TOKEN },
      };
      // Копия — как у каталога, пришедшего от хоста: сравнивать объекты по ссылке нельзя.
      const server = createParleyServer(context, {
        list: async () => [JSON.parse(JSON.stringify(planTool)) as Tool],
        call: async () => ({ content: [] }),
      });
      const client = new Client({ name: 'test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      opened.push({ client, server });
      const tool = (await client.listTools()).tools.find(row => row.name === 'create_session')!;
      expect('planStep' in tool.inputSchema.properties!).toBe(offered);
      expect(tool.inputSchema.required).toEqual(offered ? ['provider'] : ['provider', 'label', 'task']);
    });
});
