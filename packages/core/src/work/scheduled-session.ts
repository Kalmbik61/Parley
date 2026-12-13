import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { claudeStateFile } from './claude-trust.js';
import { parseVersion } from './channel.js';
import { ownCodexProjectArgs } from './own-codex.js';
import { MCP_SERVER_NAME } from '../names.js';
import { OWN_SESSION_TOOLS } from './own-session.js';
import { PROVIDERS, type ProviderEntry } from '../providers.js';
import { overrideValue } from './find-binary.js';

/** Admission for session timers. Recheck against the current registry at launch. */
export function scheduledSessionAllowed(entry: ProviderEntry): boolean {
  const stock = entry.id === 'codex' ? PROVIDERS.codex
    : entry.id === 'glm' ? PROVIDERS.glm
    : entry.id === 'claude' || entry.account?.kind === 'claude-account' ? PROVIDERS.claude
    : undefined;
  if (stock === undefined || entry.family !== stock.family || entry.argsOverridden
    || entry.runner.command !== stock.runner.command || overrideValue(stock.runner.command, process.env) !== undefined
    || entry.runner.mcpConfig !== stock.runner.mcpConfig) return false;
  return (['args', 'resumeArgs', 'env'] as const).every(
    key => JSON.stringify(entry.runner[key]) === JSON.stringify(stock.runner[key]),
  );
}

/** Built-in Claude tools offered in the absence of a permission prompt. */
export function scheduledClaudeTools(readOnly: boolean): string[] {
  return ['Read', 'Glob', 'Grep', ...(readOnly ? [] : ['Edit', 'Write', 'NotebookEdit'])];
}

export function scheduledClaudePermissions(readOnly: boolean) {
  return {
    blockWritesOutsideWorkingDirectories: true as const,
    allow: [
      ...scheduledClaudeTools(readOnly),
      ...OWN_SESSION_TOOLS.map(tool => `mcp__${MCP_SERVER_NAME}__${tool}`),
    ],
    deny: [
      'Bash', 'PowerShell',
      'Edit(./.parley)', 'Edit(./.parley/**)', 'Edit(./.harnas)', 'Edit(./.harnas/**)',
      ...(readOnly ? ['Edit', 'Write', 'NotebookEdit'] : []),
    ],
  };
}

export const SCHEDULED_SESSION_GUIDANCE = [
  'You are running a scheduled task in this project.',
  'Use only the tools provided. Your Parley tools are report, check_inbox and wait_for.',
  'Never ask for a permission or wait for one. If a restriction prevents completing the task, call report with status failed and describe the restriction without including tool arguments or secrets.',
  'When the task is complete, call report with status done and end the turn.',
].join('\n');

/** Versions with the write boundary used by this profile. */
export const scheduledSessionMinVersion = (entry: ProviderEntry): string =>
  entry.id === 'codex' ? '0.177.1' : '2.1.314';

export function scheduledSessionVersionAllowed(entry: ProviderEntry, version: string | null): boolean {
  const have = version === null ? null : parseVersion(version);
  const need = parseVersion(scheduledSessionMinVersion(entry))!;
  if (have === null) return false;
  const index = have.findIndex((component, i) => component !== need[i]);
  return index === -1 || have[index]! > need[index]!;
}

