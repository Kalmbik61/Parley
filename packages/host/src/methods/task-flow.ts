/** Методы `tasks.flow.*` (спецификация движка 2026-12-25, §3, §5.3, §6; задача 7.3е): команда агентов на карточке. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  FlowCommandError, TASK_HUMAN, TaskStoreError, acceptFlow, answerFlow, canResumeFlow, changeFlowCriteria, changeFlowStages, closeFlowFindings, continueFlow, dismissFlowProposal, editFlowProposal, flowHolds, flowRemarks, flowRoundAttempts, flowRunChain, flowTalk, flowTalkers, implementFlow, isTaskCommandDone,
  loadProviders, readFlowAttempt, readFlowAttempts, readFlowChecks, readFlowCriteria, readFlowDiscussion, readFlowFindings, readFlowKeptCopies, readFlowProposal, readFlowQuestions, readFlowResult, readFlowRun, readLastRun,
  readTask, readTransaction, reportsHelpers, requestFlow, resumeFlow, returnFlow, startFlow, stopFlow, workDb,
} from '@parley/core';
import type { FlowAttempt, FlowAttemptState, FlowRun, Task, TaskCommand, TaskProject } from '@parley/core';
import type { TaskFlowAgentView, TaskFlowAttemptView, TaskFlowDiscussion, TaskFlowErrorCode, TaskFlowMethodName, TaskFlowMethodParams, TaskFlowMethodResults, TaskFlowView } from '@parley/protocol';
import type { BoardDispatcher } from '../board/dispatcher.js';
import { requestLocale } from '../context.js';
import type { RequestInfo } from '../context.js';
import { HostError } from '../errors.js';
import { DELIVERY_UNKNOWN, PROCESS_STOPPED, RESET_UNKNOWN, STOPPED_BY_PERSON, type FlowCandidate, type FlowEngine } from '../flow/actions.js';
import { inspectCopy } from '../flow/git.js';
import { hostText, type HostText } from '../host-text.js';
import { guardTaskHandlers, storedProject, taskHostError } from './tasks.js';

export type TaskFlowHandlers = {
  [M in TaskFlowMethodName]: (params: TaskFlowMethodParams<M>, request?: RequestInfo) => Promise<TaskFlowMethodResults[M]>
};
type Action = Extract<TaskFlowMethodName, `tasks.flow.${'request' | 'edit' | 'dismiss' | 'start' | 'closeFindings' | 'implement' | 'answer' | 'continue' | 'criteria' | 'change' | 'resume' | 'stopProcess' | 'stop' | 'accept' | 'return'}`>;

const conflict = (): TaskStoreError => new TaskStoreError('task-conflict');
const refusal = (code: TaskFlowErrorCode, text: HostText | string, data: Record<string, unknown> = {}): HostError => new HostError('conflict', text, { code, ...data });

/** Панель показывает текст отказа человеку, поэтому конфликт говорит, что делать. */
function explained(error: unknown): unknown {
  if (error instanceof TaskStoreError && error.code === 'task-conflict') return new HostError('conflict', hostText('flowChanged'), taskHostError(error).data);
  if (!(error instanceof FlowCommandError)) return error;
  return error.code === 'flow-invalid' ? new HostError('bad_request', error.message, { code: error.code, problems: error.problems }) : refusal(error.code, hostText('flowChanged'));
}

/** Процесс есть или мог остаться: его и просят остановить. */
const STOPPABLE: readonly FlowAttemptState[] = ['running', 'submitted', 'unknown'];

const attemptView = ({ id, stage, part, state, agent, provider, model, copyPath, workId, sessionId, reason }: FlowAttempt): TaskFlowAttemptView => {
  const unknown = reason?.endsWith(RESET_UNKNOWN) === true;
  const undelivered = reason === DELIVERY_UNKNOWN;
  const own = undelivered || reason === PROCESS_STOPPED || reason === STOPPED_BY_PERSON;
  return { id, stage, part, state, agent, vendor: provider, model, copyPath, workId, sessionId,
    reason: own ? null : unknown ? reason!.slice(0, -RESET_UNKNOWN.length).trim() || null : reason, ...(unknown ? { resetUnknown: true as const } : {}), ...(undelivered ? { deliveryUnknown: true as const } : {}) };
};

type Registry = Awaited<ReturnType<typeof loadProviders>>;
const vendorLabel = (registry: Registry, id: string): string => (Object.hasOwn(registry, id) ? registry[id]!.label : id);
/** Вид попытки собран внутри чтения базы: имя поставщика вместо его id ставится после. */
const labelled = (registry: Registry, attempt: TaskFlowAttemptView): TaskFlowAttemptView => ({ ...attempt, vendor: vendorLabel(registry, attempt.vendor!) });

