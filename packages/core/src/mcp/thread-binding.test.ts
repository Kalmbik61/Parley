/**
 * Привязка сессии Codex к её логу по `_meta.threadId` (спека комнат Organic, 3.6, «Привязка к
 * логу»): Codex кладёт id треда в `_meta` каждого `tools/call` к любому MCP-серверу, и сервер
 * `parley-mcp` узнаёт его при первом же вызове — без гадания по cwd и времени запуска.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSession, transitionSession } from '../work/map.js';
import { recordCodexProcessThread, startSession } from '../work/launch.js';
import * as workStore from '../work/store.js';
import { createWork, readMap, updateMap, workPaths, workVersion } from '../work/store.js';
import { createParleyServer, createToolRunner } from './tools.js';

const THREAD = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
const OTHER_THREAD = '019ce3d5-9999-7be2-922e-b8185a8d7c00';
const SUBAGENT_THREAD = '019ce3d5-aaaa-7be2-922e-b8185a8d0003';

let home = '';
let project = '';
let workId = '';
const opened: Array<{ client: Client; server: Server }> = [];

async function connect(sessionId: string | null, nativeContextRevision?: string): Promise<Client> {
  const server = createParleyServer({
    projectPath: project,
    workId,
    workDir: workPaths(project, workId).dir,
    sessionId,
    pollMs: 40,
    channel: false,
    ...(nativeContextRevision === undefined ? {} : { nativeContextRevision }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'codex-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  opened.push({ client, server });
  return client;
}

/** Вызов инструмента с `_meta`, как его делает Codex: тред и сессия рядом. */
const call = (client: Client, meta: Record<string, unknown> | undefined, name = 'get_map') =>
  client.callTool({ name, arguments: {}, ...(meta === undefined ? {} : { _meta: meta }) });

async function providerSessionId(id: string): Promise<string | null | undefined> {
  return (await readMap(project, workId)).sessions.find((session) => session.id === id)
    ?.providerSessionId;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  process.env['PARLEY_HOME'] = home;
  workId = (await createWork(project, { title: 'Работа', goal: '' })).work.id;
  await updateMap(project, workId, (map) => {
    addSession(map, { provider: 'codex', label: 'кодекс', task: 'сделать' });
    addSession(map, { provider: 'claude', label: 'клод', task: 'сделать' });
  });
});

