import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { McpServerRecord, McpTransport } from '@parley/core';
import { recordDefaults } from '@parley/core';
import { LIST_MAX_PAGES, McpConnection, McpConnectionError } from './connection.js';
import type { McpConnectionValues } from './connection.js';
import { startHttpFixture } from '../../test/fixtures/mcp/http-server.mjs';
import { startSseFixture } from '../../test/fixtures/mcp/sse-server.mjs';

/**
 * T2.1: подключение одного MCP-сервера по записи реестра — stdio, streamable HTTP и SSE (§4.3, §4.7).
 * Фикстуры-серверы — `test/fixtures/mcp/`, HTTP и SSE слушают 127.0.0.1 на свободном порту.
 */

const STDIO_FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url),
);

function makeRecord(transport: McpTransport): McpServerRecord {
  return {
    id: `fixture-${transport.kind}`,
    title: `Фикстура ${transport.kind}`,
    transport,
    auth: 'none',
    ...recordDefaults(transport),
    fingerprint: `fp-${transport.kind}`,
  };
}

function stdioRecord(): McpServerRecord {
  return makeRecord({ kind: 'stdio', command: process.execPath, args: [STDIO_FIXTURE], env: {} });
}

const opened: McpConnection[] = [];

async function connect(
  record: McpServerRecord,
  values?: McpConnectionValues,
): Promise<McpConnection> {
  const conn = await McpConnection.connect(record, values);
  opened.push(conn);
  return conn;
}

afterEach(async () => {
  for (const conn of opened.splice(0)) {
    await conn.close();
  }
  delete process.env['PARLEY_MCP_TEST_CANARY'];
});

describe('McpConnection: stdio', () => {
  it('подключается, запрашивает tools/list и не запрашивает необъявленные каталоги', async () => {
    const conn = await connect(stdioRecord());

    const tools = await conn.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['probe']);
    // Сервер объявил только tools: за необъявленные каталоги — пустой список без запроса (§4.7).
    expect(await conn.listResources()).toEqual([]);
    expect(await conn.listPrompts()).toEqual([]);
    expect(conn.capabilities.tools).toBeDefined();
  });

  it('процесс получает заданный cwd, env записи и не видит переменных хоста сверх разрешённых', async () => {
    process.env['PARLEY_MCP_TEST_CANARY'] = 'host-secret';
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'parley-mcp-cwd-')));
    try {
      const conn = await connect(stdioRecord(), {
        cwd,
        env: { PARLEY_MCP_TEST_RECORD: 'record-value' },
      });
      const probe = await callProbe(conn);

      expect(probe.cwd).toBe(cwd);
      expect(probe.env['PARLEY_MCP_TEST_RECORD']).toBe('record-value');
      // Окружение хоста целиком не передаётся (§4.3): переменной, заданной только в хосте,
      // в процессе сервера быть не должно.
      expect(probe.env['PARLEY_MCP_TEST_CANARY']).toBeUndefined();
      // Разрешённые переменные хоста — на месте.
      expect(probe.env['HOME']).toBe(process.env['HOME']);
      expect(probe.env['PATH']).toBe(process.env['PATH']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  async function callProbe(
    conn: McpConnection,
  ): Promise<{ cwd: string; env: Record<string, string> }> {
    const result = await conn.client.callTool({ name: 'probe' });
    const block = (result.content as Array<{ type: string; text?: string }>)[0];
    expect(block?.type).toBe('text');
    return JSON.parse(block?.text ?? '{}') as { cwd: string; env: Record<string, string> };
  }
});

