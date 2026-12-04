import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMcpSecret, recordDefaults, updateRegistry } from '@parley/core';
import type { McpServerRecord } from '@parley/core';
import { createLog } from '../log.js';
import { createHookServer } from '../hooks/hook-server.js';
import type { HookServer } from '../hooks/hook-server.js';
import { McpConnection, McpConnectionError } from './connection.js';
import {
  createMcpOAuthService,
  MCP_AUTH_REQUIRED_MESSAGE,
  MCP_OAUTH_CALLBACK_PATH,
  saveMcpOAuthClient,
} from './oauth.js';
import type { McpOAuthService } from './oauth.js';
import { OAUTH_FIXTURE_SECRETS, startOAuthFixture } from '../../test/fixtures/mcp/oauth-server.mjs';

/** T4.3: полный OAuth-вход на настоящем loopback HTTP, секреты только во временном PARLEY_HOME. */
describe('MCP OAuth: DCR, PKCE, callback и обновление токена', () => {
  let home: string;
  let previousParleyHome: string | undefined;
  let previousHarnasHome: string | undefined;
  let fixture: Awaited<ReturnType<typeof startOAuthFixture>>;
  let hooks: HookServer;
  let oauth: McpOAuthService;
  let record: McpServerRecord;
  let logFile: string;
  const connections: McpConnection[] = [];

  beforeEach(async () => {
    previousParleyHome = process.env['PARLEY_HOME'];
    previousHarnasHome = process.env['HARNAS_HOME'];
    home = await mkdtemp(join(tmpdir(), 'parley-mcp-oauth-'));
    process.env['PARLEY_HOME'] = home;
    process.env['HARNAS_HOME'] = home;
    logFile = join(home, 'host.log');
    const log = createLog(logFile);
    fixture = await startOAuthFixture();
    record = {
      id: 'oauth-fixture',
      title: 'OAuth-фикстура',
      transport: { kind: 'http', url: fixture.url, headers: {} },
      auth: 'oauth',
      ...recordDefaults({ kind: 'http', url: fixture.url, headers: {} }),
      fingerprint: 'a'.repeat(64),
    };
    await updateRegistry(() => [record]);
    oauth = createMcpOAuthService({ log, origin: () => hooks.origin() });
    hooks = createHookServer({
      log,
      onHook: () => {},
      getRoutes: { [MCP_OAUTH_CALLBACK_PATH]: (req, res) => oauth.handleCallback(req, res) },
    });
    await hooks.listen();
  });

  afterEach(async () => {
    for (const connection of connections.splice(0)) await connection.close();
    await hooks.close();
    await fixture.close();
    await rm(home, { recursive: true, force: true });
    if (previousParleyHome === undefined) delete process.env['PARLEY_HOME'];
    else process.env['PARLEY_HOME'] = previousParleyHome;
    if (previousHarnasHome === undefined) delete process.env['HARNAS_HOME'];
    else process.env['HARNAS_HOME'] = previousHarnasHome;
  });

  async function beginLogin(): Promise<URL> {
    const authorization = await oauth.startLogin(record);
    const url = new URL(authorization);
    expect(url.origin).toBe(new URL(fixture.url).origin);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBeNull();
    expect(url.searchParams.get('state')).not.toBeNull();
    const response = await fetch(url, { redirect: 'manual' });
    expect(response.status).toBe(302);
    const callback = response.headers.get('location');
    expect(callback).not.toBeNull();
    return new URL(callback ?? '');
  }

  async function finishLogin(callback: URL): Promise<string> {
    const response = await fetch(callback);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Вход выполнен');
    for (const secret of Object.values(OAUTH_FIXTURE_SECRETS)) expect(body).not.toContain(secret);
    expect(body).not.toContain(callback.searchParams.get('code') ?? 'missing-code');
    return body;
  }

  async function login(): Promise<URL> {
    const callback = await beginLogin();
    await finishLogin(callback);
    return callback;
  }

  async function changeCallbackPort(): Promise<void> {
    const previous = hooks;
    const previousOrigin = previous.origin();
    hooks = createHookServer({
      log: createLog(logFile),
      onHook: () => {},
      getRoutes: { [MCP_OAUTH_CALLBACK_PATH]: (req, res) => oauth.handleCallback(req, res) },
    });
    try {
      await hooks.listen();
      expect(hooks.origin()).not.toBe(previousOrigin);
    } finally {
      await previous.close();
    }
  }

  async function connect(): Promise<McpConnection> {
    const connection = await McpConnection.connect(record, {
      authProvider: oauth.authProvider(record),
    });
    connections.push(connection);
    return connection;
  }

  async function expectNoLeaks(callback: URL, errorText = ''): Promise<void> {
    const registry = await readFile(join(home, 'mcp', 'registry.json'), 'utf8');
    const hostLog = await readFile(logFile, 'utf8');
    const secrets = [
      ...Object.values(OAUTH_FIXTURE_SECRETS),
      'fixture-access-token-2',
      'fixture-refresh-token-2',
      callback.searchParams.get('code') ?? 'missing-code',
    ];
    for (const secret of secrets) {
      expect(registry).not.toContain(secret);
      expect(hostLog).not.toContain(secret);
      expect(errorText).not.toContain(secret);
    }
  }

  it('чужой state отклоняется, затем callback обменивает код и tools/list работает', async () => {
    const callback = await beginLogin();
    const wrongState = new URL(callback);
    wrongState.searchParams.set('state', 'some-other-state');
    const rejected = await fetch(wrongState);
    expect(rejected.status).toBe(400);
    expect(fixture.seen.codeGrants).toBe(0);

    await finishLogin(callback);
    expect(fixture.seen.registrations).toBe(1);
    expect(fixture.seen.codeGrants).toBe(1);
    const connection = await connect();
    expect((await connection.listTools()).map((tool) => tool.name)).toEqual(['oauth-ping']);

    const raw = await readMcpSecret('mcp-oauth:oauth-fixture');
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw ?? '{}') as {
      clientInformation?: { client_secret?: string };
      clientRegistration?: { source?: string; redirectUri?: string };
      tokens?: { access_token?: string; refresh_token?: string };
      codeVerifier?: string;
    };
    expect(stored.clientInformation?.client_secret).toBe(OAUTH_FIXTURE_SECRETS.clientSecret);
    expect(stored.clientRegistration).toEqual({
      source: 'dcr',
      redirectUri: `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    });
    expect(stored.tokens?.access_token).toBe(OAUTH_FIXTURE_SECRETS.accessToken);
    expect(stored.tokens?.refresh_token).toBe(OAUTH_FIXTURE_SECRETS.refreshToken);
    expect(stored.codeVerifier).toBeUndefined();
    await expectNoLeaks(callback);
  });

  it('смена порта перерегистрирует DCR-клиента, сохраняет токены и повторяет вход через callback', async () => {
    await login();
    const before = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      tokens?: { access_token?: string; refresh_token?: string };
    };

    await changeCallbackPort();
    const callback = await beginLogin();
    expect(fixture.seen.registrations).toBe(2);
    expect(fixture.seen.authorizations).toBe(2);
    expect(fixture.seen.refreshGrants).toBe(0);

    const during = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      clientRegistration?: { source?: string; redirectUri?: string };
      tokens?: { access_token?: string; refresh_token?: string };
    };
    expect(during.tokens).toEqual(before.tokens);
    expect(during.clientRegistration).toEqual({
      source: 'dcr',
      redirectUri: `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    });

    await finishLogin(callback);
    expect(fixture.seen.codeGrants).toBe(2);
    const connection = await connect();
    expect((await connection.listTools()).map((tool) => tool.name)).toEqual(['oauth-ping']);
    expect(await readFile(logFile, 'utf8')).toContain('redirect URI changed');
    await expectNoLeaks(callback);
  });

  it('истёкший access token обновляется по refresh без нового входа', async () => {
    const callback = await login();
    fixture.expireAccessTokens();

    const connection = await connect();
    expect((await connection.listTools()).map((tool) => tool.name)).toEqual(['oauth-ping']);
    expect(fixture.seen.refreshGrants).toBe(1);
    expect(fixture.seen.authorizations).toBe(1);

    const stored = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      tokens?: { access_token?: string; refresh_token?: string };
    };
    expect(stored.tokens?.access_token).toBe('fixture-access-token-2');
    expect(stored.tokens?.refresh_token).toBe('fixture-refresh-token-2');
    await expectNoLeaks(callback);
  });

  it('отозванный refresh даёт auth-required без токенов и client_secret в ошибке и журнале', async () => {
    const callback = await login();
    fixture.expireAccessTokens();
    fixture.revokeRefreshTokens();

    const error = await McpConnection.connect(record, {
      authProvider: oauth.authProvider(record),
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpConnectionError);
    expect((error as McpConnectionError).code).toBe('auth-required');
    expect((error as Error).message).toContain(MCP_AUTH_REQUIRED_MESSAGE);
    expect(fixture.seen.refreshGrants).toBe(0);
    await expectNoLeaks(callback, String(error));
  });

  it('битый OAuth URL не цитирует возможный секрет в ошибке', async () => {
    const invalid: McpServerRecord = {
      ...record,
      transport: {
        kind: 'http',
        url: `not a url?access_token=${OAUTH_FIXTURE_SECRETS.accessToken}`,
        headers: {},
      },
    };

    const error = await oauth.startLogin(invalid).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(OAUTH_FIXTURE_SECRETS.accessToken);
    expect(String(error)).not.toContain('access_token');
  });

  it('ручные client_id и client_secret хранятся в том же секрете и не требуют DCR', async () => {
    fixture.registerManualClient([`${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`]);
    await saveMcpOAuthClient(
      record.id,
      'fixture-client',
      OAUTH_FIXTURE_SECRETS.clientSecret,
      `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    );

    const callback = await login();
    expect(fixture.seen.registrations).toBe(0);
    const connection = await connect();
    expect((await connection.listTools()).map((tool) => tool.name)).toEqual(['oauth-ping']);
    const stored = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      clientInformation?: { client_id?: string; client_secret?: string };
      clientRegistration?: { source?: string; redirectUri?: string };
    };
    expect(stored.clientInformation).toEqual({
      client_id: 'fixture-client',
      client_secret: OAUTH_FIXTURE_SECRETS.clientSecret,
    });
    expect(stored.clientRegistration?.source).toBe('manual');
    await expectNoLeaks(callback);
  });

  it('смена порта сохраняет ручной client_id и строит authorization URL с новым redirect_uri', async () => {
    fixture.registerManualClient([`${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`]);
    await saveMcpOAuthClient(
      record.id,
      'fixture-client',
      OAUTH_FIXTURE_SECRETS.clientSecret,
      `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    );
    const callback = await login();
    const before = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      clientInformation?: unknown;
      tokens?: unknown;
    };

    await changeCallbackPort();
    const authorization = new URL(await oauth.startLogin(record));
    expect(authorization.searchParams.get('client_id')).toBe('fixture-client');
    expect(authorization.searchParams.get('redirect_uri')).toBe(
      `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    );
    const after = JSON.parse((await readMcpSecret('mcp-oauth:oauth-fixture')) ?? '{}') as {
      clientInformation?: unknown;
      clientRegistration?: { source?: string; redirectUri?: string };
      tokens?: unknown;
    };
    expect(after.clientInformation).toEqual(before.clientInformation);
    expect(after.tokens).toEqual(before.tokens);
    expect(after.clientRegistration).toEqual({
      source: 'manual',
      redirectUri: `${hooks.origin()}${MCP_OAUTH_CALLBACK_PATH}`,
    });
    expect(fixture.seen.registrations).toBe(0);
    expect(await readFile(logFile, 'utf8')).toContain('redirect URI changed');
    await expectNoLeaks(callback);
  });
});
