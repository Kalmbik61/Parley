import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { AgentMode, Result } from '@parley/protocol';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../../shared/work-keys.js';
import { useBoardStore } from '../board/board-store.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { findTab } from '../layout/tree.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { chooseOption, installRadixSelectPolyfills } from '../test-utils/radix-select.js';
import { makeWork } from '../test-utils/work-fixtures.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { RunNowForm } from './RunNowForm.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));

installRadixSelectPolyfills();
const F = S.parleyAgents.runs.form;
type Row = Result<'providers.list'>['providers'][number];
const row = (patch: Record<string, unknown>): Row => ({ available: true, ...patch }) as unknown as Row;
const PROVIDERS: Row[] = [
  row({ id: 'claude', label: 'Claude', agentRuns: true, models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] }),
  row({ id: 'codex', label: 'Codex', agentRuns: false, agentRunsReason: 'Update Codex to 0.99 or newer.' }),
  row({ id: 'old', label: 'Old host provider' }),
];

const SESSION_PROVIDERS = [
  row({ id: 'claude', label: 'Claude', agentRuns: true, agentModes: { session: { ok: false, reason: 'Session instructions unavailable.' } } }),
  row({ id: 'codex', label: 'Codex', agentRuns: false, agentModes: { session: { ok: true } } }),
  PROVIDERS[2]!,
];

function setup(providers: Row[] = PROVIDERS, mode: AgentMode = 'reads') {
  useParleyAgentsStore.setState({ agents: [{ stem: 'a', id: 'parley:a', name: 'Night Watch', description: 'd', tools: [], hash: 'h', mode, color: 'teal' }] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers }));
  bridge.setHandler('agents.runNow', () => ({ kind: 'run', runId: 'run-1' }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  const onClose = vi.fn();
  render(<RunNowForm bridge={bridge} stem="a" onClose={onClose} />);
  return { bridge, onClose };
}
const task = (value: string): void => { fireEvent.change(screen.getByLabelText(F.task), { target: { value } }); };
const start = (): HTMLButtonElement => screen.getByRole('button', { name: F.start }) as HTMLButtonElement;
const runNowCalls = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter(call => call.method === 'agents.runNow');

beforeEach(() => {
  resetParleyAgents();
  vi.mocked(toast).mockClear();
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {} });
  useBoardStore.getState().setFilter({ kind: 'all' });
  useWorksStore.setState({
    entries: [makeWork('w-1', { projectPath: '/tmp/proj-b' }), makeWork('w-2', { projectPath: '/tmp/proj-a' }), makeWork('w-3', { projectPath: '/tmp/proj-a' })],
  });
  useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: true });
});
afterEach(cleanup);

it('проекты — известные окну, без повторов и убранных из списка; первый подставлен', async () => {
  useUiStore.setState({ ui: { ...DEFAULT_UI, hiddenProjects: ['/tmp/proj-b'] } });
  setup();
  await waitFor(() => expect(screen.getByRole('combobox', { name: F.provider })).toBeTruthy());
  const trigger = screen.getByRole('combobox', { name: F.project });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['proj-a']);
});

it('провайдеры: без agentRuns выключены, под ними слова хоста, а при отсутствии поля — подпись каталога', async () => {
  setup();
  const trigger = await screen.findByRole('combobox', { name: F.provider });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const codex = await screen.findByRole('option', { name: /Codex/ });
  expect(codex.getAttribute('aria-disabled')).toBe('true');
  expect(within(codex).getByText('Update Codex to 0.99 or newer.')).toBeTruthy();
  const old = screen.getByRole('option', { name: /Old host provider/ });
  expect(old.getAttribute('aria-disabled')).toBe('true');
  expect(within(old).getByText(F.providerUnavailable)).toBeTruthy();
  expect(screen.getByRole('option', { name: /Claude/ }).getAttribute('aria-disabled')).toBeNull();
});

it('первый доступный провайдер выбран; модель — из его списка или «по умолчанию»', async () => {
  const { bridge } = setup();
  await screen.findByRole('combobox', { name: F.model });
  fireEvent.change(screen.getByRole('combobox', { name: F.model }), { target: { value: 'sonnet' } });
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).toEqual({ stem: 'a', projectPath: '/tmp/proj-a', task: 'Look', provider: 'claude', model: 'sonnet' });
});

