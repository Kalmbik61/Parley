/**
 * Команды флоу (спецификация движка 2026-12-25, §3, §5.5, §6; задача 7.2г). Каждая — одна транзакция `runTaskCommand`:
 * попытки, причины ожидания, карточка и её резерв меняются вместе, повтор ключа отвечает прежним итогом. Процессов здесь
 * нет: что сделать снаружи, лежит шагом в `task_outbox` (`FlowEffect`). Следующий этап движок узнаёт из `readFlowStep` —
 * он считается из записанного состояния, поэтому после сбоя ответ тот же.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseFlowSubmission, type FlowCheckInput } from './flow-brief.js';
import { FLOW_TARGET, cancelFlowAttempt, planFlowEffect, revokeFlowProposal, type FlowEffect } from './flow-effects.js';
import {
  FlowRuleError, flowAttemptEnded, flowAttemptTransition, flowPartOrder, flowProposalTransition, flowRunTransition, flowRunsBeside, flowStuck, flowTalker, flowTalkers, nextFindingsStep, nextFlowPart, nextFlowStep,
  type FlowAttemptEvent, type FlowFailEvent, type FlowOutcome, type FlowRunEvent, type FlowRunStatus, type FlowStep,
} from './flow-rules.js';
import {
  FLOW_APPROVAL, FLOW_APPROVE,
  FLOW_STAGES, flowRoundAttempts, flowRunChain, readFlowAttempt, readFlowAttempts, readFlowChecks, readFlowCriteria, readFlowDecisions, readFlowPartConflicts, readFlowProposal, readFlowQuestions,
  readFlowFindings, readFlowResult, readFlowRun,
  type FlowContested, type FlowJson,
  type FlowAttempt, type FlowAttemptInput, type FlowCriterion, type FlowDecision, type FlowKeptCopy, type FlowQuestion, type FlowProposal, type FlowProposalContent, type FlowReviewOutput,
  type FlowPart, type FlowRun, type FlowSplitOutput, type FlowStage, type FlowStagePlan, type FlowWait, type FlowWaitReason,
} from './flow-store.js';
import { sql } from './sql-statements.js';
import {
  TASK_SYSTEM, acceptUndoUntil, addRun, busy, checkedFields, currentRun, reassigned, requireHost, requireHuman, requireTask, runTaskCommand, stateBefore,
  type TaskChange, type TaskCommand, type TaskCommandBody, type TaskCommandTx, type TaskResult,
} from './task-commands.js';
import type { Task, TaskColumn } from './task-model.js';
import { TaskStoreError, readLastRun, readTask, saveTask } from './task-store.js';

/** `stale-attempt` — попытка уже не действует; `flow-invalid` — сдача не по форме, `problems` исправляет та же сессия. */
export class FlowCommandError extends Error {
  constructor(readonly code: 'stale-attempt' | 'flow-invalid', readonly problems: string[] = []) {
    super(problems.length > 0 ? problems.join(' ') : code);
    this.name = 'FlowCommandError';
  }
}

const conflict = (): TaskStoreError => new TaskStoreError('task-conflict');
const stale = (): FlowCommandError => new FlowCommandError('stale-attempt');

/** Что и чем запускать; ID попытки выбирает хост, потому что он уже стоит в тексте задания. */
export interface FlowLaunch {
  attemptId: string;
  agent: string;
  agentHash: string | null;
  provider: string;
  model: string | null;
  /** Полный текст задания. */
  brief: string;
  input?: FlowAttemptInput | undefined;
  /** Этап ведёт запасной: почему не выбранный агент. */
  instead?: string | undefined;
}
/** Что узнал хост о попытке; отсутствующее остаётся прежним. */
export interface FlowAttemptFacts {
  workId?: string | undefined;
  sessionId?: string | undefined;
  copyPath?: string | undefined;
  branch?: string | undefined;
  conversationId?: string | undefined;
  turnId?: string | undefined;
  reason?: string | undefined;
}
export interface FlowSeq { projectId: string; seq: number }
export interface FlowAttemptResult extends FlowSeq { attempt: FlowAttempt }
export interface FlowRunResult extends FlowSeq { run: FlowRun }
export interface FlowProposalResult extends FlowSeq { proposal: FlowProposal }
export interface FlowTaskResult extends TaskResult { run: FlowRun }

/** Запрещённый переход: у сессии её попытка уже не действует, остальным — конфликт с тем, что записано. */
async function flowCommand<T>(db: DatabaseSync, command: TaskCommand, input: object, body: TaskCommandBody<T>, agent = false): Promise<T> {
  try {
    return await runTaskCommand(db, command, input, body);
  } catch (error) {
    if (error instanceof FlowRuleError) throw agent ? stale() : conflict();
    throw error;
  }
}

function requireSystem(command: TaskCommand): void {
  if (command.actor !== TASK_SYSTEM) throw new TaskStoreError('task-forbidden');
}

