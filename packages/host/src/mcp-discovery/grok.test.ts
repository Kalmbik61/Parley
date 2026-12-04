import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprint } from '@parley/core';
import { discoverGrok } from './grok.js';

const fixtures = fileURLToPath(new URL('../../test/fixtures/mcp-discovery/grok/', import.meta.url));
const homes: string[] = [];

/** Дом с фикстурой Grok: `<дом>/.grok/config.toml`, как его читает CLI. */
async function fixtureHome(name = 'user'): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'parley-grok-discovery-'));
  homes.push(home);
  await cp(path.join(fixtures, name), home, { recursive: true });
  return home;
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

const byName = (servers: { name: string }[], name: string) =>
  servers.find((server) => server.name === name);

describe('читатель MCP-конфига Grok', () => {
  it('разбирает stdio, http и sse из пользовательского config.toml', async () => {
    const home = await fixtureHome();
    const { servers, diagnostics } = await discoverGrok({ userHome: home, env: {} });
    expect(diagnostics).toEqual([]);
    expect(servers.every((server) => server.provider === 'grok')).toBe(true);
    expect(servers.map((server) => server.name).sort()).toEqual([
      'bearer',
      'filesystem',
      'off-by-flag',
      'off-by-list',
      'stream',
      'web',
    ]);

    const filesystem = byName(servers, 'filesystem')!;
    expect(filesystem.scope).toBe('user');
    expect(filesystem.file).toBe(path.join(home, '.grok', 'config.toml'));
    expect(filesystem.transport).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@example/server-filesystem', '/srv/notes'],
      env: {},
      cwd: '/srv',
    });
    expect(filesystem.envKeys).toEqual(['NOTES_TOKEN', 'LOG_LEVEL']);
    expect(filesystem.auth).toBe('none');
    expect(filesystem.fingerprint).toBe(fingerprint(filesystem.transport, { userHome: home }));

    const web = byName(servers, 'web')!;
    expect(web.transport).toEqual({
      kind: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: {},
    });
    expect(web.headerKeys).toEqual(['Authorization', 'X-Trace']);
    expect(web.auth).toBe('headers');

    // `type = "sse"` различает транспорт, хотя `url` тот же, что у http.
    const stream = byName(servers, 'stream')!;
    expect(stream.transport).toEqual({
      kind: 'sse',
      url: 'https://mcp.example.com/sse',
      headers: {},
    });

    expect(byName(servers, 'bearer')!.auth).toBe('headers');
  });

  it('не отдаёт значения env и headers', async () => {
    const home = await fixtureHome();
    const { servers } = await discoverGrok({ userHome: home, env: {} });
    const dump = JSON.stringify(servers);
    for (const secret of [
      'secret-from-user',
      'secret-from-project',
      'secret-token',
      'EXAMPLE_BEARER_TOKEN',
    ]) {
      expect(dump).not.toContain(secret);
    }
    expect(
      servers.every(
        (server) => Object.keys('env' in server.transport ? server.transport.env : {}).length === 0,
      ),
    ).toBe(true);
    expect(
      servers.every(
        (server) =>
          Object.keys('headers' in server.transport ? server.transport.headers : {}).length === 0,
      ),
    ).toBe(true);
  });

  it('пропускает запись parley', async () => {
    const home = await fixtureHome();
    const { servers } = await discoverGrok({ userHome: home, env: {} });
    expect(servers.map((server) => server.name)).not.toContain('parley');
  });

  it('помечает выключенные серверы и остаётся в состоянии включённых', async () => {
    const home = await fixtureHome();
    const { servers } = await discoverGrok({ userHome: home, env: {} });
    expect(byName(servers, 'off-by-list')!.grok).toEqual({ enabled: false });
    expect(byName(servers, 'off-by-flag')!.grok).toEqual({ enabled: false });
    expect(byName(servers, 'filesystem')!.grok).toEqual({ enabled: true });
  });

  it('проектный .grok/config.toml перекрывает пользовательскую запись с тем же именем', async () => {
    const home = await fixtureHome();
    const project = await fixtureHome('project');
    const { servers } = await discoverGrok({ userHome: home, project, env: {} });
    const filesystem = byName(servers, 'filesystem')!;
    expect(filesystem.scope).toBe('project');
    expect(filesystem.file).toBe(path.join(project, '.grok', 'config.toml'));
    expect(filesystem.transport).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['/opt/tools/fs.js', '/srv/project'],
    });
    expect(filesystem.envKeys).toEqual(['PROJECT_TOKEN']);
    expect(byName(servers, 'project-only')!.scope).toBe('project');
    // Остальные пользовательские записи остаются.
    expect(byName(servers, 'web')!.scope).toBe('user');
  });

  it('GROK_HOME переносит каталог конфига', async () => {
    const home = await fixtureHome();
    const other = await mkdtemp(path.join(tmpdir(), 'parley-grok-empty-'));
    homes.push(other);
    const { servers } = await discoverGrok({
      userHome: other,
      env: { GROK_HOME: path.join(home, '.grok') },
    });
    expect(servers.map((server) => server.name)).toContain('filesystem');
  });

  it('битый файл — диагностика с путём, без исключения', async () => {
    const home = await fixtureHome('broken');
    const { servers, diagnostics } = await discoverGrok({ userHome: home, env: {} });
    expect(servers).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.file).toBe(path.join(home, '.grok', 'config.toml'));
    expect(diagnostics[0]!.message).not.toBe('');
  });

  it('диагностика битого TOML не отдаёт значения из соседних строк', async () => {
    const home = await fixtureHome();
    // `smol-toml` печатает в сообщении фрагмент файла вокруг ошибки — вместе со значениями `env`.
    await writeFile(
      path.join(home, '.grok', 'config.toml'),
      '[mcp_servers.a]\ncommand = "echo"\nenv = { TOKEN = "SECRET-XYZ" }\n[mcp_servers.oops\nargs = []\n',
    );
    const { diagnostics } = await discoverGrok({ userHome: home, env: {} });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.message).not.toContain('SECRET-XYZ');
    expect(diagnostics[0]!.message).toContain('строка 4');
  });

  it('отсутствующий файл — пусто и без диагностик', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'parley-grok-none-'));
    homes.push(home);
    await expect(
      discoverGrok({ userHome: home, project: path.join(home, 'проект'), env: {} }),
    ).resolves.toEqual({ servers: [], diagnostics: [] });
  });
});
