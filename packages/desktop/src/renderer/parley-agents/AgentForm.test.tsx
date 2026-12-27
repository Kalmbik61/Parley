import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { errorText, S } from '../../shared/strings.js';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useProvidersStore, type ProviderInfo } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { makeWork } from '../test-utils/work-fixtures.js';
import { AgentForm } from './AgentForm.js';
import { AGENT_INSTRUCTIONS_MAX_BYTES } from './agent-draft.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const F = S.parleyAgents.form;

beforeEach(() => {
  resetParleyAgents();
  useParleyAgentsStore.setState({ supported: true, status: 'ready', dir: '/home/agents', agents: [], invalid: [], modesReady: ['reads', 'session', 'own'] });
  useProvidersStore.setState({ providers: [], loaded: true, refreshing: false });
  useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: true });
});
afterEach(cleanup);

const provider = (id: string, label: string, patch: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id, label, available: true, version: null, limits: null,
  agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: true } },
  ...patch,
});

const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const click = (label: string): void => { fireEvent.click(screen.getByRole('button', { name: label })); };
/** Пустой агент открывается обычной сессией; поля чтения — у «Reads and reports». */
const pickReads = (): void => { fireEvent.click(document.querySelector('[data-agent-mode="reads"]')!); };
const creates = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter((call) => call.method === 'agents.create');
const saves = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter((call) => call.method === 'agents.save');
const accepts = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter((call) => call.method === 'agents.acceptProposal');

const setupProviders = (providers: ProviderInfo[]): void => { useProvidersStore.setState({ providers, loaded: true }); };

const agentGet = (stem: string, patch: object = {}) => ({ agent: {
  stem, id: `parley:${stem}`, name: 'Old', description: 'Old desc', tools: ['git'] as const, hash: 'h', instructions: 'Old body\n',
  mode: 'reads' as const, color: 'clay' as const, provider: 'claude', ...patch,
} });

it('создание: Save включён только при имени и инструкциях; description не обязателен', () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} />);
  expect((screen.getByRole('button', { name: F.save }) as HTMLButtonElement).disabled).toBe(true);
  type(F.name, 'Night Watch');
  expect((screen.getByRole('button', { name: F.save }) as HTMLButtonElement).disabled).toBe(true);
  type(F.instructions, 'Read the log.\n');
  expect((screen.getByRole('button', { name: F.save }) as HTMLButtonElement).disabled).toBe(false);
});

it('создание: agents.create с mode/color/provider/tools/instructions; stem не передаётся', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', ({ name }) => ({ stem: name.toLowerCase().replace(/\s+/g, '-') }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('claude', 'Claude')]);
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  pickReads();
  type(F.name, 'Night Watch');
  type(F.instructions, 'Read the log.\n');
  fireEvent.click(screen.getByLabelText(F.files));
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(creates(bridge)[0]!.params).toEqual({
    name: 'Night Watch', description: '', mode: 'reads', color: 'clay', provider: 'claude', tools: ['files'], instructions: 'Read the log.\n',
  });
});

it('кириллическое имя сохраняется через agents.create без stem и без пустого stem в окне', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', () => ({ stem: 'stems' }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('kimi', 'Kimi')]);
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  type(F.name, 'Страж');
  type(F.instructions, 'Следи.\n');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(creates(bridge)[0]!.params).toEqual(expect.not.objectContaining({ stem: '' }));
  expect(creates(bridge)[0]!.params).toEqual(expect.objectContaining({ name: 'Страж' }));
});

it('переключение режима скрывает What it may read и обновляет провайдера; недопустимый провайдер не остаётся', () => {
  setupProviders([
    provider('kimi', 'Kimi', { agentModes: { reads: { ok: true }, session: { ok: false, reason: 'not supported' }, own: { ok: false, reason: 'not supported' } } }),
    provider('claude', 'Claude', { agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: false, reason: 'not supported' } } }),
  ]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  pickReads();
  expect(screen.getByText(F.whatItMayRead)).toBeTruthy();
  expect((screen.getByLabelText(F.runsOn) as HTMLButtonElement).textContent).toContain('Claude');
  fireEvent.click(screen.getByText(S.parleyAgents.modes.session));
  expect(screen.queryByText(F.whatItMayRead)).toBeNull();
  expect((screen.getByLabelText(F.runsOn) as HTMLButtonElement).textContent).toContain('Claude');
  fireEvent.click(screen.getByText(S.parleyAgents.modes.reads));
});

