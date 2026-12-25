import { act, cleanup, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { PARLEY_AGENT_BUILDER_MODES, PARLEY_AGENT_BUILDER_TASK } from '@parley/core/parley-agent-templates';
import type { WorkSession } from '@parley/core';
import { KIMI_NATIVE_TERMINAL_FEATURE, refKey, type AgentColor, type AgentMode, type AgentSummary } from '@parley/protocol';
import { collaborationStrings } from '../../shared/catalogs/collaboration.js';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { AgentsView } from './AgentsView.js';
import { AgentsSync } from './AgentsSync.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore, type ProviderInfo } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { activityMap, makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { useActivityStore } from '../store/activity.js';
import { chooseOption, installRadixSelectPolyfills } from '../test-utils/radix-select.js';
import { makeDetail, makeProposal, makeRun, makeSchedule } from './fixtures.js';
import { builderHiddenKey, resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { workKey } from '../../shared/work-keys.js';
import { useBoardStore } from '../board/board-store.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { findTab } from '../layout/tree.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.mock('@xterm/xterm', async () => (await import('../test-utils/xterm-mock.js')).xtermModule);
vi.mock('@xterm/addon-fit', () => ({ FitAddon: vi.fn().mockImplementation(() => ({ fit: () => {} })) }));
vi.mock('@xterm/addon-search', async () => (await import('../test-utils/xterm-mock.js')).searchModule);
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: vi.fn().mockImplementation(() => ({ onContextLoss: () => {}, dispose: () => {} })) }));
vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });

installRadixSelectPolyfills();

const render = (ui: ReactElement) => renderView(ui, { wrapper: TooltipProvider });

const agent = (stem: string, patch: Partial<AgentSummary> = {}): AgentSummary => ({
  stem, id: `parley:${stem}`, name: `Name ${stem}`, description: `Desc ${stem}`, tools: [], hash: 'h',
  mode: 'reads' as AgentMode, color: 'clay' as AgentColor, ...patch,
});

const ready = (patch: Partial<ReturnType<typeof useParleyAgentsStore.getState>>): void => {
  useParleyAgentsStore.setState({ supported: true, status: 'ready', dir: '/home/agents', agents: [], invalid: [], modesReady: ['reads'], ...patch });
};

const provider = (id: string, label: string): ProviderInfo => ({ id, label, available: true, version: null, limits: null });
const SCHEDULE_BUDGET = { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 };

beforeEach(() => {
  resetParleyAgents();
  useParleyAgentsStore.setState({ supported: false });
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [], loaded: true, refreshing: false });
  useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: true });
});
afterEach(cleanup);

const connectRuns = (methods: string[]): void => { useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods } }); };

it('хост без agents.list: вместо списка сообщение о новом хосте', () => {
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.unavailable)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: S.parleyAgents.title })).toBeNull();
});

it('пустое состояние: подсказка, плитка New agent и кнопка в шапке открывают экран выбора примера', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.empty)).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.emptyHint)).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]);
  expect(document.querySelector('[data-agent-start]')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.agentStart.blankAgent }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.form.titleNew })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
  fireEvent.click(document.querySelector('[data-new-agent]')!);
  expect(document.querySelector('[data-agent-start]')).not.toBeNull();
});

it('пункт Edit в меню карточки открывает форму правки этого агента', async () => {
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { ...agent(stem), instructions: 'Body' } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.edit}: Name a` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.edit}: Name a` }));
  await waitFor(() => expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Name a'));
});

