/**
 * Чтение таблиц флоу (спецификация движка 2026-12-25, §2; задача 7.2б). Только чтение: пишут команды (7.2г). Разбор
 * строгий — битое поле даёт `FlowDataError` с таблицей, строкой и столбцом, а не пустое значение. Функции синхронные и
 * принимают базу вызывающего, поэтому живут и внутри его транзакции.
 */
import type { DatabaseSync } from 'node:sqlite';
import { sql } from './sql-statements.js';
import { readRun, type TaskRun } from './task-store.js';

/** Этапы изменения по порядку. `plan`, `split` и `report` необязательны (план, §7.3). */
export const FLOW_CHANGE_STAGES = ['plan', 'split', 'develop', 'test', 'review', 'report'] as const;
export type FlowChangeStage = (typeof FLOW_CHANGE_STAGES)[number];
/** `discuss` и `findings` — маршрут «Анализ»: реплики участников и выводы, которые сдаёт первый из них. */
export const FLOW_STAGES = ['discuss', 'findings', ...FLOW_CHANGE_STAGES] as const;
export type FlowStage = (typeof FLOW_STAGES)[number];
/** `parse` — разбор запроса до Start: этап попытки, но не этап команды. */
export const FLOW_ATTEMPT_STAGES = ['parse', ...FLOW_STAGES] as const;
export type FlowAttemptStage = (typeof FLOW_ATTEMPT_STAGES)[number];

export const FLOW_RUN_STATES = ['working', 'waiting', 'paused', 'stopping', 'review'] as const;
export const FLOW_WAIT_REASONS = ['question', 'permission', 'limit', 'not-submitted', 'criterion', 'rework', 'setup', 'capture', 'draft'] as const;
export const FLOW_PAUSE_REASONS = ['unknown', 'interrupted'] as const;
export type FlowWaitReason = (typeof FLOW_WAIT_REASONS)[number] | (typeof FLOW_PAUSE_REASONS)[number];

export const FLOW_ATTEMPT_STATES = ['reserved', 'starting', 'running', 'submitted', 'finished', 'not-submitted', 'interrupted',
  'unknown', 'cancelled', 'refused'] as const;
export type FlowAttemptState = (typeof FLOW_ATTEMPT_STATES)[number];

export const FLOW_PROPOSAL_STATES = ['parsing', 'ready', 'failed', 'dismissed'] as const;
export type FlowProposalState = (typeof FLOW_PROPOSAL_STATES)[number];

export const FLOW_VERDICTS = ['pass', 'fail', 'not-checked'] as const;
export type FlowVerdict = (typeof FLOW_VERDICTS)[number];

export const FLOW_PERMISSION_MODES = ['ask', 'auto'] as const;
export type FlowPermissionMode = (typeof FLOW_PERMISSION_MODES)[number];
export const FLOW_AUTHORS = ['human', 'team'] as const;
export const FLOW_ROUTES = ['change', 'analysis', 'analysis-change'] as const;
export type FlowRoute = (typeof FLOW_ROUTES)[number];
/**
 * `hint` — ответ человека на остановку по критерию, `allow-rework` — на предел возвратов в круге; `undo` отменяет решение
 * `undoesId`. `read` закрывает прочитанный анализ, `implement` отдаёт его выводы команде на изменение.
 */
export const FLOW_DECISION_KINDS = ['start', 'accept', 'return', 'stop', 'continue', 'ask-again', 'start-over', 'hint', 'allow-rework', 'undo', 'read', 'implement'] as const;
export type FlowDecisionKind = (typeof FLOW_DECISION_KINDS)[number];
/** Что в копии помешало снимку (§5.3). */
export const FLOW_CONTESTED_KINDS = ['branch', 'history', 'changed', 'index', 'index-only', 'submodule', 'repository'] as const;

export class FlowDataError extends Error {
  constructor(readonly table: string, readonly row: string, readonly column: string, problem: string) {
    super(`Broken flow data in ${table} ${row}, ${column}: ${problem}.`);
    this.name = 'FlowDataError';
  }
}

export interface FlowStagePlan {
  stage: FlowStage;
  /** Только у `plan`: человек утверждает план до работы. Ставит хост по настройке, а не Оркестратор. */
  approve?: boolean | undefined;
  agent: string;
  spares: string[];
  why: string;
  /** Названного человеком агента не заменяют (§5.4). */
  namedByHuman: boolean;
}

/** Часть задачи: разработку по ней сдают отдельно, а проверяют все вместе. */
export interface FlowPart {
  id: string;
  title: string;
  criterionIds: string[];
  /** Части, после которых она идёт. */
  after: string[];
}