const insert = (db: DatabaseSync, table: string, row: Record<string, string | number | null>): void => {
  const names = Object.keys(row);
  sql(db, `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
};

/**
 * Рабочие события команды: по ним задача не считается застрявшей. Состояние процесса, ожидание и действия хоста сюда не
 * входят, разбор и правка предложения — тоже: карточка ещё в Backlog, а поздняя сдача разбора её не касается. Приёмка, возврат, публикация и конец Stop отмечают работу сами (`reassigned`).
 */
const WORK_NOTES: ReadonlySet<string> = new Set([
  'stage', 'handed-in', 'question', 'answer', 'stop', 'continue', 'ask-again', 'start-over', 'hint', 'allow-rework', 'stages',
]);
/** Событие флоу без смены версии карточки: окно не должно получать конфликт из-за работы агента. */
function note(db: DatabaseSync, tx: TaskCommandTx, subject: { taskId: string; run?: FlowRun | null; attemptId?: string }, flow: string, data: object = {}): number {
  if (subject.run && WORK_NOTES.has(flow)) sql(db, 'UPDATE tasks SET last_work_at = ? WHERE id = ?').run(tx.at, subject.taskId);
  return tx.event({
    kind: 'updated', taskId: subject.taskId, ...(subject.run ? { runId: subject.run.id, round: subject.run.round } : {}),
    ...(subject.attemptId === undefined ? {} : { attemptId: subject.attemptId }), data: { flow, ...data },
  });
}

function requireRun(db: DatabaseSync, tx: TaskCommandTx, runId: string): FlowRun {
  const run = readFlowRun(db, runId);
  if (run === null || run.releasedAt !== null || !ownsTask(db, tx, run.taskId)) throw conflict();
  return run;
}
const ownsTask = (db: DatabaseSync, tx: TaskCommandTx, taskId: string): boolean => readTask(db, tx.project.id, taskId) !== null;

function requireAttempt(db: DatabaseSync, tx: TaskCommandTx, attemptId: string): FlowAttempt {
  const attempt = readFlowAttempt(db, attemptId);
  if (attempt?.projectId !== tx.project.id) throw conflict();
  return attempt;
}
/** Незакрытые попытки запуска: одна, а пока идут части — по одной на часть. */
const activeAttempts = (db: DatabaseSync, run: FlowRun): FlowAttempt[] =>
  readFlowAttempts(db, run.taskId).filter((attempt) => attempt.runId === run.id && attempt.endedAt === null);

/** Проводит событие запуска; `waits` — открытые причины после него. */
function moveRun(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun, event: FlowRunEvent, waits: FlowWait[] = run.waits): FlowRun {
  const next = flowRunTransition({ state: run.state, reason: run.waitReason } as FlowRunStatus, event);
  if (next.state === 'released') {
    sql(db, 'UPDATE task_runs SET released_at = ? WHERE id = ?').run(tx.at, run.id);
  } else {
    const open = next.state === 'waiting' || next.state === 'paused' ? waits : [];
    sql(db, 'UPDATE task_runs SET state = ?, wait_reason = ?, wait_json = ? WHERE id = ?')
      .run(next.state, next.reason, open.length > 0 ? JSON.stringify(open) : null, run.id);
    // Начало ожидания: та же остановка время не двигает, другая причина или остановка после работы получает своё.
    if ((next.state === 'waiting' || next.state === 'paused') && (next.state !== run.state || next.reason !== run.waitReason)) {
      sql(db, 'UPDATE task_runs SET waiting_since = ? WHERE id = ?').run(tx.at, run.id);
    }
  }
  return readFlowRun(db, run.id)!;
}

const openWait = (db: DatabaseSync, tx: TaskCommandTx, run: FlowRun, wait: FlowWait): FlowRun =>
  moveRun(db, tx, run, { type: 'wait', reason: wait.reason }, [...run.waits, wait]);

/** Закрывает причины; без открытых запуск идёт дальше, а пауза остаётся паузой. */
function closeWaits(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun, closed: (wait: FlowWait) => boolean): FlowRun {
  const waits = run.waits.filter((wait) => !closed(wait));
  if (waits.length === run.waits.length) return run;
  if (run.state === 'waiting') return settle(db, tx, moveRun(db, tx, run, { type: 'resume', open: waits[0]?.reason ?? null }, waits));
  sql(db, 'UPDATE task_runs SET wait_json = ? WHERE id = ?').run(waits.length > 0 ? JSON.stringify(waits) : null, run.id);
  return readFlowRun(db, run.id)!;
}
const ofAttempt = (attemptId: string) => (wait: FlowWait): boolean => 'attemptId' in wait && wait.attemptId === attemptId;

/** Пауза держится, пока есть потерянная или погибшая попытка; погибшую, которую уже просили убрать, не ждём. Без них запуск идёт дальше либо ждёт того же, чего ждал. */
function repause(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun): FlowRun {
  const active = activeAttempts(db, run);
  const reason = active.some(({ state }) => state === 'unknown') ? 'unknown'
    : active.some((attempt) => attempt.state === 'interrupted' && !cancelled(db, attempt)) ? 'interrupted' : null;
  if (reason !== null) return run.waitReason === reason ? run : moveRun(db, tx, run, { type: 'lose', reason });
  if (run.state !== 'paused') return run;
  return settle(db, tx, moveRun(db, tx, run, { type: run.waitReason === 'unknown' ? 'recovered' : 'resume', open: run.waits[0]?.reason ?? null }));
}

function moveAttempt(db: DatabaseSync, tx: TaskCommandTx, attempt: FlowAttempt, event: FlowAttemptEvent | null, facts: FlowAttemptFacts = {}): FlowAttempt {
  const state = event === null ? attempt.state : flowAttemptTransition(attempt.state, event);
  sql(db, `UPDATE task_attempts SET state = ?, reason = ?, work_id = ?, session_id = ?, copy_path = ?, branch = ?, conversation_id = ?, turn_id = ?,
      queued_at = ?, started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?`).run(
    state, facts.reason ?? (event === null ? attempt.reason : null), facts.workId ?? attempt.workId, facts.sessionId ?? attempt.sessionId,
    facts.copyPath ?? attempt.copyPath, facts.branch ?? attempt.branch, facts.conversationId ?? attempt.conversationId, facts.turnId ?? attempt.turnId,
    attempt.queuedAt ?? (event === 'start' ? tx.at : null), attempt.startedAt ?? (event === 'started' ? tx.at : null),
    flowAttemptEnded(state) ? tx.at : null, tx.at, attempt.id);
  return readFlowAttempt(db, attempt.id)!;
}

function addAttempt(db: DatabaseSync, tx: TaskCommandTx, task: Task, run: FlowRun | null, stage: FlowAttempt['stage'], launch: FlowLaunch, baseSha: string, part = ''): FlowAttempt {
  const number = 1 + readFlowAttempts(db, task.id)
    .filter((attempt) => attempt.runId === (run?.id ?? null) && attempt.stage === stage && attempt.part === part && (run === null || attempt.round === run.round)).length;
  insert(db, 'task_attempts', {
    id: launch.attemptId, project_id: task.projectId, task_id: task.id, run_id: run?.id ?? null, round: run?.round ?? 1, stage, part, number,
    start_key: launch.attemptId, brief: launch.brief, input_json: launch.input === undefined ? null : JSON.stringify(launch.input),
    criteria_version: task.criteriaVersion, agent: launch.agent, agent_hash: launch.agentHash, provider: launch.provider, model: launch.model,
    // Работу без запросов разрешений человек ещё не разрешил (§9).
    permission_mode: 'ask', base_sha: baseSha, state: 'reserved', created_at: tx.at, updated_at: tx.at,
  });
  planFlowEffect(tx, run?.id ?? launch.attemptId, `${launch.attemptId}:launch:1`, { kind: 'launch', attemptId: launch.attemptId });
  return readFlowAttempt(db, launch.attemptId)!;
}

function decide(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun | null, taskId: string, kind: FlowDecision['kind'],
  extra: { attemptId?: string | null; codeSha?: string | null; criteriaVersion?: number; note?: string | null; undoUntil?: string } = {}): string {
  const id = randomUUID();
  insert(db, 'task_decisions', {
    id, project_id: tx.project.id, task_id: taskId, run_id: run?.id ?? null, round: run?.round ?? null, attempt_id: extra.attemptId ?? null, kind,
    code_sha: extra.codeSha ?? null, criteria_version: extra.criteriaVersion ?? null, note: extra.note ?? null, undo_until: extra.undoUntil ?? null, actor: tx.actor, at: tx.at,
  });
  return id;
}

/** Снимает открытые вопросы: спрашивать больше некому или не о чем. */
const withdrawQuestions = (db: DatabaseSync, attemptId: string, reason: string): unknown =>
  sql(db, "UPDATE task_questions SET state = 'withdrawn', withdrawn_reason = ? WHERE attempt_id = ? AND state = 'open'").run(reason, attemptId);
const openQuestions = (db: DatabaseSync, attempt: FlowAttempt): string[] =>
  readFlowQuestions(db, attempt.taskId).filter((question) => question.attemptId === attempt.id && question.state === 'open').map(({ id }) => id);

/** Закрывает попытку без итога: процесса нет, её вопросы и причины больше не держат запуск. */
function cancelAttempt(db: DatabaseSync, tx: TaskCommandTx, attempt: FlowAttempt, reason: string): FlowAttempt {
  const questions = openQuestions(db, attempt);
  const next = moveAttempt(db, tx, attempt, 'cancel', { reason });
  withdrawQuestions(db, attempt.id, reason);
  const run = attempt.runId === null ? null : readFlowRun(db, attempt.runId);
  if (run) {
    const left = closeWaits(db, tx, run, (wait) => ofAttempt(attempt.id)(wait) || (wait.reason === 'question' && questions.includes(wait.questionId)));
    repause(db, tx, left);
  }
  return next;
}

const activeCriteria = (db: DatabaseSync, taskId: string): FlowCriterion[] => readFlowCriteria(db, taskId).filter((criterion) => criterion.removedAt === null);
const NOT_CHECKED = ':not-checked';
/** Часть, которую завела смена условий, а не деление. */
const ADDED_PART = 'conditions-';
/** Этапы, чей ответ верен только для условий и кода, по которым его дали. */
const FOLLOWS_CRITERIA: readonly FlowAttempt['stage'][] = ['discuss', 'findings', 'plan', 'split', 'test', 'review', 'report'];

/**
 * Итоги этапов этого круга и история неудач запуска: Stop и новый Start начинают счёт заново. Продолженный запуск берёт у
 * остановленного последнюю разработку с её проверками, если работать надо с того же кода, и сделанные части.
 */
function readProgress(db: DatabaseSync, run: FlowRun): { outcomes: FlowOutcome[]; history: FlowFailEvent[]; allowances: number; made: Set<string>; prepared: FlowStage[] } {
  const criteria = activeCriteria(db, run.taskId);
  const checks = readFlowChecks(db, run.taskId);
  const answered = new Set(readFlowQuestions(db, run.taskId).filter((question) => question.state === 'answered' && question.key.endsWith(NOT_CHECKED))
    .map((question) => question.attemptId));
  const chain = new Set(flowRunChain(db, run).map(({ id }) => id));
  const [before, outcomes]: [FlowOutcome[], FlowOutcome[]] = [[], []];
  const made = new Set<string>();
  const prepared = new Set<FlowStage>(run.parts.length > 0 ? ['split'] : []);
  const history: { at: string; events: FlowFailEvent[] | 'hint' }[] = [];
  let handIn = '';
  // Части кончают не в том порядке, в каком начали: голова — у той, что слили последней.
  const finished = readFlowAttempts(db, run.taskId).filter(({ state, runId }) => state === 'finished' && runId !== null && chain.has(runId))
    .sort((a, b) => (a.endedAt! < b.endedAt! ? -1 : a.endedAt! > b.endedAt! ? 1 : 0));
  for (const attempt of finished) {
    if (attempt.stage === 'parse') continue;
    const own = attempt.runId === run.id;
    const result = readFlowResult(db, attempt.id)!;
    const codeSha = result.codeSha!;
    // Деление считается сделанным по самим частям: при смене условий посреди него они стираются.
    if (attempt.stage === 'plan') prepared.add('plan');
    if (attempt.stage === 'develop') {
      handIn = attempt.id;
      made.add(attempt.part);
    }
    const verdicts = checks.filter((check) => check.attemptId === attempt.id);
    const review = attempt.stage === 'review' ? (result.output as FlowReviewOutput | null)?.verdict : undefined;
    if (own) history.push({ at: result.submittedAt, events: [
      ...verdicts.map(({ criterionId, verdict, criteriaVersion }): FlowFailEvent => ({ type: 'check', criterionId, verdict, criteriaVersion, handIn })),
      ...(review === undefined ? [] : [{ type: 'review', verdict: review, handIn } as const]),
    ] });
    if (attempt.round !== run.round) continue;
    (own ? outcomes : before).push({
      stage: attempt.stage, part: attempt.part, codeSha, criteriaVersion: attempt.criteriaVersion, verdicts: verdicts.map(({ criterionId, verdict }) => ({ criterionId, verdict })),
      ...(review === undefined ? {} : { review }),
      // Вопрос о непроверенном снял Stop: продолженный запуск проверяет сам.
      ...(answered.has(attempt.id) || (!own && verdicts.some(({ verdict }) => verdict === 'not-checked')) ? { answered: true } : {}),
    });
  }
  // До разработки код не меняют: сказанное и задуманное до остановки в силе целиком.
  const last = Math.max(0, before.findLastIndex(({ stage }) => stage === 'develop'));
  if (before[last]?.codeSha === run.headSha) outcomes.unshift(...before.slice(last));
  const decisions = readFlowDecisions(db, run.taskId);
  for (const { kind, at } of decisions) {
    if (kind === 'return') history.push({ at, events: [{ type: 'return' }] });
    else if (kind === 'hint') history.push({ at, events: 'hint' });
  }
  // В одну миллисекунду сдача раньше решения: устойчивая сортировка сохраняет этот порядок.
  const events: FlowFailEvent[] = [];
  for (const entry of history.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    if (entry.events !== 'hint') events.push(...entry.events);
    else {
      // Подсказка отвечает на всё, что к этому времени остановилось.
      const stuck = flowStuck(criteria, events);
      events.push(...[...stuck.criterionIds, ...(stuck.review ? ['review'] : [])].map((criterionId): FlowFailEvent => ({ type: 'answer', criterionId })));
    }
  }
  const allowances = decisions.filter(({ kind, runId, round }) => kind === 'allow-rework' && runId === run.id && round === run.round).length;
  // Планировать и делить после начатой разработки нечего: этап, добавленный в команду поздно, пропускается.
  if (readFlowAttempts(db, run.taskId).some(({ stage, runId }) => stage === 'develop' && chain.has(runId!))) for (const stage of ['plan', 'split'] as const) prepared.add(stage);
  return { outcomes, history: events, allowances, made, prepared: [...prepared] };
}

function stepOf(db: DatabaseSync, run: FlowRun): FlowStep | null {
  // Одна часть ждёт человека — независимым от неё это не мешает начать. Лимит и пауза останавливают всех.
  const aside = run.state === 'waiting' && run.route !== 'analysis' && run.waits.every(({ reason }) => reason === 'permission' || reason === 'question' || reason === 'draft');
  if (run.releasedAt !== null || (run.state !== 'working' && !aside)) return null;
  const active = activeAttempts(db, run);
  if (aside && active.length === 0) return null;
  if (active.some((attempt) => !flowRunsBeside(attempt))) return null;
  const { outcomes, history, allowances, made, prepared } = readProgress(db, run);
  const { criteriaVersion } = readTask(db, run.projectId, run.taskId)!;
  const participants = flowTalkers(run).length;
  // Изменение обсуждают один раз, до плана: готовый план или начатая разработка разговор закрывают.
  if (participants > 0 && !prepared.includes('plan')) {
    const step = nextFindingsStep({ participants, criteriaVersion, outcomes });
    if (run.route === 'analysis' || step.kind !== 'findings') return step;
  }
  const planned = !run.stages.some(({ stage }) => (stage === 'plan' || stage === 'split') && !prepared.includes(stage));
  if (planned && run.parts.some(({ id }) => !made.has(id))) {
    const part = nextFlowPart(run.parts, { made, running: new Set(active.map((one) => one.part)), redo: new Set(readFlowPartConflicts(db, run).keys()) });
    return part && { kind: 'stage', stage: 'develop', part: part.id, ...(active.length > 0 ? { beside: true } : {}) };
  }
  if (aside) return null;
  return nextFlowStep({
    stages: run.stages.map(({ stage }) => stage), prepared, criteria: activeCriteria(db, run.taskId), criteriaVersion,
    headSha: run.headSha!, outcomes, history, reworkAllowances: allowances,
  });
}

/** Что движку делать с запуском: этап или выдача ветки. `null` — ничего: этап идёт, ждём человека или флоу кончился. */
export function readFlowStep(db: DatabaseSync, runId: string): FlowStep | null {
  const run = readFlowRun(db, runId);
  return run && stepOf(db, run);
}

/** Дальше нужен человек — открывает причину той же транзакцией, что привела к ней. Выводы анализа сразу кладёт в Review: ветки у него нет. */
function settle(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun): FlowRun {
  const step = stepOf(db, run);
  if (step === null || step.kind === 'stage' || step.kind === 'publish') return run;
  if (step.kind === 'findings') {
    const task = readTask(db, run.projectId, run.taskId)!;
    const next = moveRun(db, tx, run, { type: 'checks-passed' });
    reassigned(db, tx, task, 'review');
    tx.event({ kind: 'submitted', taskId: task.id, fromColumn: task.column, toColumn: 'review', runId: run.id, round: run.round, data: { flow: 'findings' } });
    return next;
  }
  if (step.kind === 'rework-limit') return openWait(db, tx, run, { reason: 'rework', reworks: step.reworks });
  const criteria = activeCriteria(db, run.taskId);
  const checks = readFlowChecks(db, run.taskId);
  if (step.kind === 'not-checked') {
    const attempt = readFlowAttempts(db, run.taskId).findLast((one) => one.runId === run.id && one.state === 'finished')!;
    const lines = step.criterionIds.map((id) => {
      const reason = checks.find((check) => check.attemptId === attempt.id && check.criterionId === id)?.reason;
      return `- ${criteria.find((criterion) => criterion.id === id)!.text}${reason ? `: ${reason}` : ''}`;
    });
    const id = randomUUID();
    insert(db, 'task_questions', {
      id, project_id: run.projectId, task_id: run.taskId, run_id: run.id, round: run.round, attempt_id: attempt.id, recipient: `${FLOW_TARGET}${run.id}`,
      question_key: `${attempt.id}${NOT_CHECKED}`, text: `These criteria were not checked:\n${lines.join('\n')}`, state: 'open', created_at: tx.at,
    });
    return openWait(db, tx, run, { reason: 'question', questionId: id });
  }
  const last = <T>(list: T[]): T[] => list.slice(-3);
  const reviews = readFlowAttempts(db, run.taskId).filter((one) => one.stage === 'review' && one.state === 'finished')
    .map((one) => ({ attemptId: one.id, result: readFlowResult(db, one.id)! }))
    .map(({ attemptId, result }) => ({ attemptId, codeSha: result.codeSha, output: result.output as FlowReviewOutput })).filter(({ output }) => output.verdict === 'changes');
  /** Все эти неудачи — на одном и том же коде: разработчик сдавал его без изменений. */
  const same = (failures: { codeSha: string | null }[]): { unchanged?: true } => (new Set(failures.map(({ codeSha }) => codeSha)).size === 1 ? { unchanged: true } : {});
  let next = run;
  for (const id of step.criterionIds) {
    const failures = last(checks.filter((check) => check.criterionId === id && check.verdict === 'fail'));
    next = openWait(db, tx, next, { reason: 'criterion', criterionId: id, failures: failures.map(({ attemptId, expected, actual }) => ({ attemptId, expected, actual })), ...same(failures) });
  }
  if (step.review) {
    next = openWait(db, tx, next, { reason: 'criterion', criterionId: null,
      failures: last(reviews).map(({ attemptId, output }) => ({ attemptId, expected: null, actual: output.notes.join('\n') })), ...same(last(reviews)) });
  }
  return next;
}

/** Приводит условия к списку: без `id` — новый критерий, другой текст — действует с новой версии, нет в списке — убран. */
function setCriteria(db: DatabaseSync, tx: TaskCommandTx, task: Task, wanted: readonly { id?: string | undefined; text: string; author: FlowCriterion['author'] }[]): Task {
  const current = activeCriteria(db, task.id);
  const version = task.criteriaVersion + 1;
  let changed = current.some(({ id }) => !wanted.some((one) => one.id === id));
  sql(db, 'UPDATE task_criteria SET removed_at = ?, updated_at = ? WHERE task_id = ? AND removed_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))')
    .run(tx.at, tx.at, task.id, JSON.stringify(wanted.flatMap(({ id }) => id ?? [])));
  wanted.forEach((one, index) => {
    const known = current.find(({ id }) => id === one.id);
    if (one.id !== undefined && !known) throw conflict();
    if (!known) {
      insert(db, 'task_criteria', { id: randomUUID(), project_id: task.projectId, task_id: task.id, position: index + 1, text: one.text, author: one.author,
        since_version: version, created_at: tx.at, updated_at: tx.at });
    } else if (known.text !== one.text || known.position !== index + 1) {
      sql(db, 'UPDATE task_criteria SET position = ?, text = ?, since_version = ?, updated_at = ? WHERE id = ?')
        .run(index + 1, one.text, known.text === one.text ? known.sinceVersion : version, tx.at, known.id);
    }
    changed ||= known?.text !== one.text;
  });
  if (!changed) return task;
  const next: Task = { ...task, criteriaVersion: version, version: task.version + 1, updatedAt: tx.at };
  saveTask(db, next);
  return next;
}

// Предложение.

function requireProposal(db: DatabaseSync, tx: TaskCommandTx, { taskId, version }: TaskChange): FlowProposal {
  const proposal = readFlowProposal(db, taskId);
  if (proposal?.projectId !== tx.project.id || proposal.version !== version) throw conflict();
  return proposal;
}

function saveProposal(db: DatabaseSync, tx: TaskCommandTx, taskId: string,
  { state, version, attemptId, content, reason, action }: Pick<FlowProposal, 'state' | 'version' | 'attemptId' | 'content' | 'reason' | 'action'>): void {
  sql(db, `INSERT INTO flow_proposals (task_id, project_id, version, attempt_id, state, reason, action, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (task_id) DO UPDATE SET version = excluded.version, attempt_id = excluded.attempt_id, state = excluded.state,
      reason = excluded.reason, action = excluded.action, content_json = excluded.content_json, updated_at = excluded.updated_at`)
    .run(taskId, tx.project.id, version, attemptId, state, reason, action, content && JSON.stringify(content), tx.at, tx.at);
}

/** Меняет предложение, если его ведёт этот разбор: ответ прежнего или отозванного ничего не меняет. */
function parsing(db: DatabaseSync, tx: TaskCommandTx, attempt: FlowAttempt, change: (proposal: FlowProposal) => Partial<FlowProposal>): void {
  const proposal = readFlowProposal(db, attempt.taskId);
  if (proposal?.attemptId === attempt.id && proposal.state !== 'dismissed') saveProposal(db, tx, attempt.taskId, { ...proposal, ...change(proposal) });
}
/** Разбор снова идёт. */
const reparse = (proposal: FlowProposal): Partial<FlowProposal> =>
  (proposal.state === 'failed' ? { state: flowProposalTransition('failed', 'parse'), reason: null, action: null } : { reason: null, action: null });

/**
 * Просит команду прочитать запрос. Карточка остаётся свободной в Backlog, пока не нажат Start. Просить может и агент: право
 * проверяет хост (`host/src/flow/team-task.ts`), а Start и приёмка агенту закрыты здесь.
 */
export async function requestFlow(db: DatabaseSync, command: TaskCommand, change: TaskChange, launch: FlowLaunch, baseSha: string): Promise<FlowProposalResult> {
  const { taskId, version } = change;
  return flowCommand(db, command, { op: 'flow-request', taskId, version, launch, baseSha }, (tx) => {
    const task = requireTask(db, tx.project.id, change);
    const open = currentRun(db, tx, taskId);
    if (open) throw busy(open);
    if (task.column !== 'backlog') throw conflict();
    return openParse(db, tx, task, launch, baseSha);
  });
}

/** Заводит разбор свободной карточки из Backlog. */
function openParse(db: DatabaseSync, tx: TaskCommandTx, task: Task, launch: FlowLaunch, baseSha: string): FlowProposalResult {
  const taskId = task.id;
  const proposal = readFlowProposal(db, taskId);
  const state = flowProposalTransition(proposal?.state ?? 'none', 'parse');
  const active = readFlowAttempts(db, taskId).find((attempt) => attempt.runId === null && attempt.endedAt === null);
  if (active) {
    // Прежний разбор ещё может идти: ждём, пока его остановят.
    if (active.state !== 'not-submitted' && active.state !== 'interrupted') throw conflict();
    cancelAttempt(db, tx, active, 'started-over');
    // Новый разбор прежнего не ждёт, а сессию и копию движок уберёт.
    cancelFlowAttempt(db, tx, active);
  }
  const attempt = addAttempt(db, tx, task, null, 'parse', launch, baseSha);
  saveProposal(db, tx, taskId, { state, version: (proposal?.version ?? 0) + 1, attemptId: attempt.id, content: proposal?.content ?? null, reason: null, action: null });
  return { projectId: tx.project.id, seq: note(db, tx, { taskId, attemptId: attempt.id }, 'parse'), proposal: readFlowProposal(db, taskId)! };
}

/** Правка предложения человеком. `change.version` здесь и в отказе — версия предложения. */
export async function editFlowProposal(db: DatabaseSync, command: TaskCommand, change: TaskChange, content: FlowProposalContent): Promise<FlowProposalResult> {
  requireHuman(command);
  const parsed = parseFlowSubmission({ stage: 'parse', output: content, criteria: [] });
  if (!parsed.ok) throw new FlowCommandError('flow-invalid', parsed.errors);
  const { taskId, version } = change;
  return flowCommand(db, command, { op: 'flow-edit', taskId, version, content }, (tx) => {
    const proposal = requireProposal(db, tx, change);
    saveProposal(db, tx, taskId, { ...proposal, state: flowProposalTransition(proposal.state, 'edit'), version: version + 1, content: withApproval(content, approvesPlan(db, taskId)) });
    return { projectId: tx.project.id, seq: note(db, tx, { taskId }, 'proposal-edited'), proposal: readFlowProposal(db, taskId)! };
  });
}

/** «Do it without a team»: содержание остаётся до следующей передачи команде. */
export async function dismissFlowProposal(db: DatabaseSync, command: TaskCommand, change: TaskChange): Promise<FlowProposalResult> {
  requireHuman(command);
  const { taskId, version } = change;
  return flowCommand(db, command, { op: 'flow-dismiss', taskId, version }, (tx) => {
    flowProposalTransition(requireProposal(db, tx, change).state, 'dismiss');
    revokeFlowProposal(db, tx, taskId);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId }, 'proposal-dismissed'), proposal: readFlowProposal(db, taskId)! };
  });
}

function openRun(db: DatabaseSync, tx: TaskCommandTx, task: Task, headSha: string, { route, stages, parts = [] }: Pick<FlowRun, 'route' | 'stages'> & { parts?: readonly FlowPart[] }, previousRunId: string | null): FlowRun {
  const { id } = addRun(db, tx, task.id, tx.actor, { kind: 'flow', workProjectPath: null, owner: null, state: 'working' });
  sql(db, `UPDATE task_runs SET route = ?, head_sha = ?, stages_json = ?, parts_json = ?, previous_run_id = ?,
    queue_seq = (SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM task_runs WHERE project_id = ?) WHERE id = ?`)
    .run(route, headSha, JSON.stringify(stages), parts.length > 0 ? JSON.stringify(parts) : null, previousRunId, task.projectId, id);
  return readFlowRun(db, id)!;
}

export interface FlowStart {
  proposalVersion: number;
  /** HEAD проекта: от него пойдёт внутренняя голова. */
  headSha: string;
  /** Карточку создали из запроса — дать ей название из предложения. Готовая карточка своё название хранит. */
  rename?: boolean | undefined;
}

/** Start: резерв, условия и перенос карточки вместе. Первую попытку создаёт движок (`beginFlowStage`). */
export async function startFlow(db: DatabaseSync, command: TaskCommand, change: TaskChange, start: FlowStart): Promise<FlowTaskResult> {
  requireHost(command);
  const { taskId, version } = change;
  const { proposalVersion, headSha, rename } = start;
  return flowCommand(db, command, { op: 'flow-start', taskId, version, proposalVersion, headSha, rename }, (tx) => {
    const task = requireTask(db, tx.project.id, change);
    const open = currentRun(db, tx, taskId);
    if (open) throw busy(open);
    const proposal = requireProposal(db, tx, { taskId, version: proposalVersion });
    flowProposalTransition(proposal.state, 'start');
    const { route, title, criteria, stages } = proposal.content!;
    if (task.column !== 'backlog') throw conflict();
    const known = activeCriteria(db, taskId);
    const ready = setCriteria(db, tx, rename ? { ...task, ...checkedFields({ title }) } : task,
      criteria.map((one) => ({ ...one, id: known.find(({ text }) => text === one.text)?.id })));
    const run = openRun(db, tx, ready, headSha, { route, stages }, null);
    const next = reassigned(db, tx, ready, 'in-progress');
    decide(db, tx, run, taskId, 'start', { codeSha: headSha, criteriaVersion: next.criteriaVersion });
    const seq = tx.event({
      kind: 'assigned', taskId, fromColumn: task.column, toColumn: next.column, runId: run.id, round: run.round, data: { flow: 'start', proposalVersion },
    });
    return { projectId: tx.project.id, seq, task: next, run };
  });
}

// Попытка: пишет движок.

/** Кто ведёт этап: у реплики обсуждения свой участник, а выводы сдаёт первый. */
export const flowStagePlan = (run: Pick<FlowRun, 'stages'>, stage: FlowStage, part = ''): FlowStagePlan | undefined =>
  (stage === 'discuss' || stage === 'findings' ? flowTalkers(run)[flowTalker(part)] : run.stages.find((one) => one.stage === stage));

export interface FlowBegin {
  runId: string;
  stage: FlowStage;
  part?: string | undefined;
  headSha: string;
  /** Снимок несданной работы: разработка начинается с него, а не с головы. */
  baseSha?: string | undefined;
  /** Карточка и состав, по которым написано задание. С тех пор их поменяли — задание устарело. */
  written?: { version: number; stages: readonly FlowStagePlan[] } | undefined;
}

/** Создаёт попытку этапа, который сейчас положен. Устаревшие шаг и задание, чужая голова и агент не из предложения — конфликт. */
export async function beginFlowStage(db: DatabaseSync, command: TaskCommand, at: FlowBegin, launch: FlowLaunch): Promise<FlowAttemptResult> {
  requireSystem(command);
  const { runId, stage, part, headSha, baseSha = headSha, written } = at;
  return flowCommand(db, command, { op: 'flow-begin', runId, stage, part, headSha, baseSha, launch }, (tx) => {
    const run = requireRun(db, tx, runId);
    const task = readTask(db, run.projectId, run.taskId)!;
    if (written && (written.version !== task.version || JSON.stringify(written.stages) !== JSON.stringify(run.stages))) throw conflict();
    const step = stepOf(db, run);
    const plan = flowStagePlan(run, stage, part);
    if (step?.kind !== 'stage' || step.stage !== stage || step.part !== part || run.headSha !== headSha || !plan) throw conflict();
    if (launch.agent !== plan.agent) {
      if (plan.namedByHuman || !plan.spares.includes(launch.agent)) throw conflict();
      // Замену человек видит там же, где причину выбора.
      const swap = `Round ${run.round}: ${launch.agent} instead of ${plan.agent}. ${launch.instead ?? ''}`.trimEnd();
      if (!plan.why.includes(swap)) {
        const stages = run.stages.map((one) => (one === plan ? { ...one, why: [one.why, swap].filter(Boolean).join('\n') } : one));
        sql(db, 'UPDATE task_runs SET stages_json = ? WHERE id = ?').run(JSON.stringify(stages), runId);
      }
    }
    const attempt = addAttempt(db, tx, task, run, stage, launch, baseSha, part);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: run.taskId, run, attemptId: attempt.id }, 'stage', { stage, ...(part === undefined ? {} : { part }) }), attempt };
  });
}

/** Записывает части по порядку. Делят один раз и до начала разработки. */
function writeParts(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun, parts: readonly FlowPart[]): void {
  if (run.parts.length > 0 || flowRoundAttempts(db, run).some(({ stage }) => stage === 'develop')) throw conflict();
  const order = flowPartOrder(parts);
  if (order === null || order.length === 0 || new Set(order.map(({ id }) => id)).size !== order.length || order.some(({ id }) => id === '')) {
    throw new FlowCommandError('flow-invalid', ['Every part needs its own id and may only come after other parts, without a cycle.']);
  }
  sql(db, 'UPDATE task_runs SET parts_json = ? WHERE id = ?').run(JSON.stringify(order), run.id);
}

/**
 * Делит задачу на части, пока её не начали разрабатывать. Дальше `readFlowStep` ведёт их по порядку: готовая часть — это
 * законченная разработка с её ID, поэтому перезапуск и продолжение после Stop готовых не повторяют.
 */
export async function splitFlow(db: DatabaseSync, command: TaskCommand, runId: string, parts: readonly FlowPart[]): Promise<FlowRunResult> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-split', runId, parts }, (tx) => {
    const run = requireRun(db, tx, runId);
    if (run.route === 'analysis' || stepOf(db, run) === null) throw conflict();
    writeParts(db, tx, run, parts);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: run.taskId, run }, 'split', { parts: readFlowRun(db, runId)!.parts.map(({ id, title }) => ({ id, title })) }), run: readFlowRun(db, runId)! };
  });
}

/** Может ли движок начать новый ход попытки: запуск идёт, а не ждёт и не остановлен. */
function mayStart(db: DatabaseSync, attempt: FlowAttempt): boolean {
  if (attempt.runId !== null) {
    const run = readFlowRun(db, attempt.runId);
    if (run?.state === 'working') return true;
    // Соседняя часть ждёт человека или встала: этой мешают только её собственные причины.
    if (!run || !flowRunsBeside(attempt) || (run.state !== 'waiting' && run.state !== 'paused')) return false;
    const questions = openQuestions(db, attempt);
    return !run.waits.some((wait) => ofAttempt(attempt.id)(wait) || (wait.reason === 'question' && questions.includes(wait.questionId)));
  }
  const proposal = readFlowProposal(db, attempt.taskId);
  return proposal?.attemptId === attempt.id && proposal.state === 'parsing';
}

/** Что делать человеку с разбором, который не дошёл до конца. */
const PARSE_ACTIONS: Partial<Record<FlowAttemptEvent, string>> = { lose: 'stop-process', die: 'continue', 'give-up': 'ask-again', refuse: 'start-over' };

/**
 * Записывает, что случилось с процессом попытки: `null` — только новые сведения. Вместе с попыткой меняются запуск
 * (`unknown`, `interrupted`, `not-submitted`, `setup`) или предложение. `lastReply` нужен у `give-up`. Если попытка сдала
 * работу, а потом её исход потеряли, любой доказанный исход возвращает её к сдаче.
 */
export async function recordFlowAttempt(db: DatabaseSync, command: TaskCommand, attemptId: string,
  happened: Exclude<FlowAttemptEvent, 'submit' | 'finish' | 'continue'> | null, facts: FlowAttemptFacts & { lastReply?: string | undefined } = {}): Promise<FlowAttemptResult> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-attempt', attemptId, event: happened, facts }, (tx) => {
    const before = requireAttempt(db, tx, attemptId);
    if (before.endedAt !== null) throw conflict();
    // Новое намерение запуска после Stop и отказа от команды отклоняем; об уже начатом процессе узнать обязаны.
    if (happened === 'start' && !mayStart(db, before)) throw conflict();
    const proven = happened === 'started' || happened === 'die';
    const event = before.state === 'unknown' && proven && readFlowResult(db, attemptId) ? 'submit' : happened;
    const attempt = event === 'cancel' ? cancelAttempt(db, tx, before, facts.reason ?? 'cancelled') : moveAttempt(db, tx, before, event, facts);
    const run = attempt.runId === null ? null : requireRun(db, tx, attempt.runId);
    if (run === null) {
      if (facts.workId !== undefined) sql(db, 'UPDATE flow_proposals SET work_id = ? WHERE attempt_id = ?').run(facts.workId, attemptId);
      if (event === 'started') parsing(db, tx, attempt, reparse);
      else if (event === 'lose' || event === 'die' || event === 'give-up' || event === 'refuse') {
        // Готовому предложению конец его разбора уже не важен, а вот живой процесс человек должен видеть.
        parsing(db, tx, attempt, (proposal) => (proposal.state === 'ready' && event !== 'lose' ? {} : {
          state: proposal.state === 'parsing' ? flowProposalTransition('parsing', 'parse-failed') : proposal.state,
          reason: attempt.state, action: PARSE_ACTIONS[event] ?? null,
        }));
      } else if (event === 'submit') parsing(db, tx, attempt, () => ({ reason: null, action: null }));
    } else if (event === 'started' || event === 'submit' || event === 'lose' || event === 'die') repause(db, tx, run);
    else if (run.state !== 'stopping') {
      if (event === 'give-up') openWait(db, tx, run, { reason: 'not-submitted', attemptId, lastReply: facts.lastReply ?? null });
      if (event === 'refuse') openWait(db, tx, run, { reason: 'setup', stage: attempt.stage, agent: attempt.agent, detail: facts.reason ?? '' });
    }
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, run, attemptId }, 'attempt', { state: attempt.state }), attempt };
  });
}

/** Шаг, ради которого поднимают процесс попытки. */
export type FlowProcessEffect = Extract<FlowEffect, { kind: 'launch' | 'continue' | 'ask-again' | 'answer' | 'remind' }>;
export interface FlowProcessStep { key: string; attempt: FlowAttempt; effect: FlowProcessEffect }
/** Процесс шага: по PID и времени старта его узнают после перезапуска хоста. */
export interface FlowProcess {
  pid: number;
  startedAtProcess: string | null;
  /** Поручение напечатали в уже идущий процесс: когда. */
  sentAt?: string;
}

const PROCESS_KINDS: readonly string[] = ['launch', 'continue', 'ask-again', 'answer', 'remind'] satisfies FlowProcessEffect['kind'][];
const STARTABLE: Record<FlowProcessEffect['kind'], readonly FlowAttempt['state'][]> = {
  launch: ['reserved'], continue: ['starting', 'running'], 'ask-again': ['starting'], answer: ['starting', 'running'], remind: ['running'],
};

/**
 * Шаг, по которому процесс попытки можно поднять сейчас; `null` — нельзя: чужая попытка, Stop, отмена, другая причина
 * ожидания или шаг, запуск по которому уже начинали. Последнее и держит правило «второго старта нет».
 */
export function readFlowProcessStep(db: DatabaseSync, attemptId: string, key: string): FlowProcessStep | null {
  const attempt = readFlowAttempt(db, attemptId);
  if (attempt === null || attempt.endedAt !== null || !mayStart(db, attempt)) return null;
  const steps = sql(db, 'SELECT effect_key, payload_json, state, attempts FROM task_outbox WHERE project_id = ? AND effect_key IN (?, ?)')
    .all(attempt.projectId, key, `${FLOW_TARGET}${attemptId}:cancel:1`);
  const [row] = steps;
  if (steps.length !== 1 || row!['effect_key'] !== key || row!['state'] !== 'pending' || row!['attempts'] !== 0) return null;
  const effect = JSON.parse(String(row!['payload_json'])) as FlowProcessEffect;
  if (!PROCESS_KINDS.includes(effect.kind) || effect.attemptId !== attemptId || !STARTABLE[effect.kind].includes(attempt.state)) return null;
  return { key, attempt, effect };
}

/**
 * Намерение запуска, до создания процесса и серверной сессии вендора. Вернулось один раз на шаг: упал хост после него —
 * процесс мог появиться, и попытка уходит в `unknown` (`interruptedFlowStarts`), а не запускается снова.
 */
export async function beginFlowProcess(db: DatabaseSync, command: TaskCommand, attemptId: string, key: string): Promise<FlowAttemptResult> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-process-begin', attemptId, key }, (tx) => {
    const step = readFlowProcessStep(db, attemptId, key);
    if (step === null || step.attempt.projectId !== tx.project.id) throw conflict();
    sql(db, 'UPDATE task_outbox SET attempts = 1 WHERE project_id = ? AND effect_key = ?').run(tx.project.id, key);
    const attempt = step.effect.kind === 'launch' ? moveAttempt(db, tx, step.attempt, 'start') : step.attempt;
    const run = attempt.runId === null ? null : requireRun(db, tx, attempt.runId);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, run, attemptId }, 'process', { state: attempt.state }), attempt };
  });
}

/** Процесс появился. Шаг остаётся `pending`: получил ли агент задание, подтвердит его ход. */
export async function recordFlowProcess(db: DatabaseSync, command: TaskCommand, attemptId: string, key: string, process: FlowProcess,
  facts: Pick<FlowAttemptFacts, 'conversationId'> = {}): Promise<FlowAttemptResult> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-process', attemptId, key, process, facts }, (tx) => {
    const before = requireAttempt(db, tx, attemptId);
    const { changes } = sql(db, 'UPDATE task_outbox SET receipt_json = ? WHERE project_id = ? AND effect_key = ? AND attempts = 1 AND receipt_json IS NULL')
      .run(JSON.stringify(process), tx.project.id, key);
    if (changes !== 1 || before.endedAt !== null) throw conflict();
    // Быстрый агент мог уже сдать работу: его состояние важнее отметки о старте.
    const attempt = moveAttempt(db, tx, before, before.state === 'starting' ? 'started' : null, facts);
    if (attempt.runId === null) parsing(db, tx, attempt, reparse);
    const run = attempt.runId === null ? null : requireRun(db, tx, attempt.runId);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, run, attemptId }, 'attempt', { state: attempt.state }), attempt };
  });
}

/** Попытка, чьей живой сессии движок ещё вправе писать; `null` — Stop, отмена, пауза или её процесс не подтверждён. */
export function flowAttemptListens(db: DatabaseSync, attemptId: string): FlowAttempt | null {
  const attempt = readFlowAttempt(db, attemptId);
  if (attempt === null || !['starting', 'running'].includes(attempt.state)) return null;
  const waits = attempt.runId !== null && readFlowRun(db, attempt.runId)?.state === 'waiting';
  return !cancelled(db, attempt) && (waits || mayStart(db, attempt)) ? attempt : null;
}
/** Попытку уже просили остановить. */
const cancelled = (db: DatabaseSync, { id, projectId }: FlowAttempt): boolean =>
  sql(db, 'SELECT 1 FROM task_outbox WHERE project_id = ? AND effect_key = ?').get(projectId, `${FLOW_TARGET}${id}:cancel:1`) !== undefined;

/** Попытки, чей запуск начали, а процесс не записали. Читают их, пока хост ничего не запускает: исход неизвестен. */
export function interruptedFlowStarts(db: DatabaseSync): FlowAttempt[] {
  return sql(db, `SELECT payload_json FROM task_outbox WHERE state = 'pending' AND target LIKE ? AND attempts > 0 AND receipt_json IS NULL ORDER BY rowid`)
    .all(`${FLOW_TARGET}%`)
    .map((row) => JSON.parse(String(row['payload_json'])) as FlowEffect)
    .flatMap((effect) => (PROCESS_KINDS.includes(effect.kind) ? [readFlowAttempt(db, (effect as FlowProcessEffect).attemptId)] : []))
    .filter((attempt): attempt is FlowAttempt => attempt?.state === 'starting' || attempt?.state === 'running');
}

/** Шаг, который движок ещё не закончил. */
export interface FlowPendingStep {
  key: string;
  /** ID запуска, а у разбора — его попытки. */
  subject: string;
  effect: FlowEffect;
  /** Намерение записано: шаг уже могли выполнить. */
  begun: boolean;
  /** Чем он подтверждён или с чем начат. */
  receipt: FlowJson | null;
}
/** Незаконченные шаги проекта в порядке появления. */
export function readFlowSteps(db: DatabaseSync, projectId: string): FlowPendingStep[] {
  return sql(db, "SELECT effect_key, target, payload_json, attempts, receipt_json FROM task_outbox WHERE project_id = ? AND state = 'pending' AND target LIKE ? ORDER BY rowid")
    .all(projectId, `${FLOW_TARGET}%`).map((row) => ({
      key: String(row['effect_key']), subject: String(row['target']).slice(FLOW_TARGET.length), effect: JSON.parse(String(row['payload_json'])) as FlowEffect, begun: Number(row['attempts']) > 0,
      receipt: row['receipt_json'] === null ? null : JSON.parse(String(row['receipt_json'])) as FlowJson,
    }));
}

/** `done` — подтверждён, `dropped` — выполнять уже нечего, `retry` — начат, но доказанно не выполнен: его можно взять снова. */
export async function settleFlowStep(db: DatabaseSync, command: TaskCommand, key: string, outcome: 'done' | 'dropped' | 'retry'): Promise<FlowSeq> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-step', key, outcome }, (tx) => {
    const set = outcome === 'retry' ? 'attempts = 0, receipt_json = NULL' : `state = '${outcome === 'done' ? 'delivered' : 'undeliverable'}', acked_at = ?`;
    const { changes } = sql(db, `UPDATE task_outbox SET ${set} WHERE project_id = ? AND effect_key = ? AND state = 'pending' AND target LIKE ?`)
      .run(...(outcome === 'retry' ? [] : [tx.at]), tx.project.id, key, `${FLOW_TARGET}%`);
    if (changes !== 1) throw conflict();
    return { projectId: tx.project.id, seq: tx.project.seq };
  });
}

/** Последний записанный процесс попытки; `lost` — запуск начали, а процесс не записали: когда появился его шаг. */
export function readFlowProcess(db: DatabaseSync, attempt: Pick<FlowAttempt, 'id' | 'projectId'>): { process: FlowProcess | null; lost: string | null } {
  const rows = sql(db, `SELECT state, attempts, receipt_json, created_at FROM task_outbox WHERE project_id = ? AND target LIKE ?
    AND json_extract(payload_json, '$.attemptId') = ? AND json_extract(payload_json, '$.kind') IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
    .all(attempt.projectId, `${FLOW_TARGET}%`, attempt.id, JSON.stringify(PROCESS_KINDS));
  const receipts = rows.flatMap((row) => (row['receipt_json'] === null ? [] : [JSON.parse(String(row['receipt_json'])) as FlowProcess]));
  const lost = rows.find((row) => row['state'] === 'pending' && Number(row['attempts']) > 0 && row['receipt_json'] === null);
  return { process: receipts.at(-1) ?? null, lost: lost === undefined ? null : String(lost['created_at']) };
}

const stepKey = (attemptId: string, kind: 'remind' | 'capture', number: number): string => `${attemptId}:${kind}:${number}`;
/** Просили ли уже сессию сдать результат. */
export const flowReminded = (db: DatabaseSync, attempt: Pick<FlowAttempt, 'id' | 'projectId'>): boolean =>
  sql(db, 'SELECT 1 FROM task_outbox WHERE project_id = ? AND effect_key = ?').get(attempt.projectId, `${FLOW_TARGET}${stepKey(attempt.id, 'remind', 1)}`) !== undefined;

/** Просит ту же сессию сдать результат — один раз на попытку. */
export async function remindFlow(db: DatabaseSync, command: TaskCommand, attemptId: string): Promise<FlowSeq> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-remind', attemptId }, (tx) => {
    const attempt = requireAttempt(db, tx, attemptId);
    if (attempt.state !== 'running' || openQuestions(db, attempt).length > 0 || flowReminded(db, attempt)) throw conflict();
    planFlowEffect(tx, attempt.runId ?? attempt.id, stepKey(attemptId, 'remind', 1), { kind: 'remind', attemptId });
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, attemptId }, 'remind') };
  });
}