it('Duplicate открывает форму нового агента с копией полей и создаёт его только по Save', async () => {
  ready({ agents: [agent('a', { name: 'Alpha', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'] })] });
  useProvidersStore.setState({
    providers: [
      { id: 'claude', label: 'Claude', available: true, version: null, limits: null, agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: false, reason: 'unsupported' } } },
    ],
  });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => ({ agent: { ...agent('a', { name: 'Alpha', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'] }), instructions: 'Body' } }));
  bridge.setHandler('agents.create', () => ({ stem: 'alpha-copy' }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.pointerDown(screen.getByRole('button', { name: `${S.parleyAgents.edit}: Alpha` }), { pointerType: 'mouse', button: 0, isPrimary: true });
  fireEvent.click(screen.getByRole('menuitem', { name: `${S.parleyAgents.menu.duplicate}: Alpha` }));
  await waitFor(() => expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Alpha copy'));
  expect(bridge.calls.some(call => call.method === 'agents.create')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.save }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.create').length).toBe(1));
  const createCall = bridge.calls.find(call => call.method === 'agents.create')!;
  expect(createCall.params).toMatchObject({ name: 'Alpha copy', description: 'Desc a', mode: 'session', color: 'teal', provider: 'claude', tools: ['files'], instructions: 'Body' });
  expect(createCall.params).not.toHaveProperty('stem');
});

it('карточка агента: имя, описание, режим, провайдер, расписание, Run, Schedule, меню; инструменты не показываются', () => {
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs', 'agents.schedules', 'agents.saveSchedule']);
  useProvidersStore.setState({ providers: [provider('claude', 'Claude')] });
  ready({
    agents: [agent('a', { mode: 'session', provider: 'claude', color: 'teal' })],
    schedules: [makeSchedule('s1', { agent: 'a', everyMinutes: 120, when: { every: 120 } })],
    budget: SCHEDULE_BUDGET,
  });
  render(<AgentsView bridge={createFakeBridge()} />);
  const card = document.querySelector('[data-agent="a"]') as HTMLElement;
  expect(card).not.toBeNull();
  expect(screen.getByText('Name a')).toBeTruthy();
  expect(screen.getByText('Desc a')).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.modes.session)).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Claude' })).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.schedules.every.hours(2))).toBeTruthy();
  expect(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name a` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${S.parleyAgents.card.schedule}: Name a` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${S.parleyAgents.edit}: Name a` })).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.tools.files!)).toBeNull();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
  const avatar = card.querySelector('[aria-hidden="true"]') as HTMLElement;
  expect(avatar?.textContent).toBe('NA');
  expect(avatar?.style.backgroundColor).toContain('--agent-colour-5');
});

it('провайдер агента: найден — label, не найден — id, пустой — умолчание окна', () => {
  ready({ agents: [
    agent('a', { provider: 'claude' }),
    agent('b', { provider: 'unknown' }),
    agent('c', { provider: undefined }),
  ] });
  useProvidersStore.setState({ providers: [provider('claude', 'Claude')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('img', { name: 'Claude' })).toBeTruthy();
  expect(screen.getByRole('img', { name: 'unknown' }).textContent).toBe('U');
  expect(screen.getByRole('img', { name: S.parleyAgents.providerDefault }).textContent).toBe('?');
});

it('провайдер по умолчанию: предпочтение окна учитывает режим, явный id не заменяется', () => {
  ready({
    agents: [
      agent('a', { mode: 'session', provider: undefined }),
      agent('b', { mode: 'reads', provider: '' }),
      agent('c', { mode: 'reads', provider: 'claude' }),
    ],
  });
  useProvidersStore.setState({
    providers: [
      { ...provider('claude', 'Claude'), agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: false, reason: 'unsupported' } } },
      { ...provider('kimi', 'Kimi'), agentModes: { reads: { ok: true }, session: { ok: false, reason: 'unsupported' }, own: { ok: false, reason: 'unsupported' } } },
    ],
  });
  useUiStore.setState({ ui: { ...DEFAULT_UI, lastProvider: 'kimi' } });
  render(<AgentsView bridge={createFakeBridge()} />);
  const cardA = document.querySelector('[data-agent="a"]') as HTMLElement;
  const cardB = document.querySelector('[data-agent="b"]') as HTMLElement;
  const cardC = document.querySelector('[data-agent="c"]') as HTMLElement;
  expect(within(cardA).getByRole('img', { name: 'Claude' })).toBeTruthy();
  expect(within(cardB).getByRole('img', { name: 'Kimi' })).toBeTruthy();
  expect(within(cardC).getByRole('img', { name: 'Claude' })).toBeTruthy();
});

it('старый хост без agentModes: пустой провайдер берёт label по agentRuns для reads', () => {
  ready({ agents: [agent('a', { provider: undefined })] });
  useProvidersStore.setState({
    providers: [
      { ...provider('claude', 'Claude'), agentRuns: false },
      { ...provider('kimi', 'Kimi'), agentRuns: true },
    ],
  });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('img', { name: 'Kimi' })).toBeTruthy();
  expect(screen.queryByRole('img', { name: 'Claude' })).toBeNull();
});

it('карточка без расписания показывает нейтральную строку', () => {
  ready({ agents: [agent('a')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.card.noSchedule)).toBeTruthy();
});

it('неверный файл — строка с именем файла и причиной по коду', () => {
  ready({ invalid: [{ file: 'bad.md', code: 'invalid-yaml' }, { file: 'odd.md', code: 'no-such-code' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const rows = [...document.querySelectorAll('[data-invalid]')];
  expect(rows.map(row => row.textContent)).toEqual([
    S.parleyAgents.invalidFile('bad.md', S.parleyAgents.reasons['invalid-yaml']!),
    S.parleyAgents.invalidFile('odd.md', S.parleyAgents.unknownReason),
  ]);
  expect(rows.map(row => row.querySelector('bdi')?.textContent)).toEqual(['bad.md', 'odd.md']);
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
});

it('discovery-limit приходит без имени файла: показана одна причина', () => {
  ready({ invalid: [{ file: '', code: 'discovery-limit' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.reasons['discovery-limit']!)).toBeTruthy();
});

it('причина есть для каждого кода AgentFileCode', () => {
  const codes = ['invalid-id', 'missing-frontmatter', 'invalid-yaml', 'invalid-schema', 'invalid-utf8', 'file-too-large', 'unreadable', 'discovery-limit'];
  for (const code of codes) expect(S.parleyAgents.reasons[code], code).toBeTruthy();
});

it('ошибка чтения показана как alert', () => {
  ready({ status: 'error' });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('alert').textContent).toBe(S.parleyAgents.error);
});

it('Refresh перечитывает список', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('fresh')], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(screen.getByText('Name fresh')).toBeTruthy());
  expect(bridge.calls.filter(call => call.method === 'agents.list').length).toBe(1);
});

it('Refresh перечитывает и запуски, когда у хоста есть agents.runs; без метода — нет', async () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.runs').length).toBe(1));
  cleanup();
  connectRuns(['agents.list']);
  const old = createFakeBridge();
  old.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={old} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(old.calls.filter(call => call.method === 'agents.list').length).toBe(1));
  expect(old.calls.some(call => call.method === 'agents.runs')).toBe(false);
});

it('переключатель разделов показывает только доступные; выбор сохраняется в ui-store', () => {
  connectRuns(['agents.list', 'agents.runs', 'agents.schedules']);
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('button', { name: S.parleyAgents.sections.agents })).toBeTruthy();
  expect(screen.getByRole('button', { name: S.parleyAgents.sections.runs })).toBeTruthy();
  expect(screen.getByRole('button', { name: S.parleyAgents.sections.schedules })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.schedules }));
  expect(useUiStore.getState().ui.agentsSection).toBe('schedules');
});

it('выбранный недоступный раздел заменяется на Agents', () => {
  useUiStore.setState({ ui: { ...DEFAULT_UI, agentsSection: 'runs' } });
  connectRuns(['agents.list']);
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.queryByRole('button', { name: S.parleyAgents.sections.runs })).toBeNull();
  expect(screen.getByRole('button', { name: S.parleyAgents.sections.agents })).toBeTruthy();
  expect(useUiStore.getState().ui.agentsSection).toBe('runs');
});

it('строка Folder удалена', () => {
  ready({ dir: '/home/agents' });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(document.body.textContent).not.toContain('Folder:');
});

it('длинное имя обрезается: у заголовка карточки truncate и полный текст в title', () => {
  const long = 'N'.repeat(200);
  ready({ agents: [{ ...agent('a'), name: long }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const name = screen.getByText(long);
  expect(name.className).toContain('truncate');
  expect(name.getAttribute('title')).toBe(long);
});

it('событие store после монтирования обновляет галерею', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  act(() => ready({ agents: [agent('late')] }));
  expect(screen.getByText('Name late')).toBeTruthy();
});

it('хост с agents.runNow: Run в карточке открывает форму запуска, Back возвращает к списку', async () => {
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name a` }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.runs.form.title('Name a') })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.runs.form.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
});

it('Run на карточке Session открывает форму запуска через доску', async () => {
  connectRuns(['agents.list', 'agents.runNow']);
  ready({ agents: [agent('a', { mode: 'session' })] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name a` }));
  expect(screen.getByText(S.parleyAgents.runs.form.sessionNote)).toBeTruthy();
  expect(screen.queryByText(S.board.dispatch.ownCopy)).toBeNull();
  await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
});

it('Run агента Own (11.5): форма 7.9 с подписью об отдельной копии, agents.runNow с workId и accept, ответ ведёт на доску', async () => {
  vi.mocked(toast).mockClear();
  connectRuns(['agents.list', 'agents.runNow']);
  ready({ agents: [agent('fixer', { mode: 'own', provider: 'claude' })], modesReady: ['reads', 'session', 'own'] });
  useWorksStore.setState({ entries: [makeWork('w-2', { projectPath: '/tmp/proj-a', title: 'Agents' })] });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {} });
  const ok = { ok: true } as const;
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [
    { id: 'claude', label: 'Claude', available: true, agentModes: { reads: ok, session: ok, own: ok } },
    { id: 'qwen', label: 'Qwen', available: true, agentModes: { reads: ok, session: ok, own: { ok: false, reason: 'Qwen cannot work on its own.' } } },
  ] }));
  bridge.setHandler('agents.runNow', () => ({ kind: 'card', cardId: 'b-014', dispatchId: 'd-1' }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name fixer` }));
  const F = S.parleyAgents.runs.form;
  expect(screen.getByRole('heading', { name: F.title('Name fixer') })).toBeTruthy();
  expect(screen.getByText(S.board.dispatch.ownCopy)).toBeTruthy();
  const providerField = await screen.findByRole('combobox', { name: F.provider });
  expect(providerField.textContent).toContain('Claude');
  fireEvent.keyDown(providerField, { key: 'ArrowDown' });
  const qwen = await screen.findByRole('option', { name: /Qwen/ });
  expect(qwen.getAttribute('aria-disabled')).toBe('true');
  expect(within(qwen).getByText('Qwen cannot work on its own.')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  fireEvent.change(screen.getByLabelText(F.task), { target: { value: 'Fix the flaky test' } });
  fireEvent.click(screen.getByRole('button', { name: F.start }));

  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.runNow')).toHaveLength(1));
  expect(bridge.calls.find(call => call.method === 'agents.runNow')!.params).toEqual({
    stem: 'fixer', projectPath: '/tmp/proj-a', workId: 'w-2', task: 'Fix the flaky test', provider: 'claude', accept: ['run', 'card'],
  });
  await waitFor(() => expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy());
  const [message, options] = vi.mocked(toast).mock.calls[0]!;
  expect(message).toBe(F.cardCreated('b-014'));
  const key = workKey('/tmp/proj-a', 'w-2');
  useLayoutStore.getState().hydrate(key, null);
  (options?.action as { onClick: () => void }).onClick();
  expect(useLayoutStore.getState().activeWorkKey).toBe(key);
  expect(findTab(useLayoutStore.getState().layouts[key]!, tabId.board())).toBeTruthy();
  expect(useBoardStore.getState().filter).toEqual({ kind: 'project', path: '/tmp/proj-a' });
});

it('хост без agents.runNow: у карточки нет кнопки Run', () => {
  connectRuns(['agents.list']);
  ready({ agents: [agent('a')], runs: [makeRun('r1')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.queryByRole('button', { name: `${S.parleyAgents.card.run}: Name a` })).toBeNull();
});

it('раздел Runs показывает список запусков; строка открывает подробности, Back возвращает; запуск из стора появляется без перезагрузки', async () => {
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', ({ runId }) => ({ run: makeDetail(runId, { state: 'done', summary: 'Found nothing odd' }) }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.runs }));
  expect(screen.getByText(S.parleyAgents.runs.empty)).toBeTruthy();
  act(() => ready({ runs: [makeRun('r1', { state: 'running', agent: 'a' })] }));
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${S.parleyAgents.runs.open}`) }));
  await screen.findByText('Found nothing odd');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.runs.details.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
  expect(bridge.calls.some(call => call.method === 'agents.activity')).toBe(false);
});

it('при наличии agents.activity раздел Runs открывает объединённый список и детали reads', async () => {
  const R = S.parleyAgents.runs;
  connectRuns(['agents.list', 'agents.activity', 'agents.run', 'agents.runSteps']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  const run = makeDetail('r1', { state: 'done', summary: 'Result of the unified run' });
  bridge.setHandler('agents.activity', () => ({
    items: [{ kind: 'run', id: run.id, agent: run.agent, title: run.task, source: { kind: 'run' }, state: 'done', startedAt: run.createdAt }],
    counters: { running: 0, waits: 0, failed: 0 },
  }));
  bridge.setHandler('agents.run', () => ({ run }));
  bridge.setHandler('agents.runSteps', () => ({ steps: [] }));
  render(<AgentsView bridge={bridge} />);

  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.runs }));
  fireEvent.click(await screen.findByRole('button', { name: R.activity.openRow(R.activity.actions.result, 'Name a', R.states.done!, run.task) }));
  expect(await screen.findByText(run.summary)).toBeTruthy();
  expect(bridge.calls).toContainEqual({ method: 'agents.activity', params: { limit: 200 } });
  expect(bridge.calls.some(call => call.method === 'agents.runs')).toBe(false);
});

it('Runs обновляет статус при вопросе сессии, её продолжении и завершении диспетчером', async () => {
  connectRuns(['agents.list', 'agents.activity']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  const ref = { projectPath: '/tmp/project', workId: 'w-1', sessionId: 's-1' };
  let state: 'running' | 'waits' | 'done' = 'running';
  bridge.setHandler('agents.activity', () => ({
    items: [{ kind: 'card', id: 'bd1', agent: 'a', title: 'Review card', source: { kind: 'card' },
      state, startedAt: '2026-12-13T12:00:00.000Z', sessionRef: ref, cardId: 'b-1' }],
    counters: { running: Number(state === 'running'), waits: Number(state === 'waits'), failed: 0 },
  }));
  const { container } = render(<AgentsView bridge={bridge} />);
  const row = () => container.querySelector('[data-activity="card:bd1"]');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.runs }));
  await waitFor(() => expect(row()?.getAttribute('data-run-state')).toBe('running'));

  state = 'waits';
  act(() => bridge.emit('activity.changed', makeActivity(ref, 'blocked')));
  await waitFor(() => expect(row()?.getAttribute('data-run-state')).toBe('waits'));

  state = 'running';
  act(() => bridge.emit('activity.changed', makeActivity(ref, 'working')));
  await waitFor(() => expect(row()?.getAttribute('data-run-state')).toBe('running'));

  state = 'done';
  act(() => bridge.emit('board.dispatch.changed', { projectPath: ref.projectPath }));
  await waitFor(() => expect(row()?.getAttribute('data-run-state')).toBe('done'));
});

it('чтение запусков не удалось: в разделе запусков строка из каталога', () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({ runsFailed: true });
  render(<AgentsView bridge={createFakeBridge()} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.runs }));
  expect(screen.getByText(S.parleyAgents.runs.readFailed)).toBeTruthy();
});

const SCHEDULE_METHODS = ['agents.list', 'agents.runNow', 'agents.runs', 'agents.schedules', 'agents.saveSchedule', 'agents.setSchedule', 'agents.deleteSchedule'];

const RUN_SCHEDULE_METHODS = [...SCHEDULE_METHODS, 'agents.runScheduleNow'];
const activeTimer = (id: string, patch: Parameters<typeof makeSchedule>[1] = {}) => makeSchedule(id, {
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(), ...patch,
});

it.each(['timer', 'empty'] as const)('основной Run ждёт успешного чтения расписаний (%s)', async (result) => {
  connectRuns(RUN_SCHEDULE_METHODS);
  const bridge = createFakeBridge();
  const response = {
    schedules: result === 'timer' ? [activeTimer('one')] : [],
    budget: SCHEDULE_BUDGET,
  };
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('a')], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  bridge.setHandler('agents.runScheduleNow', () => ({ kind: 'run', runId: 'run-1' }));
  let finish!: () => void;
  bridge.setHandler('agents.schedules', () => {
    bridge.setHandler('agents.schedules', () => response);
    return new Promise((resolve, reject) => {
      finish = result === 'timer' ? () => resolve(response) : () => reject(new Error('unavailable'));
    });
  });
  render(<><AgentsSync bridge={bridge} /><AgentsView bridge={bridge} /></>);

  const A = S.parleyAgents;
  const runName = { name: `${A.card.run}: Name a` };
  const primary = await screen.findByRole<HTMLButtonElement>('button', runName);
  expect(primary.disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toBe(A.schedules.loading);
  expect(screen.queryByText(A.card.noSchedule)).toBeNull();
  expect(screen.queryByRole('button', { name: `${A.filterScheduled} (0)` })).toBeNull();
  fireEvent.click(primary);
  expect(screen.queryByLabelText(A.runs.form.task)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: `${A.card.manualRun}: Name a` }));
  expect(await screen.findByLabelText(A.runs.form.task)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: A.runs.form.back }));

  await act(async () => finish());
  if (result === 'empty') {
    expect(screen.getByRole('alert').textContent).toBe(A.schedules.readFailed);
    expect(screen.getByRole<HTMLButtonElement>('button', runName).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: `${A.card.manualRun}: Name a` }).disabled).toBe(false);
    expect(screen.queryByText(A.card.noSchedule)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: A.refresh }));
    expect(await screen.findByText(A.card.noSchedule)).toBeTruthy();
  }

  const readyRun = screen.getByRole<HTMLButtonElement>('button', runName);
  expect(readyRun.disabled).toBe(false);
  fireEvent.click(readyRun);
  if (result === 'timer') {
    expect(await screen.findByText(A.schedules.runStarted)).toBeTruthy();
    expect(bridge.calls.filter(call => call.method === 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 'one' }]);
  } else {
    expect(await screen.findByLabelText(A.runs.form.task)).toBeTruthy();
    expect(bridge.calls.some(call => call.method === 'agents.runScheduleNow')).toBe(false);
  }
});

it('основной Run запускает единственный таймер по id, даже если нажать повторно из Schedules', async () => {
  connectRuns(RUN_SCHEDULE_METHODS);
  const schedules = [activeTimer('one', { model: 'sonnet' })];
  ready({ agents: [agent('a')], schedules, budget: SCHEDULE_BUDGET });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules, budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  let finish!: () => void;
  bridge.setHandler('agents.runScheduleNow', () => new Promise(resolve => {
    finish = () => resolve({ kind: 'run', runId: 'run-1' });
  }));
  render(<AgentsView bridge={bridge} />);
  const A = S.parleyAgents;
  const primary = screen.getByRole<HTMLButtonElement>('button', { name: `${A.card.run}: Name a` });
  fireEvent.click(primary);
  expect(primary.disabled).toBe(true);
  expect(screen.getByRole('button', { name: `${A.card.manualRun}: Name a` })).toBeTruthy();
  expect(screen.queryByLabelText(A.runs.form.task)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: A.sections.schedules }));
  fireEvent.click(screen.getByRole('button', { name: A.schedules.runNow }));
  expect(bridge.calls.filter(call => call.method === 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 'one' }]);
  expect(bridge.calls.some(call => call.method === 'agents.runNow')).toBe(false);
  await act(async () => finish());
});

it('при нескольких таймерах Run показывает их названия, проекты и частоту, без правил колонок', async () => {
  connectRuns(RUN_SCHEDULE_METHODS);
  const schedules = [
    activeTimer('morning', { name: 'Morning', projectPath: '/tmp/north', when: { every: 60 } }),
    activeTimer('fast', { name: 'Fast', projectPath: '/tmp/south', when: { every: 15 } }),
    activeTimer('old', { name: 'Old', state: 'paused', pauseReason: 'resave-required' }),
    activeTimer('rule', { name: 'Review rule', kind: 'column', columnKey: 'review', when: null }),
  ];
  ready({ agents: [agent('a')], schedules, budget: SCHEDULE_BUDGET });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules, budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  bridge.setHandler('agents.runScheduleNow', () => ({ kind: 'run', runId: 'run-1' }));
  render(<AgentsView bridge={bridge} />);
  const A = S.parleyAgents;
  fireEvent.keyDown(screen.getByRole('button', { name: `${A.card.run}: Name a` }), { key: 'ArrowDown' });
  const menu = within(await screen.findByRole('menu', { name: `${A.card.run}: Name a` }));
  expect(menu.getByRole('menuitem', { name: `Morning · north · ${A.schedules.every.hours(1)}` })).toBeTruthy();
  expect(menu.queryByText('Review rule')).toBeNull();
  const old = menu.getByRole('menuitem', { name: /^Old ·/ });
  expect(old.getAttribute('aria-disabled')).toBe('true');
  expect(within(old).getByText(A.schedules.state.pause['resave-required']!)).toBeTruthy();
  fireEvent.click(old);
  expect(bridge.calls.some(call => call.method === 'agents.runScheduleNow')).toBe(false);
  fireEvent.click(menu.getByRole('menuitem', { name: `Fast · south · ${A.schedules.every.minutes(15)}` }));
  expect(await screen.findByText(A.schedules.runStarted)).toBeTruthy();
  expect(bridge.calls.filter(call => call.method === 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 'fast' }]);
});

it('единственный старый таймер Session блокирует запуск с карточки и открывается на проверку через расписания', () => {
  connectRuns(RUN_SCHEDULE_METHODS);
  ready({
    agents: [agent('a', { mode: 'session' })],
    schedules: [activeTimer('old', { state: 'paused', pauseReason: 'resave-required' })],
    budget: SCHEDULE_BUDGET,
  });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  const A = S.parleyAgents;
  const run = screen.getByRole<HTMLButtonElement>('button', { name: `${A.card.run}: Name a` });
  expect(run.disabled).toBe(true);
  fireEvent.click(run);
  expect(screen.getByText(A.schedules.state.pause['resave-required']!)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: A.card.viewSchedules }));
  fireEvent.click(screen.getByRole('button', { name: `${A.schedules.reviewSchedule}: Night Watch` }));
  expect(screen.getByRole('heading', { name: A.schedules.form.titleEdit })).toBeTruthy();
  expect(screen.getByText(A.schedules.form.permissions.session)).toBeTruthy();
  expect(bridge.calls.some(call => call.method === 'agents.runScheduleNow' || call.method === 'agents.setSchedule')).toBe(false);
});

it('старый хост не получает запрос запуска таймера, ручной запуск остаётся отдельным действием', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [activeTimer('one')], budget: SCHEDULE_BUDGET });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  const A = S.parleyAgents;
  const run = screen.getByRole<HTMLButtonElement>('button', { name: `${A.card.run}: Name a` });
  expect(run.disabled).toBe(true);
  expect(screen.getByText(A.schedules.runUnavailable)).toBeTruthy();
  fireEvent.click(run);
  fireEvent.click(screen.getByRole('button', { name: `${A.card.manualRun}: Name a` }));
  expect(await screen.findByLabelText(A.runs.form.task)).toBeTruthy();
  expect(bridge.calls.some(call => call.method === 'agents.runScheduleNow' || call.method === 'agents.runNow')).toBe(false);
});

it('если есть только правило колонки, Run открывает прежнюю форму', async () => {
  connectRuns(RUN_SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [activeTimer('rule', { kind: 'column', columnKey: 'review', when: null })], budget: SCHEDULE_BUDGET });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name a` }));
  expect(await screen.findByLabelText(S.parleyAgents.runs.form.task)).toBeTruthy();
  expect(bridge.calls.some(call => call.method === 'agents.runScheduleNow')).toBe(false);
});

it('хост с agents.schedules: раздел Schedules показывает блок с бюджетом', () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')], budget: { spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 } });
  render(<AgentsView bridge={createFakeBridge()} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.schedules }));
  expect(document.querySelector('[data-schedules]')).not.toBeNull();
  expect(screen.getByText(S.parleyAgents.schedules.budget(42, 180))).toBeTruthy();
});

it('хост без agents.schedules: раздела Schedules нет, даже если расписания лежат в сторе', () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.queryByRole('button', { name: S.parleyAgents.sections.schedules })).toBeNull();
  expect(screen.queryByText(S.parleyAgents.schedules.title)).toBeNull();
});

it('хост без agents.schedules сохраняет обычный Run', async () => {
  connectRuns(['agents.list', 'agents.runNow']);
  ready({ agents: [agent('a')], schedules: [activeTimer('one')] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.run}: Name a` }));
  expect(await screen.findByLabelText(S.parleyAgents.runs.form.task)).toBeTruthy();
  expect(bridge.calls.some(call => call.method === 'agents.schedules' || call.method === 'agents.runScheduleNow')).toBe(false);
});

it('New schedule открывает форму расписания, Back возвращает к разделу; Edit открывает форму правки', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.schedules }));
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.schedules.newSchedule }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.schedules.form.titleNew })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.schedules.form.back }));
  fireEvent.keyDown(screen.getByRole('button', { name: `${S.parleyAgents.schedules.menu}: Night Watch` }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: S.parleyAgents.schedules.edit }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.schedules.form.titleEdit })).toBeTruthy();
});

it('Schedule в карточке открывает форму с предвыбранным агентом', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a', { name: 'Alpha' })] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.card.schedule}: Alpha` }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.schedules.form.titleNew })).toBeTruthy();
  expect((screen.getByLabelText(S.parleyAgents.schedules.form.agent) as HTMLButtonElement).textContent).toBe('Alpha');
});

