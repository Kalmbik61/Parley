import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Result } from '@parley/protocol';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { chooseOption, installRadixSelectPolyfills } from '../test-utils/radix-select.js';
import { makeWork } from '../test-utils/work-fixtures.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { RunNowForm } from './RunNowForm.js';

installRadixSelectPolyfills();
const F = S.parleyAgents.runs.form;
type Row = Result<'providers.list'>['providers'][number];
const row = (patch: Record<string, unknown>): Row => ({ available: true, ...patch }) as unknown as Row;
const PROVIDERS: Row[] = [
  row({ id: 'claude', label: 'Claude', agentRuns: true, models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] }),
  row({ id: 'codex', label: 'Codex', agentRuns: false, agentRunsReason: 'Update Codex to 0.99 or newer.' }),
  row({ id: 'old', label: 'Old host provider' }),
];

function setup(providers: Row[] = PROVIDERS) {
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
  useParleyAgentsStore.setState({ agents: [{ stem: 'a', id: 'parley:a', name: 'Night Watch', description: 'd', tools: [], hash: 'h' }] });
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
  await chooseOption(screen.getByRole('combobox', { name: F.model }), 'Sonnet');
  task('Look');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).toEqual({ stem: 'a', projectPath: '/tmp/proj-a', task: 'Look', provider: 'claude', model: 'sonnet' });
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
  expect(model.textContent).toContain(F.modelDefault);
  fireEvent.keyDown(model, { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([F.modelDefault, 'Opus', 'Sonnet']);
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  task('First');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(bridge)).toHaveLength(1));
  expect(runNowCalls(bridge)[0]!.params).not.toHaveProperty('model');

  // После принятого запуска форма закрывается, поэтому вторая проверка идёт на свежей форме: модель и обратно «Default».
  cleanup();
  const again = setup();
  await chooseOption(await screen.findByRole('combobox', { name: F.model }), 'Opus');
  await chooseOption(screen.getByRole('combobox', { name: F.model }), F.modelDefault);
  task('Second');
  fireEvent.click(start());
  await waitFor(() => expect(runNowCalls(again.bridge)).toHaveLength(1));
  expect(runNowCalls(again.bridge)[0]!.params).not.toHaveProperty('model');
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
