import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { buildRoleCatalog, resolveRoleChoice, type ResolvedRoleChoice } from '../roles/catalog.js';
import {
  CODEX_TUI_FLAGS, EFFORT_TOKEN, isClaudeCode, ownCopyKind, ownCopyShapeProblem, ownsHookToken, PROVIDERS,
  substituteArgs, type ProviderEntry,
} from '../providers.js';
import { roleId, sessionRole } from './agents.js';
import { codexPolicyArgs, trustArgs } from './codex-policy.js';
import { createGuestStore, findGuestSession } from './guest-store.js';
import type { GuestSessionTarget } from './guest-store.js';
import type { LaunchOptions, LaunchPlan } from './launch.js';
import { developerInstructions } from './session-layer.js';
import { workSettingsJson } from './settings-file.js';
import type { WorkSession } from './types.js';
import { GROK_ACP_ARGS } from '../grok-cli.js';
import { parseMarkdownFrontmatter } from '../skills/frontmatter.js';

/**
 * G26: перезапуск гостевого агента допустим только для возобновлённого раунда. Доказательство — долговечный
 * маркер раунда в хранилище (ставит только `resumeRound` после Finish), поэтому перезапуск посреди раунда
 * по-прежнему отказан.
 */
export function guestResumedRelaunch(target: GuestSessionTarget): boolean {
  const ref = findGuestSession(target);
  if (ref === null) return false;
  const state = createGuestStore(ref).state();
  return state.state === 'prepared' && state.roundSeq !== null;
}

/** The round continues an earlier one (G26): its agent has a new conversation and no owner preparation to repeat. */
export function guestRoundContinued(target: GuestSessionTarget): boolean {
  const ref = findGuestSession(target);
  return ref !== null && createGuestStore(ref).state().roundSeq !== null;
}

const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * The launch matches its mode: a copy has a base and a clone workspace, `here` has neither. A `null` workspace comes
 * from a resumed here round. Callers check the copy identity and the worktree themselves.
 */
export function guestLaunchShapeOk(session: Pick<WorkSession, 'guestLaunch' | 'workspace'>): boolean {
  const launch = session.guestLaunch;
  if (launch?.version !== 1) return false;
  if ('trusted' in launch && launch.trusted !== true) return false;
  if (launch.mode === 'here') return launch.base === undefined && session.workspace == null;
  return launch.mode === undefined && commitPattern.test(launch.base) && session.workspace?.kind === 'clone' && session.workspace.sha === launch.base;
}

/** Presence, including a damaged marker, never falls back to an unrestricted launch. */
export const isGuestSession = (session: Pick<WorkSession, 'guest' | 'guestLaunch'>): boolean =>
  session.guest !== undefined || session.guestLaunch !== undefined;

/** The one check of a trusted guest: a well-formed guest launch that carries `trusted === true`. A damaged marker is not trusted. */
export const isTrustedGuest = (session: Pick<WorkSession, 'guest' | 'guestLaunch' | 'workspace'>): boolean =>
  isGuestSession(session) && guestLaunchShapeOk(session) && session.guestLaunch?.trusted === true;

/** A guest that keeps the restricted launch: every guest that is not a trusted one, a damaged marker included. */
export const isSandboxedGuest = (session: Pick<WorkSession, 'guest' | 'guestLaunch' | 'workspace'>): boolean =>
  isGuestSession(session) && !isTrustedGuest(session);

/**
 * Допуск штатной команды выбранной записи; вход, профиль и структурированный диалог проверяет Host.
 */
export function guestProviderGate(entry: ProviderEntry): { ok: true; hookTokenEnv: 'PARLEY_HOOK_TOKEN' | 'PARLEY_HOOK_CAPABILITY' } | { ok: false; reason: string } {
  const kind = ownCopyKind(entry);
  if (kind === null) {
    if (entry.account !== undefined) {
      const trusted = PROVIDERS.claude.runner;
      if (entry.family !== 'claude' || entry.runner.command !== trusted.command || (['args', 'resumeArgs'] as const)
        .some(key => JSON.stringify(entry.runner[key] ?? []) !== JSON.stringify(trusted[key] ?? []))) {
        return { ok: false, reason: 'The selected account must use the standard Claude Code command and arguments' };
      }
      return { ok: true, hookTokenEnv: 'PARLEY_HOOK_CAPABILITY' };
    }
    if (entry.id === 'grok' || entry.id === 'opencode') {
      const trusted = PROVIDERS[entry.id];
      if (entry.family !== trusted.family || entry.runner.command !== trusted.runner.command || entry.argsOverridden === true) {
        return { ok: false, reason: 'The guest runner must use the standard provider command and arguments' };
      }
      return { ok: true, hookTokenEnv: 'PARLEY_HOOK_TOKEN' };
    }
    return { ok: false, reason: 'This provider has no verified isolated guest adapter' };
  }
  if (kind === 'shared') {
    if (ownCopyShapeProblem(entry) !== null) return { ok: false, reason: 'The guest runner must use the standard provider command and arguments' };
    return { ok: true, hookTokenEnv: 'PARLEY_HOOK_TOKEN' };
  }
  const shape = ownCopyShapeProblem(entry);
  if (shape === 'custom-command') return { ok: false, reason: 'The guest runner must use the standard Claude Code command and arguments' };
  if (shape === 'address') return { ok: false, reason: 'The provider address cannot be reached through the sandbox proxy' };
  // У GLM и своих провайдеров свой токен хуков (спека подписок 5.3, К13), как у обычного их запуска.
  return { ok: true, hookTokenEnv: ownsHookToken(entry) ? 'PARLEY_HOOK_CAPABILITY' : 'PARLEY_HOOK_TOKEN' };
}

