import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  PLAN_DESCRIPTION_LIMIT,
  PLAN_ITEMS_LIMIT,
  PLAN_STEP_ID_MAX,
  PLAN_TASK_LIMIT,
  isExecutorBusy,
  planSteps,
  type AgentPlanExecutor,
  type AgentPlanItem,
  type AgentPlanState,
  type AgentPlanStatus,
} from '../agent-plan.js';
import { mayPublishTaskPlan } from '../recipes/start-rules.js';
import { updateMap } from '../work/store.js';
import type { WorkMap } from '../work/types.js';
import type { McpContext } from './context.js';

export const AGENT_PLAN_TOOL: Tool = {
  name: 'publish_agent_plan',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  description: 'Publish your own execution steps to the human’s agent card and the plan panel of your chat: the full list before multi-step work, updated as steps change; an empty list clears it. Changes no room assignments. Use explanation for blockers.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['steps'],
    properties: {
      steps: { type: 'array', maxItems: PLAN_ITEMS_LIMIT, items: {
        type: 'object', additionalProperties: false, required: ['step', 'status'],
        properties: {
          step: { type: 'string', minLength: 1, maxLength: 512 },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          description: { type: 'string', maxLength: PLAN_DESCRIPTION_LIMIT },
        },
      } },
      explanation: { type: 'string', maxLength: PLAN_DESCRIPTION_LIMIT },
    },
  },
};

const STEP_ID = { type: 'integer', minimum: 1, maximum: PLAN_STEP_ID_MAX };
const STEPS = AGENT_PLAN_TOOL.inputSchema.properties!['steps'] as { items: { properties: object } };
const EXECUTOR_KEYS = ['provider', 'model', 'effort'] as const;

/** Расширенный вариант для сессии, которую начал человек (`tools/list`); право проверяет запись, а не эта схема. */
export const TASK_PLAN_TOOL: Tool = {
  ...AGENT_PLAN_TOOL,
  description: `${AGENT_PLAN_TOOL.description} Give steps a task when the human asks or at least two parts can go to other sessions; small edits and your own steps get none. A task is a self-contained brief, as its executor does not see this conversation: goal, files, expected result, how to check, and the branch or path if the work is not in the project folder. Such a plan gives every step a permanent id (never reuse a removed one); after lists only real dependencies (earlier ids); executor is a suggestion. Resend the full list: omitted task, after, executor and description of a known id are kept; "", [] or {} removes. Start a new plan only after clearing or finishing the previous one. No step starts by itself: the human starts it in the plan panel, or you with create_session planStep. Unless the human asked you to run it all, show the plan and let them choose; if they did, start ready steps yourself. Running the plan includes a local commit for each accepted step, never a push. Before the first launch tell the human in one or two sentences what the steps are and that each accepted step is committed locally. If they asked you to run it all, say this too, but do not wait for a reply; otherwise wait for their choice. After an executor reports done, check the result, bring its changes into your branch and commit them, also when it worked in the project folder; only then mark the step completed and close the executor. Do not tell executors to leave work uncommitted. If the human asked for no commits or the project has no git, run the steps one at a time in the project folder, without worktree. Before you start a step of your own, mark the steps it waits for completed. A step's executor keeps its own plan without tasks.`,
  inputSchema: {
    ...AGENT_PLAN_TOOL.inputSchema,
    properties: {
      ...AGENT_PLAN_TOOL.inputSchema.properties,
      steps: {
        ...STEPS,
        items: {
          ...STEPS.items,
          properties: {
            ...STEPS.items.properties,
            id: STEP_ID,
            task: { type: 'string', maxLength: PLAN_TASK_LIMIT },
            after: { type: 'array', maxItems: PLAN_ITEMS_LIMIT, items: STEP_ID },
            executor: {
              type: 'object', additionalProperties: false,
              properties: Object.fromEntries(EXECUTOR_KEYS.map((key) => [key, { type: 'string', maxLength: 200 }])),
            },
          },
        },
      },
    },
  },
};

/** Отдал ли каталог этой сессии расширенную схему плана — то же право, что у `planStep`, без второго чтения карты. */
export const offersTaskPlan = (listed: readonly Tool[]): boolean => listed.some((tool) =>
  tool.name === AGENT_PLAN_TOOL.name && 'task' in ((tool.inputSchema.properties?.['steps'] as typeof STEPS).items.properties));

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function text(value: unknown, max: number, required = false): string | null {
  if (value === undefined && !required) return null;
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()))
    throw new Error(`Plan text must be ${required ? 'nonempty and ' : ''}at most ${max} characters`);
  return value;
}