async function agentViews(candidates: readonly FlowCandidate[], attempts: readonly FlowAttempt[]): Promise<TaskFlowAgentView[]> {
  const registry = await loadProviders();
  // Агента могли удалить, а его работа осталась.
  const gone = new Map(attempts.filter(({ agent }) => !candidates.some(({ id }) => id === agent)).map((attempt) => [attempt.agent, attempt]));
  const past = [...gone.values()].map(({ agent, provider, model, permissionMode }): FlowCandidate => ({ id: agent, name: agent, provider, model, permissionMode }));
  return [...candidates, ...past].map(({ id, name, provider, model, permissionMode }) => {
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    return { id, name, vendor: vendorLabel(registry, provider), model, permission: permissionMode, reportsHelpers: entry !== undefined && reportsHelpers(entry) };
  });
}

/** Последний анализ задачи: идущий — по нынешним условиям, прошлый — по тем, на которые он отвечал. */
function discussionOf(task: Task, attempts: readonly FlowAttempt[], current: FlowRun | null): Omit<TaskFlowDiscussion, 'vendors'> & { providers: string[] } | null {
  const talk = attempts.findLast(({ stage }) => stage === 'discuss' || stage === 'findings');
  if (!talk) return null;
  // Продолженный после Stop анализ ведёт прежний разговор дальше.
  const chain = new Set(current === null ? [] : flowRunChain(workDb(), current).map(({ id }) => id));
  // Возврат начинает новый круг, а обсуждение остаётся в своём.
  const run = { ...(chain.has(talk.runId!) ? current! : readFlowRun(workDb(), talk.runId!)!), round: talk.round };
  const said = flowRoundAttempts(workDb(), run);
  const last = readFlowFindings(workDb(), task.id);
  const closed = said.find(({ id }) => id === last?.attemptId);
  // С готовым планом или начатой разработкой разговор закрыт: новые условия его не продолжают.
  const over = run.releasedAt !== null || attempts.some(({ stage, state, runId }) => chain.has(runId!) && (stage === 'develop' || (stage === 'plan' && state === 'finished')));
  const version = !over ? task.criteriaVersion : closed?.criteriaVersion ?? talk.criteriaVersion;
  const own = said.filter((one) => one.criteriaVersion === version && one.stage === 'discuss' && one.state === 'finished');
  return {
    runId: run.id, remarks: readFlowDiscussion(workDb(), run, version), total: flowTalk(flowTalkers(run).length).length,
    providers: own.map(({ provider }) => provider), findings: closed?.criteriaVersion === version ? { ...last!.findings, attemptId: closed.id } : null,
  };
}

