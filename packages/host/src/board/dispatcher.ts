/**
 * Диспетчер доски (план доски, задачи 1.6, 2.3): ожидание после Delegate и старт сессии по роли или комнаты по рецепту.
 *
 * Порядок старта — спека, «Старт»; каждый переход записи — условной записью (`expect: { state }`), поэтому отмена
 * человеком в любой момент выигрывает: шаг старта, проиграв следующую условную запись, убирает за собой сам —
 * закрывает созданную сессию и, если карточка уже взята, возвращает её.
 *
 * Главное правило возврата (Р12): после взятия любой сбой СНАЧАЛА возвращает карточку (только если её `taken` — этот
 * запуск), потом закрывает сессию и лишь потом пишет итог. Не вышло вернуть — запись `returning` с `returnTo`; её
 * доводит тик (задача 1.7). Отказ запуска по расписанию резервирует `returning` до уборки.
 * У задачи в базе порядок обратный (`unwind`): `returning` пишется первым, резерв держится, пока сессия не закрыта, и лишь
 * потом карточка свободна. Обрыв на любом шаге доводит тик следующего хоста, а не новый старт.
 *
 * Пределы (Д10): каждый повтор ссылается на константу из `board-dispatch.ts` —
 * повторы внутри попытки `BOARD_RETRIES_MAX`, попытки `BOARD_ATTEMPTS_MAX` (через `startDecision`), созданий за час
 * `BOARD_STARTS_PER_HOUR` (строка `board_dispatch_starts` на каждый `create`), живых `BOARD_RUNS_ALIVE_MAX`, пауза
 * `BOARD_START_SPACING_MS`, ожидание `BOARD_WAIT_MAX_MS`, ждущих `BOARD_WAITING_MAX`, возвраты `BOARD_RETURN_TRIES_MAX`.
 */

import { isDeepStrictEqual } from 'node:util';
import { parseTaken } from '@parley/core/board-card';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';
import type { ScheduleStore } from '../parley-agents/schedules.js';
import { scheduleFingerprint } from '../parley-agents/schedule-fingerprint.js';
import path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import {
  ALIVE_STATES, BOARD_ATTEMPTS_MAX, BOARD_BUDGET_RECHECK_MS, BOARD_FINISHED_PER_CARD, BOARD_READ_FAILURES_MAX, BOARD_RETRIES_MAX, BOARD_RETURN_TRIES_MAX, BOARD_START_DELAY_MS,
  BOARD_START_SPACING_MS, BOARD_TICK_MS, BOARD_WAIT_MAX_MS, BOARD_WAITING_MAX, BOARD_WAKE_DELAY_MS, catchUp, isRoomArchived, liveLead,
  recipeBrief, recipeKey, recordTag, runVerdict,
  ResourceDeniedError, RoleChoiceError, SharedStateError, TaskStoreError, WorkNotFoundError, aliveRunsList, boardInboxPath, recentCreations, roleFromId, roleId, sessionLabel, sessionRole, startDecision,
  boardCardMessage, isGitRepo, reviewTask, sharedProjectPaths, startText,
  OWN_COPY_MAX_MINUTES, OwnProjectFileError, ownBranch, ownCaptureDetail, ownNeedReason, workPaths,
  TASK_HUMAN, attachedFiles, createTask, dbTaskProject, deliverTaskLetters, moveTask, moveTasks, previewTaskMove, readTask, readTaskProject, releaseEndedRuns, undoTaskMove, undoTaskMoves,
} from '@parley/core';
import type {
  ParsedAgent, BoardItem, CloneWorkspace, DispatchReason, DispatchRow, DispatchState, DispatchTarget, DispatchTrigger, NeedKind,
  ResourceLimits, RunObservation, RunVerdict, NewTaskParts, TaskBulkMove, TaskBulkResult, TaskChange, TaskColumn, TaskCommand, TaskFields, TaskMove, TaskMoveResult, TaskPlace, TaskResult, TaskRun, WorkMap, WorkSession,
} from '@parley/core';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import {
  AGENT_COPIES_DIR, OWN_SECRETS_FILE, OwnCopyError, captureCopy, changedFiles, makeCopy, publishBranch, removeCopy,
} from '../agents-copy/own-copy.js';
import { reapOwnCopies } from '../own-sandbox/run.js';
import type { OwnRunFault } from '../own-sandbox/run-fault.js';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { hostText, storedHostText } from '../host-text.js';
import type { HostText } from '../host-text.js';
import { ScheduledBoardStartRefused, type ScheduledBoardProfile, type SessionsService } from '../sessions/sessions-service.js';
import type { takeCard } from '../backlog/take-card.js';
import type { StartRecipeInput, StartRecipeResult } from '../recipes/start-recipe.js';
import { budgetFits } from './budget.js';
import type { DispatchStore } from './dispatch-store.js';
import { observeRun, runRoomId, runSessionId, summaryHash } from './observe.js';
import type { SessionLive } from '../activity/activity-service.js';

type MovedFrom = 'backlog' | 'in-progress' | 'review';
/** Кому сразу отдать новую задачу: роль, работа и её проект, как у `delegate`. */
export type TaskAgent = { role: string } & Pick<DispatchRow, 'provider' | 'model' | 'workId' | 'workProjectPath' | 'worktree'>;
/** Параметры `tasks.move`; `generation` — поколение хранения, которое прочёл хост. */
export type TaskMoveParams = Pick<TaskCommand, 'projectId' | 'commandId' | 'generation'> & TaskChange & TaskMove & { cancelStart?: string | undefined };

export interface BoardDispatcher {
  /** `from` — карточку только что перенёс человек, из этой колонки: из Backlog — правило In progress, иначе — Review. */
  startRule(cardId: string, projectPath?: string, from?: MovedFrom): Promise<DispatchRow | null>;
  /** Правило колонки после уже записанного хода человека: не бросает — отказ уходит в журнал хоста и уведомление. */
  ruleAfterMove(cardId: string, projectPath: string, from: MovedFrom): Promise<void>;
  /**
   * Перенос задачи из базы человеком. Последствия считаются заново: не те, что он подтвердил, — `task-conflict` без
   * изменений. Выделенный запуск сначала останавливается; не остановился — отказ, карточка и назначение прежние.
   */
  moveTask(params: TaskMoveParams): Promise<TaskMoveResult>;
  /** Отмена такого переноса по ключу его команды. Правило не ставит, а поставленное этим переносом снимает, пока идёт отсчёт. */
  undoMove(params: Pick<TaskCommand, 'projectId' | 'commandId' | 'generation'> & { moveCommandId: string }): Promise<TaskResult>;
  /** Перенос набора одной командой: никого не останавливает и письма не шлёт. Запусков правила больше, чем вмещает очередь, — отказ. */
  moveTasks(command: TaskCommand, moves: readonly TaskBulkMove[], place: TaskPlace & Pick<TaskMove, 'toColumn'>): Promise<TaskBulkResult>;
  undoMoves(command: TaskCommand, moveCommandId: string): Promise<TaskBulkResult>;
  /** Триггер `run`: один живой Run на агента, затем предел ждущих работы. */
  checkAgentRun(workId: string, role: string): void;
  /** Предел ждущих записей работы (BOARD_WAITING_MAX). */
  checkWaiting(workId: string): void;
  delegate(input: {
    cardProjectPath: string; workProjectPath: string; cardId: string; workId: string; target: DispatchTarget;
    provider: string; model: string | null; worktree: boolean; trigger?: DispatchTrigger; prompt?: string;
    scheduleId?: string; beforeInsert?(): void; start?: 'now' | 'countdown';
    /** Старт вызвало перемещение карточки: повтор того же перемещения второй записи не создаёт (проект в базе). */
    onMove?: boolean;
  }): Promise<DispatchRow>;
  /** Новая задача в базе сразу с агентом: задача, резерв и запись — одной транзакцией, старт без отсчёта. Повтор команды второго запуска не даёт. */
  createTask(command: TaskCommand, fields: TaskFields, agent: TaskAgent, parts?: Pick<NewTaskParts, 'id' | 'input'>): Promise<TaskResult>;
  /** waiting, starting и старт на паузе → cancelled. */
  cancel(rowId: string): DispatchRow | null;
  /** waiting: startAt = now. */
  startNow(rowId: string): DispatchRow | null;
  /**
   * failed / expired / cancelled → waiting, startAt = now + BOARD_START_DELAY_MS. У рецепта с отметкой уборки сначала
   * дочищается прошлая попытка; не вышло — `HostError('conflict')`, запись не меняется (S3). Для таймера нужен Run now.
   * Так же и `needs-you: vendor-error` у роли: сначала останавливается её сессия.
   */
  retry(rowId: string): Promise<DispatchRow | null>;
  /** Повторная проверка при фактическом запуске, в том числе после очереди машины. */
  scheduledStartAllowed(ref: SessionRef, profile?: ScheduledBoardProfile): Promise<boolean>;
  /** Отказ отложенного запуска после освобождения блокировки службы сессий. */
  cancelScheduledStart(ref: SessionRef, problem?: HostText): Promise<void>;
  /** needs-you → running, ackAt = now; старт на паузе → starting: сверка на ближайшем тике. */
  keepWaiting(rowId: string): DispatchRow | null;
  /** failed / expired → cancelled. */
  clear(rowId: string): DispatchRow | null;
  cardChanged(cardProjectPath: string, cardId: string): void;
  list(cardProjectPath: string): DispatchRow[];
  onChanged(listener: (cardProjectPath: string, row: DispatchRow) => void): () => void;
  tick(): Promise<void>;
  /** До первого тика (хост зовёт после чтения работ): догонка простоя и разбор `starting` прошлого экземпляра. */
  recover(): Promise<void>;
  /** Признак жизни сессии запуска (активность): только запоминается в памяти, ничего не пишет и запись не завершает. */
  sign(ref: SessionRef, at: number): void;
  /** Ход сессии запуска кончился или она получила отказ вендора: разобрать записи сейчас, а не на минутном шаге. */
  recheck(): void;
  /**
   * `need` в свёртке активности сессии запуска в момент события (задача 11.4): запись агента `own` останавливается и
   * получает `failed` с причиной по виду, не дожидаясь карты (она узнаёт о вопросе только через 120 с). Прочие — ничего.
   */
  need(ref: SessionRef, kind: NeedKind): Promise<void>;
  /** Сессии запусков `running` и `needs-you` — за чьей активностью следить (`wireSigns`). */
  watched(): SessionRef[];
  hasScheduledPromptDispatch(ref: SessionRef): boolean;
  refuseScheduledPrompt(ref: SessionRef, kind: 'approval' | 'question' | 'startup'): boolean;
  failScheduledStartup(ref: SessionRef, problem: HostText): boolean;
  start(): void;
  stop(): void;
}

export interface BoardDispatcherDeps {
  store: DispatchStore;
  rules?: {
    schedules: Pick<ScheduleStore, 'list' | 'get' | 'update' | 'workStatus'>;
    readAgent(stem: string): Promise<ParsedAgent | null>;
    changed(): void;
  };
  sessions: Pick<SessionsService, 'create' | 'launch' | 'close'>;
  take: typeof takeCard;
  readCards(cardProjectPath: string): Promise<BoardItem[]>;
  /** `returnTakenCard` (backlog/take-card.ts): проверка «взята этим запуском» и перенос в Backlog одним шагом; бросок — не вернулась. */
  returnCard(cardProjectPath: string, cardId: string, runRef: string): Promise<boolean>;
  readMap(workProjectPath: string, workId: string): Promise<WorkMap>;
  limits(): Promise<ResourceLimits>;
  roleTitle(workProjectPath: string, role: string): Promise<string | null>;
  /** Модель агента роли `parley:*` для провайдера, когда своей у запуска нет; `null` — по умолчанию провайдера. */
  runModel?(role: string, provider: string, choice: string | null): Promise<string | null>;
  /** Имя агента Parley по `stem` для отказа второму Run; нет — в тексте остаётся `stem`. */
  agentName?(stem: string): string | null;
  /** Этап 2: `RecipeStarter.start` — тот же экземпляр, что у `/agent/recipes`. */
  startRecipe(input: StartRecipeInput): Promise<StartRecipeResult>;
  /** Имя рецепта из каталога хоста (как `recipes.list`); нет такого или он битый — `null`. */
  recipeName(workProjectPath: string, recipeId: string): Promise<string | null>;
  /** Архив комнаты от имени человека, без остановки сессий (`archiveHumanRoom`): уборка старта рецепта. */
  archiveRoom(workProjectPath: string, workId: string, roomId: string): Promise<void>;
  leanAgents(): Promise<boolean>;
  /** `markBoardReview` ядра: сдал `done` без карточки — карточка в Review. */
  markReview(cardProjectPath: string, ids: string[], takenBy: string[]): Promise<unknown>;
  /** Живая активность сессии (`ActivityService.get`). */
  activityOf?(ref: SessionRef): SessionLive | undefined;
  /** Время последнего письма от сессии (`signs.ts`, `lastLetterFrom`). */
  lastLetterFrom?(ref: SessionRef): number | null;
  /** Подъём этой сессии ждёт согласия человека (папка проекта или серверы MCP проекта). */
  heldOf?(ref: SessionRef): boolean;
  /** Текст — `HostText`: подключение (1.8b) переводит его по языку окна, как `refuseLaunch`. */
  notify(notice: { cardId: string; text: HostText }): void;
  /** Агент роли работает в режиме `own` (задача 11.4): старт идёт через отдельную копию проекта. Нет функции — режима нет. */
  ownAgent?(role: string): Promise<boolean>;
  /**
   * Годится ли провайдер режиму `own` (`assertOwnProvider`, задача 12.5) — до создания копии. `bad_request` — запись сразу
   * `failed` с причиной, прочая ошибка — повтор. Нет функции — проверяет только `sessions.create`.
   */
  ownProvider?(provider: string): Promise<void>;
  /** Модуль копии (`agents-copy/own-copy.ts`); тесты подменяют его части. */
  ownCopy?: Partial<OwnCopyIo>;
  /**
   * `SessionsService.ownReapFailure` (задача 12.6b): процессы общей песочницы пережили остановку сессии — причина, иначе
   * `null`. Нет функции — проверки нет.
   */
  ownReapFailure?(ref: SessionRef): string | null;
  /** `SessionsService.ownRunFault` (задача 12.7): сервер не принял вход, CLI вышел сам с ошибкой или не начал работу. */
  ownRunFault?(ref: SessionRef): OwnRunFault | null;
  /** `SessionsService.ownTokenRun` (12.11): запуск шёл с токеном Claude — совет при отказе во входе свой. */
  ownTokenRun?(ref: SessionRef): boolean;
  now?(): number;
  tickMs?: number;
  /** Сколько за один раз ждать остановки сессии (для проверок). */
  stopWaitMs?: number;
  log?(line: string): void;
}

/** Операции копии агента `own`, которые зовёт диспетчер. */
export interface OwnCopyIo {
  make: typeof makeCopy;
  capture: typeof captureCopy;
  publish: typeof publishBranch;
  changedFiles: typeof changedFiles;
  remove: typeof removeCopy;
  /** Добить процессы прошлого хоста в копиях записи (12.6, 12.8). */
  reap: typeof reapOwnCopies;
}

/** Состояния, в которых у записи `own` есть живая копия (Р10, «Уборка»): прочие копии удаляются. */
const OWN_LIVE: ReadonlySet<DispatchState> = new Set<DispatchState>(['starting', 'running', 'needs-you', 'capturing']);
const isOwnRow = (row: Pick<DispatchRow, 'copyPath'>): boolean => row.copyPath !== null;
const OWN_STOP_TEXT = {
  'asked-approval': 'ownAskedApproval', 'asked-question': 'ownAskedQuestion', 'sign-in': 'ownSignIn', limit: 'ownLimit',
  interrupted: 'ownInterrupted',
} as const;

/** Итог неудачного старта: куда перейдёт запись (сразу или через `returning`) и что ещё в неё пишется. */
interface Outcome {
  state: 'waiting' | 'cancelled' | 'failed';
  reason: DispatchReason | null;
  detail?: string | HostText;
  patch?: Partial<DispatchRow>;
  notice?: HostText;
}

/**
 * Что убирает неудачный старт: сессию роли или — у рецепта — всё, что создано ключом попытки (`cleanupKey`;
 * `false` — убрать удалось не всё).
 */
type Release = SessionRef | null | (() => Promise<boolean>);

const HOUR_MS = 60 * 60_000;
/** Процесс не выходит и после SIGKILL — ждать дальше нельзя: на этом ожидании встали бы все карточки. */
const STOP_WAIT_MS = 15_000;
const STUCK_AFTER_MS = 60_000;
/** Длина названия комнаты у функции запуска рецепта (`start-recipe.ts`, TITLE_MAX). */
const ROOM_TITLE_MAX = 120;
/** Отказы бюджета у функции запуска рецепта: запись ждёт, попытка не тратится (спека, «Интерфейс с sg-98»). */
const RECIPE_BUDGET_CODES: ReadonlySet<string> = new Set(['recipe-limit', 'concurrent', 'launches', 'new-sessions', 'messages', 'fanout']);
const DONE_WITHOUT_CARD = 'Reported done without naming the card';
/** Код в `detail` у `needs-you: silent`, когда работу не прочитать (R4): фразу окно берёт своё. */
const WORKSPACE_UNREADABLE = 'workspace-unreadable';
const DETAIL_MAX = 200;
const isScheduledProcessRefusal = (row: DispatchRow | null): boolean =>
  row?.trigger === 'schedule' && (
    row.detailText?.key === 'boardScheduledApprovalDenied' || row.detailText?.key === 'boardScheduledQuestionDenied'
    || row.detailText?.key === 'boardScheduledStartupTimeout' || row.detailText?.key === 'boardScheduledKimiStartupFailed'
  );
const isScheduledStartRefusal = (row: DispatchRow | null): boolean =>
  row?.trigger === 'schedule' && (
    (row.state === 'returning' && row.returnTo?.state === 'failed' && row.returnTo.reason === 'start-failed') ||
    (row.state === 'failed' && (row.reason === 'start-failed' || row.reason === 'return-failed'))
  );
const isScheduledRefusal = (row: DispatchRow | null): boolean => isScheduledProcessRefusal(row) || isScheduledStartRefusal(row);
const TERMINAL: ReadonlySet<DispatchState> = new Set<DispatchState>(['done', 'failed', 'cancelled', 'expired']);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Работу удалили: её процессы остановило само удаление. */
const isWorkGone = (error: unknown): boolean => error instanceof WorkNotFoundError;
const firstLine = (text: string): string => (text.split('\n').find((line) => line.trim() !== '') ?? '').trim().slice(0, DETAIL_MAX);

/** Отказ `launch` бюджетом работы (задача 1.5): `HostError('conflict')` с `data.code = 'resource-budget'`. */
const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof HostError && error.code === 'conflict' && error.data?.code === 'resource-budget';

/** Взятие проиграно: карточку взяли или убрали, цель уже не живая. */
const isTakeLost = (error: unknown): boolean =>
  (error instanceof SharedStateError && (error.code === 'backlog-conflict' || error.code === 'backlog-invalid')) ||
  (error instanceof HostError && (error.code === 'conflict' || error.code === 'not_found'));

