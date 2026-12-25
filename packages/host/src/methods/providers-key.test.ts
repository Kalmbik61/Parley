import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as core from '@parley/core';
import type { Result } from '@parley/protocol';
import { connectRaw, hello, removeHome, tempHome, waitConnected } from '../../test/helpers.js';
import type { RawMessage, TestClient } from '../../test/helpers.js';
import { startHost } from '../host.js';
import type { HostOptions, RunningHost } from '../host.js';
import { hostPaths } from '../paths.js';
import { createProvidersList } from './providers.js';

let host: RunningHost | undefined;
let home: string;
let clients: TestClient[] = [];
let nextId = 1000;
const previousBinary = process.env['PARLEY_CLAUDE_BIN'];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients) client.close();
  clients = [];
  await host?.context.shutdown('test-cleanup');
  host = undefined;
  if (home) await removeHome(home);
  if (previousBinary === undefined) delete process.env['PARLEY_CLAUDE_BIN'];
  else process.env['PARLEY_CLAUDE_BIN'] = previousBinary;
});

async function connect(): Promise<{ client: TestClient; greeting: RawMessage }> {
  const client = connectRaw(hostPaths(home).socket);
  clients.push(client);
  await waitConnected(client.socket);
  const greeting = await hello(client, await readFile(hostPaths(home).token, 'utf8'));
  return { client, greeting };
}

async function boot(options: {
  cli?: boolean;
  version?: () => string | null;
  providersJson?: unknown;
  limits?: HostOptions['limits'];
  glmCheck?: HostOptions['glmCheck'];
} = {}) {
  home = await tempHome();
  const binary = path.join(home, 'claude-stub');
  if (options.cli !== false) {
    await writeFile(binary, '#!/bin/sh\n', 'utf8');
    await chmod(binary, 0o755);
  }
  process.env['PARLEY_CLAUDE_BIN'] = binary;
  if (options.providersJson !== undefined) {
    await writeFile(path.join(home, 'providers.json'), JSON.stringify(options.providersJson));
  }
  host = await startHost({
    home,
    probeVersion: async () => options.version?.() ?? '2.1.287',
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.glmCheck === undefined ? {} : { glmCheck: options.glmCheck }),
  });
  return connect();
}

async function rpc(client: TestClient, method: string, params: unknown = {}): Promise<RawMessage[]> {
  const id = nextId++;
  client.send({ id, method, params });
  const seen: RawMessage[] = [];
  for (;;) {
    const message = await client.next();
    seen.push(message);
    if (message.id === id) return seen;
  }
}

async function glm(client: TestClient) {
  const seen = await rpc(client, 'providers.list');
  const result = seen.at(-1)?.result as Result<'providers.list'>;
  return result.providers.find((provider) => provider.id === 'glm');
}

