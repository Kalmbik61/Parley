/**
 * Движок флоу (спецификация 2026-12-25, §3, §5.2–5.4, §6; задача 7.3г). Память у него одна — база: проход читает
 * незаконченные шаги, попытки и запуски, делает следующее действие и записывает, чем оно подтверждено. После обрыва тот же
 * проход продолжает с записанного места, а где исход не доказан, останавливается. Проект идёт одним проходом за раз, в
 * порядке Start: копию второй задачи не готовят, пока готовится копия первой.
 */
import { DELIVERY_UNKNOWN, PROCESS_STOPPED, RESET_UNKNOWN, STOPPED_BY_PERSON } from './actions.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, constants, lstat, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  FLOW_ROLE_DRAFTS, TASK_HUMAN, TASK_SYSTEM, beginFlowCapture, beginFlowStage, buildFlowBrief, finishFlowStage, finishFlowStop, flowAnswers, flowAttemptEnded, flowCopyLoad, flowRemarks, flowReminded, flowRoundAttempts, flowRunChain, flowRunsBeside, flowStagePlan, flowTalker, flowTalkers, keepFlowCopy, knownTaskProject,
  lastFlowCapture, openFlowRuns, projectFlowAttempts, publishFlow, readFlowAttempt, readFlowAttempts, readFlowChoice, readFlowCriteria, readFlowDecisions, readFlowDiscussion, readFlowFindings, readFlowPartConflicts,
  readFlowProcess, readFlowProcessStep, readFlowProposal, readFlowQuestions, readFlowResult, readFlowRun, readFlowStep, readFlowSteps, readMap, readTask, readTaskProject, recordFlowAttempt,
  isTaskCommandDone, readTaskViews, redoFlowPart, remindFlow, settleFlowStep, startFlow, supportsMergeTree, waitFlow,
  type FlowAttempt, type FlowAttemptStage, type FlowChoice, type FlowEngineWait, type FlowFindings, type FlowLaunch, type FlowPendingStep, type FlowRun, type FlowStage, type FlowStagePlan,
  type ParsedAgent, type ParleyAgent, type SessionActivity, type SessionNeed, type TaskCommand, type WorktreeInfo,
} from '@parley/core';
import type { SendResult, SessionRef, TaskFlowCopyRemoval } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { HostError } from '../errors.js';
import { hostText, type HostText } from '../host-text.js';
import type { Log } from '../log.js';
import type { PtyManager } from '../pty/pty-manager.js';
import type { SessionsService } from '../sessions/sessions-service.js';
import { duSize } from '../worktrees/worktree-sweeper.js';
import type { FlowEngine } from './actions.js';
import { FlowGitError, copyLeftovers, discardFlowCopy, inspectCopy, isAncestor, issueBranch, mergePart, moveFlowHead, readCommit, readFlowHead, readIndexTree, readProjectHead, readSnapshotCommit, removeFlowCopy, removeUnclaimedCopy, sessionBranches, takeSnapshot } from './git.js';
import type { FlowLaunches } from './launch.js';
import { createFlowOrchestrator, english, type FlowAgent } from './orchestrator.js';
import { closeFlowProcess, closeLostProcess, copyProcesses } from './processes.js';
import type { FlowAgentProblem, FlowAgentChoice } from './ready.js';

/** Как часто проверять то, о чём никто не сообщит: повтор после сбоя, занятый терминал, очередь машины. */
const TICK_MS = 15_000;
const FOLDER = 'your current working folder';
/** Сколько места оставить на диске, когда рядом с идущей частью начинают ещё одну. */
const SPARE_BYTES = 10e9;
const AUTHOR = { name: 'Parley', email: 'parley@localhost' };

export interface FlowEngineDeps {
  database(): DatabaseSync;
  launches: Pick<FlowLaunches, 'prepare' | 'check' | 'begin' | 'started'>;
  sessions: Pick<SessionsService, 'launch' | 'stop' | 'close' | 'starting'>;
  pty: Pick<PtyManager, 'get' | 'on'>;
  activity: Pick<ActivityService, 'get' | 'onChange'>;
  send(params: { ref: SessionRef; text: string; submit: true }): Promise<SendResult>;
  ready(projectPath: string, choice: FlowAgentChoice): Promise<FlowAgentProblem | null>;
  readAgent(stem: string): Promise<ParsedAgent | null>;
  listAgents(): Promise<{ agents: ParleyAgent[] }>;
  /** Последняя реплика агента из ленты. */
  lastReply(ref: SessionRef): Promise<string | null>;
  log: Pick<Log, 'warn'>;
  /** Сколько свободно на диске с этой папкой. */
  freeBytes?(dir: string): Promise<number>;
  tickMs?: number;
}

export interface RunningFlowEngine extends FlowEngine {
  /** До `start` движок отвечает на вопросы, но ничего не делает. */
  start(): void;
  stop(): Promise<void>;
  /** Проход до конца, вместе с уже идущим. */
  settled(projectPath: string): Promise<void>;
  /** Почему предложение разбора принять нельзя: словами для его автора. */
  proposalProblems(projectPath: string, attempt: FlowAttempt, output: unknown): Promise<string[]>;
  /** Почему вопрос разбора человеку задавать не надо. */
  questionProblems(projectPath: string, attempt: FlowAttempt, question: string): Promise<string[]>;
}

/** Через сколько повторить поручение, которое терминал не принял, и сколько терпеть неудачный снимок. */
const RESEND_MS = 5_000;
/** Сколько живому агенту начинать ход. Дольше он, скорее всего, стоит на экране запуска: доверие к папке, новые хуки, вход. */
const STARTUP_MS = 60_000;
/** Сколько имён файлов оставленной копии показать; всего их сколько угодно. */
const SHOWN_FILES = 200;
/** Команду git и его советы человеку не показываем: причина — в строках между ними, имена файлов — в последних. */
const saidBy = (error: unknown): string =>
  (error as Error).message.split('\n').filter((line) => line.trim() !== '' && !/^(?:Command failed|hint):/.test(line)).slice(0, 8).join(' ').slice(0, 500);
const copyOf = (attempt: FlowAttempt): WorktreeInfo | null =>
  (attempt.copyPath === null || attempt.branch === null || attempt.baseSha === null ? null : { path: attempt.copyPath, branch: attempt.branch, base: attempt.baseSha, createdAt: null } as WorktreeInfo);