/** Резерв задачи занят другим запуском или карточка уже не свободна — словами доски и со ссылкой на владельца. */
const asCardBusy = (error: unknown): unknown => (error instanceof TaskStoreError && error.code === 'task-conflict'
  ? new HostError('conflict', hostText('boardCardBusy'), error.owner === undefined ? undefined : { owner: error.owner }) : error);

/** Старт на паузе: сессия могла появиться, но подтвердить это или исключить пока нельзя. Только у задач в базе. */
const isPausedStart = (row: DispatchRow): boolean => row.state === 'needs-you' && row.runRef === null;

/**
 * Общий путь проекта, как у доски (`sharedProjectPath` снимка): worktree и основная копия — один проект. Путь, чей контекст не
 * определяется, остаётся собой.
 */
export async function projectKey(projectPath: string): Promise<string> {
  try {
    return (await sharedProjectPaths(projectPath)).context.projectPath;
  } catch {
    return projectPath;
  }
}

function isInbox(projectPath: string): boolean {
  const inbox = boardInboxPath();
  if (path.resolve(projectPath) === path.resolve(inbox)) return true;
  try {
    return realpathSync(inbox) === projectPath;
  } catch {
    return false;
  }
}

/** `Card <id> stopped: <text>.` на обоих языках: вложенный текст переводится тем же языком. */
const stopText = (cardId: string, text: HostText): HostText => ({
  english: hostText('boardStopped', { card: cardId, text: text.english }).english,
  in: (locale) => hostText('boardStopped', { card: cardId, text: text.in(locale) }).in(locale),
});
const failedAfterTries = (cause: HostText): HostText => ({
  english: hostText('boardFailedAfterTries', { max: BOARD_RETRIES_MAX, cause: cause.english }).english,
  in: (locale) => hostText('boardFailedAfterTries', { max: BOARD_RETRIES_MAX, cause: cause.in(locale) }).in(locale),
});
const startFailed = (cause: HostText): HostText => ({
  english: hostText('boardStartFailed', { cause: cause.english }).english,
  in: (locale) => hostText('boardStartFailed', { cause: cause.in(locale) }).in(locale),
});
const captureFailed = (cause: HostText): HostText => ({
  english: hostText('ownCaptureFailed', { cause: cause.english }).english,
  in: (locale) => hostText('ownCaptureFailed', { cause: cause.in(locale) }).in(locale),
});
const ruleFailed = (cardId: string, cause: HostText): HostText => ({
  english: hostText('boardRuleFailed', { card: cardId, cause: cause.english }).english,
  in: (locale) => hostText('boardRuleFailed', { card: cardId, cause: cause.in(locale) }).in(locale),
});
/** Причина из внешней ошибки — строка как есть, без перевода. */
const plain = (text: string): HostText => hostText('boardCause', { cause: text });

/**
 * Причина сбоя для карточки и уведомления: собственный текст Parley, если он у ошибки есть, иначе первая строка её
 * сообщения как есть — это слова CLI, git или системы. Английская фраза Parley без перевода ключа не получает: карточка
 * на другом языке покажет вместо неё общую фразу.
 */
function causeOf(error: unknown, fallback: HostText): HostText {
  const line = firstLine(message(error));
  if (error instanceof HostError || error instanceof OwnCopyError) return error.display ?? { english: line, in: () => line };
  return line === '' ? fallback : plain(line);
}

/** Поля записи о причине: английская строка и ключ для перевода. Код или чужая строка (`string`) ключа не имеет. */
const detailFields = (detail: string | HostText): Pick<DispatchRow, 'detail' | 'detailText'> =>
  typeof detail === 'string' ? { detail, detailText: null } : { detail: firstLine(detail.english), detailText: detail.stored ?? null };

/** Код отказа роли → фраза для человека: сам код (`role-permissions-unavailable`) ему ничего не говорит. */
const ROLE_REFUSAL = {
  'role-missing': 'roleRefusedMissing',
  'role-provider-mismatch': 'roleRefusedProvider',
  'role-permissions-unavailable': 'roleRefusedPermissions',
  'role-context-unverified': 'roleRefusedContext',
} as const satisfies Record<RoleChoiceError['code'], string>;

/** Решение 12: метка записи рецепта — название комнаты; режется имя рецепта, хвост `· <запись>-<попытка>` цел. */
function recipeLabel(cardId: string, name: string, rowId: string, attempt: number): string {
  const label = sessionLabel(cardId, name, rowId, attempt);
  if (label.length <= ROOM_TITLE_MAX) return label;
  const tail = ` · ${rowId}-${attempt}`;
  return `${label.slice(0, ROOM_TITLE_MAX - tail.length).trimEnd()}${tail}`;
}

/** `stored` — карточка в базе: свободна ли она, решает резерв (`enqueue`, `isCurrent`), а не её снимок. */
function canStartOn(trigger: DispatchTrigger, card: BoardItem | undefined, stored: boolean): card is BoardItem {
  if (trigger === 'rule:review') return card?.state === 'review';
  return stored ? card?.state === 'backlog' || card?.state === 'in-progress' : card?.state === 'backlog' && card.taken === undefined;
}
const isStored = (row: Pick<DispatchRow, 'taskRunId'>): boolean => row.taskRunId != null;

/** Взятие карточки из базы: резерв записи и ключ, общий для всех повторов этого взятия. */
const storedTake = (row: DispatchRow) => (row.taskRunId == null ? {}
  : { queuedRunId: row.taskRunId, commandId: `take:${row.id}:${row.attempts}:${row.runRef}` });

/** Чем кончается первая строка задания сессии этой попытки (`startText`, правило колонки). */
const startSuffix = (row: DispatchRow): string => {
  const tag = recordTag(row.id, row.attempts);
  return row.trigger === 'rule:review' || row.trigger === 'rule:in-progress'
    ? `Started by a column rule (${tag}).`
    : ` (attempt ${row.attempts} of ${BOARD_ATTEMPTS_MAX}, ${tag}).`;
};

/** Приложенные файлы идут первыми: длинное описание в тексте запуска обрезается с конца. */
const cardText = (row: Pick<DispatchRow, 'cardId' | 'cardProjectPath'>, card: BoardItem) => {
  const files = attachedFiles(card.details).map((file) => `@"${file}"`);
  const rest = files.reduce((text, file) => text.replaceAll(file, ''), card.details).trim();
  return { id: row.cardId, title: card.title, details: files.length === 0 ? card.details : `Attached files: ${files.join(' ')}\n\n${rest}`, project: path.basename(row.cardProjectPath) };
};
/** Поля записи, которая ещё не начинала старт. */
const unstarted = {
  state: 'waiting', reason: null, detail: '', attempts: 0, retries: 0, returnTo: null, returnTries: 0, seenResult: null, seenSummaryHash: null,
  label: null, runRef: null, lastSeenAt: null, ackAt: null, doneAt: null,
} as const;

