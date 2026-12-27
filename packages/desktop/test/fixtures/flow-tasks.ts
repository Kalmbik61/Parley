/**
 * Выдуманные задачи для тестов и стенда доски: все колонки и все состояния агента. Данных настоящих проектов здесь нет.
 */
import type { DispatchView, TaskEventView, TaskEvents, TaskMethodName, TaskMethodParams, TaskMethodResults } from '@parley/protocol';
import type { WindowWorkEntry } from '@parley/core';
import type { FlowBridge } from '../../src/renderer/flow/task-store.js';
import type { FlowTask } from '../../src/renderer/flow/task-model.js';
import type { NeedsYouItem } from '../../src/renderer/flow/NeedsYou.js';
import type { ChangedRow } from '../../src/renderer/flow/Changed.js';
import type { GoalView } from '../../src/renderer/flow/Goals.js';
import type { CycleView } from '../../src/renderer/flow/Cycles.js';
import type { CurrentCycleView } from '../../src/renderer/flow/Overview.js';
import type { UsageView } from '../../src/renderer/flow/UsageByAgent.js';
import type { WeekView } from '../../src/renderer/flow/WeeksChart.js';
import { makeRoom, makeSession, makeWork } from '../../src/renderer/test-utils/work-fixtures.js';

export const FLOW_PROJECT = '/fixture/shop';
export const FLOW_PROJECT_ID = 'fixture-project';
const AT = '2026-12-20T09:00:00.000Z';

export function makeTask(index: number, patch: Partial<FlowTask> = {}): FlowTask {
  const number = `b-${String(index).padStart(3, '0')}`;
  return {
    id: `task-${String(index).padStart(5, '0')}`, projectId: FLOW_PROJECT_ID, number, title: `Fixture task ${index}`,
    description: '', section: null, author: null, workId: 'w-01', dueDate: null, priority: 'none', column: 'backlog',
    position: index * 1024, goalId: null, cycleId: null, cycleEnteredAt: null, criteriaVersion: 1, lastWorkAt: null,
    closed: null, archivedAt: null, version: 1, createdAt: AT, updatedAt: AT,
    submittedAt: null, execution: { owner: null, submitted: false, unaccepted: false, analysis: false },
    labelIds: [], items: { done: 0, total: 0 }, blockedBy: [], ...patch,
  };
}

export const makeDispatch = (task: FlowTask, patch: Partial<DispatchView> = {}): DispatchView => ({
  id: `row-${task.number}-${patch.state ?? 'running'}`, cardProjectPath: FLOW_PROJECT, workProjectPath: FLOW_PROJECT,
  cardId: task.number, workId: 'w-01', trigger: 'delegate', target: { kind: 'role', role: 'builtin:executor' },
  provider: 'claude', model: null, worktree: false, prompt: '', state: 'running', reason: null, detail: '', startAt: AT,
  attempts: 1, label: 'Executor', runRef: 'w-01/s-01', lastSeenAt: null, doneAt: null, createdAt: AT, updatedAt: AT, ...patch,
});

