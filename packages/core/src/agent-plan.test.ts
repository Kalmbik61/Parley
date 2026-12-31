import { describe, expect, it } from 'vitest';
import {
  applyPlanCall,
  capPlan,
  isExecutorBusy,
  isPublishedAgentPlan,
  latestAgentPlan,
  planStepLaunchRefusal,
  planSteps,
  planSummary,
  type AgentPlanItem,
  type AgentPlanState,
  type PlanStepSession,
  type PlanCall,
} from './agent-plan.js';

const AT = '2026-10-18T10:00:00.000Z';
const call = (name: string, input: Record<string, unknown>, result: unknown = 'OK'): PlanCall => ({
  name,
  input,
  result,
  status: 'done',
  at: AT,
});
const create = (id: string, subject = id) => call('TaskCreate', { subject }, { task: { id } });
const state = (statuses: string[]): AgentPlanState => ({
  items: statuses.map((status, i) => ({
    id: String(i + 1),
    subject: String(i + 1),
    description: 'x'.repeat(5000),
    activeForm: null,
    status: status as 'pending',
  })),
  explanation: null,
  updatedAt: AT,
  partial: false,
});

describe('свёртка плана агента', () => {
  it('создаёт пункты с настоящими ID из объекта, JSON и текста', () => {
    let plan = applyPlanCall(null, create('1', 'A'));
    plan = applyPlanCall(
      plan,
      call('TaskCreate', { subject: 'B' }, JSON.stringify({ task: { id: '7' } })),
    );
    plan = applyPlanCall(
      plan,
      call('TaskCreate', { subject: 'C' }, 'Task #9 created successfully: C'),
    );
    expect(plan?.items.map((i) => [i.id, i.subject, i.status])).toEqual([
      ['1', 'A', 'pending'],
      ['7', 'B', 'pending'],
      ['9', 'C', 'pending'],
    ]);
  });
  it('не угадывает ID и не обновляет неизвестный пункт', () => {
    const plan = applyPlanCall(null, call('TaskCreate', { subject: 'A' }))!;
    expect(plan.items[0].id).toBeNull();
    expect(plan.partial).toBe(true);
    expect(
      applyPlanCall(plan, call('TaskUpdate', { taskId: '1', status: 'completed' }))?.items,
    ).toEqual(plan.items);
    expect(applyPlanCall(null, call('TaskUpdate', { taskId: '1' }))).toBeNull();
  });
  it('обновляет поля, удаляет пункт и помечает пропущенные данные', () => {
    const initial = applyPlanCall(null, create('2'))!;
    const updated = applyPlanCall(
      initial,
      call('TaskUpdate', {
        taskId: '2',
        status: 'in_progress',
        subject: 'B',
        description: 'D',
        activeForm: 'Doing',
      }),
    )!;
    expect(updated.items[0]).toEqual({
      id: '2',
      status: 'in_progress',
      subject: 'B',
      description: 'D',
      activeForm: 'Doing',
    });
    expect(initial.items[0].subject).toBe('2');
    expect(applyPlanCall(updated, call('TaskUpdate', { taskId: '9' }))?.partial).toBe(true);
    expect(
      applyPlanCall(updated, call('TaskUpdate', { taskId: '2', status: 'deleted' }))?.items,
    ).toEqual([]);
  });
  it('игнорирует неподтверждённые вызовы и ошибки', () => {
    const plan = state(['pending']);
    for (const operation of [
      create('2'),
      call('TaskUpdate', { taskId: '1', status: 'completed' }),
      call('TodoWrite', { todos: [] }),
      call('update_plan', { plan: [] }),
    ]) {
      for (const status of ['running', 'failed', 'rejected'] as const)
        expect(applyPlanCall(plan, { ...operation, status })).toBe(plan);
      for (const result of [undefined, { success: false }, { is_error: true }, '{"success":false}'])
        expect(applyPlanCall(plan, { ...operation, result })).toBe(plan);
    }
    expect(applyPlanCall(plan, call('Other', {}))).toBe(plan);
    expect(applyPlanCall(plan, create('2', '  '))).toBe(plan);
  });
  it('заменяет снимки, сбрасывает partial и сохраняет explanation', () => {
    const initial = { ...state(['pending']), partial: true };
    const todo = applyPlanCall(
      initial,
      call('TodoWrite', { todos: [{ content: 'A', status: 'unknown', activeForm: 'Doing A' }] }),
    )!;
    expect(todo.items[0]).toEqual({
      id: null,
      subject: 'A',
      status: 'pending',
      description: null,
      activeForm: 'Doing A',
    });
    expect(todo.partial).toBe(false);
    const plan = applyPlanCall(
      todo,
      call('update_plan', { plan: [{ step: 'B', status: 'completed' }], explanation: 'why' }),
    )!;
    expect(plan.explanation).toBe('why');
    expect(plan.items[0].id).toBeNull();
    expect(applyPlanCall(plan, call('TodoWrite', { todos: [] }))?.items).toEqual([]);
    expect(applyPlanCall(plan, call('TodoWrite', {}))).toBe(plan);
    expect(applyPlanCall(plan, call('TodoWrite', { todos: [{ content: 'A' }, {}] }))?.partial).toBe(
      true,
    );
  });
  it('начинает новый план после полного завершения или повторного ID', () => {
    expect(applyPlanCall(state(['completed', 'completed']), create('3'))?.items).toHaveLength(1);
    expect(
      applyPlanCall(state(['pending', 'pending', 'pending']), create('1'))?.items,
    ).toHaveLength(1);
    const plan = applyPlanCall(null, create('2'));
    expect(applyPlanCall(plan, create('1'))?.items).toHaveLength(2);
    expect(
      applyPlanCall({ ...state(['completed']), partial: true }, create('2'))?.items,
    ).toHaveLength(2);
  });
  it('считает сводку до ограничения списка и описаний', () => {
    const full = state(Array(60).fill('completed'));
    const bounded = capPlan(full);
    expect(bounded.items).toHaveLength(50);
    expect(bounded.omitted).toBe(10);
    expect(bounded.partial).toBe(false);
    expect(planSummary(bounded)).toMatchObject({ done: 60, total: 60, current: null, next: null });
    expect(bounded.items[0].description).toHaveLength(4096);
    expect(bounded.items[0].description?.endsWith('…')).toBe(true);
    expect(full.items[0].description).toHaveLength(5000);
  });
  it.each(['in_progress', 'pending'])(
    'сохраняет выбранный пункт за пределом списка: %s',
    (status) => {
      const full = state([...Array(50).fill('completed'), status, ...Array(9).fill('pending')]);
      const bounded = capPlan(full);
      expect(bounded.items.map((i) => i.id)).toEqual([
        ...Array.from({ length: 49 }, (_, i) => String(i + 1)),
        '51',
      ]);
      const selected = bounded.summary.current ?? bounded.summary.next;
      expect(selected?.id).toBe('51');
      expect(selected?.description).toHaveLength(4096);
      expect(bounded.omitted).toBe(10);
    },
  );
  it('выбирает текущий пункт, иначе первый следующий', () => {
    expect(planSummary(capPlan(state(['completed', 'in_progress', 'pending'])))).toMatchObject({
      current: { id: '2' },
      next: null,
      done: 1,
      total: 3,
    });
    expect(planSummary(capPlan(state(['completed', 'pending'])))).toMatchObject({
      current: null,
      next: { id: '2' },
    });
  });
});


