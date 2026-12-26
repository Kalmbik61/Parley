/** Методы задач в базе (спецификация 2026-12-25, §8). Автора, поколение и право записи решает хост, а не запрос. */
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  SharedStateError, TASK_HUMAN, TaskStoreError,
  addGoalDocument, addTaskDocument, addTaskItem, addTaskLink, createCycle, createGoal, createLabel, createTask, createTaskView, finishCycle, isTaskCommandDone,
  markChangedRead, moveGoalDocument, moveTaskDocument, moveTaskItem, noExtras, previewCycleFinish, projectZone, readAttention, readChanged, readCycleReport, readCycles, readGoals,
  relinkGoalDocument, removeCycle, removeGoal, removeGoalDocument, snoozeAttention, startCycle, updateCycle, updateGoal,
  openTaskProject, readLabels, readSubmittedAt, readTask, readRecentAcceptance, readTaskWeeks, measureTaskUsage, type TaskUsage, readTaskDetails, readTaskEvents, readTaskExtras, readTaskList, readTaskMoveStates, readTaskProject,
  readTaskViews, readTransaction, removeLabel, removeTask, removeTaskDocument, removeTaskItem, removeTaskLink, removeTaskView, setColumnLimit, setStallHours, setTaskLabels,
  taskFilesRoot, transferTask, updateLabel, updateTask, updateTaskItem, updateTaskView, updateTasks, withAttachments, workDb,
} from '@parley/core';
import type { AttentionResult, DispatchReason, GoalResult, NewTaskParts, TaskBulkResult, TaskCommand, TaskDocumentKind, TaskMoveSummary, TaskResult } from '@parley/core';
import type { ErrorCode, TaskErrorCode, TaskMethodName, TaskMethodParams, TaskMethodResults } from '@parley/protocol';
import { withTaskDocument, withTaskFiles } from '../backlog/task-attachments.js';
import { requestLocale } from '../context.js';
import { detailFor } from './board-dispatch.js';
import { CARD_READS, writesTasks } from '../backlog/task-access.js';
import type { TasksService } from '../backlog/tasks-service.js';
import type { BoardDispatcher } from '../board/dispatcher.js';
import type { RequestInfo } from '../context.js';
import type { TaskAcceptance } from '@parley/core/task-metrics';
import type { ActivityService } from '../activity/activity-service.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';
import { requireWork } from './board-dispatch.js';

/** У перенесённой из файла карточки событий в журнале ещё нет. */
const UNTOUCHED: TaskMoveSummary = { owner: null, submitted: false, unaccepted: false, analysis: false };

const PAGE_ROWS = 200;
/** Описание — до 64 КиБ, событие правки несёт два: страница ограничена и размером. */
const PAGE_BYTES = 2 * 1024 * 1024;

export type TaskHandlers = { [M in TaskMethodName]: (params: TaskMethodParams<M>, request?: RequestInfo) => Promise<TaskMethodResults[M]> };

const CATEGORIES: Record<TaskErrorCode, ErrorCode> = {
  'task-conflict': 'conflict', 'task-cursor-stale': 'conflict', 'task-project-files': 'conflict', 'task-not-found': 'not_found',
  'task-project-unavailable': 'not_found', 'task-invalid': 'bad_request', 'task-forbidden': 'bad_request',
};
/** Код ошибки задач — в `data.code`; путь, текст карточки и сообщение базы наружу не идут. `owner` — кто держит карточку, null — очередь; `number` — какая карточка отменила весь набор. */
export function taskHostError(error: TaskStoreError): HostError {
  if (error.gone !== undefined) {
    const text = hostText(({ goal: 'undoGoalGone', cycle: 'undoCycleGone', label: 'undoLabelGone' } as const)[error.gone], { number: error.number ?? '' });
    return new HostError(CATEGORIES[error.code], text, { code: error.code, number: error.number, gone: error.gone });
  }
  return refusal(error.code, { ...(error.owner === undefined ? {} : { owner: error.owner }), ...(error.number === undefined ? {} : { number: error.number }) });
}
const refusal = (code: TaskErrorCode, data: Record<string, unknown> = {}): HostError =>
  new HostError(CATEGORIES[code], hostText('backlogFailed'), { code, ...data });

