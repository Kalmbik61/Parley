/**
 * Локальные методы задач в базе (спецификация 2026-12-25, §8). Отдельно от `backlog.*`: прежние строгие схемы не
 * расширяются. Автора, поколение, `taken` и колонку новой задачи клиент не задаёт — их решает хост.
 * В `METHODS` каждый попадает вместе с обработчиком: `hello` объявляет все имена оттуда.
 */
import { z } from 'zod';
import { FLOW_STAGE_NAMES } from './task-flow.js';
import type { CycleFinishResult, CyclePreview, CycleReportResult, CycleResult, Task, TaskCloseKind, TaskColumnLimits, TaskEventKind, TaskMoveRequirement, TaskMoveSummary, TaskPriority, TaskStoreErrorCode, TaskUsage, TaskView } from '@parley/core';
import { backlogState } from './backlog.js';

/**
 * В ответе хоста на `hello` — методы `tasks.*` есть. В `hello` окна — оно ведёт карточки ими: для проекта в базе такому
 * окну доступны взятие и предложения `backlog.*`, остальным окнам — только чтение.
 */
export const FLOW_TASKS_FEATURE = 'flowTasksV1';

const projectPath = z.string().min(1).max(32768);
const id = z.string().min(1).max(128);
const number = z.string().regex(/^b-\d{3,}$/).max(512);
const workId = z.string().regex(/^w-\d+$/).max(128);
const iso = z.string().max(128);
const version = z.int().min(1);
const seq = z.int().min(0);
const text = z.string().max(1024 * 1024);
const title = z.string().min(1).max(4096).refine(value => value.trim() !== '' && !/[\r\n]/.test(value) && !value.includes('\0'));
const description = z.string().max(65536).refine(value => !value.includes('\0'));
const cursor = z.string().min(1).max(512);

export const taskPriority = z.enum(['urgent', 'high', 'medium', 'low', 'none']);
export const taskCloseKind = z.enum(['accepted', 'unaccepted', 'manual', 'analysis']);
export const taskEventKind = z.enum([
  'created', 'column', 'assigned', 'submitted', 'closed', 'cycle-entered', 'cycle-left', 'attempt-started', 'attempt-ended',
  'updated', 'removed',
]);
export const taskErrorCode = z.enum([
  'task-conflict', 'task-not-found', 'task-invalid', 'task-forbidden', 'task-project-files', 'task-project-unavailable',
  'task-cursor-stale',
]);
export type TaskErrorCode = z.infer<typeof taskErrorCode>;

/**
 * Файл, выбранный для новой задачи. `path` — настоящий путь (`fs.realpath`), `size` и `mtimeMs` — из `fs.stat` в момент выбора:
 * хост копирует только тот файл, который видел человек.
 */
export const taskAttachment = z.strictObject({ path: projectPath.refine(value => !value.includes('\0')), size: z.int().min(0), mtimeMs: z.number() });
export type TaskAttachment = z.infer<typeof taskAttachment>;
/** Почему файл не приложен: `data.code` ошибки, рядом `data.file` — его `path` из запроса. */
export const taskFileErrorCode = z.enum(['task-file-changed', 'task-file-unreadable', 'task-file-too-large']);
export type TaskFileErrorCode = z.infer<typeof taskFileErrorCode>;

