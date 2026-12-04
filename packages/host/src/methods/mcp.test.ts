/**
 * Метод хоста `mcp.discover` (план 2026-12-04, §4.6, задача T3.7): сводка поиска серверов у
 * провайдеров. Проверка приёмаки ответа: значений `env` и `headers` из фикстур в нём нет. Дом и
 * окружение подменяются — настоящий `~` тестом не читается.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QWEN_SYSTEM_SETTINGS_ENV } from '@parley/core';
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
