/** План с заданиями в панели: состояния шагов, ветки, переходы, действия и ссылка исполнителя. */
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler } from 'react';
import { capPlan, type AgentPlanItem } from '@parley/core/agent-plan';
import type { WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, findTab, openTab } from '../layout/tree.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { PlanPanel } from './PlanPanel.js';
import { PlanToggle } from './PlanToggle.js';
import { parallelRuns } from './TaskSteps.js';

vi.mock('../lib/feed-view.js', async (original) => ({
  ...(await original<typeof import('../lib/feed-view.js')>()),
  useFeedAvailability: () => () => true,
}));

const PROJECT = '/tmp/proj';
const KEY = `${PROJECT} w-01`;
const AT = '2026-12-01T10:00:00.000Z';
const refOf = (sessionId: string) => ({ projectPath: PROJECT, workId: 'w-01', sessionId });
const HOST = refOf('s-01');

const item = (id: string, extra: Partial<AgentPlanItem> = {}): AgentPlanItem => ({
  id, subject: `Part ${id}`, status: 'pending', description: null, activeForm: null, task: `Do part ${id}`, ...extra,
});
const planOf = (items: AgentPlanItem[], startedAt = AT) => capPlan({ items, partial: false, explanation: null, updatedAt: AT, startedAt });
const executor = (id: string, step: string, extra: Partial<WorkSession> = {}): WorkSession =>
  makeSession(id, `part ${step}`, { createdBy: 's-01', planStep: { plan: AT, step }, ...extra });

const publish = (sessionId: string, metrics: Record<string, unknown>, activity: 'idle' | 'working' | 'blocked' = 'idle'): void =>
  act(() => {
    const ref = refOf(sessionId);
    useActivityStore.setState((state) => ({ byRef: { ...state.byRef, [refKey(ref)]: makeActivity(ref, activity, { metrics: metrics as never }) } }));
  });

/** Все состояния сразу: у каждого шага своя запись исполнителя. */
const ITEMS: AgentPlanItem[] = [
  item('1', { status: 'completed', task: undefined, description: 'Read the code' }),
  item('2', { status: 'completed', after: ['1'] }),
  item('3', { after: ['2'] }),
  item('4', { after: ['2'] }),
  item('5'), item('6'), item('7'), item('8'), item('9'),
  item('10', { task: undefined, status: 'in_progress' }),
  item('11', { after: ['3', '4'] }),
  item('12', { task: undefined, after: ['11'] }),
];
const EXECUTORS = [
  executor('s-02', '2', { lifecycle: 'closed', result: 'done', summary: '\nTable added.\nDetails' }),
  executor('s-03', '3', { startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), worktree: { path: '/tmp/copy', branch: 'b' } as never }),
  executor('s-04', '4'),
  executor('s-05', '5', { result: 'failed', summary: 'Subscription limit' }),
  executor('s-06', '6', { result: 'done' }),
  executor('s-07', '7', { lifecycle: 'pending', queued: {} as never }),
  executor('s-08', '8', { lifecycle: 'pending' }),
  executor('s-09', '9', { lifecycle: 'closed' }),
];

function setUp(items = ITEMS, sessions: WorkSession[] = EXECUTORS): ReturnType<typeof createFakeBridge> {
  const bridge = createFakeBridge();
  window.parley = bridge;
  const work = makeWork('w-01', { projectPath: PROJECT, sessions: [makeSession('s-01', 'lead'), ...sessions] });
  useWorksStore.setState({ entries: [work], branches: {}, loading: false, error: null });
  const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  publish('s-01', { plan: planOf(items) }, 'working');
  if (sessions.some((session) => session.id === 's-04')) publish('s-04', {}, 'blocked');
  if (sessions.some((session) => session.id === 's-03')) publish('s-03', { plan: planOf([item('1', { status: 'in_progress', subject: 'Writes a test' })]), model: 'claude-opus-4-8' }, 'working');
  return bridge;
}

const onClose = vi.fn();
const panelOf = (sessionId = 's-01') => <PlanPanel workKey={KEY} sessionId={sessionId} narrow={false} onClose={onClose} onAsked={() => {}} />;
const panel = (): HTMLElement => screen.getByTestId('plan-panel');
const row = (id: string): HTMLElement => panel().querySelector<HTMLElement>(`[data-step="${id}"]`)!;
const title = (id: string): HTMLElement => within(row(id)).getByRole('button', { name: new RegExp(`Part ${id}`) });
const activeTab = (): string | null | undefined => findTab(useLayoutStore.getState().layouts[KEY]!, 'terminal:s-01')?.group.activeTabId;

