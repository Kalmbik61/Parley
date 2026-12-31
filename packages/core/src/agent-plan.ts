import type { WorkSession } from './work/types.js';

export type AgentPlanStatus = 'pending' | 'in_progress' | 'completed';

export interface AgentPlanItem {
  id: string | null;
  subject: string;
  description: string | null;
  activeForm: string | null;
  status: AgentPlanStatus;
  /** Задание исполнителю; нет — шаг делает сама сессия. */
  task?: string;
  /** Номера шагов, которых этот ждёт: только стоящие выше в списке. */
  after?: string[];
  /** Кого предлагает агент. */
  executor?: AgentPlanExecutor;
}

export interface AgentPlanExecutor {
  provider: string;
  model?: string;
  effort?: string;
}

export interface AgentPlanState {
  items: AgentPlanItem[];
  explanation: string | null;
  updatedAt: string;
  partial: boolean;
  /** Только у плана с заданиями: время первой публикации, отличает планы одной сессии друг от друга. */
  startedAt?: string;
}

export interface AgentPlanSummary {
  current: AgentPlanItem | null;
  next: AgentPlanItem | null;
  done: number;
  total: number;
}

export interface AgentPlan extends AgentPlanState {
  omitted: number;
  summary: AgentPlanSummary;
}

/** Результат — объект, JSON-строка или текст ответа инструмента. */
export interface PlanCall {
  name: string;
  input: Record<string, unknown>;
  result?: unknown;
  status: 'running' | 'done' | 'failed' | 'rejected';
  at: string;
}

export const PLAN_ITEMS_LIMIT = 50;
export const PLAN_DESCRIPTION_LIMIT = 4096;
export const PLAN_TASK_LIMIT = 4096;
export const PLAN_STEP_ID_MAX = 999;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function status(value: unknown): AgentPlanStatus {
  return value === 'completed' || value === 'in_progress' ? value : 'pending';
}

function resultValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export function applyPlanCall(plan: AgentPlanState | null, call: PlanCall): AgentPlanState | null {
  const result = resultValue(call.result);
  const object = record(result);
  if (
    call.status !== 'done' ||
    result == null ||
    object?.success === false ||
    object?.is_error === true
  )
    return plan;
  const input = call.input;

  if (call.name === 'TaskCreate') {
    const subject = text(input.subject);
    if (!subject?.trim()) return plan;
    const rawId = record(object?.task)?.id;
    const id =
      typeof rawId === 'string' && rawId.trim()
        ? rawId
        : typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : typeof result === 'string'
            ? (/Task #(\d+) created successfully:/.exec(result)?.[1] ?? null)
            : null;
    const reset =
      plan &&
      ((!plan.partial &&
        plan.items.length > 0 &&
        plan.items.every((item) => item.status === 'completed')) ||
        (id !== null && plan.items.some((item) => item.id === id)));
    const previous = reset ? null : plan;
    return {
      items: [
        ...(previous?.items ?? []),
        {
          id,
          subject,
          description: text(input.description),
          activeForm: text(input.activeForm),
          status: 'pending',
        },
      ],
      explanation: previous?.explanation ?? null,
      updatedAt: call.at,
      partial: (previous?.partial ?? false) || id === null,
    };
  }

  if (call.name === 'TaskUpdate') {
    if (!plan) return plan;
    const id = text(input.taskId);
    const index = id ? plan.items.findIndex((item) => item.id === id) : -1;
    const previousItem = plan.items[index];
    if (previousItem === undefined) return { ...plan, partial: true, updatedAt: call.at };
    if (input.status === 'deleted')
      return { ...plan, items: plan.items.filter((_, i) => i !== index), updatedAt: call.at };
    if (typeof input.subject === 'string' && !input.subject.trim()) return plan;
    const item = { ...previousItem };
    if ('status' in input) item.status = status(input.status);
    if (typeof input.subject === 'string') item.subject = input.subject;
    if ('description' in input) item.description = text(input.description);
    if ('activeForm' in input) item.activeForm = text(input.activeForm);
    return {
      ...plan,
      items: plan.items.map((previous, i) => (i === index ? item : previous)),
      updatedAt: call.at,
    };
  }

  if (call.name === 'TodoWrite' || call.name === 'update_plan') {
    const rows = call.name === 'TodoWrite' ? input.todos : input.plan;
    if (!Array.isArray(rows)) return plan;
    const items: AgentPlanItem[] = [];
    let partial = false;
    for (const row of rows) {
      const entry = record(row);
      const subject = text(call.name === 'TodoWrite' ? entry?.content : entry?.step);
      if (!subject?.trim()) {
        partial = true;
        continue;
      }
      items.push({
        id: null,
        subject,
        description: null,
        activeForm: text(entry?.activeForm),
        status: status(entry?.status),
      });
    }
    return {
      items,
      explanation: call.name === 'update_plan' ? text(input.explanation) : null,
      updatedAt: call.at,
      partial,
    };
  }
  return plan;
}

function capItem(item: AgentPlanItem): AgentPlanItem {
  const description = item.description;
  return description && description.length > PLAN_DESCRIPTION_LIMIT
    ? { ...item, description: description.slice(0, PLAN_DESCRIPTION_LIMIT - 1) + '…' }
    : { ...item };
}

export function capPlan(plan: AgentPlanState): AgentPlan {
  const current = plan.items.find((item) => item.status === 'in_progress') ?? null;
  const next = current ? null : (plan.items.find((item) => item.status === 'pending') ?? null);
  const selected = current ?? next;
  const items = plan.items.slice(0, PLAN_ITEMS_LIMIT);
  if (selected && !items.includes(selected)) items[items.length - 1] = selected;
  return {
    ...plan,
    items: items.map(capItem),
    omitted: plan.items.length - items.length,
    summary: {
      current: current ? capItem(current) : null,
      next: next ? capItem(next) : null,
      done: plan.items.filter((item) => item.status === 'completed').length,
      total: plan.items.length,
    },
  };
}

export function planSummary(plan: AgentPlan): AgentPlanSummary {
  return plan.summary;
}

/** The latest confirmed snapshot wins; explicit clearing also supersedes older native history. */
export function latestAgentPlan(published: AgentPlanState | undefined, native: AgentPlan | null | undefined): AgentPlan | null {
  if (published === undefined) return native ?? null;
  // Пока в плане с заданиями есть несделанные шаги, по ним запускают исполнителей: родной список CLI его не заменяет.
  const open = published.items.some((item) => item.task !== undefined) && published.items.some((item) => item.status !== 'completed');
  if (!open && native != null && Date.parse(native.updatedAt) > Date.parse(published.updatedAt)) return native;
  return capPlan(published);
}

/** Bounded persisted snapshots are validated before the map reaches either host or renderer. */
export function isPublishedAgentPlan(value: unknown): value is AgentPlanState {
  const plan = record(value);
  if (!plan || !Array.isArray(plan.items) || plan.items.length > PLAN_ITEMS_LIMIT || plan.partial !== false ||
      typeof plan.updatedAt !== 'string' || !Number.isFinite(Date.parse(plan.updatedAt)) ||
      !(plan.explanation === null || (typeof plan.explanation === 'string' && plan.explanation.length <= PLAN_DESCRIPTION_LIMIT))) return false;
  return plan.items.every((value: unknown) => {
    const item = record(value);
    return item !== null && typeof item.id === 'string' && typeof item.subject === 'string' &&
      item.subject.trim().length > 0 && item.subject.length <= 512 &&
      ['pending', 'in_progress', 'completed'].includes(String(item.status)) && item.activeForm === null &&
      (item.description === null || (typeof item.description === 'string' && item.description.length <= PLAN_DESCRIPTION_LIMIT));
  });
}

const isStepId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,2}$/.test(value);
const isIsoTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isName = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 200;

/** Мусор в необязательных полях плана отбрасывается на месте: из-за него карта не бракуется (проверка выше). */
export function normalizePlanFields(plan: AgentPlanState): void {
  if (!isIsoTime(plan.startedAt)) delete plan.startedAt;
  for (const item of plan.items) {
    if (typeof item.task !== 'string' || item.task.trim() === '' || item.task.length > PLAN_TASK_LIMIT) delete item.task;
    const after: unknown = item.after;
    if (!Array.isArray(after) || after.length === 0 || after.length > PLAN_ITEMS_LIMIT || !after.every(isStepId)) delete item.after;
    const executor = record(item.executor);
    if (executor === null || !isName(executor['provider'])) delete item.executor;
    else {
      item.executor = {
        provider: executor['provider'],
        ...(isName(executor['model']) ? { model: executor['model'] } : {}),
        ...(isName(executor['effort']) ? { effort: executor['effort'] } : {}),
      };
    }
  }
}