it('Refresh перечитывает и расписания, когда у хоста есть agents.schedules', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [makeSchedule('s9')], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.sections.schedules }));
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(document.querySelector('[data-schedule="s9"]')).not.toBeNull());
});

it('прокручиваемая область вкладки затухает у нижнего края', () => {
  ready({});
  const { container } = render(<AgentsView bridge={createFakeBridge()} />);
  expect(container.querySelector('.overflow-y-auto')?.className).toContain('mask-image');
});

it('Refresh — значок без текста с именем и title, стоит после «New agent» в шапке', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  const refresh = screen.getByRole('button', { name: S.parleyAgents.refresh });
  expect(refresh.textContent).toBe('');
  expect(refresh.getAttribute('title')).toBe(S.parleyAgents.refresh);
  const newAgent = screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0];
  expect(newAgent.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(newAgent.parentElement).toBe(refresh.parentElement);
});

it('возврат фокуса в окно перечитывает список, запуски и расписания; без методов хоста — только список', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.focus(window);
  await waitFor(() => expect(bridge.calls.map(call => call.method).sort()).toEqual(['agents.list', 'agents.runs', 'agents.schedules']));
  cleanup();
  connectRuns(['agents.list']);
  const old = createFakeBridge();
  old.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={old} />);
  fireEvent.focus(window);
  await waitFor(() => expect(old.calls.map(call => call.method)).toEqual(['agents.list']));
});