describe('providers.check over RPC', () => {
  const message = (): Response => new Response(JSON.stringify({ type: 'message', content: [] }), { status: 200 });

  it('объявлен в hello; без ключа — null без сети; с ключом — тестовое сообщение, исход в списке и событие', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => message());
    const { client, greeting } = await boot({ glmCheck: { fetch } });
    expect((greeting.result as Result<'hello'>).methods).toContain('providers.check');
    expect((await rpc(client, 'providers.check', { provider: 'glm' })).at(-1)?.result).toEqual({ check: null });
    expect(fetch).not.toHaveBeenCalled();
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'synthetic-check-key' });
    // Проверки ещё не было — исход неизвестен.
    expect(await glm(client)).toMatchObject({ available: true, check: null });
    const seen = await rpc(client, 'providers.check', { provider: 'glm' });
    expect(seen.at(-1)?.result).toMatchObject({ check: { state: 'ok' } });
    expect(seen).toContainEqual({ event: 'providers.changed', data: { provider: 'glm' } });
    expect(await glm(client)).toMatchObject({ available: true, check: { state: 'ok' } });
    expect(fetch).toHaveBeenCalledTimes(1);
    // Новый ключ — прежний исход про него ничего не говорит.
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'synthetic-check-key-2' });
    expect(await glm(client)).toMatchObject({ check: null });
    // Remove уносит и файл исхода: отпечаток не переживает ключ.
    await rpc(client, 'providers.check', { provider: 'glm' });
    await readFile(path.join(home, 'glm-check.json'), 'utf8');
    await rpc(client, 'providers.clearKey', { provider: 'glm' });
    await expect(readFile(path.join(home, 'glm-check.json'), 'utf8')).rejects.toThrow();
    const log = await readFile(hostPaths(home).log, 'utf8');
    expect(log).not.toContain('synthetic-check-key');
  });

  it('отвергнутый ключ: причина и код в ответе и в списке, текста Z.ai нет', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      new Response(JSON.stringify({ error: { code: '1000', message: 'upstream synthetic-bad-key' } }), { status: 401 }));
    const { client } = await boot({ glmCheck: { fetch } });
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'synthetic-bad-key' });
    const reply = (await rpc(client, 'providers.check', { provider: 'glm' })).at(-1)?.result as Result<'providers.check'>;
    expect(reply.check).toMatchObject({ state: 'failed', reason: 'authentication', httpStatus: 401, code: '1000' });
    expect(JSON.stringify(reply)).not.toContain('upstream');
    expect(await glm(client)).toMatchObject({ check: { state: 'failed', reason: 'authentication' } });
  });

  it('версия CLI проверку ключа не отменяет (m-14808)', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}', { status: 200 }));
    const { client } = await boot({ version: () => '2.1.200', glmCheck: { fetch } });
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'synthetic-old-cli' });
    await rpc(client, 'providers.check', { provider: 'glm' });
    expect(fetch).toHaveBeenCalled();
  });

  it('провайдер, который ключ не хранит, — bad_request', async () => {
    const { client } = await boot();
    expect((await rpc(client, 'providers.check', { provider: 'claude' })).at(-1)?.error).toMatchObject({ code: 'bad_request' });
  });
});

describe('токен агентов Claude (12.11): providers.setAgentToken и providers.clearAgentToken', () => {
  const TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;
  const claude = async (client: TestClient) => {
    const result = (await rpc(client, 'providers.list')).at(-1)?.result as Result<'providers.list'>;
    expect(JSON.stringify(result)).not.toContain('sk-ant-oat');
    return result.providers;
  };

  it('записать можно, прочитать обратно нельзя: в списке только дата, событие — без токена, в журнале хоста его нет', async () => {
    const { client, greeting } = await boot();
    expect((greeting.result as Result<'hello'>).methods).toEqual(expect.arrayContaining(['providers.setAgentToken', 'providers.clearAgentToken']));
    expect((await claude(client)).find(row => row.id === 'claude')).toMatchObject({ agentToken: null });
    // Терминал разорвал строку при копировании.
    const seen = await rpc(client, 'providers.setAgentToken', { provider: 'claude', token: ` ${TOKEN.slice(0, 50)}\n  ${TOKEN.slice(50)}\n` });
    expect(seen.at(-1)?.result).toEqual({ ok: true, savedAt: expect.stringMatching(/^\d{4}-/) });
    expect(seen).toContainEqual({ event: 'providers.changed', data: { provider: 'claude' } });
    expect(JSON.stringify(seen)).not.toContain('sk-ant-oat');
    const rows = await claude(client);
    expect(rows.find(row => row.id === 'claude')).toMatchObject({ agentToken: { savedAt: expect.any(String) } });
    expect(rows.filter(row => 'agentToken' in row).map(row => row.id)).toEqual(['claude']);
    expect(await core.readClaudeToken()).toBe(TOKEN);
    expect((await rpc(client, 'providers.clearAgentToken', { provider: 'claude' })).at(-1)?.result).toEqual({ ok: true });
    expect((await claude(client)).find(row => row.id === 'claude')).toMatchObject({ agentToken: null });
    expect(await readFile(hostPaths(home).log, 'utf8')).not.toContain('sk-ant-oat');
  });

  it.each([['sk-ant-api03-fake-key-value', 'api-key'], ['not a token', 'format']])('%s — отказ с причиной %s, прежний токен остаётся', async (token, problem) => {
    const { client } = await boot();
    await rpc(client, 'providers.setAgentToken', { provider: 'claude', token: TOKEN });
    const reply = (await rpc(client, 'providers.setAgentToken', { provider: 'claude', token })).at(-1);
    expect(reply?.result).toEqual({ ok: false, problem });
    expect(await core.readClaudeToken()).toBe(TOKEN);
    expect((await rpc(client, 'providers.setAgentToken', { provider: 'glm', token: TOKEN })).at(-1)?.error).toMatchObject({ code: 'bad_request' });
  });
});