it('один готовый режим не рисует карточки режима; own отсутствует до готовности', () => {
  useParleyAgentsStore.setState({ modesReady: ['reads'] });
  setupProviders([provider('claude', 'Claude', { agentModes: { reads: { ok: true }, session: { ok: false, reason: 'x' }, own: { ok: false, reason: 'x' } } })]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  expect(screen.queryByText(S.parleyAgents.modes.session)).toBeNull();
  expect(screen.queryByText(S.parleyAgents.modes.own)).toBeNull();
  expect(screen.getByText(F.whatItMayRead)).toBeTruthy();
});

it('own (11.5): без допущенного провайдера не выбирается — подпись и причины хоста; с допущенным выбирается и сохраняется', async () => {
  const noOwn = (id: string, label: string, reason: string) =>
    provider(id, label, { agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: false, reason } } });
  setupProviders([noOwn('claude', 'Claude', 'Update Claude Code to 2.1.345 or newer.'), noOwn('qwen', 'Qwen', 'Qwen cannot work on its own.')]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  pickReads();
  const own = document.querySelector<HTMLButtonElement>('[data-agent-mode="own"]')!;
  expect(own.disabled).toBe(true);
  expect(own.textContent).toContain(F.ownUnavailable);
  expect(screen.getByText(F.providerReason('Claude', 'Update Claude Code to 2.1.345 or newer.'))).toBeTruthy();
  expect(screen.getByText(F.providerReason('Qwen', 'Qwen cannot work on its own.'))).toBeTruthy();
  fireEvent.click(own);
  expect(own.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByText(F.whatItMayRead)).toBeTruthy();
  cleanup();

  setupProviders([provider('claude', 'Claude'), noOwn('qwen', 'Qwen', 'Qwen cannot work on its own.')]);
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', () => ({ stem: 'fixer' }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  const ownAgain = document.querySelector<HTMLButtonElement>('[data-agent-mode="own"]')!;
  expect(ownAgain.disabled).toBe(false);
  expect(ownAgain.textContent).toContain(F.modeHint.own);
  expect(document.querySelector('[data-agent-own-reasons]')).toBeNull();
  fireEvent.click(ownAgain);
  expect(ownAgain.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByText(F.whatItMayRead)).toBeNull();
  expect((screen.getByLabelText(F.runsOn) as HTMLButtonElement).textContent).toContain('Claude');
  expect(screen.getByText(F.providerReason('Qwen', 'Qwen cannot work on its own.'))).toBeTruthy();
  type(F.name, 'Bug fixer');
  type(F.instructions, 'Fix it.\n');
  click(F.save);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(creates(bridge)[0]!.params).toMatchObject({ mode: 'own', provider: 'claude' });
});

it('own (11.5): сохранённый агент own остаётся выбранным, даже когда провайдер больше не допущен', async () => {
  setupProviders([provider('claude', 'Claude', { agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: false, reason: 'Update Claude Code.' } } })]);
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => agentGet('fixer', { mode: 'own', tools: [] }));
  render(<AgentForm bridge={bridge} stem="fixer" onClose={() => {}} />);
  await waitFor(() => expect(document.querySelector('[data-agent-mode="own"]')?.getAttribute('aria-pressed')).toBe('true'));
  const own = document.querySelector<HTMLButtonElement>('[data-agent-mode="own"]')!;
  expect(own.disabled).toBe(false);
  expect(screen.getByText(F.noProvider)).toBeTruthy();
  expect(screen.getByText(F.providerReason('Claude', 'Update Claude Code.'))).toBeTruthy();
  expect(document.querySelector('[data-agent-own-reasons]')).toBeNull();
});

it('own (12.10): пока песочницу проверяют, провайдер агента не подменяется насовсем — после проверки он снова выбран', async () => {
  const codex = (ok: boolean) => provider('codex', 'Codex', { agentModes: { reads: { ok: true }, session: { ok: true }, own: ok ? { ok } : { ok, reason: 'Still checking.' } } });
  setupProviders([provider('claude', 'Claude'), codex(false)]);
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => agentGet('fixer', { mode: 'own', tools: [], provider: 'codex' }));
  render(<AgentForm bridge={bridge} stem="fixer" onClose={() => {}} />);
  expect(await screen.findByText(F.providerReason('Codex', 'Still checking.'))).toBeTruthy();
  expect(screen.getByRole('combobox', { name: F.runsOn }).textContent).toContain('Claude');
  act(() => { setupProviders([provider('claude', 'Claude'), codex(true)]); });
  expect(screen.getByRole('combobox', { name: F.runsOn }).textContent).toContain('Codex');
  expect(screen.queryByText(F.providerReason('Codex', 'Still checking.'))).toBeNull();
});

