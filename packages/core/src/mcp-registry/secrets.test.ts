/** Только вымышленные секреты и временный дом Parley. */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSecret,
  listMcpSecretIds,
  readMcpSecret,
  readRegistry,
  registryPath,
  removeRecord,
  removeRecordSecrets,
  resolveValues,
  updateRegistry,
  writeMcpSecret,
  writeRecordSecret,
  writeSecret,
  type McpServerRecord,
  type McpTransport,
} from '../index.js';

let root = '';
let home = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-mcp-secrets-'));
  home = path.join(root, 'home');
  vi.stubEnv('PARLEY_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const record = (id: string, transport?: McpTransport): McpServerRecord => ({
  id,
  title: id,
  transport: transport ?? { kind: 'stdio', command: `/usr/bin/${id}`, args: [], env: {} },
  auth: 'none',
  scope: transport?.kind === 'http' || transport?.kind === 'sse' ? 'shared' : 'session',
  enabled: true,
  projects: [],
  policy: 'ask',
  sampling: 'ask',
  timeoutSec: 600,
  fingerprint: '0'.repeat(64),
});

describe('секреты MCP-записей', () => {
  it('writeRecordSecret сохраняет в registry.json ссылку, а не значение, и оставляет файлу секретов 0600', async () => {
    const value = 'fictional-registry-secret-7f3a';
    const reference = await writeRecordSecret('github', 'TOKEN', value);
    const server = record('github', {
      kind: 'stdio',
      command: '/usr/bin/github',
      args: [],
      env: { TOKEN: reference },
    });
    await updateRegistry(() => [server]);

    const registryText = await readFile(registryPath(), 'utf8');
    expect(registryText).not.toContain(value);
    expect(registryText).toContain('mcp:github:TOKEN');
    expect(await readMcpSecret('mcp:github:TOKEN')).toBe(value);
    expect((await stat(path.join(home, 'secrets.json'))).mode & 0o777).toBe(0o600);
  });

  it('resolveValues сохраняет Bearer с пробелом и открытые значения env', async () => {
    const value = 'Bearer abc.def';
    const reference = await writeRecordSecret('linear', 'API_KEY', value);
    const server = record('linear', {
      kind: 'stdio',
      command: '/usr/bin/linear',
      args: [],
      env: { API_KEY: reference, REGION: 'eu' },
    });

    await expect(resolveValues(server)).resolves.toEqual({ API_KEY: value, REGION: 'eu' });
  });

  it('resolveValues сохраняет токен длиной 4000 символов без обрезки', async () => {
    const value = 'a'.repeat(4000);
    const reference = await writeRecordSecret('linear', 'API_KEY', value);
    const server = record('linear', {
      kind: 'stdio',
      command: '/usr/bin/linear',
      args: [],
      env: { API_KEY: reference },
    });

    await expect(resolveValues(server)).resolves.toEqual({ API_KEY: value });
  });

  it('пустое MCP-значение отклоняется ошибкой без подстановки значения в сообщение', async () => {
    const error = await writeRecordSecret('linear', 'API_KEY', '').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('MCP secret must not be empty, contain NUL characters, or exceed 64 KiB');
  });

  it('MCP-значение принимает 64 КиБ, а NUL и превышение отклоняет без раскрытия', async () => {
    const maximum = 'a'.repeat(64 * 1024);
    await writeMcpSecret('mcp:linear:API_KEY', maximum);
    expect(await readMcpSecret('mcp:linear:API_KEY')).toBe(maximum);

    for (const value of ['invalid\0value', 'a'.repeat(64 * 1024 + 1)]) {
      const error = await writeRecordSecret('linear', 'API_KEY', value).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('MCP secret must not be empty, contain NUL characters, or exceed 64 KiB');
      expect((error as Error).message).not.toContain(value);
    }
  });

  it.each(['http', 'sse'] as const)('resolveValues подставляет секреты в headers транспорта %s', async (kind) => {
    const value = `fictional-${kind}-header-secret-42ce`;
    const reference = await writeRecordSecret('notion', 'Authorization', value);
    const server = record('notion', {
      kind,
      url: 'https://example.test/mcp',
      headers: { Authorization: reference, Accept: 'application/json' },
    });

    await expect(resolveValues(server)).resolves.toEqual({ Authorization: value, Accept: 'application/json' });
  });

  it('ошибка называет ключ без секрета и не содержит значений', async () => {
    const value = 'fictional-must-not-leak-581e';
    await writeRecordSecret('github', 'TOKEN', value);
    const missing = record('github', {
      kind: 'stdio',
      command: '/usr/bin/github',
      args: [],
      env: { TOKEN: { secret: 'mcp:github:TOKEN' }, MISSING_KEY: { secret: 'mcp:github:MISSING_KEY' } },
    });

    const error = await resolveValues(missing).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('MISSING_KEY');
    expect((error as Error).message).not.toContain(value);
  });

  it('ссылка на секрет другой записи не раскрывается и не попадает в ошибку', async () => {
    const value = 'fictional-cross-server-secret-6a20';
    await writeMcpSecret('mcp:other:TOKEN', value);
    const server = record('github', {
      kind: 'stdio',
      command: '/usr/bin/github',
      args: [],
      env: { TOKEN: { secret: 'mcp:other:TOKEN' } },
    });

    const error = await resolveValues(server).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('TOKEN');
    expect((error as Error).message).not.toContain(value);
  });

  it('MCP id работают с записью, чтением, очисткой и списком секретов', async () => {
    await writeMcpSecret('mcp:github:TOKEN', 'fictional-direct-secret-130a');
    await writeMcpSecret('mcp-oauth:github', 'fictional-oauth-secret-130b');
    await writeSecret('custom:custom-a', 'fictional-custom-secret-130c');
    expect((await listMcpSecretIds()).sort()).toEqual(['mcp-oauth:github', 'mcp:github:TOKEN']);
    expect(await readMcpSecret('mcp-oauth:github')).toBe('fictional-oauth-secret-130b');

    await clearSecret('mcp:github:TOKEN');
    expect(await readMcpSecret('mcp:github:TOKEN')).toBeNull();
    expect(await listMcpSecretIds()).toEqual(['mcp-oauth:github']);
  });

  it('removeRecordSecrets удаляет env/headers и OAuth только своей записи', async () => {
    await writeRecordSecret('github', 'TOKEN', 'fictional-remove-secret-a');
    await writeMcpSecret('mcp-oauth:github', 'fictional-remove-oauth-a');
    await writeRecordSecret('linear', 'TOKEN', 'fictional-remove-secret-b');
    await writeMcpSecret('mcp-oauth:linear', 'fictional-remove-oauth-b');

    await removeRecordSecrets('github');

    expect(await listMcpSecretIds()).toEqual(['mcp:linear:TOKEN', 'mcp-oauth:linear']);
  });

  it('removeRecord удаляет запись через updateRegistry вместе с её секретами', async () => {
    const githubSecret = await writeRecordSecret('github', 'TOKEN', 'fictional-delete-record-a');
    const linearSecret = await writeRecordSecret('linear', 'TOKEN', 'fictional-delete-record-b');
    await writeMcpSecret('mcp-oauth:github', 'fictional-delete-oauth-a');
    await updateRegistry(() => [
      record('github', { kind: 'stdio', command: '/usr/bin/github', args: [], env: { TOKEN: githubSecret } }),
      record('linear', { kind: 'stdio', command: '/usr/bin/linear', args: [], env: { TOKEN: linearSecret } }),
    ]);

    await removeRecord('github');

    expect((await readRegistry()).map((server) => server.id)).toEqual(['linear']);
    expect(await listMcpSecretIds()).toEqual(['mcp:linear:TOKEN']);
  });
});
