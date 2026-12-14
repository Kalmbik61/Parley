import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeConfigDirFor, type ProviderEntry } from '../providers.js';
import type { ResolvedRoleChoice } from '../roles/catalog.js';
import { assertRoleDelivery } from './agents.js';
import { claudeStateFile, readClaudeTrustMarks, serialClaudeTrust } from './claude-trust.js';
import { OPENCODE_AUTO_FLAG } from './opencode-role.js';
import { resolveSharedProjectContext } from './project-context.js';
import { parleyHome } from './store.js';
import { readTrust } from './trust.js';
import { checkoutGitDir } from './worktree.js';

export function scheduledClaudeProfile(entry: ProviderEntry, cwd: string, env?: NodeJS.ProcessEnv) {
  const launchEnv = env ?? { ...process.env, ...entry.runner.env };
  const configDir = env === undefined
    ? claudeConfigDirFor(entry, launchEnv)
    : launchEnv.CLAUDE_CONFIG_DIR;
  return {
    configDir: configDir ? path.resolve(cwd, configDir) : undefined,
    home: launchEnv.HOME ?? homedir(),
  };
}

export function scheduledClaudeStateFile(entry: ProviderEntry, cwd: string): Promise<string> {
  const { configDir, home } = scheduledClaudeProfile(entry, cwd);
  return claudeStateFile(configDir, home);
}

