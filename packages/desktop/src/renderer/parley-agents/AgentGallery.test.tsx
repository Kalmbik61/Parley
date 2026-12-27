import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentActivityItem, AgentColor, AgentMode, AgentSummary, ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { AgentGallery } from './AgentGallery.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const agent = (stem: string, patch: Partial<AgentSummary> = {}): AgentSummary => ({
  stem, id: `parley:${stem}`, name: `Name ${stem}`, description: `Desc ${stem}`, tools: [], hash: 'h',
  mode: 'reads' as AgentMode, color: 'clay' as AgentColor, ...patch,
});

const schedule = (id: string, stem: string): ScheduleView => ({
  id, agent: stem, agentHash: 'h', projectPath: '/tmp/proj', task: 'Look around', provider: 'claude', model: null,
  when: { every: 30 }, name: null, kind: 'timer', columnKey: null, workId: null, expiresDays: 7, startWithoutMe: false,
  everyMinutes: 30, maxMinutes: 10, state: 'active', pauseReason: null,
  nextDueAt: '2026-12-07T12:12:00.000Z', expiresAt: '2026-12-14T12:00:00.000Z', failures: 0,
  createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z',
  agentName: `Name ${stem}`, running: false, aliveRunId: null, lastRun: null,
});

const mount = (props: Partial<Parameters<typeof AgentGallery>[0]> = {}) => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  const onEdit = vi.fn();
  const onRun = vi.fn();
  const onSchedule = vi.fn();
  const onNew = vi.fn();
  const onDuplicate = vi.fn();
  const view = render(
    <AgentGallery
      bridge={bridge}
      agents={[agent('a'), agent('b'), agent('c')]}
      schedules={[schedule('s1', 'a'), schedule('s2', 'a'), schedule('s3', 'b')]}
      canRun={false}
      canSchedule={false}
      onNew={onNew}
      onRun={onRun}
      onSchedule={onSchedule}
      onEdit={onEdit}
      onDuplicate={onDuplicate}
      {...props}
    />,
    { wrapper: TooltipProvider },
  );
  return { bridge, onEdit, onRun, onSchedule, onNew, onDuplicate, ...view };
};

beforeEach(() => {
  resetParleyAgents();
  useParleyAgentsStore.setState({ supported: true, status: 'ready' });
});
afterEach(() => {
  cleanup();
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [] });
  useUiStore.setState({ dark: false });
  useUiStore.getState().closeNewSessionDialog();
});

