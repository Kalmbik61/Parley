/**
 * Перевод задач проекта в базу и обратно (этап 5, 5.3з). Сверка ничего не меняет, переход выполняет только её. В базу хост
 * переводит проекты сам (решение человека 30.12.2026), обратно — только по команде.
 */
import {
  SharedStateError, ensureBoardInbox, knownTaskProject, lastTransfer, openTaskProject, prepareTaskExport, prepareTaskImport, readTaskExternalEdits, readTaskList, readTaskProject,
  readTransfer, recoverTaskSwitch, runTaskExport, runningTransfers, sharedProjectPaths, switchTasksToDb, workDb,
} from '@parley/core';
import type { TaskExportStep, TaskProject, TaskSwitchResult, TaskSwitchStep, TaskTransfer, TaskTransferProblem } from '@parley/core';
import type { TaskTransitionCheck, TaskTransitionMethodParams, TaskTransitionMethodResults, TaskTransitionState } from '@parley/protocol';
import type { TaskBlocker, TaskGate } from './task-migration.js';

/** Точки остановки для испытаний: `drained` — барьер стоит, помех нет; `resumed` — проект снова открыт. */
export type TaskTransitionStep = 'drained' | TaskSwitchStep | TaskExportStep | 'resumed';
type CheckParams = TaskTransitionMethodParams<'tasks.transition.check'>;
type RunResult = TaskTransitionMethodResults['tasks.transition.run'];
type Mode = TaskTransitionCheck['to'];
type Notice = TaskTransitionCheck['notices'][number];

export interface TaskTransitions {
  get(projectPath: string): Promise<TaskTransitionState>;
  check(params: CheckParams): Promise<TaskTransitionCheck>;
  run(projectId: string, checkId: string): Promise<RunResult>;
  /** Старт хоста, до подписок, эффектов планов и диспетчера: заканчивает или отменяет оборванные переводы. */
  recover(): Promise<void>;
  /** Переводит в базу каждый проект, которому ничего не мешает; остальные остаются в файлах до следующего раза. */
  moveToDb(projectPaths: Iterable<string>): Promise<void>;
}

const NOTICE_CARDS = 200;
const targetOf = (transfer: TaskTransfer): Mode => (transfer.kind === 'import' ? 'db' : 'files');
const receiptOf = (transfer: TaskTransfer): RunResult => {
  const { cards } = transfer.data as { cards: number | unknown[] };
  return { state: 'done', receipt: { id: transfer.id, projectId: transfer.projectId, to: targetOf(transfer), at: transfer.finishedAt!, cards: Array.isArray(cards) ? cards.length : cards } };
};
/** Перевод состоялся, даже если проект потом перевели обратно. */
const finished = ({ kind, state }: TaskTransfer): boolean => (kind === 'import' ? state === 'active' || state === 'returned' : state === 'done');