/** Чтение сохраняет более длинный и необычный рукописный текст; границы нового ввода — в командах. */
export const taskCard = z.strictObject({
  id, projectId: id, number, title: text, description: text, section: text.nullable(), author: text.nullable(),
  workId: workId.nullable(), dueDate: z.string().max(32).nullable(), priority: taskPriority, column: backlogState,
  position: z.int(), goalId: id.nullable(), cycleId: id.nullable(), cycleEnteredAt: iso.nullable(),
  criteriaVersion: version, lastWorkAt: iso.nullable(),
  closed: z.strictObject({ at: iso, kind: taskCloseKind }).nullable(),
  archivedAt: iso.nullable(), version, createdAt: iso.nullable(), updatedAt: iso,
  /** Последняя сдача в Review, из журнала (`readSubmittedAt`); null — не сдана или время неизвестно. */
  submittedAt: iso.nullable(),
  /** История решений из журнала (`readTaskAcceptance`); нет поля — хост старый. */
  acceptance: z.strictObject({ returned: z.boolean(), reopened: z.boolean(), complete: z.boolean() }).optional(),
  /** Из чего окно считает последствия переноса, как и хост (`readTaskMoveStates`). */
  execution: z.strictObject({
    /** `ref: null` — запуск ещё в очереди. `exclusive` — запуск выделен под карточку. */
    owner: z.strictObject({ runId: id, ref: text.nullable(), exclusive: z.boolean() }).nullable(),
    submitted: z.boolean(), unaccepted: z.boolean(), analysis: z.boolean(),
    /** Чем занята команда, в том числе когда её запуск закрыт; нет поля — команда задачу не вела или ещё читает запрос. */
    route: z.enum(['change', 'analysis', 'analysis-change']).optional(),
    /** Команда агентов на карточке; нет поля — её ведёт не команда (или хост старый). */
    flow: z.strictObject({
      runId: id, state: z.enum(['working', 'waiting', 'paused', 'stopping', 'review', 'released']), round: z.int().min(1),
      stage: z.enum(FLOW_STAGE_NAMES).nullable(),
      waitReason: z.enum(['question', 'permission', 'limit', 'not-submitted', 'criterion', 'rework', 'setup', 'capture', 'draft', 'unknown', 'interrupted']).nullable(),
      queue: z.int().min(1).nullable(), branchSha: text.nullable(),
    }).optional(),
    /** Команду остановили: запуск закрыт, карточка в Backlog, его можно продолжить. */
    stopped: z.strictObject({ runId: z.string() }).optional(),
    proposal: z.strictObject({ state: z.enum(['parsing', 'ready', 'failed']), version, asks: z.literal(true).optional(), reason: z.string().max(512).optional() }).optional(),
  }),
  /** Метки карточки в порядке имён; сами метки — `tasks.labels`. */
  labelIds: z.array(id),
  /** Подзадачи: сделано и всего; у карточки без них `total: 0`. */
  items: z.strictObject({ done: seq, total: seq }),
  /** Номера ещё не закрытых задач, которые держат эту. Перенос этим не запрещён. */
  blockedBy: z.array(number),
});
const linkKind = z.enum(['blocks', 'blocked-by', 'related']);
const documentKind = z.enum(['project', 'attachment']);
const itemText = z.string().min(1).max(4096).refine(value => value.trim() !== '' && !/[\r\n\0]/.test(value));
/** Открытая карточка сверх полей списка. */
export const taskDetailsResult = z.strictObject({
  projectId: id, seq,
  items: z.array(z.strictObject({ id, text: z.string().max(4096), done: z.boolean() })),
  /** Глазами этой карточки: `blocks` — она держит ту. */
  links: z.array(z.strictObject({ taskId: id, number, title: text, column: backlogState, kind: linkKind })),
  /** `path` у `project` — внутри проекта, у `attachment` — полный. `missing` — файла на месте нет. */
  documents: z.array(z.strictObject({ id, kind: documentKind, path: text, label: z.string().max(256).nullable(), missing: z.boolean() })),
});
const labelName = z.string().min(1).max(64).refine(value => value.trim() !== '' && !/[\r\n\0]/.test(value));
const labelColor = z.enum(['clay', 'olive', 'slate', 'plum', 'ochre', 'teal']);
export const taskLabel = z.strictObject({ id, name: z.string().max(256), color: z.string().max(16), version });
export const taskLabelsResult = z.strictObject({ projectId: id, seq, labels: z.array(taskLabel) });
/** Версия порядка каждой колонки. */
export const taskOrderVersions = z.strictObject({ backlog: seq, 'in-progress': seq, review: seq, done: seq });
export const taskEvent = z.strictObject({
  seq: z.int().min(1), at: iso, actor: id, kind: taskEventKind, taskId: id.nullable(),
  fromColumn: backlogState.nullable(), toColumn: backlogState.nullable(), cycleId: id.nullable(),
  runId: id.nullable(), round: z.int().nullable(), attemptId: id.nullable(),
  data: z.record(z.string(), z.unknown()).nullable(),
});
export type TaskEventView = z.infer<typeof taskEvent>;

/** Страницы списка читаются на одной позиции журнала `seq`; журнал ушёл вперёд — `task-cursor-stale`, читать сначала. */
export const taskListResult = z.strictObject({
  projectId: id, seq, tasks: z.array(taskCard).max(200), orderVersions: taskOrderVersions, nextCursor: cursor.nullable(),
});
export const taskGetResult = z.strictObject({ projectId: id, seq, task: taskCard });
export const taskHistoryResult = z.strictObject({ projectId: id, events: z.array(taskEvent).max(200), nextAfter: seq.nullable() });
/** Карточек целиком здесь нет: окно узнаёт о них из `tasks.changed`, как о любой чужой правке. */
export const taskBulkResult = z.strictObject({ projectId: id, seq, tasks: z.array(z.strictObject({ id, version })).max(200) });
export const taskRemoveResult = z.strictObject({ projectId: id, seq });
const viewName = z.string().min(1).max(64).refine(value => value.trim() !== '' && !/[\r\n\0]/.test(value));
/**
 * Что помнит сохранённый вид. `fields` — состав карточки, поле → показывать ли: новое поле схему не меняет, неизвестное окно
 * пропускает. `labelIds` может назвать удалённую метку: такой фильтр окно показывает недоступным.
 */
