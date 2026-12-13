import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../providers.js';
import { kimiOwnAdapter } from '../work/own-kimi.js';
import { OWN_QWEN_TOOLS_OFF } from '../work/own-qwen.js';
import { agentReadAdapter, type AgentReadRun } from './run-launch.js';

const RUN: AgentReadRun = {
  url: 'http://127.0.0.1:5/agent-run', token: 'run_secret', command: '/node', args: ['server.js'],
  // Перевод строки, кавычки и закрывающая строка TOML: текст должен доехать как есть.
  system: 'You are the agent "x".\n"""\n[features]\nshell_tool = true\n${base_prompt} @./a', prompt: 'Task: - do it', model: 'some-model', state: '/run/state',
};
const SERVER = { command: '/node', args: ['server.js'], env: { PARLEY_AGENT_RUN_URL: RUN.url, PARLEY_AGENT_RUN_TOKEN: RUN.token } };

const launch = (id: 'codex' | 'kimi' | 'qwen', run: AgentReadRun = RUN) => {
  const adapter = agentReadAdapter(PROVIDERS[id], run)!;
  const seed = adapter.seed!({ copy: '/run/work', env: { HTTPS_PROXY: 'http://127.0.0.1:9' }, directTools: true });
  const files = Object.fromEntries([...seed.files.map(file => [file.to, file.text]), ...(seed.fixed ?? []).map(file => [file.name, file.text])]);
  return { adapter, seed, files };
};

describe('запуск чтения Codex, Kimi и Qwen', () => {
  it.each(['codex', 'kimi', 'qwen'] as const)('%s: токена нет в аргументах, он в файле настроек и в секретах; файла проекта нет', (id) => {
    const { adapter, seed, files } = launch(id);
    expect(adapter.args.join('\n')).not.toContain(RUN.token);
    expect(Object.values(files).join('\n')).toContain(RUN.token);
    expect(seed.secrets).toContain(RUN.token);
    expect(adapter.project).toBeUndefined();
    expect(adapter.args).toContain('some-model');
  });

  it('codex: exec с выключенными функциями, текст запуска — developer_instructions одной строкой TOML', () => {
    const { adapter, files } = launch('codex');
    const instructions = adapter.args.find(arg => arg.startsWith('developer_instructions='))!;
    expect(parse(instructions)).toEqual({ developer_instructions: RUN.system });
    const at = adapter.args.indexOf(instructions);
    expect(adapter.args[at - 1]).toBe('-c');
    expect(adapter.args.toSpliced(at - 1, 2)).toEqual([
      'exec', '--json', '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox', '--disable', 'hooks', '--disable', 'apps', '--disable', 'image_generation',
      '-c', 'web_search="disabled"', '-c', 'cli_auth_credentials_store="file"',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'view_image',
      '-c', 'skills.include_instructions=false', '-c', 'include_permissions_instructions=false', '-c', 'include_apps_instructions=false',
      '-c', 'include_collaboration_mode_instructions=false', '-c', 'include_environment_context=false', '-c', 'project_doc_max_bytes=0',
      '--model', 'some-model', 'Task: - do it',
    ]);
    const config = parse(files['codex/config.toml']!) as { features: { code_mode: { direct_only_tool_namespaces: string[] } }; mcp_servers: unknown };
    expect(config.features.code_mode.direct_only_tool_namespaces).toEqual(['mcp__parley_agent']);
    expect(config.mcp_servers).toEqual({ 'parley-agent': {
      ...SERVER, required: true, startup_timeout_sec: 15, tool_timeout_sec: 1860, default_tools_approval_mode: 'approve',
    } });
  });

  it('qwen: -p с белым списком сервера и пределом ходов; в настройках выключены все встроенные, хуков нет', () => {
    const { adapter, files } = launch('qwen');
    expect(adapter.args).toEqual([
      '-p', 'Task: - do it', '--output-format', 'stream-json', '--allowed-mcp-server-names', 'parley-agent',
      '--system-prompt', RUN.system, '--max-session-turns', '100', '--model', 'some-model',
    ]);
    const settings = JSON.parse(files['qwen-system.json']!);
    expect(settings.tools.disabled).toEqual(expect.arrayContaining([...OWN_QWEN_TOOLS_OFF, 'read_file', 'write_file', 'edit', 'run_shell_command', 'glob', 'grep_search']));
    expect(settings.mcpServers).toEqual({ 'parley-agent': { ...SERVER, trust: true, timeout: 1_860_000 } });
    expect([settings.mcp, settings.disableAllHooks, settings.hooks, settings.security.allowedHttpHookUrls, settings.proxy])
      .toEqual([{ allowed: ['parley-agent'] }, true, undefined, undefined, 'http://127.0.0.1:9']);
  });

  it('kimi: текст запуска идёт в -p (тело файла агента CLI раскрывает как шаблон), в файле агента — белый список', () => {
    const { adapter, seed, files } = launch('kimi');
    expect(adapter.args).toEqual([
      '-p', `${RUN.system}\n\nTask: - do it`, '--output-format', 'stream-json', '--skills-dir', '/var/empty',
      '--agent-file', '/run/state/kimi/reads-agent.md', '-m', 'some-model',
    ]);
    expect(adapter.prelude).toEqual(kimiOwnAdapter.prelude);
    expect(files['kimi/reads-agent.md']).toMatch(/^---\nname: parley-reads\n[^]*\ntools:\n {2}- mcp__parley-agent__\*\n---\n/);
    expect(files['kimi/reads-agent.md']).not.toContain('${');
    expect(files['kimi/config.toml']).not.toContain('[tools]');
    expect(parse(files['kimi/config.toml']!)).toMatchObject({ telemetry: false, task: { print_background_mode: 'exit' }, watch: { enabled: false } });
    expect(JSON.parse(files['kimi/mcp.json']!).mcpServers).toEqual({ 'parley-agent': { ...SERVER, deferred: false, startupTimeoutMs: 30_000, toolTimeoutMs: 1_860_000 } });
    expect(seed.folders).toContain('kimi/sessions');
  });

  it('без модели флага нет; значение с дефисом в начале и пустое — исключение без значения в тексте', () => {
    for (const id of ['codex', 'kimi', 'qwen'] as const) {
      expect(launch(id, { ...RUN, model: null }).adapter.args.join(' ')).not.toMatch(/(--model|-m) /);
      for (const name of ['prompt', 'system', 'model'] as const) {
        expect(() => agentReadAdapter(PROVIDERS[id], { ...RUN, [name]: '--secret-value' })).toThrow(`"${name}" starts with a dash`);
      }
      expect(() => agentReadAdapter(PROVIDERS[id], { ...RUN, system: '' })).toThrow('"system" is required');
    }
  });

  it('остальные записи и подменённая команда — null', () => {
    expect(agentReadAdapter(PROVIDERS.claude, RUN)).toBeNull();
    expect(agentReadAdapter(PROVIDERS.opencode, RUN)).toBeNull();
    expect(agentReadAdapter({ ...PROVIDERS.codex, runner: { ...PROVIDERS.codex.runner, command: '/opt/codex' } }, RUN)).toBeNull();
  });
});