/** Ответ разбора: он же содержимое предложения. */
export interface FlowProposalContent {
  title: string;
  route: FlowRoute;
  criteria: { text: string; author: (typeof FLOW_AUTHORS)[number] }[];
  stages: FlowStagePlan[];
}

export interface FlowReviewOutput {
  verdict: 'approved' | 'changes';
  notes: string[];
}

/** Выводы анализа. */
export interface FlowFindings {
  answer: string;
  /** Первым стоит тот, который команда советует; пусто — выбирать не из чего. */
  options: { title: string; text: string }[];
  /** В чём участники так и не сошлись. */
  disagreements: string[];
  /** Чего выяснить не удалось. */
  unknown: string[];
}
/** Что из выводов человек решил сделать; `option: null` — вариантов не было. */
export interface FlowChoice { attemptId: string; option: number | null; note?: string | undefined }
/** Сдача деления: части по порядку зависимостей. */
export interface FlowSplitOutput {
  parts: FlowPart[];
}

export interface FlowContested {
  kind: (typeof FLOW_CONTESTED_KINDS)[number];
  path: string | null;
  before?: string | null;
  after?: string | null;
}

/** Открытая причина ожидания. */
export type FlowWait =
  /** Сам вопрос лежит в `task_questions`. */
  | { reason: 'question'; questionId: string }
  | { reason: 'permission'; attemptId: string }
  | { reason: 'limit'; attemptId: string; resetAt: string | null }
  | { reason: 'not-submitted'; attemptId: string; lastReply: string | null }
  /** `criterionId: null` — замечания ревью; `unchanged` — все неудачи на одном коде: разработчик сдавал его без изменений. */
  | { reason: 'criterion'; criterionId: string | null; failures: { attemptId: string; expected: string | null; actual: string | null }[]; unchanged?: boolean | undefined }
  /** Предел возвратов в разработку за круг. */
  | { reason: 'rework'; reworks: number }
  /** `saving` — не сохранилась или не слилась сданная работа этой попытки; без него — не готов агент. */
  | { reason: 'setup'; stage: FlowAttemptStage; agent: string; detail: string; saving?: string | undefined }
  | { reason: 'capture'; attemptId: string; number: number; items: FlowContested[] }
  /** В терминале агента чужой неотправленный текст: поручение ждёт, пока его не отправят или не сотрут. */
  | { reason: 'draft'; attemptId: string };

/** Чем запущена попытка, кроме текста задания. */
export interface FlowAttemptInput {
  proposalVersion?: number;
  resultId?: string;
  remarks?: string[];
  hint?: string;
  /** Что человек просил у разбора: условия и пожелания. */
  criteria?: string[];
  wishes?: string;
  /** Карточку создали этим запросом: Start даст ей название из предложения. */
  created?: boolean;
  /** «Implement»: разбор готовит изменение по выводам анализа. */
  chosen?: FlowChoice;
  /** Разбор просили без проверки перед стартом (§7.8): готовое предложение хост запускает сам. */
  autoStart?: boolean;
  /** Разбор просили с утверждением плана (§7.8). */
  approvePlan?: boolean;
  /** Разбор просили с обсуждением перед планом (§7.8). */
  discussBeforePlan?: boolean;
}

export type FlowEvidence = { text: string } | { artifact: string };

export type FlowJson = Record<string, unknown>;

export interface FlowRun extends TaskRun {
  projectId: string;
  route: FlowRoute | null;
  /** Почему стоит: у `waiting` — старшая из `waits`, у `paused` — своя причина. */
  waitReason: FlowWaitReason | null;
  /** Открытые причины ожидания, старшая первой. Пауза их не закрывает. */
  waits: FlowWait[];
  queueSeq: number | null;
  headSha: string | null;
  branch: string | null;
  branchSha: string | null;
  stages: FlowStagePlan[];
  /** Пусто — задача не поделена. */
  parts: FlowPart[];
  /** Запуск, который этот продолжает: остановленный либо принятый и возвращённый. */
  previousRunId: string | null;
}

