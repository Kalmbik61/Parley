/** Запуск шага из панели плана: кнопки, умолчания формы, отдельная копия, отказ, повтор, Escape и смена плана. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { capPlan, type AgentPlanItem } from '@parley/core/agent-plan';
import type { WorkSession } from '@parley/core';
import { refKey } from '@parley/protocol';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, openTab } from '../layout/tree.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore, type ProviderInfo } from '../store/providers.js';
import { useWorksStore } from '../store/works.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { chooseOption, installRadixSelectPolyfills } from '../test-utils/radix-select.js';
import { makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { useLaunchStore } from './launch-store.js';
import { PlanPanel } from './PlanPanel.js';

vi.mock('../lib/feed-view.js', async (original) => ({
  ...(await original<typeof import('../lib/feed-view.js')>()),
  useFeedAvailability: () => () => true,
}));
vi.mock('sonner', () => ({ toast: vi.fn() }));

installRadixSelectPolyfills();
// Флажок Radix внутри формы меряет себя: в jsdom наблюдателя нет.
vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });

const PROJECT = '/tmp/proj';
const KEY = `${PROJECT} w-01`;
const AT = '2026-12-01T10:00:00.000Z';
const HOST = { projectPath: PROJECT, workId: 'w-01', sessionId: 's-01' };

const item = (id: string, extra: Partial<AgentPlanItem> = {}): AgentPlanItem => ({
  id, subject: `Part ${id}`, status: 'pending', description: null, activeForm: null, task: `Do part ${id}`, ...extra,
});
const executor = (id: string, step: string, extra: Partial<WorkSession> = {}): WorkSession =>
  makeSession(id, `part ${step}`, { createdBy: 's-01', planStep: { plan: AT, step }, ...extra });

const provider = (id: string, label: string, extra: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id, label, available: true, version: null, limits: null, effort: true,
  models: [{ id: `${id}-small`, label: `${label} small` }, { id: `${id}-big`, label: `${label} big` }],
  ...extra,
});
const PROVIDERS = [provider('claude', 'Claude Code'), provider('codex', 'Codex'), provider('kimi', 'Kimi Code', { available: false, needs: 'sign-in' })];

const ITEMS = [
  item('1', { executor: { provider: 'codex', model: 'codex-big', effort: 'high' } }),
  item('2', { executor: { provider: 'kimi', model: 'kimi-big' } }),
  item('3', { after: ['1'] }),
  item('4'),
  item('5'),
];

const publish = (items: AgentPlanItem[], startedAt = AT): void =>
  act(() => {
    const plan = capPlan({ items, partial: false, explanation: null, updatedAt: AT, startedAt });
    useActivityStore.setState((state) => ({ byRef: { ...state.byRef, [refKey(HOST)]: makeActivity(HOST, 'idle', { metrics: { plan } as never }) } }));
  });

const setSessions = (sessions: WorkSession[], host: Partial<WorkSession> = {}): void =>
  act(() => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: PROJECT, sessions: [makeSession('s-01', 'lead', host), ...sessions] })], branches: {}, loading: false, error: null });
  });

let bridge: FakeBridge;
const launches = (): unknown[] => bridge.calls.filter((call) => call.method === 'sessions.launchPlanStep').map((call) => call.params);

interface SetUp {
  sessions?: WorkSession[];
  host?: Partial<WorkSession>;
  dirty?: number;
  methods?: readonly string[];
}

function setUp({ sessions = [], host, dirty = 0, methods = REQUIRED_METHODS }: SetUp = {}): void {
  bridge = createFakeBridge();
  window.parley = bridge;
  bridge.setHandler('worktrees.available', () => ({ available: true }));
  bridge.setHandler('changes.project', () => ({ patch: '', files: Array.from({ length: dirty }, () => ({}) as never), stats: { additions: 0, deletions: 0 }, branch: 'main' }));
  bridge.setHandler('sessions.launchPlanStep', () => ({ ref: { ...HOST, sessionId: 's-09' } }));
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: [...methods] } });
  useProvidersStore.setState({ providers: PROVIDERS, loaded: true });
  setSessions(sessions, host);
  const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  publish(ITEMS);
  mount();
}

const mount = (): void => {
  render(<PlanPanel workKey={KEY} sessionId="s-01" narrow={false} onClose={onClose} onAsked={() => {}} />);
};
/** Смена вкладки, браузер вместо плана или крестик: панель размонтирована и смонтирована заново. */
const remount = (): void => {
  cleanup();
  mount();
};

