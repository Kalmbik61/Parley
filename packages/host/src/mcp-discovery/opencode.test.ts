/**
 * Читатель конфигов OpenCode (план 2026-12-04, §4.6, T3.4). Настоящий `~` не читается:
 * `userHome` и `project` указывают на фикстуры или временную папку, `env` передаётся явно.
 */

import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fingerprint } from '@parley/core';
import { readOpenCode } from './opencode.js';
import type { OpenCodeDiscoveredServer } from './opencode.js';

const fixtures = fileURLToPath(
  new URL('../../test/fixtures/mcp-discovery/opencode', import.meta.url),
);
const home = path.join(fixtures, 'home');
const project = path.join(fixtures, 'project');
const userJson = path.join(home, '.config', 'opencode', 'opencode.json');
const userJsonc = path.join(home, '.config', 'opencode', 'opencode.jsonc');

const all = () => readOpenCode({ userHome: home, project, env: {} });

function serverByName(servers: OpenCodeDiscoveredServer[], name: string): OpenCodeDiscoveredServer {
  const hit = servers.find((server) => server.name === name);
  if (hit === undefined) throw new Error(`Фикстура не вернула сервер ${name}`);
  return hit;
}

describe('Читатель MCP-конфигов OpenCode', () => {
  it('разбирает local и remote серверы из пользовательских json и jsonc', async () => {
    const { servers, diagnostics } = await all();
    // пользовательский json читается раньше jsonc, проектный — после; parley пропущен, typo — диагностика
    expect(servers.map((server) => server.name)).toEqual([
      'playwright',
      'figma',
      'context7',
      'postgres-ro',
      'sqlite',
    ]);
    expect(diagnostics).toEqual([
      { file: userJsonc, message: expect.stringContaining('mcp.typo') },
    ]);

    expect(serverByName(servers, 'context7')).toMatchObject({
      provider: 'opencode',
      scope: 'user',
      file: userJsonc,
      transport: { kind: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: {} },
      envKeys: ['CONTEXT7_API_KEY'],
      headerKeys: [],
      auth: 'none',
      enabled: true,
    });
    expect(serverByName(servers, 'playwright')).toMatchObject({
      provider: 'opencode',
      scope: 'user',
      file: userJson,
      transport: {
        kind: 'http',
        url: 'https://mcp.playwright.dev/mcp?source=opencode',
        headers: {},
      },
      envKeys: [],
      headerKeys: ['Authorization'],
      auth: 'headers',
      enabled: true,
    });
  });

  it('читает конфиг проекта с scope project', async () => {
    const { servers } = await all();
    expect(serverByName(servers, 'sqlite')).toMatchObject({
      scope: 'project',
      file: path.join(project, 'opencode.json'),
      transport: {
        kind: 'stdio',
        command: 'uvx',
        args: ['mcp-sqlite', '--db', './dev.db'],
        env: {},
      },
      envKeys: ['SQLITE_READONLY'],
      enabled: true,
    });
  });

  it('не отдаёт значения environment и headers, только имена ключей', async () => {
    const result = await all();
    const dump = JSON.stringify(result);
    expect(dump).not.toContain('ctx7-fake-secret-value');
    expect(dump).not.toContain('Bearer');
    expect(dump).not.toContain('fake-token-value-123');
    expect(dump).toContain('CONTEXT7_API_KEY');
    expect(dump).toContain('Authorization');
    for (const server of result.servers) {
      if (server.transport.kind === 'stdio') expect(server.transport.env).toEqual({});
      else expect(server.transport.headers).toEqual({});
    }
  });

  it('пропускает сервер parley', async () => {
    const { servers } = await all();
    expect(servers.map((server) => server.name)).not.toContain('parley');
  });

  it('возвращает enabled полем расширения: отсутствующее в конфиге — включён', async () => {
    const { servers } = await all();
    expect(serverByName(servers, 'postgres-ro').enabled).toBe(false);
    expect(serverByName(servers, 'figma').enabled).toBe(true); // поля нет в конфиге
    expect(serverByName(servers, 'context7').enabled).toBe(true);
  });

  it('fingerprint считается fingerprint() из core с тем же userHome', async () => {
    const { servers } = await all();
    for (const server of servers) {
      expect(server.fingerprint).toBe(fingerprint(server.transport, { userHome: home }));
    }
  });

  it('битый файл — диагностика с путём, без исключения', async () => {
    const result = await readOpenCode({ userHome: path.join(fixtures, 'broken'), env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.file).toBe(
      path.join(fixtures, 'broken', '.config', 'opencode', 'opencode.json'),
    );
    expect(result.diagnostics[0]?.message).not.toBe('');
  });

  it('диагностика разбора не отдаёт фрагмент файла со значением headers', async () => {
    // V8 вставляет в сообщение JSON.parse окрестности ошибки («while parsing near …»),
    // а рядом с битым токеном лежит значение Authorization — в диагностику оно попасть не должно.
    const result = await readOpenCode({ userHome: path.join(fixtures, 'leaky'), env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    const message = result.diagnostics[0]?.message ?? '';
    expect(message.startsWith('Cannot parse the config:')).toBe(true);
    expect(message).toContain('line 6');
    expect(message).not.toContain('SECRET-XYZ');
    expect(message).not.toContain('Bearer');
    expect(message).not.toContain('Authorization');
  });

  it('нечитаемый файл — диагностика с кодом errno, без текста ОС', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-t34-eisdir-'));
    await mkdir(path.join(dir, '.config', 'opencode', 'opencode.json'), { recursive: true });
    const result = await readOpenCode({ userHome: dir, env: {} });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toEqual([
      {
        file: path.join(dir, '.config', 'opencode', 'opencode.json'),
        message: 'Cannot read the file: EISDIR',
      },
    ]);
  });

  it('нет файлов — пустой результат без диагностик', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-t34-empty-'));
    const result = await readOpenCode({ userHome: dir, project: dir, env: {} });
    expect(result).toEqual({ servers: [], diagnostics: [] });
  });

  it('XDG_CONFIG_HOME из options.env задаёт пользовательскую папку', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-t34-xdg-'));
    const result = await readOpenCode({
      userHome: dir,
      env: { XDG_CONFIG_HOME: path.join(home, '.config') },
    });
    // сам дом пуст и проекта нет: находятся только пользовательские серверы
    expect(result.servers.map((server) => server.name)).toEqual([
      'playwright',
      'figma',
      'context7',
      'postgres-ro',
    ]);
    expect(result.servers.every((server) => server.scope === 'user')).toBe(true);
    expect(result.diagnostics).toEqual([
      { file: userJsonc, message: expect.stringContaining('mcp.typo') },
    ]);
  });
});