const WORKING = { stem: 'developer', name: 'Developer', color: 'slate', mode: 'session' } as const;
/** Состояния по кругу: по одному на карточку, пока не повторятся. */
const STATES: readonly ((task: FlowTask) => { task: FlowTask; rows: DispatchView[] })[] = [
  task => ({ task, rows: [] }),
  task => ({ task: { ...task, priority: 'high', dueDate: '2026-12-01' }, rows: [] }),
  task => ({ task, rows: [makeDispatch(task, { state: 'waiting', startAt: new Date(Date.now() + 90_000).toISOString(), attempts: 0, runRef: null })] }),
  task => ({ task, rows: [makeDispatch(task, { state: 'failed', reason: 'start-failed', detail: 'Model not found', runRef: null })] }),
  task => ({ task: { ...task, priority: 'medium' }, rows: [makeDispatch(task, { state: 'failed', reason: 'attempts-used', attempts: 3 })] }),
  task => ({ task: { ...task, column: 'in-progress', taken: 'w-01/s-01' }, rows: [makeDispatch(task, { agent: WORKING })] }),
  task => ({ task: { ...task, column: 'in-progress', taken: 'w-01/s-02' }, rows: [] }),
  task => ({ task: { ...task, column: 'in-progress', taken: 'w-01/r-01' }, rows: [makeDispatch(task, { state: 'needs-you', reason: 'silent', runRef: 'w-01/r-01' })] }),
  task => ({ task: { ...task, column: 'in-progress' }, rows: [makeDispatch(task, { state: 'failed', reason: 'return-failed' })] }),
  task => ({ task: { ...task, column: 'review', taken: 'w-01/s-01', submittedAt: AT, execution: { ...task.execution, submitted: true } }, rows: [] }),
  task => ({ task: { ...task, column: 'review', taken: 'w-01/s-01', submittedAt: AT, execution: { ...task.execution, submitted: true } }, rows: [makeDispatch(task, { state: 'capturing', agent: { ...WORKING, mode: 'own' } })] }),
  task => ({ task: { ...task, column: 'review', taken: 'w-01/s-01', submittedAt: AT, execution: { ...task.execution, submitted: true } }, rows: [makeDispatch(task, { trigger: 'rule:review', state: 'failed', reason: 'start-failed', detail: 'Reviewer did not start' })] }),
  task => ({ task: { ...task, column: 'done', closed: { at: '2026-12-22T10:00:00.000Z', kind: 'accepted' } }, rows: [] }),
  task => ({ task: { ...task, column: 'done', closed: { at: '2026-12-22T10:00:00.000Z', kind: 'manual' } }, rows: [makeDispatch(task, { state: 'done', agent: { ...WORKING, mode: 'own' }, branch: 'agent/fixture-1', filesChanged: 3 })] }),
];

export interface FlowFixture { tasks: FlowTask[]; rows: DispatchView[]; entries: WindowWorkEntry[] }

export function makeFlowFixture(count: number): FlowFixture {
  const tasks: FlowTask[] = [];
  const rows: DispatchView[] = [];
  for (let index = 1; index <= count; index++) {
    const made = STATES[(index - 1) % STATES.length]!(makeTask(index));
    tasks.push(made.task);
    rows.push(...made.rows);
  }
  const sessions = [
    makeSession('s-01', 'Executor', {
      resultAt: AT, summary: 'Fixture result', summarySource: 'agent',
      boardReports: [{ cardIds: tasks.filter(task => task.column === 'review').map(task => task.number), reviewAt: AT, summary: 'Fixture result', artifacts: [] }],
    }),
    makeSession('s-02', 'Closed', { lifecycle: 'closed' }),
  ];
  const room = { ...makeRoom('r-01', 'Planning'), members: ['s-01'], lead: 's-01' };
  return { tasks, rows, entries: [makeWork('w-01', { projectPath: FLOW_PROJECT, sessions, rooms: [room] })] };
}

export interface FlowFixtureBridge extends FlowBridge {
  calls: { method: string; params: unknown }[];
  /** Задачи меняются, журнал растёт, подписчики получают событие. */
  change(update: (tasks: FlowTask[]) => FlowTask[]): void;
  emit(payload: TaskEvents['tasks.changed']): void;
}

const PAGE = 200;
const HISTORY_PAGE = 3;

/** Выдуманная история: создание, взятие, запуск, правка и сдача. */
const history = (task: FlowTask | undefined): TaskEventView[] => {
  if (task === undefined) return [];
  const rows: Pick<TaskEventView, 'kind' | 'data' | 'toColumn'>[] = [
    { kind: 'created', data: null, toColumn: 'backlog' }, { kind: 'assigned', data: { taken: 'w-01/s-01' }, toColumn: 'in-progress' },
    { kind: 'attempt-started', data: { agent: { provider: 'claude', role: 'Executor' } }, toColumn: null },
    { kind: 'updated', data: { after: { priority: 'high' } }, toColumn: null }, { kind: 'submitted', data: null, toColumn: 'review' },
  ];
  return rows.map((row, i) => ({
    ...row, seq: i + 1, at: AT, actor: 'human', taskId: task.id, fromColumn: null, cycleId: null, runId: null, round: null, attemptId: null,
  }));
};

