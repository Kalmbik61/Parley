/**
 * Запуск сессии работы: план команды по реестру провайдеров и переходы статусов
 * (спецификация координации, разделы 5 и 6).
 *
 * Юридическая граница не меняется: спавнится только немодифицированный бинарь
 * провайдера из PATH под логином пользователя — здесь считается лишь то, с
 * какими аргументами его позвать.
 */

import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { loadConfig, type CodexWriteApprovals } from '../config.js';
import { codexHookFlags } from './codex-hooks.js';
import { codexPolicyArgs, trustArgs } from './codex-policy.js';
import { syncClaudeTrust } from './trust.js';
import { prepareWorktreeGitWrites } from './worktree.js';
import { GROK_ACP_ARGS } from '../grok-cli.js';
import { findRunnerBinary } from './find-binary.js';
import { CLAUDE_LEAN_ENV, CLAUDE_LEAN_FLAGS, codexLeanFlags, readCodexMcpServerIds, readUserPluginIds } from './lean.js';
import { writeNativeContext, writeNativeSkillCatalog, stampNativeContext, type NativeContextDescriptor } from './native-context.js';
import { CLAUDE_PROJECTS_DIR_KEY, claudeProjectRoots } from '../discover.js';
import { defaultQwenRoot, discoverQwenSessions } from '../qwen/discover.js';
import { isServiceText, type SessionIndex } from '../session-index.js';
import { recipeToolHidden } from '../recipes/start-rules.js';
import { bothEnv, envValue, MCP_SERVER_NAME } from '../names.js';
import { userClaudeConfigDir, wantLinks } from '../custom-provider-dir.js';
import {
  EFFORT_TOKEN,
  OWN_CLAUDE_TOOLS,
  ownCopyKind,
  PROVIDERS,
  loadProviders,
  providerCompatibilityError,
  isClaudeCode,
  claudeConfigDirFor,
  managedRecord,
  ownsHookToken,
  resumeCommand,
  startCommand,
  substituteArgs,
  type EffortLevel,
  type ProviderEntry,
  type RunnerSubstitutions,
} from '../providers.js';
import { prepareSessionRole, sessionRole, roleId, assertRoleDelivery, projectSkillRunnerContext } from './agents.js';
import type { RoleCatalog } from '../roles/types.js';
import type { RequiredRolePermissions } from '../roles/catalog.js';
import { CHANNEL_VALUE, NO_CHANNEL_WARNING } from './channel.js';
import { loadBrief, loadScheduledBrief, writeBrief } from './brief.js';
import { BROWSER_PRIORITY_RULE, CODEX_APPROVAL_GUIDANCE, CODEX_TOOL_EXAMPLES, OPENCODE_TOOL_EXAMPLES, linkedSettingsRule, systemGuidance } from './guidance.js';
import { assignmentsBlock } from './plan-tasks.js';
import { readGlobalParleyMd, readParleyMd } from './parley-md.js';
import { readProjectMemory } from './project-memory.js';
import type { MemoryItem } from './project-memory.js';
import { leadRecipeBlock } from './recipe-lead.js';
import { buildSessionLayer, developerInstructions, validateLayerArguments, type SessionLayerInput, type SessionLayerWarning } from './session-layer.js';
import { addSession, isCodexThreadBinding, isCodexThreadId, removeSession, transitionSession, type NewSession } from './map.js';
import { confirmedCodexConversationId, rememberConfirmedCodexConversation } from './conversation-history.js';
import { NEW_LABEL } from './names.js';
import { CLAUDE_MCP_AUTO_BACKGROUND_MS, mcpConfig, mcpConfigValue, writeMcpConfig, type AgentChannel } from './mcp-config.js';
import { finishSession, linkProviderSession, type FinishOptions, type MetricsRoots } from './metrics.js';
import { packetBridgeCommand, readClaudeSettings, writeSessionSettings, writeWorkSettings } from './settings-file.js';
import { isOwnSession, OWN_GUIDANCE, ownDenyRules } from './own-session.js';
import { isSandboxedGuest, isTrustedGuest, guestResumedRelaunch, guestRoundContinued, planGuestLaunch } from './guest-session.js';
import { assertScheduledPromptPosition, scheduledClaudeProfile, scheduledClaudeProjectTrusted, scheduledRunnerTemplate } from './scheduled-session.js';
import { OWN_SANDBOX_ENV } from './own-adapter.js';

// Доверенный гость (21.12, решение человека) работает без запросов разрешений; обычная сессия и гость в песочнице эти флаги не получают.
const TRUSTED_GUEST_CLAUDE_ARGS = ['--permission-mode', 'bypassPermissions'] as const;
const TRUSTED_GUEST_CODEX_ARGS = ['--dangerously-bypass-approvals-and-sandbox'] as const;
import { OWN_CODEX_DEFERRED_TOOLS } from './own-codex.js';
import { ownKimiMcp } from './own-kimi.js';
import { ownQwenSettings } from './own-qwen.js';
import { blanketAllows, codexAskArgs, flowLaunchProblem, type FlowRunnerProblem } from './flow-policy.js';
import type { FlowPermissionMode } from './flow-store.js';
import { qwenHome } from '../qwen/home.js';
import { ensureStateDir } from './state-dir.js';
import { QWEN_SYSTEM_SETTINGS_ENV, QwenSettingsError, qwenSystemSettingsPath, readQwenBase, writeQwenSettings } from './qwen-settings-file.js';
import { OPENCODE_SERVER_URL_SLOT, opencodeServerEnv } from './opencode-config.js';
import { opencodeRoleLaunch } from './opencode-role.js';
import { CLAUDE_SKILL_BUDGET_ENV, CODEX_SKILL_CATALOG_OVERRIDE, claudeSkillReduction, codexSkillRoute } from './skill-reduction.js';
import { isPointerText } from './delivery.js';
import { createWork, deleteSessionFiles, parleyHome, readMap, SharedStateError, updateMap, workPaths } from './store.js';
import { withTrialAssignment, type TrialProtocolOptions } from './trial-ledger.js';
import type { KimiPermissionMode, LaunchedBy, WorkMap, WorkSession } from './types.js';

/**
 * Расчёт дубликатов реестра (`mcp-discovery/launch-plan.ts`). Запуск сессии его не применяет:
 * отключение копии провайдера убирало сервер из поиска инструментов.
 */
export type ProviderMcpLaunchPlan =
  | { kind: 'claude'; servers: Readonly<Record<string, Record<string, unknown>>> }
  | { kind: 'codex' | 'qwen' | 'opencode'; disabled: readonly string[] };

/** Чего хочет запуск сверх самой сессии. */
export interface LaunchOptions {
  /** Сессия флоу: режим её попытки. Есть только у запуска, который пропустил допуск хоста (`host/src/flow/launch.ts`). */
  flow?: { permissionMode: FlowPermissionMode };
  /** Host ownership for Grok's structured transport. Standalone terminal launch must not use this plan. */
  grokAcp?: true;
  /**
   * Сессия `own` идёт под общей песочницей Parley (задача 12.4 плана этапа 12): у провайдера есть адаптер
   * (`ownSandboxAdapter`), решает хост. Файл настроек — без командных хуков и строки статуса (`sharedSandbox`). Нет — путь
   * этапа 11 побайтно.
   */
  ownSandbox?: true;
  /** Codex под общей песочницей: эта версия CLI прямых инструментов не умеет, их зовут из `exec` (`OWN_CODEX_DEFERRED_TOOLS`). */
  ownToolsDeferred?: true;
  /**
   * Будить ли сессию звонком: флаг канала в команде и `PARLEY_CHANNEL` (с прежней
   * `HARNAS_CHANNEL`) в конфиге MCP. Панель берёт значение из настроек и пробы версии (4.4).
   */
  channel?: boolean;
  /**
   * Первый ход возобновлённой сессии — указатель на письма, которыми хост
   * поднимает спящую (спецификация окна 7.2). Только в `resume` и только если в
   * `resumeArgs` провайдера есть `{prompt}`: иначе подстановка выпадает, и хост
   * печатает указатель сам после первого простоя.
   */
  prompt?: string;
  /**
   * Пакет передачи при замене агента (спека передачи сессии, 5.4): уходит первым сообщением после брифа
   * (у тихой сессии — единственным). Только в режиме `launch`; в `resume` и `new` игнорируется.
   */
  handover?: string;
  /**
   * Продолжение чужого разговора форком (спека передачи сессии, 5.4, 5.4.1): `resume` поднимает разговор с этим id
   * (его транскрипт хост уже скопировал в папку провайдера) как `--resume <id> --fork-session --session-id <новый>`.
   * Новый id — в `providerSessionId` плана. Только Claude Code и только в `resume`; шаблон без `--resume` — ошибка.
   */
  forkFrom?: string;
  /**
   * Явный выбор модели и усилия для запуска перекрывает выбор, записанный в карте
   * (`WorkSession.model`, `.effort`), — и при запуске, и при `resume`. Нет выбора — умолчание
   * текущей роли, без роли — умолчание CLI; `null` — явный «Default»: снимает умолчание роли, флага
   * нет. Хост сохраняет в карте только явный выбор из окна или MCP, без вычисленных умолчаний роли.
   * Доезжает только до провайдера, у которого в шаблоне запуска есть подстановки (`supportsModel`,
   * `supportsEffort`). У GLM без модели берётся настроенная модель: tier aliases не дают Claude
   * Code восстановить её самому. Выбор Chat /model отдельно не сохраняется.
   */
  model?: string | null;
  roleCatalog?: RoleCatalog;
  requiredPermissions?: RequiredRolePermissions;
  effort?: EffortLevel | null;
  /**
   * Адрес приёмника хуков хоста: с ним файл `--settings` получает HTTP-хуки ленты (вид «Chat»,
   * решение 1). Хост передаёт его только для `claude` не ниже `FEED_MIN_VERSION`; нет — файл как раньше.
   */
  hookUrl?: string;
  /**
   * Команда хуков Codex — путь запускателя `PARLEY_HOME/bin/parley-codex-hook`. Вместе с `hookUrl` и режимом `parley`
   * настройки `codexWriteApprovals` даёт `-c hooks.…` в аргументах запуска Codex (спека 2026-10-07, 5.6; 2026-10-21, 5.2).
   */
  codexHookCommand?: string;
  /**
   * Мост пакета состояния комнаты (спека 2026-11-16, 3.5): запускатель `PARLEY_HOME/bin/parley-packet-hook` и адрес пути
   * пакета приёмника хуков. Хост передаёт его при включённой настройке `roomPacket`; в файл настроек он попадает только у
   * провайдера `claude` и только вместе с `hookUrl`. Нет поля — файл настроек как раньше.
   */
  packetBridge?: { launcher: string; url: string };
  /**
   * Доверие к папке, которое хост выдал запуску Codex: `realpath` папки проекта и cwd сессии (спека 2026-10-21, 4.3).
   * С ним в шаблон ложится `{trust}` — `-c projects={…}` из `trustArgs`, и Codex не показывает экран доверия. Нет поля —
   * подстановка выпадает. Остальным провайдерам игнорируется.
   */
  trust?: { project: string; cwd: string };
  /**
   * Решения человека о серверах MCP из `.mcp.json` (спека 2026-11-02, 7): уходят в файл `--settings` сессии ключами
   * `enabledMcpjsonServers` и `disabledMcpjsonServers`. Файл тогда всегда свой у сессии. Нет поля или пусто — ключей нет.
   */
  projectMcp?: { enabled: readonly string[]; disabled: readonly string[] };
  /** Names of the human's MCP servers the host found for the provider; lean OpenCode disables them in its server config. */
  leanMcpServers?: readonly string[];
  /** Names of native Claude MCP servers already configured for this launch by the user. */
  scheduledClaudeMcpServers?: readonly string[];
  /**
   * Режим одобрений пишущих ролей Codex, который хост выбрал после пробы версии (`auto` ниже `CODEX_AUTO_MIN_VERSION`
   * идёт как `terminal`). Нет поля — режим из настроек запуска (`codexWriteApprovals`).
   */
  codexWriteApprovals?: CodexWriteApprovals;
  /**
   * Канал агента к браузеру окна (спека браузера 2026-10-07, 3.7): адрес эндпоинта хоста и токен этого запуска. Уходит
   * только в конфиг MCP-сервера (файл `--mcp-config` у Claude и GLM, `-c mcp_servers.parley` у Codex), в окружение
   * процесса — нет. Хост передаёт его каждому запуску, если эндпоинт слушает. С ним слой сессии получает правило
   * приоритета браузера Parley (`BROWSER_PRIORITY_RULE`) — если запуск вообще несёт сервер MCP.
   */
  agent?: AgentChannel;
  /** Optional current role/recipe/memory snapshot, never persisted in the session map. */
  layer?: Omit<SessionLayerInput, 'guidance' | 'bridge' | 'links' | 'brief' | 'parleyMd'>;
}

