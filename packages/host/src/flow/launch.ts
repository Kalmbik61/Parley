/**
 * Запуск этапов флоу и единственный допуск к нему (спецификация движка 2026-12-25, §5.1, §6, границы 1–5; задача 7.3а).
 * Сессию с планом копии пишет одна запись карты, а поднимает её только шаг движка: обычный Resume, «поднять всех», будильник
 * и ссылка гостя шага не знают, поэтому пройти здесь не могут. Процесс создаёт `sessions-service`, он и зовёт допуск.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  BRANCH_PREFIX, TASK_SYSTEM, TaskStoreError, beginFlowProcess, createPendingSession, createWork, flowAttemptListens, flowFollowUp, flowWorkId,
  flowAnswers, interruptedFlowStarts, knownTaskProject, loadConfig, plannedWorktree, readFlowAttempt, readFlowDecisions, readFlowProcessStep, readFlowQuestions,
  readMap, readTask, readTaskProject, recordFlowAttempt, recordFlowProcess,
  type FlowAttempt, type FlowPermissionMode, type FlowProcess, type FlowProcessStep, type TaskCommand, type WorkSession, type WorktreeInfo,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import { hostText, type HostText } from '../host-text.js';
import { claimCopy, inspectCopy, pinCopy } from './git.js';

/** Процесса не было: попытка, копия или права не прошли проверку. */
export class FlowStartRefused extends HostError {
  constructor(problem: HostText) {
    super('conflict', problem);
  }
}
const stale = (): FlowStartRefused => new FlowStartRefused(hostText('flowStepStale'));
const mismatch = (): FlowStartRefused => new FlowStartRefused(hostText('flowSessionMismatch'));

/** Сессия под движком: признаков двух, и каждый по отдельности уже закрывает ей обычные пути. */
export const isFlowSession = (session: Pick<WorkSession, 'origin' | 'flowAttempt'>): boolean =>
  session.origin === 'flow' || session.flowAttempt !== undefined;

/** Отказ обычного действия над сессией флоу: ею управляет панель задачи. */
export function refuseFlowSession(session: Pick<WorkSession, 'origin' | 'flowAttempt'>): void {
  if (isFlowSession(session)) throw new HostError('conflict', hostText('flowSessionPanel'));
}

export interface FlowAdmission {
  step: FlowProcessStep;
  /** Первый старт попытки, а не продолжение её разговора. */
  first: boolean;
  permissionMode: FlowPermissionMode;
  /** Что сказать агенту при продолжении: берётся из базы, а не у вызывающего. */
  prompt?: string;
}

export interface FlowGate {
  /** Сверяет попытку, сессию и Stop; отказ — `FlowStartRefused`. */
  check(ref: SessionRef, session: WorkSession, key: string): Promise<FlowAdmission>;
  /** Проверяет копию на диске: `create` — первый старт, папки ещё нет. */
  copy(ref: SessionRef, worktree: WorktreeInfo, admission: FlowAdmission): Promise<'create' | 'ready'>;
  /** Помечает только что созданную копию своей. */
  claim(ref: SessionRef, worktree: WorktreeInfo): Promise<void>;
  /**
   * Последняя сверка и запись намерения: сразу после неё появляется процесс. Возвращает сверку папки, которую создающий
   * процесс зовёт со своей рабочей папкой вплотную к запуску; папку подменили — отказ.
   */
  begin(ref: SessionRef, admission: FlowAdmission): Promise<(cwd: string) => void>;
  started(admission: FlowAdmission, process: FlowProcess, conversationId: string | null): Promise<void>;
  /** Намерение записано, а исход запуска неизвестен. */
  lost(admission: FlowAdmission, reason: string): Promise<void>;
  /** Можно ли печатать в живой терминал сессии. */
  mayType(ref: SessionRef, session: WorkSession): boolean;
}

export interface FlowLaunches extends FlowGate {
  /** Сессия попытки в скрытом Workspace задачи; повтор возвращает ту же. Процесса ещё нет. */
  prepare(projectPath: string, attemptId: string): Promise<SessionRef>;
  /** После перезапуска хоста: начатый, но не записанный запуск — `unknown`, второго старта не будет. */
  recover(): Promise<void>;
}

