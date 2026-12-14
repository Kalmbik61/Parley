import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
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

it('строка: имя, автор, Review, Dismiss; нет свёрнутых деталей', () => {
  mount();
  const row = document.querySelector('[data-proposal="p1"]') as HTMLElement;
  expect(within(row).getByText('Proposal p1')).toBeTruthy();
  expect(within(row).getByText(P.proposedBy('s-7'))).toBeTruthy();
  expect(within(row).getByRole('button', { name: `${P.review}: Proposal p1` })).toBeTruthy();
  expect(within(row).getByRole('button', { name: `${P.dismiss}: Proposal p1` })).toBeTruthy();
  expect(row.querySelector('details')).toBeNull();
});

it('без автора — строки «proposed by» нет', () => {
  mount();
  const row = document.querySelector('[data-proposal="p2"]') as HTMLElement;
  expect(within(row).queryByText(P.proposedBy('s-7'))).toBeNull();
});

it('пустой список — ни блока, ни заголовка', () => {
  const { container } = mount([]);
  expect(container.firstChild).toBeNull();
  expect(screen.queryByText(P.title)).toBeNull();
});

it('Review отдаёт предложение виду', () => {
  const { onEdit } = mount();
  fireEvent.click(screen.getByRole('button', { name: `${P.review}: Proposal p1` }));
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
});

it('Dismiss вызывает agents.dismissProposal, строка исчезает', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.dismissProposal', () => ({ ok: true }));
  fireEvent.click(screen.getByRole('button', { name: `${P.dismiss}: Proposal p2` }));
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['p1']));
  expect(calls(bridge, 'agents.dismissProposal')[0]!.params).toEqual({ id: 'p2' });
});

it('ошибка Dismiss: строка остаётся и показана строка с role=alert', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.dismissProposal', () => { throw Object.assign(new Error('nope'), { code: 'bad_request' }); });
  fireEvent.click(screen.getByRole('button', { name: `${P.dismiss}: Proposal p1` }));
  expect((await screen.findByRole('alert')).textContent).toContain('nope');
  expect(useParleyAgentsStore.getState().proposals).toHaveLength(2);
});

it('пока вызов Dismiss в пути, кнопки строки выключены', async () => {
  const { bridge } = mount();
  let release!: () => void;
  bridge.setHandler('agents.dismissProposal', () => new Promise(done => { release = () => done({ ok: true }); }));
  fireEvent.click(screen.getByRole('button', { name: `${P.dismiss}: Proposal p1` }));
  await waitFor(() => expect((screen.getByRole('button', { name: `${P.review}: Proposal p1` }) as HTMLButtonElement).disabled).toBe(true));
  expect((screen.getByRole('button', { name: `${P.dismiss}: Proposal p1` }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: `${P.review}: Proposal p2` }) as HTMLButtonElement).disabled).toBe(false);
  release();
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(row => row.id)).toEqual(['p2']));
});

it('в виде блок стоит над галереей агентов', () => {
  useParleyAgentsStore.setState({
    proposals: [makeProposal('p1')],
    agents: [{ stem: 'a', id: 'parley:a', name: 'Name a', description: 'd', tools: [], mode: 'reads', color: 'clay', hash: 'h' }],
  });
  render(<AgentsView bridge={createFakeBridge()} />, { wrapper: TooltipProvider });
  const block = screen.getByRole('heading', { name: P.title });
  const gallery = document.querySelector('[data-new-agent]');
  expect(gallery).not.toBeNull();
  expect(block.compareDocumentPosition(gallery!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
