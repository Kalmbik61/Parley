import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint } from '@parley/core';
import { claudePluginServers, readClaude } from './claude.js';

const FIX = new URL('../../test/fixtures/mcp-discovery/claude/', import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIX), 'utf8');

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-claude-')));
  home = path.join(root, 'home');
  project = path.join(root, 'proj');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Раскладывает фикстуры по временному дому: `~/.claude.json` (оба блока), `<проект>/.mcp.json`, `custom-beta`. */
async function seedFullHome(): Promise<void> {
  const realProject = await realpath(project);
  const cfg = JSON.parse(await fixture('claude.json')) as { projects: Record<string, unknown> };
  const record = cfg.projects.__PROJECT__;
  delete cfg.projects.__PROJECT__;
  cfg.projects[realProject] = record;
  await writeFile(path.join(home, '.claude.json'), JSON.stringify(cfg));
  await writeFile(path.join(project, '.mcp.json'), await fixture('mcp.json'));
  const beta = path.join(home, '.parley', 'providers', 'custom-beta');
  await mkdir(beta, { recursive: true });
  await writeFile(path.join(beta, '.claude.json'), await fixture('provider.json'));
}

const byName = (
  servers: { name: string; provider: string; scope: string }[],
  name: string,
  provider?: string,
) => servers.find((s) => s.name === name && (provider === undefined || s.provider === provider));

describe('читатель MCP конфигов Claude (T3.1)', () => {
  it('разбирает все поля и оба блока ~/.claude.json, .mcp.json и custom-провайдера', async () => {
    await seedFullHome();
    const result = await readClaude({ userHome: home, project, env: {} });
    const s = result.servers;

    // Область user из верхнего mcpServers.
    const fs = byName(s, 'fs', 'claude')!;
    expect(fs).toMatchObject({
      scope: 'user',
      auth: 'none',
      envKeys: ['API_KEY', 'HOME_DIR'],
      headerKeys: [],
    });
    expect(fs.transport).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-fs'],
      env: {},
    });
    expect(fs.file).toBe(path.join(home, '.claude.json'));
    expect(fs.fingerprint).toBe(fingerprint(fs.transport, { userHome: home }));

    // HTTP: заголовки как имена, значение скрыто, transport.headers пуст.
    const remote = byName(s, 'remote', 'claude')!;
    expect(remote).toMatchObject({
      scope: 'user',
      auth: 'headers',
      envKeys: [],
      headerKeys: ['Authorization', 'X-Trace'],
    });
    expect(remote.transport).toEqual({
      kind: 'http',
      url: 'https://mcp.example.com/api',
      headers: {},
    });

    // SSE отличается от HTTP по kind.
    expect(byName(s, 'events', 'claude')!.transport).toMatchObject({ kind: 'sse' });

    // type по умолчанию: stdio при command, http при url.
    expect(byName(s, 'defaultstdio', 'claude')!.transport).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName(s, 'defaultremote', 'claude')!.transport).toMatchObject({
      kind: 'http',
      url: 'https://mcp.example.com/other',
    });

    // projects[<путь>].mcpServers — scope project, тот же файл.
    const proj = byName(s, 'proj', 'claude')!;
    expect(proj).toMatchObject({
      scope: 'project',
      file: path.join(home, '.claude.json'),
      headerKeys: ['X-Key'],
    });
    expect(proj.transport).toMatchObject({ kind: 'http', url: 'https://proj.example.com/mcp' });

    // .mcp.json проекта — scope project, файл .mcp.json.
    const gh = byName(s, 'gh', 'claude')!;
    expect(gh).toMatchObject({
      scope: 'project',
      file: path.join(project, '.mcp.json'),
      envKeys: ['GITHUB_TOKEN'],
    });
    expect(gh.transport).toEqual({
      kind: 'stdio',
      command: 'docker',
      args: ['run', '-i', '--rm', 'gh-mcp'],
      env: {},
    });

    // Свой провайдер — provider custom:<id>, scope user.
    const beta = byName(s, 'beta', 'custom:custom-beta')!;
    expect(beta).toMatchObject({ scope: 'user', headerKeys: ['Authorization'] });
    expect(beta.file).toBe(path.join(home, '.parley', 'providers', 'custom-beta', '.claude.json'));
  });

  it('сервер parley пропускается, значения env/headers наружу не выходят', async () => {
    await seedFullHome();
    const result = await readClaude({ userHome: home, project, env: {} });
    expect(result.servers.some((server) => server.name === 'parley')).toBe(false);
    expect(
      result.servers.every(
        (server) =>
          Object.keys(server.transport.env ?? server.transport.headers ?? {}).length === 0,
      ),
    ).toBe(true);
    const dump = JSON.stringify(result);
    for (const secret of [
      'SECRET_FS',
      'SECRET_HTTP',
      'SECRET_D',
      'SECRET_P',
      'SECRET_GH',
      'SECRET_B',
    ])
      expect(dump).not.toContain(secret);
  });

  it('битая запись сервера — диагностика с путём, остальные серверы читаются', async () => {
    await seedFullHome();
    const result = await readClaude({ userHome: home, project, env: {} });
    const userFile = path.join(home, '.claude.json');
    const bad = result.diagnostics.filter((d) => d.file === userFile);
    expect(bad.length).toBeGreaterThanOrEqual(2); // «broken» не объект и «nocmd» без command
    expect(byName(result.servers, 'fs', 'claude')).toBeDefined();
  });

  it('битый JSON конфига — диагностика с путём, без исключения', async () => {
    await writeFile(path.join(home, '.claude.json'), await fixture('broken.txt'));
    const result = await readClaude({ userHome: home, env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toEqual([
      { file: path.join(home, '.claude.json'), message: expect.stringContaining('JSON') },
    ]);
  });

  it('нет файлов — пустой результат без диагностик', async () => {
    const result = await readClaude({ userHome: home, project, env: {} });
    expect(result).toEqual({ servers: [], diagnostics: [] });
  });

  it('claudePluginServers разбирает уже полученный JSON без запуска CLI', async () => {
    const json = [
      {
        id: 'plug@mk',
        scope: 'project',
        installPath: '/p/plug',
        enabled: true,
        mcpServers: {
          plug: {
            type: 'http',
            url: 'https://plug.example.com/m',
            headers: { Authorization: 'SECRET_PLUG' },
          },
        },
      },
      { id: 'off@mk', enabled: false, mcpServers: { off: { command: 'x' } } },
      {
        id: 'par@mk',
        scope: 'user',
        mcpServers: {
          parley: { command: 'node' },
          ok: { command: 'node', args: ['y.js'], env: { K: 'SECRET_P2' } },
        },
      },
    ];
    const servers = claudePluginServers(json, { userHome: home });
    expect(servers.map((x) => x.name).sort()).toEqual(['ok', 'plug']);
    const plug = byName(servers, 'plug')!;
    expect(plug).toMatchObject({
      provider: 'claude',
      scope: 'project',
      file: path.join('/p/plug', '.mcp.json'),
      headerKeys: ['Authorization'],
    });
    const ok = byName(servers, 'ok')!;
    expect(ok).toMatchObject({ provider: 'claude', scope: 'user', envKeys: ['K'] });
    expect(ok.transport).toMatchObject({ kind: 'stdio', env: {} });
    expect(JSON.stringify(servers)).not.toContain('SECRET_');
  });
});