/** Снимок с записанными входами: повтор после обрыва снимает то же самое. */
export interface FlowCapture { key: string; number: number; accepted: FlowContested[]; head: string; at: string }
const captures = (db: DatabaseSync, attempt: Pick<FlowAttempt, 'id' | 'projectId'>) =>
  sql(db, 'SELECT effect_key, payload_json, state, receipt_json FROM task_outbox WHERE project_id = ? AND effect_key LIKE ? ORDER BY rowid')
    .all(attempt.projectId, `${FLOW_TARGET}${attempt.id}:capture:%`)
    .map((row) => ({
      key: String(row['effect_key']), effect: JSON.parse(String(row['payload_json'])) as Extract<FlowEffect, { kind: 'capture' }>, pending: row['state'] === 'pending',
      receipt: row['receipt_json'] === null ? null : JSON.parse(String(row['receipt_json'])) as { head: string; at: string },
    }));
/** Последний начатый снимок попытки: номер и время, с которым его снимают. */
export function lastFlowCapture(db: DatabaseSync, attempt: Pick<FlowAttempt, 'id' | 'projectId'>): Pick<FlowCapture, 'number' | 'at'> | null {
  const last = captures(db, attempt).findLast(({ receipt }) => receipt !== null);
  return last === undefined ? null : { number: last.effect.number, at: last.receipt!.at };
}