afterEach(async () => {
  for (const { client, server } of opened.splice(0)) {
    await client.close();
    await server.close();
  }
  delete process.env['PARLEY_HOME'];
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('authoritative Codex thread proof', () => {
  const revision = '12345678-1234-1234-1234-123456789abc';
  const nextRevision = '22345678-1234-1234-1234-123456789abc';
  const process = { pid: 42, startedAtProcess: 'exact-process-A', launchedBy: 'host' as const };
  const session = async () => (await readMap(project, workId)).sessions[0]!;
  const started = () => startSession(project, workId, 's-01', null, process, revision);

  it('records a native root only for the current process and fences late MCP binding', async () => {
    await startSession(project, workId, 's-01', THREAD, process, revision);
    const before = workVersion(project, workId);
    const bind = (stamp = process.startedAtProcess, current = true) =>
      recordCodexProcessThread(project, workId, 's-01', { ...process, startedAtProcess: stamp, threadId: OTHER_THREAD }, () => current);
    expect(await bind('another process')).toBe('launch-pending');
    expect(await bind(undefined, false)).toBe('rejected');
    expect(workVersion(project, workId)).toBe(before);
    expect(await bind()).toBe('recorded');
    expect(await session()).toMatchObject({ providerSessionId: OTHER_THREAD, codexThreadBinding: {
      launchRevision: revision, pid: process.pid, startedAtProcess: process.startedAtProcess, threadId: OTHER_THREAD,
    } });
    const after = workVersion(project, workId);
    expect(await bind()).toBe('unchanged');
    await call(await connect('s-01', revision), { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(OTHER_THREAD);
    expect(workVersion(project, workId)).toBe(after);
  });

  it('certifies a root already named by a fallback without rewriting it again', async () => {
    await startSession(project, workId, 's-01', THREAD, process, revision);
    const bind = () => recordCodexProcessThread(project, workId, 's-01', { ...process, threadId: THREAD }, () => true);
    expect(await bind()).toBe('recorded');
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
    const version = workVersion(project, workId);
    expect(await bind()).toBe('unchanged');
    expect(workVersion(project, workId)).toBe(version);
  });

  it('does not let a raw MCP retry erase the confirmed outgoing root after a relaunch', async () => {
    await started();
    await call(await connect('s-01', revision), { threadId: THREAD, sessionId: THREAD });
    await startSession(project, workId, 's-01', THREAD, process, nextRevision);
    const next = await connect('s-01', nextRevision);
    await call(next, { threadId: OTHER_THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect((await session()).previousConversations).toBeUndefined();
    await call(next, { threadId: OTHER_THREAD, sessionId: OTHER_THREAD });
    expect(await session()).toMatchObject({
      providerSessionId: OTHER_THREAD, codexThreadBinding: { threadId: OTHER_THREAD },
      previousConversations: [{ provider: 'codex', providerSessionId: THREAD }],
    });
    expect(await recordCodexProcessThread(project, workId, 's-01', { ...process, threadId: OTHER_THREAD }, () => true)).toBe('unchanged');
    expect((await session()).previousConversations).toHaveLength(1);
  });

  it('writes raw binding and proof atomically using the captured launch/process', async () => {
    await started();
    const client = await connect('s-01', revision);
    const update = vi.spyOn(workStore, 'updateMap');
    try {
      await call(client, { threadId: THREAD, sessionId: THREAD });
      expect(update).toHaveBeenCalledOnce();
      expect(await session()).toMatchObject({ providerSessionId: THREAD, codexThreadBinding: {
        launchRevision: revision, pid: 42, startedAtProcess: process.startedAtProcess, threadId: THREAD,
      } });
    } finally { update.mockRestore(); }
  });

  it('enforces the same independent root proof through the shared remote ToolRunner adapter', async () => {
    await started();
    const runner = createToolRunner({ projectPath: project, workId, workDir: workPaths(project, workId).dir,
      sessionId: 's-01', pollMs: 40, channel: false, skillNavigator: false, nativeContextRevision: revision });
    await runner.call('get_map', {}, { threadId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect((await session()).codexThreadBinding?.threadId).toBeNull();
    await runner.call('get_map', {}, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('does not skip same-thread fallback proof and preserves once semantics after proof succeeds', async () => {
    await started();
    await updateMap(project, workId, (map) => { map.sessions[0]!.providerSessionId = THREAD; });
    const client = await connect('s-01', revision);
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
    const before = workVersion(project, workId);
    await call(client, { threadId: OTHER_THREAD, sessionId: OTHER_THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
    expect(workVersion(project, workId)).toBe(before);
  });

  it('keeps raw and proof latches independent when the first call has threadId only', async () => {
    await started();
    const client = await connect('s-01', revision);
    await call(client, { threadId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect((await session()).codexThreadBinding?.threadId).toBeNull();
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it.each([undefined, 'invalid', OTHER_THREAD])('requires a valid root marker equal to the current thread: %s', async (root) => {
    await started();
    const client = await connect('s-01', revision);
    await call(client, { threadId: THREAD, ...(root === undefined ? {} : { sessionId: root }) });
    expect((await session()).codexThreadBinding?.threadId).toBeNull();
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('normalizes both root UUIDs to canonical lowercase before equality', async () => {
    await started();
    const client = await connect('s-01', revision);
    await call(client, { threadId: THREAD.toUpperCase(), sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('retries an early qualifying root on a later call without replacing the captured root', async () => {
    const client = await connect('s-01', revision);
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding).toBeUndefined();
    await started();
    await call(client, { threadId: OTHER_THREAD, sessionId: OTHER_THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('rejects an old pending MCP writer after a newer launch, even on the same thread', async () => {
    const oldClient = await connect('s-01', revision);
    await call(oldClient, { threadId: THREAD, sessionId: THREAD });
    await startSession(project, workId, 's-01', null, process, nextRevision);
    await call(oldClient, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding).toMatchObject({ launchRevision: nextRevision, threadId: null });
    const newClient = await connect('s-01', nextRevision);
    await call(newClient, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('checks launch identity inside the map lock after an older writer was delayed', async () => {
    await started();
    await updateMap(project, workId, (map) => { map.sessions[0]!.providerSessionId = THREAD; });
    const client = await connect('s-01', revision);
    let entered!: () => void;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const original = workStore.updateMap;
    let first = true;
    const update = vi.spyOn(workStore, 'updateMap').mockImplementation(async (...args) => {
      if (first) { first = false; entered(); await gate; }
      return original(...args);
    });
    try {
      const pending = call(client, { threadId: THREAD, sessionId: THREAD });
      await waiting;
      await startSession(project, workId, 's-01', null, process, nextRevision);
      release();
      await pending;
      expect((await session()).codexThreadBinding).toMatchObject({ launchRevision: nextRevision, threadId: null });
    } finally { release(); update.mockRestore(); }
  });

  it('does not authorize a replayed launch UUID for a different process after repeated starts', async () => {
    await started();
    const provingClient = await connect('s-01', revision);
    await call(provingClient, { threadId: THREAD, sessionId: THREAD });
    const before = (await session()).codexThreadBinding;
    const oldClient = await connect('s-01', revision);
    const nextProcess = { ...process, pid: 43, startedAtProcess: 'exact-process-B' };
    for (let attempt = 0; attempt < 2; attempt++) {
      await startSession(project, workId, 's-01', null, nextProcess, revision);
    }
    await call(oldClient, { threadId: THREAD, sessionId: THREAD });
    expect(await session()).toMatchObject({
      pid: nextProcess.pid, startedAtProcess: nextProcess.startedAtProcess, codexThreadBinding: before,
    });
    await startSession(project, workId, 's-01', null, nextProcess, nextRevision);
    await call(oldClient, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding).toEqual({
      launchRevision: nextRevision, pid: nextProcess.pid, startedAtProcess: nextProcess.startedAtProcess, threadId: null,
    });
    const newClient = await connect('s-01', nextRevision);
    await call(newClient, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('allows a delayed proof after stop for the same retained complete process tuple', async () => {
    await started();
    const client = await connect('s-01', revision);
    await updateMap(project, workId, (map) => { transitionSession(map, 's-01', 'sleeping'); });
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect((await session()).codexThreadBinding?.threadId).toBe(THREAD);
  });

  it('rejects a mismatched process tuple and missing/invalid launch UUID without breaking raw binding', async () => {
    await started();
    await updateMap(project, workId, (map) => { map.sessions[0]!.pid = 43; });
    for (const launch of [revision, undefined, 'invalid']) {
      const client = await connect('s-01', launch);
      await call(client, { threadId: THREAD, sessionId: THREAD });
      expect(await providerSessionId('s-01')).toBe(THREAD);
      expect((await session()).codexThreadBinding?.threadId).toBeNull();
    }
  });
});

describe('_meta.threadId → providerSessionId', () => {
  it('первый tools/call сессии codex записывает id треда в карту', async () => {
    const client = await connect('s-01');
    expect(await providerSessionId('s-01')).toBeNull();

    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('id из `_meta` приходит с любым инструментом, а не только с get_map', async () => {
    const client = await connect('s-01');
    await call(client, { threadId: THREAD }, 'read_guide');
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('id привязан — второй вызов с другим id его не перезаписывает', async () => {
    const client = await connect('s-01');
    await call(client, { threadId: THREAD });
    await call(client, { threadId: OTHER_THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('в карте уже id, найденный запасным путём хоста (cwd и время), — id из `_meta` авторитетнее и заменяет его', async () => {
    // Запасной путь срабатывает на первом же логе Codex, за секунды до первого вызова модели, и рядом с
    // ещё одним агентом в том же каталоге привязывает чужой тред. `_meta.threadId` — тред этого процесса.
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === 's-01');
      if (session !== undefined) session.providerSessionId = OTHER_THREAD;
    });
    const client = await connect('s-01');
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);

    // Один раз за жизнь сервера: следующие вызовы карту не трогают.
    await call(client, { threadId: OTHER_THREAD, sessionId: OTHER_THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('чужой тред, взятый запасным путём другой сессией, снимается с неё: у соседки он теперь с доказательством', async () => {
    // s-01 запасным путём получила тред s-03 (догадка по папке и времени); s-03 первым же вызовом сообщает, что он её.
    await updateMap(project, workId, (map) => {
      addSession(map, { provider: 'codex', label: 'кодекс-2', task: 'сделать' });
      const wrong = map.sessions.find((item) => item.id === 's-01');
      if (wrong !== undefined) {
        wrong.providerSessionId = THREAD;
        wrong.lifecycle = 'active';
      }
    });
    const second = await connect('s-03');
    await call(second, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-03')).toBe(THREAD);
    expect(await providerSessionId('s-01')).toBeNull();

    // Теперь s-01 привязывается сама, без гонки за общий тред.
    const first = await connect('s-01');
    await call(first, { threadId: OTHER_THREAD, sessionId: OTHER_THREAD });
    expect(await providerSessionId('s-01')).toBe(OTHER_THREAD);
    expect(await providerSessionId('s-03')).toBe(THREAD);
  });

  it('тред спящей или ожидающей сессии не снимается: для неё это handle возобновления', async () => {
    await updateMap(project, workId, (map) => {
      addSession(map, { provider: 'codex', label: 'кодекс-2', task: 'сделать' });
      addSession(map, { provider: 'codex', label: 'кодекс-3', task: 'сделать' });
      for (const [id, lifecycle] of [['s-01', 'sleeping'], ['s-03', 'pending']] as const) {
        const holder = map.sessions.find((item) => item.id === id);
        if (holder !== undefined) {
          holder.providerSessionId = THREAD;
          holder.lifecycle = lifecycle;
        }
      }
    });
    const third = await connect('s-04');
    await call(third, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-04')).toBe(THREAD);
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect(await providerSessionId('s-03')).toBe(THREAD);
  });

  it('тред с доказательством у другой сессии не снимается', async () => {
    const revision = '12345678-1234-1234-1234-123456789abc';
    await updateMap(project, workId, (map) => {
      addSession(map, { provider: 'codex', label: 'кодекс-2', task: 'сделать' });
    });
    await startSession(project, workId, 's-01', null, { pid: 42, startedAtProcess: 'exact-process-A', launchedBy: 'host' }, revision);
    await updateMap(project, workId, (map) => {
      const holder = map.sessions.find((item) => item.id === 's-01');
      if (holder?.codexThreadBinding !== undefined) holder.codexThreadBinding = { ...holder.codexThreadBinding, threadId: THREAD };
      if (holder !== undefined) holder.providerSessionId = THREAD;
    });
    const second = await connect('s-03');
    await call(second, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('в карте уже тот же id (resume) — карта не переписывается', async () => {
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === 's-01');
      if (session !== undefined) session.providerSessionId = THREAD;
    });
    const before = workVersion(project, workId);
    const client = await connect('s-01');
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
    expect(workVersion(project, workId)).toBe(before);
  });

  it('вызов подагента не привязывает свой тред: `_meta.sessionId` — корневой тред — не совпадает с threadId', async () => {
    const client = await connect('s-01');
    await call(client, { threadId: SUBAGENT_THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBeNull();

    // Вызов корневого треда привязывает: подагент не «съел» единственную попытку.
    await call(client, { threadId: THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('вызов подагента не заменяет и уже найденный корневой тред', async () => {
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === 's-01');
      if (session !== undefined) session.providerSessionId = THREAD;
    });
    const client = await connect('s-01');
    await call(client, { threadId: SUBAGENT_THREAD, sessionId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('`_meta.sessionId` нет или на uuid не похож — привязывается threadId, как и раньше', async () => {
    const first = await connect('s-01');
    await call(first, { threadId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);

    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === 's-01');
      if (session !== undefined) session.providerSessionId = null;
    });
    const second = await connect('s-01');
    await call(second, { threadId: OTHER_THREAD, sessionId: 'не-uuid' });
    expect(await providerSessionId('s-01')).toBe(OTHER_THREAD);
  });

  it('первый вызов без threadId, второй с ним — привязка случается на втором', async () => {
    const client = await connect('s-01');
    await call(client, undefined);
    await call(client, {});
    expect(await providerSessionId('s-01')).toBeNull();

    await call(client, { threadId: THREAD });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('id в верхнем регистре приводится к нижнему: так лог-файл называет его Codex', async () => {
    const client = await connect('s-01');
    await call(client, { threadId: THREAD.toUpperCase() });
    expect(await providerSessionId('s-01')).toBe(THREAD);
  });

  it('сессия не codex — `_meta.threadId` игнорируется', async () => {
    const client = await connect('s-02');
    await call(client, { threadId: THREAD });
    expect(await providerSessionId('s-02')).toBeNull();
  });

  it('id не похож на uuid — в карту не идёт: он потом уходит аргументом `codex resume`', async () => {
    const client = await connect('s-01');
    for (const bad of [
      '--yolo',
      '../../x',
      '',
      ' ',
      'не-uuid',
      `${THREAD}; rm -rf /`,
      42,
      null,
      {},
    ]) {
      await call(client, { threadId: bad });
    }
    expect(await providerSessionId('s-01')).toBeNull();
  });

  it('сервер без сессии (PARLEY_SESSION_ID пуст) ничего не привязывает и не падает', async () => {
    const client = await connect(null);
    const result = await call(client, { threadId: THREAD });
    expect(result.isError).not.toBe(true);
    expect(await providerSessionId('s-01')).toBeNull();
  });

  it('сессии нет в карте — инструмент отказывает до привязки', async () => {
    const client = await connect('s-77');
    const result = await call(client, { threadId: THREAD });
    expect(result.isError).toBe(true);
    expect(await providerSessionId('s-01')).toBeNull();
  });

  it('привязка сделана — карта больше не переписывается (её читают наблюдатели окна)', async () => {
    const client = await connect('s-01');
    await call(client, { threadId: THREAD });
    const before = workVersion(project, workId);
    await call(client, { threadId: THREAD });
    await call(client, { threadId: OTHER_THREAD });
    expect(workVersion(project, workId)).toBe(before);
  });

  it('вызов инструмента отвечает как обычно — привязка ответ не меняет', async () => {
    const client = await connect('s-01');
    const withMeta = await call(client, { threadId: THREAD });
    const without = await call(client, undefined);
    const sessionOf = (result: Awaited<ReturnType<typeof call>>): unknown =>
      (
        JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}') as {
          sessionId?: string;
        }
      ).sessionId;
    expect(withMeta.isError).not.toBe(true);
    expect(sessionOf(withMeta)).toBe('s-01');
    expect(sessionOf(without)).toBe('s-01');
  });
});