it('показывает значок Codex в обеих темах и подсказку по наведению и фокусу', async () => {
  useProvidersStore.setState({ providers: [
    { id: 'codex', label: 'Codex', available: true, version: null, limits: null },
  ] });
  mount({ agents: [agent('a', { provider: 'codex' })] });
  const icon = screen.getByRole('img', { name: 'Codex' });
  expect(icon.getAttribute('aria-label')).toBe('Codex');
  expect(icon.tabIndex).toBe(0);
  expect(icon.querySelector('img')?.getAttribute('src')).toMatch(/codex\.svg$/);
  act(() => useUiStore.setState({ dark: true }));
  expect(icon.querySelector('img')?.getAttribute('src')).toMatch(/codex-light\.svg$/);
  // Модель не выбрана — словами назван только вендор.
  expect(screen.getByText('Codex').hasAttribute('data-agent-provider-text')).toBe(true);

  fireEvent.pointerMove(icon, { pointerType: 'mouse' });
  expect((await screen.findByRole('tooltip')).textContent).toBe('Codex');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();

  act(() => icon.focus());
  expect(document.activeElement).toBe(icon);
  expect(screen.getByRole('tooltip').textContent).toBe('Codex');
  act(() => screen.getByRole('button', { name: `${S.parleyAgents.edit}: Name a` }).focus());
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('использует логотип пресета по id и название пользовательского провайдера в подписи', () => {
  useProvidersStore.setState({ providers: [
    { id: 'custom-office', label: 'Office gateway', available: true, version: null, limits: null,
      custom: { kind: 'endpoint', preset: 'openrouter', baseUrl: 'https://example.test', auth: 'bearer',
        models: {}, contextWindow: null, linkClaude: true, folder: '/test' } },
  ] });
  mount({ agents: [agent('a', { provider: 'custom-office' })] });
  const icon = screen.getByRole('img', { name: 'Office gateway' });
  expect(icon.querySelector('img')?.getAttribute('src')).toMatch(/openrouter\.svg$/);
});

it.each(['running', 'done'] as const)('ответ старого хоста: прежний Reads needs_human не скрывает более новый %s', (state) => {
  const A = S.parleyAgents;
  useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: ['agents.list', 'agents.activity'] } });
  useParleyAgentsStore.setState({ activity: {
    // agents.activity puts waits first, even when the Reads run has ended and the next run has started.
    items: [
      { kind: 'run', id: 'old', agent: 'a', title: 'Old task', source: { kind: 'schedule' }, state: 'waits',
        startedAt: '2026-12-13T10:00:00.000Z', endedAt: '2026-12-13T10:01:00.000Z' },
      { kind: 'run', id: 'new', agent: 'a', title: 'New task', source: { kind: 'schedule' }, state,
        startedAt: '2026-12-13T11:00:00.000Z', ...(state === 'done' ? { endedAt: '2026-12-13T11:01:00.000Z' } : {}) },
    ],
    counters: { running: Number(state === 'running'), waits: 1, failed: 0 },
  } });
  mount({ agents: [agent('a')] });

  const card = within(screen.getByRole('article'));
  expect(card.queryByText(A.filterWaits)).toBeNull();
  expect(card.getByText(state === 'running' ? A.filterWorking : A.runs.states.done!)).toBeTruthy();
  expect(screen.getByRole('button', { name: `${A.filterWaits} (0)` })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: `${A.filterWorking} (${state === 'running' ? 1 : 0})` }));
  expect(screen.queryAllByRole('article')).toHaveLength(state === 'running' ? 1 : 0);
});

it.each(['running', 'done'] as const)('показывает новое %s из сводки, когда в ленте осталась старая строка ожидания', state => {
  const A = S.parleyAgents;
  useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: ['agents.list', 'agents.activity'] } });
  const activity = {
    items: [{
      kind: 'run', id: 'old', agent: 'a', title: 'Old task', source: { kind: 'run' }, state: 'waits',
      startedAt: '2026-12-13T10:00:00.000Z',
    } satisfies AgentActivityItem],
    counters: { running: Number(state === 'running'), waits: 1, failed: 0 },
    latestByAgent: { a: state },
  };
  useParleyAgentsStore.setState({ activity });
  mount({ agents: [agent('a')] });

  const card = within(screen.getByRole('article'));
  expect(card.getByText(state === 'running' ? A.filterWorking : A.runs.states.done!)).toBeTruthy();
  expect(card.queryByText(A.filterWaits)).toBeNull();
  expect(screen.getByRole('button', { name: `${A.filterWaits} (0)` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${A.filterWorking} (${state === 'running' ? 1 : 0})` })).toBeTruthy();
});

it('строка расписания на карточке — как в разделе Schedules: правило колонки и дни со временем', () => {
  mount({ schedules: [
    { ...schedule('s1', 'a'), kind: 'column', when: null, columnKey: 'review', everyMinutes: 0 },
    { ...schedule('s2', 'b'), when: { at: '09:00', days: [1, 2, 3, 4, 5] }, everyMinutes: 1440 },
  ] });
  const L = S.parleyAgents.schedules;
  const card = (stem: string) => within(screen.getByRole('heading', { name: `Name ${stem}` }).closest('article')!);
  expect(card('a').getByText(L.entersColumn(S.board.columns.review), { exact: false })).toBeTruthy();
  expect(card('b').getByText(L.atTime(L.form.presets.weekdays, '09:00'), { exact: false })).toBeTruthy();
});

it('Open as session передаёт роль и провайдера только с карточки session-агента', () => {
  mount({ agents: [agent('reviewer', { mode: 'session', provider: 'codex' }), agent('reader'), agent('fixer', { mode: 'own' })] });
  const open = (name: string): void => { fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.card.more}: ${name}` }), { pointerType: 'mouse', button: 0, isPrimary: true }); };
  for (const name of ['Name reader', 'Name fixer']) {
    open(name);
    expect(screen.queryByRole('menuitem', { name: S.parleyAgents.card.openAsSession })).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  }
  open('Name reviewer');
  fireEvent.click(screen.getByRole('menuitem', { name: S.parleyAgents.card.openAsSession }));
  expect(useUiStore.getState().dialogs.newSession).toEqual({
    open: true, work: null, room: false, preset: { role: 'parley:reviewer', provider: 'codex' },
  });
  useUiStore.getState().closeNewSessionDialog();
  useUiStore.getState().openNewSessionDialog();
  expect(useUiStore.getState().dialogs.newSession.preset).toBeUndefined();
});