/** Only the read-only admission check may substitute exact Parley consent for a native mark. */
export async function scheduledClaudeProjectTrusted(
  entry: ProviderEntry, projectPath: string, cwd = projectPath,
  options: { allowParleyGrant?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  try {
    const project = await realpath(projectPath);
    const checkout = await realpath(cwd);
    const context = await resolveSharedProjectContext(project);
    if (context.kind === 'unavailable') return false;
    const root = context.kind === 'git' ? context.mainRoot : path.parse(project).root;
    if (checkout !== project) {
      if (context.kind !== 'git' || !(await lstat(cwd)).isDirectory()) return false;
      const commonDir = path.join(root, '.git');
      const gitDir = await checkoutGitDir(commonDir, checkout);
      if (gitDir === null || gitDir === commonDir) return false;
    }

    // Claude also accepts trust for its canonical Git root. Directory inheritance ends at the current checkout.
    const boundary = context.kind === 'git' ? (checkout === project ? context.checkoutRoot : checkout) : root;
    const keys = new Set([root]);
    for (let folder = checkout; ; folder = path.dirname(folder)) {
      keys.add(folder);
      if (folder === boundary) break;
    }
    const { configDir, home } = scheduledClaudeProfile(entry, checkout, options.env);
    return await serialClaudeTrust(async () => {
      const parley = parleyHome();
      const { folders } = await readTrust(parley);
      if (options.allowParleyGrant && Object.hasOwn(folders, project)) return true;
      const file = await claudeStateFile(configDir, home);
      const data = JSON.parse(await readFile(file, 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
      const accepted = new Set([...keys].filter(folder => data?.projects?.[folder]?.hasTrustDialogAccepted === true));
      if (accepted.size === 0) return false;
      const target = await realpath(file);
      // An outstanding withdrawal must not turn a Parley mark into independent Claude consent.
      for (const mark of await readClaudeTrustMarks(parley)) {
        if (accepted.has(mark.folder) && !Object.hasOwn(folders, mark.folder)
          && (mark.file === file || await realpath(mark.file).catch(() => null) === target)) accepted.delete(mark.folder);
      }
      return accepted.size > 0;
    });
  } catch {
    return false;
  }
}

const CODEX_POLICY_KEYS = /^(?:approval_policy|approvals_reviewer|sandbox_mode|default_permissions)\s*=/;

/** A trailing slot is positional only if the options before it are complete on their own. */
export function assertScheduledPromptPosition(entry: ProviderEntry, role: ResolvedRoleChoice): void {
  const message = 'The scheduled runner must use {prompt} only as the final positional argument.';
  for (const template of [entry.runner.args ?? [], entry.runner.resumeArgs ?? []]) {
    const slot = template.indexOf('{prompt}');
    if (slot === -1) continue;
    if (slot !== template.length - 1) throw new Error(message);
    const end = template[slot - 1] === '--' ? slot - 1 : slot;
    try {
      assertRoleDelivery(entry, role, [template.slice(0, end)]);
    } catch (cause) {
      throw new Error(message, { cause });
    }
  }
}

function scheduledAutoTemplate(template: readonly string[], kind: 'qwen' | 'opencode'): string[] {
  const qwen = kind === 'qwen';
  const flag = qwen ? '--approval-mode' : OPENCODE_AUTO_FLAG;
  const args: string[] = [];
  let modeIndex: number | undefined;
  for (let index = 0; index < template.length; index++) {
    const arg = template[index]!;
    if (arg === flag || (!qwen && (arg === '{autoFlag}' || arg.startsWith(`${flag}=`)))) {
      modeIndex ??= args.length;
      if (qwen) index++;
      continue;
    }
    if (arg === '--' || arg === '{prompt}') modeIndex ??= args.length;
    args.push(arg);
  }
  args.splice(modeIndex ?? args.length, 0, ...(qwen ? [flag, '{approvalMode}'] : ['{autoFlag}']));
  return args;
}

/** Normalize automatic mode and the Parley MCP route after the original runner has passed role validation. */
export function scheduledRunnerTemplate(template: readonly string[], kind: 'codex' | 'claude' | 'qwen' | 'opencode'): {
  args: string[];
  settings?: string;
  claudeMcpConfigs?: string[];
} {
  if (kind === 'qwen' || kind === 'opencode') return { args: scheduledAutoTemplate(template, kind) };
  const codex = kind === 'codex';
  if (template.some((arg, index) => {
    if (arg !== '{mcpConfig}') return false;
    const flag = template[index - 1];
    return codex ? flag !== '-c' && flag !== '--config' : flag !== '--mcp-config';
  })) throw new Error('The scheduled runner must pass {mcpConfig} through its native MCP configuration option.');

  const args: string[] = [];
  const claudeMcpConfigs: string[] = [];
  let settings: string | undefined;
  for (let index = 0; index < template.length; index++) {
    const arg = template[index]!;
    if (codex && arg === '-a') {
      index++;
      continue;
    }
    if (codex && (arg === '-c' || arg === '--config')) {
      const config = template[++index];
      if (config !== undefined && config !== '{mcpConfig}' && !CODEX_POLICY_KEYS.test(config.trimStart())) args.push(arg, config);
      continue;
    }
    if (!codex && arg === '--mcp-config') {
      const config = template[++index];
      if (config !== undefined && config !== '{mcpConfig}') claudeMcpConfigs.push(config);
      if (!args.includes('{mcpConfig}')) args.push('--mcp-config', '{mcpConfig}');
      continue;
    }
    if (!codex && arg === '--settings') {
      settings = template[++index];
      if (!args.includes('{settingsFile}')) args.push('--settings', '{settingsFile}');
      continue;
    }
    args.push(arg);
  }

  // Custom templates may omit the policy, trust/settings or Parley MCP slots from the stock runner.
  if (codex) {
    const start = args[0] === 'resume' ? 2 : 0;
    if (!args.includes('{trust}')) args.splice(start, 0, '{trust}');
    if (!args.includes('{approvals}')) args.splice(start, 0, '{approvals}');
    if (!args.includes('{sandbox}')) args.splice(start, 0, '-c', '{sandbox}');
    // The session's Parley server comes after literal config overrides, before the prompt.
    const end = args.at(-1) === '{prompt}' ? args.length - (args.at(-2) === '--' ? 2 : 1) : args.length;
    args.splice(end, 0, '-c', '{mcpConfig}');
  } else {
    if (!args.includes('{settingsFile}')) args.unshift('--settings', '{settingsFile}');
    if (!args.includes('{mcpConfig}')) args.unshift('--mcp-config', '{mcpConfig}');
  }
  return {
    args,
    ...(settings === undefined || settings === '{settingsFile}' ? {} : { settings }),
    ...(claudeMcpConfigs.length === 0 ? {} : { claudeMcpConfigs }),
  };
}