export function createTaskTransitions({ gate, log, onStep }: {
  gate: Pick<TaskGate, 'admit' | 'barrier' | 'blockers' | 'holdRunning'>;
  log(message: string): void;
  onStep?: (step: TaskTransitionStep) => void | Promise<void>;
}): TaskTransitions {
  const step = async (name: TaskTransitionStep): Promise<void> => { await onStep?.(name); };
  /** Проекты, чей перевод идёт прямо сейчас: их незаконченная запись — не обрыв. */
  const working = new Set<string>();
  /** Почему оборванный перевод не удалось закончить. */
  const stopped = new Map<string, TaskTransferProblem[]>();

  const interrupted = (projectId: string): TaskTransfer | undefined =>
    (working.has(projectId) ? undefined : runningTransfers(workDb()).find((transfer) => transfer.projectId === projectId));
  async function inboxFor(project: TaskProject): Promise<TaskTransitionCheck['inbox']> {
    const inbox = await openTaskProject(workDb(), await ensureBoardInbox());
    return inbox.id === project.id ? null : { projectPath: inbox.path, mode: inbox.mode };
  }

  async function check({ projectPath, to, decisions = {} }: CheckParams): Promise<TaskTransitionCheck> {
    const project = await openTaskProject(workDb(), projectPath);
    const base: TaskTransitionCheck = { projectId: project.id, projectPath: project.path, to, state: 'blocked', checkId: null, cards: null, suggestions: null,
      files: [], notices: [], problems: [], blockers: [], inbox: await inboxFor(project) };
    const broken = interrupted(project.id);
    if (broken) return { ...base, to: targetOf(broken), state: 'interrupted', checkId: broken.id, problems: stopped.get(broken.id) ?? [] };
    if (project.mode === to) return { ...base, state: 'current' };

    const blockers: TaskBlocker[] = await gate.blockers([project.path]);
    try {
      return { ...base, ...(to === 'db' ? await checkImport(project, blockers, decisions) : await checkExport(project, blockers, decisions)) };
    } catch (error) {
      if (!(error instanceof SharedStateError) || error.code !== 'backlog-lock-timeout') throw error;
      return { ...base, blockers: [...blockers, { code: 'lock-busy', projectPath: project.path }] };
    }
  }

  type Found = Partial<TaskTransitionCheck>;
  /** Занятая карточка уже названа среди помех, вместе с проектом. */
  const refused = (problems: TaskTransferProblem[], blockers: TaskBlocker[]): Found =>
    ({ blockers, problems: problems.filter(({ code }) => code !== 'card-busy' || !blockers.some((row) => row.code === 'dispatch-active')) });
  const prepared = (id: string, blockers: TaskBlocker[], tasks: readonly { number: string; title: string; column: keyof Omit<NonNullable<TaskTransitionCheck['cards']>, 'total'> }[],
    notices: [Pick<Notice, 'code' | 'field'>, readonly string[]][]): Found => {
    const cards = { total: tasks.length, backlog: 0, 'in-progress': 0, review: 0, done: 0 };
    for (const { column } of tasks) cards[column] += 1;
    const titles = new Map(tasks.map(({ number, title }) => [number, title]));
    return { blockers, cards, ...(blockers.length > 0 ? {} : { state: 'ready' as const, checkId: id }),
      notices: notices.filter(([, numbers]) => numbers.length > 0).map(([notice, numbers]) =>
        ({ ...notice, total: numbers.length, cards: numbers.slice(0, NOTICE_CARDS).map((number) => ({ number, title: titles.get(number) ?? '' })) })) };
  };

  async function checkImport(project: TaskProject, blockers: TaskBlocker[], { removed = [] }: NonNullable<CheckParams['decisions']>): Promise<Found> {
    let plan = await prepareTaskImport(project.path, { confirmedRemoved: removed });
    if (plan.state === 'blocked') {
      // Номер помнят, а карточки нет ни в одном файле: её удалили мимо Parley. Номер останется занятым.
      const gone = plan.problems.flatMap(({ code, number, path }) => (code === 'card-missing' && path === undefined && number !== undefined ? [number] : []));
      if (gone.length > 0) plan = await prepareTaskImport(project.path, { confirmedRemoved: [...removed, ...gone] });
    }
    if (plan.state === 'active') return { state: 'current' };
    if (plan.state === 'blocked') return refused(plan.problems, blockers);
    const { suggestions } = await sharedProjectPaths(project.path);
    return { ...prepared(plan.importId, blockers, plan.tasks,
      [[{ code: 'number-assigned' }, plan.assigned], [{ code: 'time-unknown' }, plan.unknownTime], [{ code: 'owner-ended' }, plan.ended]]),
    suggestions: plan.pending, files: [suggestions] };
  }

  async function checkExport(project: TaskProject, blockers: TaskBlocker[], { ownerless, replace }: NonNullable<CheckParams['decisions']>): Promise<Found> {
    const plan = await prepareTaskExport(project.path, { ...(ownerless === undefined ? {} : { ownerless }), ...(replace === undefined ? {} : { replace }) });
    if (plan.state === 'files') return { state: 'current' };
    if (plan.state === 'blocked') return refused(plan.problems, blockers);
    if (plan.state === 'running') return { blockers: [...blockers, { code: 'transfer-running', projectPath: project.path }] };
    const fields = new Map<string, string[]>();
    for (const { number, fields: lost } of plan.losses) for (const field of lost) fields.set(field, [...fields.get(field) ?? [], number]);
    const pending = workDb().prepare("SELECT COUNT(*) AS n FROM task_suggestions WHERE project_id = ? AND status = 'pending'").get(project.id)!;
    return { ...prepared(plan.exportId, blockers, readTaskList(workDb(), project.id).tasks, [...fields].map(([field, numbers]) => [{ code: 'field-lost', field }, numbers])),
      suggestions: Number(pending['n']), files: plan.changed, ...(blockers.length > 0 ? {} : { copies: plan.copies }) };
  }

  /** Заканчивает или отменяет оборванный перевод; причина остановки остаётся для окна. */
  async function resume(transfer: TaskTransfer): Promise<void> {
    const { path } = readTaskProject(workDb(), transfer.projectId);
    const finish = async (): Promise<{ state: 'done' | 'cancelled' } | { state: 'blocked'; problems: TaskTransferProblem[] }> => (transfer.kind === 'import' ? recoverTaskSwitch(transfer.id) : runTaskExport(transfer.id));
    const outcome = await gate.barrier([path], finish);
    if (outcome.state === 'done' && outcome.result.state !== 'blocked') stopped.delete(transfer.id);
    else stopped.set(transfer.id, outcome.state === 'done' && outcome.result.state === 'blocked' ? outcome.result.problems : []);
  }

  async function transition(transfer: TaskTransfer, path: string): Promise<boolean> {
    if (transfer.state === 'running') {
      await resume(transfer);
    } else if (transfer.kind === 'import') {
      let result: TaskSwitchResult | undefined;
      const admitted = await gate.admit([path], async ([locked]) => {
        await step('drained');
        result = await switchTasksToDb(locked!, transfer.id, onStep ? { onStep } : {});
      });
      if (admitted.state === 'blocked' || result?.state !== 'done') return false;
    } else {
      const admitted = await gate.barrier([path], async () => {
        await step('drained');
        return runTaskExport(transfer.id, { onStep: step });
      });
      if (admitted.state === 'blocked') return false;
      if (admitted.result.state === 'blocked') stopped.set(transfer.id, admitted.result.problems);
    }
    return finished(readTransfer(workDb(), transfer.id)!);
  }

  const service: TaskTransitions = {
    check,
    async get(projectPath) {
      const project = await openTaskProject(workDb(), projectPath);
      const broken = interrupted(project.id);
      return { projectId: project.id, projectPath: project.path, mode: project.mode,
        interrupted: broken ? { to: targetOf(broken), checkId: broken.id, problems: stopped.get(broken.id) ?? [] } : null,
        // У оборванной выгрузки файлы заменены наполовину самим Parley.
        external: project.mode === 'files' || broken || working.has(project.id) ? [] : await readTaskExternalEdits(workDb(), project.id),
        inbox: await inboxFor(project), returned: Boolean(lastTransfer(workDb(), project.id, 'export', 'done')) };
    },
    async run(projectId, checkId) {
      const { path, mode } = readTaskProject(workDb(), projectId);
      const transfer = readTransfer(workDb(), checkId);
      const known = transfer?.projectId === projectId ? transfer : null;
      if (known && finished(known)) return receiptOf(known);
      const to: Mode = known ? targetOf(known) : mode === 'db' ? 'files' : 'db';
      if (known && !working.has(projectId)) {
        working.add(projectId);
        let done: boolean;
        try { done = await transition(known, path); } finally { working.delete(projectId); }
        if (done) {
          await step('resumed');
          return receiptOf(readTransfer(workDb(), checkId)!);
        }
      }
      return { state: 'refused', check: await check({ projectPath: path, to }) };
    },
    async recover() {
      await gate.holdRunning();
      for (const transfer of runningTransfers(workDb())) {
        await resume(transfer).catch((error: unknown) => {
          stopped.set(transfer.id, []);
          log(`task transition: could not finish an interrupted transfer: ${String(error)}`);
        });
      }
    },
    async moveToDb(projectPaths) {
      for (const projectPath of projectPaths) {
        try {
          if (knownTaskProject(workDb(), projectPath)?.mode === 'db') continue;
          let found = await check({ projectPath, to: 'db' });
          if (found.state === 'ready') {
            const result = await service.run(found.projectId, found.checkId!);
            if (result.state === 'done') continue;
            found = result.check;
          }
          if (found.state === 'current') continue;
          log(`task transition: ${projectPath} stays in files (${found.state}): ${[...found.blockers, ...found.problems].map(({ code }) => code).join(', ')}`);
        } catch (error) {
          log(`task transition: ${projectPath} stays in files: ${String(error)}`);
        }
      }
    },
  };
  return service;
}
