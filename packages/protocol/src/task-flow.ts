/**
 * Методы `tasks.flow.*`: команда агентов на карточке (спецификация движка 2026-12-25, §3, §6; задача 7.3е). Действует только
 * человек из окна с `flowTasksV1`; телефону они закрыты вместе с остальными `tasks.*`. Автора, HEAD проекта и готовность
 * агентов решает хост. Каждое действие называет то, что видел человек: устаревшее — `task-conflict`. Удачное действие и
 * повтор его ключа отвечают свежим состоянием, как `tasks.flow.get`.
 */
import { z } from 'zod';
import type {
  FlowAttempt, FlowCheck, FlowCriterion, FlowFindings, FlowPermissionMode, FlowProposal, FlowHold, FlowProposalContent, FlowQuestion, FlowRemark, FlowRun, FlowStage, FlowWaitReason,
} from '@parley/core';

/** Те же, что `FLOW_STAGES` ядра: протокол берёт из него только типы. */
export const FLOW_STAGE_NAMES = ['discuss', 'findings', 'plan', 'split', 'develop', 'test', 'review', 'report'] as const satisfies readonly FlowStage[];
const id = z.string().min(1).max(128);
const version = z.int().min(1);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const line = z.string().min(1).max(4096).refine(value => value.trim() !== '' && !value.includes('\0'));
const text = z.string().min(1).max(65536).refine(value => value.trim() !== '' && !value.includes('\0'));
const command = { projectId: id, commandId: id, taskId: id };
/** Результат, который видел человек. */
const seen = { runId: id, codeSha: sha, criteriaVersion: version };
/**
 * Выданную ветку сдвинули после проверки: первый вызов отвечает `flow-branch-moved` с её коммитом в `branchSha` (null — ветки
 * нет). Человек решил — повторить с этим `branchSha`; сдвинулась снова — снова отказ.
 */
const branchSha = sha.nullable().optional();