function stepId(value: unknown): string {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > PLAN_STEP_ID_MAX)
    throw new Error(`Step id and after entries must be integers from 1 to ${PLAN_STEP_ID_MAX}`);
  return String(value);
}

/** Пустой объект — «убрать исполнителя». */
function executorArg(value: unknown): AgentPlanExecutor | null {
  if (!record(value) || Object.keys(value).some((key) => !(EXECUTOR_KEYS as readonly string[]).includes(key)))
    throw new Error('executor accepts only provider, model and effort');
  const entries = Object.entries(value).map(([key, field]) => [key, text(field, 200, false)] as const).filter(([, field]) => field);
  if (entries.length === 0) return null;
  const executor = Object.fromEntries(entries) as unknown as AgentPlanExecutor;
  if (!executor.provider) throw new Error('executor needs a provider');
  return executor;
}

/** Шаг из вызова: `undefined` — поле опущено, `null` у `task` и `executor` — убрать. */
interface StepInput {
  id: string | undefined;
  subject: string;
  status: AgentPlanStatus;
  description: string | null | undefined;
  task: string | null | undefined;
  after: string[] | undefined;
  executor: AgentPlanExecutor | null | undefined;
}

function stepInput(value: unknown): StepInput {
  if (!record(value) || Object.keys(value).some((key) => !['step', 'status', 'description', 'id', 'task', 'after', 'executor'].includes(key)) ||
      !['pending', 'in_progress', 'completed'].includes(String(value.status)))
    throw new Error('Each step requires step and status: pending, in_progress or completed; description is optional');
  if (value.after !== undefined && (!Array.isArray(value.after) || value.after.length > PLAN_ITEMS_LIMIT))
    throw new Error('after must be a list of step ids');
  const task = value.task === undefined ? undefined : text(value.task, PLAN_TASK_LIMIT, false);
  return {
    id: value.id === undefined ? undefined : stepId(value.id),
    subject: text(value.step, 512, true)!,
    status: value.status as AgentPlanStatus,
    description: value.description === undefined ? undefined : text(value.description, PLAN_DESCRIPTION_LIMIT),
    task: task === undefined ? undefined : task?.trim() ? task : null,
    after: value.after === undefined ? undefined : [...new Set((value.after as unknown[]).map(stepId))],
    executor: value.executor === undefined ? undefined : executorArg(value.executor),
  };
}

/** Опущенные поля известного номера берутся из прежнего шага того же плана, пустые убирают значение. */
function mergeStep(input: StepInput, index: number, previous: AgentPlanItem | undefined): AgentPlanItem {
  const task = input.task === undefined ? previous?.task : (input.task ?? undefined);
  const after = input.after ?? previous?.after;
  const executor = input.executor === undefined ? previous?.executor : (input.executor ?? undefined);
  const description = input.description === undefined ? (previous?.description ?? null) : input.description || null;
  return {
    id: input.id ?? String(index + 1),
    subject: input.subject,
    status: input.status,
    description,
    activeForm: null,
    ...(task === undefined ? {} : { task }),
    ...(after === undefined || after.length === 0 ? {} : { after }),
    ...(executor === undefined ? {} : { executor }),
  };
}

function checkTaskPlan(rows: StepInput[], items: AgentPlanItem[]): void {
  if (rows.some((row) => row.id === undefined))
    throw new Error('In a plan with tasks every step needs its id (1-999): repeat the known numbers and give new steps new ones');
  const above = new Set<string>();
  for (const item of items) {
    if (above.has(item.id!)) throw new Error(`Step id ${item.id} is repeated`);
    const wrong = item.after?.find((id) => !above.has(id));
    if (wrong !== undefined) throw new Error(`Step ${item.id} waits for ${wrong}: after may only name steps listed above it`);
    above.add(item.id!);
  }
}

/** Номер убранного шага, у которого был исполнитель, новому не достаётся: шаг получил бы чужие «сдан» или «не вышло». */
function checkReusedIds(map: WorkMap, sessionId: string, previous: AgentPlanState, items: AgentPlanItem[]): void {
  const worked = new Map(map.sessions
    .filter((row) => row.createdBy === sessionId && row.planStep?.plan === previous.startedAt)
    .map((row) => [row.planStep!.step, row.id]));
  const known = new Set(previous.items.map((item) => item.id));
  const reused = items.find((item) => !known.has(item.id) && worked.has(item.id!));
  if (reused === undefined) return;
  const taken = new Set([...worked.keys(), ...items.map((item) => item.id!)]);
  let free = 1;
  while (taken.has(String(free))) free += 1;
  throw new Error(`Step id ${reused.id} belonged to a removed step that session ${worked.get(reused.id!)} worked on: give the new step an unused id, for example ${free}`);
}

