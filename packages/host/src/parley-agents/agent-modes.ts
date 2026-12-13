import { assertRoleDelivery, ownCopyBlock, ownCopyKind, ownCopyMinVersion, OwnLoginError, ownProviderHost, ownSandboxAdapter, readClaudeToken, RoleChoiceError } from '@parley/core';
import type { OwnCliAdapter, OwnCopyBlock, OwnLoginProblem, OwnProjectFileError, ProviderEntry, ResolvedRoleChoice } from '@parley/core';
import type { AppLocale } from '@parley/core/i18n';

import { HostError } from '../errors.js';
import { hostText, type HostText } from '../host-text.js';
import { checkOwnLogin, type OwnLoginContext } from '../own-sandbox/login.js';
import { defaultLookup, isBlockedAddress, type ProxyLookup } from '../own-sandbox/proxy.js';
import type { OwnSandboxProblem } from '../own-sandbox/run.js';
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
  /** Допуск общей песочницы (`ownSandboxProblem`): тот же, что спросит запуск. */
  sandbox(): Promise<OwnSandboxProblem | null>;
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
    case 'address':
      return hostText('agentOwnAddress', { provider: entry.label });
    case 'version-unknown':
      return hostText('agentOwnVersionUnknown', { provider: entry.label, command: entry.runner.command });
    case 'version-old':
      return hostText('agentOwnVersionOld', { provider: entry.label, version: ownCopyMinVersion(entry) ?? '' });
  }
}

const SANDBOX_TEXT = {
  platform: 'agentOwnSandboxPlatform', checking: 'agentOwnSandboxChecking', unchecked: 'agentOwnSandboxUnchecked',
  failed: 'agentOwnSandboxFailed', reaper: 'agentOwnSandboxReaper',
} as const satisfies Record<OwnSandboxProblem['kind'], string>;

/** Текст отказа общей песочницы: один в форме и на карточке. */
export function ownSandboxText(problem: OwnSandboxProblem): HostText {
  return hostText(SANDBOX_TEXT[problem.kind]);
}

/** Отказ режима `own`, который зависит только от записи провайдера, а не от готовности и версии CLI, или `null`. */
function ownFixedBlock(entry: ProviderEntry): OwnCopyBlock | null {
  const block = ownCopyBlock(entry, null);
  return block === 'unsupported' || block === 'custom-command' || block === 'address' ? block : null;
}

const LOGIN_TEXT = {
  missing: 'agentOwnLoginMissing', unsafe: 'agentOwnLoginUnsafe', unsupported: 'agentOwnLoginUnsupported', expired: 'agentOwnLoginExpired',
  ambiguous: 'agentOwnLoginUnsupported', install: 'agentOwnInstall',
} as const satisfies Record<OwnLoginProblem, string>;
/** Вход, который хост держит и обновляет сам (12.8): причины те же, советы человеку другие. */
const HELD_LOGIN_TEXT = {
  missing: 'agentOwnHeldMissing', unsafe: 'agentOwnLoginUnsafe', unsupported: 'agentOwnHeldUnsupported', expired: 'agentOwnHeldExpired',
  ambiguous: 'agentOwnHeldAmbiguous', install: 'agentOwnInstall',
} as const satisfies Record<OwnLoginProblem, string>;
/** У Qwen команды `login` нет: входят внутри CLI. */
const QWEN_LOGIN_TEXT = { ...HELD_LOGIN_TEXT, missing: 'agentOwnQwenMissing', unsupported: 'agentOwnQwenUnsupported' } as const;

/** Текст отказа по входу человека: советы зависят от того, кто вход обновляет. */
export function ownLoginProblemText(entry: ProviderEntry, adapter: OwnCliAdapter, problem: OwnLoginProblem): HostText {
  const texts = adapter.login.held === undefined ? LOGIN_TEXT : adapter.provider === 'qwen' ? QWEN_LOGIN_TEXT : HELD_LOGIN_TEXT;
  return hostText(texts[problem], { provider: entry.label, command: entry.runner.command });
}

const PROJECT_FILE_TEXT = {
  json: 'ownProjectJson', toml: 'ownProjectToml', forbids: 'ownProjectForbids', server: 'ownProjectServer', unsafe: 'ownProjectUnsafe',
} as const satisfies Record<OwnProjectFileError['problem'], string>;

/** Файл настроек CLI в проекте не дал начать запуск. */
export function ownProjectFileText({ problem, file, detail }: OwnProjectFileError): HostText {
  return hostText(PROJECT_FILE_TEXT[problem], { file, detail });
}

