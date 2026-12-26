import { hostText, type HostText } from './host-text.js';
import { hostLocaleReader } from './locale.js';
import { AGENT_PROVIDERS_PATH, createProvidersEndpoint, providerRowsOf } from './agent/providers-endpoint.js';
import { AGENT_SESSIONS_PATH, createSessionEndpoint } from './agent/session-endpoint.js';
import { AGENT_SWITCH_PATH, createSwitchEndpoint } from './agent/switch-endpoint.js';
import { AGENT_RECIPES_PATH, createRecipeEndpoint } from './agent/recipe-endpoint.js';
import { createRecipeStarter } from './recipes/start-recipe.js';
import { AGENT_SWARMS_PATH, createSwarmEndpoint } from './agent/swarm-endpoint.js';
import { AGENT_ATTEMPTS_PATH, createAttemptsEndpoint } from './agent/attempts-endpoint.js';
import { createAgentChangeMethods, createManageAgents } from './agent/manage-agents.js';
import type { AgentRestore } from './methods/parley-agents.js';
import { createHumanRequests } from './agent/human-request.js';
import { hostToolContext, mapChangeSignal, turnBoundarySource } from './agent/tool-context.js';
import { isRestrictedSessionRef, refuseOwnSessions } from './agent/own-guard.js';
import type { IncomingMessage } from 'node:http';
import { createToolsEndpoint } from './agent/tools-endpoint.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, chmod, link, rename, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_TOOLS_PATH,
  ALIVE_STATES,
  ASSISTANT_MIN_VERSIONS,
  ASSISTANT_PROVIDER_ORDER,
  JOB_CANCEL_SAFE_TOOLS,
  assistantCwd,
  bothEnv,
  clearSecret,
  closeWorkDb,
  openMemoryDb,
  workDb,
  createWork,
  findRunnerBinary,
  grantTrust,
  isMember,
  isOwnSession,
  isTrusted,
  isRoomArchived,
  isStaleHostLock,
  limitsFromConfig,
  listRecipeCatalog,
  loadConfig,
  markBoardReview,
  loadProviders,
  modelIdError,
  agentModel,
  PARLEY,
  providerFamily,
  providerLabel,
  listParleyAgents,
  readParleyAgent,
  recogniseCodexStartupPrompt,
  updateMap,
  flushPlanEffects,
  defaultQwenRoot,
  userClaudeConfigDir,
  migrateMapsToDb,
  migrateProjects,
  parleyHome,
  parseHostLock,
  processStartedAt,
  providerReadiness,
  sessionMcpExtraToolNames,
  providerReadinessError,
  recipeToolHidden,
  parseTaskNotification,
  readHostLock,
  readMap,
  readSecret,
  rewriteArtifactRefs,
  roleSummaries,
  rotateWorkJournals,
  socketIsAlive,
  versionAtLeast,
  workPaths,
  writeSecret,
  type McpContext,
  type ProjectMigration,
  type ProviderEntry,
  type Room,
  type ToolLaunch,
  type WorkMap,
} from '@parley/core';
import { createTelegramService } from './telegram/service.js';
import { createHostContext } from './context.js';
import type { Handler, HostContext, RequestInfo } from './context.js';
import { createGuestAccess } from './guest/access.js';
import { createLinkAccess, remoteAccessEpoch } from './link/access.js';
import { createLinkConversation } from './link/conversation.js';
import { conversationKeys, conversationProviders } from './link/secrets.js';
import { createGuestPreview } from './guest/preview.js';
import { createGuestConversation } from './guest/conversation.js';
import { createGuestActivity } from './guest/activity.js';
import { createGuestLifecycle, guestCopyPath } from './guest/lifecycle.js';
import { recoverPreparedGuestSessions } from './guest/session.js';
import { createGuestStore, findGuestSession, isGuestSession, isTrustedGuest as isTrustedGuestSession, retireGuestSessions } from '@parley/core';
import { guestPtyWriter } from './pty/pty-manager.js';
import { createHostServer } from './server.js';
import { HostError } from './errors.js';
import { createLog } from './log.js';
import type { Log } from './log.js';
import { watchIdle } from './idle.js';
import { startLoopDelayLog } from './loop-delay.js';
import { createHealthService } from './health/health-service.js';
import { createWindowCounters } from './health/window-counters.js';
import { createProfiler } from './diagnostics/profiler.js';
import { hostPaths, MAX_SOCKET_PATH_BYTES } from './paths.js';
import type { HostPaths } from './paths.js';
import { ASSISTANT_ACTIONS_FEATURE, HOST_ERROR_REASONS, refKey } from '@parley/protocol';
import type { EventData, HostNotice, Result, SessionRef } from '@parley/protocol';
import { projectPhoneJob } from '@parley/protocol/remote';
import { createHostHandlers } from './methods/index.js';
import { createCachedCatalog } from './methods/role-catalog-cache.js';
import { createWorksService, shownWorks, type WorksService, type WorksView } from './works/works-service.js';
import { createFlowEndpoint } from './flow/endpoint.js';
import { createTeamTask } from './flow/team-task.js';
import { createFlowEngine, type RunningFlowEngine } from './flow/engine.js';
import { createFlowLaunches } from './flow/launch.js';
import { createFlowReady } from './flow/ready.js';
import { createActivityService } from './activity/activity-service.js';
import { createCapacityFeed } from './capacity/capacity-feed.js';
import { createCapacityService } from './capacity/capacity-service.js';
import { createPressureSensor } from './capacity/memory-pressure.js';
import { createCompactionService, type CompactionService } from './compaction/compaction-service.js';
import { createConsentsService } from './consents/consents-service.js';
import { createHeldLaunchActions } from './consents/held-launches.js';
import { createProjectMcp } from './consents/project-mcp.js';
import { createContextService } from './context/context-service.js';
import { linkCodexConversation } from './activity/codex-conversation.js';
import { createCodexLogPoller } from './activity/codex-log-poll.js';
import { linkTerminalActivity } from './activity/terminal-link.js';
import { createGlmCheckService } from './limits/glm-check.js';
import type { GlmCheckOptions } from './limits/glm-check.js';
import { startOwnSandboxCheck, type OwnSandboxCheckOptions } from './own-sandbox/check.js';
import { OWN_SANDBOX_DEFAULT_GATE, ownSandboxProblem, type OwnSandboxGate } from './own-sandbox/run.js';
import { createGuestInteractiveRuntime } from './guest/interactive.js';
import { wakeTerminal } from './guest/wake-input.js';
import { createTrustedGuestRuntime, routeGuestRuntime, trustedAnswerSource, trustedCanDeliver } from './guest/trusted-runtime.js';
import { guestAgentStatus, guestAtRest, guestLifecycleStop, guestRunHook, guestSenderCanDeliver, storedSession, trustedNativeReady } from './guest/host-wiring.js';
import { createAuthService } from './providers/auth-service.js';
import type { AuthServiceOptions } from './providers/auth-service.js';
import { createCustomCheckService } from './providers/custom-check.js';
import type { CustomCheckOptions } from './providers/custom-check.js';
import { createLimitsService } from './limits/limits-service.js';
import type { LimitsServiceOptions } from './limits/limits-service.js';
import { startKimiCatalog, type KimiModelsProbe } from './providers/kimi-catalog.js';
import { startCodexCatalog } from './providers/codex-catalog.js';
import { startOpencodeAuthHint, type OpencodeAuthProbe } from './providers/opencode-auth-hint.js';
import { startOpencodeCatalog, type OpencodeModelsProbe } from './providers/opencode-catalog.js';
import { startQwenCatalog, type QwenModelsProbe } from './providers/qwen-catalog.js';
import type { CatalogProbe } from './providers/codex-catalog.js';
import { startProviderVersions } from './providers/versions.js';
import { createCliUpdates, type CliUpdatesOptions } from './providers/updates.js';
import { createCliUpdateRunner } from './providers/update-run.js';
import { createCliInstaller } from './providers/install-run.js';
import { createCliRun } from './providers/cli-run.js';
import type { VersionProbe } from './providers/versions.js';
import { createPtyManager } from './pty/pty-manager.js';
import { createKimiNativeSession } from './kimi/native-session.js';
import { kimiStartupDialog } from './kimi/native-screen.js';
import { createKimiAuth } from './providers/kimi-auth.js';
import { createProcessMonitor } from './pty/process-monitor.js';
import { createGuestSender, createSender } from './pty/send.js';
import { createFeedService } from './feed/feed-service.js';
import { ensureCodexHookLauncher } from './feed/codex-hook-launcher.js';
import { createBacklogService } from './backlog/backlog-service.js';
import { createTasksService } from './backlog/tasks-service.js';
import { createTaskTransitions, type TaskTransitionStep } from './backlog/task-transition.js';
import { dropUnfinishedCopies } from './backlog/task-attachments.js';
import { aliveDispatches, createTaskGate, gatedDispatchStore, gatedPty } from './backlog/task-migration.js';
import { createPlanEffectsService } from './rooms/plan-effects.js';
import { autonomousEngineIO, createAutonomousEngine } from './rooms/autonomous-engine.js';
import { swarmMemberOf } from './swarms/spawn.js';
import { createSwarmsService } from './swarms/swarms-service.js';
import { createHistoryService } from './rooms/history-service.js';
import { addRoomMember, archiveHumanRoom, createHumanRoom, resolveRoomProposal, sendHumanLetter } from './rooms/rooms-service.js';
import { ASSISTANT_PATH, createAssistantEndpoint } from './assistant/assistant-endpoint.js';
import { loadAgentCatalogCache } from './parley-agents/catalog-cache.js';
import { AGENT_RUN_PATH, createRunEndpoint } from './parley-agents/run-endpoint.js';
import { createRunExecutor } from './parley-agents/run-executor.js';
import { createRunPidRouter } from './parley-agents/run-pids.js';
import { agentModesFor, assertOwnProvider, assertOwnRun, ownSandboxText } from './parley-agents/agent-modes.js';
import { createCodexToolsProbe } from './own-sandbox/codex-tools.js';
import { createHeldLogins, type HeldLoginsOptions } from './own-sandbox/held-login.js';
import { createAgentRunReady } from './parley-agents/run-ready.js';
import { scheduledSessionProblem } from './parley-agents/scheduled-session.js';
import { createAgentRuns, createRunJournal, type RunJournal } from './parley-agents/runs.js';
import type { AgentRuns } from './parley-agents/runs.js';
import { AGENT_RUN_TASK_MAX, agentRunTaskHasNul, dispatchAgentCard, scheduleNotice, watchAgentProposals } from './methods/parley-agents.js';
import { createBoardDispatcher, type BoardDispatcher } from './board/dispatcher.js';
import { createDispatchStore } from './board/dispatch-store.js';
import { lastLetterFrom, wireSigns } from './board/signs.js';
import { readProjectCards, returnTakenCard, takeCard } from './backlog/take-card.js';
import { createScheduler } from './parley-agents/scheduler.js';
import type { Scheduler } from './parley-agents/scheduler.js';
import { createScheduleStore } from './parley-agents/schedules.js';
import { createRunTokens } from './parley-agents/run-tokens.js';
import { createRunTools } from './parley-agents/run-tools.js';
import { createJobTokens } from './assistant/job-tokens.js';
import { createAssistantService, type AssistantService } from './assistant/assistant-service.js';
import { createReminderStore } from './assistant/reminders.js';
import { createCardStore } from './assistant/cards.js';
import { createConversationStore } from './assistant/conversation-store.js';
import { createJobs, type Job } from './assistant/jobs.js';
import { createRequests } from './assistant/requests.js';
import { createRequestLinker, type RequestLinker } from './assistant/request-link.js';
import { createRequestStatus, type RequestStatusReader } from './assistant/request-status.js';
import { createJobPrompt } from './assistant/job-context.js';
import { createServiceMessages, startServiceQueue, type ServiceMessages } from './assistant/service-messages.js';
import { createJobExecutor } from './assistant/job-executor.js';
import { createLiveClient } from './voice/live-client.js';
import { createVoiceSessionService } from './voice/voice-session-service.js';
import { createVoiceTelemetry, LIVE_USD_PER_MINUTE } from './voice/telemetry.js';
import { dailyBudget } from './voice/budget.js';
import { AGENT_BROWSER_PATH, createBrowserEndpoint } from './agent/browser-endpoint.js';
import { createHookJournal } from './hooks/hook-journal.js';
import { createHookServer, type HookRequest } from './hooks/hook-server.js';
import { createMcpOAuthService, MCP_OAUTH_CALLBACK_PATH } from './mcp-broker/oauth.js';
import { openElicitationUrl } from './mcp-broker/elicitation-url.js';
import { createPacketEndpoint, PACKET_PATH, packetContext } from './hooks/packet-endpoint.js';
import { ensurePacketHookLauncher } from './hooks/packet-hook-launcher.js';
import { createInlineMail, hookWithInlineMail } from './hooks/inline-mail.js';
import { createFirstTurnHold } from './hooks/first-turn-hold.js';
import { appendMailJournal } from './feed/mail-journal.js';
import { createSilentEndings } from './endings/silent-endings.js';
import { createGrokJournalSessions } from './grok/journal-session.js';
import { createGrokSessions } from './grok/sessions.js';
import { grokSessionState } from './methods/grok.js';
import { assistantSessionInput, createSessionsService, type SessionsFeedOptions } from './sessions/sessions-service.js';
import { createOpencodeSupervisor } from './opencode/server.js';
import { createOpencodeBridge } from './opencode/events.js';
import { providerLaunchEnv } from './sessions/provider-env.js';
import { createReadyJournal } from './sessions/ready-journal.js';
import { createQwenBinding } from './activity/qwen-binding.js';
import { createAutoSleepService } from './sleep/auto-sleep-service.js';
import { limitAlternatives } from './stuck/limit-alternatives.js';
import { createStuckService, stuckReportFromEnv } from './stuck/stuck-service.js';
import { limitReturnFromEnv } from './wake/limit-return.js';
import { withDeadline } from './deadline.js';
import { createWakeService } from './wake/wake-service.js';
import { createWorktreeHolds } from './worktrees/holds.js';
import { createWorktreesService } from './worktrees/worktrees-service.js';
import { createWorktreeSweeper } from './worktrees/worktree-sweeper.js';
import { readHostVersion } from './version.js';
import { createIngest } from './notifications/ingest.js';
import { createRouter } from './notifications/router.js';
import { createNotificationStore } from './notifications/store.js';

export interface HostOptions {
  guestRuntime?: SessionsFeedOptions['guestRuntime'];
  /** Synthetic G07 transport fixture only; never supplied by RPC or user configuration. */
  guestPreparedFixture?: { verify(ref: import('@parley/protocol').SessionRef): void | Promise<void> };
  home?: string;
  idleMs?: number;
  helloTimeoutMs?: number;
  /** Срок одного хука остановки, мс (по умолчанию 5 с); тесты ставят короче. */
  shutdownHookMs?: number;
  /** Срок всей остановки, мс (по умолчанию 15 с). */
  shutdownTotalMs?: number;
  version?: string;
  /** Точки остановки перевода бэклога; ставит только испытание с обрывом. */
  onTaskTransition?: (step: TaskTransitionStep) => void | Promise<void>;
  /**
   * Проба версии CLI провайдеров на старте (`<команда> --version`, одна на команду). Без неё
   * ничего не запускается и `providers.list` отдаёт `version: null`: подключает её только
   * `main.ts`, а тесты, где настоящие claude и codex запускать нельзя, зовут `startHost` без
   * пробы или с подменой.
   */
  probeVersion?: VersionProbe;
  /**
   * Проба каталога моделей Codex на старте (`codex debug models`, спека нормалайзера, 5.2). Без неё каталога нет и
   * действует встроенный список: подключает её только `main.ts`, а тесты, где настоящий codex запускать нельзя,
   * зовут `startHost` без пробы или с подменой.
   */
  probeCodexCatalog?: CatalogProbe;
  probeKimiCatalog?: KimiModelsProbe;
  /**
   * Проба каталога моделей Qwen Code на старте (`qwen --acp`, спека 2026-11-12, 8.4). Без неё каталога нет и `models` у
   * `qwen` остаётся как есть: подключает её только `main.ts`, тесты настоящий qwen не запускают.
   */
  probeQwenCatalog?: QwenModelsProbe;
  /**
   * Probe of the OpenCode model catalog at start (`opencode models --standalone`, spec 2026-11-12, 4.7). Without it there is no
   * catalog and `models` of `opencode` stays as it is: only `main.ts` connects it, tests never run the real opencode.
   */
  probeOpencodeCatalog?: OpencodeModelsProbe;
  /**
   * Probe of the OpenCode sign-in count (`opencode auth list --format json --standalone`, spec 2026-11-12, 4.12) for the provider
   * card. Without it the card shows no count: only `main.ts` connects it, tests never run the real opencode.
   */
  probeOpencodeAuth?: OpencodeAuthProbe;
  /**
   * Проверка новых версий CLI раз в сутки (`codex`, `claude`; спека 2026-11-02). Без неё ничего не спрашивается и в
   * `providers.list` нет поля `update`: сетевой `fetch` подключает только `main.ts`, тесты передают подмену.
   */
  cliUpdates?: Pick<CliUpdatesOptions, 'fetchImpl' | 'home' | 'userHome' | 'env' | 'now'>;
  /**
   * Лимиты подписок (спека комнат Organic, 3.5): корень логов Codex, часы и период опроса. Боевой хост
   * не задаёт ничего — опрос раз в 30 секунд, логи в `~/.codex/sessions`; тесты и E2E окна — свои.
   */
  limits?: LimitsServiceOptions;
  /**
   * Явная проверка ключа Z.ai (`providers.check`): сеть, часы и файл исхода. Боевой хост не задаёт ничего;
   * тесты подменяют `fetch`, а E2E окна — исход без сети (`PARLEY_GLM_CHECK_STUB`).
   */
  glmCheck?: GlmCheckOptions;
  /**
   * Проверка общей песочницы `own` при старте на новой версии macOS (задача 12.2): фон, старт её не ждёт. Боевой хост
   * подключает её в `main.ts` только на macOS; тесты не передают ничего или подменяют раннер.
   */
  ownSandboxCheck?: OwnSandboxCheckOptions;
  /**
   * Общая песочница `own` в тестах: допуск и подготовка запуска (`SessionsFeedOptions.ownSandbox`), дом, из
   * которого читается вход человека, и период тика доски. Боевой хост не задаёт: дом — из каталога пользователей.
   */
  ownSandbox?: SessionsFeedOptions['ownSandbox'] & { userHome?: string; boardTickMs?: number; logins?: Partial<Omit<HeldLoginsOptions, 'root' | 'context' | 'log'>> };
  /** Подмена сети проверки своего провайдера (спека 5.5); боевой хост не задаёт. */
  customCheck?: CustomCheckOptions;
  /** Подмена команд CLI и PTY службы входа в аккаунты подписки (спека подписок 5.5); боевой хост не задаёт. */
  auth?: AuthServiceOptions;
  /**
   * Срок экранов старта Codex, мс (спека комнат Organic, 3.6): не показал `Ready` и `Working` — сессия «нужен
   * ты». Боевой хост не задаёт — 20 секунд; E2E окна сокращает его переменной `PARLEY_CODEX_STARTUP_MS`.
   */
  startupWaitMs?: number;
  /**
   * Срок ожидания хуков Codex после старта процесса, мс (спека 2026-10-07, 5.7): ни одного хука — подсказка про доверие.
   * Боевой хост не задаёт — 15 секунд; E2E окна сокращает его переменной `PARLEY_CODEX_HOOK_GRACE_MS`.
   */
  codexHookGraceMs?: number;
}

