/**
 * Тесты читателя MCP-конфигов Codex (план 2026-12-04, §4.6, задача T3.2).
 *
 * Фикстуры — выдуманные конфиги в `test/fixtures/mcp-discovery/codex/`, настоящий `~` не читается:
 * `userHome` всегда берётся из фикстуры, а `env` передаётся явным (`{}`) — иначе `CODEX_HOME`,
 * унаследованный процессом теста (сессия Codex задаёт его), увёл бы читателя в живой профиль.
 */

import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprint, MCP_SERVER_NAME, type DiscoveredScope } from '@parley/core';
import { discoverCodex, type CodexDiscoveredServer } from './codex.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/mcp-discovery/codex/', import.meta.url));

/** Один сервер с именем в нужной области; дубль в другой области не путает выборку. */
function pick(servers: CodexDiscoveredServer[], name: string, scope: DiscoveredScope = 'user'): CodexDiscoveredServer {
  const found = servers.filter(server => server.name === name && server.scope === scope);
  expect(found).toHaveLength(1);
  return found[0]!;
}

const temps: string[] = [];

/** Временная папка, какая стоит на macOS (`/var` — ссылка на `/private/var`). */
async function tempDir(prefix: string): Promise<string> {
  return await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('читатель MCP-серверов Codex', () => {
  it('разбирает пользовательский конфиг: stdio, cwd, env и env_vars', async () => {
    const { servers, diagnostics } = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), env: {} });
    expect(diagnostics).toEqual([]);
    const file = path.join(FIXTURES, 'home', '.codex', 'config.toml');
    expect(servers.map(server => server.name)).toEqual(['filesystem', 'context7', 'ocean', 'authenticated', 'legacy-remote']);

    const filesystem = pick(servers, 'filesystem');
    expect(filesystem).toMatchObject({
      provider: 'codex',
      file,
      scope: 'user',
      name: 'filesystem',
      transport: { kind: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/srv/files'], env: {}, cwd: '/srv/work' },
      // Ключи `env` и имена `env_vars` сходятся в один список без повторов, порядок — как в файле.
      envKeys: ['API_TOKEN', 'LOG_LEVEL', 'FS_ROOT'],
      headerKeys: [],
      auth: 'none',
    });
    expect(filesystem.hints).toBeUndefined();
  });

  it('носит поля включённости, списков инструментов и таймаутов в hints', async () => {
    const { servers } = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), env: {} });
    expect(pick(servers, 'context7').hints).toEqual({
      enabled: false,
      enabledTools: ['resolve-library-id', 'query-docs'],
      disabledTools: ['get-docs'],
      startupTimeoutSec: 12.5,
      toolTimeoutSec: 90,
    });
    // `~` в команде читатель не раскрывает: это делает `fingerprint()` и перенос.
    expect(pick(servers, 'context7').transport).toMatchObject({ kind: 'stdio', command: '~/.codex/bin/context7-mcp', args: ['serve'] });
    expect(pick(servers, 'ocean').hints).toEqual({ enabledTools: ['waves'] });
  });

  it('url ведёт к транспорту http, заголовки и bearer — к auth headers', async () => {
    const { servers } = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), env: {} });

    const ocean = pick(servers, 'ocean');
    expect(ocean.transport).toEqual({ kind: 'http', url: 'https://mcp.example.test/ocean?region=eu#panel', headers: {} });
    expect(ocean.headerKeys).toEqual(['X-Api-Key', 'X-Tenant']);
    expect(ocean.auth).toBe('headers');

    // `bearer_token_env_var` — это заголовок `Authorization`; имя переменной наружу не уходит.
    const authenticated = pick(servers, 'authenticated');
    expect(authenticated.transport).toMatchObject({ kind: 'http' });
    expect(authenticated.headerKeys).toEqual(['Authorization']);
    expect(authenticated.auth).toBe('headers');

    // Сервер с `command` и `url` считается удалённым, как у Codex.
    expect(pick(servers, 'legacy-remote').transport).toMatchObject({ kind: 'http', url: 'https://mcp.example.test/legacy' });
    // У stdio заголовков быть не может: `auth` остаётся `none`.
    expect(pick(servers, 'filesystem').auth).toBe('none');
  });

  it('не отдаёт значения env и заголовков наружу', async () => {
    const result = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), env: {} });
    const text = JSON.stringify(result);
    expect(text).not.toContain('значение-наружу-не-выходит');
    expect(text).not.toContain('ключ-наружу-не-выходит');
    expect(text).not.toContain('OCEAN_BEARER');
    expect(result.servers.every(server => Object.keys(server.transport.kind === 'stdio' ? server.transport.env : server.transport.headers).length === 0)).toBe(true);
  });

  it('пропускает сервер parley в обеих областях', async () => {
    const userFile = path.join(FIXTURES, 'home', '.codex', 'config.toml');
    const projectFile = path.join(FIXTURES, 'project', '.codex', 'config.toml');
    // Обе фикстуры действительно содержат `parley`, иначе тест был бы пустым.
    expect(await readFile(userFile, 'utf8')).toContain('[mcp_servers.parley]');
    expect(await readFile(projectFile, 'utf8')).toContain('[mcp_servers.parley]');
    const { servers } = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), project: path.join(FIXTURES, 'project'), env: {} });
    expect(servers.filter(server => server.name === MCP_SERVER_NAME)).toEqual([]);
  });

  it('читает проектный конфиг отдельной областью и не сливает слои', async () => {
    const { servers, diagnostics } = await discoverCodex({
      userHome: path.join(FIXTURES, 'home'),
      project: path.join(FIXTURES, 'project'),
      env: {},
    });
    expect(diagnostics).toEqual([]);
    const projectFile = path.join(FIXTURES, 'project', '.codex', 'config.toml');
    expect([...new Set(servers.map(server => server.file))]).toEqual([
      path.join(FIXTURES, 'home', '.codex', 'config.toml'),
      projectFile,
    ]);

    const db = pick(servers, 'db', 'project');
    expect(db).toMatchObject({ file: projectFile, scope: 'project', transport: { kind: 'stdio', command: '/usr/local/bin/db-mcp', args: ['--read-only'] } });

    // Одно имя в двух конфигах — две записи: у переноса свой источник. Одинаковый сервер даёт одинаковый отпечаток.
    const user = pick(servers, 'filesystem', 'user');
    const project = pick(servers, 'filesystem', 'project');
    expect(project.fingerprint).toBe(user.fingerprint);
    expect(servers.filter(server => server.name === 'filesystem')).toHaveLength(2);
  });

  it('без папки проекта читает только пользовательский конфиг', async () => {
    const { servers } = await discoverCodex({ userHome: path.join(FIXTURES, 'home'), env: {} });
    expect(servers.some(server => server.scope === 'project')).toBe(false);
  });

  it('fingerprint считает core: url без query и фрагмента, stdio — команда с аргументами', async () => {
    const userHome = path.join(FIXTURES, 'home');
    const { servers } = await discoverCodex({ userHome, env: {} });
    const ocean = pick(servers, 'ocean');
    expect(ocean.fingerprint).toBe(fingerprint({ kind: 'http', url: 'https://mcp.example.test/ocean', headers: {} }, { userHome }));
    const filesystem = pick(servers, 'filesystem');
    expect(filesystem.fingerprint).toBe(fingerprint(filesystem.transport, { userHome }));
  });

  it('CODEX_HOME задаёт путь пользовательского конфига', async () => {
    const home = path.join(FIXTURES, 'codex-home');
    // Без `CODEX_HOME` в `<home>/.codex` файла нет: читатель отдаёт пусто, а не лезет в живой `~`.
    expect(await discoverCodex({ userHome: home, env: {} })).toEqual({ servers: [], diagnostics: [] });

    const absolute = await discoverCodex({ userHome: home, env: { CODEX_HOME: path.join(home, 'codex') } });
    expect(absolute.servers).toHaveLength(1);
    expect(absolute.servers[0]).toMatchObject({
      name: 'relocated',
      scope: 'user',
      file: path.join(home, 'codex', 'config.toml'),
      transport: { kind: 'stdio', command: 'bin/relocated-mcp', args: ['--from-env'] },
    });

    // Относительный `CODEX_HOME` — от папки проекта, как в `launch.ts`.
    const relative = await discoverCodex({ userHome: home, project: home, env: { CODEX_HOME: 'codex' } });
    expect(relative.servers[0]?.file).toBe(path.join(home, 'codex', 'config.toml'));
  });

  it('битый TOML — диагностика с путём, без исключения', async () => {
    const file = path.join(FIXTURES, 'broken', '.codex', 'config.toml');
    const { servers, diagnostics } = await discoverCodex({ userHome: path.join(FIXTURES, 'broken'), env: {} });
    expect(servers).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.file).toBe(file);
    expect(diagnostics[0]!.message).toContain('TOML не разбирается');
    // Позицию даёт `smol-toml`: `[mcp_servers` без скобки — четвёртая строка фикстуры.
    expect(diagnostics[0]!.message).toMatch(/строка 4, столбец 13/);
  });

  it('записи плохого качества — диагностики, годный сервер найден', async () => {
    const file = path.join(FIXTURES, 'bad-entry', '.codex', 'config.toml');
    const { servers, diagnostics } = await discoverCodex({ userHome: path.join(FIXTURES, 'bad-entry'), env: {} });
    expect(servers.map(server => server.name)).toEqual(['ok']);
    expect(diagnostics).toEqual([
      { file, message: 'сервер legacy разобран не как таблица' },
      { file, message: 'сервер headless: нет ни command, ни url' },
    ]);
  });

  it('секция mcp_servers не таблица — одна диагностика', async () => {
    const file = path.join(FIXTURES, 'scalar-section', '.codex', 'config.toml');
    expect(await discoverCodex({ userHome: path.join(FIXTURES, 'scalar-section'), env: {} })).toEqual({
      servers: [],
      diagnostics: [{ file, message: 'секция mcp_servers разобрана не как таблица' }],
    });
  });

  it('конфиг без секции MCP пуст и без диагностик', async () => {
    expect(await discoverCodex({ userHome: path.join(FIXTURES, 'no-section'), env: {} })).toEqual({ servers: [], diagnostics: [] });
  });

  it('отсутствующие файлы — не ошибка и не диагностика', async () => {
    const dir = await tempDir('parley-mcp-codex-');
    temps.push(dir);
    // Ни `<дом>/.codex/config.toml`, ни проектного: Codex создаёт конфиг только при необходимости.
    expect(await discoverCodex({ userHome: dir, project: path.join(dir, 'project'), env: {} }))
      .toEqual({ servers: [], diagnostics: [] });
  });

  it('каталог вместо конфига — диагностика с путём, не исключение', async () => {
    const dir = await tempDir('parley-mcp-codex-');
    temps.push(dir);
    const file = path.join(dir, '.codex', 'config.toml');
    await mkdir(file, { recursive: true });
    expect(await discoverCodex({ userHome: dir, env: {} })).toEqual({
      servers: [],
      diagnostics: [{ file, message: 'файл не читается: EISDIR' }],
    });
  });
});