export const taskFlowMethodSchemas = {
  'tasks.flow.get': z.strictObject({ projectId: id, taskId: id }),
  /** Что мешает отдать задачу команде и начать этапы её предложения. Без `taskId` — только сам проект. */
  'tasks.flow.check': z.strictObject({ projectId: id, taskId: id.optional() }),
  /** Папка копии этапа: ответ — путь, который хост сверил с попыткой. */
  'tasks.flow.copy': z.strictObject({ projectId: id, taskId: id, attemptId: id }),
  /**
   * Отдать запрос команде или начать разбор заново. `intake` — поля новой задачи; без него берутся данные прежнего разбора.
   * `created` — карточку создали этим запросом, и Start даст ей название из предложения.
   */
  'tasks.flow.request': z.strictObject({
    ...command, version, intake: z.strictObject({ criteria: z.array(line).max(100), wishes: z.string().max(65536), created: z.boolean() }).optional(),
  }),
  /** `version` здесь и в `dismiss` — версия предложения. */
  'tasks.flow.edit': z.strictObject({
    ...command, version, content: z.strictObject({
      title: line, route: z.enum(['change', 'analysis', 'analysis-change']),
      criteria: z.array(z.strictObject({ text: line, author: z.enum(['human', 'team']) })).max(100),
      stages: z.array(z.strictObject({
        stage: z.enum(FLOW_STAGE_NAMES), approve: z.boolean().optional(), agent: id, spares: z.array(id).max(100), why: z.string().max(65536), namedByHuman: z.boolean(),
        // Три участника обсуждения и шесть этапов изменения.
      })).max(9),
    }),
  }),
  'tasks.flow.dismiss': z.strictObject({ ...command, version }),
  'tasks.flow.start': z.strictObject({ ...command, version, proposalVersion: version }),
  'tasks.flow.answer': z.strictObject({ ...command, questionId: id, answer: text }),
  /**
   * «Continue», «Ask again», «Start this stage over», подсказка и ещё шесть возвратов. `reason` и `attemptId` — остановка,
   * которую видел человек; у `criterion` и `rework` попытки нет. Разбор заново начинает `tasks.flow.request`.
   */
  'tasks.flow.continue': z.strictObject({
    ...command, kind: z.enum(['continue', 'ask-again', 'start-over', 'hint', 'allow-rework']),
    reason: z.enum(['question', 'permission', 'limit', 'not-submitted', 'criterion', 'rework', 'setup', 'capture', 'draft', 'unknown', 'interrupted']),
    attemptId: id.nullable(), note: text.optional(),
  }),
  /** Весь список условий: без `id` — новое, нет в списке — убрано. */
  'tasks.flow.criteria': z.strictObject({ ...command, version, criteria: z.array(z.strictObject({ id: id.optional(), text: line })).min(1).max(100) }),
  /**
   * Правка состава идущей команды. `was` — агент, которого видел человек, null — этапа не было; `agent: null` — убрать этап.
   * Этапы из `run.held` меняются, только если он `droppable`: `attemptId` — попытка, которую человек согласился закрыть.
   */
  'tasks.flow.change': z.strictObject({
    ...command, runId: id, attemptId: id.nullable(),
    stages: z.array(z.strictObject({ stage: z.enum(FLOW_STAGE_NAMES).exclude(['discuss', 'findings']), was: id.nullable(), agent: id.nullable() })).min(1).max(6),
  }),
  /** Продолжить остановленный запуск (`run.canResume`) с того же места, вместе с несданной работой. */
  'tasks.flow.resume': z.strictObject({ ...command, version, runId: id }),
  /** «Stop the process»: повтор безопасен и без ключа. */
  'tasks.flow.stopProcess': z.strictObject({ projectId: id, taskId: id, attemptId: id }),
  /**
   * «Remove the copy…»: без `seen` — только список файлов, которых нет в результате. Человек согласился — повторить с `seen` из
   * ответа. Хост смотрит копию заново: список другой — копия на месте, в ответе новый список и новый `seen`.
   */
  'tasks.flow.removeCopy': z.strictObject({ projectId: id, taskId: id, attemptId: id, seen: id.optional() }),
  /** «Close the task» у выводов анализа: принимать в них нечего. `version` — версия карточки. */
  'tasks.flow.closeFindings': z.strictObject({ ...command, version, runId: id }),
  /**
   * «Implement»: та же карточка уходит на новый разбор, уже изменения, и ждёт Start. `attemptId` — выводы, которые видел человек,
   * `option` — номер варианта с нуля; null — вариантов в них нет.
   */
  'tasks.flow.implement': z.strictObject({
    ...command, version, runId: id, column: z.enum(['review', 'done']), attemptId: id, option: z.int().min(0).nullable(), note: text.optional(),
  }),
  'tasks.flow.stop': z.strictObject({ ...command, runId: id, to: z.enum(['backlog', 'done']) }),
  /** Принимает только проверенный `codeSha`, даже если ветку сдвинули. */
  'tasks.flow.accept': z.strictObject({ ...command, ...seen, branchSha }),
  /** `from` нужен вместе с `branchSha`: продолжить от проверенного кода или от сдвинутой ветки. */
  'tasks.flow.return': z.strictObject({
    ...command, ...seen, version, column: z.enum(['review', 'done']), remark: text, branchSha, from: z.enum(['checked', 'branch']).optional(),
  }).refine(value => (value.branchSha === undefined) === (value.from === undefined) && !(value.from === 'branch' && value.branchSha === null)),
};
export type TaskFlowMethodName = keyof typeof taskFlowMethodSchemas;
export type TaskFlowMethodParams<M extends TaskFlowMethodName> = z.infer<(typeof taskFlowMethodSchemas)[M]>;

/** `data.code` отказов сверх `TaskErrorCode`. `flow-not-ready` несёт `problems`, `flow-branch-moved` — `branch` и `branchSha`. */
export type TaskFlowErrorCode = 'flow-unavailable' | 'flow-not-ready' | 'flow-branch-moved' | 'flow-invalid' | 'stale-attempt';

export interface TaskFlowAgentView {
  id: string;
  name: string;
  /** Подпись провайдера. */
  vendor: string;
  /** null — модель по умолчанию у провайдера. */
  model: string | null;
  permission: FlowPermissionMode;
  /** Показывает ли вендор помощников агента. */
  reportsHelpers: boolean;
}
export type TaskFlowAttemptView = Pick<FlowAttempt, 'id' | 'stage' | 'part' | 'state' | 'agent' | 'model' | 'copyPath' | 'workId' | 'sessionId' | 'reason'>
  /** У разбора, вставшего на лимите, срок сброса вендор не назвал. */
  /** Подпись поставщика самой попытки: у агента с тех пор он мог смениться. Прежний хост её не отдаёт. */
  & { vendor?: string | undefined } & { resetUnknown?: true | undefined; /** Процесс вышел, а дошло ли до агента последнее сообщение, неизвестно. */ deliveryUnknown?: true | undefined };
