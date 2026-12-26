import { randomUUID } from 'node:crypto';
import { mkdirSync, watch } from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import {
  RULE_PROMPT_MAX, ALIVE_STATES, AGENT_DESCRIPTION_MAX, AGENT_FILE_STEM, AGENT_MODES_READY, agentFileText, agentStemExhausted, agentStemFromName, agentsDir,
  SharedStateError, TASK_HUMAN, TASK_SYSTEM, TaskStoreError, addBacklogItem, createTask, dbTaskProject, isGitRepo, removeBacklogItem, removeTask,
  sharedProjectPaths, workDb,
  isOwnSession, agentFileUpdate, listAgentProposals, listParleyAgents, agentModel, modelIdError, parseAgentFile, readParleyAgent, markAgentProposal, returnAgentProposal, takeAgentProposal,
} from '@parley/core';
import type { AgentMode, BoardItem, DispatchRow, DispatchState, ParleyAgent, ProviderEntry, SessionActivity } from '@parley/core';
import { sessionAttention } from '@parley/core/attention';
import type { AppLocale } from '@parley/core/i18n';
import type { AgentActivityItem, AgentActivityState, AgentDetail, AgentProposalView, AgentRunDetail, AgentRunView, AgentSummary, HostNotice, Params, Result, SchedulePauseReason, ScheduleView, SessionRef } from '@parley/protocol';
import { requestLocale, type AnyHandler, type Handler, type RequestInfo } from '../context.js';
import { knownMap, readProjectCards } from '../backlog/take-card.js';
import { storedProject } from '../backlog/task-access.js';
import { projectKey } from '../board/dispatcher.js';
import type { BoardDispatcher } from '../board/dispatcher.js';
import type { DispatchStore } from '../board/dispatch-store.js';
import { runSessionId } from '../board/observe.js';
import type { AgentModeStatus } from '../parley-agents/agent-modes.js';
import { HostError } from '../errors.js';
import { hostText, type HostText } from '../host-text.js';
import { DRAFT_AGENT_FILE, RUN_MINUTES_DEFAULT } from '../parley-agents/run-executor.js';
import { AGENT_RUNS_KEEP, DRAFT_AGENT, RUN_SPENT_WINDOW_MS } from '../parley-agents/runs.js';
import type { AgentRun, AgentRuns } from '../parley-agents/runs.js';
import { nextDue, RUN_MINUTES_PER_DAY, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_EXPIRY_DAYS, SCHEDULE_FAILURES_MAX, SCHEDULES_MAX } from '../parley-agents/schedule-rules.js';
import type { AgentSchedule, PauseReason } from '../parley-agents/schedule-rules.js';
import { hasUsableNumbers } from '../parley-agents/schedules.js';
import type { ScheduleStore } from '../parley-agents/schedules.js';
import type { Scheduler } from '../parley-agents/scheduler.js';
import { agentSeen, requireSeen, scheduleSeen } from '../agent/record-seen.js';
import { safeError } from './backlog.js';
import { dispatchViewOf } from './board-dispatch.js';
import { sendHumanLetter } from '../rooms/rooms-service.js';

/** Запись и удаление идут по одному: два `save` подряд не теряют друг друга, `exists` не гонится с записью. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

const summary = (agent: ParleyAgent): AgentSummary => ({
  stem: agent.stem, id: agent.id, name: agent.name, description: agent.description, tools: [...agent.tools],
  mode: agent.mode, color: agent.color, ...(agent.provider !== undefined ? { provider: agent.provider } : {}),
  ...(agent.model !== undefined ? { model: agent.model } : {}),
  ...(agent.role !== undefined ? { role: agent.role } : {}), hash: agent.hash,
});

/** Карточка запуска там, где проект хранит задачи. `remove` убирает её, если запуск не состоялся; тронутую человеком оставляет. */
async function addRunCard(projectPath: string, sharedPath: string, task: string, actor: string): Promise<{ id: string; remove(): Promise<void> }> {
  const title = task.split(/[\r\n]/, 1)[0]!.slice(0, 120);
  const project = dbTaskProject(workDb(), sharedPath);
  if (project) {
    const command = () => ({ projectId: project.id, commandId: randomUUID(), actor, generation: project.generation });
    const { task: card } = await createTask(workDb(), command(), { title, description: task });
    return { id: card.number, remove: async () => {
      try { await removeTask(workDb(), command(), { taskId: card.id, version: card.version }); }
      catch (error) { if (!(error instanceof TaskStoreError && (error.code === 'task-conflict' || error.code === 'task-not-found'))) throw error; }
    } };
  }
  const card = await addBacklogItem(projectPath, { title, details: task });
  return { id: card.id, remove: async () => {
    if (card.appendedVersion === undefined) return;
    try { await removeBacklogItem(projectPath, card.id, { expectedVersion: card.appendedVersion }); }
    catch (error) { if (!(error instanceof SharedStateError && error.code === 'backlog-conflict')) throw error; }
  } };
}

export function dispatchAgentCard(
  dispatcher: Pick<BoardDispatcher, 'checkAgentRun' | 'checkWaiting' | 'delegate'>,
  params: { workId?: string | null | undefined; projectPath: string; task: string; agentId: string; provider: string; model?: string | null | undefined; mode?: AgentMode },
  source: { trigger: 'run'; start: 'now' } | { trigger: 'schedule'; start: 'now' | 'countdown'; scheduleId: string; beforeInsert(): void },
  /** Последняя сверка в очереди правок агентов: дальше файл агента окно не сменит, пока запуск не записан. */
  check?: () => Promise<void>,
) {
  const { workId, projectPath, task } = params;
  if (!workId) throw new HostError('bad_request', hostText('activeTargetWorkspace'));
  if (!path.isAbsolute(projectPath) || projectPath.includes('\0')) throw new HostError('bad_request', hostText('absoluteProjectPath'));
  return serialized(async () => {
    const work = await knownMap(projectPath, workId).catch(() => null);
    if (work?.map.work.status !== 'active') throw new HostError('not_found', hostText('activeTargetWorkspace'));
    const cardProjectPath = (await sharedProjectPaths(projectPath)).context.projectPath;
    // «Один живой Run на агента» — только для Run из окна; тик расписания пропускает лишь свою живую запись (`previous-card-open`).
    if (source.trigger === 'run') dispatcher.checkAgentRun(workId, params.agentId);
    else dispatcher.checkWaiting(workId);
    // Kimi хранит доверие к точной папке, поэтому Session-таймер запускается в папке проекта.
    const kimiTimer = source.trigger === 'schedule' && params.mode === 'session' && params.provider === 'kimi';
    // Агент `own` работает в отдельной копии, которую назначит диспетчер, а не в worktree (задача 11.2 плана agents v2).
    const worktree = params.mode !== 'own' && !kimiTimer && await isGitRepo(projectPath);
    if (source.trigger === 'schedule') source.beforeInsert();
    await check?.();
    const card = await addRunCard(projectPath, cardProjectPath, task, source.trigger === 'run' ? TASK_HUMAN : TASK_SYSTEM);
    try {
      const row = await dispatcher.delegate({
        cardProjectPath, workProjectPath: projectPath, workId, cardId: card.id, ...source,
        target: { kind: 'role', role: params.agentId }, provider: params.provider, model: params.model ?? null, worktree,
      });
      return { kind: 'card' as const, cardId: card.id, dispatchId: row.id };
    } catch (error) {
      await card.remove();
      throw error;
    }
  });
}