it('own (12.10): строка об одном ходе — только у Kimi и Qwen и только в режиме own', async () => {
  for (const [id, mode, shown] of [['kimi', 'own', true], ['qwen', 'own', true], ['codex', 'own', false], ['kimi', 'session', false]] as const) {
    setupProviders([provider(id, id)]);
    const bridge = createFakeBridge();
    bridge.setHandler('agents.get', () => agentGet('fixer', { mode, tools: [], provider: id }));
    const view = render(<AgentForm bridge={bridge} stem="fixer" onClose={() => {}} />);
    await screen.findByRole('combobox', { name: F.runsOn });
    expect(screen.queryByText(S.board.dispatch.ownOneTurn) !== null, `${id} ${mode}`).toBe(shown);
    view.unmount();
  }
});

it('RTL: поля следуют порядку макета v2: Name, Instructions, What it may read, Runs on, Description', () => {
  setupProviders([provider('claude', 'Claude')]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  pickReads();
  const name = screen.getByLabelText(F.name);
  const instructions = screen.getByLabelText(F.instructions);
  const whatItMayRead = screen.getByText(F.whatItMayRead);
  const runsOn = screen.getByText(F.runsOn);
  const description = screen.getByLabelText(F.description);
  expect(name.compareDocumentPosition(instructions) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(instructions.compareDocumentPosition(whatItMayRead) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(whatItMayRead.compareDocumentPosition(runsOn) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(runsOn.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it('провайдер по умолчанию: сохранённый приоритетнее окна, иначе lastProvider', () => {
  useUiStore.setState({ ui: { ...DEFAULT_UI, lastProvider: 'kimi' } });
  setupProviders([
    provider('kimi', 'Kimi'),
    provider('claude', 'Claude'),
  ]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  expect((screen.getByLabelText(F.runsOn) as HTMLButtonElement).textContent).toContain('Kimi');
});

it('RTL: причина unready-провайдера видна под Select, когда есть ok-провайдеры', () => {
  setupProviders([
    provider('claude', 'Claude', { agentModes: { reads: { ok: true }, session: { ok: false, reason: 'not supported' }, own: { ok: false, reason: 'not supported' } } }),
    provider('kimi', 'Kimi', { agentModes: { reads: { ok: false, reason: 'no agents' }, session: { ok: false, reason: 'no agents' }, own: { ok: false, reason: 'no agents' } } }),
  ]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  pickReads();
  expect(screen.getByLabelText(F.runsOn)).toBeTruthy();
  expect(screen.queryByText(F.noProvider)).toBeNull();
  expect(screen.getByText(F.providerReason('Kimi', 'no agents'))).toBeTruthy();
});

it('RTL: noProvider и причины видны, когда нет ok-провайдеров', () => {
  setupProviders([
    provider('kimi', 'Kimi', { agentModes: { reads: { ok: false, reason: 'no agents' }, session: { ok: false, reason: 'no agents' }, own: { ok: false, reason: 'no agents' } } }),
  ]);
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  expect(screen.queryByLabelText(F.runsOn)).toBeNull();
  expect(screen.getByText(F.noProvider)).toBeTruthy();
  expect(screen.getByText(F.providerReason('Kimi', 'no agents'))).toBeTruthy();
});

it('пример из 6.7 заполняет все поля; Save не требует description', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', () => ({ stem: 'commit-watcher' }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('claude', 'Claude')]);
  const onClose = vi.fn();
  const initial = {
    name: 'Commit watcher', description: 'Looks at new commits and flags risky ones.', mode: 'reads' as const,
    color: 'clay' as const, tools: ['files', 'git'] as const, instructions: 'Look at commits.\n',
  };
  render(<AgentForm bridge={bridge} stem={null} initial={initial} onClose={onClose} />);
  expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Commit watcher');
  expect((screen.getByLabelText(F.description) as HTMLInputElement).value).toBe('Looks at new commits and flags risky ones.');
  expect((screen.getByLabelText(F.instructions) as HTMLTextAreaElement).value).toBe('Look at commits.\n');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(creates(bridge)[0]!.params).toMatchObject({ mode: 'reads', color: 'clay', tools: ['files', 'git'] });
});

it('правка: агент грузится с прежними mode/color/provider и тем же stem', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { ...agentGet(stem).agent, mode: 'session', color: 'teal', provider: 'codex' } }));
  bridge.setHandler('agents.save', ({ stem }) => ({ status: 'saved', id: `parley:${stem}` }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('codex', 'Codex')]);
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem="old-one" onClose={onClose} />);
  await waitFor(() => expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Old'));
  expect((screen.getByLabelText(F.runsOn) as HTMLButtonElement).textContent).toContain('Codex');
  type(F.name, 'Renamed agent');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(saves(bridge)[0]!.params).toMatchObject({ stem: 'old-one', name: 'Renamed agent', mode: 'session', color: 'teal', provider: 'codex' });
});

it('предложение: форма открыта с его полями, Delete нет, сохранение шлёт acceptProposal', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.acceptProposal', ({ id }) => ({ status: 'saved', id }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  useParleyAgentsStore.setState({ proposals: [proposal] });
  setupProviders([provider('claude', 'Claude')]);
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} proposal={proposal} onClose={onClose} />);
  expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Night Owl');
  expect(screen.queryByRole('button', { name: F.deleteAgent })).toBeNull();
  type(F.name, 'Edited');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(accepts(bridge)[0]!.params).toEqual({
    id: 'p1', edit: { stem: 'night-owl', name: 'Edited', description: 'Reads logs', mode: 'reads', color: 'clay', provider: 'claude', tools: ['git'], instructions: 'Watch.\n' },
  });
});

it('занятый stem не показывает Rename и обрабатывается host как ошибка', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.save', () => ({ status: 'exists' }));
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('claude', 'Claude')]);
  render(<AgentForm bridge={bridge} stem="old-one" onClose={() => {}} />);
  await waitFor(() => expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Old'));
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
});

