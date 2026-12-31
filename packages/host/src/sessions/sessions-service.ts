/**
 * Создание, запуск, остановка и удаление сессий — план, кусок 1.7.
 *
 * `launch()` — общая точка входа что для интерактивного запуска
 * (`sessions.create`/`sessions.resume`), что для подъёма письмом: план
 * команды строит core (`planLaunch`/`planResume`/`planNew`), а хост только
 * находит бинарь, собирает окружение и заводит PTY. Канал звонка здесь всегда
 * выключен (`{ channel: false }`) — хост про него ничего не знает (спека 4.2).
 *
 * Две оси (кусок 3.4): «Остановить» усыпляет (`sleeping` — письмо поднимет),
 * «Закрыть» закрывает насовсем (`closed`). Закрытую не поднимает ни письмо, ни
 * ручной `resume`, а живой PTY закрытой в карте сессии хост гасит сам.
 */

import { hostText, type HostText } from '../host-text.js';
import { scheduledClaudeMcpServers, scheduledLaunchTrust, scheduledSessionProblem } from '../parley-agents/scheduled-session.js';
import { assertOwnRun, ownCopyBlockText, ownLoginProblemText, ownProjectFileText, ownSandboxText } from '../parley-agents/agent-modes.js';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { GrokJournalSessions } from '../grok/journal-session.js';
import { grokProfilePath, prepareGrokTerminal, type NativeGrokTerminal } from '../grok/native-terminal.js';
import type { GrokRuntimeState, GrokSessions } from '../grok/sessions.js';
import {
  addSystemMessage,
  AGENT_TOKEN_ENV,
  findGuestSession,
  createGuestStore,
  ownSandboxRunService,
  appendAgentBinding,
  applyAgentSwitch,
  attachedFiles,
  BRANCH_PREFIX,
  currentSegmentUsage,
  attemptKindFor,
  collectHandover,
  freezeUsage,
  isRoomArchived,
  isKimiPermissionMode,
  launchClassOf,
  liveLead,
  mergeQueued,
  PARLEY,
  parleyNote,
  providerLabel,
  switchBlockers,
  unreadLetters,
  type AgentBinding,
  type LaunchClass,
  type LetterTx,
  type NewSession,
  type LimitAlternative,
  type MachineTicket,
  type ProviderLimits,
  type QueueReason,
  type KimiPermissionMode,
  type WorkMap,
  limitsFromConfig,
  prepareSessionRole,
  roleId,
  roleChangeOnSwitch,
  roleFromId,
  sessionRole,
  sessionRoleCatalog,
  type RoleChange,
  type SessionRole,
  type WorkSession,
  type RoleCatalog,
  baseBranchOf,
  captureWorks,
  createNewSession,
  createPendingSession,
  createWork,
  UNTITLED_WORK,
  createWorktree,
  checkProjectConnectivity,
  checkoutGitDir,
  ensureParleyMd,
  deleteSession,
  DirtyWorktreeError,
  discardWorktree,
  effortsFor,
  finishExited,
  findRunnerBinary,
  GitStateError,
  grokSubscriptionEnv,
  probeGrokCli,
  InvalidRevisionError,
  CODEX_AUTO_MIN_VERSION,
  codexFeedSupported,
  codexHooksWanted,
  feedSupported,
  isGitRepo,
  isTrusted,
  loadConfig,
  loadProviders,
  resolveSharedProjectContext,
  mcpConfig,
  byFamily,
  providerFamily,
  type ProviderFamily,
  isClaudeCode,
  isAccountRecord,
  isManagedEntry,
  managedRecord,
  ownsHookToken,
  MapLockTimeoutError,
  providerReadiness,
  providerReadinessError,
  prepareCustomProviderDir,
  readCustomProviders,
  mirrorProjectTrust,
  syncApiKeyApproval,
  claudeConfigDirFor,
  userClaudeConfigDir,
  userClaudeJsonPath,
  readClaudeToken,
  readSecret,
  readParleyAgent,
  isEngineSession,
  isOwnSession,
  isGuestSession,
  claudeTokenAdapter,
  ownRunBlock,
  ownCopyKind,
  ownCopyEnv,
  OwnLoginError,
  OwnProjectFileError,
  ownSandboxAdapter,
  noteCreation,
  openEvents,
  planLaunch,
  planNew,
  planResume,
  plannedWorktree,
  processStartedAt,
  checkSession,
  querySpawnLimits,
  validateSpawnBudget,
  SpawnBudgetError,
  readMap,
  recentCreations,
  releaseEndedRuns,
  reserveAttempt,
  roomOfSession,
  ResourceDeniedError,
  sessionMention,
  sessionTag,
  settleAttempt,
  setResult,
  startSession, startTaskSegments, endTaskSegments,
  OPENCODE_PASSWORD_ENV,
  OPENCODE_SERVER_URL_SLOT,
  swarmOfSession,
  SYSTEM,
  describeSeed,
  transitionSession,
  trustKey,
  updateMap,
  workDb,
  workPaths,
  writeBrief,
  writeLettersAsync,
  isTrustedGuest,
  type CodexWriteApprovals,
  type EffortLevel,
  type OwnCliAdapter,
  type ParleyConfig,
  type LaunchPlan,
  type SpawnLimits,
  type ProviderEntry,
  type UsageSummary,
} from '@parley/core';
import { HOST_ERROR_REASONS, refKey } from '@parley/protocol';
import type { KimiControl, Params, Result, SessionRef } from '@parley/protocol';
import type { ActivityService, SessionLive } from '../activity/activity-service.js';
import type { ConsentsService } from '../consents/consents-service.js';
import type { ProjectMcp } from '../consents/project-mcp.js';
import type { HostContext } from '../context.js';
import { HostError } from '../errors.js';
import { FlowStartRefused, isFlowSession, refuseFlowSession, type FlowAdmission, type FlowGate } from '../flow/launch.js';
import { serialized } from '../methods/custom-providers.js';
import { createCodexToolsProbe, type CodexToolsProbe } from '../own-sandbox/codex-tools.js';
import { cliErrorLine, OWN_FIRST_TURN_MS, OWN_OUTPUT_TAIL, type OwnRunFault } from '../own-sandbox/run-fault.js';
import {
  dropPreparedRun, OWN_SANDBOX_DEFAULT_GATE, ownSandboxProblem, ownSandboxRunId, parleyCodeRoots, prepareOwnSandboxRun,
  type OwnSandboxGate, type OwnSandboxRun, type OwnSandboxRunInput,
} from '../own-sandbox/run.js';
import { STATE_HOME_DIR } from '../agents-copy/own-copy.js';
import { carryOwnFeed, KIMI_OWN_SESSIONS } from '../own-sandbox/feed-root.js';
import type { HeldLogins } from '../own-sandbox/held-login.js';
import { watchKimiRun, type KimiRunWatch } from '../own-sandbox/kimi-run.js';
import { NO_TOOLS, qwenExitFault, qwenWaitFault } from '../own-sandbox/qwen-run.js';
import type { FirstTurnGate } from '../hooks/first-turn-hold.js';
import type { KimiWireEvent } from '../kimi/native-wire.js';
import type { HookServer } from '../hooks/hook-server.js';
import type { OpencodeBridge } from '../opencode/events.js';
import type { OpencodeSupervisor } from '../opencode/server.js';
import { createOpencodeSession } from '../opencode/create-session.js';
import { KIMI_BOOTSTRAP_INTERRUPTED, type KimiBootstrapOwner, type KimiNativeBinding, type KimiNativeSessions } from '../kimi/native-session.js';
import { createKimiUnloadRecovery } from '../kimi/unload-recovery.js';
import { prepareKimiRegistration } from '../kimi/registration.js';
import { prepareKimiLeanHome } from '../kimi/lean-home.js';
import { discoverGrok, readOpenCode } from '../mcp-discovery/index.js';
import { kimiHome, kimiTerminalEnv } from '../providers/kimi-env.js';
import type { ProviderVersions } from '../providers/versions.js';
import type { PtyHandle, PtyManager } from '../pty/pty-manager.js';
import type { WorksService, WorksView } from '../works/works-service.js';
import { createDepsSeeder, type DepsSeeder } from '../worktrees/deps-seed.js';
import { gitFailure } from '../worktrees/worktrees-service.js';
import { checkPlanStep, type CheckedPlanStep, type PlanStepTarget } from './plan-step.js';
import { createStepTimer } from '../timing.js';
import { packetGate } from '../hooks/packet-endpoint.js';
import { admitSwarmSession, swarmBudgetRefusal, swarmMemberRefusal } from '../swarms/spawn.js';
import type { SwarmSpawn } from '../swarms/spawn.js';
import { createSkillInstaller } from './agent-skills.js';
import { findInterrupted } from './interrupted.js';
import { createGuestSession, guestAvailability, guestRole, guestUnavailable, restartGuestSession, resumeGuestSession, verifyGuestSession, type GuestSessionRuntime } from '../guest/session.js';
import { guestCopyPath } from '../guest/lifecycle.js';
import { trustedSecrets, writeTrustedSecrets } from '../guest/trusted-secrets.js';
import { trustedAnswerSource } from '../guest/trusted-runtime.js';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import type { GuestSessionRef } from '@parley/core';
import type { GuestSessionChoice, GuestSessionCreate, GuestSessionAvailability } from '@parley/protocol';
import { resolveModelChoice } from './model-choice.js';
import { LOOPBACK_KEY_PLACEHOLDER, providerLaunchEnv } from './provider-env.js';
import { copyTranscript, discardCopy, hasConversation, isClaudeAccount, removeForkCopy, type CarriedTranscript } from './transcript-carry.js';

export interface CreateSessionInput {
  projectPath: string;
  workId: string | null;
  provider: string;
  label: string;
  task: string;
  parent: string | null;
  /** Authenticated caller requesting an ordinary workspace peer. */
  requestedBy?: string;
  /**
   * Только для движка и доски (`launchBy: 'board'`): create_session канала агента этот флаг не передаёт. Резерв запуска при
   * создании не берётся — его берёт последующий `launch()`.
   */
  deferLaunch?: boolean;
  /**
   * Сессию заводит диспетчер доски (спека запуска рецепта, раздел 3; спека диспетчера, Р11): класс запуска `agent`, пороги
   * и резерв как у сессии агента с актором `board`, без проверок вызывающего и роя, без `createdBy`, всегда
   * `origin: 'board'`. Вместе с `requestedBy` — отказ. Маршруты агента и метод окна поле не передают.
   */
  launchBy?: 'board';
  /**
   * Запуск шага плана сессии `owner`: она становится `createdBy`, проверка `checkPlanStep` идёт в записи самой сессии.
   * Пустые `label` и `task` берутся из шага. Человек не называет `requestedBy`, и лимиты агентов не тратятся.
   */
  planStep?: PlanStepTarget;
  /** Internal board dispatcher input. Public create routes never set this field. */
  scheduledAgent?: true;
  /**
   * Сессия создаётся участником роя (спека роя v1, 4): королева нового роя или трутень/проверяющий в рой королевы-
   * вызывающего. Только путь роя (`/agent/swarms`, `swarms.create`) ставит поле, `/agent/sessions` его не принимает.
   * Для `create` `task` — задача роя (`objective`), для `add` — срез; хост дописывает свой шаблон (`swarms/briefs.ts`).
   */
  swarm?: SwarmSpawn;
  role?: SessionRole | null;
  agent?: string;
  /** Своя рабочая копия git — план пишется сразу, каталог заводит `launch()` (спека 8.1). */
  worktree?: boolean;
  /** Точный коммит, от которого отвести worktree, вместо текущей ветки проекта. Только для движка и доски. */
  worktreeBase?: string;
  workspace?: WorkSession['workspace'];
  /**
   * Модель и усилие из диалога запуска (дизайн комнат, 3.2; спека нормалайзера, 5.3). Пару проверяет
   * `resolveModelChoice`: вне каталога провайдера — `bad_request`, пустое значение — «по умолчанию», без флага.
   * Разрешённый выбор ложится в запись сессии (`WorkSession.model`, `.effort`): его берут и повторный запуск,
   * и resume.
   */
  model?: string | null;
  effort?: string | null;
  kimiPermissionMode?: KimiPermissionMode;
  /**
   * Облегчённый запуск (спека «меньше ходов и легче контекст», C2.2): явный выбор окна. Ложится в запись сессии на
   * всех путях ниже; `resume` и подъём письмом берут его оттуда. Без поля запись не меняется.
   * При создании участников комнаты окно передаёт значение настройки `leanAgents`; королева роя всегда облегчённая (b-013).
   */
  lean?: boolean;
  /**
   * Откуда сессия (спека запуска рецепта, 5.1): только внутренние обвязки хоста (ассистент, запуск рецепта). Маршруты
   * агента и метод окна поле не передают. Без него `create` выводит его сам: рой → `swarm`, движок → `engine`,
   * сессия-вызывающий → `agent`; человек — без поля.
   */
  origin?: string;
  /** Сессия создаётся запуском рецепта (спека запуска рецепта, 5.3, 5.6): переносится в запись как есть. */
  recipeStart?: { key: string; row: number; at: string };
}

/**
 * Обвязка ассистента острова (карточки действий, Telegram): его вход → вход `create`. Сессия ассистента — не человека
 * (спека запуска рецепта, 5.1), поэтому несёт `origin: 'assistant'` на любой ветке `create`, в том числе с пустой задачей.
 * `exactOptionalPropertyTypes`: zod даёт `role?: … | undefined`, а `CreateSessionInput` явного `undefined` ключом не
 * принимает — как в `sessionsCreate` (methods/sessions.ts). Отсутствующая `model` остаётся без ключа, явный `null` доходит.
 */