/** Берёт незаконченный снимок попытки или заводит следующий. `head` — HEAD копии сейчас; начатый снимок держится своего. */
export async function beginFlowCapture(db: DatabaseSync, command: TaskCommand, attemptId: string, head: string): Promise<FlowCapture> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-capture', attemptId, head }, (tx) => {
    const attempt = requireAttempt(db, tx, attemptId);
    if (attempt.stage !== 'develop' || attempt.endedAt !== null) throw conflict();
    if (!captures(db, attempt).some(({ pending }) => pending)) {
      const number = 1 + Math.max(0, ...captures(db, attempt).map(({ effect }) => effect.number));
      planFlowEffect(tx, attempt.runId!, stepKey(attemptId, 'capture', number), { kind: 'capture', attemptId, number, accepted: [] });
    }
    const { key, effect, receipt } = captures(db, attempt).find(({ pending }) => pending)!;
    const input = receipt ?? { head, at: tx.at };
    if (!receipt) sql(db, 'UPDATE task_outbox SET attempts = 1, receipt_json = ? WHERE project_id = ? AND effect_key = ?').run(JSON.stringify(input), tx.project.id, key);
    return { key, number: effect.number, accepted: effect.accepted, ...input };
  });
}

/** Что с копией закрытой попытки. `copy` — она осталась на диске: почему и что в ней; без него копии больше нет. */
export async function keepFlowCopy(db: DatabaseSync, command: TaskCommand, attemptId: string, reason: string, copy?: FlowKeptCopy): Promise<FlowSeq> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-keep-copy', attemptId, reason }, (tx) => {
    const attempt = requireAttempt(db, tx, attemptId);
    if (attempt.endedAt === null) throw conflict();
    sql(db, 'UPDATE task_attempts SET reason = ?, updated_at = ? WHERE id = ?').run(reason, tx.at, attemptId);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, attemptId }, 'copy-kept', { reason, ...(copy ? { copy } : {}) }) };
  });
}