/** Длина задания «Run now» после обрезки пробелов: 1–2000 знаков. */
export const AGENT_RUN_TASK_MAX = 2000;
/** Знак NUL в задании: процесс с ним в аргументе не стартует. Тем же правилом задание проверят методы расписаний. */
export const agentRunTaskHasNul = (task: string): boolean => task.includes('\0');

/** Что методам запусков нужно от хоста; без этого методы запусков не регистрируются. */
export interface AgentRunMethodDeps {
  runs: Pick<AgentRuns, 'submit' | 'get' | 'list' | 'cancel' | 'aliveManual' | 'alive' | 'spentMinutes' | 'reservedMinutes' | 'cancelMany'>;
  providers(): Promise<Record<string, ProviderEntry>>;
  /** `agentRunReady`: причина отказа или `null`. */
  ready(entry: ProviderEntry): Promise<string | null>;
  session?: {
    dispatcher: Pick<BoardDispatcher, 'checkAgentRun' | 'checkWaiting' | 'delegate'>;
    readiness(entry: ProviderEntry, mode?: 'session' | 'own'): Promise<AgentModeStatus>;
    scheduledProblem?(entry: ProviderEntry, projectPath: string): Promise<HostText | null>;
  };
  /** Чтение общей ленты напрямую из Side DB, независимо от лимита `agents.runs`. */
  activity?: {
    db: DatabaseSync;
    dispatch: Pick<DispatchStore, 'listAgentActivity' | 'scheduleName' | 'listSchedule' | 'listByState'>;
    activityOf?(ref: SessionRef): SessionActivity | null;
    heldFor?(ref: SessionRef): boolean;
    now?(): number;
  };
  /** Проект есть в снимке работ хоста (тот же признак, что у проверок телефона). */
  projectKnown(projectPath: string): boolean;
  /** Хранилище расписаний и планировщик (задача 4.4); без них методы расписаний не регистрируются. */
  schedules?: {
    store: ScheduleStore;
    /** Планировщик пересчитывает таймер: расписания изменились. */
    rearm(): void;
    runNow?: Scheduler['runNow'];
    /** Настенные часы, мс; в тестах подставные. */
    now?(): number;
  };
}

// Причины паузы протокола и хоста — один набор: расхождение в любую сторону не соберётся.
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const pauseReasonsMatchProtocol: SameUnion<PauseReason, SchedulePauseReason> = true;

/**
 * Причина паузы предложением, которое подставляется в уведомление после двоеточия. `Record` по `PauseReason`: новая причина не соберётся,
 * пока у неё нет фразы. `tool-escape` не обвиняет агента: запуск мог остановить хук или чужой сервер MCP самого CLI.
 */
const PAUSE_SENTENCE: Record<PauseReason, string> = {
  human: 'it was paused by you',
  failures: `it failed ${SCHEDULE_FAILURES_MAX} times with no successful run in between`,
  'dispatch-failed': 'the scheduled card could not run',
  'needs-you': 'the scheduled card needs your attention',
  'needs-human': 'the agent asked for your attention',
  expired: 'its schedule period ended and it stops until you resume it',
  'workspace-archived': 'its workspace is archived',
  'agent-changed': 'the agent file changed after the schedule was saved',
  'agent-missing': 'the agent file is missing or invalid',
  'session-unavailable': 'the provider configuration cannot run a scheduled session without permission prompts',
  'target-unavailable': 'its saved run target is unavailable',
  'resave-required': 'it must be saved again to approve full access for unattended sessions',
  'tool-escape': "something outside the agent's tools ran during a run, so schedules on the same CLI are paused",
};

/** Текст уведомления `agent-schedule-paused`: `Schedule for "<имя>" is paused: <причина>.` */
export const scheduleNoticeText = (agentName: string, reason: PauseReason): string => `Schedule for "${agentName}" is paused: ${PAUSE_SENTENCE[reason]}.`;

/** Событие `host.notice` о паузе расписания: сессии нет, `ref` пуст. */
export const scheduleNotice = (agentName: string, reason: PauseReason, at: Date = new Date()): HostNotice => ({
  kind: 'agent-schedule-paused', ref: null, text: scheduleNoticeText(agentName, reason), at: at.toISOString(),
});

/** Пробный запуск по черновику показывается меткой на языке клиента, остальные — своим `stem`. */
const agentLabel = (agent: string, locale: AppLocale | undefined): string =>
  agent === DRAFT_AGENT ? hostText('agentDraftLabel').in(locale) : agent;

/** Явный список полей: новое поле записи наружу само не уйдёт, а `toolRefs` в списке не бывает никогда. */
const runView = (run: AgentRun, locale: AppLocale | undefined): AgentRunView => ({
  id: run.id, scheduleId: run.scheduleId, agent: agentLabel(run.agent, locale),
  agentHash: run.agentHash, projectPath: run.projectPath, task: run.task,
  provider: run.provider, model: run.model, trigger: run.trigger, state: run.state, reason: run.reason, summary: run.summary,
  toolCalls: run.toolCalls, usage: run.usage === null ? null : { ...run.usage }, maxMinutes: run.maxMinutes,
  createdAt: run.createdAt, startedAt: run.startedAt, endedAt: run.endedAt,
});
const runDetail = (run: AgentRun, locale: AppLocale | undefined): AgentRunDetail => ({ ...runView(run, locale), toolRefs: run.toolRefs.map((ref) => ({ ...ref })) });

type ActivityRun = Pick<AgentRun, 'id' | 'agent' | 'task' | 'trigger' | 'scheduleId' | 'state' | 'reason' | 'provider' | 'model' | 'startedAt' | 'endedAt' | 'createdAt'>;

function runActivityState({ state, reason }: ActivityRun): AgentActivityState | null {
  switch (state) {
    case 'queued': case 'running': case 'done': case 'nothing': case 'failed': return state;
    case 'needs_human': return 'waits';
    case 'interrupted': return reason === 'cancelled' ? 'cancelled' : 'failed';
    default: return null; // В том числе пропуск расписания: фактического запуска нет.
  }
}

const CARD_ACTIVITY_STATE: Record<DispatchState, AgentActivityState> = {
  waiting: 'queued', starting: 'running', running: 'running', 'needs-you': 'waits', returning: 'running', capturing: 'running',
  done: 'done', failed: 'failed', cancelled: 'cancelled', expired: 'failed',
};

function cardActivitySource(trigger: DispatchRow['trigger']): AgentActivityItem['source'] {
  switch (trigger) {
    case 'run': return { kind: 'run' };
    case 'schedule': return { kind: 'schedule' };
    case 'rule:in-progress': return { kind: 'rule', name: 'In progress' };
    case 'rule:review': return { kind: 'rule', name: 'Review' };
    default: return { kind: 'card' };
  }
}

const ACTIVITY_PRIORITY: Record<AgentActivityState, number> = {
  waits: 0, running: 1, queued: 2, done: 3, nothing: 3, failed: 3, cancelled: 3,
};