export interface FlowProposal {
  taskId: string;
  projectId: string;
  version: number;
  /** Действующий разбор: поздний ответ другой попытки предложение не меняет. */
  attemptId: string | null;
  state: FlowProposalState;
  reason: string | null;
  action: string | null;
  content: FlowProposalContent | null;
  workId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FlowAttempt {
  id: string;
  projectId: string;
  taskId: string;
  /** null только у разбора. */
  runId: string | null;
  round: number;
  stage: FlowAttemptStage;
  /** Часть задачи; пусто — вся. */
  part: string;
  number: number;
  parentId: string | null;
  startKey: string;
  brief: string;
  input: FlowAttemptInput | null;
  criteriaVersion: number;
  agent: string;
  agentHash: string | null;
  provider: string;
  model: string | null;
  permissionMode: FlowPermissionMode;
  workId: string | null;
  sessionId: string | null;
  baseSha: string | null;
  copyPath: string | null;
  branch: string | null;
  conversationId: string | null;
  turnId: string | null;
  state: FlowAttemptState;
  reason: string | null;
  createdAt: string;
  queuedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
}

export interface FlowResult {
  attemptId: string;
  projectId: string;
  taskId: string;
  text: string | null;
  /** `file` — имя в папке артефактов. */
  artifacts: { path: string; sha256: string; file: string }[];
  /** Ответ разбора, деления, ревью или выводы анализа; у прочих этапов null. */
  output: FlowProposalContent | FlowReviewOutput | FlowSplitOutput | FlowFindings | null;
  codeSha: string | null;
  source: string;
  submittedAt: string;
}

export interface FlowCriterion {
  id: string;
  projectId: string;
  taskId: string;
  position: number;
  text: string;
  author: (typeof FLOW_AUTHORS)[number];
  /** С какой версии условий действует этот текст. */
  sinceVersion: number;
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
}

export interface FlowCheck {
  attemptId: string;
  criterionId: string;
  projectId: string;
  taskId: string;
  stage: FlowStage;
  codeSha: string;
  criteriaVersion: number;
  verdict: FlowVerdict;
  expected: string | null;
  actual: string | null;
  reason: string | null;
  evidence: FlowEvidence[] | null;
  at: string;
}

export interface FlowQuestion {
  id: string;
  projectId: string;
  taskId: string;
  runId: string | null;
  round: number | null;
  attemptId: string | null;
  recipient: string;
  key: string;
  text: string;
  options: string[];
  /** Просьба утвердить план: варианты дал хост, `text` — сам план. */
  approval: boolean;
  state: 'open' | 'answered' | 'withdrawn';
  answer: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
  withdrawnReason: string | null;
  createdAt: string;
}

export interface FlowDecision {
  id: string;
  projectId: string;
  taskId: string;
  runId: string | null;
  round: number | null;
  attemptId: string | null;
  kind: FlowDecisionKind;
  codeSha: string | null;
  criteriaVersion: number | null;
  note: string | null;
  undoesId: string | null;
  undoUntil: string | null;
  actor: string;
  at: string;
}

type Fail = (problem: string) => never;
type Read<T> = (value: unknown, at: string, fail: Fail) => T;

const string: Read<string> = (value, at, fail) => (typeof value === 'string' ? value : fail(`${at} is not a string`));
const text: Read<string> = (value, at, fail) => (typeof value === 'string' && value !== '' ? value : fail(`${at} is not a non-empty string`));
const oneOf = <T extends string>(values: readonly T[]): Read<T> => (value, at, fail) =>
  (values.includes(value as T) ? (value as T) : fail(`${at} is not one of ${values.join(', ')}`));
const list = <T>(item: Read<T>): Read<T[]> => (value, at, fail) =>
  (Array.isArray(value) ? value.map((entry, i) => item(entry, `${at}[${i}]`, fail)) : fail(`${at} is not a list`));
const json: Read<FlowJson> = (value, at, fail) =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as FlowJson) : fail(`${at} is not an object`));
/** Объект ровно с этими полями: лишнее поле — тоже порча. */
const object = <T extends object>(fields: { [K in keyof T]: Read<T[K]> }): Read<T> => (value, at, fail) => {
  const source = json(value, at, fail);
  const unknown = Object.keys(source).find((key) => !Object.hasOwn(fields, key));
  if (unknown !== undefined) fail(`${at} has an unknown field ${unknown}`);
  const entries = Object.entries<Read<unknown>>(fields).map(([key, read]) => [key, read(source[key], `${at}.${key}`, fail)] as const);
  return Object.fromEntries(entries.filter(([, read]) => read !== undefined)) as T;
};

const integer: Read<number> = (value, at, fail) => (Number.isSafeInteger(value) ? (value as number) : fail(`${at} is not an integer`));
const boolean: Read<boolean> = (value, at, fail) => (typeof value === 'boolean' ? value : fail(`${at} is not true or false`));
const nullOr = <T>(read: Read<T>): Read<T | null> => (value, at, fail) => (value === null ? null : read(value, at, fail));
const optional = <T>(read: Read<T>): Read<T | undefined> => (value, at, fail) => (value === undefined ? undefined : read(value, at, fail));