/** Чем и как поднимать процесс сессии в правой панели. */
export interface LaunchPlan {
  command: string;
  args: string[];
  /** Проект работы: у чужой работы это не cwd харнесса (решение №9). */
  cwd: string;
  env: Record<string, string>;
  /**
   * Id, выданный провайдеру, который принимает его снаружи (`claude --session-id`);
   * `null` — провайдер связывается с логом иначе, гадать за него нечего.
   */
  providerSessionId: string | null;
  /** Что в запуске пошло не так, оставшись запуском: строка статуса покажет `⚑`. */
  warnings: string[];
  /** Safe warning codes for host logging and deduplicated notices. */
  diagnostics?: Array<SessionLayerWarning | { code: 'role-missing'; message: string }>;
  /**
   * The first message of a new conversation that the runner cannot take as an argument: the host types it once the
   * session is ready. A model turn must not start before MCP discovery. Absent — nothing to type.
   */
  deferredPrompt?: string;
  /**
   * OpenCode 2.x (spec 2026-11-12, 4.2–4.3): the environment of the session's `opencode serve`, which the host starts
   * before the TUI — the config documents and the update switch. `args` carry `OPENCODE_SERVER_URL_SLOT` where the
   * host puts the server's address; the password is the host's own and never in the plan.
   */
  opencodeServer?: { env: Record<string, string> };
  /** Owned by the host's Grok ACP runtime; never spawn a Terminal from this plan. */
  grokAcp?: {
    mcpServers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
    savedId: string | null;
    /** A trusted guest or a flow stage without prompts: the TUI starts with `--always-approve`. */
    alwaysApprove?: true;
    /** A flow stage that asks: the mode is named, because the human's Grok config may approve everything. */
    ask?: true;
    /** A flow stage: the model of its attempt. */
    model?: string;
    firstContext?: string;
    /** The current session layer for the native TUI (`--rules`), on every launch and resume. */
    rules?: string;
  };
  /** Session-scoped values for the native Kimi PTY and its inherited MCP environment. */
  kimiNative?: {
    permissionMode?: KimiPermissionMode;
    mcpEnv: Record<string, string>;
    instructions?: string;
  };
  /** `own` под общей песочницей: файл сервера MCP, который CLI читает из своего дома в `state` (Kimi, 12.8), или системные настройки запуска (Qwen, 12.9). */
  ownMcp?: string;
}

const FLOW_REFUSALS: Record<FlowRunnerProblem, string> = {
  prompt: 'This runner cannot deliver the task: its template has no {prompt}.',
  mcp: 'This runner cannot hand in the result: it does not connect the Parley MCP server.',
  model: 'This runner does not accept a model.',
  'model-name': 'This runner cannot start with this model name.',
  mode: 'Parley cannot confirm that this runner asks before it acts.',
  settings: 'The settings of this runner allow everything without asking.',
};

const refuseFlow = (problem: FlowRunnerProblem): never => { throw new Error(FLOW_REFUSALS[problem]); };

async function entryOf(provider: string): Promise<ProviderEntry> {
  const registry = await loadProviders();
  const entry = registry[provider];
  if (entry === undefined) {
    throw new Error(
      `unknown provider ${provider}; allowed: ${Object.keys(registry).join(', ')}`,
    );
  }
  return entry;
}

/**
 * Бриф сессии с диска. Между созданием записи и запуском файл можно править
 * своим редактором — поэтому он читается заново при каждом запуске (решение №1). Но бриф версионирован
 * (`brief.ts`): записанный под старую карту (другая задача, комнаты, роли, решения) пересобирается, а правленный
 * руками остаётся. Файла нет (карту принесли из другого проекта) — собираем его заново.
 */
export async function readBrief(
  projectPath: string,
  workId: string,
  sessionId: string,
): Promise<string> {
  const loaded = await loadBrief(projectPath, workId, sessionId, { create: true });
  return (loaded as NonNullable<typeof loaded>).text;
}

/**
 * Бриф, если он записан. `null` — брифа у сессии нет вовсе: быстрой сессии
 * `new` он не пишется (5.1), и придумывать его при запуске нечего.
 */
async function writtenBrief(
  projectPath: string,
  workId: string,
  sessionId: string,
): Promise<string | null> {
  return (await loadBrief(projectPath, workId, sessionId, { create: false }))?.text ?? null;
}

/**
 * Есть ли у Claude Code разговор с этим id: файл `<id>.jsonl` в каком-нибудь каталоге проекта одного из
 * корней истории (`claudeProjectRoots`: `$CLAUDE_CONFIG_DIR/projects`, `~/.claude/projects` и `projects` папок своих
 * провайдеров `~/.parley/providers/custom-*`; тесты и E2E
 * подменяют их `PARLEY_CLAUDE_PROJECTS_DIR`). Каталог по cwd не вычисляется: имя ему строит Claude Code, и у
 * сессии в worktree оно своё.
 *
 * «Нет» — только точный ответ: хоть один корень прочитан, и транскрипта нет ни в одном. Не прочитан ни один
 * (их нет, нет доступа) — разговор считается, и остаётся прежний `--resume`: новый процесс с занятым id
 * Claude Code не запустит («Session ID … is already in use»), а это хуже, чем «No conversation found».
 */
async function claudeConversationExists(id: string, roots: string[] = claudeProjectRoots()): Promise<boolean> {
  let readAny = false;
  for (const root of roots) {
    let projects: Dirent[];
    try {
      projects = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    readAny = true;
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      try {
        if ((await stat(path.join(root, project.name, `${id}.jsonl`))).isFile()) return true;
      } catch {
        // В этом каталоге проекта такого транскрипта нет.
      }
    }
  }
  return !readAny;
}

/**
 * Is there a Qwen Code transcript for this id: the bound path (from `SessionStart`) or `<id>.jsonl` under
 * `<qwenHome>/projects/*\/chats`. Qwen creates it with the first prompt, and `qwen --resume` of a session that slept before
 * that fails, so such a session starts again with the same id (`--session-id`), as Claude's does. Like Claude's check, only
 * an exact "no" counts: a history root that cannot be read leaves the plain `--resume`.
 */
async function qwenConversationExists(id: string, bound?: string): Promise<boolean> {
  if (bound !== undefined) {
    try {
      if ((await stat(bound)).isFile()) return true;
    } catch {
      // The bound file is gone: look by id.
    }
  }
  const root = defaultQwenRoot();
  try {
    await readdir(root);
  } catch {
    return true;
  }
  return (await discoverQwenSessions(root)).some((found) => found.id === id.toLowerCase());
}

/**
 * Корни, где искать разговор записи провайдера: известна своя папка конфигурации (аккаунт Claude, свой провайдер) —
 * только её `projects`, чтобы транскрипт чужого аккаунта не сошёл за свой. Подмена тестов и записи без своей
 * папки — все корни, как раньше.
 */
function conversationRoots(entry: ProviderEntry): string[] {
  if (envValue(process.env, CLAUDE_PROJECTS_DIR_KEY) !== undefined) return claudeProjectRoots();
  return entry.runner.configDir === undefined ? claudeProjectRoots() : [path.join(entry.runner.configDir, 'projects')];
}

/**
 * Как поднимается процесс: `launch` — по брифу, `resume` — по `resumeArgs`,
 * `new` — быстрая сессия без промпта вовсе (дизайн TUI v2, 5.1).
 */
type LaunchMode = 'launch' | 'resume' | 'new';

function scheduledClaudeTrustError(): Error {
  return Object.assign(new Error('Could not confirm trust for the project in the scheduled Claude Code profile.'), {
    code: 'scheduled-claude-trust',
  });
}