it.each([
  ['codex', 'Codex'],
  ['qwen', 'Qwen Code'],
  ['kimi', 'Kimi Code'],
])('выбор модели Reads сохраняет провайдера %s при смене умолчания', async (provider, label) => {
  const selected = row({
    id: provider, label, agentModes: { reads: { ok: true } },
    models: [{ id: 'selected-model', label: 'Selected model' }],
  });
  const claude = PROVIDERS[0]!;
  const { bridge } = setup([selected, claude]);
  fireEvent.change(await screen.findByRole('combobox', { name: F.model }), { target: { value: 'selected-model' } });
  bridge.setHandler('providers.list', () => ({ providers: [claude, selected] }));
  await act(async () => bridge.emit('providers.changed', { provider: 'claude' }));
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)[0]?.params).toMatchObject({
    provider, model: 'selected-model',
  }));
});

it('без выбора модели поле model не уходит; у провайдера без списка моделей контрола нет', async () => {
  const { bridge } = setup([row({ id: 'claude', label: 'Claude', agentRuns: true, models: null })]);
  await screen.findByRole('combobox', { name: F.provider });
  expect(screen.queryByRole('combobox', { name: F.model })).toBeNull();
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).not.toHaveProperty('model');
});

it('у провайдера со списком моделей «Default» выбран сначала, рядом ровно его модели; с «Default» поле model не уходит, и после смены модели и возврата тоже', async () => {
  const { bridge } = setup();
  const model = await screen.findByRole('combobox', { name: F.model });
  expect((model as HTMLInputElement).placeholder).toBe(F.modelDefault);
  expect([...(model as HTMLInputElement).list!.options].map(option => option.value)).toEqual(['opus', 'sonnet']);
  task('First');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).not.toHaveProperty('model');

  // После принятого запуска форма закрывается, поэтому вторая проверка идёт на свежей форме: модель и обратно «Default».
  cleanup();
  const again = setup();
  fireEvent.change(await screen.findByRole('combobox', { name: F.model }), { target: { value: 'opus' } });
  fireEvent.change(screen.getByRole('combobox', { name: F.model }), { target: { value: '' } });
  task('Second');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(again.bridge)).toHaveLength(1));
  expect(runNowCalls(again.bridge)[0]!.params).not.toHaveProperty('model');
});

it('выбранная модель не переезжает к другому провайдеру, когда умолчание сменилось само', async () => {
  const codex = (ready: boolean) => row({ id: 'codex', label: 'Codex', agentRuns: ready, models: [{ id: 'gpt-x', label: 'GPT X' }] });
  const claude = row({ id: 'claude', label: 'Claude', agentRuns: true, models: [{ id: 'opus', label: 'Opus' }] });
  const { bridge } = setup([codex(true), claude]);
  fireEvent.change(await screen.findByRole('combobox', { name: F.model }), { target: { value: 'gpt-x' } });
  bridge.setHandler('providers.list', () => ({ providers: [codex(false), claude] }));
  bridge.emit('providers.changed', {});
  // Выбор модели закрепил провайдера: запуск уходит с ним же (причину отказа назовёт хост), а не к Claude с моделью Codex.
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'providers.list')).toHaveLength(2));
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).toMatchObject({ provider: 'codex', model: 'gpt-x' });
});

it('пустая или из пробелов задача не даёт запустить', async () => {
  const { bridge } = setup();
  await screen.findByRole('combobox', { name: F.provider });
  expect(start().disabled).toBe(true);
  task('   ');
  expect(start().disabled).toBe(true);
  fireEvent.click(start());
  expect(runNowCalls(bridge)).toHaveLength(0);
  task('x');
  expect(start().disabled).toBe(false);
});

it('нет доступного провайдера: запуск выключен', async () => {
  setup([PROVIDERS[1]!]);
  await screen.findByRole('combobox', { name: F.provider });
  task('x');
  expect(start().disabled).toBe(true);
});

it('принятый хостом запуск: список запусков перечитан, форма закрыта', async () => {
  const { bridge, onClose } = setup();
  await screen.findByRole('combobox', { name: F.provider });
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(bridge.calls.some(call => call.method === 'agents.runs')).toBe(true);
  expect(toast).not.toHaveBeenCalled();
});

it('отказ хоста (конфликт) показан его словами, форма остаётся', async () => {
  const { bridge, onClose } = setup();
  bridge.setHandler('agents.runNow', () => { throw { code: 'conflict', message: 'This agent already has a run in progress.' }; });
  await screen.findByRole('combobox', { name: F.provider });
  task('Look');
  fireEvent.click(start());
  expect((await screen.findByRole('alert')).textContent).toBe('This agent already has a run in progress.');
  expect(onClose).not.toHaveBeenCalled();
  expect(start().disabled).toBe(false);
});

