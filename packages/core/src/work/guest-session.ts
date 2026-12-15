import { randomUUID } from 'node:crypto';
import { BUILTIN_ROLES } from '../roles/builtin.js';
import { buildRoleCatalog, resolveRoleChoice, type ResolvedRoleChoice } from '../roles/catalog.js';
import { EFFORT_TOKEN, ownCopyKind, PROVIDERS, type ProviderEntry } from '../providers.js';
import { roleId, sessionRole } from './agents.js';
import type { LaunchOptions, LaunchPlan } from './launch.js';
import { workSettingsJson } from './settings-file.js';
import type { WorkSession } from './types.js';

/** Presence, including a damaged marker, never falls back to an unrestricted launch. */
export const isGuestSession = (session: Pick<WorkSession, 'guest' | 'guestLaunch'>): boolean =>
  session.guest !== undefined || session.guestLaunch !== undefined;

export function guestProviderProblem(entry: ProviderEntry): string | null {
  if (ownCopyKind(entry) !== 'subscription') return 'Only Claude Code with a separate agent sign-in token has verified guest isolation';
  const trusted = PROVIDERS.claude.runner;
  if (entry.runner.command !== trusted.command || (['args', 'resumeArgs'] as const)
    .some(key => JSON.stringify(entry.runner[key] ?? []) !== JSON.stringify(trusted[key] ?? []))) {
    return 'The guest runner must use the standard Claude Code command and arguments';
  }
  return null;
}

export function guestRoleProblem(role: ResolvedRoleChoice): string | null {
  const verified = BUILTIN_ROLES.find(item => ['builtin:planner', 'builtin:debugger'].includes(item.id) && item.id === role.role?.id);
  return verified !== undefined && role.role?.source === 'builtin' && role.role.prompt === verified.prompt
    && role.readOnly === verified.readOnly && role.nativeAgent === null && role.warnings.length === 0
    ? null : 'Guest Chat is verified only with the built-in Planner and Debugger roles';
}

/** The ordinary Chat/PTy receives only this role, the owner prompt and authenticated HTTP hooks. */
export function planGuestLaunch(session: WorkSession,
  mode: 'launch' | 'resume' | 'new', entry: ProviderEntry, options: LaunchOptions): LaunchPlan {
  if (mode !== 'launch' || session.lifecycle !== 'pending' || options.ownSandbox !== true
    || session.guest?.state !== 'prepared' || session.guestLaunch?.version !== 1 || session.workspace?.kind !== 'clone'
    || session.worktree != null || options.forkFrom !== undefined || options.prompt !== undefined || options.handover !== undefined
    || options.model !== undefined && options.model !== session.model || options.effort !== undefined && options.effort !== session.effort) {
    throw new Error('The guest agent cannot restart, change mode or replace its saved launch choice');
  }
  const providerProblem = guestProviderProblem(entry);
  if (providerProblem !== null) throw new Error(providerProblem);
  const role = resolveRoleChoice(buildRoleCatalog(), { roleId: roleId(sessionRole(session)), provider: session.provider,
    ...(session.model === undefined ? {} : { model: session.model }), ...(session.effort === undefined ? {} : { effort: session.effort }) });
  const roleProblem = guestRoleProblem(role);
  if (roleProblem !== null) throw new Error(roleProblem);
  if (options.hookUrl === undefined) throw new Error('Guest Chat needs its authenticated hook receiver');
  if (role.effort !== null && !EFFORT_TOKEN.test(role.effort)) throw new Error('Invalid guest role effort');
  const settings = workSettingsJson({ guest: { readOnly: role.readOnly }, hookUrl: options.hookUrl });
  const providerSessionId = randomUUID();
  return {
    command: entry.runner.command, cwd: session.workspace.path, providerSessionId, warnings: [],
    args: ['--session-id', providerSessionId, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--settings', settings, '--permission-mode', 'default', '--tools', 'Read,Grep,Glob,Bash,Edit,Write,NotebookEdit,AskUserQuestion',
      ...(role.readOnly ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : []),
      '--append-system-prompt', `${role.roleText}\n\nWork only in this isolated project copy. Reply in this chat; Parley tools and other sessions are unavailable.`,
      ...(role.model === null ? [] : ['--model', role.model]), ...(role.effort === null ? [] : ['--effort', role.effort]),
      ...(session.task === '' ? [] : ['--', `Owner preparation:\n${session.task}`])],
    env: { PARLEY_SESSION_ID: session.id, PARLEY_SKILL_NAVIGATOR: '0' },
  };
}