export function createBoardDispatcher(deps: BoardDispatcherDeps): BoardDispatcher {
  const { store, sessions } = deps;
  const now = deps.now ?? Date.now;
  const tickMs = deps.tickMs ?? BOARD_TICK_MS;
  const log = deps.log ?? (() => undefined);
  const listeners = new Set<(cardProjectPath: string, row: DispatchRow) => void>();
  const iso = (ms: number = now()): string => new Date(ms).toISOString();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let stopped = false;
  let ticking = false;
  /** Когда таймер должен сработать и с какой задержкой его ставили (R3: сон — опоздание таймера, а не длина тика). */
  let armedFor = 0;
  let armedDelay = 0;
  let afterSleep = false;
  let sleepFrom = 0;
  /** Разрыв, который догоняет следующий тик (сон машины); этот тик ничего не стартует (Review Focus 5). */
  let pendingGap: { from: number; to: number } | null = null;
  /** Тик сразу после `recover()` тоже ничего не стартует — кроме записей, которым человек сказал «сейчас» (`asked`). */
  let holdStarts = false;
  /** Записи с явным «сейчас» (`start: 'now'`, Start now) с прошлого разбора сроков: их не держит `holdStarts`. */
  let asked = new Set<string>();
  /** Просьба «сейчас» пришла во время тика: следующий тик — сразу, а не через `tickMs`. */
  let wakeSoon = false;
  /** Когда кончится пауза между стартами, из-за которой на этом тике кто-то ждёт. */
  let spacingEnds: number | null = null;
  /** Записи, начатые или поднятые этим экземпляром хоста: `recover()` их не трогает. */
  const own = new Set<string>();
  /** `starting` прошлого экземпляра, чью работу не удалось прочитать при `recover()`: тик повторяет до BOARD_READ_FAILURES_MAX. */
  const orphans = new Map<string, number>();
  /** Подряд неудачных чтений по работе (в памяти, не в таблице); на BOARD_READ_FAILURES_MAX — `needs-you: silent`. */
  const readFailures = new Map<string, number>();
  /** Последний признак жизни по сессии запуска (`sign`). */
  const signs = new Map<string, number>();
  /** Участники комнаты запуска по записи — с последнего тика, где карта прочиталась (`watched()` карту не читает). */
  const roomRefs = new Map<string, SessionRef[]>();
  const copyIo: OwnCopyIo = {
    make: makeCopy, capture: captureCopy, publish: publishBranch, changedFiles, remove: removeCopy, reap: reapOwnCopies, ...deps.ownCopy,
  };
  /** Записи `own`, которые сейчас останавливаются, захватываются или убираются: второй шаг той же записи ждёт. */
  const ownBusy = new Set<string>();
  /**
   * Попытки (`attemptKey`), чьи процессы песочницы пережили добивание после перезапуска хоста: причина. Захватывать копию
   * такой попытки нельзя, и её номер (а с ним и папка) больше не используется. У следующей попытки — своя папка.
   */
  const ownSurvivors = new Map<string, string>();
  const attemptKey = (id: string, attempt: number): string => `${id}/${attempt}`;
  /** Записи `own`, чью сессию не удалось остановить или копию удалить: тик повторяет уборку. */
  const ownLeftovers = new Set<string>();
  const refusing = new Set<string>();

  function changed(row: DispatchRow): void {
    for (const listener of listeners) {
      try {
        listener(row.cardProjectPath, row);
      } catch (error) {
        log(`board dispatcher: a change listener failed: ${message(error)}`);
      }
    }
  }

  /** Запись с оповещением окна; `expect` — условная запись, `null` — состояние уже другое и ничего не записано. */
  function write(id: string, patch: Partial<DispatchRow>, expect?: { state: DispatchState }): DispatchRow | null {
    // C7: каждое итоговое состояние ставит `doneAt` здесь, а не у каждого вызова.
    const full = patch.state !== undefined && TERMINAL.has(patch.state) && patch.doneAt === undefined ? { ...patch, doneAt: iso() } : patch;
    const row = store.update(id, full, expect);
    if (row !== null) changed(row);
    // Место освободилось: ждущие карточки не ждут минутного шага.
    if (row !== null && patch.state !== undefined && TERMINAL.has(patch.state) && store.listByState(['waiting']).length > 0) recheck();
    return row;
  }

  /** Решение 3 ведущего: строка не того состояния или с незнакомой целью не стартует, а гасится, чтобы не держать карточку. */
  function sane(row: DispatchRow, states: readonly DispatchState[]): boolean {
    const target = row.target;
    const known = target.kind === 'role' ? target.role !== '' : target.kind === 'recipe' && target.recipeId !== '';
    if (states.includes(row.state) && known) return true;
    write(row.id, { state: 'cancelled', reason: 'start-failed' });
    log(`board dispatcher: record ${row.id} is unreadable or has an unknown target; cancelled`);
    return false;
  }

  async function closeQuiet(ref: SessionRef): Promise<void> {
    try {
      await sessions.close(ref);
    } catch (error) {
      log(`board dispatcher: could not close ${ref.workId}/${ref.sessionId}: ${message(error)}`);
    }
  }

  /**
   * Возврат карточки (Р12): двигается, только если её `taken` — этот запуск. Карточки нет, она уже не у запуска или
   * закрыта — возвращать нечего (`true`). Чтение или перенос упали — `false`: запись уйдёт в `returning`.
   */
  async function returnCard(row: DispatchRow): Promise<boolean> {
    if (row.trigger === 'rule:review' || row.runRef === null) return true;
    try {
      if (row.taskRunId != null) {
        await store.returnTask(row);
        return true;
      }
      return await deps.returnCard(row.cardProjectPath, row.cardId, row.runRef);
    } catch (error) {
      log(`board dispatcher: could not return card ${row.cardId} of ${row.id}: ${message(error)}`);
      return false;
    }
  }


  /** Сдал без карточки: в Review её переводит диспетчер. */
  const markReview = async (row: DispatchRow): Promise<unknown> => (isStored(row) ? store.submitTask(row)
    : deps.markReview(row.cardProjectPath, [row.cardId], row.runRef === null ? [] : [row.runRef]));

  // ---- копия агента `own` (задача 11.4, Р10) ----

  /** Папка работы — корень копий (`<папка работы>/agent-copies/<запись>/…`). */
  const copyRoot = (row: Pick<DispatchRow, 'workProjectPath' | 'workId'>): string => workPaths(row.workProjectPath, row.workId).dir;
  const recordCopies = (row: Pick<DispatchRow, 'id' | 'workProjectPath' | 'workId'>): string => path.join(copyRoot(row), AGENT_COPIES_DIR, row.id);
  const engineGit = (row: Pick<DispatchRow, 'id' | 'workProjectPath' | 'workId'>): string => path.join(recordCopies(row), 'engine.git');

  /**
   * Остановка сессии записи `own` с ожиданием выхода процесса: `close` ждёт выхода PTY (`pty.stop`, после паузы — SIGKILL) и
   * помечает сессию закрытой — её не продолжают. `false` — остановить не вышло, копию трогать нельзя.
   */
  async function stopDispatchSession(row: DispatchRow): Promise<boolean> {
    const ref = runRefOf(row);
    if (ref === null) return true;
    try {
      await sessions.close(ref);
      return true;
    } catch (error) {
      // Сессию удалили из работы: удаление само останавливает процесс (`sessions.delete` → `stop`), ждать нечего.
      const gone = await deps.readMap(ref.projectPath, ref.workId)
        .then((map) => !map.sessions.some((session) => session.id === ref.sessionId && session.lifecycle !== 'closed'), isWorkGone);
      if (gone) return true;
      log(`board dispatcher: could not stop ${ref.workId}/${ref.sessionId} of ${row.id}: ${message(error)}`);
      return false;
    }
  }

  /** Метка в папке попытки: изменения этой копии собрать не удалось. Рядом с копией, агенту она недоступна. */
  const UNSAVED_FILE = 'unsaved.json';
  type SavedCopy = Pick<DispatchRow, 'id' | 'cardId' | 'attempts' | 'workProjectPath' | 'workId' | 'copyPath' | 'copyBase' | 'startAt'>;

  /** Несобранные копии в папке записи. Папка или метка не читается — ошибка: удалять такую папку нельзя. */
  async function unsavedCopies(record: string): Promise<SavedCopy[]> {
    const missing = (error: unknown): null => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw error;
    };
    const kept: SavedCopy[] = [];
    for (const name of await readdir(record).catch(missing) ?? []) {
      const text = await readFile(path.join(record, name, UNSAVED_FILE), 'utf8').catch(missing);
      if (text !== null) kept.push({ ...JSON.parse(text) as SavedCopy, copyPath: path.join(record, name, 'clone') });
    }
    return kept;
  }

  /** Оставляет копию на диске и говорит человеку, где она. */
  async function keepCopy(row: SavedCopy): Promise<void> {
    const { id, cardId, attempts, workProjectPath, workId, copyBase, startAt } = row;
    ownLeftovers.delete(id);
    await writeFile(path.join(path.dirname(row.copyPath!), UNSAVED_FILE), JSON.stringify({ id, cardId, attempts, workProjectPath, workId, copyBase, startAt }))
      .catch((error: unknown) => log(`board dispatcher: could not mark the kept copy of ${id}: ${message(error)}`));
    deps.notify({ cardId, text: hostText('ownCopyKept', { card: cardId, attempt: attempts, path: row.copyPath! }) });
  }

  /** Секрет в изменениях и подменённая копия — не сбой: такую копию хранить нельзя. */
  const mustDrop = (error: unknown): boolean => error instanceof OwnCopyError && (error.code === 'secret' || error.code === 'copy-replaced');
  const publishUnfinished = (row: SavedCopy) =>
    // Дата попытки, а не захвата: повтор после сбоя соберёт тот же коммит.
    publishCopy(row, `Agent: ${row.cardId} (not handed in)`, new Date(row.startAt));

  /**
   * Удаление копии записи вместе с её `engine.git` — только внутри `<папка работы>/agent-copies/` (`removeCopy`). Пока у
   * другой попытки есть несобранная копия, уходит только своя папка.
   */
  async function dropCopy(row: DispatchRow): Promise<boolean> {
    try {
      const record = recordCopies(row);
      const others = (await unsavedCopies(record)).some((kept) => kept.attempts !== row.attempts);
      await copyIo.remove({ root: copyRoot(row), path: others ? path.join(record, String(row.attempts)) : record });
      ownLeftovers.delete(row.id);
      return true;
    } catch (error) {
      log(`board dispatcher: could not remove the copy of ${row.id}: ${message(error)}`);
      ownLeftovers.add(row.id);
      return false;
    }
  }

  /** Коммит копии попытки и его ветка в проекте. Копия без изменений даёт `commit: null` и ветки не создаёт. */
  async function publishCopy(row: SavedCopy, commitMessage: string, date: Date) {
    const gitDir = engineGit(row);
    if (row.copyPath === null || row.copyBase === null) throw new HostError('internal', hostText('ownNoCopy'));
    const { commit, skippedRepositories: skipped } = await copyIo.capture({ gitDir, clonePath: row.copyPath, base: row.copyBase, message: commitMessage, date });
    if (commit === null) return { commit, skipped, exists: false, branch: null, files: 0 };
    // Секреты запуска общей песочницы (Р12) лежат в папке попытки рядом с копией; у пути этапа 11 файла нет.
    const published = await copyIo.publish({
      projectPath: row.workProjectPath, gitDir, commit, branch: ownBranch(row.cardId, row.attempts), recordId: row.id, attempt: row.attempts,
      secretsFile: path.join(path.dirname(row.copyPath), OWN_SECRETS_FILE),
    });
    const exists = published.status === 'branch-exists';
    return {
      commit, skipped, exists, branch: exists ? published.ref : published.branch,
      files: await copyIo.changedFiles({ gitDir, base: row.copyBase, commit }),
    };
  }

  /** Процессы песочницы этой попытки пережили остановку: причина, иначе `null`. Захватывать такую копию нельзя. */
  function survivors(row: DispatchRow): string | null {
    const ref = runRefOf(row);
    return ownSurvivors.get(attemptKey(row.id, row.attempts)) ?? (ref === null ? null : deps.ownReapFailure?.(ref) ?? null);
  }

  /**
   * Удаление копии остановленной попытки. У задачи в базе несданные изменения сначала уходят в ветку: сдачей это не
   * считается, карточка в Review не попадает. Собрать не вышло — копия остаётся, сбор повторит старт хоста (`sweepCopies`).
   * Последний ответ агента хранит лента сессии.
   */
  async function discardCopy(row: DispatchRow): Promise<void> {
    const current = store.get(row.id);
    if (current !== null && current.taskRunId != null && current.copyPath !== null && current.branch === null && current.state !== 'done') {
      try {
        const survived = survivors(current);
        if (survived !== null) throw new Error(survived);
        const saved = await publishUnfinished(current);
        if (saved.branch !== null) write(row.id, { branch: saved.branch, filesChanged: saved.files });
      } catch (error) {
        log(`board dispatcher: could not save the unfinished changes of ${row.id}: ${message(error)}`);
        if (!mustDrop(error)) {
          await keepCopy(current);
          return;
        }
      }
    }
    await dropCopy(row);
  }

  /** Уборка записи `own` после выхода из живых состояний: остановка, ожидание выхода процесса, затем удаление копии. */
  async function releaseOwn(row: DispatchRow): Promise<void> {
    if (await stopDispatchSession(row)) await discardCopy(row);
    else ownLeftovers.add(row.id);
  }

  /**
   * Выход записи `own` из `running` или `needs-you` без захвата (Р10): остановка и выход процесса, карточка — в Backlog
   * (если её `taken` — этот запуск и `returnTo` не отмена), копия, итог условно от прежнего состояния.
   */
  async function finishOwn(row: DispatchRow, state: 'failed' | 'cancelled', reason: DispatchReason | null, back: boolean, notice?: HostText, detail: string | HostText = ''): Promise<void> {
    if (ownBusy.has(row.id)) return;
    if (back && isStored(row)) {
      await unwind(row, { state, reason, detail, ...(notice === undefined ? {} : { notice }) }, row.state);
      return;
    }
    ownBusy.add(row.id);
    try {
      const stopped = await stopDispatchSession(row);
      const returned = back ? await returnCard(row) : true;
      if (stopped) await discardCopy(row);
      else ownLeftovers.add(row.id);
      const wrote = returned
        ? write(row.id, { state, reason, ...detailFields(detail) }, { state: row.state })
        : write(row.id, { state: 'returning', reason, ...detailFields(detail), returnTo: { state, reason }, returnTries: 1 }, { state: row.state });
      if (wrote !== null && notice !== undefined) deps.notify({ cardId: row.cardId, text: notice });
    } finally {
      ownBusy.delete(row.id);
    }
  }

  /** Остановка записи `own` по причине из Р10: вопрос, вход, лимит, прерывание, предел времени. Карточка — в Backlog. */
  function stopOwn(row: DispatchRow, reason: DispatchReason, line?: string): Promise<void> {
    const ref = reason === 'sign-in' ? runRefOf(row) : null;
    const token = ref !== null && deps.ownTokenRun?.(ref) === true;
    const text = reason === 'time-limit'
      ? hostText('ownTimeLimit', { minutes: OWN_COPY_MAX_MINUTES })
      : token ? hostText('ownTokenRefused')
      : reason === 'limit' && line !== undefined ? hostText('ownLimitLine', { line })
      : reason === 'vendor-error' ? hostText('ownVendorError', { line: line ?? '' })
      : reason in OWN_STOP_TEXT ? hostText(OWN_STOP_TEXT[reason as keyof typeof OWN_STOP_TEXT]) : hostText('boardSessionClosed');
    return finishOwn(row, 'failed', reason, true, stopText(row.cardId, text), reason === 'vendor-error' ? line : line === undefined && !token ? '' : text);
  }

  /** CLI вышел сам, не сдав работу, или не начал её (Codex, 12.7; Kimi, 12.8; Qwen, 12.9): причина — своими словами и строкой ошибки CLI. Повтора нет. */
  function stopFaulty(row: DispatchRow, fault: Exclude<OwnRunFault, { kind: 'sign-in' | 'limit' }>): Promise<void> {
    const text = fault.kind === 'stalled' ? hostText('ownCliStalled') : fault.kind === 'unreported' ? hostText('ownUnreported')
      : fault.kind === 'tools' ? (fault.line === '' ? hostText('ownCliToolsSilent') : hostText('ownCliTools', { line: fault.line }))
      : fault.line === null ? hostText('ownCliExited', { code: fault.code }) : hostText('ownCliExitedLine', { code: fault.code, line: fault.line });
    return finishOwn(row, 'failed', 'start-failed', true, stopText(row.cardId, text), text);
  }

  /**
   * Сдано (`report(done)` или карточка уже в Review): запись → `capturing` с началом захвата (дата коммита) и сообщением
   * коммита в `detail` — повтор после сбоя соберёт тот же коммит, даже если карточку переименуют.
   */
  async function beginCapture(row: DispatchRow, card: BoardItem | undefined): Promise<void> {
    const stem = row.target.kind === 'role' ? row.target.role.replace(/^parley:/, '') : '';
    const name = (stem === '' ? null : deps.agentName?.(stem)) ?? stem;
    const commitMessage = `Agent ${name}: ${card?.title ?? row.cardId}`.replace(/[\r\n]+/g, ' ').slice(0, DETAIL_MAX);
    const capturing = write(row.id, { state: 'capturing', captureAt: iso(), retries: 0, reason: null, detail: commitMessage }, { state: row.state });
    if (capturing !== null) await runCapture(capturing);
  }

  /**
   * Шаг `capturing` (Р10, «Порядок итога»): остановить сессию и дождаться выхода процесса, захватить копию, опубликовать
   * ветку `agent/<карточка>-<попытка>`, карточку — в Review, если сдал без неё, удалить копию, `done`. Сбой — повтор на
   * следующем тике, на BOARD_RETRIES_MAX — `failed: capture-failed` с первой строкой ошибки, карточка в Backlog.
   */
  async function runCapture(row: DispatchRow): Promise<void> {
    if (ownBusy.has(row.id)) return;
    ownBusy.add(row.id);
    try {
      if (!(await stopDispatchSession(row))) {
        await captureTry(row, new HostError('internal', hostText('ownNotStopped')));
        return;
      }
      // Процесс песочницы пережил остановку (12.6b): он мог менять копию и во время захвата — итог без захвата и ветки.
      const survived = survivors(row);
      if (survived !== null) {
        log(`board dispatcher: processes of ${row.id} outlived the stop: ${survived}`);
        await captureTry(row, new HostError('internal', hostText('ownOutlived')), true);
        return;
      }
      let captured: Awaited<ReturnType<typeof publishCopy>>;
      try {
        if (row.captureAt === null) throw new HostError('internal', hostText('ownNoCopy'));
        captured = await publishCopy(row, row.detail || `Agent: ${row.cardId}`, new Date(row.captureAt));
        // Сдал `done` без карточки: в Review её переносит захват — сессия уже остановлена, ждать нечего.
        const card = (await deps.readCards(row.cardProjectPath)).find((item) => item.id === row.cardId);
        if (card?.state === 'in-progress' && row.runRef !== null && card.taken === row.runRef) {
          await markReview(row);
        }
      } catch (error) {
        await captureTry(row, error);
        return;
      }
      // Сначала итог, потом копия: сбой хоста между ними оставит `done` с веткой и копию не-живой записи — её уберёт
      // `ownLeftovers` или `sweepCopies`. В обратном порядке повтор `capturing` упал бы на пустой копии. Копия
      // удаляется и тогда, когда условная запись проиграла: из `capturing` запись уходит только в не-живые состояния,
      // а другой путь, пока запись в `ownBusy`, копию не трогает.
      const { commit, skipped, exists, branch, files } = captured;
      write(row.id, {
        state: 'done', reason: exists ? 'branch-exists' : null, detail: ownCaptureDetail(commit !== null, skipped),
        branch, filesChanged: files, retries: 0,
      }, { state: 'capturing' });
      await dropCopy(row);
    } finally {
      ownBusy.delete(row.id);
    }
  }

  /**
   * Неудачный круг захвата: `retries + 1`; на BOARD_RETRIES_MAX — карточка в Backlog, копия, `failed: capture-failed`.
   * `final` — повтор не поможет: сразу итог.
   */
  async function captureTry(row: DispatchRow, error: unknown, final = false): Promise<void> {
    const text = causeOf(error, hostText('ownCaptureNoCause'));
    const cause = detailFields(text);
    log(`board dispatcher: could not collect the changes of ${row.id}: ${text.english}`);
    // Секрет в ветке (Р12): повтор соберёт тот же коммит — сразу итог, причина на карточке, копия удаляется как обычно.
    // Секрет в ветке и подменённая копия — не сбой, повтор их не исправит: запись падает сразу, причина — на карточке.
    const hopeless = final || mustDrop(error);
    const retries = hopeless ? Math.max(BOARD_RETRIES_MAX, row.retries + 1) : row.retries + 1;
    if (retries < BOARD_RETRIES_MAX) {
      write(row.id, { retries }, { state: 'capturing' });
      return;
    }
    if (isStored(row)) {
      await unwind(row, { state: 'failed', reason: 'capture-failed', detail: text, patch: { retries }, notice: stopText(row.cardId, captureFailed(text)) }, 'capturing');
      return;
    }
    const returned = await returnCard(row);
    await releaseOwn(row);
    const wrote = returned
      ? write(row.id, { state: 'failed', reason: 'capture-failed', ...cause, retries }, { state: 'capturing' })
      : write(row.id, {
        state: 'returning', reason: 'capture-failed', ...cause, retries, returnTo: { state: 'failed', reason: 'capture-failed' }, returnTries: 1,
      }, { state: 'capturing' });
    if (wrote !== null) deps.notify({ cardId: row.cardId, text: stopText(row.cardId, captureFailed(text)) });
  }

  /**
   * Тик записи `own` в `running` или `needs-you` вместо обычного разбора вердикта: она никогда не ждёт человека. Порядок:
   * карточку увели — отмена; сдано — захват; смерть; `need` активности; сон; предел времени; прочие ожидания — остановка.
   */
  async function watchOwn(row: DispatchRow, verdict: RunVerdict, seen: RunObservation, cards: BoardItem[], ref: SessionRef | null, at: number): Promise<void> {
    if (ownBusy.has(row.id)) return;
    if (verdict.kind === 'cancelled') {
      await finishOwn(row, 'cancelled', null, false);
      return;
    }
    if (verdict.kind === 'done' || verdict.kind === 'review-without-card' || seen.session?.result === 'done') {
      await beginCapture(row, cards.find((item) => item.id === row.cardId));
      return;
    }
    if (verdict.kind === 'dead') {
      const text = hostText(verdict.reason === 'room-archived' ? 'boardRoomArchived' : 'boardSessionClosed');
      await finishOwn(row, 'failed', verdict.reason, verdict.returnCard, stopText(row.cardId, text));
      return;
    }
    const fault = ref === null ? null : deps.ownRunFault?.(ref) ?? null;
    if (fault !== null) {
      await (fault.kind === 'sign-in' || fault.kind === 'limit' ? stopOwn(row, fault.kind, fault.kind === 'limit' ? fault.line : undefined) : stopFaulty(row, fault));
      return;
    }
    const need = ref === null ? undefined : deps.activityOf?.(ref)?.activity.need;
    if (need != null) {
      await stopOwn(row, ownNeedReason(need.kind));
      return;
    }
    if (seen.session?.lifecycle === 'sleeping') {
      await stopOwn(row, 'interrupted');
      return;
    }
    const started = Date.parse(row.startAt);
    if (Number.isFinite(started) && at - started >= OWN_COPY_MAX_MINUTES * 60_000) {
      await stopOwn(row, 'time-limit');
      return;
    }
    if (verdict.kind === 'needs-you') await stopOwn(row, verdict.reason === 'cannot-wake' ? 'interrupted' : verdict.reason, verdict.reason === 'vendor-error' ? firstLine(verdict.detail) : undefined);
  }

  /** `capturing` (в том числе прошлого экземпляра хоста): шаг повторяется, пока не дойдёт до итога. */
  async function watchCapturing(): Promise<void> {
    for (const row of store.listByState(['capturing'])) {
      if (stopped) break;
      await runCapture(row);
    }
  }

  /** Уборка, которая не удалась: запись снова живая — копию держит её попытка; иначе остановка и удаление. */
  async function retryLeftovers(): Promise<void> {
    for (const id of [...ownLeftovers]) {
      if (stopped) break;
      const row = store.get(id);
      if (row === null || ownBusy.has(id)) continue;
      if (OWN_LIVE.has(row.state)) {
        ownLeftovers.delete(id);
        continue;
      }
      await releaseOwn(row);
    }
  }

  /** Папка копий записи, найденная при восстановлении. */
  interface FoundCopies { root: string; workId: string; name: string }

  /**
   * Первый шаг восстановления: процессы прошлого хоста в копиях добиваются — до подъёма незапущенных сессий (иначе под
   * добивание попали бы уже свои), до захвата и до удаления. Ответ — найденные папки для `sweepCopies`.
   */
  async function reapCopies(): Promise<FoundCopies[]> {
    const found: FoundCopies[] = [];
    const works = new Map<string, Pick<DispatchRow, 'workProjectPath' | 'workId'>>();
    for (const row of store.listByState([...ALIVE_STATES, 'done', 'failed', 'cancelled', 'expired'])) {
      works.set(`${row.workProjectPath}\u0000${row.workId}`, row);
    }
    for (const work of works.values()) {
      const root = copyRoot(work);
      let names: string[];
      try {
        names = await readdir(path.join(root, AGENT_COPIES_DIR));
      } catch {
        continue;
      }
      for (const name of names) {
        found.push({ root, workId: work.workId, name });
        if (own.has(name)) continue;
        const attempt = store.get(name)?.attempts ?? 0;
        const survived = await copyIo.reap(path.join(root, AGENT_COPIES_DIR, name)).catch(message);
        if (survived !== null) {
          log(`board dispatcher: processes of ${name} outlived the previous host: ${survived}`);
          ownSurvivors.set(attemptKey(name, attempt), survived);
        }
      }
    }
    return found;
  }

  /** Повторный сбор копий прошлых попыток, которые раньше собрать не удалось. `false` — что-то осталось. */
  async function collectKept(root: string, name: string, current: number | null): Promise<boolean> {
    const record = path.join(root, AGENT_COPIES_DIR, name);
    let all = true;
    for (const kept of await unsavedCopies(record)) {
      if (kept.attempts === current) continue;
      try {
        const survived = [...ownSurvivors].find(([key]) => key.startsWith(`${name}/`));
        if (survived !== undefined) throw new Error(survived[1]);
        const { branch } = await publishUnfinished(kept);
        if (branch !== null) deps.notify({ cardId: kept.cardId, text: hostText('ownCopyCollected', { card: kept.cardId, attempt: kept.attempts, branch }) });
      } catch (error) {
        log(`board dispatcher: could not save the kept changes of ${name}: ${message(error)}`);
        if (!mustDrop(error)) {
          all = false;
          await keepCopy(kept);
          continue;
        }
      }
      await copyIo.remove({ root, path: path.dirname(kept.copyPath!) });
    }
    return all;
  }

  /**
   * Последний шаг восстановления (Р10, «Уборка»): копии живых записей `own` остаются, прочие удаляются — и тех записей,
   * которые завершило само восстановление; у записи с сессией она сначала останавливается. Записи нет (вычищена `prune`) —
   * папка удаляется. Несобранные копии прошлых попыток собираются ещё раз и до этого не удаляются.
   */
  async function sweepCopies(found: readonly FoundCopies[]): Promise<void> {
    for (const { root, workId, name } of found) {
      const found = store.get(name);
      const row = found?.workId === workId ? found : null;
      try {
        const collected = await collectKept(root, name, row?.attempts ?? null);
        if (row !== null && (OWN_LIVE.has(row.state) || (row.state === 'returning' && (isStored(row) || isScheduledProcessRefusal(row))))) continue;
        if (row !== null) {
          await releaseOwn(row);
        } else if (collected) {
          await copyIo.remove({ root, path: path.join(root, AGENT_COPIES_DIR, name) });
        }
      } catch (error) {
        log(`board dispatcher: could not remove the leftover copy ${name}: ${message(error)}`);
      }
    }
  }

  /**
   * Уборка неудачного старта в порядке Р12: карточка (если могла быть взята), сессия, состояние. Итог пишется условно
   * от `starting`; проиграл (человек отменил) — запись уже `cancelled`, и если карточку вернуть не вышло, она
   * становится `returning` с `returnTo: cancelled`, а не остаётся отменённой при карточке у закрытой сессии.
   */
  async function settle(row: DispatchRow, release: Release, taken: boolean, input: Outcome, scheduledRefusal = false): Promise<void> {
    // A refusal can arrive before sessions.launch returns. Its path owns cleanup and the final reason.
    if (row.trigger === 'schedule' && isScheduledRefusal(store.get(row.id))) return;
    // Ничего не создано и не взято — откатывать нечего.
    if (isStored(row) && (release !== null || taken)) {
      const current = scheduledRefusal ? store.get(row.id) : null;
      await unwind(row, input, canLaunchScheduled(current) && current.runRef === row.runRef ? current.state : 'starting');
      return;
    }
    const returned = taken ? await returnCard(row) : true;
    if (row.trigger === 'schedule' && isScheduledRefusal(store.get(row.id))) return;
    let out = input;
    let clean = true;
    // Запись `own` этой попытки (путь копии пишется до создания сессии): сессия — с ожиданием выхода, потом копия.
    const ownCopy = store.get(row.id)?.copyPath ?? row.copyPath;
    if (typeof release === 'function') {
      // Рецепт: `retries > 0` у итоговой записи — «после попытки могло остаться созданное» (`sweepLeftovers` дочистит).
      clean = await release();
      out = { ...input, patch: { ...input.patch, retries: clean ? 0 : Math.max(1, input.patch?.retries ?? row.retries) } };
    } else if (ownCopy != null) {
      await releaseOwn({ ...row, copyPath: ownCopy, runRef: release === null ? null : `${release.workId}/${release.sessionId}` });
    } else if (release !== null) {
      await closeQuiet(release);
    }
    const detail = detailFields(out.detail ?? '');
    // Выпуск из очереди машины может совпасть с записью `running` после первого launch.
    const current = scheduledRefusal ? store.get(row.id) : null;
    const expect = current?.runRef === row.runRef && (canLaunchScheduled(current) || (out.state === 'cancelled' && current?.state === 'cancelled'))
      ? current.state : 'starting';
    let wrote: DispatchRow | null;
    if (returned) {
      wrote = write(row.id, { ...out.patch, state: out.state, reason: out.reason, ...detail }, { state: expect });
    } else {
      // Счётчики (`attempts`, `retries`) пишутся сразу: тик возврата (1.7) только переводит состояние в `returnTo`.
      // Повторы возврата ограничены BOARD_RETURN_TRIES_MAX, это первая попытка.
      wrote = write(
        row.id,
        { ...out.patch, state: 'returning', reason: out.reason, ...detail, returnTo: { state: out.state, reason: out.reason }, returnTries: 1 },
        { state: expect },
      );
      if (wrote === null) {
        wrote = write(row.id, { state: 'returning', returnTo: { state: 'cancelled', reason: null }, returnTries: 1 }, { state: 'cancelled' });
      }
      if (wrote === null) {
        // S3: человек успел и отменить, и нажать «Start again» (запись снова `waiting`) — карточку всё равно надо вернуть:
        // `returning` от нынешнего состояния, `returnTo` из него же; счётчики новой жизни записи не трогаются.
        const current = store.get(row.id);
        if (current !== null && current.state !== 'returning' && current.state !== 'starting') {
          const back = current.state === 'waiting' || current.state === 'failed' ? current.state : 'cancelled';
          write(row.id, { state: 'returning', returnTo: { state: back, reason: current.reason }, returnTries: 1 }, { state: current.state });
        }
        if (!clean) markLeftovers(row.id);
        return;
      }
    }
    // S2: итог проиграл действию человека (Cancel), а убрать не вышло — отметка всё равно нужна.
    if (wrote === null && !clean) markLeftovers(row.id);
    if (wrote !== null && out.notice !== undefined) deps.notify({ cardId: row.cardId, text: out.notice });
  }

  /**
   * Откат запуска задачи из базы. Намерение и итог записываются до первого действия: с этого момента запись не стартует, а
   * резерв не отдаётся никому. Дальше `finishReturning` закрывает созданное, возвращает карточку и пишет итог; не вышло или
   * хост упал — повторит тик. Отмена, записавшая `returning` раньше, оставляет свой итог.
   */
  async function unwind(row: DispatchRow, out: Outcome, from: DispatchState): Promise<void> {
    const { attempts, ...patch } = out.patch ?? {};
    const wrote = write(row.id, {
      ...patch, state: 'returning', reason: out.reason, ...detailFields(out.detail ?? ''), returnTries: 0,
      returnTo: { state: out.state, reason: out.reason, ...(attempts === undefined ? {} : { attempts }) },
    }, { state: from });
    // Об отказе старта по расписанию скажет `finishReturning`.
    if (wrote !== null && out.notice !== undefined && !isScheduledStartRefusal(wrote)) deps.notify({ cardId: row.cardId, text: out.notice });
    await finishReturning(row.id);
  }

  /** Закрыто ли всё, что создала попытка записи из базы. Повтор той же попытки рецепта (номер не возвращён) продолжит его комнату сам. */
  async function stopStored(row: DispatchRow): Promise<boolean> {
    if (row.target.kind === 'recipe') return (row.returnTo?.state === 'waiting' && row.returnTo.attempts === undefined) || cleanupKey(row);
    if (row.runRef !== null) return stopDispatchSession(row);
    try {
      // Сессия могла появиться, а ссылка на неё — не записаться.
      for (const session of startedSessions(row, await deps.readMap(row.workProjectPath, row.workId))) {
        await sessions.close({ projectPath: row.workProjectPath, workId: row.workId, sessionId: session.id });
      }
      return true;
    } catch (error) {
      if (isWorkGone(error)) return true;
      log(`board dispatcher: could not stop what ${row.id} has started: ${message(error)}`);
      return false;
    }
  }

  /**
   * Сбой старта: `retries + 1` и новая пауза; на BOARD_RETRIES_MAX — `failed: retries-used`. `detail` итога — код причины
   * (решение 9 ведущего: окно печатает `Failed after 5 tries: <cause>` по коду), пока ждём — первая строка ошибки.
   */
  function retryOutcome(row: DispatchRow, error: unknown, code: 'provider-unavailable' | 'start-failed'): Outcome {
    const retries = row.retries + 1;
    if (error instanceof RoleChoiceError) {
      const why = hostText(ROLE_REFUSAL[error.code]);
      return { state: 'failed', reason: 'start-failed', detail: why, notice: stopText(row.cardId, startFailed(why)) };
    }
    const cause = causeOf(error, hostText('boardStartFailedNoCause'));
    // Файл проекта через две минуты не исправится.
    if (error instanceof HostError && error.cause instanceof OwnProjectFileError) {
      return { state: 'failed', reason: 'start-failed', detail: cause, notice: stopText(row.cardId, startFailed(cause)) };
    }
    if (retries >= BOARD_RETRIES_MAX) {
      return {
        state: 'failed', reason: 'retries-used', detail: code, patch: { retries },
        notice: stopText(row.cardId, failedAfterTries(cause)),
      };
    }
    return { state: 'waiting', reason: code, detail: cause, patch: { retries, startAt: iso(now() + BOARD_START_DELAY_MS) } };
  }

  /**
   * Отказ бюджета при подъёме (N2): `retries + 1`; при первом отказе попытка возвращается (`attempts - 1`), при
   * следующих — нет; на BOARD_RETRIES_MAX — `failed: retries-used`. Каждый круг — один `create`, поэтому на попытку их
   * не больше BOARD_RETRIES_MAX.
   */
  function budgetOutcome(row: DispatchRow): Outcome {
    const retries = row.retries + 1;
    if (retries >= BOARD_RETRIES_MAX) {
      return {
        state: 'failed', reason: 'retries-used', detail: 'limit-work', patch: { retries },
        notice: stopText(row.cardId, failedAfterTries(hostText('boardBudgetStayedFull'))),
      };
    }
    return { state: 'waiting', reason: 'limit-work', patch: retries === 1 ? { retries, attempts: row.attempts - 1 } : { retries } };
  }

  function failNow(row: DispatchRow, reason: DispatchReason, text: HostText, expect: DispatchState): void {
    if (write(row.id, { state: 'failed', reason, detail: '' }, { state: expect }) !== null) {
      deps.notify({ cardId: row.cardId, text: stopText(row.cardId, text) });
    }
  }

  async function ruleAgent(rules: NonNullable<BoardDispatcherDeps['rules']>, rule: AgentSchedule) {
    const parsed = await rules.readAgent(rule.agent);
    if (!isDeepStrictEqual(rule, rules.schedules.get(rule.id))) throw new HostError('conflict', hostText('scheduleEdited'));
    if (parsed?.status === 'valid' && parsed.agent.hash === rule.agentHash
      && (parsed.agent.mode === 'session' || (parsed.agent.mode === 'own' && rule.columnKey === 'in-progress'))) return parsed.agent;
    rules.schedules.update(rule.id, { state: 'paused', pauseReason: parsed ? 'agent-changed' : 'agent-missing' });
    rules.changed();
    return null;
  }

  async function rulePrompt(rule: AgentSchedule, row: Pick<DispatchRow, 'cardId' | 'cardProjectPath'>, card: BoardItem) {
    const contents = cardText(row, card);
    if (rule.columnKey !== 'review') return [rule.task, boardCardMessage(contents)].join('\n\n');
    const taken = card.taken && parseTaken(card.taken);
    let handedIn = null;
    if (taken && taken.kind === 'session') {
      const owner = store.listProject(row.cardProjectPath).find(candidate => candidate.cardId === row.cardId && candidate.runRef === card.taken);
      const map = await deps.readMap(owner?.workProjectPath ?? rule.projectPath, taken.workId).catch(() => null);
      const author = map?.sessions.find(session => session.id === taken.targetId);
      if (author?.summary) handedIn = { label: author.label, summary: author.summary };
    }
    return reviewTask(contents, rule.task, handedIn);
  }

  const staleTimer = { state: 'cancelled', reason: 'start-failed', detail: hostText('boardScheduledCardStale') } as const;

  function timerForCard(
    input: Pick<DispatchRow, 'scheduleId' | 'workId' | 'workProjectPath' | 'target' | 'provider' | 'model'>,
    card: BoardItem | undefined,
  ): AgentSchedule | null {
    const { scheduleId, target } = input;
    const timer = scheduleId == null ? null : deps.rules?.schedules.get(scheduleId);
    if (!timer || timer.kind !== 'timer' || timer.state !== 'active' || !(Date.parse(timer.expiresAt) > now())
      || timer.workId !== input.workId || timer.projectPath !== input.workProjectPath
      // Пустая модель записи при своей модели расписания — вендор без выбора модели: это та же работа.
      || timer.provider !== input.provider || (timer.model !== null && input.model !== null && timer.model !== input.model)
      || target.kind !== 'role' || target.role !== `parley:${timer.agent}`) return null;
    // Как в dispatchAgentCard и при записи backlog: заголовок из первой строки, переводы строк в теле — LF.
    if (card?.title !== timer.task.split(/[\r\n]/, 1)[0]!.slice(0, 120).trim()
      || card.details !== timer.task.replace(/\r\n|\r/g, '\n')) return null;
    return timer;
  }

  function currentTimer(row: DispatchRow, card: BoardItem | undefined): AgentSchedule | null {
    const timer = timerForCard(row, card);
    return timer !== null && scheduleFingerprint(timer) === row.prompt ? timer : null;
  }

  async function timerMode(timer: AgentSchedule): Promise<'session' | 'own' | null> {
    const parsed = await deps.rules?.readAgent(timer.agent);
    if (parsed?.status !== 'valid' || parsed.agent.hash !== timer.agentHash) return null;
    const mode = parsed.agent.mode;
    return mode === 'own' || (mode === 'session' && timer.sessionAccess === 'full') ? mode : null;
  }

  async function scheduledMode(row: DispatchRow, card: BoardItem | undefined): Promise<'session' | 'own' | null> {
    const timer = currentTimer(row, card);
    return timer === null ? null : timerMode(timer);
  }

  function cardStartText(row: DispatchRow, card: BoardItem, timer: AgentSchedule | null): string {
    const scheduleName = timer === null ? undefined : timer.name?.trim() || timer.id;
    return startText(cardText(row, card), row.attempts, row.id, row.trigger, scheduleName);
  }

  function matchesScheduledSession(row: DispatchRow, session: WorkSession): boolean {
    // План worktree записывается при создании сессии, каталог появляется при launch.
    return row.target.kind === 'role' && row.copyPath === null && session.origin === 'board'
      && session.recipeStart === undefined && session.workspace == null && roleId(sessionRole(session)) === row.target.role
      && row.worktree === (session.worktree != null)
      && session.provider === row.provider && (session.model ?? null) === row.model;
  }

  const canLaunchScheduled = (row: DispatchRow | null): row is DispatchRow & { state: 'starting' | 'running' | 'needs-you' } =>
    row !== null && (row.state === 'starting' || row.state === 'running' || row.state === 'needs-you');

  async function scheduledStartAllowed(ref: SessionRef, profile?: ScheduledBoardProfile): Promise<boolean> {
    const row = store.scheduledForSession(ref);
    if (!canLaunchScheduled(row)) return false;
    const card = (await deps.readCards(row.cardProjectPath)).find(item => item.id === row.cardId);
    const mode = await scheduledMode(row, card);
    if (mode === null) return false;
    const session = mode === 'session'
      ? (await deps.readMap(ref.projectPath, ref.workId)).sessions.find(item => item.id === ref.sessionId) : undefined;

    // The card can be edited or released while the agent file is being read.
    const fresh = (await deps.readCards(row.cardProjectPath)).find(item => item.id === row.cardId);
    const current = store.scheduledForSession(ref);
    if (!canLaunchScheduled(current) || current.id !== row.id || current.attempts !== row.attempts || current.prompt !== row.prompt
      || fresh?.state !== 'in-progress' || fresh.taken !== current.runRef) return false;
    const timer = currentTimer(current, fresh);
    if (timer === null) return false;
    if (mode === 'own') return profile === undefined;
    return timer.sessionAccess === 'full' && session?.scheduledAgent === true && session.lifecycle !== 'closed'
      && matchesScheduledSession(current, session) && session.task === cardStartText(current, fresh, timer)
      && (profile === undefined || (timer.agent === profile.agent && timer.agentHash === profile.agentHash
        && timer.provider === profile.provider && (timer.model === null || profile.model === null || timer.model === profile.model)));
  }

  // ---- старт ----

  /** Отказ до создания сессии: `bad_request` через две минуты не исправится — сразу `failed` с причиной, прочее — повтор. */
  function createFailure(row: DispatchRow, error: unknown): Outcome {
    if (!(error instanceof HostError && error.code === 'bad_request')) return retryOutcome(row, error, 'provider-unavailable');
    const cause = causeOf(error, hostText('boardStartFailedNoCause'));
    return { state: 'failed', reason: 'start-failed', detail: cause, notice: stopText(row.cardId, startFailed(cause)) };
  }

  /** Шаги 2–7 спеки («Старт»); запись уже `starting`, строка `board_dispatch_starts` уже есть. */
  async function runStart(begun: DispatchRow, card: BoardItem, role: string): Promise<void> {
    let row = begun;
    const attempt = row.attempts;
    const ref = (sessionId: string): SessionRef => ({ projectPath: row.workProjectPath, workId: row.workId, sessionId });

    // 1a. Агент `own` (задача 11.4): копия проекта и запись её пути и `base` — до создания сессии.
    let workspace: CloneWorkspace | undefined;
    let timerRunMode: 'session' | 'own' | null = null;
    let own: boolean;
    try {
      if (row.trigger === 'schedule') {
        timerRunMode = await scheduledMode(row, card);
        if (timerRunMode === null || currentTimer(row, card) === null) {
          await settle(row, null, false, staleTimer);
          return;
        }
        own = timerRunMode === 'own';
      } else {
        own = (await deps.ownAgent?.(role)) === true;
      }
    } catch (error) {
      await settle(row, null, false, retryOutcome(row, error, 'start-failed'));
      return;
    }
    if (own) {
      try {
        await deps.ownProvider?.(row.provider);
      } catch (error) {
        await settle(row, null, false, createFailure(row, error));
        return;
      }
      const prepared = await prepareCopy(row, attempt);
      if (prepared === null) return;
      row = prepared.row;
      workspace = prepared.workspace;
    }

    // 2. create — сессия pending, без резерва запуска.
    let sessionId: string;
    try {
      const leanAgents = await deps.leanAgents();
      const timer = row.trigger === 'schedule' ? currentTimer(row, card) : null;
      if (row.trigger === 'schedule' && timer === null) {
        await settle(row, null, false, staleTimer);
        return;
      }
      const sessionRole = roleFromId(role);
      const scheduledAgent = timerRunMode === 'session' && sessionRole.source === 'parley';
      const created = await sessions.create({
        projectPath: row.workProjectPath,
        workId: row.workId,
        provider: row.provider,
        label: row.label ?? '',
        task: row.trigger === 'rule:review' || row.trigger === 'rule:in-progress'
          ? `Started by a column rule (${recordTag(row.id, attempt)}).\n\n${row.prompt}`
          : cardStartText(row, card, timer),
        parent: null,
        launchBy: 'board',
        deferLaunch: true,
        role: sessionRole,
        ...(scheduledAgent ? { scheduledAgent: true as const } : {}),
        // Копия вместо worktree: сессия `own` работает только в ней (Р10, «Запуск»).
        ...(workspace === undefined ? { worktree: row.worktree } : { worktree: false, workspace }),
        lean: scheduledAgent ? false : leanAgents,
        ...(row.model ? { model: row.model } : {}),
      });
      sessionId = created.sessionId;
    } catch (error) {
      // Отказ порогов работы до создания (гонка после проверки C2): попытка не тратится. `bad_request` (роль не
      // подходит провайдеру, работу только что убрали в архив) через две минуты не исправится (C3): сразу `failed`.
      // Прочее — повтор с пределом.
      if (error instanceof ResourceDeniedError) {
        await settle(row, null, false, { state: 'waiting', reason: 'limit-work', patch: { attempts: attempt - 1 } });
      } else if (await noSessionStarted(row)) {
        await settle(row, null, false, createFailure(row, error));
      } else if (!(await recoverStarting(row))) {
        // Сессия могла появиться до ошибки: второй не создаём, пока карта не ответит.
        orphans.set(row.id, 1);
      }
      return;
    }
    const session = ref(sessionId);
    const runRef = `${row.workId}/${sessionId}`;

    // 3. runRef — условно; проиграна — человек отменил во время create.
    const withRef = write(row.id, { runRef }, { state: 'starting' });
    if (withRef === null) {
      await closeQuiet(session);
      return;
    }

    await afterCreate(withRef, session, false);
  }

  /**
   * Копия попытки агента `own`: прежняя папка этой же попытки (сбой хоста между копией и записью) убирается, затем
   * `makeCopy`; путь, `base` и начало попытки (часы предела времени) — в запись условно от `starting`. Отмена во время
   * копирования — копия удаляется. `null` — запись уже разобрана.
   */
  async function prepareCopy(row: DispatchRow, attempt: number): Promise<{ row: DispatchRow; workspace: CloneWorkspace } | null> {
    const root = copyRoot(row);
    let copy;
    try {
      // Та же попытка уже работала, и её изменения не собраны: `make` откажет, а не сотрёт их.
      const kept = (await unsavedCopies(recordCopies(row))).some((one) => one.attempts === attempt);
      if (!kept) await copyIo.remove({ root, path: path.join(recordCopies(row), String(attempt)) });
      copy = await copyIo.make({ projectPath: row.workProjectPath, root, recordId: row.id, attempt });
    } catch (error) {
      // Проект без git, без коммита, с занятым `.parley-tmp` или жёсткой ссылкой — повтор не поможет.
      if (error instanceof OwnCopyError && error.code !== 'copy-exists') {
        const cause = causeOf(error, hostText('boardStartFailedNoCause'));
        await settle(row, null, false, {
          state: 'failed', reason: 'start-failed', detail: cause, notice: stopText(row.cardId, startFailed(cause)),
        });
      } else {
        await settle(row, null, false, retryOutcome(row, error, 'start-failed'));
      }
      return null;
    }
    const withCopy = write(row.id, { copyPath: copy.clonePath, copyBase: copy.base, startAt: iso() }, { state: 'starting' });
    if (withCopy === null) {
      await dropCopy(row);
      return null;
    }
    return { row: withCopy, workspace: { kind: 'clone', path: copy.clonePath, branch: ownBranch(row.cardId, attempt), sha: copy.base } };
  }

  /** Прежний хост остановился посреди отката: карточка уже возвращена, начинать надо новой сессией. */
  const notHeld: Outcome = { state: 'waiting', reason: null };

  /**
   * Шаги 4–7 спеки («Старт») для созданной сессии с записанным `runRef`. `taken` — карточку уже взяла эта сессия
   * (`recover()` нашёл её такой): шаг 4 пропускается.
   */
  async function afterCreate(withRef: DispatchRow, session: SessionRef, taken: boolean): Promise<void> {
    const sessionId = session.sessionId;
    // 4. Карточка ещё раз, затем взятие.
    let mayBeTaken = taken;
    if (!taken || withRef.trigger === 'rule:review') {
      try {
        const fresh = (await deps.readCards(withRef.cardProjectPath)).find((item) => item.id === withRef.cardId);
        if (!canStartOn(withRef.trigger, fresh, isStored(withRef)) || !store.isCurrent(withRef)) {
          if (withRef.trigger === 'rule:review') {
            await settle(withRef, session, false, { state: 'cancelled', reason: 'card-gone' });
            return;
          }
          await settle(withRef, session, false, { state: 'failed', reason: 'taken-elsewhere', notice: stopText(withRef.cardId, hostText('boardTakenElsewhere')) });
          return;
        }
        if (store.get(withRef.id)?.state !== 'starting') {
          await settle(withRef, session, false, { state: 'cancelled', reason: null });
          return;
        }
        if (withRef.trigger !== 'rule:review') {
          mayBeTaken = true;
          await deps.take({
            projectPath: withRef.cardProjectPath, id: withRef.cardId, target: { projectPath: withRef.workProjectPath, workId: withRef.workId, sessionId },
            ...storedTake(withRef),
          });
        }
      } catch (error) {
        if (mayBeTaken && isTakeLost(error)) {
          await settle(withRef, session, true, { state: 'failed', reason: 'taken-elsewhere', notice: stopText(withRef.cardId, hostText('boardTakenElsewhere')) });
        } else {
          await settle(withRef, session, mayBeTaken, retryOutcome(withRef, error, 'start-failed'));
        }
        return;
      }
    }

    // Отмена во время взятия: подъёма не будет.
    if (store.get(withRef.id)?.state !== 'starting') {
      await settle(withRef, session, true, { state: 'cancelled', reason: null });
      return;
    }

    // 5. Бюджет ещё раз — до подъёма.
    let fits: boolean;
    try {
      fits = budgetFits(await deps.readMap(withRef.workProjectPath, withRef.workId), await deps.limits(), 1, now());
    } catch (error) {
      await settle(withRef, session, true, retryOutcome(withRef, error, 'start-failed'));
      return;
    }
    if (!fits) {
      // C1: тот же круг «создать, получить отказ, закрыть», что и отказ при подъёме, — тот же предел BOARD_RETRIES_MAX.
      await settle(withRef, session, true, budgetOutcome(withRef));
      return;
    }

    if (withRef.trigger === 'rule:review') {
      try {
        const card = (await deps.readCards(withRef.cardProjectPath)).find(item => item.id === withRef.cardId);
        if (!canStartOn(withRef.trigger, card, isStored(withRef)) || !store.isCurrent(withRef)) {
          await settle(withRef, session, false, { state: 'cancelled', reason: 'card-gone' });
          return;
        }
      } catch (error) {
        await settle(withRef, session, false, retryOutcome(withRef, error, 'start-failed'));
        return;
      }
    }
    if (withRef.trigger === 'schedule') {
      try {
        if (!(await scheduledStartAllowed(session))) {
          await settle(withRef, session, true, staleTimer);
          return;
        }
      } catch (error) {
        await settle(withRef, session, true, retryOutcome(withRef, error, 'start-failed'));
        return;
      }
    }
    // S4: отмена между взятием и подъёмом — процесс не поднимаем, чтобы тут же его закрыть.
    if (store.get(withRef.id)?.state !== 'starting') {
      await settle(withRef, session, true, { state: 'cancelled', reason: null });
      return;
    }
    // Ответ взятия мог прийти по прежней квитанции: поднимаем только то, у чего карточка есть сейчас.
    if (!store.holds(withRef)) {
      await settle(withRef, session, true, notHeld);
      return;
    }

    // 6. Подъём: started, queued и held — дальше.
    try {
      await sessions.launch(session, 'launch', { by: 'board' });
    } catch (error) {
      if (error instanceof ScheduledBoardStartRefused) return;
      await settle(withRef, session, true, isBudgetRefusal(error) ? budgetOutcome(withRef) : retryOutcome(withRef, error, 'start-failed'));
      return;
    }

    // 7. running — условно; проиграна — отмена во время подъёма.
    if (!store.holds(withRef)) {
      await settle(withRef, session, true, notHeld);
      return;
    }
    const running = write(withRef.id, { state: 'running', reason: null, detail: '', lastSeenAt: iso() }, { state: 'starting' });
    if (running === null) await settle(withRef, session, true, { state: 'cancelled', reason: null });
    // Отказ пришёл ещё во время подъёма, когда за этой сессией не следили.
    else if (deps.activityOf?.(session)?.activity.failure !== undefined) recheck();
  }

  // ---- старт по рецепту (задача 2.3) ----

  /**
   * Уборка попытки рецепта (спека, «Интерфейс с sg-98»): сначала закрываются все незакрытые сессии с `recipeStart.key`
   * этой попытки, потом в архив уходит её комната, если она есть и ещё не в архиве (архив сессии не закрывает, а `partial`
   * оставляет сессии без комнаты). `false` — что-то убрать не вышло: повторит тик (`sweepLeftovers`).
   */
  async function cleanupKey(row: DispatchRow): Promise<boolean> {
    const key = recipeKey(row.cardId, row.id, row.attempts);
    let map: WorkMap;
    try {
      map = await deps.readMap(row.workProjectPath, row.workId);
    } catch (error) {
      log(`board dispatcher: could not read the workspace to clean up ${row.id}: ${message(error)}`);
      return false;
    }
    let clean = true;
    for (const session of map.sessions) {
      if (session.recipeStart?.key !== key || session.lifecycle === 'closed') continue;
      try {
        await sessions.close({ projectPath: row.workProjectPath, workId: row.workId, sessionId: session.id });
      } catch (error) {
        log(`board dispatcher: could not close ${row.workId}/${session.id} of ${row.id}: ${message(error)}`);
        clean = false;
      }
    }
    const room = map.rooms.find((candidate) => candidate.start?.key === key && !isRoomArchived(candidate));
    if (room !== undefined) {
      try {
        await deps.archiveRoom(row.workProjectPath, row.workId, room.id);
      } catch (error) {
        log(`board dispatcher: could not archive ${row.workId}/${room.id} of ${row.id}: ${message(error)}`);
        clean = false;
      }
    }
    return clean;
  }

  /** Что убирает итог записи: у рецепта — всё по ключу попытки, у роли — сессия `runRef`. */
  const releaseOf = (row: DispatchRow): Release => (row.target.kind === 'recipe' ? () => cleanupKey(row) : runRefOf(row));

  /** Решение 4: `partial`, `starting`, `provider` — повтор той же попытки тем же ключом; на BOARD_RETRIES_MAX — итог с уборкой. */
  function recipeRetry(row: DispatchRow, code: 'provider-unavailable' | 'start-failed'): Outcome {
    const retries = row.retries + 1;
    if (retries >= BOARD_RETRIES_MAX) {
      return {
        state: 'failed', reason: 'retries-used', detail: code, patch: { retries },
        notice: stopText(row.cardId, failedAfterTries(hostText('boardRoomNotStarted'))),
      };
    }
    // Текст отказа написан для агента («call start_recipe again»): человеку он не показывается (решение 11).
    return { state: 'waiting', reason: code, detail: '', patch: { retries, startAt: iso(now() + BOARD_START_SPACING_MS) } };
  }

  /** Отказ функции запуска рецепта по `data.code` (таблица кодов спеки). */
  function recipeRefusal(row: DispatchRow, recipeId: string, error: unknown): Outcome {
    const code = error instanceof HostError ? String(error.data?.code ?? '') : '';
    if (code === 'recipe-missing') {
      return { state: 'failed', reason: 'recipe-gone', notice: stopText(row.cardId, hostText('boardRecipeMissing', { recipe: recipeId })) };
    }
    if (RECIPE_BUDGET_CODES.has(code)) {
      // Ни одной сессии не создано: попытка не тратится; повтор той же попытки (`retries > 0`) держит свой номер сам.
      // S1: следующий вызов `start` — не раньше BOARD_BUDGET_RECHECK_MS: за BOARD_WAIT_MAX_MS их не больше 144 на запись.
      const startAt = iso(now() + BOARD_BUDGET_RECHECK_MS);
      return { state: 'waiting', reason: 'limit-work', patch: row.retries === 0 ? { attempts: row.attempts - 1, startAt } : { startAt } };
    }
    if (code === 'workspace-archived') return { state: 'cancelled', reason: 'work-unavailable' };
    if (code === 'provider') return recipeRetry(row, 'provider-unavailable');
    if (code === 'starting' || code === 'partial') return recipeRetry(row, 'start-failed');
    // S6: текст `recipe-not-ready` написан для агента — человеку своя фраза, `detail` пуст.
    if (code === 'recipe-not-ready') {
      return { state: 'failed', reason: 'role-missing', notice: hostText('boardRecipeRoleMissing', { card: row.cardId, recipe: recipeId }) };
    }
    // Прочие коды неожиданны: первая строка — единственное, что о них известно.
    const cause = causeOf(error, hostText('boardStartFailedNoCause'));
    return { state: 'failed', reason: 'start-failed', detail: cause, notice: stopText(row.cardId, startFailed(cause)) };
  }

  /** Итог, который завершает запись, убирает созданное; ожидание повтора — нет (повтор продолжит тем же ключом). */
  const finalRelease = (row: DispatchRow, out: Outcome): Release => (out.state === 'waiting' ? null : () => cleanupKey(row));

  /** Шаги старта рецепта: запись `starting` → `start` с ключом попытки → `runRef` комнаты → взятие → `running`. */
  async function runRecipe(row: DispatchRow, card: BoardItem, recipeId: string): Promise<void> {
    // Решение 15: отмена до вызова — ничего не создано, убирать нечего.
    if (store.get(row.id)?.state !== 'starting') return;
    let result: StartRecipeResult;
    try {
      result = await deps.startRecipe({
        projectPath: row.workProjectPath,
        workId: row.workId,
        recipeId,
        goal: card.title,
        starter: { kind: 'board', cardId: row.cardId },
        key: recipeKey(row.cardId, row.id, row.attempts),
        brief: recipeBrief(cardText(row, card)),
        ...(row.label === null ? {} : { title: row.label }),
        provider: row.provider,
      });
    } catch (error) {
      // Решение 4: строка часового предела — за вызов, который создал хоть одну сессию (`partial`).
      if (error instanceof HostError && error.data?.code === 'partial') store.noteStart(row.id, row.workId, row.attempts, iso());
      const out = recipeRefusal(row, recipeId, error);
      await settle(row, finalRelease(row, out), false, out);
      return;
    }
    if (!result.existing) store.noteStart(row.id, row.workId, row.attempts, iso());
    const withRef = write(row.id, { runRef: `${row.workId}/${result.roomId}` }, { state: 'starting' });
    if (withRef === null) {
      // Отмена во время `start`: запись уже `cancelled`, созданное убирается; не всё — дочистит тик.
      if (!(await cleanupKey(row))) markLeftovers(row.id);
      return;
    }
    await afterRecipe(withRef);
  }

  /** Взятие карточки комнатой и `running`; карточка, уже взятая этой комнатой (восстановление), не берётся снова. */
  async function afterRecipe(withRef: DispatchRow): Promise<void> {
    const roomId = runRoomId(withRef)!;
    const drop = (): Promise<boolean> => cleanupKey(withRef);
    const takenElsewhere: Outcome = { state: 'failed', reason: 'taken-elsewhere', notice: stopText(withRef.cardId, hostText('boardTakenElsewhere')) };
    let mayBeTaken = false;
    try {
      const fresh = (await deps.readCards(withRef.cardProjectPath)).find((item) => item.id === withRef.cardId);
      if (fresh !== undefined && fresh.taken === withRef.runRef) {
        mayBeTaken = true;
      } else if (!canStartOn(withRef.trigger, fresh, isStored(withRef)) || !store.isCurrent(withRef)) {
        await settle(withRef, drop, false, takenElsewhere);
        return;
      } else {
        // Решение 15: состояние — ещё раз прямо перед взятием.
        if (store.get(withRef.id)?.state !== 'starting') {
          await settle(withRef, drop, false, { state: 'cancelled', reason: null });
          return;
        }
        mayBeTaken = true;
        await deps.take({
          projectPath: withRef.cardProjectPath, id: withRef.cardId, target: { projectPath: withRef.workProjectPath, workId: withRef.workId, roomId },
          ...storedTake(withRef),
        });
      }
    } catch (error) {
      if (mayBeTaken && isTakeLost(error)) {
        await settle(withRef, drop, true, takenElsewhere);
      } else {
        const out = recipeRetry(withRef, 'start-failed');
        await settle(withRef, finalRelease(withRef, out), mayBeTaken, out);
      }
      return;
    }
    if (!store.holds(withRef)) {
      await settle(withRef, drop, true, takenElsewhere);
      return;
    }
    // `retries: 0` — у живого запуска нечего дочищать: возврат карточки человеком оставляет комнату (решение 16).
    const running = write(withRef.id, { state: 'running', reason: null, detail: '', retries: 0, lastSeenAt: iso() }, { state: 'starting' });
    if (running === null) await settle(withRef, drop, true, { state: 'cancelled', reason: null });
  }

  /** Убрать созданное не вышло, а запись уже итоговая: отметка для `sweepLeftovers`. */
  function markLeftovers(rowId: string): void {
    const row = store.get(rowId);
    if (row !== null && TERMINAL.has(row.state) && row.retries === 0) store.update(rowId, { retries: 1 }, { state: row.state });
  }

  /** Сбои уборки подряд по записи (в памяти): на BOARD_RETRIES_MAX отметка снимается — никогда не навсегда. */
  const sweepFailures = new Map<string, number>();

  /** Итоговые записи рецепта с отметкой `retries > 0`: уборка ключа попытки, удалась — отметка снимается. */
  async function sweepLeftovers(): Promise<void> {
    for (const row of store.listByState(['failed', 'cancelled', 'expired'])) { // конечный список: prune держит 20 на карточку
      if (stopped) break;
      if (row.target.kind !== 'recipe' || row.retries === 0) continue;
      if (await cleanupKey(row)) {
        sweepFailures.delete(row.id);
        store.update(row.id, { retries: 0 }, { state: row.state });
        continue;
      }
      const failures = (sweepFailures.get(row.id) ?? 0) + 1;
      if (failures >= BOARD_RETRIES_MAX) {
        sweepFailures.delete(row.id);
        if (store.update(row.id, { retries: 0 }, { state: row.state }) !== null) {
          // S5: сдались — человеку один раз, в этот момент.
          deps.notify({ cardId: row.cardId, text: hostText('boardCleanupGaveUp', { card: row.cardId, label: row.label ?? row.id }) });
        }
        log(`board dispatcher: gave up cleaning up after ${row.id} after ${failures} tries`);
      } else {
        sweepFailures.set(row.id, failures);
      }
    }
  }

  /**
   * Метка прежней записи этой карточки, чья сессия ещё в карте своей работы и не закрыта; `null` — таких нет;
   * `undefined` — карту не прочитать (старта нет, запись ждёт). Список конечен: живые записи и последние 20 завершённых
   * на карточку (`listProject`); своя прежняя попытка тоже считается.
   */
  async function openPreviousRun(row: DispatchRow, ownMap: WorkMap, handedInBy?: string): Promise<string | null | undefined> {
    const maps = new Map<string, WorkMap>([[`${row.workProjectPath}\u0000${row.workId}`, ownMap]]);
    for (const earlier of store.listProject(row.cardProjectPath)) {
      // Проверяющий читает отчёт автора и не забирает у него карточку.
      if (handedInBy && earlier.runRef === handedInBy) continue;
      const sessionId = earlier.cardId === row.cardId ? runSessionId(earlier) : null;
      // Решение 3: комната прежнего запуска, ещё не в архиве, держит карточку так же, как открытая сессия.
      const roomId = earlier.cardId === row.cardId ? runRoomId(earlier) : null;
      if (sessionId === null && roomId === null) continue;
      const key = `${earlier.workProjectPath}\u0000${earlier.workId}`;
      let map = maps.get(key);
      if (map === undefined) {
        try {
          map = await deps.readMap(earlier.workProjectPath, earlier.workId);
        } catch (error) {
          log(`board dispatcher: could not read the workspace of ${earlier.id} before starting ${row.id}: ${message(error)}`);
          return undefined;
        }
        maps.set(key, map);
      }
      if (roomId !== null) {
        const room = map.rooms.find((candidate) => candidate.id === roomId);
        if (room !== undefined && !isRoomArchived(room)) return earlier.label ?? '';
        continue;
      }
      const session = map.sessions.find((candidate) => candidate.id === sessionId);
      if (session !== undefined && session.lifecycle !== 'closed') return earlier.label ?? '';
    }
    return null;
  }

  /** Проверки перед стартом и шаг 1; не прошло — запись остаётся `waiting` с причиной, попытка не тратится. */
  async function tryStart(listed: DispatchRow): Promise<void> {
    const row = store.get(listed.id);
    // Уборка прошлой попытки `own` этой записи ещё идёт: старт — на следующем тике.
    if (row === null || row.state !== 'waiting' || ownBusy.has(row.id)) return;
    const target = row.target;
    const waitWith = (reason: DispatchReason, detail = ''): void => {
      if (row.reason !== reason || row.detail !== detail) write(row.id, { reason, detail }, { state: 'waiting' });
    };

    let cards: BoardItem[];
    let map: WorkMap;
    try {
      cards = await deps.readCards(row.cardProjectPath);
    } catch (error) {
      log(`board dispatcher: could not read the board of ${row.id}: ${message(error)}`);
      return;
    }
    const card = cards.find((item) => item.id === row.cardId);
    if (!canStartOn(row.trigger, card, isStored(row)) || !store.isCurrent(row)) {
      write(row.id, { state: 'cancelled', reason: 'card-gone' }, { state: 'waiting' });
      return;
    }
    if (row.trigger === 'schedule' && currentTimer(row, card) === null) {
      write(row.id, { state: staleTimer.state, reason: staleTimer.reason, ...detailFields(staleTimer.detail) }, { state: 'waiting' });
      return;
    }
    try {
      map = await deps.readMap(row.workProjectPath, row.workId);
    } catch (error) {
      log(`board dispatcher: could not read the workspace of ${row.id}: ${message(error)}`);
      return;
    }
    if (map.work.status !== 'active') {
      write(row.id, { state: 'cancelled', reason: 'work-unavailable' }, { state: 'waiting' });
      return;
    }
    // S1: прежняя сессия этой карточки ещё открыта (человек забрал карточку, но сессию не закрыл) — вторую не стартуем.
    const previous = await openPreviousRun(row, map, row.trigger === 'rule:review' ? card.taken : undefined);
    if (previous === undefined) return;
    if (previous !== null) {
      waitWith('previous-run-open', previous);
      return;
    }
    let title: string | null = null;
    try {
      if (target.kind === 'role') roleFromId(target.role);
      title = target.kind === 'role'
        ? await deps.roleTitle(row.workProjectPath, target.role)
        : await deps.recipeName(row.workProjectPath, target.recipeId);
    } catch {
      title = null;
    }
    if (title === null) {
      if (row.trigger === 'schedule') {
        write(row.id, { state: staleTimer.state, reason: staleTimer.reason, ...detailFields(staleTimer.detail) }, { state: 'waiting' });
      } else if (target.kind === 'role') failNow(row, 'role-missing', hostText('boardRoleMissing', { role: target.role }), 'waiting');
      else failNow(row, 'recipe-gone', hostText('boardRecipeMissing', { recipe: target.recipeId }), 'waiting');
      return;
    }

    // Решение 1 ведущего: новая попытка начинается, только если прошлый исход не был повтором этой же попытки
    // (`retries > 0`). Повтор продолжает попытку и держит `retries`; номер попытки возвращается только при первом отказе
    // бюджета — тогда счётчик `attempts` уже уменьшен, и метка прошлого `create` называет следующий номер.
    const same = row.retries > 0;
    const counted = same && row.label !== null && row.label.endsWith(` · ${row.id}-${row.attempts}`) && row.attempts > 0;
    const number = counted ? row.attempts : row.attempts + 1;
    const attempt = ownSurvivors.has(attemptKey(row.id, number)) ? number + 1 : number;
    const retries = same ? row.retries : 0;

    const at = now();
    const limits = await deps.limits();
    // C2: дневной порог созданий исчерпан — create отказал бы; без строки starts и без create.
    if (recentCreations(map, 'session', at) >= limits.workNewSessions) {
      waitWith('limit-work');
      return;
    }
    const alive = store.aliveRuns(row.workId);
    const lastStart = store.lastStartAt();
    const decision = startDecision({ ...row, attempts: attempt - 1 }, {
      now: at,
      startsLastHour: store.startsSince(row.workId, iso(at - HOUR_MS)), // BOARD_STARTS_PER_HOUR
      aliveRuns: alive.length, // BOARD_RUNS_ALIVE_MAX
      lastStartAt: lastStart === null ? null : Date.parse(lastStart), // BOARD_START_SPACING_MS
      budgetFits: budgetFits(map, limits, 1, at),
    });
    if (!decision.start) {
      if (decision.reason === 'attempts-used') {
        failNow(row, 'attempts-used', hostText('boardAttemptsUsed', { max: BOARD_ATTEMPTS_MAX }), 'waiting');
      } else {
        waitWith(decision.reason, decision.reason === 'limit-alive' ? aliveRunsList(alive) : '');
        if (decision.reason === 'spacing') spacingEnds = Date.parse(lastStart!) + BOARD_START_SPACING_MS;
      }
      return;
    }

    // 1. starting, попытка, метка; строка часового предела — на каждый create, повтор той же попытки тоже.
    const label = target.kind === 'role' ? sessionLabel(row.cardId, title, row.id, attempt) : recipeLabel(row.cardId, title, row.id, attempt);
    let prompt = row.prompt;
    if (deps.rules && (row.trigger === 'rule:review' || row.trigger === 'rule:in-progress')) {
      const rule = row.scheduleId && deps.rules.schedules.get(row.scheduleId);
      if (!rule || rule.projectPath !== row.workProjectPath || (rule.model !== null && row.model !== null && rule.model !== row.model) || rule.provider !== row.provider
        || rule.state !== 'active' || rule.kind !== 'column' || rule.workId !== row.workId
        || 'rule:' + rule.columnKey !== row.trigger || target.kind !== 'role' || target.role !== 'parley:' + rule.agent) {
        write(row.id, { state: 'cancelled', reason: null }, { state: 'waiting' });
        return;
      }
      prompt = await rulePrompt(rule, row, card);
      if (!await ruleAgent(deps.rules, rule) || store.capturing(row.cardProjectPath, row.cardId)) {
        write(row.id, { state: 'cancelled', reason: null }, { state: 'waiting' });
        return;
      }
    }
    const begun = write(row.id, {
      state: 'starting', prompt, attempts: attempt, retries, label, runRef: null, reason: null, detail: '',
      copyPath: null, copyBase: null, captureAt: null, branch: null, filesChanged: null,
    }, { state: 'waiting' });
    if (begun === null) return;
    own.add(row.id);
    if (target.kind === 'recipe') {
      // Строку часового предела пишет `runRecipe` — только за вызов, создавший сессии (решение 4).
      await runRecipe(begun, card, target.recipeId);
    } else {
      store.noteStart(row.id, row.workId, attempt, iso(at));
      await runStart(begun, card, target.role);
    }
    // Отменили до того, как стало что убирать: откат доводится сейчас, а не следующим тиком.
    if (isStored(begun)) await finishReturning(row.id);
  }

  /** Созревшие `waiting` по `startAt`, по одной; список конечен — не больше BOARD_WAITING_MAX на работу. `only` — разбор
   * только этих записей (тик после `recover()`). */
  async function startDue(only?: ReadonlySet<string>): Promise<void> {
    for (const listed of store.listByState(['waiting'])) {
      if (stopped) break;
      if (only !== undefined && !only.has(listed.id)) continue;
      if (!sane(listed, ['waiting'])) continue;
      const at = now();
      if (at - Date.parse(listed.createdAt) > BOARD_WAIT_MAX_MS) {
        write(listed.id, { state: 'expired', reason: 'waited-too-long' }, { state: 'waiting' });
        continue;
      }
      if (!(Date.parse(listed.startAt) <= at)) continue;
      try {
        await tryStart(listed);
      } catch (error) {
        log(`board dispatcher: the start of ${listed.id} failed: ${message(error)}`);
      }
    }
  }

  // ---- аренда, возврат, сон, восстановление (задача 1.7) ----

  const refKey = (ref: SessionRef): string => `${ref.workId}/${ref.sessionId}`;
  const runRefOf = (row: DispatchRow): SessionRef | null => {
    const sessionId = runSessionId(row);
    return sessionId === null ? null : { projectPath: row.workProjectPath, workId: row.workId, sessionId };
  };

  /** Догонка разрыва (сон машины или простой хоста) для живых записей: `catchUp` ядра, разводка стартов по индексу. */
  function catchUpAll(gap: { from: number; to: number }): void {
    let index = 0;
    for (const row of store.listByState(['waiting', 'running', 'needs-you'])) { // конечный список живых записей
      const patch = catchUp(row, gap, row.state === 'waiting' ? index : 0);
      if (patch === null) continue;
      if (row.state === 'waiting' && patch.startAt !== undefined) index += 1;
      write(row.id, patch, { state: row.state });
    }
  }

  /** Чтения тика кешируются: несколько записей одной работы делят одно чтение и один счёт неудач. */
  function tickReader() {
    const cards = new Map<string, Promise<BoardItem[]>>();
    const maps = new Map<string, Promise<WorkMap>>();
    const failed = new Set<string>();
    const touched = new Set<string>();
    const once = <T,>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
      let hit = cache.get(key);
      if (hit === undefined) {
        hit = read();
        cache.set(key, hit);
      }
      return hit;
    };
    return {
      async read(row: DispatchRow): Promise<{ cards: BoardItem[]; map: WorkMap } | null> {
        try {
          const result = {
            cards: await once(cards, row.cardProjectPath, () => deps.readCards(row.cardProjectPath)),
            map: await once(maps, `${row.workProjectPath}\u0000${row.workId}`, () => deps.readMap(row.workProjectPath, row.workId)),
          };
          touched.add(row.workId);
          return result;
        } catch (error) {
          log(`board dispatcher: could not read the workspace of ${row.id}: ${message(error)}`);
          fail(row);
          return null;
        }
      },
      fail,
      /** Конец тика: счёт «подряд» сбрасывают только работы, у которых за тик не было ни одного сбоя. */
      finish(): void {
        for (const workId of touched) if (!failed.has(workId)) readFailures.delete(workId);
      },
    };
    /**
     * Сбой чтения или записи работы сам запись не завершает; BOARD_READ_FAILURES_MAX подряд по работе (один счёт на тик) —
     * `needs-you: silent` с кодом `workspace-unreadable`.
     */
    function fail(row: DispatchRow): void {
      if (!failed.has(row.workId)) {
        failed.add(row.workId);
        readFailures.set(row.workId, (readFailures.get(row.workId) ?? 0) + 1);
      }
      if ((readFailures.get(row.workId) ?? 0) >= BOARD_READ_FAILURES_MAX && row.state === 'running') {
        write(row.id, { state: 'needs-you', reason: 'silent', detail: WORKSPACE_UNREADABLE }, { state: 'running' });
      }
    }
  }

  /** Тик для `running` и `needs-you`: наблюдение → `runVerdict` → действие. Не больше BOARD_RUNS_ALIVE_MAX на работу. */
  async function watchRuns(reader: ReturnType<typeof tickReader>): Promise<void> {
    const watchedKeys = new Set<string>();
    const watchedRows = new Set<string>();
    for (const listed of store.listByState(['running', 'needs-you'])) {
      if (stopped) break;
      if (!sane(listed, ['running', 'needs-you'])) continue;
      const row = listed;
      if (isPausedStart(row)) {
        const again = write(row.id, { state: 'starting' }, { state: 'needs-you' });
        if (again !== null && !(await recoverStarting(again))) pauseStart(again);
        continue;
      }
      watchedRows.add(row.id);
      const roomId = runRoomId(row);
      for (const member of roomRefs.get(row.id) ?? []) watchedKeys.add(refKey(member));
      let ref = runRefOf(row);
      if (ref !== null) watchedKeys.add(refKey(ref));
      const seen = await reader.read(row);
      // Пока карта читалась, запись мог погасить отказ расписания или перенос карточки: закрытая сессия — уже не сбой.
      if (seen === null || ((row.trigger === 'schedule' || isStored(row)) && store.get(row.id)?.state !== row.state)) continue;
      // Решение 13: у комнаты признаки жизни — от любого участника; активность, согласие и отчёт ведущего — отдельно.
      let members: SessionRef[] = [];
      if (roomId !== null) {
        const room = seen.map.rooms.find((candidate) => candidate.id === roomId);
        const all = (room?.members ?? []).map((sessionId): SessionRef => ({ projectPath: row.workProjectPath, workId: row.workId, sessionId }));
        roomRefs.set(row.id, all);
        for (const member of all) watchedKeys.add(refKey(member));
        const leadId = room === undefined ? null : liveLead(seen.map, room);
        ref = all.find((member) => member.sessionId === leadId) ?? null;
        members = all.filter((member) => member.sessionId !== leadId);
      }
      const refs = ref === null ? members : [ref, ...members];
      let lastSignAt: number | null = null;
      for (const one of refs) {
        let letterAt: number | null = null;
        try {
          letterAt = deps.lastLetterFrom?.(one) ?? null;
        } catch (error) {
          log(`board dispatcher: could not read the letters of ${row.id}: ${message(error)}`);
        }
        for (const at of [letterAt, signs.get(refKey(one)) ?? null]) {
          if (at !== null && (lastSignAt === null || at > lastSignAt)) lastSignAt = at;
        }
      }
      const heldOf = (one: SessionRef): boolean => {
        try {
          return deps.heldOf?.(one) === true;
        } catch (error) {
          log(`board dispatcher: could not read the consents of ${row.id}: ${message(error)}`);
          return false;
        }
      };
      const held = ref !== null && heldOf(ref);
      const observation = observeRun(row, {
        cards: seen.cards, map: seen.map, activity: ref === null ? undefined : deps.activityOf?.(ref), held, lastSignAt,
        ...(roomId === null ? {} : {
          memberActivities: members.map((member) => deps.activityOf?.(member)), anyMemberHeld: members.some(heldOf),
        }),
      });
      const at = now();
      const verdict = runVerdict(row, observation, at);
      if (isOwnRow(row)) {
        await watchOwn(row, verdict, observation, seen.cards, ref, at);
        continue;
      }

      // Учёт без оповещения окна: увиденный отчёт и последний признак жизни (переживает перезапуск хоста).
      const book: Partial<DispatchRow> = {};
      if (observation.reportChanged) {
        const found = seen.map.sessions.find((candidate) => candidate.id === ref?.sessionId);
        book.seenResult = found?.result ?? null;
        book.seenSummaryHash = summaryHash(found?.summary ?? null);
      }
      const lastSeen = row.lastSeenAt === null ? null : Date.parse(row.lastSeenAt);
      const life = verdict.kind === 'keep' && verdict.seenAt !== null ? verdict.seenAt : lastSignAt;
      if (life !== null && (lastSeen === null || life > lastSeen)) book.lastSeenAt = iso(life);
      if (Object.keys(book).length > 0) store.update(row.id, book, { state: row.state });

      switch (verdict.kind) {
        case 'keep':
          break;
        case 'done':
          write(row.id, { state: 'done', reason: null, detail: '' }, { state: row.state });
          break;
        case 'review-without-card':
          try {
            await markReview(row);
            write(row.id, { state: 'done', reason: 'done-without-card', detail: DONE_WITHOUT_CARD }, { state: row.state });
          } catch (error) {
            // R2: тот же вердикт вернётся на следующем тике — счёт общий с чтениями, предел BOARD_READ_FAILURES_MAX.
            log(`board dispatcher: could not move card ${row.cardId} to Review: ${message(error)}`);
            reader.fail(row);
          }
          break;
        case 'dead': {
          const notice = stopText(row.cardId, hostText(verdict.reason === 'room-archived' ? 'boardRoomArchived' : 'boardSessionClosed'));
          const returned = verdict.returnCard ? await returnCard(row) : true;
          const wrote = returned
            ? write(row.id, { state: 'failed', reason: verdict.reason, detail: '' }, { state: row.state })
            : write(row.id, {
              state: 'returning', reason: verdict.reason, detail: '', returnTo: { state: 'failed', reason: verdict.reason }, returnTries: 1,
            }, { state: row.state });
          if (wrote !== null) deps.notify({ cardId: row.cardId, text: notice });
          break;
        }
        case 'needs-you':
          // Решение 5: из needs-you — только Keep waiting, итог или уход карточки; уведомления нет, карточка не двигается.
          write(row.id, { state: 'needs-you', reason: verdict.reason, detail: verdict.detail }, { state: row.state });
          break;
        case 'resumed':
          write(row.id, { state: 'running', reason: null, detail: '' }, { state: 'needs-you' });
          break;
        case 'cancelled':
          write(row.id, { state: 'cancelled', reason: null }, { state: row.state });
          break;
      }
    }
    reader.finish();
    for (const key of [...signs.keys()]) if (!watchedKeys.has(key)) signs.delete(key);
    for (const id of [...roomRefs.keys()]) if (!watchedRows.has(id)) roomRefs.delete(id);
  }

  const stopInTime = (stopping: Promise<boolean>): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), deps.stopWaitMs ?? STOP_WAIT_MS); });
    return Promise.race([stopping, late]).finally(() => clearTimeout(timer));
  };

  /** Запуск не останавливается дольше минуты: человек один раз узнаёт, какая сессия держит карточку. Перезапуск не повторяет. */
  async function sayStuck(id: string): Promise<void> {
    const row = store.get(id);
    // `updatedAt` не меняется, пока остановка не выходит: это время перехода в `returning`.
    if (row?.state !== 'returning' || row.returnTo?.stuck !== undefined || now() - Date.parse(row.updatedAt) < STUCK_AFTER_MS) return;
    const map = await deps.readMap(row.workProjectPath, row.workId).catch(() => null);
    const key = recipeKey(row.cardId, row.id, row.attempts);
    const live = map === null ? [] : row.target.kind === 'recipe' ? map.sessions.filter((session) => session.recipeStart?.key === key && session.lifecycle !== 'closed')
      : row.runRef === null ? startedSessions(row, map) : map.sessions.filter((session) => session.id === runSessionId(row) && session.lifecycle !== 'closed');
    const text = live.length === 0 ? hostText('boardStopUnknown', { card: row.cardId })
      : hostText('boardStopStuck', { card: row.cardId, sessions: live.map((session) => `"${session.label}" (${session.id})`).join(', ') });
    const to = row.returnTo ?? { state: 'cancelled' as const, reason: null };
    if (write(id, { returnTo: { ...to, stuck: text.stored! } }, { state: 'returning' }) !== null) deps.notify({ cardId: row.cardId, text });
  }

  /** `returning`: возврат на каждом тике; удался — `returnTo`; BOARD_RETURN_TRIES_MAX неудач — `failed: return-failed`. */
  async function finishReturning(id: string): Promise<void> {
    const row = store.get(id);
    if (row?.state !== 'returning' || refusing.has(id)) return;
    const processRefusal = isScheduledProcessRefusal(row);
    const startRefusal = !processRefusal && isScheduledStartRefusal(row);
    const guarded = isStored(row) || processRefusal || startRefusal;
    if (guarded) refusing.add(id);
    try {
      if (isStored(row)) {
        // Не закрылось — карточка остаётся за запуском, следующий тик попробует снова. Счёт попыток — только у возврата.
        if (!(await stopInTime(stopStored(row)))) return void await sayStuck(id);
        if (isOwnRow(row) && existsSync(row.copyPath!)) await discardCopy(row);
      } else if (processRefusal && row.returnTries === 0) {
        // После перезапуска возвращаем карточку только после остановки её процесса.
        if (!(await stopInTime(stopDispatchSession(row)))) return void await sayStuck(id);
        if (isOwnRow(row)) await discardCopy(row);
      }
      const returned = await returnCard(row);
      const closeRefusedStart = startRefusal && row.returnTries === 0;
      if (closeRefusedStart && !isStored(row)) {
        // При отказе старта процесса нет: сначала возврат карточки, потом закрытие сессии.
        const ref = runRefOf(row);
        if (ref !== null) await closeQuiet(ref);
      }
      const { stuck, ...to } = row.returnTo ?? { state: 'cancelled' as const, reason: null };
      const tries = row.returnTries + 1;
      const gaveUp = !returned && tries >= BOARD_RETURN_TRIES_MAX;
      let wrote: DispatchRow | null;
      if (returned) {
        wrote = write(id, { state: to.state, reason: to.reason, returnTo: null, ...(to.attempts === undefined ? {} : { attempts: to.attempts }) }, { state: 'returning' });
      } else if (gaveUp) {
        wrote = write(id, {
          state: 'failed', reason: 'return-failed', ...(processRefusal || startRefusal ? {} : { detail: to.reason ?? '' }), returnTo: null, returnTries: tries,
        }, { state: 'returning' });
      } else {
        wrote = write(id, { returnTries: tries, ...(stuck === undefined ? {} : { returnTo: to }) }, { state: 'returning' });
      }
      if (wrote !== null && closeRefusedStart) {
        const problem = storedHostText(row.detailText) ?? plain(row.detail);
        deps.notify({ cardId: row.cardId, text: stopText(row.cardId, startFailed(problem)) });
      } else if (wrote !== null && gaveUp && !processRefusal && !startRefusal) {
        deps.notify({ cardId: row.cardId, text: hostText('boardReturnFailed', { card: row.cardId }) });
      }
    } finally {
      if (guarded) refusing.delete(id);
    }
  }

  /** «Try again» после отказа вендора: прежняя сессия останавливается, карточка возвращается в очередь и уходит в новую попытку. */
  async function retryRefused(row: DispatchRow): Promise<DispatchRow | null> {
    if (row.trigger === 'schedule') throw new HostError('conflict', hostText('boardScheduledCardRetry'));
    if (row.attempts >= BOARD_ATTEMPTS_MAX) return null;
    // Задачу из базы держит запуск, и её сессию останавливает сам возврат; карточке в файле это делать некому.
    if (!isStored(row) && !(await stopInTime(stopDispatchSession(row)))) throw new HostError('conflict', hostText('boardStillClosing'));
    const at = now();
    const returning = write(row.id, {
      state: 'returning', reason: null, detail: '', returnTo: { state: 'waiting', reason: null }, returnTries: 0, retries: 0, ackAt: null,
      startAt: iso(at + BOARD_START_DELAY_MS), createdAt: iso(at),
    }, { state: 'needs-you' });
    if (returning === null) return null;
    await finishReturning(row.id);
    return store.get(row.id);
  }

  async function watchReturning(): Promise<void> {
    for (const listed of store.listByState(['returning'])) {
      if (stopped) break;
      if (sane(listed, ['returning'])) await finishReturning(listed.id);
    }
  }

  function promptDispatch(ref: SessionRef): DispatchRow | undefined {
    return store.listByState(['starting', 'running', 'needs-you', 'returning']).find((row) =>
      row.trigger === 'schedule' && row.target.kind === 'role' && row.target.role.startsWith('parley:') &&
      row.workProjectPath === ref.projectPath && row.workId === ref.workId && runSessionId(row) === ref.sessionId);
  }

  function failScheduledProcess(row: DispatchRow, reason: DispatchReason, detail: HostText): void {
    if (row.state === 'returning') return;
    const returning = write(row.id, {
      state: 'returning', reason, ...detailFields(detail), returnTo: { state: 'failed', reason }, returnTries: 0,
    }, { state: row.state });
    if (returning !== null) {
      // Хук успевает отправить ответ до остановки процесса.
      void Promise.resolve().then(() => finishReturning(returning.id)).catch((error: unknown) => {
        log(`board dispatcher: could not finish refused schedule ${row.id}: ${message(error)}`);
      });
    }
  }

  /** Сессии доски, созданные под текущую попытку записи: метка записи и номер попытки — в первой строке их задания. */
  function startedSessions(row: DispatchRow, map: WorkMap): WorkSession[] {
    const suffix = startSuffix(row);
    return map.sessions.filter(candidate => candidate.lifecycle !== 'closed' && candidate.origin === 'board'
      && candidate.recipeStart === undefined && candidate.task.split('\n', 1)[0]?.endsWith(suffix));
  }

  /** Карта прочиталась, и сессии этой попытки в ней нет: старт не состоялся. */
  function noSessionStarted(row: DispatchRow): Promise<boolean> {
    return deps.readMap(row.workProjectPath, row.workId).then((map) => startedSessions(row, map).length === 0, () => false);
  }

  /** Исход старта неизвестен: резерв остаётся за записью, новой сессии нет. Каждый тик сверяет карту заново. */
  function pauseStart(row: DispatchRow): void {
    write(row.id, { state: 'needs-you', reason: 'start-failed', ...detailFields(hostText('boardStartUnclear')) }, { state: 'starting' });
  }

  /** `starting` прошлого экземпляра: сохранённая ссылка или подтверждённая сессия доски до записи ссылки. */
  async function recoverStarting(row: DispatchRow): Promise<boolean> {
    let map: WorkMap;
    let cards: BoardItem[];
    try {
      map = await deps.readMap(row.workProjectPath, row.workId);
      cards = await deps.readCards(row.cardProjectPath);
    } catch (error) {
      log(`board dispatcher: could not read the workspace to recover ${row.id}: ${message(error)}`);
      return false;
    }
    if (row.target.kind === 'recipe') {
      if (row.trigger !== 'schedule') return recoverRecipe(row, map, cards, row.target.recipeId);
      await settle(row, null, false, staleTimer);
      return true;
    }
    const live = map.sessions.filter(candidate => candidate.lifecycle !== 'closed');
    const savedId = runSessionId(row);
    let found = live.find(candidate => candidate.id === savedId);
    const suffix = startSuffix(row);
    if (row.runRef === null) {
      const matches = startedSessions(row, map);
      const [candidate] = matches;
      if (matches.length === 1 && candidate !== undefined) {
        const workspace = candidate.workspace;
        const copyMatches = row.copyPath === null ? workspace == null
          : workspace?.kind === 'clone' && workspace.path === row.copyPath && workspace.sha === row.copyBase;
        const scheduled = row.trigger === 'schedule' && row.copyPath === null;
        if (roleId(sessionRole(candidate)) === row.target.role && candidate.provider === row.provider
          && (candidate.model ?? null) === row.model && copyMatches && (candidate.scheduledAgent === true) === scheduled) {
          found = candidate;
        }
      }
      if (found === undefined && matches.length > 0) {
        if (row.taskRunId != null) return false;
        // An unverified start cannot be attached to this attempt or automatically retried.
        await settle(row, null, false, row.trigger === 'schedule' ? staleTimer
          : { state: 'failed', reason: 'start-failed' });
        return true;
      }
    }
    const card = cards.find(item => item.id === row.cardId);
    const session: SessionRef | null = found === undefined ? null
      : { projectPath: row.workProjectPath, workId: row.workId, sessionId: found.id };
    const runRef = session === null ? row.runRef : refKey(session);
    if (row.trigger === 'schedule') {
      const mode = await scheduledMode(row, card);
      const timer = currentTimer(row, card);
      if (found !== undefined && (mode === 'session' || row.copyPath === null)) {
        // The attempt header identifies sessions for cleanup when the saved timer has gone stale.
        const taskMatches = mode === 'session' && timer !== null && card !== undefined
          ? found.task === cardStartText(row, card, timer)
          : found.task.startsWith('Started by the schedule ') && found.task.split('\n', 1)[0]?.endsWith(suffix) === true;
        if (!matchesScheduledSession(row, found) || !taskMatches) {
          await settle(row, null, row.runRef !== null, staleTimer);
          return true;
        }
      }
      if (mode === null || timer === null || (mode === 'session' && found !== undefined && found.scheduledAgent !== true)) {
        // Keep the reference for cleanup without publishing it as a launchable dispatch.
        await settle({ ...row, runRef }, session, runRef !== null, { ...staleTimer, patch: { runRef } });
        return true;
      }
    }
    const withRef = row.runRef === runRef ? row : write(row.id, { runRef }, { state: 'starting' });
    if (withRef === null) return true;
    if (found === undefined || session === null) {
      // Не найдена или закрыта: карточка (если взята этим запуском) — назад, попытка возвращается.
      await settle(row, null, row.runRef !== null, { state: 'waiting', reason: null, patch: { attempts: Math.max(0, row.attempts - 1) } });
      return true;
    }
    if (found.lifecycle === 'pending' && (found.queued ?? null) === null) {
      const takenByIt = card?.taken === runRef;
      own.add(row.id);
      await afterCreate(withRef, session, takenByIt);
    } else if (!store.holds(withRef)) {
      await settle(withRef, session, true, notHeld);
    } else {
      // Поднята (или стоит в очереди машины): запуск идёт.
      write(row.id, { state: 'running', reason: null, detail: '', lastSeenAt: iso() }, { state: 'starting' });
    }
    return true;
  }

  /**
   * `starting` рецепта прошлого экземпляра: комната ключа уже в архиве — `cancelled`, `start` не зовётся (по sg-98, 5.6
   * ключ архивной комнаты свободен, и создалась бы вторая); иначе `start` тем же ключом (`existing: true` — та же
   * комната), затем взятие.
   */
  async function recoverRecipe(row: DispatchRow, map: WorkMap, cards: BoardItem[], recipeId: string): Promise<boolean> {
    const key = recipeKey(row.cardId, row.id, row.attempts);
    const rooms = map.rooms.filter((room) => room.start?.key === key);
    if (rooms.length > 0 && rooms.every((room) => isRoomArchived(room))) {
      // S4: старт не дошёл до `running` — сессии ключа (архив их не закрывает) остались от доски и закрываются.
      await settle(row, () => cleanupKey(row), row.runRef !== null, { state: 'cancelled', reason: null });
      return true;
    }
    const card = cards.find((item) => item.id === row.cardId);
    if (card === undefined) {
      await settle(row, () => cleanupKey(row), row.runRef !== null, { state: 'cancelled', reason: 'card-gone' });
      return true;
    }
    await runRecipe(row, card, recipeId);
    return true;
  }

  async function retryOrphans(): Promise<void> {
    for (const [id, tries] of [...orphans]) {
      const row = store.get(id);
      if (row === null || row.state !== 'starting') {
        orphans.delete(id);
        continue;
      }
      if (await recoverStarting(row)) {
        orphans.delete(id);
      } else if (tries + 1 >= BOARD_READ_FAILURES_MAX) {
        orphans.delete(id);
        if (row.taskRunId != null && row.runRef === null) {
          pauseStart(row);
        } else if (row.trigger === 'schedule' && !isOwnRow(row)) {
          // Чтение так и не удалось. Одна ссылка не подтверждает, что сессия создана этим таймером.
          await settle(row, null, row.runRef !== null, staleTimer);
        } else {
          // S2: закрываем сессию и возвращаем карточку и попытку, чтобы не завести вторую сессию.
          await settle(row, releaseOf(row), row.runRef !== null, { state: 'waiting', reason: null, patch: { attempts: Math.max(0, row.attempts - 1) } });
        }
      } else {
        orphans.set(id, tries + 1);
      }
    }
  }

  async function tick(): Promise<void> {
    if (ticking || stopped) return;
    ticking = true;
    spacingEnds = null;
    try {
      const at = now();
      store.markTick(iso(at));
      const gap = pendingGap;
      pendingGap = null;
      if (gap !== null) catchUpAll({ from: gap.from, to: at });
      await retryOrphans();
      await sweepLeftovers();
      await watchReturning();
      await retryLeftovers();
      // Повтор захвата — до разбора живых: запись, вошедшая в `capturing` на этом тике, захватывается один раз.
      await watchCapturing();
      await watchRuns(tickReader());
      // После сна и после recover() этот тик ничего не стартует: сроки уже разведены (Review Focus 5). Явное «сейчас»
      // человека после recover() не ждёт следующего тика: иначе Run из Agents ждал бы до минуты при «Starts in 0:00».
      const due = asked;
      asked = new Set();
      if (gap === null) await startDue(holdStarts ? due : undefined);
      holdStarts = false;
      // Исполнителя могли закрыть и мимо хоста (инструмент агента, worktree), а письмо — не дойти с первого раза.
      await releaseEndedRuns(store.db);
      await deliverTaskLetters(store.db, log);
    } catch (error) {
      log(`board dispatcher: the tick failed: ${message(error)}`);
    } finally {
      ticking = false;
      const soon = wakeSoon;
      wakeSoon = false;
      arm(soon ? 0 : spacingEnds === null ? tickMs : Math.min(tickMs, Math.max(0, spacingEnds - now())));
    }
  }

  /** Явное «сейчас» человека: ближайший тик — без задержки, и тик после `recover()` эту запись не держит. */
  function startSoon(rowId: string): void {
    asked.add(rowId);
    if (ticking) wakeSoon = true;
    else arm(0);
  }

  /** Тик без ожидания минутного шага. Сон машины разбирает `onTimer`: опоздавший таймер и паузу после сна не трогаем. */
  function recheck(): void {
    if (ticking) wakeSoon = true;
    else if (!afterSleep && now() - armedFor <= 2 * tickMs) arm(0);
  }

  function onTimer(): void {
    timer = null;
    if (stopped) return;
    const at = now();
    if (!afterSleep && at - armedFor > 2 * tickMs) {
      // Машина спала: таймер опоздал больше чем на два шага. Медленный тик сюда не попадает — следующий таймер ставится
      // после его конца. Сроки разбираются после BOARD_WAKE_DELAY_MS, с догонкой разрыва от момента постановки таймера.
      afterSleep = true;
      sleepFrom = armedFor - armedDelay;
      arm(BOARD_WAKE_DELAY_MS);
      return;
    }
    if (afterSleep) {
      afterSleep = false;
      pendingGap = { from: sleepFrom, to: at };
    }
    void tick();
  }

  function arm(delayMs: number): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!started || stopped) return;
    armedDelay = delayMs;
    armedFor = now() + delayMs;
    timer = setTimeout(onTimer, delayMs);
    timer.unref?.();
  }

  // ---- перенос человеком (этап 5, 5.3г.4) ----

  const ruleColumn = (from: MovedFrom): 'in-progress' | 'review' => (from === 'backlog' ? 'in-progress' : 'review');

  /** Действующее правило колонки: о запуске из In progress окно предупреждает до переноса. */
  async function columnRule(projectPath: string, column: TaskColumn): Promise<ReturnType<ScheduleStore['list']>[number] | null> {
    const wanted = await projectKey(projectPath);
    for (const schedule of deps.rules?.schedules.list() ?? []) {
      if (schedule.kind === 'column' && schedule.state === 'active' && schedule.columnKey === column
        && await projectKey(schedule.projectPath) === wanted) return schedule;
    }
    return null;
  }

  /**
   * Останавливает выделенный запуск и дожидается этого. Запись гасится первой, чтобы тик не разобрал закрытую сессию как
   * сбой. Не остановился — отказ: назначение остаётся за ним, повтор переноса останавливает снова.
   */
  async function stopTaskRun(run: TaskRun): Promise<void> {
    const row = store.forRun(run.id);
    // Запуск ведёт не диспетчер: остановить его отсюда нельзя.
    if (row === null) throw new HostError('conflict', hostText('boardCardBusy'));
    const live = ALIVE_STATES.has(row.state);
    const paused = isPausedStart(row);
    // Старт, захват и возврат — короткие шаги, которые сами решают судьбу карточки.
    if (ownBusy.has(row.id) || (live && !paused && !['waiting', 'running', 'needs-you'].includes(row.state))) {
      throw new HostError('conflict', hostText('boardCardBusy'));
    }
    ownBusy.add(row.id);
    try {
      // Исход старта неизвестен: сначала закрывается всё, что он мог создать.
      if (paused) {
        for (const session of startedSessions(row, await deps.readMap(row.workProjectPath, row.workId))) {
          await sessions.close({ projectPath: row.workProjectPath, workId: row.workId, sessionId: session.id });
        }
      }
      if (live && write(row.id, { state: 'cancelled', reason: null }, { state: row.state }) === null) throw new HostError('conflict', hostText('boardCardBusy'));
      const stopped = row.target.kind === 'recipe' ? await cleanupKey(row) : await stopDispatchSession(row);
      if (!stopped) {
        if (isOwnRow(row)) ownLeftovers.add(row.id);
        throw new HostError('conflict', hostText('boardStillClosing'));
      }
      if (isOwnRow(row) && (live || ownLeftovers.has(row.id))) await discardCopy(row);
    } finally {
      ownBusy.delete(row.id);
    }
  }

  async function moveTaskByHuman({ projectId, commandId, generation, taskId, version, cancelStart, ...move }: TaskMoveParams): Promise<TaskMoveResult> {
    const command: TaskCommand = { projectId, commandId, generation, actor: TASK_HUMAN };
    const change = { taskId, version };
    const { path: projectPath } = readTaskProject(store.db, projectId);
    const rule = await columnRule(projectPath, 'in-progress') !== null;
    const start = cancelStart === undefined ? null : store.get(cancelStart);
    // Отсчёт уже кончился запуском: переносить и отменять молча нечего. `cancelled` — повтор той же команды.
    if (start !== null && start.state !== 'waiting' && start.state !== 'cancelled') {
      throw new HostError('conflict', hostText('boardCardBusy'), { code: 'task-conflict' });
    }
    const held = start?.state === 'waiting' ? start.id : null;
    const unscheduled = held === null ? undefined : start?.taskRunId ?? undefined;
    const stop = previewTaskMove(store.db, command, change, move, { rule, unscheduled })?.stop;
    // Пока идёт перенос, тик эту запись не поднимает.
    if (held !== null) ownBusy.add(held);
    let result: TaskMoveResult;
    try {
      if (stop) await stopTaskRun(stop);
      result = await moveTask(store.db, command, change, move, { rule, stopped: stop?.id, unscheduled });
      if (held !== null) dispatcher.cancel(held);
    } finally {
      if (held !== null) ownBusy.delete(held);
    }
    // Перенос записан: дальше отказов нет. Повтор команды после новых изменений карточки ничего не запускает.
    const { task, from } = result;
    if (from !== task.column && readTask(store.db, projectId, taskId)?.version === task.version) {
      await deliverTaskLetters(store.db, log).catch((error: unknown) => log(`board dispatcher: could not deliver task letters: ${message(error)}`));
      dispatcher.cardChanged(projectPath, task.number);
      if (move.requires?.includes('start-rule') || (task.column === 'review' && from === 'in-progress')) {
        await dispatcher.ruleAfterMove(task.number, projectPath, from as MovedFrom);
      }
    }
    return result;
  }

  /**
   * «As agent»: запись и сессия получают уже выбранную модель, и история показывает именно её.
   * У вендора без выбора модели в записи пусто, что бы ни было выбрано.
   */
  const roleModel = async (role: string, provider: string, choice: string | null): Promise<string | null> =>
    role.startsWith('parley:') && deps.runModel !== undefined ? deps.runModel(role, provider, choice) : choice;

  async function moveTasksByHuman(command: TaskCommand, moves: readonly TaskBulkMove[], place: TaskPlace & Pick<TaskMove, 'toColumn'>): Promise<TaskBulkResult> {
    const { toColumn } = place;
    const { path: projectPath } = readTaskProject(store.db, command.projectId);
    const [rule, review] = [await columnRule(projectPath, 'in-progress'), await columnRule(projectPath, 'review')];
    const confirmed = new Set(moves.filter(({ requires }) => requires?.includes('start-rule')).map(({ taskId }) => taskId));
    // Те же переносы, после которых правило ставит и `moveTaskByHuman`.
    const starts = (tasks: TaskBulkResult['tasks']) => tasks.filter(({ id, from }) => from !== toColumn
      && (toColumn === 'in-progress' ? confirmed.has(id) : review !== null && toColumn === 'review' && from === 'in-progress'));
    const result = await moveTasks(store.db, command, moves, place, { rule: rule !== null, check: (tasks) => {
      const workId = (toColumn === 'review' ? review : rule)?.workId;
      if (workId && starts(tasks).length > 0) checkWaiting(workId, starts(tasks).length);
    } });
    // Как и у одной карточки: повтор команды после новых изменений ничего не запускает.
    const current = ({ id, version, from }: TaskBulkResult['tasks'][number]): boolean => from !== toColumn && readTask(store.db, command.projectId, id)?.version === version;
    for (const task of result.tasks) if (current(task)) dispatcher.cardChanged(projectPath, task.number);
    for (const task of starts(result.tasks)) if (current(task)) await dispatcher.ruleAfterMove(task.number, projectPath, task.from as MovedFrom);
    return result;
  }

  /** Отменяет перенос командой `undo`: очередь, которую поставило правило этого переноса, снимается вместе с ним. */
  async function undoing<T>(undo: (queued: (run: TaskRun, kept: boolean) => boolean) => Promise<T>): Promise<T> {
    const dropped: DispatchRow[] = [];
    const result = await undo((run, kept) => {
      const row = store.forRun(run.id);
      if (row?.state !== 'waiting') return false;
      if (kept) return true;
      if (row.trigger !== 'rule:in-progress') return false;
      const gone = store.update(row.id, { state: 'cancelled', reason: null, doneAt: iso() }, { state: 'waiting' });
      if (gone !== null) dropped.push(gone);
      return gone !== null;
    });
    for (const row of dropped) changed(row);
    return result;
  }

  async function undoMove({ projectId, commandId, generation, moveCommandId }: Parameters<BoardDispatcher['undoMove']>[0]): Promise<TaskResult> {
    const result = await undoing((queued) => undoTaskMove(store.db, { projectId, commandId, generation, actor: TASK_HUMAN }, moveCommandId, queued));
    dispatcher.cardChanged(readTaskProject(store.db, projectId).path, result.task.number);
    return result;
  }

  async function undoMoves(command: TaskCommand, moveCommandId: string): Promise<TaskBulkResult> {
    const result = await undoing((queued) => undoTaskMoves(store.db, command, moveCommandId, queued));
    const { path: projectPath } = readTaskProject(store.db, command.projectId);
    for (const { number } of result.tasks) dispatcher.cardChanged(projectPath, number);
    return result;
  }

  // ---- снятие ожидания ----

  async function reconcile(cardProjectPath: string, cardId: string): Promise<void> {
    const rows = store
      .listProject(cardProjectPath)
      .filter((row) => row.cardId === cardId && (row.state === 'waiting' || row.state === 'running' || row.state === 'needs-you'));
    if (rows.length === 0) return;
    const card = (await deps.readCards(cardProjectPath)).find((item) => item.id === cardId);
    for (const row of rows) {
      if (row.state === 'waiting' || isPausedStart(row)) {
        // C5: ход самого человека — не `card-gone`; ту причину пишет только тик, заметив перемену сам.
        if (!canStartOn(row.trigger, card, isStored(row)) || !store.isCurrent(row)) dispatcher.cancel(row.id);
      } else if (row.trigger !== 'rule:review' && card?.taken !== row.runRef) {
        // Человек вернул или переотправил карточку: запись снимается, карточка не двигается.
        const wrote = write(row.id, { state: 'cancelled', reason: null }, { state: row.state });
        // Агент `own`: остановка, ожидание выхода процесса, затем удаление копии (Р10, «Уборка»).
        if (wrote !== null && isOwnRow(row) && !ownBusy.has(row.id)) await releaseOwn(row);
      }
    }
  }

  function requireRole(role: string): void {
    try {
      roleFromId(role);
    } catch {
      throw new HostError('bad_request', hostText('boardUnknownRole', { role }));
    }
  }

  function checkWaiting(workId: string, more = 1): void {
    if (store.waiting(workId) + more > BOARD_WAITING_MAX) {
      throw new HostError('conflict', hostText('boardTooManyWaiting', { max: BOARD_WAITING_MAX }));
    }
  }

  function checkAgentRun(workId: string, role: string): void {
    const live = store.listByState([...ALIVE_STATES]).find(row =>
      row.trigger === 'run' && row.target.kind === 'role' && row.target.role === role);
    if (live) {
      const stem = role.replace(/^parley:/, '');
      throw new HostError('conflict', hostText('agentAlreadyWorking', { agent: deps.agentName?.(stem) ?? stem, card: live.cardId }));
    }
    checkWaiting(workId);
  }

  const dispatcher: BoardDispatcher = {
    moveTask: moveTaskByHuman,
    moveTasks: moveTasksByHuman,
    undoMove,
    undoMoves,
    checkAgentRun,
    checkWaiting,
    async startRule(cardId, projectPath, from) {
      const rules = deps.rules;
      if (!rules) return null;
      // Правило ищется по всем путям проекта, как доска показывает его чип: путь окна может быть worktree или другим написанием.
      const wanted = projectPath ? await projectKey(projectPath) : null;
      const keyed = [];
      for (const schedule of rules.schedules.list()) {
        if (schedule.kind !== 'column' || schedule.state !== 'active' || (from && schedule.columnKey !== ruleColumn(from))) continue;
        const key = await projectKey(schedule.projectPath);
        if (wanted === null || key === wanted) keyed.push({ schedule, key });
      }
      const candidates = [];
      for (const key of new Set(keyed.map(row => row.key))) {
        const card = (await deps.readCards(key)).find(item => item.id === cardId);
        // Карточку ведёт флоу: правило колонки на ней ничего не запускает.
        if (!card || card.taken === 'flow') continue;
        const column = from ? (card.state === ruleColumn(from) ? ruleColumn(from) : null)
          : card.state === 'review' ? 'review' : card.state === 'backlog' ? 'in-progress' : null;
        const rule = keyed.find(row => row.key === key && row.schedule.columnKey === column)?.schedule;
        if (rule && column) candidates.push({ rule, card, column });
      }
      if (candidates.length === 0) return null;
      if (candidates.length > 1) throw new HostError('conflict', hostText('boardRuleProjectAmbiguous'));
      const { rule, card, column } = candidates[0]!;
      const cardProjectPath = (await sharedProjectPaths(rule.projectPath)).context.projectPath;
      const reviewAt = card.review;
      if (from === 'review' && reviewAt) {
        const existing = store.listProject(cardProjectPath).find(row => row.cardId === cardId
          && row.trigger === 'rule:review' && row.scheduleId === rule.id && row.createdAt >= reviewAt);
        if (existing) return existing;
      }
      const { workId } = rule;
      if (!workId) throw new HostError('bad_request', hostText('activeTargetWorkspace'));
      const checkCurrent = () => {
        if (!isDeepStrictEqual(rule, rules.schedules.get(rule.id))) throw new HostError('conflict', hostText('scheduleEdited'));
        if (rules.schedules.workStatus(rule.projectPath, workId) !== 'active') throw new HostError('conflict', hostText('activeTargetWorkspace'));
      };
      const agent = await ruleAgent(rules, rule);
      if (!agent) return null;
      const trigger = column === 'review' ? 'rule:review' : 'rule:in-progress';
      const prompt = await rulePrompt(rule, { cardId, cardProjectPath }, card);
      const dispatch = dispatcher.delegate({
        cardId, cardProjectPath, workProjectPath: rule.projectPath, workId,
        trigger, scheduleId: rule.id, prompt,
        target: { kind: 'role', role: agent.id }, provider: rule.provider, model: rule.model,
        worktree: await isGitRepo(rule.projectPath), beforeInsert: checkCurrent, onMove: from !== undefined,
      });
      if (!from) return dispatch;
      // Второй явный ход может успеть сюда до вставки первого. Вставка проверяет aliveFor синхронно.
      return dispatch.catch(error => {
        const existing = store.aliveFor(cardProjectPath, cardId, trigger);
        if (existing) return existing;
        throw error;
      });
    },
    async ruleAfterMove(cardId, projectPath, from) {
      try {
        await dispatcher.startRule(cardId, projectPath, from);
      } catch (error) {
        const line = firstLine(message(error));
        const cause: HostText = line === '' ? hostText('boardStartFailedNoCause')
          : error instanceof HostError ? { english: line, in: (locale) => firstLine(error.displayMessage(locale)) }
          : plain(line);
        log(`board dispatcher: the column rule of card ${cardId} did not start: ${cause.english}`);
        try {
          deps.notify({ cardId, text: ruleFailed(cardId, cause) });
        } catch (notifyError) {
          log(`board dispatcher: could not notify about card ${cardId}: ${message(notifyError)}`);
        }
      }
    },
    async delegate(input) {
      const trigger = input.trigger ?? 'delegate';
      const target = input.target;
      if (target.kind === 'role') requireRole(target.role);
      if (isInbox(input.cardProjectPath)) throw new HostError('bad_request', hostText('boardInboxCard'));
      if (target.kind === 'recipe') {
        // Рецепт проверяется по каталогу хоста (`recipes.list`) до записи.
        const name = target.recipeId.trim() === '' ? null : await deps.recipeName(input.workProjectPath, target.recipeId).catch(() => null);
        if (name === null) throw new HostError('bad_request', hostText('boardUnknownRecipe', { recipe: target.recipeId }));
      }
      const card = (await deps.readCards(input.cardProjectPath)).find((item) => item.id === input.cardId);
      if (card === undefined || card.id === null) throw new HostError('not_found', hostText('boardCardGone'));
      if (!canStartOn(trigger, card, dbTaskProject(store.db, input.cardProjectPath) !== null)) throw new HostError('conflict', hostText('boardCardNotFree'));
      if ((trigger === 'rule:review' || trigger === 'rule:in-progress') && store.capturing(input.cardProjectPath, input.cardId)) {
        throw new HostError('conflict', hostText('boardCardBusy'));
      }
      const model = target.kind === 'role' ? await roleModel(target.role, input.provider, input.model ?? null) : input.model ?? null;
      let prompt = input.prompt ?? '';
      if (trigger === 'schedule') {
        const timer = timerForCard(input, card);
        if (timer === null || await timerMode(timer) === null) throw new HostError('conflict', hostText('scheduleEdited'));
        prompt = scheduleFingerprint(timer);
      }
      const check = (): void => {
        if (store.aliveFor(input.cardProjectPath, input.cardId, trigger) !== null) throw new HostError('conflict', hostText('boardCardBusy'));
        if (trigger === 'run' && target.kind === 'role') checkAgentRun(input.workId, target.role);
        else checkWaiting(input.workId);
        input.beforeInsert?.();
        if (trigger === 'schedule') {
          const timer = timerForCard(input, card);
          if (timer === null || scheduleFingerprint(timer) !== prompt) throw new HostError('conflict', hostText('scheduleEdited'));
        }
      };
      const row = await store.enqueue({
        ...unstarted, cardProjectPath: input.cardProjectPath, workProjectPath: input.workProjectPath, cardId: input.cardId, workId: input.workId,
        // Решение 14: у рецепта рабочие копии решают его строки — «Own worktree» записи не действует.
        trigger, scheduleId: input.scheduleId ?? null, target, provider: input.provider, model, worktree: target.kind === 'recipe' ? false : input.worktree, prompt,
        startAt: iso(now() + (input.start === 'now' ? 0 : BOARD_START_DELAY_MS)),
      }, { check, onMove: input.onMove ?? false }).catch((error: unknown) => { throw asCardBusy(error); });
      changed(row);
      if (input.start === 'now') startSoon(row.id);
      return row;
    },
    async createTask(command, fields, { role, ...place }, parts = {}) {
      requireRole(role);
      const cardProjectPath = readTaskProject(store.db, command.projectId).path;
      if (isInbox(cardProjectPath)) throw new HostError('bad_request', hostText('boardInboxCard'));
      const model = await roleModel(role, place.provider, place.model);
      let row: DispatchRow | null = null;
      const result = await createTask(store.db, command, fields, { ...parts, input: { ...parts.input, agent: { role, ...place } }, also: (tx, task) => {
        checkWaiting(place.workId);
        row = store.attach(tx, {
          ...unstarted, ...place, model, cardProjectPath, cardId: task.number, trigger: 'delegate', target: { kind: 'role', role }, prompt: '', startAt: iso(),
        });
      } });
      if (row !== null) {
        changed(row);
        startSoon((row as DispatchRow).id);
      }
      return result;
    },
    cancel(rowId) {
      const row = store.get(rowId);
      if (row === null || (row.state !== 'waiting' && row.state !== 'starting' && !isPausedStart(row))) return null;
      // Для `starting` — только смена состояния: уборку делает шаг старта на следующей проигранной условной записи.
      if (isStored(row) && row.state !== 'waiting') {
        // Сессия, возможно, уже есть: сначала записывается намерение остановки, карточку освободит её подтверждённый конец.
        const paused = isPausedStart(row);
        const stopping = write(rowId, {
          state: 'returning', reason: null, detail: '', returnTo: { state: 'cancelled', reason: null }, returnTries: 0,
        }, { state: row.state });
        // Идущий старт уберёт за собой сам, у паузы шага старта нет.
        if (stopping !== null && paused) void finishReturning(rowId).catch((error: unknown) => log(`board dispatcher: could not cancel ${rowId}: ${message(error)}`));
        return stopping;
      }
      return write(rowId, { state: 'cancelled', reason: null }, { state: row.state });
    },
    startNow(rowId) {
      const row = write(rowId, { startAt: iso() }, { state: 'waiting' });
      if (row !== null) startSoon(row.id);
      return row;
    },
    async retry(rowId) {
      const row = store.get(rowId);
      if (row?.state === 'needs-you' && row.reason === 'vendor-error' && row.target.kind === 'role') return retryRefused(row);
      if (row === null || (row.state !== 'failed' && row.state !== 'expired' && row.state !== 'cancelled')) return null;
      if (row.trigger === 'schedule') throw new HostError('conflict', hostText('boardScheduledCardRetry'));
      if (row.attempts >= BOARD_ATTEMPTS_MAX) return null;
      if (store.aliveFor(row.cardProjectPath, row.cardId, row.trigger) !== null) return null;
      // S3: отметка уборки прошлой попытки рецепта снимается ниже (`retries: 0`) — сначала её ключ дочищается; не вышло —
      // отметка остаётся (дочистит тик), человеку — «ещё закрываем».
      if (row.target.kind === 'recipe' && row.retries > 0 && !(await cleanupKey(row))) {
        throw new HostError('conflict', hostText('boardStillClosing'));
      }
      // «Start again» — новый отсчёт ожидания (BOARD_WAIT_MAX_MS считается от createdAt) и новая попытка (retries = 0).
      if (row.trigger === 'run' && row.target.kind === 'role') checkAgentRun(row.workId, row.target.role);
      const at = now();
      const again = await store.requeue(row, {
        state: 'waiting', reason: null, detail: '', retries: 0, returnTo: null, returnTries: 0,
        startAt: iso(at + BOARD_START_DELAY_MS), createdAt: iso(at), doneAt: null,
      }).catch((error: unknown) => { throw asCardBusy(error); });
      if (again !== null) changed(again);
      return again;
    },
    scheduledStartAllowed,
    async cancelScheduledStart(ref, problem) {
      const row = store.scheduledForSession(ref);
      if (isScheduledRefusal(row)) return;
      if (canLaunchScheduled(row) && problem !== undefined) {
        const returning = write(row.id, {
          state: 'returning', reason: 'start-failed', ...detailFields(problem),
          returnTo: { state: 'failed', reason: 'start-failed' }, returnTries: 0,
        }, { state: row.state });
        if (returning !== null) await finishReturning(returning.id);
      } else if (canLaunchScheduled(row) || row?.state === 'cancelled') await settle(row, ref, true, staleTimer, true);
      else await closeQuiet(ref);
    },
    keepWaiting(rowId) {
      const paused = store.get(rowId);
      if (paused !== null && isPausedStart(paused)) {
        const again = write(rowId, { state: 'starting', reason: null, detail: '' }, { state: 'needs-you' });
        if (again !== null) orphans.set(rowId, 0);
        return again;
      }
      return write(rowId, { state: 'running', reason: null, detail: '', ackAt: iso() }, { state: 'needs-you' });
    },
    clear(rowId) {
      const row = store.get(rowId);
      // S5: и `cancelled` с причиной (окно предлагает Clear и для неё) — без причины.
      const clearable = row !== null && (row.state === 'failed' || row.state === 'expired' || (row.state === 'cancelled' && row.reason !== null));
      if (row === null || !clearable) return null;
      return write(rowId, { state: 'cancelled', reason: null, detail: '' }, { state: row.state });
    },
    cardChanged(cardProjectPath, cardId) {
      void reconcile(cardProjectPath, cardId).catch((error: unknown) => {
        log(`board dispatcher: could not check card ${cardId} after a change: ${message(error)}`);
      });
    },
    list(cardProjectPath) {
      return store.listProject(cardProjectPath);
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tick,
    async recover() {
      const at = now();
      const ticked = store.tickedAt();
      const from = ticked === null ? at : Date.parse(ticked);
      catchUpAll({ from: Number.isNaN(from) ? at : from, to: at });
      let copies: FoundCopies[] = [];
      try {
        copies = await reapCopies();
      } catch (error) {
        log(`board dispatcher: could not stop the processes left in agent copies: ${message(error)}`);
      }
      for (const row of store.listByState(['starting'])) { // конечный список; записи этого экземпляра не трогаются
        if (own.has(row.id) || !sane(row, ['starting'])) continue;
        try {
          if (!(await recoverStarting(row))) orphans.set(row.id, 1);
        } catch (error) {
          log(`board dispatcher: could not recover ${row.id}: ${message(error)}`);
        }
      }
      // Копии `own`: живых записей остаются (`capturing` повторит тик), прочие удаляются.
      try {
        await sweepCopies(copies);
      } catch (error) {
        log(`board dispatcher: could not sweep agent copies: ${message(error)}`);
      }
      // `returning` доводит тик; первый тик после recover() не стартует ничего.
      holdStarts = true;
      store.markTick(iso(at));
      // S7: завершённые записи сверх BOARD_FINISHED_PER_CARD на карточку и строки starts старше суток.
      try {
        store.prune(BOARD_FINISHED_PER_CARD);
      } catch (error) {
        log(`board dispatcher: could not prune old records: ${message(error)}`);
      }
    },
    sign(ref, at) {
      const key = refKey(ref);
      if (at > (signs.get(key) ?? 0)) signs.set(key, at);
    },
    recheck,
    async need(ref, kind) {
      const row = store.listByState(['running', 'needs-you']).find((candidate) =>
        isOwnRow(candidate) && candidate.workId === ref.workId && candidate.workProjectPath === ref.projectPath
        && runSessionId(candidate) === ref.sessionId);
      if (row === undefined) return;
      try {
        // Сдано раньше события (`report(done)` или карточка в Review этим запуском), а тика ещё не было: как в `watchOwn`,
        // сдача важнее `need` — захват, а не остановка с потерей работы. Не прочесть — прежняя остановка.
        const submitted = await Promise.all([deps.readCards(row.cardProjectPath), deps.readMap(row.workProjectPath, row.workId)]).then(
          ([cards, map]) => {
            const card = cards.find((item) => item.id === row.cardId);
            const reported = map.sessions.find((candidate) => candidate.id === ref.sessionId)?.result === 'done';
            return reported || (card?.state === 'review' && row.runRef !== null && card.taken === row.runRef) ? { card } : null;
          },
          (error: unknown) => {
            log(`board dispatcher: could not read the result of ${row.id} before a stop: ${message(error)}`);
            return null;
          },
        );
        if (submitted !== null) {
          await beginCapture(row, submitted.card);
          return;
        }
        await stopOwn(row, ownNeedReason(kind));
      } catch (error) {
        log(`board dispatcher: could not stop ${row.id} after a question: ${message(error)}`);
      }
    },
    hasScheduledPromptDispatch(ref) {
      return promptDispatch(ref) !== undefined;
    },
    refuseScheduledPrompt(ref, kind) {
      const row = promptDispatch(ref);
      if (row === undefined) return false;
      const reason = ownNeedReason(kind);
      const detail = hostText(kind === 'approval' ? 'boardScheduledApprovalDenied' : 'boardScheduledQuestionDenied');
      failScheduledProcess(row, reason, detail);
      return true;
    },
    failScheduledStartup(ref, problem) {
      const row = promptDispatch(ref);
      if (row === undefined || isOwnRow(row)) return false;
      failScheduledProcess(row, 'start-failed', problem);
      return true;
    },
    watched() {
      return store.listByState(['running', 'needs-you']).flatMap((row) => {
        if (runRoomId(row) !== null) return roomRefs.get(row.id) ?? [];
        const ref = runRefOf(row);
        return ref === null ? [] : [ref];
      });
    },
    start() {
      if (started) return;
      started = true;
      stopped = false;
      arm(tickMs);
    },
    stop() {
      stopped = true;
      started = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
  return dispatcher;
}