/** Общая часть запуска и возобновления: конфиг MCP, подстановки, команда. */
async function plan(
  projectPath: string,
  workId: string,
  session: WorkSession,
  mode: LaunchMode,
  options: LaunchOptions = {},
): Promise<LaunchPlan> {
  // Immutable for this launch and its MCP child, including resume.
  const { config: launchConfig } = await loadConfig();
  const nativeContextRevision = randomUUID();
  // Ревизия агента — из карты, не на каждый запуск: меняет её только замена агента (спека передачи сессии 6.1).
  const agentRevision = session.agentRevision ?? undefined;
  let entry = await entryOf(session.provider);
  if (isSandboxedGuest(session)) {
    // G26: возобновлённый раунд запускает агента повторно; маркер раунда читает сам планировщик.
    return planGuestLaunch(projectPath, session, mode, entry, options, guestResumedRelaunch({ projectPath, workId, sessionId: session.id }));
  }
  // Доверенный гость — обычная сессия: свой `cwd` (копия или папка проекта), но без правил автономной сессии и без вопросов о разрешениях.
  const trustedGuest = isTrustedGuest(session);
  const scheduled = session.scheduledAgent === true;
  const flow = session.flowAttempt !== undefined;
  // Режим сессии флоу — из строки её попытки, его даёт допуск хоста. Без проверенной копии она ушла бы в папку проекта.
  if (flow !== (options.flow !== undefined) || (flow && (mode === 'new' || !session.worktree?.createdAt || session.role !== null || options.forkFrom !== undefined))) {
    throw new Error('The flow session could not be verified.');
  }
  if (scheduled && (session.origin !== 'board' || session.workspace !== undefined)) {
    throw new Error('The scheduled session could not be verified.');
  }
  // Общая песочница (задача 12.5): дом CLI новый и пустой. Настройки, навыки, плагины и доверие человека этому запуску не
  // нужны и не читаются, навигатор скиллов — тоже: инструмента `Skill` и `find_skill` у сессии `own` нет.
  const shared = isOwnSession(session) && options.ownSandbox === true;
  const skillNavigator = launchConfig.skillNavigator && !shared;
  // Режим одобрений пишущих ролей Codex: решение хоста (проба версии) важнее настройки; и политика, и хуки идут от него.
  const writeApprovals = options.codexWriteApprovals ?? launchConfig.codexWriteApprovals;
  // Облегчённый запуск решён при создании сессии и хранится в её записи: запуск, resume и подъём письмом читают одно и то же.
  const lean = session.lean === true;
  // GLM — тот же Claude Code, но хост срезает у него `CLAUDE_CONFIG_DIR` (provider-env.ts): конфигурация — `~/.claude`.
  // Сессия `own` её тоже не получает (`OWN_ENV_ALLOW`): доверие к папке и прочее читаются из профиля под HOME.
  const claudeConfigEnv = isOwnSession(session) ? undefined : claudeConfigDirFor(entry, process.env);
  const incompatibility = providerCompatibilityError(entry);
  if (incompatibility !== null) throw new Error(incompatibility);
  const flowMode = options.flow?.permissionMode;
  const paths = workPaths(projectPath, workId);
  const cwd = session.workspace?.path ?? session.worktree?.path ?? projectPath;
  const flowProblem = flowMode === undefined ? null
    : await flowLaunchProblem(entry, { permissionMode: flowMode, model: session.model ?? null }, [cwd, projectPath]);
  if (flowProblem !== null) refuseFlow(flowProblem);
  const scheduledCodex = scheduled && entry.id === 'codex';
  const scheduledClaude = scheduled && isClaudeCode(entry);
  if (scheduledClaude && !(await scheduledClaudeProjectTrusted(entry, projectPath, cwd, { allowParleyGrant: true }))) {
    throw scheduledClaudeTrustError();
  }
  if (scheduledCodex && (options.trust?.project !== await realpath(projectPath) || options.trust?.cwd !== await realpath(cwd))) {
    throw new Error('Trust the project folder in Parley before starting a scheduled Codex session.');
  }
  // Read-only Codex ограничивает запись, но не чтение вне cwd; чтение только артефактов — правило брифа, не граница изоляции чтения.
  const workspace = trustedGuest ? undefined : session.workspace;
  // Claude с адресом (GLM, свой провайдер) — только `own` и только под общей песочницей: на границе этапа 11 он не проверялся.
  const address = shared && ownCopyKind(entry) === 'address';
  // Codex, Kimi и Qwen в `own` — только под общей песочницей (12.7–12.9): дом, доверие, вход и режим одобрений даёт адаптер.
  const sharedOwn = shared && ownCopyKind(entry) === 'shared';
  const sharedCodex = sharedOwn && entry.id === 'codex';
  const sharedKimi = sharedOwn && entry.id === 'kimi';
  const sharedQwen = sharedOwn && entry.id === 'qwen';
  if (workspace && !address && !sharedKimi && !sharedQwen && !['codex', 'claude'].includes(session.provider)) throw new Error('confinement-unavailable: unsupported autonomous provider');
  if (workspace) {
    const trusted = address ? PROVIDERS.glm.runner : sharedKimi ? PROVIDERS.kimi.runner : sharedQwen ? PROVIDERS.qwen.runner : entry.id === 'codex' ? PROVIDERS.codex.runner : PROVIDERS.claude.runner;
    if ((['args', 'resumeArgs'] as const).some(key => JSON.stringify(entry.runner[key] ?? []) !== JSON.stringify(trusted[key] ?? [])))
      throw new Error('confinement-unavailable: autonomous runner arguments must match the built-in policy');
    entry = { ...entry, runner: { ...entry.runner, args: [...(trusted.args ?? [])], resumeArgs: [...(trusted.resumeArgs ?? [])] } };
  }
  // Сессия `own` (задача 11.2 плана agents v2): только запуск, без продолжения и пробуждения, и только допущенный провайдер.
  const own = isOwnSession(session);
  if (own && mode !== 'launch') throw new Error('own-session-no-resume: a session that works in its own copy is never continued');
  if (own && !address && !sharedOwn && ownCopyKind(entry) !== 'subscription') throw new Error('confinement-unavailable: unsupported own-copy provider');

  const role = await prepareSessionRole(cwd, entry, { roleId: roleId(sessionRole(session)), provider: session.provider, mode: 'existing',
    ...(options.model === undefined && session.model === undefined ? {} : { model: options.model === undefined ? session.model! : options.model }),
    ...(options.effort === undefined && session.effort === undefined ? {} : { effort: options.effort === undefined ? session.effort! : options.effort }),
    ...(!workspace && options.requiredPermissions ? { requiredPermissions: options.requiredPermissions } : {}),
  }, options.roleCatalog);
  // A trusted guest works without permission prompts, except under a read-only role: that role keeps the planned-session limits.
  const trustedWrite = trustedGuest && !role.readOnly;
  const grok = entry.family === 'grok';
  if (grok && options.grokAcp !== true) throw new Error('Grok Build sessions require the Parley host ACP runtime.');
  if (grok && role.readOnly) throw new Error('Grok Build does not support read-only roles.');
  if (grok && role.warnings.some(warning => warning.code === 'role-missing')) throw new Error('The saved Grok role could not be verified.');
  if (scheduled && (
    sessionRole(session)?.source !== 'parley' || role.role?.source !== 'parley' ||
    role.role.prompt.trim() === '' || options.forkFrom !== undefined
  )) {
    throw new Error('The scheduled Parley role can no longer be verified.');
  }
  if (workspace && role.nativeAgent !== null) throw new Error('confinement-unavailable: autonomous roles must be delivered as text');

  const scheduledPositionalPrompt = scheduledCodex || scheduledClaude;
  if (scheduledPositionalPrompt) assertScheduledPromptPosition(entry, role);
  const scheduledKind = scheduledCodex ? 'codex' : scheduledClaude ? 'claude'
    : scheduled && entry.runner.mcpConfig === 'qwen-system-settings' ? 'qwen'
    : scheduled && entry.runner.mcpConfig === 'opencode-server' ? 'opencode' : undefined;
  const scheduledStart = scheduledKind === undefined ? undefined : scheduledRunnerTemplate(entry.runner.args ?? [], scheduledKind);
  const scheduledResume = scheduledKind === undefined ? undefined : scheduledRunnerTemplate(entry.runner.resumeArgs ?? [], scheduledKind);
  if (scheduledStart !== undefined && scheduledResume !== undefined) {
    entry = { ...entry, runner: { ...entry.runner, args: scheduledStart.args, resumeArgs: scheduledResume.args } };
  }

  // Тихий старт: задачи у сессии нет — бриф уходит контекстом в системный
  // промпт, а не первым сообщением, и агент ждёт запроса пользователя
  // (план от 2026-09-06, раздел B).
  // A resumed trusted round (G26) starts a new conversation and never repeats the owner preparation, like the sandboxed guest:
  // neither its first launch nor a restart of its agent later in the round.
  const trustedRelaunch = trustedGuest && mode !== 'new' && guestRoundContinued({ projectPath, workId, sessionId: session.id });
  const quiet = !scheduled && (session.task === '' || trustedRelaunch);

  // Продолжать нечего, пока id сессии у провайдера неизвестен: такой запуск —
  // новый процесс по тому же брифу, запись в карте остаётся прежней. Id Claude Code харнесс выдаёт
  // сам (`--session-id`) ещё на запуске, а транскрипт появляется с первым сообщением: сессию, уснувшую
  // раньше, `--resume` не поднимет («No conversation found»), и её тоже запускаем заново — с тем же id.
  const forkFrom = mode === 'resume' && isClaudeCode(entry) ? options.forkFrom : undefined;
  const resuming =
    forkFrom !== undefined ||
    ((mode === 'resume' || grok) &&
      session.providerSessionId !== null &&
      (isClaudeCode(entry)
        ? await claudeConversationExists(session.providerSessionId, conversationRoots(entry))
        : entry.runner.mcpConfig === 'qwen-system-settings'
          ? await qwenConversationExists(session.providerSessionId, session.qwenTranscript?.path)
          : true));
  let providerSessionId: string | null = null;

  // Navigator launches isolate the generated settings file per session; off keeps the work path.
  const template = (resuming ? entry.runner.resumeArgs : entry.runner.args) ?? [];
  const scheduledRunner = resuming ? scheduledResume : scheduledStart;
  if (scheduledCodex && !resuming && template[0] === 'resume') {
    throw new Error('The scheduled Codex start template must start a new conversation.');
  }

  // Звонок доходит только туда, куда уехал флаг канала: без `{channel}` в
  // шаблоне ставить `PARLEY_CHANNEL` некому и незачем.
  const warnings: string[] = [];
  const diagnostics: NonNullable<LaunchPlan['diagnostics']> = role.warnings.map(() => ({ code: 'role-missing', message: 'The saved role is no longer available. Parley kept the explicit session choices and started without role defaults.' }));
  const channel = options.channel === true && template.includes('{channel}');
  // Молчим про чужих провайдеров: push — возможность Claude Code, у codex и GLM
  // `{channel}` в шаблоне нет и быть не должно.
  if (options.channel === true && !channel && entry.id === 'claude') {
    warnings.push(NO_CHANNEL_WARNING);
  }

  // Нативная роль Claude берёт список инструментов у себя: Skill и `find_skill` ей не гарантированы (спека, 6.1).
  const nativeClaudeRole = !workspace && (role.nativeAgent !== null || (isClaudeCode(entry) && options.layer?.nativeClaudeRole === true));
  // Сервер `parley`, а с ним `find_skill`, доходит до агента по виду маршрута: файл конфига и `-c` Codex — шаблоном с
  // `{mcpConfig}`, системный файл настроек Qwen Code — окружением процесса, без подстановки.
  const opencode = entry.runner.mcpConfig === 'opencode-server';
  const kimi = entry.runner.mcpConfig === 'kimi-native';
  // Первое сообщение печатает хост, если шаблон его не берёт.
  const typed = entry.runner.mcpConfig === 'qwen-system-settings' || opencode;
  // Реестр не подменяет серверы провайдера: их схемы не грузятся на старте, а ищутся средством поиска CLI.
  // Сервер, которого в этом поиске нет, вызывается через mcp_find и mcp_call.
  const mcpRoute = entry.runner.mcpConfig === 'qwen-system-settings' || opencode || kimi || grok
    || (entry.runner.mcpConfig !== undefined && template.includes('{mcpConfig}'));

  // Доверие к папке — только Codex, только то, что выдал хост (`options.trust`), и только если шаблон несёт `{trust}`:
  // иначе пара не уйдёт в процесс, и в родной контекст навигатора ей тоже нечего попадать (диагностика пробела ниже).
  const trust = entry.id === 'codex' && !shared && options.trust !== undefined && template.includes('{trust}') ? trustArgs(options.trust) : undefined;

  // Native context of the launch is computed before the command: the Codex reduction needs it confirmed.
  // Only the actual chosen template/environment enters the LOCAL descriptor.
  let nativeVerified = false;
  let nativeDescriptor: NativeContextDescriptor | null = null;
  if (skillNavigator) {
    // Пара доверия идёт в проекцию отдельно: без неё `codex app-server` отключил бы проектные слои недоверенной папки.
    const projection = entry.id === 'codex' ? projectSkillRunnerContext(entry, template, trust ?? []) : { verified: false, configArgs: [] };
    let descriptor: NativeContextDescriptor | null = null;
    try {
      const homeDir = await realpath(process.env.HOME ?? homedir());
      const roots: NativeContextDescriptor['roots'] = { homeDir };
      if (process.env.CODEX_HOME) roots.codexHome = await realpath(path.resolve(cwd, process.env.CODEX_HOME));
      if (claudeConfigEnv) roots.claudeConfigDir = await realpath(path.resolve(cwd, claudeConfigEnv));
      const nativeCommand = entry.id === 'codex' && projection.verified ? await findRunnerBinary(entry.runner.command, process.env) : undefined;
      descriptor = { version: 1, revision: nativeContextRevision, provider: session.provider, cwd: await realpath(cwd),
        verified: projection.verified && nativeCommand !== undefined, ...(nativeCommand ? { command: nativeCommand } : {}),
        configArgs: projection.configArgs, roots };
    } catch { /* Unreadable roots/binary do not invent a native context. */ }
    const written = descriptor !== null && await writeNativeContext(projectPath, workId, session.id, descriptor);
    nativeVerified = written && descriptor?.verified === true;
    if (nativeVerified) nativeDescriptor = descriptor;
  }

  // Сокращение родного списка скиллов — только при навигаторе и только там, где путь загрузки подтверждён
  // (спека, 6.1): иначе список остаётся полным.
  let skillList: 'names' | 'removed' | undefined;
  let codexListUnread = false;
  let disablePlugins: string[] = [];
  const claudeConfigDir = claudeConfigEnv ? path.resolve(cwd, claudeConfigEnv) : path.join(process.env.HOME ?? homedir(), '.claude');
  // Доверие к папке у Claude Code — отметкой в файле состояния профиля, флага у него нет (спека мобильного приложения,
  // 4.2; у Codex — `{trust}` выше). Сессии таймера продолжают запуск только при подтверждённом доверии профиля.
  if (isClaudeCode(entry) && !shared) {
    const accepted = await syncClaudeTrust(projectPath, scheduledClaude ? scheduledClaudeProfile(entry, cwd) : {
      configDir: claudeConfigEnv ? path.resolve(cwd, claudeConfigEnv) : undefined,
      home: process.env.HOME ?? homedir(),
    });
    if (scheduledClaude && !(await scheduledClaudeProjectTrusted(entry, projectPath, cwd))) throw scheduledClaudeTrustError();
    warnings.push(...accepted.warnings);
  }
  if (skillNavigator && isClaudeCode(entry)) {
    const claude = await claudeSkillReduction({
      nativeRole: nativeClaudeRole,
      mcpRoute,
      settingsFile: template.includes('{settingsFile}'),
      cwd,
      configDir: claudeConfigDir,
    });
    if (claude.reduced) { skillList = 'names'; disablePlugins = claude.disablePlugins; }
  } else if (skillNavigator && entry.id === 'codex' && mcpRoute) {
    // Запись `codex` в providers.json заменяет шаблон целиком: без `{skillCatalog}` флаг не дойдёт, список остаётся полным.
    if (!template.includes('{skillCatalog}')) {
      diagnostics.push({
        code: 'provider-override-gap',
        message: 'Custom Codex runner has no {skillCatalog}; add this placeholder so the skill navigator can shorten the native skill list. The full list stays enabled.',
      });
    } else if (nativeVerified && nativeDescriptor !== null) {
      // Каталог `find_skill` — состав из `skills/list` самого Codex: он и есть родной список, покрытие полное.
      // Список убирается, только когда каталог ещё и сохранён для MCP-сервера сессии (с ревизией этого запуска):
      // не прочитан или не сохранился — список остаётся.
      const { roots } = nativeDescriptor;
      const catalog = await codexSkillRoute.catalog({ cwd: nativeDescriptor.cwd, command: nativeDescriptor.command!, configArgs: nativeDescriptor.configArgs,
        env: { ...process.env, HOME: roots.homeDir, CODEX_HOME: roots.codexHome ?? path.join(roots.homeDir, '.codex') } });
      if (catalog !== null && await writeNativeSkillCatalog(projectPath, workId, session.id, nativeContextRevision, catalog)) skillList = 'removed';
      else codexListUnread = true;
    }
  }

  // `env` — окружение запускающего процесса: Codex режет серверу MCP окружение, и нужные ему
  // `PARLEY_*` и `HARNAS_*` (дом харнесса, подмены бинарей) уходят в таблицу `env` сервера явно.
  const params = {
    workDir: paths.dir,
    sessionId: session.id,
    skillNavigator,
    skillListReduced: skillList !== undefined,
    nativeContextRevision,
    ...(agentRevision === undefined ? {} : { agentRevision }),
    // Сессия `own` получает профиль `own` (задача 11.3): он прячет всё, кроме `OWN_SESSION_TOOLS`; отказывает же запись сессии.
    ...(own ? { toolProfile: 'own' as const } : {}),
    // Роли и происхождение, которым хост откажет в start_recipe, не получают инструмент в списке (скрытие — не граница прав).
    ...(recipeToolHidden(session) ? { recipeTool: 'off' as const } : {}),
    // Под общей песочницей Codex окружение хоста серверу не нужно, а признак песочницы — нужен: своё Codex урезает.
    env: sharedCodex ? { [OWN_SANDBOX_ENV]: '1' } : process.env,
    ...(sharedCodex ? { required: true as const } : {}),
    ...(channel ? { channel } : {}),
    ...(options.agent === undefined ? {} : { agent: options.agent }),
  };

  // Файл конфига нужен только тем, кто принимает путь; codex получает сервер
  // значением `-c`, и лишний файл ему незачем.
  const file =
    entry.runner.mcpConfig === 'json-file'
      ? await writeMcpConfig(projectPath, workId, session.id, undefined, channel, {
          skillNavigator,
          skillListReduced: skillList !== undefined,
          nativeContextRevision,
          ...(agentRevision === undefined ? {} : { agentRevision }),
          ...(own ? { toolProfile: 'own' as const } : {}),
          ...(recipeToolHidden(session) ? { recipeTool: 'off' as const } : {}),
          ...(options.agent === undefined ? {} : { agent: options.agent }),
        })
      : null;
  const mcp = mcpConfigValue(entry.runner.mcpConfig, params, file ?? '');

  const subs: RunnerSubstitutions = {};
  if (mcp !== undefined) subs.mcpConfig = mcp;
  // Lean по-прежнему не подключает сторонние MCP. Обычный запуск их не выключает.
  if (lean && mcpRoute && mcp !== undefined && !sharedCodex) {
    // Запись в providers.json заменяет шаблон целиком: без `{leanFlags}` флаги lean не дойдут.
    if ((isClaudeCode(entry) || entry.id === 'codex') && !template.includes('{leanFlags}')) {
      diagnostics.push({
        code: 'provider-override-gap',
        message: `Custom ${entry.id} runner has no {leanFlags}; add this placeholder so lean sessions can leave out other MCP servers. Those servers stay connected.`,
      });
    } else if (isClaudeCode(entry)) subs.leanFlags = CLAUDE_LEAN_FLAGS;
    else if (entry.id === 'codex') {
      const codexHome = process.env.CODEX_HOME ? path.resolve(cwd, process.env.CODEX_HOME) : path.join(process.env.HOME ?? homedir(), '.codex');
      const ids = await readCodexMcpServerIds(codexHome);
      subs.leanFlags = codexLeanFlags(ids);
    }
  }
  if (channel) subs.channel = CHANNEL_VALUE;
  // Роль сессии ставится при каждом запуске, включая `resume`: агент Claude
  // Code живёт в процессе, а не в транскрипте, как и системная вставка (5.1).
  // Проверка имени осталась там, где создавалась запись, — второй раз файл
  // агента читать нечего.
  if (role.nativeAgent !== null) subs.agent = role.nativeAgent;
  // Под общей песочницей родной песочницы Codex нет: режим целиком задаёт аргумент адаптера.
  if (!sharedCodex && !trustedWrite && (workspace || role.sandboxMode !== null)) subs.sandbox = `sandbox_mode=${JSON.stringify(workspace ? workspace.kind === 'clone' ? 'workspace-write' : 'read-only' : role.sandboxMode)}`;
  if (scheduledCodex) subs.sandbox = `sandbox_mode=${JSON.stringify(role.readOnly ? 'read-only' : 'danger-full-access')}`;
  if (flow) subs.sandbox = `sandbox_mode=${JSON.stringify(flowMode === 'auto' ? 'danger-full-access' : 'workspace-write')}`;
  // Политика одобрений Codex — по роли и режиму, одинаково при запуске и `resume` (спека 2026-10-21, 5.1); доверие — как выдал хост.
  if (entry.id === 'codex' && !sharedCodex) {
    subs.approvals = scheduledCodex || flowMode === 'auto' ? ['-c', 'approval_policy="never"']
      : flow ? await codexAskArgs(cwd) ?? refuseFlow('settings')
      : workspace ? ['-c', 'approval_policy="never"', ...(workspace.kind === 'clone'
      ? ['-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true'] : [])]
      : trustedWrite ? [...TRUSTED_GUEST_CODEX_ARGS]
      : codexPolicyArgs(role, writeApprovals);
    if (trust !== undefined) subs.trust = trust;
  }
  if ((workspace ? workspace.kind === 'artifacts' : role.readOnly) && isClaudeCode(entry)) subs.disallowedTools = workspace?.kind === 'artifacts' ? 'Edit,Write,NotebookEdit,Bash' : 'Edit,Write,NotebookEdit';
  assertRoleDelivery(entry, role, [template]);
  if (entry.id === 'codex' && !scheduledCodex && flowMode !== 'auto' && !workspace && !role.readOnly && role.sandboxMode === 'workspace-write' && session.worktree && template.includes('{approvals}')) {
    const roots = await prepareWorktreeGitWrites(projectPath, workId, session.id, session.worktree);
    subs.approvals = [...(subs.approvals ?? []), '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`];
  }
  if (template.includes('{settingsFile}')) {
    const hasProjectMcp = options.projectMcp !== undefined && (options.projectMcp.enabled.length > 0 || options.projectMcp.disabled.length > 0);
    const packetBridge = entry.id === 'claude' && options.hookUrl !== undefined && options.packetBridge !== undefined ? options.packetBridge : undefined;
    // Плагины пользователя lean выключает вместе с модом jev одним списком. Файл — свой у сессии: в общем файле работы
    // список лёг бы и на сессии без lean.
    if (lean && isClaudeCode(entry) && !shared) {
      disablePlugins = [...new Set([...disablePlugins, ...(await readUserPluginIds(cwd, claudeConfigDir))])];
    }
    const customSettings = scheduledRunner?.settings;
    subs.settingsFile = await writeWorkSettings(projectPath, workId, {
      ...(options.hookUrl === undefined ? {} : { hookUrl: options.hookUrl }),
      // Файл с мостом пакета — свой у сессии: общий файл работы отдал бы мост сессиям, которым он не положен.
      ...(skillNavigator || lean || scheduledClaude || flow || workspace || trustedGuest || hasProjectMcp || packetBridge !== undefined ? { sessionId: session.id } : {}),
      // Сессия `own` не берёт серверы `.mcp.json`: у неё один сервер Parley и `--strict-mcp-config`.
      ...(hasProjectMcp && !own ? { projectMcp: options.projectMcp } : {}),
      // Только провайдер `claude`: GLM и прочие аккаунты на том же CLI срез не затрагивает.
      ...(packetBridge === undefined ? {} : { packetBridge: packetBridgeCommand(packetBridge.launcher, packetBridge.url, 'PARLEY_HOOK_TOKEN') }),
      ...(workspace ? { autonomous: true } : {}),
      ...(trustedGuest && isClaudeCode(entry) ? { trusted: { readOnly: role.readOnly } } : {}),
      ...(scheduledClaude ? { scheduled: {
        readOnly: role.readOnly,
        ...(options.scheduledClaudeMcpServers === undefined ? {} : { mcpServers: options.scheduledClaudeMcpServers }),
        ...(customSettings === undefined ? {} : { base: await readClaudeSettings(customSettings, cwd) }),
      } } : {}),
      ...(flowMode === undefined ? {} : { flow: flowMode === 'auto'
        ? { auto: true as const, ...(options.scheduledClaudeMcpServers === undefined ? {} : { mcpServers: options.scheduledClaudeMcpServers }) }
        : { ask: await blanketAllows([path.join(claudeConfigDir, 'settings.json'),
          ...[cwd, projectPath].flatMap(folder => ['settings.json', 'settings.local.json'].map(name => path.join(folder, '.claude', name)))]) } }),
      ...(own ? { own: { deny: await ownDenyRules(workspace!.path) } } : {}),
      ...(shared ? { sharedSandbox: true } : {}),
      ...(disablePlugins.length > 0 ? { disablePlugins } : {}),
      // Инструменты `browser_*` у сессии есть, только когда канал агента лёг в конфиг MCP (спека браузера, 5.1).
      ...(options.agent !== undefined && mcpRoute ? { allowBrowser: true } : {}),
      // Свой токен хуков и свой файл настроек — у GLM, своего провайдера и аккаунта подписки (спека подписок 5.3, К13).
      ...(ownsHookToken(entry)
        ? {
          hookTokenEnv: 'PARLEY_HOOK_CAPABILITY' as const,
          ...(entry.id === 'glm' ? { provider: 'glm' as const } : { fileName: `settings-${entry.id}.json` }),
        }
        : {}),
      ...(entry.runner.settingsModel === undefined
        ? {}
        : { model: options.model ?? session.model ?? entry.runner.settingsModel }),
    });
  }
  // Qwen Code: сервер `parley` и хуки — в системном файле настроек сессии (спека 2026-11-11, 3.3). Обычная сессия
  // начинает с `auto`; пишущая сессия по расписанию использует `yolo` при старте и продолжении.
  let qwenSettingsFile: string | undefined;
  if (sharedQwen) {
    // Файл запуска встал бы на место настроек администратора, а читать их профиль не даёт: молча их не теряем.
    const base = qwenSystemSettingsPath();
    if (await readQwenBase(base) !== null) throw new QwenSettingsError(`Qwen Code cannot work in a separate copy while the system settings file ${base} exists.`);
    subs.approvalMode = 'yolo';
    // Журнал хуков пишет хост: папку, как у соседних веток, готовит запуск.
    await mkdir(paths.events, { recursive: true });
  } else if (entry.runner.mcpConfig === 'qwen-system-settings') {
    const written = await writeQwenSettings(projectPath, workId, session.id, {
      mcp: params,
      ...(lean ? { lean: true } : {}),
      ...(options.hookUrl === undefined ? {} : { hookUrl: options.hookUrl }),
      ...(options.agent !== undefined ? { allowBrowser: true } : {}),
      ...(flowMode === 'ask' ? { ask: await blanketAllows([
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] || path.join(path.dirname(qwenSystemSettingsPath()), 'system-defaults.json'),
        path.join(qwenHome(), 'settings.json'), path.join(cwd, '.qwen', 'settings.json'),
      ]) } : {}),
    });
    qwenSettingsFile = written.file;
    if (written.kept.length > 0) {
      warnings.push(`The Qwen system settings file sets ${written.kept.join(', ')}; Parley keeps the administrator's value instead of its default.`);
    }
    subs.approvalMode = flowMode === 'ask' ? 'default' : flowMode === 'auto' || trustedWrite || (scheduled && !role.readOnly) ? 'yolo' : 'auto';
  }
  if (skillList === 'removed') subs.skillCatalog = CODEX_SKILL_CATALOG_OVERRIDE;
  // Хуки Codex — только в режиме `parley` настройки `codexWriteApprovals` (спека 2026-10-21, 5.2): без доверия в `/hooks`
  // Codex остановил бы старт экраном ревью, а в `auto` хук `PermissionRequest` шёл бы раньше авторевьюера.
  if (
    entry.id === 'codex' &&
    !scheduled && !workspace && writeApprovals === 'parley' &&
    options.hookUrl !== undefined &&
    options.codexHookCommand !== undefined
  ) {
    subs.codexHooks = codexHookFlags(options.codexHookCommand);
  }
  const kimiRole = kimi && role.role?.source === 'parley';
  const hasSystemLayer = !kimiRole && template.includes('{systemPrompt}');
  const hasDeveloperLayer = !kimiRole && template.includes('{developerInstructions}');
  // OpenCode has no prompt flag: the layer goes to a per-session file that the server config lists as `instructions`
  // (spec 2026-11-12, §4.6 amendment; observed on 2.2.7: the file reaches the model's system prompt).
  const hasInstructionsLayer = opencode;
  if (options.layer?.role?.trim()) {
    const deliverable = nativeClaudeRole
      ? role.nativeAgent !== null && template.includes('{agent}')
      : hasSystemLayer || hasDeveloperLayer || hasInstructionsLayer || grok || kimiRole;
    if (!deliverable) throw new Error('role-delivery-unavailable: this runner cannot deliver the required role.');
  }
  if (entry.id === 'codex' && !hasDeveloperLayer) {
    diagnostics.push({
      code: 'provider-override-gap',
      message: 'Custom Codex runner has no {developerInstructions}; add this placeholder to deliver the Parley session layer through Codex.',
    });
  }
  // Свой шаблон Codex без `{trust}` или `{approvals}` не передаст ни доверие к папке, ни политику одобрений: свои флаги
  // у него остаются, запуск не падает (спека 2026-10-21, 4.3 и 5.1).
  if (entry.id === 'codex' && !(template.includes('{trust}') && template.includes('{approvals}'))) {
    diagnostics.push({
      code: 'provider-override-gap',
      message: 'Custom Codex runner has no {trust}/{approvals}; add these placeholders so Parley can pass folder trust and the approval policy. The runner keeps its own flags.',
    });
  }
  // One current layer for launch/new/resume; only its provider channel differs.
  let blockBytes;
  let instructionsFile: string | undefined;
  let grokContext: string | undefined;
  let grokRules: string | undefined;
  const hasSessionLayer = hasSystemLayer || hasDeveloperLayer || hasInstructionsLayer || grok;
  const [globalParley, parley] = hasSessionLayer || kimi
    ? await Promise.all([readGlobalParleyMd(parleyHome()), readParleyMd(projectPath)])
    : [];
  diagnostics.push(...(globalParley?.warnings ?? []), ...(parley?.warnings ?? []));
  const fileRules = { globalParleyMd: globalParley?.text ?? '', parleyMd: parley?.text ?? '' };
  if (hasSessionLayer) {
    const map = await readMap(projectPath, workId);
    const brief = quiet && !trustedRelaunch ? await writtenBrief(projectPath, workId, session.id) : null;
    let memoryItems: MemoryItem[] = [];
    try { memoryItems = (await readProjectMemory(projectPath)).items; }
    catch (error) {
      const reason = error instanceof SharedStateError ? error.code : (error as NodeJS.ErrnoException).code ?? 'unknown';
      // A project-context failure is another cause than a bad memory.md: name it so the human does not hunt for conflicts.
      if (error instanceof SharedStateError && ['project-unavailable', 'git-context-unverified', 'main-project-unavailable'].includes(error.code)) {
        diagnostics.push({ code: 'project-context-unavailable', message: `Parley could not verify this project's Git repository (${reason}); project memory is skipped. Check \`git worktree list\` and the host log.` });
      } else {
        diagnostics.push({ code: 'memory-unreadable', message: `Parley could not read project memory (${reason}); resolve memory.md conflicts or access errors before the next launch.` });
      }
    }
    const bridge = entry.id === 'codex' && await codexBridgeApplies(cwd)
      ? 'Project instructions here were written for Claude Code (CLAUDE.md): they may name skills, slash commands or tools you do not have — skip those parts.'
      : '';
    // Спека своих провайдеров, 5.8: Write/Edit Claude Code сам отправляет агента по настоящему пути ссылки,
    // поэтому сессии с подтянутым общим — правило с её папкой; приходит при каждом запуске и возобновлении.
    // Спека подписок 6: подтянутое общее — это `wantLinks` записи окна, а не только `linkClaude` своего провайдера.
    const managed = managedRecord(entry);
    const links = !shared && managed !== undefined && wantLinks(managed) && entry.runner.configDir !== undefined
      ? linkedSettingsRule(entry.runner.configDir, userClaudeConfigDir())
      : '';
    // Плейбук рецепта — только ведущему комнаты и только по карте: поля `options.layer` его не задают.
    const recipeBlock = leadRecipeBlock(map, session.id);
    const layer = buildSessionLayer({
      ...options.layer,
      playbook: recipeBlock ?? '',
      isLead: recipeBlock !== null,
      ...(role.role ? { role: role.roleText } : {}),
      nativeClaudeRole,
      // Сессия `own` получает свою вставку (`OWN_GUIDANCE`): общая велит звать инструменты, в которых ей отказано.
      guidance: own ? OWN_GUIDANCE : systemGuidance(map, session.id, {
        skillNavigator: skillNavigator && !nativeClaudeRole && mcpRoute,
        ...(skillList === undefined ? {} : { skillList }),
        // Цель стоит в брифе, который уйдёт тем же запуском (системным слоем или первым сообщением): дважды не нужна.
        omitGoal: brief !== null || (!resuming && mode !== 'new' && !quiet),
      }),
      // Открытые задания комнаты — только по карте, как плейбук: читать письмо мало, а прочитанное при `resume` иначе
      // забылось бы. Несут их лишь раннеры с `{systemPrompt}`/`{developerInstructions}`; у остальных блока нет
      // (известное ограничение), и задание доходит письмом и чтением `plan_tasks`.
      assignments: assignmentsBlock(map, session.id),
      bridge: [entry.id === 'codex' && !scheduledCodex && !workspace ? CODEX_APPROVAL_GUIDANCE : '', entry.id === 'codex' && !own ? CODEX_TOOL_EXAMPLES : '', sharedCodex && options.ownToolsDeferred === true ? OWN_CODEX_DEFERRED_TOOLS : '', opencode ? OPENCODE_TOOL_EXAMPLES : '', bridge].filter(Boolean).join('\n\n'),
      links,
      // Правило — только там, где у агента есть `browser_open`: канал выдан и сервер MCP доходит шаблоном с `{mcpConfig}`.
      ...(options.agent !== undefined && mcpRoute && !own ? { browser: BROWSER_PRIORITY_RULE } : {}),
      ...(brief === null ? {} : { brief }),
      ...fileRules,
      memoryItems,
    });
    blockBytes = layer.blockBytes;
    diagnostics.push(...layer.warnings);
    if (grok && !resuming && layer.text !== '') grokContext = layer.text;
    if (grok && layer.text !== '') grokRules = layer.text;
    if (hasSystemLayer) subs.systemPrompt = layer.text;
    if (hasDeveloperLayer) subs.developerInstructions = developerInstructions(layer.text);
    if (hasInstructionsLayer) {
      // Rewritten on every launch and resume: the layer is current, as with the other channels.
      instructionsFile = path.join(paths.dir, 'settings', `${session.id}-opencode-instructions.md`);
      await writeSessionSettings(await ensureStateDir(projectPath), paths.dir, instructionsFile, `${layer.text}\n`);
    }
  }

  // Модель и усилие считает роль (`prepareSessionRole` выше): явный выбор запуска, иначе записанный в
  // карте, иначе умолчание роли; `null` — явный «Default», флага нет. Ставятся во всех режимах, включая
  // `resume`: Claude Code при `--resume` effort не восстанавливает (спека нормалайзера, 5.4). Нет
  // значения — подстановки нет, флаг выпадает, и CLI берёт своё. GLM без модели берёт настроенную:
  // tier aliases не дают Claude Code восстановить её самому.
  const model = role.model ?? entry.runner.settingsModel;
  if (model !== undefined && model !== null) subs.model = model;
  if (role.effort !== null) {
    if (!EFFORT_TOKEN.test(role.effort)) throw new Error('invalid-role-effort');
    subs.effort = role.effort;
  }

  if (resuming) {
    subs.providerSessionId = forkFrom ?? (session.providerSessionId as string);
    // Бриф возобновлённой сессии заново не посылается: разговор помнит старый. Изменился он с тех пор (задача,
    // комнаты, роли, решения) — одна строка с новой ревизией и отсылкой к карте. Без изменений и без нового
    // поручения указатель на письма уходит как был, и повторного подбора скилла ему не навязывают.
    let notice = '';
    if (!scheduled && !flow && !quiet && (template.includes('{prompt}') || kimi || grok)) {
      const loaded = await loadBrief(projectPath, workId, session.id, { create: false });
      if (loaded?.refreshed) {
        const what = loaded.changed?.length ? `${loaded.changed.join(', ')} changed` : 'the task, rooms, roles or decisions were amended';
        notice = `Your brief changed (revision ${loaded.previous ?? 'none'} is outdated): ${what}. Call get_map for the current state before continuing.`;
      }
    }
    const prompt = [notice, options.prompt ?? ''].filter((part) => part !== '').join('\n\n');
    if (prompt !== '' && (template.includes('{prompt}') || kimi || grok || (flow && typed))) subs.prompt = prompt;
  } else {
    // Быстрая сессия стартует без промпта: карту и правила агент получает
    // через MCP, бриф ей не пишется (5.1). Тихая — тоже: её бриф уже уехал
    // системным промптом.
    let brief = '';
    if (mode !== 'new' && !quiet) {
      brief = scheduled
        ? await loadScheduledBrief(projectPath, workId, session)
        : flow ? session.task
        : await readBrief(projectPath, workId, session.id);
    }
    // Сессию без разговора, поднятую письмом, указатель догоняет её первым сообщением: будильник уже
    // счёл письма указанными (`{prompt}` в `resumeArgs`) и второй раз их не напечатает.
    const pointer = mode === 'resume' ? (options.prompt ?? '') : '';
    const handover = mode === 'launch' ? (options.handover ?? '') : '';
    const first = [brief, handover, pointer].filter((part) => part !== '').join('\n\n');
    if (first !== '') subs.prompt = first;
    if (entry.linkBy === 'session-id' && !grok) {
      // OpenCode takes only ids that start with `ses` (spike §6); `-s` creates the session or continues it.
      providerSessionId = session.providerSessionId ?? (opencode ? `ses_${randomUUID()}` : randomUUID());
      subs.sessionUuid = providerSessionId;
    }
  }
  // OpenCode: the TUI attaches to the host's server (the slot below) and names its session; writable roles start with
  // `--auto` (spec 4.10), read-only ones rely on the deny rules of the server config (4.8). The config goes to the
  // server, not to the TUI (spike §1).
  let opencodeServer: LaunchPlan['opencodeServer'];
  if (opencode) {
    subs.serverUrl = OPENCODE_SERVER_URL_SLOT;
    const id = resuming ? subs.providerSessionId : providerSessionId;
    if (id !== undefined && id !== null) subs.sessionId = id;
    const launch = opencodeRoleLaunch(role);
    if (launch.autoFlag !== undefined && flowMode !== 'ask') subs.autoFlag = launch.autoFlag;
    opencodeServer = { env: opencodeServerEnv({
      mcp: params,
      readOnly: launch.readOnly,
      ...(flowMode === 'ask' ? { ask: true } : {}),
      ...(lean && options.leanMcpServers !== undefined ? { disableMcpServers: options.leanMcpServers } : {}),
      ...(subs.model === undefined ? {} : { model: subs.model }),
      ...(instructionsFile === undefined ? {} : { instructions: [instructionsFile] }),
    }) };
  }

  const kimiInstructions = kimi ? buildSessionLayer({ guidance: sharedKimi ? OWN_GUIDANCE : '', role: role.roleText, ...fileRules }).text : '';
  const scheduledKimi = kimi && scheduled && !role.readOnly;
  const kimiPermissionMode = flowMode !== undefined ? flowMode === 'ask' ? 'manual' : 'auto' : trustedWrite ? 'yolo' : scheduledKimi ? 'auto' : resuming ? undefined : session.kimiPermissionMode;
  const kimiNative: LaunchPlan['kimiNative'] = kimi && !sharedKimi ? {
    ...(kimiPermissionMode === undefined ? {} : { permissionMode: kimiPermissionMode }),
    mcpEnv: mcpConfig(params).mcpServers[MCP_SERVER_NAME]?.env ?? {},
    ...(kimiInstructions === '' ? {} : { instructions: kimiInstructions }),
  } : undefined;

  const ownServer = sharedKimi || sharedQwen ? mcpConfig(params).mcpServers[MCP_SERVER_NAME] : undefined;
  if (sharedQwen && options.hookUrl === undefined) throw new Error('confinement-unavailable: an own-copy Qwen session needs the host hooks');
  const sandboxServer = ownServer === undefined ? undefined : { ...ownServer, env: { ...ownServer.env, [OWN_SANDBOX_ENV]: '1' } };
  const ownMcp = sandboxServer === undefined ? undefined : sharedKimi ? ownKimiMcp(sandboxServer) : ownQwenSettings(sandboxServer, options.hookUrl!);

  const grokAcp: LaunchPlan['grokAcp'] = grok ? {
    mcpServers: Object.entries(mcpConfig(params).mcpServers).map(([name, { command, args, env }]) =>
      ({ name, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) })),
    savedId: session.providerSessionId,
    ...(trustedGuest || flowMode === 'auto' ? { alwaysApprove: true as const } : {}),
    ...(flowMode === 'ask' ? { ask: true as const } : {}),
    ...(flow && subs.model !== undefined ? { model: subs.model } : {}),
    ...(grokContext === undefined ? {} : { firstContext: grokContext }),
    ...(grokRules === undefined ? {} : { rules: grokRules }),
  } : undefined;
  const { command, args: runnerArgs } = grok ? { command: entry.runner.command, args: [...GROK_ACP_ARGS] }
    : resuming ? resumeCommand(entry, subs) : startCommand(entry, subs);
  // Kimi rejects --auto with --yolo or its aliases. A custom runner may already set a mode.
  const args = scheduledKimi || (flow && kimi) || (trustedWrite && kimi)
    ? runnerArgs.filter(arg => !['--auto', '--yolo', '-y', '--yes', '--auto-approve'].includes(arg))
    : runnerArgs;
  if (kimi) {
    if (kimiNative?.permissionMode === 'yolo') args.push('--yolo');
    if (kimiNative?.permissionMode === 'auto') args.push('--auto');
    if (resuming) providerSessionId = subs.providerSessionId ?? null;
    else {
      if (subs.model !== undefined) args.push('--model', subs.model);
      // `own` — один ход без окна (12.8): слой сессии и бриф одним сообщением, режим «без вопросов» у `-p` свой.
      if (sharedKimi) args.push('--prompt', [kimiInstructions, subs.prompt ?? ''].filter(part => part !== '').join('\n\n'));
    }
  }
  // Один ход без окна (12.9): слой сессии идёт системным промптом, бриф — аргументом.
  if (sharedQwen) args.push('--prompt', subs.prompt ?? '');
  const deferredPrompt = sharedKimi || sharedQwen ? undefined : grok || kimi || (typed && (!resuming || flow) && !template.includes('{prompt}'))
    ? subs.prompt : undefined;
  if (flow && subs.prompt === undefined) throw new Error('The flow session could not be verified.');
  if (forkFrom !== undefined) {
    // Форк, а не продолжение копии (5.4.1, п. 1): у нового агента свой id, и один разговор не живёт в двух корнях.
    const at = args.findIndex((arg, index) => arg === '--resume' && args[index + 1] === forkFrom);
    if (at === -1) throw new Error('fork-unsupported: the resume template of this provider has no --resume <id>');
    providerSessionId = randomUUID();
    args.splice(at + 2, 0, '--fork-session', '--session-id', providerSessionId);
  }
  // Под общей песочницей режим одобрений даёт адаптер (12.11).
  if (workspace && entry.id === 'claude' && !shared) args.unshift('--permission-mode', 'auto');
  // `own`: только настройки Parley (ни пользовательских, ни проектных), один сервер MCP и явный список встроенных инструментов.
  if (own && !sharedOwn) args.unshift('--setting-sources', '', '--tools', OWN_CLAUDE_TOOLS.join(','), ...(args.includes('--strict-mcp-config') ? [] : ['--strict-mcp-config']));
  if (scheduledClaude) args.unshift('--permission-mode', 'dontAsk');
  if (flow && isClaudeCode(entry)) args.unshift('--permission-mode', flowMode === 'ask' ? 'default' : 'dontAsk');
  if (trustedGuest && isClaudeCode(entry)) args.unshift(...(role.readOnly ? ['--permission-mode', 'dontAsk'] : TRUSTED_GUEST_CLAUDE_ARGS));
  if (scheduledPositionalPrompt) {
    const mcpIndex = mcp === undefined ? -1 : args.indexOf(mcp);
    if (mcpIndex < 1 || args[mcpIndex - 1] !== (scheduledCodex ? '-c' : '--mcp-config')) {
      throw new Error('The scheduled runner could not receive the Parley MCP configuration.');
    }
    // Claude takes all explicit configs as values of one variadic option.
    if (scheduledRunner?.claudeMcpConfigs !== undefined) {
      args.splice(mcpIndex, 0, ...substituteArgs(scheduledRunner.claudeMcpConfigs, subs));
    }
    const prompt = subs.prompt;
    if (prompt === undefined) {
      if (!resuming) throw new Error('The scheduled runner could not receive the verified task.');
    } else {
      if (!template.includes('{prompt}')) args.push(prompt);
      if (args.at(-1) !== prompt) throw new Error('The scheduled runner could not receive the verified task as its final positional argument.');
      // Claude has variadic options, including literal --disallowedTools in custom templates.
      if (scheduledClaude && args.at(-2) !== '--') args.splice(-1, 0, '--');
    }
  }
  validateLayerArguments(args, blockBytes, subs.systemPrompt);
  if (skillNavigator && skillList === undefined && (!nativeVerified || codexListUnread)) {
    warnings.push('Skill navigator availability is unverified for this launch; the full native skill list remains enabled.');
  }
  warnings.push(...diagnostics.map((warning) => warning.message));
  return {
    command,
    args,
    // Сессия в своём worktree живёт там во всех режимах, включая `resume`:
    // `claude --resume` ищет транскрипт по каталогу, а не по id (спецификация 8.1).
    cwd,
    // Те же переменные, что у MCP-сервера в конфиге: сервер знает, кто звонит,
    // даже унаследовав окружение от агента. Под обоими именами: старые скрипты и сервер
    // прежней сборки читают `HARNAS_*` (R3).
    env: {
      ...entry.runner.env,
      ...bothEnv({ WORK_DIR: paths.dir, SESSION_ID: session.id, SKILL_NAVIGATOR: skillNavigator ? '1' : '0', NATIVE_CONTEXT_REVISION: nativeContextRevision,
        ...(agentRevision === undefined ? {} : { AGENT_REVISION: agentRevision }),
        ...(skillList === undefined ? {} : { SKILL_LIST_REDUCED: '1' }) }),
      ...(isClaudeCode(entry) && skillList === 'names' ? CLAUDE_SKILL_BUDGET_ENV : {}),
      ...(lean && isClaudeCode(entry) ? CLAUDE_LEAN_ENV : {}),
      // Значение, уже заданное человеком в окружении хоста, остаётся: процесс его унаследует.
      ...(isClaudeCode(entry) && process.env['CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS'] === undefined
        ? { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: String(CLAUDE_MCP_AUTO_BACKGROUND_MS) } : {}),
      ...(workspace ? { TMPDIR: path.join(workspace.path, '.parley-tmp') } : {}),
      ...(qwenSettingsFile === undefined ? {} : { [QWEN_SYSTEM_SETTINGS_ENV]: qwenSettingsFile }),
      ...(kimi && !resuming && subs.effort !== undefined ? { KIMI_MODEL_THINKING_EFFORT: subs.effort } : {}),
    },
    providerSessionId,
    warnings,
    diagnostics,
    ...(deferredPrompt === undefined ? {} : { deferredPrompt }),
    ...(opencodeServer === undefined ? {} : { opencodeServer }),
    ...(kimiNative === undefined ? {} : { kimiNative }),
    ...(ownMcp === undefined ? {} : { ownMcp }),
    ...(grokAcp === undefined ? {} : { grokAcp }),
  };
}