/** Мост с задачами в памяти: страницы, курсор на позиции журнала, подписка. */
export function createFlowFixtureBridge(initial: readonly FlowTask[]): FlowFixtureBridge {
  let tasks = [...initial];
  let seq = 1;
  const handlers = new Set<(payload: TaskEvents['tasks.changed']) => void>();
  const calls: FlowFixtureBridge['calls'] = [];
  const emit = (payload: TaskEvents['tasks.changed']): void => { for (const handler of handlers) handler(payload); };
  return {
    calls,
    emit,
    change(update) { tasks = update(tasks); seq += 1; emit({ projectId: FLOW_PROJECT_ID, seq }); },
    on(_event, handler) { handlers.add(handler); return () => { handlers.delete(handler); }; },
    async call<M extends TaskMethodName>(method: M, params: TaskMethodParams<M>): Promise<TaskMethodResults[M]> {
      calls.push({ method, params });
      if (method === 'tasks.subscribe' || method === 'tasks.unsubscribe') return { ok: true } as TaskMethodResults[M];
      if (method === 'tasks.history') {
        const { taskId, after = 0 } = params as TaskMethodParams<'tasks.history'>;
        const all = history(tasks.find(task => task.id === taskId));
        const events = all.filter(event => event.seq > after).slice(0, HISTORY_PAGE);
        return { projectId: FLOW_PROJECT_ID, events, nextAfter: (events.at(-1)?.seq ?? 0) < (all.at(-1)?.seq ?? 0) ? events.at(-1)!.seq : null } as TaskMethodResults[M];
      }
      if (method === 'tasks.update' || method === 'tasks.remove' || method === 'tasks.transfer') {
        const { taskId, version } = params as TaskMethodParams<'tasks.remove'>;
        const task = tasks.find(row => row.id === taskId);
        if (task === undefined || task.version !== version) throw { code: 'conflict', message: 'conflict', data: { code: 'task-conflict' } };
        const next = method === 'tasks.update'
          ? { ...task, ...(params as TaskMethodParams<'tasks.update'>).patch, version: version + 1 } as FlowTask : null;
        this.change(rows => (next === null ? rows.filter(row => row.id !== taskId) : rows.map(row => (row.id === taskId ? next : row))));
        return (next === null ? { projectId: FLOW_PROJECT_ID, seq } : { projectId: FLOW_PROJECT_ID, seq, task: next }) as TaskMethodResults[M];
      }
      if (method !== 'tasks.list') throw new Error(`fixture: ${method} is not supported`);
      const cursor = (params as TaskMethodParams<'tasks.list'>).cursor;
      const [at, from] = cursor === undefined ? [seq, 0] : cursor.split(':').map(Number) as [number, number];
      if (at !== seq) throw { code: 'conflict', message: 'stale', data: { code: 'task-cursor-stale' } };
      return {
        projectId: FLOW_PROJECT_ID, seq, tasks: tasks.slice(from, from + PAGE),
        orderVersions: { backlog: seq, 'in-progress': seq, review: seq, done: seq },
        nextCursor: from + PAGE < tasks.length ? `${seq}:${from + PAGE}` : null,
      } as TaskMethodResults[M];
    },
  };
}