function safe(error: unknown): HostError {
  if (error instanceof HostError) return error;
  if (error instanceof TaskStoreError) return taskHostError(error);
  if (error instanceof SharedStateError) return refusal('task-project-unavailable');
  return new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
}

/**
 * Пропавший файл и ссылка наружу помечаются одинаково: открыть нечего. Копию вложения делает хост, ссылок на её пути нет;
 * лежать она может и в папке прежней задачи — так бывает после переноса в другой проект.
 */
function missingFile(kind: TaskDocumentKind, projectPath: string, file: string): boolean {
  const root = kind === 'project' ? projectPath : taskFilesRoot();
  try {
    const real = realpathSync(path.resolve(root, file));
    const relative = path.relative(realpathSync(root), real);
    const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    return !statSync(real).isFile() || outside || (kind === 'attachment' && relative !== path.relative(root, file));
  } catch {
    return true;
  }
}

/** Поле есть только у принятых на этой неделе. */
const accepted = (history: ReadonlyMap<string, TaskAcceptance>, taskId: string): { acceptance?: TaskAcceptance } => {
  const acceptance = history.get(taskId);
  return acceptance === undefined ? {} : { acceptance };
};

/** Начало списка, которое влезает в страницу; хотя бы одна строка. */
function page<T>(rows: readonly T[]): T[] {
  let bytes = 0;
  const end = rows.slice(0, PAGE_ROWS).findIndex((row, index) => (bytes += Buffer.byteLength(JSON.stringify(row), 'utf8')) > PAGE_BYTES && index > 0);
  return rows.slice(0, end === -1 ? PAGE_ROWS : end);
}

/** Проект, чьи карточки в базе; в файлах прежние строки таблиц устарели, и показывать их нельзя. */
export function storedProject(projectId: string) {
  const project = readTaskProject(workDb(), projectId);
  if (project.mode !== 'db') throw new TaskStoreError('task-project-files');
  return project;
}