async function codexBridgeApplies(cwd: string): Promise<boolean> {
  const isFile = async (name: string): Promise<boolean> => {
    try { return (await stat(path.join(cwd, name))).isFile(); }
    catch { return false; }
  };
  const [claude, agents, override] = await Promise.all(['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'].map(isFile));
  return claude === true && agents === false && override === false;
}

/** Запуск `pending` сессии: бриф стартовым промптом (дизайн 4.3). */
export function planLaunch(
  projectPath: string,
  workId: string,
  session: WorkSession,
  options?: LaunchOptions,
): Promise<LaunchPlan> {
  return plan(projectPath, workId, session, 'launch', options);
}

/** Возобновление вышедшей или завершённой сессии по `resumeArgs` (дизайн 4.4). */
export function planResume(
  projectPath: string,
  workId: string,
  session: WorkSession,
  options?: LaunchOptions,
): Promise<LaunchPlan> {
  return plan(projectPath, workId, session, 'resume', options);
}

/** Быстрая сессия `new`: тот же запуск, но без промпта (дизайн TUI v2, 5.1). */
export function planNew(
  projectPath: string,
  workId: string,
  session: WorkSession,
  options?: LaunchOptions,
): Promise<LaunchPlan> {
  return plan(projectPath, workId, session, 'new', options);
}