/** Выдуманные строки «Ждёт вас» и «Изменилось» (8.1б): по одной на вид, в порядке хоста. */
export function makeNeedsYou(now = new Date('2026-12-26T12:00:00.000Z')): NeedsYouItem[] {
  const ago = (minutes: number): string => new Date(now.getTime() - minutes * 60_000).toISOString();
  const row = (n: number, kind: NeedsYouItem['kind'], title: string, patch: Partial<NeedsYouItem> = {}): NeedsYouItem =>
    ({ cause: `${kind}-${n}`, kind, taskId: `task-${n}`, number: `P-${n}`, title, who: 'Checkout team', at: ago(n * 7), ...patch });
  return [
    row(1, 'question', 'Keep the basket after sign-out', { text: 'Should a guest basket survive sign-out?', options: ['Keep it', 'Clear it'], session: true }),
    row(2, 'proposal', 'Faster search results', { text: 'Will change the project in a separate copy. 3 criteria, 2 stages. Nothing runs yet.' }),
    row(3, 'stop', 'Export orders to a spreadsheet', { who: 'Claude', text: 'The vendor returned an error. The work done so far is kept.', session: true, resumable: true }),
    row(4, 'result', 'Show delivery dates in the basket', { text: 'Dates are shown for every item. 3 of 3 criteria pass.', session: true }),
    row(5, 'findings', 'Why the payment page is slow', { who: 'Codex', text: 'Most of the time goes into two requests that repeat on every keystroke.' }),
    row(6, 'due', 'Renew the certificate', { who: undefined, at: undefined, dueDate: '2026-12-22' }),
  ];
}

export function makeChanged(now = new Date('2026-12-26T12:00:00.000Z')): ChangedRow[] {
  const event = (seq: number, patch: Partial<TaskEventView>): TaskEventView => ({
    seq, actor: 'agent', kind: 'column', at: new Date(now.getTime() - (20 - seq) * 60_000).toISOString(), taskId: 'task-7', fromColumn: null, toColumn: null, runId: null, round: null, data: null, ...patch,
  });
  return [{ taskId: 'task-7', number: 'P-7', title: 'Remember the chosen currency', events: [
    event(11, { kind: 'assigned', data: { taken: 'room:checkout' } }),
    event(12, { fromColumn: 'backlog', toColumn: 'in-progress' }),
  ] }];
}

/** Выдуманные цели (8.2в): по состоянию на 26 декабря. Даты начала и срока задают долю прошедшего времени. */
export function makeGoal(patch: Partial<GoalView> = {}): GoalView {
  return { id: 'goal-1', name: 'Payment without errors', result: 'Fewer than 1 of 100 payments fail; now it is 4.', startDate: '2026-12-01', dueDate: '2027-01-10', assessment: null,
    documents: [], tasks: [], ...patch };
}

export function makeGoals(): GoalView[] {
  const done = (index: number, kind: 'accepted' | 'unaccepted' = 'accepted'): FlowTask => makeTask(index, { column: 'done', closed: { at: '2026-12-20T09:00:00.000Z', kind } });
  const open = (index: number): FlowTask => makeTask(index, { column: 'in-progress', closed: null });
  const file = (id: string, path: string, missing = false) => ({ id, kind: 'project' as const, label: null, path, missing });
  return [
    makeGoal({ tasks: [done(1), done(2, 'unaccepted'), open(3), open(4)], documents: [file('d1', 'docs/payments.md'), file('d2', 'docs/old-findings.md', true)] }),
    makeGoal({ id: 'goal-2', name: 'Search answers in a second', result: 'The search page shows results in under a second.', dueDate: '2026-12-31', tasks: [done(5), open(6), open(7), open(8)] }),
    makeGoal({ id: 'goal-3', name: 'Delivery dates are visible', result: 'Every item in the basket has a date.', tasks: [done(9), done(10)] }),
    makeGoal({ id: 'goal-4', name: 'Spreadsheet export', result: 'An accountant gets the orders without asking.' }),
  ];
}

