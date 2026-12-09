import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsView } from './AgentsView.js';
import { ProposalStrip } from './ProposalStrip.js';
import { makeProposal } from './fixtures.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const P = S.parleyAgents.proposals;
beforeEach(() => { resetParleyAgents(); useParleyAgentsStore.setState({ supported: true, status: 'ready' }); });
afterEach(cleanup);

const mount = (proposals = [makeProposal('p1'), makeProposal('p2', { tools: [], by: null })], bridge = createFakeBridge()) => {
  useParleyAgentsStore.setState({ proposals });
  const onEdit = vi.fn();
  const view = render(<ProposalStrip bridge={bridge} proposals={proposals} onEdit={onEdit} />);
  return { bridge, onEdit, ...view };
};
const calls = (bridge: ReturnType<typeof createFakeBridge>, method: string) => bridge.calls.filter(call => call.method === method);

it('карточка: имя, файл, описание, группы, причина, кто предложил; инструкции внутри закрытого details', () => {
  mount();
  const card = screen.getByRole('article', { name: 'Proposal p1' });
  expect(within(card).getByText('Proposal p1')).toBeTruthy();
  expect(within(card).getByText('stem-p1.md')).toBeTruthy();
  expect(within(card).getByText('Does p1')).toBeTruthy();
  expect(within(card).getByText(S.parleyAgents.tools.files!)).toBeTruthy();
  expect(within(card).getByText(P.why('Because p1'))).toBeTruthy();
  expect(within(card).getByText(P.proposedBy('s-7'))).toBeTruthy();
  const details = card.querySelector('details')!;
  expect(details.open).toBe(false);
  expect(within(details).getByText(P.instructions)).toBeTruthy();
  expect(details.textContent).toContain('Line one of p1');
});

it('без групп — «No tools», без автора — строки «proposed by» нет', () => {
  mount();
  const card = screen.getByRole('article', { name: 'Proposal p2' });
  expect(within(card).getByText(S.parleyAgents.noTools)).toBeTruthy();
  expect(within(card).queryByText(P.proposedBy('s-7'))).toBeNull();
});

it('пустой список — ни блока, ни заголовка', () => {
  const { container } = mount([]);
  expect(container.firstChild).toBeNull();
  expect(screen.queryByText(P.title)).toBeNull();
});

it('Add вызывает agents.acceptProposal, карточка исчезает', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.acceptProposal', ({ id }) => ({ status: 'saved', id }));
  fireEvent.click(screen.getByRole('button', { name: `${P.add}: Proposal p1` }));
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['p2']));
  expect(calls(bridge, 'agents.acceptProposal')[0]!.params).toEqual({ id: 'p1' });
});

it('ответ exists: карточка остаётся, строка с role=alert просит сменить имя файла', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.acceptProposal', () => ({ status: 'exists' }));
  fireEvent.click(screen.getByRole('button', { name: `${P.add}: Proposal p1` }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe(P.exists('stem-p1'));
  expect(screen.getByRole('article', { name: 'Proposal p1' })).toBeTruthy();
  expect(useParleyAgentsStore.getState().proposals).toHaveLength(2);
});

it('Dismiss вызывает agents.dismissProposal, карточка исчезает', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.dismissProposal', () => ({ ok: true }));
  fireEvent.click(screen.getByRole('button', { name: `${P.dismiss}: Proposal p2` }));
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['p1']));
  expect(calls(bridge, 'agents.dismissProposal')[0]!.params).toEqual({ id: 'p2' });
});

it('брошенная ошибка: карточка остаётся, строка с role=alert и текстом ошибки', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.acceptProposal', () => { throw Object.assign(new Error('disk full'), { code: 'bad_request' }); });
  fireEvent.click(screen.getByRole('button', { name: `${P.add}: Proposal p1` }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('disk full');
  expect(useParleyAgentsStore.getState().proposals).toHaveLength(2);
});

it('ошибка Dismiss: карточка остаётся и показана строка с role=alert', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.dismissProposal', () => { throw Object.assign(new Error('nope'), { code: 'bad_request' }); });
  fireEvent.click(screen.getByRole('button', { name: `${P.dismiss}: Proposal p1` }));
  expect((await screen.findByRole('alert')).textContent).toContain('nope');
  expect(useParleyAgentsStore.getState().proposals).toHaveLength(2);
});

it('пока вызов карточки в пути, её кнопки выключены', async () => {
  const { bridge } = mount();
  let release!: () => void;
  bridge.setHandler('agents.acceptProposal', () => new Promise(done => { release = () => done({ status: 'exists' }); }));
  fireEvent.click(screen.getByRole('button', { name: `${P.add}: Proposal p1` }));
  await waitFor(() => expect((screen.getByRole('button', { name: `${P.dismiss}: Proposal p1` }) as HTMLButtonElement).disabled).toBe(true));
  expect((screen.getByRole('button', { name: `${P.dismiss}: Proposal p2` }) as HTMLButtonElement).disabled).toBe(false);
  release();
  await screen.findByRole('alert');
});

it('Edit & add отдаёт предложение виду', () => {
  const { onEdit } = mount();
  fireEvent.click(screen.getByRole('button', { name: `${P.editAdd}: Proposal p1` }));
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
});

it('в виде блок стоит над галереей агентов', () => {
  useParleyAgentsStore.setState({
    proposals: [makeProposal('p1')],
    agents: [{ stem: 'a', id: 'parley:a', name: 'Name a', description: 'd', tools: [], mode: 'reads', color: 'clay', hash: 'h' }],
  });
  render(<AgentsView bridge={createFakeBridge()} />);
  const block = screen.getByRole('heading', { name: P.title });
  const gallery = document.querySelector('[data-new-agent]');
  expect(gallery).not.toBeNull();
  expect(block.compareDocumentPosition(gallery!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