export async function publishAgentPlan(context: McpContext, args: Record<string, unknown>): Promise<unknown> {
  const { sessionId } = context;
  if (sessionId === null) throw new Error('Publishing a plan requires a Parley session');
  if (Object.keys(args).some(key => !['steps', 'explanation'].includes(key)) ||
      !Array.isArray(args.steps) || args.steps.length > PLAN_ITEMS_LIMIT)
    throw new Error(`Provide only steps (at most ${PLAN_ITEMS_LIMIT}) and optional explanation; the caller identity is fixed`);
  const rows = args.steps.map(stepInput);
  const taskFields = rows.some((row) => row.id !== undefined || row.task !== undefined || row.after !== undefined || row.executor !== undefined);
  const explanation = text(args.explanation, PLAN_DESCRIPTION_LIMIT);
  let steps: { id: number; status: AgentPlanStatus; session?: string }[] | undefined;
  // Прежний план и исполнители читаются внутри записи: иначе запуск шага мог бы пройти между чтением и записью.
  await updateMap(context.projectPath, context.workId, map => {
    const session = map.sessions.find(row => row.id === sessionId);
    if (session === undefined || session.lifecycle === 'closed' || map.work.status !== 'active')
      throw new Error('Publishing a plan requires an open session in an active workspace');
    const eligible = mayPublishTaskPlan(map, sessionId);
    const refuse = () => new Error('id, task, after and executor are only for a session the human started, not one created by another session, a recipe, a swarm or Parley. Publish a plain plan with step and status');
    if (taskFields && !eligible) throw refuse();

    const previous = session.agentPlan?.startedAt === undefined ? undefined : session.agentPlan;
    const unfinished = previous?.items.some((item) => item.status !== 'completed') ?? false;
    // Новый план: прежнего нет или он весь сделан, а в новом списке сделанных шагов нет.
    const fresh = previous === undefined || (!unfinished && !rows.some((row) => row.status === 'completed'));
    const known = new Map((fresh ? [] : previous!.items).map((item) => [item.id, item]));
    let items = rows.map((row, index) => mergeStep(row, index, row.id === undefined ? undefined : known.get(row.id)));
    const tasked = items.some((item) => item.task !== undefined);
    if (tasked) {
      if (!eligible) throw refuse();
      checkTaskPlan(rows, items);
      if (!fresh) checkReusedIds(map, sessionId, previous!, items);
    } else {
      // Без номеров задания не сольются, и план с заданиями молча пропал бы.
      if (unfinished && rows.some((row) => row.id === undefined))
        throw new Error('Your plan has tasks: send the id of every step, or clear it first with an empty list');
      if (rows.some((row) => row.after?.length || row.executor))
        throw new Error('after and executor belong to a plan where at least one step has a task');
      items = rows.map((row, index) => ({
        id: String(index + 1), subject: row.subject, status: row.status,
        description: row.description ?? null, activeForm: null,
      }));
    }

    const executed = previous === undefined ? [] : planSteps(previous, sessionId, map.sessions);
    const kept = new Set(tasked ? items.map((item) => item.id) : []);
    const dropped = executed.find((step) => isExecutorBusy(step) && !kept.has(step.item.id));
    if (dropped !== undefined)
      throw new Error(`Step ${dropped.item.id} cannot be removed: session ${dropped.executor!.id} is busy with it`);
    const delegated = new Set(tasked && !fresh ? executed.filter((step) => step.executor !== null).map((step) => step.item.id) : []);
    if (items.filter((item) => item.status === 'in_progress' && !delegated.has(item.id)).length > 1)
      throw new Error('Only one personal step may be in_progress; track delegated work separately');

    const now = new Date().toISOString();
    session.agentPlan = {
      items, explanation, partial: false, updatedAt: now,
      ...(tasked ? { startedAt: fresh ? now : previous!.startedAt! } : {}),
    };
    steps = tasked
      ? planSteps(session.agentPlan, sessionId, map.sessions).map(({ item, executor }) => ({
          id: Number(item.id), status: item.status, ...(executor === null ? {} : { session: executor.id }),
        }))
      : undefined;
  });
  return {
    ok: true,
    completed: rows.filter((row) => row.status === 'completed').length,
    total: rows.length,
    ...(steps === undefined ? {} : { steps }),
  };
}