export async function scheduledClaudeProjectTrusted(entry: ProviderEntry, projectPath: string): Promise<boolean> {
  try {
    const file = await claudeStateFile(entry.runner.configDir, process.env.HOME ?? homedir());
    const data = JSON.parse(await readFile(file, 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    for (let folder = await realpath(projectPath); ; folder = path.dirname(folder)) {
      if (data.projects?.[folder]?.hasTrustDialogAccepted === true) return true;
      if (folder === path.dirname(folder)) return false;
    }
  } catch {
    return false;
  }
}

/** Managed files can supply their own hooks or MCP even when normal settings sources are off. */
export async function scheduledClaudeConfigAllowed(): Promise<boolean> {
  const system = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode')
    : '/etc/claude-code';
  try {
    for (const name of ['managed-settings.json', 'managed-settings.d', 'managed-mcp.json']) {
      if (!await absent(path.join(system, name))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SAFE_CODEX_CONFIG = new Set([
  'approval_policy', 'approvals_reviewer', 'model', 'model_reasoning_effort', 'model_verbosity',
  'model_context_window', 'model_auto_compact_token_limit', 'cli_auth_credentials_store', 'mcp_oauth_credentials_store',
  'personality', 'projects', 'project_root_markers', 'sandbox_mode', 'sandbox_workspace_write', 'mcp_servers', 'tui',
  'check_for_update_on_startup', 'analytics', 'feedback', 'history', 'web_search', 'features',
]);

const CODEX_FEATURES_OFF = [
  'apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'tool_suggest', 'hooks', 'goals', 'memories',
  'image_generation', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access',
  'in_app_browser', 'in_app_local_automation', 'in_app_updates', 'computer_use',
  'multi_agent', 'multi_agent_v2', 'sleep_tool', 'tui_workspace', 'unified_exec_tty',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'daemon_auto_start', 'daemon_updates',
];

function codexConfigError(): Error {
  return new Error('Codex configuration is incompatible with the unattended session profile. Use a compatible configuration or an available Reads or Own mode.');
}

export function scheduledCodexHome(cwd: string): string {
  return process.env.CODEX_HOME ? path.resolve(cwd, process.env.CODEX_HOME)
    : path.join(process.env.HOME ?? homedir(), '.codex');
}

async function absent(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw codexConfigError();
  }
}

async function canonicalCodexHome(home: string): Promise<string> {
  // Codex can create its home on launch. Resolve any aliases in the existing path first.
  let ancestor = home;
  while (await absent(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw codexConfigError();
    ancestor = parent;
  }
  try {
    return path.join(await realpath(ancestor), path.relative(ancestor, home));
  } catch {
    throw codexConfigError();
  }
}

/** Check disk layers that can add processes or grant exec-policy exceptions. */
export async function scheduledCodexConfigArgs(cwd: string): Promise<string[]> {
  const canonicalHome = await canonicalCodexHome(scheduledCodexHome(cwd));
  const canonicalCwd = await realpath(cwd);
  if (canonicalHome === canonicalCwd || canonicalHome.startsWith(path.join(canonicalCwd, path.sep))) throw codexConfigError();
  const roots = new Set([canonicalHome, '/etc/codex']);
  for (let folder = canonicalCwd; ; folder = path.dirname(folder)) {
    roots.add(path.join(folder, '.codex'));
    if (folder === path.dirname(folder)) break;
  }

  for (const root of roots) {
    for (const name of ['managed_config.toml', 'requirements.toml', 'rules']) {
      if (!await absent(path.join(root, name))) {
        // An empty rules directory is created by normal Codex use.
        if (name === 'rules' && (await readdir(path.join(root, name))).length === 0) continue;
        throw codexConfigError();
      }
    }
    if (root !== canonicalHome && !await absent(path.join(root, 'config.toml'))) throw codexConfigError();
  }
  const file = path.join(canonicalHome, 'config.toml');
  if (await absent(file)) return [];
  try {
    const source = await readFile(file, 'utf8');
    const config = parse(source);
    if (Object.keys(config).some(key => !SAFE_CODEX_CONFIG.has(key))) throw codexConfigError();
    // In 0.177.1, default_permissions from session flags takes precedence over
    // a file's legacy sandbox_mode. Permit the ordinary workspace-write baseline.
    if (config.sandbox_mode !== undefined && config.sandbox_mode !== 'workspace-write') throw codexConfigError();
    const features = config.features;
    if (features !== undefined && (typeof features !== 'object' || features === null
      || Object.entries(features).some(([name, value]) => value !== false && !CODEX_FEATURES_OFF.includes(name)))) {
      throw codexConfigError();
    }
    return ownCodexProjectArgs(source);
  } catch {
    throw codexConfigError();
  }
}

/** Use a single override table so disabled servers cannot replace the Parley server. */
export function scheduledCodexMcpOverride(parley: string, foreign: readonly string[]): string {
  const own = parley.slice(parley.indexOf('=') + 1, -1);
  const tools = OWN_SESSION_TOOLS.map(tool => JSON.stringify(tool)).join(',');
  const others = foreign[1]?.slice('mcp_servers={'.length, -1);
  return `mcp_servers={${MCP_SERVER_NAME}=${own},enabled_tools=[${tools}]}${others ? `,${others}` : ''}}`;
}

/** Codex's named workspace-write profile also protects Parley state inside the workspace. */
export function scheduledCodexPolicy(readOnly: boolean): string[] {
  const files = readOnly ? '' : ',":workspace_roots"={"."="write",".git"="read",".codex"="read",".agents"="read",".parley"="read",".harnas"="read"}';
  return [
    '-c', 'approval_policy="never"',
    '-c', 'default_permissions="parley-scheduled"',
    '-c', `permissions.parley-scheduled={filesystem={":root"="read"${files}},network={enabled=false}}`,
    '-c', 'sandbox_workspace_write={writable_roots=[],network_access=false,exclude_slash_tmp=true,exclude_tmpdir_env_var=true}',
    '-c', 'web_search="disabled"',
    '-c', 'tui.status_line_provider="default"',
    '-c', 'notify=[]',
    ...CODEX_FEATURES_OFF.flatMap(name => ['-c', `features.${name}=false`]),
  ];
}
