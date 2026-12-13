import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OWN_SANDBOX_ENV } from '../work/own-adapter.js';
import { createSessionServer, OWN_SANDBOX_NO_CHANNEL } from './session-server.js';

const TOKEN = 'c'.repeat(64);
const WORK_DIR = path.join('/fixture', 'project', '.parley', 'works', 'w-0001');

/** Хост-заглушка маршрута `/agent/tools`: запоминает запросы, отвечает списком из одного инструмента и итогом вызова. */
async function fakeHost(): Promise<{ server: Server; url: string; seen: Array<{ auth: string | undefined; body: Record<string, unknown> }> }> {
  const seen: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    req.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      seen.push({ auth: req.headers.authorization, body });
      const result = body['op'] === 'list'
        ? { tools: [{ name: 'report', description: 'Report', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'host answered' }] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/agent/browser`, seen };
}

const sandboxEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PARLEY_WORK_DIR: WORK_DIR, PARLEY_SESSION_ID: 's-01', [OWN_SANDBOX_ENV]: '1', ...extra,
});

describe('сервер MCP под общей песочницей — только канал к хосту (Р8, задача 12.4)', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });

  it('без канала агента — отказ старта с причиной; настройки не читаются', async () => {
    const loadConfig = vi.fn();
    await expect(createSessionServer(sandboxEnv(), { loadConfig })).rejects.toThrow(OWN_SANDBOX_NO_CHANNEL);
    // Канал без id сессии — тоже отказ, а не прямое чтение карты.
    await expect(createSessionServer({ PARLEY_WORK_DIR: WORK_DIR, [OWN_SANDBOX_ENV]: '1', PARLEY_AGENT_URL: 'http://127.0.0.1:9/agent/browser', PARLEY_AGENT_TOKEN: TOKEN }, { loadConfig }))
      .rejects.toThrow(OWN_SANDBOX_NO_CHANNEL);
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it('с каналом: список и вызовы идут на хост с токеном канала и профилем own; loadConfig не вызывается', async () => {
    const host = await fakeHost();
    servers.push(host.server);
    const loadConfig = vi.fn();
    const server = await createSessionServer(sandboxEnv({ PARLEY_AGENT_URL: host.url, PARLEY_AGENT_TOKEN: TOKEN }), { loadConfig });
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name)).toContain('report');
      const called = await client.callTool({ name: 'report', arguments: { status: 'done', summary: 'ok' } });
      expect(called.content).toEqual([{ type: 'text', text: 'host answered' }]);
    } finally {
      await client.close();
    }
    expect(loadConfig).not.toHaveBeenCalled();
    expect(host.seen.map(item => item.body['op'])).toEqual(expect.arrayContaining(['list', 'call']));
    for (const item of host.seen) {
      expect(item.auth).toBe(`Bearer ${TOKEN}`);
      expect(item.body['launch']).toMatchObject({ toolProfile: 'own' });
    }
  });

  it('без признака — прежний путь: настройки читаются', async () => {
    const loadConfig = vi.fn(async () => ({ config: { messageRate: 1, resumeRate: 1, worktreeRoot: '/w' } }));
    await createSessionServer({ PARLEY_WORK_DIR: WORK_DIR, PARLEY_SESSION_ID: 's-01' }, { loadConfig: loadConfig as never });
    expect(loadConfig).toHaveBeenCalledTimes(1);
  });
});
