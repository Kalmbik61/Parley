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

const row = (id: string) => within(document.querySelector(`[data-proposal="${id}"]`) as HTMLElement);
const button = (id: string, name: string) => row(id).getByRole('button', { name }) as HTMLButtonElement;

it('карточка: имя, кто подготовил, Accept, Edit, Return…; без автора вместо Return — отклонение', () => {
  mount();
  expect(row('p1').getByText('Proposal p1')).toBeTruthy();
  expect(row('p1').getByText(`${P.notCreated} · ${P.preparedBy('s-7')}`)).toBeTruthy();
  expect(button('p1', P.accept)).toBeTruthy();
  expect(button('p1', P.edit)).toBeTruthy();
  expect(button('p1', P.return)).toBeTruthy();
  expect(row('p2').getByText(P.notCreated)).toBeTruthy();
  expect(row('p2').queryByRole('button', { name: P.return })).toBeNull();
  expect(button('p2', P.dismiss)).toBeTruthy();
});

it('пустой список — ни блока, ни заголовка', () => {
  const { container } = mount([]);
  expect(container.firstChild).toBeNull();
  expect(screen.queryByText(P.title)).toBeNull();
});

it('Edit отдаёт предложение виду', () => {
  const { onEdit } = mount();
  fireEvent.click(button('p1', P.edit));
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
});

it('Accept создаёт агента одним щелчком, карточка уходит', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.acceptProposal', () => ({ status: 'saved', id: 'parley:stem-p1' }));
  fireEvent.click(button('p1', P.accept));
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(item => item.id)).toEqual(['p2']));
  expect(calls(bridge, 'agents.acceptProposal')[0]!.params).toEqual({ id: 'p1' });
});

it('расписание сессионного агента принимается только с галочкой человека', async () => {
  const schedule = { when: { every: 60 }, task: 't', projectPath: '/p', workId: 'w-1', firstRunAt: '2026-12-08T11:00:00.000Z' };
  const { bridge } = mount([makeProposal('p1', { mode: 'session', schedule })]);
  bridge.setHandler('agents.acceptProposal', () => ({ status: 'saved', id: 'parley:stem-p1' }));
  expect(button('p1', P.acceptSchedule).disabled).toBe(true);
  fireEvent.click(row('p1').getByRole('checkbox'));
  fireEvent.click(button('p1', P.acceptSchedule));
  await waitFor(() => expect(calls(bridge, 'agents.acceptProposal')[0]!.params).toEqual({ id: 'p1', schedule: true, fullAccess: true }));
});

it('отклонение: agents.dismissProposal, карточка исчезает; отказ оставляет её с role=alert', async () => {
  const { bridge } = mount();
  bridge.setHandler('agents.dismissProposal', () => { throw Object.assign(new Error('nope'), { code: 'bad_request' }); });
  fireEvent.click(button('p2', P.dismiss));
  expect((await screen.findByRole('alert')).textContent).toContain('nope');
  bridge.setHandler('agents.dismissProposal', () => ({ ok: true }));
  fireEvent.click(button('p2', P.dismiss));
  await waitFor(() => expect(useParleyAgentsStore.getState().proposals.map(item => item.id)).toEqual(['p1']));
});

it('автор закрыт: Send back выключен и окно это говорит', () => {
  mount();
  fireEvent.click(button('p1', P.return));
  fireEvent.change(row('p1').getByRole('textbox'), { target: { value: 'Narrow it' } });
  expect(row('p1').getByText(P.authorClosed)).toBeTruthy();
  expect(button('p1', P.sendBack).disabled).toBe(true);
  expect(button('p1', P.decline)).toBeTruthy();
});

it('в виде блок стоит над галереей агентов', () => {
  useParleyAgentsStore.setState({
    proposals: [makeProposal('p1')],
    agents: [{ stem: 'a', id: 'parley:a', name: 'Name a', description: 'd', tools: [], mode: 'reads', color: 'clay', hash: 'h' }],
  });
  render(<AgentsView bridge={createFakeBridge()} />, { wrapper: TooltipProvider });
  const block = screen.getByRole('heading', { name: new RegExp(P.title) });
  const gallery = document.querySelector('[data-new-agent]');
  expect(gallery).not.toBeNull();
  expect(block.compareDocumentPosition(gallery!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
