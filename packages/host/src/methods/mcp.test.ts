/**
 * Метод хоста `mcp.discover` (план 2026-12-04, §4.6, задача T3.7): сводка поиска серверов у
 * провайдеров. Проверка приёмаки ответа: значений `env` и `headers` из фикстур в нём нет. Дом и
 * окружение подменяются — настоящий `~` тестом не читается.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QWEN_SYSTEM_SETTINGS_ENV, readMcpSecret, readRegistry, updateRegistry } from '@parley/core';
import type { RequestInfo } from '../context.js';
import { HostError } from '../errors.js';
import { createMcpHandlers } from './mcp.js';

let root = '';
let home = '';
let project = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-method-')));
  home = path.join(root, 'home');
  project = path.join(root, 'project');
  vi.stubEnv('PARLEY_HOME', home);
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  // Claude-конфиг пользователя и проектный `.mcp.json`: значения секретов рядом с битыми и целыми записями.
  await writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        parley: { command: 'node', args: ['/usr/local/lib/parley-mcp.js'] },
        shared: { command: 'npx', args: ['-y', 'shared-mcp'], env: { SHARED_TOKEN: 'home-secret-value' } },
      },
    }),
  );
  await writeFile(
    path.join(project, '.mcp.json'),
    JSON.stringify({
      mcpServers: { project: { type: 'http', url: 'https://mcp.example.invalid/p', headers: { 'X-Api-Key': 'project-secret-value' } } },
    }),
  );
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(
    path.join(home, '.codex', 'config.toml'),
    ['[mcp_servers.shared]', 'command = "npx"', 'args = ["-y", "shared-mcp"]', ''].join('\n'),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const request = {} as RequestInfo;

function handlers() {
  return createMcpHandlers({ userHome: () => home, env: { [QWEN_SYSTEM_SETTINGS_ENV]: path.join(root, 'none.json') } }).mcpDiscover;
}

describe('mcp.discover', () => {
  it('отдаёт строки сводки и диагностики пользователя без project', async () => {
    const result = await handlers()({}, request);
    expect(result.diagnostics).toEqual([]);
    expect(result.rows.map((row) => row.title)).toEqual(['shared']);
    expect(result.rows[0]).toMatchObject({
      title: 'shared',
      transport: { kind: 'stdio', command: 'npx', args: ['-y', 'shared-mcp'], env: {} },
      inRegistry: null,
    });
    expect(result.rows[0]!.sources.map((source) => source.provider)).toEqual(['claude', 'codex']);
  });

  it('с project к пользовательским находкам добавляется проектный слой', async () => {
    const result = await handlers()({ project }, request);
    expect(result.rows.map((row) => row.title).sort()).toEqual(['project', 'shared']);
    const scoped = result.rows.find((row) => row.title === 'project')!;
    expect(scoped.sources[0]).toMatchObject({ scope: 'project', file: path.join(project, '.mcp.json') });
  });

  it('в ответе метода нет значений env и headers из фикстур', async () => {
    const result = await handlers()({ project }, request);
    const dump = JSON.stringify(result);
    expect(dump).not.toContain('home-secret-value');
    expect(dump).not.toContain('project-secret-value');
    // Имена ключей остаются: перенос (T4.1) по ним спрашивает значение.
    expect(dump).toContain('SHARED_TOKEN');
    expect(dump).toContain('X-Api-Key');
  });

  it('относительный project — bad_request, конфиги не читаются', async () => {
    const error = await handlers()({ project: 'relative/dir' }, request).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).code).toBe('bad_request');
  });
});

describe('реестр MCP в настройках', () => {
  const fixture = fileURLToPath(new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url));
  const record = (value: string) => ({
    id: 'manual',
    title: 'Ручная запись MCP',
    transport: { kind: 'stdio' as const, command: process.execPath, args: [fixture], env: { TOKEN: value } },
  });

  it('проверяет и сохраняет новую запись, скрывает значения и оставляет прежний секрет при пустом вводе', async () => {
    const secrets = 'fixture-token-original';
    const methods = createMcpHandlers({ userHome: () => home });
    await expect(methods.mcpSave({ record: record(secrets), create: true }, request)).resolves.toMatchObject({ status: 'ok', tools: 1 });
    const listed = await methods.mcpList({}, request);
    expect(listed.records[0]).toMatchObject({
      id: 'manual', transport: { env: { TOKEN: 'set' } }, check: { status: 'ok', tools: 1 },
    });
    expect(JSON.stringify(listed)).not.toContain(secrets);
    expect(JSON.stringify(listed)).not.toContain('mcp:manual:TOKEN');
    expect((await readRegistry())[0]?.transport).toMatchObject({ env: { TOKEN: { secret: 'mcp:manual:TOKEN' } } });
    await expect(methods.mcpSave({ record: { ...record(''), title: 'Новое имя' }, create: false }, request)).resolves.toMatchObject({ status: 'ok' });
    expect(await readMcpSecret('mcp:manual:TOKEN')).toBe(secrets);
    await expect(methods.mcpSave({ record: record('fixture-token-replacement'), create: false }, request)).resolves.toMatchObject({ status: 'ok' });
    expect(await readMcpSecret('mcp:manual:TOKEN')).toBe('fixture-token-replacement');
  });

  it('ошибка проверки не перезаписывает сохранённую запись или секрет', async () => {
    const methods = createMcpHandlers({ userHome: () => home });
    await methods.mcpSave({ record: record('fixture-original-value'), create: true }, request);
    const draft = record('fixture-new-value');
    draft.transport.args = [path.join(home, 'missing.mjs')];
    await expect(methods.mcpSave({ record: draft, create: false }, request)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readMcpSecret('mcp:manual:TOKEN')).toBe('fixture-original-value');
    expect((await readRegistry())[0]?.transport).toMatchObject({ args: [fixture] });
  });

  it('проверяет по id, отключает без повторного подключения и удаляет запись с секретом', async () => {
    const methods = createMcpHandlers({ userHome: () => home });
    await methods.mcpSave({ record: record('fixture-secret'), create: true }, request);
    await expect(methods.mcpProbe({ id: 'manual' }, request)).resolves.toMatchObject({ status: 'ok' });
    await methods.mcpSetEnabled({ id: 'manual', enabled: false }, request);
    expect((await methods.mcpList({}, request)).records[0]?.enabled).toBe(false);
    await methods.mcpRemove({ id: 'manual' }, request);
    expect(await methods.mcpList({}, request)).toEqual({ records: [] });
    expect(await readMcpSecret('mcp:manual:TOKEN')).toBeNull();
  });

  it('не отдаёт ранее сохранённый открытый заголовок и передаёт существующую OAuth-запись сервису входа', async () => {
    const old = {
      id: 'oauth', title: 'OAuth', fingerprint: '0'.repeat(64), auth: 'oauth', scope: 'shared', enabled: true,
      projects: [], policy: 'ask', sampling: 'ask', timeoutSec: 600,
      transport: { kind: 'http', url: 'https://mcp.example.invalid/', headers: { Authorization: 'fixture-old-header' } },
    } as const;
    await updateRegistry(() => [{ ...old, projects: [] }]);
    const startLogin = vi.fn(async () => 'https://login.example.invalid/authorize');
    const methods = createMcpHandlers({ userHome: () => home, startLogin });
    expect((await methods.mcpList({}, request)).records[0]?.transport).toEqual({ ...old.transport, headers: { Authorization: 'set' } });
    await expect(methods.mcpSignIn({ id: 'oauth' }, request)).resolves.toEqual({ authorizationUrl: 'https://login.example.invalid/authorize' });
    expect(startLogin).toHaveBeenCalledWith(old);
    await expect(methods.mcpSignIn({ id: 'unknown' }, request)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('сообщает об изменении сервера после успешных save/setEnabled/probe/remove и молчит при неудаче', async () => {
    const onServerChanged = vi.fn();
    const methods = createMcpHandlers({ userHome: () => home, onServerChanged });
    const bad = record('fixture-bad');
    bad.transport.args = [path.join(home, 'missing.mjs')];
    await expect(methods.mcpSave({ record: bad, create: true }, request)).rejects.toMatchObject({ code: 'bad_request' });
    expect(onServerChanged).not.toHaveBeenCalled();

    await methods.mcpSave({ record: record('fixture-secret'), create: true }, request);
    expect(onServerChanged).toHaveBeenCalledTimes(1);
    expect(onServerChanged).toHaveBeenLastCalledWith('manual');
    await methods.mcpProbe({ id: 'manual' }, request);
    expect(onServerChanged).toHaveBeenCalledTimes(2);
    await methods.mcpProbe({ record: record('fixture-draft') }, request);
    expect(onServerChanged).toHaveBeenCalledTimes(2);
    await methods.mcpSetEnabled({ id: 'manual', enabled: false }, request);
    expect(onServerChanged).toHaveBeenCalledTimes(3);
    await expect(methods.mcpSetEnabled({ id: 'unknown', enabled: false }, request)).rejects.toMatchObject({ code: 'not_found' });
    expect(onServerChanged).toHaveBeenCalledTimes(3);
    await methods.mcpRemove({ id: 'manual' }, request);
    expect(onServerChanged).toHaveBeenCalledTimes(4);
    expect(onServerChanged.mock.calls.map(([id]) => id)).toEqual(['manual', 'manual', 'manual', 'manual']);
    await expect(methods.mcpRemove({ id: 'manual' }, request)).rejects.toMatchObject({ code: 'not_found' });
    expect(onServerChanged).toHaveBeenCalledTimes(4);
  });

  it('неуспешная проверка существующей записи не сообщает об изменении', async () => {
    const onServerChanged = vi.fn();
    const methods = createMcpHandlers({ userHome: () => home, onServerChanged });
    await methods.mcpSave({ record: record('fixture-secret'), create: true }, request);
    onServerChanged.mockClear();
    const [saved] = await readRegistry();
    const broken = { kind: 'stdio' as const, command: process.execPath, args: [path.join(home, 'missing.mjs')], env: {} };
    await updateRegistry(() => [{ ...saved!, transport: broken }]);
    await expect(methods.mcpProbe({ id: 'manual' }, request)).resolves.toMatchObject({ status: 'failed' });
    expect(onServerChanged).not.toHaveBeenCalled();
  });
});