/** Открытые запуски флоу проекта в порядке Start. */
export const openFlowRuns = (db: DatabaseSync, projectId: string): FlowRun[] =>
  sql(db, "SELECT id FROM task_runs WHERE project_id = ? AND kind = 'flow' AND released_at IS NULL ORDER BY queue_seq, id").all(projectId)
    .map((row) => readFlowRun(db, String(row['id']))!);
/** Попытки проекта: незакрытые либо закрытые, у которых была копия. */
export const projectFlowAttempts = (db: DatabaseSync, projectId: string, which: 'active' | 'ended'): FlowAttempt[] =>
  sql(db, `SELECT id FROM task_attempts WHERE project_id = ? AND ended_at IS ${which === 'active' ? 'NULL' : 'NOT NULL AND copy_path IS NOT NULL'} ORDER BY created_at, id`)
    .all(projectId).map((row) => readFlowAttempt(db, String(row['id']))!);

/** Причины, которые открывает и закрывает сам движок. */
export type FlowEngineWait = Extract<FlowWait, { reason: 'permission' | 'limit' | 'setup' | 'capture' | 'draft' }>;

/** Открывает причину (`open`) или закрывает её: лимит сброшен, на запрос разрешения ответили. */
export async function waitFlow(db: DatabaseSync, command: TaskCommand, subject: { taskId: string; runId: string | null }, wait: FlowEngineWait, open = true): Promise<FlowSeq> {
  requireSystem(command);
  const { taskId, runId } = subject;
  return flowCommand(db, command, { op: 'flow-wait', taskId, runId, wait, open }, (tx) => {
    const run = runId === null ? null : requireRun(db, tx, runId);
    const same = (one: FlowWait): boolean => one.reason === wait.reason && (one.reason !== 'setup' || wait.reason !== 'setup' || one.saving === wait.saving) && (!('attemptId' in wait) || ofAttempt(wait.attemptId)(one));
    const attempt = 'attemptId' in wait ? requireAttempt(db, tx, wait.attemptId) : null;
    if (attempt && (attempt.taskId !== taskId || attempt.runId !== runId || attempt.endedAt !== null)) throw conflict();
    if (run === null) {
      if (!attempt) throw conflict();
      parsing(db, tx, attempt, () => (open ? { reason: wait.reason, action: 'continue' } : { reason: null, action: null }));
    } else if (run.taskId !== taskId || run.waits.some(same) === open) throw conflict();
    else if (open) openWait(db, tx, run, wait);
    else closeWaits(db, tx, run, same);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run }, open ? 'wait' : 'wait-over', { reason: wait.reason }) };
  });
}

// Сдача и вопрос: пишет сессия попытки.

/** Попытка, от имени которой говорит сессия. Чужая неотличима от несуществующей. */
export function ownFlowAttempt(db: DatabaseSync, { projectId, actor }: Pick<TaskCommand, 'projectId' | 'actor'>, { taskId, attemptId }: { taskId: string; attemptId: string }): { attempt: FlowAttempt; run: FlowRun | null } {
  const attempt = readFlowAttempt(db, attemptId);
  if (attempt?.projectId !== projectId || attempt.taskId !== taskId || attempt.sessionId === null || actor !== `${attempt.workId}/${attempt.sessionId}`) {
    throw new TaskStoreError('task-forbidden');
  }
  const run = attempt.runId === null ? null : readFlowRun(db, attempt.runId);
  if (attempt.endedAt !== null || (run && (run.releasedAt !== null || run.state === 'stopping'))) throw stale();
  return { attempt, run };
}

export interface FlowSubmit {
  taskId: string;
  attemptId: string;
  criteriaVersion: number;
  summary: string;
  /** Уже сохранённые хостом файлы. */
  artifacts: readonly { path: string; sha256: string; file: string }[];
  output?: unknown;
  checks?: unknown;
}
export interface FlowSubmitResult extends FlowSeq { resultId: string }

/** Утверждать ли план — из настройки на момент разбора, а не из присланного этапа. */
const approvesPlan = (db: DatabaseSync, taskId: string): boolean =>
  readFlowAttempts(db, taskId).findLast(({ stage }) => stage === 'parse')?.input?.approvePlan === true;

const needsApproval = (run: FlowRun): boolean => run.stages.some(({ stage, approve }) => stage === 'plan' && approve === true);

/** Утверждение плана ставит настройка на момент разбора, а не Оркестратор. */
const withApproval = (content: FlowProposalContent, approve: boolean): FlowProposalContent =>
  ({
    ...content,
    stages: content.stages.map(({ stage, agent, spares, why, namedByHuman }) => ({ stage, agent, spares, why, namedByHuman, ...(approve && stage === 'plan' ? { approve: true } : {}) })),
  });