import { latestAgentPlan, isPublishedAgentPlan } from './agent-plan.js';
it('uses the newest confirmed source and keeps explicit clearing', () => {
  const published = { items: [], explanation: null, partial: false, updatedAt: '2026-10-18T10:00:00Z' };
  const native = capPlan({ ...published, updatedAt: '2026-10-18T09:00:00Z' });
  expect(latestAgentPlan(published, native)?.updatedAt).toBe(published.updatedAt);
  const newer = { ...native, updatedAt: '2026-10-18T11:00:00Z' };
  expect(latestAgentPlan(published, newer)).toBe(newer);
  expect(latestAgentPlan(undefined, native)).toBe(native);
  expect(latestAgentPlan(undefined, null)).toBeNull();
  expect(isPublishedAgentPlan(published)).toBe(true);
  expect(isPublishedAgentPlan({ ...published, items: [{}] })).toBe(false);
  expect(isPublishedAgentPlan({ ...published, updatedAt: 'bad' })).toBe(false);
});

const STARTED = '2026-10-18T09:00:00.000Z';
const item = (id: string, extra: Partial<AgentPlanItem> = {}): AgentPlanItem =>
  ({ id, subject: `step ${id}`, description: null, activeForm: null, status: 'pending', ...extra });
const tasked = (items: AgentPlanItem[]): AgentPlanState =>
  ({ items, explanation: null, updatedAt: AT, partial: false, startedAt: STARTED });
const executor = (extra: Partial<PlanStepSession> = {}, id = 's-02'): PlanStepSession => ({
  id, createdBy: 's-01', planStep: { plan: STARTED, step: '1' }, lifecycle: 'active', result: null, summary: null, ...extra,
});