it('выбор примера открывает форму с его полями; клик не пишет в хост', () => {
  ready({ modesReady: ['reads', 'session', 'own'] });
  const bridge = createFakeBridge();
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]);
  fireEvent.click(screen.getByRole('button', { name: /Commit watcher/ }));
  expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Commit watcher');
  expect((screen.getByLabelText(S.parleyAgents.form.description) as HTMLInputElement).value).toBe('Looks at new commits and flags risky ones.');
  expect(bridge.calls.length).toBe(0);
});

it.each([
  [['reads', 'session', 'own'] as AgentMode[], 'session'],
  [['reads', 'own'] as AgentMode[], 'reads'],
])('New agent → Blank agent при готовых %j открывается в режиме %s', (modesReady, mode) => {
  ready({ modesReady });
  render(<AgentsView bridge={createFakeBridge()} />);
  fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.agentStart.blankAgent }));
  expect(document.querySelector(`[data-agent-mode="${mode}"]`)?.getAttribute('aria-pressed')).toBe('true');
});

it('при открытой форме фокус окна ничего не перечитывает', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.agentStart.blankAgent }));
  fireEvent.focus(window);
  await act(async () => { await Promise.resolve(); });
  expect(bridge.calls.length).toBe(0);
});

it('после размонтирования фокус окна ничего не перечитывает', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  cleanup();
  fireEvent.focus(window);
  await act(async () => { await Promise.resolve(); });
  expect(bridge.calls.length).toBe(0);
});

