/**
 * Сдача и вопрос этапа флоу (спецификация движка 2026-12-25, §5.5; модели задач, §8; задача 7.3д). Кто говорит, задаёт
 * токен сессии, а не аргументы: чужая попытка неотличима от несуществующей. Квитанция ещё не конец работы — этап
 * закончит движок, когда выйдет процесс.
 */
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  FlowCommandError, TaskStoreError, askFlow, isTaskCommandDone, knownTaskProject, ownFlowAttempt, submitFlow, taskFilesDir,
  type FlowAttempt, type FlowSubmit, type FlowToolRequest, type TaskCommand, type WorktreeInfo,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { MAX_FILE_BYTES } from '../backlog/task-attachments.js';
import type { Log } from '../log.js';
import { FlowGitError, inspectCopy, saveArtifacts, trackedChanges } from './git.js';

/** Файлы сдач задачи; имя файла — его хэш (`task_results.artifacts_json`). */
export const flowArtifactsDir = (taskId: string): string => path.join(taskFilesDir(taskId), 'artifacts');

const invalid = (problems: string[]): FlowCommandError => new FlowCommandError('flow-invalid', problems);
const REPLACED = 'Your folder is no longer the copy Parley made for this stage. Ask the person with task_ask.';

/** Файлы сдачи и, у проверяющего, тот ли код лежит в его копии. */
async function inspect(projectPath: string, attempt: FlowAttempt, names: readonly string[]): Promise<FlowSubmit['artifacts']> {
  const checker = attempt.stage === 'test' || attempt.stage === 'review';
  if (names.length === 0 && !checker) return [];
  if (attempt.copyPath === null || attempt.branch === null || attempt.baseSha === null) throw invalid([REPLACED]);
  const copy: WorktreeInfo = { path: attempt.copyPath, branch: attempt.branch, base: attempt.baseSha, createdAt: null };
  if (checker) {
    const state = await inspectCopy(projectPath, copy);
    if (state.state !== 'present') throw invalid([REPLACED]);
    if (state.head !== copy.base) throw invalid([`Your verdict is about commit ${copy.base}, but your folder is at ${state.head}. Check out ${copy.base} and check again.`]);
    const changed = await trackedChanges(projectPath, copy);
    if (changed.length > 0) {
      const names = changed.slice(0, 20).map((name) => `"${name}"`).join(', ') + (changed.length > 20 ? ` and ${changed.length - 20} more` : '');
      throw invalid([`You changed files of the code you check: ${names}. Restore them to commit ${copy.base}, then check again and send new verdicts.`]);
    }
  }
  if (names.length === 0) return [];
  const { stored, failed } = await saveArtifacts(projectPath, copy, flowArtifactsDir(attempt.taskId), names);
  if (failed.length > 0) {
    const why = { outside: 'is outside your folder.', missing: 'is not a file in your folder.', large: `is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.` };
    throw invalid(failed.map(({ path: name, reason }) => `artifacts: "${name}" ${why[reason]}`));
  }
  return stored;
}

/** Отказ словами для агента: код, что не так и что делать. */
function refusal(error: unknown): Error {
  if (error instanceof FlowCommandError) {
    return new Error(error.code === 'stale-attempt' ? 'stale_attempt: this stage is over or its task has changed. Stop working and end your turn.' : `invalid: ${error.problems.join(' ')}`);
  }
  if (error instanceof FlowGitError) return new Error(`invalid: ${REPLACED}`);
  if (!(error instanceof TaskStoreError)) return new Error('unavailable: Parley could not save this. Repeat the call with the same commandId.');
  if (error.code === 'task-forbidden') return new Error('forbidden: this is not the task and attempt of your session. Take both ids from your task.');
  if (error.code === 'task-conflict') {
    return new Error('conflict: the stage is already handed in, this commandId was used with other data, or criteriaVersion is not the one from your task.');
  }
  return new Error('unavailable: the tasks of this project cannot be changed now. Ask the person.');
}

/** Что хост проверяет у разбора сам: почему нельзя принять его предложение и почему его вопрос не для человека. */
export interface FlowParseChecks {
  proposalProblems(projectPath: string, attempt: FlowAttempt, output: unknown): Promise<string[]>;
  questionProblems(projectPath: string, attempt: FlowAttempt, question: string): Promise<string[]>;
}

export function createFlowEndpoint(database: () => DatabaseSync, log: Pick<Log, 'warn'>, parse: () => FlowParseChecks): (ref: SessionRef, request: FlowToolRequest) => Promise<object> {
  /** Разборы, которым вопрос уже возвращали: имя агента бывает и обычным словом, поэтому второй раз вопрос идёт к человеку. */
  const returned = new Set<string>();
  async function perform(ref: SessionRef, request: FlowToolRequest): Promise<object> {
    const db = database();
    const project = knownTaskProject(db, ref.projectPath);
    if (project === null) throw new TaskStoreError('task-forbidden');
    const { taskId, attemptId, commandId } = request;
    const command: TaskCommand = { projectId: project.id, commandId, actor: `${ref.workId}/${ref.sessionId}`, generation: project.generation };
    if (request.tool === 'task_ask') {
      if (!isTaskCommandDone(db, command)) {
        const { attempt } = ownFlowAttempt(db, command, request);
        const problems = attempt.stage === 'parse' ? await parse().questionProblems(project.path, attempt, [request.text, ...request.options ?? []].join('\n')) : [];
        if (problems.length > 0 && !returned.has(attempt.id)) {
          returned.add(attempt.id);
          throw invalid(problems);
        }
      }
      const { questionId, state } = await askFlow(db, command, { taskId, attemptId, text: request.text, options: request.options, approval: request.approval });
      return { questionId, state, next: 'End your turn now. The answer comes back to you.' };
    }
    const { criteriaVersion, summary, artifacts: names, checks, output } = request;
    // Повтору нужна прежняя квитанция, даже если копии уже нет: файлы сверяет только новая сдача, и только своя.
    let artifacts: FlowSubmit['artifacts'] = names.map((name) => ({ path: name, sha256: '', file: '' }));
    if (!isTaskCommandDone(db, command)) {
      const { attempt } = ownFlowAttempt(db, command, request);
      const problems = attempt.stage === 'parse' ? await parse().proposalProblems(project.path, attempt, output) : [];
      if (problems.length > 0) throw invalid(problems);
      artifacts = await inspect(project.path, attempt, names);
    }
    const { resultId, seq } = await submitFlow(db, command, { taskId, attemptId, criteriaVersion, summary, artifacts, checks, output });
    return { resultId, seq, commandId, next: 'Accepted. End your turn now and do not change your folder.' };
  }
  return async (ref, request) => {
    try {
      return await perform(ref, request);
    } catch (error) {
      // Агенту причина сбоя ни к чему, а в журнале без неё не разобраться.
      if (![FlowCommandError, FlowGitError, TaskStoreError].some((known) => error instanceof known)) log.warn('flow tool failed', { tool: request.tool, sessionId: ref.sessionId, error: String(error) });
      throw refusal(error);
    }
  };
}
