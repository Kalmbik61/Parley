/**
 * Правила флоу (спецификация движка 2026-12-25, §3, §5.2, §7; задача 7.2в): переходы, следующий этап, счёт неудач и
 * порядок очереди. Чистые функции без базы, времени и вендоров. Переход выбирают они, а не модель; незнакомое сочетание
 * состояния и события — `FlowRuleError`, в журнал его пишет вызывающий.
 */
import {
  FLOW_PAUSE_REASONS, FLOW_WAIT_REASONS,
  type FlowAttemptState, type FlowProposalState, type FlowStage, type FlowVerdict,
} from './flow-store.js';

export class FlowRuleError extends Error {
  constructor(subject: 'run' | 'attempt' | 'proposal', state: string, event: string) {
    super(`No flow transition: ${subject} ${state} on ${event}.`);
    this.name = 'FlowRuleError';
  }
}

export type FlowRunStatus =
  | { state: 'working' | 'review' | 'stopping' | 'released'; reason: null }
  | { state: 'waiting'; reason: (typeof FLOW_WAIT_REASONS)[number] }
  | { state: 'paused'; reason: (typeof FLOW_PAUSE_REASONS)[number] };

export type FlowRunEvent =
  /** Нужен человек или время. */
  | { type: 'wait'; reason: (typeof FLOW_WAIT_REASONS)[number] }
  /** Исход не доказан или процесс доказанно погиб. */
  | { type: 'lose'; reason: (typeof FLOW_PAUSE_REASONS)[number] }
  /** Ответ, «Continue», «Ask again», «Start this stage over», подсказка человека. */
  | { type: 'resume' }
  /** Все обязательные проверки одного SHA пройдены, ветка выдана. */
  | { type: 'checks-passed' }
  /** Версия условий выросла: проверки повторяются. */
  | { type: 'criteria-changed' }
  | { type: 'accept' }
  | { type: 'return' }
  | { type: 'stop' }
  /** Выход группы процессов подтверждён, работа сохранена. */
  | { type: 'stopped' };

const WORKING: FlowRunStatus = { state: 'working', reason: null };
const STOPPING: FlowRunStatus = { state: 'stopping', reason: null };
const RELEASED: FlowRunStatus = { state: 'released', reason: null };
const REVIEW: FlowRunStatus = { state: 'review', reason: null };

type RunRow = { [K in FlowRunEvent['type']]?: (current: FlowRunStatus, event: Extract<FlowRunEvent, { type: K }>) => FlowRunStatus | null };

const lost = (_: FlowRunStatus, event: { reason: (typeof FLOW_PAUSE_REASONS)[number] }): FlowRunStatus => ({ state: 'paused', reason: event.reason });
const unchanged = (current: FlowRunStatus): FlowRunStatus => current;

/** Таблица «состояние × событие»: чего в ней нет — отказ. */
const RUN_TABLE: Record<FlowRunStatus['state'], RunRow> = {
  working: {
    wait: (_, event) => ({ state: 'waiting', reason: event.reason }),
    lose: lost,
    'checks-passed': () => REVIEW,
    'criteria-changed': unchanged,
    stop: () => STOPPING,
  },
  waiting: { lose: lost, resume: () => WORKING, 'criteria-changed': unchanged, stop: () => STOPPING },
  paused: {
    // Пока исход не доказан, продолжать нечего: сначала `lose: interrupted`.
    resume: (current) => (current.reason === 'unknown' ? null : WORKING),
    lose: lost,
    'criteria-changed': unchanged,
    stop: () => STOPPING,
  },
  stopping: {
    // Остановка не подтверждена — резерв держится.
    lose: unchanged,
    stopped: () => RELEASED,
  },
  review: { accept: () => RELEASED, return: () => WORKING, 'criteria-changed': () => WORKING, stop: () => STOPPING },
  released: {},
};

export function flowRunTransition(current: FlowRunStatus, event: FlowRunEvent): FlowRunStatus {
  const step = RUN_TABLE[current.state]?.[event.type] as ((c: FlowRunStatus, e: FlowRunEvent) => FlowRunStatus | null) | undefined;
  const next = step?.(current, event) ?? null;
  if (next === null) throw new FlowRuleError('run', current.reason === null ? current.state : `${current.state}/${current.reason}`, event.type);
  return next;
}

export type FlowAttemptEvent =
  /** Намерение старта записано, процесс ещё не создан. */
  | 'start'
  /** Процесс есть. */
  | 'started'
  /** Квитанция сдачи. */
  | 'submit'
  /** Ход кончился и группа процессов вышла после сдачи. */
  | 'finish'
  | 'give-up'
  /** Процесс доказанно не запускался. */
  | 'refuse'
  /** Исход не доказан. */
  | 'lose'
  /** Процесс доказанно погиб. */
  | 'die'
  /** «Continue» или «Ask again» той же сессии. */
  | 'continue'
  /** Остановка подтверждена. */
  | 'cancel';