/**
 * `NEW_LABEL` (ярлык быстрой сессии из старых карт) живёт в `names.ts`: `addSession` сверяет с ним ярлык, а этот
 * модуль сам импортирует `map.ts`. Отсюда он по-прежнему экспортируется.
 */
export { NEW_LABEL };
/** Заголовок работы, созданной вместе с быстрой сессией (5.1); метка-страж того же рода, что `NEW_LABEL`. */
export const UNTITLED_WORK = 'untitled';
/**
 * Те же метки в прежней, русской записи: карты, заведённые сборками до перевода текстов, хранят их, и они
 * по-прежнему свои — автозаголовок такую сессию и такую работу переименует. Текст — как он лежит на диске,
 * поэтому не переводится.
 */
const RUSSIAN_NEW_LABEL = 'новая сессия'; // cyrillic-ok: метка на диске, по ней узнаём свою
const RUSSIAN_UNTITLED_WORK = 'без названия'; // cyrillic-ok: метка на диске, по ней узнаём свою

/**
 * Ярлык быстрой сессии, ещё не переименованной: `NEW_LABEL` или его прежняя русская запись. Служебный
 * текст Claude Code (`<local-command-caveat>…`) — тоже не имя: его ставил автозаголовок сборок до 0.2.0
 * сессиям, начатым со слеш-команды, и такой ярлык автозаголовок переименует заново. Указатель на письма
 * (`New messages (1) in r-01 "…". Call check_inbox.`) — тоже не имя: его ставил автозаголовок сборок до
 * 0.7.0 включительно агентам комнаты, запущенным без задачи; хост возвращает такой ярлык к `NEW_LABEL`
 * (`resetPointerLabel`).
 */