it('чужая ошибка без метки хоста — общая фраза каталога', async () => {
  const { bridge } = setup();
  bridge.setHandler('agents.runNow', () => { throw new Error("Error invoking remote method 'x'"); });
  await screen.findByRole('combobox', { name: F.provider });
  task('Look');
  fireEvent.click(start());
  expect((await screen.findByRole('alert')).textContent).toBe(F.failed);
});

it('Back закрывает форму без вызовов запуска', async () => {
  const { bridge, onClose } = setup();
  fireEvent.click(screen.getByRole('button', { name: F.back }));
  expect(onClose).toHaveBeenCalled();
  expect(runNowCalls(bridge)).toHaveLength(0);
});

it('нет проектов: сообщение, запуск выключен', async () => {
  useWorksStore.setState({ entries: [] });
  setup();
  await screen.findByRole('combobox', { name: F.provider });
  expect(screen.getByText(F.noProjects)).toBeTruthy();
  task('x');
  expect(start().disabled).toBe(true);
});

it('providers.list упал: одна строка под полем, Run now выключена', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => { throw Object.assign(new Error('boom'), { code: 'internal' }); });
  render(<RunNowForm bridge={bridge} stem="a" onClose={() => {}} />);
  expect((await screen.findByText(F.providersFailed))).toBeTruthy();
  expect(screen.queryByText(F.noProviderCanRun)).toBeNull();
  task('Look');
  expect(start().disabled).toBe(true);
});

it('ни один провайдер не может запускать агентов: строка под полем, Run now выключена', async () => {
  setup([row({ id: 'codex', label: 'Codex', agentRuns: false, agentRunsReason: 'Update Codex.' })]);
  expect(await screen.findByText(F.noProviderCanRun)).toBeTruthy();
  expect(screen.queryByText(F.providersFailed)).toBeNull();
  task('Look');
  expect(start().disabled).toBe(true);
});

it('есть годный провайдер — ни одной из двух строк', async () => {
  setup();
  await screen.findByRole('combobox', { name: F.provider });
  expect(screen.queryByText(F.noProviderCanRun)).toBeNull();
  expect(screen.queryByText(F.providersFailed)).toBeNull();
});

it('own (12.10): проверка песочницы кончилась при открытой форме — провайдер доступен без перезапуска; у Qwen — строка об одном ходе', async () => {
  const qwen = (own: object) => [row({ id: 'qwen', label: 'Qwen', agentModes: { own } })];
  const { bridge } = setup(qwen({ ok: false, reason: 'Parley is still checking its sandbox.' }), 'own');
  expect(await screen.findByText(F.noProviderCanRun)).toBeTruthy();
  expect(screen.queryByText(S.board.dispatch.ownOneTurn)).toBeNull();
  bridge.setHandler('providers.list', () => ({ providers: qwen({ ok: true }) }));
  bridge.emit('providers.changed', { provider: 'codex' });
  expect(await screen.findByText(S.board.dispatch.ownOneTurn)).toBeTruthy();
  expect(screen.queryByText(F.noProviderCanRun)).toBeNull();
  expect(screen.getByRole('combobox', { name: F.provider }).textContent).toContain('Qwen');
});