const ATTEMPT_TABLE: Record<FlowAttemptState, Partial<Record<FlowAttemptEvent, FlowAttemptState>>> = {
  reserved: { start: 'starting', refuse: 'refused', cancel: 'cancelled' },
  // Сдача доказывает, что процесс шёл, даже если его PID ещё не записан.
  starting: { started: 'running', submit: 'submitted', refuse: 'refused', lose: 'unknown', die: 'interrupted', cancel: 'cancelled' },
  running: { submit: 'submitted', 'give-up': 'not-submitted', lose: 'unknown', die: 'interrupted', cancel: 'cancelled' },
  submitted: { finish: 'finished', lose: 'unknown', cancel: 'cancelled' },
  'not-submitted': { continue: 'starting', cancel: 'cancelled' },
  interrupted: { continue: 'starting', cancel: 'cancelled' },
  // `cancel` здесь нет: сначала доказать исход.
  unknown: { started: 'running', submit: 'submitted', die: 'interrupted' },
  finished: {},
  cancelled: {},
  refused: {},
};

export function flowAttemptTransition(state: FlowAttemptState, event: FlowAttemptEvent): FlowAttemptState {
  const next = ATTEMPT_TABLE[state]?.[event];
  if (next === undefined) throw new FlowRuleError('attempt', state, event);
  return next;
}

/** Попытка отдала место следующей: ровно тогда у строки стоит `ended_at` (ограничение таблицы). */
export const flowAttemptEnded = (state: FlowAttemptState): boolean => state === 'finished' || state === 'cancelled' || state === 'refused';

export type FlowProposalEvent = 'parse' | 'parsed' | 'parse-failed' | 'edit' | 'start' | 'dismiss';

const PROPOSAL_TABLE: Record<FlowProposalState | 'none', Partial<Record<FlowProposalEvent, FlowProposalState>>> = {
  none: { parse: 'parsing' },
  parsing: { parsed: 'ready', 'parse-failed': 'failed', dismiss: 'dismissed' },
  ready: { edit: 'ready', start: 'ready', parse: 'parsing', dismiss: 'dismissed' },
  failed: { parse: 'parsing', dismiss: 'dismissed' },
  // Поздний ответ разбора предложение не меняет: `parsed` здесь нет.
  dismissed: { parse: 'parsing' },
};

export function flowProposalTransition(state: FlowProposalState | 'none', event: FlowProposalEvent): FlowProposalState {
  const next = PROPOSAL_TABLE[state]?.[event];
  if (next === undefined) throw new FlowRuleError('proposal', state, event);
  return next;
}

/** Действующий критерий. */
export interface FlowRuleCriterion {
  id: string;
  sinceVersion: number;
}

/** Итог этапа: сдача разработки, тестов или ревью. */
export interface FlowOutcome {
  stage: FlowStage;
  codeSha: string;
  criteriaVersion: number;
  verdicts: { criterionId: string; verdict: FlowVerdict }[];
  /** Решение ревьюера. */
  review?: 'approved' | 'changes';
}

/** История для счёта неудач, по времени. */
export type FlowFailEvent =
  | { type: 'check'; criterionId: string; verdict: FlowVerdict; criteriaVersion: number }
  | { type: 'review'; verdict: 'approved' | 'changes' }
  /** Ответ человека на остановку: `criterionId` или замечания ревью (`review`). */
  | { type: 'answer'; criterionId: string | 'review' }
  | { type: 'return' };

/** Неудач подряд, после которых зовут человека (§7). */
export const FLOW_FAIL_LIMIT = 3;
/** Возвратов в разработку за один круг: критерии могут ломаться по очереди без конца (m-15273). */
export const FLOW_REWORK_LIMIT = 6;

export interface FlowStuck {
  criterionIds: string[];
  review: boolean;
}

