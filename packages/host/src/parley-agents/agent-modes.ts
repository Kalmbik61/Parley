import { assertRoleDelivery, RoleChoiceError } from '@parley/core';
import type { ProviderEntry, ResolvedRoleChoice } from '@parley/core';

import { hostText } from '../host-text.js';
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

function roleChoiceErrorText(code: RoleChoiceError['code']): string {
  switch (code) {
    case 'role-permissions-unavailable':
      return hostText('agentRolePermissionsUnavailable').english;
    case 'role-missing':
      return hostText('agentRoleMissing').english;
    case 'role-provider-mismatch':
      return hostText('agentRoleProviderMismatch').english;
    case 'role-context-unverified':
      return hostText('agentRoleContextUnverified').english;
  }
}

async function sessionModeStatus(entry: ProviderEntry, notReady: string | null): Promise<AgentModeStatus> {
  if (notReady !== null) return { ok: false, reason: notReady };
  try {
    assertRoleDelivery(entry, parleyWritableRole(entry.id));
    return entry.runner.mcpConfig === 'kimi-native' ? { ok: true, hint: 'Instructions ride with every message' } : { ok: true };
  } catch (error) {
    if (error instanceof RoleChoiceError) return { ok: false, reason: roleChoiceErrorText(error.code) };
    throw error;
  }
}

export async function agentModesFor(entry: ProviderEntry, deps: AgentModeCheckDeps): Promise<AgentModes> {
  const notReady = await deps.ready(entry);
  const version = deps.version(entry.runner.command);
  const [readsReason, session] = await Promise.all([
    agentRunReason(entry, notReady, version),
    sessionModeStatus(entry, notReady),
  ]);
  return {
    reads: readsReason === null ? { ok: true } : { ok: false, reason: readsReason },
    session,
    own: { ok: false, reason: hostText('agentOwnModeNotReady', { provider: entry.label }).english },
  };
}
