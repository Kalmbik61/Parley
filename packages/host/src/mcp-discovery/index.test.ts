/**
 * Сводка поиска MCP-серверов у провайдеров (план 2026-12-04, §4.6 и §4.8, задача T3.7).
 * Приёмка: один сервер у Claude и Codex даёт одну строку с двумя источниками; запись реестра с тем же
 * `fingerprint` даёт `inRegistry`; совпадение только по `origin` — тоже; значений `env` и `headers` в
 * ответе нет. Настоящий `~` не читается: дом задаётся временной папкой, окружение — своим объектом.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QWEN_SYSTEM_SETTINGS_ENV, fingerprint } from '@parley/core';
import type { McpServerRecord, StdioTransport } from '@parley/core';
import { discoverAll } from './index.js';

let root = '';
let home = '';

beforeEach(async () => {
  // `realpath`: читатель Kimi раскрывает симлинки, и пути в ответах приходят уже раскрытыми.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-t37-')));
  home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Окружение читателей: свои переменные, настоящий `process.env` в поиске не участвует. */
function readerEnv(): NodeJS.ProcessEnv {
  // Системный файл Qwen указывает в несуществующий путь, чтобы читатель не заглянул в реальный.
  return { [QWEN_SYSTEM_SETTINGS_ENV]: path.join(root, 'no-qwen-system-settings.json') };
}

/** Один и тот же stdio-сервер в `~/.claude.json` и в `~/.codex/config.toml`, у каждого — своё значение env. */
async function seedClaudeAndCodex(): Promise<void> {
  await writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        // Свой сервер Parley наружу не показывается (§4.6).
        parley: { command: 'node', args: ['/usr/local/lib/parley-mcp.js'] },
        demo: { command: 'npx', args: ['-y', 'demo-mcp'], env: { DEMO_TOKEN: 'claude-secret-value' } },
        remote: { type: 'http', url: 'https://mcp.example.invalid/api', headers: { Authorization: 'Bearer header-secret-value' } },
      },
    }),
  );
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(
    path.join(home, '.codex', 'config.toml'),
    [
      '[mcp_servers.demo]',
      'command = "npx"',
      'args = ["-y", "demo-mcp"]',
      'enabled_tools = ["tools"]',
      '[mcp_servers.demo.env]',
      'DEMO_TOKEN = "codex-secret-value"',
      '',
    ].join('\n'),
  );
}

/** Запись реестра под данный транспорт; `origin` — откуда сервер перенесён (§4.1). */
function registryRecord(
  id: string,
  transport: StdioTransport,
  origin?: McpServerRecord['origin'],
): McpServerRecord {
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
    fingerprint: fingerprint(transport, { userHome: home }),
    ...(origin === undefined ? {} : { origin }),
  };
}