export function assistantSessionInput(input: Omit<Params<'sessions.create'>, 'kimiPermissionMode'>): CreateSessionInput {
  const { worktree, model, effort, role, agent, lean, ...rest } = input;
  return {
    ...rest,
    origin: 'assistant',
    ...(role === undefined ? {} : { role }),
    ...(agent === undefined ? {} : { agent }),
    ...(worktree === undefined ? {} : { worktree }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(lean === undefined ? {} : { lean }),
  };
}

export type LaunchMode = 'launch' | 'resume' | 'new';

/**
 * Исход `launch()`: `held` — запуск Codex остановлен до согласия человека на папку проекта (спека 2026-10-21, 4.2);
 * `queued` — запуск ждёт свободного слота машины (спека ёмкости 2026-10-30, 4.2): процесса и worktree нет, запись очереди
 * лежит в карте сессии, продолжит её сервис ёмкости.
 */
export type LaunchOutcome = 'started' | 'held' | 'queued';

/** Values from the snapshot that will actually be delivered to the CLI. */
export interface ScheduledBoardProfile {
  agent: string;
  agentHash: string;
  provider: string;
  model: string | null;
}

export class ScheduledBoardStartRefused extends HostError {
  constructor(readonly problem?: HostText) {
    super('conflict', problem ?? hostText('boardScheduledCardStale'));
  }
}

/**
 * Созданная сессия; `held` — её запуск ждёт согласия на папку, `queued` — слота машины (причина очереди); запись
 * `pending` уже в карте.
 */
export type CreatedSession = SessionRef & { held?: 'folder-trust' | 'project-mcp'; queued?: QueueReason };

/**
 * Попыток записать старт процесса в карту, пока база работ занята: подъём всей работы после перезапуска хоста
 * держал запись дольше 3 с (2026-10-09), а процесс к этому моменту уже идёт.
 */
const START_WRITE_ATTEMPTS = 3;

/** Сколько ждать файла форка, чтобы убрать копию транскрипта в папке цели, и как часто смотреть. */
const FORK_WAIT_MS = 10 * 60_000;
const FORK_POLL_MS = 1000;
/** Сколько `stopAll()` ждёт уборку запусков `own`, которые ещё готовились: меньше срока одного шага выключения хоста (5 с). */
export const OWN_STARTS_STOP_MS = 3_000;

/** Сколько исходов замен агента помнит хост для повторов того же `requestId`. */
const SWITCH_RESULTS_KEPT = 100;

/** Короткая причина замены в строке ленты: «(Claude Code 2: usage limit)». */
const SWITCH_REASON: Record<AgentBinding['reason'], string> = {
  limit: 'usage limit',
  'sign-in': 'signed out',
  'provider-missing': 'removed from Parley',
  manual: 'replaced',
  model: 'model changed',
};

/** Строка ленты каждой комнаты сессии (спека замены агента, 5.7, 6.5) — для человека. */
export function switchLine(sessionId: string, target: string, model: string | null, previous: string, reason: AgentBinding['reason']): string {
  return `${sessionMention(sessionId)} continues on ${target}${model === null ? '' : ` · ${model}`} (${previous}: ${SWITCH_REASON[reason]})`;
}

/** Почему прежний агент сменён — для писем и первого хода форка. */
function switchWhy(previous: string, reason: AgentBinding['reason']): string {
  return reason === 'limit'
    ? `${previous} hit its usage limit`
    : reason === 'sign-in'
      ? `${previous} was signed out`
      : reason === 'provider-missing'
        ? `${previous} was removed from Parley`
        : `${previous} was replaced`;
}

/** Первый ход форка (спека 5.4.1): разговор тот же, аккаунт другой — что проверить, прежде чем продолжать. */
export function transcriptNote(sessionId: string, target: string, previous: string, reason: AgentBinding['reason']): string {
  return `You continue this conversation as ${sessionMention(sessionId)} on ${target} after ${switchWhy(previous, reason)}. Same id, rooms, children, worktree and mail. Time has passed: check get_map and your inbox before redoing anything.`;
}

/** Письмо `parley` ведущему и ждущим ответа (спека 6.5): кто сменился и что с ждавшими письмами. */
export function switchLetter(sessionId: string, target: string, model: string | null, previous: string, reason: AgentBinding['reason']): string {
  const why = switchWhy(previous, reason);
  const mention = sessionMention(sessionId);
  return `${mention} continues on ${target}${model === null ? '' : ` (${model})`} after ${why}. Its rooms, children and mail stay with it; messages that waited are being delivered.`;
}

/** Что `launch()` передаёт плану запуска сверх самой сессии. */
export interface LaunchChoice {
  /**
   * Кто просит запуск — для журнала бюджета (`resource-policy.ts`): `human` — окно, `auto` — автозапуск
   * созданного агентом, `wake` — будильник. Нет значения — человек. Возобновление будильником подчиняется ещё и
   * личному потолку `resumeRate`.
   */
  by?: string;
  /**
   * Класс запуска для очереди машины; нет — `launchClassOf(by)`. Будильник ставит `human`, если будит письмо человека:
   * `by` у него всё равно `wake`.
   */
  launchClass?: LaunchClass;
  /** Шаг движка флоу (ключ `task_outbox`), ради которого поднимают процесс. Даёт его только движок; без него сессия флоу не идёт. */
  flowStep?: string;
  /** Указатель первым ходом `resume`, если провайдер его принимает. */
  prompt?: string;
  /** Пакет передачи при замене агента: первым сообщением `launch` после брифа. */
  handover?: string;
  /** Продолжение разговора форком: `resume` поднимает разговор с этим id как `--fork-session` (спека 5.4.1). */
  forkFrom?: string;
  /** Only an exclusive Grok Terminal return can pass this runtime ownership ticket. */
  grokHandoff?: number;
  model?: string | null;
  effort?: EffortLevel | null;
}

export interface SessionsService {
  grokSetOwner(ref: SessionRef, owner: 'chat' | 'terminal', generation: number): Promise<GrokRuntimeState>;
  kimiControl(ref: SessionRef): Promise<KimiControl>;
  setKimiControl(ref: SessionRef, target: 'chat' | 'terminal', hasDraft?: boolean): Promise<KimiControl>;
  kimiBlocksChat(ref: SessionRef): boolean;
  bindKimiNative(ref: SessionRef, binding: KimiNativeBinding, id: string, pid: number, bootstrap?: { owner: KimiBootstrapOwner; previous: string | null }): Promise<void>;
  kimiBootstrap(ref: SessionRef, binding: KimiNativeBinding, owner: KimiBootstrapOwner, id: string | null, action: 'arm' | 'verify' | 'complete'): Promise<void>;
  /** Конец хода живой native-сессии Kimi: `poison` — инструмент ядовитого unload_tools (аудит 2026-11-26). */
  kimiUnloadTurnEnd(ref: SessionRef, binding: KimiNativeBinding, id: string, poison?: { tool: string }): void;
  /** Проверка после удаления worktree, включая сессии без живого процесса. */
  checkWorktreeGit(ref: SessionRef): Promise<void>;
  create(input: CreateSessionInput): Promise<CreatedSession>;
  guestAvailability(input: GuestSessionChoice): Promise<GuestSessionAvailability>;
  createGuest(input: GuestSessionCreate): Promise<SessionRef>;
  resumeGuest(ref: SessionRef): Promise<SessionRef>;
  /** Trusted guest in an open round: starts the agent again with its provider session. */
  restartGuest(ref: SessionRef): Promise<SessionRef>;
  verifyGuest(ref: SessionRef): Promise<void>;
  /** Fail closed unless the current and previous Host's sandbox writers are proved absent. */
  stopGuestWriters(ref: GuestSessionRef): Promise<void>;
  /**
   * `prompt` — указатель первым ходом `resume`; `model` и `effort` перекрывают выбор из карты. `held` — запуск Codex
   * остановлен до согласия на папку (карточка заведена, бюджет не занят, ничего не создано); `queued` — машине тесно:
   * запуск встал в очередь (резерв работы снят, процесса и worktree нет, запись в карте); `started` — и при раннем
   * выходе (запуск уже идёт, процесс жив).
   */
  launch(ref: SessionRef, mode: LaunchMode, options?: LaunchChoice): Promise<LaunchOutcome>;
  /** A launch or a switch of the session is under way: a second `launch` now answers `started` and starts nothing. */
  starting(ref: SessionRef): boolean;
  /** `cause: 'human'` — остановка по действию человека: сторож тихих концовок пишет об этом письмо; без причины — молча. */
  stop(ref: SessionRef, cause?: 'human'): Promise<void>;
  /** Насовсем: `closed` в карте и остановка PTY, если он жив. `by: 'human'` — закрыл человек (письмо сторожа). */
  close(ref: SessionRef, by?: 'human'): Promise<void>;
  /**
   * Общая песочница `own` (Р9, задача 12.6b): причина, если после последнего выхода процесса сессии помощник не добил
   * процессы песочницы её запуска; `null` — добил или сессия не в общей песочнице. Новый запуск сбрасывает.
   */
  ownReapFailure(ref: SessionRef): string | null;
  /**
   * Чем кончился запуск Codex под общей песочницей помимо вопросов и лимита (задача 12.7): сервер не принял вход или CLI
   * вышел сам с ошибкой, первый ход не начался. `null` — запуск идёт, вышел без ошибки или остановлен хостом.
   */
  ownRunFault(ref: SessionRef): OwnRunFault | null;
  /** Последний запуск сессии шёл с токеном Claude из Настроек (12.11). */
  ownTokenRun(ref: SessionRef): boolean;
  /** Запуск Qwen под общей песочницей перед первым ходом (12.9): вернуть файл проекта; без инструментов ход не начинать. */
  ownFirstTurn(ref: SessionRef): FirstTurnGate | undefined;
  /** `force` — грязный worktree отбрасывается вместе с сессией; без него — `conflict` (спека 8.3). */
  delete(ref: SessionRef, force?: boolean): Promise<void>;
  live(ref: SessionRef): boolean;
  /** Keys and tokens the latest process of the session was started with. In memory only: nobody outside this Host may read them. */
  launchSecrets(ref: SessionRef): readonly string[];
  /**
   * Уборка копии под замком сессии: `null` без запуска `run`, если сессия жива, запускается или закрывается; иначе
   * `launch` этой сессии ждёт окончания `run` (ошибку он не видит).
   */
  sweepGuard<T>(ref: SessionRef, run: () => Promise<T>): Promise<T | null>;
  /** Разрешается, когда уборка копии этой сессии не идёт: сброс и замена ждут её, как запуск. */
  afterSweep(ref: SessionRef): Promise<void>;
  stopAll(): Promise<void>;
  /** Собирает прерванных посреди хода — на старте хоста, после сверки живости. */
  collectInterrupted(): Promise<void>;
  /** Прерванные, которые всё ещё спят: их ещё не подняли и не закрыли. */
  interrupted(): SessionRef[];
  /** Поднимает прерванных без промпта — только с согласия человека (спека 10). */
  resumeInterrupted(refs: readonly SessionRef[]): Promise<void>;
  /**
   * Выбор модели и effort в записи сессии (спека нормалайзера, 5.5): `null` — явный «Default» (снимает и умолчание
   * роли), `undefined` оставляет как было. Процесс не трогает.
   */
  setChoice(ref: SessionRef, choice: { model?: string | null; effort?: string | null }): Promise<void>;
  /** Замок смены модели и effort этой сессии: через него идут `sessions.setEffort` и `sessions.setModel`. */
  exclusive: SwitchLock;
  /**
   * Смена модели (спека нормалайзера, 5.8): живую сессию у приглашения перезапускает через resume с новым
   * `--model`, остальным только пишет карту. `effort` в ответе — что осталось в карте: `null` — сброшен (у новой
   * модели такого уровня нет) или его не было. Та же модель — ни записи, ни перезапуска.
   */
  setModel(ref: SessionRef, model: string): Promise<{ model: string; effort: string | null; restarted: boolean }>;
  /** Куда можно перевести сессию и что останется при ней (спека замены агента, 5.2, 6.10). */
  switchOptions(ref: SessionRef): Promise<Result<'sessions.switchOptions'>>;
  /**
   * Как сменится роль сессии, если она продолжит на `provider` (спека 2026-11-12, 2.2): `null` — не сменится. Для
   * карточки согласия на замену; неизвестный провайдер — `null`.
   */
  roleChangeFor(ref: SessionRef, provider: string): Promise<RoleChange | null>;
  /**
   * Замена агента на месте (спека замены агента, 5.3): id, комнаты, дети, почта и worktree остаются, меняется
   * провайдер процесса. Повтор того же `requestId` — тот же ответ (6.13).
   */
  switchAgent(ref: SessionRef, request: SwitchRequest): Promise<Result<'sessions.switchAgent'>>;
  /**
   * На старте хоста: `switching` в карте пережил прежний хост (замены живут только в его памяти) — снимается. Сессия
   * спит; если прежний агент уже заменён, следующий запуск поднимет нового с пакетом передачи. Заодно убирает копии
   * транскрипта в папке цели, оставшиеся после форка (спека 5.4.1).
   */
  clearStaleSwitches(): Promise<void>;
}

/** Параметры `sessions.switchAgent` без `ref`; `by` — кто просил (`human` или id сессии, чей запрос одобрен). */
export interface SwitchRequest {
  requestId: string;
  provider: string;
  model?: string | null;
  effort?: string | null;
  carry?: 'handover' | 'transcript';
  force?: boolean;
  by?: string;
  /** Смена роли, которую видел человек (спека 2026-11-12, 2.3); обязательна, только когда теряется read-only. */
  roleChange?: { from: string; to: string | null };
}

/**
 * Связи замены агента со службами, которые заводятся после сессий (спека замены агента, 5.3, 6.3–6.5, 6.10). Без них
 * замена идёт без снятия эпизода «застрял», без сброса будильника и без подсказки цели.
 */
export interface SessionsTakeoverOptions {
  /** Эпизод лимита или входа закрывается молча — без «is back» (6.4). */
  stuck?: { endBySwitch(ref: SessionRef): Promise<void> };
  /** Будильник создаётся позже сервиса сессий: ссылка читается при замене. */
  wake?: () => { switched(ref: SessionRef): void } | undefined;
  /** Вошедшие аккаунты того же CLI — как в письме о лимите (`limitAlternatives`). */
  alternatives?: (provider: string) => Promise<readonly LimitAlternative[]>;
  /** Лимиты аккаунта; `null` — хост их не знает. */
  limits?: (provider: string) => ProviderLimits | null;
  /** Пакет передачи (`collectHandover` из core); подмена — для тестов. */
  handover?: typeof collectHandover;
}

/**
 * Лента вида «Chat» (план 2026-10-01, Task 2): приёмник HTTP-хуков и версии CLI для порога. Оба
 * необязательны — без них сессии запускаются как до ленты: файл настроек без HTTP-хуков, токена нет.
 */
export interface SessionsFeedOptions {
  guestRuntime?: GuestSessionRuntime;
  freezeHistoryForSwitch?: (ref: SessionRef, outgoing: WorkSession, endedAt: string) => Promise<void>;
  /**
   * Общая песочница `own` (задача 12.4 плана этапа 12): реестр адаптеров CLI (по умолчанию пустой — `OWN_SANDBOX_ADAPTERS`),
   * допуск (по умолчанию — «не готово» до подключения 12.2 и 12.6) и подготовка запуска; тесты подменяют.
   */
  ownSandbox?: {
    adapters?: Readonly<Record<string, OwnCliAdapter>>;
    gate?: OwnSandboxGate;
    prepare?: (input: OwnSandboxRunInput) => Promise<OwnSandboxRun>;
    /** Отдаёт ли этот Codex инструменты Parley модели сразу (`codex-tools.ts`). */
    codexTools?: CodexToolsProbe;
  };
  hooks?: Pick<HookServer, 'url' | 'register' | 'unregister'>;
  /** Переводит задачи проекта в базу, пока его первая сессия не создана: живая сессия перевод держит. */
  moveTasks?: (projectPath: string) => Promise<void>;
  /**
   * The launch's first message the runner could not take as an argument (`LaunchPlan.deferredPrompt`, Qwen Code): the
   * host types it into this process once it is ready (`WakeService.deferFirst`).
   */
  deferFirst?: (ref: SessionRef, pid: number, text: string) => void;
  providerVersions?: ProviderVersions;
  /**
   * Вошёл ли аккаунт подписки с этим id (служба входа, спека подписок 5.4): `true` — вошёл, `false` и `null` (не знаем) —
   * нет. Ответ может быть обещанием: пока кэш входа пуст (старт хоста, первая проверка идёт), хост отдаёт её исход, и
   * вошедший аккаунт не отказывает из-за «не знаем» (спека подписок 10). Не передан — аккаунты считаются невошедшими и
   * запуск отказывает текстом о входе (`readyProvider`). Спрашивается только у аккаунтов.
   */
  signedIn?: (id: string) => boolean | null | Promise<boolean | null>;
  /** Injectable native limit query; production queries the runtime before spawn. */
  spawnLimits?: () => Promise<SpawnLimits | null>;
  /** Current snapshot injection for isolated tests, never a persisted default. */
  roleCatalog?: (cwd: string) => Promise<RoleCatalog>;
  /**
   * Команда хуков Codex — путь запускателя `PARLEY_HOME/bin/parley-codex-hook` (спека 2026-10-07, 5.6). Зовётся только
   * в режиме `parley` настройки `codexWriteApprovals` и при адресе приёмника; нет — хуки Codex не включаются.
   */
  codexHookCommand?: () => Promise<string | undefined>;
  /**
   * Мост пакета состояния комнаты (спека 2026-11-16, 3.5): запускатель и адрес пути пакета. Зовётся только для `claude` с
   * адресом приёмника; `undefined` — настройка `roomPacket` выключена или запускатель не записан, моста в файле нет.
   */
  packetHook?: () => Promise<{ launcher: string; url: string } | undefined>;
  /** Источник случайности для розыгрыша плеча опыта: целое от 0 до `max - 1`; по умолчанию `crypto.randomInt`. Для тестов. */
  random?: (max: number) => number;
  /**
   * Согласия человека на папку (спека 2026-10-21, 4.2): запуск Codex в проекте без записи в `trust.json` останавливается
   * и заводит карточку. Без сервиса (изолированные тесты) такой запуск не удерживается.
   */
  consents?: Pick<ConsentsService, 'request'> & Partial<Pick<ConsentsService, 'requestProjectMcp' | 'release'>>;
  /**
   * Серверы MCP из `.mcp.json` (спека 2026-11-02, 7): запуск Claude с серверами без решения удерживается карточкой
   * `project-mcp`, решение человека уходит в файл `--settings` сессии. Без сервиса (изолированные тесты) ключей нет.
   */
  projectMcp?: Pick<ProjectMcp, 'inspect'>;
  /** Looks up pre-profile board timer sessions before a process can be restored. */
  legacyScheduledSession?(ref: SessionRef, session: WorkSession): boolean;
  /** Допуск сессий флоу (`flow/launch.ts`): без него и без шага движка такая сессия не поднимается. */
  flow?: FlowGate;
  scheduledBoardStart?: {
    allowed(ref: SessionRef, profile?: ScheduledBoardProfile): Promise<boolean>;
    cancel(ref: SessionRef, problem?: HostText): Promise<void>;
  };
  /**
   * Канал агента к браузеру окна (спека браузера 2026-10-07, 3.7): адрес эндпоинта (`null` — не слушает) и токены на
   * запуск. Всем провайдерам, в отличие от хуков ленты; без него сессии запускаются без инструмента `browser_open`.
   */
  agent?: { url(): string | null; register(ref: SessionRef): string; unregister(ref: SessionRef): void };
  /** Клон зависимостей в новую копию (спека 2026-11-11, 4.1); без него служба заводит свой через `createDepsSeeder`. */
  depsSeeder?: Pick<DepsSeeder, 'run'>;
  /** Замена агента сессии (спека 2026-10-30): службы застревания, будильника и лимитов. */
  takeover?: SessionsTakeoverOptions;
  /**
   * OpenCode 2.x (spec 2026-11-12, 4.2): the per-session servers. A launch plan with `opencodeServer` starts its server
   * here before the TUI; the TUI's exit stops it; a server that dies by itself fails the session and stops the TUI.
   * Without it an OpenCode launch is refused.
   */
  opencode?: Pick<OpencodeSupervisor, 'start' | 'stop' | 'onExit'>;
  /** OpenCode event bridge (spec 4.4, O6): attached once the TUI runs, detached before its server stops. */
  opencodeEvents?: Pick<OpencodeBridge, 'attach' | 'detach'>;
  grok?: GrokSessions;
  /** The feed can positively align replay with the saved prefix before accepting native Terminal turns. */
  grokTerminalReplay?: true;
  /** The journal reader of the native Grok TUI: told which conversation the PTY about to start writes. */
  grokJournal?: Pick<GrokJournalSessions, 'prepare'>;
  kimiNative?: KimiNativeSessions;
  kimiHasHistory?(ref: SessionRef): boolean;
  /** Строка журнала Kimi живого запуска `own` — в ленту сессии (12.8). */
  kimiOwnEvent?(ref: SessionRef, source: string, event: KimiWireEvent): void;
  /** Входы, которые держит хост для запусков `own` (12.8). */
  ownLogins?: HeldLogins;
  kimiSeedCheckpoint?(ref: SessionRef, archive: string): Promise<void>;
  /**
   * Потолок машины (спека ёмкости 2026-10-30, 4.2): `CapacityService` хоста. Тип структурный, как у `hooks` и `consents`:
   * сервис ёмкости сам зовёт `launch` сессий, и сессии его не импортируют. `admit` зовётся после бюджета работы и до
   * worktree; нет сервиса — допуска нет (изолированные тесты).
   */
  capacity?: {
    admit(request: { ref: SessionRef; launchClass: LaunchClass }): Promise<MachineTicket>;
    settle(ref: SessionRef): void;
    pump(): void;
  };
  /**
   * Сторож тихих концовок (план 07, задача 4): ему сообщают выход процесса и Stop/Close человеком. Тип структурный, как у
   * `capacity`: службу сессии не импортируют. Нет сторожа — писем нет (изолированные тесты).
   */
  endings?: {
    exited(ref: SessionRef, exit: { exitCode: number; signal?: number }, launch: { by: string; runMs: number } | null): Promise<void>;
    stoppedByHuman(ref: SessionRef): Promise<void>;
    closedByHuman(ref: SessionRef): Promise<void>;
  };
}


/**
 * Агент у своего приглашения (спека нормалайзера, 5.7–5.8): ход окончен — `idle` или ещё не просмотренный
 * `unseen`, как у доставки писем (`delivery.ts` в core). `working` и `blocked` — занят; сведений нет — тоже занят:
 * печатать и перезапускать вслепую хост не станет.
 */
export function atPrompt(live: SessionLive | undefined): boolean {
  const state = live?.activity.activity;
  return state === 'idle' || state === 'unseen';
}

/** Отказ «агент занят»: `conflict` с причиной `busy` — окно по ней выбирает свой текст. */
export function busyError(message: string): HostError {
  return new HostError('conflict', message, { reason: HOST_ERROR_REASONS.busy });
}

/** Замок смены модели и effort: вторая смена той же сессии, пока идёт первая, — `busy`. */
export type SwitchLock = (<T>(ref: SessionRef, run: () => Promise<T>) => Promise<T>) & {
  /** Идёт ли сейчас смена этой сессии: `pty.send` в это время не печатает — клавиши смены идут в открытый ползунок. */
  held(ref: SessionRef): boolean;
};

/**
 * Одна смена модели или effort на сессию за раз (спека нормалайзера, 5.7–5.8): двойной клик или `setEffort` во время
 * `setModel` получают `busy` до первой клавиши — клавиши двух смен не смешиваются, перезапуск один. Ключ ставится
 * синхронно, до первого `await`, и снимается и после сбоя.
 */
export function createSwitchLock(): SwitchLock {
  const running = new Set<string>();
  const lock = async <T>(ref: SessionRef, run: () => Promise<T>): Promise<T> => {
    const key = refKey(ref);
    if (running.has(key)) throw busyError('Another model or effort change of this session is in progress');
    running.add(key);
    try {
      return await run();
    } finally {
      running.delete(key);
    }
  };
  return Object.assign(lock, { held: (ref: SessionRef): boolean => running.has(refKey(ref)) });
}

/**
 * Режим одобрений пишущих ролей Codex для запуска (спека 2026-10-21, 5.2). `auto` требует Codex не ниже
 * `CODEX_AUTO_MIN_VERSION`: на старом (и на версии, которую не удалось узнать) незнакомый ключ `approvals_reviewer`
 * сорвал бы старт сессии, поэтому запуск идёт как `terminal`. Прочие режимы от версии не зависят. Сравнение версий —
 * то же, что у `codexFeedSupported`.
 */
export function effectiveCodexWriteApprovals(
  config: Pick<ParleyConfig, 'codexWriteApprovals'>,
  version: string | null,
): CodexWriteApprovals {
  if (config.codexWriteApprovals !== 'auto') return config.codexWriteApprovals;
  return version !== null && feedSupported(version, CODEX_AUTO_MIN_VERSION) ? 'auto' : 'terminal';
}

export function createSessionsService(
  host: HostContext,
  works: WorksService,
  pty: PtyManager,
  activity: ActivityService,
  feed: SessionsFeedOptions = {},
): SessionsService {
  const { hooks, providerVersions, capacity, endings, opencode, opencodeEvents } = feed;
  const spawnLimits = feed.spawnLimits ?? querySpawnLimits;
  const random = feed.random ?? ((max: number): number => randomInt(max));

  /**
   * Плечо опыта с пакетом состояния (план опыта 2026-11-17, 1.1, Э-1): только новая сессия `claude`, пока включён
   * `roomPacket` и задано имя `roomPacketTrial`; вероятность 1/2. Остальные — без плеча.
   */
  async function drawTrial(provider: string): Promise<NewSession['trial']> {
    if (provider !== 'claude') return undefined;
    const { config } = await loadConfig();
    if (!config.roomPacket || config.roomPacketTrial === '') return undefined;
    return { name: config.roomPacketTrial, arm: random(2) === 0 ? 'packet' : 'control', at: new Date().toISOString(), tag: randomBytes(16).toString('hex') };
  }
  /** Предупреждения протокола списка назначений (намерение, отмена, подтверждение) идут в журнал хоста. */
  const trialProtocol = { warn: (message: string): void => host.log.warn('room packet trial', { message }) };
  const warned = new Set<string>();
  const creationWarnings = new Set<string>();
  const gitWriteGrants = new Map<string, boolean>();

  function needsGitCheck(session: WorkSession | undefined, issuedGrant: boolean | undefined): boolean {
    // После перезапуска хоста прежний grant неизвестен: текущая роль его не отменяет.
    return issuedGrant ?? Boolean(session?.provider === 'codex' && !session.workspace && session.worktree?.createdAt);
  }

  async function checkGit(ref: SessionRef): Promise<void> {
    try {
      await checkProjectConnectivity(ref.projectPath);
    } catch (error) {
      host.log.warn('Git connectivity check failed', { ref, error: String(error) });
      host.broadcast('host.notice', {
        kind: 'git-connectivity-failed', ref,
        text: hostText('gitConnectivityFailed').in(host.locale?.()),
        at: new Date().toISOString(),
      });
    }
  }

  async function checkWorktreeGit(ref: SessionRef): Promise<void> {
    const map = await readMap(ref.projectPath, ref.workId);
    if (needsGitCheck(map.sessions.find(session => session.id === ref.sessionId), gitWriteGrants.get(refKey(ref)))) await checkGit(ref);
  }

  function deliverWarnings(ref: SessionRef, plan: LaunchPlan): void {
    const diagnostics = plan.diagnostics ?? [];
    for (const message of plan.warnings) {
      if (!diagnostics.some((warning) => warning.message === message)) {
        host.log.warn('session launch warning', { ref, message });
      }
    }
    for (const warning of diagnostics) {
      host.log.warn('session layer warning', { ref, code: warning.code, message: warning.message });
      const key = warning.code === 'provider-override-gap'
        ? warning.code : warning.code === 'role-missing' ? `${refKey(ref)}\0${warning.code}` : `${ref.projectPath}\0${warning.code}`;
      if (warned.has(key)) continue;
      warned.add(key);
      host.broadcast('host.notice', { kind: warning.code, ref, text: warning.message, at: new Date().toISOString() });
    }
  }

  // Lean у Grok (план 2026-12-17, решение 4): Cursor-конфиги отключает `GROK_CURSOR_MCPS_ENABLED`, а серверы
  // профиля на один запуск не выключаются — они называются одним предупреждением запуска с именами,
  // тем же путём, что строки `plan.warnings` в `deliverWarnings`. Папка — cwd запуска (у сессии с worktree
  // это не папка проекта): проектный `.grok/config.toml` читается оттуда.
  async function grokLeanServerWarning(ref: SessionRef, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    const discovered = await discoverGrok({ userHome: homedir(), env, project: cwd });
    const names = [...new Set(discovered.servers.filter(server => server.grok.enabled).map(server => server.name))].sort();
    if (names.length === 0) return;
    host.log.warn('session launch warning', { ref,
      message: `Lean session: the Grok profile keeps MCP servers Parley cannot disable for one launch; they will connect: ${names.join(', ')}.` });
  }

  // Одна смена модели или effort на сессию за раз — общий замок `sessions.setEffort` и `sessions.setModel`.
  const exclusive = createSwitchLock();
  const kimiClaims = new Map<string, { home: string; id: string }>();

  // Яд unload_tools Kimi Code 2.8.1 (аудит 2026-11-26): stop → repair → resume под тем же замком, что и смена
  // модели; занятый замок пропускает попытку — следующий упавший ход повторит её.
  const kimiUnloadRecovery = createKimiUnloadRecovery({
    stop: (ref) => stop(ref),
    resume: async (ref) => { await launch(ref, 'resume'); },
    live: (ref) => pty.get(ref) !== undefined,
    serialize: exclusive,
    locale: () => host.locale?.(),
    notice: (ref, kind, text) => host.broadcast('host.notice', { kind, ref, text, at: new Date().toISOString() }),
    log: host.log,
  });

  function kimiBlocksChat(): boolean { return false; }

  async function checkDormantKimiAliases(ref: SessionRef, home: string, id: string): Promise<void> {
    const key = refKey(ref);
    // Read persisted bindings rather than depending on a debounced works notification.
    const { values } = captureWorks(({ projectPath, map }) => map.sessions.flatMap((session) => {
      if (session.provider !== 'kimi' || session.lifecycle === 'closed' || session.providerSessionId !== id ||
          refKey({ projectPath, workId: map.work.id, sessionId: session.id }) === key) return [];
      return [{ home: session.kimiNativeBinding?.home ?? session.kimiTerminal?.home ?? session.kimiChatCheckpoint?.home,
        cwd: session.workspace?.path ?? session.worktree?.path ?? projectPath }];
    }));
    const aliases = values.flat();
    if (aliases.length === 0) return;
    const conflict = () => new HostError('conflict', 'Another Parley session is bound to this Kimi conversation. Close the duplicate before resuming.', { reason: 'kimi-duplicate-binding' });
    if (aliases.some((alias) => alias.home === home)) throw conflict();
    const unresolved = aliases.filter((alias) => alias.home === undefined);
    if (unresolved.length === 0) return;
    // Older managed records have no store marker. Use the same cwd and user environment their ACP resume would use.
    const entry = (await loadProviders())['kimi']!;
    const env = providerLaunchEnv(entry, process.env, entry.runner.env ?? {}, null);
    for (const { cwd } of unresolved) {
      if (await kimiHome(env, cwd) === home) throw conflict();
    }
  }

  async function kimiControl(ref: SessionRef): Promise<KimiControl> {
    const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId);
    if (session?.provider !== 'kimi') throw new HostError('bad_request', 'Only Kimi Code has native Terminal.');
    // Older windows can query this method but cannot switch the process by changing views.
    return { owner: 'chat', canTakeover: false };
  }

  const sameKimiBootstrapHome = (session: WorkSession, binding: KimiNativeBinding) =>
    session.kimiNativeBinding?.home === binding.home && session.kimiNativeBinding.cwd === binding.cwd &&
    session.kimiNativeBinding.legacyArchive === undefined && session.kimiNativeBinding.legacyProviderId === undefined &&
    session.kimiTerminal === undefined && session.kimiChatCheckpoint === undefined;
  const noKimiConversation = (session: WorkSession) => session.provider === 'kimi' && session.lifecycle !== 'closed' &&
    session.providerSessionId === null && session.kimiTerminal === undefined && session.kimiChatCheckpoint === undefined &&
    (session.previousAgents?.length ?? 0) === 0 && session.kimiNativeBinding?.legacyArchive === undefined && session.kimiNativeBinding?.legacyProviderId === undefined;
  const pristineKimi = (session: WorkSession) => noKimiConversation(session) && session.lifecycle === 'pending' && session.pid === null && session.startedAt === null &&
    session.history.length === 1 && session.history[0]?.event === 'pending' && session.kimiNativeBinding === undefined && session.kimiNativeBootstrap === undefined;

  function assertKimiBootstrap(ref: SessionRef, current: WorkSession | undefined, binding: KimiNativeBinding, owner: KimiBootstrapOwner,
    id: string | null, phase: 'reserved' | 'rotating'): asserts current is WorkSession {
    const handle = pty.get(ref);
    if (handle?.pid !== owner.pid || handle.generation !== owner.generation || current?.provider !== 'kimi' || current.lifecycle !== 'active' ||
        current.pid !== owner.pid || current.providerSessionId !== id || current.kimiNativeBootstrap?.nonce !== owner.nonce ||
        current.kimiNativeBootstrap.phase !== phase || !sameKimiBootstrapHome(current, binding) || feed.kimiHasHistory?.(ref) === true) {
      throw new HostError('conflict', 'The Kimi bootstrap no longer owns the exact empty provider binding.');
    }
  }

  async function kimiBootstrap(ref: SessionRef, binding: KimiNativeBinding, owner: KimiBootstrapOwner, id: string | null,
    action: 'arm' | 'verify' | 'complete'): Promise<void> {
    await starting.get(refKey(ref));
    if (action === 'verify') {
      const map = await readMap(ref.projectPath, ref.workId);
      assertKimiBootstrap(ref, map.sessions.find(item => item.id === ref.sessionId), binding, owner, id, 'rotating');
      return;
    }
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const current = map.sessions.find(item => item.id === ref.sessionId);
      assertKimiBootstrap(ref, current, binding, owner, id, action === 'arm' ? 'reserved' : 'rotating');
      if (action === 'arm') current.kimiNativeBootstrap = { nonce: owner.nonce, phase: 'rotating' };
      else delete current.kimiNativeBootstrap;
    }, { touch: false });
  }

  async function bindKimiNative(ref: SessionRef, binding: KimiNativeBinding, id: string, pid: number,
    bootstrap?: { owner: KimiBootstrapOwner; previous: string | null }): Promise<void> {
    const key = refKey(ref);
    await starting.get(key);
    if (pty.get(ref)?.pid !== pid) return;
    await checkDormantKimiAliases(ref, binding.home, id);
    if ([...kimiClaims].some(([other, claim]) => other !== key && claim.home === binding.home && claim.id === id)) {
      throw new HostError('conflict', 'Another Parley process is using this Kimi conversation.');
    }
    if (pty.get(ref)?.pid !== pid) return;
    kimiClaims.set(key, { home: binding.home, id });
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const current = map.sessions.find(item => item.id === ref.sessionId);
      if (bootstrap !== undefined) assertKimiBootstrap(ref, current, binding, bootstrap.owner, bootstrap.previous, 'rotating');
      if (current?.provider !== 'kimi' || current.lifecycle === 'closed' || pty.get(ref)?.pid !== pid) return;
      if (bootstrap === undefined && current.kimiNativeBootstrap !== undefined) throw new HostError('conflict', 'Kimi startup owns this provider binding.');
      current.providerSessionId = id;
      current.kimiNativeBinding = binding;
    }, { touch: false });
  }

  // Между чтением карты и `pty.start` есть await-и (план команды, поиск
  // бинаря) — за это время может подоспеть второй вызов на ту же сессию:
  // ручной `sessions.resume` одновременно с подъёмом той же сессии письмом.
  const launching = new Set<string>();
  /** `stopAll()` позван: ни один процесс больше не стартует, и запуск, который уже готовится, тоже. */
  let shuttingDown = false;
  const refuseShuttingDown = (): void => {
    if (shuttingDown) throw new HostError('conflict', hostText('hostShuttingDown'));
  };
  /** Запуски `own` от подготовки песочницы до процесса или уборки: pty у них ещё нет, а прокси, вход и токен уже есть. */
  const ownStarts = new Set<Promise<void>>();
  /** Ждёт их уборки, но не дольше `OWN_STARTS_STOP_MS`: опоздавший всё равно не запустит процесс и уберёт за собой сам. */
  async function ownStartsEnded(): Promise<void> {
    if (ownStarts.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), OWN_STARTS_STOP_MS); });
    const ended = await Promise.race([Promise.all(ownStarts), limit]).finally(() => clearTimeout(timer));
    if (ended === 'late') host.log.warn('own runs were still being prepared when the host stopped', { runs: ownStarts.size });
  }
  /** Сессии, чью копию сейчас убирают: ключ → промис уборки. Запуск ждёт его до своих проверок. */
  const sweeping = new Map<string, Promise<unknown>>();

  // Идущие замены агента (спека замены агента, 5.3, 6.13): по сессии — id запроса и его исход. Живут только в памяти
  // этого хоста: `switching` в карте без записи здесь после перезапуска — оборванная замена (`clearStaleSwitches`).
  const switches = new Map<string, { id: string; provider: string; result: Promise<Result<'sessions.switchAgent'>> }>();
  // Исходы законченных замен по `requestId`: повтор того же запроса — тот же ответ. Сессия и провайдер — при ответе:
  // тот же `requestId` с другими значит другой запрос (критик A38a m3).
  const switched = new Map<string, { key: string; provider: string; outcome: Result<'sessions.switchAgent'> }>();
  // Пакет передачи до первого старта нового агента: Codex, удержанный до согласия на папку, стартует позже.
  const pendingHandovers = new Map<string, string>();

  // Запись карты по выходу процесса идёт асинхронно и без ожидания в самом
  // обработчике `exit` (его сигнатура синхронная) — но `stop()`/`delete()`
  // обязаны вернуться только после того, как карта уже носит `sleeping`, иначе
  // вызывающая сторона (тест, `sessions.delete`) увидит гонку с ещё не
  // дописанным файлом. Промис по каждой сессии живёт здесь до своего
  // завершения, `stop()` его дожидается следом за самим выходом процесса.
  const finalizing = new Map<string, Promise<void>>();

  // Почему процесс остановлен хостом: `human` — действие человека (Stop), `quiet` — служебная остановка (смена модели и
  // агента, сон, архив, закрытие, выключение хоста). Записывается до `pty.stop`, обработчик `exit` забирает синхронно.
  // Выход без записи — процесс вышел или упал сам; о нём сторож тихих концовок пишет письмо.
  const exitCauses = new Map<string, 'human' | 'quiet'>();
  // Кто поднял живой процесс и когда: подъём будильником (`wake`), упавший сразу, — забота «did not resume» будильника.
  const launchActors = new Map<string, { by: string; startedAt: number }>();

  // Запись `active` после старта процесса идёт позже самого `pty.start`: между
  // ними — await-ы (время старта процесса из ОС, запись карты). Процесс, который
  // вышел сразу (провалившийся `--resume`), иначе успел бы записать `sleeping`
  // раньше, чем `startSession` — `active`, и карта осталась бы с живой сессией
  // без процесса. Выход дожидается записи старта.
  const starting = new Map<string, Promise<void>>();

  // Скилл `parley` в проект и в worktree сессии перед каждым запуском (`agent-skills.ts`).
  const installSkill = createSkillInstaller(host);
  const depsSeeder = feed.depsSeeder ?? createDepsSeeder(host);

  // Поколение этого хоста: им подписаны резервы бюджета. Резерв прошлого поколения без свидетельств неоднозначен —
  // он считается занятым и сам по сроку не снимается (`resource-policy.ts`); новая попытка той же сессии его подхватывает.
  const generation = `host-${randomUUID()}`;

  /**
   * Бюджет исчерпан — безопасный исход: процесс и worktree не создаются, модель не запускается. Автозапуску
   * созданного агентом отказ виден: уведомление человеку и системное письмо родителю (иначе тот ждал бы ребёнка).
   * Окну отказ возвращается ошибкой со значением `data.code = 'resource-budget'`, будильнику — тоже: письма ждут.
   */
  async function refuseLaunch(
    ref: SessionRef,
    parentId: string | null,
    by: string,
    error: ResourceDeniedError,
  ): Promise<never> {
    host.log.warn('launch refused by the resource budget', { ref, by, code: error.code, scope: error.scope });
    if (by === 'auto') {
      const text = hostText('launchRefused', { session: sessionTag(ref.sessionId), detail: error.message });
      host.broadcast('host.notice', { kind: 'launch-failed', ref, text: text.in(host.locale?.()), at: new Date().toISOString() });
      if (parentId !== null) {
        try {
          // Только письмо: без разбора карты (спека хранилища 6.2).
          await writeLettersAsync(ref.projectPath, ref.workId, (letters, current) => {
            if (current.sessions.some((candidate) => candidate.id === parentId)) {
              letters.add({ roomId: null, from: SYSTEM, to: [parentId], text: text.english, kind: 'note' });
            }
          });
        } catch (mapError) {
          host.log.error('письмо об отказе запуска не записалось', { ref, error: String(mapError) });
        }
      }
    }
    throw new HostError('conflict', error.message, {
      code: 'resource-budget',
      reason: error.code,
      scope: error.scope,
      limit: error.limit,
      used: error.used,
    });
  }

  /** Резерв слота до запуска: проверка и запись одним действием под замком карты. */
  async function reserveLaunch(
    ref: SessionRef,
    parentId: string | null,
    mode: LaunchMode,
    by: string,
  ): Promise<string> {
    const { config } = await loadConfig();
    let attemptId = '';
    try {
      await updateMap(
        ref.projectPath,
        ref.workId,
        (map) => {
          attemptId = reserveAttempt(map, {
            kind: attemptKindFor(map, ref.sessionId, mode),
            actor: by,
            session: ref.sessionId,
            owner: generation,
            limits: limitsFromConfig(config),
            ...(by === 'wake' ? { sessionResumeRate: config.resumeRate } : {}),
          }).id;
        },
        { touch: false },
      );
    } catch (error) {
      if (error instanceof ResourceDeniedError) return refuseLaunch(ref, parentId, by, error);
      throw error;
    }
    return attemptId;
  }

  /** Исход резерва: `spent` — процесс стартовал, `released` — запуска не было. Трогает только резерв этого поколения. */
  async function settleLaunch(ref: SessionRef, attemptId: string, outcome: 'spent' | 'released'): Promise<void> {
    await updateMap(
      ref.projectPath,
      ref.workId,
      (map) => {
        settleAttempt(map, attemptId, generation, outcome);
      },
      { touch: false },
    ).catch((error: unknown) => {
      host.log.error('исход резерва бюджета не записался', { ref, attemptId, outcome, error: String(error) });
    });
  }

  // Закрываемые сейчас: между остановкой PTY и записью `closed` сессия успевает
  // побыть `sleeping`, и письмо в этот миг подняло бы её обратно.
  const closing = new Set<string>();
  const stoppedWhileStarting = new Set<string>();
  const grokTransfers = new Map<string, { ticket: number; cancelled: boolean; done: Promise<void> }>();
  const grokTerminals = new Map<string, { ticket: number; native: NativeGrokTerminal }>();
  const grokHomes = new Map<string, NativeGrokTerminal>();
  const launchSecrets = new Map<string, string[]>();
  /** Запуски общей песочницы `own` по ключу сессии: прокси и разбор самопроверки после выхода (задача 12.4). */
  const ownSandboxRuns = new Map<string, OwnSandboxRun>();
  /**
   * Ленты этих запусков: корень в `state` и наблюдение (`activity.watchOwnRoot`, семейства Claude и Codex). После записи
   * итога выхода лента переносится в папку работы, и наблюдение снимается: доска удаляет `state` позже (Р4, 12.5б).
   */
  const ownFeeds = new Map<string, { root: string; unwatch?: () => void; kimiCwd?: string }>();
  const releaseOwnFeed = (key: string): void => {
    ownFeeds.get(key)?.unwatch?.();
    ownFeeds.delete(key);
  };
  /** Сбой переноса итог запуска не меняет: лента — для чтения, ветка публикуется и без неё. */
  const keepOwnFeed = async (ref: SessionRef, key: string): Promise<void> => {
    const live = ownFeeds.get(key);
    if (live === undefined) return;
    try {
      const kept = path.join(workPaths(ref.projectPath, ref.workId).ownFeed, ref.sessionId);
      // Kimi читает ленту из дома CLI: `<дом>/sessions/…`.
      const target = live.kimiCwd === undefined ? kept : path.join(kept, KIMI_OWN_SESSIONS);
      const { files, skipped } = await carryOwnFeed(live.root, target);
      if (files > 0 && live.kimiCwd !== undefined) await bindOwnKimi(ref, { cwd: live.kimiCwd, home: await realpath(kept) });
      if (skipped > 0) host.log.warn('part of the own run transcript was not kept', { ref, files, skipped });
      if (files > 0 && live.unwatch !== undefined) await activity.addOwnFeed(await realpath(target));
    } catch (error) {
      host.log.warn('the own run transcript was not kept', { ref, error: String(error) });
    } finally {
      releaseOwnFeed(key);
    }
  };
  /** Подготовленное для запуска, который остановка хоста отменила: копия входа, токен и секреты на диске не остаются. */
  const dropOwnPrepared = (ref: SessionRef, clone: string): Promise<void> => dropPreparedRun(clone).catch((error: unknown) => {
    host.log.error('the prepared own run was not removed on shutdown', { ref, error: String(error) });
  });
  /** Сбой добивания последнего запуска общей песочницы по ключу сессии (`ownReapFailure`). */
  const ownReapFailures = new Map<string, string>();
  /** Запуски с токеном Claude из Настроек по ключу сессии (`ownTokenRun`). */
  const ownTokenRuns = new Set<string>();
  /** Запуск под общей песочницей: домен обновления входа, хвост вывода и итог выхода (`ownRunFault`). */
  interface OwnRun {
    proxy: OwnSandboxRun['proxy'];
    signIn: string;
    tail: string;
    startedAt: number;
    fault: OwnRunFault | null;
    kimi?: KimiRunWatch;
    /** Qwen (12.9): дошёл ли CLI до первого хода и есть ли к нему инструменты Parley. */
    qwen?: { started: boolean; blocked: boolean; restoreProject?: () => Promise<void> };
  }
  const ownRuns = new Map<string, OwnRun>();
  const ownCodexTool = feed.ownSandbox?.codexTools ?? createCodexToolsProbe({ warn: (text) => host.log.warn(text) });
  pty.on('output', (ref, data) => {
    const run = ownRuns.get(refKey(ref));
    if (run !== undefined) run.tail = `${run.tail}${data}`.slice(-OWN_OUTPUT_TAIL);
  });
  /**
   * Прокси отклонил обновление входа. Одного этого мало: на тот же домен могла пойти и команда агента. Вход не принят,
   * когда вместе с отказом ход кончился ошибкой или CLI вышел с ненулевым кодом.
   */
  const signInRefused = (run: { proxy: OwnSandboxRun['proxy']; signIn: string }): boolean =>
    run.proxy.refusals().some(({ target }) => target === `${run.signIn}:443`);

  /** Разговор Kimi запуска `own`: по этой привязке ленту читает то же место, что у обычного Kimi. Прочее в записи не трогается. */
  const bindOwnKimi = (ref: SessionRef, binding: KimiNativeBinding, id?: string): Promise<unknown> =>
    updateMap(ref.projectPath, ref.workId, (map) => {
      const current = map.sessions.find(item => item.id === ref.sessionId);
      if (current?.provider !== 'kimi') return;
      if (id !== undefined) current.providerSessionId = id;
      if (current.providerSessionId !== null) current.kimiNativeBinding = binding;
    }, { touch: false });
  const watchOwnKimi = (ref: SessionRef, home: string, cwd: string): KimiRunWatch => watchKimiRun({
    home, cwd,
    async bound(id) {
      // Запись старта сессии (`startSession`) идёт следом за процессом и id разговора не знает.
      await starting.get(refKey(ref));
      await bindOwnKimi(ref, { cwd, home }, id);
    },
    event(id, event) {
      if (event.kind === 'working' || event.kind === 'prompt') activity.kimiActivity(ref, 'working');
      if (event.kind === 'end') activity.kimiActivity(ref, 'ended');
      feed.kimiOwnEvent?.(ref, id, event);
    },
  });
  /**
   * Kimi или Qwen вышел (у Kimi журнал дочитан), и только потом решается итог. Сдано (`report`) — сбоя нет, с каким бы кодом CLI ни вышел:
   * он выходит сразу после ответа на `report`, раньше, чем доска успевает это увидеть. `code` — `null`, если остановил хост.
   */
  async function settleOneTurnRun(ref: SessionRef, run: OwnRun, code: number | null): Promise<void> {
    await run.kimi?.finish();
    if (code === null) return;
    const reported = await readMap(ref.projectPath, ref.workId)
      .then(map => map.sessions.find(item => item.id === ref.sessionId)?.result ?? null, () => null);
    if (reported !== null) return;
    if (run.kimi === undefined) {
      run.fault = run.qwen?.blocked === true ? NO_TOOLS : qwenExitFault(code, run.tail, signInRefused(run));
      return;
    }
    // Путь копии длинный и вытеснил бы с карточки саму причину: файлы в ней — относительно корня.
    const copy = ownFeeds.get(refKey(ref))?.kimiCwd;
    run.fault = run.kimi.fault() ?? (code === 0 ? { kind: 'unreported' }
      : signInRefused(run) ? { kind: 'sign-in' }
        : { kind: 'exited', code, line: cliErrorLine(copy === undefined ? run.tail : run.tail.replaceAll(`${copy}/`, '')) });
  }

  // Прерванные посреди хода на старте хоста (спека 10) — до согласия человека.
  let interruptedRefs: SessionRef[] = [];

  // Процесс вышел — сессия засыпает (спецификация 7.1): письмо её поднимет.
  // Итог `done`/`failed` — другая ось, выход процесса его не трогает.
  pty.on('exit', (ref, exit) => {
    const key = refKey(ref);
    const terminal = grokTerminals.get(key);
    if (terminal !== undefined) {
      grokTerminals.delete(key);
      if (grokTransfers.get(key)?.ticket !== terminal.ticket) feed.grok?.handoff.release(ref, terminal.ticket);
      void terminal.native.dispose().catch(() => {});
    }
    const sharedHome = grokHomes.get(key);
    if (sharedHome !== undefined) {
      grokHomes.delete(key);
      void sharedHome.dispose().catch(() => {});
      void feed.grok?.close(ref).catch(() => {});
    }
    kimiClaims.delete(key);
    const issuedGitGrant = gitWriteGrants.get(key);
    const cause = exitCauses.get(key);
    exitCauses.delete(key);
    const launchActor = launchActors.get(key);
    launchActors.delete(key);
    // Токен приёмника живёт, пока жив процесс: `SessionEnd` приходит до выхода, позже хуков нет.
    hooks?.unregister(ref);
    feed.agent?.unregister(ref);
    // Общая песочница: прокси закрывается вместе с запуском; метка самопроверки — отказ запуска с причиной (Р10).
    const sandboxRun = ownSandboxRuns.get(key);
    const ownRun = ownRuns.get(key);
    if (ownRun !== undefined && ownRun.kimi === undefined && ownRun.qwen === undefined && cause === undefined) {
      ownRun.fault = exit.exitCode === 0 ? null
        : signInRefused(ownRun) ? { kind: 'sign-in' } : { kind: 'exited', code: exit.exitCode, line: cliErrorLine(ownRun.tail) };
    }
    // До слушателей `stop`: захват спрашивает `ownReapFailure` сразу после остановки.
    if (exit.reap !== undefined && !exit.reap.ok) ownReapFailures.set(key, exit.reap.error);
    if (sandboxRun !== undefined) {
      ownSandboxRuns.delete(key);
    }
    const sandboxFinished = sandboxRun?.finish(exit).then((reason) => {
        if (reason === null) return;
        host.log.warn('own sandbox run refused', { ref, reason });
        host.broadcast('host.notice', {
          kind: 'launch-failed', ref, text: `session ${ref.sessionId}: ${reason}`, at: new Date().toISOString(),
        });
      }, (error: unknown) => host.log.warn('own sandbox run did not finish cleanly', { ref, error: String(error) }));
    const done = (starting.get(key) ?? Promise.resolve())
      .then(async () => {
        await sandboxFinished;
        // OpenCode: the server goes with its TUI (spec 4.2, Stop) — the last poll, then the group; never left behind.
        opencodeEvents?.detach(ref);
        await opencode?.stop(ref).catch((error: unknown) => {
          host.log.error('opencode server did not stop with its session', { ref, error: String(error) });
        });
        if (ownRun?.kimi !== undefined || ownRun?.qwen !== undefined) await settleOneTurnRun(ref, ownRun, cause === undefined ? exit.exitCode : null);
        try {
          await finishExited(
            ref.projectPath,
            ref.workId,
            ref.sessionId,
            {
              exitCode: exit.exitCode,
              signal: exit.signal ?? undefined,
            },
            // Лог берётся из индекса логов хоста: поиск по всей истории на выходе процесса (и на выключении хоста) не нужен.
            { logFileOf: () => activity.logFile(ref), logIndexOf: activity.ownLogIndex },
          );
        } finally {
          await endTaskSegments(ref);
          await keepOwnFeed(ref, key);
          if (issuedGitGrant === true) await checkGit(ref);
          else if (issuedGitGrant === undefined) {
            const map = await readMap(ref.projectPath, ref.workId);
            if (needsGitCheck(map.sessions.find(session => session.id === ref.sessionId), undefined)) await checkGit(ref);
          }
        }
        // Сторож тихих концовок: письмо только о Stop человека и о выходе без причины; служебная остановка молчит.
        if (cause === 'human') await endings?.stoppedByHuman(ref);
        else if (cause === undefined) {
          await endings?.exited(
            ref,
            { exitCode: exit.exitCode, ...(exit.signal === null ? {} : { signal: exit.signal }) },
            launchActor === undefined ? null : { by: launchActor.by, runMs: Date.now() - launchActor.startedAt },
          );
        }
      })
      .catch((error: unknown) => {
        host.log.error('переход сессии в sleeping не записался', { ref, error: String(error) });
      })
      .finally(() => {
        finalizing.delete(key);
      });
    finalizing.set(key, done);
  });

  // OpenCode: a server that dies while its TUI lives fails the session with a readable reason, and the TUI goes too
  // (spec 2026-11-12, 4.2 "Server dies first"). The stop is quiet: the notice already tells the human why.
  opencode?.onExit((ref, exit) => {
    void (async () => {
      const text = `${sessionTag(ref.sessionId)} failed: ${exit.reason}${exit.code === null ? '' : ` (exit code ${exit.code})`}. Resume it to start a new server.`;
      try {
        await updateMap(ref.projectPath, ref.workId, (map) => {
          const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
          if (session !== undefined && session.lifecycle !== 'closed') setResult(map, ref.sessionId, 'failed');
        });
      } catch (error) {
        host.log.error('opencode session failure was not recorded', { ref, error: String(error) });
      }
      host.broadcast('host.notice', { kind: 'launch-failed', ref, text, at: new Date().toISOString() });
      opencodeEvents?.detach(ref);
      await stop(ref).catch((error: unknown) => {
        host.log.error('opencode TUI did not stop after its server', { ref, error: String(error) });
      });
    })();
  });

  /**
   * Адрес приёмника хуков для запуска — `claude` не ниже `FEED_MIN_VERSION` и `codex` не ниже
   * `CODEX_FEED_MIN_VERSION`, у Codex ещё и в режиме `parley` настройки `codexWriteApprovals` (хукам нужно доверие
   * человека, спека 2026-10-07, решение 9; `codexHooksWanted`). Версия — проба старта хоста по команде провайдера
   * (короткая, ждём её); нет версии, старый CLI и прочие провайдеры — без хуков, окно покажет терминал.
   */
  async function feedHookUrl(provider: string): Promise<string | undefined> {
    if (provider === 'kimi') return hooks?.url() ?? undefined;
    const hooked = byFamily(provider, { claude: 'claude' as const, codex: 'codex' as const, qwen: 'qwen' as const, opencode: null, neutral: null });
    if (hooked === null || hooks === undefined || providerVersions === undefined) return undefined;
    const codex = hooked === 'codex';
    const url = hooks.url();
    if (url === null) return undefined;
    if (codex && !codexHooksWanted((await loadConfig()).config)) return undefined;
    await providerVersions.ready;
    const entry = (await loadProviders())[provider];
    if (entry === undefined) return undefined;
    const version = providerVersions.get(entry.runner.command);
    if (version === null) return undefined;
    // Qwen Code: the HTTP hook route is required (spec 2026-11-11, 3.3) and verified from the entry's `minVersion`.
    if (hooked === 'qwen') return entry.runner.minVersion !== undefined && feedSupported(version, entry.runner.minVersion) ? url : undefined;
    return (codex ? codexFeedSupported(version) : feedSupported(version)) ? url : undefined;
  }

  /** Версия CLI провайдера из пробы старта хоста (ждём её, как `feedHookUrl`); проб нет или версия не узнана — `null`. */
  async function providerVersionOf(provider: string): Promise<string | null> {
    if (providerVersions === undefined) return null;
    await providerVersions.ready;
    const entry = (await loadProviders())[provider];
    return entry === undefined ? null : providerVersions.get(entry.runner.command);
  }

  // Уведомление о старом Codex — раз на процесс хоста, а не на каждый запуск.
  let autoUnsupportedNoticed = false;

  /**
   * Режим одобрений запуска Codex (спека 2026-10-21, 5.2): настройка и проба версии. `auto` на старом Codex —
   * `terminal`, и об этом одно уведомление `codex-auto-unsupported` на процесс хоста.
   */
  async function codexApprovalsFor(ref: SessionRef, provider: string): Promise<CodexWriteApprovals> {
    const { config } = await loadConfig();
    const version = await providerVersionOf(provider);
    const mode = effectiveCodexWriteApprovals(config, version);
    if (config.codexWriteApprovals === 'auto' && mode === 'terminal' && !autoUnsupportedNoticed) {
      autoUnsupportedNoticed = true;
      host.log.warn('codex: режим auto не поддержан этой версией, запуск как terminal', { version, min: CODEX_AUTO_MIN_VERSION });
      if (version !== null) {
        host.broadcast('host.notice', {
          kind: 'codex-auto-unsupported',
          ref,
          text: hostText('autoReviewUnavailable', { version, minimum: CODEX_AUTO_MIN_VERSION }).in(host.locale?.()),
          at: new Date().toISOString(),
        });
      }
    }
    return mode;
  }

  async function readyProvider(provider: string, recorded = false): Promise<ProviderEntry> {
    const entry = (await loadProviders())[provider];
    // Записанная сессия удалённого провайдера — не ошибка ввода: она цела и ждёт, пока человек продолжит её на другом
    // провайдере. `conflict`: состояние сессии не даёт запуск, а не запрос сломан.
    if (entry === undefined && recorded) {
      throw new HostError('conflict', hostText('removedProviderSwitch', { provider }));
    }
    if (entry === undefined) throw new HostError('bad_request', hostText('unknownProvider', { provider, lookup: 'get_map {field: "providers"}' }));
    const readiness = await providerReadiness(entry, {
      ...(providerVersions === undefined ? {} : { probeVersion: (command) => providerVersions.fresh(command) }),
      signedIn: entry.account === undefined && entry.family !== 'grok' ? null : ((await feed.signedIn?.(entry.id)) ?? null),
    });
    const refusal = providerReadinessError(entry, readiness);
    if (refusal !== null) throw new HostError('bad_request', refusal,
      entry.id === 'kimi' && readiness.needs === 'cli' ? { reason: 'kimi-missing-cli' } : undefined);
    return entry;
  }

  /**
   * PTY жив, а карта говорит `sleeping`: запись старта когда-то не удалась. Окно по карте показывает Resume, а запуск
   * на живом процессе нового не начинает — без починки кнопка молчала бы. Дописываем `active` с приметами того же процесса.
   */
  async function repairLive(ref: SessionRef, handle: PtyHandle): Promise<void> {
    const key = refKey(ref);
    launching.add(key);
    const repaired = (async () => {
      const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(
        (candidate) => candidate.id === ref.sessionId,
      );
      if (session?.lifecycle !== 'sleeping') return;
      host.log.warn('карта отставала от живого процесса — сессия снова active', { ref, pid: handle.pid });
      await startSession(ref.projectPath, ref.workId, ref.sessionId, null, {
        pid: handle.pid,
        startedAtProcess: await processStartedAt(handle.pid),
        launchedBy: 'host',
      });
      await startTaskSegments(ref);
    })();
    // Как у запуска: выход процесса посреди починки пишет `sleeping` только после неё — иначе `active` с мёртвым pid.
    starting.set(key, repaired.catch(() => {}));
    try {
      await repaired;
    } finally {
      starting.delete(key);
      launching.delete(key);
    }
  }

  /** Ждёт окончания идущей уборки копии этой сессии (ошибку уборки не видит). */
  async function afterSweep(ref: SessionRef): Promise<void> {
    const sweep = sweeping.get(refKey(ref));
    if (sweep !== undefined) await sweep.catch(() => {});
  }

  /** Исход запуска и, для `held`, причина удержания; запись причины живёт ровно один вызов — подъёмы и продолжения её не копят. */
  async function launchDetailed(
    ref: SessionRef,
    mode: LaunchMode,
    options: LaunchChoice = {},
  ): Promise<{ outcome: LaunchOutcome; heldKind?: 'folder-trust' | 'project-mcp' }> {
    const key = refKey(ref);
    await afterSweep(ref);
    const preparedGuest = findGuestSession(ref);
    if (preparedGuest && createGuestStore(preparedGuest).state().state === 'closed') throw guestUnavailable('Finish has closed this guest session');
    if (preparedGuest && createGuestStore(preparedGuest).operation() && !guestCreating.has(key)) throw guestUnavailable('A guest lifecycle operation is in progress');
    // Шаг флоу несёт поручение: «уже запущена» ответило бы, что агент его получил.
    if (options.flowStep !== undefined && (launching.has(key) || closing.has(key) || grokTransfers.has(key) || pty.get(ref) !== undefined)) {
      throw new HostError('conflict', hostText('flowSessionLive'));
    }
    if (launching.has(key) || closing.has(key) || grokTransfers.has(key)) return { outcome: 'started' };
    const live = pty.get(ref);
    if (live !== undefined) {
      await repairLive(ref, live);
      return { outcome: 'started' };
    }
    launching.add(key);
    try {
      const outcome = await launchHeld(ref, mode, options, true);
      const heldKind = outcome === 'held' ? heldKinds.get(key) ?? 'folder-trust' : undefined;
      return heldKind === undefined ? { outcome } : { outcome, heldKind };
    } finally {
      launching.delete(key);
      stoppedWhileStarting.delete(key);
      heldKinds.delete(key);
    }
  }

  async function launch(ref: SessionRef, mode: LaunchMode, options: LaunchChoice = {}): Promise<LaunchOutcome> {
    try {
      return (await launchDetailed(ref, mode, options)).outcome;
    } catch (error) {
      // Закрытие сессии идёт после снятия блокировки запуска, включая запуск из очереди машины.
      if (error instanceof ScheduledBoardStartRefused) await feed.scheduledBoardStart?.cancel(ref, error.problem);
      throw error;
    }
  }

  /**
   * Тело запуска под ключом `launching`, который держит вызывающий: `launch` — на один запуск, `switchAgent` — на всю
   * замену агента (спека замены агента, 6.3). `notify: false` — об отказе скажет сам вызывающий.
   */
  /** Почему запуск удержан: `createInteractive` отдаёт это вызывающему как `held`. */
  const heldKinds = new Map<string, 'folder-trust' | 'project-mcp'>();

  async function launchHeld(
    ref: SessionRef,
    requested: LaunchMode,
    choice: LaunchChoice = {},
    notify = true,
  ): Promise<LaunchOutcome> {
    const key = refKey(ref);
    let mode = requested;
    let options = choice;
    // Замена, чей запуск это: отказ запуска её снимает (5.3 шаг 9).
    let switchingId: string | undefined;
    const timer = createStepTimer();
    let failed = true;
    let held = false;
    // Запуск встал в очередь машины: в журнале шагов это не отказ.
    let queued = false;
    let loggedProvider: string | undefined;
    // Резерв слота бюджета держится до исхода: процесс стартовал — `spent`, любой отказ до старта — `released`.
    let attemptId: string | null = null;
    // Слот машины, взятый у сервиса ёмкости (`start` и `overflow`): держится до старта процесса или отказа запуска.
    let machineReserved = false;
    // Запуск прошёл сверх потолка машины: текст уведомления человеку готов, уходит после старта.
    let overLimit: string | null = null;
    let processStarted = false;
    let scheduledFromQueue = false;
    /** Намерение запуска этапа флоу записано, а процесс ещё нет: сбой отсюда — неизвестный исход. */
    let flowBegun: FlowAdmission | undefined;
    let agentChannel: { url: string; token: string } | undefined;
    let dropQwenTrust: (() => Promise<void>) | undefined;
    let ownStartEnded: (() => void) | undefined;
    try {
      refuseShuttingDown();
      const map = await timer.step('readMap', () => readMap(ref.projectPath, ref.workId));
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) {
        throw new Error(`session ${ref.sessionId} is not in the map of workspace ${ref.workId}`);
      }
      loggedProvider = session.provider;
      // Закрытая не поднимается ничем (спека 7.1): процесс без пути в `active` жил бы без записи в карте.
      if (session.lifecycle === 'closed') {
        throw new Error(`session ${ref.sessionId} is closed`);
      }
      // Сессию снятого режима Autonomous не поднимает ни кнопка, ни письмо: её можно только закрыть.
      if (isEngineSession(session)) throw new HostError('bad_request', hostText('retiredEngineSession'));
      const guest = session.guest !== undefined || session.guestLaunch !== undefined || findGuestSession(ref) !== null;
      // A trusted guest launches like an ordinary session; only the sandboxed one takes the restricted guest branches below.
      const sandboxed = guest && !isTrustedGuest(session);
      if (guest) await verifyGuestSession(ref, guestChecks, 'launch', !guestCreating.has(key));
      let flow: FlowAdmission | undefined;
      if (isFlowSession(session) || options.flowStep !== undefined) {
        if (feed.flow === undefined || options.flowStep === undefined || !isFlowSession(session)) throw new HostError('conflict', hostText('flowSessionPanel'));
        flow = await feed.flow.check(ref, session, options.flowStep);
        // Модель, текст и вид запуска — из попытки: выбор вызывающего сюда не доходит.
        mode = flow.first ? 'launch' : 'resume';
        options = { flowStep: options.flowStep, ...(options.by === undefined ? {} : { by: options.by }), ...(flow.prompt === undefined ? {} : { prompt: flow.prompt }) };
      }
      /** Сверяет папку этапа вплотную к созданию каждого его процесса. */
      let verifyCwd: ((cwd: string) => void) | undefined;
      const beginFlow = async (): Promise<void> => {
        if (flow === undefined || flowBegun !== undefined) return;
        if (stoppedWhileStarting.has(key) || closing.has(key)) throw new FlowStartRefused(hostText('flowStepStale'));
        verifyCwd = await feed.flow!.begin(ref, flow);
        flowBegun = flow;
        if (stoppedWhileStarting.has(key) || closing.has(key)) throw new FlowStartRefused(hostText('flowStepStale'));
      };
      const scheduled = session.scheduledAgent === true;
      // Права на папку проверяем без карточек согласия: ответить на них посреди автоматического запуска некому.
      const unattended = scheduled || flow !== undefined;
      if (scheduled && (session.origin !== 'board' || session.workspace !== undefined)) throw new ScheduledBoardStartRefused();
      scheduledFromQueue = scheduled && session.queued != null;
      const legacyTimer = !scheduled && session.origin === 'board' && feed.legacyScheduledSession?.(ref, session) === true;
      // The role checked against the card is the same file snapshot the launch plan receives.
      const timerRole = scheduled ? sessionRole(session) : null;
      const parsed = timerRole?.source === 'parley' ? await readParleyAgent(timerRole.name) : null;
      const timerAgent = parsed?.status === 'valid' && parsed.agent.mode === 'session' ? parsed.agent : undefined;
      if (scheduled && timerAgent === undefined) throw new ScheduledBoardStartRefused();
      const profile = timerAgent === undefined ? undefined : {
        agent: timerAgent.stem, agentHash: timerAgent.hash, provider: session.provider,
        model: choice.model === undefined ? session.model ?? null : choice.model,
      };
      const timerStart = scheduled || (session.lifecycle === 'pending' && legacyTimer && feed.scheduledBoardStart !== undefined);
      const verifyTimer = async (): Promise<void> => {
        if (!(await feed.scheduledBoardStart?.allowed(ref, profile).catch(() => false)) || stoppedWhileStarting.has(key) || closing.has(key)) {
          throw new ScheduledBoardStartRefused();
        }
      };
      if (timerStart) await verifyTimer();
      if (legacyTimer && !isOwnSession(session)) {
        throw new HostError('bad_request', hostText('scheduledSessionLegacy'));
      }
      if (session.kimiNativeBootstrap?.phase === 'rotating') {
        throw new HostError('conflict', KIMI_BOOTSTRAP_INTERRUPTED);
      }
      if (session.kimiNativeBootstrap?.phase === 'reserved') {
        const unsafeRecord = !noKimiConversation(session) || (session.lifecycle !== 'pending' && session.lifecycle !== 'sleeping');
        const unverifiedRetry = session.pid !== null &&
          ((options.by !== undefined && options.by !== 'human') || (await checkSession(session)).alive);
        if (unsafeRecord || unverifiedRetry) {
          throw new HostError('conflict', 'Kimi startup is not ready. Stop any remaining process and resume this session yourself to retry.');
        }
      }
      // Архив освобождает процессы агентов: до Reopen сессии работы не поднимает ни письмо, ни человек.
      if (map.work.status === 'archived') {
        throw new HostError('conflict', hostText('reopenWorkspace', { workId: ref.workId }));
      }
      // Первый запуск нового агента после замены (спека замены агента, 5.3): новый разговор с пакетом передачи — и у
      // самой замены, и у Resume после отказа, и после согласия на папку Codex.
      if (flow === undefined && options.handover === undefined && options.forkFrom === undefined && mode !== 'new') {
        if (awaitingAgent(session)) {
          mode = 'launch';
          options = { ...options, handover: pendingHandovers.get(key) ?? (await recollectHandover(ref, session)) };
        } else if (await forkWithoutFile(session)) {
          // Форк стартовал и вышел, не записав разговор (5.4.1): тот же форк заново, а не голый бриф под его id.
          const retry = await reforkOf(ref, session);
          if (retry === null) {
            mode = 'launch';
            options = { ...options, handover: await recollectHandover(ref, session) };
          } else {
            mode = 'resume';
            options = { ...options, forkFrom: retry.from, prompt: [retry.note, options.prompt ?? ''].filter((part) => part !== '').join('\n\n') };
          }
        }
      }
      // Сессия `own` поднимается один раз, первым запуском (задача 11.2 плана agents v2): ни продолжения, ни пробуждения.
      if (isOwnSession(session) && (mode !== 'launch' || session.lifecycle !== 'pending')) {
        throw new HostError('conflict', hostText('ownSessionNoResume'));
      }
      switchingId = session.switching?.id;

      // Первым: отказ готовности провайдера не оставляет следа в карте, в том числе резерва бюджета.
      const entry = await timer.step('provider', () => readyProvider(session.provider, true));
      const scheduledClaude = scheduled && isClaudeCode(entry);
      const worktreeRefused = () => flow === undefined
        ? new ScheduledBoardStartRefused(hostText('scheduledSessionWorktree'))
        : new FlowStartRefused(hostText('flowCopyReplaced', { path: session.worktree?.path ?? '' }));
      const trustRefused = (problem: HostText) => flow === undefined
        ? new ScheduledBoardStartRefused(problem) : new FlowStartRefused(hostText('flowSessionTrust', { provider: providerLabel(entry) }));
      const branch = session.worktree?.branch;
      const branchSuffix = `${ref.workId}/${ref.sessionId}`;
      if (scheduled && session.worktree !== null
        && branch !== `${BRANCH_PREFIX}${branchSuffix}` && branch !== `harnas/${branchSuffix}`) throw worktreeRefused();
      const verifyScheduledTrust = async (cwd?: string, spawnEnv?: NodeJS.ProcessEnv) => {
        let trustPath = ref.projectPath;
        if (cwd !== undefined && (cwd !== ref.projectPath || session.worktree !== null)) {
          if (cwd !== session.worktree?.path || !(await lstat(cwd).then(info => info.isDirectory(), () => false))) throw worktreeRefused();
          const project = await resolveSharedProjectContext(ref.projectPath);
          if (project.kind !== 'git') throw worktreeRefused();
          const commonDir = path.join(project.mainRoot, '.git');
          const gitDir = await checkoutGitDir(commonDir, cwd);
          if (gitDir === null || gitDir === commonDir) throw worktreeRefused();
          const head = await readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => '');
          if (head.trim() !== `ref: refs/heads/${branch}`) throw worktreeRefused();
          if (entry.family === 'grok') trustPath = project.mainRoot;
        }
        const kimiBinding = session.kimiNativeBinding ?? session.kimiTerminal ?? session.kimiChatCheckpoint;
        const trust = await scheduledLaunchTrust(entry, trustPath, cwd ?? ref.projectPath, kimiBinding?.home, spawnEnv);
        if (trust.problem !== null) throw trustRefused(trust.problem);
        return trust;
      };
      if (unattended) await verifyScheduledTrust();
      if (entry.family === 'grok' && feed.grok === undefined) {
        throw new HostError('conflict', 'The Grok ACP runtime is unavailable.');
      }

      // Общая песочница (задачи 12.4, 12.5): сессия `own` идёт только под ней и только при готовом допуске. Непригодная
      // запись (подмена команды, адрес) отказывает раньше, Claude по подписке без токена агентов (12.11) — тоже. Прочим сессиям токен не читается.
      const claudeToken = isOwnSession(session) && ownCopyKind(entry) === 'subscription' && await readClaudeToken() !== null;
      if (isOwnSession(session)) {
        const block = ownRunBlock(entry, claudeToken);
        if (block !== null) throw new HostError('bad_request', ownCopyBlockText(entry, block));
      }
      const sandboxAdapter = isOwnSession(session) ? ownSandboxAdapter(entry, feed.ownSandbox?.adapters, claudeToken) : undefined;
      if (sandboxAdapter !== undefined) {
        const problem = await ownSandboxProblem(feed.ownSandbox?.gate ?? OWN_SANDBOX_DEFAULT_GATE);
        if (problem !== null) {
          host.log.warn('own sandbox is unavailable, the run is refused', { ref, reason: problem.reason });
          throw new HostError('bad_request', ownSandboxText(problem));
        }
      }

      // Первый запуск после замены: роль могла остаться чужой для провайдера (карта 0.32.0, замена 0.35.0) или каталог
      // ролей сменился между заменой и запуском. Та же проверка, что в `runSwitch`; роль чинится в карте до плана запуска.
      // Потерю read-only молча не чинит (спека 2026-11-12, 2.6–2.7): отказ называет выход, карта не тронута.
      if (awaitingAgent(session)) {
        const before = sessionRole(session);
        const { change } = await timer.step('roleFit', () => roleChangeAt(roleCwd(ref, session), entry, before));
        if (change?.readOnlyLost === true) {
          const last = session.previousAgents?.at(-1);
          const locale = host.locale?.();
          const back = last === undefined
            ? hostText('roleAnotherProvider').in(locale)
            : hostText('roleOnProvider', { provider: labelOf(await loadProviders(), last.provider) }).in(locale);
          const target = providerLabel(entry);
          const [cause = change.text] = change.text.split(hostText('roleContinuationMarker').in(locale));
          const text = hostText('roleReadOnlyResume', { cause, session: sessionMention(ref.sessionId), back, target }).in(locale);
          // Окно показывает текст хоста только у `role-missing` (у `launch-failed` — общий): тот же текст и туда.
          host.broadcast('host.notice', { kind: 'role-missing', ref, text, at: new Date().toISOString() });
          throw new HostError('conflict', text, { reason: HOST_ERROR_REASONS.roleChange });
        }
        if (change !== null) {
          const after = roleAfter(change);
          await updateMap(ref.projectPath, ref.workId, (current) => {
            const record = current.sessions.find((candidate) => candidate.id === ref.sessionId);
            if (record === undefined) return;
            record.role = after;
            delete record.agent;
            const last = record.previousAgents?.at(-1);
            if (last !== undefined && last.role === undefined) last.role = before;
          });
          session.role = after;
          delete session.agent;
          host.broadcast('host.notice', {
            kind: 'role-missing',
            ref,
            text: hostText('roleLaunchChanged', {
              session: sessionTag(ref.sessionId), role: roleId(before) ?? change.from, target: providerLabel(entry),
              after: after === null ? hostText('roleWithout').in(host.locale?.()) : hostText('roleAs', { role: roleId(after)! }).in(host.locale?.()),
            }).in(host.locale?.()),
            at: new Date().toISOString(),
          });
        }
      }

      // Согласие человека на папку (спека 2026-10-21, 4.2) — до бюджета, worktree, скилла и PARLEY.md: удержанный запуск
      // ничего не оставляет. Только Codex: у Claude, GLM и своих провайдеров экрана доверия Parley не заменяет.
      // Нет согласия — карточка и `held`; есть — ключи доверия считаются ниже, уже после создания worktree.
      let trusted = false;
      // Qwen Code has folder trust off by default (Q10): no consent screen to replace.
      // Codex под общей песочницей (12.7) доверяет только папке копии, из своего `config.toml`: спрашивать не о чем.
      // Guest trust is confined to its verified clone; its runtime never grants trust to the source folder.
      if (!sandboxed && sandboxAdapter === undefined && byFamily(session.provider, { claude: false, codex: true, qwen: false, opencode: false, neutral: false })) {
        trusted = await timer.step('trust', () => isTrusted(ref.projectPath));
        if (!trusted && unattended) throw trustRefused(hostText('scheduledSessionTrust'));
        if (!trusted && feed.consents !== undefined) {
          const by = options.by ?? 'human';
          // Кто просил: подъём и ручной resume — `resume`, человек и доска — `launch`, агент (`create_session`, автозапуск) —
          // `agent`; сессия просившего — родитель записи или тот, чей id пришёл как `by` (`create_session` ставит его).
          const requester = session.parent ?? (map.sessions.some((candidate) => candidate.id === by) ? by : undefined);
          feed.consents.request(
            {
              projectPath: ref.projectPath,
              folder: await trustKey(ref.projectPath),
              requestedBy: {
                // Запуск доски — это Delegate человека, не просьба агента: `launch`, без сессии просившего.
                source: mode === 'resume' ? 'resume' : by === 'human' || by === 'board' ? 'launch' : 'agent',
                ...(requester === undefined ? {} : { sessionId: requester }),
                workId: ref.workId,
                label: session.label,
              },
            },
            // `new` — быстрая сессия без промпта; после согласия она поднимается обычным запуском.
            { ref, mode: mode === 'resume' ? 'resume' : 'launch', by },
          );
          heldKinds.set(key, 'folder-trust');
          held = true;
          failed = false;
          return 'held';
        }
      }

      // Серверы MCP из `.mcp.json` (спека 2026-11-02, 7): только Claude-семейство (команда `claude`: Claude, GLM, свои).
      // Серверы без решения — карточка и `held`, до бюджета, worktree и процесса, как у доверия к папке Codex. Папка —
      // worktree сессии, если он уже есть, иначе проект: решение хранится по репозиторию и от выбора не зависит.
      // Сессия `own` запускается с `--strict-mcp-config` и без `.mcp.json`: спрашивать о его серверах нечего.
      if (!unattended && entry.runner.command === 'claude' && !isOwnSession(session) && feed.projectMcp !== undefined && feed.consents?.requestProjectMcp !== undefined) {
        const found = await timer.step('projectMcp', () => feed.projectMcp!.inspect(session.workspace?.path ?? session.worktree?.path ?? ref.projectPath, { configDir: claudeConfigDirFor(entry, process.env) }));
        if (found.undecided.length > 0) {
          const by = options.by ?? 'human';
          const requester = session.parent ?? (map.sessions.some((candidate) => candidate.id === by) ? by : undefined);
          const card = feed.consents.requestProjectMcp(
            {
              projectPath: ref.projectPath,
              repo: found.repo,
              servers: found.undecided,
              requestedBy: {
                // Запуск доски — это Delegate человека, не просьба агента: `launch`, без сессии просившего.
                source: mode === 'resume' ? 'resume' : by === 'human' || by === 'board' ? 'launch' : 'agent',
                ...(requester === undefined ? {} : { sessionId: requester }),
                workId: ref.workId,
                label: session.label,
              },
            },
            { ref, mode: mode === 'resume' ? 'resume' : 'launch', by },
          );
          // `null` — решение о всех этих серверах уже записано (человек решил, пока запуск готовился): запуск идёт сразу.
          if (card !== null) {
            heldKinds.set(key, 'project-mcp');
            held = true;
            failed = false;
            return 'held';
          }
        }
      }

      // Допуск — до worktree, скилла и процесса: исчерпанный бюджет не создаёт ничего.
      attemptId = await timer.step('reserve', () => reserveLaunch(ref, session.parent, mode, options.by ?? 'human'));

      // Потолок машины (спека ёмкости, 4.2) — после бюджета работы и тоже до worktree: очередь не оставляет ни каталога,
      // ни скилла, ни процесса. Нет сервиса ёмкости — нет и допуска.
      if (capacity !== undefined) {
        const launchClass = options.launchClass ?? launchClassOf(options.by);
        const ticket = await timer.step('machine', () => capacity.admit({ ref, launchClass }));
        // Движок в очередь не встаёт: допуск отвечает ему `start`.
        if (ticket.kind === 'queue') {
          // Резерв работы снимается раньше записи очереди и насоса: насос может тут же продвинуть эту запись, а после его
          // вызова `launch` ничего не ждёт и сразу отпускает ключ `launching` — иначе запуск насоса упёрся бы в него.
          await settleLaunch(ref, attemptId, 'released');
          attemptId = null;
          await timer.step('queue', () => updateMap(
            ref.projectPath,
            ref.workId,
            (current) => {
              const target = current.sessions.find((candidate) => candidate.id === ref.sessionId);
              // Сессию успели закрыть или поднять другим путём: ждать слота нечему, а запись очереди так и осталась бы.
              if (target === undefined || target.lifecycle === 'closed' || target.lifecycle === 'active') return;
              target.queued = mergeQueued(target.queued, {
                class: launchClass,
                mode: requested,
                by: options.by ?? 'human',
                at: new Date().toISOString(),
                reason: ticket.reason,
                live: ticket.live,
                limit: ticket.limit,
                ...(options.flowStep === undefined ? {} : { flowStep: options.flowStep }),
              });
            },
            // Служебная запись, не событие работы: карточка работы не всплывает в сайдбаре.
            { touch: false },
          ));
          host.log.info('запуск ждёт в очереди машины', {
            ref, class: launchClass, reason: ticket.reason, live: ticket.live, limit: ticket.limit,
          });
          queued = true;
          failed = false;
          capacity.pump();
          return 'queued';
        }
        machineReserved = true;
        if (ticket.kind === 'overflow') {
          overLimit = ticket.reason === 'machine-limit'
            ? `${sessionTag(ref.sessionId)} started over the machine limit (${ticket.live + 1}/${ticket.limit})`
            : `${sessionTag(ref.sessionId)} started while memory is critical`;
        }
      }

      // Worktree запланирован (`plannedWorktree` в `create()` или в старой карте
      // в core), но каталога на диске ещё нет — заводим его перед первым же
      // запуском, в том числе перед `resume` прерванной сессии (спека 8.1–8.3).
      // Убранная копия (`removedAt` или каталог пропал) поднимается из своей ветки (`reuseBranch`).
      const planned = session.worktree;
      let needsWorktree = false;
      // Копия этапа создана и помечена, а записать это в карту прежний хост не успел: продолжаем с этого места.
      let unrecorded = false;
      if (planned !== null) {
        needsWorktree = planned.createdAt === null || Boolean(planned.removedAt);
        if (flow !== undefined) {
          needsWorktree = await feed.flow!.copy(ref, planned, flow) === 'create';
          if (!needsWorktree) await verifyScheduledTrust(planned.path);
          unrecorded = !needsWorktree && planned.createdAt === null;
        } else if (scheduled) {
          const exists = await lstat(planned.path).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw worktreeRefused();
          });
          if (exists) await verifyScheduledTrust(planned.path);
          needsWorktree = !exists;
        } else if (!needsWorktree) {
          try {
            await stat(planned.path);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            needsWorktree = code === 'ENOENT' || code === 'ENOTDIR';
          }
        }
      }
      if (planned !== null && (needsWorktree || unrecorded)) {
        const worktree = planned;
        const reuseBranch = flow === undefined && worktree.createdAt !== null;
        try {
          if (!unrecorded) await timer.step('worktree', () => createWorktree(ref.projectPath, worktree, { reuseBranch }));
          if (flow !== undefined && !unrecorded) await feed.flow!.claim(ref, worktree);
        } catch (error) {
          const text = hostText('worktreeCreateFailed', { session: sessionTag(ref.sessionId), detail: (error as Error).message });
          host.broadcast('host.notice', {
            kind: 'launch-failed',
            ref,
            text: text.in(host.locale?.()),
            at: new Date().toISOString(),
          });
          const parentId = session.parent;
          if (parentId !== null) {
            try {
              await writeLettersAsync(ref.projectPath, ref.workId, (letters, current) => {
                if (current.sessions.some((candidate) => candidate.id === parentId)) {
                  letters.add({ roomId: null, from: SYSTEM, to: [parentId], text: text.english, kind: 'note' });
                }
              });
            } catch (mapError) {
              host.log.error('письмо о несозданном worktree не записалось', {
                ref,
                error: String(mapError),
              });
            }
          }
          throw error;
        }
        const createdAt = new Date().toISOString();
        worktree.createdAt = createdAt;
        delete worktree.removedAt;
        await timer.step('worktree', () => updateMap(ref.projectPath, ref.workId, (current) => {
          const target = current.sessions.find((candidate) => candidate.id === ref.sessionId);
          if (target?.worktree !== null && target?.worktree !== undefined) {
            target.worktree.createdAt = createdAt;
            delete target.worktree.removedAt;
          }
        }));
        if (unattended) await verifyScheduledTrust(worktree.path);

        // Клон зависимостей из основной копии (сбой шага запуск не останавливает: `run` не бросает).
        const seed = await timer.step('deps', () => depsSeeder.run(ref, worktree));
        if (seed !== null || worktree.seed !== undefined) {
          // Итог клона не должен ронять запуск: не записался в карту — сессия всё равно стартует.
          try {
            await timer.step('deps', () => updateMap(ref.projectPath, ref.workId, (current) => {
              const target = current.sessions.find((candidate) => candidate.id === ref.sessionId);
              if (target?.worktree === null || target?.worktree === undefined) return;
              if (seed !== null) target.worktree.seed = seed;
              else delete target.worktree.seed;
            }, { touch: false }));
            if (seed !== null) worktree.seed = seed;
            else delete worktree.seed;
          } catch (error) {
            host.log.error('итог клона зависимостей не записался в карту', { ref, error: String(error) });
          }
        }
        // Копия поднята из ветки: сессия, у которой каталог убрали, узнаёт об этом заметкой (в брифе первого запуска это не нужно).
        if (reuseBranch) {
          const restored = `Your worktree folder was removed while this session was not running and is restored from branch \`${worktree.branch}\`. Its commits are intact.`;
          const text = seed === null ? restored : `${restored} ${describeSeed(seed)}`;
          try {
            await writeLettersAsync(ref.projectPath, ref.workId, (letters, current) => {
              if (current.sessions.some((candidate) => candidate.id === ref.sessionId)) {
                letters.add({ roomId: null, from: SYSTEM, to: [ref.sessionId], text, kind: 'note' });
              }
            });
          } catch (mapError) {
            host.log.error('заметка о поднятой копии не записалась', { ref, error: String(mapError) });
          }
        }
      }

      // Скилл ставится после worktree: его корень к этому моменту уже на диске. Сбой установки запуск не
      // останавливает — `installSkill` его не бросает.
      if (!sandboxed) await timer.step('skill', () => installSkill(ref, session.worktree?.path ?? null));
      try {
        if (!sandboxed) {
          const result = await timer.step('parleyMd', () => ensureParleyMd(ref.projectPath));
          if (result.receiptError && !creationWarnings.has(ref.projectPath)) {
            creationWarnings.add(ref.projectPath);
            host.log.warn('PARLEY.md accounting could not be completed; automatic recreation is suppressed', { projectPath: ref.projectPath });
          }
          if (result.created) host.broadcast('host.notice', {
            kind: 'parley-md-created', ref,
            text: hostText('teamRulesAdded').in(host.locale?.()), at: new Date().toISOString(),
          });
        }
      } catch {
        if (!creationWarnings.has(ref.projectPath)) {
          creationWarnings.add(ref.projectPath);
          host.log.warn('Parley could not create PARLEY.md; this session still starts', { projectPath: ref.projectPath });
        }
      }

      const { hookUrl, codexHookCommand, packetBridge } = await timer.step('hooks', async () => {
        if (sandboxed) return { hookUrl: hooks?.url() ?? undefined, codexHookCommand: undefined, packetBridge: undefined };
        // Codex под общей песочницей хуков не получает (им нужно доверие человека): сигналы — терминал и журнал.
        // Kimi в режиме `-p` хуков не зовёт: сигналы — его журнал (`kimi-run.ts`).
        if (sandboxAdapter?.signals === 'codex-bridge' || sandboxAdapter?.signals === 'kimi-wire') return { hookUrl: undefined, codexHookCommand: undefined, packetBridge: undefined };
        const url = await feedHookUrl(session.provider);
        const codexCommand = url !== undefined && byFamily(session.provider, { claude: false, codex: true, qwen: false, opencode: false, neutral: false })
          ? await feed.codexHookCommand?.() : undefined;
        // Мост пакета — только провайдер `claude` и только при действующей регистрации хуков (есть адрес приёмника).
        // Опыт: плечо «контроль» моста не получает никогда, сессия без плеча — только пока опыт не идёт (`packetGate`).
        const bridge = !sandboxed && url !== undefined && session.provider === 'claude' && feed.packetHook !== undefined &&
          packetGate(session, (await loadConfig()).config.roomPacketTrial).ok
          ? await feed.packetHook() : undefined;
        return { hookUrl: url, codexHookCommand: codexCommand, packetBridge: bridge };
      });
      const roleCatalog: RoleCatalog | undefined = timerAgent !== undefined
        ? {
            roles: [{
              id: timerAgent.id, source: 'parley', name: timerAgent.name, description: timerAgent.description,
              provider: 'claude', readOnly: false, prompt: timerAgent.instructions, tools: [...timerAgent.tools],
            }],
            diagnostics: [], partial: false,
          }
        : feed.roleCatalog ? await timer.step('roles', () => feed.roleCatalog!(roleCwd(ref, session))) : undefined;
      // Канал агента к браузеру (спека браузера 3.7): свой токен на каждый запуск, у всех провайдеров. Адрес и токен
      // уходят только в конфиг MCP-сервера, в окружение процесса — нет.
      const agentUrl = feed.agent?.url() ?? null;
      if (!sandboxed && agentUrl !== null && feed.agent !== undefined) agentChannel = { url: agentUrl, token: feed.agent.register(ref) };
      // Решения о серверах MCP — уже по настоящей папке сессии (worktree создан). Включённые человеком идут в `enabled`;
      // всё остальное, чего человек не решал (файл в worktree отличается от проекта), — в `disabled`: ни один сервер без
      // решения не включается, а вопрос Claude из-за этого не возникает. Только Claude-семейство.
      let projectMcp: { enabled: string[]; disabled: string[] } | undefined;
      let approvedClaudeMcpServers: string[] = [];
      const launchCwd = session.workspace?.path ?? session.worktree?.path ?? ref.projectPath;
      // `.mcp.json` decisions go into Claude's `--settings` file; Qwen Code reads project MCP servers itself (its own
      // one-time approval, Q4), and Codex has no such file.
      if (!sandboxed && byFamily(entry, {
        claude: scheduled || entry.runner.command === 'claude',
        codex: false,
        qwen: false,
        opencode: false,
        neutral: false,
      }) && feed.projectMcp !== undefined) {
        const found = await timer.step('projectMcpFinal', () => feed.projectMcp!.inspect(launchCwd, {
          configDir: claudeConfigDirFor(entry, process.env),
          ...(scheduled ? { includeApproved: true } : {}),
        }));
        if (found.undecided.length > 0) {
          host.log.warn('project MCP: servers without a decision are disabled for this launch', { ref, servers: found.undecided.map((server) => server.name) });
        }
        const disabled = [...found.disabled, ...found.undecided.map((server) => server.name), ...found.unmanaged];
        if (found.enabled.length > 0 || disabled.length > 0) projectMcp = { enabled: found.enabled, disabled };
        if (scheduled) approvedClaudeMcpServers = (found.approved ?? []).map(server => server.name);
      }
      const claudeMcpServers = scheduled && isClaudeCode(entry)
        ? [...approvedClaudeMcpServers, ...(await timer.step('claudeMcp', () => scheduledClaudeMcpServers(entry, launchCwd)))]
        : undefined;
      // Lean у OpenCode (план 2026-12-17, T3): имена серверов человека уходят в `LaunchOptions.leanMcpServers`
      // и становятся заглушками серверного конфига. Папка — та, в которой стартует сервер OpenCode (core берёт
      // её так же: `session.workspace?.path ?? worktree ?? projectPath`); окружение — унаследованное, какое
      // получит и сервер. Битый конфиг не роняет запуск: одно предупреждение с путём, серверы остаются.
      const opencodeLeanServers = session.lean === true &&
        byFamily(entry, { claude: false, codex: false, qwen: false, opencode: true, neutral: false })
        ? await timer.step('opencodeLean', async () => {
            const discovered = await readOpenCode({ userHome: homedir(), env: process.env, project: launchCwd });
            for (const diagnostic of discovered.diagnostics) {
              host.log.warn('session launch warning', { ref,
                message: `Lean session: the OpenCode MCP config ${diagnostic.file} could not be read (${diagnostic.message}); its servers stay enabled.` });
            }
            return [...new Set(discovered.servers.filter(server => server.enabled !== false).map(server => server.name))].sort();
          })
        : undefined;
      // Реестр не отключает серверы провайдера: их находит поиск CLI, а не список схем на старте.
      const planFn = mode === 'resume' ? planResume : mode === 'new' ? planNew : planLaunch;
      // Политика одобрений и ключи доверия — только Codex. Ключи — realpath: cwd сессии (worktree) к этому месту уже
      // создан на диске, а до создания `/tmp` и `/private/tmp` дали бы разные ключи, и Codex показал бы экран доверия.
      // Поля `trust` и `codexWriteApprovals` появляются в `LaunchOptions` core вместе с подстановками `{trust}` и
      // `{approvals}` (задача 5): спред их не проверяет.
      const trust = trusted
        ? {
            project: await trustKey(ref.projectPath),
            cwd: await trustKey(session.workspace?.path ?? session.worktree?.path ?? ref.projectPath),
          }
        : undefined;
      const codexApprovals = !scheduled && byFamily(session.provider, { claude: false, codex: true, qwen: false, opencode: false, neutral: false })
        ? await timer.step('approvals', () => codexApprovalsFor(ref, session.provider))
        : undefined;
      const directTools = sandboxAdapter?.signals === 'codex-bridge'
        ? await timer.step('codex-tools', async () => ownCodexTool.direct(await findRunnerBinary(entry.runner.command, process.env), await providerVersionOf(session.provider)))
        : undefined;
      if (scheduledClaude) await verifyTimer();
      const plan = await timer.step('plan', () => planFn(ref.projectPath, ref.workId, session, {
        channel: false,
        ...(flow === undefined ? {} : { flow: { permissionMode: flow.permissionMode } }),
        ...(entry.family === 'grok' ? { grokAcp: true as const } : {}),
        ...(trust === undefined ? {} : { trust }),
        ...(codexApprovals === undefined ? {} : { codexWriteApprovals: codexApprovals }),
        ...(projectMcp === undefined ? {} : { projectMcp }),
        ...(claudeMcpServers === undefined ? {} : { scheduledClaudeMcpServers: claudeMcpServers }),
        ...(opencodeLeanServers === undefined || opencodeLeanServers.length === 0 ? {} : { leanMcpServers: opencodeLeanServers }),
        ...(roleCatalog === undefined ? {} : { roleCatalog }),
        ...(hookUrl === undefined ? {} : { hookUrl }),
        ...(sandboxAdapter === undefined && !sandboxed ? {} : { ownSandbox: true as const }),
        ...(directTools === false ? { ownToolsDeferred: true as const } : {}),
        ...(codexHookCommand === undefined ? {} : { codexHookCommand }),
        ...(packetBridge === undefined ? {} : { packetBridge }),
        ...(agentChannel === undefined ? {} : { agent: agentChannel }),
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        ...(options.handover === undefined ? {} : { handover: options.handover }),
        ...(options.forkFrom === undefined ? {} : { forkFrom: options.forkFrom }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.effort === undefined ? {} : { effort: options.effort }),
      }).catch((error: unknown) => {
        if (scheduledClaude && (error as NodeJS.ErrnoException).code === 'scheduled-claude-trust') {
          throw new ScheduledBoardStartRefused(hostText('scheduledSessionClaudeTrustUnconfirmed'));
        }
        throw error;
      }));
      deliverWarnings(ref, plan);

      let command: string;
      try {
        command = await timer.step('binary', async () => {
          if (!plan.grokAcp) return findRunnerBinary(plan.command, process.env);
          const cli = await probeGrokCli();
          if (cli.status === 'supported') return cli.binary;
          throw new HostError('bad_request', 'The official Grok Build CLI is missing or does not support ACP v1.');
        });
      } catch (error) {
        host.broadcast('host.notice', {
          kind: 'launch-failed',
          ref,
          text: hostText('launchFailed', { sessionId: ref.sessionId, detail: (error as Error).message }).in(host.locale?.()),
          at: new Date().toISOString(),
        });
        throw error;
      }

      // Окружение самого хоста — окружение login-shell от окна (спека 3.2);
      // `agentEnv` чистит унаследованные метки родительской сессии Claude Code
      // (П0), `plan.env` поверх добавляет свои `PARLEY_*` и `HARNAS_*`.
      // Read again after async preparation: key removal/rotation applies to this exact process.
      const runnerSecret = entry.runner.secret;
      const secret = runnerSecret === undefined ? null : await timer.step('secret', () => readSecret(runnerSecret));
      if (entry.runner.secret !== undefined && secret === null && entry.runner.keyOptional !== true) {
        // Ключ могли удалить после проверки готовности: тот же текст отказа, что у `readyProvider`.
        throw new HostError('bad_request', providerReadinessError(entry, { needs: 'key', error: null, version: null })
          ?? 'provider key is missing');
      }
      // Папка своего провайдера и аккаунта подписки готовится перед каждым запуском, и resume тоже (спека своих
      // провайдеров 6.2, К17–К18; спека подписок 5.3): посев, ссылки, доверие к cwd сессии и, только у провайдера с
      // адресом, подтверждение ключа. Сбой — отказ запуска, не падение хоста.
      // Под общей песочницей дом CLI — в `state` (засев адаптера), папка провайдера не нужна и не трогается (12.5).
      const record = !sandboxed && sandboxAdapter === undefined ? managedRecord(entry) : undefined;
      if (record !== undefined) {
        try {
          // Шаги своих провайдеров идут по одному: два запуска одного провайдера не пишут его файл состояния
          // вперемешку, а удаление провайдера не даёт запуску пересоздать только что убранную папку.
          await timer.step('custom-dir', () => serialized(async () => {
            if (!(await readCustomProviders()).some((candidate) => candidate.id === record.id)) {
              throw new Error('the provider was deleted');
            }
            await prepareCustomProviderDir(record, {
              claudeConfigDir: userClaudeConfigDir(),
              warn: (text) => host.log.warn(text, { provider: record.id }),
            });
            if (!scheduled) await mirrorProjectTrust(record.id, plan.cwd, { userClaudeJson: userClaudeJsonPath() });
            // У аккаунта ключа нет, одобрять нечего. Иначе одобряется то, что реально уйдёт в `ANTHROPIC_API_KEY`:
            // и плейсхолдер loopback без ключа (К17).
            if (!isAccountRecord(record)) {
              const apiKey = secret ?? (entry.runner.keyOptional === true ? LOOPBACK_KEY_PLACEHOLDER : null);
              await syncApiKeyApproval(record.id, entry.runner.auth === 'api-key' ? apiKey : null);
            }
          }));
        } catch (error) {
          host.log.warn('custom provider folder could not be prepared', { ref, provider: record.id, error: String(error) });
          host.broadcast('host.notice', {
            kind: 'launch-failed', ref,
            text: hostText('launchFolderFailed', { sessionId: ref.sessionId, provider: entry.label }).in(host.locale?.()),
            at: new Date().toISOString(),
          });
          throw new HostError('bad_request', hostText('providerFolderFailed', { label: entry.label, detail: (error as Error).message }));
        }
      }
      // История своего провайдера и аккаунта пишется в `<папка>/projects` (создана `prepareCustomProviderDir`): индекс
      // логов встаёт на неё наблюдателем до старта процесса (спека 5.6). Сбой наблюдателя запуск не отказывает.
      if (!sandboxed && sandboxAdapter === undefined && isManagedEntry(entry) && entry.runner.configDir !== undefined) {
        try {
          activity.watchClaudeRoot(path.join(entry.runner.configDir, 'projects'));
        } catch (error) {
          host.log.warn('custom provider history root could not be watched', { ref, provider: entry.id, error: String(error) });
        }
      }
      let env = providerLaunchEnv(entry, process.env, plan.env, secret);
      if (session.workspace && plan.env.TMPDIR !== undefined) env.TMPDIR = plan.env.TMPDIR;
      // Сессия `own`: без общей песочницы запуска нет. Окружение — список разрешённых переменных хоста, переменные запуска
      // и git без чужой настройки (`ownCopyEnv`), а не наследство хоста.
      if (isOwnSession(session)) {
        const block = ownRunBlock(entry, sandboxAdapter !== undefined);
        if (block !== null) throw new HostError('bad_request', ownCopyBlockText(entry, block));
        // Claude с адресом: поверх — адрес и ключ провайдера (12.5); окружение хоста в них не участвует.
        env = ownCopyEnv(process.env, ownCopyKind(entry) === 'address'
          ? Object.fromEntries(Object.entries(providerLaunchEnv(entry, {}, plan.env, secret)).filter((pair): pair is [string, string] => pair[1] !== undefined))
          : plan.env);
      }
      // Свой токен приёмника на каждый запуск (решение А): с ним HTTP-хуки из файла настроек находят
      // сессию. Только при `hookUrl` — без него в файле настроек HTTP-хуков нет, и токен не нужен.
      if (hookUrl !== undefined && hooks !== undefined) {
        if (sandboxed) await mkdir(workPaths(ref.projectPath, ref.workId).events, { recursive: true });
        // Тот же признак, что у `launch.ts` в файле настроек: имя переменной в файле и в окружении не разойдутся (К13).
        const name = ownsHookToken(entry) ? 'PARLEY_HOOK_CAPABILITY' : 'PARLEY_HOOK_TOKEN';
        // Мост хука Codex (`codex-hook-bin`) читает адрес и токен из окружения процесса — у Claude они в файле настроек.
        // Qwen reads both from its system settings file, like Claude.
        if (byFamily(session.provider, { claude: false, codex: true, qwen: false, opencode: false, neutral: false })) env['PARLEY_HOOK_URL'] = hookUrl;
        env[name] = hooks.register(
          ref,
          plan.providerSessionId ?? session.providerSessionId,
          session.provider,
          plan.env['PARLEY_AGENT_REVISION'],
          {
            // Общая песочница: журнал событий за процесс CLI пишет хост (`hook-journal.ts`).
            ...(sandboxAdapter === undefined && !sandboxed ? {} : { journal: true as const }),
            ...(sandboxed ? { guest: true as const } : {}),
            ...(entry.custom?.toolsUpFront === true ? { holdFirstTurn: true as const } : {}),
          },
        );
      }
      let kimiBinding: KimiNativeBinding | undefined;
      if (plan.kimiNative !== undefined) {
        if (feed.kimiNative === undefined || hookUrl === undefined || agentChannel === undefined) {
          hooks?.unregister(ref);
          throw new HostError('conflict', 'Kimi requires the local Parley hook and MCP routes.');
        }
        try {
          const previous = session.kimiNativeBinding ?? session.kimiTerminal ?? session.kimiChatCheckpoint;
          const cwd = await realpath(plan.cwd);
          const home = previous?.home ?? await kimiHome(env, cwd);
          if (previous !== undefined && await realpath(previous.cwd) !== cwd) {
            throw new HostError('conflict', 'The saved Kimi conversation belongs to another working directory.');
          }
          const archive = session.kimiNativeBinding?.legacyArchive ?? session.kimiChatCheckpoint?.archive ?? session.kimiTerminal?.archive;
          const legacyProviderId = session.kimiNativeBinding?.legacyProviderId ?? (archive === undefined ? null : plan.providerSessionId);
          kimiBinding = { cwd, home, ...(archive === undefined || legacyProviderId === null ? {} : { legacyArchive: archive, legacyProviderId }) };
          if (archive !== undefined && legacyProviderId === plan.providerSessionId) await feed.kimiSeedCheckpoint?.(ref, archive);
          if (plan.providerSessionId !== null) await checkDormantKimiAliases(ref, home, plan.providerSessionId);
          await prepareKimiRegistration(home, cwd);
          let bootstrapNonce: string | undefined;
          const reserved = session.kimiNativeBootstrap;
          if (plan.providerSessionId === null && (pristineKimi(session) || reserved?.phase === 'reserved')) {
            const binding = kimiBinding;
            const nonce = randomUUID();
            await updateMap(ref.projectPath, ref.workId, (map) => {
              const current = map.sessions.find(item => item.id === ref.sessionId);
              const retry = current !== undefined && reserved?.phase === 'reserved' && current.kimiNativeBootstrap?.nonce === reserved.nonce &&
                current.kimiNativeBootstrap.phase === 'reserved' && noKimiConversation(current) && sameKimiBootstrapHome(current, binding) &&
                current.lifecycle === session.lifecycle && current.pid === session.pid && current.startedAtProcess === session.startedAtProcess;
              if (!current || feed.kimiHasHistory?.(ref) === true || (!pristineKimi(current) && !retry)) {
                throw new HostError('conflict', 'Could not reserve a fresh Kimi conversation without touching prior history.');
              }
              current.kimiNativeBootstrap = { nonce, phase: 'reserved' };
              current.kimiNativeBinding = binding;
            }, { touch: false });
            bootstrapNonce = nonce;
          }
          await feed.kimiNative.prepare(ref, kimiBinding, plan.providerSessionId, plan.kimiNative.instructions ?? '', plan.kimiNative.permissionMode, bootstrapNonce);
          if (plan.providerSessionId !== null) kimiClaims.set(key, { home, id: plan.providerSessionId });
          // Lean (решение 2): процесс получает дом-надстройку; привязка и заявка — на настоящем доме (решение 3).
          const processHome = session.lean === true ? await prepareKimiLeanHome(home) : home;
          env = { ...kimiTerminalEnv(env), ...plan.kimiNative.mcpEnv, KIMI_CODE_HOME: processHome,
            PARLEY_KIMI_NATIVE: '1', PARLEY_HOOK_URL: hookUrl, PARLEY_HOOK_TOKEN: env['PARLEY_HOOK_TOKEN'] };
        } catch (error) {
          hooks?.unregister(ref);
          throw error;
        }
      }
      // OpenCode (spec 4.2): the session's server first, then the TUI attached to it with the same password. The server
      // gets the inherited launch environment plus its config documents; the address fills the plan's slot.
      let args = plan.args;
      let server: { url: string; password: string } | undefined;
      if (plan.opencodeServer !== undefined) {
        if (opencode === undefined) throw new HostError('bad_request', 'OpenCode sessions need the host server supervisor');
        const serverEnv = plan.opencodeServer.env;
        try {
          if (scheduled) {
            await verifyScheduledTrust(plan.cwd);
            await verifyTimer();
          }
          await beginFlow();
          server = await timer.step('opencode-server', () => opencode.start(ref, { binary: command, cwd: plan.cwd, env, serverEnv, ...(verifyCwd === undefined ? {} : { verifyCwd }) }));
        } catch (error) {
          if (hookUrl !== undefined) hooks?.unregister(ref);
          if (error instanceof ScheduledBoardStartRefused || error instanceof FlowStartRefused) throw error;
          host.broadcast('host.notice', {
            kind: 'launch-failed', ref,
            text: `session ${ref.sessionId} failed to launch: ${(error as Error).message}`,
            at: new Date().toISOString(),
          });
          throw new HostError('bad_request', (error as Error).message);
        }
        // A NEW session is created on the server first: the TUI makes it only on its first prompt, and until then the brief
        // would get 404 (spec 4.5). A resume finds its session already there.
        if (mode !== 'resume' && plan.providerSessionId !== null && plan.providerSessionId !== undefined) {
          await timer.step('opencode-session', () => createOpencodeSession(server!, plan.providerSessionId!, ref, host.log));
        }
        const url = server.url;
        args = plan.args.map((arg) => (arg === OPENCODE_SERVER_URL_SLOT ? url : arg));
        env[OPENCODE_PASSWORD_ENV] = server.password;
      }
      // Общая песочница (задача 12.4): окружение и токен хуков готовы — папка `state`, вход, секреты, прокси, профиль и
      // команда с обёрткой терминала. Сбой — отказ запуска с причиной, CLI не стартует.
      let sandboxRun: OwnSandboxRun | undefined;
      ownTokenRuns.delete(key);
      if (sandboxAdapter !== undefined) {
        // Читается заново: удалённый или заменённый за время подготовки токен действует уже на этот запуск.
        const token = sandboxAdapter.token === true ? await readClaudeToken() : undefined;
        if (token === null) {
          if (hookUrl !== undefined) hooks?.unregister(ref);
          throw new HostError('bad_request', hostText('ownTokenGone'));
        }
        const ownStart = new Promise<void>((resolve) => { ownStartEnded = resolve; });
        ownStarts.add(ownStart);
        void ownStart.then(() => ownStarts.delete(ownStart));
        try {
          refuseShuttingDown();
          // Без хуков (Codex, Kimi) порт хоста нужен всё равно: через него идёт канал MCP.
          const receiver = hookUrl ?? (sandboxAdapter.signals === 'http-hooks' || sandboxAdapter.signals === 'qwen-hook' ? undefined : hooks?.url() ?? undefined);
          const port = receiver === undefined ? NaN : Number(new URL(receiver).port);
          if (!Number.isInteger(port) || port <= 0) throw new Error('the shared sandbox needs the host hook receiver');
          // Канал MCP и хуки — на одном порту хоста: профиль пускает наружу только его и прокси.
          if (agentChannel !== undefined && Number(new URL(agentChannel.url).port) !== port) throw new Error('the agent channel and the hook receiver use different ports');
          const workDir = workPaths(ref.projectPath, ref.workId).dir;
          sandboxRun = await timer.step('own-sandbox', () => (feed.ownSandbox?.prepare ?? prepareOwnSandboxRun)({
            adapter: sandboxAdapter, clonePath: session.workspace!.path, projectPath: ref.projectPath, hostPort: port,
            inherited: process.env,
            planEnv: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
            cli: command, args: [...sandboxAdapter.args, ...args],
            ...(directTools === undefined ? {} : { directTools }),
            ...(plan.ownMcp === undefined ? {} : { mcp: plan.ownMcp }),
            ...(token === undefined ? {} : { token }),
            ...(feed.ownLogins === undefined ? {} : { logins: feed.ownLogins }),
            // Файл настроек и конфиг MCP сессии, код Parley для сервера MCP: CLI читает их изнутри песочницы.
            extraRead: [path.join(workDir, 'settings', `${ref.sessionId}.json`), path.join(workDir, 'mcp', `${ref.sessionId}.json`), ...parleyCodeRoots(),
              // Файлы, приложенные к задаче: они лежат в доме Parley, закрытом для песочницы.
              ...attachedFiles(session.task)],
          }));
        } catch (error) {
          if (hookUrl !== undefined) hooks?.unregister(ref);
          if (shuttingDown) {
            await dropOwnPrepared(ref, session.workspace!.path);
            refuseShuttingDown();
          }
          host.log.warn('own sandbox could not prepare the run', { ref, error: (error as Error).message });
          const refusal = new HostError('bad_request', error instanceof OwnProjectFileError ? ownProjectFileText(error)
            : error instanceof OwnLoginError ? ownLoginProblemText(entry, sandboxAdapter, error.problem)
              : hostText('ownPrepareFailed'));
          throw error instanceof OwnProjectFileError ? Object.assign(refusal, { cause: error }) : refusal;
        }
        command = sandboxRun.command;
        args = sandboxRun.args;
        env = sandboxRun.env;
        ownSandboxRuns.set(key, sandboxRun);
        // Лента — из `state` этого запуска: у Claude, Codex и Qwen её читает индекс логов, у Kimi — `kimi-run.ts`.
        const root = sandboxAdapter.feedRoot({ state: sandboxRun.state, home: path.join(sandboxRun.state, STATE_HOME_DIR) });
        const family = providerFamily(entry);
        ownFeeds.set(key, { root, ...(family === 'claude' ? { unwatch: activity.watchOwnRoot(root) } : family === 'codex' ? { unwatch: activity.watchOwnRoot(root, ref) }
          : family === 'qwen' ? { unwatch: activity.watchOwnRoot(root, 'qwen') } : {}),
          ...(sandboxAdapter.signals === 'kimi-wire' ? { kimiCwd: sandboxRun.cwd } : {}) });
        ownRuns.delete(key);
        if (sandboxRun.signIn !== undefined) {
          ownRuns.set(key, {
            proxy: sandboxRun.proxy, signIn: sandboxRun.signIn, tail: '', startedAt: Date.now(), fault: null,
            ...(sandboxAdapter.signals === 'kimi-wire' ? { kimi: watchOwnKimi(ref, path.dirname(root), sandboxRun.cwd) } : {}),
            ...(sandboxAdapter.signals === 'qwen-hook' ? { qwen: { started: false, blocked: false, ...(sandboxRun.restoreProject === undefined ? {} : { restoreProject: sandboxRun.restoreProject }) } } : {}),
          });
        }
        ownReapFailures.delete(key);
        if (token !== undefined) ownTokenRuns.add(key);
      }
      // `provider` — процессу не нужен, а хосту нужен: у codex состояние берётся из потока его терминала,
      // и ввод идёт своим порядком (спека комнат, 3.6).
      let handle: PtyHandle;
      let grokOpened: Awaited<ReturnType<GrokSessions['open']>> | undefined;
      let grokBinding: WorkSession['grokBinding'];
      let grokConversationId: string | undefined;
      let unixGrok: NativeGrokTerminal | undefined;
      const previousGitGrant = gitWriteGrants.get(key);
      try {
        // The hook token and inherited host environment are now final. No PTY starts on guard failure.
        handle = await timer.step('spawn', async () => {
          if (sandboxed) {
            await verifyGuestSession(ref, guestChecks, 'launch', !guestCreating.has(key));
            if (hookUrl === undefined) throw guestUnavailable('Guest Chat needs its authenticated hook receiver');
            const preparing = new Promise<void>(resolve => { ownStartEnded = resolve; });
            ownStarts.add(preparing);
            void preparing.then(() => ownStarts.delete(preparing));
            sandboxRun = await feed.guestRuntime!.prepareLaunch({ ref, session, mode, entry, command, args, env, hookUrl,
              providerSessionId: plan.providerSessionId, ...(roleCatalog === undefined ? {} : { roleCatalog }) });
            ownSandboxRuns.set(key, sandboxRun);
            if (sandboxRun.process === undefined) {
              const root = claudeTokenAdapter.feedRoot({ state: sandboxRun.state, home: path.join(sandboxRun.state, STATE_HOME_DIR) });
              ownFeeds.set(key, { root, unwatch: activity.watchOwnRoot(root) });
              ownTokenRuns.add(key);
            }
            await verifyGuestSession(ref, guestChecks, 'launch', !guestCreating.has(key));
            if (stoppedWhileStarting.has(key) || closing.has(key)) throw guestUnavailable('Guest startup was stopped');
            command = sandboxRun.command;
            args = sandboxRun.args;
            env = sandboxRun.env;
          }
          const launchTrust = unattended && !scheduledClaude ? await verifyScheduledTrust(plan.cwd) : undefined;
          if (launchTrust?.qwenTrust !== undefined) {
            const dir = await mkdtemp(path.join(tmpdir(), 'parley-scheduled-trust-'));
            const unsubscribe = pty.on('exit', (exited) => {
              if (refKey(exited) === key) void dropQwenTrust?.();
            });
            dropQwenTrust = async () => {
              unsubscribe();
              await rm(dir, { recursive: true, force: true }).catch(() => {});
            };
            const file = path.join(dir, 'trustedFolders.json');
            await writeFile(file, JSON.stringify(launchTrust.qwenTrust), { mode: 0o600, flag: 'wx' });
            env.QWEN_CODE_TRUSTED_FOLDERS_PATH = file;
          }
          validateSpawnBudget(command, args, env, await spawnLimits());
          launchSecrets.set(key, trustedSecrets(agentChannel === undefined ? env : { ...env, [AGENT_TOKEN_ENV]: agentChannel.token }));
          // The publish scan of a trusted guest looks for the keys of this very launch.
          if (guest && !sandboxed) await writeTrustedSecrets(path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', session.guestLaunch!.copyId, '1'), env);
          if (guest && (stoppedWhileStarting.has(key) || closing.has(key)
            || findGuestSession(ref) && createGuestStore(findGuestSession(ref)!).state().state === 'closed')) throw guestUnavailable('Guest startup was stopped');
          if (timerStart) await verifyTimer();
          await beginFlow();
          gitWriteGrants.set(key, Boolean(session.provider === 'codex' && !session.workspace && session.worktree &&
            plan.args.some(arg => arg.startsWith('sandbox_workspace_write.writable_roots='))));
          const track = (spawned: PtyHandle): PtyHandle => {
            processStarted = true;
            launchActors.set(key, { by: options.by ?? 'human', startedAt: spawned.startedAt });
            // Слот теперь держит сам процесс: резерв машины снимается сразу, пока его никто не посчитал дважды.
            if (machineReserved) {
              machineReserved = false;
              capacity?.settle(ref);
            }
            return spawned;
          };
          if (plan.grokAcp !== undefined) {
            if (stoppedWhileStarting.has(key) || closing.has(key)) throw new HostError('conflict', 'Grok startup was stopped.');
            if (feed.grok === undefined || agentChannel === undefined) throw new HostError('conflict', 'Grok requires its ACP and Parley MCP routes.');
            const cwd = await realpath(plan.cwd);
            if (session.lean === true) await grokLeanServerWarning(ref, cwd, env);
            const clean = grokSubscriptionEnv(env);
            const home = await grokProfilePath(clean);
            grokBinding = { cwd, home, ...(session.grokBinding?.replayRequired === true ? { replayRequired: true as const } : {}) };
            const saved = session.grokBinding;
            if (plan.grokAcp.savedId !== null && (saved?.cwd !== cwd || saved?.home !== home)) {
              throw new HostError('conflict', 'This saved Grok conversation belongs to another directory or profile.');
            }
            const duplicate = (id: string) => works.snapshot().entries.some(({ projectPath, map }) =>
              map.sessions.some(item => item.provider === 'grok' && item.providerSessionId === id && item.grokBinding?.home === home
                && (projectPath !== ref.projectPath || map.work.id !== ref.workId || item.id !== ref.sessionId)));
            if (plan.grokAcp.savedId !== null && duplicate(plan.grokAcp.savedId)) {
              throw new HostError('conflict', 'Another Parley session already owns this Grok conversation.');
            }
            if (stoppedWhileStarting.has(key) || closing.has(key)) throw new HostError('conflict', 'Grok startup was stopped.');
            const transfer = options.grokHandoff === undefined ? undefined : grokTransfers.get(key);
            if (options.grokHandoff !== undefined && (transfer?.ticket !== options.grokHandoff || transfer.cancelled)) {
              throw new HostError('conflict', 'Grok handoff was stopped.');
            }
            // Windows keeps GROK_ACP_ARGS, session/new, and the ACP child as the PTY.
            if (process.platform === 'win32') {
              verifyCwd?.(cwd);
              grokOpened = await feed.grok.open(ref, {
                ...plan.grokAcp, cwd, command, env: { ...clean, GROK_HOME: home },
                ...(grokBinding.replayRequired === true ? { replayHistory: true } : {}),
                ...(options.grokHandoff === undefined ? {} : { handoff: options.grokHandoff }),
              });
              if (duplicate(grokOpened.sessionId)) {
                throw new HostError('conflict', 'Grok returned a conversation already owned by another Parley session.');
              }
            } else {
              // The id exists before the TUI. New conversations are randomUUID(); resume uses the saved id.
              const id = plan.grokAcp.savedId ?? randomUUID();
              if (duplicate(id)) throw new HostError('conflict', 'Another Parley session already owns this Grok conversation.');
              const parley = plan.grokAcp.mcpServers.find((server) => server.name === 'parley');
              if (parley === undefined) throw new HostError('conflict', 'Grok Terminal requires the Parley MCP server.');
              unixGrok = await prepareGrokTerminal({
                command, cwd, profile: home, sessionId: id, bind: plan.grokAcp.savedId === null ? 'new' : 'resume',
                env: clean, mcp: parley,
                ...(plan.grokAcp.rules === undefined ? {} : { rules: plan.grokAcp.rules }),
                ...(plan.grokAcp.alwaysApprove === true ? { alwaysApprove: true as const } : {}),
                ...(plan.grokAcp.ask === true ? { ask: true as const } : {}),
                ...(plan.grokAcp.model === undefined ? {} : { model: plan.grokAcp.model }),
                ...(session.lean === true ? { lean: true } : {}),
              });
              await unixGrok.verify();
              if (plan.deferredPrompt !== undefined) unixGrok.launch.args.push(plan.deferredPrompt);
              validateSpawnBudget(unixGrok.launch.command, unixGrok.launch.args, unixGrok.launch.env, await spawnLimits());
              if (stoppedWhileStarting.has(key) || closing.has(key)) throw new HostError('conflict', 'Grok startup was stopped.');
              grokConversationId = id;
              feed.grokJournal?.prepare(ref, { home, cwd, sessionId: id });
              refuseShuttingDown();
              const terminal = pty.start(ref, flow === undefined ? unixGrok.launch : { ...unixGrok.launch, killGroup: true, ...(verifyCwd === undefined ? {} : { verifyCwd }) });
              grokHomes.set(key, unixGrok);
              return track(terminal);
            }
          }
          if (scheduledClaude) {
            await verifyScheduledTrust(plan.cwd, env);
            await verifyTimer();
          }
          refuseShuttingDown();
          const spawned = pty.start(ref, {
            ...(sandboxRun?.process === undefined ? grokOpened === undefined ? {} : { process: grokOpened.process } : { process: sandboxRun.process }),
            ...(kimiBinding === undefined ? {} : { kimiNative: true }),
            // Сессия `own`: остановка — всей группой процессов (`PtyLaunch.killGroup`).
            ...(isOwnSession(session) || guest || flow !== undefined ? { killGroup: true as const } : {}),
            ...(guest ? { guest: true as const } : {}),
            // Общая песочница: после группы хост добивает процессы этого запуска по его метке (Р9, `own-reaper.ts`).
            ...(sandboxRun === undefined ? {} : { ownSandboxRunService: sandboxRun.runService }),
            ...(verifyCwd === undefined ? {} : { verifyCwd }),
            command,
            args,
            cwd: sandboxed ? sandboxRun!.cwd : kimiBinding?.cwd ?? plan.cwd,
            env,
            provider: session.provider,
          });
          return track(spawned);
        });
      } catch (error) {
        if (grokOpened !== undefined) await feed.grok?.close(ref).catch(() => {});
        if (unixGrok !== undefined) {
          grokHomes.delete(key);
          if (!exitCauses.has(key)) exitCauses.set(key, 'quiet');
          if (pty.get(ref) !== undefined) await pty.stop(ref).catch(() => {});
          await unixGrok.dispose().catch(() => {});
        }
        if (kimiBinding !== undefined) { feed.kimiNative?.abort(ref); kimiClaims.delete(key); }
        if (sandboxRun !== undefined) {
          ownSandboxRuns.delete(key);
          ownTokenRuns.delete(key);
          void ownRuns.get(key)?.kimi?.finish();
          ownRuns.delete(key);
          releaseOwnFeed(key);
          await sandboxRun.finish({ exitCode: -1 }).catch(() => null);
          // A guest here run has no workspace: the nominal clone in its attempt keeps the project folder out of the cleanup.
          if (shuttingDown) await dropOwnPrepared(ref, session.workspace?.path ?? path.join(sandboxRun.attempt, 'clone'));
        }
        if (previousGitGrant === undefined) gitWriteGrants.delete(key);
        else gitWriteGrants.set(key, previousGitGrant);
        if (hookUrl !== undefined) hooks?.unregister(ref);
        // The TUI did not start: its server has no one to serve.
        if (plan.opencodeServer !== undefined) await opencode?.stop(ref).catch(() => {});
        const safe = (error as NodeJS.ErrnoException).code === 'E2BIG'
          ? new SpawnBudgetError('spawn-budget-too-large') : error;
        if (safe instanceof SpawnBudgetError) {
          host.log.warn('session spawn budget rejected', { ref, code: safe.code, ...safe.details });
          throw new HostError('bad_request', safe.message, { code: safe.code, ...safe.details });
        }
        throw safe;
      }
      // OpenCode: the event bridge follows the server while this TUI lives (readiness needs the TUI alive).
      const opencodeSession = plan.providerSessionId ?? session.providerSessionId;
      if (server !== undefined && opencodeEvents !== undefined && opencodeSession !== null) {
        const tui = handle;
        opencodeEvents.attach(ref, {
          url: server.url,
          password: server.password,
          sessionId: opencodeSession,
          tuiAlive: () => pty.get(ref)?.pid === tui.pid,
          source: mode === 'resume' && plan.providerSessionId === null ? 'resume' : 'startup',
        });
      }
      const started = (async () => {
        try {
          const stamp = {
            pid: handle.pid,
            startedAtProcess: await processStartedAt(handle.pid),
            launchedBy: 'host' as const,
          };
          for (let attempt = 1; ; attempt += 1) {
            try {
              await startSession(ref.projectPath, ref.workId, ref.sessionId, grokOpened?.sessionId ?? grokConversationId ?? plan.providerSessionId, stamp,
                plan.env['PARLEY_NATIVE_CONTEXT_REVISION'], grokBinding);
              break;
            } catch (error) {
              // Базу держат другие писатели карты — это пройдёт; прочий сбой повтором не лечится.
              if (!(error instanceof MapLockTimeoutError) || attempt >= START_WRITE_ATTEMPTS) throw error;
              host.log.warn('запись старта сессии ждёт базу работ — повтор', { ref, attempt });
            }
          }
        } finally {
          // Процесс уже идёт: слот потрачен, даже если запись старта в карту не удалась.
          if (attemptId !== null) await settleLaunch(ref, attemptId, 'spent');
        }
        if (flowBegun !== undefined) {
          await feed.flow!.started(flowBegun, { pid: handle.pid, startedAtProcess: await processStartedAt(handle.pid) },
            grokOpened?.sessionId ?? grokConversationId ?? plan.providerSessionId ?? session.providerSessionId);
          flowBegun = undefined;
        }
        await startTaskSegments(ref);
      })();
      // Выходу нужен только момент, а не результат: ошибку старта получит вызывающий.
      starting.set(key, started.catch(() => {}));
      if (plan.deferredPrompt !== undefined && grokOpened === undefined && session.provider !== 'grok') {
        try {
          feed.deferFirst?.(ref, handle.pid, plan.deferredPrompt);
        } catch (error) {
          host.log.error('the deferred first message was not handed to the wake service', { ref, error: String(error) });
        }
      }
      try {
        await timer.step('startWrite', () => started);
        if (grokOpened !== undefined) feed.grok!.activate(ref, grokOpened.generation, plan.deferredPrompt);
        if (kimiBinding !== undefined) {
          const binding = kimiBinding;
          await updateMap(ref.projectPath, ref.workId, (map) => {
            const current = map.sessions.find(item => item.id === ref.sessionId);
            if (current?.provider !== 'kimi' || pty.get(ref)?.pid !== handle.pid) return;
            current.kimiNativeBinding = binding;
            delete current.kimiTerminal;
          }, { touch: false });
        }
        failed = false;
      } catch (error) {
        // Процесс идёт, а карта о нём не знает: окно по карте показывало бы спящую рядом с живым процессом.
        // Останавливаем — сессия снова без процесса, как и записано в карте, и Resume поднимет её заново.
        // `starting` снимается до остановки: запись выхода ждёт его и иначе не дождалась бы.
        starting.delete(key);
        await stop(ref).catch((stopError: unknown) => {
          host.log.error('процесс с незаписанным стартом не остановился', { ref, error: String(stopError) });
        });
        throw error;
      } finally {
        starting.delete(key);
      }
      // Сверх потолка машины (спека ёмкости, 4.2): человеку — что запуск прошёл мимо очереди.
      if (overLimit !== null) {
        host.broadcast('host.notice', { kind: 'machine-over-limit', ref, text: overLimit, at: new Date().toISOString() });
      }
      // Форк записывает разговор с первым ходом: копия транскрипта в папке цели уберётся, как только он появится.
      if (options.forkFrom !== undefined) {
        watchFork(ref, session.previousAgents?.at(-1)?.provider ?? session.provider, session.provider, options.forkFrom);
      }
      // Новый агент поднят: замена окончена — `switching` снят, письма ждавшим (спека замены агента, 5.3 шаг 8).
      if (session.switching !== null && session.switching !== undefined) await finishSwitch(ref);
      return 'started';
    } catch (cause) {
      // The capacity pump drops terminal failures. Settle the dispatch before it drops this entry.
      const queuedTerminalFailure = scheduledFromQueue && !processStarted && !(cause instanceof ScheduledBoardStartRefused)
        && !(cause instanceof HostError && cause.data?.['code'] === 'resource-budget');
      const error = queuedTerminalFailure ? new ScheduledBoardStartRefused(hostText('boardStartFailedNoCause')) : cause;
      // Отказ роли (спека 2026-11-12, 2.6) уже ушёл уведомлением `role-missing` со своим текстом: общий `launch-failed`
      // встал бы первым в строке статуса и спрятал его.
      // Отказ этапа флоу движок покажет в карточке задачи: сессия скрыта, и уведомление о ней ни к чему не ведёт.
      if (flowBegun !== undefined) {
        await feed.flow!.lost(flowBegun, (cause as Error).message).catch((lostError: unknown) => {
          host.log.error('исход запуска этапа не записался', { ref, error: String(lostError) });
        });
      }
      if (notify && choice.flowStep === undefined && error instanceof HostError && !(error instanceof ScheduledBoardStartRefused)
        && error.data?.['reason'] !== HOST_ERROR_REASONS.roleChange) host.broadcast('host.notice', {
        kind: 'launch-failed', ref,
        text: hostText('launchFailed', { sessionId: ref.sessionId, detail: error.displayMessage(host.locale?.()) }).in(host.locale?.()),
        at: new Date().toISOString(),
      });
      // Запуск нового агента вне оркестратора (после согласия на папку Codex) отказал: замена окончена, сессия спит с
      // новым провайдером (5.3 шаг 9). Оркестратор снимает `switching` сам.
      if (switchingId !== undefined && !switches.has(key)) await dropSwitch(ref, switchingId);
      throw error;
    } finally {
      ownStartEnded?.();
      // Процесс не стартовал — токен канала никому не нужен.
      if (agentChannel !== undefined && !processStarted) feed.agent?.unregister(ref);
      if (!processStarted) await dropQwenTrust?.();
      // Отмена освобождает только свой ожидающий слот: резервы других сессий и прошлых поколений остаются.
      if (attemptId !== null && !processStarted) await settleLaunch(ref, attemptId, 'released');
      // Слот машины, не дошедший до процесса, возвращается сервису ёмкости — после резерва работы: насос, которого этот
      // вызов разбудит, не должен встретить в бюджете работы ещё не снятый резерв.
      if (machineReserved) capacity?.settle(ref);
      host.log.info('запуск сессии: время шагов', {
        ref,
        mode,
        by: options.by ?? 'human',
        ...(loggedProvider === undefined ? {} : { provider: loggedProvider }),
        ...timer.result(),
        ...(held ? { held: true } : {}),
        ...(queued ? { queued: true } : {}),
        ...(failed ? { failed: true } : {}),
      });
    }
  }

  /**
   * Сессию, заведённую `sessions.create`, тут же откроют в терминале — в
   * отличие от той, что поднята письмом, отмечаем её увиденной сразу,
   * чтобы до первого `pty.attach` она не мигала непрочитанной. Запуск Codex, удержанный до согласия на папку,
   * отдаёт `held`: запись `pending` в карте уже есть, процесс стартует сам после решения человека. Запуск, вставший в
   * очередь машины, отдаёт `queued` с причиной очереди: записано то же самое, процесс стартует, когда освободится слот.
   */
  async function createInteractive(
    ref: SessionRef,
    mode: LaunchMode,
    choice: LaunchChoice,
  ): Promise<CreatedSession> {
    const { outcome, heldKind } = await launchDetailed(ref, mode, choice);
    activity.markSeen(ref);
    if (outcome === 'held') return { ...ref, held: heldKind ?? 'folder-trust' };
    if (outcome === 'queued') {
      // Причина — в записи очереди; записи нет (сессию успели поднять или закрыть) — потолок машины.
      const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
      return { ...ref, queued: session?.queued?.reason ?? 'machine-limit' };
    }
    return ref;
  }

  /**
   * Быстрые сессии core заводит с именем по умолчанию (`addSession`
   * ставит `defaultSessionName` вместо `NEW_LABEL`) и провайдером claude. Ярлык и
   * провайдер из диалога окна должны остаться — иначе выбор человека молча терялся бы.
   * Пустой ярлык оставляет имя по умолчанию: автозаголовок Claude Code его не меняет
   * (спека архива комнат, раздел 14). Модель, усилие и `lean` ложатся в запись только при явном выборе.
   */
  async function applyChoice(
    ref: SessionRef,
    label: string,
    provider: string,
    role: SessionRole | null,
    choice: LaunchChoice,
    lean: boolean | undefined,
    kimiPermissionMode: KimiPermissionMode | undefined,
    source: Pick<WorkSession, 'origin' | 'recipeStart'>,
  ): Promise<void> {
    const trimmed = label.trim();
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) return;
      // Происхождение ложится в ту же запись, что выбор, до запуска процесса: сессии с процессом без поля не бывает.
      if (source.origin !== undefined) session.origin = source.origin;
      if (source.recipeStart !== undefined) session.recipeStart = source.recipeStart;
      if (trimmed !== '') session.label = trimmed;
      session.provider = provider;
      session.role = role;
      if (choice.model !== undefined) session.model = choice.model;
      if (choice.effort !== undefined) session.effort = choice.effort;
      if (lean !== undefined) session.lean = lean;
      if (kimiPermissionMode !== undefined) session.kimiPermissionMode = kimiPermissionMode;
    });
  }

  /**
   * План worktree пишется в карту сразу; каталог на диске заводит `launch()` перед первым запуском.
   *
   * `brief: true` — бриф сессии уже записан без плана (его пишет создание
   * записи): переписываем его по карте с планом, иначе агент не узнает из
   * брифа свою ветку и базу (fix-guide, п. 3). Быстрой сессии `new` бриф не
   * пишется вовсе — ей и заводить его незачем.
   */
  async function attachWorktreePlan(ref: SessionRef, brief: boolean, exactBase?: string): Promise<void> {
    const base = exactBase ?? await baseBranchOf(ref.projectPath);
    const { config } = await loadConfig();
    const updated = await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) return;
      session.worktree = plannedWorktree(
        ref.projectPath,
        ref.workId,
        ref.sessionId,
        base,
        config.worktreeRoot,
      );
    });
    // Запись успели удалить — плана нет, и бриф собирать не по чему.
    const planned = updated.sessions.some((candidate) => candidate.id === ref.sessionId);
    if (brief && planned) await writeBrief(ref.projectPath, updated, ref.sessionId);
  }

  const guestCreating = new Set<string>();
  const guestChecks = {
    live: (ref: SessionRef) => pty.get(ref) !== undefined,
    ready: (ref: SessionRef) => feed.guestRuntime?.isReady(ref) === true,
    async check(choice: GuestSessionChoice, phase: 'create' | 'launch' | 'invite') {
      refuseShuttingDown();
      const entry = await readyProvider(choice.provider, true);
      // A trusted guest is an ordinary session: no sandbox probes, vendor gate, sign-in token or sandbox version check.
      if (choice.trusted === true) {
        if (hooks?.url() == null) throw guestUnavailable('Chat is unavailable without the local authenticated receiver');
        if (trustedAnswerSource(choice.provider) === null) throw guestUnavailable('Guest Chat for this provider is not ready yet');
        // Windows runs Grok as its ACP child, which takes neither the always-approve flag nor the typed rounds of the ordinary sender.
        if (entry.family === 'grok' && process.platform === 'win32') throw guestUnavailable('Guest Chat for Grok is not available on Windows');
        return;
      }
      const cliVersion = feed.providerVersions === undefined ? null : await feed.providerVersions.fresh(entry.runner.command);
      if (cliVersion === null) throw guestUnavailable('Chat is unavailable for this provider version');
      const role = await prepareSessionRole(choice.projectPath, entry, {
        roleId: roleId(guestRole(choice)), provider: choice.provider, mode: 'create',
        ...(choice.model === undefined ? {} : { model: choice.model }),
        ...(choice.effort === undefined ? {} : { effort: choice.effort }),
      }, feed.roleCatalog ? await feed.roleCatalog(choice.projectPath) : undefined);
      await resolveModelChoice(choice.provider, role.model ?? undefined, role.effort ?? undefined);
      if (!feed.guestRuntime) throw guestUnavailable('The isolated interactive guest adapter is not ready');
      const readiness = await feed.guestRuntime.check({ choice, phase, entry, cliVersion, role });
      if (!readiness.available) throw guestUnavailable(readiness.reason);
      if (hooks?.url() == null) throw guestUnavailable('Chat is unavailable without the local authenticated receiver');
    },
  };

  async function create(input: CreateSessionInput): Promise<CreatedSession> {
    const timer = createStepTimer();
    const logged: { sessionId?: string } = {};
    let failed = true;
    try {
      const ref = await createTimed(input, timer, logged);
      failed = false;
      return ref;
    } finally {
      host.log.info('создание сессии: время шагов', {
        projectPath: input.projectPath,
        workId: input.workId,
        ...(logged.sessionId === undefined ? {} : { sessionId: logged.sessionId }),
        provider: input.provider,
        ...timer.result(),
        ...(failed ? { failed: true } : {}),
      });
    }
  }

  async function createTimed(
    input: CreateSessionInput,
    timer: ReturnType<typeof createStepTimer>,
    logged: { sessionId?: string },
  ): Promise<CreatedSession> {
    const { projectPath, provider, parent, kimiPermissionMode, planStep } = input;
    let { workId, label, task, worktree, lean } = input;
    let worktreeBase = input.worktreeBase;
    // Предварительная проверка шага: отсюда имя, задание и копия. Решающая — под замком карты, в записи сессии.
    let planned: CheckedPlanStep | undefined;
    if (planStep !== undefined) {
      if (input.workId === null || input.swarm !== undefined || input.launchBy !== undefined ||
        (input.requestedBy !== undefined && input.requestedBy !== planStep.owner)) {
        throw new HostError('bad_request', hostText('invalidSessionRef'));
      }
      planned = checkPlanStep(await readMap(projectPath, input.workId!), planStep);
      if (!label.trim()) label = planned.step.item.subject;
      if (!task.trim()) task = planned.step.item.task!;
    }
    const board = input.launchBy !== undefined;
    // Копию назначает только доска (агенту `own`, проверка ниже, когда известны роль и провайдер); worktree с ней — никогда.
    if (input.workspace !== undefined && (!board || worktree === true || !input.workspace || !['clone', 'artifacts'].includes(input.workspace.kind) || !path.isAbsolute(input.workspace.path) || input.workspace.kind === 'clone' && (!input.workspace.branch || !input.workspace.sha))) throw new HostError('bad_request', hostText('boardAssignsWorkspace'));
    if (input.worktreeBase !== undefined && (!board || worktree !== true || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.worktreeBase))) throw new HostError('bad_request', hostText('boardAssignsWorkspace'));
    if (board && (input.launchBy !== 'board' || input.requestedBy !== undefined || input.swarm !== undefined)) throw new HostError('bad_request', hostText('boardLaunchNoRequester'));
    if (input.deferLaunch && !board) throw new HostError('bad_request', hostText('boardDefersLaunch'));
    if ((input.requestedBy !== undefined || board) && (workId === null || !task.trim())) throw new HostError('bad_request', hostText('agentSessionNeedsTask'));
    if (input.swarm !== undefined && (workId === null || !task.trim() || input.swarm.kind === 'add' && input.requestedBy === undefined)) throw new HostError('bad_request', hostText('swarmSessionNeedsCaller'));
    const agentConfig = input.requestedBy === undefined && input.swarm === undefined && !board ? undefined : (await loadConfig()).config;
    if (planned !== undefined) {
      lean ??= (agentConfig ?? (await loadConfig()).config).leanAgents;
      const own = planned.owner.worktree;
      // Хозяин в своей копии: исполнитель начинает с вершины его ветки, иначе не увидел бы сделанных шагов. База — имя
      // ветки, а не sha: по нему слияние идёт обратно в копию хозяина.
      if (own !== null && !own.removedAt) {
        if (worktree === false) throw new HostError('bad_request', hostText('planStepNeedsCopy', { step: planStep!.step }));
        worktree = true;
        worktreeBase = own.branch;
      }
    }
    // Происхождение (спека запуска рецепта, 5.1): по нему хост решает, кто может запускать рецепты. Пишется на всех трёх
    // ветках ниже; нет поля — сессию завёл человек.
    const origin = board ? 'board' : input.origin ?? (input.swarm !== undefined ? 'swarm' : input.requestedBy !== undefined ? 'agent' : undefined);
    const source: Pick<WorkSession, 'origin' | 'recipeStart' | 'scheduledAgent'> = {
      ...(origin === undefined ? {} : { origin }),
      ...(input.recipeStart === undefined ? {} : { recipeStart: input.recipeStart }),
      ...(input.scheduledAgent === true ? { scheduledAgent: true as const } : {}),
    };
    if (parent !== null) throw new HostError('bad_request', hostText('childSessionsUnsupported'));
    // Secret-dependent GLM must refuse before every create branch. Other providers keep their
    // existing create/launch failure behavior; all launches still use the shared preflight below.
    // Аккаунт подписки отказывает так же рано: своя папка вместо ключа (спека подписок 5.5), и без входа
    // сессия не должна оставить в карте `pending`, которую нечем запустить.
    const early = (await timer.step('providers', () => loadProviders()))[provider]?.runner;
    if (provider === 'grok' || early?.secret !== undefined || early?.configDir !== undefined) {
      await timer.step('providers', () => readyProvider(provider));
    }
    // Модель и усилие — раньше всего: пара не из каталога провайдера отвергается до первой записи в карте (иначе
    // осталась бы `pending`-сессия, которую нечем запустить), а пустое значение — «по умолчанию». Разрешённый выбор
    // пишется в запись сессии на всех путях ниже: повторный запуск и resume берут его оттуда (спека нормалайзера, 5.5).
    // Пустая строка — отсутствие выбора; только явный null очищает default роли до default CLI.
    if (input.agent !== undefined && input.role !== undefined) throw new HostError('bad_request', 'agent-and-role-conflict');
    const role = input.role ?? (input.agent === undefined ? null : { source: 'claude' as const, name: input.agent });
    const registry = await timer.step('providers', () => loadProviders());
    // Own-key: «constructor» и «toString» с провода не должны находить прототипные свойства реестра.
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    if (!entry) throw new HostError('bad_request', hostText('unknownProvider', { provider, lookup: 'get_map {field: "providers"}' }));
    // Сессия доски для агента `own` (задача 11.2 плана agents v2): только в отдельной копии и только на допущенном провайдере
    // (`assertOwnRun`: id, встроенные команда и аргументы, токен агентов у Claude). Копию доска даёт только такому агенту. Всё — до карты.
    const agentFile = board && role?.source === 'parley' ? await readParleyAgent(role.name) : null;
    const ownAgent = agentFile?.status === 'valid' && agentFile.agent.mode === 'own';
    if (input.scheduledAgent !== undefined) {
      if (input.scheduledAgent !== true || !board || input.deferLaunch !== true || input.workspace !== undefined
        || agentFile?.status !== 'valid' || agentFile.agent.mode !== 'session') {
        throw new HostError('bad_request', hostText('scheduledSessionInvalid'));
      }
      const problem = await scheduledSessionProblem(entry, projectPath);
      if (problem !== null) throw new HostError('bad_request', problem);
    }
    if (board && input.workspace !== undefined && (!ownAgent || input.workspace?.kind !== 'clone')) throw new HostError('bad_request', hostText('boardAssignsWorkspace'));
    if (ownAgent) {
      if (!input.workspace) throw new HostError('bad_request', hostText('ownNeedsCopy'));
      await assertOwnRun(entry);
    }
    if (kimiPermissionMode !== undefined && (provider !== 'kimi' || entry.runner.mcpConfig !== 'kimi-native' || !isKimiPermissionMode(kimiPermissionMode) || input.requestedBy !== undefined)) {
      throw new HostError('bad_request', 'Invalid launch permission mode for this provider');
    }
    // Опыт с пакетом состояния: плечо разыгрывается здесь, одним местом для окна, агента, роя и движка, и пишется в запись
    // сессии при её создании ниже. Пары в записи нет, если опыт не идёт или провайдер не `claude`.
    const trial = await drawTrial(provider);
    await timer.step('role', async () => {
      await prepareSessionRole(projectPath, entry, { roleId: roleId(role), provider, mode: 'create' }, feed.roleCatalog ? await feed.roleCatalog(projectPath) : undefined);
    });
    const resolved = await timer.step('model', () => resolveModelChoice(provider, input.model ?? undefined, input.effort ?? undefined, { anyModel: board }));
    // `exactOptionalPropertyTypes`: явный `undefined` ключом в `LaunchChoice` не проходит.
    const choice: LaunchChoice = {
      ...(board ? { by: 'board' } : input.requestedBy === undefined ? {} : { by: input.requestedBy }),
      ...(input.model === null ? { model: null } : resolved.model === undefined ? {} : { model: resolved.model }),
      ...(input.effort === null ? { effort: null } : resolved.effort === undefined ? {} : { effort: resolved.effort }),
    };

    // Проверка до создания сессии — иначе в карте осталась бы pending-сессия, которую нечем завести.
    if (worktree === true && !(await timer.step('git', () => isGitRepo(projectPath)))) {
      throw new HostError('bad_request', hostText('gitRequiredForWorktree'));
    }

    if (feed.moveTasks !== undefined) await timer.step('record', () => feed.moveTasks!(projectPath));

    // Новая работа с задачей (New session с телефона, спека мобильного приложения 4.2): сначала работа — так же, как окно
    // зовёт `works.create`, — а дальше обычный путь запуска с задачей; без этого агент ушёл бы в новую работу без задачи.
    if (workId === null && task !== '') {
      workId = (await timer.step('record', () => createWork(projectPath, { title: UNTITLED_WORK, goal: '' }))).work.id;
    }

    if (workId === null) {
      const created = await timer.step('record', () => createNewSession(projectPath, null, trial, trialProtocol));
      const ref = { projectPath, workId: created.workId, sessionId: created.session.id };
      logged.sessionId = ref.sessionId;
      await timer.step('choice', () => applyChoice(ref, label, provider, role, choice, lean, kimiPermissionMode, source));
      if (worktree === true) await timer.step('worktreePlan', () => attachWorktreePlan(ref, false));
      return timer.step('launch', () => createInteractive(ref, 'new', choice));
    }

    if (task === '') {
      const created = await timer.step('record', () => createNewSession(projectPath, workId, trial, trialProtocol));
      const ref = { projectPath, workId, sessionId: created.session.id };
      logged.sessionId = ref.sessionId;
      await timer.step('choice', () => applyChoice(ref, label, provider, role, choice, lean, kimiPermissionMode, source));
      if (worktree === true) await timer.step('worktreePlan', () => attachWorktreePlan(ref, false));
      return timer.step('launch', () => createInteractive(ref, 'new', choice));
    }

    // Codex в проекте без согласия человека: запись `pending` создаётся, а резерв бюджета не берётся — его возьмёт
    // `launch()` после решения (спека 2026-10-21, 4.2). `launch()` проверит согласие сам, здесь — только чтобы не занять слот.
    const awaitsConsent = await timer.step('trust', async () =>
      provider === 'codex' && feed.consents !== undefined && !(await isTrusted(projectPath)));
    let admitted: { ref: SessionRef; attemptId: string } | undefined;
    // Записанный исполнитель шага: если дальше запуск упадёт, `pending` держала бы шаг занятым.
    let stepSession: string | undefined;
    // Прежний исполнитель шага («не вышло», «остановлен») — каким его видела запись новой сессии.
    let previous: WorkSession | null = null;
    try {
      const sessionId = await timer.step('record', () => createPendingSession(projectPath, workId, {
        provider,
        label,
        task,
        parent,
        // Только для сайдбара: сессия встаёт под той, что её завела; движок — не сессия.
        ...(input.requestedBy === undefined || input.swarm !== undefined ? {} : { createdBy: input.requestedBy }),
        ...(planStep === undefined ? {} : { createdBy: planStep.owner }),
        contextFrom: [],
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        role,
        ...choice,
        ...(lean === undefined ? {} : { lean }),
        ...(kimiPermissionMode === undefined ? {} : { kimiPermissionMode }),
        ...(trial === undefined ? {} : { trial }),
        ...source,
      }, agentConfig === undefined && planned === undefined ? undefined : (map, sessionId) => {
        if (planned !== undefined) {
          // Отметка шага — той же записью, что и сессия: второй запуск увидит исполнителя.
          const { plan, step } = checkPlanStep(map, planStep!, planned.plan, sessionId);
          map.sessions.find(s => s.id === sessionId)!.planStep = { plan, step: planStep!.step };
          previous = step.executor;
        }
        if (agentConfig === undefined) return;
        const limits = limitsFromConfig(agentConfig);
        if (input.swarm !== undefined) {
          // Ветка роя (спека роя, 5): рой жив → пороги роёв → общий запуск, как у обычной сессии. `spawned` и `spawnedByRoom`
          // она не читает и не увеличивает. Человек (`swarms.create`, `requestedBy` нет) вызывающего не имеет, пороги агентов
          // не тратит и резерв не берёт: его запуск резервирует `launch()`.
          const caller = input.requestedBy === undefined ? undefined : map.sessions.find(s => s.id === input.requestedBy);
          if (input.requestedBy !== undefined && (!caller || caller.lifecycle === 'closed')) throw new HostError('bad_request', 'The caller session is no longer available.');
          if (map.work.status === 'archived') throw new HostError('bad_request', 'The workspace is archived.');
          admitSwarmSession(map, map.sessions.find(s => s.id === sessionId)!, { spawn: input.swarm, caller, limits, label, task });
          if (input.requestedBy !== undefined && !awaitsConsent) {
            const attempt = reserveAttempt(map, { kind: 'launch', actor: input.requestedBy, session: sessionId, owner: generation, limits });
            admitted = { ref: { projectPath, workId, sessionId }, attemptId: attempt.id };
          }
          return;
        }
        // Доска (Р11) вызывающего не имеет: проверок вызывающего и роя нет, комнаты нет, актор резерва — `board`.
        const actor = board ? 'board' : input.requestedBy!;
        const caller = board ? undefined : map.sessions.find(s => s.id === input.requestedBy);
        if (!board && (!caller || caller.lifecycle === 'closed')) throw new HostError('bad_request', hostText('callerUnavailable'));
        if (map.work.status === 'archived') throw new HostError('bad_request', hostText('workspaceArchived'));
        // Участник роя сессий не создаёт (спека роя, 4): проверка на хосте по карте, текст роли её не заменяет.
        if (!board && swarmOfSession(map, caller!.id) !== null) throw swarmMemberRefusal(caller!.id, 'create sessions');
        const room = board ? null : roomOfSession(map, caller!.id);
        // Пороги считают создания за последние сутки (журнал `recent`); пожизненные `spawned` и `spawnedByRoom` — только история.
        const now = Date.now();
        const used = recentCreations(map, 'session', now);
        const roomUsed = room === null ? 0 : recentCreations(map, 'session', now, room);
        if (used >= limits.workNewSessions) throw new ResourceDeniedError('new-sessions', 'work', used, limits.workNewSessions);
        if (room !== null && roomUsed >= limits.roomNewSessions) throw new ResourceDeniedError('new-sessions', 'room', roomUsed, limits.roomNewSessions);
        if (!awaitsConsent && !input.deferLaunch) {
          const attempt = reserveAttempt(map, { kind: 'launch', actor, session: sessionId, owner: generation, limits });
          admitted = { ref: { projectPath, workId, sessionId }, attemptId: attempt.id };
        } else {
          // Резерв слота возьмёт `launch()` после решения человека; счётчики созданных сессий растут уже сейчас.
          map.resources ??= { seq: 0, spawned: 0, spawnedByRoom: {}, attempts: [] };
        }
        map.resources!.spawned += 1;
        if (room !== null) map.resources!.spawnedByRoom[room] = (map.resources!.spawnedByRoom[room] ?? 0) + 1;
        noteCreation(map, 'session', room, now);
      }, trialProtocol));
      logged.sessionId = sessionId;
      if (planStep !== undefined) stepSession = sessionId;
      const ref = { projectPath, workId, sessionId };
      // Прежний закрывается, когда все проверки и лимиты уже пройдены, но до запуска нового: `pending` ничего не пишет,
      // поэтому двое одно и то же не делают. Из-под замка карты закрывать нельзя.
      const old = previous as WorkSession | null;
      if (old !== null && old.lifecycle !== 'closed') {
        await close({ projectPath, workId: workId!, sessionId: old.id }).catch(async (error: unknown) => {
          // Шаг остаётся за прежним: иначе повторный запуск не увидел бы его и не закрыл.
          await updateMap(projectPath, workId!, (map) => { delete map.sessions.find(s => s.id === sessionId)!.planStep; });
          throw error;
        });
      }
      if (worktree === true) await timer.step('worktreePlan', () => attachWorktreePlan(ref, true, worktreeBase));
      if (input.deferLaunch) return ref;
      const created = await timer.step('launch', () => createInteractive(ref, 'launch', choice));
      // Согласие пропало между проверкой и запуском (отозвано) или запуск встал в очередь машины: резерв, взятый при
      // создании, возвращается. `launchHeld` на очереди уже снял тот же резерв (`reserveAttempt` подхватывает ожидающий
      // резерв этой сессии), так что строка — для ясности; повторное снятие безвредно.
      const reserved = admitted as { ref: SessionRef; attemptId: string } | undefined;
      if ((created.held !== undefined || created.queued !== undefined) && reserved !== undefined) {
        await settleLaunch(reserved.ref, reserved.attemptId, 'released');
      }
      return created;
    } catch (error) {
      if (stepSession !== undefined) {
        // Отложенный запуск (`held`, `queued`) сюда не приходит: это не отказ. Сбой закрытия исходную ошибку не подменяет.
        await close({ projectPath, workId, sessionId: stepSession }).catch((closeError: unknown) => {
          host.log.error('закрытие незапущенного исполнителя шага не удалось', { workId, sessionId: stepSession, error: String(closeError) });
        });
      }
      if (input.swarm !== undefined && error instanceof ResourceDeniedError) throw swarmBudgetRefusal(error);
      if (admitted !== undefined) {
        await settleLaunch(admitted.ref, admitted.attemptId, 'released');
        throw new HostError(
          error instanceof HostError ? error.code : 'internal',
          hostText('startAfterReserveFailed', {
            sessionId: admitted.ref.sessionId, detail: error instanceof Error ? error.message : String(error),
            lookup: 'get_map', command: 'create_session',
          }),
          { ...(error instanceof HostError ? error.data : {}), ref: admitted.ref },
        );
      }
      throw error;
    }
  }

  async function stop(ref: SessionRef, cause?: 'human', preserveTransfer = false): Promise<void> {
    if (guestCreating.has(refKey(ref)) && launching.has(refKey(ref))) stoppedWhileStarting.add(refKey(ref));
    if (!preserveTransfer) {
      const transfer = grokTransfers.get(refKey(ref));
      if (transfer !== undefined) transfer.cancelled = true;
    }
    if (pty.get(ref) !== undefined) {
      feed.kimiNative?.interrupt(ref);
      exitCauses.set(refKey(ref), cause ?? 'quiet');
      const subscriber = feed.grok?.close(ref) ?? Promise.resolve();
      await pty.stop(ref);
      await subscriber;
    } else if (feed.grok !== undefined) {
      // Close also owns the interval between reservation and ACP handshake.
      const key = refKey(ref);
      if (launching.has(key)) stoppedWhileStarting.add(key);
      await feed.grok.close(ref);
    }
    // Само событие `exit` уже прошло (см. выше) — если запись карты ещё
    // пишется, дожидаемся её, чтобы вызывающая сторона не читала гонку.
    await finalizing.get(refKey(ref));
  }

  async function grokSetOwner(ref: SessionRef, owner: 'chat' | 'terminal', generation: number): Promise<GrokRuntimeState> {
    const grok = feed.grok;
    const agent = feed.agent;
    if (!grok || !agent || feed.grokTerminalReplay !== true) {
      throw new HostError('conflict', 'Grok Terminal handoff is not available on this host.');
    }
    return exclusive(ref, async () => {
      const key = refKey(ref);
      const state = grok.state(ref);
      if (state?.generation !== generation || state.owner === 'switching' || state.busy || state.sessionId === null
        || launching.has(key) || closing.has(key)) throw new HostError('conflict', 'Grok is busy or ownership changed.');
      if (state.owner === owner) return state;
      if (state.owner === 'terminal') {
        // The native TUI does not expose authoritative idle state. An empty draft cannot prove a turn or prompt ended.
        throw new HostError('conflict', 'Exit the native Grok Terminal, then resume in Chat.', { reason: 'grok-terminal-exit' });
      }
      if (process.platform === 'win32') throw new HostError('bad_request', 'Native Grok Terminal handoff is not available on Windows.');
      const work = await readMap(ref.projectPath, ref.workId);
      const session = work.sessions.find(item => item.id === ref.sessionId);
      const handle = pty.get(ref);
      const binding = session?.grokBinding;
      if (work.work.status !== 'active' || session?.provider !== 'grok' || session.lifecycle !== 'active'
        || session.providerSessionId !== state.sessionId || binding === undefined || session.pid !== handle?.pid
        || handle.grokTerminal === true || handle.hasDraft()) {
        throw new HostError('conflict', 'The saved Grok conversation no longer owns this process.');
      }
      const id = state.sessionId;
      const ticket = grok.handoff.begin(ref, generation);
      let complete = (): void => {};
      const done = new Promise<void>(resolve => { complete = resolve; });
      const transfer = { ticket, cancelled: false, done };
      grokTransfers.set(key, transfer);
      let native: NativeGrokTerminal | undefined;
      let stopped = false;
      let registered = false;
      let opened = false;
      const verifyTicket = () => {
        if (transfer.cancelled || closing.has(key) || grok.state(ref)?.generation !== ticket) {
          throw new HostError('conflict', 'Grok handoff was stopped.');
        }
      };
      const restore = async () => {
        verifyTicket();
        const result = await launchHeld(ref, 'resume', { grokHandoff: ticket }, false);
        const current = grok.state(ref);
        if (result !== 'started' || current?.owner !== 'chat' || current.sessionId !== id) {
          throw new HostError('conflict', 'Grok could not reopen the saved Chat conversation.');
        }
        return current;
      };
      try {
        const cwd = await realpath(session.workspace?.path ?? session.worktree?.path ?? ref.projectPath);
        const home = await grokProfilePath();
        if (cwd !== binding.cwd || home !== binding.home) throw new HostError('conflict', 'The saved Grok directory or profile changed.');
        const cli = await probeGrokCli();
        const url = agent.url();
        if (cli.status !== 'supported' || url === null) throw new HostError('conflict', 'Grok Terminal requires the supported CLI and a local Parley MCP route.');
        verifyTicket();
        await stop(ref, undefined, true);
        stopped = true;
        verifyTicket();

        const token = agent.register(ref);
        registered = true;
        launchSecrets.set(key, trustedSecrets({ ...process.env, [AGENT_TOKEN_ENV]: token }));
        const scoped = mcpConfig({
          workDir: workPaths(ref.projectPath, ref.workId).dir, sessionId: ref.sessionId,
          ...(session.agentRevision == null ? {} : { agentRevision: session.agentRevision }),
          agent: { url, token },
        }).mcpServers.parley;
        if (scoped === undefined) throw new HostError('conflict', 'Could not build the scoped Parley MCP server.');
        native = await prepareGrokTerminal({
          command: cli.binary, cwd, profile: home, sessionId: id, bind: 'resume', env: process.env,
          mcp: { name: 'parley', command: scoped.command, args: scoped.args,
            env: Object.entries(scoped.env).map(([name, value]) => ({ name, value })) },
          ...(session.lean === true ? { lean: true } : {}),
        });
        await native.verify();
        verifyTicket();
        const current = (await readMap(ref.projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId);
        if (current?.lifecycle !== 'sleeping' || current.provider !== 'grok' || current.providerSessionId !== id || pty.get(ref) !== undefined) {
          throw new HostError('conflict', 'Grok ownership changed before Terminal opened.');
        }
        verifyTicket();
        const terminal = pty.start(ref, {
          ...native.launch,
          grokTerminalReady: () => {
            const latest = grok.state(ref);
            return latest?.owner === 'terminal' && latest.generation === ticket;
          },
        });
        grokTerminals.set(key, { ticket, native });
        opened = true;
        const recorded = (async () => {
          await startSession(ref.projectPath, ref.workId, ref.sessionId, id, {
            pid: terminal.pid,
            startedAtProcess: await processStartedAt(terminal.pid),
            launchedBy: 'host',
          }, undefined, { ...binding, replayRequired: true });
          await startTaskSegments(ref);
        })();
        starting.set(key, recorded.catch(() => {}));
        try { await recorded; }
        finally { starting.delete(key); }
        verifyTicket();
        if (pty.get(ref)?.pid !== terminal.pid) throw new HostError('conflict', 'Grok Terminal exited before ownership was confirmed.');
        return grok.handoff.terminal(ref, ticket);
      } catch (error) {
        if (opened) await stop(ref, undefined, true).catch(() => {});
        else if (native !== undefined) await native.dispose().catch(() => {});
        if (registered && !opened) agent.unregister(ref);
        if (stopped && !transfer.cancelled && !closing.has(key)) await restore().catch(() => {});
        throw error instanceof HostError ? error : new HostError('conflict', 'Grok could not change owners. The saved conversation was kept.');
      } finally {
        grokTransfers.delete(key);
        if (grok.state(ref)?.owner === 'switching') grok.handoff.release(ref, ticket);
        complete();
      }
    });
  }

  async function setChoice(
    ref: SessionRef,
    choice: { model?: string | null; effort?: string | null },
    closed?: AgentBinding,
  ): Promise<void> {
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session === undefined) {
        throw new HostError('not_found', hostText('sessionNotInWorkspace', { sessionId: ref.sessionId, workId: ref.workId }));
      }
      // `null` — явный «Default» из меню чата: пишется как `null`, а не удаляет поле, иначе после смены
      // вернулось бы умолчание роли.
      if (choice.model !== undefined) session.model = choice.model;
      if (choice.effort !== undefined) session.effort = choice.effort;
      // Смена модели закрывает отрезок расхода (5.9): тот же разговор, новая модель.
      if (closed !== undefined) session.previousAgents = appendAgentBinding(session.previousAgents, closed);
    });
  }

  /**
   * Модель проверяет resolver; сохранённый effort остаётся, если он есть у новой модели, иначе сбрасывается в
   * «по умолчанию». Та же модель, что в карте, — ничего не пишется и не перезапускается. Сессия без процесса (спит,
   * закрыта, ждёт запуска) — только запись в карту: следующий запуск или resume возьмёт новую модель. Живая — только
   * у приглашения и без фоновых задач: запись в карту, остановка и resume с флагами из карты. Resume не поднялся —
   * ошибка уходит окну, а карта уже с новой моделью: кнопка Resume повторит запуск. Всё — под замком `exclusive`.
   */
  async function setModel(
    ref: SessionRef,
    model: string,
  ): Promise<{ model: string; effort: string | null; restarted: boolean }> {
    return exclusive(ref, async () => {
      const session = (await readMap(ref.projectPath, ref.workId)).sessions.find(
        (candidate) => candidate.id === ref.sessionId,
      );
      if (session === undefined) {
        throw new HostError('not_found', hostText('sessionNotInWorkspace', { sessionId: ref.sessionId, workId: ref.workId }));
      }
      if (isGuestSession(session)) throw guestUnavailable('The guest agent model and effort cannot change; create a new guest session');
      refuseFlowSession(session);
      const entry = (await loadProviders())[session.provider];
      if (entry === undefined || !isClaudeCode(entry)) {
        throw new HostError('bad_request', hostText('modelChangeClaudeOnly'));
      }
      const next = (await resolveModelChoice(session.provider, model)).model;
      // Шаблон запуска без `{model}` (свои `args` в providers.json): модель до CLI не доедет — менять нечего.
      if (next === undefined) throw new HostError('bad_request', hostText('providerNoModel', { id: entry.id }));
      // Та же модель — ни записи, ни перезапуска: меню отмечает её и так.
      if (next === session.model) return { model: next, effort: session.effort ?? null, restarted: false };
      if (session.origin === 'board' && session.scheduledAgent === true) {
        throw new HostError('conflict', hostText('scheduledSessionModel'));
      }
      // Нет выбора effort — его нет и после смены (умолчание роли не вытесняется); выбор, которого у новой модели
      // нет, становится явным «Default» (`null`).
      const effort =
        session.effort === undefined
          ? undefined
          : session.effort !== null && (effortsFor(entry, next)?.some((level) => level.id === session.effort) ?? false)
            ? session.effort
            : null;
      // Сессия сейчас поднимается: процесса ещё нет, но он уже прочитал старую модель из карты — запись «для неживой»
      // и следующий запуск молча остались бы с ней.
      if (launching.has(refKey(ref))) throw busyError('The session is starting; try again in a moment');
      const live = pty.get(ref) !== undefined;
      if (live) {
        const state = activity.get(ref);
        if (!atPrompt(state)) throw busyError('Wait until the agent is idle');
        if (state?.activity.tasks.some((task) => task.background) === true) {
          throw busyError('Wait until background tasks finish');
        }
        // Остановка и resume потеряли бы неотправленный текст; `hasDraft` включает и указатель будильника.
        if (pty.get(ref)?.hasDraft() === true) {
          throw busyError('The input field has unsent text; send or clear it first');
        }
      }
      // Разговор уже был — прежняя модель закрывает отрезок расхода (5.9); без разговора считать нечего.
      let closed: AgentBinding | undefined;
      if (session.providerSessionId !== null) {
        const endedAt = new Date().toISOString();
        const usage = await segmentUsage(session, endedAt);
        closed = {
          provider: session.provider,
          model: session.model ?? null,
          effort: session.effort ?? null,
          providerSessionId: session.providerSessionId,
          startedAt: session.previousAgents?.at(-1)?.endedAt ?? session.startedAt,
          endedAt,
          reason: 'model',
          requestedBy: 'human',
          carried: 'transcript',
          ...(usage === undefined ? {} : { usage }),
          costUsd: await segmentCost(session, endedAt),
        };
      }
      await setChoice(ref, { model: next, ...(effort === undefined ? {} : { effort }) }, closed);
      if (!live) return { model: next, effort: effort ?? null, restarted: false };
      await stop(ref);
      await launch(ref, 'resume');
      return { model: next, effort: effort ?? null, restarted: true };
    });
  }

  /** Имя провайдера для людей и агентов; удалённый из реестра — своим id. */
  const labelOf = (registry: Record<string, ProviderEntry>, id: string): string =>
    providerLabel((Object.hasOwn(registry, id) ? registry[id] : undefined) ?? { id, label: id });

  /** Новый агент ещё не стартовал после замены: прежний агент записан, разговора у нового пока нет. */
  const awaitingAgent = (session: WorkSession): boolean =>
    (session.previousAgents?.length ?? 0) > 0 && session.providerSessionId === null;

  /** Папка, по которой решается роль сессии: та же, что у плана запуска. */
  const roleCwd = (ref: SessionRef, session: WorkSession): string => session.workspace?.path ?? session.worktree?.path ?? ref.projectPath;

  /**
   * Смена роли сессии на провайдере `entry` (спека 2026-11-12, 2.2) и каталог, по которому она решена: из него имя роли
   * для уведомления. Каталог читается один раз, тот же, что у запуска.
   */
  async function roleChangeAt(
    cwd: string,
    entry: ProviderEntry,
    role: SessionRole | null,
  ): Promise<{ change: RoleChange | null; catalog: RoleCatalog | null }> {
    if (role === null) return { change: null, catalog: null };
    const catalog = feed.roleCatalog
      ? await feed.roleCatalog(cwd)
      : await sessionRoleCatalog(cwd, { codex: role.source === 'codex' || entry.id === 'codex', provider: entry });
    return { change: await roleChangeOnSwitch(cwd, entry, providerLabel(entry), role, catalog, host.locale?.()), catalog };
  }

  const roleAfter = (change: RoleChange): SessionRole | null => (change.to === null ? null : roleFromId(change.to));

  /** Одно уведомление о роли после замены (спека 2026-11-12, 2.5) — с любого клиента. */
  function roleChangeNotice(ref: SessionRef, change: RoleChange, catalog: RoleCatalog | null, targetLabel: string): void {
    const name = catalog?.roles.find((role) => role.id === change.from)?.name ?? change.from;
    const next = roleAfter(change);
    const locale = host.locale?.();
    const after = next === null ? hostText('roleWithout').in(locale) : hostText('roleAs', { role: `${next.name} (${next.source})` }).in(locale);
    const restriction = change.readOnlyLost ? hostText('roleRestrictionLifted').in(locale) : '';
    host.broadcast('host.notice', {
      kind: 'role-missing',
      ref,
      text: hostText('roleSwitchNotice', { session: sessionMention(ref.sessionId), target: targetLabel, after, name, restriction }).in(locale),
      at: new Date().toISOString(),
    });
  }

  /** Агент продолжал разговор форком, а файла форка в папке его аккаунта нет: форк вышел до первой записи. */
  async function forkWithoutFile(session: WorkSession): Promise<boolean> {
    const last = session.previousAgents?.at(-1);
    if (last?.carried !== 'transcript' || last.providerSessionId === null || session.providerSessionId === null) return false;
    if (session.providerSessionId === last.providerSessionId) return false;
    try {
      return !(await hasConversation(session.provider, session.providerSessionId));
    } catch {
      return false;
    }
  }

  /**
   * Повтор форка от разговора прежнего агента: копия в папке цели обновляется из источника. Не вышло — `null`, и
   * привязка помечается пакетом передачи: новый агент стартует с ним, а следующий запуск форк уже не повторяет.
   */
  async function reforkOf(ref: SessionRef, session: WorkSession): Promise<{ from: string; note: string } | null> {
    const last = session.previousAgents?.at(-1);
    if (last === undefined || last.providerSessionId === null) return null;
    try {
      const carried = await copyTranscript(last.provider, session.provider, last.providerSessionId);
      const registry = await loadProviders();
      return { from: carried.from, note: transcriptNote(session.id, labelOf(registry, session.provider), labelOf(registry, last.provider), last.reason) };
    } catch (error) {
      host.log.warn('форк не повторить — новый агент стартует с пакетом передачи', { ref, error: String(error) });
      await updateMap(ref.projectPath, ref.workId, (map) => {
        const record = map.sessions.find((candidate) => candidate.id === ref.sessionId)?.previousAgents?.at(-1);
        if (record !== undefined) record.carried = 'handover';
      }).catch(() => {});
      return null;
    }
  }

  /** Пакет передачи по карте (`collectHandover`); подмена — `takeover.handover`. */
  const handoverOf = (
    ref: SessionRef,
    previous: Parameters<typeof collectHandover>[3],
    target: Parameters<typeof collectHandover>[4],
    conversation?: string | null,
  ): ReturnType<typeof collectHandover> =>
    (feed.takeover?.handover ?? collectHandover)(ref.projectPath, ref.workId, ref.sessionId, previous, target, conversation);

  /**
   * Пакет для запуска нового агента, когда собранного в памяти нет (хост перезапущен, Resume после отказа): по
   * последней привязке. В карте разговор прежнего агента уже сброшен — хвост берётся по id из привязки; сбой — запуск
   * без пакета.
   */
  async function recollectHandover(ref: SessionRef, session: WorkSession): Promise<string> {
    const last = session.previousAgents?.at(-1);
    if (last === undefined) return '';
    try {
      const registry = await loadProviders();
      const { text } = await handoverOf(
        ref,
        {
          provider: last.provider,
          providerLabel: labelOf(registry, last.provider),
          model: last.model,
          reason: last.reason === 'model' ? 'manual' : last.reason,
          endedAt: last.endedAt,
          resetsAt: null,
        },
        { providerLabel: labelOf(registry, session.provider), model: session.model ?? null },
        last.providerSessionId,
      );
      return text;
    } catch (error) {
      host.log.warn('пакет передачи не собрался — новый агент стартует по брифу', { ref, error: String(error) });
      return '';
    }
  }

  /** Комнаты сессии, куда пишутся строка и письма о замене: где она участник, кроме архивных (спека 6.5). */
  const roomsOfSession = (map: WorkMap, sessionId: string) =>
    map.rooms.filter((room) => room.members.includes(sessionId) && !isRoomArchived(room));

  /**
   * Письма `parley` о замене (спека 6.5): живым ведущим комнат сессии и отправителям непрочитанных писем к ней — тем
   * же, кому ушло письмо о лимите. Детям — ничего: их родитель тот же. В общей комнате письмо идёт в неё, иначе прямое.
   */
  function notifyWaiting(map: WorkMap, letters: LetterTx, session: WorkSession, text: string, at: string): void {
    const rooms = roomsOfSession(map, session.id);
    const to = new Map<string, string | null>();
    for (const room of rooms) {
      const lead = liveLead(map, room);
      if (lead !== null && !to.has(lead)) to.set(lead, room.id);
    }
    for (const message of letters.unreadFor(session.id)) {
      if (to.has(message.from)) continue;
      const shared = message.roomId !== null && rooms.some((room) => room.id === message.roomId) ? message.roomId : null;
      to.set(message.from, shared);
    }
    to.delete(session.id);
    for (const [id, roomId] of to) {
      if (!map.sessions.some((candidate) => candidate.id === id && candidate.lifecycle !== 'closed')) continue;
      if (roomId !== null) parleyNote(map, letters, roomId, id, text, at);
      else letters.add({ roomId: null, from: PARLEY, to: [id], text, kind: 'note', at });
    }
  }

  /** Замена окончена (новый агент поднят): `switching` снят, письма ждавшим, будильник забывает прежний подъём. */
  async function finishSwitch(ref: SessionRef): Promise<void> {
    pendingHandovers.delete(refKey(ref));
    try {
      const registry = await loadProviders();
      await updateMap(ref.projectPath, ref.workId, (map, letters) => {
        const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (session?.switching === null || session?.switching === undefined) return;
        session.switching = null;
        const last = session.previousAgents?.at(-1);
        if (last === undefined) return;
        const text = switchLetter(session.id, labelOf(registry, session.provider), session.model ?? null, labelOf(registry, last.provider), last.reason);
        notifyWaiting(map, letters, session, text, new Date().toISOString());
      });
    } catch (error) {
      host.log.error('конец замены агента не записался', { ref, error: String(error) });
    }
    feed.takeover?.wake?.()?.switched(ref);
  }

  /**
   * Снять `switching` без писем: замена не дошла до старта нового агента. Будильник забывает подъём прежнего агента
   * (указанные письма, удержания): иначе письма, указанные за время замены, больше не указывались бы.
   */
  async function dropSwitch(ref: SessionRef, requestId: string): Promise<void> {
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.switching?.id === requestId) session.switching = null;
    }).catch((error: unknown) => {
      host.log.error('switching не снялся после отказа замены', { ref, error: String(error) });
    });
    feed.takeover?.wake?.()?.switched(ref);
  }

  /**
   * Снимок расхода закрываемого отрезка (спека 5.9): записи лога в окне `[начало отрезка, замена)`. Начало — конец
   * прежней привязки или первый старт сессии. Нет индекса лога — снимок, который выход процесса записал в карту,
   * если он того же разговора и отрезок первый (тогда он и есть весь разговор).
   */
  async function segmentUsage(session: WorkSession, endedAt: string): Promise<AgentBinding['usage']> {
    const binding = session.providerSessionId;
    if (binding === null) return undefined;
    const from = session.previousAgents?.at(-1)?.endedAt ?? session.startedAt;
    let usage: UsageSummary | null = null;
    try {
      const resolver = typeof activity.usageResolver === 'function' ? activity.usageResolver() : undefined;
      if (resolver !== undefined) {
        usage =
          (session.previousAgents?.length ?? 0) > 0 && from !== null
            ? await currentSegmentUsage(session, resolver, [{ from, to: endedAt }])
            : from === null
              ? resolver.whole(session)
              : await resolver.slice(session, [{ from, to: endedAt }]);
      }
    } catch (error) {
      host.log.warn('расход отрезка не посчитался', { sessionId: session.id, error: String(error) });
    }
    const frozen = session.metrics?.usage;
    if (usage === null && frozen?.binding === binding && (session.previousAgents?.length ?? 0) === 0) usage = frozen;
    return usage === null ? undefined : freezeUsage(usage, { binding, epoch: session.startedAtProcess, closed: true });
  }

  /** Стоимость закрываемого отрезка по `cost-state` лога (5.9); `null` — лог её не сообщает. */
  async function segmentCost(session: WorkSession, endedAt: string): Promise<number | null> {
    const from = session.previousAgents?.at(-1)?.endedAt ?? session.startedAt;
    if (session.providerSessionId === null || from === null) return null;
    try {
      const resolver = typeof activity.usageResolver === 'function' ? activity.usageResolver() : undefined;
      return (await resolver?.cost?.(session, { from, to: endedAt })) ?? null;
    } catch (error) {
      host.log.warn('стоимость отрезка не посчиталась', { sessionId: session.id, error: String(error) });
      return null;
    }
  }

  /** Почему прежний агент сменён: из застревания, отсутствия в реестре или по просьбе. */
  function switchReason(session: WorkSession, registry: Record<string, ProviderEntry>): Exclude<AgentBinding['reason'], 'model'> {
    if (!Object.hasOwn(registry, session.provider)) return 'provider-missing';
    if (session.stuck?.kind === 'limit') return 'limit';
    if (session.stuck?.kind === 'sign-in') return 'sign-in';
    return 'manual';
  }

  async function switchAgent(ref: SessionRef, request: SwitchRequest): Promise<Result<'sessions.switchAgent'>> {
    const key = refKey(ref);
    const running = switches.get(key);
    if (running !== undefined) {
      // Двойной клик, два окна, остров и Telegram (6.13): тот же запрос ждёт тот же исход, другой — `busy`.
      if (running.id === request.requestId && running.provider === request.provider) return running.result;
      throw busyError('The session is already continuing on another provider');
    }
    const done = switched.get(request.requestId);
    if (done !== undefined) {
      if (done.key === key && done.provider === request.provider) return done.outcome;
      throw new HostError('conflict', 'this requestId was used for another switch');
    }
    const result = exclusive(ref, () => runSwitch(ref, request));
    switches.set(key, { id: request.requestId, provider: request.provider, result });
    try {
      const outcome = await result;
      switched.set(request.requestId, { key, provider: request.provider, outcome });
      // Память ответов — на повторы одного запроса, а не журнал: старые уходят.
      if (switched.size > SWITCH_RESULTS_KEPT) switched.delete(switched.keys().next().value as string);
      return outcome;
    } finally {
      switches.delete(key);
    }
  }

  /** Шаги 1–9 спеки 5.3 под замком `exclusive` и ключом `launching` на весь срок (6.3). */
  async function runSwitch(ref: SessionRef, request: SwitchRequest): Promise<Result<'sessions.switchAgent'>> {
    const key = refKey(ref);
    // Идущая уборка копии держит замок сессии: замена, что запустила бы агента посреди неё, нашла бы копию без папки.
    await afterSweep(ref);
    const carry = request.carry ?? 'handover';
    const map = await readMap(ref.projectPath, ref.workId);
    const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
    if (session === undefined) {
      throw new HostError('not_found', `session ${ref.sessionId} is not in the map of workspace ${ref.workId}`);
    }
    if (isGuestSession(session)) throw guestUnavailable('The guest agent cannot switch provider or role; create a new guest session');
    refuseFlowSession(session);
    if (session.scheduledAgent === true || (session.origin === 'board' && !isOwnSession(session) && feed.legacyScheduledSession?.(ref, session))) {
      throw new HostError('bad_request', hostText('scheduledSessionSwitch'));
    }
    // Тот же запрос уже удержан согласием на папку Codex: ответ тот же, повторной замены нет. Тот же `requestId` к другому
    // провайдеру — другой запрос (критик A38a m3; сюда доходит, когда память ответов уже забыла запись).
    if (session.switching?.id === request.requestId) {
      if (session.switching.to === request.provider) return { outcome: 'held', carried: carry };
      throw new HostError('conflict', 'this requestId was used for another switch');
    }
    if (session.switching !== null && session.switching !== undefined) {
      throw busyError('The session is already continuing on another provider');
    }
    const choice = await resolveModelChoice(request.provider, request.model ?? undefined, request.effort ?? undefined);
    const target = {
      provider: request.provider,
      ...(request.model === undefined ? {} : { model: request.model === null ? null : (choice.model ?? null) }),
      ...(request.effort === undefined ? {} : { effort: request.effort === null ? null : ((choice.effort as EffortLevel | undefined) ?? null) }),
    };
    const blockers = switchBlockers(map, ref.sessionId, target);
    if (blockers.length > 0) throw new HostError('conflict', blockers.join('; '));
    // Готовность цели — до любых изменений: отказ не трогает прежнего агента.
    const entry = await readyProvider(request.provider);
    const registry = await loadProviders();
    // Продолжение разговора — только между аккаунтами Anthropic (5.4): иначе отказ, тоже до любых изменений.
    if (carry === 'transcript' && !(isClaudeAccount(session.provider, Object.hasOwn(registry, session.provider) ? registry[session.provider] : undefined) && isClaudeAccount(entry.id, entry))) {
      throw new HostError('bad_request', 'The conversation can be continued only between Claude accounts: use the handover summary');
    }
    // Роль решается до любых изменений: роль прежнего семейства на цели не запускается (`--agent` или `-c agents` у
    // чужого CLI), и сессия осталась бы без старта. Отказ роли поглощается (`roleForProvider` ловит только его),
    // любая другая ошибка обрывает замену, пока карта не тронута. Смена роли сверяется с тем, что видел человек
    // (спека 2026-11-12, 2.3): потеря read-only без подтверждения и устаревшее подтверждение — отказ до записи `switching`.
    const previousRole = sessionRole(session);
    const { change: roleChange, catalog: roleCatalog } = await roleChangeAt(roleCwd(ref, session), entry, previousRole);
    if (roleChange !== null) {
      const ack = request.roleChange;
      if (ack !== undefined && (ack.from !== roleChange.from || ack.to !== roleChange.to)) {
        throw new HostError('conflict', hostText('roleAckStale', { change: roleChange.text }));
      }
      if (ack === undefined && roleChange.readOnlyLost) {
        throw new HostError('conflict', hostText('roleAckRequired', { change: roleChange.text }));
      }
    }
    const roleChanged = roleChange !== null;
    const switchRole = roleChange === null ? previousRole : roleAfter(roleChange);
    // Свежая запись перед проверками занятости: за пробу версии CLI лимит мог сброситься, и будильник вернул агента
    // к работе — по старому снимку его погасили бы посреди хода без `force`.
    const current = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
    if (current === undefined) throw new HostError('not_found', `session ${ref.sessionId} is gone`);
    // От этой проверки до `launching.add` — ни одного `await`: иначе подъём письмом успел бы занять ключ, а `finally`
    // замены снял бы чужой.
    if (current.switching !== null && current.switching !== undefined) {
      throw busyError('The session is already continuing on another provider');
    }
    if (launching.has(key) || closing.has(key) || sweeping.has(key)) throw busyError('The session is starting; try again in a moment');
    // Причина — по снимку до остановки: выход процесса и `endBySwitch` снимают `stuck`.
    const reason = switchReason(current, registry);

    // Живой агент: только у приглашения, без фоновых задач и черновика — как у `setModel`. Застрявший в лимите или
    // на входе ход не продолжит и так. Процесс не от хоста гасить нечем — только с `force`.
    const live = pty.get(ref);
    const stuck = current.stuck?.kind === 'limit' || current.stuck?.kind === 'sign-in';
    if (live !== undefined && request.force !== true && !stuck) {
      const state = activity.get(ref);
      if (!atPrompt(state)) throw busyError('Wait until the agent is idle or stop it first');
      if (state?.activity.tasks.some((task) => task.background) === true) {
        throw busyError('Wait until background tasks finish');
      }
      if (live.hasDraft()) throw busyError('The input field has unsent text; send or clear it first');
    }
    if (live === undefined && current.lifecycle === 'active' && request.force !== true) {
      throw busyError('The agent runs outside Parley: stop it first or continue with force');
    }

    const since = new Date().toISOString();
    launching.add(key);
    let applied = false;
    try {
      await updateMap(ref.projectPath, ref.workId, (current) => {
        const record = current.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (record !== undefined) record.switching = { id: request.requestId, to: request.provider, since };
      });
      if (live !== undefined) await stop(ref);
      if (pty.get(ref) !== undefined) throw new HostError('internal', 'the previous agent did not stop');
      await feed.takeover?.stuck?.endBySwitch(ref);

      // Карта после выхода процесса: итоговые метрики и разговор прежнего агента — для пакета и снимка расхода.
      const stopped = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
      if (stopped === undefined) throw new HostError('not_found', `session ${ref.sessionId} is gone`);
      const endedAt = new Date().toISOString();
      const previousLabel = labelOf(registry, stopped.provider);
      const targetLabel = providerLabel(entry);
      // Пакет — после остановки (транскрипт и рабочая копия в конечном виде) и до `applyAgentSwitch` (он сбрасывает
      // разговор, и хвоста не было бы). Сбой пакета замену не останавливает: бриф уйдёт всё равно.
      let handover = '';
      try {
        handover = (
          await handoverOf(
            ref,
            {
              provider: stopped.provider,
              providerLabel: previousLabel,
              model: stopped.model ?? null,
              reason,
              endedAt,
              resetsAt: stopped.stuck?.resetsAt ?? current.stuck?.resetsAt ?? null,
            },
            { providerLabel: targetLabel, model: target.model ?? null },
          )
        ).text;
      } catch (error) {
        host.log.warn('пакет передачи не собрался — новый агент стартует по брифу', { ref, error: String(error) });
      }
      // Перенос разговора (5.4.1): копия транскрипта в папку цели — до замены в карте, пока id прежнего разговора на
      // месте. Сбой или транскрипта нет — откат к пакету передачи, сессия не теряется.
      let transcript: CarriedTranscript | null = null;
      if (carry === 'transcript' && stopped.providerSessionId !== null) {
        try {
          transcript = await copyTranscript(stopped.provider, request.provider, stopped.providerSessionId);
        } catch (error) {
          host.log.warn('транскрипт не скопировался — замена с пакетом передачи', { ref, error: String(error) });
        }
      }
      const usage = await segmentUsage(stopped, endedAt);
      const binding: AgentBinding = {
        provider: stopped.provider,
        model: stopped.model ?? null,
        effort: stopped.effort ?? null,
        providerSessionId: stopped.providerSessionId,
        startedAt: stopped.previousAgents?.at(-1)?.endedAt ?? stopped.startedAt,
        endedAt,
        reason,
        requestedBy: request.by ?? 'human',
        carried: transcript === null ? 'handover' : 'transcript',
        ...(usage === undefined ? {} : { usage }),
        costUsd: await segmentCost(stopped, endedAt),
      };
      await feed.freezeHistoryForSwitch?.(ref, stopped, endedAt).catch(error => {
        host.log.warn('previous conversation could not be preserved before switching', { sessionId: ref.sessionId, error: String(error) });
      });
      await updateMap(ref.projectPath, ref.workId, (current, letters) => {
        const fresh = current.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (fresh?.switching?.id !== request.requestId) throw new HostError('conflict', 'the switch was cancelled');
        current.sessions = applyAgentSwitch(current, ref.sessionId, roleChanged ? { ...target, role: switchRole } : target, binding, randomUUID()).sessions;
        const moved = current.sessions.find(item => item.id === ref.sessionId);
        if (moved !== undefined) delete moved.grokBinding;
        const line = switchLine(ref.sessionId, targetLabel, target.model ?? null, previousLabel, reason);
        for (const room of roomsOfSession(current, ref.sessionId)) addSystemMessage(current, letters, room.id, line, endedAt);
      });
      applied = true;
      pendingHandovers.set(key, handover);
      if (roleChange !== null) roleChangeNotice(ref, roleChange, roleCatalog, targetLabel);

      const by = request.by ?? 'human';
      // Форка не будет: копия в папке цели убирается, привязка помечается пакетом передачи (5.4.1).
      const dropFork = async (copied: CarriedTranscript): Promise<void> => {
        await discardCopy(copied).catch((cleanup: unknown) => {
          host.log.warn('копия транскрипта не убралась', { ref, error: String(cleanup) });
        });
        await updateMap(ref.projectPath, ref.workId, (current) => {
          const last = current.sessions.find((candidate) => candidate.id === ref.sessionId)?.previousAgents?.at(-1);
          if (last !== undefined) last.carried = 'handover';
        });
      };
      let outcome: LaunchOutcome;
      try {
        if (transcript === null) outcome = await launchHeld(ref, 'launch', { by, handover }, false);
        else {
          try {
            const prompt = transcriptNote(ref.sessionId, targetLabel, previousLabel, reason);
            outcome = await launchHeld(ref, 'resume', { by, forkFrom: transcript.from, prompt }, false);
          } catch (error) {
            // Форк не поднялся: копия убрана, новый агент стартует с пакетом передачи (5.4.1), и ответ это называет.
            host.log.warn('форк разговора не поднялся — запуск с пакетом передачи', { ref, error: String(error) });
            await dropFork(transcript);
            transcript = null;
            outcome = await launchHeld(ref, 'launch', { by, handover }, false);
          }
          // Запуск с форком встал в очередь машины: процесса и форка нет, а запись очереди помнит только вид запуска и `by`,
          // без `forkFrom`. Продолжение поднимет нового агента пакетом передачи (`awaitingAgent`), поэтому копия не нужна,
          // а записи и ответ должны говорить то же.
          if (outcome === 'queued' && transcript !== null) {
            await dropFork(transcript);
            transcript = null;
          }
        }
      } catch (error) {
        // Шаг 9: карта уже с новым провайдером, сессия спит; Resume повторит запуск, обратная замена — тот же метод.
        // Роль решена до записи `switching` и сверяется ещё раз на первом запуске (`launchHeld`, `awaitingAgent`), так что
        // Resume не упрётся в ту же роль; неустранимый отказ будильник доведёт до wake-blocked.
        await dropSwitch(ref, request.requestId);
        host.broadcast('host.notice', {
          kind: 'launch-failed',
          ref,
          text: `${sessionMention(ref.sessionId)} did not start on ${targetLabel}: ${(error as Error).message}. Resume to retry, or continue it on ${previousLabel} again.`,
          at: new Date().toISOString(),
        });
        throw error;
      }
      // `held`: запуск Codex ждёт согласия на папку; `queued`: машине тесно, запуск ждёт слота в очереди. И там и там
      // `switching` остаётся до старта нового агента, снимет его сам запуск (`finishSwitch`).
      heldKinds.delete(refKey(ref));
      return {
        outcome,
        carried: transcript === null ? 'handover' : 'transcript',
        ...(roleChanged ? { role: { from: roleId(previousRole) ?? '', to: roleId(switchRole) } } : {}),
      };
    } catch (error) {
      if (!applied) {
        pendingHandovers.delete(key);
        await dropSwitch(ref, request.requestId);
      }
      throw error;
    } finally {
      launching.delete(key);
    }
  }

  /**
   * Копия транскрипта в папке цели удаляется, как только рядом появился файл форка (5.4.1, п. 1): Claude Code пишет
   * его с первым ходом. Ждём в фоне до `FORK_WAIT_MS`; не дождались или хост перезапущен — копию уберёт
   * `clearStaleSwitches` на следующем старте.
   */
  function watchFork(ref: SessionRef, previous: string, target: string, from: string): void {
    const deadline = Date.now() + FORK_WAIT_MS;
    const check = async (): Promise<void> => {
      const fork = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId)
        ?.providerSessionId;
      if (fork === null || fork === undefined || fork === from) return;
      if (await removeForkCopy(previous, target, from, fork)) return;
      if (Date.now() < deadline) setTimeout(() => void check().catch(() => {}), FORK_POLL_MS).unref?.();
    };
    setTimeout(() => void check().catch((error: unknown) => {
      host.log.warn('копия транскрипта после форка не убралась', { ref, error: String(error) });
    }), FORK_POLL_MS).unref?.();
  }

  /** Запас лимита аккаунта: 100 минус наибольшая занятость окон; лимитов нет — ниже любого известного. */
  const headroom = (limits: ProviderLimits | null): number =>
    limits === null ? -1 : 100 - Math.max(limits.fiveHour?.usedPercent ?? 0, limits.week?.usedPercent ?? 0);

  async function roleChangeFor(ref: SessionRef, provider: string): Promise<RoleChange | null> {
    const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
    if (session === undefined) return null;
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    if (entry === undefined) return null;
    return (await roleChangeAt(roleCwd(ref, session), entry, sessionRole(session))).change;
  }

  async function switchOptions(ref: SessionRef): Promise<Result<'sessions.switchOptions'>> {
    const map = await readMap(ref.projectPath, ref.workId);
    const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
    if (session === undefined) {
      throw new HostError('not_found', `session ${ref.sessionId} is not in the map of workspace ${ref.workId}`);
    }
    const registry = await loadProviders();
    const currentEntry = Object.hasOwn(registry, session.provider) ? registry[session.provider] : undefined;
    const reason = currentEntry === undefined
      ? 'provider-missing'
      : session.stuck?.kind === 'limit' || session.stuck?.kind === 'sign-in'
        ? session.stuck.kind
        : null;

    const readiness = async (entry: ProviderEntry): Promise<{ needs: string | null }> => {
      try {
        const state = await providerReadiness(entry, {
          ...(providerVersions === undefined ? {} : { probeVersion: (command) => providerVersions.fresh(command) }),
          signedIn: entry.account === undefined ? null : ((await feed.signedIn?.(entry.id)) ?? null),
        });
        return { needs: state.needs ?? (state.error === null ? null : 'error') };
      } catch {
        return { needs: 'error' };
      }
    };
    const limitsOf = (id: string): ProviderLimits | null => feed.takeover?.limits?.(id) ?? null;
    // Смена роли на каждой цели (спека 2026-11-12, 2.4): каталог читается один раз на вызов; цель, чью запись не
    // прочитать, — `null`.
    const role = sessionRole(session);
    const cwd = roleCwd(ref, session);
    let catalog: RoleCatalog | undefined;
    try {
      catalog = role !== null && feed.roleCatalog ? await feed.roleCatalog(cwd) : undefined;
    } catch (error) {
      host.log.warn('каталог ролей для замены агента не прочитался', { ref, error: String(error) });
    }
    const roleChangeOf = async (entry: ProviderEntry): Promise<RoleChange | null> => {
      if (role === null) return null;
      try {
        return await roleChangeOnSwitch(cwd, entry, providerLabel(entry), role, catalog, host.locale?.());
      } catch {
        return null;
      }
    };

    const targets: Result<'sessions.switchOptions'>['targets'] = [];
    for (const entry of Object.values(registry)) {
      if (entry.id === session.provider) continue;
      const { needs } = await readiness(entry);
      targets.push({
        id: entry.id,
        label: providerLabel(entry),
        family: entry.family ?? null,
        available: needs === null,
        needs,
        limits: limitsOf(entry.id),
        transcript: isClaudeAccount(session.provider, currentEntry) && isClaudeAccount(entry.id, entry),
        roleChange: await roleChangeOf(entry),
      });
    }

    // Подсказка (6.10): вошедший аккаунт того же семейства с наибольшим запасом, иначе готовый другого семейства.
    let alternatives: readonly LimitAlternative[] = [];
    if (currentEntry !== undefined && feed.takeover?.alternatives !== undefined) {
      try {
        alternatives = await feed.takeover.alternatives(session.provider);
      } catch (error) {
        host.log.warn('альтернативы для замены агента не собрались', { ref, error: String(error) });
      }
    }
    const ready = new Set(targets.filter((target) => target.available).map((target) => target.id));
    const same = alternatives.filter((alternative) => ready.has(alternative.id));
    const best = [...same].sort((a, b) => headroom(b.limits) - headroom(a.limits))[0];
    const family = currentEntry === undefined ? null : providerFamily(currentEntry);
    const familyOfTarget = (id: string): ProviderFamily | null => providerFamily(registry[id] ?? id);
    const other = targets.find((target) => target.available && (family === null || familyOfTarget(target.id) !== family));
    const suggested = best?.id ?? other?.id ?? null;

    const rooms = map.rooms.filter((room) => room.members.includes(session.id));
    let unread = 0;
    try {
      unread = unreadLetters(ref.projectPath, ref.workId, session.id).length;
    } catch (error) {
      host.log.warn('непрочитанное для замены агента не прочиталось', { ref, error: String(error) });
    }
    return {
      current: { provider: session.provider, available: reason === null && currentEntry !== undefined, reason },
      targets,
      suggested,
      keeps: {
        rooms: rooms.length,
        leads: rooms.filter((room) => liveLead(map, room) === session.id).map((room) => room.id),
        owns: map.rooms.filter((room) => room.ownerId === session.id).map((room) => room.id),
        // Дети — и записанные родителем, и заведённые этой сессией через `create_session` (`createdBy`).
        children: map.sessions.filter(
          (child) => child.id !== session.id && (child.parent === session.id || child.createdBy === session.id) && child.lifecycle !== 'closed',
        ).length,
        unread,
        worktree: session.worktree?.branch ?? null,
      },
      // Цель ещё не выбрана: проверки по самой сессии, без «та же цель».
      blockers: switchBlockers(map, session.id, { provider: '' }),
    };
  }

  /**
   * `switching` в карте пережил прежний хост: замена в его памяти оборвалась. Снимается у всех: сессия спит. Прежний
   * агент уже заменён — следующий запуск (Resume, письмо, согласие на папку Codex) поднимет нового с пакетом.
   */
  async function clearStaleSwitches(): Promise<void> {
    let registry: Record<string, ProviderEntry> = {};
    try {
      registry = await loadProviders();
    } catch (error) {
      host.log.warn('реестр провайдеров не прочитался для оборванных замен', { error: String(error) });
    }
    for (const entry of works.snapshot().entries) {
      for (const session of entry.map.sessions) {
        // Копия транскрипта, которую прежний хост не успел убрать после форка (5.4.1): форк уже есть — копия лишняя.
        const last = session.previousAgents?.at(-1);
        if (last?.carried === 'transcript' && last.providerSessionId !== null && session.providerSessionId !== null &&
          session.providerSessionId !== last.providerSessionId) {
          await removeForkCopy(last.provider, session.provider, last.providerSessionId, session.providerSessionId).catch((error: unknown) => {
            host.log.warn('копия транскрипта после форка не убралась', { sessionId: session.id, error: String(error) });
          });
        }
        if (session.switching === null || session.switching === undefined) continue;
        const ref: SessionRef = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id };
        if (switches.has(refKey(ref))) continue;
        const stale = session.switching.id;
        await dropSwitch(ref, stale);
        host.log.warn('замена агента оборвалась вместе с прежним хостом — switching снят', { ref, to: session.switching.to });
        if (awaitingAgent(session)) {
          host.broadcast('host.notice', {
            kind: 'launch-failed',
            ref,
            text: `${sessionMention(session.id)} did not finish continuing on ${labelOf(registry, session.provider)}: Resume starts it.`,
            at: new Date().toISOString(),
          });
        }
      }
    }
  }

  /** Закрытая сессия больше не держит задачи. Сбой не отменяет закрытие: то же повторит тик диспетчера. */
  const freeTasks = (): Promise<void> => releaseEndedRuns(workDb()).catch((error: unknown) => {
    host.log.warn('releasing the tasks of closed sessions failed', { error: String(error) });
  });

  async function close(ref: SessionRef, by?: 'human'): Promise<void> {
    const current = (await readMap(ref.projectPath, ref.workId)).sessions.find(s => s.id === ref.sessionId);
    const guest = findGuestSession(ref);
    const guestStore = guest ? createGuestStore(guest) : undefined;
    let guestCloseToken: string | undefined;
    if (guest) {
      // G26: a finished guest card is closed like an ordinary one; the preserved result and history stay.
      try { guestCloseToken = guestStore!.claimOperation('close'); }
      catch { throw guestUnavailable('Finish and preserve the guest result before closing the session; another lifecycle operation may be in progress'); }
    } else if (current && isGuestSession(current)) throw guestUnavailable('The guest result must remain available for recovery');
    const key = refKey(ref);
    closing.add(key);
    try {
      // Сначала остановка, потом `closed`: выход процесса дописывает в карту код
      // выхода и итоговые метрики, а закрытую сессию `finishExited` не трогает.
      await stop(ref);
      await updateMap(ref.projectPath, ref.workId, (map) => {
        const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (session === undefined) {
          throw new Error(`session ${ref.sessionId} is not in the map of workspace ${ref.workId}`);
        }
        if (session.lifecycle !== 'closed') transitionSession(map, ref.sessionId, 'closed');
      });
      kimiClaims.delete(key);
      await freeTasks();
    } finally {
      closing.delete(key);
      if (guestCloseToken) guestStore!.releaseOperation(guestCloseToken);
    }
    if (by === 'human') await endings?.closedByHuman(ref);
  }

  async function del(ref: SessionRef, force = false): Promise<void> {
    const guest = findGuestSession(ref);
    const current = (await readMap(ref.projectPath, ref.workId)).sessions.find(s => s.id === ref.sessionId);
    if (!guest && current && isGuestSession(current)) throw guestUnavailable('The guest result must remain available for recovery');
    if (current) refuseFlowSession(current);
    if (guest) {
      const result = createGuestStore(guest).state().result;
      if (!['published', 'empty', 'in-place'].includes(result.state) || result.cleanup !== 'done') throw guestUnavailable('Finish and preserve the guest result before deleting the session');
    }
    await afterSweep(ref);
    await stop(ref);
    // Worktree — рабочая копия на диске, а не только запись в карте: грязную
    // без явного согласия теряют молча (спека 8.3), поэтому проверка раньше
    // самого удаления записи.
    const map = await readMap(ref.projectPath, ref.workId).catch(() => null);
    const session = map?.sessions.find((candidate) => candidate.id === ref.sessionId);
    const worktree = session?.worktree;
    const check = needsGitCheck(session, gitWriteGrants.get(refKey(ref)));
    if (worktree !== null && worktree !== undefined && worktree.createdAt !== null) {
      try {
        await discardWorktree(ref.projectPath, worktree, { force });
      } catch (error) {
        if (error instanceof DirtyWorktreeError) throw new HostError('conflict', error.message);
        // Ветка из карты — не ревизия, `.git` worktree подменён: тот же bad_request, что у
        // worktrees.merge/discard.
        if (error instanceof InvalidRevisionError || error instanceof GitStateError) throw gitFailure(error);
        throw error;
      }
    }
    await deleteSession(ref.projectPath, ref.workId, ref.sessionId).catch(error => {
      if (error instanceof Error && error.message === 'guest-result-pending') throw guestUnavailable('Finish and preserve the guest result before deleting the session');
      throw error;
    });
    kimiClaims.delete(refKey(ref));
    await freeTasks();
    if (check) await checkGit(ref);
    gitWriteGrants.delete(refKey(ref));
  }

  /**
   * Сессию закрыл `close_session` агента прямо в карте, а её PTY ещё жив: хост
   * гасит процесс сам — закрытая сессия жить не должна. Так же и всякая живая
   * сессия архивной работы: архив освобождает процессы агентов, сессии засыпают.
   */
  function stopRetired(snapshot: WorksView): void {
    for (const entry of snapshot.entries) {
      const archived = entry.map.work.status === 'archived';
      for (const session of entry.map.sessions) {
        if (!archived && session.lifecycle !== 'closed') continue;
        const ref: SessionRef = {
          projectPath: entry.projectPath,
          workId: entry.map.work.id,
          sessionId: session.id,
        };
        const key = refKey(ref);
        if (pty.get(ref) === undefined || closing.has(key)) continue;
        closing.add(key);
        stop(ref)
          .catch((error: unknown) => {
            host.log.error('остановка закрытой сессии не удалась', { ref, error: String(error) });
          })
          .finally(() => closing.delete(key));
      }
    }
  }

  works.onChange((snapshot) => {
    stopRetired(snapshot);
  });

  /** Та же сессия всё ещё спит — её не подняли и не закрыли с момента сбора. */
  function stillSleeping(ref: SessionRef): boolean {
    const session = works
      .entry(ref.projectPath, ref.workId)
      ?.map.sessions.find((candidate) => candidate.id === ref.sessionId);
    return session?.lifecycle === 'sleeping';
  }

  // A guest start that waits for a decision is refused by the caller and its session removed: the card must not keep the hold.
  async function launchGuest(ref: SessionRef, mode: LaunchMode): Promise<string> {
    const key = refKey(ref);
    guestCreating.add(key);
    try {
      const outcome = await launch(ref, mode);
      if (outcome === 'held') feed.consents?.release?.(ref);
      return outcome;
    } finally { guestCreating.delete(key); }
  }

  return {
    guestAvailability: input => guestAvailability(input, guestChecks),
    createGuest: input => createGuestSession(input, {
      ...guestChecks, stop, waitUntilReady: ref => feed.guestRuntime!.waitUntilReady(ref), reapFailure: ref => ownReapFailures.get(refKey(ref)) ?? null,
      launch: launchGuest,
    }),
    verifyGuest: async ref => { await verifyGuestSession(ref, guestChecks); },
    resumeGuest: ref => resumeGuestSession(ref, {
      ...guestChecks, stop, waitUntilReady: ref => feed.guestRuntime!.waitUntilReady(ref), reapFailure: ref => ownReapFailures.get(refKey(ref)) ?? null,
      launch: launchGuest,
    }),
    // A restart keeps every check of an ordinary launch (unlike a creation); only a held start drops its consent card.
    restartGuest: ref => restartGuestSession(ref, { ...guestChecks, waitUntilReady: ref => feed.guestRuntime!.waitUntilReady(ref), launch: async (ref, mode) => {
      const outcome = await launch(ref, mode);
      if (outcome === 'held') feed.consents?.release?.(ref);
      return outcome;
    } }),
    async stopGuestWriters(ref) {
      const key = refKey(ref);
      const copy = guestCopyPath(ref);
      if (createGuestStore(ref).state().state !== 'closed') throw guestUnavailable('The guest write gate is still open');
      const row = (await readMap(ref.projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId);
      const trustedGuest = row !== undefined && isTrustedGuest(row);
      closing.add(key);
      try {
        if (launching.has(key)) stoppedWhileStarting.add(key);
        await stop(ref);
        if (launching.has(key) || pty.get(ref) !== undefined || ownSandboxRuns.has(key) || feed.guestRuntime?.hasRun?.(ref) === true) throw guestUnavailable('Guest writers are still active');
        // A trusted guest has no sandbox run to reap: stopping its process group above is the whole stop.
        if (!trustedGuest) {
          // Derive the same run label even when a previous capture already removed the attempt.
          const root = await realpath(workPaths(ref.projectPath, ref.workId).dir);
          const attempt = path.join(root, path.relative(workPaths(ref.projectPath, ref.workId).dir, path.dirname(copy)));
          const reaped = await reapOwnSandbox(ownSandboxRunService(ownSandboxRunId(attempt)));
          if (!reaped.ok) { ownReapFailures.set(key, reaped.error); throw guestUnavailable('Guest writers could not be reaped'); }
          ownReapFailures.delete(key);
        }
        if (launching.has(key) || pty.get(ref) !== undefined || feed.guestRuntime?.hasRun?.(ref) === true) throw guestUnavailable('Guest writers are still active');
        // G26: Finish closes the guest card (map marker via the store trigger), not the session lifecycle;
        // the owner closes the card manually, and Resume reopens it from the preserved result.
      } finally { closing.delete(key); }
    },
    grokSetOwner,
    checkWorktreeGit,
    ownReapFailure: (ref) => ownReapFailures.get(refKey(ref)) ?? null,
    ownTokenRun: (ref) => ownTokenRuns.has(refKey(ref)),
    ownRunFault(ref) {
      const run = ownRuns.get(refKey(ref));
      if (run === undefined) return null;
      if (run.fault !== null || pty.get(ref) === undefined) return run.fault;
      if (run.kimi !== undefined) {
        return run.kimi.fault() ?? (!run.kimi.started() && Date.now() - run.startedAt >= OWN_FIRST_TURN_MS ? { kind: 'stalled' } : null);
      }
      if (run.qwen !== undefined) {
        return run.qwen.blocked ? NO_TOOLS : qwenWaitFault(run.tail)
          ?? (!run.qwen.started && Date.now() - run.startedAt >= OWN_FIRST_TURN_MS ? { kind: 'stalled' } : null);
      }
      const turn = activity.ownTurn(ref);
      if (turn === 'none') return Date.now() - run.startedAt >= OWN_FIRST_TURN_MS ? { kind: 'stalled' } : null;
      return turn === 'failed' && signInRefused(run) ? { kind: 'sign-in' } : null;
    },
    ownFirstTurn(ref) {
      const run = ownRuns.get(refKey(ref))?.qwen;
      if (run === undefined) return undefined;
      run.started = true;
      return {
        async before() {
          await run.restoreProject?.().catch((error: unknown) => host.log.warn('the project settings file was not restored in the own copy', { ref, error: String(error) }));
        },
        blocked() { run.blocked = true; },
      };
    },
    kimiControl, setKimiControl: kimiControl, kimiBlocksChat, bindKimiNative, kimiBootstrap,
    kimiUnloadTurnEnd: kimiUnloadRecovery.turnEnd,
    create,
    launch,
    starting: ref => launching.has(refKey(ref)),
    stop,
    close,
    delete: del,
    setChoice,
    exclusive,
    setModel,
    switchOptions,
    roleChangeFor,
    switchAgent,
    clearStaleSwitches,
    live: (ref) => pty.get(ref) !== undefined,
    launchSecrets: (ref) => launchSecrets.get(refKey(ref)) ?? [],
    afterSweep,
    async sweepGuard(ref, run) {
      const key = refKey(ref);
      if (pty.get(ref) !== undefined || launching.has(key) || closing.has(key) || sweeping.has(key)) return null;
      const running = run();
      sweeping.set(key, running);
      try {
        return await running;
      } finally {
        sweeping.delete(key);
      }
    },
    async stopAll() {
      shuttingDown = true;
      const transfers = [...grokTransfers.values()];
      for (const transfer of transfers) transfer.cancelled = true;
      const running = Promise.all(
        pty.list().map((handle) =>
          stop(handle.ref).catch((error: unknown) => {
            host.log.error('остановка сессии на выключении хоста не удалась', {
              ref: handle.ref,
              error: String(error),
            });
          }),
        ),
      );
      await Promise.all([running, feed.grok?.shutdown(), ...transfers.map(transfer => transfer.done), ownStartsEnded()]);
    },
    async collectInterrupted() {
      interruptedRefs = await findInterrupted(works.snapshot().entries, (ref) =>
        openEvents(workPaths(ref.projectPath, ref.workId).events, (sessionId) => {
          const provider = works.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === sessionId)?.provider;
          return provider === undefined ? null : providerFamily(provider);
        })
          .read(ref.sessionId)
          .catch(() => null),
      );
    },
    interrupted: () => interruptedRefs.filter(stillSleeping),
    async resumeInterrupted(refs) {
      for (const ref of refs) {
        // Поднимаем только тех, кто всё ещё спит: закрытую (спека 7.1) и уже
        // поднятую — нет. Карта — свежим чтением: снимок работ мог отстать.
        const map = await readMap(ref.projectPath, ref.workId).catch(() => null);
        const session = map?.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (session?.lifecycle !== 'sleeping') continue;
        await launch(ref, 'resume').catch((error: unknown) => {
          host.log.error('подъём прерванной сессии не удался', { ref, error: String(error) });
        });
      }
      const asked = new Set(refs.map(refKey));
      interruptedRefs = interruptedRefs.filter((ref) => !asked.has(refKey(ref)));
    },
  };
}