export const taskViewSettings = z.strictObject({
  layout: z.enum(['board', 'table']), rows: z.enum(['none', 'priority', 'goal', 'cycle']), sort: z.enum(['manual', 'priority', 'due']),
  fields: z.record(z.string().min(1).max(64), z.boolean()).refine(value => Object.keys(value).length <= 64),
  filters: z.strictObject({
    priorities: z.array(taskPriority).max(5), labelIds: z.array(id).max(64), who: z.string().min(1).max(512).nullable(), query: z.string().max(1024),
    goalId: id.nullable().optional(), cycleId: id.nullable().optional(),
  }),
});
export const taskView = z.strictObject({ id, name: z.string().max(256), version, settings: taskViewSettings });
/** Мягкий лимит: переносу не мешает, окно только предупреждает. null — лимита нет. */
export const taskColumnLimit = z.int().min(1).max(9999).nullable();
export const taskColumnLimits = z.strictObject({ backlog: taskColumnLimit, 'in-progress': taskColumnLimit, review: taskColumnLimit, done: taskColumnLimit });
/** Виды в порядке создания и лимиты всех колонок: так отвечают и чтение, и каждая правка. */
/** Настройки Flow проекта (план 2026-12-24, §7.8). `null` — по умолчанию: ведёт и выбирает Оркестратор, вендоры все. */
export const taskFlowSettings = z.strictObject({
  lead: z.string().min(1).max(128).nullable(), provider: z.string().min(1).max(128).nullable(), model: z.string().min(1).max(256).nullable(),
  vendors: z.array(z.string().min(1).max(128)).min(1).max(100).nullable(), checkBeforeStart: z.boolean(), approvePlan: z.boolean(), discussBeforePlan: z.boolean(),
});
export const taskViewsResult = z.strictObject({ projectId: id, seq, views: z.array(taskView).max(100), limits: taskColumnLimits, stallHours: z.int().min(1).max(720), flow: taskFlowSettings.optional() });
export const tasksChanged = z.strictObject({ projectId: id, seq });
export const goalAssessment = z.enum(['reached', 'not-reached']);
export const taskGoal = z.strictObject({
  id, name: z.string().max(256), result: z.string().max(4096), startDate: iso, dueDate: iso, assessment: goalAssessment.nullable(), version,
  /** `missing` — файла нет или ссылка стала вести наружу. */
  documents: z.array(z.strictObject({ id, kind: z.literal('project'), label: z.string().max(256).nullable(), path: z.string().max(32768), missing: z.boolean() })).max(100),
});
export const taskAttentionKind = z.enum(['question', 'proposal', 'stop', 'result', 'findings', 'due']);
/** Причина внимания. `cause` называет её в отсрочке; `owner` — `taken` исполнителя, имя по нему находит окно. */
export const taskAttentionItem = z.strictObject({
  cause: z.string().max(512), kind: taskAttentionKind, taskId: id, number, title: text, version, owner: text.nullable(), at: iso.nullable(),
  reason: text.nullable(), text: text.nullable(), options: z.array(text).max(8), approval: z.boolean().optional(), attemptId: id.nullable(), dueDate: iso.nullable(), snoozedUntil: iso.nullable(),
});
/** По одной неотложенной причине на задачу, в порядке строк, и все отложенные. */
export const taskNeedsResult = z.strictObject({ projectId: id, seq, items: z.array(taskAttentionItem).max(2000) });
/** «Изменилось»: по строке на задачу с её новыми чужими событиями, свежие выше. */
export const taskUpdatesResult = z.strictObject({ projectId: id, seq, rows: z.array(z.strictObject({ taskId: id, number, title: text, events: z.array(taskEvent).max(20) })).max(100), more: z.int().min(0) });
/** Все цели проекта: так отвечают и чтение, и каждая правка. */
export const taskGoalsResult = z.strictObject({ projectId: id, seq, goals: z.array(taskGoal).max(500) });