const stagePlan = object<FlowStagePlan>({ stage: oneOf(FLOW_STAGES), approve: optional(boolean), agent: text, spares: list(text), why: string, namedByHuman: boolean });
const part = object<FlowPart>({ id: text, title: text, criterionIds: list(text), after: list(text) });
const splitOutput = object<FlowSplitOutput>({ parts: list(part) });
const proposalContent = object<FlowProposalContent>({
  title: text, route: oneOf(FLOW_ROUTES),
  criteria: list(object<FlowProposalContent['criteria'][number]>({ text, author: oneOf(FLOW_AUTHORS) })),
  stages: list(stagePlan),
});
const reviewOutput = object<FlowReviewOutput>({ verdict: oneOf(['approved', 'changes']), notes: list(text) });
const findingsOutput = object<FlowFindings>({
  answer: text, options: list(object<FlowFindings['options'][number]>({ title: text, text })), disagreements: list(text), unknown: list(text),
});
const artifacts = list(object<FlowResult['artifacts'][number]>({ path: text, sha256: text, file: text }));
const attemptInput = object<FlowAttemptInput>({
  proposalVersion: optional(integer), resultId: optional(text), remarks: optional(list(string)), hint: optional(string),
  criteria: optional(list(string)), wishes: optional(string), created: optional(boolean), autoStart: optional(boolean), approvePlan: optional(boolean), discussBeforePlan: optional(boolean),
  chosen: optional(object<FlowChoice>({ attemptId: text, option: nullOr(integer), note: optional(string) })),
});
const textEvidence = object<{ text: string }>({ text });
const artifactEvidence = object<{ artifact: string }>({ artifact: text });
const evidence = list<FlowEvidence>((value, at, fail) =>
  (Object.hasOwn(json(value, at, fail), 'artifact') ? artifactEvidence(value, at, fail) : textEvidence(value, at, fail)));
const failure = object<{ attemptId: string; expected: string | null; actual: string | null }>({ attemptId: text, expected: nullOr(string), actual: nullOr(string) });
const contested = object<FlowContested>({
  kind: oneOf(FLOW_CONTESTED_KINDS), path: nullOr(string), before: optional(nullOr(string)), after: optional(nullOr(string)),
});
type WaitOf<R extends FlowWait['reason']> = Extract<FlowWait, { reason: R }>;
const WAITS: { [R in FlowWait['reason']]: Read<WaitOf<R>> } = {
  question: object<WaitOf<'question'>>({ reason: oneOf(['question']), questionId: text }),
  permission: object<WaitOf<'permission'>>({ reason: oneOf(['permission']), attemptId: text }),
  limit: object<WaitOf<'limit'>>({ reason: oneOf(['limit']), attemptId: text, resetAt: nullOr(string) }),
  'not-submitted': object<WaitOf<'not-submitted'>>({ reason: oneOf(['not-submitted']), attemptId: text, lastReply: nullOr(string) }),
  criterion: object<WaitOf<'criterion'>>({ reason: oneOf(['criterion']), criterionId: nullOr(text), failures: list(failure), unchanged: optional(boolean) }),
  rework: object<WaitOf<'rework'>>({ reason: oneOf(['rework']), reworks: integer }),
  setup: object<WaitOf<'setup'>>({ reason: oneOf(['setup']), stage: oneOf(FLOW_ATTEMPT_STAGES), agent: text, detail: string, saving: optional(text) }),
  capture: object<WaitOf<'capture'>>({ reason: oneOf(['capture']), attemptId: text, number: integer, items: list(contested) }),
  draft: object<WaitOf<'draft'>>({ reason: oneOf(['draft']), attemptId: text }),
};
const waitEntry: Read<FlowWait> = (value, at, fail) =>
  (WAITS[oneOf(FLOW_WAIT_REASONS)(json(value, at, fail)['reason'], `${at}.reason`, fail)] as Read<FlowWait>)(value, at, fail);