/** Сдача этапа: одна на попытку. Квитанция ещё не конец — следующий этап откроет `finishFlowStage`. */
export async function submitFlow(db: DatabaseSync, command: TaskCommand, submit: FlowSubmit): Promise<FlowSubmitResult> {
  const { taskId, attemptId, criteriaVersion, summary, artifacts, output, checks } = submit;
  // Повтор узнаём по именам файлов: самих файлов и копии к этому времени может не быть.
  return flowCommand(db, command, { op: 'flow-submit', taskId, attemptId, criteriaVersion, summary, artifacts: artifacts.map(({ path }) => path), output, checks }, (tx) => {
    const { attempt, run } = ownFlowAttempt(db, command, submit);
    if (readFlowResult(db, attemptId) || criteriaVersion !== attempt.criteriaVersion) throw conflict();
    const { stage } = attempt;
    const checker = FOLLOWS_CRITERIA.includes(stage);
    // Условия или код изменились: проверка прежних уже никому не нужна.
    if (checker && (readTask(db, tx.project.id, taskId)!.criteriaVersion !== criteriaVersion || run!.headSha !== attempt.baseSha)) throw stale();
    const parsed = parseFlowSubmission({
      stage, output, checks, criteria: activeCriteria(db, taskId).map(({ id }) => id), judgesCriteria: !run?.stages.some((one) => one.stage === 'test'),
    });
    // Утверждён только тот план, что сдают: по последней просьбе и ровно ответом «Approve».
    const asked = stage === 'plan' && run && needsApproval(run)
      ? readFlowQuestions(db, taskId).findLast((question) => question.attemptId === attemptId && question.approval) : null;
    const unapproved = asked !== null && !(asked?.answer?.trim() === FLOW_APPROVE && asked.text.trim() === summary.trim());
    const problems = [
      ...(parsed.ok ? [] : parsed.errors),
      ...(summary.trim() === '' ? ['summary must be a non-empty string.'] : []),
      ...(unapproved ? [`The person approves the plan before any work. Ask with task_ask, \`approval: true\` and the whole plan in \`text\`. Hand it in only after the answer "${FLOW_APPROVE}", with \`summary\` equal to that text.`] : []),
      ...(openQuestions(db, attempt).length > 0 ? ['Your question to the person is still open. End your turn and wait for the answer.'] : []),
    ];
    if (!parsed.ok || problems.length > 0) throw new FlowCommandError('flow-invalid', problems);

    moveAttempt(db, tx, attempt, 'submit');
    // Всё, кроме разработки, читает код своей базы; у разработки SHA появится после снимка.
    const codeSha = stage === 'develop' || stage === 'parse' ? null : attempt.baseSha;
    if (stage === 'split') writeParts(db, tx, run!, (parsed.output as FlowSplitOutput).parts);
    insert(db, 'task_results', {
      attempt_id: attemptId, project_id: tx.project.id, task_id: taskId, text: summary, artifacts_json: JSON.stringify(artifacts),
      output_json: parsed.output && JSON.stringify(parsed.output), code_sha: codeSha, source: 'task_submit', submitted_at: tx.at,
    });
    for (const check of parsed.checks) insertCheck(db, tx, attempt, check);
    if (run) closeWaits(db, tx, repause(db, tx, run), ofAttempt(attemptId));
    else {
      parsing(db, tx, attempt, (proposal) => ({
        ...reparse(proposal), state: flowProposalTransition('parsing', 'parsed'), version: proposal.version + 1, content: withApproval(parsed.output as FlowProposalContent, attempt.input?.approvePlan === true),
      }));
    }
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run, attemptId }, 'handed-in', { stage }), resultId: attemptId };
  }, true);
}

function insertCheck(db: DatabaseSync, tx: TaskCommandTx, attempt: FlowAttempt, check: FlowCheckInput): void {
  insert(db, 'task_checks', {
    attempt_id: attempt.id, criterion_id: check.criterionId, project_id: attempt.projectId, task_id: attempt.taskId, stage: attempt.stage,
    code_sha: attempt.baseSha, criteria_version: attempt.criteriaVersion, verdict: check.verdict, expected: check.expected ?? null, actual: check.actual ?? null,
    reason: check.reason ?? null, evidence_json: check.evidence === undefined ? null : JSON.stringify([{ text: check.evidence }]), at: tx.at,
  });
}

/**
 * Процесс сдавшей попытки вышел, артефакты и снимок сохранены. `headSha` — снимок разработки: он становится внутренней
 * головой, у части — уже слитый с ней. Пришёл Stop — голова сохраняется, а дальше флоу не идёт. `copyBytes` — размер копии.
 */
export async function finishFlowStage(db: DatabaseSync, command: TaskCommand, attemptId: string, headSha: string | null = null, copyBytes: number | null = null): Promise<FlowSeq & { run: FlowRun | null }> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-finish', attemptId, headSha, copyBytes }, (tx) => {
    const attempt = requireAttempt(db, tx, attemptId);
    if ((attempt.stage === 'develop') !== (headSha !== null)) throw conflict();
    moveAttempt(db, tx, attempt, 'finish');
    if (copyBytes !== null) sql(db, 'UPDATE task_attempts SET copy_bytes = ? WHERE id = ?').run(copyBytes, attemptId);
    let run = attempt.runId === null ? null : requireRun(db, tx, attempt.runId);
    if (run && headSha !== null) {
      sql(db, 'UPDATE task_results SET code_sha = ? WHERE attempt_id = ?').run(headSha, attemptId);
      sql(db, 'UPDATE task_runs SET head_sha = ? WHERE id = ?').run(headSha, run.id);
      run = readFlowRun(db, run.id)!;
    }
    run &&= settle(db, tx, run);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, run, attemptId }, 'stage-finished', { stage: attempt.stage }), run };
  });
}

/** Работа части не слилась с соседними: голова прежняя, снимок сохранён, часть переделают от новой головы. Неудачей это не считается. */
export async function redoFlowPart(db: DatabaseSync, command: TaskCommand, attemptId: string, files: readonly string[]): Promise<FlowSeq> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-redo-part', attemptId, files }, (tx) => {
    const attempt = requireAttempt(db, tx, attemptId);
    if (attempt.part === '' || attempt.state !== 'submitted') throw conflict();
    cancelAttempt(db, tx, attempt, 'merge-conflict');
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: attempt.taskId, run: requireRun(db, tx, attempt.runId!), attemptId }, 'merge-conflict', { part: attempt.part, files }) };
  });
}

/** Сколько копий попыток проекта ещё в работе и сколько заняла последняя измеренная; `null` — не меряли. */
export function flowCopyLoad(db: DatabaseSync, projectId: string): { open: number; bytes: number | null } {
  const open = sql(db, 'SELECT COUNT(*) AS n FROM task_attempts WHERE project_id = ? AND ended_at IS NULL').get(projectId)!;
  const last = sql(db, 'SELECT copy_bytes AS n FROM task_attempts WHERE project_id = ? AND copy_bytes IS NOT NULL ORDER BY ended_at DESC LIMIT 1').get(projectId);
  return { open: Number(open['n']), bytes: last === undefined ? null : Number(last['n']) };
}

const TEXT_MAX = 65536;
const goodText = (value: string): boolean => value.trim() !== '' && value.length <= TEXT_MAX && !value.includes('\0');

/** Вопрос человеку. Ключ вопроса — ключ команды: повтор второго вопроса не создаёт. */
export async function askFlow(db: DatabaseSync, command: TaskCommand, ask: {
  taskId: string; attemptId: string; text: string; options?: readonly string[] | undefined;
  /** `text` — план на утверждение: варианты тогда свои, от хоста. */
  approval?: boolean | undefined;
}): Promise<FlowSeq & { questionId: string; state: 'open' }> {
  const { taskId, attemptId, text, approval = false } = ask;
  const options = approval ? [FLOW_APPROVE, 'Rework'] : ask.options ?? [];
  return flowCommand(db, command, { op: 'flow-ask', taskId, attemptId, text, options, ...(approval ? { approval } : {}) }, (tx) => {
    const { attempt, run } = ownFlowAttempt(db, command, ask);
    if (![text, ...options].every(goodText)) throw new FlowCommandError('flow-invalid', ['text and every option must be a non-empty string.']);
    if (approval && !(attempt.stage === 'plan' && run && needsApproval(run))) throw new FlowCommandError('flow-invalid', ['Only the plan stage of a team whose person approves the plan asks with `approval`.']);
    // Вопрос доказывает, что процесс жив.
    if (attempt.state !== 'running') moveAttempt(db, tx, attempt, 'started');
    const questionId = randomUUID();
    insert(db, 'task_questions', {
      id: questionId, project_id: tx.project.id, task_id: taskId, run_id: attempt.runId, round: run?.round ?? null, attempt_id: attemptId, recipient: tx.actor,
      question_key: approval ? `${FLOW_APPROVAL}${command.commandId}` : command.commandId, text, options_json: options.length > 0 ? JSON.stringify(options) : null, state: 'open', created_at: tx.at,
    });
    if (run) openWait(db, tx, repause(db, tx, run), { reason: 'question', questionId });
    else parsing(db, tx, attempt, (proposal) => ({ ...reparse(proposal), reason: 'question', action: 'answer' }));
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run, attemptId }, 'question', { questionId }), questionId, state: 'open' as const };
  }, true);
}

// Решения человека.

/** Ответ уходит той же сессии. На вопрос «не проверено» он снимает прежний итог, и этап проверяется ещё раз. */
export async function answerFlow(db: DatabaseSync, command: TaskCommand, taskId: string, questionId: string, answer: string): Promise<FlowSeq> {
  requireHuman(command);
  if (!goodText(answer)) throw new TaskStoreError('task-invalid');
  return flowCommand(db, command, { op: 'flow-answer', taskId, questionId, answer }, (tx) => {
    const question = ownsTask(db, tx, taskId) ? readFlowQuestions(db, taskId).find(({ id }) => id === questionId) : undefined;
    if (question?.state !== 'open') throw conflict();
    sql(db, "UPDATE task_questions SET state = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?").run(answer, tx.actor, tx.at, questionId);
    const attempt = requireAttempt(db, tx, question.attemptId!);
    if (attempt.endedAt === null) {
      planFlowEffect(tx, attempt.runId ?? attempt.id, `${attempt.id}:answer:${questionId}`, { kind: 'answer', attemptId: attempt.id, questionId, text: answer });
    }
    const run = attempt.runId === null ? null : requireRun(db, tx, attempt.runId);
    if (run) closeWaits(db, tx, run, (wait) => wait.reason === 'question' && wait.questionId === questionId);
    else if (openQuestions(db, attempt).length === 0) parsing(db, tx, attempt, (proposal) => (proposal.reason === 'question' ? { reason: null, action: null } : {}));
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run, attemptId: attempt.id }, 'answer', { questionId }) };
  });
}

/** Какие причины снимает действие человека. */
const ACTIONS = {
  continue: ['interrupted', 'limit', 'setup', 'capture'],
  'ask-again': ['not-submitted'],
  'start-over': ['interrupted', 'not-submitted'],
  hint: ['criterion'],
  'allow-rework': ['rework'],
} as const satisfies Record<string, readonly FlowWaitReason[]>;

export interface FlowContinue {
  taskId: string;
  kind: keyof typeof ACTIONS;
  /** Причина и попытка, которые видел человек: повторное нажатие не снимет следующую остановку. */
  reason: FlowWaitReason;
  attemptId: string | null;
  note?: string | undefined;
}