it('агента при правке уже нет: сообщение, поля не показаны', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => ({ agent: null }));
  render(<AgentForm bridge={bridge} stem="gone" onClose={() => {}} />);
  expect((await screen.findByRole('alert')).textContent).toBe(F.gone);
  expect(screen.queryByLabelText(F.name)).toBeNull();
});

it('удаление спрашивает подтверждение, Cancel его снимает, подтверждение зовёт agents.delete', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  bridge.setHandler('agents.delete', () => ({ ok: true }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem="old-one" onClose={onClose} />);
  await screen.findByLabelText(F.name);
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  expect(screen.getByText(F.deleteConfirm('Old', 'old-one.md'))).toBeTruthy();
  expect(bridge.calls.some((call) => call.method === 'agents.delete')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: F.cancel }));
  expect(screen.queryByText(F.deleteConfirm('Old', 'old-one.md'))).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  fireEvent.click(screen.getByRole('button', { name: F.deleteConfirmButton }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(bridge.calls.find((call) => call.method === 'agents.delete')!.params).toEqual({ stem: 'old-one' });
});

it('подтверждение удаления называет сохранённое имя и файл, а не черновик поля', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  render(<AgentForm bridge={bridge} stem="reviewer" onClose={() => {}} />);
  fireEvent.change(await screen.findByLabelText(F.name), { target: { value: 'Doc writer' } });
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  expect(screen.getByText(F.deleteConfirm('Old', 'reviewer.md'))).toBeTruthy();
  expect(screen.queryByText(/Doc writer/)).toBeNull();
});

it('ошибка хоста при создании: слова хоста; без слов — фраза по коду', async () => {
  const bridge = createFakeBridge();
  let message = 'The instructions are too long for this provider.';
  bridge.setHandler('agents.create', () => { throw Object.assign(new Error(message), { code: 'bad_request' }); });
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  type(F.name, 'Night Watch');
  type(F.instructions, 'Read.\n');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  expect((await screen.findByRole('alert')).textContent).toBe('The instructions are too long for this provider.');
  message = '';
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('bad_request', S.errors.actions.saveAgent)));
  expect(onClose).not.toHaveBeenCalled();
});

it('ошибка хоста при удалении: слова хоста, форма остаётся', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  bridge.setHandler('agents.delete', () => { throw Object.assign(new Error('Could not remove the file.'), { code: 'internal' }); });
  render(<AgentForm bridge={bridge} stem="old-one" onClose={() => {}} />);
  await screen.findByLabelText(F.name);
  fireEvent.click(screen.getByRole('button', { name: F.deleteAgent }));
  fireEvent.click(screen.getByRole('button', { name: F.deleteConfirmButton }));
  expect((await screen.findByRole('alert')).textContent).toBe('Could not remove the file.');
});