it('предложения: блок над галереей; Refresh читает и их; Review открывает форму с полями', async () => {
  connectRuns(['agents.list', 'agents.schedules', 'agents.proposals']);
  ready({ proposals: [makeProposal('p1')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 60 } }));
  bridge.setHandler('agents.proposals', () => ({ proposals: [makeProposal('p1')] }));
  render(<AgentsView bridge={bridge} />);
  const proposalHeading = screen.getByRole('heading', { name: S.parleyAgents.proposals.title });
  const gallery = document.querySelector('[data-agent]') ?? document.querySelector('[data-new-agent]');
  expect(gallery).not.toBeNull();
  expect(proposalHeading.compareDocumentPosition(gallery!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.proposals').length).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.proposals.review}: Proposal p1` }));
  expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Proposal p1');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.back }));
  expect(document.querySelector('[data-proposal="p1"]')).not.toBeNull();
});

it('пустое состояние не показывается при предложениях; без них — как раньше', () => {
  ready({ proposals: [makeProposal('p1')] });
  const { unmount } = render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.proposals.title })).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
  unmount();
  ready({ proposals: [] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.empty)).toBeTruthy();
});

it('русский каталог содержит разделы и строки карточки', () => {
  expect(collaborationStrings.en.parleyAgents.sections.agents).toBe('Agents');
  expect(collaborationStrings.ru.parleyAgents.sections.agents).toBe('Агенты');
  expect(collaborationStrings.ru.parleyAgents.card.run).toBe('Запустить');
  expect(collaborationStrings.ru.parleyAgents.modes.reads).toBe('Читает и отчитывается');
});