describe('provider readiness and key mutations over RPC', () => {
  it.each([false, true])('CLI present=%s: no key and saved key report coherent readiness', async (cli) => {
    const { client } = await boot({ cli });
    expect(await glm(client)).toMatchObject({
      available: false, needs: cli ? 'key' : 'cli', keyHint: null, family: 'claude',
    });
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'fake-ready-1234' });
    expect(await glm(client)).toMatchObject({
      available: cli, needs: cli ? null : 'cli', keyHint: '••••1234', family: 'claude', limits: null,
    });
  });

  it('manual refresh advertises its method, returns Z.ai provenance, and key removal clears it immediately', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({
      success: true, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 42 }] },
    })));
    const { client, greeting } = await boot({ limits: { fetch } });
    expect((greeting.result as Result<'hello'>).methods).toContain('providers.refreshLimits');
    expect(fetch).not.toHaveBeenCalled();
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'synthetic-quota-key' });
    const refreshed = await rpc(client, 'providers.refreshLimits');
    expect(refreshed.at(-1)?.result).toEqual({ ok: true });
    expect(await glm(client)).toMatchObject({ limits: { source: 'zai', fiveHour: { usedPercent: 42, resetsAt: null }, week: null } });
    const removed = await rpc(client, 'providers.clearKey', { provider: 'glm' });
    expect(removed).toContainEqual({ event: 'providers.limitsChanged', data: { id: 'glm', limits: null } });
    expect(await glm(client)).toMatchObject({ limits: null, keyHint: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    const log = await readFile(hostPaths(home).log, 'utf8');
    expect(log).not.toContain('synthetic-quota-key');
  });

  it('Check again sees an updated CLI version without restarting the host', async () => {
    let version = '2.1.286';
    const { client } = await boot({ version: () => version });
    await rpc(client, 'providers.setKey', { provider: 'glm', key: 'fake-update-2345' });
    expect(await glm(client)).toMatchObject({ available: true, needs: null, version });
    version = '2.1.287';
    const seen = await rpc(client, 'providers.list');
    const result = seen.at(-1)?.result as Result<'providers.list'>;
    expect(result.providers.find((provider) => provider.id === 'glm')).toMatchObject({ available: true, needs: null, version });
    expect(result.providers.find((provider) => provider.id === 'claude')?.version).toBe(version);
  });

  it('hello advertises both mutations; set, replace and clear broadcast to both clients with only hints in replies', async () => {
    const { client, greeting } = await boot();
    expect((greeting.result as Result<'hello'>).methods).toEqual(expect.arrayContaining(['providers.setKey', 'providers.clearKey']));
    const { client: second } = await connect();
    const mutations = [
      { method: 'providers.setKey', params: { provider: 'glm', key: '  fake-first-1234  ' }, result: { keyHint: '••••1234' } },
      { method: 'providers.setKey', params: { provider: 'glm', key: 'tiny' }, result: { keyHint: '••••' } },
      { method: 'providers.setKey', params: { provider: 'glm', key: ` ${'x'.repeat(512)} ` }, result: { keyHint: '••••xxxx' } },
      { method: 'providers.clearKey', params: { provider: 'glm' }, result: { ok: true } },
    ];
    for (const mutation of mutations) {
      const seen = await rpc(client, mutation.method, mutation.params);
      expect(seen.at(-1)?.result).toEqual(mutation.result);
      expect(seen.filter((message) => message.event === 'providers.changed')).toEqual([
        { event: 'providers.changed', data: { provider: 'glm' } },
      ]);
      expect(await second.next()).toEqual({ event: 'providers.changed', data: { provider: 'glm' } });
    }
    expect(await glm(client)).toMatchObject({ available: false, needs: 'key', keyHint: null });
    const log = await readFile(hostPaths(home).log, 'utf8');
    for (const mutation of mutations) {
      if ('key' in mutation.params) expect(log).not.toContain(mutation.params.key.trim());
    }
  });

  it('unknown and non-secret providers, malformed keys and types return bad_request without secrets or change events', async () => {
    const { client } = await boot();
    const invalid = ['', ' ', 'fake key', 'fake\nkey', 'x'.repeat(513), 'fake\u200Bkey'];
    const requests = [
      ...invalid.map((key) => ({ method: 'providers.setKey', params: { provider: 'glm', key } })),
      { method: 'providers.setKey', params: { provider: 'glm', key: { secret: 'object-secret-9999' } } },
      { method: 'providers.setKey', params: { provider: 'missing', key: 'unknown-secret-9999' } },
      { method: 'providers.setKey', params: { provider: 'claude', key: 'claude-secret-9999' } },
      { method: 'providers.clearKey', params: { provider: 'missing' } },
      { method: 'providers.clearKey', params: { provider: 'codex' } },
    ];
    for (const request of requests) {
      const seen = await rpc(client, request.method, request.params);
      expect(seen.at(-1)?.error?.code).toBe('bad_request');
      expect(seen.some((message) => message.event === 'providers.changed')).toBe(false);
      const key = 'key' in request.params ? request.params.key : null;
      if (typeof key === 'string' && key.trim()) expect(JSON.stringify(seen)).not.toContain(key);
      expect(JSON.stringify(seen)).not.toContain('object-secret-9999');
    }
    expect(await glm(client)).toMatchObject({ keyHint: null });
    const log = await readFile(hostPaths(home).log, 'utf8');
    expect(log).not.toContain('secret-9999');
    expect(log).not.toContain('fake key');
  });

  it('secret storage filesystem failures return generic errors and emit no change event', async () => {
    const { client } = await boot();
    await mkdir(path.join(home, 'secrets.json'));
    const seen = await rpc(client, 'providers.setKey', { provider: 'glm', key: 'filesystem-secret-1234' });
    expect(seen.at(-1)?.error).toEqual({ code: 'internal', message: 'Unable to save provider key' });
    expect(seen.some((message) => message.event === 'providers.changed')).toBe(false);
    expect(await readFile(hostPaths(home).log, 'utf8')).not.toContain('filesystem-secret-1234');
    await rm(path.join(home, 'secrets.json'), { recursive: true });
  });

  it('custom GLM command stays unavailable without pretending its secret is missing', async () => {
    const { client } = await boot({ providersJson: { glm: { command: 'unsupported-cli' } } });
    expect(await glm(client)).toMatchObject({ available: false, needs: null, family: 'claude' });
  });

  it('one list read supplies both hint and readiness, even if the key changes on another read', async () => {
    await boot();
    const read = vi.spyOn(core, 'readSecret').mockResolvedValueOnce('snapshot-secret-1234').mockResolvedValue(null);
    const version = { ready: Promise.resolve(), get: () => '2.1.287', fresh: async () => '2.1.287' };
    const result = await createProvidersList(version)({}, {} as never);
    expect(result.providers.find((provider) => provider.id === 'glm')).toMatchObject({
      available: true, needs: null, keyHint: '••••1234',
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