const onClose = vi.fn();
const row = (id: string): HTMLElement => screen.getByTestId('plan-panel').querySelector<HTMLElement>(`[data-step="${id}"]`)!;
const form = (): HTMLElement => screen.getByTestId('launch-form');
const open = async (id: string, name = 'Launch…'): Promise<void> => {
  await act(async () => {
    fireEvent.click(within(row(id)).getByRole('button', { name }));
  });
};
const radio = (name: string | RegExp): HTMLButtonElement => within(form()).getByRole('radio', { name });
const select = (name: string): HTMLElement => within(form()).getByRole('combobox', { name });
const taskField = (): HTMLTextAreaElement => within(form()).getByRole<HTMLTextAreaElement>('textbox', { name: /Task/ });
const copy = (): HTMLElement => within(form()).getByRole('checkbox', { name: 'Separate copy of the project' });
const go = (step: string): HTMLButtonElement => within(form()).getByRole('button', { name: `Launch step ${step}` });
const press = async (button: HTMLElement): Promise<void> => {
  await act(async () => {
    fireEvent.click(button);
  });
};

beforeEach(() => {
  onClose.mockClear();
  vi.mocked(toast).mockClear();
});
afterEach(() => {
  cleanup();
  useActivityStore.setState({ byRef: {} });
  useWorksStore.setState({ entries: [], branches: {}, loading: true, error: null });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [], loaded: false });
  useLaunchStore.setState({ forms: {} });
});

describe('кнопки запуска', () => {
  it('«Запустить…» у готового, «Запустить снова» у остановленного и неудавшегося; ждущий показывает, чего ждёт', () => {
    setUp({ sessions: [executor('s-04', '4', { lifecycle: 'closed' }), executor('s-05', '5', { result: 'failed' })] });
    expect(within(row('1')).getByRole('button', { name: 'Launch…' })).toBeTruthy();
    expect(within(row('4')).getByRole('button', { name: 'Launch again' })).toBeTruthy();
    expect(within(row('5')).getByRole('button', { name: 'Launch again' })).toBeTruthy();
    expect(within(row('3')).queryByRole('button', { name: /Launch/ })).toBeNull();
    expect(row('3').textContent).toContain('Waits for1');
  });

  it.each([
    ['хост без метода', { methods: REQUIRED_METHODS.filter((method) => method !== 'sessions.launchPlanStep') }],
    ['хозяин плана закрыт', { host: { lifecycle: 'closed' as const } }],
  ])('%s — кнопок нет', (_name, options) => {
    setUp(options);
    expect(within(screen.getByTestId('plan-panel')).queryByRole('button', { name: /Launch/ })).toBeNull();
  });
});

