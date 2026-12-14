import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeConfigDirFor, type ProviderEntry } from '../providers.js';
import { claudeStateFile } from './claude-trust.js';
import { OPENCODE_AUTO_FLAG } from './opencode-role.js';

export function scheduledClaudeStateFile(entry: ProviderEntry, cwd: string): Promise<string> {
  const configDir = claudeConfigDirFor(entry, process.env);
  return claudeStateFile(configDir === undefined ? undefined : path.resolve(cwd, configDir), process.env.HOME ?? homedir());
}

export async function scheduledClaudeProjectTrusted(entry: ProviderEntry, projectPath: string, cwd = projectPath): Promise<boolean> {
  try {
    const file = await scheduledClaudeStateFile(entry, cwd);
    const data = JSON.parse(await readFile(file, 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    for (let folder = await realpath(projectPath); ; folder = path.dirname(folder)) {
      if (data.projects?.[folder]?.hasTrustDialogAccepted === true) return true;
      if (folder === path.dirname(folder)) return false;
    }
  } catch {
    return false;
  }
}

const CODEX_POLICY_KEYS = /^(?:approval_policy|approvals_reviewer|sandbox_mode|default_permissions)\s*=/;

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

/** Normalize automatic mode only after the original runner has passed role validation. */
export function scheduledRunnerTemplate(template: readonly string[], kind: 'codex' | 'claude' | 'qwen' | 'opencode'): { args: string[]; settings?: string } {
  if (kind === 'qwen' || kind === 'opencode') return { args: scheduledAutoTemplate(template, kind) };
  const codex = kind === 'codex';
  const args: string[] = [];
  let settings: string | undefined;
  for (let index = 0; index < template.length; index++) {
    const arg = template[index]!;
    if (codex && arg === '-a') {
      index++;
      continue;
    }
    if (codex && (arg === '-c' || arg === '--config')) {
      const config = template[++index];
      if (config !== undefined && !CODEX_POLICY_KEYS.test(config.trimStart())) args.push(arg, config);
      continue;
    }
    if (!codex && arg === '--settings') {
      settings = template[++index];
      if (!args.includes('{settingsFile}')) args.push('--settings', '{settingsFile}');
      continue;
    }
    args.push(arg);
  }

  // Custom templates may omit the policy or trust/settings slots from the stock runner.
  if (codex) {
    const start = args[0] === 'resume' ? 2 : 0;
    if (!args.includes('{trust}')) args.splice(start, 0, '{trust}');
    if (!args.includes('{approvals}')) args.splice(start, 0, '{approvals}');
    if (!args.includes('{sandbox}')) args.splice(start, 0, '-c', '{sandbox}');
  } else if (!args.includes('{settingsFile}')) {
    args.unshift('--settings', '{settingsFile}');
  }
  return { args, ...(settings === undefined || settings === '{settingsFile}' ? {} : { settings }) };
}
