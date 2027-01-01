/** Значок плана и панель в участке `PanelHost`: то, что видит человек на виде своей сессии. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capPlan, type AgentPlanItem } from '@parley/core/agent-plan';
import type { WorkPlan, WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { wireSessionVisibility } from '../attention/session-visibility.js';
import { panelAnchor } from '../browser/panel/anchor.js';
import { PanelHost } from '../browser/panel/PanelHost.js';
import { usePanelRuntime } from '../browser/panel/runtime.js';
import { useChatUiStore } from '../chat/ui-store.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { addPanelPage, setPlanOpen } from '../layout/panels.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, findTab, openTab, PANEL_LIMITS } from '../layout/tree.js';
import { useActivityStore } from '../store/activity.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { PlanToggle } from './PlanToggle.js';

vi.mock('../lib/feed-view.js', async (original) => ({
  ...(await original<typeof import('../lib/feed-view.js')>()),
  useFeedAvailability: () => () => true,
}));

const KEY = '/tmp/proj w-01';
const REF = { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' };
const OWNER: BrowserOwner = { kind: 'session', sessionId: 's-01' };

class ResizeObserverStub {
  static all = new Set<ResizeObserverStub>();
  constructor(private readonly callback: ResizeObserverCallback) {
    ResizeObserverStub.all.add(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    ResizeObserverStub.all.delete(this);
  }
  emit(width: number): void {
    this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
}

const setViewWidth = (width: number): void =>
  act(() => {
    for (const observer of ResizeObserverStub.all) observer.emit(width);
  });

const steps = (done: number, total: number): AgentPlanItem[] =>
  Array.from({ length: total }, (_, i) => ({
    id: String(i),
    subject: `Step ${i + 1}`,
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending',
    description: null,
    activeForm: null,
  }));

function setUp(options: { items?: AgentPlanItem[]; session?: Partial<WorkSession>; rooms?: boolean } = {}): void {
  const plans: WorkPlan[] = options.rooms
    ? [{ id: 'pl-01', roomId: 'r-01', status: 'active', items: [{ id: 2, title: 'Implement', owner: 's-01', scope: 'Backend', status: 'ready' }] } as unknown as WorkPlan]
    : [];
  const work = makeWork('w-01', { projectPath: '/tmp/proj', sessions: [makeSession('s-01', 'lead', options.session)] });
  work.map.plans = plans;
  useWorksStore.setState({ entries: [work], branches: {}, loading: false, error: null });
  const metrics =
    options.items === undefined
      ? null
      : ({ plan: capPlan({ items: options.items, partial: false, explanation: null, updatedAt: '2026-12-31' }) } as never);
  useActivityStore.setState({ byRef: { [refKey(REF)]: makeActivity(REF, 'idle', { metrics }) } });
  const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01', view: 'terminal' }, 'active');
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
}

const layout = () => useLayoutStore.getState().layouts[KEY]!;

/** Вид с кнопкой и полем ввода, как у вкладки сессии. */
function renderHost(): void {
  render(
    <PanelHost workKey={KEY} owner={OWNER}>
      <PlanToggle workKey={KEY} sessionRef={REF} />
      <div data-testid="chat-composer">
        <textarea aria-label="Message" />
      </div>
    </PanelHost>,
  );
}

const toggle = (): HTMLElement => screen.getByTestId('plan-panel-toggle');
const panel = (): HTMLElement => screen.getByTestId('plan-panel');
const area = (): HTMLElement => document.querySelector<HTMLElement>('[data-panel-area]')!;