/** Читает столбцы одной строки; `key` называет строку в ошибке. */
function columns(table: string, source: Record<string, unknown>, key: string) {
  const failAt = (column: string): Fail => (problem) => { throw new FlowDataError(table, String(source[key]), column, problem); };
  const read = <T>(column: string, check: Read<T>): T => check(source[column], 'value', failAt(column));
  const orNull = <T>(column: string, check: Read<T>): T | null => (source[column] === null ? null : read(column, check));
  const parsed = <T>(column: string, check: Read<T>): T => {
    let value: unknown;
    try {
      value = JSON.parse(read(column, string));
    } catch (error) {
      if (error instanceof FlowDataError) throw error;
      return failAt(column)('value is not JSON');
    }
    return check(value, 'value', failAt(column));
  };
  return {
    fail: failAt,
    text: (column: string) => read(column, text),
    string: (column: string) => read(column, string),
    textOrNull: (column: string) => orNull(column, string),
    int: (column: string) => read(column, integer),
    intOrNull: (column: string) => orNull(column, integer),
    oneOf: <T extends string>(column: string, values: readonly T[]) => read(column, oneOf(values)),
    oneOfOrNull: <T extends string>(column: string, values: readonly T[]) => orNull(column, oneOf(values)),
    json: parsed,
    jsonOrNull: <T>(column: string, check: Read<T>): T | null => (source[column] === null ? null : parsed(column, check)),
  };
}

type Row = Record<string, unknown>;

/** Назначение флоу; `null` — такого запуска нет или карточку держит не флоу. */
export function readFlowRun(db: DatabaseSync, runId: string): FlowRun | null {
  const run = readRun(db, runId);
  if (run?.kind !== 'flow') return null;
  const c = columns('task_runs', sql(db, 'SELECT * FROM task_runs WHERE id = ?').get(runId) as Row, 'id');
  const state = c.oneOf('state', FLOW_RUN_STATES);
  const reasons = state === 'waiting' ? FLOW_WAIT_REASONS : state === 'paused' ? FLOW_PAUSE_REASONS : null;
  const waitReason = reasons === null ? null : c.oneOf<FlowWaitReason>('wait_reason', reasons);
  if (reasons === null && c.textOrNull('wait_reason') !== null) c.fail('wait_reason')(`state ${state} has no reason`);
  const waits = c.jsonOrNull('wait_json', list(waitEntry)) ?? [];
  if (reasons === null ? waits.length > 0 : state === 'waiting' && waits[0]?.reason !== waitReason) {
    c.fail('wait_json')(`the open reasons do not match state ${state} and reason ${String(waitReason)}`);
  }
  return {
    ...run,
    projectId: c.text('project_id'),
    state,
    route: c.oneOfOrNull('route', FLOW_ROUTES),
    waitReason,
    waits,
    queueSeq: c.intOrNull('queue_seq'),
    headSha: c.textOrNull('head_sha'),
    branch: c.textOrNull('branch'),
    branchSha: c.textOrNull('branch_sha'),
    stages: c.jsonOrNull('stages_json', list(stagePlan)) ?? [],
    parts: c.jsonOrNull('parts_json', list(part)) ?? [],
    previousRunId: c.textOrNull('previous_run_id'),
  };
}

/** Запуск и все, что были до него: каждый продолжает предыдущий. */
export function flowRunChain(db: DatabaseSync, run: FlowRun): FlowRun[] {
  const previous = run.previousRunId === null ? null : readFlowRun(db, run.previousRunId);
  return previous === null ? [run] : [run, ...flowRunChain(db, previous)];
}

export function readFlowProposal(db: DatabaseSync, taskId: string): FlowProposal | null {
  const found = sql(db, 'SELECT * FROM flow_proposals WHERE task_id = ?').get(taskId) as Row | undefined;
  if (!found) return null;
  const c = columns('flow_proposals', found, 'task_id');
  const state = c.oneOf('state', FLOW_PROPOSAL_STATES);
  const content = c.jsonOrNull('content_json', proposalContent);
  if (state === 'ready' && content === null) c.fail('content_json')('a ready proposal has no content');
  return {
    taskId: c.text('task_id'), projectId: c.text('project_id'), version: c.int('version'), attemptId: c.textOrNull('attempt_id'),
    state, reason: c.textOrNull('reason'), action: c.textOrNull('action'), content, workId: c.textOrNull('work_id'),
    createdAt: c.text('created_at'), updatedAt: c.text('updated_at'),
  };
}