export function isNewLabel(label: string): boolean {
  return label === NEW_LABEL || label === RUSSIAN_NEW_LABEL || isServiceText(label) || isPointerText(label);
}

/**
 * Заголовок работы, ещё не названной: `UNTITLED_WORK` или его прежняя русская запись. Служебный текст Claude
 * Code и указатель на письма — тоже не название: автозаголовок прежних сборок ставил их безымянной работе
 * вместе с ярлыком сессии.
 */
export function isUntitledWork(title: string): boolean {
  return title === UNTITLED_WORK || title === RUSSIAN_UNTITLED_WORK || isServiceText(title) || isPointerText(title);
}

export interface NewSessionResult {
  workId: string;
  session: WorkSession;
}

/**
 * `new` без диалога: работа берётся выбранная, а если работ нет — заводится
 * работа `UNTITLED_WORK` с пустой целью. Бриф такой сессии не пишется (5.1).
 */
export async function createNewSession(
  projectPath: string,
  workId: string | null,
  trial?: NewSession['trial'],
  protocol?: TrialProtocolOptions,
): Promise<NewSessionResult> {
  const id = workId ?? (await createWork(projectPath, { title: UNTITLED_WORK, goal: '' })).work.id;
  let created: WorkSession | undefined;
  // Назначение идёт по протоколу списка: намерение — прямо перед записью карты, отмена или подтверждение — после неё.
  await withTrialAssignment(
    trial,
    { projectPath, workId: id },
    (assigned) => updateMap(projectPath, id, (map) => {
      created = addSession(map, { provider: 'claude', label: NEW_LABEL, task: '', ...(assigned === undefined ? {} : { trial: assigned }) });
    }),
    () => created!.id,
    protocol,
  );
  if (created === undefined) throw new Error(`session in workspace ${id} was not created`);
  return { workId: id, session: created };
}

