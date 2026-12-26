/**
 * Агент ставит задачу команде (спецификация движка 2026-12-25, §10, 7.10б.1). Команду зовёт только просьба человека,
 * которую Parley подтвердил сам (`human-request.ts`); без неё новая задача остаётся предложением. Команда лишь читает
 * задачу: Start, приёмка и Done агенту закрыты командами задач.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  SharedStateError, TaskStoreError, addAskedTask, isOwnSession, isTaskCommandDone, knownTaskProject, readFlowAttempts, readFlowProposal, readOpenRun, readProjectPreferences, readFlowRun,
  readTask, readTaskByNumber, requestFlow, suggestTask,
  type Task, type TaskCommand, type TeamProgress, type TeamTaskRequest, type TeamTaskResult, type WorkMap,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { HumanRequests } from '../agent/human-request.js';
import type { BoardDispatcher } from '../board/dispatcher.js';
import { HostError } from '../errors.js';
import type { Log } from '../log.js';
import type { FlowEngine } from './actions.js';

/** Отказ, текст которого уже написан для агента. */
class Refusal extends Error {}
function refuse(message: string): never { throw new Refusal(message); }

const NOT_CONFIRMED = 'Parley could not confirm that the human asked for this in this session.';
const ASKED = 'The team reads the task and shows the human its proposal. Only the human starts it and accepts the result: do not wait for it.';

/** Задачу уже ведёт команда — её ход; `null` — не ведёт. */
function teamProgress(db: DatabaseSync, task: Pick<Task, 'id' | 'column'>): TeamProgress | null {
  const open = readOpenRun(db, task.id);
  if (open?.kind !== 'flow') {
    const proposal = open === null && task.column === 'backlog' ? readFlowProposal(db, task.id) : null;
    if (proposal?.state !== 'parsing' && proposal?.state !== 'ready') return null;
    return { state: proposal.state, reasons: proposal.reason === null ? [] : [proposal.reason] };
  }
  const run = readFlowRun(db, open.id)!;
  const current = readFlowAttempts(db, task.id).findLast((one) =>
    one.runId === run.id && ['reserved', 'starting', 'running', 'submitted'].includes(one.state));
  const reasons = [...(run.state === 'paused' && run.waitReason !== null ? [run.waitReason] : []), ...run.waits.map(({ reason }) => reason)];
  return { state: run.state, reasons: [...new Set(reasons)], ...(current === undefined ? {} : { stage: current.stage, agent: current.agent }) };
}

const taken = (id: string, team: TeamProgress): TeamTaskResult =>
  ({ status: 'already', id, next: 'A team already has it. Only the human starts it and accepts the result.', team });