/** Обсуждение анализа по последним условиям: чьих реплик ещё нет, тех здесь нет. */
export interface TaskFlowDiscussion {
  runId: string;
  /** По порядку. `part` — `position:N` (мнение участника N, данное вслепую) или `reply:N` (его ответ остальным). */
  remarks: FlowRemark[];
  /** Сколько реплик всего, без выводов. */
  total: number;
  /** Подписи провайдеров, на которых работали участники, без повторов. */
  vendors: string[];
  findings: (FlowFindings & { attemptId: string }) | null;
}
export interface TaskFlowView {
  projectId: string;
  seq: number;
  criteriaVersion: number;
  /** `attempt` — действующий разбор. */
  proposal: (Pick<FlowProposal, 'version' | 'state' | 'reason' | 'action' | 'content'> & { attempt: TaskFlowAttemptView | null }) | null;
  /** Последний запуск команды; `releasedAt` — уже закрыт. null — карточку ведёт не команда. */
  run: (Pick<FlowRun, 'id' | 'route' | 'round' | 'state' | 'waitReason' | 'waits' | 'stages' | 'parts' | 'headSha' | 'branch' | 'branchSha' | 'releasedAt'> & {
    /** Попытка, которая держит этапы: сменить их агента нельзя, а при `droppable` — можно, закрыв её. */
    held: FlowHold[];
    /** Запуск остановлен, и его можно продолжить. */
    canResume: boolean;
  }) | null;
  /** Попытки, вердикты — текущего круга, по времени; у продолженного запуска — вместе со сделанными до остановки. */
  attempts: TaskFlowAttemptView[];
  /** Попытки всех кругов запуска `run`, без разбора, по времени: когда шёл каждый круг. */
  runAttempts: Pick<FlowAttempt, 'id' | 'round' | 'stage' | 'part' | 'state' | 'agent' | 'createdAt' | 'startedAt' | 'endedAt'>[];
  criteria: Pick<FlowCriterion, 'id' | 'text' | 'author' | 'removedAt'>[];
  checks: Pick<FlowCheck, 'criterionId' | 'verdict' | 'codeSha' | 'criteriaVersion' | 'expected' | 'actual'>[];
  /** Возвраты в разработку от тестов и ревью за все круги запуска, по времени: чья попытка и что не так. */
  returns: { round: number; attemptId: string; stage: Extract<FlowStage, 'test' | 'review'>; remarks: string[] }[];
  /** Копии задачи, оставленные на диске, за все запуски. `files` — не больше 200 имён из `total`; `bytes: null` — размер не измерен. */
  copies: { attemptId: string; stage: FlowAttempt['stage']; round: number; why: string; files: string[]; total: number; path: string; bytes: number | null }[];
  /** Вопросы запуска и разбора. */
  questions: Pick<FlowQuestion, 'id' | 'attemptId' | 'text' | 'options' | 'approval' | 'state' | 'answer'>[];
  /** Последний анализ задачи; остаётся и после «Implement». null — анализа не было. */
  discussion: TaskFlowDiscussion | null;
  /** Что сделано — словами разработчика. */
  result: string | null;
  /** Из кого выбирать, и все, кто уже работал. */
  agents: TaskFlowAgentView[];
}
/** `uncommitted` — сколько незакоммиченных файлов не попадёт в копию. `stage: null` — дело в проекте, а не в этапе. */
export interface TaskFlowCheck { uncommitted: number; problems: { stage: FlowStage | null; text: string }[] }
/** `removed: false` — копия на месте: вот что в ней не вошло в результат сейчас. `files` — не больше 200 имён из `total`, `seen` — по всем. */
export type TaskFlowCopyRemoval = { removed: true } | { removed: false; path: string; files: string[]; total: number; bytes: number | null; seen: string };
export interface TaskFlowMethodResults extends Record<Exclude<TaskFlowMethodName, 'tasks.flow.check' | 'tasks.flow.copy' | 'tasks.flow.removeCopy'>, TaskFlowView> {
  'tasks.flow.check': TaskFlowCheck;
  'tasks.flow.copy': { path: string };
  'tasks.flow.removeCopy': TaskFlowCopyRemoval;
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
/** Причины ожидания на проводе — те же, что в core. */
export const taskFlowTypesMatchCore: Equal<TaskFlowMethodParams<'tasks.flow.continue'>['reason'], FlowWaitReason> = true;
export const taskFlowContentMatchesCore = (content: TaskFlowMethodParams<'tasks.flow.edit'>['content']): FlowProposalContent => content;