describe('planSteps', () => {
  const need = { kind: 'approval' } as unknown as NonNullable<PlanStepSession['stuck']>;
  const queued = { reason: 'limit' } as unknown as NonNullable<PlanStepSession['queued']>;
  const autoSleep = { reason: 'idle' } as unknown as NonNullable<PlanStepSession['autoSleep']>;

  it.each<[string, Partial<PlanStepSession>, string, boolean]>([
    ['failed', { result: 'failed', lifecycle: 'sleeping' }, 'failed', false],
    ['reported done', { result: 'done' }, 'submitted', true],
    ['closed after done', { result: 'done', lifecycle: 'closed' }, 'submitted', false],
    ['pending', { lifecycle: 'pending' }, 'launching', true],
    ['queued', { lifecycle: 'pending', queued }, 'queued', true],
    ['stuck', { stuck: need }, 'waiting', true],
    ['closed without result', { lifecycle: 'closed' }, 'stopped', false],
    ['put to sleep by the human', { lifecycle: 'sleeping' }, 'stopped', false],
    ['fell asleep by itself', { lifecycle: 'sleeping', autoSleep }, 'working', true],
    ['active', {}, 'working', true],
  ])('executor %s', (_name, extra, state, busy) => {
    const [step] = planSteps(tasked([item('1', { task: 'do' })]), 's-01', [executor(extra)]);
    expect(step).toMatchObject({ state, executor: { id: 's-02' } });
    expect(isExecutorBusy(step!)).toBe(busy);
    expect(planStepLaunchRefusal(step!)).toBe(busy ? 'busy' : null);
  });

  it('completed wins, live waiting and the first report line are reported', () => {
    const sessions = [executor({ result: 'failed', summary: '\n  Tests are red\nmore' })];
    expect(planSteps(tasked([item('1', { task: 'do' })]), 's-01', sessions)[0]!.reason).toBe('Tests are red');
    const [done] = planSteps(tasked([item('1', { task: 'do', status: 'completed' })]), 's-01', sessions);
    expect(done).toMatchObject({ state: 'done', reason: null });
    expect(planStepLaunchRefusal(done!)).toBe('done');
    expect(planSteps(tasked([item('1')]), 's-01', [executor()], new Set(['s-02']))[0]!.state).toBe('waiting');
  });

  it('steps without an executor: own, blocked, ready, planned', () => {
    const steps = planSteps(tasked([
      item('1', { status: 'in_progress' }),
      item('2', { task: 'do', after: ['1'] }),
      item('3', { task: 'do' }),
      item('4'),
    ]), 's-01', []);
    expect(steps.map((step) => step.state)).toEqual(['own', 'blocked', 'ready', 'planned']);
    expect(steps.map((step) => step.pendingAfter)).toEqual([[], ['1'], [], []]);
    expect(steps.map(planStepLaunchRefusal)).toEqual(['no-task', 'waiting-after', null, 'no-task']);
  });

  it('takes the last session of this host and this plan', () => {
    const sessions = [
      executor({}, 's-02'),
      executor({}, 's-03'),
      executor({ createdBy: 's-09' }, 's-04'),
      executor({ planStep: { plan: AT, step: '1' } }, 's-05'),
    ];
    expect(planSteps(tasked([item('1')]), 's-01', sessions)[0]!.executor?.id).toBe('s-03');
  });
});

describe('published plan with tasks', () => {
  const plan = tasked([item('7', { task: 'brief', after: ['3'], executor: { provider: 'codex' }, status: 'in_progress' })]);
  const native = { ...capPlan(state(['pending'])), updatedAt: '2026-10-19T10:00:00.000Z' };

  it('is not replaced by a newer native list while steps are open', () => {
    expect(latestAgentPlan(plan, native)!.startedAt).toBe(STARTED);
    expect(latestAgentPlan(tasked([item('1', { task: 'brief', status: 'completed' })]), native)).toBe(native);
    expect(latestAgentPlan(state(['pending']), native)).toBe(native);
  });

  it('keeps the new fields in the capped copy and passes the 0.50.0 map check', () => {
    const capped = capPlan(plan);
    expect(capped.startedAt).toBe(STARTED);
    expect(capped.summary.current).toEqual(plan.items[0]);
    expect(capped.items).toEqual(plan.items);
    // Копия условий проверки 0.50.0: лишние поля она не смотрит.
    const old = (value: AgentPlanState): boolean =>
      value.items.length <= 50 && value.partial === false && Number.isFinite(Date.parse(value.updatedAt)) &&
      (value.explanation === null || value.explanation.length <= 4096) &&
      value.items.every((row) => typeof row.id === 'string' && typeof row.subject === 'string' && row.subject.trim().length > 0 &&
        row.subject.length <= 512 && ['pending', 'in_progress', 'completed'].includes(row.status) && row.activeForm === null &&
        (row.description === null || row.description.length <= 4096));
    expect(old(plan)).toBe(true);
    expect(isPublishedAgentPlan(plan)).toBe(true);
  });
});