/** stdio-транспорт сервера `demo` ровно так, как его кладут читатели. */
const demoTransport = (): StdioTransport => ({ kind: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'], env: {} });

describe('сводка поиска MCP-серверов (T3.7)', () => {
  it('один сервер у Claude и Codex — одна строка с двумя источниками', async () => {
    await seedClaudeAndCodex();
    const { rows, diagnostics } = await discoverAll({ userHome: home, env: readerEnv(), registry: [] });
    expect(diagnostics).toEqual([]);
    // `parley` пропущен, `demo` сведён в одну строку, `remote` — сам по себе.
    expect(rows.map((row) => row.title)).toEqual(['demo', 'remote']);
    const demo = rows[0]!;
    expect(demo.fingerprint).toBe(fingerprint(demoTransport(), { userHome: home }));
    expect(demo.transport).toEqual(demoTransport());
    expect(demo.sources.map((source) => source.provider)).toEqual(['claude', 'codex']);
    expect(demo.sources.map((source) => source.file)).toEqual([
      path.join(home, '.claude.json'),
      path.join(home, '.codex', 'config.toml'),
    ]);
    expect(demo.inRegistry).toBeNull();
    // `title` — имя первого источника: у Codex сервер мог называться иначе.
    expect(rows[1]!.sources).toHaveLength(1);
  });

  it('поля расширения читателей доживают до строк сводки', async () => {
    await seedClaudeAndCodex();
    const { rows } = await discoverAll({ userHome: home, env: readerEnv(), registry: [] });
    const codexSource = rows[0]!.sources.find((source) => source.provider === 'codex')!;
    expect(codexSource).toMatchObject({ hints: { enabledTools: ['tools'] } });
  });

  it('запись реестра с тем же fingerprint даёт inRegistry', async () => {
    await seedClaudeAndCodex();
    const { rows } = await discoverAll({
      userHome: home,
      env: readerEnv(),
      registry: [registryRecord('demo-mcp', demoTransport())],
    });
    expect(rows[0]!.inRegistry).toEqual({ id: 'demo-mcp' });
    expect(rows[1]!.inRegistry).toBeNull();
  });

  it('совпадение только по origin тоже даёт inRegistry', async () => {
    await seedClaudeAndCodex();
    // В Parley транспорт сервера уже поправили: отпечаток разошёлся, но это та же запись конфига Codex.
    const changed: StdioTransport = { kind: 'stdio', command: 'npx', args: ['-y', 'demo-mcp', '--verbose'], env: {} };
    const origin = { provider: 'codex', file: path.join(home, '.codex', 'config.toml'), name: 'demo' };
    expect(fingerprint(changed, { userHome: home })).not.toBe(fingerprint(demoTransport(), { userHome: home }));
    const { rows } = await discoverAll({
      userHome: home,
      env: readerEnv(),
      registry: [registryRecord('demo-mcp', changed, origin)],
    });
    expect(rows[0]!.inRegistry).toEqual({ id: 'demo-mcp' });
  });

  it('значения env и headers наружу не выходят, только имена ключей', async () => {
    await seedClaudeAndCodex();
    const { rows, diagnostics } = await discoverAll({ userHome: home, env: readerEnv(), registry: [] });
    const dump = JSON.stringify({ rows, diagnostics });
    for (const secret of ['claude-secret-value', 'codex-secret-value', 'header-secret-value', 'Bearer'])
      expect(dump).not.toContain(secret);
    expect(dump).toContain('DEMO_TOKEN');
    expect(dump).toContain('Authorization');
    for (const row of rows) {
      for (const source of row.sources) {
        if (source.transport.kind === 'stdio') expect(source.transport.env).toEqual({});
        else expect(source.transport.headers).toEqual({});
      }
    }
  });

  it('диагностики всех читателей собираются в один список, порядок — по читателям', async () => {
    await seedClaudeAndCodex();
    const opencodeFile = path.join(home, '.config', 'opencode', 'opencode.json');
    const grokFile = path.join(home, '.grok', 'config.toml');
    await mkdir(path.dirname(opencodeFile), { recursive: true });
    await mkdir(path.dirname(grokFile), { recursive: true });
    await writeFile(opencodeFile, '{"mcp": }');
    await writeFile(grokFile, 'this is = not valid toml [[[');
    const { rows, diagnostics } = await discoverAll({ userHome: home, env: readerEnv(), registry: [] });
    expect(rows.map((row) => row.title)).toEqual(['demo', 'remote']);
    expect(diagnostics.map((diagnostic) => diagnostic.file)).toEqual([opencodeFile, grokFile]);
    for (const diagnostic of diagnostics) expect(diagnostic.message).not.toBe('');
  });

  it('серверы включённых Claude-плагинов добавляются только по готовому JSON', async () => {
    await seedClaudeAndCodex();
    const without = await discoverAll({ userHome: home, env: readerEnv(), registry: [] });
    expect(without.rows.map((row) => row.title)).toEqual(['demo', 'remote']);
    const pluginJson = {
      installed: [
        {
          id: 'demo@market',
          enabled: true,
          scope: 'user',
          installPath: path.join(root, 'plugins', 'demo'),
          mcpServers: { plugin: { command: 'node', args: ['plugin.js'] } },
        },
      ],
    };
    const withPlugins = await discoverAll({ userHome: home, env: readerEnv(), registry: [], pluginJson });
    // Серверы плагинов идут сразу за конфигами Claude-семейства, но перед остальными читателями.
    expect(withPlugins.rows.map((row) => row.title)).toEqual(['demo', 'remote', 'plugin']);
    const plugin = withPlugins.rows[2]!;
    expect(plugin.sources[0]).toMatchObject({ provider: 'claude', file: path.join(root, 'plugins', 'demo', '.mcp.json') });
  });

  it('без параметра registry реестр читается readRegistry() из dom Parley', async () => {
    await seedClaudeAndCodex();
    const parleyHome = path.join(root, 'parley-home');
    await mkdir(path.join(parleyHome, 'mcp'), { recursive: true });
    const file = { version: 1, servers: [registryRecord('demo-mcp', demoTransport())] };
    await writeFile(path.join(parleyHome, 'mcp', 'registry.json'), JSON.stringify(file));
    vi.stubEnv('PARLEY_HOME', parleyHome);
    const { rows, diagnostics } = await discoverAll({ userHome: home, env: readerEnv() });
    expect(diagnostics).toEqual([]);
    expect(rows[0]!.inRegistry).toEqual({ id: 'demo-mcp' });
    expect(rows[1]!.inRegistry).toBeNull();
  });

  it('битый реестр — диагностика, сводка остаётся и помеченных строк нет', async () => {
    await seedClaudeAndCodex();
    const parleyHome = path.join(root, 'broken-parley-home');
    await mkdir(path.join(parleyHome, 'mcp'), { recursive: true });
    await writeFile(path.join(parleyHome, 'mcp', 'registry.json'), '{ не JSON');
    vi.stubEnv('PARLEY_HOME', parleyHome);
    const { rows, diagnostics } = await discoverAll({ userHome: home, env: readerEnv() });
    expect(rows.map((row) => row.title)).toEqual(['demo', 'remote']);
    expect(rows.every((row) => row.inRegistry === null)).toBe(true);
    expect(diagnostics).toEqual([
      {
        file: path.join(parleyHome, 'mcp', 'registry.json'),
        message: expect.stringContaining('MCP registry could not be read'),
      },
    ]);
  });

  it('пустой дом — пустая сводка без диагностик', async () => {
    const result = await discoverAll({ userHome: path.join(root, 'empty'), env: readerEnv(), registry: [] });
    expect(result).toEqual({ rows: [], diagnostics: [] });
  });
});