function attemptOf(source: Row): FlowAttempt {
  const c = columns('task_attempts', source, 'id');
  return {
    id: c.text('id'), projectId: c.text('project_id'), taskId: c.text('task_id'), runId: c.textOrNull('run_id'),
    round: c.int('round'), stage: c.oneOf('stage', FLOW_ATTEMPT_STAGES), part: c.string('part'), number: c.int('number'),
    parentId: c.textOrNull('parent_id'), startKey: c.text('start_key'), brief: c.string('brief'), input: c.jsonOrNull('input_json', attemptInput),
    criteriaVersion: c.int('criteria_version'), agent: c.text('agent'), agentHash: c.textOrNull('agent_hash'),
    provider: c.text('provider'), model: c.textOrNull('model'), permissionMode: c.oneOf('permission_mode', FLOW_PERMISSION_MODES),
    workId: c.textOrNull('work_id'), sessionId: c.textOrNull('session_id'), baseSha: c.textOrNull('base_sha'),
    copyPath: c.textOrNull('copy_path'), branch: c.textOrNull('branch'), conversationId: c.textOrNull('conversation_id'),
    turnId: c.textOrNull('turn_id'), state: c.oneOf('state', FLOW_ATTEMPT_STATES), reason: c.textOrNull('reason'),
    createdAt: c.text('created_at'), queuedAt: c.textOrNull('queued_at'), startedAt: c.textOrNull('started_at'),
    endedAt: c.textOrNull('ended_at'), updatedAt: c.text('updated_at'),
  };
}

export function readFlowAttempt(db: DatabaseSync, attemptId: string): FlowAttempt | null {
  const found = sql(db, 'SELECT * FROM task_attempts WHERE id = ?').get(attemptId) as Row | undefined;
  return found ? attemptOf(found) : null;
}

/** Все попытки задачи, включая разборы, в порядке создания. */
export function readFlowAttempts(db: DatabaseSync, taskId: string): FlowAttempt[] {
  return (sql(db, 'SELECT * FROM task_attempts WHERE task_id = ? ORDER BY created_at, rowid').all(taskId) as Row[]).map(attemptOf);
}

/** Попытки текущего круга вместе со сделанными до остановки, если запуск её продолжает: у возврата после приёмки круг новый. */
export function flowRoundAttempts(db: DatabaseSync, run: FlowRun): FlowAttempt[] {
  const chain = new Set(flowRunChain(db, run).map(({ id }) => id));
  return readFlowAttempts(db, run.taskId).filter(({ runId, round }) => runId !== null && chain.has(runId) && round === run.round);
}

/** Части, чья работа не слилась с соседними: какая попытка была последней и в каких файлах. Есть ли у части с тех пор готовая работа, здесь не видно. */
export function readFlowPartConflicts(db: DatabaseSync, run: FlowRun): Map<string, { attemptId: string; files: string[] }> {
  const known = new Set(flowRoundAttempts(db, run).map(({ id }) => id));
  return new Map((sql(db, "SELECT attempt_id, data_json FROM task_events WHERE project_id = ? AND task_id = ? AND json_extract(data_json, '$.flow') = 'merge-conflict' ORDER BY seq").all(run.projectId, run.taskId) as Row[])
    .filter((row) => known.has(String(row['attempt_id']))).map((row) => {
      const { part, files } = JSON.parse(String(row['data_json'])) as { part: string; files: string[] };
      return [part, { attemptId: String(row['attempt_id']), files }];
    }));
}

export function readFlowResult(db: DatabaseSync, attemptId: string): FlowResult | null {
  const found = sql(db, `SELECT r.*, a.stage FROM task_results r JOIN task_attempts a ON a.id = r.attempt_id
    WHERE r.attempt_id = ?`).get(attemptId) as Row | undefined;
  if (!found) return null;
  const c = columns('task_results', found, 'attempt_id');
  const stage = c.oneOf('stage', FLOW_ATTEMPT_STAGES);
  const output = stage === 'parse' ? c.jsonOrNull<FlowProposalContent>('output_json', proposalContent)
    : stage === 'review' ? c.jsonOrNull<FlowReviewOutput>('output_json', reviewOutput)
    : stage === 'findings' ? c.jsonOrNull<FlowFindings>('output_json', findingsOutput)
    : stage === 'split' ? c.jsonOrNull<FlowSplitOutput>('output_json', splitOutput)
      : found['output_json'] === null ? null : c.fail('output_json')(`stage ${stage} has no output`);
  return {
    attemptId: c.text('attempt_id'), projectId: c.text('project_id'), taskId: c.text('task_id'), text: c.textOrNull('text'),
    artifacts: c.json('artifacts_json', artifacts), output, codeSha: c.textOrNull('code_sha'), source: c.text('source'),
    submittedAt: c.text('submitted_at'),
  };
}