/** Что нужно проверке записи: где лежит вход человека и как разрешать имена. */
export interface OwnProviderCheck extends OwnLoginContext {
  lookup?: ProxyLookup;
  /** Освежить вход, который держит хост (12.8): только после проверки файла; отказ — `OwnLoginError` или `HostError`. */
  renew?: (entry: ProviderEntry, adapter: OwnCliAdapter) => Promise<void>;
}

/**
 * Проверка записи до создания копии: отказ записи; у Claude с адресом — куда ведёт имя адреса (12.5): прокси не
 * соединяет с частной сетью, и CLI ждал бы ответа до предела времени; у Codex, Kimi и Qwen — годится ли вход человека (12.7–12.9). Не
 * годится — `bad_request`; имя не разрешилось (сети нет) — ошибка DNS как есть: старт повторится.
 */
export async function assertOwnProvider(entry: ProviderEntry, check: OwnProviderCheck): Promise<void> {
  const lookup = check.lookup ?? defaultLookup;
  const fixed = ownFixedBlock(entry);
  if (fixed !== null) throw new HostError('bad_request', ownCopyBlockText(entry, fixed));
  const host = ownCopyKind(entry) === 'address' ? ownProviderHost(entry) : null;
  if (host !== null && (await lookup(host)).some(({ address }) => isBlockedAddress(address))) {
    throw new HostError('bad_request', ownCopyBlockText(entry, 'address'));
  }
  if (ownCopyKind(entry) !== 'shared') return;
  const adapter = ownSandboxAdapter(entry)!;
  try {
    await checkOwnLogin(adapter, check);
    if (adapter.login.held !== undefined) await check.renew?.(entry, adapter);
  } catch (error) {
    if (error instanceof OwnLoginError) throw new HostError('bad_request', ownLoginProblemText(entry, adapter, error.problem));
    throw error;
  }
}

/**
 * Режим `own` (задача 11.2 плана agents v2): сначала допуск провайдера, который не зависит от готовности (`unsupported`,
 * `custom-command`, `address`), затем обычная готовность и доставка роли (как у `session`), затем версия CLI, затем общая
 * песочница (12.10) — у тех, кто под ней идёт. Claude по подписке зависит от неё только с подключённым токеном (12.11).
 */
async function ownModeStatus(entry: ProviderEntry, session: AgentModeStatus, version: string | null, deps: AgentModeCheckDeps): Promise<AgentModeStatus> {
  const { locale } = deps;
  const fixed = ownFixedBlock(entry);
  if (fixed !== null) return { ok: false, reason: ownCopyBlockText(entry, fixed).in(locale) };
  if (!session.ok) return session;
  const block = ownCopyBlock(entry, version);
  if (block !== null) return { ok: false, reason: ownCopyBlockText(entry, block).in(locale) };
  // Нечитаемое хранилище формы не роняет: последнее слово за запуском.
  const shared = ownCopyKind(entry) !== 'subscription' || await readClaudeToken().catch(() => null) !== null;
  const problem = shared ? await deps.sandbox() : null;
  return problem === null ? { ok: true } : { ok: false, reason: ownSandboxText(problem).in(locale) };
}

/** `reads`: запись, готовность, версия (`agentRunReason`), затем песочница у тех, кто читает из неё; вход человека проверяет запуск. */
async function readsModeStatus(entry: ProviderEntry, notReady: string | null, version: string | null, deps: AgentModeCheckDeps): Promise<AgentModeStatus> {
  const reason = agentRunReason(entry, notReady, version);
  if (reason !== null) return { ok: false, reason };
  const problem = ownCopyKind(entry) === 'shared' ? await deps.sandbox() : null;
  return problem === null ? { ok: true } : { ok: false, reason: ownSandboxText(problem).in(deps.locale) };
}

export async function agentModesFor(entry: ProviderEntry, deps: AgentModeCheckDeps): Promise<AgentModes> {
  const notReady = await deps.ready(entry);
  const version = deps.version(entry.runner.command);
  // Песочницу спрашивают и `reads`, и `own`: за один вызов — один вопрос.
  let asked: Promise<OwnSandboxProblem | null> | undefined;
  const once: AgentModeCheckDeps = { ...deps, sandbox: () => (asked ??= deps.sandbox()) };
  const [reads, session] = await Promise.all([
    readsModeStatus(entry, notReady, version, once),
    sessionModeStatus(entry, notReady, deps.locale),
  ]);
  return { reads, session, own: await ownModeStatus(entry, session, version, once) };
}