beforeEach(() => {
  ResizeObserverStub.all.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  usePanelRuntime.setState({ hosts: {}, usedAt: {}, published: {}, live: new Set() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useChatUiStore.setState({ drafts: {} });
  useActivityStore.setState({ byRef: {} });
  useWorksStore.setState({ entries: [], branches: {}, loading: true, error: null });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
});

describe('PlanToggle', () => {
  it('показывает «3/8» и открывает панель с ходом по шагам', () => {
    setUp({ items: steps(3, 8) });
    renderHost();
    expect(toggle().textContent).toBe('3/8');
    expect(toggle().getAttribute('aria-label')).toBe('Plan: 3 of 8 done');
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(within(panel()).getByRole('heading', { name: /lead/ })).toBeTruthy();
    expect(panel().querySelectorAll('[data-step-state]')).toHaveLength(8);
    expect(panel().textContent).toContain('Done 3In progress 1Ahead 4');
  });

  it('без плана значок есть, числа нет', () => {
    setUp();
    renderHost();
    expect(toggle().textContent).toBe('');
    expect(toggle().getAttribute('aria-label')).toBe('Plan');
  });

  it('открытый план заменяет браузер, страницы целы', () => {
    setUp();
    useLayoutStore.getState().apply(KEY, (current) => addPanelPage(current, OWNER, { id: 'bp-000001', url: '' }));
    renderHost();
    fireEvent.click(toggle());
    expect(panel()).toBeTruthy();
    expect(layout().panels?.['session:s-01']).toMatchObject({ open: false, pages: [{ id: 'bp-000001' }] });
  });
});

describe('PlanPanel — пустое состояние', () => {
  it('просьба дописывается к черновику, вкладка уходит в Chat, фокус в поле ввода, ничего не отправлено', async () => {
    setUp();
    useChatUiStore.getState().setDraft(refKey(REF), 'Fix the ledger');
    renderHost();
    fireEvent.click(toggle());
    fireEvent.click(within(panel()).getByRole('button', { name: 'Ask for a plan' }));
    expect(useChatUiStore.getState().drafts[refKey(REF)]).toBe(
      'Fix the ledger\nMake a step-by-step plan of the work: what we will do, in what order and what depends on what.',
    );
    const found = findTab(layout(), 'terminal:s-01')!;
    expect(found.group.tabs[found.index]).toMatchObject({ view: 'chat' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' })));
    expect(useChatUiStore.getState().promptEchoes[refKey(REF)]).toBeUndefined();
    // В широком виде план остаётся рядом с полем ввода.
    expect(panel()).toBeTruthy();
    fireEvent.click(within(panel()).getByRole('button', { name: 'Ask for a plan' }));
    expect(useChatUiStore.getState().drafts[refKey(REF)]?.match(/step-by-step plan/g)).toHaveLength(1);
  });

  it('в узком виде панель уступает место полю ввода', () => {
    setUp();
    renderHost();
    fireEvent.click(toggle());
    setViewWidth(500);
    fireEvent.click(within(panel()).getByRole('button', { name: 'Ask for a plan' }));
    expect(screen.queryByTestId('plan-panel')).toBeNull();
  });

  it('у закрытой сессии кнопки просьбы нет', () => {
    setUp({ session: { lifecycle: 'closed' } });
    renderHost();
    fireEvent.click(toggle());
    expect(within(panel()).getByText('No plan yet')).toBeTruthy();
    expect(panel().textContent).not.toContain('You can also ask');
    expect(within(panel()).queryByRole('button', { name: 'Ask for a plan' })).toBeNull();
  });
});

describe('PlanPanel — место рядом с видом', () => {
  it('уже 560 закрывает вид, «Back to chat» возвращает и отдаёт фокус значку; сессия под панелью не считается видимой', async () => {
    setUp({ items: steps(1, 2) });
    const bridge = createFakeBridge();
    const report = vi.spyOn(bridge.app, 'reportSessionVisibility');
    useUiStore.setState({ visibleSessionRefs: { [refKey(REF)]: true } });
    const dispose = wireSessionVisibility(bridge);
    renderHost();
    setViewWidth(500);
    fireEvent.click(toggle());
    expect(area().dataset.panelMode).toBe('covering');
    expect(toggle().closest('[inert]')).not.toBeNull();
    expect(report.mock.lastCall?.[0].refs).toEqual([]);
    const back = within(panel()).getByRole('button', { name: 'Back to chat' });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(screen.queryByTestId('plan-panel')).toBeNull();
    expect(toggle().closest('[inert]')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
    dispose();
  });

  it('ручка меняет ширину плана в пределах PANEL_LIMITS; у участка только якорь reserve', async () => {
    setUp({ items: steps(1, 2) });
    renderHost();
    setViewWidth(1200);
    fireEvent.click(toggle());
    const names = area().style.getPropertyValue('anchor-name');
    // jsdom неизвестное свойство хранит не всегда: проверяем только то, что сохранил.
    if (names !== '') expect(names).toBe(panelAnchor(KEY, OWNER, 'reserve'));
    const handle = screen.getByRole('separator');
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 700 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(layout().planPanels?.['s-01']?.width).toBe(PANEL_LIMITS.defaultWidth + 100);
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 800 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 2000 });
    fireEvent.pointerUp(handle, { pointerId: 2 });
    expect(layout().planPanels?.['s-01']?.width).toBe(PANEL_LIMITS.minWidth);
    expect(layout().panels).toBeUndefined();
  });

  it.each([
    ['заголовку плана', () => within(panel()).getByRole('heading')],
    ['тексту шага', () => within(panel()).getByText('Step 1')],
    ['названию панели', () => within(panel()).getByText('Plan', { exact: true })],
  ])('после щелчка по %s Escape закрывает панель', (_name, target) => {
    setUp({ items: steps(1, 2) });
    useLayoutStore.getState().apply(KEY, (current) => setPlanOpen(current, 's-01', true));
    renderHost();
    // jsdom фокус щелчком не двигает: повторяем браузер — ближайший фокусируемый предок, иначе body.
    const focusable = target().closest<HTMLElement>('[tabindex], button, a[href], textarea, input');
    if (focusable === null) (document.activeElement as HTMLElement | null)?.blur();
    else focusable.focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('plan-panel')).toBeNull();
  });

  it('узкий → широкий: фокус с пропавшей «Back to chat» переходит на тело панели, Escape закрывает', () => {
    setUp({ items: steps(1, 2) });
    renderHost();
    setViewWidth(500);
    fireEvent.click(toggle());
    expect(document.activeElement).toBe(within(panel()).getByRole('button', { name: 'Back to chat' }));
    setViewWidth(1200);
    expect(panel().contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('plan-panel')).toBeNull();
  });

  it('смена широкого вида на узкий и обратно не пересоздаёт панель: раскрытые шаги на месте', () => {
    setUp({ items: steps(0, 2).map((step) => ({ ...step, description: `About ${step.subject}` })) });
    renderHost();
    setViewWidth(1200);
    fireEvent.click(toggle());
    fireEvent.click(within(panel()).getByRole('button', { name: 'Step 2' }));
    const before = panel();
    for (const width of [500, 1200]) {
      setViewWidth(width);
      expect(panel()).toBe(before);
      expect(within(panel()).getByText('About Step 2')).toBeTruthy();
    }
    expect(area().dataset.panelMode).toBe('beside');
    expect(area().style.width).not.toBe('');
  });

  it('пункты плана комнаты видны и открывают комнату', () => {
    setUp({ items: steps(1, 2), rooms: true });
    renderHost();
    fireEvent.click(toggle());
    fireEvent.click(within(panel()).getByRole('button', { name: 'pl-01 · item 2: Implement' }));
    expect(findTab(layout(), 'room:r-01')).not.toBeNull();
  });
});

describe('PlanPanel — шаги и подсказки', () => {
  const item = (subject: string, status: AgentPlanItem['status'], description: string | null = null): AgentPlanItem => ({ id: subject, subject, status, description, activeForm: null });

  function open(items: AgentPlanItem[], session: Partial<WorkSession> = {}): void {
    setUp({ items, session });
    renderHost();
    fireEvent.click(toggle());
  }
  /** Новая публикация плана той же сессией. */
  const publish = (items: AgentPlanItem[], partial = false, activity: 'idle' | 'working' = 'idle'): void =>
    act(() => {
      const plan = capPlan({ items, partial, explanation: 'Approach', updatedAt: '2026-12-31' });
      useActivityStore.setState({ byRef: { [refKey(REF)]: makeActivity(REF, activity, { metrics: { plan } as never }) } });
    });

  it('текущий шаг раскрыт, описание переключается, шаг без описания не раскрывается', () => {
    open([item('Current', 'in_progress', 'Current details'), item('Later', 'pending', 'Later details'), item('Plain', 'pending')]);
    expect(within(panel()).getByText('Current details')).toBeTruthy();
    expect(within(panel()).queryByText('Later details')).toBeNull();
    fireEvent.click(within(panel()).getByRole('button', { name: 'Later' }));
    expect(within(panel()).getByText('Later details')).toBeTruthy();
    expect(within(panel()).queryByRole('button', { name: 'Plain' })).toBeNull();
  });

  it('начатый шаг раскрывается сам, ручное сворачивание переживает обновления', () => {
    const work = (status: AgentPlanItem['status'], description = 'Details'): AgentPlanItem[] => [item('Work', status, description)];
    open(work('pending'));
    expect(screen.queryByText('Details')).toBeNull();
    publish(work('in_progress'));
    expect(screen.getByText('Details')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Work' }));
    publish(work('in_progress', 'Updated details'));
    expect(screen.queryByText('Updated details')).toBeNull();
    publish(work('completed'));
    publish(work('in_progress'));
    expect(screen.getByText('Details')).toBeTruthy();
  });

  it('объяснение агента, полный итог и число не поместившихся шагов', () => {
    open(steps(60, 60));
    expect(toggle().textContent).toBe('60/60');
    expect(within(panel()).getByText('+10 more')).toBeTruthy();
    publish(Array.from({ length: 60 }, (_, i) => item(`Step ${i + 1}`, i === 50 ? 'in_progress' : 'pending')));
    expect(within(panel()).getByText('Step 51')).toBeTruthy();
    expect(within(panel()).getByText('Approach')).toBeTruthy();
  });

  it('неполный план: предупреждение, без числа, полосы и счётчиков', () => {
    open(steps(1, 2));
    publish([item('Done', 'completed')], true);
    expect(within(panel()).getByText('Plan may be incomplete')).toBeTruthy();
    expect(toggle().textContent).toBe('');
    expect(panel().querySelector('[data-step-state]')).toBeNull();
    expect(panel().textContent).not.toContain('Done 1');
  });

  it.each([
    { activity: 'working', result: null, items: ['in_progress'], spins: true, note: false },
    { activity: 'idle', result: null, items: ['in_progress'], spins: false, note: false },
    { activity: 'idle', result: 'done', items: ['completed', 'in_progress'], spins: false, note: true },
    { activity: 'idle', result: 'done', items: ['completed'], spins: false, note: false },
  ] as const)('activity=$activity result=$result $items', ({ activity, result, items, spins, note }) => {
    const list = items.map((status, i) => item(String(i), status));
    open(list, { result });
    publish(list, false, activity);
    expect(panel().querySelector('.animate-spin') !== null).toBe(spins);
    expect(within(panel()).queryByText('Session finished; unfinished steps were not marked done') !== null).toBe(note);
  });
});