/**
 * Метаданные роли проверяются до запуска; native Claude дополнительно нормализуется из выбранного документа.
 */
export function guestRoleProblem(role: ResolvedRoleChoice): string | null {
  if (role.nativeAgent !== null && role.role?.source !== 'claude') return 'Guest Chat cannot verify a native CLI agent role in the isolated copy';
  if (role.warnings.length > 0) return 'Guest Chat needs a resolvable role';
  if (role.role === null) return null;
  return null;
}

/** Inline native definitions outrank project files, so a changed clone cannot replace the selected role. */
export async function guestLaunchRole(choice: ResolvedRoleChoice): Promise<{ role: ResolvedRoleChoice; agents?: string }> {
  const problem = guestRoleProblem(choice);
  if (problem !== null) throw new Error(problem);
  if (choice.role?.source !== 'claude') return { role: choice };
  const handle = await open(choice.role.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 1048576) throw new Error('The selected native role document is unavailable');
    const bytes = Buffer.alloc(1048577);
    let size = 0;
    while (size < bytes.length) { const part = await handle.read(bytes, size, bytes.length - size, null); if (part.bytesRead === 0) break; size += part.bytesRead; }
    if (size > 1048576) throw new Error('The selected native role document is too large');
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally { await handle.close(); }
  const parsed = parseMarkdownFrontmatter(text);
  const header = /^\uFEFF?---[^\S\r\n]*\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/.exec(text);
  if (parsed.status !== 'valid' || !header || parsed.data.name !== choice.nativeAgent
    || typeof parsed.data.description !== 'string' || parsed.data.description === '') throw new Error('The selected native role changed or is invalid');
  const allowed = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'effort', 'permissionMode', 'color', 'maxTurns']);
  if (Object.keys(parsed.data).some(key => !allowed.has(key))) throw new Error('The selected native role uses settings without an isolated guest mapping');
  const tools = (value: unknown): string[] | undefined => {
    if (value === undefined) return undefined;
    const list = typeof value === 'string' ? value.split(',').map(item => item.trim()) : value;
    if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) throw new Error('The selected native role has invalid tool restrictions');
    return list;
  };
  const selected = tools(parsed.data.tools), denied = tools(parsed.data.disallowedTools);
  const guestTools = ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'AskUserQuestion'];
  if (selected?.some(tool => !guestTools.includes(tool))) throw new Error('The selected native role requires tools outside the isolated guest contract');
  if (parsed.data.permissionMode !== undefined && !['default', 'plan'].includes(String(parsed.data.permissionMode))) throw new Error('The selected native role requires an unsupported permission mode');
  const effective = (selected ?? guestTools).filter(tool => !denied?.includes(tool));
  const readOnly = choice.readOnly || parsed.data.permissionMode === 'plan' || effective.every(tool => ['Read', 'Grep', 'Glob', 'AskUserQuestion'].includes(tool));
  const metadata = Object.fromEntries(Object.entries(parsed.data).filter(([key]) => key !== 'name' && key !== 'color'));
  return { role: { ...choice, readOnly }, agents: JSON.stringify({ [choice.nativeAgent!]: { ...metadata, prompt: text.slice(header[0].length),
    ...(selected === undefined ? {} : { tools: selected }), ...(denied === undefined ? {} : { disallowedTools: denied }) } }) };
}

/** @deprecated Используйте `guestProviderGate`; оставлено для совместимости импортов. */
export function guestProviderProblem(entry: ProviderEntry): string | null {
  const gate = guestProviderGate(entry);
  return gate.ok ? null : gate.reason;
}

/**
 * Гостевой Codex идёт в настоящем TUI под внешней песочницей macOS: вложенный Seatbelt Codex не ставит
 * (`sandbox_mode="danger-full-access"`), одобрения остаются `on-request` (`never` у роли только для чтения),
 * хуки и чужие вызовы выключены, MCP нет, токен хуков остаётся у Host.
 */
