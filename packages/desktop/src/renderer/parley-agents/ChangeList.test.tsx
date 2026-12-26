import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentChangeView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { ChangeList } from './ChangeList.js';
import { ProposalStrip } from './ProposalStrip.js';

const C = S.parleyAgents.changes;
const change = (patch: Partial<AgentChangeView> = {}): AgentChangeView => ({
  id: 'c-1', state: 'applied', action: 'edit', object: 'agent', objectId: 'reviewer', name: 'New', why: 'Narrow the task', request: 'make it <b>shorter</b>', reason: null,
  by: { projectPath: '/p', workId: 'w-1', sessionId: 's-01' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  fields: [{ field: 'name', before: 'Old', after: 'New' }], keyAddress: null, fullAccess: false, ...patch,
});

beforeEach(() => { resetParleyAgents(); useProvidersStore.setState({ providers: [], loaded: true }); });
afterEach(cleanup);

/** Список из стора, как во вкладке: после действия он перечитывается у хоста. */
const bridgeWith = (changes: AgentChangeView[]) => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.changes', () => ({ changes }));
  return bridge;
};

it('строка: что изменилось, кто, по какой просьбе (обычным текстом), когда и Undo', async () => {
  const bridge = bridgeWith([]);
  bridge.setHandler('agents.undoChange', () => ({ ok: true, resume: 2 }));
  const { rerender } = render(<ChangeList bridge={bridge} changes={[change()]} />);
  expect(screen.getByText(C.headline(C.done.edit, C.objects.agent, 'New'))).toBeTruthy();
  expect(screen.getByText(C.asked('make it <b>shorter</b>'))).toBeTruthy();
  expect(document.querySelector('b')).toBeNull();
  expect(screen.getByText(/s-01/)).toBeTruthy();
  expect(document.querySelector('time')!.textContent).toBe(S.time.now);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${C.undo}`) }));
  await waitFor(() => expect(bridge.calls.map((call) => call.method)).toEqual(['agents.undoChange', 'agents.changes']));
  rerender(<ChangeList bridge={bridge} changes={[change({ state: 'undone' })]} />);
  expect(screen.getByRole('status').textContent).toBe(C.undonePaused(2));
  expect(screen.queryByRole('button', { name: new RegExp(`^${C.undo}`) })).toBeNull();
});

it('отказ Undo показан в самой строке; кнопки «всё равно вернуть» нет', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const bridge = bridgeWith([change()]);
  bridge.setHandler('agents.undoChange', () => { throw new Error('The agent file has changed.'); });
  render(<ChangeList bridge={bridge} changes={[change()]} />);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${C.undo}`) }));
  expect((await screen.findByRole('alert')).textContent).toContain(C.undoFailed);
  expect(within(document.querySelector('[data-change="c-1"]')! as HTMLElement).getAllByRole('button')).toHaveLength(1);
});