export function isPlanStep(value: unknown): value is { plan: string; step: string } {
  const link = record(value);
  return link !== null && isIsoTime(link['plan']) && isStepId(link['step']);
}

export type PlanStepState =
  | 'done'
  | 'failed'
  | 'submitted'
  | 'queued'
  | 'launching'
  | 'waiting'
  | 'stopped'
  | 'working'
  /** Делает сама сессия. */
  | 'own'
  | 'blocked'
  | 'ready'
  /** Сделает сама сессия. */
  | 'planned';

export type PlanStepSession = Pick<
  WorkSession,
  'id' | 'createdBy' | 'planStep' | 'lifecycle' | 'result' | 'summary' | 'stuck' | 'autoSleep' | 'queued'
>;

export interface PlanStep<S extends PlanStepSession = PlanStepSession> {
  item: AgentPlanItem;
  state: PlanStepState;
  executor: S | null;
  /** Номера из `after`, шаги которых ещё не сделаны. */
  pendingAfter: string[];
  /** Только у `failed`: первая непустая строка отчёта исполнителя. */
  reason: string | null;
}

function executorState(session: PlanStepSession, waiting: boolean): PlanStepState {
  if (session.result === 'failed') return 'failed';
  if (session.result === 'done') return 'submitted';
  if (session.lifecycle === 'pending') return session.queued != null ? 'queued' : 'launching';
  if (session.lifecycle === 'closed') return 'stopped';
  if (session.stuck != null || waiting) return 'waiting';
  return session.lifecycle === 'sleeping' && session.autoSleep == null ? 'stopped' : 'working';
}

/**
 * Состояние шагов плана сессии `hostId` — одна функция для хоста и окна. `waiting` — id сессий, которые сейчас ждут
 * человека: это живое состояние, в карте его нет. Исполнитель шага — последняя по порядку карты сессия хозяина с этой
 * парой «план, номер».
 */
export function planSteps<S extends PlanStepSession>(
  plan: AgentPlanState,
  hostId: string,
  sessions: readonly S[],
  waiting: ReadonlySet<string> = new Set(),
): PlanStep<S>[] {
  const executors = new Map<string, S>();
  if (plan.startedAt !== undefined) {
    for (const session of sessions) {
      if (session.createdBy === hostId && session.planStep?.plan === plan.startedAt) executors.set(session.planStep.step, session);
    }
  }
  const done = new Set(plan.items.filter((item) => item.status === 'completed').map((item) => item.id));
  return plan.items.map((item) => {
    const executor = (item.id === null ? undefined : executors.get(item.id)) ?? null;
    const pendingAfter = (item.after ?? []).filter((id) => !done.has(id));
    const state: PlanStepState =
      item.status === 'completed' ? 'done'
      : executor !== null ? executorState(executor, waiting.has(executor.id))
      : item.status === 'in_progress' ? 'own'
      : pendingAfter.length > 0 ? 'blocked'
      : item.task !== undefined ? 'ready'
      : 'planned';
    const reason = state === 'failed' ? (executor?.summary?.split('\n').find((line) => line.trim() !== '')?.trim() ?? null) : null;
    return { item, state, executor, pendingAfter, reason };
  });
}

const BUSY_STATES: ReadonlySet<PlanStepState> = new Set(['launching', 'queued', 'waiting', 'working', 'submitted']);

/** Исполнитель занят: шаг нельзя ни убрать из плана, ни запустить заново. Закрытая сессия никого не занимает. */
export function isExecutorBusy(step: PlanStep): boolean {
  return step.executor !== null && step.executor.lifecycle !== 'closed' && BUSY_STATES.has(step.state);
}

export type PlanStepLaunchRefusal = 'no-task' | 'done' | 'waiting-after' | 'busy';

/** Почему шаг нельзя запустить (`null` — можно); номера и сессию для отказа называет `step`. Хозяина и работу проверяет хост. */
export function planStepLaunchRefusal(step: PlanStep): PlanStepLaunchRefusal | null {
  if (step.item.task === undefined) return 'no-task';
  if (step.state === 'done') return 'done';
  if (step.pendingAfter.length > 0) return 'waiting-after';
  return isExecutorBusy(step) ? 'busy' : null;
}