describe('McpConnection: streamable HTTP', () => {
  it('подключается, отдаёт объявленные каталоги, передаёт заголовки и не трогает prompts', async () => {
    const fixture = await startHttpFixture();
    try {
      const record = makeRecord({ kind: 'http', url: fixture.url, headers: {} });
      const conn = await connect(record, { headers: { 'x-parley-test': 'yes' } });

      expect((await conn.listTools()).map((tool) => tool.name)).toEqual(['ping']);
      expect((await conn.listResources()).map((resource) => resource.uri)).toEqual([
        'fixture://note',
      ]);
      expect(await conn.listPrompts()).toEqual([]);
      expect(fixture.seen.methods).toContain('tools/list');
      expect(fixture.seen.methods).toContain('resources/list');
      expect(fixture.seen.methods).not.toContain('prompts/list');
      expect(fixture.seen.headers?.['x-parley-test']).toBe('yes');

      const result = await conn.client.callTool({ name: 'ping' });
      const block = (result.content as Array<{ type: string; text?: string }>)[0];
      expect(block?.text).toBe('pong');
    } finally {
      await fixture.close();
    }
  });

  it('добирает tools/list по страницам до конца курсора', async () => {
    const fixture = await startHttpFixture({ toolPages: 'two' });
    try {
      const record = makeRecord({ kind: 'http', url: fixture.url, headers: {} });
      const conn = await connect(record);

      expect((await conn.listTools()).map((tool) => tool.name)).toEqual(['ping', 'ping-two']);
      expect(fixture.seen.methods.filter((method: string) => method === 'tools/list')).toHaveLength(
        2,
      );
    } finally {
      await fixture.close();
    }
  });

  it('бесконечный курсор: потолок страниц и ошибка с id сервера', async () => {
    const fixture = await startHttpFixture({ toolPages: 'endless' });
    try {
      const record = makeRecord({ kind: 'http', url: fixture.url, headers: {} });
      const conn = await connect(record);

      const error = await conn.listTools().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(McpConnectionError);
      expect((error as Error).message).toContain('fixture-http');
      expect(fixture.seen.methods.filter((method: string) => method === 'tools/list')).toHaveLength(
        LIST_MAX_PAGES,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe('McpConnection: SSE', () => {
  it('подключается, отдаёт объявленные каталоги и не трогает resources', async () => {
    const fixture = await startSseFixture();
    try {
      const record = makeRecord({ kind: 'sse', url: fixture.url, headers: {} });
      const conn = await connect(record, { headers: { 'x-parley-test': 'yes' } });

      expect((await conn.listTools()).map((tool) => tool.name)).toEqual(['ping']);
      expect((await conn.listPrompts()).map((prompt) => prompt.name)).toEqual(['note']);
      expect(await conn.listResources()).toEqual([]);
      expect(fixture.seen.methods).toContain('tools/list');
      expect(fixture.seen.methods).toContain('prompts/list');
      expect(fixture.seen.methods).not.toContain('resources/list');
      expect(fixture.seen.headers?.['x-parley-test']).toBe('yes');
    } finally {
      await fixture.close();
    }
  });
});

describe('McpConnection: ошибки подключения', () => {
  it('команды нет — McpConnectionError с id сервера в сообщении', async () => {
    const record = makeRecord({
      kind: 'stdio',
      command: '/nonexistent/parley-mcp-fixture',
      args: [],
      env: {},
    });

    const error = await McpConnection.connect(record).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpConnectionError);
    expect((error as Error).message).toContain('fixture-stdio');
  });

  it('упавший процесс: сообщение содержит хвост последних 2 КБ stderr', async () => {
    // Пишем в stderr 3 КБ головы и маркер хвоста, затем выходим: initialize остаётся без ответа.
    const script =
      'process.stderr.write("HEAD".padEnd(3000, "."), () => process.stderr.write("TAIL_MARKER\\n", () => process.exit(1)));';
    const record = makeRecord({
      kind: 'stdio',
      command: process.execPath,
      args: ['-e', script],
      env: {},
    });

    const error = await McpConnection.connect(record).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpConnectionError);
    const failure = error as McpConnectionError;
    expect(failure.stderrTail).toContain('TAIL_MARKER');
    // Хвост — последние 2 КБ: голова отрезана.
    expect(failure.stderrTail).not.toContain('HEAD');
    expect(Buffer.byteLength(failure.stderrTail, 'utf8')).toBeLessThanOrEqual(2048);
    expect(failure.message).toContain('TAIL_MARKER');
  });

  it('битый URL не цитируется в ошибке: ключ из query не утекает', async () => {
    const record = makeRecord({ kind: 'sse', url: 'not a valid url?api_key=SECRET', headers: {} });

    const error = await McpConnection.connect(record).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpConnectionError);
    expect((error as Error).message).not.toContain('SECRET');
    expect((error as Error).message).not.toContain('api_key');
    expect((error as Error).message).toContain('fixture-sse');
  });
});