/** Критерии задачи по порядку, вместе с убранными. */
export function readFlowCriteria(db: DatabaseSync, taskId: string): FlowCriterion[] {
  return (sql(db, 'SELECT * FROM task_criteria WHERE task_id = ? ORDER BY position, id').all(taskId) as Row[]).map((found) => {
    const c = columns('task_criteria', found, 'id');
    return {
      id: c.text('id'), projectId: c.text('project_id'), taskId: c.text('task_id'), position: c.int('position'), text: c.text('text'),
      author: c.oneOf('author', FLOW_AUTHORS), sinceVersion: c.int('since_version'), createdAt: c.text('created_at'), updatedAt: c.text('updated_at'),
      removedAt: c.textOrNull('removed_at'),
    };
  });
}

/** Вердикты задачи по времени. */
export function readFlowChecks(db: DatabaseSync, taskId: string): FlowCheck[] {
  return (sql(db, 'SELECT * FROM task_checks WHERE task_id = ? ORDER BY at, rowid').all(taskId) as Row[]).map((found) => {
    const c = columns('task_checks', found, 'attempt_id');
    return {
      attemptId: c.text('attempt_id'), criterionId: c.text('criterion_id'), projectId: c.text('project_id'), taskId: c.text('task_id'),
      stage: c.oneOf('stage', FLOW_STAGES), codeSha: c.text('code_sha'), criteriaVersion: c.int('criteria_version'),
      verdict: c.oneOf('verdict', FLOW_VERDICTS), expected: c.textOrNull('expected'), actual: c.textOrNull('actual'),
      reason: c.textOrNull('reason'), evidence: c.jsonOrNull('evidence_json', evidence), at: c.text('at'),
    };
  });
}

/** Копия, оставленная на диске: первые имена файлов, которых нет в результате, сколько их всего и размер папки; `null` — не измерен. */
export interface FlowKeptCopy { why: string; files: string[]; total: number; bytes: number | null }
/** Последнее, что записано о копиях задачи, по попыткам. Есть ли папка сейчас, знает хост. */
export function readFlowKeptCopies(db: DatabaseSync, projectId: string, taskId: string): Map<string, FlowKeptCopy> {
  const kept = new Map<string, FlowKeptCopy>();
  for (const row of sql(db, "SELECT attempt_id, data_json FROM task_events WHERE project_id = ? AND task_id = ? AND json_extract(data_json, '$.flow') = 'copy-kept' ORDER BY seq").all(projectId, taskId) as Row[]) {
    const { copy } = JSON.parse(String(row['data_json'])) as { copy?: FlowKeptCopy };
    if (copy) kept.set(String(row['attempt_id']), copy);
    else kept.delete(String(row['attempt_id']));
  }
  return kept;
}

/**
 * Чем сданные проверки и рецензии недовольны: сначала непройденные условия, затем замечания. `current` — только то, что ещё
 * исправлять: условие с тех пор не менялось и не снято, и последний вердикт по нему — провал («не проверено» его не отменяет);
 * замечания — последней рецензии, а данные до смены условий помечены.
 */
export function flowRemarks(db: DatabaseSync, taskId: string, attemptIds: readonly string[], current = false): string[] {
  const criteria = new Map(readFlowCriteria(db, taskId).map((one) => [one.id, one]));
  const checks = readFlowChecks(db, taskId).filter((check) => attemptIds.includes(check.attemptId) && check.verdict !== 'not-checked');
  const stands = (check: FlowCheck): boolean => {
    const criterion = criteria.get(check.criterionId);
    return criterion?.removedAt === null && check.criteriaVersion >= criterion.sinceVersion
      && check === checks.findLast(({ criterionId }) => criterionId === check.criterionId);
  };
  const failed = checks.filter((check) => check.verdict === 'fail' && (!current || stands(check)))
    .map((check) => `${criteria.get(check.criterionId)?.text ?? check.criterionId}: expected ${check.expected}, got ${check.actual}`);
  const reviews = readFlowAttempts(db, taskId).filter(({ id, stage }) => stage === 'review' && attemptIds.includes(id));
  const version = Number(sql(db, 'SELECT criteria_version FROM tasks WHERE id = ?').get(taskId)?.['criteria_version']);
  const notes = (current ? reviews.slice(-1) : reviews).flatMap(({ id, criteriaVersion }) => {
    const output = readFlowResult(db, id)?.output as FlowReviewOutput | null | undefined;
    if (output?.verdict !== 'changes') return [];
    return current && criteriaVersion < version ? output.notes.map((note) => `(said before the criteria changed) ${note}`) : output.notes;
  });
  return [...failed, ...notes];
}