export function createTeamTask(deps: {
  db: () => DatabaseSync;
  engine: () => Pick<FlowEngine, 'planParse' | 'wake'>;
  dispatcher: () => Pick<BoardDispatcher, 'cardChanged'>;
  humanRequests: Pick<HumanRequests, 'begin'>;
  /** Карта работы сессии; нет — `undefined`. */
  map: (ref: SessionRef) => Pick<WorkMap, 'work' | 'sessions'> | undefined;
  log: Pick<Log, 'warn'>;
}): (ref: SessionRef, request: TeamTaskRequest, callId: string) => Promise<TeamTaskResult> {
  async function perform(ref: SessionRef, request: TeamTaskRequest, callId: string): Promise<TeamTaskResult> {
    // До первого ожидания: подтвердить вызов может только ход, в котором он сделан.
    const humanRequest = deps.humanRequests.begin(ref);
    const map = deps.map(ref);
    const session = map?.sessions.find(({ id }) => id === ref.sessionId);
    if (map?.work.status !== 'active' || session === undefined || session.lifecycle === 'closed' || session.guest !== undefined || isOwnSession(session)) {
      refuse('forbidden: only a live Parley session can give a task to a team.');
    }
    if (session.origin === 'flow' || session.flowAttempt !== undefined) refuse('forbidden: a session of a team stage cannot give tasks to a team.');
    const db = deps.db();
    const project = knownTaskProject(db, ref.projectPath);
    if (project?.mode !== 'db') refuse('unavailable: a team needs the tasks of this project in Parley. The human moves them there in the Flow tab.');

    // У вызова до трёх записей: у каждой свой ключ, и повтор продолжает с той, на которой прервался.
    const command = (step: string): TaskCommand =>
      ({ projectId: project.id, commandId: `${callId}:${step}`, actor: `${ref.workId}/${ref.sessionId}`, generation: project.generation });
    const done = (step: string): boolean => isTaskCommandDone(db, command(step));
    // Узнать ход ничего не меняет и подтверждения не требует; повтор самого поручения отвечает прежним «asked».
    if ('id' in request && !done('ask')) {
      const known = readTaskByNumber(db, project.id, request.id);
      const team = known === null ? null : teamProgress(db, known);
      if (team !== null) return taken(known!.number, team);
    }
    // Просьбу проверяли при первом вызове: после перезапуска хост её уже не помнит.
    const confirmed = done('add') || done('ask') || (!done('suggest') && await humanRequest() !== null);
    if (!confirmed) {
      if ('id' in request) refuse(`forbidden: ${NOT_CONFIRMED} Ask them to give ${request.id} to a team in the Flow tab.`);
      const { status, id } = await suggestTask(db, command('suggest'),
        { kind: 'idea', ...request, why: `An agent wanted to give this to a team. ${NOT_CONFIRMED}`, workId: ref.workId, sessionId: ref.sessionId },
        (await readProjectPreferences(project.path)).backlogRule);
      return status === 'duplicate' ? { status: 'exists', id, next: 'It is already in the backlog. The human decides who takes it.' }
        : { status: 'suggested', id, next: `${NOT_CONFIRMED} It is left in the backlog for them to decide.` };
    }

    const added = 'id' in request ? null : await addAskedTask(db, command('add'), request);
    const found: Task | null = added === null ? readTaskByNumber(db, project.id, (request as { id: string }).id) : readTask(db, project.id, added.taskId);
    const task = found ?? refuse('not_found: there is no such task in this project.');
    const { id: taskId, number, version } = task;
    const asked: TeamTaskResult = { status: 'asked', id: number, next: ASKED };
    if (done('ask')) return asked;
    const team = teamProgress(db, task);
    if (team !== null) return taken(number, team);
    const run = readOpenRun(db, taskId);
    if (added?.added === false) return { status: 'exists', id: number, next: `An open task has this title. To give that one to a team, call again with id ${number}.` };
    if (run !== null || task.column !== 'backlog') refuse(`conflict: a team takes only a free task from Backlog, and ${number} is not one.`);
    // Что человек просил в прошлый раз, остаётся в силе, как и при повторе из окна.
    const { criteria = [], wishes = '', created = false } = readFlowAttempts(db, taskId).findLast(({ stage }) => stage === 'parse')?.input ?? {};
    try {
      const { launch, baseSha } = await deps.engine().planParse(project.path, taskId, null, { criteria, wishes });
      await requestFlow(db, command('ask'), { taskId, version }, { ...launch, input: { ...launch.input, criteria, wishes, created } }, baseSha);
    } catch (error) {
      if (!(error instanceof HostError)) throw error;
      refuse(`unavailable: the team cannot start reading ${number}: ${error.message} The task stays in Backlog. Tell the human, then call again with id ${number}.`);
    } finally {
      // Новую карточку доска покажет, даже если команда не взялась.
      deps.dispatcher().cardChanged(project.path, number);
    }
    deps.engine().wake(project.path);
    return asked;
  }

  return async (ref, request, callId) => {
    try {
      return await perform(ref, request, callId);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (error instanceof SharedStateError || (error instanceof TaskStoreError && error.code === 'task-invalid')) throw new Error('invalid: Parley cannot store this title or details.');
      if (error instanceof TaskStoreError && error.code === 'task-conflict') throw new Error('conflict: the task has just changed. Call again.');
      if (!(error instanceof TaskStoreError)) deps.log.warn('team task tool failed', { sessionId: ref.sessionId, error: String(error) });
      throw new Error('unavailable: Parley could not give this task to a team. Ask the human.');
    }
  };
}