it('All/Scheduled показывают правильные счётчики и фильтруют карточки', () => {
  mount();
  expect(screen.getByRole('button', { name: `${S.parleyAgents.filterAll} (3)` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${S.parleyAgents.filterScheduled} (2)` })).toBeTruthy();
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.filterScheduled} (2)` }));
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(2);
  expect(document.querySelector('[data-agent="a"]')).not.toBeNull();
  expect(document.querySelector('[data-agent="b"]')).not.toBeNull();
  expect(document.querySelector('[data-agent="c"]')).toBeNull();
});

it('агент с несколькими расписаниями считается один раз в Scheduled', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.filterScheduled} (2)` }));
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(2);
});

it('поиск по имени и description независимо от регистра', () => {
  mount({ agents: [agent('a', { name: 'Alpha' }), agent('b', { description: 'beta notes' }), agent('c')] });
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: '  alpha  ' } });
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(1);
  expect(document.querySelector('[data-agent="a"]')).not.toBeNull();
  fireEvent.change(input, { target: { value: 'BETA' } });
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(1);
  expect(document.querySelector('[data-agent="b"]')).not.toBeNull();
  fireEvent.change(input, { target: { value: '   ' } });
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(3);
});

it('поиск внутри Scheduled сохраняет выбранный фильтр', () => {
  mount({ agents: [agent('a', { name: 'Alpha' }), agent('b', { name: 'Beta' }), agent('c')] });
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.filterScheduled} (2)` }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alpha' } });
  expect(document.querySelectorAll('[data-agent]')).toHaveLength(1);
  expect(document.querySelector('[data-agent="a"]')).not.toBeNull();
});

it('пустой результат поиска показывает понятное состояние', () => {
  mount({ agents: [agent('a')] });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
  expect(screen.getByText(S.parleyAgents.noResults)).toBeTruthy();
  expect(document.querySelector('[data-agent]')).toBeNull();
});