/** Начало ключа вопроса об утверждении плана и ответ, который одного его и утверждает. */
export const FLOW_APPROVAL = 'approve-plan:';
export const FLOW_APPROVE = 'Approve';

export function readFlowQuestions(db: DatabaseSync, taskId: string): FlowQuestion[] {
  return (sql(db, 'SELECT * FROM task_questions WHERE task_id = ? ORDER BY created_at, rowid').all(taskId) as Row[]).map((found) => {
    const c = columns('task_questions', found, 'id');
    return {
      id: c.text('id'), projectId: c.text('project_id'), taskId: c.text('task_id'), runId: c.textOrNull('run_id'),
      round: c.intOrNull('round'), attemptId: c.textOrNull('attempt_id'), recipient: c.text('recipient'), key: c.text('question_key'),
      text: c.text('text'), options: c.jsonOrNull('options_json', list(text)) ?? [], approval: c.text('question_key').startsWith(FLOW_APPROVAL),
      state: c.oneOf('state', ['open', 'answered', 'withdrawn']), answer: c.textOrNull('answer'),
      answeredBy: c.textOrNull('answered_by'), answeredAt: c.textOrNull('answered_at'),
      withdrawnReason: c.textOrNull('withdrawn_reason'), createdAt: c.text('created_at'),
    };
  });
}
/** Ответы человека по задаче или одной попытке: их получает каждое следующее поручение, поэтому обрыв ответ не теряет. */
export const flowAnswers = (db: DatabaseSync, taskId: string, attemptId?: string): { question: string; answer: string }[] =>
  readFlowQuestions(db, taskId).flatMap((one) => (one.answer === null || (attemptId !== undefined && one.attemptId !== attemptId) ? [] : [{ question: one.text, answer: one.answer }]));

/** Реплики анализа по порядку: мнения и ответы на них. */
export interface FlowRemark { attemptId: string; part: string; agent: string; text: string; at: string }
export function readFlowDiscussion(db: DatabaseSync, run: FlowRun, criteriaVersion?: number): FlowRemark[] {
  return flowRoundAttempts(db, run).flatMap((attempt) => {
    if (attempt.stage !== 'discuss' || attempt.state !== 'finished') return [];
    if (criteriaVersion !== undefined && attempt.criteriaVersion !== criteriaVersion) return [];
    const result = readFlowResult(db, attempt.id)!;
    return [{ attemptId: attempt.id, part: attempt.part, agent: attempt.agent, text: result.text ?? '', at: result.submittedAt }];
  });
}
/** Последние выводы анализа по задаче; анализ уже могли сменить изменением. */
export function readFlowFindings(db: DatabaseSync, taskId: string): { runId: string; attemptId: string; findings: FlowFindings } | null {
  const attempt = readFlowAttempts(db, taskId).findLast(({ stage, state }) => stage === 'findings' && state === 'finished');
  return attempt === undefined ? null : { runId: attempt.runId!, attemptId: attempt.id, findings: readFlowResult(db, attempt.id)!.output as FlowFindings };
}
/** По каким выводам готовят или уже делают изменение: их назвал последний разбор. */
export function readFlowChoice(db: DatabaseSync, taskId: string): { findings: FlowFindings; choice: FlowChoice } | null {
  const choice = readFlowAttempts(db, taskId).findLast(({ stage }) => stage === 'parse')?.input?.chosen;
  const findings = choice && readFlowResult(db, choice.attemptId)?.output;
  return choice && findings ? { findings: findings as FlowFindings, choice } : null;
}

export function readFlowDecisions(db: DatabaseSync, taskId: string): FlowDecision[] {
  return (sql(db, 'SELECT * FROM task_decisions WHERE task_id = ? ORDER BY at, rowid').all(taskId) as Row[]).map((found) => {
    const c = columns('task_decisions', found, 'id');
    return {
      id: c.text('id'), projectId: c.text('project_id'), taskId: c.text('task_id'), runId: c.textOrNull('run_id'),
      round: c.intOrNull('round'), attemptId: c.textOrNull('attempt_id'), kind: c.oneOf('kind', FLOW_DECISION_KINDS), codeSha: c.textOrNull('code_sha'),
      criteriaVersion: c.intOrNull('criteria_version'), note: c.textOrNull('note'), undoesId: c.textOrNull('undoes_id'),
      undoUntil: c.textOrNull('undo_until'), actor: c.text('actor'), at: c.text('at'),
    };
  });
}