it('Try it запускает текущий черновик и показывает его итог; See the steps открывает тот же запуск, не теряя черновик', async () => {
  const T = S.parleyAgents.tryPanel;
  const F = S.parleyAgents.form;
  const R = S.parleyAgents.runs;
  const entries = useWorksStore.getState().entries;
  useWorksStore.setState({
    entries: [makeWork('w-1', { projectPath: '/tmp/proj-a' }), makeWork('w-2', { projectPath: '/tmp/proj-b' })],
  });
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs', 'agents.run', 'agents.runSteps']);
  useProvidersStore.setState({ providers: [{ ...provider('claude', 'Claude'), agentRuns: true }] });
  ready({});
  const other = makeRun('other-draft', { agent: '(draft)', summary: 'Older result' });
  const queued = makeRun('current-draft', { agent: '(draft)', state: 'queued' });
  const done = makeDetail(queued.id, {
    ...queued, state: 'done', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:48.000Z',
    toolCalls: 1, summary: 'One finding', toolRefs: [{ tool: 'git_log', ok: true, at: 0 }],
  });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.runNow', () => ({ kind: 'run', runId: queued.id }));
  bridge.setHandler('agents.runs', () => ({ runs: [other, queued] }));
  bridge.setHandler('agents.run', ({ runId }) => ({ run: runId === done.id ? done : null }));
  bridge.setHandler('agents.runSteps', () => ({ steps: [{
    seq: 1, kind: 'tool', tool: 'git_log', ok: true, input: '{"limit":1}', output: 'first commit', startedAt: 0, durationMs: 50,
  }] }));
  try {
    render(<AgentsView bridge={bridge} />);
    fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]!);
    fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.agentStart.blankAgent }));
    fireEvent.change(screen.getByLabelText(F.name), { target: { value: ' Commit watcher ' } });
    fireEvent.change(screen.getByLabelText(F.instructions), { target: { value: 'Read the log.\n' } });
    fireEvent.click(screen.getByRole('checkbox', { name: F.git }));
    const panel = within(screen.getByRole('complementary', { name: T.title }));
    await chooseOption(panel.getByRole('combobox', { name: R.form.project }), 'proj-b');
    fireEvent.change(panel.getByLabelText(R.form.task), { target: { value: 'Look since yesterday' } });
    fireEvent.click(panel.getByRole('button', { name: T.start }));
    await panel.findByText(R.states.queued!);
    expect((panel.getByRole('button', { name: T.start }) as HTMLButtonElement).disabled).toBe(true);
    expect(panel.queryByText(other.summary)).toBeNull();
    expect(bridge.calls).toEqual([
      { method: 'agents.runNow', params: {
        draft: { name: 'Commit watcher', instructions: 'Read the log.\n', tools: ['git'] },
        projectPath: '/tmp/proj-b', task: 'Look since yesterday', provider: 'claude',
      } },
      { method: 'agents.runs', params: {} },
    ]);

    act(() => ready({ runs: [other, done] }));
    expect(panel.getByText(done.summary)).toBeTruthy();
    expect(panel.getByText(R.states.done!)).toBeTruthy();
    expect(panel.getByText(R.details.seconds(48))).toBeTruthy();
    expect(panel.getByText(R.details.tools(1))).toBeTruthy();
    expect(panel.queryByText('git_log')).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: T.steps }));
    expect((await screen.findByRole('tab', { name: R.details.tabs.steps })).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(await screen.findByRole('button', { name: /git_log/ }));
    expect(screen.getByText('first commit')).toBeTruthy();
    expect(bridge.calls).toContainEqual({ method: 'agents.runSteps', params: { runId: done.id } });
    expect(bridge.calls.filter(call => call.method === 'agents.run')).toEqual([
      { method: 'agents.run', params: { runId: done.id } },
    ]);
    expect(useUiStore.getState().ui.agentsSection).toBe('runs');
    fireEvent.click(screen.getByRole('button', { name: R.details.back }));
    expect((screen.getByRole('textbox', { name: F.name }) as HTMLInputElement).value).toBe(' Commit watcher ');
    expect(panel.getByText(done.summary)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: F.back }));
    expect(screen.getByRole('button', { name: S.parleyAgents.sections.runs }).getAttribute('aria-pressed')).toBe('true');
  } finally {
    cleanup();
    useWorksStore.setState({ entries });
  }
});