export interface RunningHost {
  paths: HostPaths;
  context: HostContext;
  /** Разрешается причиной остановки: `'idle' | 'signal' | 'host.shutdown' | ...`. */
  closed: Promise<string>;
}

export class HostAlreadyRunning extends Error {
  constructor() {
    super('a host is already running for this Parley home');
    this.name = 'HostAlreadyRunning';
  }
}

export class SocketPathTooLong extends Error {
  constructor(socketPath: string) {
    super(`socket path is longer than ${MAX_SOCKET_PATH_BYTES} bytes: ${socketPath}`);
    this.name = 'SocketPathTooLong';
  }
}

const DEFAULT_IDLE_MS = 300_000;
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const SHUTDOWN_HOOK_MS = 5_000;
const SHUTDOWN_TOTAL_MS = 15_000;
/** Сколько `server.close` ждёт, пока клиенты закроются сами, прежде чем их сокеты уничтожаются. */
const CLIENT_CLOSE_GRACE_MS = 1_000;
const GLOBAL_PARLEY_MD_TEMPLATE = `# PARLEY.md

<!--
Add your personal rules below this comment. Parley loads them for agents across
all your projects. For example, you can set a preferred response language or
say which checks to run before reporting a change.
-->
`;

export async function startHost(options: HostOptions = {}): Promise<RunningHost> {
  const resolvedHome = options.home ?? parleyHome();
  const paths = hostPaths(resolvedHome);

  // 1. Слишком длинный путь сокета — отказ до того, как на диске или в
  //    окружении что-то появится.
  if (Buffer.byteLength(paths.socket, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    throw new SocketPathTooLong(paths.socket);
  }

  // Работы (`readWorksIndex`, `createWork`, …) живут в core и берут дом только
  // из окружения (`PARLEY_HOME`) — параметра-оверрайда у них нет. Чтобы список
  // работ хоста совпадал с его же файлами (`options.home` в тестах — не
  // настоящий `~/.parley`), окружение здесь и приводится к тому же дому,
  // а на остановке возвращается прежним (см. `runShutdown`). Дом ставится под обоими
  // именами (R3): агенты и скрипты, которых хост запускает, наследуют окружение, и
  // прежние читают `HARNAS_HOME`.
  const previousHomes = homeEnvOf(process.env);
  Object.assign(process.env, bothEnv({ HOME: resolvedHome }));

  // 2. Каталог хоста всегда 0700, независимо от того, был он уже или нет.
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  await chmod(paths.dir, 0o700);

  // 3. Единственность — замок `host.pid` (спека 3.2, раунд lane-r4): проверка одного сокета
  //    пропускала медленный старт первого хоста (сокета ещё нет), и второй сносил его файлы.
  //    Замок живого pid — отказ без удалений; сокет — дополнительная проверка (хост без замка).
  //    Осколки упавшего (сокет, токен) подчищаются только под своим замком.
  // Журнал заводится до замка: отказ захвата с потерей замка соседа пишет туда причину (fix-lane-post).
  const log = createLog(paths.log);
  if (!(await acquirePidLock(paths.pid, log))) {
    restoreHomeEnv(previousHomes);
    throw new HostAlreadyRunning();
  }
  if (await socketIsAlive(paths.socket)) {
    await releasePidLock(paths.pid);
    restoreHomeEnv(previousHomes);
    throw new HostAlreadyRunning();
  }
  await Promise.all([paths.socket, paths.token].map((file) => rm(file, { force: true })));

  try {
    await writeFile(path.join(resolvedHome, 'PARLEY.md'), GLOBAL_PARLEY_MD_TEMPLATE, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') log.warn('Could not create the global PARLEY.md', { code });
  }

  // 4. Токен рукопожатия — новый на каждый запуск, права 0600 гарантируются chmod,
  //    а не только `mode` у writeFile (тот режется umask).
  const token = randomBytes(32).toString('hex');
  await writeFile(paths.token, token, { mode: 0o600 });
  await chmod(paths.token, 0o600);

  // 4а. Данные прежней сборки переезжают (R6, спека хранилища 6.6): каталоги состояния проектов `.harnas` → `.parley`,
  //     затем карты `map.json` → база, затем пути артефактов в картах. Под замком хоста, до сокета, службы работ и
  //     автозапуска сессий — ни клиент, ни наблюдатель ещё не держат старый путь, `works.create` не успеет записать в
  //     каталог, который сейчас переименуется, а служба работ первым же чтением увидит уже переехавшие карты.
  const migration = await migrateStorage(log);
  // Guest sessions gave way to session links: what the saved ones become, before anything reads the maps.
  // A failure leaves a session as it was and the next start tries again.
  if (migration.unreadable === null) {
    try { retireGuestSessions(); }
    catch (error) { log.error('guest sessions were not all upgraded', { error: String(error) }); }
  }
  // Хранилища помощника, уведомлений и голоса берут базу при создании. Базу, которую не поднять до текущей схемы
  // (причина уже в журнале, работы окно покажет как нечитаемые), они получают в памяти: старт хоста она не роняет.
  const sideDb = ((): ReturnType<typeof workDb> => {
    try {
      return workDb();
    } catch {
      return openMemoryDb();
    }
  })();
  // Работа, что осталась в файле, из списка окна пропадает: окну нужно её назвать. Текст — путь `map.json` (из него окно
  // берёт номер работы и имя проекта) и со следующей строки причина; подробности остаются в журнале хоста.
  const startupNotices = migration.unmoved.map(
    ({ projectPath, workId, reason }): HostNotice => ({
      kind: 'map-migration-failed',
      ref: null,
      text: `${workPaths(projectPath, workId).map}\n${reason}`,
      at: new Date().toISOString(),
    }),
  );

  const hostVersion = options.version ?? readHostVersion();
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const shutdownHookMs = options.shutdownHookMs ?? SHUTDOWN_HOOK_MS;
  const shutdownTotalMs = options.shutdownTotalMs ?? SHUTDOWN_TOTAL_MS;

  let resolveClosed!: (reason: string) => void;
  const closed = new Promise<string>((resolve) => {
    resolveClosed = resolve;
  });
  const shutdownHooks: Array<() => Promise<void>> = [];
  let shuttingDown = false;

  const idleWatcher = watchIdle(idleMs, () => {
    void runShutdown('idle');
  });

  const handle = createHostContext({
    version: hostVersion,
    locale: hostLocaleReader(resolvedHome),
    paths,
    log,
    onIdleChange: (idle) => idleWatcher.notify(idle),
    registerShutdownHook: (hook) => shutdownHooks.push(hook),
    requestShutdown: (reason) => runShutdown(reason),
  });

  const agentCatalog = await loadAgentCatalogCache(resolvedHome);
  const broadcast = handle.context.broadcast;
  handle.context.broadcast = (event, data, only, encoded) => {
    if (event !== 'agents.changed' || (data as EventData<'agents.changed'>).what !== 'agents') {
      broadcast(event, data, only, encoded);
      return;
    }
    // Получив событие, окно уже может запросить обновлённый вид записей.
    void agentCatalog.refresh().then(
      () => broadcast(event, data, only, encoded),
      (error: unknown) => log.warn('Could not refresh the agent catalog', { error: String(error) }),
    );
  };

  // Работы стартуют и останавливаются вместе с хостом: окно узнаёт о них
  // через `works.list`/`works.changed`, а на остановке хост снимает свою аренду.
  // Счётчики окна строки состояния: сервисы пишут, health читает и обнуляет.
  const windowCounters = createWindowCounters();
  const worksService = createWorksService(handle.context, {
    windowCounters,
    // The paged/versioned sync path is now the normal desktop protocol. Older clients
    // continue to negotiate the legacy works.list flow.
    sync: { enabled: true },
    // `ptyManager` создаётся ниже, поэтому набор берётся лениво, на каждую сверку живости.
    ownedPids: () => new Set(ptyManager.list().map((h) => h.pid)),
    // Служба активности создаётся позже: лог сессии берётся из её индекса лениво, на каждую сверку живости.
    logFileOf: (ref) => activityService.logFile(ref),
    logIndexOf: (session) => activityService.ownLogIndex(session),
  });
  // Барьер перевода бэклога (этап 5, 5.3е.1). PTY и записи диспетчера заводятся ниже: до них спрашивать некому.
  const taskGate = createTaskGate({
    holdsHostLock: () => holdsPidLock(paths.pid),
    liveSessions: () => ptyManager.list().map((live) => live.ref),
    starting: (ref) => sessionsService.starting(ref),
    dispatches: () => aliveDispatches(dispatchStore),
  });
  // Перевод, оборванный вместе с прежним хостом, заканчивается или отменяется до первого запуска, подписки и записи.
  // База не читается — хост всё равно поднимается: проекты в базе в этом случае не читаются и не пишутся сами по себе.
  const taskTransitions = createTaskTransitions({ gate: taskGate, log: (line) => log.warn(line), ...(options.onTaskTransition ? { onStep: options.onTaskTransition } : {}) });
  await taskTransitions.recover().catch((error: unknown) => { log.error('незаконченные переводы бэклога не прочитаны', { error: String(error) }); });
  // Сервис зовёт onFailure по разу на каждый код сбоя (конфликт снимка, журнал решения), а у человека одна карточка
  // с одним текстом: повтор для той же работы только вытеснял бы из строки статуса прежние уведомления.
  const planEffectNoticed = new Set<string>();
  const planEffects = createPlanEffectsService(worksService, {
    io: { readMap, updateMap, flush: (projectPath, workId, options) => taskGate.run([projectPath], () => flushPlanEffects(projectPath, workId, options)) },
    onFailure: ({ projectPath, workId }) => {
      const key = `${projectPath}\0${workId}`;
      if (planEffectNoticed.has(key)) return;
      planEffectNoticed.add(key);
      handle.context.broadcast('host.notice', {
        kind: 'plan-effect-failed',
        ref: null,
        text: hostText('planEffectsPending').in(handle.context.locale?.()),
        at: new Date().toISOString(),
      });
    },
  });
  const history = createHistoryService(worksService, {
    onFailure: ({ count }) => log.warn('history-write-failed', { count }),
  });
  const stopLoopDelay = startLoopDelayLog(handle.context.log);
  handle.context.onShutdown(async () => stopLoopDelay());
  // Строка состояния хоста раз в 30 с. Счётчики читаются лениво при `sample()`, поэтому замыкание вправе
  // ссылаться на сервисы и `handlers`, которые заводятся ниже.
  const health = createHealthService({
    log: handle.context.log,
    windowCounters,
    counters: () => {
      const { entries } = worksService.snapshot();
      return {
        ptys: ptyManager.list().length,
        attached: handlers.counters.ptyAttached(),
        feedSubs: feedService.subscriberCount(),
        works: entries.length,
        rooms: entries.reduce((sum, entry) => sum + entry.map.rooms.length, 0),
        clients: handle.context.clients().length,
      };
    },
  });
  handle.context.onShutdown(async () => planEffects.stop());
  handle.context.onShutdown(async () => history.stop());
  handle.context.onShutdown(() => worksService.stop());

  // Лимиты подписок (спека комнат Organic, 3.5): файлы строки статуса Claude Code и логи Codex, раз в
  // 30 секунд; окну — в `providers.list` и событием `providers.limitsChanged`. Запускается в конце
  // старта, когда снимок работ уже прочитан. Создаётся до активности: время сброса лимита сессии она берёт
  // у этой службы (спека «Застрявшие сессии», 3.4).
  // Живые rollout-файлы Codex берутся лениво, после старта: `ptyManager` и активность создаются ниже.
  const limitsService = createLimitsService(handle.context, worksService, {
    liveCodexLogs: () =>
      ptyManager.list().filter((h) => h.provider === 'codex').flatMap((h) => activityService.codexLogFiles(h.ref)),
    ...options.limits,
  });
  handle.context.onShutdown(async () => limitsService.stop());

  // Активность живёт поверх работ: точка статуса и строка метрик окна (1.5).
  // `pty.attach`/`pty.input` (1.6) зовут её `markSeen`.
  const scheduledPromptDispatch: {
    current?: Pick<BoardDispatcher, 'hasScheduledPromptDispatch' | 'refuseScheduledPrompt' | 'failScheduledStartup'>;
  } = {};
  const closingScheduled = new Set<string>();
  const promptSession = (ref: SessionRef) => worksService.entry(ref.projectPath, ref.workId)?.map.sessions.find(session => session.id === ref.sessionId);
  const isTrustedGuest = (ref: SessionRef): boolean => storedSession(ref, isTrustedGuestSession) === true;
  const isScheduledSession = (ref: SessionRef): boolean => {
    const session = promptSession(ref);
    if (session !== undefined) return session.origin === 'board' && session.scheduledAgent === true;
    // The dispatcher can have the exact launch ref before the works snapshot sees it. Own has a copy recorded before launch.
    return scheduledPromptDispatch.current?.hasScheduledPromptDispatch(ref) === true
      && dispatchStore.scheduledForSession(ref)?.copyPath === null;
  };
  const closeScheduled = (ref: SessionRef): void => {
    const key = refKey(ref);
    if (ptyManager.get(ref) === undefined || closingScheduled.has(key)) return;
    closingScheduled.add(key);
    void Promise.resolve().then(() => sessionsService.close(ref)).catch((error: unknown) => {
      log.warn('could not close a scheduled session after a startup failure or refused request', { ref, error: String(error) });
    }).finally(() => closingScheduled.delete(key));
  };
  const refuseScheduledPrompt = (ref: SessionRef, kind: 'approval' | 'question' | 'startup'): boolean => {
    const session = promptSession(ref);
    const scheduled = session?.origin === 'board' && session.scheduledAgent === true;
    // Starting can reach an authenticated hook or terminal before the works snapshot refreshes.
    if ((session === undefined || scheduled || isOwnSession(session))
      && scheduledPromptDispatch.current?.refuseScheduledPrompt(ref, kind) === true) return true;
    if (!scheduled) return false;
    // The persisted profile survives removal of the schedule or dispatch history.
    if (session.lifecycle !== 'closed') closeScheduled(ref);
    return true;
  };
  const refuseStartupScreen = (ref: SessionRef): boolean => {
    const provider = ptyManager.get(ref)?.provider;
    if (provider !== 'codex' && provider !== 'kimi') return false;
    const lines = ptyManager.screenText(ref);
    if (lines === undefined) return false;
    const prompt = provider === 'codex' ? recogniseCodexStartupPrompt(lines) !== null : kimiStartupDialog(lines) !== undefined;
    return prompt && refuseScheduledPrompt(ref, 'startup');
  };
  const failScheduledStartup = (ref: SessionRef, problem: HostText): void => {
    if (scheduledPromptDispatch.current?.failScheduledStartup(ref, problem) !== true) closeScheduled(ref);
  };
  const backlogService = createBacklogService({ log: handle.context.log });
  handle.context.onShutdown(async () => backlogService.close());

  const activityService = createActivityService(handle.context, worksService, {
    onWatchersChanged: () => backlogService.watchersChanged(),
    refuseScheduledPrompt,
    isScheduledSession,
    onScheduledStartupTimeout: (ref, waitMs) => {
      if (refuseStartupScreen(ref)) return;
      failScheduledStartup(ref, hostText('boardScheduledStartupTimeout', { seconds: waitMs / 1000 }));
    },
    refuseScheduledStartupPrompt: (ref) => isScheduledSession(ref) && refuseScheduledPrompt(ref, 'startup'),
    suppressScheduledStartup: (ref) => {
      const session = promptSession(ref);
      const scheduled = session?.origin === 'board' && session.scheduledAgent === true;
      if (!scheduled && ((session !== undefined && !isOwnSession(session))
        || scheduledPromptDispatch.current?.hasScheduledPromptDispatch(ref) !== true)) return false;
      // The startup timeout alone is not evidence of a prompt.
      refuseStartupScreen(ref);
      return true;
    },
    windowCounters,
    ...(options.startupWaitMs === undefined ? {} : { startupWaitMs: options.startupWaitMs }),
    limits: limitsService,
  });
  handle.context.onShutdown(() => activityService.stop());

  // Вход в аккаунты подписки (спека подписок 5.5): состояние по команде самого CLI, вход в своём маленьком PTY. Создаётся
  // до сессий и службы «застрял»: обе берут у неё `status`. Проверка на старте (К5) идёт в фоне, старт хоста её не ждёт.
  // Каталог моделей Qwen Code (спека 2026-11-12, 8.4): проба на старте и раз в 6 часов в фоне, после входа в Qwen — заново.
  // Новый список хост пишет в `qwen-models.json` (его читает `loadProviders`) и сообщает окну `providers.changed`. Заводится до
  // службы входа: конец входа в Qwen просит у каталога свежую пробу.
  const qwenCatalog = startQwenCatalog(options.probeQwenCatalog, log, () => {
    handle.context.broadcast('providers.changed', { provider: 'qwen' });
  });
  // OpenCode model catalog (spec 2026-11-12, 4.7): a probe at start and every 6 hours in the background; a new list goes to
  // `opencode-models.json` (read by `loadProviders`) and the window gets `providers.changed`.
  const opencodeCatalog = startOpencodeCatalog(options.probeOpencodeCatalog, log, () => {
    handle.context.broadcast('providers.changed', { provider: 'opencode' });
  });
  // The sign-in count of OpenCode for its card: asked when the card is listed, not at start; the window reloads when it changes.
  const opencodeAuth = startOpencodeAuthHint(options.probeOpencodeAuth, () => {
    handle.context.broadcast('providers.changed', { provider: 'opencode' });
  });
  const kimiCatalog = startKimiCatalog(options.probeKimiCatalog, log, () => {
    handle.context.broadcast('providers.changed', { provider: 'kimi' });
  });
  const authService = createAuthService(handle.context, {
    ...options.auth,
    refreshKimi: options.auth?.refreshKimi ?? (async () => {
      const entry = (await loadProviders()).kimi;
      return entry === undefined ? false : kimiAuth.refreshNow(entry.runner.command);
    }),
    onSignInExit: (provider, signedIn) => {
      options.auth?.onSignInExit?.(provider, signedIn);
      if (provider === 'qwen') void qwenCatalog.refresh(true);
      if (provider === 'codex') void codexCatalog.refresh(true);
      if (provider === 'opencode') {
        void opencodeCatalog.refresh(true);
        void opencodeAuth.refresh(true);
      }
      if (provider === 'kimi') void kimiCatalog.invalidate();
    },
  });
  handle.context.onShutdown(async () => authService.stop());
  // Вошёл ли аккаунт для запуска сессии и помощника: кэш службы входа, а пока он пуст (старт хоста, первая проверка ещё
  // идёт) — исход самой проверки, общей с фоновой. Иначе вошедший аккаунт отказывал бы первые секунды после старта (спека
  // подписок 10); упавшая проверка пишет `false`, а не оставляет «не знаем» навсегда.
  const accountSignedIn = (id: string): boolean | null | Promise<boolean | null> => id === 'grok'
    ? authService.refresh(id).then(() => authService.status(id))
    : authService.status(id) ?? authService.refresh(id);

  // Служба «застрял» (спека застрявших 4.4): эпизоды ожидания человека — в карту, в ленту комнаты и письмом ведущему.
  // Альтернативы для письма о лимите (спека подписок 5.8) — другие вошедшие аккаунты того же CLI, подтверждённые службой
  // входа; эпизод `sign-in` у сессии аккаунта просит службу входа проверить вход заново (К5).
  const stuckService = createStuckService(handle.context, worksService, activityService, {
    reportMs: stuckReportFromEnv(process.env),
    alternatives: (provider) => limitAlternatives(provider, { limits: limitsService, signedIn: (id) => authService.status(id) }),
    // Эпизод говорит, что вход слетел: кэш входа (30 с) заведомо устарел, проверка идёт мимо него.
    onSignIn: (provider) => void authService.refresh(provider, true),
  });
  handle.context.onShutdown(async () => stuckService.stop());

  // Живые PTY сессий (1.6). На остановке хоста добиваются вместе с ним —
  // иначе процесс агента остаётся сиротой без хоста, который бы его закрыл.
  const ptyManager = gatedPty(createPtyManager(handle.context, windowCounters), taskGate);
  // Сторож тихих концовок (работы, активность и PTY уже есть). Его `stop` — раньше `sessionsService.stopAll` (хуки идут по
  // порядку регистрации): выключение хоста гасит процессы, и ни одно письмо о «тихом конце» не должно за ним последовать.
  const silentEndings = createSilentEndings(handle.context, { works: worksService, activity: activityService, pty: ptyManager });
  handle.context.onShutdown(async () => silentEndings.stop());
  // Процессы PTY для тулбара: один `ps` на тик, опрос только пока есть подписчики.
  const processMonitor = createProcessMonitor({ log: handle.context.log, livePtys: () => ptyManager.list() });
  handle.context.onShutdown(async () => processMonitor.stop());

  // Состояние сессий codex — по потоку их терминала, а не по хукам (спека комнат Organic, 3.6): менеджер PTY
  // разбирает заголовок окна и уведомления, сервис активности выводит из них состояние.
  const unlinkTerminal = linkTerminalActivity(ptyManager, activityService);
  handle.context.onShutdown(async () => unlinkTerminal());
  const unlinkScheduledStartup = ptyManager.on('output', (ref) => {
    if (activityService.waitingForScheduledStartup(ref)) refuseStartupScreen(ref);
  });
  handle.context.onShutdown(async () => unlinkScheduledStartup());
  const codexForeground = linkCodexConversation({ pty: ptyManager, activity: activityService });
  handle.context.onShutdown(async () => codexForeground.stop());

  // Лента вида «Chat» (план 2026-10-01, Task 2): служба ленты и приёмник HTTP-хуков Claude Code. Приёмник
  // заводится до сервиса сессий — запуск сессии берёт у него адрес и токен (`register`/`unregister`,
  // подкусок 2c), — а слушает с шага 5а, до первого чтения работ и автозапуска.
  const feedService = createFeedService({
    host: handle.context,
    works: worksService,
    activity: activityService,
    pty: ptyManager,
    codexForeground,
    // Отказ с текстом по вопросу терминала Codex уходит тем же отправителем, что `pty.send` (он создаётся ниже и зовётся позже).
    send: (params) => send(params, handle.context.log),
  }, {
    ...(options.codexHookGraceMs === undefined ? {} : { codexHookGraceMs: options.codexHookGraceMs }),
    // OpenCode Chat reads the messages of the session's own server (the supervisor is created further down; it is only called later).
    opencodeServer: (ref) => opencodeSupervisor.get(ref),
    kimiNativeDecide: (ref, requestId, decision) => kimiNative.decide(ref, requestId, decision),
    kimiBlocksChat: (ref) => sessionsService.kimiBlocksChat(ref),
    ownRoots: () => activityService.ownRoots(),
    refuseScheduledPrompt,
    grokInterrupt: (ref) => grokJournal.interrupt(ref),
    // Lazy: the guest conversation is built further down.
    turnInterrupted: (ref, prompt, returned) => guestConversation.interrupted(ref, prompt, returned),
    grokDecide: (ref, cardId, decision) => grokJournal.decide(ref, cardId, decision),
  });
  const humanRequests = createHumanRequests({ activity: activityService, feed: feedService });
  // Канал агента к браузеру окна (спека браузера 2026-10-07, 3.7): путь `/agent/browser` на сервере хуков и свой
  // реестр токенов — у всех провайдеров. Операцию исполняет окно с возможностью `browser-agent`.
  const browserEndpoint = createBrowserEndpoint({
    log,
    clients: () => handle.context.clients(),
    // Комнаты сессии — из карты в памяти службы работ (спека 3.7: чтения с диска на пути операции нет).
    roomsOf: (ref) =>
      worksService
        .entry(ref.projectPath, ref.workId)
        ?.map.rooms.filter((room) => isMember(room, ref.sessionId) && !isRoomArchived(room))
        .map((room) => room.id) ?? [],
  });
  // Журнал задержек (спека диагностики хоста, A4): «сессия готова» по первому хуку или сигналу ready Codex.
  const readyJournal = createReadyJournal({ log, pty: ptyManager });
  handle.context.onShutdown(async () => readyJournal.stop());
  // Сжатие контекста (спека 2026-10-15, 5): создаётся после будильника, но хук-сервер и будильник видят его уже сейчас.
  // eslint-disable-next-line prefer-const -- поздняя привязка: замыкания хук-сервера и будильника читают её раньше присваивания
  let compactionService: CompactionService | undefined;
  // Приёмник инструментов помощника (задача 8) нужен серверу хуков при создании, сам сервис — после сессий.
  // eslint-disable-next-line prefer-const -- поздняя привязка: замыкание приёмника читает её раньше присваивания
  let assistantService: AssistantService | undefined;
  // Связь голосовых поручений (T5): строится после jobs и Request, а сервис зовёт её уже при вызове инструмента job.
  // eslint-disable-next-line prefer-const -- поздняя привязка: сервис создаётся раньше jobs
  let assistantLinker: RequestLinker | undefined;
  // eslint-disable-next-line prefer-const -- поздняя привязка: Request создаются после сервиса помощника
  let assistantStatus: RequestStatusReader | undefined;
  // Служебные сообщения в разговор острова (спека автономии §6.3): строятся после jobs и Request, сервис зовёт их позже.
  // eslint-disable-next-line prefer-const -- поздняя привязка: Request создаются после сервиса помощника
  let serviceMessages: ServiceMessages | undefined;
  // Токены job помощника (план голоса, T1): у каждого job свой токен MCP, токен разговора ему не отдаётся.
  const assistantJobTokens = createJobTokens();
  // Токены и маршрут инструментов автономных запусков агентов (план агентов, 2.3); файловые инструменты и git — `run-tools.ts` (задача 2.4).
  // Журнал шагов — подробности запуска, а не сам запуск: если он не открылся, хост работает без него.
  const runJournal = ((): RunJournal => {
    try {
      return createRunJournal(
        sideDb,
        (runId) => handle.context.broadcast('agents.changed', { what: 'run-steps', runId }),
        (line) => log.warn(line),
      );
    } catch (error) {
      log.error('Could not open the agent run step journal. Steps are not recorded.', { error: String(error) });
      return { redact: () => () => {}, beginTool: () => null, endTool: () => null, addNote: () => null, listSteps: () => [], stop: () => {} };
    }
  })();
  handle.context.onShutdown(async () => runJournal.stop());
  const agentRunTokens = createRunTokens();
  // Очередь запусков строится позже (нужны база, готовность провайдеров и сервер хуков); остановка встаёт в очередь хуков раньше закрытия сервера.
  // eslint-disable-next-line prefer-const -- поздняя привязка: хук остановки читает её раньше присваивания
  let agentRuns: AgentRuns | undefined;
  // Планировщик расписаний строится сразу за очередью; его остановка встаёт в очередь хуков раньше остановки очереди запусков.
  // eslint-disable-next-line prefer-const -- поздняя привязка: хук остановки читает её раньше присваивания
  let agentScheduler: Scheduler | undefined;
  const agentRunEndpoint = createRunEndpoint({
    log,
    tokens: agentRunTokens,
    journal: runJournal,
    tool: createRunTools(),
  });
  const assistantEndpoint = createAssistantEndpoint({
    log,
    jobTokens: assistantJobTokens,
    tool: (name, args, caller) =>
      assistantService === undefined
        ? Promise.resolve({ status: 503, body: { error: 'the assistant is not ready' } })
        : assistantService.tool(name, args, caller),
  });
  const sessionEndpoint = createSessionEndpoint({
    authenticate: (req) => browserEndpoint.authenticate(req),
    create: (input) => sessionsService.create(input),
  });
  // Просьба агента продолжить сессию на другом провайдере (спека замены агента, 5.5): только карточка согласия.
  const switchEndpoint = createSwitchEndpoint({
    authenticate: (req) => browserEndpoint.authenticate(req),
    readMap: (ref) => readMap(ref.projectPath, ref.workId),
    providerLabel: async (provider) => {
      const entry = (await loadProviders())[provider];
      return entry === undefined ? null : providerLabel(entry);
    },
    // Смена роли на цели — на карточке (спека 2026-11-12, 2.4): человек видит её до Allow.
    request: async (input) => {
      const roleChange = await sessionsService.roleChangeFor(input.ref, input.provider);
      consentsService.requestSwitch(roleChange === null ? input : { ...input, roleChange });
    },
  });
  const swarmEndpoint = createSwarmEndpoint({
    authenticate: (req) => browserEndpoint.authenticate(req),
    create: (input) => sessionsService.create(input),
    memberOf: swarmMemberOf,
  });
  const autonomousEngine = createAutonomousEngine(autonomousEngineIO({
    create: input => sessionsService.create(input),
    launch: (ref, mode, choice) => sessionsService.launch(ref, mode, choice),
    stop: ref => sessionsService.stop(ref),
    close: ref => sessionsService.close(ref),
  }), { provider: 'codex', verifier: { provider: 'claude', model: 'sonnet' }, works: worksService,
    onFailure: error => log.error('autonomous engine failed', { error: String(error) }),
  });
  handle.context.onShutdown(() => autonomousEngine.stop());
  const attemptsEndpoint = createAttemptsEndpoint({ authenticate: req => browserEndpoint.authenticate(req), engine: autonomousEngine });
  // Строки провайдеров для агента (спека подписок 5.8, К7): тот же `providers.list`, что у окна, без ключа и проверок.
  // Обработчик собирается ниже, когда готовы службы проверки ключей, поэтому привязка поздняя.
  let listProviders: (() => Promise<Result<'providers.list'>>) | undefined;
  const listProviderRows = async () => {
    if (listProviders === undefined) throw new Error('the host is still starting');
    return providerRowsOf(await listProviders());
  };
  const providersEndpoint = createProvidersEndpoint({
    authenticate: (req) => browserEndpoint.authenticate(req),
    list: listProviderRows,
  });
  // Каталог ролей хоста один на окно (`roles.list`, `recipes.list`) и агентов (`list_roles`): без общего кэша каждый
  // `list_roles` агента заново читал бы конфигурацию Codex (`codex app-server`, до 8 с) — так хост уже подвисал.
  const roleCatalog = createCachedCatalog();
  // Один стартер рецептов на маршрут агента и диспетчер доски (план доски, 2.3): общий замок на ключ запуска.
  const recipeStarter = createRecipeStarter({
    createSession: (input) => sessionsService.create(input),
    roleCatalog: (cwd) => roleCatalog(cwd, { codex: true }),
    providers: listProviderRows,
    now: Date.now,
  });
  const recipeEndpoint = createRecipeEndpoint({
    authenticate: (req) => browserEndpoint.authenticate(req),
    starter: recipeStarter,
  });
  // Инструменты агента исполняются здесь, в процессе хоста (спека хранилища 6.3, 6.9): карту работы открывает только хост.
  // Строки провайдеров для `get_map {field: "providers"}` — те же, что у `/agent/providers`: ходить к себе по HTTP
  // незачем; `wait_for` будит изменение работ службы, а не `fs.watch`; `list_roles` берёт общий кэш каталога. Токен
  // тот же, что у остальных маршрутов агента.
  const toolContextFor = (ref: SessionRef, launch: ToolLaunch): Promise<McpContext> =>
    hostToolContext(ref, launch, {
      // Канал агента — по регистрации хоста: от него зависят имена инструментов канала, которые пакет комнаты называет сессии.
      agentChannel: (agentRef) => browserEndpoint.isRegistered(agentRef),
      providerRows: listProviderRows,
      onWorksChange: mapChangeSignal(worksService),
      roleCatalog: (cwd) => roleCatalog(cwd, { codex: true }),
      lettersDelivered: (ref, request) => (request === undefined ? humanRequests.foreign(ref) : humanRequests.asked(ref, request)),
      attempts: (ref, request) => attemptsEndpoint.perform(ref, request, () => browserEndpoint.isRegistered(ref)),
      // Собирается ниже, вместе с обработчиками методов.
      manage: (ref, request) => manageAgents(ref, request),
      flow: createFlowEndpoint(workDb, log, () => flowEngine!),
      teamTask: createTeamTask({
        db: workDb, engine: () => flowEngine!, dispatcher: () => boardDispatcher, humanRequests, log,
        map: ({ projectPath, workId }) => worksService.entry(projectPath, workId)?.map,
      }),
      turnBoundary: turnBoundarySource(worksService, activityService),
      // Лента ёмкости заведена ниже по файлу; вызов поздний, как у `sessionsService`. Сбой снимка не должен ронять
      // инструмент: `null` — в ответе `machine: null`.
      capacity: async (ref) => {
        try {
          const live = activityService.get(ref)?.activity;
          return {
            machine: (await capacityFeed.snapshot()).machine,
            activity: live === undefined ? null : { subagents: live.subagents, background: live.runningBackground },
          };
        } catch (error) {
          log.warn('ёмкость: числа для get_capacity не собрались', { error: String(error) });
          return null;
        }
      },
    });
  // Первый `UserPromptSubmit` запуска общей песочницы ждёт `tools/list` его сервера MCP (задача 12.5г).
  const firstTurnHold = createFirstTurnHold({ log, gate: (ref) => sessionsService.ownFirstTurn(ref) });
  const toolsEndpoint = createToolsEndpoint({
    openElicitationUrl,
    requestMcpElicitation: (...args) => consentsService.requestMcpElicitation(...args),
    requestMcpCall: (...args) => consentsService.requestMcpCall(...args),
    authenticate: (req) => browserEndpoint.authenticate(req),
    contextFor: toolContextFor,
    log,
    gate: taskGate,
    onWorksChange: (listener) => worksService.onChange(listener),
    // OAuth-сервис создаётся ниже: провайдер берётся лениво, на первом подключении сервера.
    authProvider: (record) => mcpOAuth.authProvider(record),
    onMcpCall: (ref, item) => feedService.mcpCall(ref, item),
    // Qwen readiness needs the agent's Parley MCP client connected (spec 2026-11-11, 3.4 amendment).
    generationOf: (ref) => activityService.processGeneration(ref),
    onList: (ref, generation, names) => {
      // Ответ ушёл по действующему токену запуска, поэтому поколение процесса здесь не сверяется.
      firstTurnHold.toolsListed(ref);
      activityService.mcpListed(ref, generation);
      if (generation === null || generation !== activityService.processGeneration(ref)) return;
      if (kimiNative.has(ref)) {
        // Сервер сессии со скрытым start_recipe его не объявляет: ожидаемый список Kimi должен совпасть точно.
        const session = worksService.entry(ref.projectPath, ref.workId)?.map.sessions.find((item) => item.id === ref.sessionId);
        kimiNative.listed(ref, [...names, ...sessionMcpExtraToolNames({ recipeHidden: session !== undefined && recipeToolHidden(session) })]);
      }
      grokJournal.listed(ref, names);
    },
  });
  const inlineMail = createInlineMail({
    log,
    provider: (ref) => worksService.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === ref.sessionId)?.provider,
    context: toolContextFor,
    mailJournal: appendMailJournal,
    delivered: (ref, text, at) => feedService.delivered(ref, text, at),
  });
  const qwenBinding = createQwenBinding({
    log,
    qwenRoot: defaultQwenRoot(),
    session: (ref) => worksService.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === ref.sessionId),
    store: async (ref, binding) => {
      await updateMap(ref.projectPath, ref.workId, (map) => {
        const target = map.sessions.find((session) => session.id === ref.sessionId);
        if (target !== undefined) target.qwenTranscript = binding;
      }, { touch: false });
    },
  });
  const hookJournal = createHookJournal(
    (ref, error) => log.warn('own sandbox hook journal: the event was not written', { ref, error: String(error) }),
    { onLimit: (ref, size) => log.warn('own sandbox hook journal: the session journal reached its size limit, further events are not written', { ref, size }) },
  );
  // One hook handler chain: the HTTP hook receiver and the OpenCode event bridge (spec 2026-11-12, 4.4) both feed it.
  const dispatchHook = (request: HookRequest): void => {
      guestRuntime.onHook?.(request.ref, request.body);
      if (feedService.refuseScheduledHook(request)) return;
      if (activityService.waitingForScheduledStartup(request.ref)) {
        const provider = ptyManager.get(request.ref)?.provider;
        const family = provider == null ? null : providerFamily(provider);
        const event = request.body.hook_event_name;
        if (((family === 'claude' || family === 'opencode') && event === 'SessionStart')
          || (family === 'claude' && (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'MessageDisplay'))) {
          activityService.scheduledStartupReady(request.ref);
        }
      }
      if (request.body.client_type === 'kimi_code_cli') {
        if (!kimiNative.onHook(request.ref, request.body)) { request.respond({}); return; }
        if (request.body.hook_event_name !== 'UserPromptSubmit') { request.respond({}); return; }
        const parts = request.body.prompt;
        const prompt = Array.isArray(parts) ? parts.flatMap(part =>
          part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
        ).join('\n') : '';
        const rules = kimiNative.instructions(request.ref) ?? '';
        const adapted: HookRequest = {
          ...request,
          body: { ...request.body, prompt },
          respond(reply) {
            const inline = (reply.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext;
            const extra = [rules, inline].filter(Boolean).join('\n\n');
            request.respond(extra ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: extra } } : {});
          },
        };
        if (!inlineMail.handle(adapted)) adapted.respond({});
        return;
      }
      // Запуск общей песочницы `own`: журнал за процесс CLI пишет хост — до разбора лентой, строки по порядку прихода.
      if (request.journal === true || (request.body.hook_event_name === 'Notification'
        && promptSession(request.ref)?.scheduledAgent === true)) void hookJournal.append(request.ref, request.body);
      const guestRun = guestRuntime.hasRun?.(request.ref) === true;
      const throughGuest = (toFeed: () => void): void => {
        if (!guestRun) return toFeed();
        guestRunHook({
          hear: () => {
            // A trusted guest whose CLI has no such hooks hears its rounds from the feed (`deliver` above), not from hooks it may send.
            const answersByHooks = storedSession(request.ref, session => !isTrustedGuestSession(session) || trustedAnswerSource(session.provider) === 'hooks');
            if (answersByHooks !== false) guestConversation.onHook(request.ref, request.body);
          },
          toFeed,
          turnChanged: () => { if (findGuestSession(request.ref)) guestLifecycle.onTurnChanged(request.ref); },
        });
      };
      // A trusted guest is an ordinary session: its owner's feed, mail and readiness go on below.
      if (guestRun && !isTrustedGuest(request.ref)) return throughGuest(() => feedService.onHook(request));
      void qwenBinding.onHook(request);
      readyJournal.onHook(request.ref);
      // Конец фоновой задачи Claude Code приходит посреди хода человека промптом, которого лента не показывает.
      if (request.body.hook_event_name === 'UserPromptSubmit' && parseTaskNotification(String(request.body.prompt ?? '')) !== null) {
        humanRequests.foreign(request.ref);
      }
      try {
        compactionService?.onHook(request.ref, request.body);
      } catch (error) {
        log.warn(`compaction hook failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Указатель на письма с хуком `UserPromptSubmit`: хост отвечает сам (письма в `additionalContext`), а лента получает
      // событие с глухим `respond`: её `{}` второй ответ не перебьёт. Первый ход запуска общей песочницы отвечает CLI
      // только после инструментов; лента и письма получают событие сразу.
      throughGuest(() => hookWithInlineMail(inlineMail, (hook) => feedService.onHook(hook))(firstTurnHold.wrap(request)));
  };
  // Путь пакета состояния комнаты (спека 2026-11-16, 3.5): доступ проверяет приёмник общей с `/hooks` точкой, сессия — из регистрации.
  // Возможности запуска (навигатор, профиль, канал агента) — из состояния хоста: снимок запуска, который процесс MCP этой сессии
  // прислал по своему токену (`launchOf`), и регистрация хуков; запрос моста их не называет. Снимка нет — пакета нет.
  const packetEndpoint = createPacketEndpoint({
    log,
    context: packetContext(toolsEndpoint, toolContextFor),
  });
  const mcpOAuth = createMcpOAuthService({
    log,
    origin: () => hookServer.origin(),
    onSignedIn: (serverId) => toolsEndpoint.mcpServerChanged(serverId),
  });
  // Прямые маршруты канала проверяют запись сессии. В `/agent/tools` это делает исполнитель инструментов.
  const ownGuard = { authenticate: (req: IncomingMessage) => browserEndpoint.authenticate(req), isOwn: isRestrictedSessionRef };
  const hookServer = createHookServer({
    log,
    onHook: dispatchHook,
    guarded: { [PACKET_PATH]: (request) => packetEndpoint.handle(request) },
    getRoutes: { [MCP_OAUTH_CALLBACK_PATH]: (req, res) => mcpOAuth.handleCallback(req, res) },
    routes: {
      [AGENT_ATTEMPTS_PATH]: refuseOwnSessions((req, res) => attemptsEndpoint.handle(req, res), ownGuard),
      [AGENT_SESSIONS_PATH]: refuseOwnSessions((req, res) => sessionEndpoint.handle(req, res), ownGuard),
      [AGENT_SWITCH_PATH]: refuseOwnSessions((req, res) => switchEndpoint.handle(req, res), ownGuard),
      [AGENT_SWARMS_PATH]: refuseOwnSessions((req, res) => swarmEndpoint.handle(req, res), ownGuard),
      [AGENT_RECIPES_PATH]: refuseOwnSessions((req, res) => recipeEndpoint.handle(req, res), ownGuard),
      [AGENT_PROVIDERS_PATH]: refuseOwnSessions((req, res) => providersEndpoint.handle(req, res), ownGuard),
      [AGENT_TOOLS_PATH]: (req, res) => toolsEndpoint.handle(req, res),
      [AGENT_BROWSER_PATH]: refuseOwnSessions((req, res) => browserEndpoint.handle(req, res), ownGuard),
      ...assistantEndpoint.routes(),
      ...agentRunEndpoint.routes(),
    },
  });

  // Версии CLI пробуются один раз на старте, пока остальное поднимается; `providers.list` их ждёт, а
  // запуск сессии — для порога ленты (`feedSupported`), поэтому проба заводится до сервиса сессий.
  const providerVersions = startProviderVersions(options.probeVersion, log);

  // Каталог моделей Codex (спека нормалайзера, 5.2) — проба на старте, в фоне: `providers.list` её не ждёт, а
  // новый каталог хост пишет в `codex-models.json` (его читает `loadProviders` — и окно, и MCP агента) и сообщает
  // окну событием `providers.changed`.
  const codexCatalog = startCodexCatalog(options.probeCodexCatalog, log, () => {
    handle.context.broadcast('providers.changed', { provider: 'codex' });
  });

  // Создание, запуск и автозапуск сессий (1.7). На остановке хоста гасит все
  // живые PTY сам — той же дорогой, что и явный `sessions.stop`. Сессии `claude` с лентой получают
  // адрес приёмника и свой токен (подкусок 2c).
  // Запускатель хука Codex заводится при первой надобности (режим `parley` настройки `codexWriteApprovals`), а не при каждом старте хоста.
  // Не записался — запуск идёт без хуков (Codex спросит одобрение в терминале), а следующий запуск пробует снова.
  let codexHookCommand: Promise<string | undefined> | undefined;
  const codexHookCommandOnce = (): Promise<string | undefined> => {
    codexHookCommand ??= ensureCodexHookLauncher(
      parleyHome(),
      process.execPath,
      fileURLToPath(new URL('./feed/codex-hook-bin.js', import.meta.url)),
    ).catch((error: unknown) => {
      log.warn('хуки Codex: запускатель не записан, запуск без хуков', { error: String(error) });
      codexHookCommand = undefined;
      return undefined;
    });
    return codexHookCommand;
  };
  // Мост пакета комнаты: запускатель заводится при первой надобности, когда настройка `roomPacket` включена на запуске
  // `claude`. Не записался — запуск идёт без моста, следующий пробует снова.
  let packetLauncher: Promise<string | undefined> | undefined;
  const packetHookOnce = async (): Promise<{ launcher: string; url: string } | undefined> => {
    if (!(await loadConfig()).config.roomPacket) return undefined;
    const origin = hookServer.origin();
    if (origin === null) return undefined;
    packetLauncher ??= ensurePacketHookLauncher(
      parleyHome(),
      process.execPath,
      fileURLToPath(new URL('./hooks/packet-hook-bin.js', import.meta.url)),
    ).catch((error: unknown) => {
      log.warn('пакет комнаты: запускатель не записан, запуск без моста', { error: String(error) });
      packetLauncher = undefined;
      return undefined;
    });
    const launcher = await packetLauncher;
    return launcher === undefined ? undefined : { launcher, url: `${origin}${PACKET_PATH}` };
  };
  // Согласия человека на папку (спека 2026-10-21, 4.2 и 4.4): запуск Codex без согласия на проект ждёт здесь. Служба
  // заводится до сессий и будильника, а продолжает запуски через них — привязка поздняя, замыкания читают их позже.
  /* eslint-disable prefer-const -- поздняя привязка: продолжение запусков читает сервисы, созданные ниже */
  let sessionsService!: ReturnType<typeof createSessionsService>;
  let wakeService!: ReturnType<typeof createWakeService>;
  /* eslint-enable prefer-const */
  // Серверы MCP из `.mcp.json` проекта (спека 2026-11-02, 7): решения Parley лежат в `<parleyHome>/mcp-consent.json`,
  // собственные решения Claude только читаются.
  const projectMcp = createProjectMcp({
    home: parleyHome(),
    userHome: os.homedir(),
    claudeConfigDir: userClaudeConfigDir(),
    log: handle.context.log,
  });
  const consentsService = createConsentsService({
    home: parleyHome(),
    host: handle.context,
    refuseScheduledPrompt,
    trust: { grant: (folder, by) => grantTrust(folder, by) },
    projectMcp: projectMcp.store,
    ...createHeldLaunchActions({
      launch: (ref, mode, launchOptions) => sessionsService.launch(ref, mode, launchOptions),
      close: (ref) => sessionsService.close(ref),
      retry: (ref) => wakeService.retry(ref),
      switched: (ref) => wakeService.switched(ref),
    }),
    // `allow` карточки `agent-switch`: замена от имени человека; ошибка уходит просившему письмом и окну уведомлением.
    switchAgent: (ref, request) => sessionsService.switchAgent(ref, request),
    tellRequester: async (ref, to, text) => {
      await updateMap(ref.projectPath, ref.workId, (map, letters) => {
        if (!map.sessions.some((session) => session.id === to && session.lifecycle !== 'closed')) return;
        letters.add({ roomId: null, from: PARLEY, to: [to], text, kind: 'note', at: new Date().toISOString() });
      });
    },
    noticeFailure: (ref, text) => {
      handle.context.broadcast('host.notice', { kind: 'launch-failed', ref, text, at: new Date().toISOString() });
    },
    // Держать больше нечего: процесс уже идёт, сессия закрыта, запущена другим путём или исчезла вместе с работой.
    isLive: async (ref: SessionRef): Promise<boolean> => {
      if (ptyManager.get(ref) !== undefined) return true;
      try {
        const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
        return session === undefined || session.lifecycle === 'closed' || session.lifecycle === 'active';
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
    },
  });
  handle.context.onShutdown(async () => consentsService.stop());
  // Датчик давления памяти (спека 2026-10-30, 4.2): раз в 10 с читает уровень. По нему сервис ёмкости пускает запуски или
  // держит их в очереди, а сервис сна решает, пора ли усыплять простаивающих. Читать начинает перед будильником (ниже).
  const pressureSensor = createPressureSensor();
  handle.context.onShutdown(async () => pressureSensor.stop());
  // Потолок машины (спека 2026-10-30, 4.2): допуск запусков, резерв слота и очередь. Заводится до сессий, они зовут его на
  // каждом `launch`; продолжение очереди (`launch`, `retry`) и сон ради слота читают сервисы, созданные ниже, — привязка
  // поздняя, как у согласий. Останавливается раньше `stopAll`, чтобы выходы процессов при остановке хоста не продвигали
  // очередь.
  const capacityService = createCapacityService(handle.context, {
    pty: ptyManager,
    works: worksService,
    pressure: pressureSensor,
    config: async () => (await loadConfig()).config,
    launch: (ref, mode, choice) => sessionsService.launch(ref, mode, choice),
    retry: (ref) => wakeService.retry(ref),
    sleep: () => autoSleepService,
  });
  handle.context.onShutdown(async () => capacityService.stop());
  // Числа ёмкости для окна (спека 2026-10-30, 4.5): снимок по запросу и рассылка `capacity.changed`.
  const capacityFeed = createCapacityFeed(handle.context, {
    capacity: capacityService,
    pressure: pressureSensor,
    works: worksService,
    pty: ptyManager,
    config: async () => (await loadConfig()).config,
  });
  handle.context.onShutdown(async () => capacityFeed.stop());
  // OpenCode servers (spec 2026-11-12, 4.2): one per live OpenCode session, run file in the Parley home.
  const opencodeSupervisor = createOpencodeSupervisor({
    home: resolvedHome,
    log,
    // The last message poll before a planned stop keeps the Chat of a closed session (spec 2026-11-12, 4.11).
    beforeStop: (ref, server) => feedService.opencodeLastPoll(ref, server),
  });
  // OpenCode events (spec 2026-11-12, 4.4): the session's SSE stream into the journal and the hook chain.
  const opencodeEvents = createOpencodeBridge({
    log,
    hook: dispatchHook,
    isScheduledSession,
    refuseScheduledPrompt,
    // An event of the session makes the Chat feed poll its server now (spec 4.11).
    onSessionEvent: (ref) => void feedService.opencodePoll(ref).catch(() => {}),
  });
  handle.context.onShutdown(async () => opencodeEvents.stopAll());
  const kimiAuth = createKimiAuth(() => handle.context.broadcast('providers.changed', { provider: 'kimi' }));
  const kimiNative = createKimiNativeSession({
    pty: ptyManager,
    log,
    bind: (ref, binding, id, pid, bootstrap) => sessionsService.bindKimiNative(ref, binding, id, pid, bootstrap),
    bootstrap: (ref, binding, owner, id, action) => sessionsService.kimiBootstrap(ref, binding, owner, id, action),
    event: feedService.kimiNativeEvent,
    turnEnd: (ref, binding, id, poison) => sessionsService.kimiUnloadTurnEnd(ref, binding, id, poison),
    reset: feedService.kimiNativeReset,
    requests: feedService.kimiNativeRequests,
    refuseScheduledPrompt,
    activity: activityService.kimiActivity,
    startupFailed: (ref, generation, message) => {
      if (!isScheduledSession(ref)) {
        feedService.kimiNativeStartupFailed(ref, generation, message);
      } else if (activityService.waitingForScheduledStartup(ref)) {
        failScheduledStartup(ref, hostText('boardScheduledKimiStartupFailed'));
      }
    },
    readyChanged: (ref) => wakeService.kimiReadyChanged(ref),
    fence: (ref) => { browserEndpoint.unregister(ref); toolsEndpoint.forget(ref); },
  });
  // A native Grok TUI is read from its conversation journal while its PTY lives (plan 2026-12-05): Chat, activity,
  // readiness for input.
  const grokJournal = createGrokJournalSessions({
    pty: ptyManager,
    log,
    feed: feedService.grokJournal,
    ended: feedService.grokJournalEnd,
    abandoned: feedService.grokJournalAbandon,
    card: feedService.grokJournalCard,
    refuseScheduledPrompt,
    cardDone: feedService.grokJournalCardDone,
    activity: activityService.grokActivity,
    readyChanged: (ref) => wakeService.grokReadyChanged(ref),
  });
  const grokTerminalReady = process.platform !== 'win32' && 'grokFinishHistory' in feedService
    && typeof feedService.grokFinishHistory === 'function';
  const grok = createGrokSessions({
    feed: feedService,
    observeAuth: authService.observeGrokAuth,
    activity: activityService.grokActivity,
    refuseScheduledPrompt,
    onState: (ref, state) => {
      handle.context.broadcast('grok.stateChanged', { ref, state: grokSessionState(state) });
      if (state?.owner === 'chat' && !state.busy) wakeService.grokReadyChanged(ref);
    },
  });
  // Пробы песочницы `own` на новой версии macOS: фон; остановка хоста дожидается их уборки (заданий launchd, связки).
  const ownSandboxCheck = options.ownSandboxCheck === undefined ? undefined : startOwnSandboxCheck({ log, ...options.ownSandboxCheck });
  handle.context.onShutdown(async () => { await ownSandboxCheck?.done; });
  // Допуск общей песочницы — один для форм, расписаний и запуска (12.10). Проверка кончилась — окно перечитывает список
  // провайдеров: событие общее, провайдер в нём — любой из тех, кто под песочницей.
  let ownSandboxChecking = ownSandboxCheck !== undefined;
  const ownSandboxGate: OwnSandboxGate = { ...OWN_SANDBOX_DEFAULT_GATE, ...options.ownSandbox?.gate, checking: () => ownSandboxChecking };
  void ownSandboxCheck?.done.then(() => {
    ownSandboxChecking = false;
    handle.context.broadcast('providers.changed', { provider: 'codex' });
  });
  // Вход Kimi для запусков `own` держит хост (12.8). Слежение и служебные запуски — только пока есть живые запуски.
  const ownLoginContext = { home: options.ownSandbox?.userHome ?? os.userInfo().homedir, env: process.env };
  const ownLogins = createHeldLogins({
    root: path.join(paths.dir, 'own-login'), context: ownLoginContext, log: handle.context.log, ...options.ownSandbox?.logins,
  });
  const sandboxedGuestRuntime = options.guestRuntime ?? createGuestInteractiveRuntime({ gate: ownSandboxGate, logins: ownLogins,
    ...(options.ownSandbox?.userHome === undefined ? {} : { home: options.ownSandbox.userHome }),
    ...(options.ownSandbox?.prepare === undefined ? {} : { prepare: options.ownSandbox.prepare }),
  });
  // A trusted guest is an ordinary session with a guest chat on top: its own runtime, the sandboxed one is untouched.
  const trustedGuestRuntime = createTrustedGuestRuntime({
    pty: ptyManager, activity: activityService, feed: feedService,
    session: ref => storedSession(ref, ({ provider, guestLaunch }) => ({ provider, ...(guestLaunch === undefined ? {} : { guestLaunch: { ...guestLaunch } }) })),
    // The ordinary sender of the host, built for trusted guests alone (below).
    sender: params => feedGuestSend(params), canDeliver: trustedCanDeliver(() => guestConversation),
    deliver: (ref, body) => { guestConversation.onHook(ref, body); if (findGuestSession(ref)) guestLifecycle.onTurnChanged(ref); },
    nativeReady: trustedNativeReady(ref => ptyManager.get(ref)?.provider, ref => kimiNative.ready(ref), ref => grokJournal.ready(ref)),
  });
  const guestRuntime = routeGuestRuntime(sandboxedGuestRuntime, trustedGuestRuntime, isTrustedGuest);
  handle.context.onShutdown(async () => ownLogins.stop());
  const flowLaunches = createFlowLaunches(workDb);
  let flowEngine: RunningFlowEngine | undefined = undefined;
  // Раньше `sessionsService.stopAll`: остановленное хостом движок не должен принять за конец этапа.
  handle.context.onShutdown(async () => flowEngine?.stop());
  sessionsService = createSessionsService(
    handle.context,
    worksService,
    ptyManager,
    activityService,
    {
      endings: silentEndings,
      // Раньше `gatedPty`: отказ до worktree и скиллов, пока ничего не создано.
      capacity: { ...capacityService, admit: async (request) => taskGate.run([request.ref.projectPath], () => capacityService.admit(request)) },
      consents: consentsService,
      projectMcp,
      flow: flowLaunches,
      scheduledBoardStart: {
        allowed: (ref, profile) => boardDispatcher.scheduledStartAllowed(ref, profile),
        cancel: (ref, problem) => boardDispatcher.cancelScheduledStart(ref, problem),
      },
      legacyScheduledSession: (ref, session) => {
        const runRef = `${ref.workId}/${ref.sessionId}`;
        const row = sideDb.prepare(`
          SELECT 1 FROM board_dispatch
          WHERE work_project_path = ? AND work_id = ? AND run_ref = ? AND trigger = 'schedule'
          LIMIT 1
        `).get(ref.projectPath, ref.workId, runRef);
        // A crash before runRef was saved, or pruning, can leave only the old timer brief.
        // Its prefix may stop a launch; it never confers a launch profile.
        return row !== undefined || /^Started by the schedule(?: |\()/u.test(session.task);
      },
      hooks: hookServer,
      opencode: opencodeSupervisor,
      opencodeEvents,
      grok,
      grokJournal,
      ...(grokTerminalReady ? { grokTerminalReplay: true as const } : {}),
      kimiNative,
      kimiHasHistory: feedService.kimiHasHistory,
      kimiSeedCheckpoint: feedService.kimiSeedCheckpoint,
      kimiOwnEvent: feedService.kimiNativeEvent,
      ownLogins,
      freezeHistoryForSwitch: feedService.freezeHistoryForSwitch,
      deferFirst: (ref, pid, text) => wakeService.deferFirst(ref, pid, text),
      providerVersions,
      ownSandbox: { ...options.ownSandbox, gate: ownSandboxGate },
      guestRuntime,
      signedIn: accountSignedIn,
      codexHookCommand: codexHookCommandOnce,
      packetHook: packetHookOnce,
      agent: {
        url: () => {
          const origin = hookServer.origin();
          return origin === null ? null : `${origin}${AGENT_BROWSER_PATH}`;
        },
        register: (ref) => browserEndpoint.register(ref),
        // Токен снят — и исполнитель сессии с памятью её вызовов уходит вместе с ним.
        unregister: (ref) => {
          browserEndpoint.unregister(ref);
          toolsEndpoint.forget(ref);
          firstTurnHold.forget(ref);
        },
      },
      // Замена агента (спека 2026-10-30): эпизод «застрял» закрывается молча, будильник (создан ниже) забывает прежний
      // подъём, подсказка цели — те же вошедшие аккаунты и лимиты, что в письме о лимите.
      takeover: {
        stuck: stuckService,
        wake: () => wakeService,
        alternatives: (provider) => limitAlternatives(provider, { limits: limitsService, signedIn: (id) => authService.status(id) }),
        limits: (provider) => limitsService.get(provider),
      },
    },
  );
  // Будильник и сон — до остановки сессий: письмо, пришедшее посреди `stopAll`, не должно поднять сессию снова.
  // Сервисы создаются ниже, замыкания читают их позже; у обоих `stop()` идемпотентен.
  handle.context.onShutdown(async () => wakeService.stop());
  handle.context.onShutdown(async () => autoSleepService.stop());
  // Also before the sessions stop: a waiting message of a link must not start one again.
  let linkConversation: ReturnType<typeof createLinkConversation> | undefined;
  handle.context.onShutdown(async () => linkConversation?.stop());
  // До остановки сессий: придержанный первый хук отвечен, пока его CLI жив.
  handle.context.onShutdown(async () => firstTurnHold.stop());
  handle.context.onShutdown(() => sessionsService.stopAll());
  handle.context.onShutdown(async () => {
    await kimiAuth.stop();
  });
  // Sessions stop their servers on exit; this catches any left (a TUI that did not exit in time). The lifelines also
  // kill their groups when the host's pipes close.
  handle.context.onShutdown(() => opencodeSupervisor.stopAll());
  // Жизненный цикл роёв (спека роя v1, 3): сверка на каждом снимке работ и раз в 30 с; стартует после чтения работ.
  // Королеву завершённого роя усыпляет сервис сна: он создаётся ниже, замыкание читает его позже.
  const swarmsService = createSwarmsService(handle.context, worksService, sessionsService, {}, {
    requestSleep: (ref, reason) => autoSleepService.requestSleep(ref, reason),
  });
  handle.context.onShutdown(() => swarmsService.stop());
  const unwatchProposals = watchAgentProposals(resolvedHome, () => handle.context.broadcast('agents.changed', { what: 'agents' }));
  handle.context.onShutdown(async () => unwatchProposals());
  // После остановки сессий: их `SessionEnd` ещё доходят до ленты и получают ответ. Потом всем
  // висящим хукам — `{}`, и приёмник закрывается.
  // Идущий запуск агента отменяется, пока сервер хуков и его маршрут запуска ещё открыты.
  // Раньше очереди запусков: остановленная очередь отменила бы запуски, и планировщик, ещё живой, решил бы, что расписаниям пора на паузу или в новый тик.
  handle.context.onShutdown(async () => agentScheduler?.stop());
  handle.context.onShutdown(async () => agentRuns?.stop());
  handle.context.onShutdown(async () => {
    // Висящим операциям агента — `window_not_connected`, а не обрыв соединения.
    browserEndpoint.close();
    await feedService.stop();
    await hookServer.close();
  });

  // Будильник (1.8, 3.4): печатает указатель на непрочитанные письма
  // простаивающему агенту без канала и поднимает спящих письмом. Останавливается
  // вместе с хостом — иначе его таймеры Enter/предохранителя пережили бы
  // закрытые PTY.
  wakeService = createWakeService(
    handle.context,
    worksService,
    activityService,
    // The mail pointer of a trusted guest goes through the guest writer, never into a guest round.
    wakeTerminal(ptyManager, { isTrusted: isTrustedGuest, busy: ref => guestConversation.busy(ref) }),
    sessionsService,
    {
      compacting: (ref) => compactionService?.holds(ref) === true,
      windowCounters,
      flowMayType: flowLaunches.mayType,
      kimiReady: kimiNative.ready,
      // With an ACP runtime (Windows) it decides; a native TUI is judged by its journal and screen.
      grokReady: (ref, draft, purpose) => {
        const state = grok.state(ref);
        return state ? state.owner === 'chat' && !state.busy : grokJournal.ready(ref, draft, purpose);
      },
      grokOwnedByTerminal: (ref) => {
        const owner = grok.state(ref)?.owner;
        return owner === 'switching' || owner === 'terminal';
      },
      grokTerminalOnly: (ref) => process.platform !== 'win32' && grok.state(ref) === null,
      grokSubmit: grok.submit,
      // Возврат после сброса лимита (спека застрявших 6.3): окно провайдера из службы лимитов, сроки — рычаги E2E.
      limits: limitsService,
      limitReturn: limitReturnFromEnv(process.env),
      // OpenCode: the brief, the pointer and the limit-return text go through the session server's API (O7).
      opencodeServer: (ref) => opencodeSupervisor.get(ref),
    },
  );

  // Сон агентов (спека 2026-10-30, 4.1): усыпляет простаивающих агентов Claude Code, а письмо поднимает их будильником.
  // Сжатие создаётся ниже: замыкание читает его позже, как у будильника.
  const autoSleepService = createAutoSleepService(handle.context, {
    works: worksService,
    activity: activityService,
    pty: ptyManager,
    sessions: sessionsService,
    wake: wakeService,
    compacting: (ref) => compactionService?.holds(ref) === true,
    silentTurns: silentEndings,
    config: async () => (await loadConfig()).config,
    // Сон по давлению памяти и ради слота очереди (спека, 4.2) читает тот же датчик, что и сервис ёмкости.
    pressure: pressureSensor,
  });

  compactionService = createCompactionService({
    host: handle.context,
    pty: ptyManager,
    activity: activityService,
    exclusive: sessionsService.exclusive,
    wake: wakeService,
  });
  compactionService.start();
  handle.context.onShutdown(async () => compactionService?.stop());

  // Один отправитель на хост: окно (`pty.send`) и помощник делят «свой Enter в полёте» по сессии.
  const isGuest = (ref: SessionRef): boolean => {
    const session = promptSession(ref);
    return ptyManager.get(ref)?.guest === true || (session !== undefined && isGuestSession(session));
  };
  const guestSender = createGuestSender({ pty: ptyManager, activity: activityService, wake: wakeService, isGuest,
    restsAfterInterrupt: ref => feedService.restsAfterInterrupt(ref), spendInterruptRest: ref => feedService.spendInterruptRest(ref),
    canDeliver: guestSenderCanDeliver(() => guestConversation, () => guestAccessRef.current?.refresh()),
    switching: ref => sessionsService.exclusive.held(ref) });
  // A trusted guest of a vendor without hooks gets its rounds typed like an owner's message; it alone may write to the guest PTY.
  const feedGuestSend = createSender({
    pty: { ...ptyManager, write: guestPtyWriter(ptyManager) },
    activity: activityService,
    wake: wakeService,
    isGuest,
    allowGuest: isTrustedGuest,
    switching: (ref: SessionRef) => sessionsService.exclusive.held(ref),
    kimiSendTarget: kimiNative.sendTarget,
    grokSubmit: grok.submit,
    grokJournal,
  });
  // The guest sees which tools the agent runs, read from the ordinary feed of the session.
  const guestActivity = createGuestActivity({ feed: feedService, containsSecret: (ref, bytes) => guestRuntime.containsSecret?.(ref, bytes) === true,
    provider: ref => storedSession(ref, session => session.provider), live: ref => ptyManager.get(ref) !== undefined });
  ptyManager.on('exit', ref => guestActivity.drop(ref));
  const guestConversation = createGuestConversation({
    activity: ref => guestActivity.read(ref),
    send: (ref, input) => {
      if (guestRuntime.canSend?.(ref) === undefined) return guestSender(ref, input);
      guestAccessRef.current?.refresh();
      if (ptyManager.get(ref)?.guest !== true || !isGuest(ref) || !guestConversation.canDeliver(ref, input.id)) return Promise.resolve('refused');
      return guestRuntime.send?.(ref, input) ?? Promise.resolve('refused');
    },
    canSend: ref => guestRuntime.canSend?.(ref) ?? guestSender.ready(ref),
    ownerName: () => 'Owner',
    agentName: ref => promptSession(ref)?.label || 'Agent',
    containsSecret: (ref, bytes) => guestRuntime.containsSecret?.(ref, bytes) === true,
    protectedSuffix: (ref, bytes) => guestRuntime.protectedSuffixBytes?.(ref, bytes) ?? 0,
    hasRun: ref => guestRuntime.hasRun?.(ref) !== false,
    agentState: ref => guestRuntime.agentStatus?.(ref)?.state,
    atRest: ref => guestAtRest(activityService.get(ref)?.activity),
    onError: (ref, error) => log.warn('Guest conversation queue failed', { ref, error: String(error) }),
  });
  // Settings validation can revoke persisted routes during access construction.
  const guestAccessRef: { current?: ReturnType<typeof createGuestAccess> } = {};
  const guestPreview = createGuestPreview({ gate: ownSandboxGate, ...(options.ownSandbox?.userHome === undefined ? {} : { home: options.ownSandbox.userHome }) });
  handle.context.onShutdown(() => guestPreview.stopAll());
  let guestRecoveryReady = options.guestPreparedFixture !== undefined;
  let guestRecoveryPending = !guestRecoveryReady;
  const guestLifecycle = createGuestLifecycle({
    refs: () => worksService.snapshot().entries.flatMap(entry => entry.map.sessions.flatMap(session => {
      const ref = findGuestSession({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id });
      return ref ? [ref] : [];
    })),
    copyPath: guestCopyPath,
    cleanup(ref) {
      guestAccessRef.current?.closeRoutes(ref);
      guestActivity.drop(ref);
      void guestPreview.stop(ref).catch(() => log.warn('Guest preview cleanup incomplete', { ref }));
      guestConversation.cleanupAttachments(ref, { allDrafts: true });
    },
    stopWriters: async ref => { await guestPreview.stop(ref); await sessionsService.stopGuestWriters(ref); },
    resumeQueue: ref => guestConversation.onReady(ref),
    senderBlocked: ref => guestSender.blocked(ref) || isTrustedGuest(ref) && trustedGuestRuntime.blocked(ref),
    canContinue(ref) {
      const handle = ptyManager.get(ref);
      const turn = createGuestStore(ref).turns().find(t => ['sending', 'submitted', 'unknown'].includes(t.outcome));
      const ownerDraft = turn?.author.kind === 'owner' && ['sending', 'submitted'].includes(turn.outcome);
      return handle?.guest === true && (!handle.hasDraft() || ownerDraft) && guestRuntime.hasRun?.(ref) === true && guestRuntime.isReady(ref);
    },
    interrupt: guestLifecycleStop({
      currentTurn: ref => guestConversation.currentTurn(ref), pty: ptyManager, hasRun: ref => guestRuntime.hasRun?.(ref) === true,
      isTrusted: isTrustedGuest, grokTurnOpen: ref => grokJournal.interrupt(ref), watch: ref => feedService.watchInterrupt(ref),
    }),
  });
  activityService.onChange(ref => { if (isGuest(ref)) guestConversation.onReady(ref); });
  ptyManager.on('output', ref => { if (isGuest(ref)) guestConversation.onReady(ref); });
  const unlinkGuestCodexSignal = ptyManager.on('signal', (ref, signal) => {
    if (isGuest(ref)) guestRuntime.onCodexSignal?.(ref, signal);
  });
  handle.context.onShutdown(async () => unlinkGuestCodexSignal());
  const guestSend: Handler<'pty.send'> = async (params, request) => {
    if (request.client.role !== undefined || !params.submit || params.intent !== undefined) throw new HostError('conflict', 'Guest Chat requires an ordinary local message');
    await sessionsService.verifyGuest(params.ref);
    const ref = findGuestSession(params.ref);
    if (!ref) throw new HostError('conflict', 'Guest Chat is unavailable');
    const result = await guestConversation.request(ref, { type: 'chat.send', clientMsgId: randomUUID(), text: params.text, attachmentIds: [] });
    if (result.type !== 'chat.ack') throw new HostError('conflict', 'Guest Chat could not accept this message');
    return { inserted: true, submitted: true, reason: null };
  };
  const send = createSender({
    pty: ptyManager,
    activity: activityService,
    wake: wakeService,
    isGuest,
    switching: (ref: SessionRef) => sessionsService.exclusive.held(ref),
    kimiSendTarget: kimiNative.sendTarget,
    grokSubmit: grok.submit,
    grokJournal,
  });
  const secretOf = (entry: ProviderEntry): Promise<string | null> =>
    entry.runner.secret === undefined ? Promise.resolve(null) : readSecret(entry.runner.secret);
  // Готовность провайдера к запуску агента: ключ, версия CLI для окна, вход аккаунта подписки. Версия для помощника — в `ready`.
  const sessionReady = async (entry: ProviderEntry): Promise<string | null> => {
    await providerVersions.ready;
    const key = await secretOf(entry);
    const readiness = await providerReadiness(entry, {
      keyPresent: key !== null,
      probeVersion: (command) => providerVersions.fresh(command),
      // Аккаунт подписки готов только со входом (спека подписок 5.5): без этого помощник отказывал бы и вошедшему.
      signedIn: entry.account === undefined && entry.family !== 'grok' ? null : await accountSignedIn(entry.id),
    });
    if (readiness.needs !== null || readiness.error !== null) return providerReadinessError(entry, readiness) ?? `${entry.label} is not ready`;
    return null;
  };
  const assistantReady = async (entry: ProviderEntry): Promise<string | null> => {
    const notReady = await sessionReady(entry);
    if (notReady !== null) return notReady;
    const min = ASSISTANT_MIN_VERSIONS[entry.runner.command];
    const version = providerVersions.get(entry.runner.command);
    return min !== undefined && version !== null && !versionAtLeast(version, min)
      ? `Update the ${entry.label} CLI to ${min} or newer to use the assistant`
      : null;
  };
  const assistantLaunchEnv = async (entry: ProviderEntry): Promise<NodeJS.ProcessEnv> => providerLaunchEnv(entry, process.env, {}, await secretOf(entry));
  // Автономный запуск агента (план агентов, 3.4): обычная готовность, затем `agentRunBlock`. Одна функция — и допуск запуска, и флаг `agentRuns`.
  const agentRunReady = createAgentRunReady({ ready: sessionReady });
  const assistantCards = createCardStore(sideDb);
  // Помощник и Telegram пересказывают работы человеку: скрытые Workspace команд им не нужны.
  const shownView = (view: WorksView): WorksView => ({ ...view, entries: shownWorks(view.entries) });
  const shownWorksService: WorksService = {
    ...worksService,
    snapshot: () => shownView(worksService.snapshot()),
    onChange: (listener) => worksService.onChange((snapshot, previous) => listener(shownView(snapshot), shownView(previous))),
  };
  const reminders = createReminderStore({ home: parleyHome(), log: (line) => log.info(line) });
  assistantService = createAssistantService({
    broadcast: (event, data) => handle.context.broadcast(event, data),
    works: shownWorksService,
    activity: activityService,
    feed: feedService,
    send,
    launch: async (ref, mode, options) => {
      const outcome = await sessionsService.launch(ref, mode, options);
      // Запуск Codex ждёт согласия человека на папку: письмо ассистента не доставлено, он скажет об этом и не отметит «sent».
      if (outcome === 'held') {
        throw new HostError('conflict', hostText('trustBeforeRetry'));
      }
      // Машине тесно: сессия стоит в очереди и стартует сама, а письмо ей пока уйти не может — так же.
      if (outcome === 'queued') {
        throw new HostError('conflict', 'This machine is at its agent limit: the session is queued and starts by itself when a slot frees. Send the message again after it starts.');
      }
    },
    sendLetter: (input) => sendHumanLetter(input, { via: 'assistant' }),
    createRoom: (input) => createHumanRoom(input),
    resolveRoomProposal: (input) => resolveRoomProposal(input),
    endpoint: { origin: () => hookServer.origin(), setToken: (run) => assistantEndpoint.setToken(run) },
    // Шаги плана карточки `actions` (спека 2026-10-28, 6.1): те же функции хоста, что зовёт окно.
    createWork: async (input) => (await createWork(input.projectPath, { title: input.title, goal: input.goal })).work.id,
    // Вход ассистента → вход `create` с `origin: 'assistant'` (спека запуска рецепта, 5.1).
    createSession: (input) => sessionsService.create(assistantSessionInput(input)),
    resume: (ref, prompt) => sessionsService.launch(ref, 'resume', { by: 'human', ...(prompt === null ? {} : { prompt }) }),
    interrupt: (ref) => feedService.interrupt(ref),
    stopSession: (ref) => sessionsService.stop(ref, 'human'),
    closeSession: (ref) => sessionsService.close(ref, 'human'),
    addRoomMember: (input) => addRoomMember(input),
    roles: async (projectPath) => roleSummaries(await roleCatalog(projectPath, { codex: true })).roles,
    leanAgents: async () => (await loadConfig()).config.leanAgents,
    // Флаг автономии — для записи допуска попытки хода; читается без кэша, при выпуске её токена (A2).
    autonomy: async () => (await loadConfig()).config.assistantAutonomy,
    startedAt: (ref) => ptyManager.get(ref)?.startedAt,
    // Итог автономного действия без получателя и событие слежения — служебным Request (спека автономии §5.3, §6.3).
    deliverOutcome: (card, outcome) => void serviceMessages?.outcome(card, outcome),
    onWatchEvent: (event) => void serviceMessages?.watchEvent(event),
    onAutonomyOff: () => void serviceMessages?.autonomyOff(),
    // Прогон job действителен для автономного действия (спека автономии §5.2, правило 3): токен этого прогона жив и job `running`.
    jobLive: (admission) => assistantJobTokens.current(admission.jobId)?.runId === admission.runId && assistantJobs.getJob(admission.jobId)?.state === 'running',
    providerReady: sessionReady,
    // `telegram` создаётся ниже, но зовётся уже после запуска, как `onReminderWhileOff`.
    actionsShown: () =>
      handle.context.clients().some((client) => client.features.has(ASSISTANT_ACTIONS_FEATURE)) ||
      (telegram.status().enabled && telegram.status().owner !== null),
    providers: () => loadProviders(),
    ready: assistantReady,
    launchEnv: assistantLaunchEnv,
    binary: (command) => findRunnerBinary(command, process.env),
    reminders,
    cards: assistantCards,
    jobTools: assistantJobTokens,
    requestLink: {
      link: (jobId, raw) => assistantLinker?.link(jobId, raw) ?? { ok: false, status: 409, error: 'link_request is not ready' },
      proposeRefusal: (jobId) => assistantLinker?.proposeRefusal(jobId) ?? null,
    },
    requestStatus: {
      status: (jobId) => assistantStatus?.status(jobId) ?? { ok: false, status: 409, error: 'request_status is not ready' },
    },
    conversations: createConversationStore(sideDb),
    home: parleyHome(),
    log: (line) => log.info(line),
    onReminderWhileOff: (reminder) => telegram.reminderWhileOff(reminder),
  });
  const reminderTarget = assistantService;
  // Окно узнаёт о режиме при старте; смену флага подхватывает обёртка `settings.set`.
  // Слежение за ответом сессий, которым помощник дал работу без подтверждения (спека автономии §6.2).
  const watchingAssistant = assistantService;
  activityService.onChange((ref) => watchingAssistant.watchActivity(ref));
  worksService.onChange(() => watchingAssistant.watchWorks());

  // Вход job голосового Request (текст, контекст, открытые Request): Request создаётся после jobs, поэтому поздняя привязка.
  // eslint-disable-next-line prefer-const -- поздняя привязка: замыкание executor читает её раньше присваивания
  let jobPrompt: ((job: Job) => string) | undefined;
  // Jobs помощника: отдельный прогон CLI на job; перед стартом хоста сверяются «зависшие» running, при остановке прогоны гасятся.
  const assistantJobs = createJobs({
    db: sideDb,
    execute: createJobExecutor({
      providers: () => loadProviders(),
      ready: assistantReady,
      launchEnv: assistantLaunchEnv,
      binary: (command) => findRunnerBinary(command, process.env),
      cwd: assistantCwd(parleyHome()),
      log: (line) => log.warn(line),
      tokens: assistantJobTokens,
      // Флаг автономии — для записи допуска прогона job; читается при выпуске его токена (A2).
      autonomy: async () => (await loadConfig()).config.assistantAutonomy,
      promptOf: (job) => jobPrompt?.(job) ?? job.requestText,
      endpointUrl: () => {
        const origin = hookServer.origin();
        return origin === null ? null : `${origin}${ASSISTANT_PATH}`;
      },
    }),
    defaultProvider: () => assistantService?.settings()?.provider ?? ASSISTANT_PROVIDER_ORDER[0] ?? 'claude',
    // Job, что шёл при остановке: исходы его автономных карточек — в его резюме (спека автономии §5.3).
    restartNote: (job, room) => assistantService.claimRestartOutcome(job.jobId, room),
    // Событие слежения, вернувшееся после лимита, прошло политику очереди: Request снятых неактуальны (спека автономии §6.3).
    onServiceDrop: (drops) => serviceMessages?.dropped(drops),
    log: (line) => log.info(line),
  });
  // Запуски агентов Parley (план агентов, 3.4). Дом один: от него исполнитель читает файлы агентов, а очередь узнаёт сироту по
  // папке запуска. Токены — те же, что у маршрута запуска; `launchEnv` и `binary` — те же функции, что у заданий помощника.
  const agentRunsHome = parleyHome();
  const agentRunPids = createRunPidRouter();
  // Вход человека для режима `own` и читающих запусков Codex, Kimi, Qwen: одна проверка на доску и на исполнителя.
  const assertOwnEntry = (entry: ProviderEntry): Promise<void> => assertOwnProvider(entry, {
    ...ownLoginContext,
    async renew(held, adapter) {
      await ownLogins.ensure(adapter, await findRunnerBinary(held.runner.command, process.env));
    },
  });
  const codexRunTools = options.ownSandbox?.codexTools ?? createCodexToolsProbe({ warn: (text) => log.warn(text) });
  agentRuns = createAgentRuns({
    db: sideDb,
    home: agentRunsHome,
    execute: agentRunPids.execute(
      createRunExecutor({
        home: agentRunsHome,
        providers: () => loadProviders(),
        ready: agentRunReady,
        // Та же проба, что у `binary` ниже: `fresh` ищет бинарь через `findRunnerBinary(command, process.env)` и спрашивает у него версию.
        version: (command) => providerVersions.fresh(command),
        launchEnv: assistantLaunchEnv,
        binary: (command) => findRunnerBinary(command, process.env),
        tokens: agentRunTokens,
        journal: runJournal,
        // Адрес маршрута запуска на сервере хуков; пока сервер не поднят — `null`, а не угаданный адрес.
        endpointUrl: () => {
          const origin = hookServer.origin();
          return origin === null ? null : `${origin}${AGENT_RUN_PATH}`;
        },
        started: agentRunPids.started,
        // Codex, Kimi и Qwen читают и отчитываются из общей песочницы: тот же допуск и тот же вход, что у `own`.
        shared: {
          async admit(entry) {
            const locale = handle.context.locale?.();
            const problem = await ownSandboxProblem(ownSandboxGate);
            if (problem !== null) return ownSandboxText(problem).in(locale);
            try {
              await assertOwnEntry(entry);
              return null;
            } catch (error) {
              return error instanceof HostError ? error.displayMessage(locale) : (error as Error).message;
            }
          },
          logins: ownLogins,
          directTools: (binary, version) => codexRunTools.direct(binary, version),
          locale: () => handle.context.locale?.(),
          ...(options.ownSandbox?.prepare === undefined ? {} : { prepare: options.ownSandbox.prepare }),
        },
        log: (line) => log.warn(line),
      }),
    ),
    log: (line) => log.info(line),
  });
  // Каждая смена состояния запуска — окну: оно перечитывает список запусков.
  agentRuns.onChanged(() => handle.context.broadcast('agents.changed', { what: 'runs' }));
  // Один раз при старте, до первого запуска и после открытия базы: записи прошлого хоста закрываются. Сбой не останавливает хост.
  await agentRuns.recover().catch((error: unknown) => {
    log.warn('agent runs: recovery after the restart failed', { error: String(error) });
  });
  // Заполняют обработчики `agents.*`: возврат записей для Undo изменений агента.
  const agentRestore: AgentRestore = {};
  // Расписания агентов (план агентов, 4.4): планировщик строится после очереди, но стартует только после чтения работ (ниже, рядом с напоминаниями).
  const agentSchedules = createScheduleStore(sideDb);
  // Диспетчер доски (план доски, 1.8b): строится рядом с планировщиком агентов, стартует после чтения работ (ниже).
  const dispatchStore = gatedDispatchStore(createDispatchStore(sideDb), taskGate);
  const runModel = async (agent: { provider?: string; model?: string }, provider: string, choice: string | null): Promise<string | null> => {
    const registry = await loadProviders();
    return Object.hasOwn(registry, provider) ? agentModel(registry[provider] as ProviderEntry, agent, choice) : choice;
  };
  const boardDispatcher = createBoardDispatcher({
    store: dispatchStore,
    ...(options.ownSandbox?.boardTickMs === undefined ? {} : { tickMs: options.ownSandbox.boardTickMs }),
    rules: {
      schedules: agentSchedules,
      readAgent: stem => readParleyAgent(stem, agentRunsHome),
      changed: () => handle.context.broadcast('agents.changed', { what: 'schedules' }),
    },
    sessions: sessionsService,
    take: (input) => taskGate.run([input.projectPath, input.target.projectPath], () => takeCard(input)),
    readCards: readProjectCards,
    returnCard: (projectPath, id, runRef) => taskGate.run([projectPath], () => returnTakenCard({ projectPath, id, taken: runRef })),
    readMap: (projectPath, workId) => readMap(projectPath, workId),
    markReview: (projectPath, ids, takenBy) => taskGate.run([projectPath], () => markBoardReview(projectPath, ids, takenBy)),
    limits: async () => limitsFromConfig((await loadConfig()).config),
    leanAgents: async () => (await loadConfig()).config.leanAgents,
    roleTitle: async (projectPath, role) =>
      roleSummaries(await roleCatalog(projectPath, { codex: true })).roles.find((candidate) => candidate.id === role)?.name ?? null,
    startRecipe: (input) => recipeStarter.start(input),
    recipeName: async (projectPath, recipeId) => {
      const catalog = await listRecipeCatalog({ projectPath, roles: await roleCatalog(projectPath, { codex: true }) });
      const entry = catalog.entries.find((candidate) => candidate.status === 'valid' && candidate.recipe.id === recipeId);
      return entry !== undefined && entry.status === 'valid' ? entry.recipe.name : null;
    },
    archiveRoom: (projectPath, workId, roomId) => archiveHumanRoom({ projectPath, workId, roomId, stopSessions: false }, sessionsService),
    agentName: (stem) => agentCatalog.lookup(stem)?.name ?? null,
    runModel: async (role, provider, choice) => {
      const parsed = await readParleyAgent(role.slice('parley:'.length), agentRunsHome);
      return parsed?.status === 'valid' ? runModel(parsed.agent, provider, choice) : choice;
    },
    activityOf: (ref) => activityService.get(ref),
    // Агент `own` (задача 11.4): старт через отдельную копию. Тот же файл агента, что читает проверка `sessions.create`.
    ownAgent: async (role) => {
      if (!role.startsWith('parley:')) return false;
      const parsed = await readParleyAgent(role.slice('parley:'.length));
      return parsed?.status === 'valid' && parsed.agent.mode === 'own';
    },
    ownProvider: async (provider) => {
      const registry = await loadProviders();
      // Нет записи — скажет `sessions.create`.
      if (!Object.hasOwn(registry, provider)) return;
      await assertOwnRun(registry[provider]!);
      await assertOwnEntry(registry[provider]!);
    },
    ownReapFailure: (ref) => sessionsService.ownReapFailure(ref),
    ownRunFault: (ref) => sessionsService.ownRunFault(ref),
    ownTokenRun: (ref) => sessionsService.ownTokenRun(ref),
    lastLetterFrom,
    heldOf: (ref) => consentsService.heldFor(ref),
    notify: ({ text }) =>
      handle.context.broadcast('host.notice', {
        kind: 'board-start-failed', ref: null, text: text.in(handle.context.locale?.()), at: new Date().toISOString(),
      }),
    log: (line) => log.info(line),
  });
  scheduledPromptDispatch.current = boardDispatcher;
  const sessionModeReady = async (entry: ProviderEntry, mode: 'session' | 'own' = 'session') => (await agentModesFor(entry, {
    ready: sessionReady, sandbox: () => ownSandboxProblem(ownSandboxGate),
    // Причина уходит в отказ `agents.runNow` и расписаний, а их зовёт окно.
    locale: handle.context.locale?.(),
  }))[mode];
  const sessionScheduleProblem = (entry: ProviderEntry, projectPath: string) =>
    scheduledSessionProblem(entry, projectPath);
  agentScheduler = createScheduler({
    store: agentSchedules,
    runs: agentRuns,
    cards: {
      alive: id => dispatchStore.listByState([...ALIVE_STATES]).some(row => row.scheduleId === id),
      last: id => dispatchStore.listSchedule(id, 1)[0],
      start: (schedule, agentId, beforeInsert, start) => taskGate.run([schedule.projectPath], () => dispatchAgentCard(boardDispatcher, { ...schedule, agentId }, {
        trigger: 'schedule', start, scheduleId: schedule.id, beforeInsert,
      })),
    },
    ready: async (schedule, mode) => {
      if (!worksService.snapshot().entries.some(entry => entry.projectPath === schedule.projectPath)) {
        return { reason: 'target-unavailable', text: hostText('agentRunProjectUnknown') };
      }
      if (!schedule.task.trim() || schedule.task.length > AGENT_RUN_TASK_MAX || agentRunTaskHasNul(schedule.task)) {
        return { reason: 'target-unavailable', text: hostText('scheduleTargetUnavailable') };
      }
      const registry = await loadProviders();
      const entry = Object.hasOwn(registry, schedule.provider) ? registry[schedule.provider] : undefined;
      if (entry === undefined) return { reason: 'target-unavailable', text: hostText('agentRunProviderUnknown', { provider: schedule.provider }) };
      const modelError = schedule.model === null ? null : modelIdError(schedule.model);
      if (modelError !== null) return { reason: 'target-unavailable', text: modelError };
      if (mode === 'session') {
        const problem = await sessionScheduleProblem(entry, schedule.projectPath);
        if (problem !== null) return { reason: 'session-unavailable', text: problem };
      }
      if (mode === 'reads') {
        const reason = await agentRunReady(entry);
        return reason === null ? null : { reason: 'target-unavailable', text: reason };
      }
      // Срок настал, пока песочницу ещё проверяют: отказ поставил бы расписание на паузу.
      if (mode === 'own') await ownSandboxCheck?.done;
      const status = await sessionModeReady(entry, mode);
      return status.ok ? null : { reason: 'dispatch-failed', text: status.reason };
    },
    readAgent: (stem) => readParleyAgent(stem, agentRunsHome),
    runModel,
    // Семейство CLI провайдера из реестра: аккаунты и свои endpoint делят один бинарь, тревога `tool-escape` касается их всех.
    family: async (provider) => {
      const registry = await loadProviders();
      return Object.hasOwn(registry, provider) ? providerFamily(registry[provider] as ProviderEntry) : null;
    },
    limits: limitsService,
    pressure: pressureSensor,
    notify: (_schedule, reason, agentName) => handle.context.broadcast('host.notice', scheduleNotice(agentName, reason)),
    changed: () => handle.context.broadcast('agents.changed', { what: 'schedules' }),
    log: (line) => log.info(line),
  });
  boardDispatcher.onChanged((projectPath, row) => {
    agentScheduler?.dispatchChanged(row);
    handle.context.broadcast('board.dispatch.changed', { projectPath });
  });
  let unwireBoardSigns: (() => void) | undefined;
  handle.context.onShutdown(async () => {
    unwireBoardSigns?.();
    boardDispatcher.stop();
  });
  // Request голосовых поручений: durable в той же базе, связан с job по ключу; закрытие голоса job не отменяет.
  const assistantRequests = createRequests({ db: sideDb, jobs: assistantJobs });
  jobPrompt = createJobPrompt({
    requests: assistantRequests,
    jobs: assistantJobs,
    // Название работы — из снимка работ по ref: в записи слежения его нет (W5).
    recentSessions: () =>
      assistantService.recentSessions().map((item) => ({
        name: item.name,
        work: worksService.snapshot().entries.find((entry) => entry.projectPath === item.ref.projectPath && entry.map.work.id === item.ref.workId)?.map.work.title ?? item.ref.workId,
      })),
    language: () => assistantService.settings()?.language ?? null,
  });
  serviceMessages = createServiceMessages({
    requests: assistantRequests,
    jobs: assistantJobs,
    takeResult: (proposalId) => assistantCards.takeResult(proposalId, 'sent_as_message'),
    // Флаг из состояния сервиса — синхронно, в одном участке с созданием Request; его ведёт `refreshAutonomy`.
    autonomous: () => assistantService.state().autonomous === true,
    note: (text) => assistantService.noteWatch(text),
  });
  assistantStatus = createRequestStatus({ requests: assistantRequests });
  assistantLinker = createRequestLinker({
    db: sideDb,
    requests: assistantRequests,
    jobs: assistantJobs,
    cards: assistantCards,
    tokens: assistantJobTokens,
    safeTools: JOB_CANCEL_SAFE_TOOLS,
  });
  assistantJobs.onJobChanged((job) => handle.context.broadcast('assistant.job.changed', { jobId: job.jobId, state: job.state, revision: job.revision }));
  // Прогон job кончился: итоги его автономных действий, что он не забрал, уходят дальше (спека автономии §5.3).
  assistantJobs.onJobChanged((job) => {
    if (job.state !== 'queued' && job.state !== 'running') assistantService.jobEnded(job.jobId);
  });
  assistantService.onCardChanged((change) => handle.context.broadcast('assistant.card.changed', change));
  // Телефону — проекция job без логов и argv (план голоса, B3); граница `remote` пропускает событие по REMOTE_EVENTS.
  assistantJobs.onJobChanged((job) => {
    const projected = projectPhoneJob(job);
    if (projected !== null) handle.context.broadcast('jobs.changed', { job: projected });
  });
  // Телефону — проекция карточки на каждую смену состояния (в том числе терминальную); граница `remote` пропускает по REMOTE_EVENTS.
  assistantService.onCardChanged((change) => {
    const card = assistantService.phoneCard(change.cardId);
    if (card !== null) handle.context.broadcast('cards.changed', { card });
  });
  // Канонические уведомления: события ядра (терминальные jobs, карточки) пишутся в store, прошлые не заливаются.
  // До T4 канала `app` нет, поэтому режим константа TELEGRAM_ONLY: в `app` ничего не копится, Telegram получает прежнее.
  const notificationStore = createNotificationStore(sideDb);
  // Переназначается после создания `telegram`: события ядра могут прийти раньше.
  let telegramAllowed = (): boolean => false;
  const notificationRouter = createRouter({
    store: notificationStore,
    mode: () => 'TELEGRAM_ONLY',
    presence: () => ({ appActive: false, telegramAllowed: telegramAllowed() }),
  });
  const notificationIngest = createIngest({
    store: notificationStore,
    hostId: 'local',
    dispatch: (row, inline) => notificationRouter.dispatch(row, inline),
  });
  assistantJobs.onJobChanged((job) => notificationIngest.onJob(job));
  assistantService.onCardChanged((change) => notificationIngest.onCard(change));
  // После сверки job: исходы автономных карточек, что не забрал ни один job, уходят в доставку (спека автономии §5.3).
  // Начальный флаг режима (и снятие ждущих событий слежения при выключенном) — до сверки и разбора очереди job (спека
  // автономии §6.2); затем исходы автономных карточек, что не забрал ни один job, уходят в доставку (§5.3).
  void startServiceQueue({ assistant: assistantService, messages: serviceMessages, jobs: assistantJobs, log: (line) => log.info(line) });
  handle.context.onShutdown(async () => assistantJobs.stop());

  // Канал Telegram (план B): опрос бота, карточки и письма; остановка раньше помощника, чтобы мост отписался первым.
  const telegram = createTelegramService({
    home: parleyHome(),
    host: handle.context,
    works: shownWorksService,
    activity: activityService,
    feed: feedService,
    providers: () => loadProviders(),
    assistant: assistantService,
    // `by: 'telegram'` называет канал решения в trust.json: кто выдал доверие папке.
    consents: {
      list: () => consentsService.list(),
      decide: (id, decision, roleChange) => consentsService.decide(id, decision, 'telegram', undefined, undefined, roleChange),
      onChange: (listener) => consentsService.onChange(listener),
    },
    sendLetter: (input) => sendHumanLetter(input, { via: 'telegram' }),
    resolveRoomProposal: (input) => resolveRoomProposal(input),
    config: async () => (await loadConfig()).config,
    secret: {
      read: () => readSecret('telegram'),
      write: (value) => writeSecret('telegram', value),
      clear: () => clearSecret('telegram'),
    },
    fetch: globalThis.fetch,
    ...(process.env.PARLEY_TELEGRAM_API === undefined ? {} : { apiBase: process.env.PARLEY_TELEGRAM_API }),
    engine:
      process.env.PARLEY_WHISPER_BIN !== undefined && process.env.PARLEY_WHISPER_VAD !== undefined
        ? { bin: process.env.PARLEY_WHISPER_BIN, vadModel: process.env.PARLEY_WHISPER_VAD }
        : null,
    macName: os.hostname(),
    notifications: { store: notificationStore, router: notificationRouter, hostId: 'local' },
    log: (line) => log.info(line),
  });
  telegramAllowed = () => {
    const s = telegram.status();
    return s.enabled && s.token === 'set' && s.owner !== null && s.polling !== 'conflict';
  };
  handle.context.onShutdown(async () => telegram.stop());
  handle.context.onShutdown(async () => reminders.stop());
  handle.context.onShutdown(async () => assistantService?.stop());

  // Заполненность контекста Claude/GLM (спека 2026-10-15, 4.3): опрос файлов строки статуса раз в 5 секунд.
  const contextService = createContextService({ pty: ptyManager, activity: activityService });
  contextService.start();
  handle.context.onShutdown(async () => contextService.stop());

  // Индекс логов Codex: `fs.watch` на macOS дозаписи rollout не доставляет — перечитываем файлы запущенных сессий сами.
  const codexLogPoller = createCodexLogPoller({ pty: ptyManager, activity: activityService });
  codexLogPoller.start();
  handle.context.onShutdown(async () => codexLogPoller.stop());

  // Дифф, коммит, слияние и отбрасывание worktree сессии (4.2) — «Остановить»
  // при отбрасывании она делит с обычным `sessions.stop`.
  const worktreesService = createWorktreesService(sessionsService);
  const worktreeHolds = createWorktreeHolds(() => handle.context.clients());
  // Уборка копий закончивших сессий: проход сразу и на каждое изменение работ, только при открытом окне.
  const worktreeSweeper = createWorktreeSweeper(handle.context, {
    works: worksService,
    sessions: sessionsService,
    holds: worktreeHolds,
  });
  handle.context.onShutdown(async () => worktreeSweeper.stop());

  // Сокет слушает раньше первого чтения работ (п. 5 ниже, затем `worksService.start()`):
  // методы снимка работ (WORKS_GATED_* в methods/index.ts) ждут его, иначе окно, подключившееся
  // в этот промежуток, видит недочитанный снимок. Отказ первого чтения ворота не держат вечно, а
  // отказывают (раунд lane-r5): методы снимка отвечают ошибкой, а не висят.
  let markWorksReady!: () => void;
  let failWorksReady!: (error: HostError) => void;
  const worksReady = new Promise<void>((resolve, reject) => {
    markWorksReady = resolve;
    failWorksReady = reject;
  });
  // Отказ читают только ожидающие методы; без них он не должен стать необработанным.
  worksReady.catch(() => undefined);

  // Явная проверка ключа Z.ai: тестовое сообщение только по запросу окна; старт хоста в сеть не ходит.
  // Проверка версий CLI: фон со своим таймером, старт хоста, `providers.list` и запуск сессий её не ждут.
  const cliUpdates =
    options.cliUpdates === undefined
      ? undefined
      : createCliUpdates({
          ...options.cliUpdates,
          log,
          onChange: (command) => handle.context.broadcast('providers.changed', { provider: command }),
        });
  cliUpdates?.start();
  // Один раннер процессов CLI на хост: флаг занятости на CLI общий у обновления и установки (спека Qwen, §4.2 п. 5).
  const cliRun = createCliRun();
  // Обновление CLI по просьбе человека (`providers.update`): сессии считаются, но не трогаются.
  const cliUpdateRunner =
    cliUpdates === undefined
      ? undefined
      : createCliUpdateRunner({
          log,
          cli: cliRun,
          versions: providerVersions,
          updates: cliUpdates,
          ...(options.cliUpdates?.env === undefined ? {} : { env: options.cliUpdates.env }),
          runningSessions: async (command) => {
            const registry = await loadProviders();
            return ptyManager.list().filter((pty) => pty.provider !== null && registry[pty.provider]?.runner.command === command).length;
          },
        });
  // Установка CLI по просьбе человека (`providers.install`): тот же раннер, затем перепроверка последней версии.
  const cliInstaller =
    cliUpdates === undefined
      ? undefined
      : createCliInstaller({
          log,
          onChange: (command) => handle.context.broadcast('providers.changed', { provider: command }),
          cli: cliRun,
          versions: providerVersions,
          updates: cliUpdates,
          ...(options.cliUpdates?.env === undefined ? {} : { env: options.cliUpdates.env }),
        });
  // Остановка хоста убивает идущие установщики и обновления целыми группами.
  handle.context.onShutdown(async () => cliRun.stop());
  handle.context.onShutdown(async () => cliUpdates?.stop());

  const glmCheck = createGlmCheckService(handle.context, options.glmCheck);
  const customCheck = createCustomCheckService(handle.context, options.customCheck);

  const tasksService = createTasksService();
  handle.context.onShutdown(async () => tasksService.close());

  // Профиль CPU по запросу: файлы в `~/.parley/host/diagnostics`; идущая запись на остановке хоста дописывается.
  const profiler = createProfiler({ dir: path.join(paths.dir, 'diagnostics'), log: handle.context.log });
  handle.context.onShutdown(async () => profiler.stop());

  // Платный голос с телефона: открыт, когда на Mac включён «Speak answers» (окно присылает его в `assistant.configure`, ниже)
  // и сохранён ключ OpenAI (его проверяет сам prepare). Лимит минут меняется через `settings.set`.
  const initialConfig = (await loadConfig()).config;
  let speakAnswers = false;
  let voiceDailyMinutes = initialConfig.voiceDailyMinutes;
  // Локальная телеметрия голоса (T6): итоговый расход закрытой сессии перезаписывает прежнюю оценку.
  const voiceTelemetry = createVoiceTelemetry({ db: sideDb, requests: assistantRequests, jobs: assistantJobs, usdPerMinute: () => LIVE_USD_PER_MINUTE });
  // Одна сессия на хост; ключ OpenAI читает live-client из `voice:openai` в момент вызова.
  const voiceSessions = createVoiceSessionService({
    db: sideDb,
    live: createLiveClient(),
    dailyMinutes: () => voiceDailyMinutes,
    onClosed: (voiceSessionId, reason) => {
      try {
        voiceTelemetry.refreshSession(voiceSessionId);
      } catch {
        // телеметрия не мешает закрытию голоса
      }
      handle.context.broadcast('voice.session.closed', { voiceSessionId, reason });
    },
  });
  // Остановка хоста и выключение платного голоса закрывают открытую сессию: звук идёт напрямую в OpenAI и иначе тарифицировался бы до их лимита.
  const closeActiveVoice = async (): Promise<void> => {
    await voiceSessions.stop().catch(() => {});
  };
  handle.context.onShutdown(closeActiveVoice);
  flowEngine = createFlowEngine({
    database: workDb, launches: flowLaunches, sessions: sessionsService, pty: ptyManager, activity: activityService, send,
    ready: createFlowReady({ ready: sessionReady, limits: (provider) => limitsService.get(provider) }),
    readAgent: (stem) => readParleyAgent(stem, agentRunsHome), listAgents: () => listParleyAgents(agentRunsHome),
    async lastReply(ref) {
      const last = (await feedService.snapshot(ref).catch(() => null))?.items.findLast((item) => item.kind === 'text' && item.text.trim() !== '');
      return last?.kind === 'text' ? last.text : null;
    },
    log,
  });
  const handlers = createHostHandlers({
    flowEngine,
    taskGate,
    taskTransitions,
    mcpOAuth,
    agentRestore,
    agentRuns: {
      runs: agentRuns,
      providers: () => loadProviders(),
      ready: agentRunReady,
      activity: {
        db: sideDb,
        dispatch: dispatchStore,
        activityOf: ref => activityService.get(ref)?.activity ?? null,
        heldFor: ref => consentsService.heldFor(ref),
      },
      session: {
        dispatcher: boardDispatcher,
        readiness: sessionModeReady,
        scheduledProblem: sessionScheduleProblem,
      },
      schedules: { store: agentSchedules, rearm: agentScheduler.rearm, runNow: agentScheduler.runNow },
    },
    onMcpServerChanged: (id) => toolsEndpoint.mcpServerChanged(id),
    voice: {
      service: voiceSessions,
      usage: () => dailyBudget(workDb(), voiceDailyMinutes, new Date()),
    },
    roleCatalog,
    backlog: backlogService,
    tasks: tasksService,
    boardDispatch: {
      dispatcher: boardDispatcher, get: (rowId) => dispatchStore.get(rowId), lookupAgent: agentCatalog.lookup,
      log: (line) => log.info(line),
    },
    planEffects,
    autonomousEngine,
    history,
    worksReady,
    providerVersions,
    ...(cliUpdates === undefined ? {} : { cliUpdates }),
    ...(cliUpdateRunner === undefined ? {} : { cliUpdateRunner }),
    ...(cliInstaller === undefined ? {} : { cliInstaller }),
    ownSandbox: () => ownSandboxProblem(ownSandboxGate),
    codexCatalog,
    qwenCatalog,
    opencodeCatalog,
    kimiCatalog,
    opencodeAuth,
    limits: limitsService,
    glmCheck,
    customCheck,
    auth: authService,
    works: worksService,
    activity: activityService,
    pty: ptyManager,
    sessions: sessionsService,
    kimiAuth,
    swarms: swarmsService,
    wake: wakeService,
    consents: consentsService,
    capacityFeed,
    compaction: compactionService,
    worktrees: worktreesService,
    holds: worktreeHolds,
    sweeper: worktreeSweeper,
    feed: feedService,
    processMonitor,
    browserAgent: browserEndpoint,
    send,
    isGuest,
    guestSend,
    kimiAllowRaw: kimiNative.allowRaw,
    humanRequests,
    assistant: assistantService,
    assistantRequests,
    voiceTelemetry,
    assistantJobs: {
      ...assistantJobs,
      ackInline(jobId, rev) {
        const r = assistantJobs.ackInline(jobId, rev);
        if (r.ok) {
          const job = assistantJobs.getJob(jobId);
          if (job) notificationIngest.onInlineDelivered(job);
        }
        return r;
      },
    },
    telegram,
    health,
    profiler,
    log: handle.context.log,
  });
  const runSteps: Handler<'agents.runSteps'> = async ({ runId, afterSeq }) => ({ steps: runJournal.listSteps(runId, afterSeq) });
  handlers.methods['agents.runSteps'] = runSteps;
  Object.assign(handlers.methods, createAgentChangeMethods({
    handlers: () => handlers.methods, host: () => handle.context, schedules: agentSchedules, restore: agentRestore, db: sideDb,
  }));
  const manageAgents = createManageAgents({
    handlers: () => handlers.methods, host: () => handle.context, humanRequests, schedules: agentSchedules, db: sideDb,
    session: (ref) => worksService.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === ref.sessionId),
  });
  // `providers.list` не читает ни параметры, ни запрос: заглушки только для типа обработчика.
  const providersListHandler = handlers.methods['providers.list'];
  if (providersListHandler !== undefined) {
    listProviders = () => providersListHandler({} as never, {} as RequestInfo) as Promise<Result<'providers.list'>>;
  }
  // Запуск с телефона (спека мобильного приложения 4.2): значение `remoteCreate` держится здесь и меняется только через
  // `settings.set`. Смена закрывает соединения клиентов `remote`: мост переподключится и получит новый `hello.methods`.
  let remoteCreate = (await loadConfig()).config.remoteCreate;
  const settingsSetHandler = handlers.methods['settings.set'];
  if (settingsSetHandler !== undefined) {
    handlers.methods['settings.set'] = async (params, request) => {
      const result = (await settingsSetHandler(params, request)) as Result<'settings.set'>;
      if (result.config.remoteCreate !== remoteCreate) {
        remoteCreate = result.config.remoteCreate;
        for (const client of handle.context.clients()) if (client.role === 'remote') client.close();
      }
      voiceDailyMinutes = result.config.voiceDailyMinutes;
      // Флаг автономии меняется без перезапуска: сервис применяет новое значение сразу и переиздаёт состояние.
      void assistantService.refreshAutonomy(result.config.assistantAutonomy);
      return result;
    };
  }
  // «Speak answers» с Mac меняет `hello.methods` моста: выключение рвёт идущий голос, клиентов `remote` закрываем в обе стороны.
  const assistantConfigureHandler = handlers.methods['assistant.configure'];
  if (assistantConfigureHandler !== undefined) {
    handlers.methods['assistant.configure'] = async (params, request) => {
      const result = await assistantConfigureHandler(params, request);
      const speak = (params as { speak?: boolean }).speak === true;
      if (speak !== speakAnswers) {
        speakAnswers = speak;
        if (!speak) void closeActiveVoice();
        for (const client of handle.context.clients()) if (client.role === 'remote') client.close();
      }
      return result;
    };
  }
  health.start();
  handle.context.onShutdown(async () => health.stop());
  // Нечитаемая база остаётся в прежнем режиме диагностики: гостевые маршруты нельзя загружать или выдавать.
  const guestAccess = migration.unreadable === null ? createGuestAccess({ preview: guestPreview, sessions: sessionsService, lifecycle: guestLifecycle,
    agent: ref => guestAgentStatus(guestRuntime.agentStatus?.(ref), isTrustedGuest(ref), ptyManager.get(ref) !== undefined), recoveryReady: () => guestRecoveryReady, recoveryPending: () => guestRecoveryPending, ...(options.guestPreparedFixture === undefined ? { conversation: guestConversation } : { verifyPreparedFixture: options.guestPreparedFixture.verify }), home: options.home ?? parleyHome(), audit: (outcome, admissionId) => handle.context.log.info('guest access', { outcome, admissionId, time: Date.now() }) }) : undefined;
  if (guestAccess) {
    guestAccessRef.current = guestAccess;
    handle.context.onShutdown(async () => guestAccess.stop());
  }
  if (migration.unreadable === null) linkConversation = createLinkConversation({
    feed: feedService,
    pty: ptyManager,
    activity: activityService,
    send,
    compacting: ref => compactionService?.holds(ref) === true,
    launch: async ref => {
      await worksReady;
      return sessionsService.launch(ref, 'resume');
    },
    starting: ref => sessionsService.starting(ref) || storedSession(ref, session => session.queued != null) === true,
    secrets: async ref => {
      const ids = storedSession(ref, conversationProviders);
      if (ids === undefined) throw new Error('unknown session');
      // The running process may hold a key changed since, and always holds the tokens made for it.
      return [...await conversationKeys(ids, await loadProviders(), secretOf), ...sessionsService.launchSecrets(ref)];
    },
    accessEpoch: () => remoteAccessEpoch(options.home ?? parleyHome()),
    session: promptSession,
    log: handle.context.log,
  });
  const linkAccess = linkConversation ? createLinkAccess({ home: options.home ?? parleyHome(), conversation: linkConversation,
    audit: (outcome, linkId) => handle.context.log.info('session link', { outcome, linkId }) }) : undefined;
  if (linkAccess) handle.context.onShutdown(async () => linkAccess.stop());
  const server = createHostServer({
    ...(guestAccess ? { guestAccess } : {}),
    ...(linkAccess ? { linkAccess } : {}),
    context: handle.context,
    token,
    helloTimeoutMs,
    methodHandlers: handlers.methods,
    notificationHandlers: handlers.notifications,
    phoneVoice: () => speakAnswers,
    remoteLaunch: {
      enabled: () => remoteCreate,
      workOpen: (projectPath, workId) => {
        const entry = worksService.entry(projectPath, workId);
        return entry !== undefined && entry.map.work.status !== 'archived';
      },
      roomAutonomous: (projectPath, workId, roomId) =>
        worksService.entry(projectPath, workId)?.map.rooms.find((room) => room.id === roomId)?.mode === 'autonomous',
      projectKnown: (projectPath) => worksService.snapshot().entries.some((entry) => entry.projectPath === projectPath),
      workKnown: (projectPath, workId) => worksService.entry(projectPath, workId) !== undefined,
      sessionKnown: (projectPath, workId, sessionId) => {
        const entry = worksService.entry(projectPath, workId);
        return entry !== undefined && entry.map.work.status !== 'archived' && entry.map.sessions.some((session) => session.id === sessionId);
      },
      // Свежая карта, не снимок: телефон шлёт вызов по своему, возможно устаревшему, снимку (критик A37a M1).
      sessionState: async (projectPath, workId, sessionId) => {
        if (worksService.entry(projectPath, workId) === undefined) return null;
        const map = await readMap(projectPath, workId).catch(() => null);
        const session = map?.sessions.find((entry) => entry.id === sessionId);
        if (!map || !session) return null;
        const live = sessionsService.live({ projectPath, workId, sessionId }) === true;
        const engine = session.workspace !== undefined && session.workspace !== null;
        return { workArchived: map.work.status === 'archived', lifecycle: session.lifecycle, live, engine };
      },
      // Свежая карта, не снимок (правки 21): комната могла уйти в автономный прогон или работа — в архив после снимка.
      roomState: async (projectPath, workId, roomId) => {
        if (worksService.entry(projectPath, workId) === undefined) return null;
        const map = await readMap(projectPath, workId).catch(() => null);
        const room = map?.rooms.find((entry) => entry.id === roomId);
        if (!map || !room) return null;
        const signs = autonomousRun(map, room);
        return { workArchived: map.work.status === 'archived', autonomous: signs.mode || signs.engineMember || signs.livePlan };
      },
      // Свежая карта, не снимок (b-023): `rooms.create` уводит участников из прежних комнат (`leaveOtherRooms`), и сессию
      // прогона телефон оттуда не забирает. Участник в прогоне — незакрытая сессия движка или участник комнаты прогона.
      // Архивная комната одним режимом не держит: прогон в ней кончился, если нет живой сессии движка и живого плана.
      membersState: async (projectPath, workId, members) => {
        if (worksService.entry(projectPath, workId) === undefined) return null;
        const map = await readMap(projectPath, workId).catch(() => null);
        if (!map) return null;
        const inRun = (id: string): boolean => {
          const session = map.sessions.find((entry) => entry.id === id);
          if (session !== undefined && session.lifecycle !== 'closed' && session.workspace != null) return true;
          return map.rooms.some((room) => {
            if (!room.members.includes(id)) return false;
            const signs = autonomousRun(map, room);
            return signs.engineMember || signs.livePlan || (signs.mode && room.archivedAt == null);
          });
        };
        return { workArchived: map.work.status === 'archived', autonomous: members.some(inRun) };
      },
      // Тем же путём, что окно (`NewWorkComposer`): `trust.check`, и только без записи — `trust.grant` в тот же `trust.json`.
      // Готовая запись не переписывается: кто доверил папку первым, остаётся в `by`.
      trustFolder: async (projectPath) => {
        if (!(await isTrusted(projectPath, parleyHome()))) await grantTrust(projectPath, 'phone', parleyHome());
      },
    },
    // Активность хост шлёт только при изменении, а живёт дольше окна: окно,
    // перезапущенное при живом хосте, до следующего события считало бы
    // ждущую разрешения сессию `idle` — в `blocked` она событий больше не шлёт.
    // Поэтому новому клиенту сразу после ответа на `hello` — повтор текущей.
    registerClient: (client) => {
      handle.addClient(client);
      for (const data of activityService.current()) client.send({ event: 'activity.changed', data });
      // Карты, не переехавшие в базу на старте: клиентов в тот момент ещё не было, поэтому уведомление повторяется каждому
      // подключившемуся (оно уходит ему, а не всем, чтобы переподключение одного окна не заливало остальные).
      for (const data of startupNotices) client.send({ event: 'host.notice', data });
    },
    // Ушедший клиент снимается и с подписок ленты: иначе его `Client` жил бы в них до следующей дельты.
    unregisterClient: (client) => {
      handle.removeClient(client);
      feedService.dropClient(client);
      browserEndpoint.dropClient(client);
      handlers.dropClient(client);
      backlogService.removeClient(client.id);
      tasksService.removeClient(client.id);
    },
  });

  // Все соединения, в том числе не прошедшие `hello`: на остановке не закрывшиеся сами уничтожаются.
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  // 5. `listen`, затем сокет переводится на 0600 (изначально его создаёт `listen`).
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, resolve);
    });
  } catch (error) {
    // Не поднялся — замок не держится до выхода процесса (в тестах процесс один на много хостов).
    idleWatcher.stop();
    health.stop();
    await releasePidLock(paths.pid);
    restoreHomeEnv(previousHomes);
    throw error;
  }
  await chmod(paths.socket, 0o600);

  // 5а. Приёмник хуков ленты — до запуска сессий. Не поднялся — хост живёт без ленты: сессии
  //     запускаются без HTTP-хуков (`hookServer.url()` — null), окно показывает терминал.
  await hookServer.listen().catch((error: unknown) => {
    log.error('приёмник хуков ленты не поднялся', { error: String(error) });
  });

  // 6. pid-файл — уже замок из шага 3.

  // 7. Таймер простоя: ни клиентов, ни занятых ключей — отсчёт стартует сразу.
  idleWatcher.notify(true);

  // OpenCode backstop (spec 2026-11-12, 4.2 "Host dies first"): before any session can be resumed, the groups of
  // lifelines a previous host left alive are killed. Only pids with the recorded start time; no environment is read.
  await opencodeSupervisor.sweep().catch((error: unknown) => {
    log.error('opencode run file was not swept', { error: String(error) });
  });

  const startFailure = await worksService.start().then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  // Прежний индекс, который не разобрался, — тот же отказ первого чтения, что и раньше: переезд карт его не пропускает, а
  // пустая таблица иначе сошла бы за «работ нет» и окно не показало бы причину (`works-unreadable`).
  const worksFailure = migration.unreadable ?? startFailure;
  if (worksFailure === null) {
    await flowLaunches.recover().catch((error: unknown) => log.error('прерванные запуски этапов не записались', { error: String(error) }));
    if (options.guestPreparedFixture === undefined) {
      let recovered = true;
      try { await recoverPreparedGuestSessions(worksService.snapshot().entries); }
      catch (error) {
        recovered = false;
        log.error('guest preparation recovery incomplete; copies retained', { error: String(error) });
      }
      try {
        await guestPreview.recover(worksService.snapshot().entries.flatMap(entry => entry.map.sessions.flatMap(session => {
          const ref = findGuestSession({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id });
          return ref ? [ref] : [];
        })));
      } catch (error) {
        recovered = false;
        log.error('guest preview recovery incomplete; access remains closed', { error: String(error) });
      }
      // A broken copy must not keep the other guest grants from being revoked.
      try {
        await guestLifecycle.recover();
      }
      catch (error) {
        recovered = false;
        log.error('guest recovery incomplete; access remains closed', { error: String(error) });
      }
      guestRecoveryReady = recovered;
      guestRecoveryPending = false;
    }
    // Журналы хуков спящих и закрытых сессий сжимаются здесь: сверка живости прошла, а читателей журнала (список
    // прерванных ниже, служба активности и будильник позже) ещё нет — позиции их массивов события не сдвинутся. Срок
    // ограничен `JOURNAL_ROTATE_BUDGET_MS`, остаток доберётся следующий старт.
    const trimmed = await rotateWorkJournals(worksService.snapshot().entries).catch(() => ({ rotated: 0, freedBytes: 0 }));
    if (trimmed.rotated > 0) log.info('журналы хуков сжаты', trimmed);
    // Сверка живости уже прошла на первом чтении работ: те, чей журнал оборван
    // посреди хода, прерваны падением прошлого хоста (спека 10).
    await sessionsService.collectInterrupted().catch((error: unknown) => {
      log.error('список прерванных сессий не собрался', { error: String(error) });
    });
    // Замена агента, оборванная прежним хостом: `switching` в карте снимается до того, как будильник начнёт будить.
    await sessionsService.clearStaleSwitches().catch((error: unknown) => {
      log.error('оборванные замены агента не снялись', { error: String(error) });
    });
    // После сбора прерванных, а не сразу после чтения: sessions.interrupted тоже ждёт этих ворот
    // (раунд lane-r4, п. 4) — иначе окно на старте получало пустой список и баннера не было.
    markWorksReady();
    // Расписания агентов — после очереди (`recover()` выше уже закрыл записи прошлого хоста) и после удачного чтения работ: раньше первый
    // запуск не нашёл бы проект. Хост, не прочитавший свои работы, запусков без человека не начинает (ветка ниже).
    // Сбой старта хост не останавливает: расписания не пойдут, остальное работает.
    try {
      agentScheduler.start();
    } catch (error) {
      log.warn('agent scheduler: start failed', { error: String(error) });
    }
    // Копии файлов задач, которые прежний хост не довёл до создания.
    await dropUnfinishedCopies(workDb()).catch((error: unknown) => log.warn('unfinished task files were not removed', { error: String(error) }));
    // Диспетчер доски: догонка простоя и разбор `starting` прошлого хоста, потом тик и признаки жизни. Сбой хост не останавливает.
    try {
      await boardDispatcher.recover();
    } catch (error) {
      log.warn('board dispatcher: recovery failed', { error: String(error) });
    }
    try {
      boardDispatcher.start();
      unwireBoardSigns = wireSigns({ activity: activityService, dispatcher: boardDispatcher, watched: () => boardDispatcher.watched() });
    } catch (error) {
      log.warn('board dispatcher: start failed', { error: String(error) });
    }
  } else {
    guestRecoveryPending = false;
    // Первое чтение отказало (битый works-index.json — спека 10, «Карта повреждена»): сбой не
    // фатален — хост остаётся, отказывается от снимка и показывает ошибку, а не падает в цикл
    // перезапусков окна. Снимок замораживается пустым (наблюдатели закрыты): ответ методов снимка
    // один и тот же до перезапуска хоста, окно не получит works.changed, противоречащий отказу.
    log.error('первое чтение работ не удалось', { error: worksFailure });
    log.warn('расписания агентов не запущены: работы не прочитаны');
    await worksService.stop();
    failWorksReady(
      new HostError('internal', hostText('workspacesReadFailed', { worksFailure }), {
        reason: HOST_ERROR_REASONS.worksUnreadable,
      }),
    );
  }
  // Напоминания — после ворот работ и приёмника хуков: раньше ход помощника упёрся бы в «хоста ещё нет».
  reminders.start((reminder, late) => reminderTarget.onReminder(reminder, late));
  // Сбой канала не должен останавливать хост.
  await telegram.start().catch((error: unknown) => {
    log.error('telegram не запустился', { error: String(error) });
  });
  // До активности: сверка эпизодов с картой идёт по первому изменению каждой сессии (спека застрявших 4.4), а оно
  // приходит из самого `activityService.start()`.
  stuckService.start();
  silentEndings.start();
  // Состояние входа аккаунтов (К5): в фоне, `providers.changed` придёт, когда ответы CLI будут разобраны.
  void authService.refreshAll();
  await activityService.start();
  if (worksFailure === null) flowEngine.start();
  planEffects.start();
  autonomousEngine.start();
  swarmsService.start();
  history.start();
  // Датчик начинает читать раньше будильника и сна, очередь стартует после них: уже первый проход насоса может и
  // перепроверить письма (будильник), и усыпить простаивающего ради слота (сон).
  pressureSensor.start();
  wakeService.start();
  autoSleepService.start();
  worktreeSweeper.start();
  // Очередь собирается из карт работ, прочитанных выше: запуски, что ждали слота до перезапуска хоста, продолжаются.
  capacityService.start();
  capacityFeed.start();
  // Первое чтение лимитов — после чтения работ: файлы сессий ищутся по их картам. Окно, подключившееся
  // раньше, получит лимиты событием.
  await limitsService.start();
  // Messages of session links left waiting: everything that resumes and types is up by now.
  if (worksFailure === null) linkConversation?.start();

  // 8. SIGTERM/SIGINT — обычная остановка.
  const onSignal = (): void => {
    void runShutdown('signal');
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  async function runShutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    idleWatcher.stop();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);

    let dbClosed = false;
    const closeDb = (): void => {
      if (dbClosed) return;
      dbClosed = true;
      try {
        closeWorkDb();
      } catch (error) {
        log.error('база работ не закрылась', { error: String(error) });
      }
    };
    // После общего срока шаги в фоне новых хуков не начинают.
    let abandoned = false;
    const steps = async (): Promise<void> => {
      for (const [index, hook] of shutdownHooks.entries()) {
        if (abandoned) return;
        // Хуки останавливают сессии по очереди, не параллельно — await в цикле намеренный.
        try {
          const outcome = await withDeadline(
            (async () => hook())(),
            shutdownHookMs,
          );
          if (outcome === 'timeout') log.warn('shutdown hook timed out', { hook: index, ms: shutdownHookMs });
        } catch (error) {
          log.error('хук остановки упал', { error: String(error) });
        }
      }
      if (abandoned) return;
      // База работ — после всех хуков, службу работ (опрос базы) в их числе: журнал WAL сводится в файл базы здесь, а не
      // восстанавливается следующим стартом (спека хранилища 6.1).
      closeDb();

      // `server.close()` дожидается закрытия всех соединений — без явного
      // разрыва клиенты, которые сами не отключились, повесили бы остановку.
      for (const client of handle.context.clients()) client.close();
      await withDeadline(new Promise<void>((resolve) => server.close(() => resolve())), CLIENT_CLOSE_GRACE_MS);
      for (const socket of sockets) socket.destroy();
    };
    const outcome = await withDeadline(steps(), shutdownTotalMs).catch((error: unknown) => {
      log.error('остановка хоста упала', { error: String(error) });
      return 'done' as const;
    });
    if (outcome === 'timeout') {
      abandoned = true;
      log.error('shutdown deadline exceeded', { ms: shutdownTotalMs });
      for (const socket of sockets) socket.destroy();
      // steps() брошен вместе с server.close(): без этого сервер слушает уже снятый сокет.
      server.close();
      closeDb();
    }
    // Замок — последним: пока он держится, новый хост не стартует и не застанет сокет и токен
    // уходящего (lane-r4).
    await Promise.all([paths.socket, paths.token].map((file) => rm(file, { force: true })));
    await releasePidLock(paths.pid);
    restoreHomeEnv(previousHomes);
    log.info('хост остановлен', { reason });
    resolveClosed(reason);
  }

  log.info('хост запущен', { pid: process.pid, version: hostVersion });

  return { paths, context: handle.context, closed };
}

/**
 * Признаки автономного прогона комнаты (правило 20.3, критик A41a M1) по отдельности: режим комнаты; незакрытый участник —
 * сессия движка (`workspace`), которую `archiveHumanRoom` с `stopSessions` усыпил бы мимо `remoteSessionGate`; живой
 * автономный план комнаты — `active` или `completing`, либо с неисполненной операцией (`intended`): `deleteRoom` унёс бы
 * его вместе с комнатой. Предложенный, завершённый и отменённый план без операций прогоном не считается. Меню комнаты
 * (`roomState`) берёт любой из трёх; участники новой комнаты (`membersState`) у архивной комнаты режим не считают.
 */
function autonomousRun(map: WorkMap, room: Room): { mode: boolean; engineMember: boolean; livePlan: boolean } {
  const engineMember = room.members.some((id) => {
    const member = map.sessions.find((entry) => entry.id === id);
    return member !== undefined && member.lifecycle !== 'closed' && member.workspace != null;
  });
  const livePlan = (map.plans ?? []).some(
    (plan) =>
      plan.roomId === room.id &&
      plan.mode === 'autonomous' &&
      (plan.status === 'active' ||
        plan.status === 'completing' ||
        (plan.autonomous?.ops ?? []).some((op) => op.state === 'intended')),
  );
  return { mode: room.mode === 'autonomous', engineMember, livePlan };
}

/**
 * Перенос `<проект>/.harnas` → `<проект>/.parley` у проектов из индекса работ (R6, `migrateProjects` в core):
 * только когда у работ проекта нет живого процесса и блокировки записи и git не отслеживает прежний каталог,
 * иначе проект остаётся при нём и перенос пробуется на следующем старте. Сбой переноса хост не останавливает:
 * читатели знают оба имени.
 */
async function moveProjectStateDirs(log: Log): Promise<ProjectMigration[]> {
  try {
    const migrations = await migrateProjects();
    for (const { projectPath, ...result } of migrations) {
      if (result.status === 'moved') {
        log.info('каталог состояния проекта перенесён', { projectPath, from: result.from, to: result.to });
      } else if (result.reason !== 'no-legacy') {
        // Живая сессия и блокировка — обычное дело (перенос позже), закоммиченный `.harnas` — выбор человека
        // (каталог остаётся, пока он его отслеживает); остальное человеку стоит увидеть.
        const expected = result.reason === 'live-session' || result.reason === 'locked' || result.reason === 'tracked';
        log[expected ? 'info' : 'warn']('каталог состояния проекта не перенесён', { projectPath, ...result });
      }
    }
    return migrations;
  } catch (error) {
    log.error('перенос каталогов состояния проектов не выполнен', { error: String(error) });
    return [];
  }
}

/**
 * Первый старт на данных прежней сборки, три шага строго по порядку (спека хранилища 6.6): (1) каталоги состояния на
 * уровне файлов, (2) карты `map.json` → база (`migrateMapsToDb`), (3) пути артефактов в картах переехавших проектов:
 * они правятся через `updateMap`, и строки работ к этому моменту должны быть в базе. Сбой одного шага остальные не
 * останавливает и хост не роняет: что не переехало, остаётся в прежних файлах, и следующий старт пробует снова.
 * Возвращает карты, которые не переехали (окно узнает о них уведомлением), и причину, если сам переезд не смог начаться:
 * тогда первое чтение работ считается отказавшим (`works-unreadable`).
 */
async function migrateStorage(log: Log): Promise<{
  /** Работы, что остались в файле: не вышло (`failed`) или заняты процессом прежней сборки (`skipped`) — окну нужны обе. */
  unmoved: Array<{ projectPath: string; workId: string; reason: string }>;
  unreadable: string | null;
}> {
  const moved = await moveProjectStateDirs(log);
  let unmoved: Array<{ projectPath: string; workId: string; reason: string }> = [];
  let unreadable: string | null = null;
  try {
    const result = await migrateMapsToDb({ log: (line) => log.info(line) });
    unmoved = [
      ...result.failed,
      ...result.skipped.map(({ projectPath, workId }) => ({
        projectPath,
        workId,
        reason: 'busy: map.lock is held by a running process',
      })),
    ];
  } catch (error) {
    // Прежний индекс не разобрался (или база не читается): карт не назвать, и список работ пуст не потому, что работ нет.
    unreadable = error instanceof Error ? error.message : String(error);
    log.error('переезд карт в базу не выполнен', { error: unreadable });
  }
  await rewriteArtifactRefs(moved).catch((error: unknown) => {
    log.error('пути артефактов в переехавших каталогах не поправлены', { error: String(error) });
  });
  return { unmoved, unreadable };
}

/**
 * Замок единственности хоста — файл `host.pid` (раунд lane-r4): первая строка — pid держателя,
 * вторая — время старта его процесса по ОС (раунд lane-r5; пусто, если ОС его не сообщила).
 * Создаётся ссылкой на уже записанный временный файл: `link` атомарен и падает на существующем,
 * так что читатель никогда не видит пустой замок и не примет его за осколок. true — замок наш.
 *
 * Занят живым держателем — отказ, ничего не удаляется (что считается живым — `isStaleHostLock` в core).
 * Осколок переименовывается в свой файл, и если в нём оказался не тот текст, что проверяли
 * (соседний старт успел снять осколок и взять замок), замок возвращается на место — чужой
 * живой замок не удаляется. Не вернулся (замок успел занять третий претендент) — отказ с
 * причиной в журнале, а унесённая копия замка соседа остаётся на диске: стирать единственный след
 * чужого живого замка нельзя (fix-lane-post, п. 1).
 */
async function acquirePidLock(lockPath: string, log: Log): Promise<boolean> {
  const own = String(process.pid);
  const temp = `${lockPath}.${own}.${randomBytes(4).toString('hex')}`;
  await writeFile(temp, `${own}\n${(await processStartedAt(process.pid)) ?? ''}\n`, { mode: 0o600 });
  await chmod(temp, 0o600);
  try {
    // Два круга: осколок снят — повтор; второй занятый круг значит соседа, успевшего раньше.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await link(temp, lockPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const held = await readHostLock(lockPath);
      if (held === null) continue; // замок сняли между link и чтением
      if (!(await isStaleHostLock(held))) return false;
      const stale = `${lockPath}.stale.${own}`;
      try {
        await rename(lockPath, stale);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const moved = await readHostLock(stale);
      if (moved !== null && moved.text !== held.text) {
        // Унесли живой замок соседа — вернуть.
        try {
          await link(stale, lockPath);
        } catch (error) {
          log.error('замок соседа не возвращён: старт отказан', {
            lock: lockPath,
            stale,
            neighbour: moved.text,
            code: (error as NodeJS.ErrnoException).code ?? String(error),
          });
          return false;
        }
        await rm(stale, { force: true });
        return false;
      }
      await rm(stale, { force: true });
    }
    return false;
  } finally {
    await rm(temp, { force: true });
  }
}

async function holdsPidLock(lockPath: string): Promise<boolean> {
  const held = await readHostLock(lockPath).catch(() => null);
  return held !== null && parseHostLock(held.text).pid === process.pid;
}

/** Снимает замок, только если он наш: чужой (новый хост уже взял) не трогается. */
async function releasePidLock(lockPath: string): Promise<void> {
  if (await holdsPidLock(lockPath)) await rm(lockPath, { force: true });
}

/** Имена дома в окружении — новое и прежнее. */
const HOME_ENV_NAMES = Object.keys(bothEnv({ HOME: '' }));

/** Значения обоих имён дома как они были до `startHost`. */
function homeEnvOf(env: NodeJS.ProcessEnv): Array<[string, string | undefined]> {
  return HOME_ENV_NAMES.map((name) => [name, env[name]]);
}

/** Возвращает `PARLEY_HOME` и `HARNAS_HOME` к тому, чем они были до `startHost` (см. там же). */
function restoreHomeEnv(previous: ReadonlyArray<[string, string | undefined]>): void {
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
