/**
 * Подключение `refuseOwnSessions` в настоящем хосте (задача 11.3 плана agents v2). `own-guard.test.ts` проверяет обёртку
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

describe('хост: маршруты канала агента закрыты для сессии own (задача 11.3)', () => {
  it('обычной сессии маршруты отвечают сами; та же сессия с записью own получает 403 на каждом, кроме /agent/tools', async () => {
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
      const post = async (route: string): Promise<{ status: number; json: unknown }> => {
        const response = await fetch(new URL(route, agentUrl), {
          method: 'POST',
          headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const text = await response.text();
        return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
      };

      // Контроль: обычная сессия — маршрут смонтирован и отвечает сам, не отказом own.
      for (const route of GUARDED) {
        const plain = await post(route);
        expect(plain.status, route).not.toBe(404);
        expect(plain.json, route).not.toEqual(REFUSED);
      }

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
      // `/agent/tools` не оборачивается: `report`, `check_inbox` и `wait_for` идут через него.
      const tools = await post(AGENT_TOOLS_PATH);
      expect(tools.json).not.toEqual(REFUSED);

      client.send({ id: 902, method: 'sessions.stop', params: { ref } });
      await responseTo(client, 902);
      client.close();
    } finally {
      delete process.env['PARLEY_CLAUDE_BIN'];
      delete process.env['STUB_ARGS_FILE'];
    }
  }, 30_000);
});
