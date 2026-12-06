/**
 * Читатель Kimi Code (план 2026-12-04, §4.6, T3.5): разбор `<kimi home>/mcp.json`, пропуск записи
 * `parley`, отсутствие секретов в выводе, диагностика на битый файл. Домашний каталог — временная
 * папка, настоящий `~` не читается; фикстуры в `test/fixtures/mcp-discovery/kimi/`.
 */

import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { fingerprint } from '@parley/core';
import { readKimiMcp } from './kimi.js';

const fixtures = fileURLToPath(new URL('../../test/fixtures/mcp-discovery/kimi/', import.meta.url));
const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'parley-kimi-discovery-'));
  created.push(dir);
  return dir;
}

/** Дом с фикстурой в `<home>/.kimi-code/mcp.json` — путь, который читает Kimi по умолчанию. */
async function homeWith(fixture: string): Promise<string> {
  const userHome = await tempDir();
  const kimi = path.join(userHome, '.kimi-code');
  await mkdir(kimi, { recursive: true });
  await cp(path.join(fixtures, fixture), path.join(kimi, 'mcp.json'));
  return userHome;
}

/** `kimiHome` раскрывает симлинки — ожидаемый путь сверяется так же. */
async function expectedFile(userHome: string, dir = '.kimi-code'): Promise<string> {
  return path.join(await realpath(path.join(userHome, dir)), 'mcp.json');
}

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('читатель MCP конфига Kimi Code (T3.5)', () => {
  it('разбирает все поля записей', async () => {
    const userHome = await homeWith('mcp.json');
    const result = await readKimiMcp({ userHome, env: {} });
    const file = await expectedFile(userHome);
    expect(result.diagnostics).toEqual([]);
    expect(result.servers.map((server) => server.name)).toEqual(['fetch', 'github', 'linear', 'browser', 'notion']);
    const byName = new Map(result.servers.map((server) => [server.name, server]));

    const fetch = byName.get('fetch')!;
    expect(fetch).toMatchObject({
      provider: 'kimi',
      file,
      scope: 'user',
      transport: { kind: 'stdio', command: 'uvx', args: ['mcp-server-fetch@0.4.1'], env: {} },
      envKeys: ['FETCH_PROXY', 'FETCH_TIMEOUT'],
      headerKeys: [],
      auth: 'none',
    });
    // `type` нет, есть команда — stdio в стиле Claude.
    const github = byName.get('github')!;
    expect(github.transport).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github@2.9.0'],
      env: {},
    });
    expect(github.envKeys).toEqual(['GITHUB_PERSONAL_ACCESS_TOKEN']);
    // `streamable_http` — HTTP; заголовки остаются пустой картой, имена — в headerKeys.
    const linear = byName.get('linear')!;
    expect(linear.transport).toEqual({ kind: 'http', url: 'https://mcp.linear.invalid/mcp', headers: {} });
    expect(linear.headerKeys).toEqual(['Authorization', 'X-Request-Tags']);
    expect(linear.auth).toBe('headers');
    const browser = byName.get('browser')!;
    expect(browser.transport).toEqual({ kind: 'sse', url: 'https://mcp.browser.invalid/events', headers: {} });
    expect(browser.headerKeys).toEqual(['X-Api-Key']);
    expect(browser.auth).toBe('headers');
    // Только `url` без `type` — HTTP, авторизации нет.
    const notion = byName.get('notion')!;
    expect(notion.transport).toEqual({ kind: 'http', url: 'https://mcp.notion.invalid/mcp', headers: {} });
    expect(notion.auth).toBe('none');
    expect(notion.headerKeys).toEqual([]);

    for (const server of result.servers) {
      expect(server.fingerprint).toBe(fingerprint(server.transport, { userHome }));
      expect(server.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('значения env и headers наружу не выходят', async () => {
    const userHome = await homeWith('mcp.json');
    const result = await readKimiMcp({ userHome, env: {} });
    const text = JSON.stringify(result);
    for (const secret of [
      'ghp_FAKEvalue0000000000000000000000',
      'http://proxy.invalid:8080',
      'Bearer fake-linear-token-value',
      'discovery-test',
      'fake-browser-key',
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const server of result.servers) {
      if (server.transport.kind === 'stdio') expect(server.transport.env).toEqual({});
      else expect(server.transport.headers).toEqual({});
    }
  });

  it('запись parley пропускается', async () => {
    const userHome = await homeWith('mcp.json');
    const result = await readKimiMcp({ userHome, env: {} });
    expect(result.servers.some((server) => server.name === 'parley')).toBe(false);
  });

  it('KIMI_CODE_HOME задаёт каталог конфига', async () => {
    const userHome = await tempDir();
    const kimi = path.join(userHome, 'kimi-settings');
    await mkdir(kimi, { recursive: true });
    await cp(path.join(fixtures, 'mcp.json'), path.join(kimi, 'mcp.json'));
    const result = await readKimiMcp({ userHome, env: { KIMI_CODE_HOME: kimi } });
    expect(result.servers.length).toBe(5);
    expect(result.servers[0]!.file).toBe(await expectedFile(userHome, 'kimi-settings'));
  });

  it('относительный KIMI_CODE_HOME считается от папки проекта', async () => {
    const userHome = await tempDir();
    const project = await tempDir();
    const kimi = path.join(project, '.kimi-alt');
    await mkdir(kimi, { recursive: true });
    await cp(path.join(fixtures, 'mcp.json'), path.join(kimi, 'mcp.json'));
    const result = await readKimiMcp({ userHome, project, env: { KIMI_CODE_HOME: '.kimi-alt' } });
    expect(result.servers.length).toBe(5);
    expect(result.servers[0]!.file).toBe(
      path.join(await realpath(kimi), 'mcp.json'),
    );
  });

  it('нет файла — пусто и без диагностики', async () => {
    const userHome = await tempDir();
    expect(await readKimiMcp({ userHome, env: {} })).toEqual({ servers: [], diagnostics: [] });
  });

  it('конфиг без mcpServers — пусто и без диагностики', async () => {
    const userHome = await homeWith('no-servers.json');
    expect(await readKimiMcp({ userHome, env: {} })).toEqual({ servers: [], diagnostics: [] });
  });

  it('битый JSON — диагностика с путём, не исключение', async () => {
    const userHome = await homeWith('broken.json');
    const result = await readKimiMcp({ userHome, env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.file).toBe(await expectedFile(userHome));
    expect(result.diagnostics[0]!.message).toContain('mcp.json');
  });

  it('битая запись — диагностика, остальные серверы читаются', async () => {
    const userHome = await tempDir();
    const kimi = path.join(userHome, '.kimi-code');
    await mkdir(kimi, { recursive: true });
    await writeFile(
      path.join(kimi, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          broken: { type: 'grpc', url: 'https://mcp.broken.invalid' },
          alsoBroken: { command: 'run.sh', args: [1, 2] },
          good: { command: 'ls', args: ['-1'] },
        },
      }),
    );
    const result = await readKimiMcp({ userHome, env: {} });
    expect(result.servers.map((server) => server.name)).toEqual(['good']);
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      expect.stringContaining('broken'),
      expect.stringContaining('alsoBroken'),
    ]);
    for (const diagnostic of result.diagnostics) expect(diagnostic.file).toBe(await expectedFile(userHome));
  });

  it('файл — не объект JSON — диагностика с путём', async () => {
    const userHome = await tempDir();
    const kimi = path.join(userHome, '.kimi-code');
    await mkdir(kimi, { recursive: true });
    await writeFile(path.join(kimi, 'mcp.json'), '[1, 2, 3]');
    const result = await readKimiMcp({ userHome, env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.file).toBe(await expectedFile(userHome));
  });
});

/** Слой проекта `<проект>/.kimi-code/mcp.json` (задача T3.7, заметка T3.6). */
describe('читатель проектного слоя Kimi (T3.7)', () => {
  /** Кладёт конфиг Kimi в папку: `<dir>/mcp.json` с указанными записями. */
  async function writeKimiConfig(dir: string, servers: Record<string, unknown>): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  }

  /** Ожидаемый путь файла слоя проекта: `projectFile` раскрывает симлинки, как `kimiHome`. */
  async function expectedProjectFile(project: string): Promise<string> {
    return path.join(await realpath(path.join(project, '.kimi-code')), 'mcp.json');
  }

  it('читает <проект>/.kimi-code/mcp.json с scope project рядом с пользовательским слоем', async () => {
    const userHome = await homeWith('mcp.json');
    const project = await tempDir();
    await writeKimiConfig(path.join(project, '.kimi-code'), {
      tproject: { command: 'node', args: ['project-server.js'], env: { PROJ_TOKEN: 'proj-fake-secret' } },
    });
    const result = await readKimiMcp({ userHome, project, env: {} });
    expect(result.diagnostics).toEqual([]);
    const found = result.servers.find((server) => server.name === 'tproject')!;
    expect(found).toMatchObject({
      provider: 'kimi',
      scope: 'project',
      file: await expectedProjectFile(project),
      transport: { kind: 'stdio', command: 'node', args: ['project-server.js'], env: {} },
      envKeys: ['PROJ_TOKEN'],
      auth: 'none',
    });
    expect(found.fingerprint).toBe(fingerprint(found.transport, { userHome }));
    // Пользовательский слой остаётся на месте, и значений секретов наружу нет.
    expect(result.servers.filter((server) => server.scope === 'user').map((server) => server.name)).toEqual([
      'fetch',
      'github',
      'linear',
      'browser',
      'notion',
    ]);
    expect(JSON.stringify(result)).not.toContain('proj-fake-secret');
    expect(JSON.stringify(result)).not.toContain('ghp_FAKEvalue0000000000000000000000');
  });

  it('запись проекта с тем же именем заменяет пользовательскую целиком', async () => {
    const userHome = await homeWith('mcp.json');
    const project = await tempDir();
    await writeKimiConfig(path.join(project, '.kimi-code'), {
      github: { url: 'https://mcp.github.invalid/mcp', headers: { Authorization: 'Bearer proj-fake' } },
    });
    const result = await readKimiMcp({ userHome, project, env: {} });
    const github = result.servers.filter((server) => server.name === 'github');
    // Одна строка на имя: затенённая пользовательская запись наружу не выходит (§4.6, заметка T3.6).
    expect(github).toHaveLength(1);
    expect(github[0]).toMatchObject({
      scope: 'project',
      file: await expectedProjectFile(project),
      transport: { kind: 'http', url: 'https://mcp.github.invalid/mcp', headers: {} },
      headerKeys: ['Authorization'],
      auth: 'headers',
    });
    expect(JSON.stringify(result)).not.toContain('Bearer proj-fake');
  });

  it('нет файла проекта — только пользовательский слой, без диагностик', async () => {
    const userHome = await homeWith('mcp.json');
    const project = await tempDir();
    const result = await readKimiMcp({ userHome, project, env: {} });
    expect(result.servers.every((server) => server.scope === 'user')).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it('битый файл проекта — диагностика с его путём, пользовательский слой читается', async () => {
    const userHome = await homeWith('mcp.json');
    const project = await tempDir();
    await mkdir(path.join(project, '.kimi-code'), { recursive: true });
    await writeFile(path.join(project, '.kimi-code', 'mcp.json'), '{ нет, это не JSON');
    const result = await readKimiMcp({ userHome, project, env: {} });
    expect(result.servers.map((server) => server.name)).toEqual(['fetch', 'github', 'linear', 'browser', 'notion']);
    expect(result.diagnostics).toEqual([
      { file: await expectedProjectFile(project), message: expect.stringContaining('not valid JSON') },
    ]);
  });

  it('тот же файл под двумя именами читается один раз', async () => {
    const project = await tempDir();
    const kimi = path.join(project, '.kimi-code');
    await writeKimiConfig(kimi, { only: { command: 'ls', args: ['-1'] } });
    // `KIMI_CODE_HOME` указывает на ту же папку, что и слой проекта: дом = `<проект>/.kimi-code`.
    const result = await readKimiMcp({ userHome: project, project, env: { KIMI_CODE_HOME: kimi } });
    expect(result.servers.map((server) => server.name)).toEqual(['only']);
    expect(result.servers[0]).toMatchObject({ scope: 'user', file: await expectedProjectFile(project) });
  });
});