const CODEX_GUEST_TEMPLATE: readonly string[] = [
  '--no-daemon',
  '--disable', 'hooks',
  '--disable', 'apps',
  '--disable', 'image_generation',
  '-c', 'web_search="disabled"',
  '-c', 'cli_auth_credentials_store="file"',
  '-c', 'sandbox_mode="danger-full-access"',
  '-c', 'mcp_servers={}',
  ...CODEX_TUI_FLAGS,
  '{approvals}',
  '{trust}',
  '-c', '{developerInstructions}',
  '--model', '{model}',
  '-c', 'model_reasoning_effort="{effort}"',
  '{prompt}',
];

/** The ordinary Chat/PTy receives only this role, the owner prompt and authenticated HTTP hooks.
 * `relaunch` (G26): a resumed round starts the agent again without repeating the owner preparation.
 * A `here` session has no copy: the agent works in `projectPath` itself. */
export async function planGuestLaunch(projectPath: string, session: WorkSession,
  mode: 'launch' | 'resume' | 'new', entry: ProviderEntry, options: LaunchOptions, relaunch = false): Promise<LaunchPlan> {
  const here = session.guestLaunch?.mode === 'here';
  if (mode !== 'launch' || (!relaunch && session.lifecycle !== 'pending') || options.ownSandbox !== true
    || session.guest?.state !== 'prepared' || !guestLaunchShapeOk(session)
    || session.worktree != null || options.forkFrom !== undefined || options.prompt !== undefined || options.handover !== undefined
    || options.model !== undefined && options.model !== session.model || options.effort !== undefined && options.effort !== session.effort) {
    throw new Error('The guest agent cannot restart, change mode or replace its saved launch choice');
  }
  const gate = guestProviderGate(entry);
  if (!gate.ok) throw new Error(gate.reason);
  const resolved = resolveRoleChoice(options.roleCatalog ?? buildRoleCatalog(), { roleId: roleId(sessionRole(session)), provider: session.provider, claudeCode: isClaudeCode(entry),
    ...(session.model === undefined ? {} : { model: session.model }), ...(session.effort === undefined ? {} : { effort: session.effort }) });
  const { role, agents } = await guestLaunchRole(resolved);
  if (options.hookUrl === undefined) throw new Error('Guest Chat needs its authenticated hook receiver');
  if (role.effort !== null && !EFFORT_TOKEN.test(role.effort)) throw new Error('Invalid guest role effort');
  const cwd = here ? projectPath : session.workspace!.path;
  const where = here ? 'Work in this project folder.' : 'Work only in this isolated project copy.';
  if (entry.id === 'codex') {
    const instructions = `${role.roleText}\n\n${where} Reply in this chat; Parley tools and other sessions are unavailable.`;
    const args = substituteArgs(CODEX_GUEST_TEMPLATE, {
      approvals: codexPolicyArgs(role, 'terminal'),
      trust: trustArgs({ project: cwd, cwd }),
      developerInstructions: developerInstructions(instructions),
      ...(role.model === null ? {} : { model: role.model }),
      ...(role.effort === null ? {} : { effort: role.effort }),
      ...(relaunch || session.task === '' ? {} : { prompt: `Owner preparation:\n${session.task}` }),
    });
    return { command: entry.runner.command, cwd, providerSessionId: randomUUID(), warnings: [],
      args, env: { PARLEY_SESSION_ID: session.id, PARLEY_SKILL_NAVIGATOR: '0' } };
  }
  if (ownCopyKind(entry) === 'shared' || entry.id === 'opencode' || entry.id === 'grok') {
    return { command: entry.runner.command, cwd, providerSessionId: randomUUID(), warnings: [],
      args: entry.id === 'kimi' ? ['--skills-dir', '/var/empty', 'acp']
        : entry.id === 'opencode' ? ['serve', '--stdio', '--hostname', '127.0.0.1'] : entry.id === 'grok' ? [...GROK_ACP_ARGS] : ['--acp'],
      env: { PARLEY_SESSION_ID: session.id, PARLEY_SKILL_NAVIGATOR: '0' } };
  }
  const settings = workSettingsJson({ guest: { readOnly: role.readOnly }, hookUrl: options.hookUrl, hookTokenEnv: gate.hookTokenEnv });
  const providerSessionId = randomUUID();
  return {
    command: entry.runner.command, cwd, providerSessionId, warnings: [],
    args: ['--session-id', providerSessionId, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--settings', settings, '--permission-mode', 'default', '--tools', 'Read,Grep,Glob,Bash,Edit,Write,NotebookEdit,AskUserQuestion',
      ...(role.readOnly ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : []),
      ...(agents === undefined ? [] : ['--agents', agents, '--agent', role.nativeAgent!]),
      '--append-system-prompt', `${role.roleText}\n\n${where} Reply in this chat; Parley tools and other sessions are unavailable.`,
      ...(role.model === null ? [] : ['--model', role.model]), ...(role.effort === null ? [] : ['--effort', role.effort]),
      ...(relaunch || session.task === '' ? [] : ['--', `Owner preparation:\n${session.task}`])],
    env: { PARLEY_SESSION_ID: session.id, PARLEY_SKILL_NAVIGATOR: '0' },
  };
}
