import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { isClaudeCode, isTrusted, qwenHome, qwenSystemSettingsPath, resolveMainCheckout, scheduledClaudeProjectTrusted, scheduledClaudeStateFile, type ProviderEntry } from '@parley/core';
import { object } from '../capabilities/redact.js';
import { grokProfilePath } from '../grok/native-terminal.js';
import { hostText, type HostText } from '../host-text.js';
import { readClaudeLaunchServers } from '../mcp-discovery/claude.js';
import { parseJsonc } from '../mcp-discovery/jsonc.js';
import { kimiHome } from '../providers/kimi-env.js';

async function qwenTrustMap(cwd: string): Promise<Record<string, unknown> | null> {
  const file = path.resolve(cwd, process.env.QWEN_CODE_TRUSTED_FOLDERS_PATH || path.join(qwenHome(), 'trustedFolders.json'));
  try {
    return object(parseJsonc(await readFile(file, 'utf8')));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

async function qwenFolderTrust(entries: Record<string, unknown>, folder: string, cwd: string): Promise<'trusted' | 'denied' | 'unset'> {
  let decision: 'trusted' | 'denied' | 'unset' = 'unset';
  let deepest = -1;
  for (const [rulePath, level] of Object.entries(entries)) {
    if (level !== 'TRUST_FOLDER' && level !== 'TRUST_PARENT' && level !== 'DO_NOT_TRUST') continue;
    const rule = path.resolve(cwd, level === 'TRUST_PARENT' ? path.dirname(rulePath) : rulePath);
    const canonical = await realpath(rule).catch(() => rule);
    for (const root of [rule, canonical]) {
      const relative = path.relative(root, folder);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      const depth = root.split(path.sep).filter(Boolean).length;
      if (depth < deepest || (depth === deepest && level !== 'DO_NOT_TRUST')) continue;
      decision = level === 'DO_NOT_TRUST' ? 'denied' : 'trusted';
      deepest = depth;
    }
  }
  return decision;
}

/** Qwen checks folder trust using system, user and system-default settings before loading workspace settings. */
async function qwenFolderTrustRequired(cwd: string): Promise<boolean> {
  const system = path.resolve(cwd, qwenSystemSettingsPath());
  const defaults = process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH || path.join(path.dirname(system), 'system-defaults.json');
  for (const file of [system, path.join(qwenHome(), 'settings.json'), path.resolve(cwd, defaults)]) {
    try {
      const settings = object(parseJsonc(await readFile(file, 'utf8')));
      if (settings === null) return true;
      const enabled = object(object(settings.security)?.folderTrust)?.enabled;
      if (enabled !== undefined) return enabled !== false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

async function kimiTrustDisabled(home: string): Promise<boolean> {
  try {
    return object(parseToml(await readFile(path.join(home, 'config.toml'), 'utf8')).workspace)?.require_trust === false;
  } catch {
    return false;
  }
}

async function kimiFolderTrusted(home: string, folder: string): Promise<boolean> {
  const dir = path.join(home, 'workspace-trust');
  const hash = createHash('sha256').update(folder).digest('hex').slice(0, 12);
  try {
    const files = (await readdir(dir)).filter(file => file.startsWith('wd_') && file.endsWith(`_${hash}`));
    if (files.length !== 1) return false;
    const grant = object(JSON.parse(await readFile(path.join(dir, files[0]!), 'utf8')));
    return grant?.root === folder && typeof grant.trustedAt === 'number' && Number.isFinite(grant.trustedAt) && grant.trustedAt > 0;
  } catch {
    return false;
  }
}

function grokFolderTrust(folders: Record<string, unknown> | null, cwd: string): boolean | undefined {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const trust = object(folders?.[folder])?.trusted;
    if (typeof trust === 'boolean') return trust;
    if (folder === path.dirname(folder)) return undefined;
  }
}

interface ScheduledLaunchTrust {
  problem: HostText | null;
  qwenTrust?: Record<string, unknown>;
}

/** A different cwd is allowed only after the caller verifies the session's linked Git worktree. */
export async function scheduledLaunchTrust(
  entry: ProviderEntry,
  projectPath: string,
  cwd = projectPath,
  boundKimiHome?: string,
  spawnEnv?: NodeJS.ProcessEnv,
): Promise<ScheduledLaunchTrust> {
  if (entry.family === 'codex') {
    return { problem: await isTrusted(projectPath) ? null : hostText('scheduledSessionTrust') };
  }
  if (isClaudeCode(entry)) {
    const trusted = await scheduledClaudeProjectTrusted(entry, projectPath, cwd,
      spawnEnv === undefined ? { allowParleyGrant: true } : { env: spawnEnv });
    return { problem: trusted ? null : hostText(spawnEnv === undefined ? 'scheduledSessionClaudeTrust' : 'scheduledSessionClaudeTrustUnconfirmed') };
  }
  if (entry.family === 'qwen' || entry.id === 'kimi' || entry.family === 'grok') {
    const problem = hostText('scheduledSessionNativeTrust', { provider: entry.label });
    const project = await realpath(projectPath).catch(() => null);
    const checkout = cwd === projectPath ? project : await realpath(cwd).catch(() => null);
    if (project === null || checkout === null) return { problem };
    if (entry.family === 'qwen') {
      const entries = await qwenTrustMap(checkout);
      if (entries === null) return { problem };
      const projectTrust = await qwenFolderTrust(entries, project, checkout);
      const trust = checkout === project ? projectTrust : await qwenFolderTrust(entries, checkout, checkout);
      if (projectTrust === 'denied' || trust === 'denied') return { problem };
      if (!(await qwenFolderTrustRequired(checkout))) return { problem: null };
      if (projectTrust !== 'trusted') return { problem };
      if (trust === 'trusted') return { problem: null };
      return { problem: null, qwenTrust: { ...entries, [checkout]: 'TRUST_FOLDER' } };
    }
    if (entry.family === 'grok') {
      try {
        const file = path.join(await grokProfilePath(), 'trusted_folders.toml');
        const folders = object(parseToml(await readFile(file, 'utf8')).folders);
        const trust = grokFolderTrust(folders, checkout) ?? grokFolderTrust(folders, project);
        return { problem: trust === true ? null : problem };
      } catch {
        return { problem };
      }
    }
    const home = boundKimiHome ?? await kimiHome(process.env, cwd);
    // Kimi 2.10.1 keeps one receipt per repository, under the main checkout: a linked worktree and a subfolder
    // inherit it, and a receipt for the worktree itself is ignored. Nothing has to be written for the copy.
    // An older Kimi that still asks per folder shows its trust screen, which refuses an unattended start.
    const root = await resolveMainCheckout(project) ?? project;
    return { problem: await kimiTrustDisabled(home) || await kimiFolderTrusted(home, root) ? null : problem };
  }
  return { problem: null };
}

export async function scheduledSessionProblem(
  entry: ProviderEntry,
  projectPath: string,
): Promise<HostText | null> {
  return (await scheduledLaunchTrust(entry, projectPath)).problem;
}

export async function scheduledClaudeMcpServers(entry: ProviderEntry, cwd: string): Promise<string[]> {
  const userHome = homedir();
  const file = await scheduledClaudeStateFile(entry, cwd);
  const servers = await readClaudeLaunchServers({ userHome, project: cwd }, { file, provider: entry.id });
  return servers.map(server => server.name);
}