it('ошибка хоста при загрузке: слова хоста', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', () => { throw Object.assign(new Error('The agent file is locked.'), { code: 'internal' }); });
  render(<AgentForm bridge={bridge} stem="x" onClose={() => {}} />);
  expect((await screen.findByRole('alert')).textContent).toBe('The agent file is locked.');
});

it('Back закрывает форму без вызова хоста', () => {
  const bridge = createFakeBridge();
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: F.back }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(bridge.calls.length).toBe(0);
});

it('Advanced: для существующего агента — путь к файлу, для нового — после сохранения', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  const { unmount } = render(<AgentForm bridge={bridge} stem="old-one" onClose={() => {}} />);
  await waitFor(() => expect((screen.getByLabelText(F.name) as HTMLInputElement).value).toBe('Old'));
  expect(screen.getByText(F.advancedStored('/home/agents/old-one.md'))).toBeTruthy();
  unmount();
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  expect(screen.getByText(F.advancedAfterSave)).toBeTruthy();
});

it('счётчик инструкций показывает байты в KiB', () => {
  render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  type(F.instructions, 'x'.repeat(1024));
  expect(screen.getByText(F.bytesCounter(1024, AGENT_INSTRUCTIONS_MAX_BYTES))).toBeTruthy();
});

it('предложение: Back закрывает форму и не зовёт хост', () => {
  const bridge = createFakeBridge();
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} proposal={proposal} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: F.back }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(bridge.calls).toHaveLength(0);
});

it('заголовок: у предложения свой, у нового агента и правки — прежние', async () => {
  const { unmount } = render(<AgentForm bridge={createFakeBridge()} stem={null} proposal={proposal} onClose={() => {}} />);
  expect(screen.getByRole('heading', { name: F.titleProposal })).toBeTruthy();
  unmount();
  const second = render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  expect(screen.getByRole('heading', { name: F.titleNew })).toBeTruthy();
  second.unmount();
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: agentGet(stem).agent }));
  render(<AgentForm bridge={bridge} stem="old" onClose={() => {}} />);
  expect(screen.getByRole('heading', { name: F.titleEdit })).toBeTruthy();
});

it('RTL: элементы формы не используют физическое выравнивание текста', () => {
  const { container } = render(<AgentForm bridge={createFakeBridge()} stem={null} onClose={() => {}} />);
  container.dir = 'rtl';
  const interactive = [...container.querySelectorAll('button, input, textarea, [role="button"]')];
  expect(interactive.length).toBeGreaterThan(0);
  for (const el of interactive) {
    const style = window.getComputedStyle(el);
    expect(style.textAlign).not.toBe('left');
    expect(style.textAlign).not.toBe('right');
  }
});

const proposal = { id: 'p1', stem: 'night-owl', name: 'Night Owl', description: 'Reads logs', tools: ['git'] as const, instructions: 'Watch.\n', why: 'w', by: { workId: 'w-1', sessionId: 's-7' }, createdAt: '2026-12-08T10:00:00.000Z' };

it('RTL: Try it только у Reads, имя и инструкции из одних пробелов не допускают запуск', () => {
  const T = S.parleyAgents.tryPanel;
  const entries = useWorksStore.getState().entries;
  useWorksStore.setState({ entries: [makeWork('w-1', { projectPath: '/tmp/proj-a' })] });
  setupProviders([provider('claude', 'Claude')]);
  const bridge = createFakeBridge();
  try {
    render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} onOpenTryRun={() => {}} />);
    pickReads();
    const button = () => screen.getByRole('button', { name: T.start }) as HTMLButtonElement;
    const panel = () => screen.queryByRole('complementary', { name: T.title });
    expect(panel()).not.toBeNull();
    expect(button().disabled).toBe(true);
    type(S.parleyAgents.runs.form.task, 'Look');
    type(F.name, '   ');
    type(F.instructions, 'Instructions');
    expect(button().disabled).toBe(true);
    type(F.name, 'Draft');
    type(F.instructions, '   ');
    expect(button().disabled).toBe(true);
    type(F.instructions, 'Instructions');
    expect(button().disabled).toBe(false);

    fireEvent.click(screen.getByText(S.parleyAgents.modes.session));
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText(S.parleyAgents.modes.own));
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText(S.parleyAgents.modes.reads));
    expect(panel()).not.toBeNull();
    expect(bridge.calls).toEqual([]);
  } finally {
    cleanup();
    useWorksStore.setState({ entries });
  }
});