const dueDate = z.iso.date();
export const taskCycle = z.strictObject({
  id, projectId: id, name: z.string().max(256), purpose: z.string().max(4096), goalId: id.nullable(), startDate: dueDate, endDate: dueDate,
  state: z.enum(['planned', 'active', 'closed']), startedAt: iso.nullable(), finishedAt: iso.nullable(),
  startedSeq: seq.nullable(), finishedSeq: seq.nullable(), version, createdAt: iso, updatedAt: iso,
});
export const taskCycleResult = z.strictObject({ projectId: id, seq, cycle: taskCycle });
/** Все циклы проекта: так отвечают и чтение, и правка запланированного. */
export const taskCyclesResult = z.strictObject({ projectId: id, seq, cycles: z.array(taskCycle).max(500) });
/** `next` — следующий цикл после завершения: запланированный или уже идущий. */
export const taskCycleFinishResult = z.strictObject({ projectId: id, seq, cycle: taskCycle, next: taskCycle.nullable() });
export const taskCyclePreviewResult = z.strictObject({
  projectId: id, seq, cycle: taskCycle,
  /** `owner` — кто над задачей работает: завершение цикла его не остановит. */
  tasks: z.array(z.strictObject({ taskId: id, number, title: text, column: backlogState, version, owner: taskCard.shape.execution.shape.owner })),
  planned: z.array(taskCycle),
});
const cyclePoint = { scope: seq, done: seq };
export const taskCycleReportResult = z.strictObject({
  projectId: id, seq, cycle: taskCycle,
  /** У завершённого цикла — снимок, который больше не меняется. */
  report: z.strictObject({
    at: iso, startDate: dueDate, endDate: dueDate, timeZone: z.string().max(128),
    totals: z.strictObject({
      total: seq, done: seq, closed: z.strictObject({ accepted: seq, unaccepted: seq, manual: seq, analysis: seq }), moved: seq, noCycle: seq, added: seq, left: seq,
    }),
    /** Утро каждого дня; `end` — момент `at`. */
    days: z.array(z.strictObject({ day: dueDate, ...cyclePoint })), end: z.strictObject(cyclePoint),
    /** `false` — в журнале пропуск: итоги верны, дневная история неполная. */
    complete: z.boolean(),
    tasks: z.array(z.strictObject({
      taskId: id, number: z.string().max(512), title: text, column: backlogState, closedKind: taskCloseKind.nullable(), enteredAt: iso.nullable(), added: z.boolean(),
      outcome: z.enum(['member', 'done', 'moved', 'no-cycle', 'left']), targetCycleId: id.nullable(), leftAt: dueDate.nullable(),
    })),
  }),
});

const cycleName = z.string().min(1).max(256).refine(value => value.trim() !== '' && !/[\r\n\0]/.test(value));
const cycleFields = z.strictObject({
  name: cycleName, purpose: z.string().max(4096).refine(value => !value.includes('\0')).optional(), goalId: id.nullable().optional(), startDate: dueDate, endDate: dueDate,
}).refine(value => value.endDate >= value.startDate);
const sortable = {
  section: title.nullable().optional(), priority: taskPriority.optional(),
  dueDate: dueDate.nullable().optional(), workId: workId.nullable().optional(),
  /** Цель и цикл своего проекта; завершённый цикл новых задач не принимает. */
  goalId: id.nullable().optional(), cycleId: id.nullable().optional(),
};
const bulkLabels = z.array(id).min(1).max(50).optional();
const editable = { description: description.optional(), ...sortable };
const command = { projectId: id, commandId: id };
const change = { ...command, taskId: id, version };

const run = z.strictObject({ id, owner: text.nullable() }).nullable().optional();

