/**
 * Фикс Ф1 (аудит MCP-реестра, пункты 1 и 5): брокер сессии получает OAuth-провайдер хоста и сбрасывает
 * состояние сервера. OAuth-вход — настоящий loopback (фикстура и хук-сервер, как в `oauth.test.ts`),
 * реестр и секреты — во временном PARLEY_HOME.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSession, createWork, fingerprint, recordDefaults, updateMap, updateRegistry } from '@parley/core';
import type { McpServerRecord } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { createHookServer } from '../hooks/hook-server.js';
import type { HookServer } from '../hooks/hook-server.js';
import { createLog } from '../log.js';
import { OAUTH_FIXTURE_SECRETS, startOAuthFixture } from '../../test/fixtures/mcp/oauth-server.mjs';
import { createMcpHandlers } from '../methods/mcp.js';
import { createMcpOAuthService, MCP_OAUTH_CALLBACK_PATH } from './oauth.js';
import type { McpOAuthService } from './oauth.js';
import { createSessionMcpBroker } from './session-tools.js';

let home = '';
let project = '';
let ref: SessionRef;
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-mcp-session-oauth-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-mcp-session-project-'));
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('HARNAS_HOME', home);
  const workId = (await createWork(project, { title: 'Session OAuth' })).work.id;
  await updateMap(project, workId, (map) => {
    addSession(map, { provider: 'claude', label: 'one', task: 'first' });
  });
  ref = { projectPath: project, workId, sessionId: 's-01' };
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

const resultText = (result: { content?: unknown }): string =>
  ((result.content as Array<{ text: string }>)[0] as { text: string }).text;

describe('брокер сессии и OAuth-сервер реестра', () => {
  let oauth: McpOAuthService;
  let hooks: HookServer;
  let fixture: Awaited<ReturnType<typeof startOAuthFixture>>;
  let record: McpServerRecord;
  let signedIn: string[];

  beforeEach(async () => {
    const log = createLog(path.join(home, 'host.log'));
    fixture = await startOAuthFixture();
    closers.push(() => fixture.close());
    signedIn = [];
    oauth = createMcpOAuthService({ log, origin: () => hooks.origin(), onSignedIn: (id) => { signedIn.push(id); } });
    hooks = createHookServer({
      log, onHook: () => {},
      getRoutes: { [MCP_OAUTH_CALLBACK_PATH]: (req, res) => oauth.handleCallback(req, res) },
    });
    await hooks.listen();
    closers.push(() => hooks.close());
    const transport = { kind: 'http' as const, url: fixture.url, headers: {} };
    record = {
      ...recordDefaults(transport), id: 'oauth-fixture', title: 'OAuth', auth: 'oauth', transport,
      fingerprint: fingerprint(transport), policy: 'allow',
    };
    await updateRegistry(() => [record]);
  });

  async function signIn(): Promise<void> {
    const authorization = await oauth.startLogin(record);
    const redirect = await fetch(authorization, { redirect: 'manual' });
    const callback = redirect.headers.get('location');
    expect(callback).not.toBeNull();
    expect((await fetch(callback ?? '')).status).toBe(200);
  }

  const call = { op: 'call' as const, server: 'oauth-fixture', tool: 'oauth-ping', arguments: {}, maxBytes: 65_536 };

  it('сессия вызывает OAuth-сервер с токеном; без токена — auth-required', async () => {
    const broker = createSessionMcpBroker(createLog(path.join(home, 'broker.log')), { authProvider: (target) => oauth.authProvider(target) });
    closers.push(() => broker.closeSession(ref));
    const session = broker.forSession(ref);
    await expect(session(call)).rejects.toMatchObject({ code: 'auth-required' });
    await signIn();
    expect(signedIn).toEqual(['oauth-fixture']);
    // Отказ подключения — не падение сервера: сброс не нужен, следующий вызов подключается заново.
    const result = await session(call);
    expect(resultText(result)).toBe('oauth-pong');
    expect(fixture.seen.mcpMethods).toContain('tools/call');
    const log = JSON.stringify(result);
    for (const secret of Object.values(OAUTH_FIXTURE_SECRETS)) expect(log).not.toContain(secret);
  });

  it('без authProvider OAuth-сервер в сессии даёт auth-required даже после входа', async () => {
    const broker = createSessionMcpBroker(createLog(path.join(home, 'broker.log')));
    closers.push(() => broker.closeSession(ref));
    await signIn();
    await expect(broker.forSession(ref)(call)).rejects.toMatchObject({ code: 'auth-required' });
  });
});

describe('resetServer', () => {
  const transport = {
    kind: 'stdio' as const,
    command: process.execPath,
    args: [fileURLToPath(new URL('../../test/fixtures/mcp/call-server.mjs', import.meta.url))],
    env: {},
  };
  const record: McpServerRecord = {
    ...recordDefaults(transport), id: 'fixture', title: 'Fixture', auth: 'none', transport,
    fingerprint: fingerprint(transport), policy: 'allow',
  };
  const boom = { op: 'call' as const, server: 'fixture', tool: 'boom', arguments: { code: 3 }, maxBytes: 65_536 };
  const ok = { op: 'call' as const, server: 'fixture', tool: 'big_text', arguments: { bytes: 2 }, maxBytes: 65_536 };

  it('после трёх падений сервер failing; resetServer возвращает подключение', async () => {
    await updateRegistry(() => [record]);
    const broker = createSessionMcpBroker(createLog(path.join(home, 'broker.log')));
    closers.push(() => broker.closeSession(ref));
    const session = broker.forSession(ref);
    for (let attempt = 0; attempt < 3; attempt++) await expect(session(boom)).rejects.toThrow();
    await expect(session(ok)).rejects.toThrow(/failing/);
    await broker.resetServer('fixture');
    expect(resultText(await session(ok))).toBe('xx');
  });

  it('mcp.setEnabled(false) через onServerChanged закрывает живой процесс сервера', async () => {
    const pidFile = path.join(home, 'server.pid');
    const withPid = { ...transport, env: { FIXTURE_PID_FILE: pidFile } };
    await updateRegistry(() => [{ ...record, transport: withPid, fingerprint: fingerprint(withPid) }]);
    const broker = createSessionMcpBroker(createLog(path.join(home, 'broker.log')));
    closers.push(() => broker.closeSession(ref));
    const methods = createMcpHandlers({ userHome: () => home, onServerChanged: (id) => broker.resetServer(id) });
    expect(resultText(await broker.forSession(ref)(ok))).toBe('xx');
    const pid = Number(await readFile(pidFile, 'utf8'));
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    await methods.mcpSetEnabled({ id: 'fixture', enabled: false }, {} as never);
    await expect.poll(alive, { timeout: 5_000 }).toBe(false);
  });
});