it('RTL: отказ пробного запуска остаётся в панели, черновик можно попробовать снова', async () => {
  const T = S.parleyAgents.tryPanel;
  const R = S.parleyAgents.runs;
  const entries = useWorksStore.getState().entries;
  useWorksStore.setState({ entries: [makeWork('w-1', { projectPath: '/tmp/proj-a' })] });
  setupProviders([provider('claude', 'Claude')]);
  const bridge = createFakeBridge();
  bridge.setHandler('agents.runNow', () => { throw new Error('Transport failed'); });
  try {
    render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} onOpenTryRun={() => {}} />);
    pickReads();
    type(F.name, 'Draft');
    type(F.instructions, 'Instructions');
    type(R.form.task, 'Look');
    click(T.start);
    expect((await screen.findByRole('alert')).textContent).toBe(R.form.failed);
    expect((screen.getByRole('button', { name: T.start }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: T.steps })).toBeNull();
    expect(bridge.calls.map(call => call.method)).toEqual(['agents.runNow']);
  } finally {
    cleanup();
    useWorksStore.setState({ entries });
  }
});

it('модель: пишется вместе с провайдером, вводится свой id; провайдер без модели об этом говорит', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', () => ({ stem: 'watch' }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('claude', 'Claude', { takesModel: true, models: [{ id: 'opus', label: 'Opus' }] })]);
  const onClose = vi.fn();
  render(<AgentForm bridge={bridge} stem={null} onClose={onClose} />);
  type(F.name, 'Night Watch');
  type(F.instructions, 'Read the log.\n');
  type(S.parleyAgents.runs.form.model, 'my-own-model');
  fireEvent.click(screen.getByRole('button', { name: F.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(creates(bridge)[0]!.params).toMatchObject({ provider: 'claude', model: 'my-own-model' });
});

it('новый агент: «Start from» заполняет форму примером, «Blank» очищает; сессия не запускается', () => {
  const bridge = createFakeBridge();
  render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} />);
  const name = (): string => (screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value;
  fireEvent.click(screen.getByRole('button', { name: 'Commit watcher' }));
  expect(name()).toBe('Commit watcher');
  const pressed = (): string | null => document.querySelector('[data-agent-role][aria-pressed="true"]')!.getAttribute('data-agent-role');
  expect(pressed()).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Code reviewer' }));
  expect(pressed()).toBe('reviewer');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.blank }));
  expect(name()).toBe('');
  expect(pressed()).toBe('');
  expect(bridge.calls.map(call => call.method)).not.toContain('sessions.create');
});

it('роль во Flow: выбранная уходит в agents.create, None её не шлёт (2.2б)', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.create', () => ({ stem: 'night' }));
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  setupProviders([provider('claude', 'Claude')]);
  render(<AgentForm bridge={bridge} stem={null} onClose={() => {}} />);
  expect(screen.getByRole('button', { name: F.noRole }).getAttribute('aria-pressed')).toBe('true');
  type(F.name, 'Night');
  type(F.instructions, 'Read.\n');
  click(S.parleyAgents.roles.tester);
  click(F.save);
  await waitFor(() => expect(creates(bridge)).toHaveLength(1));
  expect(creates(bridge)[0]!.params).toMatchObject({ role: 'tester' });
});

it('роль во Flow: правка держит роль агента, None её снимает (2.2б)', async () => {
  for (const [pick, role] of [[undefined, 'analyst'], [F.noRole, undefined]] as const) {
    const bridge = createFakeBridge();
    bridge.setHandler('agents.get', () => agentGet('old', { role: 'analyst' }));
    bridge.setHandler('agents.save', ({ stem }) => ({ status: 'saved', id: `parley:${stem}` }));
    bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
    setupProviders([provider('claude', 'Claude')]);
    render(<AgentForm bridge={bridge} stem="old" onClose={() => {}} />);
    await screen.findByDisplayValue('Old');
    if (pick !== undefined) click(pick);
    click(F.save);
    await waitFor(() => expect(saves(bridge)).toHaveLength(1));
    expect((saves(bridge)[0]!.params as { role?: string }).role).toBe(role);
    cleanup();
  }
});