export const taskMoveRequirement = z.enum(['confirm', 'stop-run', 'withdraw', 'accept', 'return-note', 'start-proposal', 'start-rule']);
export const taskMethodSchemas = {
  'tasks.list': z.strictObject({ projectPath, cursor: cursor.optional() }),
  'tasks.get': z.strictObject({ projectId: id, taskId: id }),
  /** Недельный график Overview (только окна, целиком покрытые журналом) и расход по агентам за последние семь дней. */
  'tasks.overview': z.strictObject({ projectId: id }),
  'tasks.history': z.strictObject({ projectId: id, taskId: id.optional(), after: seq.optional() }),
  'tasks.subscribe': z.strictObject({ projectId: id }),
  'tasks.unsubscribe': z.strictObject({ projectId: id }),
  /**
   * `attachments` — хост копирует эти файлы в папку задачи и дописывает к описанию упоминания `@"путь копии"`.
   * `agent` — задача сразу достаётся агенту, старт без отсчёта. Отказ в любом из них — задачи нет.
   */
  'tasks.create': z.strictObject({
    ...command, title, ...editable, attachments: z.array(taskAttachment).min(1).max(16).optional(),
    agent: z.strictObject({
      role: z.string().min(1).max(256), provider: z.string().min(1).max(128), model: z.string().min(1).max(512).nullable(),
      workId, workProjectPath: projectPath, worktree: z.boolean(),
    }).optional(),
  }),
  'tasks.update': z.strictObject({
    ...change, patch: z.strictObject({ title: title.optional(), ...editable }).refine(value => Object.keys(value).length !== 0),
  }),
  'tasks.remove': z.strictObject(change),
  'tasks.details': z.strictObject({ projectId: id, taskId: id }),
  'tasks.item.add': z.strictObject({ ...change, text: itemText }),
  'tasks.item.update': z.strictObject({ ...change, itemId: id, text: itemText.optional(), done: z.boolean().optional() })
    .refine(value => value.text !== undefined || value.done !== undefined),
  /** Пункт встаёт сразу после `afterItemId`; null — в начало. */
  'tasks.item.move': z.strictObject({ ...change, itemId: id, afterItemId: id.nullable() }).refine(value => value.itemId !== value.afterItemId),
  'tasks.item.remove': z.strictObject({ ...change, itemId: id }),
  'tasks.link.add': z.strictObject({ ...change, otherTaskId: id, kind: linkKind }).refine(value => value.otherTaskId !== value.taskId),
  'tasks.link.remove': z.strictObject({ ...change, otherTaskId: id, kind: linkKind }).refine(value => value.otherTaskId !== value.taskId),
  /** `path` — полный путь выбранного файла. `project` обязан лежать внутри проекта, `attachment` копируется к задаче. */
  'tasks.document.add': z.strictObject({ ...change, kind: documentKind, path: projectPath.refine(value => !value.includes('\0')), label: z.string().max(256).optional() }),
  'tasks.document.move': z.strictObject({ ...change, documentId: id, afterDocumentId: id.nullable() }).refine(value => value.documentId !== value.afterDocumentId),
  'tasks.document.remove': z.strictObject({ ...change, documentId: id }),
  'tasks.labels': z.strictObject({ projectId: id }),
  'tasks.label.create': z.strictObject({ ...command, name: labelName, color: labelColor }),
  'tasks.label.update': z.strictObject({ ...command, labelId: id, version, name: labelName.optional(), color: labelColor.optional() })
    .refine(value => value.name !== undefined || value.color !== undefined),
  'tasks.label.remove': z.strictObject({ ...command, labelId: id, version }),
  /** Набор меток карточки целиком. */
  'tasks.labels.set': z.strictObject({ ...change, labelIds: z.array(id).max(64) }),
  'tasks.transfer': z.strictObject({ ...change, toProjectId: id }).refine(value => value.toProjectId !== value.projectId),
  /**
   * Соседи задают место в колонке `toColumn`: `previousTaskId` — выше, `nextTaskId` — ниже;
   * у пустой колонки их нет. `requires` — все последствия, которые окно показало человеку: хост считает их заново, и при
   * расхождении перенос не выполняется. `note` — замечание исполнителю, только вместе с `return-note`. `run` — назначение с
   * показанной карточки (`execution.owner`: `runId` и `ref`), null или пропуск — исполнителя не было. Сменилось, появилось или
   * исчезло — `task-conflict` без остановок и писем.
   */
  'tasks.move': z.strictObject({
    ...change, toColumn: backlogState, previousTaskId: id.optional(), nextTaskId: id.optional(), orderVersion: seq,
    requires: z.array(taskMoveRequirement).refine(value => new Set(value).size === value.length).optional(), note: description.optional(),
    run,
    /** Отсчёт до запуска по этой задаче, который человек согласился отменить: хост снимает его вместе с переносом. */
    cancelStart: z.string().regex(/^bd\d+$/).max(128).optional(),
  }).refine(value => value.previousTaskId !== value.taskId && value.nextTaskId !== value.taskId
    && (value.previousTaskId === undefined || value.previousTaskId !== value.nextTaskId)
    && (value.note !== undefined) === (value.requires?.includes('return-note') ?? false)),
  /**
   * Отмена переноса, перестановки или приёмки: `moveCommandId` — ключ того `tasks.move` или `tasks.flow.accept`, `commandId` —
   * новый ключ самой отмены. Возвращает колонку, прежних соседей и закрытие, правило колонки не запускает. Приёмку отменяет 8
   * секунд: та же сдача снова в Review у прежнего исполнителя, а если он закрылся — без него. `task-conflict` — карточку с тех
   * пор меняли или взяли в работу, 8 секунд прошли, а также после `stop-run`, `withdraw` и `return-note`: у такого переноса отмены нет.
   */
  'tasks.undoMove': z.strictObject({ ...command, moveCommandId: id }).refine(value => value.moveCommandId !== value.commandId),
  /**
   * Одна правка полей (`patch`) или один перенос (`move`) для набора: целиком или никак, отказ называет карточку в `number`.
   * Перенос ставит набор подряд в указанное место, взаимный порядок — как на доске; кто уже в этой колонке, не двигается.
   * `run` и `requires` — как у `tasks.move`. Любое последствие, кроме `start-rule`, здесь не подтвердить: такой набор
   * отклоняется, его карточки переносят по одной. Запусков правила больше, чем вмещает очередь работы, — тоже отказ.
   */
  'tasks.bulk': z.strictObject({
    ...command,
    tasks: z.array(z.strictObject({ taskId: id, version, run, requires: z.tuple([z.literal('start-rule')]).optional() })).min(1).max(200)
      .refine(value => new Set(value.map(task => task.taskId)).size === value.length),
    // Метки добавляются к тем, что есть, и снимаются; целиком набор не задаётся — у карточек он разный.
    patch: z.strictObject({ ...sortable, addLabelIds: bulkLabels, removeLabelIds: bulkLabels }).refine(value => Object.keys(value).length !== 0
      && !value.addLabelIds?.some(label => value.removeLabelIds?.includes(label))).optional(),
    move: z.strictObject({ toColumn: backlogState, previousTaskId: id.optional(), nextTaskId: id.optional(), orderVersion: seq })
      .refine(value => value.previousTaskId === undefined || value.previousTaskId !== value.nextTaskId).optional(),
  }).refine(value => (value.patch === undefined) !== (value.move === undefined)
    && (value.move !== undefined || value.tasks.every(task => task.run === undefined && task.requires === undefined))),
  /** Отмена переноса или правки меток `tasks.bulk` по её ключу: возвращаются все карточки или никто. У переноса условия — как у `tasks.undoMove`. */
  'tasks.undoBulk': z.strictObject({ ...command, moveCommandId: id }).refine(value => value.moveCommandId !== value.commandId),
  /** Сохранённые виды и лимиты колонок. О чужой правке говорит `tasks.changed`, как и о карточках. */
  'tasks.views': z.strictObject({ projectId: id }),
  'tasks.view.create': z.strictObject({ ...command, name: viewName, settings: taskViewSettings }),
  'tasks.view.update': z.strictObject({ ...command, viewId: id, version, name: viewName.optional(), settings: taskViewSettings.optional() })
    .refine(value => value.name !== undefined || value.settings !== undefined),
  'tasks.view.remove': z.strictObject({ ...command, viewId: id, version }),
  /** `previous` — лимит, который показан человеку: его успели сменить — `task-conflict`. */
  'tasks.column.limit': z.strictObject({ ...command, column: backlogState, limit: taskColumnLimit, previous: taskColumnLimit }),
  /** Настройки Flow проекта: порог застоя в часах и настройки плана; читает их `tasks.views`. */
  'tasks.settings': z.strictObject({ ...command, stallHours: z.int().min(1).max(720), previous: z.int().min(1).max(720), flow: taskFlowSettings.optional(), previousFlow: taskFlowSettings.optional() }),
  'tasks.needs': z.strictObject({ projectId: id }),
  /** `snooze: false` возвращает причину сейчас; отложенная вернётся завтра в 09:00 по поясу проекта. */
  'tasks.needs.snooze': z.strictObject({ ...command, taskId: id, cause: z.string().min(1).max(512), snooze: z.boolean() }),
  'tasks.updates': z.strictObject({ projectId: id }),
  /** Прочитано до показанного события `seq`, а не до конца журнала. */
  'tasks.updates.read': z.strictObject({ ...command, taskId: id, seq }),
  'tasks.goals': z.strictObject({ projectId: id }),
  /** `dueDate` — позже сегодняшнего дня проекта. */
  'tasks.goal.create': z.strictObject({ ...command, name: title, result: z.string().max(4096), dueDate: z.iso.date() }),
  'tasks.goal.update': z.strictObject({
    ...command, goalId: id, version, name: title.optional(), result: z.string().max(4096).optional(), dueDate: z.iso.date().optional(),
    assessment: goalAssessment.nullable().optional(),
  }).refine(value => [value.name, value.result, value.dueDate, value.assessment].some(field => field !== undefined)),
  'tasks.goal.remove': z.strictObject({ ...command, goalId: id, version }),
  /** `path` — полный путь `.md` внутри проекта. */
  'tasks.goal.document.add': z.strictObject({ ...command, goalId: id, version, path: projectPath.refine(value => !value.includes('\0')), label: z.string().max(256).optional() }),
  'tasks.goal.document.relink': z.strictObject({ ...command, goalId: id, version, documentId: id, path: projectPath.refine(value => !value.includes('\0')) }),
  'tasks.goal.document.move': z.strictObject({ ...command, goalId: id, version, documentId: id, afterDocumentId: id.nullable() }).refine(value => value.documentId !== value.afterDocumentId),
  'tasks.goal.document.remove': z.strictObject({ ...command, goalId: id, version, documentId: id }),
  'tasks.cycles': z.strictObject({ projectId: id }),
  'tasks.cycle.create': z.strictObject({ ...command, ...cycleFields.shape }).refine(value => value.endDate >= value.startDate),
  /** У идущего принимаются только `name` и `purpose`, у завершённого — ничего. */
  'tasks.cycle.update': z.strictObject({
    ...command, cycleId: id, version, name: cycleName.optional(), purpose: cycleFields.shape.purpose, goalId: cycleFields.shape.goalId,
    startDate: dueDate.optional(), endDate: dueDate.optional(),
  }).refine(value => [value.name, value.purpose, value.goalId, value.startDate, value.endDate].some(field => field !== undefined)),
  'tasks.cycle.remove': z.strictObject({ ...command, cycleId: id, version }),
  /** Ранний старт сдвигает начало на сегодня. Конец уже прошёл — `task-invalid`, другой цикл идёт — `task-conflict`. */
  'tasks.cycle.start': z.strictObject({ ...command, cycleId: id, version }),
  /** Всё, что человек видит перед завершением идущего цикла. */
  'tasks.cycle.preview': z.strictObject({ projectId: id, cycleId: id }),
  /**
   * `tasks` — весь состав из предпросмотра; `to` — судьба каждой открытой задачи, у закрытых его нет. Состав с тех пор
   * изменился — `task-conflict`, ничего не записано. `next` можно создать здесь же, `startNext` его сразу запускает.
   */
  'tasks.cycle.finish': z.strictObject({
    ...command, cycleId: id, version,
    tasks: z.array(z.strictObject({ taskId: id, version, to: z.enum(['next', 'none']).optional() })).max(10_000)
      .refine(value => new Set(value.map(task => task.taskId)).size === value.length),
    next: z.union([z.strictObject({ cycleId: id, version }), z.strictObject({ create: cycleFields })]).nullable(), startNext: z.boolean(),
  }).refine(value => value.next !== null || (!value.startNext && value.tasks.every(task => task.to !== 'next'))),
  /** Страница цикла: идущий считается сейчас, завершённый — из снимка. */
  'tasks.cycle.report': z.strictObject({ projectId: id, cycleId: id }),
};
export type TaskMethodName = keyof typeof taskMethodSchemas;
export type TaskMethodParams<M extends TaskMethodName> = z.infer<(typeof taskMethodSchemas)[M]>;
/** Неизвестный расход — `null`, а не ноль; ровно одно из `agent` и `vendor` непустое. */
const taskUsage = z.strictObject({
  agent: z.string().nullable(), vendor: z.string().nullable(), input: z.number().nullable(), output: z.number().nullable(),
  completeness: z.enum(['complete', 'partial', 'unknown']), stale: z.boolean(),
});
export const taskOverviewResult = z.strictObject({
  projectId: id, seq,
  /** Пояс и порог застоя проекта: по ним окно считает числа из своих строк. */
  timeZone: z.string().max(128), stallHours: z.int().min(1).max(720),
  usage: z.array(taskUsage),
  weeks: z.array(z.strictObject({ start: z.string(), end: z.string(), added: z.int().min(0), done: z.int().min(0) })).max(6),
});
export interface TaskMethodResults {
  'tasks.list': z.infer<typeof taskListResult>;
  'tasks.get': z.infer<typeof taskGetResult>;
  'tasks.overview': z.infer<typeof taskOverviewResult>;
  'tasks.history': z.infer<typeof taskHistoryResult>;
  'tasks.subscribe': { ok: true };
  'tasks.unsubscribe': { ok: true };
  'tasks.create': z.infer<typeof taskGetResult>;
  'tasks.update': z.infer<typeof taskGetResult>;
  'tasks.remove': z.infer<typeof taskRemoveResult>;
  'tasks.details': z.infer<typeof taskDetailsResult>;
  'tasks.item.add': z.infer<typeof taskGetResult>;
  'tasks.item.update': z.infer<typeof taskGetResult>;
  'tasks.item.move': z.infer<typeof taskGetResult>;
  'tasks.item.remove': z.infer<typeof taskGetResult>;
  'tasks.link.add': z.infer<typeof taskGetResult>;
  'tasks.link.remove': z.infer<typeof taskGetResult>;
  'tasks.document.add': z.infer<typeof taskGetResult>;
  'tasks.document.move': z.infer<typeof taskGetResult>;
  'tasks.document.remove': z.infer<typeof taskGetResult>;
  'tasks.labels': z.infer<typeof taskLabelsResult>;
  'tasks.label.create': z.infer<typeof taskLabelsResult>;
  'tasks.label.update': z.infer<typeof taskLabelsResult>;
  'tasks.label.remove': z.infer<typeof taskLabelsResult>;
  'tasks.labels.set': z.infer<typeof taskGetResult>;
  'tasks.move': z.infer<typeof taskGetResult>;
  'tasks.undoMove': z.infer<typeof taskGetResult>;
  'tasks.bulk': z.infer<typeof taskBulkResult>;
  'tasks.undoBulk': z.infer<typeof taskBulkResult>;
  'tasks.views': z.infer<typeof taskViewsResult>;
  'tasks.view.create': z.infer<typeof taskViewsResult>;
  'tasks.view.update': z.infer<typeof taskViewsResult>;
  'tasks.view.remove': z.infer<typeof taskViewsResult>;
  'tasks.column.limit': z.infer<typeof taskViewsResult>;
  'tasks.settings': z.infer<typeof taskViewsResult>;
  'tasks.needs': z.infer<typeof taskNeedsResult>;
  'tasks.needs.snooze': z.infer<typeof taskNeedsResult>;
  'tasks.updates': z.infer<typeof taskUpdatesResult>;
  'tasks.updates.read': z.infer<typeof taskUpdatesResult>;
  'tasks.goals': z.infer<typeof taskGoalsResult>;
  'tasks.goal.create': z.infer<typeof taskGoalsResult>;
  'tasks.goal.update': z.infer<typeof taskGoalsResult>;
  'tasks.goal.remove': z.infer<typeof taskGoalsResult>;
  'tasks.goal.document.add': z.infer<typeof taskGoalsResult>;
  'tasks.goal.document.relink': z.infer<typeof taskGoalsResult>;
  'tasks.goal.document.move': z.infer<typeof taskGoalsResult>;
  'tasks.goal.document.remove': z.infer<typeof taskGoalsResult>;
  'tasks.cycles': z.infer<typeof taskCyclesResult>;
  'tasks.cycle.create': z.infer<typeof taskCyclesResult>;
  'tasks.cycle.update': z.infer<typeof taskCyclesResult>;
  'tasks.cycle.remove': z.infer<typeof taskCyclesResult>;
  'tasks.cycle.start': z.infer<typeof taskCycleResult>;
  'tasks.cycle.preview': z.infer<typeof taskCyclePreviewResult>;
  'tasks.cycle.finish': z.infer<typeof taskCycleFinishResult>;
  'tasks.cycle.report': z.infer<typeof taskCycleReportResult>;
  /** Задача в целевом проекте. */
  'tasks.transfer': z.infer<typeof taskGetResult>;
}
export interface TaskEvents { 'tasks.changed': z.infer<typeof tasksChanged> }

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
/** Compile-time pins: the wire enums and the card stay equal to the core types. */
export const taskTypesMatchCore: [
  Equal<z.infer<typeof taskPriority>, TaskPriority>,
  Equal<z.infer<typeof taskCloseKind>, TaskCloseKind>,
  Equal<z.infer<typeof taskEventKind>, TaskEventKind>,
  Equal<Exclude<keyof z.infer<typeof taskCard>, 'submittedAt' | 'acceptance' | 'execution' | 'labelIds' | 'items' | 'blockedBy'>, keyof Task>,
  Equal<Exclude<TaskErrorCode, 'task-cursor-stale'>, TaskStoreErrorCode>,
  Equal<z.infer<typeof taskMoveRequirement>, TaskMoveRequirement>,
  Equal<z.infer<typeof taskCard>['execution'], TaskMoveSummary>,
  Equal<z.infer<typeof taskView>, TaskView>,
  Equal<z.infer<typeof taskColumnLimits>, TaskColumnLimits>,
  Equal<z.infer<typeof taskUsage>, TaskUsage>,
  Equal<z.infer<typeof taskCycleResult>, CycleResult>,
  Equal<z.infer<typeof taskCycleFinishResult>, CycleFinishResult>,
  Equal<z.infer<typeof taskCyclePreviewResult>, CyclePreview>,
  Equal<z.infer<typeof taskCycleReportResult>, CycleReportResult>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true];
export const taskCardMatchesCore = (card: z.infer<typeof taskCard>): Task => card;
