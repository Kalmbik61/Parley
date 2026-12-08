/** Реестр: запись и чтение, конкурентные обновления, права 0600, битый файл — ошибка без перезаписи (приёмка T1.2). */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpRegistryError, readRegistry, registryPath, updateRegistry } from './store.js';
import { fingerprint } from './fingerprint.js';
import type { McpServerRecord } from './types.js';

let root = '';
let home = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-mcp-registry-'));
  home = path.join(root, 'home');
  vi.stubEnv('PARLEY_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const record = (id: string, extra: Partial<McpServerRecord> = {}): McpServerRecord => {
  const transport: McpServerRecord['transport'] = { kind: 'stdio', command: `/usr/bin/${id}`, args: [], env: {} };
  return {
    id,
    title: id,
    transport,
    auth: 'none',
    scope: 'session',
    enabled: true,
    projects: [],
    policy: 'ask',
    sampling: 'ask',
    timeoutSec: 600,
    fingerprint: fingerprint(transport),
    ...extra,
  };
};

describe('readRegistry', () => {
  it('файла нет — пустой реестр', async () => {
    expect(await readRegistry()).toEqual([]);
  });

  it('пишет в <дом>/mcp/registry.json и читает обратно', async () => {
    const added = await updateRegistry(() => [record('linear')]);
    expect(registryPath()).toBe(path.join(home, 'mcp', 'registry.json'));
    expect(await readRegistry()).toEqual(added);
  });

  it('значения-ссылки на секреты переживают запись и чтение', async () => {
    const withSecret = record('github', {
      transport: { kind: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: { secret: 'mcp:github:Authorization' } } },
      auth: 'headers',
      scope: 'shared',
    });
    await updateRegistry(() => [withSecret]);
    expect(await readRegistry()).toEqual([withSecret]);
  });

  it('файл создаётся с правами 0600', async () => {
    await updateRegistry(() => [record('srv')]);
    const mode = (await stat(registryPath())).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe('updateRegistry', () => {
  it('конкурентные обновления не теряют записей', async () => {
    const total = 12;
    await Promise.all(
      Array.from({ length: total }, (_, index) => updateRegistry((servers) => [...servers, record(`srv-${index}`)])),
    );
    const servers = await readRegistry();
    expect(servers).toHaveLength(total);
    expect(new Set(servers.map((server) => server.id)).size).toBe(total);
  });

  it('fn получает текущее содержимое и может изменять его', async () => {
    await updateRegistry(() => [record('one'), record('two')]);
    const after = await updateRegistry((servers) => servers.filter((server) => server.id !== 'two').map((server) => ({ ...server, enabled: false })));
    expect(after).toEqual([{ ...record('one'), enabled: false }]);
    expect(await readRegistry()).toEqual(after);
  });

  it('осиротевший замок мёртвого процесса перехватывается', async () => {
    await mkdir(path.join(home, 'mcp'), { recursive: true });
    await writeFile(path.join(home, 'mcp', 'registry.lock'), '999999\n', 'utf8');
    await expect(updateRegistry(() => [record('srv')])).resolves.toHaveLength(1);
  });

  it('результат fn не по схеме — ошибка, файл не меняется', async () => {
    await updateRegistry(() => [record('one')]);
    const before = await readFile(registryPath(), 'utf8');
    const broken = { ...record('one'), id: 'НЕ-slug' };
    await expect(updateRegistry(() => [broken])).rejects.toThrow(McpRegistryError);
    expect(await readFile(registryPath(), 'utf8')).toBe(before);
  });

  it('дубликаты id в результате fn — ошибка', async () => {
    await expect(updateRegistry(() => [record('one'), record('one')])).rejects.toThrow(/duplicate/i);
  });
});

describe('повреждённый файл', () => {
  it('битый JSON — ошибка с путём, файл остаётся нетронутым', async () => {
    await mkdir(path.dirname(registryPath()), { recursive: true });
    const garbage = '{"version": 1, "servers": [ { broken';
    await writeFile(registryPath(), garbage, 'utf8');
    await expect(readRegistry()).rejects.toThrow(registryPath());
    await expect(updateRegistry((servers) => servers)).rejects.toThrow(McpRegistryError);
    expect(await readFile(registryPath(), 'utf8')).toBe(garbage);
  });

  it('запись не по схеме — ошибка с путём, без перезаписи', async () => {
    await mkdir(path.dirname(registryPath()), { recursive: true });
    const file = '{"version":1,"servers":[{"id":"ok","title":"Ok"}]}';
    await writeFile(registryPath(), file, 'utf8');
    await expect(readRegistry()).rejects.toThrow(registryPath());
    expect(await readFile(registryPath(), 'utf8')).toBe(file);
  });

  it('дубликаты id в файле — ошибка', async () => {
    await mkdir(path.dirname(registryPath()), { recursive: true });
    const a = record('one');
    const file = JSON.stringify({ version: 1, servers: [a, a] });
    await writeFile(registryPath(), file, 'utf8');
    await expect(readRegistry()).rejects.toThrow(/duplicate/i);
  });

  it('policy.others: "ask" читается, список без поля остаётся списком', async () => {
    await mkdir(path.dirname(registryPath()), { recursive: true });
    const withOthers = record('one', { policy: { allow: ['a'], others: 'ask' } });
    const plain = record('two', { policy: { allow: ['b'] } });
    await writeFile(registryPath(), JSON.stringify({ version: 1, servers: [withOthers, plain] }), 'utf8');
    const read = await readRegistry();
    expect(read.map(({ policy }) => policy)).toEqual([{ allow: ['a'], others: 'ask' }, { allow: ['b'] }]);
  });

  it('policy.others неверного значения — ошибка с путём', async () => {
    await mkdir(path.dirname(registryPath()), { recursive: true });
    const bad = record('one', { policy: { allow: ['a'], others: 'x' as 'ask' } });
    await writeFile(registryPath(), JSON.stringify({ version: 1, servers: [bad] }), 'utf8');
    const error = await readRegistry().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpRegistryError);
    expect(String((error as Error).message)).toContain(registryPath());
    expect(String((error as Error).message)).toContain('policy.others');
  });
});