export function createTaskHandlers(service?: TasksService, dispatcher?: Pick<BoardDispatcher, 'cardChanged' | 'createTask' | 'moveTask' | 'moveTasks' | 'undoMove' | 'undoMoves'>,
  activity?: Pick<ActivityService, 'usageResolver'>): TaskHandlers {
  /** Расход читает логи провайдеров: одновременные запросы одного проекта склеиваются в один расчёт. */
  const measuring = new Map<string, Promise<TaskUsage[]>>();
  const usageOf = (projectId: string): Promise<TaskUsage[]> => {
    if (activity === undefined) return Promise.resolve([]);
    const running = measuring.get(projectId) ?? measureTaskUsage(workDb(), projectId, activity.usageResolver()).finally(() => measuring.delete(projectId));
    measuring.set(projectId, running);
    return running;
  };
  const command = ({ projectId, commandId }: { projectId: string; commandId: string }): TaskCommand =>
    ({ projectId, commandId, actor: TASK_HUMAN, generation: readTaskProject(workDb(), projectId).generation });
  /**
   * Время сдачи читается из всего журнала, а страницы списка стоят на одной его позиции. Номер события растёт с каждой
   * записью, поэтому читаем один раз на позицию. Только внутри чтения: откаченная запись сюда не попадает.
   */
  const submissions = new Map<string, { seq: number; found: Map<string, string> }>();
  const submittedAt = (projectId: string, seq: number): Map<string, string> => {
    const known = submissions.get(projectId);
    if (known?.seq === seq) return known.found;
    const found = readSubmittedAt(workDb(), projectId);
    submissions.set(projectId, { seq, found });
    return found;
  };
  const card = ({ projectId, seq, task }: TaskResult): TaskMethodResults['tasks.get'] =>
    ({ projectId, seq, task: {
      ...task, submittedAt: readSubmittedAt(workDb(), projectId, task.id).get(task.id) ?? null,
      ...accepted(readRecentAcceptance(workDb(), projectId, [task]), task.id), execution: readTaskMoveStates(workDb(), projectId).get(task.id) ?? UNTOUCHED,
      ...(readTaskExtras(workDb(), projectId).get(task.id) ?? noExtras()),
    } });
  const bulk = ({ projectId, seq, tasks }: TaskBulkResult): TaskMethodResults['tasks.bulk'] =>
    ({ projectId, seq, tasks: tasks.map(({ id, version }) => ({ id, version })) });
  /** Цели с пометкой пропавших файлов: так отвечают чтение и каждая правка. */
  const goals = ({ projectId, seq, goals: list }: GoalResult): TaskMethodResults['tasks.goals'] => {
    const { path: root } = readTaskProject(workDb(), projectId);
    return { projectId, seq, goals: list.map((goal) => ({ ...goal,
      documents: goal.documents.map((document) => ({ ...document, kind: 'project' as const, missing: missingFile('project', root, document.path) })) })) };
  };
  /** Причину остановки переводит хост; ключ каталога наружу не уходит. */
  const needs = ({ projectId, seq, items }: AttentionResult, request: RequestInfo | undefined): TaskMethodResults['tasks.needs'] => ({ projectId, seq,
    items: items.map(({ textKey, ...item }) => (!item.cause.startsWith('stop:') ? item : { ...item,
      text: detailFor({ detail: item.text ?? '', detailText: textKey, reason: item.reason as DispatchReason | null }, request && requestLocale(request)) || null })) });
  const watch = (request: RequestInfo | undefined): { service: TasksService; request: RequestInfo } => {
    if (!service || !request) throw new HostError('internal', hostText('backlogWatchUnavailable'), { code: 'backlog-watch-unavailable' });
    return { service, request };
  };

  const handlers: TaskHandlers = {
    'tasks.list': async ({ projectPath, cursor }) => {
      const { id } = await openTaskProject(workDb(), projectPath);
      return readTransaction(workDb(), () => {
        const { generation, seq } = storedProject(id);
        // Курсор — место в списке на одной позиции журнала: после любого изменения место уже не то.
        const position = `${id}:${generation}:${seq}:`;
        const offset = cursor === undefined ? 0 : Number(/:(\d{1,9})$/.exec(cursor)?.[1] ?? NaN);
        if (Number.isNaN(offset)) throw new TaskStoreError('task-invalid');
        if (cursor !== undefined && cursor !== `${position}${offset}`) throw refusal('task-cursor-stale');
        const { tasks, orderVersions } = readTaskList(workDb(), id);
        const submitted = submittedAt(id, seq);
        const states = readTaskMoveStates(workDb(), id);
        const extras = readTaskExtras(workDb(), id);
        const shown = tasks.slice(offset, offset + PAGE_ROWS);
        const history = readRecentAcceptance(workDb(), id, shown);
        const rows = page(shown
          .map((task) => ({ ...task, submittedAt: submitted.get(task.id) ?? null, ...accepted(history, task.id), execution: states.get(task.id) ?? UNTOUCHED, ...(extras.get(task.id) ?? noExtras()) })));
        const end = offset + rows.length;
        return { projectId: id, seq, tasks: rows, orderVersions, nextCursor: end < tasks.length ? `${position}${end}` : null };
      });
    },
    'tasks.get': async ({ projectId, taskId }) => readTransaction(workDb(), () => {
      const { seq } = storedProject(projectId);
      const task = readTask(workDb(), projectId, taskId);
      if (!task) throw new TaskStoreError('task-not-found');
      return card({ projectId, seq, task });
    }),
    'tasks.overview': async ({ projectId }) => {
      storedProject(projectId);
      const usage = await usageOf(projectId);
      return readTransaction(workDb(), () => ({ projectId, seq: storedProject(projectId).seq, timeZone: projectZone(workDb(), projectId),
        stallHours: readTaskViews(workDb(), projectId).stallHours, weeks: readTaskWeeks(workDb(), projectId), usage }));
    },
    'tasks.history': async ({ projectId, taskId, after }) => readTransaction(workDb(), () => {
      readTaskProject(workDb(), projectId);
      const rows = readTaskEvents(workDb(), projectId, { taskId, after, limit: PAGE_ROWS + 1 });
      const events = page(rows);
      return { projectId, events, nextAfter: events.length < rows.length ? events.at(-1)!.seq : null };
    }),
    'tasks.subscribe': async ({ projectId }, request) => {
      const ready = watch(request);
      ready.service.subscribe(projectId, ready.request.client);
      return { ok: true };
    },
    'tasks.unsubscribe': async ({ projectId }, request) => {
      const ready = watch(request);
      ready.service.unsubscribe(projectId, ready.request.client.id);
      return { ok: true };
    },
    'tasks.create': async ({ projectId, commandId, attachments = [], agent, ...fields }) => {
      const by = command({ projectId, commandId });
      // Повтор выполненной команды отвечает прежним, даже если работу уже убрали в архив.
      if (agent !== undefined && !isTaskCommandDone(workDb(), by)) await requireWork(readTaskProject(workDb(), projectId).path, agent);
      const create = (parts: NewTaskParts = {}, description = fields.description): Promise<TaskResult> => {
        const input = { ...fields, description };
        if (agent === undefined) return createTask(workDb(), by, input, parts);
        if (!dispatcher) throw new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
        return dispatcher.createTask(by, input, agent, parts);
      };
      if (attachments.length === 0) return card(await create());
      if (attachments.some((file) => !path.isAbsolute(file.path))) throw new TaskStoreError('task-invalid');
      return card(await withTaskFiles(workDb(), by, attachments, (id, files) => create({ id, input: { attachments } }, withAttachments(fields.description ?? '', files))));
    },
    'tasks.update': async ({ projectId, commandId, taskId, version, patch: { title, ...fields } }) => {
      const result = card(await updateTask(workDb(), command({ projectId, commandId }), { taskId, version }, { ...fields, ...(title === undefined ? {} : { title }) }));
      // Карточка могла ждать запуска: диспетчер сверяет её, как и после прежней правки.
      dispatcher?.cardChanged(readTaskProject(workDb(), projectId).path, result.task.number);
      return result;
    },
    'tasks.remove': async ({ projectId, commandId, taskId, version }) => {
      const result = await removeTask(workDb(), command({ projectId, commandId }), { taskId, version });
      return { projectId, seq: result.seq };
    },
    'tasks.details': async ({ projectId, taskId }) => readTransaction(workDb(), () => {
      const { seq, path: root } = storedProject(projectId);
      if (!readTask(workDb(), projectId, taskId)) throw new TaskStoreError('task-not-found');
      const { documents, ...details } = readTaskDetails(workDb(), taskId);
      return { projectId, seq, ...details,
        documents: documents.map((document) => ({ ...document, missing: missingFile(document.kind, root, document.path) })) };
    }),
    'tasks.item.add': async ({ projectId, commandId, taskId, version, text }) =>
      card(await addTaskItem(workDb(), command({ projectId, commandId }), { taskId, version }, text)),
    'tasks.item.update': async ({ projectId, commandId, taskId, version, itemId, text, done }) =>
      card(await updateTaskItem(workDb(), command({ projectId, commandId }), { taskId, version }, itemId, { text, done })),
    'tasks.item.move': async ({ projectId, commandId, taskId, version, itemId, afterItemId }) =>
      card(await moveTaskItem(workDb(), command({ projectId, commandId }), { taskId, version }, itemId, afterItemId)),
    'tasks.item.remove': async ({ projectId, commandId, taskId, version, itemId }) =>
      card(await removeTaskItem(workDb(), command({ projectId, commandId }), { taskId, version }, itemId)),
    'tasks.link.add': async ({ projectId, commandId, taskId, version, otherTaskId, kind }) =>
      card(await addTaskLink(workDb(), command({ projectId, commandId }), { taskId, version }, otherTaskId, kind)),
    'tasks.link.remove': async ({ projectId, commandId, taskId, version, otherTaskId, kind }) =>
      card(await removeTaskLink(workDb(), command({ projectId, commandId }), { taskId, version }, otherTaskId, kind)),
    'tasks.document.add': async ({ projectId, commandId, taskId, version, kind, path: source, label }) => {
      const by = command({ projectId, commandId });
      const add = (file: string): Promise<TaskResult> => addTaskDocument(workDb(), by, { taskId, version }, { kind, source: file, label });
      if (kind === 'project') return card(await add(source));
      if (!path.isAbsolute(source)) throw new TaskStoreError('task-invalid');
      return card(await withTaskDocument(workDb(), by, taskId, source, add));
    },
    'tasks.document.move': async ({ projectId, commandId, taskId, version, documentId, afterDocumentId }) =>
      card(await moveTaskDocument(workDb(), command({ projectId, commandId }), { taskId, version }, documentId, afterDocumentId)),
    'tasks.document.remove': async ({ projectId, commandId, taskId, version, documentId }) =>
      card(await removeTaskDocument(workDb(), command({ projectId, commandId }), { taskId, version }, documentId)),
    'tasks.labels': async ({ projectId }) => readTransaction(workDb(), () => {
      const { seq } = storedProject(projectId);
      return { projectId, seq, labels: readLabels(workDb(), projectId) };
    }),
    'tasks.label.create': async ({ projectId, commandId, name, color }) => createLabel(workDb(), command({ projectId, commandId }), { name, color }),
    'tasks.label.update': async ({ projectId, commandId, labelId, version, name, color }) =>
      updateLabel(workDb(), command({ projectId, commandId }), { labelId, version }, { name, color }),
    'tasks.label.remove': async ({ projectId, commandId, labelId, version }) => removeLabel(workDb(), command({ projectId, commandId }), { labelId, version }),
    'tasks.labels.set': async ({ projectId, commandId, taskId, version, labelIds }) =>
      card(await setTaskLabels(workDb(), command({ projectId, commandId }), { taskId, version }, labelIds)),
    'tasks.move': async ({ projectId, commandId, ...move }) => {
      // Переносом занят диспетчер: он останавливает запуск, рассылает письма и ставит правило колонки.
      if (!dispatcher) throw new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
      return card(await dispatcher.moveTask({ projectId, commandId, generation: readTaskProject(workDb(), projectId).generation, ...move }));
    },
    'tasks.undoMove': async ({ projectId, commandId, moveCommandId }) => {
      if (!dispatcher) throw new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
      return card(await dispatcher.undoMove({ projectId, commandId, generation: readTaskProject(workDb(), projectId).generation, moveCommandId }));
    },
    'tasks.bulk': async ({ projectId, commandId, tasks, patch, move }) => {
      const by = command({ projectId, commandId });
      if (patch) {
        const result = await updateTasks(workDb(), by, tasks, patch);
        const { path: projectPath } = readTaskProject(workDb(), projectId);
        for (const { number } of result.tasks) dispatcher?.cardChanged(projectPath, number);
        return bulk(result);
      }
      if (!dispatcher || !move) throw new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
      return bulk(await dispatcher.moveTasks(by, tasks, move));
    },
    'tasks.undoBulk': async ({ projectId, commandId, moveCommandId }) => {
      if (!dispatcher) throw new HostError('internal', hostText('backlogFailed'), { code: 'backlog-operation-failed' });
      return bulk(await dispatcher.undoMoves(command({ projectId, commandId }), moveCommandId));
    },
    'tasks.views': async ({ projectId }) => readTransaction(workDb(), () => {
      const { seq } = storedProject(projectId);
      return { projectId, seq, ...readTaskViews(workDb(), projectId) };
    }),
    'tasks.view.create': async ({ projectId, commandId, name, settings }) => createTaskView(workDb(), command({ projectId, commandId }), { name, settings }),
    'tasks.view.update': async ({ projectId, commandId, viewId, version, name, settings }) =>
      updateTaskView(workDb(), command({ projectId, commandId }), { viewId, version }, { name, settings }),
    'tasks.view.remove': async ({ projectId, commandId, viewId, version }) => removeTaskView(workDb(), command({ projectId, commandId }), { viewId, version }),
    'tasks.column.limit': async ({ projectId, commandId, column, limit, previous }) =>
      setColumnLimit(workDb(), command({ projectId, commandId }), column, { limit, previous }),
    'tasks.settings': async ({ projectId, commandId, stallHours, previous }) => setStallHours(workDb(), command({ projectId, commandId }), { stallHours, previous }),
    'tasks.needs': async ({ projectId }, request) => needs(readTransaction(workDb(), () => {
      storedProject(projectId);
      return readAttention(workDb(), projectId);
    }), request),
    'tasks.needs.snooze': async ({ projectId, commandId, ...what }, request) => needs(await snoozeAttention(workDb(), command({ projectId, commandId }), what), request),
    'tasks.updates': async ({ projectId }) => readTransaction(workDb(), () => {
      storedProject(projectId);
      return readChanged(workDb(), projectId);
    }),
    'tasks.updates.read': async ({ projectId, commandId, ...what }) => markChangedRead(workDb(), command({ projectId, commandId }), what),
    'tasks.goals': async ({ projectId }) => readTransaction(workDb(), () => {
      const { seq } = storedProject(projectId);
      return goals({ projectId, seq, goals: readGoals(workDb(), projectId) });
    }),
    'tasks.goal.create': async ({ projectId, commandId, ...fields }) => goals(await createGoal(workDb(), command({ projectId, commandId }), fields)),
    'tasks.goal.update': async ({ projectId, commandId, goalId, version, ...patch }) =>
      goals(await updateGoal(workDb(), command({ projectId, commandId }), { goalId, version }, patch)),
    'tasks.goal.remove': async ({ projectId, commandId, goalId, version }) => goals(await removeGoal(workDb(), command({ projectId, commandId }), { goalId, version })),
    'tasks.goal.document.add': async ({ projectId, commandId, goalId, version, path: source, label }) =>
      goals(await addGoalDocument(workDb(), command({ projectId, commandId }), { goalId, version }, { source, label })),
    'tasks.goal.document.relink': async ({ projectId, commandId, goalId, version, documentId, path: source }) =>
      goals(await relinkGoalDocument(workDb(), command({ projectId, commandId }), { goalId, version }, documentId, source)),
    'tasks.goal.document.move': async ({ projectId, commandId, goalId, version, documentId, afterDocumentId }) =>
      goals(await moveGoalDocument(workDb(), command({ projectId, commandId }), { goalId, version }, documentId, afterDocumentId)),
    'tasks.goal.document.remove': async ({ projectId, commandId, goalId, version, documentId }) =>
      goals(await removeGoalDocument(workDb(), command({ projectId, commandId }), { goalId, version }, documentId)),
    'tasks.cycles': async ({ projectId }) => readTransaction(workDb(), () => {
      const { seq } = storedProject(projectId);
      return { projectId, seq, cycles: readCycles(workDb(), projectId) };
    }),
    'tasks.cycle.create': async ({ projectId, commandId, ...fields }) => createCycle(workDb(), command({ projectId, commandId }), fields),
    'tasks.cycle.update': async ({ projectId, commandId, cycleId, version, ...patch }) => updateCycle(workDb(), command({ projectId, commandId }), { cycleId, version }, patch),
    'tasks.cycle.remove': async ({ projectId, commandId, cycleId, version }) => removeCycle(workDb(), command({ projectId, commandId }), { cycleId, version }),
    // Ни диспетчера, ни правил колонок: задачи остаются на своих местах, исполнители работают дальше.
    'tasks.cycle.start': async ({ projectId, commandId, cycleId, version }) => startCycle(workDb(), command({ projectId, commandId }), { cycleId, version }),
    'tasks.cycle.preview': async ({ projectId, cycleId }) => readTransaction(workDb(), () => {
      storedProject(projectId);
      return previewCycleFinish(workDb(), projectId, cycleId);
    }),
    'tasks.cycle.finish': async ({ projectId, commandId, ...finish }) => finishCycle(workDb(), command({ projectId, commandId }), finish),
    'tasks.cycle.report': async ({ projectId, cycleId }) => readTransaction(workDb(), () => {
      storedProject(projectId);
      return readCycleReport(workDb(), projectId, cycleId);
    }),
    'tasks.transfer': async ({ projectId, commandId, taskId, version, toProjectId }) => card(await transferTask(workDb(), command({ projectId, commandId }),
      { taskId, version }, { projectId: toProjectId, generation: readTaskProject(workDb(), toProjectId).generation })),
  };
  return guardTaskHandlers(handlers);
}

/** Общая граница методов `tasks.*`: право записи и безопасные ошибки. */
export function guardTaskHandlers<T extends object>(handlers: T): T {
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, async (params: never, request?: RequestInfo) => {
    // До обработчика: он подписывает запись именем человека. Новый метод вне списка чтения закрыт сразу.
    if (!CARD_READS.has(method) && !writesTasks(request)) throw refusal('task-forbidden');
    try { return await (handler as (params: never, request?: RequestInfo) => Promise<unknown>)(params, request); } catch (error) { throw safe(error); }
  }])) as T;
}
