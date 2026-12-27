/**
 * Правила флоу (спецификация движка 2026-12-25, §3, §5.2, §7; задача 7.2в): переходы, следующий этап, счёт неудач и
 * порядок очереди. Чистые функции без базы, времени и вендоров. Переход выбирают они, а не модель; незнакомое сочетание
 * состояния и события — `FlowRuleError`, в журнал его пишет вызывающий.
 */
import {
  FLOW_PAUSE_REASONS, FLOW_WAIT_REASONS,
  type FlowAttempt, type FlowAttemptState, type FlowPart, type FlowProposalState, type FlowRun, type FlowStage, type FlowStagePlan, type FlowVerdict,
} from './flow-store.js';

export class FlowRuleError extends Error {
  constructor(subject: 'run' | 'attempt' | 'proposal', state: string, event: string) {
    super(`No flow transition: ${subject} ${state} on ${event}.`);
    this.name = 'FlowRuleError';
  }
}

/** Чего ждёт запуск. */
export type FlowOpenReason = (typeof FLOW_WAIT_REASONS)[number];

export type FlowRunStatus =
  | { state: 'working' | 'review' | 'stopping' | 'released'; reason: null }
  | { state: 'waiting'; reason: FlowOpenReason }
  | { state: 'paused'; reason: (typeof FLOW_PAUSE_REASONS)[number] };

export type FlowRunEvent =
  /** Нужен человек или время. Причин может быть открыто несколько: на карточке остаётся старшая. */
  | { type: 'wait'; reason: FlowOpenReason }
  /** Исход не доказан или процесс доказанно погиб. */
  | { type: 'lose'; reason: (typeof FLOW_PAUSE_REASONS)[number] }
  /** Ответ, «Continue», «Ask again», «Start this stage over», подсказка человека. `open` — старшая из ещё открытых причин. */
  | { type: 'resume'; open: FlowOpenReason | null }
  /** Исход доказан: процесс жив или пришла его сдача. */
  | { type: 'recovered'; open: FlowOpenReason | null }
  /** Все обязательные проверки одного SHA пройдены, ветка выдана. У анализа — выводы сданы. */
  | { type: 'checks-passed' }
  /** Версия условий выросла: проверки повторяются. */
  | { type: 'criteria-changed' }
  | { type: 'accept' }
  /** Выводы анализа прочитаны или отданы на изменение: принимать в них нечего. */
  | { type: 'read' }
  | { type: 'return' }
  | { type: 'stop' }
  /** Выход группы процессов подтверждён, работа в снимке либо копия оставлена с причиной. */
  | { type: 'stopped' };

const WORKING: FlowRunStatus = { state: 'working', reason: null };
const STOPPING: FlowRunStatus = { state: 'stopping', reason: null };
const RELEASED: FlowRunStatus = { state: 'released', reason: null };
const REVIEW: FlowRunStatus = { state: 'review', reason: null };

type RunRow = { [K in FlowRunEvent['type']]?: (current: FlowRunStatus, event: Extract<FlowRunEvent, { type: K }>) => FlowRunStatus | null };

const lost = (_: FlowRunStatus, event: { reason: (typeof FLOW_PAUSE_REASONS)[number] }): FlowRunStatus => ({ state: 'paused', reason: event.reason });
const unchanged = (current: FlowRunStatus): FlowRunStatus => current;
/** Дальше идём, только когда не осталось ни одной открытой причины. */
const goOn = (_: FlowRunStatus, event: { open: FlowOpenReason | null }): FlowRunStatus => (event.open === null ? WORKING : { state: 'waiting', reason: event.open });

/** Таблица «состояние × событие»: чего в ней нет — отказ. */
const RUN_TABLE: Record<FlowRunStatus['state'], RunRow> = {
  working: {
    wait: (_, event) => ({ state: 'waiting', reason: event.reason }),
    lose: lost,
    'checks-passed': () => REVIEW,
    'criteria-changed': unchanged,
    stop: () => STOPPING,
  },
  waiting: { wait: unchanged, lose: lost, resume: goOn, 'criteria-changed': unchanged, stop: () => STOPPING },
  paused: {
    // Причину открыла другая часть: у паузы она старше.
    wait: unchanged,
    // Пока исход не доказан, продолжать нечего: сначала `recovered` или `lose: interrupted`.
    resume: (current, event) => (current.reason === 'unknown' ? null : goOn(current, event)),
    recovered: (current, event) => (current.reason === 'unknown' ? goOn(current, event) : null),
    lose: lost,
    'criteria-changed': unchanged,
    stop: () => STOPPING,
  },
  stopping: {
    // Остановка не подтверждена — резерв держится.
    lose: unchanged,
    stopped: () => RELEASED,
  },
  review: { accept: () => RELEASED, read: () => RELEASED, return: () => WORKING, 'criteria-changed': () => WORKING, stop: () => STOPPING },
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
  /** Чья это реплика (`flowTalk`). */
  part?: string;
  codeSha: string;
  criteriaVersion: number;
  verdicts: { criterionId: string; verdict: FlowVerdict }[];
  /** Решение ревьюера. */
  review?: 'approved' | 'changes';
  /** Человек ответил на `not-checked`: итог больше не считается, этап проверяется ещё раз. */
  answered?: boolean;
}

