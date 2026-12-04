import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addSession, createWork, fingerprint, recordDefaults, updateMap, updateRegistry, type McpServerRecord } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorksService, WorksView } from '../works/works-service.js';
import { McpPool } from './pool.js';
import { createSessionMcpBroker } from './session-tools.js';

const root = (path: string) => ({ uri: pathToFileURL(path).href });
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('Корни MCP', () => {
  let temp: string;
  let projectDir: string;
  let otherProject: string;
  let cwd: string;
  let nextCwd: string;
  let pool: McpPool;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'parley-mcp-roots-'));
    projectDir = join(temp, 'проект #1');
    otherProject = join(temp, 'другой проект');
    cwd = join(temp, 'сессия #1');
    nextCwd = join(temp, 'сессия #2');
    await Promise.all([projectDir, otherProject, cwd, nextCwd].map((path) => mkdir(path)));
    vi.stubEnv('PARLEY_HOME', join(temp, 'home'));
    pool = new McpPool({ resolveValues: async () => ({ HOME: temp }) });
  });

  afterEach(async () => {
    await pool.close();
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  });

  function record(scope: McpServerRecord['scope']): McpServerRecord {
    const transport = {
      kind: 'stdio' as const,
      command: process.execPath,
      args: [fileURLToPath(new URL('../../test/fixtures/mcp/roots-server.mjs', import.meta.url))],
      env: { HOME: temp },
    };
    return {
      ...recordDefaults(transport),
      id: 'roots-fixture',
      title: 'Фикстура корней',
      auth: 'none',
      policy: 'allow',
      scope,
      transport,
      fingerprint: fingerprint(transport),
    };
  }

  const call = { name: 'read_roots' };

  it.each([false, true])('объявляет roots и возвращает корни без дублей (cwd совпадает с проектом: %s)', async (same) => {
    const folder = same ? projectDir : cwd;
    const result = await pool.withConnection(record('session'), { sessionId: 's-01', projectDir, cwd: folder },
      ({ client }) => client.callTool(call));
    expect(result.structuredContent).toMatchObject({
      capability: { listChanged: true },
      roots: same ? [root(projectDir)] : [root(cwd), root(projectDir)],
    });
  });

  it.each(['project', 'shared'] as const)('общая область %s не раскрывает worktree сессий', async (scope) => {
    const fixture = record(scope);
    const first = await pool.acquire(fixture, { sessionId: 's-01', projectDir, cwd });
    const second = await pool.acquire(fixture, {
      sessionId: 's-02', projectDir: scope === 'project' ? projectDir : otherProject, cwd: nextCwd,
    });
    try {
      expect(first.connection).toBe(second.connection);
      pool.updateSessionCwd({ sessionId: 's-01', projectDir, cwd: nextCwd });
      const result = await second.invoke(({ client }) => client.callTool(call));
      expect(result.structuredContent).toMatchObject({
        capability: { listChanged: true },
        roots: scope === 'project' ? [root(projectDir)] : [],
        changes: 0,
      });
    } finally {
      first.release();
      second.release();
    }
  });

  it('уведомляет только соединения сессии, чей worktree изменился в карте', async () => {
    const { work } = await createWork(projectDir, { title: 'Корни' });
    const previousMap = await updateMap(projectDir, work.id, (map) => {
      const first = addSession(map, { provider: 'claude', label: 'Первая', task: '' });
      addSession(map, { provider: 'claude', label: 'Вторая', task: '' });
      first.worktree = { path: cwd, base: 'main', branch: 'fixture', createdAt: null };
    });
    const fixture = record('session');
    await updateRegistry(() => [fixture]);
    let publish!: Parameters<WorksService['onChange']>[0];
    const broker = createSessionMcpBroker(log, { onWorksChange: (listener) => {
      publish = listener;
      return () => {};
    } });
    const firstRef = { projectPath: projectDir, workId: work.id, sessionId: 's-01' };
    const secondRef = { ...firstRef, sessionId: 's-02' };
    const first = broker.forSession(firstRef);
    const second = broker.forSession(secondRef);
    const request = { op: 'call' as const, server: fixture.id, tool: call.name, arguments: {} };
    try {
      expect((await first(request)).structuredContent).toMatchObject({ roots: [root(cwd), root(projectDir)], changes: 0 });
      expect((await second(request)).structuredContent).toMatchObject({ roots: [root(projectDir)], changes: 0 });
      const nextMap = await updateMap(projectDir, work.id, (map) => {
        map.sessions[0]!.worktree!.path = nextCwd;
      });
      const view = (map: typeof previousMap): WorksView => ({ entries: [{ projectPath: projectDir, map }], branches: {} });
      publish(view(nextMap), view(previousMap));
      publish(view(nextMap), view(nextMap));
      expect((await first(request)).structuredContent).toMatchObject({
        roots: [root(nextCwd), root(projectDir)], changes: 1, changedRoots: [root(nextCwd), root(projectDir)],
      });
      expect((await second(request)).structuredContent).toMatchObject({ roots: [root(projectDir)], changes: 0 });
    } finally {
      await Promise.all([broker.closeSession(firstRef), broker.closeSession(secondRef)]);
    }
  });
});