it('Session: активная работа по умолчанию, провайдер по agentModes, карточка и действие открытия доски', async () => {
  useWorksStore.setState({ entries: [
    makeWork('w-1', { projectPath: '/tmp/proj-a', status: 'archived' }),
    makeWork('w-2', { projectPath: '/tmp/proj-a', title: 'First active workspace' }),
    makeWork('w-3', { projectPath: '/tmp/proj-a', title: 'Second active workspace' }),
  ] });
  const { bridge, onClose } = setup(SESSION_PROVIDERS, 'session');
  bridge.setHandler('agents.runNow', () => ({ kind: 'card', cardId: 'b-031', dispatchId: 'd-1' }));
  const provider = await screen.findByRole('combobox', { name: F.provider });
  expect(provider.textContent).toContain('Codex');
  fireEvent.keyDown(provider, { key: 'ArrowDown' });
  const claude = await screen.findByRole('option', { name: /Claude/ });
  expect(claude.getAttribute('aria-disabled')).toBe('true');
  expect(within(claude).getByText('Session instructions unavailable.')).toBeTruthy();
  expect(screen.getByRole('option', { name: /Old host provider/ }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  expect(screen.getByRole('combobox', { name: F.workspace }).textContent).toContain('First active workspace');
  expect(screen.getByText(F.sessionNote)).toBeTruthy();
  task('Review the design');
  fireEvent.click(start());

  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(runNowCalls(bridge).map(call => call.params)).toEqual([{
    stem: 'a', projectPath: '/tmp/proj-a', workId: 'w-2', task: 'Review the design', provider: 'codex', accept: ['run', 'card'],
  }]);
  expect(bridge.calls.some(call => call.method === 'agents.runs')).toBe(false);
  expect(toast).toHaveBeenCalledTimes(1);
  const [message, options] = vi.mocked(toast).mock.calls[0]!;
  expect(message).toBe(F.cardCreated('b-031'));
  expect(options?.action).toMatchObject({ label: F.openBoard });
  const key = workKey('/tmp/proj-a', 'w-2');
  useLayoutStore.getState().hydrate(key, null);
  const action = options?.action as { onClick: () => void };
  action.onClick();
  expect(useLayoutStore.getState().activeWorkKey).toBe(key);
  expect(findTab(useLayoutStore.getState().layouts[key]!, tabId.board())).toBeTruthy();
  expect(useBoardStore.getState().filter).toEqual({ kind: 'project', path: '/tmp/proj-a' });
});

it('Session: New workspace создаёт Agents и даёт запустить до прихода снимка работ', async () => {
  useWorksStore.setState({ entries: [makeWork('w-1', { projectPath: '/tmp/proj-a', status: 'archived' })] });
  const { bridge, onClose } = setup(SESSION_PROVIDERS, 'session');
  bridge.setHandler('works.create', () => ({ workId: 'w-4' }));
  bridge.setHandler('agents.runNow', () => ({ kind: 'card', cardId: 'b-031', dispatchId: 'd-1' }));
  await screen.findByRole('combobox', { name: F.provider });
  task('Review the design');
  expect(start().disabled).toBe(true);
  expect(bridge.calls.some(call => call.method === 'works.create')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: F.newWorkspace }));

  await waitFor(() => expect(start().disabled).toBe(false));
  expect(screen.getByRole('combobox', { name: F.workspace }).textContent).toContain('Agents');
  expect(runNowCalls(bridge)).toHaveLength(0);
  expect(bridge.calls.filter(call => call.method === 'works.create').map(call => call.params)).toEqual([
    { projectPath: '/tmp/proj-a', title: 'Agents', goal: '' },
  ]);
  fireEvent.click(start());
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(runNowCalls(bridge)[0]!.params).toMatchObject({ projectPath: '/tmp/proj-a', workId: 'w-4' });
});

it('Session: смена работы и отказ already working on b-031 оставляют заполненную форму', async () => {
  const message = 'This agent is already working on b-031.';
  const { bridge, onClose } = setup(SESSION_PROVIDERS, 'session');
  bridge.setHandler('agents.runNow', () => { throw { code: 'conflict', message }; });
  await screen.findByRole('combobox', { name: F.provider });
  await chooseOption(screen.getByRole('combobox', { name: F.workspace }), 'w-3');
  task('Look');
  fireEvent.click(start());

  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(runNowCalls(bridge)[0]!.params).toMatchObject({ projectPath: '/tmp/proj-a', workId: 'w-3' });
  expect(onClose).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
  expect(screen.getByLabelText(F.task)).toHaveProperty('value', 'Look');
  expect(start().disabled).toBe(false);
});

it('по умолчанию стоит модель агента с названием; свой id уходит на хост', async () => {
  const { bridge } = setup();
  useParleyAgentsStore.setState(state => ({ agents: state.agents.map(agent => ({ ...agent, provider: 'claude', model: 'sonnet' })) }));
  const model = await screen.findByRole('combobox', { name: F.model }) as HTMLInputElement;
  await waitFor(() => expect(model.placeholder).toBe(F.modelAsAgent('Sonnet')));
  fireEvent.change(model, { target: { value: 'my-own-model' } });
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)[0]?.params).toMatchObject({ model: 'my-own-model' }));
});

it('провайдер без выбора модели: поле об этом говорит и ввод не теряется', async () => {
  setup([row({ id: 'claude', label: 'Claude', agentRuns: true, models: null, takesModel: false })]);
  useParleyAgentsStore.setState(state => ({ agents: state.agents.map(agent => ({ ...agent, provider: 'claude', model: 'kept-model' })) }));
  expect(await screen.findByText(F.modelUnsupported)).toBeTruthy();
});