/** Признаки, которых у сессии флоу не бывает: чужое происхождение, гость, роль, режим и усилие не из попытки. */
const foreign = (session: WorkSession): boolean =>
  session.origin !== 'flow' || session.scheduledAgent !== undefined || session.recipeStart !== undefined || session.workspace !== undefined ||
  session.guest !== undefined || session.guestLaunch !== undefined || session.shared === true || session.role !== null ||
  session.kimiPermissionMode !== undefined || session.effort !== undefined || session.switching != null || (session.previousAgents?.length ?? 0) > 0;

export function createFlowLaunches(database: () => DatabaseSync): FlowLaunches {
  const commandOf = (attempt: FlowAttempt, commandId: string = randomUUID()): TaskCommand => {
    const project = readTaskProject(database(), attempt.projectId);
    return { projectId: project.id, commandId, actor: TASK_SYSTEM, generation: project.generation };
  };

  /** Сессия и её план копии — ровно те, что записаны в попытке. */
  const belongs = (ref: SessionRef, session: WorkSession, attempt: FlowAttempt): boolean =>
    knownTaskProject(database(), ref.projectPath)?.id === attempt.projectId && attempt.workId === ref.workId && attempt.sessionId === ref.sessionId &&
    session.provider === attempt.provider && (session.model ?? null) === attempt.model && session.task === attempt.brief &&
    session.worktree !== null && session.worktree.path === attempt.copyPath && session.worktree.base === attempt.baseSha &&
    session.worktree.branch === attempt.branch && attempt.branch === `${BRANCH_PREFIX}${ref.workId}/${ref.sessionId}`;

  function promptOf({ attempt, effect }: FlowProcessStep): string | undefined {
    if (effect.kind === 'launch') return undefined;
    if (effect.kind === 'remind') return flowFollowUp({ kind: 'remind' });
    if (effect.kind === 'answer') {
      const question = readFlowQuestions(database(), attempt.taskId).find(({ id }) => id === effect.questionId);
      if (question?.attemptId !== attempt.id) throw stale();
      return flowFollowUp({ kind: 'answer', question: question.text, answer: effect.text });
    }
    const decision = readFlowDecisions(database(), attempt.taskId).find(({ id }) => id === effect.decisionId);
    return flowFollowUp({ kind: effect.kind, hint: decision?.note ?? null, answers: flowAnswers(database(), attempt.taskId, attempt.id) });
  }

  const check: FlowGate['check'] = async (ref, session, key) => {
    if (session.flowAttempt === undefined || foreign(session)) throw mismatch();
    const step = readFlowProcessStep(database(), session.flowAttempt, key);
    if (step === null) throw stale();
    const first = step.effect.kind === 'launch';
    // Продолжение бывает и у `pending`: намерение записали, а процесса доказанно не было.
    if (!belongs(ref, session, step.attempt) || (first && session.lifecycle !== 'pending')) throw mismatch();
    // Работу без запросов разрешений человек ещё не разрешил (§9): включать режим А нечем, запись с ним не наша.
    if (step.attempt.permissionMode !== 'ask') throw mismatch();
    const prompt = promptOf(step);
    return { step, first, permissionMode: step.attempt.permissionMode, ...(prompt === undefined ? {} : { prompt }) };
  };

  const copy: FlowGate['copy'] = async (ref, worktree, { first }) => {
    const found = await inspectCopy(ref.projectPath, worktree);
    if (found.state === 'missing') {
      // Копия начатой попытки пропала вместе с работой: новая на её месте выдала бы пустую папку за продолжение.
      if (first) return 'create';
      throw new FlowStartRefused(hostText('flowCopyMissing', { path: worktree.path }));
    }
    if (found.state === 'replaced' || !found.ownBranch || !found.fromBase || (first && found.head !== worktree.base)) {
      throw new FlowStartRefused(hostText('flowCopyReplaced', { path: worktree.path }));
    }
    return 'ready';
  };

  // Скрытый Workspace у задачи один, а ищут и создают его две записи: подготовка идёт по одной.
  let preparing: Promise<unknown> = Promise.resolve();

  async function prepareNow(projectPath: string, attemptId: string): Promise<SessionRef> {
    const db = database();
    const attempt = readFlowAttempt(db, attemptId);
    if (attempt?.state !== 'reserved' || knownTaskProject(db, projectPath)?.id !== attempt.projectId) throw stale();
    const base = attempt.baseSha;
    const task = readTask(db, attempt.projectId, attempt.taskId);
    if (base === null || task === null) throw stale();
    const workId = flowWorkId(projectPath, task.id) ?? (await createWork(projectPath, { title: task.title, flowTask: task.id })).work.id;
    const own = (await readMap(projectPath, workId)).sessions.filter((session) => session.flowAttempt === attemptId);
    if (own.length > 1) {
      // Какая из двух работала, неизвестно: резерв держим, третью не заводим.
      await recordFlowAttempt(db, commandOf(attempt), attemptId, 'start');
      await recordFlowAttempt(db, commandOf(attempt), attemptId, 'lose', { reason: 'two sessions of one attempt' });
      throw mismatch();
    }
    const { config } = await loadConfig();
    const sessionId = own[0]?.id ?? await createPendingSession(projectPath, workId, {
      provider: attempt.provider, label: `${attempt.stage}: ${task.title}`, task: attempt.brief, origin: 'flow', flowAttempt: attemptId,
      ...(attempt.model === null ? {} : { model: attempt.model }),
    }, (map, id) => {
      const session = map.sessions.find((candidate) => candidate.id === id)!;
      // План копии — той же записью: сессии без папки не бывает, и в папку проекта она не уйдёт.
      session.worktree = plannedWorktree(projectPath, workId, id, base, config.worktreeRoot);
    });
    const session = (await readMap(projectPath, workId)).sessions.find((candidate) => candidate.id === sessionId);
    if (!session?.worktree) throw mismatch();
    await recordFlowAttempt(db, commandOf(attempt, `${attemptId}:session`), attemptId, null,
      { workId, sessionId, copyPath: session.worktree.path, branch: session.worktree.branch });
    return { projectPath, workId, sessionId };
  }

  return {
    check,
    copy,
    claim: (ref, worktree) => claimCopy(ref.projectPath, worktree),
    async begin(ref, admission) {
      const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
      const { attempt, key } = admission.step;
      if (!session?.worktree?.createdAt) throw mismatch();
      const { worktree } = session;
      const now = await check(ref, session, key);
      const replaced = (): FlowStartRefused => new FlowStartRefused(hostText('flowCopyReplaced', { path: worktree.path }));
      const own = await pinCopy(ref.projectPath, worktree).catch(() => { throw replaced(); });
      if (now.step.attempt.id !== attempt.id || await copy(ref, worktree, now) !== 'ready') throw mismatch();
      try {
        await beginFlowProcess(database(), commandOf(attempt), attempt.id, key);
      } catch (error) {
        if (error instanceof TaskStoreError && error.code === 'task-conflict') throw stale();
        throw error;
      }
      return (cwd) => { if (!own(cwd)) throw replaced(); };
    },
    async started({ step: { attempt, key } }, process, conversationId) {
      await recordFlowProcess(database(), commandOf(attempt), attempt.id, key, process, conversationId === null ? {} : { conversationId });
    },
    async lost({ step: { attempt } }, reason) {
      await recordFlowAttempt(database(), commandOf(attempt), attempt.id, 'lose', { reason });
    },
    mayType(ref, session) {
      const attempt = session.flowAttempt === undefined ? null : flowAttemptListens(database(), session.flowAttempt);
      return attempt !== null && !foreign(session) && belongs(ref, session, attempt);
    },
    prepare(projectPath, attemptId) {
      const next = preparing.then(() => prepareNow(projectPath, attemptId));
      preparing = next.catch(() => {});
      return next;
    },
    async recover() {
      for (const attempt of interruptedFlowStarts(database())) {
        await recordFlowAttempt(database(), commandOf(attempt), attempt.id, 'lose', { reason: 'the host stopped while the agent was starting' });
      }
    },
  };
}