/** Выдуманные циклы (8.3г): идущий с 21 по 27 декабря на 14 задач, следующий и завершённый со снимком. «Сегодня» — 25-е. */
export function makeCycles(): CycleView[] {
  const tasks = Array.from({ length: 14 }, (_, index) => makeTask(index + 1, {
    column: index < 6 ? 'done' : index < 9 ? 'in-progress' : index < 11 ? 'review' : 'backlog',
    closed: index < 6 ? { at: '2026-12-23T09:00:00.000Z', kind: index === 5 ? 'unaccepted' : 'accepted' } : null,
    lastWorkAt: new Date(Date.parse('2026-12-25T09:00:00.000Z') - index * 3_600_000).toISOString(),
    cycleEnteredAt: index < 12 ? '2026-12-20T09:00:00.000Z' : '2026-12-23T09:00:00.000Z',
  }));
  const running: CycleView = { id: 'cycle-2', version: 1, name: 'Week 52', purpose: 'Payment works end to end', startDate: '2026-12-21', endDate: '2026-12-27', state: 'active',
    tasks, added: [tasks[12]!.id, tasks[13]!.id],
    points: [[21, 12, 0], [22, 12, 1], [23, 12, 3], [24, 14, 4], [25, 14, 6]].map(([day, scope, done]) => ({ day: `2026-12-${day}`, scope: scope!, done: done! })) };
  const next: CycleView = { id: 'cycle-3', version: 1, name: 'Week 1', purpose: 'Search is fast', startDate: '2026-12-28', endDate: '2027-01-03', state: 'planned', tasks: tasks.slice(0, 0), added: [], points: [] };
  const finished: CycleView = { id: 'cycle-1', version: 1, name: 'Week 51', purpose: 'The basket keeps its items', startDate: '2026-12-14', endDate: '2026-12-20', state: 'finished', tasks: [], added: [], points: [],
    report: { finishedAt: '2026-12-19T16:00:00.000Z', total: 5, done: 3, unaccepted: 1, added: 1, days: 6,
      points: [[14, 4, 0], [15, 4, 0], [16, 4, 1], [17, 5, 1], [18, 5, 2], [19, 5, 3]].map(([day, scope, done]) => ({ day: `2026-12-${day}`, scope: scope!, done: done! })),
      items: ([['accepted', 'Keep items for a week'], ['manual', 'Remove the old banner'], ['unaccepted', 'Fix the total'], ['moved', 'Show stock'], ['no-cycle', 'Gift wrapping']] as const)
        .map(([outcome, title], index) => ({ taskId: `old-${index}`, number: `P-${30 + index}`, title, outcome, ...(outcome === 'moved' ? { movedTo: 'Week 52' } : {}) })) } };
  return [running, next, finished];
}

/** Overview (8.4в): задачи на каждое число, шесть недель, расход с неизвестным и неполным. */
export function makeOverview(now = Date.parse('2026-12-26T12:00:00.000Z')): {
  tasks: FlowTask[]; now: number; timeZone: string; stallHours: number; inProgressLimit: number | null;
  cycle: CurrentCycleView | null; weeks: WeekView[]; usage: UsageView[];
} {
  const day = (back: number): string => new Date(now - back * 86_400_000).toISOString();
  const done = (index: number, returned: boolean): FlowTask => makeTask(index, { column: 'done', closed: { kind: 'accepted', at: day(1) }, acceptance: { returned, reopened: false, complete: true } });
  return {
    now, timeZone: 'UTC', stallHours: 72, inProgressLimit: 3,
    tasks: [
      makeTask(1, { column: 'in-progress', lastWorkAt: day(5) }), makeTask(2, { column: 'in-progress', lastWorkAt: day(0) }),
      makeTask(3, { column: 'review', lastWorkAt: day(0), submittedAt: day(2) }), done(4, false), done(5, true),
      makeTask(6, { column: 'done', closed: { kind: 'closed', at: day(2) } }),
    ],
    cycle: { id: 'cycle-1', name: 'Checkout in one step', purpose: 'Buyers pay without leaving the cart.', done: 2, total: 6, pace: 4, daysLeft: 5 },
    weeks: [6, 5, 4, 3, 2, 1].map((back, i) => ({ start: day(back * 7).slice(0, 10), end: day((back - 1) * 7).slice(0, 10), added: [4, 6, 3, 7, 5, 6][i]!, done: [2, 5, 4, 3, 6, 3][i]! })),
    usage: [
      { name: 'Developer', input: 1_800_000, output: 240_000, completeness: 'complete', stale: false },
      { name: 'Reviewer', input: 620_000, output: 90_000, completeness: 'partial', stale: true },
      { name: 'grok', input: null, output: null, completeness: 'unknown', stale: false },
    ],
  };
}