export function createTaskFlowHandlers({ engine, dispatcher }: { engine?: FlowEngine | undefined; dispatcher?: Pick<BoardDispatcher, 'cardChanged'> | undefined }): TaskFlowHandlers {
  const db = workDb;
  const ready = (): FlowEngine => {
    if (engine === undefined) throw refusal('flow-unavailable', hostText('flowUnavailable'));
    return engine;
  };
  const cardOf = (projectId: string, taskId: string): { project: TaskProject; task: Task } => {
    const project = storedProject(projectId);
    const task = readTask(db(), projectId, taskId);
    if (!task) throw new TaskStoreError('task-not-found');
    return { project, task };
  };
  const attemptOf = (projectId: string, taskId: string, attemptId: string): FlowAttempt => {
    const attempt = readFlowAttempt(db(), attemptId);
    if (attempt?.projectId !== projectId || attempt.taskId !== taskId) throw conflict();
    return attempt;
  };
  /** Что человек просил: из последнего разбора. */
  const askedOf = (taskId: string) => readFlowAttempts(db(), taskId).findLast(({ stage }) => stage === 'parse')?.input;

  async function view(projectId: string, taskId: string): Promise<TaskFlowView> {
    const { path: projectPath, attempts, ...found } = readTransaction(db(), () => {
      const { project, task } = cardOf(projectId, taskId);
      const last = readLastRun(db(), taskId);
      const run = last && readFlowRun(db(), last.id);
      const proposal = readFlowProposal(db(), taskId);
      const all = readFlowAttempts(db(), taskId);
      const round = run === null ? [] : flowRoundAttempts(db(), run);
      // Запуск вместе с теми, которые он продолжает: прошлые круги не пропадают после resume и Return из Done.
      const chain = new Set(run === null ? [] : flowRunChain(db(), run).map(({ id }) => id));
      const parse = all.find(({ id }) => id === proposal?.attemptId);
      // Отчёт команды, а без него — слова разработчика.
      const developed = round.findLast(({ stage, state }) => stage === 'report' && state === 'finished')
        ?? round.findLast(({ stage, state }) => stage === 'develop' && state === 'finished');
      return {
        path: project.path, attempts: [...(parse ? [parse] : []), ...round], projectId, seq: project.seq, criteriaVersion: task.criteriaVersion,
        proposal: proposal && {
          version: proposal.version, state: proposal.state, reason: proposal.reason, action: proposal.action, content: proposal.content,
          attempt: parse ? attemptView(parse) : null,
        },
        run: run && {
          id: run.id, route: run.route, round: run.round, state: run.state, waitReason: run.waitReason, waits: run.waits, stages: run.stages, parts: run.parts, headSha: run.headSha,
          branch: run.branch, branchSha: run.branchSha, releasedAt: run.releasedAt, held: flowHolds(db(), run), canResume: canResumeFlow(db(), run),
        },
        round: round.map(attemptView),
        runAttempts: all.filter(({ runId }) => runId !== null && chain.has(runId))
          .map(({ id, round: at, stage, part, state, agent, createdAt, startedAt, endedAt }) => ({ id, round: at, stage, part, state, agent, createdAt, startedAt, endedAt })),
        criteria: readFlowCriteria(db(), taskId).map(({ id, text, author, removedAt }) => ({ id, text, author, removedAt })),
        checks: readFlowChecks(db(), taskId).filter(({ attemptId }) => round.some(({ id }) => id === attemptId))
          .map(({ criterionId, verdict, codeSha, criteriaVersion, expected, actual }) => ({ criterionId, verdict, codeSha, criteriaVersion, expected, actual })),
        returns: all.filter(({ runId, state }) => runId !== null && chain.has(runId) && state === 'finished').flatMap(({ id, round: at, stage }) => {
          const remarks = stage === 'test' || stage === 'review' ? flowRemarks(db(), taskId, [id]) : [];
          return remarks.length === 0 ? [] : [{ round: at, attemptId: id, stage: stage as 'test' | 'review', remarks }];
        }),
        copies: [...readFlowKeptCopies(db(), projectId, taskId)].flatMap(([attemptId, { why, files, total, bytes }]) => {
          const { stage, round: at, copyPath } = all.find(({ id }) => id === attemptId)!;
          const folder = copyPath === null ? null : path.resolve(project.path, copyPath);
          return folder === null || !existsSync(folder) ? [] : [{ attemptId, stage, round: at, why, files, total, path: folder, bytes }];
        }),
        questions: readFlowQuestions(db(), taskId).filter(({ runId, attemptId }) => (runId === null ? attemptId === parse?.id : runId === run?.id))
          .map(({ id, attemptId, text, options, approval, state, answer }) => ({ id, attemptId, text, options, approval, state, answer })),
        talk: discussionOf(task, all, run),
        result: developed ? readFlowResult(db(), developed.id)?.text ?? null : null,
      };
    });
    const { round, talk, ...rest } = found;
    const registry = await loadProviders();
    const vendors = [...new Set(talk?.providers.map((id) => vendorLabel(registry, id)))];
    const discussion = talk && { runId: talk.runId, remarks: talk.remarks, total: talk.total, vendors, findings: talk.findings };
    const proposal = rest.proposal && { ...rest.proposal, attempt: rest.proposal.attempt && labelled(registry, rest.proposal.attempt) };
    return { ...rest, proposal, discussion, attempts: round.map((attempt) => labelled(registry, attempt)), agents: await agentViews(await engine?.candidates(projectPath) ?? [], attempts) };
  }

  /** Действие человека: автора и поколение ставит хост, затем движок узнаёт о записи, а доска — о карточке. */
  const act = <M extends Action>(body: (params: TaskFlowMethodParams<M>, at: { flow: FlowEngine; by(commandId: string): TaskCommand; path: string; task: Task }) => Promise<unknown>) =>
    async (params: TaskFlowMethodParams<M>): Promise<TaskFlowView> => {
      const flow = ready();
      const { projectId, taskId } = params;
      const { project, task } = cardOf(projectId, taskId);
      try {
        await body(params, { flow, by: (commandId) => ({ projectId, commandId, actor: TASK_HUMAN, generation: project.generation }), path: project.path, task });
      } catch (error) {
        throw explained(error);
      }
      flow.wake(project.path);
      dispatcher?.cardChanged(project.path, task.number);
      return view(projectId, taskId);
    };

  /** Чужие коммиты в выданной ветке не проверены: молча их не принимаем и от них не продолжаем. */
  async function requireBranch(flow: FlowEngine, projectPath: string, seen: { taskId: string; runId: string; codeSha: string; branchSha?: string | null | undefined }): Promise<void> {
    const run = readFlowRun(db(), seen.runId);
    if (run?.taskId !== seen.taskId || run.branch === null) throw conflict();
    const branchSha = await flow.branchHead(projectPath, run.branch);
    if (branchSha !== (seen.branchSha === undefined ? seen.codeSha : seen.branchSha)) {
      throw refusal('flow-branch-moved', hostText('flowBranchMoved', { branch: run.branch }), { branch: run.branch, branchSha });
    }
  }

  const handlers: TaskFlowHandlers = {
    'tasks.flow.get': ({ projectId, taskId }) => view(projectId, taskId),
    'tasks.flow.check': async ({ projectId, taskId }, request) => {
      const flow = ready();
      const project = taskId === undefined ? storedProject(projectId) : cardOf(projectId, taskId).project;
      const stages = taskId === undefined ? [] : readFlowProposal(db(), taskId)?.content?.stages ?? [];
      const { uncommitted, problems } = await flow.startCheck(project.path, stages);
      const locale = request && requestLocale(request);
      return { uncommitted, problems: problems.map(({ stage, text }) => ({ stage, text: typeof text === 'string' ? text : text.in(locale) })) };
    },
    'tasks.flow.copy': async ({ projectId, taskId, attemptId }) => {
      const { project } = cardOf(projectId, taskId);
      const { copyPath, branch, baseSha } = attemptOf(projectId, taskId, attemptId);
      if (copyPath === null || branch === null || baseSha === null) throw conflict();
      const { state } = await inspectCopy(project.path, { path: copyPath, branch, base: baseSha, createdAt: null });
      const at = path.resolve(project.path, copyPath);
      if (state !== 'present') throw new HostError('not_found', hostText(state === 'missing' ? 'flowCopyMissing' : 'flowCopyReplaced', { path: at }));
      return { path: at };
    },
    'tasks.flow.request': act<'tasks.flow.request'>(async ({ commandId, taskId, version, intake }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      // Задание и попытка у каждого вызова новые, поэтому повтор ключа не доходит до сверки ввода.
      if (isTaskCommandDone(db(), command)) return;
      const { criteria = [], wishes = '', created = false } = intake ?? askedOf(taskId) ?? {};
      // Разбор по выводам анализа и заново начинают по ним же.
      const chosen = intake === undefined ? askedOf(taskId)?.chosen : undefined;
      const { launch, baseSha } = await flow.planParse(projectPath, taskId, null, { criteria, wishes, chosen });
      await requestFlow(db(), command, { taskId, version }, { ...launch, input: { ...launch.input, criteria, wishes, created, ...(chosen ? { chosen } : {}) } }, baseSha);
    }),
    'tasks.flow.closeFindings': act<'tasks.flow.closeFindings'>(({ commandId, taskId, version, runId }, { by }) => closeFlowFindings(db(), by(commandId), { taskId, version, runId })),
    'tasks.flow.implement': act<'tasks.flow.implement'>(async ({ commandId, taskId, version, runId, column, attemptId, option, note }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      if (isTaskCommandDone(db(), command)) return;
      const chosen = { attemptId, option, ...(note === undefined ? {} : { note }) };
      const wishes = askedOf(taskId)?.wishes ?? '';
      const { launch, baseSha } = await flow.planParse(projectPath, taskId, null, { criteria: [], wishes, chosen });
      await implementFlow(db(), command, { taskId, version, runId, column }, { ...launch, input: { ...launch.input, criteria: [], wishes, created: false, chosen } }, baseSha);
    }),
    'tasks.flow.edit': act<'tasks.flow.edit'>(({ commandId, taskId, version, content }, { by }) => editFlowProposal(db(), by(commandId), { taskId, version }, content)),
    'tasks.flow.dismiss': act<'tasks.flow.dismiss'>(({ commandId, taskId, version }, { by }) => dismissFlowProposal(db(), by(commandId), { taskId, version })),
    'tasks.flow.start': act<'tasks.flow.start'>(async ({ commandId, taskId, version, proposalVersion }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      // HEAD проекта к повтору мог уйти вперёд.
      if (isTaskCommandDone(db(), command)) return;
      const proposal = readFlowProposal(db(), taskId);
      if (proposal?.version !== proposalVersion || proposal.content === null) throw conflict();
      const { headSha, problems } = await flow.startCheck(projectPath, proposal.content.stages);
      if (problems[0]) throw refusal('flow-not-ready', problems[0].text, { problems: problems.map(({ stage }) => ({ stage })) });
      await startFlow(db(), command, { taskId, version }, { proposalVersion, headSha, rename: askedOf(taskId)?.created });
    }),
    'tasks.flow.answer': act<'tasks.flow.answer'>(({ commandId, taskId, questionId, answer }, { by }) => answerFlow(db(), by(commandId), taskId, questionId, answer)),
    'tasks.flow.continue': act<'tasks.flow.continue'>(({ commandId, taskId, kind, reason, attemptId, note }, { by }) =>
      continueFlow(db(), by(commandId), { taskId, kind, reason, attemptId, note })),
    'tasks.flow.criteria': act<'tasks.flow.criteria'>(({ commandId, taskId, version, criteria }, { by }) => changeFlowCriteria(db(), by(commandId), { taskId, version }, criteria)),
    'tasks.flow.change': act<'tasks.flow.change'>(async ({ commandId, taskId, runId, attemptId, stages }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      // Проверяем только новых: чужая неготовность — причина самого этапа.
      const chosen = stages.flatMap(({ stage, agent }) => (agent === null ? [] : [{ stage, agent, spares: [], why: '', namedByHuman: true }]));
      const found = isTaskCommandDone(db(), command) || chosen.length === 0 ? [] : (await flow.startCheck(projectPath, chosen)).problems.filter(({ stage }) => stage !== null);
      if (found[0]) throw refusal('flow-not-ready', found[0].text, { problems: found.map(({ stage }) => ({ stage })) });
      await changeFlowStages(db(), command, { taskId, runId, attemptId }, stages);
    }),
    'tasks.flow.resume': act<'tasks.flow.resume'>(async ({ commandId, taskId, version, runId }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      if (isTaskCommandDone(db(), command)) return;
      if (readFlowRun(db(), runId)?.taskId !== taskId) throw conflict();
      // Неготового агента назовёт сам этап, а сменить его можно и там.
      const problem = (await flow.startCheck(projectPath, [])).problems[0];
      if (problem) throw refusal('flow-not-ready', problem.text, { problems: [{ stage: null }] });
      await resumeFlow(db(), command, { taskId, version }, runId);
    }),
    'tasks.flow.stopProcess': act<'tasks.flow.stopProcess'>(async ({ projectId, taskId, attemptId }, { flow, path: projectPath }) => {
      if (!STOPPABLE.includes(attemptOf(projectId, taskId, attemptId).state)) throw conflict();
      await flow.stopProcess(projectPath, attemptId);
    }),
    'tasks.flow.removeCopy': async ({ projectId, taskId, attemptId, seen }) => {
      const flow = ready();
      const { project, task } = cardOf(projectId, taskId);
      try {
        const { copyPath } = attemptOf(projectId, taskId, attemptId);
        // Папки уже нет — ответит движок: повтор удачного удаления не ошибка.
        if (copyPath === null || (existsSync(path.resolve(project.path, copyPath)) && !readFlowKeptCopies(db(), projectId, taskId).has(attemptId))) throw conflict();
        const answer = await flow.removeCopy(project.path, attemptId, seen ?? null);
        if (answer.removed) dispatcher?.cardChanged(project.path, task.number);
        return answer;
      } catch (error) {
        throw explained(error);
      }
    },
    'tasks.flow.stop': act<'tasks.flow.stop'>(async ({ commandId, taskId, runId, to }, { by }) => {
      if (readFlowRun(db(), runId)?.taskId !== taskId) throw conflict();
      await stopFlow(db(), by(commandId), runId, to);
    }),
    'tasks.flow.accept': act<'tasks.flow.accept'>(async ({ commandId, taskId, runId, codeSha, criteriaVersion, branchSha }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      const seen = { taskId, runId, codeSha, criteriaVersion };
      if (!isTaskCommandDone(db(), command)) await requireBranch(flow, projectPath, { ...seen, branchSha });
      await acceptFlow(db(), command, seen);
    }),
    'tasks.flow.return': act<'tasks.flow.return'>(async ({ commandId, taskId, runId, codeSha, criteriaVersion, version, column, remark, branchSha, from }, { flow, by, path: projectPath }) => {
      const command = by(commandId);
      const seen = { taskId, runId, codeSha, criteriaVersion };
      if (!isTaskCommandDone(db(), command)) await requireBranch(flow, projectPath, { ...seen, branchSha });
      await returnFlow(db(), command, { ...seen, version, column }, remark, from === 'branch' ? branchSha! : undefined);
    }),
  };
  return guardTaskHandlers(handlers);
}