/** История для счёта неудач, по времени. */
export type FlowFailEvent =
  /** `handIn` — сдача разработчика, которую проверяли. */
  | { type: 'check'; criterionId: string; verdict: FlowVerdict; criteriaVersion: number; handIn: string }
  | { type: 'review'; verdict: 'approved' | 'changes'; handIn: string }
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

/** Критерии и замечания ревью, не пройденные `FLOW_FAIL_LIMIT` раз подряд. Повторная проверка той же сдачи счёт не увеличивает, новая сдача без изменений — увеличивает. */
export function flowStuck(criteria: readonly FlowRuleCriterion[], events: readonly FlowFailEvent[]): FlowStuck {
  const since = new Map(criteria.map((criterion) => [criterion.id, criterion.sinceVersion]));
  /** Сдачи, на которых не прошло. */
  const fails = new Map<string, Set<string>>();
  const failed = (key: string, handIn: string): void => void fails.set(key, (fails.get(key) ?? new Set()).add(handIn));
  for (const event of events) {
    if (event.type === 'return') fails.clear();
    else if (event.type === 'answer') fails.delete(event.criterionId);
    else if (event.type === 'review') {
      if (event.verdict === 'approved') fails.delete('review');
      else failed('review', event.handIn);
    } else if (event.criteriaVersion >= (since.get(event.criterionId) ?? Infinity)) {
      // Вердикт по прежнему тексту критерия и по убранному критерию в счёт не идёт; `not-checked` счёт не меняет.
      if (event.verdict === 'pass') fails.delete(event.criterionId);
      else if (event.verdict === 'fail') failed(event.criterionId, event.handIn);
    }
  }
  const over = (key: string): boolean => (fails.get(key)?.size ?? 0) >= FLOW_FAIL_LIMIT;
  return { criterionIds: criteria.map((criterion) => criterion.id).filter(over), review: over('review') };
}

/** Порядок частей: каждая после тех, от которых зависит. `null` — ссылка на неизвестную часть или круг. */
export function flowPartOrder<P extends Pick<FlowPart, 'id' | 'after'>>(parts: readonly P[]): P[] | null {
  const order: P[] = [];
  while (order.length < parts.length) {
    const next = parts.find((part) => !order.includes(part) && part.after.every((id) => order.some((one) => one.id === id)));
    if (next === undefined) return null;
    order.push(next);
  }
  return order;
}

export type FlowStep =
  /**
   * `part` — часть, которую пора разрабатывать, а в анализе — реплика (`flowTalk`); без неё этап идёт по всей задаче.
   * `beside` — другие части ещё идут: начинать её не обязательно.
   */
  | { kind: 'stage'; stage: FlowStage; part?: string; beside?: true }
  /** Выводы анализа сданы: карточка ждёт человека в Review. */
  | { kind: 'findings' }
  /** `checked: false` — без тестов и ревью: в сдаче видно «not checked». */
  | { kind: 'publish'; checked: boolean }
  /** `waiting / question`: проверяющий не смог проверить. */
  | { kind: 'not-checked'; criterionIds: string[] }
  /** `waiting / criterion`. */
  | ({ kind: 'stuck' } & FlowStuck)
  /** `waiting / rework`. */
  | { kind: 'rework-limit'; reworks: number };

/** Идёт ли попытка рядом с другими: это часть изменения. Реплика обсуждения тоже помечена `part`, но говорят по одному. */
export const flowRunsBeside = ({ stage, part }: Pick<FlowAttempt, 'stage' | 'part'>): boolean => stage === 'develop' && part !== '';

/** Сколько частей одной задачи делают одновременно. */
export const FLOW_PARALLEL_PARTS = 3;

/**
 * Часть, которую пора начать; `null` — пока никакую. Вместе идут только части, у которых всё из `after` уже слито.
 * `redo` — части, чья работа не слилась с соседними: такая ждёт, пока сольются идущие, и делается одна, поэтому второй раз
 * ей конфликтовать не с чем.
 */
export function nextFlowPart(parts: readonly FlowPart[], { made, running, redo }: Record<'made' | 'running' | 'redo', ReadonlySet<string>>): FlowPart | null {
  if (running.size >= FLOW_PARALLEL_PARTS || [...running].some((id) => redo.has(id))) return null;
  const ready = parts.filter(({ id, after }) => !made.has(id) && !running.has(id) && after.every((one) => made.has(one)));
  const again = ready.find(({ id }) => redo.has(id));
  if (again) return running.size === 0 ? again : null;
  return ready[0] ?? null;
}

export interface FlowStepInput {
  /** Этапы запуска. */
  stages: readonly FlowStage[];
  /** Какие из `plan` и `split` уже сделаны в этом флоу: ни Return, ни продолжение их не повторяют. */
  prepared?: readonly FlowStage[];
  criteria: readonly FlowRuleCriterion[];
  criteriaVersion: number;
  /** Внутренняя голова. */
  headSha: string;
  /** Итоги этапов текущего круга по времени: после Return список начинается заново. */
  outcomes: readonly FlowOutcome[];
  /** История неудач запуска. */
  history: readonly FlowFailEvent[];
  /** Сколько раз в этом круге человек разрешил ещё `FLOW_REWORK_LIMIT` возвратов. */
  reworkAllowances?: number;
}