/** «Continue», «Ask again», «Start this stage over», подсказка и ещё шесть возвратов. */
export async function continueFlow(db: DatabaseSync, command: TaskCommand, action: FlowContinue): Promise<FlowSeq> {
  requireHuman(command);
  const { taskId, kind, reason, attemptId, note: text } = action;
  if (!(ACTIONS[kind] as readonly FlowWaitReason[] | undefined)?.includes(reason)) throw new TaskStoreError('task-invalid');
  if (text === undefined ? kind === 'hint' : !goodText(text)) throw new TaskStoreError('task-invalid');
  return flowCommand(db, command, { op: 'flow-continue', taskId, kind, reason, attemptId, note: text }, (tx) => {
    const attempt = attemptId === null ? null : requireAttempt(db, tx, attemptId);
    if (attempt && (attempt.taskId !== taskId || attempt.endedAt !== null)) throw conflict();
    const open = attempt?.runId === null ? null : currentRun(db, tx, taskId);
    const run = open && requireRun(db, tx, open.id);
    if (!run && !attempt) throw conflict();
    const wait = run?.waits.find((one) => one.reason === reason && ('attemptId' in one ? one.attemptId : null) === attemptId);
    const proposal = run ? null : readFlowProposal(db, taskId);
    const seen = run ? wait !== undefined || (attempt?.runId === run.id && (run.waitReason === reason || attempt.state === reason)) : proposal?.attemptId === attemptId && proposal.reason === reason;
    // Заново разбор начинает `requestFlow`: ему нужны новые текст и попытка.
    if (!seen || (!run && kind === 'start-over')) throw conflict();

    const decisionId = decide(db, tx, run, taskId, kind, { attemptId, note: text ?? null });
    // Отменяет движок: сначала он сохранит работу, которая есть только в копии.
    if (attempt && kind === 'start-over') cancelFlowAttempt(db, tx, attempt);
    else if (attempt && wait?.reason === 'capture') {
      planFlowEffect(tx, run!.id, `${attempt.id}:capture:${decisionId}`, { kind: 'capture', attemptId: attempt.id, number: wait.number + 1, accepted: wait.items });
    } else if (attempt) {
      if (reason !== 'limit') moveAttempt(db, tx, attempt, 'continue');
      const effect = kind === 'ask-again' ? 'ask-again' : 'continue';
      planFlowEffect(tx, run?.id ?? attempt.id, `${attempt.id}:${effect}:${decisionId}`, { kind: effect, attemptId: attempt.id, decisionId });
      if (!run) parsing(db, tx, attempt, reparse);
    }
    let next = run && readFlowRun(db, run.id)!;
    // Подсказка отвечает на все остановившиеся критерии сразу.
    next &&= closeWaits(db, tx, next, (one) => one.reason === reason && (!('attemptId' in one) || one.attemptId === attemptId));
    next &&= repause(db, tx, next);
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run: next, ...(attemptId === null ? {} : { attemptId }) }, kind) };
  });
}

/** Снимает вопросы «не проверено»; возвращает, какие причины ожидания держались на них. */
function withdrawUnchecked(db: DatabaseSync, taskId: string, reason: string, about: (question: FlowQuestion) => boolean = () => true): (wait: FlowWait) => boolean {
  const asked = readFlowQuestions(db, taskId).filter((one) => one.state === 'open' && one.key.endsWith(NOT_CHECKED) && about(one));
  for (const { attemptId } of asked) withdrawQuestions(db, attemptId!, reason);
  return (wait) => wait.reason === 'question' && asked.some(({ id }) => id === wait.questionId);
}

/** Попытка, которая держит этапы: менять их нельзя, а при `droppable` — можно, закрыв её. */
export interface FlowHold { attemptId: string; stages: FlowStage[]; droppable: boolean }
/** Что сейчас держат идущие попытки: одна, а пока идут части — по одной на часть. Ревью держит и тесты: от них зависит, кто проверяет критерии. */
export function flowHolds(db: DatabaseSync, run: FlowRun): FlowHold[] {
  return activeAttempts(db, run).filter((attempt) => !cancelled(db, attempt)).map((attempt) => ({
    attemptId: attempt.id, stages: attempt.stage === 'review' ? ['test', 'review'] : [attempt.stage as FlowStage],
    // Агент ещё не запущен, остановился или ждёт лимит: другому он не помешает.
    droppable: ['reserved', 'interrupted', 'not-submitted'].includes(attempt.state) || run.waits.some((wait) => wait.reason === 'limit' && wait.attemptId === attempt.id),
  }));
}

/** Кто теперь ведёт этап; `was` — агент, которого видел человек. `null` — этапа нет. */
export interface FlowStageChange { stage: FlowStage; was: string | null; agent: string | null }

/**
 * Правка состава человеком: другой агент, новый этап или без него. Идущий этап не меняется. `attemptId` — попытка из
 * `flowHolds`, которую человек согласился закрыть; остановит её движок, сохранив работу. Соседние части доделает прежний
 * агент, а ещё не начатые возьмёт новый.
 */
export async function changeFlowStages(db: DatabaseSync, command: TaskCommand, at: { taskId: string; runId: string; attemptId: string | null }, changes: readonly FlowStageChange[]): Promise<FlowRunResult> {
  requireHuman(command);
  const { taskId, runId, attemptId } = at;
  const changeOf = new Map(changes.map((one) => [one.stage, one]));
  if (changes.length === 0 || changeOf.size !== changes.length || changeOf.get('develop')?.agent === null) throw new TaskStoreError('task-invalid');
  return flowCommand(db, command, { op: 'flow-stages', taskId, runId, attemptId, changes }, (tx) => {
    let run = requireRun(db, tx, runId);
    const agentOf = (stage: FlowStage): string | null => run.stages.find((one) => one.stage === stage)?.agent ?? null;
    if (run.taskId !== taskId || run.route === 'analysis' || run.state === 'stopping' || run.state === 'review' || changes.some(({ stage, was }) => agentOf(stage) !== was)) throw conflict();
    const held = flowHolds(db, run).filter(({ stages }) => stages.some((stage) => changeOf.has(stage)));
    if (attemptId === null ? held.length > 0 : !held.some((hold) => hold.attemptId === attemptId && hold.droppable)) throw conflict();
    if (attemptId !== null) cancelFlowAttempt(db, tx, { id: attemptId, runId });
    const untested = agentOf('test') === null;
    const stages = FLOW_STAGES.flatMap((stage): FlowStagePlan[] => {
      const change = changeOf.get(stage);
      if (change === undefined) return run.stages.filter((one) => one.stage === stage);
      // Другой или возвращённый в команду архитектор утверждения не отменяет.
      const approve = stage === 'plan' && approvesPlan(db, taskId) ? { approve: true } : {};
      return change.agent === null ? [] : [{ stage, agent: change.agent, spares: [], why: '', namedByHuman: true, ...approve }];
    });
    sql(db, 'UPDATE task_runs SET stages_json = ? WHERE id = ?').run(JSON.stringify(stages), runId);
    run = readFlowRun(db, runId)!;
    // Проверяет теперь другой этап: спрашивать о прежнем незачем.
    const asked = withdrawUnchecked(db, taskId, 'stages-changed', (question) =>
      untested !== (agentOf('test') === null) || agentOf(readFlowAttempt(db, question.attemptId!)!.stage as FlowStage) === null);
    run = settle(db, tx, closeWaits(db, tx, run, (wait) => asked(wait) || (wait.reason === 'setup' && changeOf.has(wait.stage as FlowStage))));
    return { projectId: tx.project.id, seq: note(db, tx, { taskId, run }, 'stages', { changes }), run };
  });
}

/** Можно ли продолжить: это последний запуск задачи, и его остановил человек, а не приёмка. */
export const canResumeFlow = (db: DatabaseSync, run: FlowRun): boolean => run.releasedAt !== null && readLastRun(db, run.taskId)?.id === run.id
  && readFlowDecisions(db, run.taskId).some(({ kind, runId }) => kind === 'stop' && runId === run.id);

/**
 * Продолжает остановленный запуск новым: этапы, части, круг, голова и сделанное прежние, счёт неудач новый.
 */
export async function resumeFlow(db: DatabaseSync, command: TaskCommand, change: TaskChange, runId: string): Promise<FlowTaskResult> {
  requireHuman(command);
  const { taskId, version } = change;
  return flowCommand(db, command, { op: 'flow-resume', taskId, version, runId }, (tx) => {
    const task = requireTask(db, tx.project.id, change);
    const open = currentRun(db, tx, taskId);
    if (open) throw busy(open);
    const stopped = readFlowRun(db, runId);
    if (stopped?.taskId !== taskId || !canResumeFlow(db, stopped) || readFlowProposal(db, taskId)?.state === 'parsing') throw conflict();
    const run = openRun(db, tx, task, stopped.headSha!, stopped, runId);
    const next = reassigned(db, tx, { ...task, closed: null, archivedAt: null }, 'in-progress');
    decide(db, tx, run, taskId, 'continue', { codeSha: run.headSha, criteriaVersion: next.criteriaVersion });
    const seq = tx.event({
      kind: 'assigned', taskId, fromColumn: task.column, toColumn: next.column, runId: run.id, round: run.round, data: { flow: 'resume', previousRunId: runId },
    });
    if (run.route !== 'analysis') return { projectId: tx.project.id, seq, task: next, run };
    // Остановили уже готовые выводы: говорить больше некому, карточка сразу возвращается в Review.
    const settled = settle(db, tx, run);
    return { projectId: tx.project.id, seq: tx.project.seq, task: readTask(db, tx.project.id, taskId)!, run: settled };
  });
}

/** Правка условий открытого флоу человеком. Прежние проверки не засчитаны, идущую просим остановить. */
export async function changeFlowCriteria(db: DatabaseSync, command: TaskCommand, change: TaskChange, criteria: readonly { id?: string | undefined; text: string }[]): Promise<FlowTaskResult> {
  requireHuman(command);
  if (criteria.length === 0 || !criteria.every(({ text }) => goodText(text))) throw new TaskStoreError('task-invalid');
  const { taskId, version } = change;
  return flowCommand(db, command, { op: 'flow-criteria', taskId, version, criteria }, (tx) => {
    const task = requireTask(db, tx.project.id, change);
    const open = currentRun(db, tx, taskId);
    let run = open && requireRun(db, tx, open.id);
    if (!run) throw conflict();
    const known = new Map(activeCriteria(db, taskId).map((one) => [one.id, one.author]));
    let next = setCriteria(db, tx, task, criteria.map(({ id, text }) => ({ id, text: text.trim(), author: known.get(id ?? '') ?? 'human' })));
    if (next === task) return { projectId: tx.project.id, seq: tx.project.seq, task, run };
    run = moveRun(db, tx, run, { type: 'criteria-changed' });
    // Разработка доделывает, её проверят заново. Остальное делали по прежним условиям: деление без нового критерия не сдать вовсе.
    const stopped = activeAttempts(db, run).filter(({ stage }) => stage !== 'develop');
    for (const attempt of stopped) cancelFlowAttempt(db, tx, attempt);
    // Сданное, но не доведённое деление писало части по прежним условиям: делят заново.
    if (stopped.some(({ stage }) => stage === 'split')) {
      sql(db, 'UPDATE task_runs SET parts_json = NULL WHERE id = ?').run(run.id);
      run = readFlowRun(db, run.id)!;
    } else run = partsFollowCriteria(db, run, next.criteriaVersion);
    // Вопрос «не проверено» и остановка по критерию были о прежних условиях.
    const asked = withdrawUnchecked(db, taskId, 'criteria-changed');
    run = closeWaits(db, tx, run, (wait) => wait.reason === 'criterion' || asked(wait));
    if (task.column === 'review') next = reassigned(db, tx, next, 'in-progress');
    const seq = tx.event({
      kind: next.column === task.column ? 'updated' : 'column', taskId, runId: run.id, round: run.round, data: { flow: 'criteria', criteriaVersion: next.criteriaVersion },
      ...(next.column === task.column ? {} : { fromColumn: task.column, toColumn: next.column }),
    });
    return { projectId: tx.project.id, seq, task: next, run };
  });
}

/**
 * Части следуют за условиями: снятое уходит из своей части, а новое получает последняя. Уже начатой его не дописать —
 * тогда это ещё одна короткая часть после всех, а не возврат с тестов. Не нужна стала раньше, чем начали, — её нет.
 */
function partsFollowCriteria(db: DatabaseSync, run: FlowRun, version: number): FlowRun {
  if (run.parts.length === 0) return run;
  const criteria = activeCriteria(db, run.taskId);
  const chain = new Set(flowRunChain(db, run).map(({ id }) => id));
  const developed = readFlowAttempts(db, run.taskId).filter((one) => one.stage === 'develop' && one.state !== 'cancelled' && chain.has(one.runId!));
  const begun = (id: string): boolean => developed.some(({ part }) => part === id);
  const kept = run.parts.map((part) => ({ ...part, criterionIds: part.criterionIds.filter((id) => criteria.some((one) => one.id === id)) }))
    .filter(({ id, criterionIds }) => !id.startsWith(ADDED_PART) || criterionIds.length > 0 || begun(id));
  const parts = kept.map((part) => ({ ...part, after: part.after.filter((id) => kept.some((one) => one.id === id)) }));
  // Правка после проверок или Return идёт по всей задаче: условия, с которыми её делали или делают, частям уже не нужны.
  const whole = Math.max(0, ...developed.filter(({ part, state }) => part === '' && (state === 'finished' || !flowAttemptEnded(state)) && state !== 'interrupted' && state !== 'not-submitted')
    .map(({ criteriaVersion }) => criteriaVersion));
  const missing = criteria.filter(({ id, sinceVersion }) => sinceVersion > whole && !parts.some((part) => part.criterionIds.includes(id))).map(({ id }) => id);
  if (missing.length > 0) {
    const last = parts.at(-1)!;
    if (begun(last.id)) parts.push({ id: `${ADDED_PART}${version}`, title: 'New conditions', criterionIds: missing, after: parts.map(({ id }) => id) });
    else last.criterionIds.push(...missing);
  }
  sql(db, 'UPDATE task_runs SET parts_json = ? WHERE id = ?').run(JSON.stringify(parts), run.id);
  return readFlowRun(db, run.id)!;
}

