import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordDefaults } from '@parley/core';
import type { McpServerRecord } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLog } from '../log.js';
import { callTool } from './call.js';
import type { McpCallToolRequest } from './call.js';
import { McpPool } from './pool.js';
import type { McpPoolContext } from './pool.js';
import type { McpConnection } from './connection.js';
import { subscribeResource } from './notifications.js';

const FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/mcp/notifications-server.mjs', import.meta.url),
);

function fixtureRecord(args: string[] = []): McpServerRecord {
  const transport = {
    kind: 'stdio' as const,
    command: process.execPath,
    args: [FIXTURE, ...args],
    env: {},
  };
  return {
    ...recordDefaults(transport),
    id: 'fixture-notifications',
    scope: 'shared',
    title: 'Фикстура уведомлений',
    transport,
    auth: 'none',
    fingerprint: 'fp-notifications',
  };
}

describe('mcp-broker: уведомления сервера', () => {
  let dir: string;
  let logFile: string;
  let pool: McpPool;
  let ctx: McpPoolContext;
  let record: McpServerRecord;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'parley-mcp-notifications-'));
    logFile = join(dir, 'host.log');
    pool = new McpPool({ resolveValues: async () => ({}), log: createLog(logFile) });
    ctx = { sessionId: 's-1', projectDir: dir, cwd: dir };
    record = fixtureRecord();
  });

  afterEach(async () => {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function call(args: Record<string, unknown>, extra: Partial<McpCallToolRequest> = {}) {
    return callTool(pool, record, ctx, {
      callId: 'fixture-call', artifactsDir: dir, name: 'fixture', args, ...extra,
    });
  }

  const catalogs: Array<{
    catalog: string;
    list: (connection: McpConnection) => Promise<string[]>;
    initial: string[];
    updated: string[];
  }> = [
    {
      catalog: 'tools',
      list: async (conn) => (await conn.listTools()).map((entry) => entry.name),
      initial: ['fixture'],
      updated: ['fixture', 'new-tool'],
    },
    {
      catalog: 'resources',
      list: async (conn) => (await conn.listResources()).map((entry) => entry.name),
      initial: [],
      updated: ['new-resource'],
    },
    {
      catalog: 'prompts',
      list: async (conn) => (await conn.listPrompts()).map((entry) => entry.name),
      initial: [],
      updated: ['new-prompt'],
    },
  ];

  it.each(catalogs)('$catalog/list_changed обновляет каталог того же соединения', async ({
    catalog, list, initial, updated,
  }) => {
    const lease = await pool.acquire(record, ctx);
    const original = lease.connection;
    const read = () => pool.withConnection(record, ctx, (connection) => {
      expect(connection).toBe(original);
      return list(connection);
    });
    lease.release();

    expect(await read()).toEqual(initial);
    await call({ action: 'mutate', catalog });
    expect(await read()).toEqual(initial);
    await call({ action: 'notify', catalog });
    expect(await read()).toEqual(updated);
  });

  it('уведомление во время загрузки не возвращает старый каталог в кэш', async () => {
    const listTools = () => pool.withConnection(record, ctx, (connection) => connection.listTools());
    await call({ action: 'mutate-during-list' });

    expect((await listTools()).map((entry) => entry.name)).toEqual(['fixture']);
    expect((await listTools()).map((entry) => entry.name)).toEqual(['fixture', 'new-tool']);
  });

  it('пишет id и уровень MCP в журнал хоста без данных и имени логгера сервера', async () => {
    await call({ action: 'log' });

    const raw = readFileSync(logFile, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      level: 'warn', serverId: record.id, mcpLevel: 'warning',
    });
    expect(raw).not.toContain('fixture-data-secret');
    expect(raw).not.toContain('fixture-logger-secret');
  });

  it('разводит прогресс параллельных вызовов по progressToken', async () => {
    const first = vi.fn();
    const second = vi.fn();
    await Promise.all([
      call({ action: 'progress', progress: 1 }, { callId: 'first', onProgress: first }),
      call({ action: 'progress', progress: 5 }, { callId: 'second', onProgress: second }),
    ]);

    expect(first.mock.calls).toEqual([
      [{ serverId: record.id, callId: 'first', progress: 1 }],
      [{ serverId: record.id, callId: 'first', progress: 2, total: 10, message: 'готово' }],
    ]);
    expect(second.mock.calls).toEqual([
      [{ serverId: record.id, callId: 'second', progress: 5 }],
      [{ serverId: record.id, callId: 'second', progress: 6, total: 10, message: 'готово' }],
    ]);
  });

  it('доставляет обновления только подписчикам URI и отписывает последнего на сервере', async () => {
    const uri = 'fixture://note';
    const event = { serverId: record.id, uri };
    const first = vi.fn();
    const second = vi.fn();
    const [subA, subB] = await Promise.all([
      subscribeResource(pool, record, ctx, uri, first),
      subscribeResource(pool, record, { ...ctx, sessionId: 's-2' }, uri, second),
    ]);
    expect(subA).toBeDefined();
    expect(subB).toBeDefined();
    expect(first).toHaveBeenCalledWith(event);
    expect(second).toHaveBeenCalledWith(event);
    expect(subA?.takeUpdate()).toEqual(event);
    expect(subA?.takeUpdate()).toBeUndefined();
    first.mockClear();
    second.mockClear();

    await call({ action: 'update', uri: 'fixture://unrelated' });
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    await subA?.unsubscribe();
    const current = await call({ action: 'update', uri });
    expect(current.structuredContent).toEqual({ subscriptions: [uri] });
    expect(first).not.toHaveBeenCalled();
    expect(second.mock.calls).toEqual([[event]]);

    await subB?.unsubscribe();
    await subB?.unsubscribe();
    const final = await call({ action: 'update', uri });
    expect(final.structuredContent).toEqual({ subscriptions: [] });
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('не отправляет subscribe без объявленной сервером возможности', async () => {
    record = fixtureRecord(['--no-subscribe']);
    const uri = 'fixture://note';
    const listener = vi.fn();

    await expect(subscribeResource(pool, record, ctx, uri, listener)).resolves.toBeUndefined();
    const state = await call({ action: 'update', uri });
    expect(state.structuredContent).toEqual({ subscriptions: [] });
    expect(listener).not.toHaveBeenCalled();
  });

  it('закрытие сессии убирает её подписку с общего соединения', async () => {
    const uri = 'fixture://note';
    const subscriberCtx = { ...ctx, sessionId: 's-2' };
    const listener = vi.fn();
    await subscribeResource(pool, record, subscriberCtx, uri, listener);
    listener.mockClear();
    const before = await pool.withConnection(record, ctx, async (connection) => connection);

    await pool.closeSession(subscriberCtx.sessionId);
    const after = await pool.withConnection(record, ctx, async (connection) => connection);
    expect(after).toBe(before);
    const state = await call({ action: 'update', uri });
    expect(state.structuredContent).toEqual({ subscriptions: [] });
    expect(listener).not.toHaveBeenCalled();
  });
});