/**
 * Что делать дальше. Проверки считаются только после последней разработки и только по текущим SHA и версии условий:
 * разработка без изменений и тот же SHA проверяются заново. Тесты идут раньше ревью.
 */
export function nextFlowStep(input: FlowStepInput): FlowStep {
  const develop: FlowStep = { kind: 'stage', stage: 'develop' };
  for (const stage of ['plan', 'split'] as const) {
    if (input.stages.includes(stage) && !input.prepared?.includes(stage)) return { kind: 'stage', stage };
  }
  const last = input.outcomes.findLastIndex((outcome) => outcome.stage === 'develop');
  if (last < 0) return develop;
  const current = input.outcomes.slice(last + 1)
    .filter((outcome) => outcome.answered !== true && outcome.codeSha === input.headSha && outcome.criteriaVersion === input.criteriaVersion);
  const tests = input.stages.includes('test');
  const checks = (['test', 'review'] as const).filter((stage) => input.stages.includes(stage));
  let checked = 0;
  for (const stage of checks) {
    // Ревью, сделанное до тестов, не в счёт: тесты в команду добавили после него.
    const at = current.findLastIndex((entry) => entry.stage === stage);
    const outcome = current[at];
    if (!outcome || at < checked) return { kind: 'stage', stage };
    checked = at;
    // Такую сдачу отклоняет `parseFlowSubmission`; повторять из-за неё этап без конца нельзя.
    if (stage === 'review' && (outcome.review === undefined || (tests && outcome.verdicts.length > 0))) {
      throw new Error('A review must hand in a decision, and verdicts only when there is no test stage.');
    }
    // Критерии проверяют тесты, а без них ревьюер.
    const judged = stage === 'test' || !tests ? input.criteria : [];
    const verdictOf = (id: string): FlowVerdict => outcome.verdicts.find((entry) => entry.criterionId === id)?.verdict ?? 'not-checked';
    if (outcome.review === 'changes' || judged.some(({ id }) => verdictOf(id) === 'fail')) {
      const stuck = flowStuck(input.criteria, input.history);
      // Возврат — разработка после проверки: части идут подряд и возвратами не считаются.
      const reworks = input.outcomes.filter((entry, i) => entry.stage === 'develop' && ['test', 'review'].includes(input.outcomes[i - 1]?.stage ?? '')).length;
      const limit = FLOW_REWORK_LIMIT * (1 + (input.reworkAllowances ?? 0));
      if (stuck.review || stuck.criterionIds.length > 0) return { kind: 'stuck', ...stuck };
      return reworks >= limit ? { kind: 'rework-limit', reworks } : develop;
    }
    const unchecked = judged.filter(({ id }) => verdictOf(id) !== 'pass').map(({ id }) => id);
    if (unchecked.length > 0) return { kind: 'not-checked', criterionIds: unchecked };
  }
  if (input.stages.includes('report') && !current.some(({ stage }) => stage === 'report')) return { kind: 'stage', stage: 'report' };
  return { kind: 'publish', checked: checks.length > 0 };
}

/** Сколько агентов ведут анализ. */
export const FLOW_TALKERS = { min: 2, max: 3 } as const;

/**
 * Реплики анализа по порядку: сначала каждый участник даёт своё мнение, не видя чужих, потом все, кроме первого, отвечают
 * остальным. Первый отвечает уже в выводах. Участника находит `flowTalker`.
 */
export function flowTalk(participants: number): string[] {
  const numbers = Array.from({ length: participants }, (_, index) => index + 1);
  return [...numbers.map((number) => `position:${number}`), ...numbers.slice(1).map((number) => `reply:${number}`)];
}
/** Участники обсуждения по порядку. */
export const flowTalkers = ({ stages }: Pick<FlowRun, 'stages'>): FlowStagePlan[] => stages.filter(({ stage }) => stage === 'discuss');
/** Место среди участников того, кто говорит: выводы сдаёт первый. */
export const flowTalker = (part: string): number => (part === '' ? 0 : Number(part.split(':')[1]) - 1);

/** Следующий шаг анализа. Реплика по прежним условиям не считается: обсуждение отвечало на другой вопрос. */
export function nextFindingsStep({ participants, criteriaVersion, outcomes }: { participants: number; criteriaVersion: number; outcomes: readonly FlowOutcome[] }): FlowStep {
  const current = outcomes.filter((outcome) => outcome.criteriaVersion === criteriaVersion);
  const part = flowTalk(participants).find((one) => !current.some((outcome) => outcome.stage === 'discuss' && outcome.part === one));
  if (part !== undefined) return { kind: 'stage', stage: 'discuss', part };
  return current.some(({ stage }) => stage === 'findings') ? { kind: 'findings' } : { kind: 'stage', stage: 'findings' };
}
