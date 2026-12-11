import { assertRoleDelivery, OWN_COPY_MIN_VERSIONS, ownCopyBlock, RoleChoiceError } from '@parley/core';
import type { OwnCopyBlock, ProviderEntry, ResolvedRoleChoice } from '@parley/core';
import type { AppLocale } from '@parley/core/i18n';

import { hostText, type HostText } from '../host-text.js';
import { agentRunReason } from './run-ready.js';

export type AgentModeStatus =
  | { ok: true; hint?: string }
  | { ok: false; reason: string };

export interface AgentModes {
  reads: AgentModeStatus;
  session: AgentModeStatus;
  own: AgentModeStatus;
}

export interface AgentModeCheckDeps {
  /** Обычная готовность провайдера: причина отказа или `null`. */
  ready(entry: ProviderEntry): Promise<string | null>;
  /** Версия CLI из кэша хоста; `null` — не узнали. */
  version(command: string): string | null;
  /** Язык подсказки и причин отказа; без него — английский. */
  locale?: AppLocale | undefined;
}

function parleyWritableRole(provider: string): ResolvedRoleChoice {
  return {
    role: {
      source: 'parley', id: 'parley:agent', name: 'Agent', description: '', provider: 'claude',
      prompt: 'parley-agent', readOnly: false, tools: [],
    },
    provider,
    model: null,
    effort: null,
    roleText: 'parley-agent',
    nativeAgent: null,
    readOnly: false,
    sandboxMode: null,
    warnings: [],
  };
}

function roleChoiceErrorText(code: RoleChoiceError['code']): HostText {
  switch (code) {
    case 'role-permissions-unavailable':
      return hostText('agentRolePermissionsUnavailable');
    case 'role-missing':
      return hostText('agentRoleMissing');
    case 'role-provider-mismatch':
      return hostText('agentRoleProviderMismatch');
    case 'role-context-unverified':
      return hostText('agentRoleContextUnverified');
  }
}

async function sessionModeStatus(entry: ProviderEntry, notReady: string | null, locale: AppLocale | undefined): Promise<AgentModeStatus> {
  if (notReady !== null) return { ok: false, reason: notReady };
  try {
    assertRoleDelivery(entry, parleyWritableRole(entry.id));
    return entry.runner.mcpConfig === 'kimi-native' ? { ok: true, hint: hostText('agentKimiInstructionsHint').in(locale) } : { ok: true };
  } catch (error) {
    if (error instanceof RoleChoiceError) return { ok: false, reason: roleChoiceErrorText(error.code).in(locale) };
    throw error;
  }
}

/** Текст отказа режима `own` по коду `ownCopyBlock`. */
export function ownCopyBlockText(entry: ProviderEntry, block: OwnCopyBlock): HostText {
  switch (block) {
    case 'unsupported':
      return hostText('agentOwnUnsupported', { provider: entry.label });
    case 'custom-command':
      return hostText('agentOwnCustomCommand', { provider: entry.label });
    case 'version-unknown':
      return hostText('agentOwnVersionUnknown', { provider: entry.label, command: entry.runner.command });
    case 'version-old':
      return hostText('agentOwnVersionOld', { provider: entry.label, version: OWN_COPY_MIN_VERSIONS[entry.id] ?? '' });
  }
}

/**
 * Режим `own` (задача 11.2 плана agents v2): сначала допуск провайдера, который не зависит от готовности (`unsupported`,
 * `custom-command`), затем обычная готовность и доставка роли (как у `session`), затем версия CLI.
 */
function ownModeStatus(entry: ProviderEntry, session: AgentModeStatus, version: string | null, locale: AppLocale | undefined): AgentModeStatus {
  const fixed = ownCopyBlock(entry, null);
  if (fixed === 'unsupported' || fixed === 'custom-command') return { ok: false, reason: ownCopyBlockText(entry, fixed).in(locale) };
  if (!session.ok) return session;
  const block = ownCopyBlock(entry, version);
  return block === null ? { ok: true } : { ok: false, reason: ownCopyBlockText(entry, block).in(locale) };
}

export async function agentModesFor(entry: ProviderEntry, deps: AgentModeCheckDeps): Promise<AgentModes> {
  const notReady = await deps.ready(entry);
  const version = deps.version(entry.runner.command);
  const [readsReason, session] = await Promise.all([
    agentRunReason(entry, notReady, version),
    sessionModeStatus(entry, notReady, deps.locale),
  ]);
  return {
    reads: readsReason === null ? { ok: true } : { ok: false, reason: readsReason },
    session,
    own: ownModeStatus(entry, session, version, deps.locale),
  };
}
