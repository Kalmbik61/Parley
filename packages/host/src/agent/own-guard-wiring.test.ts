/**
 * Подключение `refuseOwnSessions` в настоящем хосте. `own-guard.test.ts` проверяет обёртку
 * на отдельном сервере, а здесь — что `startHost` обернул ею каждый маршрут канала агента, кроме `/agent/tools`: сессию
 * запускает настоящий хост (вместо claude — заглушка), токен и адрес — из конфига MCP этой сессии. Без обёртки маршрут
 * ответил бы сам, и этот тест — единственный, который это заметит.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_TOOLS_PATH, createWork, updateMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import { startHost } from '../host.js';
import type { RunningHost } from '../host.js';
import { hostText } from '../host-text.js';
import { hostPaths } from '../paths.js';
import { AGENT_ATTEMPTS_PATH } from './attempts-endpoint.js';
import { AGENT_BROWSER_PATH } from './browser-endpoint.js';
import { AGENT_PROVIDERS_PATH } from './providers-endpoint.js';
import { AGENT_RECIPES_PATH } from './recipe-endpoint.js';
import { AGENT_SESSIONS_PATH } from './session-endpoint.js';
import { AGENT_SWARMS_PATH } from './swarm-endpoint.js';
import { AGENT_SWITCH_PATH } from './switch-endpoint.js';

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
const GUARDED = [
  AGENT_ATTEMPTS_PATH, AGENT_SESSIONS_PATH, AGENT_SWITCH_PATH, AGENT_SWARMS_PATH, AGENT_RECIPES_PATH, AGENT_PROVIDERS_PATH, AGENT_BROWSER_PATH,
];
const REFUSED = { ok: false, error: { code: 'forbidden', message: hostText('ownSessionToolRefused').english } };

let hosts: RunningHost[] = [];
let homes: string[] = [];
let projects: string[] = [];

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.context.shutdown('test-cleanup').catch(() => {})));
  hosts = [];
  await Promise.all(homes.map((home) => removeHome(home)));
  homes = [];
  await Promise.all(projects.map((dir) => rm(dir, { recursive: true, force: true })));
  projects = [];
});

async function responseTo(client: TestClient, id: number): Promise<RawMessage> {
  for (;;) {
    const message = await client.next();
    if (message.id === id) return message;
  }
}

describe('хост: маршруты канала агента проверяют запись сессии', () => {
  it('ограничивает только Own, а таймеру даёт те же инструменты и маршруты, что ручной сессии доски', async () => {
    const home = await tempHome();
    homes.push(home);
    const running = await startHost({ home });
    hosts.push(running);
    const hostToken = await readFile(hostPaths(home).token, 'utf8');
    const project = await mkdtemp(path.join(tmpdir(), 'parley-own-wiring-'));
    projects.push(project);
    const argsFile = path.join(project, 'args.json');
    process.env['PARLEY_CLAUDE_BIN'] = STUB;
    process.env['STUB_ARGS_FILE'] = argsFile;
    try {
      const map = await createWork(project, { title: 'Работа' });
      const client = connectRaw(hostPaths(home).socket);
      await waitConnected(client.socket);
      await hello(client, hostToken, { client: 'desktop' });
      client.send({ id: 901, method: 'sessions.create', params: { projectPath: project, workId: map.work.id, provider: 'claude', label: 'агент', task: '', parent: null } });
      const created = await responseTo(client, 901);
      expect(created.error).toBeUndefined();
      const ref = (created.result as { ref: SessionRef }).ref;

      let argv: string[] = [];
      await vi.waitFor(async () => {
        argv = (JSON.parse(await readFile(argsFile, 'utf8')) as { argv: string[] }).argv;
      }, { timeout: 10_000, interval: 20 });
      const config = JSON.parse(await readFile(argv[argv.indexOf('--mcp-config') + 1] as string, 'utf8')) as {
        mcpServers: { parley: { env: Record<string, string> } };
      };
      const { PARLEY_AGENT_URL: agentUrl, PARLEY_AGENT_TOKEN: agentToken } = config.mcpServers.parley.env;
      const post = async (route: string, body: unknown = {}): Promise<{ status: number; json: unknown }> => {
        const response = await fetch(new URL(route, agentUrl), {
          method: 'POST',
          headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
      };

      // Ручная сессия доски с тем же токеном и без scheduledAgent сохраняет обычный канал.
      await updateMap(project, map.work.id, (work) => {
        work.sessions.find((candidate) => candidate.id === ref.sessionId)!.origin = 'board';
      });
      const plainStatuses = new Map<string, number>();
      for (const route of GUARDED) {
        const plain = await post(route);
        expect(plain.status, route).not.toBe(404);
        expect(plain.json, route).not.toEqual(REFUSED);
        plainStatuses.set(route, plain.status);
      }
      const launch = { skillNavigator: true, toolProfile: 'short' };
      const list = async () => {
        const reply = await post(AGENT_TOOLS_PATH, { op: 'list', launch });
        const envelope = reply.json as { ok: boolean; result: { tools: { name: string }[] } };
        expect(envelope.ok).toBe(true);
        return envelope.result.tools.map((tool) => tool.name).sort();
      };
      const plainTools = await list();
      expect(plainTools).toEqual(expect.arrayContaining(['get_map', 'mcp_call', 'find_skill', 'report']));

      // Запись сессии в карте становится `own` (сессия доски с копией) — граница по записи, а не по окружению.
      await updateMap(project, map.work.id, (work) => {
        const session = work.sessions.find((candidate) => candidate.id === ref.sessionId)!;
        session.origin = 'board';
        session.workspace = { kind: 'clone', path: path.join(project, 'copy'), branch: 'agent/b-001-1', sha: 'a'.repeat(40) };
      });
      for (const route of GUARDED) {
        const own = await post(route);
        expect(own, route).toEqual({ status: 403, json: REFUSED });
      }
      expect(await list()).toEqual(['check_inbox', 'report', 'wait_for']);
      const spoofed = await post(AGENT_TOOLS_PATH, {
        op: 'call', launch: { ...launch, scheduledAgent: true, sessionId: 's-99' }, callId: 'spoofed', name: 'get_map', args: {},
      });
      expect(spoofed.json).toMatchObject({ ok: true, result: { isError: true } });

      await updateMap(project, map.work.id, (work) => {
        const session = work.sessions.find((candidate) => candidate.id === ref.sessionId)!;
        delete session.workspace;
        session.scheduledAgent = true;
      });
      for (const route of GUARDED) {
        expect((await post(route)).status, route).toBe(plainStatuses.get(route));
      }
      expect(await list()).toEqual(plainTools);
      const getMap = await post(AGENT_TOOLS_PATH, { op: 'call', launch, callId: 'scheduled-map', name: 'get_map', args: {} });
      expect(getMap.json).toMatchObject({ ok: true });
      const { result } = getMap.json as { result: { isError?: boolean; content: { text: string }[] } };
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ sessionId: ref.sessionId });

      client.send({ id: 902, method: 'sessions.stop', params: { ref } });
      await responseTo(client, 902);
      client.close();
    } finally {
      delete process.env['PARLEY_CLAUDE_BIN'];
      delete process.env['STUB_ARGS_FILE'];
    }
  }, 30_000);
});