/**
 * Заголовок для автозаголовка из записи индекса логов; `null` — назвать сессию нечем. Разговор, начатый
 * указателем на письма (`firstPromptPointer`: агент комнаты без задачи, первым ему пришла почта), имени из
 * лога не получает: заголовок из реплики — сам указатель, а `ai-title` Claude генерирует по первому запросу
 * («Проверка входящих сообщений») и это тоже не имя. Исключение — `custom-title`: его пишет только `/rename`
 * человека в Claude Code, это явный выбор имени, а не пересказ первого запроса. Заголовок из реплики, который
 * сам указатель (указатель пришёл последним), тоже не берётся — дождёмся `ai-title`.
 */
export function autoTitleOf(
  index: Pick<SessionIndex, 'title' | 'titleSource' | 'firstPromptPointer'> | undefined,
): string | null {
  if (index === undefined || index.title === null) return null;
  if (index.titleSource === 'custom') return index.title;
  if (index.firstPromptPointer === true || isPointerText(index.title)) return null;
  return index.title;
}

/**
 * Заголовок Claude Code доехал до индекса логов: ярлык сессии, которая ещё `NEW_LABEL` (карты старых сборок),
 * и заголовок работы `UNTITLED_WORK` обновляются из него один раз (5.1), каждый по своему признаку. Сессия с
 * именем — из `defaultSessionName` или данным руками — ярлык не меняет: имя постоянное (спека архива комнат,
 * раздел 14), а безымянную работу такая сессия всё равно называет.
 * Указатель на письма именем не ставится ни при каком источнике (`isPointerText`).
 */
export async function applyAutoTitle(
  projectPath: string,
  workId: string,
  sessionId: string,
  title: string,
): Promise<void> {
  if (isPointerText(title)) return;
  await updateMap(projectPath, workId, (map) => {
    const session = map.sessions.find((item) => item.id === sessionId);
    if (session === undefined) return;
    if (isNewLabel(session.label)) session.label = title;
    if (isUntitledWork(map.work.title)) map.work.title = title;
  });
}

/**
 * Ярлык-указатель (автозаголовок сборок до 0.7.0 включительно назвал агента комнаты текстом
 * `New messages (1) in r-01 "…". Call check_inbox.`) → снова `NEW_LABEL`, а такой же заголовок работы →
 * `UNTITLED_WORK`. Чинится сама карта, один раз: её читают и окно, и агенты (`get_map`, бриф), и нормализовать
 * ярлык в каждом читателе пришлось бы во многих местах. Не событие работы — `updatedAt` не сдвигается.
 */