function activityHandler({ db, dispatch, activityOf, heldFor, now = Date.now }: NonNullable<AgentRunMethodDeps['activity']>): Handler<'agents.activity'> {
  const listRuns = db.prepare(`SELECT id, agent, task, trigger, state, reason, provider, model, schedule_id AS scheduleId,
    started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt
    FROM agent_runs WHERE state <> 'skipped' ORDER BY rowid DESC`);

  return async ({ state, limit = 50 }, request) => {
    const locale = requestLocale(request);
    const stamp = now();
    const since = new Date(stamp - RUN_SPENT_WINDOW_MS).toISOString();
    const until = new Date(stamp).toISOString();
    const counters = { running: 0, waits: 0, failed: 0 };
    const entries: Array<{ item: AgentActivityItem; row?: DispatchRow; scheduleId: string | null | undefined }> = [];
    const latest = new Map<string, AgentActivityItem>();
    const add = (item: AgentActivityItem, stem: string, scheduleId: string | null | undefined, row?: DispatchRow) => {
      if (stem !== DRAFT_AGENT) {
        const previous = latest.get(stem);
        if (previous === undefined || item.startedAt > previous.startedAt ||
            (item.startedAt === previous.startedAt && ACTIVITY_PRIORITY[item.state] < ACTIVITY_PRIORITY[previous.state])) {
          latest.set(stem, item);
        }
      }
      if ((item.state === 'running' || item.state === 'waits' || item.state === 'failed') &&
          item.startedAt >= since && item.startedAt <= until) counters[item.state] += 1;
      if (state === undefined || state === item.state) {
        entries.push({ item, scheduleId, ...(row === undefined ? {} : { row }) });
      }
    };

    for (const run of listRuns.all() as unknown as ActivityRun[]) {
      const mapped = runActivityState(run);
      if (mapped === null) continue;
      add({
        kind: 'run', id: run.id, agent: agentLabel(run.agent, locale), title: run.task, provider: run.provider, model: run.model,
        source: { kind: run.trigger === 'schedule' ? 'schedule' : 'run' },
        state: mapped, startedAt: run.startedAt ?? run.createdAt,
        ...(run.startedAt === null ? { notStarted: true } : {}),
        ...(run.endedAt === null ? {} : { endedAt: run.endedAt }),
        ...(run.reason ? { reason: run.reason } : {}),
      }, run.agent, run.scheduleId);
    }

    const works = new Map<string, Promise<Awaited<ReturnType<typeof knownMap>> | null>>();
    const currentSession = async (row: DispatchRow) => {
      const sessionId = runSessionId(row);
      if (sessionId === null || !/^s-\d+$/.test(sessionId)) return null;
      const ref = { projectPath: row.workProjectPath, workId: row.workId, sessionId };
      const key = JSON.stringify([ref.projectPath, ref.workId]);
      let work = works.get(key);
      if (work === undefined) {
        work = knownMap(ref.projectPath, ref.workId).catch(() => null);
        works.set(key, work);
      }
      const session = (await work)?.map.sessions.find(entry => entry.id === sessionId);
      return session === undefined ? null : { ref, session };
    };

    const rows = dispatch.listAgentActivity();
    // До фильтров читаем карту только там, где живое состояние может изменить категорию.
    const liveSessions = new Map(await Promise.all(rows
      .filter(row => row.state === 'starting' || row.state === 'running')
      .map(async row => [row.id, await currentSession(row)] as const)));
    for (const row of rows) {
      if (row.target.kind !== 'role' || !row.target.role.startsWith('parley:')) continue;
      let mapped = CARD_ACTIVITY_STATE[row.state];
      // Отмена или истечение в очереди сохраняют runRef и attempts предыдущей попытки.
      let notStarted = row.state === 'waiting' || row.state === 'expired' || row.attempts === 0 ||
        (row.state === 'cancelled' && row.doneAt !== null && row.doneAt < row.startAt);
      const current = liveSessions.get(row.id);
      if (current != null) {
        const { ref, session } = current;
        const held = heldFor?.(ref) === true;
        const pending = session.lifecycle === 'pending';
        const queued = pending && session.queued != null;
        if (held || sessionAttention(session, activityOf?.(ref) ?? null) === 'needs-you') mapped = 'waits';
        else if (queued) mapped = 'queued';
        if (pending && (queued || held)) notStarted = true;
      }
      const stem = row.target.role.slice('parley:'.length);
      add({
        kind: 'card', id: row.id, agent: stem, title: row.cardId, provider: row.provider, model: row.model,
        source: cardActivitySource(row.trigger), state: mapped,
        startedAt: notStarted ? row.createdAt : row.startAt,
        ...(notStarted ? { notStarted: true } : {}),
        ...(row.state === 'waiting' || row.doneAt === null ? {} : { endedAt: row.doneAt }),
        cardId: row.cardId,
        ...(row.reason === null ? {} : { reason: row.reason }),
      }, stem, row.scheduleId, row);
    }

    const latestByAgent = Object.fromEntries(Array.from(latest, ([stem, item]) => [stem, item.state]));
    const selected = entries.sort((a, b) =>
      ACTIVITY_PRIORITY[a.item.state] - ACTIVITY_PRIORITY[b.item.state] || b.item.startedAt.localeCompare(a.item.startedAt),
    ).slice(0, limit);
    // Доски и карты исторических запусков читаем только для карточек из выдачи.
    const cards = new Map<string, Promise<BoardItem[] | null>>();
    const items = await Promise.all(selected.map(async ({ item, scheduleId, row }) => {
      if (item.source.kind === 'schedule' && scheduleId != null) {
        const name = dispatch.scheduleName(scheduleId);
        if (name !== null) item.source.name = name;
      }
      if (row === undefined) return item;

      let board = cards.get(row.cardProjectPath);
      if (board === undefined) {
        board = readProjectCards(row.cardProjectPath).catch(() => null);
        cards.set(row.cardProjectPath, board);
      }
      const saved = liveSessions.get(row.id);
      const [boardCards, current] = await Promise.all([
        board, saved === undefined && !item.notStarted ? currentSession(row) : (saved ?? null),
      ]);
      const card = boardCards?.find(card => card.id === row.cardId);
      const creation = current?.session.history[0];
      const closedAt = current?.session.closedAt;
      if (row.state === 'cancelled' && (
        (creation?.event === 'pending' && creation.at < row.createdAt) ||
        (closedAt != null && closedAt < row.createdAt)
      )) {
        // Отсчёт мог пройти, пока открытая сессия прошлой попытки держала повтор в очереди.
        item.startedAt = row.createdAt;
        item.notStarted = true;
      } else if (current !== null) {
        const { ref, session } = current;
        const liveDispatch = ALIVE_STATES.has(row.state);
        const liveOwn = (isOwnSession(session) && (session.lifecycle !== 'closed' || liveDispatch))
          || (row.copyPath !== null && liveDispatch);
        if (!liveOwn) item.sessionRef = ref;
        const isAuthor = row.trigger !== 'rule:review' && card?.taken === row.runRef;
        const review = isAuthor ? card?.review : undefined;
        const reviewAt = review !== undefined && review >= row.createdAt && (row.doneAt === null || review <= row.doneAt) ? review : undefined;
        const snapshot = session.boardReports?.findLast(report => report.reviewAt === reviewAt && report.cardIds.includes(row.cardId));
        const cutoff = reviewAt ?? row.doneAt;
        const otherCard = session.boardReports?.some(report => report.summary === session.summary && !report.cardIds.includes(row.cardId));
        if (snapshot !== undefined) item.summary = snapshot.summary;
        else if (session.summary && !otherCard && (cutoff === null || session.resultAt === null || session.resultAt <= cutoff)) item.summary = session.summary;
      }
      if (card !== undefined) {
        item.title = card.title;
        if (card.details) item.task = card.details;
      }
      if (row.detail !== '' || row.detailText != null) {
        try {
          const { detail } = dispatchViewOf(row, locale);
          if (detail !== '') item.detail = detail;
        } catch {
          // У старой записи может быть неподдерживаемый формат. Состояние и отчёт остаются в ленте.
        }
      }
      return item;
    }));
    return { items, counters, latestByAgent };
  };
}