/** Все проверки пройдены, ветка выдана: карточка ждёт человека в Review. */
export async function publishFlow(db: DatabaseSync, command: TaskCommand, runId: string, issued: { branch: string; sha: string }): Promise<FlowTaskResult> {
  requireSystem(command);
  const { branch, sha } = issued;
  return flowCommand(db, command, { op: 'flow-publish', runId, branch, sha }, (tx) => {
    const run = requireRun(db, tx, runId);
    const step = stepOf(db, run);
    if (step?.kind !== 'publish' || sha !== run.headSha) throw conflict();
    sql(db, 'UPDATE task_runs SET branch = ?, branch_sha = ? WHERE id = ?').run(branch, sha, runId);
    const next = moveRun(db, tx, run, { type: 'checks-passed' });
    const task = readTask(db, run.projectId, run.taskId)!;
    const moved = reassigned(db, tx, task, 'review');
    const seq = tx.event({
      kind: 'submitted', taskId: task.id, fromColumn: task.column, toColumn: 'review', runId, round: run.round, data: { flow: 'published', branch, checked: step.checked },
    });
    return { projectId: tx.project.id, seq, task: moved, run: next };
  });
}

/** Результат, который видел человек. */
export interface FlowSeen { taskId: string; runId: string; codeSha: string; criteriaVersion: number }

/** Откуда человек возвращает: Return, нажатый в Review до чужой приёмки, не открывает новый круг после неё. */
export interface FlowReturnSeen extends FlowSeen { version: number; column: 'review' | 'done' }

/** Запуск в Review и карточка, если человек видел именно их. */
function requireSeen(db: DatabaseSync, tx: TaskCommandTx, run: FlowRun | null, seen: FlowSeen): Task {
  const task = readTask(db, tx.project.id, seen.taskId);
  if (!task || run?.taskId !== task.id || run.id !== seen.runId || run.branchSha !== seen.codeSha || task.criteriaVersion !== seen.criteriaVersion) throw conflict();
  return task;
}

/** Отменяет её `undoTaskMove` по ключу этой команды. */
export async function acceptFlow(db: DatabaseSync, command: TaskCommand, seen: FlowSeen): Promise<TaskResult> {
  requireHuman(command);
  const { taskId, runId, codeSha, criteriaVersion } = seen;
  return flowCommand(db, command, { op: 'flow-accept', taskId, runId, codeSha, criteriaVersion }, (tx) => {
    const run = requireRun(db, tx, runId);
    const task = requireSeen(db, tx, run, seen);
    moveRun(db, tx, run, { type: 'accept' });
    const [before, undoUntil] = [stateBefore(db, task), acceptUndoUntil(tx)];
    decide(db, tx, run, taskId, 'accept', { codeSha, criteriaVersion, undoUntil });
    const next = reassigned(db, tx, { ...task, closed: { at: tx.at, kind: 'accepted' }, archivedAt: null }, 'done');
    const seq = tx.event({
      kind: 'closed', taskId, fromColumn: task.column, toColumn: 'done', runId, round: run.round,
      data: { before, closeAs: 'accepted', decision: 'accept', acceptedBy: tx.actor, submission: { runId, owner: null }, undoUntil, released: null, reason: 'accepted' },
    });
    return { projectId: tx.project.id, seq, task: next };
  });
}

/** Прочитанный анализ: `column` — откуда нажал человек, `version` — карточка, которую он видел. */
export interface FlowFindingsSeen extends TaskChange { runId: string; column: 'review' | 'done' }

/** Последний анализ карточки с выводами, если человек видел именно его. */
function requireFindings(db: DatabaseSync, tx: TaskCommandTx, seen: FlowFindingsSeen): { task: Task; run: FlowRun; attemptId: string } {
  const task = requireTask(db, tx.project.id, seen);
  const last = readLastRun(db, task.id);
  const run = last && readFlowRun(db, last.id);
  const found = readFlowFindings(db, task.id);
  if (!run || run.id !== seen.runId || run.route !== 'analysis' || task.column !== seen.column || !found || !flowRunChain(db, run).some(({ id }) => id === found.runId)) throw conflict();
  if (seen.column === 'review' ? run.state !== 'review' || run.releasedAt !== null : task.closed?.kind !== 'analysis') throw conflict();
  return { task, run, attemptId: found.attemptId };
}

/** «Close the task»: принимать в выводах нечего, карточка закрыта как прочитанный анализ. */
export async function closeFlowFindings(db: DatabaseSync, command: TaskCommand, seen: TaskChange & { runId: string }): Promise<TaskResult> {
  requireHuman(command);
  const { taskId, version, runId } = seen;
  return flowCommand(db, command, { op: 'flow-read', taskId, version, runId }, (tx) => {
    const { task, run } = requireFindings(db, tx, { ...seen, column: 'review' });
    moveRun(db, tx, run, { type: 'read' });
    decide(db, tx, run, taskId, 'read', { criteriaVersion: task.criteriaVersion });
    const next = reassigned(db, tx, { ...task, closed: { at: tx.at, kind: 'analysis' }, archivedAt: null }, 'done');
    const seq = tx.event({
      kind: 'closed', taskId, fromColumn: 'review', toColumn: 'done', runId, round: run.round, data: { flow: 'read', closeAs: 'analysis', released: null, reason: 'read' },
    });
    return { projectId: tx.project.id, seq, task: next };
  });
}

/**
 * «Implement»: та же карточка уходит в Backlog на новый разбор — уже изменения. Что выбрал человек, лежит в
 * `launch.input.chosen`; менять проект команда начнёт только после Start.
 */
export async function implementFlow(db: DatabaseSync, command: TaskCommand, seen: FlowFindingsSeen, launch: FlowLaunch, baseSha: string): Promise<FlowProposalResult> {
  requireHuman(command);
  const { taskId, version, runId, column } = seen;
  return flowCommand(db, command, { op: 'flow-implement', taskId, version, runId, column, launch, baseSha }, (tx) => {
    const { task, run, attemptId } = requireFindings(db, tx, seen);
    const chosen = launch.input?.chosen;
    const { options } = readFlowFindings(db, taskId)!.findings;
    if (chosen?.attemptId !== attemptId || (chosen.option === null ? options.length > 0 : options[chosen.option] === undefined)) throw conflict();
    if (run.releasedAt === null) moveRun(db, tx, run, { type: 'read' });
    decide(db, tx, run, taskId, 'implement', { attemptId, note: chosen.option === null ? null : options[chosen.option]!.title });
    const next = reassigned(db, tx, { ...task, closed: null, archivedAt: null }, 'backlog');
    tx.event({ kind: 'column', taskId, fromColumn: column, toColumn: 'backlog', runId, round: run.round, data: { flow: 'implement', option: chosen.option, released: null } });
    return openParse(db, tx, next, launch, baseSha);
  });
}

/**
 * Return с замечанием: оно становится критерием человека, а круг растёт. После Done открывает новый запуск с теми же
 * этапами. `headSha` — продолжить не от проверенного кода, а от ветки, которую изменил человек.
 */
export async function returnFlow(db: DatabaseSync, command: TaskCommand, seen: FlowReturnSeen, remark: string, headSha?: string): Promise<FlowTaskResult> {
  requireHuman(command);
  if (!goodText(remark)) throw new TaskStoreError('task-invalid');
  const { taskId, runId, codeSha, criteriaVersion, version, column } = seen;
  return flowCommand(db, command, { op: 'flow-return', taskId, runId, codeSha, criteriaVersion, version, column, remark, headSha }, (tx) => {
    const last = readLastRun(db, taskId);
    const run = last && readFlowRun(db, last.id);
    const task = requireSeen(db, tx, run, seen);
    if (!run || task.version !== version || task.column !== column || (column === 'done') !== (run.releasedAt !== null)) throw conflict();
    const text = remark.trim();
    decide(db, tx, run, taskId, 'return', { codeSha, criteriaVersion, note: text });
    const returned = setCriteria(db, tx, { ...task, closed: null, archivedAt: null }, [...activeCriteria(db, taskId), { text, author: 'human' }]);
    const next = reassigned(db, tx, returned, 'in-progress');
    const seq = tx.event({
      kind: 'column', taskId, fromColumn: task.column, toColumn: 'in-progress', runId, round: run.round + 1,
      data: { decision: 'return', note: text, submission: { runId, owner: null } },
    });
    const head = headSha ?? run.headSha!;
    if (run.releasedAt !== null) return { projectId: tx.project.id, seq, task: next, run: openRun(db, tx, next, head, { route: run.route, stages: run.stages }, run.id) };
    moveRun(db, tx, run, { type: 'return' });
    sql(db, 'UPDATE task_runs SET round = round + 1, head_sha = ? WHERE id = ?').run(head, runId);
    if (head !== run.headSha) planFlowEffect(tx, runId, `${runId}:head:${run.round + 1}`, { kind: 'head', from: run.headSha!, to: head });
    return { projectId: tx.project.id, seq, task: next, run: readFlowRun(db, runId)! };
  });
}

/** Stop: сдачи больше не принимаются, а карточку держим, пока процессы не вышли (`finishFlowStop`). */
export async function stopFlow(db: DatabaseSync, command: TaskCommand, runId: string, to: Extract<TaskColumn, 'backlog' | 'done'>): Promise<FlowRunResult> {
  requireHuman(command);
  if (to !== 'backlog' && to !== 'done') throw new TaskStoreError('task-invalid');
  return flowCommand(db, command, { op: 'flow-stop', runId, to }, (tx) => {
    const before = requireRun(db, tx, runId);
    const run = moveRun(db, tx, before, { type: 'stop' });
    sql(db, "UPDATE task_questions SET state = 'withdrawn', withdrawn_reason = 'stopped' WHERE run_id = ? AND state = 'open'").run(runId);
    decide(db, tx, run, run.taskId, 'stop', { codeSha: run.headSha });
    planFlowEffect(tx, runId, `${runId}:stop:1`, { kind: 'stop', to });
    return { projectId: tx.project.id, seq: note(db, tx, { taskId: run.taskId, run }, 'stop', { to }), run };
  });
}

/**
 * Выход процессов подтверждён, работа в снимке либо копия оставлена с причиной `kept` (по ID попытки): карточку можно
 * отпустить. Исход попытки ещё не доказан — конфликт, резерв держится.
 */
export async function finishFlowStop(db: DatabaseSync, command: TaskCommand, runId: string, kept: Readonly<Record<string, string>> = {}): Promise<TaskResult> {
  requireSystem(command);
  return flowCommand(db, command, { op: 'flow-stopped', runId, kept }, (tx) => {
    const run = requireRun(db, tx, runId);
    for (const attempt of activeAttempts(db, run)) moveAttempt(db, tx, attempt, 'cancel', { reason: kept[attempt.id] ?? 'stopped' });
    moveRun(db, tx, run, { type: 'stopped' });
    const step = sql(db, 'SELECT payload_json FROM task_outbox WHERE project_id = ? AND effect_key = ?').get(run.projectId, `${FLOW_TARGET}${runId}:stop:1`)!;
    const { to } = JSON.parse(String(step['payload_json'])) as { to: 'backlog' | 'done' };
    const task = readTask(db, run.projectId, run.taskId)!;
    // У анализа принимать нечего: остановленный закрыт просто человеком.
    const closeAs = run.route === 'analysis' ? 'manual' : 'unaccepted';
    const next = reassigned(db, tx, to === 'done' ? { ...task, closed: { at: tx.at, kind: closeAs }, archivedAt: null } : task, to);
    const seq = tx.event({
      kind: to === 'done' ? 'closed' : 'column', taskId: task.id, fromColumn: task.column, toColumn: to, runId, round: run.round,
      data: { released: null, reason: 'stopped', ...(to === 'done' ? { closeAs } : {}), ...(Object.keys(kept).length === 0 ? {} : { kept: Object.values(kept).join('; ') }) },
    });
    return { projectId: tx.project.id, seq, task: next };
  });
}