/** Критерии и замечания ревью, не пройденные `FLOW_FAIL_LIMIT` раз подряд. */
export function flowStuck(criteria: readonly FlowRuleCriterion[], events: readonly FlowFailEvent[]): FlowStuck {
  const since = new Map(criteria.map((criterion) => [criterion.id, criterion.sinceVersion]));
  const fails = new Map<string, number>();
  for (const event of events) {
    if (event.type === 'return') fails.clear();
    else if (event.type === 'answer') fails.delete(event.criterionId);
    else if (event.type === 'review') {
      if (event.verdict === 'approved') fails.delete('review');
      else fails.set('review', (fails.get('review') ?? 0) + 1);
    } else if (event.criteriaVersion >= (since.get(event.criterionId) ?? Infinity)) {
      // Вердикт по прежнему тексту критерия и по убранному критерию в счёт не идёт; `not-checked` счёт не меняет.
      if (event.verdict === 'pass') fails.delete(event.criterionId);
      else if (event.verdict === 'fail') fails.set(event.criterionId, (fails.get(event.criterionId) ?? 0) + 1);
    }
  }
  const over = (key: string): boolean => (fails.get(key) ?? 0) >= FLOW_FAIL_LIMIT;
  return { criterionIds: criteria.map((criterion) => criterion.id).filter(over), review: over('review') };
}

export type FlowStep =
  | { kind: 'stage'; stage: FlowStage }
  /** `checked: false` — без тестов и ревью: в сдаче видно «not checked». */
  | { kind: 'publish'; checked: boolean }
  /** `waiting / question`: проверяющий не смог проверить. */
  | { kind: 'not-checked'; criterionIds: string[] }
  /** `waiting / criterion`. */
  | ({ kind: 'stuck'; reworks: number } & FlowStuck);

export interface FlowStepInput {
  /** Этапы запуска. */
  stages: readonly FlowStage[];
  criteria: readonly FlowRuleCriterion[];
  criteriaVersion: number;
  /** Внутренняя голова. */
  headSha: string;
  /** Итоги этапов текущего круга по времени: после Return список начинается заново. */
  outcomes: readonly FlowOutcome[];
  /** История неудач всей задачи. */
  history: readonly FlowFailEvent[];
  /** Человек уже разрешил идти дальше после предела возвратов столько раз. */
  reworkAllowances?: number;
}

/**
 * Что делать дальше. Проверки считаются только после последней разработки и только по текущим SHA и версии условий:
 * разработка без изменений и тот же SHA проверяются заново. Тесты идут раньше ревью.
 */
export function nextFlowStep(input: FlowStepInput): FlowStep {
  const develop: FlowStep = { kind: 'stage', stage: 'develop' };
  const last = input.outcomes.findLastIndex((outcome) => outcome.stage === 'develop');
  if (last < 0) return develop;
  const current = input.outcomes.slice(last + 1)
    .filter((outcome) => outcome.codeSha === input.headSha && outcome.criteriaVersion === input.criteriaVersion);
  const tests = input.stages.includes('test');
  const checks = (['test', 'review'] as const).filter((stage) => input.stages.includes(stage));
  for (const stage of checks) {
    const outcome = current.findLast((entry) => entry.stage === stage);
    if (!outcome) return { kind: 'stage', stage };
    // Критерии проверяют тесты, а без них ревьюер.
    const judged = stage === 'test' || !tests ? input.criteria : [];
    const verdictOf = (id: string): FlowVerdict => outcome.verdicts.find((entry) => entry.criterionId === id)?.verdict ?? 'not-checked';
    if (outcome.review === 'changes' || judged.some(({ id }) => verdictOf(id) === 'fail')) {
      const stuck = flowStuck(input.criteria, input.history);
      const reworks = input.outcomes.filter((entry) => entry.stage === 'develop').length - 1;
      const limit = FLOW_REWORK_LIMIT * (1 + (input.reworkAllowances ?? 0));
      return stuck.review || stuck.criterionIds.length > 0 || reworks >= limit ? { kind: 'stuck', reworks, ...stuck } : develop;
    }
    const unchecked = judged.filter(({ id }) => verdictOf(id) !== 'pass').map(({ id }) => id);
    if (unchecked.length > 0) return { kind: 'not-checked', criterionIds: unchecked };
    if (stage === 'review' && outcome.review !== 'approved') return { kind: 'stage', stage };
  }
  return { kind: 'publish', checked: checks.length > 0 };
}

/** Флоу в очереди проекта. `launch`: этап ждёт запуска, копия готовится или запускать нечего. */
export interface FlowQueueItem {
  runId: string;
  queueSeq: number;
  status: FlowRunStatus;
  launch: 'ready' | 'preparing' | 'none';
}

/**
 * Чей этап передать в очередь машины (§5.2): по одному, в порядке Start. Пока ранний готовит копию, поздний ждёт.
 * Флоу, который ждёт человека, лимит или паузу, никого не держит.
 */
export function nextFlowLaunch(items: readonly FlowQueueItem[]): string | null {
  const [first] = items.filter((item) => item.status.state === 'working' && item.launch !== 'none')
    .sort((a, b) => a.queueSeq - b.queueSeq || a.runId.localeCompare(b.runId));
  return first?.launch === 'ready' ? first.runId : null;
}