/**
 * Возврат записи в прежнее состояние для Undo (этап 4, задача 4.3а): заполняют обработчики, потому что проверка отпечатка и
 * запись обязаны идти там же, где обычное сохранение. Не методы протокола: снаружи их не вызвать.
 */
export interface AgentRestore {
  /** Вернуть файл агента целиком; `seen: null` — файла быть не должно. */
  file?: (stem: string, text: string, seen: string | null, request: RequestInfo) => Promise<void>;
  /** Вернуть строку расписания; `seen: null` — создать с прежним id. */
  schedule?: (row: AgentSchedule, seen: string | null, request: RequestInfo) => void;
}

/** Предложения кладёт чужой процесс (MCP сессии): окно узнаёт о них по событию, а не по фокусу. */
export function watchAgentProposals(home: string, changed: () => void): () => void {
  const dir = agentsDir(home);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const watcher = watch(dir, { persistent: false }, (_event, filename) => { if (filename === null || filename === 'proposals.json') changed(); });
    watcher.on('error', () => watcher.close());
    return () => watcher.close();
  } catch {
    return () => {};
  }
}

/** Методы `agents.*` (задача 1.4): файлы `<дом>/agents/<stem>.md` — папка 0700, файлы 0600, запись через временный файл. */
export function createParleyAgentsHandlers(home: string, runMethods?: AgentRunMethodDeps, restore?: AgentRestore): Record<string, AnyHandler> {
  const dir = agentsDir(home);

  const takenStems = async (): Promise<Set<string>> => {
    const found = await listParleyAgents(home);
    const taken = new Set<string>();
    for (const agent of found.agents) taken.add(agent.stem);
    for (const { file } of found.invalid) {
      const stem = file.endsWith('.md') ? file.slice(0, -3) : null;
      if (stem !== null && AGENT_FILE_STEM.test(stem)) taken.add(stem);
    }
    return taken;
  };

  const descriptionFromInstructions = (instructions: string): string => {
    const line = instructions.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0);
    const base = line ?? 'No description';
    return base.length > AGENT_DESCRIPTION_MAX ? base.slice(0, AGENT_DESCRIPTION_MAX) : base;
  };

  const nextFreeStem = (name: string, taken: Set<string>): string => {
    try { return agentStemFromName(name, taken); }
    catch (error) {
      if (error instanceof agentStemExhausted) throw new HostError('conflict', hostText('agentStemExhausted', { name }));
      throw error;
    }
  };

  const list: Handler<'agents.list'> = async () => {
    const found = await listParleyAgents(home);
    return { dir, agents: found.agents.map(summary), invalid: found.invalid.map(({ file, code }) => ({ file, code })), modesReady: [...AGENT_MODES_READY] };
  };

  const get: Handler<'agents.get'> = async ({ stem }) => {
    const parsed = await readParleyAgent(stem, home);
    if (parsed === null || parsed.status !== 'valid') return { agent: null };
    const detail: AgentDetail = { ...summary(parsed.agent), instructions: parsed.agent.instructions };
    return { agent: detail };
  };

  const create: Handler<'agents.create'> = (params, request) =>
    serialized(async () => {
      const taken = await takenStems();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const stem = nextFreeStem(params.name, taken);
        const result = await writeAgent({
          stem, name: params.name, description: params.description, tools: params.tools, instructions: params.instructions,
          mode: params.mode, color: params.color, provider: params.provider, model: params.model, role: params.role, replace: false,
        });
        if (result.status === 'saved') {
          request.host.broadcast('agents.changed', { what: 'agents' });
          return { stem };
        }
        taken.add(stem);
      }
      throw new HostError('conflict', hostText('agentCreateConflict'));
    });

  /** Тело `agents.save` и `agents.acceptProposal`: проверка и запись через временный файл; событие шлёт вызывающий. Вызывать внутри `serialized`. */
  async function writeAgent(params: Params<'agents.save'>): Promise<Result<'agents.save'>> {
    const file = path.join(dir, `${params.stem}.md`);
    const description = params.description?.trim() ? params.description : descriptionFromInstructions(params.instructions);
    const input = {
      stem: params.stem, name: params.name, description, tools: params.tools, instructions: params.instructions,
      mode: params.mode, color: params.color, provider: params.provider, model: params.model, role: params.role,
    };
    // Смена одной модели или роли правит только её строку: расписания не встают на паузу.
    const before = params.replace ? await readFile(file, 'utf8').catch(() => null) : null;
    const text = (before === null ? null : agentFileUpdate(`${params.stem}.md`, before, input)) ?? agentFileText(input);
    // Файл должен пройти ту же проверку, что и при чтении каталога: иначе агент записался бы и не появился в списке.
    const parsed = parseAgentFile(`${params.stem}.md`, text);
    if (parsed.status !== 'valid') throw new HostError('bad_request', hostText('invalidAgentFile', { code: parsed.code }));
    const temporary = path.join(dir, `.${params.stem}.${randomUUID()}.tmp`);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Ссылка вместо папки: каталог агентов её не читает, а chmod и запись ушли бы в цель ссылки.
      if (!(await lstat(dir)).isDirectory()) throw new HostError('bad_request', hostText('agentsDirNotDirectory'));
      await chmod(dir, 0o700);
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (params.replace) await rename(temporary, file);
      else {
        // Жёсткая ссылка не затирает чужой файл: занятое имя даёт EEXIST, и файл остаётся нетронутым.
        try { await link(temporary, file); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { status: 'exists' as const };
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError('internal', hostText('agentSaveFailed'));
    } finally {
      await rm(temporary, { force: true });
    }
    return { status: 'saved' as const, id: parsed.agent.id };
  }

  const fileText = (stem: string): Promise<string | null> => readFile(path.join(dir, `${stem}.md`), 'utf8').catch(() => null);
  const fileSeen = async (stem: string): Promise<string | null> => agentSeen(await fileText(stem));

  if (restore !== undefined) {
    restore.file = (stem, text, seen, request) => serialized(async () => {
      requireSeen(seen, await fileSeen(stem));
      const file = path.join(dir, `${stem}.md`);
      const temporary = path.join(dir, `.${stem}.${randomUUID()}.tmp`);
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        // Занятое имя жёсткая ссылка не затрёт.
        await (seen === null ? link(temporary, file) : rename(temporary, file));
      } catch {
        throw new HostError('internal', hostText('agentSaveFailed'));
      } finally {
        await rm(temporary, { force: true });
      }
      request.host.broadcast('agents.changed', { what: 'agents' });
    });
  }

  const save: Handler<'agents.save'> = (params, request) =>
    serialized(async () => {
      if (params.seen !== undefined) requireSeen(params.seen, await fileSeen(params.stem));
      const result = await writeAgent(params);
      if (result.status === 'saved') request.host.broadcast('agents.changed', { what: 'agents' });
      return result.status === 'saved' && params.seen !== undefined ? { ...result, seen: await fileSeen(params.stem) } : result;
    });

  const proposals: Handler<'agents.proposals'> = async () => ({
    proposals: (await listAgentProposals(home)).map((row): AgentProposalView => ({
      id: row.id, stem: row.stem, name: row.name, description: row.description, tools: [...row.tools], instructions: row.instructions,
      why: row.why, by: row.by === null ? null : { workId: row.by.workId, sessionId: row.by.sessionId }, createdAt: row.createdAt,
      ...(row.provider === undefined ? {} : { provider: row.provider }), ...(row.model === undefined ? {} : { model: row.model }),
      ...(row.mode === undefined ? {} : { mode: row.mode }), ...(row.version === undefined ? {} : { version: row.version }),
      ...(row.returned === undefined ? {} : { returned: { ...row.returned } }),
      ...(row.schedule === undefined ? {} : { schedule: { ...row.schedule, firstRunAt: nextDue(row.schedule.when, Date.now()) } }),
    })),
  });

  /** Заполняется вместе с методами расписаний; без них предложение с расписанием не принять. */
  const proposed: { saveSchedule?: (params: Params<'agents.saveSchedule'>, request: RequestInfo) => Promise<unknown> } = {};

  const acceptProposal: Handler<'agents.acceptProposal'> = ({ id, edit, schedule: scheduleShown, fullAccess }, request) =>
    serialized(async () => {
      const proposal = (await listAgentProposals(home)).find((row) => row.id === id);
      if (proposal === undefined) throw new HostError('not_found', hostText('agentProposalNotFound', { id }));
      const planned = proposal.schedule;
      if (planned !== undefined && (scheduleShown !== true || proposed.saveSchedule === undefined)) throw new HostError('bad_request', hostText('agentUpdateToRun'));
      const name = edit?.name ?? proposal.name;
      const provider = edit?.provider ?? proposal.provider;
      const model = edit === undefined ? proposal.model : edit.model;
      const taken = await takenStems();
      // Прошлый Accept оборвался после записи файла: пишем в него же.
      const { written } = proposal;
      let stem = written ?? edit?.stem ?? proposal.stem;
      if (stem !== written && taken.has(stem)) stem = nextFreeStem(name, taken);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await markAgentProposal(id, stem, home);
        const result = await writeAgent({
          stem, name, description: edit?.description ?? proposal.description,
          tools: edit?.tools ?? proposal.tools, instructions: edit?.instructions ?? proposal.instructions,
          mode: edit?.mode ?? proposal.mode, color: edit?.color, provider, model, role: edit?.role, replace: stem === written,
        });
        if (result.status === 'saved') {
          if (planned !== undefined) {
            // Агент и расписание — вместе или никак: расписание проходит те же проверки, что у формы, отказ убирает файл.
            try {
              await proposed.saveSchedule!({
                id: null, agent: stem, projectPath: planned.projectPath, workId: planned.workId, task: planned.task,
                provider: provider ?? '', model: model ?? null, when: planned.when,
                ...(fullAccess === true ? { sessionAccess: 'full' as const } : {}),
              }, request);
            } catch (error) {
              await rm(path.join(dir, `${stem}.md`), { force: true });
              await markAgentProposal(id, undefined, home);
              throw error;
            }
          }
          await takeAgentProposal(id, home);
          // Событие после снятия: окно, что перечитывает по нему, уже не увидит принятое предложение.
          request.host.broadcast('agents.changed', { what: 'agents' });
          return { status: 'saved' as const, id: result.id };
        }
        taken.add(stem);
        stem = nextFreeStem(name, taken);
      }
      await markAgentProposal(id, undefined, home);
      throw new HostError('conflict', hostText('agentCreateConflict'));
    });

  const returnProposal: Handler<'agents.returnProposal'> = ({ id, projectPath, note }, request) =>
    serialized(async () => {
      const proposal = (await listAgentProposals(home)).find((row) => row.id === id);
      if (proposal === undefined || proposal.by === null) throw new HostError('not_found', hostText('agentProposalNotFound', { id }));
      const { workId, sessionId } = proposal.by;
      // Письмо — сначала: закрытой сессии оно откажет, и предложение останется как было.
      await sendHumanLetter({
        projectPath, workId, roomId: null, to: [sessionId], kind: 'note',
        text: `I returned your agent proposal ${id} ("${proposal.name}"): ${note}\nCall propose_agent again with the stem "${proposal.stem}" to replace it.`,
      });
      await returnAgentProposal(id, note, home);
      request.host.broadcast('agents.changed', { what: 'agents' });
      return { ok: true as const };
    });

  const dismissProposal: Handler<'agents.dismissProposal'> = ({ id }) =>
    serialized(async () => {
      if ((await takeAgentProposal(id, home)) === null) throw new HostError('not_found', hostText('agentProposalNotFound', { id }));
      return { ok: true as const };
    });

  const remove: Handler<'agents.delete'> = ({ stem, seen }, request) =>
    serialized(async () => {
      if (seen !== undefined) requireSeen(seen, await fileSeen(stem));
      const file = path.join(dir, `${stem}.md`);
      try {
        // Не обычный файл (папка, ссылка) не трогаем.
        const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
        if (stat === null) return { ok: true as const };
        if (!stat.isFile()) throw new HostError('bad_request', hostText('agentNotRegularFile'));
        await unlink(file);
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('internal', hostText('agentDeleteFailed'));
      }
      request.host.broadcast('agents.changed', { what: 'agents' });
      return { ok: true as const };
    });

  const handlers: Record<string, AnyHandler> = {
    'agents.list': list as AnyHandler, 'agents.get': get as AnyHandler, 'agents.create': create as AnyHandler, 'agents.save': save as AnyHandler, 'agents.delete': remove as AnyHandler,
    'agents.proposals': proposals as AnyHandler, 'agents.acceptProposal': acceptProposal as AnyHandler, 'agents.dismissProposal': dismissProposal as AnyHandler,
    'agents.returnProposal': returnProposal as AnyHandler,
  };
  if (runMethods === undefined) return handlers;
  const methodDeps: AgentRunMethodDeps = runMethods;
  const { runs } = methodDeps;

  /**
   * Проверки цели запуска в договорном порядке (задача 3.4), у каждой своя ошибка: агент (есть, верен), проект, провайдер (собственное
   * свойство реестра), модель, готовность, длина задания, NUL. Тем же порядком и теми же функциями идёт `agents.saveSchedule`: расписание
   * не принимает то, что «Run now» отказал бы. Процесс здесь не стартует и ничего не пишется.
   */
  async function checkRunTarget(
    /** `expected` — отпечаток файла, который подтвердил человек: агент разбирается из тех же байтов, что с ним сверены. */
    params: ({ stem: string; expected?: string | null | undefined } | { draftText: string }) & {
      projectPath: string; provider: string; model?: string | null | undefined; task: string; sessionAccess?: AgentSchedule['sessionAccess'];
    },
    acceptedReplies?: readonly string[],
    scheduleKind?: AgentSchedule['kind'],
    columnKey?: AgentSchedule['columnKey'] | undefined,
  ): Promise<{ agent: ParleyAgent; task: string; model: string | null }> {
    const stem = 'stem' in params ? params.stem : DRAFT_AGENT;
    let parsed = 'draftText' in params
      ? parseAgentFile(DRAFT_AGENT_FILE, params.draftText)
      : await readParleyAgent(stem, home);
    if (parsed !== null && 'stem' in params && params.expected !== undefined) {
      const text = await fileText(stem);
      requireSeen(params.expected, agentSeen(text));
      parsed = text === null ? null : parseAgentFile(`${stem}.md`, text);
    }
    if (parsed === null) throw new HostError('not_found', hostText('agentNotFound', { stem }));
    if (parsed.status !== 'valid') throw new HostError('bad_request', hostText('invalidAgentFile', { code: parsed.code }));
    if (!methodDeps.projectKnown(params.projectPath)) throw new HostError('bad_request', hostText('agentRunProjectUnknown'));
    const mode = parsed.agent.mode;
    // `own` у Run now допускает `agentModes.own` провайдера (ниже, `readiness`), ещё до списка готовых режимов окна; расписаниям — нет.
    const available = (AGENT_MODES_READY as readonly string[]).includes(mode) || (mode === 'own' && acceptedReplies !== undefined);
    // Р12: правило In progress — агент `session` или `own`; Review — только `session` (ветка `own` появляется лишь после захвата).
    if (scheduleKind === 'column' && mode === 'own' && columnKey !== 'in-progress') throw new HostError('bad_request', hostText('scheduleColumnOwnInProgress'));
    if (scheduleKind === 'column' && mode !== 'session' && mode !== 'own') throw new HostError('bad_request', hostText('scheduleColumnNeedsSession'));
    const sessionRun = mode !== 'reads' && available && (acceptedReplies !== undefined || scheduleKind !== undefined);
    if (sessionRun && acceptedReplies !== undefined && !(acceptedReplies.includes('run') && acceptedReplies.includes('card'))) {
      throw new HostError('bad_request', hostText('agentUpdateToRun'));
    }
    if ((scheduleKind === undefined || scheduleKind === 'timer') && !available) throw new HostError('bad_request', hostText('agentModeNotReady'));
    if (scheduleKind === 'timer' && mode === 'session' && params.sessionAccess !== 'full') {
      throw new HostError('bad_request', hostText('scheduleResaveRequired'));
    }
    const entry = await providerEntry(params.provider);
    // Список вендора — подсказка: проверяется только форма id, отказ вендора виден в запуске. Без модели — модель агента или провайдера.
    const modelError = params.model === undefined || params.model === null ? null : modelIdError(params.model);
    if (modelError !== null) throw new HostError('bad_request', modelError);
    if (sessionRun) {
      if (!methodDeps.session) throw new HostError('bad_request', hostText('agentModeNotReady'));
      if (scheduleKind === 'timer' && mode === 'session') {
        const problem = await methodDeps.session.scheduledProblem?.(entry, params.projectPath);
        if (problem) throw new HostError('bad_request', problem);
      }
      const status = await methodDeps.session.readiness(entry, mode);
      if (!status.ok) throw new HostError('bad_request', status.reason);
    } else {
      const notReady = await methodDeps.ready(entry);
      if (notReady !== null) throw new HostError('bad_request', notReady);
    }
    const task = params.task.trim();
    const max = scheduleKind === 'column' ? RULE_PROMPT_MAX : AGENT_RUN_TASK_MAX;
    if (task.length < 1 || task.length > max) throw new HostError('bad_request', hostText('agentRunTaskLength', { max }));
    if (agentRunTaskHasNul(task)) throw new HostError('bad_request', hostText('agentRunTaskNul'));
    return { agent: parsed.agent, task, model: agentModel(entry, parsed.agent, params.model ?? null) };
  }
  /** Запись провайдера по собственному свойству реестра: `__proto__` и `constructor` провайдерами не бывают. */
  async function providerEntry(provider: string): Promise<ProviderEntry> {
    const registry = await methodDeps.providers();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    if (entry === undefined) throw new HostError('bad_request', hostText('agentRunProviderUnknown', { provider }));
    return entry;
  }

  function submitManual(agent: string, params: { projectPath: string; provider: string; model: string | null }, task: string, draftText?: string): { kind: 'run'; runId: string } {
    // Проверка и запись в очередь идут без `await` между ними: два запроса подряд не пройдут оба.
    if (runs.aliveManual(agent)) throw new HostError('conflict', hostText('agentRunAlreadyActive'));
    const run = runs.submit({
      scheduleId: null, agent, expectedHash: null, projectPath: params.projectPath, task,
      provider: params.provider, model: params.model, trigger: 'manual', maxMinutes: RUN_MINUTES_DEFAULT,
      ...(draftText === undefined ? {} : { draftText }),
    });
    return { kind: 'run', runId: run.id };
  }

  /** Запуск создаёт карточку: в проекте с карточками в базе это может только окно, которое умеет с ними работать. */
  const allowCard = async (projectPath: string, request: RequestInfo): Promise<void> => {
    try { await storedProject(projectPath, request); } catch (error) {
      // Папка проекта не читается — об этом скажет сам запуск.
      if (error instanceof SharedStateError && error.code === 'backlog-moved') throw safeError(error);
    }
  };
  const runNow: Handler<'agents.runNow'> = async (params, request) => {
    if (params.draft !== undefined) {
      const draftText = agentFileText({ ...params.draft, description: 'Draft run', mode: 'reads' });
      const { task, model } = await checkRunTarget({ ...params, draftText });
      return submitManual(DRAFT_AGENT, { ...params, model }, task, draftText);
    }
    const { agent, task, model } = await checkRunTarget({ ...params, expected: params.seen }, params.accept ?? []);
    const { seen } = params;
    const check = seen === undefined ? undefined : async () => requireSeen(seen, await fileSeen(params.stem));
    if (agent.mode !== 'reads') {
      await allowCard(params.projectPath, request);
      return dispatchAgentCard(methodDeps.session!.dispatcher, { ...params, agentId: agent.id, task, mode: agent.mode }, { trigger: 'run', start: 'now' }, check);
    }
    const submit = () => submitManual(params.stem, { ...params, model }, task);
    return check === undefined ? submit() : serialized(async () => { await check(); return submit(); });
  };
  const listRuns: Handler<'agents.runs'> = async (params, request) => ({
    runs: runs.list({ ...(params.scheduleId === undefined ? {} : { scheduleId: params.scheduleId }), ...(params.limit === undefined ? {} : { limit: params.limit }) })
      .map((run) => runView(run, requestLocale(request))),
  });
  const getRun: Handler<'agents.run'> = async ({ runId }, request) => {
    const run = runs.get(runId);
    return { run: run === null ? null : runDetail(run, requestLocale(request)) };
  };
  const cancelRun: Handler<'agents.cancelRun'> = async ({ runId }) => ({ ok: runs.cancel(runId) });
  const withRuns: Record<string, AnyHandler> = { ...handlers, 'agents.runNow': runNow as AnyHandler, 'agents.runs': listRuns as AnyHandler, 'agents.run': getRun as AnyHandler, 'agents.cancelRun': cancelRun as AnyHandler };
  if (methodDeps.activity !== undefined) withRuns['agents.activity'] = activityHandler(methodDeps.activity) as AnyHandler;
  const scheduleDeps = methodDeps.schedules;
  if (scheduleDeps === undefined) return withRuns;
  const { store } = scheduleDeps;
  const now = scheduleDeps.now ?? Date.now;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const runSavedSchedule = scheduleDeps.runNow;
  if (runSavedSchedule !== undefined) {
    const runScheduleNow: Handler<'agents.runScheduleNow'> = async ({ id, seen }, request) => {
      const schedule = store.get(id);
      const parsed = schedule === null ? null : await readParleyAgent(schedule.agent, home);
      if (schedule !== null && !(parsed?.status === 'valid' && parsed.agent.mode === 'reads')) await allowCard(schedule.projectPath, request);
      return runSavedSchedule(id, seen);
    };
    withRuns['agents.runScheduleNow'] = runScheduleNow as AnyHandler;
  }

  function scheduleDates(when: AgentSchedule['when'], expiresDays: AgentSchedule['expiresDays'], at: number) {
    // Старые столбцы правил колонок требуют TEXT NOT NULL.
    if (when === null) return { nextDueAt: '', expiresAt: '' };
    const nextDueAt = nextDue(when, at);
    const expiresAt = iso(at + expiresDays * 24 * 60 * 60_000);
    if (nextDueAt >= expiresAt) throw new HostError('bad_request', hostText('scheduleAfterExpiry'));
    return { nextDueAt, expiresAt };
  }

  const dispatch = methodDeps.activity?.dispatch;
  if (dispatch !== undefined) {
    const history: Handler<'agents.scheduleHistory'> = async (params, request) => ({
      ...await listRuns(params, request),
      dispatches: dispatch.listSchedule(params.scheduleId, params.limit ?? AGENT_RUNS_KEEP).map((row) => dispatchViewOf(row, requestLocale(request))),
    });
    withRuns['agents.scheduleHistory'] = history as AnyHandler;
  }

  function checkScheduleWork(agent: ParleyAgent, projectPath: string, workId: string | null, kind: AgentSchedule['kind']): PauseReason | null {
    if (workId === null) {
      if (agent.mode !== 'reads' || kind === 'column') throw new HostError('bad_request', hostText('activeTargetWorkspace'));
      return null;
    }
    const status = store.workStatus(projectPath, workId);
    if (status === 'archived') return 'workspace-archived';
    if (status !== 'active') throw new HostError('not_found', hostText('activeTargetWorkspace'));
    return null;
  }

  /** Каждая правка: планировщик пересчитывает таймер, окно перечитывает список. */
  const changed = (request: RequestInfo): void => {
    scheduleDeps.rearm();
    request.host.broadcast('agents.changed', { what: 'schedules' });
  };
  /** Запуски расписания, что ещё стоят в очереди, отменяются: человек остановил расписание, само оно больше ничего не начинает. Идущий не трогается. */
  const cancelQueued = (scheduleId: string): number => {
    const queued = runs.list({ scheduleId, limit: 200 }).filter((run) => run.state === 'queued').map((run) => run.id);
    return queued.length === 0 ? 0 : runs.cancelMany(queued);
  };

  const schedulesList: Handler<'agents.schedules'> = async (_params, request) => {
    const agents = new Map((await listParleyAgents(home)).agents.map((agent) => [agent.stem, agent]));
    const schedules = store.list();
    // Каталог видит не все файлы. Дочитываем только агентов старых таймеров (до SCHEDULES_MAX таймеров).
    const checked = new Set<string>();
    for (const { agent: stem, kind, sessionAccess } of schedules) {
      if (kind !== 'timer' || sessionAccess === 'full' || agents.has(stem) || checked.has(stem)) continue;
      checked.add(stem);
      const parsed = await readParleyAgent(stem, home);
      if (parsed?.status === 'valid' && parsed.agent.mode === 'session') agents.set(stem, parsed.agent);
    }
    const aliveCards = new Map(dispatch?.listByState([...ALIVE_STATES]).map(row => [row.scheduleId, row.id] as const));
    const at = now();
    const views = schedules.map(({ sessionAccess, ...schedule }): ScheduleView => {
      const agent = agents.get(schedule.agent);
      const needsResave = schedule.kind === 'timer' && agent?.mode === 'session' && sessionAccess !== 'full';
      const last = runs.list({ scheduleId: schedule.id, limit: 1 })[0];
      // Живой запуск — не обязательно последняя запись: за ним могла лечь строка `skipped` (`previous-run-alive`). `alive` сначала дописывает ненаписанные концы.
      const aliveRunId = runs.alive(schedule.id) ? (runs.list({ scheduleId: schedule.id, limit: 200 }).find((run) => run.state === 'queued' || run.state === 'running')?.id ?? null) : null;
      const card = dispatch?.listSchedule(schedule.id, 1)[0];
      const aliveDispatchId = aliveCards.get(schedule.id);
      return {
        ...schedule,
        ...(needsResave && { state: 'paused' as const, pauseReason: 'resave-required' as const }),
        ...(card && { lastDispatch: dispatchViewOf(card, requestLocale(request)) }),
        ...(aliveDispatchId && { aliveDispatchId }),
        agentName: agent?.name ?? null, running: aliveRunId !== null || aliveDispatchId !== undefined,
        aliveRunId, lastRun: last === undefined ? null : runView(last, requestLocale(request)),
      };
    });
    // Потраченное и обещанное отдельно: их сумму видит планировщик, а потраченное само не падает, когда ждущий запуск кончается рано.
    return { schedules: views, budget: { spentMinutes: runs.spentMinutes(at - RUN_SPENT_WINDOW_MS), reservedMinutes: runs.reservedMinutes(), limitMinutes: RUN_MINUTES_PER_DAY } };
  };

  // Задание расписания идёт теми же проверками и в том же порядке, что `agents.runNow`; затем границы интервала, расписание для правки и предел числа.
  const saveSchedule: Handler<'agents.saveSchedule'> = async (params, request) => {
    const kind = params.kind ?? 'timer';
    const { agent, task } = await checkRunTarget({ ...params, stem: params.agent }, undefined, kind, params.columnKey);
    const when = kind === 'column' ? null : params.when ?? { every: params.everyMinutes ?? 0 };
    const everyMinutes = when === null ? 0 : 'every' in when ? when.every : 1440;
    if (!hasUsableNumbers(kind, everyMinutes, RUN_MINUTES_DEFAULT)) {
      throw new HostError('bad_request', hostText('scheduleEveryRange', { min: SCHEDULE_EVERY_MIN, max: SCHEDULE_EVERY_MAX }));
    }
    // Одно правило на колонку проекта — по всем его путям, как доска (worktree и основная копия — один проект). Пути читаются до
    // проверки; правило, сохранённое между чтением и проверкой, сравнивается по строгому пути.
    const ruleKeys = new Map<string, string>();
    if (kind === 'column') {
      for (const row of store.list()) if (row.kind === 'column' && !ruleKeys.has(row.projectPath)) ruleKeys.set(row.projectPath, await projectKey(row.projectPath));
    }
    const ruleKey = kind === 'column' ? await projectKey(params.projectPath) : null;
    // Дальше — без `await`: число расписаний и запись не расходятся с другим запросом.
    const existing = params.id === null ? null : store.get(params.id);
    if (params.id !== null && existing === null) throw new HostError('not_found', hostText('scheduleNotFound'));
    requireSeen(params.seen, scheduleSeen(existing));
    if (kind === 'column' && store.list().some(row => row.kind === kind && row.columnKey === params.columnKey && row.id !== params.id
      && (row.projectPath === params.projectPath || ruleKeys.get(row.projectPath) === ruleKey))) {
      throw new HostError('conflict', hostText('scheduleColumnTaken'));
    }
    const workId = params.workId ?? null;
    const pauseReason = checkScheduleWork(agent, params.projectPath, workId, kind);
    if (kind === 'timer' && existing?.kind !== 'timer' && store.list().filter((row) => row.kind === 'timer').length >= SCHEDULES_MAX) throw new HostError('conflict', hostText('schedulesLimit', { max: SCHEDULES_MAX }));
    const at = now();
    const expiresDays = params.expiresDays ?? SCHEDULE_EXPIRY_DAYS;
    const schedule: AgentSchedule = {
      id: existing?.id ?? randomUUID(), agent: params.agent, agentHash: agent.hash, projectPath: params.projectPath, task,
      provider: params.provider, model: params.model, everyMinutes, maxMinutes: RUN_MINUTES_DEFAULT,
      kind, when, name: params.name || null, columnKey: params.columnKey ?? null, workId,
      expiresDays, startWithoutMe: kind === 'timer' && agent.mode !== 'reads' ? true : params.startWithoutMe ?? false,
      ...(kind === 'timer' && agent.mode === 'session' && params.sessionAccess === 'full' && { sessionAccess: params.sessionAccess }),
      state: pauseReason === null ? 'active' : 'paused', pauseReason,
      ...scheduleDates(when, expiresDays, at),
      failures: 0, createdAt: existing?.createdAt ?? iso(at), updatedAt: iso(at),
    };
    if (existing === null) store.insert(schedule);
    else {
      // Ждущий запуск ушёл бы со старым заданием: правка отменяет его, как пауза и удаление. Идущий остаётся.
      cancelQueued(existing.id);
      store.update(existing.id, { ...schedule, sessionAccess: schedule.sessionAccess ?? null }); // `id` хранилище при правке не меняет
    }
    changed(request);
    return { id: schedule.id, ...(params.seen === undefined ? {} : { seen: scheduleSeen(store.get(schedule.id)) }) };
  };

  const setSchedule: Handler<'agents.setSchedule'> = async ({ id, state, seen }, request) => {
    const existing = store.get(id);
    if (existing === null) throw new HostError('not_found', hostText('scheduleNotFound'));
    requireSeen(seen, scheduleSeen(existing));
    const done = () => ({ ok: true as const, ...(seen === undefined ? {} : { seen: scheduleSeen(store.get(id)) }) });
    if (state === 'paused') {
      // Уже на паузе: причина и строка остаются как были (след тревоги `tool-escape` не стирается словом «human»); ждущие запуски всё равно отменяются.
      let touched = false;
      if (existing.state !== 'paused') {
        store.update(id, { state: 'paused', pauseReason: 'human' });
        touched = true;
      }
      if (cancelQueued(id) > 0) touched = true;
      if (touched) changed(request);
      return done();
    }
    // Возобновление проходит те же проверки, что сохранение, по собственным полям расписания и в том же порядке: агент, проект, провайдер,
    // модель, готовность, задание. Отказ оставляет расписание на паузе как было.
    if (existing.pauseReason === 'resave-required') throw new HostError('conflict', hostText('scheduleResaveRequired'));
    const { agent } = await checkRunTarget({ ...existing, stem: existing.agent }, undefined, existing.kind, existing.columnKey);
    // Дальше — без `await`; расписание могли удалить, пока ждали файл и провайдера.
    const fresh = store.get(id);
    if (fresh === null) throw new HostError('not_found', hostText('scheduleNotFound'));
    // Строка с интервалом или пределом запуска, негодными правилам, читается хранилищем как пауза, сколько ни пиши `active`: отказ вместо немого «успеха».
    // Ни записи, ни `rearm`, ни события; починить строку может только правка (`saveSchedule` с `id`), которая числа проверяет.
    if (!hasUsableNumbers(fresh.kind, fresh.everyMinutes, fresh.maxMinutes) || (fresh.kind === 'timer' && fresh.when === null)) throw new HostError('bad_request', hostText('scheduleUnusableValues'));
    if (!isDeepStrictEqual(existing, fresh)) throw new HostError('conflict', hostText('scheduleEdited'));
    // Хеш нового файла принимается после тех же проверок режима, что и при сохранении.
    const pauseReason = checkScheduleWork(agent, fresh.projectPath, fresh.workId, fresh.kind);
    const at = now();
    store.update(id, {
      state: pauseReason === null ? 'active' : 'paused', pauseReason, failures: 0, agentHash: agent.hash,
      ...scheduleDates(fresh.when, fresh.expiresDays, at),
      ...(fresh.kind === 'timer' && agent.mode !== 'reads' && { startWithoutMe: true }),
      ...(agent.mode !== 'session' && fresh.sessionAccess === 'full' && { sessionAccess: null }),
    });
    changed(request);
    return done();
  };

  const deleteSchedule: Handler<'agents.deleteSchedule'> = async ({ id, seen }, request) => {
    requireSeen(seen, scheduleSeen(store.get(id)));
    if (store.get(id) === null) return { ok: true as const };
    // Строки запусков остаются: суточный расход считается по ним. Идущий запуск идёт до конца.
    cancelQueued(id);
    store.delete(id);
    changed(request);
    return { ok: true as const };
  };

  // Повтор Accept после обрыва не заводит второе такое же расписание, а переписывает первое.
  proposed.saveSchedule = (params, request) => (saveSchedule as NonNullable<typeof proposed.saveSchedule>)({
    ...params,
    id: store.list().find((row) => row.agent === params.agent && row.projectPath === params.projectPath
      && row.workId === params.workId && row.task.trim() === params.task.trim())?.id ?? null,
  }, request);
  if (restore !== undefined) {
    // Без `await`: между сверкой отпечатка и записью чужой запрос не вклинится.
    restore.schedule = (row, seen, request) => {
      requireSeen(seen, scheduleSeen(store.get(row.id)));
      const at = now();
      const patch = { ...row, ...(row.state === 'active' && row.when !== null && { nextDueAt: nextDue(row.when, at) }), updatedAt: iso(at) };
      if (seen === null) store.insert(patch);
      else {
        cancelQueued(row.id);
        store.update(row.id, { ...patch, sessionAccess: patch.sessionAccess ?? null });
      }
      changed(request);
    };
  }
  return {
    ...withRuns,
    'agents.schedules': schedulesList as AnyHandler, 'agents.saveSchedule': saveSchedule as AnyHandler,
    'agents.setSchedule': setSchedule as AnyHandler, 'agents.deleteSchedule': deleteSchedule as AnyHandler,
  };
}