describe('форма запуска', () => {
  it('заранее выбраны предложенные агентом, задание из плана; запуск уходит с ними и подтверждается ссылкой', async () => {
    setUp();
    await open('1');
    expect(radio('Codex').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(radio('Codex'));
    expect(select('Model').textContent).toBe('Codex big');
    expect(select('Effort').textContent).toBe('High');
    expect(taskField().value).toBe('Do part 1');
    expect((copy() as HTMLInputElement).getAttribute('aria-checked')).toBe('false');
    await press(go('1'));
    expect(launches()).toEqual([{ ref: HOST, step: '1', provider: 'codex', model: 'codex-big', effort: 'high', worktree: false, task: 'Do part 1' }]);
    expect(screen.queryByTestId('launch-form')).toBeNull();
    // Карта ещё не пришла, а шаг уже запускается: фокус на его строке, второй кнопки нет.
    expect(row('1').dataset.state).toBe('launching');
    expect(row('1').textContent).toContain('Starting…');
    expect(document.activeElement).toBe(row('1'));
    expect(within(row('1')).queryByRole('button', { name: /Launch/ })).toBeNull();
    expect(toast).toHaveBeenCalledWith('Step 1 launched in session S09', expect.objectContaining({ action: expect.objectContaining({ label: 'Open session' }) }));
    setSessions([executor('s-09', '1', { lifecycle: 'closed' })]);
    expect(row('1').dataset.state).toBe('stopped');
  });

  it('недоступный провайдер назван с причиной, выбран другой, его чужая модель не подставляется', async () => {
    setUp();
    await open('2');
    expect(radio('Kimi Code: needs sign-in').disabled).toBe(true);
    expect(radio('Claude Code').getAttribute('aria-checked')).toBe('true');
    expect(select('Model').textContent).toBe('Default');
    await press(go('2'));
    expect(launches()).toEqual([{ ref: HOST, step: '2', provider: 'claude', worktree: false, task: 'Do part 2' }]);
  });

  it('повторный запуск: прошлые провайдер, модель, усилие и задание с правками человека', async () => {
    setUp({ sessions: [executor('s-04', '4', { lifecycle: 'closed', provider: 'codex', model: 'codex-small', effort: 'low', task: 'Do part 4, carefully' })] });
    await open('4', 'Launch again');
    expect(radio('Codex').getAttribute('aria-checked')).toBe('true');
    expect(select('Model').textContent).toBe('Codex small');
    expect(select('Effort').textContent).toBe('Low');
    expect(taskField().value).toBe('Do part 4, carefully');
    // Причина и кнопки прошлого исполнителя под формой не повторяются.
    expect(row('4').textContent).not.toContain('Session stopped');
    expect(within(row('4')).queryByRole('button', { name: 'Open session' })).toBeNull();
  });

  it('отметка копии включена, когда в папке проекта уже работает исполнитель; изменения названы', async () => {
    setUp({ sessions: [executor('s-04', '4')], dirty: 2 });
    await open('1');
    expect(copy().getAttribute('aria-checked')).toBe('true');
    expect(form().textContent).toContain('Working in the project folder now: S04');
    expect(form().textContent).toContain('uncommitted changes (files: 2)');
    expect(bridge.calls).toContainEqual({ method: 'changes.project', params: { ref: HOST, patch: false } });
    fireEvent.click(copy());
    expect(form().textContent).not.toContain('uncommitted changes');
  });

  it('у хозяина своя копия: отметка включена и не снимается, изменения папки проекта не запрашиваются', async () => {
    setUp({ host: { worktree: { path: '/tmp/copy', branch: 'b', base: 'main', createdAt: AT, removedAt: null } } });
    expect(bridge.calls.some((call) => call.method === 'changes.project')).toBe(false);
    await open('1');
    expect(copy().getAttribute('aria-checked')).toBe('true');
    expect((copy() as HTMLButtonElement).disabled).toBe(true);
    expect(form().textContent).toContain('works in its own copy');
    expect(bridge.calls.some((call) => call.method === 'changes.project')).toBe(false);
  });

  it('до открытия формы изменения не запрашиваются', () => {
    setUp();
    expect(bridge.calls.some((call) => call.method === 'changes.project')).toBe(false);
  });

  it('двойное нажатие запускает один раз; отказ хоста показан, введённое на месте', async () => {
    setUp();
    let refuse: (error: Error) => void = () => {};
    bridge.setHandler('sessions.launchPlanStep', () => new Promise((_resolve, reject) => (refuse = reject)));
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    await act(async () => {
      fireEvent.click(go('1'));
      fireEvent.submit(form());
    });
    expect(launches()).toHaveLength(1);
    const sending = within(form()).getByRole<HTMLButtonElement>('button', { name: 'Starting…' });
    expect(sending.getAttribute('aria-disabled')).toBe('true');
    expect(sending.disabled).toBe(false);
    await act(async () => {
      refuse(encodeIpcError({ code: 'conflict', message: 'Step 1 is taken: session s-07 works on it.' }));
    });
    expect(within(form()).getByRole('alert').textContent).toBe('Step 1 is taken: session s-07 works on it.');
    expect(taskField().value).toBe('My own task');
    expect(go('1').disabled).toBe(false);
  });

  it('пустое задание не отправляется', async () => {
    setUp();
    await open('1');
    fireEvent.change(taskField(), { target: { value: '  ' } });
    expect(go('1').disabled).toBe(true);
    await act(async () => {
      fireEvent.submit(form());
    });
    expect(launches()).toEqual([]);
  });

  it('Escape: сначала меню, потом форма с возвратом фокуса на кнопку, и только потом панель', async () => {
    setUp();
    await open('1');
    fireEvent.keyDown(select('Model'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByTestId('launch-form')).not.toBeNull();
    fireEvent.keyDown(taskField(), { key: 'Escape' });
    expect(screen.queryByTestId('launch-form')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    const button = within(row('1')).getByRole('button', { name: 'Launch…' });
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('смена модели и провайдера: введённое задание остаётся', async () => {
    setUp();
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    await chooseOption(select('Model'), 'Codex small');
    expect(select('Model').textContent).toBe('Codex small');
    fireEvent.click(radio('Claude Code'));
    expect(select('Model').textContent).toBe('Default');
    fireEvent.click(radio('Codex'));
    expect(select('Model').textContent).toBe('Codex big');
    expect(taskField().value).toBe('My own task');
  });

  it('обновление плана не стирает введённое; запущенный тем временем шаг форма называет и не даёт запустить', async () => {
    setUp();
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    const field = taskField();
    publish([item('9'), ...ITEMS.map((step) => (step.id === '1' ? { ...step, task: 'Rewritten by the agent' } : step))]);
    expect(taskField()).toBe(field);
    expect(field.value).toBe('My own task');
    setSessions([executor('s-07', '1')]);
    expect(form().textContent).toContain('The step is already running in session S07.');
    expect(go('1').disabled).toBe(true);
    expect(taskField().value).toBe('My own task');
  });

  it('форма и тронутые поля переживают панель, нетронутые идут за агентом; фокус не забирается', async () => {
    setUp();
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    cleanup();
    publish(ITEMS.map((step) => (step.id === '1' ? { ...step, executor: { provider: 'codex', model: 'codex-small' } } : step)));
    mount();
    expect(taskField().value).toBe('My own task');
    expect(select('Model').textContent).toBe('Codex small');
    expect(form().contains(document.activeElement)).toBe(false);
  });

  it.each([
    ['«Отмена»', async () => press(within(form()).getByRole('button', { name: 'Cancel' }))],
    ['Escape', async () => void fireEvent.keyDown(taskField(), { key: 'Escape' })],
    ['успешный запуск', async () => press(go('1'))],
    ['новый план', async () => publish(ITEMS, '2026-12-02T10:00:00.000Z')],
  ])('%s стирает введённое', async (_name, finish) => {
    setUp();
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    await act(finish);
    expect(screen.queryByTestId('launch-form')).toBeNull();
    remount();
    expect(screen.queryByTestId('launch-form')).toBeNull();
    // После успешного запуска кнопка на месте: подставной хост карту не менял.
    await open('1');
    expect(taskField().value).toBe('Do part 1');
  });

  it('панель закрыта во время отправки: отказ и введённое ждут в форме', async () => {
    setUp();
    let refuse: (error: Error) => void = () => {};
    bridge.setHandler('sessions.launchPlanStep', () => new Promise((_resolve, reject) => (refuse = reject)));
    await open('1');
    fireEvent.change(taskField(), { target: { value: 'My own task' } });
    await press(go('1'));
    cleanup();
    await act(async () => {
      refuse(encodeIpcError({ code: 'conflict', message: 'Step 1 is already done.' }));
    });
    mount();
    expect(within(form()).getByRole('alert').textContent).toBe('Step 1 is already done.');
    expect(taskField().value).toBe('My own task');
  });

  it('удалённый исполнитель запущенного шага не оставляет его «Запускается…»', async () => {
    setUp();
    await open('1');
    await press(go('1'));
    expect(row('1').dataset.state).toBe('launching');
    setSessions([executor('s-09', '1')]);
    setSessions([]);
    expect(row('1').dataset.state).toBe('ready');
    within(row('1')).getByRole('button', { name: 'Launch…' });
  });

  it('повторный запуск: исполнитель удалён, шаг вернулся к прежнему и снова остановлен', async () => {
    const old = executor('s-02', '1', { lifecycle: 'sleeping' });
    setUp({ sessions: [old] });
    await open('1', 'Launch again');
    // Карта может успеть раньше ответа хоста.
    bridge.setHandler('sessions.launchPlanStep', () => {
      setSessions([old, executor('s-09', '1')]);
      return { ref: { ...HOST, sessionId: 's-09' } };
    });
    await press(go('1'));
    setSessions([old]);
    expect(row('1').dataset.state).toBe('stopped');
    within(row('1')).getByRole('button', { name: 'Launch again' });
  });

  it('выбранный провайдер стал недоступен: называет его, а не «нет готового агента»', async () => {
    setUp();
    await open('1');
    await press(radio('Claude Code'));
    act(() => useProvidersStore.setState({ providers: PROVIDERS.map((entry) => (entry.id === 'claude' ? { ...entry, available: false, needs: 'sign-in' as const } : entry)) }));
    expect(within(form()).getByText('Claude Code is unavailable now. Choose another agent.')).toBeTruthy();
    expect(within(form()).queryByText(/No agent is ready/)).toBeNull();
    act(() => useProvidersStore.setState({ providers: PROVIDERS.map((entry) => ({ ...entry, available: false })) }));
    within(form()).getByText('No agent is ready. Connect one in Settings.');
  });

  it.each([
    ['гита нет', false, (done: (available: boolean) => void) => done(false)],
    ['запрос не удался — как раньше, с копией', true, (_done: unknown, fail: () => void) => fail()],
  ])('нажатие раньше ответа про git ждёт его: %s', async (_name, worktree, settle) => {
    setUp({ sessions: [executor('s-02', '4')] });
    let done: (available: boolean) => void = () => {};
    let fail: () => void = () => {};
    bridge.setHandler('worktrees.available', () => new Promise((resolve, reject) => {
      done = (available) => resolve({ available });
      fail = () => reject(new Error('no answer'));
    }));
    await open('1');
    await press(go('1'));
    expect(launches()).toEqual([]);
    expect(within(form()).getByRole('button', { name: 'Starting…' }).getAttribute('aria-disabled')).toBe('true');
    await act(async () => settle(done, fail));
    expect(launches()).toEqual([expect.objectContaining({ step: '1', worktree })]);
  });
});