it('запуск отменить нельзя', () => {
  render(<ChangeList bridge={bridgeWith([])} changes={[change({ action: 'run' })]} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('предложение стоит в блоке решений с «было → стало», адресами ключа и согласием на полный доступ', async () => {
  const bridge = bridgeWith([]);
  bridge.setHandler('agents.acceptChange', () => ({ ok: true }));
  bridge.setHandler('agents.dismissChange', () => ({ ok: true }));
  const proposed = change({
    state: 'proposed', object: 'vendor', objectId: 'custom-acme', reason: 'key-address', request: null,
    fields: [{ field: 'baseUrl', before: 'https://old.example', after: 'https://new.example' }],
    keyAddress: { before: 'https://old.example', after: 'https://new.example' }, fullAccess: true,
  });
  render(<ProposalStrip bridge={bridge} proposals={[]} changes={[proposed, change({ id: 'c-2' })]} onEdit={() => {}} />);
  const block = screen.getByRole('region', { name: S.parleyAgents.proposals.title });
  expect(block.querySelectorAll('[data-change]')).toHaveLength(1);
  expect(within(block).getByText(C.keyAddress('https://old.example', 'https://new.example'))).toBeTruthy();
  expect(block.querySelector('[data-change-field="baseUrl"]')!.textContent).toContain('→https://new.example');
  const accept = within(block).getByRole('button', { name: new RegExp(`^${S.parleyAgents.proposals.accept}`) }) as HTMLButtonElement;
  expect(accept.disabled).toBe(true);
  fireEvent.click(within(block).getByRole('checkbox'));
  fireEvent.click(accept);
  await waitFor(() => expect(bridge.calls[0]).toMatchObject({ method: 'agents.acceptChange', params: { id: 'c-1', fullAccess: true } }));
});

it('новому вендору без ключа — «Add key» в существующую форму настроек', () => {
  const open = vi.fn();
  useUiStore.setState({ openSettingsDialog: open });
  useProvidersStore.setState({ providers: [{ id: 'custom-acme', label: 'Acme', available: false, version: null, limits: null, keyHint: null,
    custom: { preset: null, baseUrl: 'https://api.example', auth: 'bearer', models: { opus: 'a', sonnet: 'a', haiku: 'a', subagent: 'a' }, contextWindow: null, linkClaude: false, folder: '/f' } }], loaded: true });
  render(<ChangeList bridge={bridgeWith([])} changes={[change({ action: 'create', object: 'vendor', objectId: 'custom-acme' })]} />);
  fireEvent.click(screen.getByRole('button', { name: C.addKey }));
  expect(open).toHaveBeenCalledWith('providers', { provider: 'custom-acme' });
});

it('у созданного только новое значение, у удалённого только прежнее', () => {
  const fields = [{ field: 'agent', before: 'old', after: 'new' }];
  for (const [action, text] of [['create', 'new'], ['delete', 'old']] as const) {
    render(<ChangeList bridge={bridgeWith([])} changes={[change({ action, fields })]} />);
    expect(document.querySelector('[data-change-field="agent"]')!.textContent).toBe(`${C.fields.agent}${text}`);
    cleanup();
  }
});

it('внутренние значения показаны названиями, а имя строки берётся на момент изменения (И2, И4)', () => {
  useParleyAgentsStore.setState({ agents: [{ stem: 'release-helper', id: 'parley:release-helper', name: 'Release helper', description: '', tools: [], mode: 'reads', color: 'clay', hash: 'h' }] });
  useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude Code', available: true, version: null, limits: null }] });
  render(<ChangeList bridge={bridgeWith([])} changes={[change({ action: 'create', object: 'schedule', objectId: 'sch', name: null,
    fields: [{ field: 'agent', before: null, after: 'release-helper' }, { field: 'kind', before: null, after: 'timer' }, { field: 'provider', before: null, after: 'claude' }] }),
  change({ id: 'c-2', objectId: 'release-helper', name: 'Old name' })]} />);
  const [schedule, agent] = [...document.querySelectorAll('[data-change]')];
  expect(schedule!.textContent).toContain(C.headline(C.done.create, C.objects.schedule, 'Release helper'));
  expect(schedule!.textContent).not.toMatch(/release-helper|Kindtimer|Vendorclaude/);
  expect(schedule!.textContent).toContain(S.parleyAgents.schedules.form.timer);
  expect(schedule!.textContent).toContain('Claude Code');
  expect(agent!.textContent).toContain(C.headline(C.done.edit, C.objects.agent, 'Old name'));
});

it('предупреждение о ключе после Accept не в будущем времени, а после Undo его нет (И3)', () => {
  const keyAddress = { before: 'https://old.example', after: 'https://new.example' };
  const { rerender } = render(<ChangeList bridge={bridgeWith([])} changes={[change({ keyAddress })]} />);
  expect(screen.getByText(C.keyAddressDone(keyAddress.before, keyAddress.after))).toBeTruthy();
  rerender(<ChangeList bridge={bridgeWith([])} changes={[change({ keyAddress, state: 'undone' })]} />);
  expect(document.querySelector('[data-change-key-address]')).toBeNull();
});

it('отказ чтения списка оставляет прежние строки; сброс очищает', async () => {
  useParleyAgentsStore.setState({ changes: [change()] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.changes', () => { throw new Error('gone'); });
  await useParleyAgentsStore.getState().loadChanges(bridge);
  expect(useParleyAgentsStore.getState().changes).toHaveLength(1);
  resetParleyAgents();
  expect(useParleyAgentsStore.getState().changes).toEqual([]);
});