const BUILDER = S.parleyAgents.agentStart;
const builderRef = { projectPath: '/tmp/proj', workId: 'w-1', sessionId: 's-7' };
const listBuilder = (patch: Partial<WorkSession> = {}): void => {
  useWorksStore.setState({ entries: [makeWork(builderRef.workId, { sessions: [makeSession(builderRef.sessionId, 'Agent builder', patch)] })] });
};

function setupBuilder(options: { newWorkspace?: boolean; provider?: string; features?: string[] } = {}) {
  connectRuns(['agents.list', 'agents.proposals', 'sessions.create', 'sessions.close']);
  if (options.features !== undefined) {
    useHostStore.setState(state => ({ status: { ...state.status, features: options.features! } as typeof state.status }));
  }
  ready({});
  if (options.newWorkspace) useWorksStore.setState({ entries: [makeWork('w-archived', { status: 'archived' })] });
  else listBuilder();
  const provider = options.provider ?? 'codex';
  const bridge = createFakeBridge();
  const state = { rows: [] as ReturnType<typeof makeProposal>[] };
  bridge.setHandler('providers.list', () => ({
    providers: [
      { id: 'old', label: 'Unavailable', available: false },
      { id: provider, label: 'Builder CLI', available: true, agentRuns: false, models: [{ id: 'default', label: 'Default' }] },
    ],
  }));
  bridge.setHandler('works.create', () => ({ workId: builderRef.workId }));
  bridge.setHandler('sessions.create', () => ({ ref: builderRef }));
  bridge.setHandler('sessions.close', () => { listBuilder({ lifecycle: 'closed', result: 'done' }); return { ok: true as const }; });
  bridge.setHandler('pty.attach', () => ({ snapshot: '', cols: 80, rows: 24 }));
  bridge.setHandler('pty.detach', () => ({ ok: true }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.proposals', () => ({ proposals: state.rows }));
  bridge.setHandler('agents.acceptProposal', () => ({ status: 'saved', id: 'parley:stem-builder' }));
  bridge.setHandler('agents.dismissProposal', () => ({ ok: true }));
  const view = render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getAllByRole('button', { name: S.parleyAgents.newAgent })[0]!);
  return { bridge, state, view };
}

const calls = (bridge: ReturnType<typeof createFakeBridge>, method: string) => bridge.calls.filter(call => call.method === method);

async function write(text = 'Flag changes to deployment.'): Promise<void> {
  await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
  fireEvent.change(screen.getByLabelText(BUILDER.description), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: BUILDER.write }));
}