export async function resetPointerLabel(projectPath: string, workId: string, sessionId: string): Promise<void> {
  await updateMap(
    projectPath,
    workId,
    (map) => {
      const session = map.sessions.find((item) => item.id === sessionId);
      if (session !== undefined && isPointerText(session.label)) session.label = NEW_LABEL;
      if (isPointerText(map.work.title)) map.work.title = UNTITLED_WORK;
    },
    { touch: false },
  );
}

/** Новая сессия работы: запись `pending` и бриф по общему шаблону (раздел 5). */
export async function createPendingSession(
  projectPath: string,
  workId: string,
  init: NewSession,
  admit?: (map: WorkMap, sessionId: string) => void,
  protocol?: TrialProtocolOptions,
): Promise<string> {
  let created = '';
  // Назначение (`init.trial`) идёт по протоколу списка; бриф пишется после него, и его сбой отменой не считается.
  const { trial, ...rest } = init;
  const map = await withTrialAssignment(
    trial,
    { projectPath, workId },
    (assigned) => updateMap(projectPath, workId, (current) => {
      created = addSession(current, assigned === undefined ? rest : { ...rest, trial: assigned }).id;
      admit?.(current, created);
    }),
    () => created,
    protocol,
  );
  await writeBrief(projectPath, map, created);
  return created;
}

/**
 * Убрать сессию из карты и её файлы с диска (план от 2026-09-06, раздел C).
 * Сначала карта — она источник истины: не удалившийся журнал читатели
 * всё равно не покажут, а запись без карты показывать было бы нечем. Процесс к
 * этому моменту уже вышел: его гасит хост.
 */
export async function deleteSession(
  projectPath: string,
  workId: string,
  sessionId: string,
): Promise<void> {
  await updateMap(projectPath, workId, (map, letters) => {
    removeSession(map, letters, sessionId);
  });
  await deleteSessionFiles(projectPath, workId, sessionId);
}

/** Процесс, поднятый харнессом: по нему проверяется живость после перезапуска (5.4). */
export interface StartedProcess {
  pid: number;
  /** Время старта процесса из ОС; `null` — платформа его не сообщает. */
  startedAtProcess: string | null;
  launchedBy: LaunchedBy;
}

/**
 * Панель открыта, процесс запущен: `pending`/`sleeping` → `active`
 * с записью id сессии у провайдера (спецификация, раздел 6) и приметами
 * процесса, по которым сессия узнаётся после перезапуска харнесса (5.4).
 */
export async function startSession(
  projectPath: string,
  workId: string,
  sessionId: string,
  providerSessionId: string | null,
  started?: StartedProcess,
  nativeContextRevision?: string,
  grokBinding?: WorkSession['grokBinding'],
): Promise<void> {
  await updateMap(projectPath, workId, (map) => {
    const current = map.sessions.find((candidate) => candidate.id === sessionId);
    // Возобновлённая из истории заведена в карте уже `active` (5.3): переход
    // `active → active` таблицей не разрешён и здесь не нужен — остаётся
    // записать приметы процесса.
    const session =
      current?.lifecycle === 'active' ? current : transitionSession(map, sessionId, 'active');
    if (grokBinding !== undefined) {
      const before = session.grokBinding;
      if (session.provider !== 'grok' || providerSessionId === null || (session.providerSessionId !== null && session.providerSessionId !== providerSessionId)
        || (before !== undefined && (before.cwd !== grokBinding.cwd || before.home !== grokBinding.home))
        || map.sessions.some(item => item.id !== sessionId && item.provider === 'grok' && item.providerSessionId === providerSessionId
          && item.grokBinding?.home === grokBinding.home)) {
        throw new Error('Grok session ID or saved profile no longer belongs to this Parley session.');
      }
      session.grokBinding = grokBinding;
    }
    if (session.provider === 'codex') {
      const confirmed = confirmedCodexConversationId(session);
      if (confirmed !== null && (providerSessionId === null || providerSessionId === confirmed)) {
        session.codexHistoryThreadId = confirmed;
      }
      const previous = session.codexThreadBinding;
      const sameProcess = previous !== undefined && started !== undefined &&
        previous.pid === started.pid && previous.startedAtProcess === started.startedAtProcess;
      if (nativeContextRevision === undefined) {
        // repairLive не имеет launch UUID и не может создать новую authority.
        if (!sameProcess) delete session.codexThreadBinding;
      } else {
        const candidate = {
          launchRevision: nativeContextRevision, pid: started?.pid,
          startedAtProcess: started?.startedAtProcess, threadId: null,
        };
        if (!isCodexThreadBinding(candidate)) {
          delete session.codexThreadBinding;
        } else if (previous?.launchRevision !== nativeContextRevision) session.codexThreadBinding = candidate;
        // Тот же UUID не создаёт authority для другого процесса даже при повторе:
        // прежний record сохраняется, а consumer отвергает несовпадающий tuple.
      }
    }
    if (providerSessionId !== null) session.providerSessionId = providerSessionId;
    if (started === undefined) return;
    session.pid = started.pid;
    session.startedAtProcess = started.startedAtProcess;
    session.launchedBy = started.launchedBy;
  });
  // A descriptor failure closes availability only; it never breaks the established launch.
  if (started !== undefined) await stampNativeContext(projectPath, workId, sessionId, started, nativeContextRevision).catch(() => {});
}

/**
 * Record a root rollout verified by the host against the live PTY's writable descriptors.
 * The map lock fences replacement/stop, and the host rechecks its own handle inside the lock.
 */
export async function recordCodexProcessThread(
  projectPath: string,
  workId: string,
  sessionId: string,
  proof: { pid: number; startedAtProcess: string; threadId: string },
  current: () => boolean,
): Promise<'recorded' | 'unchanged' | 'launch-pending' | 'rejected'> {
  if (!isCodexThreadId(proof.threadId)) return 'rejected';
  let result: 'recorded' | 'unchanged' | 'launch-pending' | 'rejected' = 'rejected';
  await updateMap(projectPath, workId, (map) => {
    const session = map.sessions.find(candidate => candidate.id === sessionId);
    if (session?.provider !== 'codex' || session.lifecycle === 'closed' || !current()) return;
    if (session.lifecycle !== 'active' || session.launchedBy !== 'host' || session.pid !== proof.pid ||
        session.startedAtProcess !== proof.startedAtProcess) {
      result = 'launch-pending';
      return;
    }
    const binding = session.codexThreadBinding;
    if (map.sessions.some(other => other !== session && other.lifecycle === 'active' &&
        other.provider === 'codex' && other.providerSessionId === proof.threadId)) return;
    if (binding !== undefined && (binding.pid !== proof.pid || binding.startedAtProcess !== proof.startedAtProcess)) return;
    rememberConfirmedCodexConversation(session, proof.threadId);
    if (session.providerSessionId === proof.threadId && (binding === undefined || binding.threadId === proof.threadId)) {
      result = 'unchanged';
      return;
    }
    if (binding !== undefined) {
      binding.threadId = proof.threadId;
    }
    session.providerSessionId = proof.threadId;
    result = 'recorded';
  });
  return result;
}

/** Окно, в котором старты двух Codex-сессий одной папки не различить по времени логов. */
const UNBOUND_NEIGHBOUR_WINDOW_MS = 60_000;

/** Старт соседки неизвестен или ближе минуты к нашему: считаем, что различить логи нельзя. */
function startedNear(other: string | null, own: string): boolean {
  if (other === null) return true;
  const gap = Math.abs(Date.parse(other) - Date.parse(own));
  return Number.isNaN(gap) || gap < UNBOUND_NEIGHBOUR_WINDOW_MS;
}

/**
 * Привязка сессии к логу провайдера, который не принимает id снаружи: сессия
 * ищется по cwd и времени запуска (спецификация, раздел 5). Найденный id
 * пишется в карту — без него нет ни метрик, ни возобновления.
 *
 * `null` — привязывать нечего или лог ещё не появился: следующее событие
 * watcher попробует снова.
 */
export async function linkSession(
  projectPath: string,
  workId: string,
  session: WorkSession,
  roots: MetricsRoots = {},
): Promise<string | null> {
  if (session.providerSessionId !== null || session.startedAt === null) return null;

  const entry = await entryOf(session.provider);
  // Логи, занятые другими сессиями работы, своими не берём: рядом запущенный агент в том же каталоге иначе
  // получил бы самый ранний лог — чужой.
  const taken = new Set<string>();
  let unboundNeighbour = false;
  for (const other of (await readMap(projectPath, workId)).sessions) {
    if (other.id === session.id) continue;
    if (other.providerSessionId !== null) taken.add(other.providerSessionId);
    else if (session.provider === 'codex' && other.provider === 'codex' && other.lifecycle === 'active' &&
      startedNear(other.startedAt, session.startedAt)) unboundNeighbour = true;
  }
  // Рядом, в пределах минуты, стартовала живая Codex-сессия без привязки: её лог по папке и времени от нашего
  // не отличить, и догадка отдала бы один из них не той сессии. Тред назовёт `_meta.threadId` первого вызова
  // MCP (`bindCodexThread`). Дальше окна логи различимы по времени, и сессии без вызовов MCP привязываются по-старому.
  if (unboundNeighbour) return null;
  const found = await linkProviderSession(
    entry,
    { cwd: projectPath, startedAt: session.startedAt },
    { ...roots, exclude: taken },
  );
  if (found === null) return null;

  let lost = false;
  await updateMap(projectPath, workId, (map) => {
    const target = map.sessions.find((candidate) => candidate.id === session.id);
    // Пока шёл поиск, сессию могли привязать: чужой id не затираем. Или лог занял сосед по поиску
    // (обе сессии искали одновременно и увидели один лог): побеждает первая запись, вторая ищет дальше.
    if (target === undefined || target.providerSessionId !== null) return;
    if (map.sessions.some((other) => other.id !== target.id && other.providerSessionId === found)) {
      lost = true;
      return;
    }
    target.providerSessionId = found;
    if (target.provider === 'codex' && target.codexThreadBinding !== undefined) {
      target.codexThreadBinding = { ...target.codexThreadBinding, threadId: null };
    }
  });
  return lost ? null : found;
}

/**
 * Процесс сессии завершился: `active` → `sleeping` с кодом выхода в
 * `history` и фиксацией итоговых метрик. Итог отчёта выход процесса не трогает:
 * это другая ось (спецификация 7.1).
 */
export async function finishExited(
  projectPath: string,
  workId: string,
  sessionId: string,
  exit: { exitCode: number; signal: number | undefined },
  roots: MetricsRoots & Pick<FinishOptions, 'logFileOf' | 'logIndexOf'> = {},
): Promise<void> {
  const session = (await readMap(projectPath, workId)).sessions.find(
    (candidate) => candidate.id === sessionId,
  );
  if (session === undefined) return;
  if (session.lifecycle !== 'active') return;

  await finishSession(projectPath, workId, sessionId, 'sleeping', {
    ...roots,
    exitCode: exit.exitCode,
    ...(exit.signal === undefined ? {} : { signal: exit.signal }),
  });
}