export function createFlowEngine(deps: FlowEngineDeps): RunningFlowEngine {
  const { sessions, pty, activity, launches } = deps;
  const freeBytes = deps.freeBytes ?? (async (dir: string): Promise<number> => { const { bavail, bsize } = await statfs(dir); return bavail * bsize; });
  const db = (): DatabaseSync => deps.database();
  const commandOf = (projectId: string): TaskCommand =>
    ({ projectId, commandId: randomUUID(), actor: TASK_SYSTEM, generation: readTaskProject(db(), projectId).generation });
  const refOf = (projectPath: string, { workId, sessionId }: FlowAttempt): SessionRef | null => (workId === null || sessionId === null ? null : { projectPath, workId, sessionId });
  const record = (attempt: FlowAttempt, ...happened: [Parameters<typeof recordFlowAttempt>[3], Parameters<typeof recordFlowAttempt>[4]?]) =>
    recordFlowAttempt(db(), commandOf(attempt.projectId), attempt.id, ...happened);
  const settle = (attempt: Pick<FlowAttempt, 'projectId'>, key: string, outcome: 'done' | 'dropped' | 'retry') => settleFlowStep(db(), commandOf(attempt.projectId), key, outcome);
  const wait = (attempt: FlowAttempt, reason: FlowEngineWait, open = true) =>
    waitFlow(db(), commandOf(attempt.projectId), { taskId: attempt.taskId, runId: attempt.runId }, reason, open);
  const stepsOf = (attempt: FlowAttempt): FlowPendingStep[] =>
    readFlowSteps(db(), attempt.projectId).filter(({ effect }) => 'attemptId' in effect && effect.attemptId === attempt.id && effect.kind !== 'capture' && effect.kind !== 'cancel');

  // --- Процесс ---

  const busy = (ref: SessionRef): boolean => pty.get(ref) !== undefined || sessions.starting(ref);
  /** Процесс попытки вышел вместе с группой. `false` — это не доказано. */
  async function gone(ref: SessionRef, attempt: FlowAttempt, stop = false): Promise<boolean> {
    if (busy(ref)) return false;
    const { process, lost } = readFlowProcess(db(), attempt);
    if (lost !== null) {
      if (attempt.copyPath === null) return false;
      if (!(stop ? await closeLostProcess(attempt.copyPath, lost) : (await copyProcesses(attempt.copyPath))?.length === 0)) return false;
    }
    return process === null || closeFlowProcess(process, stop);
  }
  /** `close` — попытка кончилась: заодно снять сессию с очереди машины и закрыть. */
  async function halt(ref: SessionRef, attempt: FlowAttempt, close = false): Promise<boolean> {
    await (close ? sessions.close(ref) : sessions.stop(ref));
    return gone(ref, attempt, true);
  }

  /** С какого времени события относятся к последнему поручению — с отправки, а не с подтверждения: прежний конец хода, пришедший после продолжения, не считается. */
  function since(ref: SessionRef, attempt: FlowAttempt): number {
    const { process } = readFlowProcess(db(), attempt);
    return Math.max(pty.get(ref)?.startedAt ?? 0, ...[process?.startedAtProcess, process?.sentAt, readFlowResult(db(), attempt.id)?.submittedAt].map((at) => Date.parse(at ?? '') || 0));
  }
  /** Ход кончился после последнего поручения, а сданный — после сдачи; фоновой работы нет. Ход, который закрыл запуск нового процесса, агент не кончал. */
  const turnOver = (ref: SessionRef, attempt: FlowAttempt, now: SessionActivity | undefined): boolean =>
    now !== undefined && now.turnEndedAt !== null && now.endedByRestart !== true && now.quietTurn !== true && !now.heldByBackground && now.runningBackground.length === 0 && Date.parse(now.turnEndedAt) >= since(ref, attempt);

  // --- Поручения агенту ---

  const refusedAt = new Map<string, number>();

  /**
   * Поручение получено: агент начал или закончил ход уже после него. Запуск процесса ещё ничего не доказывает. Напечатанное в
   * терминал узнаём по времени отправки и тогда, когда процесс уже вышел; запрос к человеку — тоже начатый ход.
   */
  function received(ref: SessionRef, { receipt }: FlowPendingStep): boolean {
    const sentAt = Date.parse(String(receipt?.['sentAt'])) || 0;
    const from = Math.max(pty.get(ref)?.startedAt ?? 0, sentAt);
    const now = activity.get(ref)?.activity;
    if (now === undefined || from === 0) return false;
    const after = (at: string | null): boolean => at !== null && Date.parse(at) > from;
    return (now.endedByRestart !== true && after(now.turnEndedAt)) || (now.activity === 'working' && (now.turnBoundaryAt === null || after(now.turnBoundaryAt)))
      || (now.activity === 'blocked' && sentAt > 0 && after(now.turnBoundaryAt));
  }

  async function deliver(projectPath: string, step: FlowPendingStep, attempt: FlowAttempt): Promise<void> {
    const { key } = step;
    if (flowAttemptEnded(attempt.state)) return void await settle(attempt, key, 'dropped');
    if (step.begun) {
      const ref = refOf(projectPath, attempt);
      if (attempt.state === 'submitted' || (ref !== null && received(ref, step))) await settle(attempt, key, 'done');
      return;
    }
    if (readFlowProcessStep(db(), attempt.id, key) === null) return;
    const ref = refOf(projectPath, attempt) ?? await launches.prepare(projectPath, attempt.id);
    const session = (await readMap(projectPath, ref.workId)).sessions.find(({ id }) => id === ref.sessionId);
    // В очереди машины: запуск с этим же шагом повторит она.
    if (session === undefined || session.queued != null || sessions.starting(ref)) return;
    const handle = pty.get(ref);
    if (handle !== undefined) {
      if (attempt.state !== 'running') return void await halt(ref, attempt);
      // О чужом черновике человеку скажет `observe`; отклонённую вставку повторяем не сразу.
      if (!turnOver(ref, attempt, activity.get(ref)?.activity) || handle.hasDraft() || (refusedAt.get(key) ?? 0) + RESEND_MS > Date.now()) return;
      const admission = await launches.check(ref, session, key);
      await launches.begin(ref, admission);
      const { process } = readFlowProcess(db(), attempt);
      await launches.started(admission, { pid: handle.pid, startedAtProcess: process?.startedAtProcess ?? null, sentAt: new Date().toISOString() }, null);
      const sent = await deps.send({ ref, text: admission.prompt!, submit: true }).catch((error: unknown) => error as Error);
      if (sent instanceof Error || (sent.inserted && !sent.submitted)) await record(attempt, 'lose', { reason: 'the message may not have reached the agent' });
      // Ничего не напечатано: терминал занят или на нём вопрос. Напечатанное доставлено, только когда агент начал ход.
      else if (!sent.submitted) {
        refusedAt.set(key, Date.now());
        setTimeout(() => wake(projectPath), RESEND_MS + 50).unref();
        await settle(attempt, key, 'retry');
      }
      return;
    }
    try {
      if (await sessions.launch(ref, step.effect.kind === 'launch' ? 'launch' : 'resume', { by: 'flow', flowStep: key }) !== 'held') return;
      throw new Error('The launch is waiting for a person.');
    } catch (error) {
      // Шаг всё ещё можно взять — значит, намерения не было и процесса доказанно нет. Иначе исход записал допуск или пришёл Stop.
      if (readFlowProcessStep(db(), attempt.id, key) === null) return;
      await settle(attempt, key, 'dropped');
      const reason = (error as Error).message;
      if (step.effect.kind !== 'launch') return void await died(attempt, reason);
      await record(attempt, 'refuse', { reason });
      await clean(projectPath, attempt.id);
    }
  }

  // --- Конец этапа ---

  /** Снимок разработки. Спорное возвращает списком: решает человек. */
  async function capture(projectPath: string, attempt: FlowAttempt): Promise<{ sha: string; key: string; at: string } | { key: string; number: number; items: Extract<Awaited<ReturnType<typeof takeSnapshot>>, { status: 'contested' }>['items'] }> {
    const copy = copyOf(attempt)!;
    const state = await inspectCopy(projectPath, copy);
    if (state.state !== 'present') throw new Error(`The copy of ${attempt.id} is ${state.state}`);
    const { key, number, accepted, head, at } = await beginFlowCapture(db(), commandOf(attempt.projectId), attempt.id, state.head);
    const task = readTask(db(), attempt.projectId, attempt.taskId)!;
    const taken = await takeSnapshot({ projectPath, copy, runId: attempt.runId!, attemptId: attempt.id, number, head, author: AUTHOR, date: at, message: `${task.number}: ${task.title}`, accepted });
    return taken.status === 'taken' ? { sha: taken.sha, key, at } : { key, number, items: taken.items };
  }

  /** Сохраняет работу попытки, которая не станет результатом; возвращает, что помешало. */
  async function salvage(projectPath: string, attempt: FlowAttempt): Promise<string | undefined> {
    const copy = copyOf(attempt);
    if (attempt.stage !== 'develop' || copy === null || (await inspectCopy(projectPath, copy)).state === 'missing') return undefined;
    try {
      const saved = await capture(projectPath, attempt);
      await settle(attempt, saved.key, 'done');
      return 'sha' in saved ? undefined : `copy kept: ${saved.items.map(({ kind, path }) => (path === null ? kind : `${kind} ${path}`)).join(', ')}`;
    } catch (error) {
      return `copy kept: ${(error as Error).message}`;
    }
  }

  /** Можно ли закончить сданный этап. Части чужая остановка не мешает — только своя, Stop и сбой её же слияния, о котором уже спросили человека. */
  const mayFinish = (run: FlowRun, attempt: FlowAttempt): boolean => run.state === 'working'
    || (flowRunsBeside(attempt) && run.state !== 'stopping' && !run.waits.some((one) => ('attemptId' in one && one.attemptId === attempt.id) || (one.reason === 'setup' && one.saving === attempt.id)));

  /** С какого времени не удаётся один и тот же шаг: конец этапа попытки или следующий шаг запуска. */
  const failing = new Map<string, number>();
  /** Мимолётный сбой пройдёт на следующем проходе; повторившийся сам не пройдёт, и человек должен его увидеть. */
  async function orStop(id: string, act: () => Promise<void>, stop: (error: unknown) => Promise<unknown>): Promise<void> {
    try {
      await act();
      failing.delete(id);
    } catch (error) {
      const since = failing.get(id) ?? Date.now();
      failing.set(id, since);
      if (Date.now() - since >= RESEND_MS) {
        failing.delete(id);
        await stop(error);
      }
      throw error;
    }
  }

  /** Голову сдвинула работа другой сданной попытки, а записать это не успели: сначала закончат её. */
  async function moved(projectPath: string, run: FlowRun, except?: string): Promise<boolean> {
    const head = await readFlowHead(projectPath, run.id);
    if (head === null || head === run.headSha) return false;
    for (const one of readFlowAttempts(db(), run.taskId)) {
      const taken = one.runId === run.id && one.endedAt === null && one.id !== except ? snapshotOf(one) : null;
      const sha = taken && await readSnapshotCommit(projectPath, taken);
      if (sha && await isAncestor(projectPath, sha, head) && !await isAncestor(projectPath, sha, run.headSha!)) return true;
    }
    return false;
  }

  /** Какой станет голова запуска со снимком попытки. Время, автор и текст постоянные: повтор даёт тот же коммит. */
  async function joined(projectPath: string, attempt: FlowAttempt, run: FlowRun, { sha, at }: { sha: string; at: string }): ReturnType<typeof mergePart> {
    const part = run.parts.find(({ id }) => id === attempt.part);
    if (part === undefined) return { sha };
    const message = `${readTask(db(), attempt.projectId, attempt.taskId)!.number}: merge ${part.title}`;
    return mergePart(projectPath, { head: run.headSha!, sha, author: AUTHOR, date: at, message });
  }

  async function complete(projectPath: string, attempt: FlowAttempt): Promise<void> {
    const run = attempt.runId === null ? null : readFlowRun(db(), attempt.runId);
    if (run !== null && !mayFinish(run, attempt)) return;
    let done: { sha: string; key: string } | null = null;
    let copyBytes: number | null = null;
    if (attempt.stage === 'develop') {
      if (await moved(projectPath, run!, attempt.id)) return;
      const saved = await capture(projectPath, attempt).then(async (taken) => {
        if (!('sha' in taken)) return taken;
        if (flowRunsBeside(attempt)) copyBytes = await duSize(path.resolve(projectPath, attempt.copyPath!));
        return { key: taken.key, ...await joined(projectPath, attempt, run!, taken) };
      });
      if ('conflicts' in saved) {
        if (!mayFinish(readFlowRun(db(), run!.id)!, attempt)) return;
        await redoFlowPart(db(), commandOf(attempt.projectId), attempt.id, saved.conflicts);
        await settle(attempt, saved.key, 'done');
        return clean(projectPath, attempt.id);
      }
      if (!('sha' in saved)) {
        await settle(attempt, saved.key, 'done');
        return void await wait(attempt, { reason: 'capture', attemptId: attempt.id, number: saved.number, items: saved.items });
      }
      // Между снимком и сдвигом мог прийти Stop: тогда голову двигать незачем, работу сохранит остановка.
      if (!mayFinish(readFlowRun(db(), run!.id)!, attempt)) return;
      if ((await moveFlowHead(projectPath, run!.id, run!.headSha, saved.sha)).status === 'conflict') {
        return void await wait(attempt, { reason: 'setup', stage: attempt.stage, agent: attempt.agent, detail: hostText('flowHeadMoved').english, saving: attempt.id });
      }
      done = saved;
    }
    await finishFlowStage(db(), commandOf(attempt.projectId), attempt.id, done?.sha ?? null, copyBytes);
    if (done !== null) await settle(attempt, done.key, 'done');
    await clean(projectPath, attempt.id);
  }

  const snapshotOf = (attempt: FlowAttempt): { runId: string; attemptId: string; number: number; at: string } | null => {
    const last = attempt.stage === 'develop' ? lastFlowCapture(db(), attempt) : null;
    return last === null ? null : { runId: attempt.runId!, attemptId: attempt.id, ...last };
  };
  /** Закрывает сессию конченой попытки и убирает копию. Копию, о которой есть сомнение, оставляет с причиной. */
  async function clean(projectPath: string, attemptId: string): Promise<void> {
    const attempt = readFlowAttempt(db(), attemptId)!;
    const [ref, copy] = [refOf(projectPath, attempt), copyOf(attempt)];
    if (ref === null || copy === null) return;
    try {
      await sessions.close(ref);
      const taken = snapshotOf(attempt);
      const removed = await removeFlowCopy(projectPath, copy, attempt.stage === 'develop' ? taken ?? 'none' : null)
        // Не вышло даже сверить: копия на месте, и человек должен о ней узнать.
        .catch((error: unknown) => { deps.log.warn('копия этапа не убрана', { attemptId, error: String(error) }); return { removed: false, reason: 'refused' } as const; });
      if (removed.removed) return;
      const files = await copyLeftovers(projectPath, copy, taken).catch(() => []);
      const reason = [`copy kept: ${removed.reason}`, files.join(', ')].filter(Boolean).join(' ').slice(0, 500);
      if (attempt.reason === reason) return;
      await keepFlowCopy(db(), commandOf(attempt.projectId), attemptId, reason, { why: removed.reason, files: files.slice(0, SHOWN_FILES), total: files.length, bytes: await duSize(path.resolve(projectPath, copy.path)) });
    } catch (error) {
      deps.log.warn('копия этапа не убрана', { attemptId, error: String(error) });
    }
  }

  /** Новый этап убирает нетронутые копии, которые прошлые отказы запуска оставили без метки. С правками — остаются. */
  async function tidy(projectPath: string, taskId: string): Promise<void> {
    for (const attempt of readFlowAttempts(db(), taskId)) {
      const copy = attempt.state === 'refused' ? copyOf(attempt) : null;
      if (copy !== null && existsSync(copy.path) && await removeUnclaimedCopy(projectPath, copy)) await keepFlowCopy(db(), commandOf(attempt.projectId), attempt.id, 'unused copy removed');
    }
  }

  // --- Что с попыткой ---

  /** Чего попытка уже ждёт. */
  const heldBy = (attempt: FlowAttempt): readonly (string | null)[] => {
    if (attempt.runId !== null) return readFlowRun(db(), attempt.runId)!.waits.filter((one) => 'attemptId' in one && one.attemptId === attempt.id).map(({ reason }) => reason);
    const proposal = readFlowProposal(db(), attempt.taskId);
    return proposal?.attemptId === attempt.id ? [proposal.reason] : [];
  };

  /** Лимит, запрос к человеку и его черновик: открыть причину, а прошла — закрыть. */
  async function waits(attempt: FlowAttempt, need: Pick<SessionNeed, 'kind' | 'resetsAt' | 'detail'> | null, draft = false): Promise<void> {
    const run = attempt.runId === null ? null : readFlowRun(db(), attempt.runId);
    if (run?.state === 'stopping') return;
    const known = heldBy(attempt);
    const wanted: FlowEngineWait | null = draft ? { reason: 'draft', attemptId: attempt.id } : need === null ? null
      : need.kind === 'limit' ? { reason: 'limit', attemptId: attempt.id, resetAt: need.resetsAt } : { reason: 'permission', attemptId: attempt.id };
    for (const past of [{ reason: 'limit', attemptId: attempt.id, resetAt: null }, { reason: 'permission', attemptId: attempt.id }, { reason: 'draft', attemptId: attempt.id }] as const) {
      if (known.includes(past.reason) && wanted?.reason !== past.reason) await wait(attempt, past, false);
    }
    if (wanted !== null && !known.includes(wanted.reason)) {
      // Слова вендора остаются у попытки: карточка показывает их под причиной остановки.
      // У разбора нет своей причины ожидания со сроком, поэтому неизвестный срок сказан тут же.
      const said = need?.kind === 'limit' && !draft ? need.detail : null;
      if (said !== null) await record(attempt, null, { reason: run === null && need!.resetsAt === null ? `${said} ${RESET_UNKNOWN}` : said });
      await wait(attempt, wanted);
    }
  }

  /** Процесса доказанно нет: ждать от него больше нечего, продолжает человек. */
  async function died(attempt: FlowAttempt, reason: string): Promise<void> {
    await waits(attempt, null);
    for (const { key, begun } of stepsOf(attempt)) if (begun) await settle(attempt, key, 'dropped');
    await record(attempt, 'die', { reason });
  }

  /** Когда увидели, что процесс вышел с непрочитанным поручением. */
  const unreadAt = new Map<string, number>();
  /**
   * Процесс вышел. Напечатанное поручение, хода по которому не видно, сами не повторяем: агент мог его получить, а второй
   * запуск платный. Продолжает человек, и «Continue» несёт все его ответы.
   */
  async function exited(projectPath: string, attempt: FlowAttempt, pending: readonly FlowPendingStep[]): Promise<void> {
    const unread = pending.find(({ receipt }) => receipt?.['sentAt'] != null);
    if (unread === undefined) return died(attempt, PROCESS_STOPPED);
    // О начатом ходе журнал сессии может сказать и после выхода, а после перезапуска хоста его ещё читают.
    const since = unreadAt.get(unread.key);
    if (since === undefined) {
      unreadAt.set(unread.key, Date.now());
      setTimeout(() => wake(projectPath), RESEND_MS + 50).unref();
    }
    if (since === undefined || Date.now() - since < RESEND_MS) return;
    unreadAt.delete(unread.key);
    await died(attempt, DELIVERY_UNKNOWN);
  }

  /** Ход кончился без сдачи: один раз просим сдать, потом останавливаемся и зовём человека. */
  async function unsubmitted(projectPath: string, ref: SessionRef, attempt: FlowAttempt): Promise<void> {
    if (!flowReminded(db(), attempt)) {
      // Процесса уже нет: сначала сохранить сделанное, продолжение той же сессии может его изменить.
      if (pty.get(ref) === undefined) await salvage(projectPath, attempt);
      return void await remindFlow(db(), commandOf(attempt.projectId), attempt.id);
    }
    if (!await halt(ref, attempt)) return void await record(attempt, 'lose', { reason: 'the process did not stop' });
    await salvage(projectPath, attempt);
    await record(attempt, 'give-up', { lastReply: await deps.lastReply(ref) ?? undefined });
  }

  async function observe(projectPath: string, id: string): Promise<void> {
    const attempt = readFlowAttempt(db(), id)!;
    const ref = refOf(projectPath, attempt);
    if (ref === null || sessions.starting(ref)) return;
    const live = pty.get(ref) !== undefined;
    const now = activity.get(ref)?.activity;
    const pending = stepsOf(attempt);
    if (attempt.state === 'unknown') {
      // Доказать можно два исхода: поручение дошло до живого процесса или процесс вышел вместе с группой.
      const handedIn = readFlowResult(db(), id) !== null;
      if (!live) { if (await gone(ref, attempt, handedIn)) await exited(projectPath, attempt, handedIn ? [] : pending); }
      else if (!pending.some(({ begun }) => begun) && !handedIn) await record(attempt, 'started');
      return;
    }
    if (attempt.state === 'submitted') {
      if (live && !turnOver(ref, attempt, now)) return;
      // Без ручки ждать нечего: работа сдана, а агент остался без терминала.
      if (!(live ? await halt(ref, attempt) : await gone(ref, attempt, true))) return void await record(attempt, 'lose', { reason: 'the process did not stop' });
      return orStop(id, () => complete(projectPath, attempt), (error) =>
        wait(attempt, { reason: 'setup', stage: attempt.stage, agent: attempt.agent, detail: hostText('flowSaveFailed', { error: saidBy(error) }).english, saving: id }));
    }
    if (attempt.state !== 'running') return;
    const asked = readFlowQuestions(db(), attempt.taskId).some((question) => question.attemptId === id && question.state === 'open');
    if (live) {
      if (now === undefined) return;
      // Прежнее ожидание не мешает поручению, которое вот-вот уйдёт или только что ушло.
      const need = now.need !== null && !pending.some(({ begun }) => !begun) && Date.parse(now.need.since) >= since(ref, attempt) ? now.need : null;
      const signIn = need?.kind === 'sign-in';
      const draft = pending.some(({ begun }) => !begun) && turnOver(ref, attempt, now) && pty.get(ref)?.hasDraft() === true;
      // Что на экране, не читаем и за человека не отвечаем: зовём его, а начнётся ход — ожидание уйдёт само.
      const silent = !asked && now.activity !== 'working' && pending.some(({ begun }) => begun) && Date.now() - since(ref, attempt) >= STARTUP_MS;
      await waits(attempt, need !== null && !signIn ? need : silent ? { kind: 'startup', resetsAt: null, detail: null } : null, draft);
      if ((need !== null && !signIn) || asked || pending.length > 0 || !turnOver(ref, attempt, now)) return;
      // Ошибка вендора — не «не сдано»: повторять за человека нельзя, он продолжит ту же сессию.
      const broken = signIn ? need.detail ?? 'sign in to the provider again' : now.failure && (now.failure.text || (now.failure.error ?? 'the provider reported an error'));
      if (broken === undefined) return unsubmitted(projectPath, ref, attempt);
      if (!await halt(ref, attempt)) return void await record(attempt, 'lose', { reason: 'the process did not stop' });
      return died(attempt, broken);
    }
    // Ответа ждёт и вышедшая сессия: её поднимет сам ответ.
    if (asked || pending.some(({ begun }) => !begun)) return;
    if (!await gone(ref, attempt)) return void await record(attempt, 'lose', { reason: 'the process outlived its host' });
    // Вышел на лимите или на запросе к человеку — напоминать не о чем: поднимет его тот, кто решит продолжить.
    const held = now?.need != null || heldBy(attempt).some((reason) => reason === 'limit' || reason === 'permission');
    if (pending.length === 0 && !held && turnOver(ref, attempt, now)) return unsubmitted(projectPath, ref, attempt);
    await exited(projectPath, attempt, pending);
  }

  /**
   * Голову этой сдачей уже сдвинули, а записать переход не успели: этап закончен, отменять и повторять его нельзя. Наш ли это
   * сдвиг, решает весь коммит, а не его родители: содержимое чужого слияния может быть другим.
   */
  async function landed(projectPath: string, attemptId: string): Promise<boolean> {
    const attempt = readFlowAttempt(db(), attemptId)!;
    const run = attempt.runId === null || attempt.state !== 'submitted' ? null : readFlowRun(db(), attempt.runId);
    const taken = run && snapshotOf(attempt);
    const head = taken && await readFlowHead(projectPath, run!.id);
    if (!head || head === run!.headSha) return false;
    const sha = await readSnapshotCommit(projectPath, taken!);
    const ours = sha === null ? null : await joined(projectPath, attempt, run!, { sha, at: taken!.at });
    if (ours === null || !('sha' in ours) || ours.sha !== head) return false;
    await finishFlowStage(db(), commandOf(attempt.projectId), attemptId, head);
    return true;
  }

  /** Останавливает попытку, которая больше не нужна. `false` — выход не доказан, резерв держим. */
  async function end(projectPath: string, attempt: FlowAttempt): Promise<{ kept: string | undefined } | false> {
    const ref = refOf(projectPath, attempt);
    if (ref !== null && !await halt(ref, attempt, true)) return false;
    if (attempt.state === 'unknown') await died(attempt, PROCESS_STOPPED);
    if (await landed(projectPath, attempt.id)) return { kept: undefined };
    return { kept: flowAttemptEnded(attempt.state) ? undefined : await salvage(projectPath, attempt) };
  }

  async function take(projectPath: string, step: FlowPendingStep, projectId: string): Promise<void> {
    const { effect, key, subject } = step;
    if (effect.kind === 'stop') {
      const run = readFlowRun(db(), subject)!;
      // Карточку уже отпустили, а отметить шаг не успели.
      if (run.releasedAt !== null) return void await settle({ projectId }, key, 'done');
      const active = readFlowAttempts(db(), run.taskId).filter((one) => one.runId === run.id && one.endedAt === null);
      const kept: Record<string, string> = {};
      let left = false;
      for (const attempt of active) {
        const ended = await end(projectPath, attempt);
        if (ended === false) left = true;
        else if (ended.kept !== undefined) kept[attempt.id] = ended.kept;
      }
      if (left) return;
      await finishFlowStop(db(), commandOf(projectId), run.id, kept);
      await settle({ projectId }, key, 'done');
      for (const { id } of active) await clean(projectPath, id);
      return;
    }
    if (effect.kind === 'head') {
      if ((await moveFlowHead(projectPath, subject, effect.from, effect.to)).status === 'conflict') throw new Error(`The head of ${subject} was moved by someone else`);
      return void await settle({ projectId }, key, 'done');
    }
    const attempt = readFlowAttempt(db(), effect.attemptId)!;
    if (effect.kind === 'cancel') {
      const ended = await end(projectPath, attempt);
      if (ended === false) return;
      if (!flowAttemptEnded(readFlowAttempt(db(), attempt.id)!.state)) await record(attempt, 'cancel', { reason: ended.kept ?? 'cancelled' });
      await settle(attempt, key, 'done');
      return clean(projectPath, attempt.id);
    }
    if (effect.kind !== 'capture') return deliver(projectPath, step, attempt);
    // Снимок берёт `complete`: здесь только тот, чья попытка уже кончилась.
    if (flowAttemptEnded(attempt.state)) await settle(attempt, key, step.begun ? 'done' : 'dropped');
  }

  // --- Следующий этап ---

  const orchestrator = createFlowOrchestrator(deps);
  const launchOf = (attemptId: string, stage: FlowAttemptStage, agent: FlowAgent, brief: Omit<Parameters<typeof buildFlowBrief>[0], 'stage' | 'attemptId' | 'folder' | 'instructions' | 'answers'>): FlowLaunch => ({
    attemptId, agent: agent.stem, agentHash: agent.hash, provider: agent.provider, model: agent.model ?? null,
    brief: buildFlowBrief({ ...brief, answers: flowAnswers(db(), brief.taskId), stage, attemptId, folder: FOLDER, instructions: `${FLOW_ROLE_DRAFTS[stage]}\n\n${agent.instructions}` }),
    ...(brief.remarks?.length || brief.hint ? { input: { ...(brief.remarks?.length ? { remarks: [...brief.remarks] } : {}), ...(brief.hint ? { hint: brief.hint } : {}) } } : {}),
  });

  /** Тексты законченных сдач этапа в этом флоу, вместе с тем, что сделано до Stop. */
  const flowChainResults = (run: FlowRun, stage: FlowStage): string[] => {
    const chain = new Set(flowRunChain(db(), run).map(({ id }) => id));
    return readFlowAttempts(db(), run.taskId).filter((one) => one.stage === stage && one.state === 'finished' && chain.has(one.runId!))
      .flatMap(({ id }) => readFlowResult(db(), id)?.text ?? []);
  };
  const handedIn = (run: FlowRun, stage: 'plan'): { plan?: string } => {
    const text = flowChainResults(run, stage).at(-1);
    return text === undefined ? {} : { plan: text };
  };

  /** Что разработчику исправить: провалы проверок и замечания ревью после прошлой разработки и подсказка. Замечание при Return уже стало критерием. */
  function feedback(run: FlowRun): { remarks: string[]; hint?: string } {
    const round = flowRoundAttempts(db(), run).filter(({ state }) => state === 'finished');
    const since = round.findLastIndex(({ stage }) => stage === 'develop');
    if (since < 0) return { remarks: [] };
    const remarks = flowRemarks(db(), run.taskId, round.slice(since + 1).map(({ id }) => id), true);
    const hint = readFlowDecisions(db(), run.taskId).findLast(({ kind, at }) => kind === 'hint' && at >= (round[since]!.endedAt ?? ''))?.note;
    return { remarks, ...(hint ? { hint } : {}) };
  }

  /** Что решили по анализу: это читает и разбор изменения, и каждый его этап. */
  const decidedOf = (findings: FlowFindings, { option, note }: FlowChoice) => ({ answer: findings.answer, option: option === null ? null : findings.options[option]!, note });

  /**
   * Кто говорит и что он слышал: мнения дают вслепую, ответы и выводы — по всему, что сказано. За участника мог говорить
   * запасной, поэтому имя — у того, кто говорил, а `agent` — кто говорит сейчас. Номер нужен, когда один агент говорит за двоих.
   */
  function talkOf(run: FlowRun, part: string, agent: string, criteriaVersion: number): NonNullable<Parameters<typeof buildFlowBrief>[0]['talk']> {
    const said = readFlowDiscussion(db(), run, criteriaVersion);
    const voices = [...flowTalkers(run).map((one, at) => ({ agent: one.agent, at })), ...[...said, { agent, part }].map((one) => ({ agent: one.agent, at: flowTalker(one.part) }))];
    const speaker = (one: { agent: string; part: string }): string => {
      const at = flowTalker(one.part);
      return voices.some((voice) => voice.agent === one.agent && voice.at !== at) ? `${one.agent} (${at + 1})` : one.agent;
    };
    const own = speaker({ agent, part });
    return part.startsWith('position:') ? { speaker: own } : { speaker: own, said: said.map((one) => ({ speaker: speaker(one), text: one.text })) };
  }

  /** Размер копии, пока в проекте не закончили ни одной: меряем идущую, один раз и уже с зависимостями. Не вышло — берём размер проекта. */
  const sizes = new Map<string, number | null>();
  /** Можно ли начать ещё одну часть рядом с идущими: слить их сумеет только новый git, а копий должно хватить места. Измерить не вышло — по очереди. */
  async function room(projectPath: string, projectId: string): Promise<boolean> {
    const { open, bytes: last } = flowCopyLoad(db(), projectId);
    const copy = projectFlowAttempts(db(), projectId, 'active').find(({ copyPath, startedAt }) => copyPath !== null && startedAt !== null && existsSync(path.resolve(projectPath, copyPath)));
    if (copy === undefined) return false;
    if (last === null && !sizes.has(copy.id)) sizes.set(copy.id, await duSize(path.resolve(projectPath, copy.copyPath!)) ?? await duSize(projectPath));
    const bytes = last ?? sizes.get(copy.id)!;
    return bytes !== null && await supportsMergeTree() && await freeBytes(path.resolve(projectPath, copy.copyPath!)) >= SPARE_BYTES + (open + 1) * bytes;
  }

  /**
   * С чего начать разработку: со снимка последней несданной работы — её прервали, отдали другому агенту или остановили вместе
   * с прежним запуском. С головы — если работу сдали, её нет, она не сошлась при слиянии или человек велел начать этап заново.
   */
  async function baseOf(projectPath: string, run: FlowRun, part = ''): Promise<string> {
    const head = run.headSha!;
    const clash = readFlowPartConflicts(db(), run).get(part)?.attemptId;
    const over = new Set(readFlowDecisions(db(), run.taskId).filter(({ kind }) => kind === 'start-over').map(({ attemptId }) => attemptId));
    for (const attempt of flowRoundAttempts(db(), run).filter((one) => one.stage === 'develop' && one.part === part).reverse()) {
      if (attempt.state === 'finished' || over.has(attempt.id) || attempt.id === clash) return head;
      const taken = snapshotOf(attempt);
      const sha = taken && await readSnapshotCommit(projectPath, taken);
      if (!sha) continue;
      if (await isAncestor(projectPath, sha, head)) return head;
      // Соседние части успели слиться: пусть лежат в папке вместе с этой работой. Не сходятся — папка от снимка.
      const merged = await supportsMergeTree() ? await mergePart(projectPath, { head, sha, author: AUTHOR, date: new Date().toISOString(), message: 'Work before the stop' }) : null;
      return merged !== null && 'sha' in merged ? merged.sha : sha;
    }
    return head;
  }

  const advance = (projectPath: string, runId: string): Promise<void> => orStop(runId, () => proceed(projectPath, runId), async (error) => {
    const [run, step] = [readFlowRun(db(), runId)!, readFlowStep(db(), runId)];
    // Ветку выдают после последнего этапа: своего у неё нет.
    const at = step?.kind === 'stage' ? flowStagePlan(run, step.stage, step.part) : step?.kind === 'publish' ? run.stages.at(-1) : null;
    if (at) await waitFlow(db(), commandOf(run.projectId), { taskId: run.taskId, runId }, { reason: 'setup', stage: at.stage, agent: at.agent, detail: hostText('flowStepFailed', { error: saidBy(error) }).english });
  });

  async function proceed(projectPath: string, runId: string): Promise<void> {
    const run = readFlowRun(db(), runId)!;
    const step = readFlowStep(db(), runId);
    if (step === null || (step.kind !== 'stage' && step.kind !== 'publish')) return;
    const task = readTask(db(), run.projectId, run.taskId)!;
    const headSha = run.headSha!;
    if (step.kind === 'publish') {
      const branch = await issueBranch(projectPath, task.number, headSha);
      return void await publishFlow(db(), commandOf(run.projectId), runId, { branch, sha: headSha });
    }
    const { stage, part } = step;
    if (step.beside && !await room(projectPath, run.projectId)) return;
    const setup = (agent: string, detail: string) =>
      waitFlow(db(), commandOf(run.projectId), { taskId: run.taskId, runId }, { reason: 'setup', stage, agent, detail });
    const plan = flowStagePlan(run, stage, part)!;
    const head = await readFlowHead(projectPath, runId);
    if (await moved(projectPath, run)) return;
    if (head !== headSha && (head !== null || (await moveFlowHead(projectPath, runId, null, headSha)).status === 'conflict')) {
      return void await setup(plan.agent, hostText('flowHeadMoved').english);
    }
    let first: HostText | string | undefined;
    for (const stem of [plan.agent, ...(plan.namedByHuman ? [] : plan.spares)]) {
      const choice = await orchestrator.choose(projectPath, stem);
      if ('problem' in choice) { first ??= choice.problem; continue; }
      await tidy(projectPath, task.id);
      const { remarks, hint } = feedback(run);
      const decided = run.route === 'analysis' ? null : readFlowChoice(db(), task.id);
      const talks = stage === 'discuss' || stage === 'findings';
      // План убрали из команды — выводы читают те, кто делит работу и делает её.
      const discussed = run.route === 'analysis-change' && (run.stages.some((one) => one.stage === 'plan') ? stage === 'plan' : stage === 'split' || stage === 'develop') ? readFlowFindings(db(), task.id) : null;
      const at = run.parts.findIndex(({ id }) => id === part);
      const baseSha = stage === 'develop' ? await baseOf(projectPath, run, part) : headSha;
      const [here, elsewhere] = [new Set<string>(), new Set<string>()];
      for (const one of part === undefined ? [] : flowRoundAttempts(db(), run).filter(({ state, stage: of }) => state === 'finished' && of === 'develop')) {
        (await isAncestor(projectPath, readFlowResult(db(), one.id)!.codeSha!, baseSha) ? here : elsewhere).add(one.part);
      }
      const titles = (ids: ReadonlySet<string>): string[] => run.parts.filter(({ id }) => ids.has(id)).map(({ title }) => title);
      const failed = part === undefined ? undefined : readFlowPartConflicts(db(), run).get(part);
      const conflict = failed && { files: failed.files, sha: (await readSnapshotCommit(projectPath, snapshotOf(readFlowAttempt(db(), failed.attemptId)!)!))! };
      const launch = launchOf(randomUUID(), stage, choice.agent, {
        taskId: task.id, criteriaVersion: task.criteriaVersion, title: task.title, request: task.description,
        criteria: readFlowCriteria(db(), task.id).filter(({ removedAt }) => removedAt === null), judgesCriteria: !run.stages.some((one) => one.stage === 'test'),
        ...(stage === 'develop' ? { remarks, ...(hint === undefined ? {} : { hint }), ...(baseSha === headSha ? {} : { unfinished: headSha }) } : {}),
        ...(stage === 'split' || stage === 'develop' ? handedIn(run, 'plan') : {}),
        ...(stage === 'plan' && plan.approve ? { approvePlan: true } : {}),
        ...(stage === 'report' ? { handIns: flowChainResults(run, 'develop') } : {}),
        ...(talks ? { talk: talkOf(run, part ?? '', choice.agent.stem, task.criteriaVersion), ...(run.route === 'analysis' ? {} : { discussBeforePlan: true }) } : {}),
        ...(discussed === null ? {} : { findings: discussed.findings }),
        ...(decided === null ? {} : { decided: decidedOf(decided.findings, decided.choice) }),
        ...(at < 0 ? {} : { part: { ...run.parts[at]!, number: at + 1, total: run.parts.length, done: titles(here), merged: titles(elsewhere), ...(conflict ? { conflict } : {}) } }),
      });
      return void await beginFlowStage(db(), commandOf(run.projectId), { runId, stage, part, headSha, baseSha, written: { version: task.version, stages: run.stages } }, { ...launch, ...(first === undefined ? {} : { instead: english(first) }) });
    }
    await setup(plan.agent, english(first!));
  }

  // --- Проход ---

  /** Попытки, о которых человек уже прочёл, что проверить их процесс нечем. */
  const unchecked = new Set<string>();

  /** Убирают оставленные копии по одной: второй запрос видит итог первого. */
  let removing: Promise<unknown> = Promise.resolve();
  async function removeKept(projectPath: string, attemptId: string, seen: string | null): Promise<TaskFlowCopyRemoval> {
    const attempt = readFlowAttempt(db(), attemptId);
    const [ref, copy] = attempt ? [refOf(projectPath, attempt), copyOf(attempt)] : [null, null];
    if (!attempt || !ref || !copy || attempt.projectId !== projectOf(projectPath) || !flowAttemptEnded(attempt.state) || busy(ref)) throw new HostError('conflict', hostText('flowStepStale'));
    const folder = path.resolve(projectPath, copy.path);
    if (!existsSync(folder)) return { removed: true };
    const working = await copyProcesses(folder);
    if (working === null) throw new HostError('conflict', hostText('flowCopyUnchecked', { path: folder }));
    if (working.length > 0) throw new HostError('conflict', hostText('flowCopyBusy', { pid: working.join(', '), path: folder }));
    try {
      // Индекс читаем до списка: сменится между ними — согласие спросим ещё раз.
      const index = await readIndexTree(projectPath, copy);
      const files = await copyLeftovers(projectPath, copy, snapshotOf(attempt));
      // Правка уже показанного файла тоже просит согласия заново.
      const states = await Promise.all(files.map(async (name) => {
        const now = await lstat(path.join(folder, name)).catch(() => null);
        // Папку без прав git не сотрёт, а остальное к тому времени уже удалит: отказываем до начала.
        if (seen !== null && now?.isDirectory()) await access(path.join(folder, name), constants.R_OK | constants.W_OK | constants.X_OK);
        return [name, now && now.size, now && now.mtimeMs];
      }));
      const now = createHash('sha256').update(JSON.stringify([index, states])).digest('hex');
      if (seen !== now) return { removed: false, path: folder, files: files.slice(0, SHOWN_FILES), total: files.length, bytes: await duSize(folder), seen: now };
      await discardFlowCopy(projectPath, copy, { runId: attempt.runId ?? attempt.id, attemptId });
    } catch (error) {
      throw new HostError('conflict', error instanceof FlowGitError && error.code === 'copy-replaced'
        ? hostText('flowCopyForeign', { path: folder }) : hostText('flowCopyNotRemoved', { path: folder, error: saidBy(error) }));
    }
    await keepFlowCopy(db(), commandOf(attempt.projectId), attemptId, 'copy removed by the person');
    return { removed: true };
  }

  const passes = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const swept = new Set<string>();
  let stopped = true;
  let timer: NodeJS.Timeout | undefined;
  const unsubscribe: (() => void)[] = [];

  const readyProposals = (projectId: string): string[] =>
    db().prepare("SELECT task_id AS id FROM flow_proposals WHERE project_id = ? AND state = 'ready'").all(projectId).map((row) => String(row['id']));
  /**
   * Что не стартовало само, ждёт человека: иначе команда начала бы позже, когда он этого не ждёт. После перезапуска хоста
   * отказ уже не отличить, поэтому ждёт любое предложение, которое было готово до него.
   */
  const refused = new Set<string>();
  const autoStartId = ({ attemptId }: { attemptId: string | null }): string => `auto-start:${attemptId}`;

  /** «Check before the start» выключен (§7.8): готовое предложение запускается как по кнопке Start, один раз на разбор. */
  async function autoStart(projectPath: string, projectId: string, taskId: string): Promise<void> {
    const proposal = readFlowProposal(db(), taskId);
    if (proposal === null || proposal.content === null || proposal.content.route === 'analysis' || proposal.attemptId === null) return;
    const input = readFlowAttempt(db(), proposal.attemptId)?.input;
    const commandId = autoStartId(proposal);
    const command: TaskCommand = { projectId, commandId, actor: TASK_HUMAN, generation: readTaskProject(db(), projectId).generation };
    if (input?.autoStart !== true || refused.has(commandId) || isTaskCommandDone(db(), command)) return;
    const task = readTask(db(), projectId, taskId);
    if (task === null || task.column !== 'backlog') return;
    const { headSha, problems } = await startCheck(projectPath, proposal.content.stages);
    if (problems.length > 0) return void refused.add(commandId);
    await startFlow(db(), command, { taskId, version: task.version }, { proposalVersion: proposal.version, headSha, rename: input.created });
  }

  async function pass(projectId: string): Promise<void> {
    const { path: projectPath, mode } = readTaskProject(db(), projectId);
    if (mode !== 'db') return;
    // Копии, которые не успели убрать до обрыва.
    if (!swept.has(projectId)) {
      swept.add(projectId);
      for (const taskId of readyProposals(projectId)) refused.add(autoStartId(readFlowProposal(db(), taskId)!));
      const branches = await sessionBranches(projectPath).catch(() => new Set<string>());
      for (const { id, copyPath, branch } of projectFlowAttempts(db(), projectId, 'ended')) if (!stopped && (existsSync(copyPath!) || branches.has(branch!))) await clean(projectPath, id);
    }
    // Сбой одного запуска не держит остальные: его повторит следующий проход.
    const each = async (id: string, act: () => Promise<void>): Promise<void> => {
      if (stopped) return;
      try { await act(); } catch (error) { deps.log.warn('шаг флоу не выполнен', { id, error: String(error) }); }
    };
    for (let seq = -1; !stopped && seq !== readTaskProject(db(), projectId).seq;) {
      ({ seq } = readTaskProject(db(), projectId));
      // Остановки вперёд, остальное в порядке Start: копия поздней задачи ждёт, пока готовится копия ранней.
      const order = new Map(openFlowRuns(db(), projectId).map(({ id, queueSeq }) => [id, queueSeq ?? 0]));
      const rank = ({ effect: { kind }, subject }: FlowPendingStep): number => (kind === 'stop' || kind === 'cancel' ? -1 : order.get(subject) ?? 0);
      for (const step of readFlowSteps(db(), projectId).sort((a, b) => rank(a) - rank(b))) await each(step.key, () => take(projectPath, step, projectId));
      for (const { id } of projectFlowAttempts(db(), projectId, 'active')) await each(id, () => observe(projectPath, id));
      for (const taskId of readyProposals(projectId)) await each(taskId, () => autoStart(projectPath, projectId, taskId));
      for (const { id } of openFlowRuns(db(), projectId)) await each(id, () => advance(projectPath, id));
    }
  }
  function run(projectId: string): Promise<void> {
    const current = passes.get(projectId);
    if (current !== undefined) {
      again.add(projectId);
      return current;
    }
    const next = (async () => {
      do {
        again.delete(projectId);
        await pass(projectId);
      } while (again.has(projectId) && !stopped);
    })().catch((error: unknown) => deps.log.warn('проход флоу прерван', { projectId, error: String(error) })).finally(() => { passes.delete(projectId); });
    passes.set(projectId, next);
    return next;
  }
  const projectOf = (projectPath: string): string | null => (stopped ? null : knownTaskProject(db(), projectPath)?.id ?? null);
  const wake = (projectPath: string): void => {
    const id = projectOf(projectPath);
    if (id !== null) void run(id);
  };
  /** Проекты, где флоу ещё что-то должен; `ever` — где он был. */
  const open = (ever = false): string[] => db().prepare(ever ? 'SELECT DISTINCT project_id AS id FROM task_attempts' : `SELECT project_id AS id FROM task_attempts WHERE ended_at IS NULL
    UNION SELECT project_id FROM task_runs WHERE kind = 'flow' AND released_at IS NULL
    UNION SELECT project_id FROM task_outbox WHERE state = 'pending' AND target LIKE 'flow:%'`).all().map((row) => String(row['id']));

  async function requireHead(projectPath: string): Promise<{ head: string; uncommitted: number } | HostText> {
    if (knownTaskProject(db(), projectPath)?.mode !== 'db') return hostText('flowProjectFiles');
    const head = await readProjectHead(projectPath);
    return typeof head === 'object' ? head : hostText(({ 'no-git': 'flowNoGit', subfolder: 'flowSubfolder', 'no-commit': 'flowNoCommit' } as const)[head]);
  }

  async function startCheck(projectPath: string, stages: readonly FlowStagePlan[]): ReturnType<FlowEngine['startCheck']> {
    const head = await requireHead(projectPath);
    const problems: Awaited<ReturnType<FlowEngine['startCheck']>>['problems'] = 'head' in head ? [] : [{ stage: null, text: head }];
    for (const { stage, agent, spares, namedByHuman } of stages) {
      const found = await Promise.all([agent, ...(namedByHuman ? [] : spares)].map((stem) => orchestrator.choose(projectPath, stem)));
      const [main] = found;
      if (main !== undefined && 'problem' in main && !found.some((one) => 'agent' in one)) problems.push({ stage, text: main.problem });
    }
    return { headSha: 'head' in head ? head.head : '', uncommitted: 'head' in head ? head.uncommitted : 0, problems };
  }

  return {
    start() {
      stopped = false;
      const changed = (ref: SessionRef): void => { if (projectFlow(ref)) wake(ref.projectPath); };
      /** Есть ли у сессии открытая попытка: события остальных сессий движку не нужны. */
      const projectFlow = ({ workId, sessionId }: SessionRef): boolean =>
        db().prepare('SELECT 1 FROM task_attempts WHERE work_id = ? AND session_id = ? AND ended_at IS NULL').get(workId, sessionId) !== undefined;
      unsubscribe.push(activity.onChange(changed), pty.on('start', changed), pty.on('exit', changed), pty.on('draft', changed), pty.on('host-draft', changed));
      timer = setInterval(() => { for (const id of open()) void run(id); }, deps.tickMs ?? TICK_MS);
      timer.unref();
      for (const id of open(true)) void run(id);
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const off of unsubscribe.splice(0)) off();
      await Promise.all(passes.values());
    },
    wake,
    async settled(projectPath) {
      const id = projectOf(projectPath);
      if (id !== null) await run(id);
    },
    async planParse(projectPath, taskId, agent, ask) {
      const head = await requireHead(projectPath);
      if (!('head' in head)) throw new HostError('conflict', head);
      const task = readTask(db(), knownTaskProject(db(), projectPath)!.id, taskId);
      if (task === null) throw new HostError('not_found', 'The task no longer exists.');
      const settings = readTaskViews(db(), knownTaskProject(db(), projectPath)!.id).flow;
      const lead = await orchestrator.lead(projectPath, agent ?? settings.lead, settings);
      if ('problem' in lead) throw new HostError('conflict', lead.problem);
      await tidy(projectPath, taskId);
      const request = [task.description,
        ...(ask.criteria.length ? [`The person will accept it when:\n${ask.criteria.map((one) => `- ${one}`).join('\n')}`] : []),
        ...(ask.wishes.trim() ? [`Wishes of the person about the team:\n${ask.wishes.trim()}`] : [])].join('\n\n');
      const found = ask.chosen && readFlowResult(db(), ask.chosen.attemptId)?.output as FlowFindings | null | undefined;
      if (ask.chosen && (!found || (ask.chosen.option !== null && found.options[ask.chosen.option] === undefined))) throw new HostError('conflict', hostText('flowChanged'));
      // «Implement» — изменение уже обсудили.
      const discuss = settings.discussBeforePlan && !found;
      const launch = launchOf(randomUUID(), 'parse', lead.agent, {
        // Условия анализа говорили, что должен покрыть ответ: к изменению они не относятся.
        taskId, criteriaVersion: task.criteriaVersion, title: task.title, request, criteria: found ? [] : readFlowCriteria(db(), taskId).filter(({ removedAt }) => removedAt === null),
        agents: lead.roster, ...(found ? { decided: decidedOf(found, ask.chosen!) } : {}), ...(discuss ? { discussBeforePlan: true } : {}),
      });
      // Настройку берёт тот разбор, что начат сейчас: её смена идущие задачи не трогает.
      const flags = { ...(settings.checkBeforeStart ? {} : { autoStart: true }), ...(settings.approvePlan ? { approvePlan: true } : {}), ...(discuss ? { discussBeforePlan: true } : {}) };
      return { baseSha: head.head, launch: Object.keys(flags).length === 0 ? launch : { ...launch, input: { ...launch.input, ...flags } } };
    },
    proposalProblems(projectPath, attempt, output) {
      const implement = attempt.input?.chosen !== undefined;
      const criteria = implement ? [] : readFlowCriteria(db(), attempt.taskId).filter(({ author, removedAt }) => author === 'human' && removedAt === null).map(({ text }) => text);
      const { vendors } = readTaskViews(db(), attempt.projectId).flow;
      return orchestrator.problems(projectPath, output, [...new Set([...attempt.input?.criteria ?? [], ...criteria])], { vendors, approvePlan: attempt.input?.approvePlan === true, discussBeforePlan: attempt.input?.discussBeforePlan === true, implement });
    },
    questionProblems(projectPath, attempt, question) {
      const task = readTask(db(), attempt.projectId, attempt.taskId);
      const said = [task?.title, task?.description, attempt.input?.wishes, ...attempt.input?.criteria ?? [],
        ...readFlowQuestions(db(), attempt.taskId).map(({ answer }) => answer)];
      return orchestrator.questionProblems(projectPath, question, said.join('\n'));
    },
    startCheck,
    async candidates() {
      const { agents } = await deps.listAgents();
      return agents.flatMap(({ stem, name, provider, model }) => (provider === undefined ? [] : [{ id: stem, name, provider, model: model ?? null, permissionMode: 'ask' as const }]));
    },
    async stopProcess(projectPath, attemptId) {
      const attempt = readFlowAttempt(db(), attemptId);
      const ref = attempt && refOf(projectPath, attempt);
      if (!attempt || !ref || attempt.projectId !== projectOf(projectPath) || flowAttemptEnded(attempt.state)) throw new HostError('conflict', hostText('flowStepStale'));
      if (!await halt(ref, attempt)) {
        const { process, lost } = readFlowProcess(db(), attempt);
        const left = lost === null || attempt.copyPath === null ? [process?.pid ?? []].flat() : await copyProcesses(attempt.copyPath);
        // Запуск начинали, следов процесса нет, а проверить папку нечем: решает человек, вторым нажатием.
        const sure = left === null && !busy(ref) && (process === null || await closeFlowProcess(process, true)) && unchecked.has(attemptId);
        if (left === null) unchecked.add(attemptId);
        if (!sure) throw new HostError('conflict', left === null ? hostText('flowStopUnchecked', { path: attempt.copyPath ?? '' }) : left.length === 0 ? hostText('flowStopUnproven') : hostText('flowStopForeign', { pid: left.join(', '), path: attempt.copyPath ?? '' }));
      }
      // Сданной попытке выход процесса нужен, чтобы закончить. Выход остальных мог уже записать проход.
      const going = (): boolean => ['starting', 'running', 'unknown'].includes(readFlowAttempt(db(), attemptId)!.state);
      if (going()) await died(readFlowAttempt(db(), attemptId)!, STOPPED_BY_PERSON).catch((error: unknown) => { if (going()) throw error; });
      wake(projectPath);
    },
    removeCopy(projectPath, attemptId, seen) {
      const next = removing.then(() => removeKept(projectPath, attemptId, seen));
      removing = next.catch(() => {});
      return next;
    },
    branchHead: (projectPath, branch) => readCommit(projectPath, `refs/heads/${branch}`),
  };
}