it('Duplicate читает агента и отдаёт черновик копии без вызова host', async () => {
  const { bridge, onDuplicate } = mount({ agents: [agent('a', { name: 'Alpha', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'] })] });
  bridge.setHandler('agents.get', () => ({ agent: { ...agent('a', { name: 'Alpha', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'] }), instructions: 'Body' } }));
  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.card.more}: Alpha` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.duplicate}: Alpha` }));
  await waitFor(() => expect(onDuplicate).toHaveBeenCalled());
  expect(onDuplicate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Alpha copy', description: 'Desc a', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'], instructions: 'Body' }));
  expect(bridge.calls.some(call => call.method === 'agents.create')).toBe(false);
  expect(bridge.calls.some(call => call.method === 'agents.save')).toBe(false);
});

it('Delete спрашивает подтверждение; Cancel не вызывает host; подтверждение зовёт agents.delete', async () => {
  const { bridge } = mount({ agents: [agent('a')] });
  bridge.setHandler('agents.delete', () => ({ ok: true }));
  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.card.more}: Name a` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.delete}: Name a` }));
  const confirm = document.querySelector('[data-agent-confirm]') as HTMLElement;
  expect(confirm).not.toBeNull();
  expect(confirm.textContent).toContain(S.parleyAgents.deleteConfirm('Name a'));
  expect(bridge.calls.some(call => call.method === 'agents.delete')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
  expect(document.querySelector('[data-agent-confirm]')).toBeNull();
  expect(bridge.calls.some(call => call.method === 'agents.delete')).toBe(false);

  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.card.more}: Name a` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.delete}: Name a` }));
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.deleteConfirmButton }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.delete').length).toBe(1));
  expect(bridge.calls.find(call => call.method === 'agents.delete')!.params).toEqual({ stem: 'a' });
});

it('Duplicate не зовёт agents.save со старым stem', async () => {
  const { bridge, onDuplicate } = mount({ agents: [agent('a')] });
  bridge.setHandler('agents.get', () => ({ agent: { ...agent('a'), instructions: 'Body' } }));
  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.card.more}: Name a` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.duplicate}: Name a` }));
  await waitFor(() => expect(onDuplicate).toHaveBeenCalled());
  expect(bridge.calls.some(call => call.method === 'agents.create')).toBe(false);
  expect(bridge.calls.some(call => call.method === 'agents.save')).toBe(false);
});

it('показывает только последнюю активность каждого агента и фильтрует её вместе с поиском', () => {
  const A = S.parleyAgents;
  const activity = (stem: string, state: AgentActivityItem['state'], date: number): AgentActivityItem => ({
    kind: state === 'waits' ? 'card' : 'run', id: `${stem}-${date}`, agent: stem, title: 'Task',
    source: { kind: state === 'waits' ? 'card' : 'run' }, state, startedAt: new Date(date).toISOString(),
  });
  const connect = (methods: string[]) => useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods } });
  connect(['agents.list', 'agents.activity']);
  useParleyAgentsStore.setState({ activity: {
    items: [activity('b', 'waits', 3), activity('a', 'running', 4), activity('c', 'running', 1), activity('c', 'done', 2)],
    counters: { running: 2, waits: 1, failed: 0 },
  } });
  mount({ agents: [agent('a'), agent('b'), agent('c'), agent('d')] });
  const card = (stem: string) => within(screen.getByRole('heading', { name: `Name ${stem}` }).closest('article')!);
  expect(card('a').getByText(A.filterWorking)).toBeTruthy();
  expect(card('b').getByText(A.filterWaits)).toBeTruthy();
  expect(card('c').getByText(A.runs.states.done!)).toBeTruthy();
  expect(card('d').queryByText(A.filterWorking)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: `${A.filterWorking} (1)` }));
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(card('a').getByText(A.filterWorking)).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'name b' } });
  expect(screen.queryByRole('article')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: `${A.filterWaits} (1)` }));
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(card('b').getByText(A.filterWaits)).toBeTruthy();

  // Старый хост не показывает даже данные, оставшиеся в сторе, и выходит из скрытого фильтра.
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  act(() => connect(['agents.list']));
  expect(screen.queryByRole('button', { name: `${A.filterWaits} (1)` })).toBeNull();
  expect(screen.getAllByRole('article')).toHaveLength(4);
  expect(card('b').queryByText(A.filterWaits)).toBeNull();
});

it('карточка подписывает роль; без роли подписи нет (2.2б)', () => {
  mount({ agents: [agent('a', { role: 'product' }), agent('b')] });
  expect(document.querySelectorAll('[data-agent-role]')).toHaveLength(1);
  expect(document.querySelector('[data-agent-role]')!.textContent).toBe(S.parleyAgents.flowRole(S.parleyAgents.roles.product));
});