beforeEach(() => onClose.mockClear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useActivityStore.setState({ byRef: {} });
  useWorksStore.setState({ entries: [], branches: {}, loading: true, error: null });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
});

describe('план с заданиями', () => {
  it('состояние каждого шага названо и показано', () => {
    setUp();
    render(panelOf());
    const states = ITEMS.map((step) => row(step.id!).dataset.state);
    expect(states).toEqual(['done', 'done', 'working', 'waiting', 'failed', 'submitted', 'queued', 'launching', 'stopped', 'own', 'blocked', 'blocked']);
    const text = (id: string): string => row(id).textContent!;
    expect(text('3')).toContain('Writes a test');
    expect(text('3')).toMatch(/S03 · .*Opus 4\.8/);
    expect(text('3')).toContain('12 min');
    expect(text('3')).toContain('own copy');
    expect(text('4')).toContain('Waiting for your answer');
    expect(text('5')).toContain('Subscription limit');
    expect(text('6')).toContain('Handed in, S01 is checking');
    expect(text('7')).toContain('Queued');
    expect(text('8')).toContain('Starting…');
    expect(within(row('8')).getByText(', starting…')).toBeTruthy();
    expect(text('9')).toContain('Session stopped. The changes stayed in the project folder.');
    expect(text('10')).toContain('This session is doing it');
    expect(text('12')).toContain('This session will do it.Waits for11');
    expect(within(row('3')).getByText(', in progress')).toBeTruthy();
    expect(within(panel()).getByRole('button', { name: 'Step 6: handed in, S01 is checking' })).toBeTruthy();
    expect(panel().textContent).toContain('Done 2In progress 5Need you 2Ahead 3');
    expect(within(panel()).queryByRole('button', { name: /Launch/ })).toBeNull();
  });

  it('ветка «можно вести одновременно» — пока открытых в ней больше одного', () => {
    setUp([item('1'), item('2'), item('3', { after: ['1'] }), item('4', { after: ['3'] })], []);
    const { rerender } = render(panelOf());
    expect(within(panel()).getAllByText('Can run at the same time')).toHaveLength(1);
    publish('s-01', { plan: planOf([item('1', { status: 'completed' }), item('2'), item('3', { after: ['1'] }), item('4', { after: ['3'] })]) });
    rerender(panelOf());
    expect(within(panel()).queryByText('Can run at the same time')).toBeNull();
  });

  it('50 шагов, где каждый ждёт всех предыдущих, — по одной ветке и без зависания', () => {
    const items = Array.from({ length: 50 }, (_, index) => item(String(index + 1), { after: Array.from({ length: index }, (__, dep) => String(dep + 1)) }));
    const runs = parallelRuns(items.map((step) => ({ item: step, state: 'blocked', executor: null, pendingAfter: [], reason: null })));
    expect(runs).toHaveLength(50);
  });

  it('номера в «Ждёт» и отрезки полосы переходят к шагу и подсвечивают его', () => {
    setUp();
    vi.useFakeTimers();
    render(panelOf());
    const scroll = vi.fn();
    row('3').scrollIntoView = scroll;
    const chip = within(row('11')).getByRole('button', { name: 'step 3' });
    fireEvent.focus(chip);
    expect(row('3').dataset.marked).toBe('true');
    fireEvent.blur(chip);
    expect(row('3').dataset.marked).toBeUndefined();
    fireEvent.click(chip);
    expect(scroll).toHaveBeenCalled();
    expect(row('3').dataset.marked).toBe('true');
    act(() => vi.advanceTimersByTime(1100));
    expect(row('3').dataset.marked).toBeUndefined();
    fireEvent.click(within(panel()).getByRole('button', { name: 'Step 3: in progress' }));
    expect(row('3').dataset.marked).toBe('true');
  });

  it('раскрытие: что сделано, задание, после чего идёт; закрытый исполнитель открывается из сделанного шага', () => {
    setUp();
    render(panelOf());
    fireEvent.click(title('1'));
    expect(row('1').textContent).toContain('What was doneRead the code');
    fireEvent.click(title('2'));
    expect(row('2').textContent).toContain('What was doneTable added.TaskDo part 2Comes after1. Part 1');
    expect(row('2').textContent).not.toContain('Details');
    fireEvent.click(within(row('2')).getByRole('button', { name: 'Open S02' }));
    expect(activeTab()).toBe('terminal:s-02');
  });

  it.each([
    ['3', 'Open session', 'terminal:s-03'],
    ['4', 'Answer', 'terminal:s-04'],
  ])('шаг %s: «%s» открывает вкладку исполнителя', (id, name, tab) => {
    setUp();
    render(panelOf());
    fireEvent.click(within(row(id!)).getByRole('button', { name: name! }));
    expect(activeTab()).toBe(tab);
  });

  it('«Остановить» спрашивает и зовёт sessions.stop; Escape в вопросе панель не закрывает', async () => {
    const bridge = setUp();
    render(panelOf());
    fireEvent.click(within(row('3')).getByRole('button', { name: 'Stop' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(row('3')).getByRole('button', { name: 'Stop' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop' }));
    });
    expect(bridge.calls).toContainEqual({ method: 'sessions.stop', params: { ref: refOf('s-03') } });
    fireEvent.keyDown(panel(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('после вопроса «Остановить» фокус на кнопке, а после подтверждения — на строке шага', async () => {
    setUp();
    render(panelOf());
    const stop = within(row('3')).getByRole('button', { name: 'Stop' });
    const ask = async (close: () => void): Promise<void> => {
      stop.focus();
      fireEvent.click(stop);
      await act(async () => close());
    };
    await ask(() => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }));
    await waitFor(() => expect(document.activeElement).toBe(stop));
    await ask(() => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop' })));
    await waitFor(() => expect(document.activeElement).toBe(row('3')));
  });

  it('обновление плана не сбивает раскрытое и фокус; новый план начинает сначала', () => {
    setUp();
    render(panelOf());
    fireEvent.click(title('3'));
    title('3').focus();
    const focused = title('3');
    publish('s-01', { plan: planOf([item('13'), ...ITEMS]) });
    expect(title('3')).toBe(focused);
    expect(document.activeElement).toBe(focused);
    expect(title('3').getAttribute('aria-expanded')).toBe('true');
    publish('s-01', { plan: planOf(ITEMS, '2026-12-02T10:00:00.000Z') });
    expect(title('3').getAttribute('aria-expanded')).toBe('false');
  });

  it('чужая метрика панель не перерисовывает, метрика исполнителя — перерисовывает', () => {
    setUp();
    const render_ = vi.fn();
    render(<Profiler id="panel" onRender={render_}>{panelOf()}</Profiler>);
    render_.mockClear();
    publish('s-99', {}, 'blocked');
    expect(render_).not.toHaveBeenCalled();
    publish('s-03', {}, 'blocked');
    expect(render_).toHaveBeenCalled();
  });

  it('простой план — без номеров, веток и кнопок шагов', () => {
    setUp([], []);
    publish('s-01', { plan: capPlan({ items: [item('1', { task: undefined, status: 'in_progress' }), item('2', { task: undefined })], partial: false, explanation: null, updatedAt: AT }) });
    render(panelOf());
    expect(panel().querySelector('[data-step]')).toBeNull();
    expect(panel().textContent).not.toContain('1. ');
    expect(within(panel()).queryByText('Can run at the same time')).toBeNull();
    expect(within(panel()).getAllByRole('button')).toEqual([within(panel()).getByRole('button', { name: 'Close the plan' })]);
  });

  it('точка на значке — когда шаг ждёт человека или не вышел', () => {
    setUp([item('5')], [executor('s-05', '5')]);
    render(<PlanToggle workKey={KEY} sessionRef={HOST} />);
    const toggle = screen.getByTestId('plan-panel-toggle');
    expect(screen.queryByTestId('plan-alert')).toBeNull();
    publish('s-05', {}, 'blocked');
    expect(screen.getByTestId('plan-alert')).toBeTruthy();
    expect(toggle.getAttribute('aria-label')).toBe('Plan: 0 of 1 done, needs you');
  });
});

describe('ссылка у исполнителя', () => {
  const NAME = 'This is step 3 in the plan of S01 lead';

  it('ведёт на вкладку хозяина с панелью плана', () => {
    setUp();
    render(panelOf('s-03'));
    fireEvent.click(within(panel()).getByRole('button', { name: NAME }));
    expect(activeTab()).toBe('terminal:s-01');
    expect(useLayoutStore.getState().layouts[KEY]!.planPanels?.['s-01']?.open).toBe(true);
  });

  it('план хозяина сменился или хозяина нет — ссылки нет', () => {
    setUp();
    render(panelOf('s-03'));
    publish('s-01', { plan: planOf(ITEMS, '2026-12-02T10:00:00.000Z') });
    expect(within(panel()).queryByRole('button', { name: NAME })).toBeNull();
    cleanup();
    setUp();
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: PROJECT, sessions: EXECUTORS })] });
    render(panelOf('s-03'));
    expect(within(panel()).queryByRole('button', { name: NAME })).toBeNull();
  });
});
