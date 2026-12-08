import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fingerprint, PROVIDERS, updateRegistry, writeMcpSecret, type McpServerRecord } from '@parley/core';
import { discoverAll } from './index.js';
import { planProviderMcp, readProviderMcpPlan } from './launch-plan.js';

let home: string;
let project: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-mcp-launch-'));
  project = path.join(home, 'project');
  await mkdir(project);
  vi.stubEnv('PARLEY_HOME', path.join(home, 'parley'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function record(origin?: McpServerRecord['origin']): McpServerRecord {
  const transport = { kind: 'stdio' as const, command: 'demo', args: [], env: {} };
  return {
    id: 'demo', title: 'Demo', transport, auth: 'none', scope: 'session', projects: [], enabled: true,
    policy: 'ask', sampling: 'off', timeoutSec: 600, fingerprint: fingerprint(transport, { userHome: home }),
    ...(origin === undefined ? {} : { origin }),
  };
}

const remaining = {
  type: 'http', url: 'https://other.example.invalid/mcp', headers: { Authorization: 'Bearer ${DEMO_TOKEN}' },
};

function candidates(provider: string, file: string) {
  return [
    { provider, file, name: 'same-fingerprint', fingerprint: record().fingerprint, config: { command: 'demo' } },
    { provider, file, name: 'same-origin', fingerprint: 'different', config: { command: 'changed' } },
    { provider, file, name: 'other', fingerprint: 'other', config: remaining },
  ];
}

async function fixture(file: string, content: string | object): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
}

describe('план запуска MCP (T6.2)', () => {
  it.each(['claude', 'glm', 'custom:custom-example'])('%s: оставляет полные записи без дубликатов', (provider) => {
    const file = path.join(home, '.claude.json');
    const registry = [record({ provider, file: path.join(home, '.', '.claude.json'), name: 'same-origin' })];
    expect(planProviderMcp('claude', registry, candidates(provider, file))).toEqual({
      kind: 'claude', servers: { other: remaining },
    });
    // Без дубликата плана нет: strict-режим не включается.
    expect(planProviderMcp('claude', registry, [])).toBeUndefined();
    expect(planProviderMcp('claude', registry, candidates(provider, file).slice(2))).toBeUndefined();
    expect(planProviderMcp('claude', [], candidates(provider, file))).toBeUndefined();
  });

  it.each(['codex', 'qwen', 'opencode'] as const)('%s: отключает только совпавшие имена', (provider) => {
    const file = path.join(home, 'provider-config');
    expect(planProviderMcp(provider, [record({ provider, file, name: 'same-origin' })], candidates(provider, file))).toEqual({
      kind: provider, disabled: ['same-fingerprint', 'same-origin'],
    });
  });

  it('сервер с тем же именем в более приоритетном слое не является дубликатом', () => {
    const user = candidates('codex', path.join(home, 'user.toml'))[0]!;
    const repo = { ...user, file: path.join(project, 'project.toml'), fingerprint: 'other' };
    expect(planProviderMcp('codex', [record()], [user, repo])).toBeUndefined();
  });

  it.each(['kimi', 'grok'] as const)('%s: не меняет запуск, сообщает о невозможности в поиске', async (provider) => {
    const env = {
      PARLEY_HOME: process.env.PARLEY_HOME, KIMI_CODE_HOME: path.join(home, 'kimi'),
      GROK_HOME: path.join(home, 'grok'), QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(home, 'system.json'),
    };
    const file = provider === 'kimi' ? path.join(home, 'kimi', 'mcp.json') : path.join(home, 'grok', 'config.toml');
    await fixture(file, provider === 'kimi'
      ? { mcpServers: { demo: { command: 'demo' }, other: { command: 'unrelated' } } }
      : '[mcp_servers.demo]\ncommand = "demo"\n[mcp_servers.other]\ncommand = "unrelated"\n');
    expect(planProviderMcp(provider, [record()], candidates(provider, file))).toBeUndefined();
    const { rows } = await discoverAll({ userHome: home, project, env, registry: [record()] });
    for (const name of ['demo', 'other']) {
      expect(rows.find((row) => row.title === name)?.sources[0]).toMatchObject({ provider, name, launchDisable: false });
    }
  });

  it.each(['codex', 'qwen', 'opencode'] as const)('%s: строит отключение из реестра и конфига запуска', async (provider) => {
    const options = { userHome: home, project, env: { QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(home, 'system.json') } };
    const serverMap = { duplicate: { command: 'demo' }, other: { command: 'unrelated' } };
    if (provider === 'codex') {
      await fixture(path.join(project, '.codex', 'config.toml'),
        '[mcp_servers.duplicate]\ncommand = "demo"\n[mcp_servers.other]\ncommand = "unrelated"\n');
    } else if (provider === 'qwen') {
      await fixture(path.join(project, '.qwen', 'settings.json'), { mcpServers: serverMap });
    } else {
      await fixture(path.join(project, 'opencode.json'), {
        mcp: Object.fromEntries(Object.entries(serverMap).map(([name, { command }]) => [
          name, { type: 'local', command: [command] },
        ])),
      });
    }
    await updateRegistry(() => [record()]);

    expect(await readProviderMcpPlan(PROVIDERS[provider], options)).toEqual({ kind: provider, disabled: ['duplicate'] });
  });

  it('GLM читает обычный конфиг, custom — только свой', async () => {
    const file = path.join(home, '.claude.json');
    const configDir = path.join(home, 'custom-config');
    const custom = {
      ...PROVIDERS.claude, id: 'custom-demo',
      runner: { ...PROVIDERS.claude.runner, configDir },
    };
    const options = { userHome: home, project, env: { CLAUDE_CONFIG_DIR: configDir } };
    await fixture(file, { mcpServers: { glmOnly: remaining, duplicate: { command: 'demo' } } });
    await fixture(path.join(configDir, '.claude.json'), {
      mcpServers: { customOnly: remaining, duplicate: { command: 'changed' } },
    });
    await updateRegistry(() => [record({ provider: 'custom:custom-demo', file: path.join(configDir, '.claude.json'), name: 'duplicate' })]);

    expect(await readProviderMcpPlan(PROVIDERS.glm, options)).toEqual({ kind: 'claude', servers: { glmOnly: remaining } });
    expect(await readProviderMcpPlan(custom, options)).toEqual({ kind: 'claude', servers: { customOnly: remaining } });
  });

  it('читает конфиг Claude для текущей сессии и не переносит проектный сервер без разрешения', async () => {
    const configDir = path.join(home, 'claude-config');
    await fixture(path.join(configDir, '.claude.json'), { mcpServers: { duplicate: { command: 'demo' }, other: remaining } });
    await fixture(path.join(home, '.claude.json'), { mcpServers: { alien: { command: 'unrelated' } } });
    await fixture(path.join(project, '.mcp.json'), { mcpServers: { blocked: { command: 'unrelated' } } });
    const options = { userHome: home, project, env: { CLAUDE_CONFIG_DIR: configDir } };
    expect(await readProviderMcpPlan(PROVIDERS.claude, options)).toBeUndefined();
    await updateRegistry(() => [record()]);
    expect(await readProviderMcpPlan(PROVIDERS.claude, options)).toEqual({ kind: 'claude', servers: { other: remaining } });
  });

  describe('рабочие записи (Ф2)', () => {
    const fileFor = (provider: string): string => provider === 'claude' ? path.join(home, '.claude.json') : path.join(project, `${provider}.cfg`);

    async function seed(provider: string): Promise<void> {
      const duplicate = { command: 'demo' };
      const other = { command: 'unrelated' };
      if (provider === 'claude') await fixture(path.join(home, '.claude.json'), { mcpServers: { duplicate, other } });
      else if (provider === 'codex') await fixture(path.join(project, '.codex', 'config.toml'),
        '[mcp_servers.duplicate]\ncommand = "demo"\n[mcp_servers.other]\ncommand = "unrelated"\n');
      else if (provider === 'qwen') await fixture(path.join(project, '.qwen', 'settings.json'), { mcpServers: { duplicate, other } });
      else await fixture(path.join(project, 'opencode.json'), { mcp: {
        duplicate: { type: 'local', command: ['demo'] }, other: { type: 'local', command: ['unrelated'] },
      } });
    }
    const env = () => ({ QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(home, 'system.json') });
    const plan = (provider: 'claude' | 'codex' | 'qwen' | 'opencode', projectRoot = project) =>
      readProviderMcpPlan(PROVIDERS[provider], { userHome: home, project, projectRoot, env: env() });

    it.each(['claude', 'codex', 'qwen', 'opencode'] as const)('%s: выключенная запись дубликат не отключает', async (provider) => {
      await seed(provider);
      await updateRegistry(() => [{ ...record(), enabled: false }]);
      expect(await plan(provider)).toBeUndefined();
      await updateRegistry(() => [record()]);
      expect(await plan(provider)).toBeDefined();
    });

    it.each(['claude', 'codex'] as const)('%s: запись с projects работает только в своём проекте', async (provider) => {
      await seed(provider);
      await updateRegistry(() => [{ ...record(), projects: ['/other'] }]);
      expect(await plan(provider, project)).toBeUndefined();
      expect(await plan(provider, '/other')).toBeDefined();
    });

    it('projectRoot отделён от папки запуска (worktree)', async () => {
      await seed('codex');
      await updateRegistry(() => [{ ...record(), projects: [project] }]);
      const worktree = path.join(home, 'worktree');
      await fixture(path.join(worktree, '.codex', 'config.toml'), '[mcp_servers.duplicate]\ncommand = "demo"\n');
      expect(await readProviderMcpPlan(PROVIDERS.codex, { userHome: home, project: worktree, projectRoot: project, env: env() }))
        .toEqual({ kind: 'codex', disabled: ['duplicate'] });
    });

    it('OAuth-запись отключает дубликат только после входа', async () => {
      await seed('codex');
      await updateRegistry(() => [{ ...record(), auth: 'oauth' as const }]);
      expect(await plan('codex')).toBeUndefined();
      await writeMcpSecret('mcp-oauth:demo', JSON.stringify({ tokens: { access_token: 'x' } }));
      expect(await plan('codex')).toEqual({ kind: 'codex', disabled: ['duplicate'] });
    });

    it('Claude: рабочая запись без дубликата — плана нет', async () => {
      await fixture(path.join(home, '.claude.json'), { mcpServers: { other: remaining } });
      await updateRegistry(() => [record()]);
      expect(await plan('claude')).toBeUndefined();
    });

    it('Claude: с дубликатом остаются прочие серверы, `parley` не попадает', async () => {
      await fixture(path.join(home, '.claude.json'), { mcpServers: { duplicate: { command: 'demo' }, other: remaining, parley: { command: 'p' } } });
      await fixture(path.join(project, '.mcp.json'), { mcpServers: { shared: { command: 'unrelated' } } });
      await updateRegistry(() => [record()]);
      const approved = [{ name: 'shared', file: path.join(project, '.mcp.json'), config: { command: 'unrelated' } }];
      expect(await readProviderMcpPlan(PROVIDERS.claude, { userHome: home, project, projectRoot: project, approvedProject: approved }))
        .toEqual({ kind: 'claude', servers: { other: remaining, shared: { command: 'unrelated' } } });
    });

    it('Claude: битый .claude.json — плана нет и есть предупреждение; отсутствующий файл — как раньше', async () => {
      await updateRegistry(() => [record()]);
      await fixture(path.join(home, '.claude.json'), '{ not json');
      const warn = vi.fn();
      expect(await readProviderMcpPlan(PROVIDERS.claude, { userHome: home, project, projectRoot: project, warn })).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      await rm(path.join(home, '.claude.json'));
      const quiet = vi.fn();
      expect(await readProviderMcpPlan(PROVIDERS.claude, { userHome: home, project, projectRoot: project, warn: quiet })).toBeUndefined();
      expect(quiet).not.toHaveBeenCalled();
    });

    it('абсолютная команда записи совпадает с именем из PATH у провайдера', async () => {
      const transport = { kind: 'stdio' as const, command: '/opt/homebrew/bin/npx', args: ['-y', 'x'], env: {} };
      const abs: McpServerRecord = { ...record(), transport, fingerprint: fingerprint(transport, { userHome: home }) };
      const bare = fingerprint({ ...transport, command: 'npx' }, { userHome: home });
      expect(planProviderMcp('codex', [abs], [{ provider: 'codex', file: fileFor('codex'), name: 'npx-x', fingerprint: bare }]))
        .toEqual({ kind: 'codex', disabled: ['npx-x'] });
      expect(planProviderMcp('claude', [abs], [{ provider: 'claude', file: fileFor('claude'), name: 'npx-x', fingerprint: bare, config: { command: 'npx' } }]))
        .toEqual({ kind: 'claude', servers: {} });
      await fixture(path.join(home, '.claude.json'), { mcpServers: { 'npx-x': { command: 'npx', args: ['-y', 'x'] } } });
      const { rows } = await discoverAll({ userHome: home, project, registry: [abs] });
      expect(rows.find((row) => row.title === 'npx-x')?.inRegistry).toEqual({ id: 'demo' });
    });
  });
});