describe('Describe it: терминал под кнопкой', () => {
  afterEach(() => { resetParleyAgents(); });

  it('отправляет описание выбранному провайдеру и показывает состояние, терминал и Cancel вместо полей', async () => {
    const { bridge } = setupBuilder();
    const description = screen.getByLabelText(BUILDER.description);
    const button = screen.getByRole('button', { name: BUILDER.write }) as HTMLButtonElement;
    expect(description.getAttribute('maxlength')).toBe('2000');
    await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole('combobox', { name: S.parleyAgents.runs.form.model })).toBeNull();
    // Один готовый режим — выбирать нечего.
    expect(screen.queryByRole('combobox', { name: S.parleyAgents.form.mode })).toBeNull();
    fireEvent.change(description, { target: { value: 'x'.repeat(2001) } });
    expect(button.disabled).toBe(true);
    await write();
    expect(await screen.findByText(BUILDER.writing)).toBeTruthy();
    expect(screen.getByRole('group', { name: BUILDER.terminalLabel })).toBeTruthy();
    expect(screen.getByRole('button', { name: S.common.cancel })).toBeTruthy();
    expect(screen.queryByLabelText(BUILDER.description)).toBeNull();
    expect(screen.queryByRole('button', { name: BUILDER.write })).toBeNull();
    expect(screen.queryByRole('button', { name: BUILDER.openSession })).toBeNull();
    await waitFor(() => expect(calls(bridge, 'pty.attach').map(call => call.params)).toEqual([{ ref: builderRef }]));
    expect(calls(bridge, 'sessions.create')).toEqual([{
      method: 'sessions.create',
      params: {
        projectPath: builderRef.projectPath, workId: builderRef.workId, provider: 'codex', label: 'Agent builder', parent: null,
        task: `${PARLEY_AGENT_BUILDER_TASK}\n\n${PARLEY_AGENT_BUILDER_MODES.reads}\n\nHuman's description:\nFlag changes to deployment.`,
      },
    }]);
  });

  it('вопрос сессии — «Needs your answer»', async () => {
    setupBuilder();
    await write();
    await screen.findByText(BUILDER.writing);
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(builderRef, 'blocked')]) }));
    expect(screen.getByText(BUILDER.needsAnswer)).toBeTruthy();
    act(() => useActivityStore.setState({ byRef: {} }));
  });

  it('готовый агент принимается сам, сессия закрывается, открыт список', async () => {
    const { bridge, state } = setupBuilder();
    await write();
    await screen.findByText(BUILDER.writing);
    state.rows = [makeProposal('builder')];
    act(() => listBuilder({ result: 'done' }));
    await waitFor(() => expect(calls(bridge, 'sessions.close')).toEqual([{ method: 'sessions.close', params: { ref: builderRef } }]));
    expect(calls(bridge, 'agents.acceptProposal').map(call => call.params)).toEqual([{ id: 'builder', edit: { mode: 'reads' } }]);
    await waitFor(() => expect(screen.queryByRole('heading', { name: BUILDER.describe })).toBeNull());
    expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: S.parleyAgents.form.titleProposal })).toBeNull();
  });

  it('Back и уход с вкладки не отменяют: в списке карточка, клик возвращает к терминалу, второго Write нет', async () => {
    const { bridge, view } = setupBuilder();
    await write();
    await screen.findByText(BUILDER.writing);
    fireEvent.click(screen.getByRole('button', { name: BUILDER.back }));
    expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
    const card = screen.getByRole('button', { name: new RegExp(BUILDER.writingCard) });
    expect(card.textContent).toContain(BUILDER.writing);
    view.unmount();
    render(<AgentsView bridge={bridge} />);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(BUILDER.writingCard) }));
    expect(screen.getByRole('group', { name: BUILDER.terminalLabel })).toBeTruthy();
    expect(screen.queryByRole('button', { name: BUILDER.write })).toBeNull();
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
    expect(calls(bridge, 'sessions.create')).toHaveLength(1);
  });

  it('Cancel спрашивает и только потом закрывает сессию', async () => {
    const { bridge } = setupBuilder();
    await write();
    await screen.findByText(BUILDER.writing);
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    const dialog = await screen.findByRole('dialog', { name: BUILDER.cancelPrompt });
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: BUILDER.cancelConfirm }));
    await waitFor(() => expect(screen.getByRole('button', { name: BUILDER.write })).toBeTruthy());
    expect(calls(bridge, 'sessions.close')).toHaveLength(1);
  });

  it('неудача: сообщение, терминал на месте, Try again возвращает форму с прежним текстом', async () => {
    const { bridge } = setupBuilder();
    await write('Flag stale links.');
    await screen.findByText(BUILDER.writing);
    act(() => listBuilder({ lifecycle: 'sleeping' }));
    expect(await screen.findByText(BUILDER.notWritten)).toBeTruthy();
    expect(screen.getByRole('group', { name: BUILDER.terminalLabel })).toBeTruthy();
    expect(screen.getByRole('button', { name: BUILDER.closeSession })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: BUILDER.tryAgain }));
    expect((screen.getByLabelText(BUILDER.description) as HTMLTextAreaElement).value).toBe('Flag stale links.');
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
  });

  it('отказ принятия: ошибка видна, предложение остаётся на проверке', async () => {
    const { bridge, state } = setupBuilder();
    bridge.setHandler('agents.acceptProposal', () => { throw new Error('disk full'); });
    await write();
    await screen.findByText(BUILDER.writing);
    state.rows = [makeProposal('builder')];
    act(() => useParleyAgentsStore.setState({ proposals: state.rows }));
    act(() => listBuilder({ result: 'done' }));
    expect(await screen.findByText(BUILDER.proposalKept)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: BUILDER.back }));
    expect(document.querySelector('[data-proposal="builder"]')).not.toBeNull();
    expect(calls(bridge, 'sessions.close')).toHaveLength(0);
  });

  it('пока сессия работает, её предложения нет в «Proposed by agents»', async () => {
    const { state } = setupBuilder();
    await write();
    await screen.findByText(BUILDER.writing);
    state.rows = [makeProposal('builder')];
    act(() => useParleyAgentsStore.setState({ proposals: state.rows }));
    fireEvent.click(screen.getByRole('button', { name: BUILDER.back }));
    expect(document.querySelector('[data-proposal="builder"]')).toBeNull();
  });

  it('в фоновой работе терминал отцеплен и сессия не считается видимой', async () => {
    const { bridge, view } = setupBuilder();
    await write();
    await waitFor(() => expect(calls(bridge, 'pty.attach')).toHaveLength(1));
    const key = refKey(builderRef);
    expect(useUiStore.getState().visibleSessionRefs[key]).toBeTruthy();
    view.rerender(<AgentsView bridge={bridge} active={false} />);
    await waitFor(() => expect(calls(bridge, 'pty.detach')).toHaveLength(1));
    expect(useUiStore.getState().visibleSessionRefs[key]).toBeFalsy();
  });

  it('провайдер без терминала: строка состояния и Open session, сессия не прячется', async () => {
    setupBuilder({ provider: 'kimi', features: [KIMI_NATIVE_TERMINAL_FEATURE] });
    await write();
    expect(await screen.findByRole('button', { name: BUILDER.openSession })).toBeTruthy();
    expect(screen.queryByRole('group', { name: BUILDER.terminalLabel })).toBeNull();
    expect(builderHiddenKey(useParleyAgentsStore.getState())).toBeNull();
  });

  it('создаёт работу Agents, если нет активной', async () => {
    const { bridge } = setupBuilder({ newWorkspace: true });
    await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
    fireEvent.change(screen.getByLabelText(BUILDER.description), { target: { value: 'Flag stale links.' } });
    const button = screen.getByRole('button', { name: BUILDER.write }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.runs.form.newWorkspace }));
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(calls(bridge, 'works.create')[0]?.params).toEqual({ projectPath: builderRef.projectPath, title: 'Agents', goal: '' });
    fireEvent.click(button);
    await waitFor(() => expect(calls(bridge, 'sessions.create')[0]?.params).toMatchObject({ workId: builderRef.workId }));
  });
});
