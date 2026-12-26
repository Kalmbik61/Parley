/** Предложение команды до Start (7.6а). */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FlowProposalContent } from '@parley/core';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { Proposal, type ProposalAgent, type ProposalProps } from './Proposal.js';

const P = S.flow.proposal;
const agents: ProposalAgent[] = [
  { id: 'dev', name: 'Developer', vendor: 'Vendor A', model: 'm1', permission: 'ask' },
  { id: 'rev', name: 'Reviewer', vendor: 'Vendor B', model: 'm2', permission: 'ask' },
];
const proposal: FlowProposalContent = {
  title: 'Filters', route: 'change', criteria: [{ text: 'Filters stay', author: 'team' }],
  stages: [{ stage: 'develop', agent: 'dev', spares: [], why: 'writes', namedByHuman: false }, { stage: 'review', agent: 'rev', spares: [], why: 'checks', namedByHuman: false }],
};

const seen = vi.fn<(next: FlowProposalContent) => void>();
function Controlled(props: Partial<ProposalProps>): JSX.Element {
  const [value, setValue] = useState(props.proposal ?? proposal);
  return <Proposal agents={agents} onStart={vi.fn()} {...props} proposal={value} onChange={next => { seen(next); setValue(next); }} />;
}
const startButton = (): HTMLButtonElement => screen.getByRole('button', { name: P.start }) as HTMLButtonElement;
afterEach(() => { cleanup(); seen.mockClear(); });

describe('предложение', () => {
  it('обсуждение перед планом: участники стоят до команды, правки одних не трогают других, убранное обсуждение возвращается', () => {
    const talker = (agent: string) => ({ stage: 'discuss' as const, agent, spares: [], why: '', namedByHuman: false });
    render(<Controlled proposal={{ ...proposal, route: 'analysis-change', stages: [talker('dev'), talker('rev'), ...proposal.stages] }} />);
    const names = () => { const { route, stages } = seen.mock.lastCall![0]; return [route, ...stages.map(item => `${item.stage}:${item.agent}`)]; };
    expect(screen.getByRole('button', { name: P.change }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: P.addTalker }));
    fireEvent.click(screen.getByRole('button', { name: P.remove(P.talker(1)) }));
    expect(names()).toEqual(['analysis-change', 'discuss:rev', 'discuss:dev', 'develop:dev', 'review:rev']);
    fireEvent.click(screen.getByRole('checkbox', { name: P.include(S.flow.proposal.stage.review) }));
    expect(names()).toEqual(['analysis-change', 'discuss:rev', 'discuss:dev', 'develop:dev']);
    const talk = screen.getByRole('checkbox', { name: P.include(S.flow.team.stageName.discuss) });
    fireEvent.click(talk);
    expect(names()).toEqual(['change', 'develop:dev']);
    fireEvent.click(talk);
    expect(names()).toEqual(['analysis-change', 'discuss:rev', 'discuss:dev', 'develop:dev']);
    fireEvent.click(screen.getByRole('button', { name: P.analysis }));
    expect(names()).toEqual(['analysis', 'discuss:rev', 'discuss:dev']);
    fireEvent.click(screen.getByRole('button', { name: P.change }));
    expect(names()).toEqual(['analysis-change', 'discuss:rev', 'discuss:dev', 'develop:dev']);
  });

  it('маршрут меняет человек: анализ — два или три агента, лучше разных вендоров, и без критериев; прежняя команда возвращается', () => {
    render(<Controlled />);
    fireEvent.click(screen.getByRole('button', { name: P.analysis }));
    expect(seen.mock.lastCall![0]).toMatchObject({ route: 'analysis', stages: [{ stage: 'discuss', agent: 'dev' }, { stage: 'discuss', agent: 'rev' }] });
    fireEvent.click(screen.getByRole('button', { name: P.remove('Filters stay') }));
    expect(startButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: P.addTalker }));
    expect(seen.mock.lastCall![0].stages).toHaveLength(3);
    expect(screen.queryByRole('button', { name: P.addTalker })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: P.agentOf(P.talker(3)) }), { target: { value: 'rev' } });
    expect(seen.mock.lastCall![0].stages[2]).toMatchObject({ agent: 'rev', namedByHuman: true });
    fireEvent.click(screen.getByRole('button', { name: P.remove(P.talker(1)) }));
    expect(screen.queryByRole('button', { name: P.remove(P.talker(1)) })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: P.change }));
    expect(seen.mock.lastCall![0]).toMatchObject({ route: 'change', stages: proposal.stages });
    expect(startButton().disabled).toBe(true);
  });

  it('без критериев изменение не стартует, причина названа; добавленный — от человека', () => {
    // Последний критерий не убирается: хост пустой список не примет.
    render(<Controlled />);
    expect(screen.queryByRole('button', { name: P.remove('Filters stay') })).toBeNull();
    expect(screen.getByText(P.lastCriterion)).toBeTruthy();
    cleanup();
    render(<Controlled proposal={{ ...proposal, criteria: [] }} />);
    expect(startButton().disabled).toBe(true);
    expect(screen.getByText(P.needsCriteria)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: P.addPlaceholder }), { target: { value: ' Dates stay ' } });
    fireEvent.click(screen.getByRole('button', { name: P.add }));
    expect(seen.mock.lastCall![0].criteria).toEqual([{ text: 'Dates stay', author: 'human' }]);
    expect(startButton().disabled).toBe(false);
  });

  it('смена агента помечает его названным человеком; этапы убираются и возвращаются в прежнем порядке', () => {
    render(<Controlled />);
    fireEvent.change(screen.getByRole('combobox', { name: P.agentOf(P.stage.develop) }), { target: { value: 'rev' } });
    expect(seen.mock.lastCall![0].stages[0]).toEqual({ stage: 'develop', agent: 'rev', spares: [], why: '', namedByHuman: true });
    fireEvent.click(screen.getByRole('checkbox', { name: P.include(P.stage.test) }));
    expect(seen.mock.lastCall![0].stages.map(item => item.stage)).toEqual(['develop', 'test', 'review']);
    fireEvent.click(screen.getByRole('checkbox', { name: P.include(P.stage.test) }));
    fireEvent.click(screen.getByRole('checkbox', { name: P.include(P.stage.review) }));
    expect(screen.getByText(P.notChecked)).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: P.include(P.stage.develop) })).toBeNull();
  });

  it('вернувшийся этап помнит агента; после удаления критерия фокус на поле добавления', () => {
    render(<Controlled />);
    const review = screen.getByRole('checkbox', { name: P.include(P.stage.review) });
    fireEvent.click(review);
    fireEvent.click(review);
    expect(seen.mock.lastCall![0].stages[1]).toEqual(proposal.stages[1]);
    fireEvent.change(screen.getByRole('textbox', { name: P.addPlaceholder }), { target: { value: 'Dates stay' } });
    fireEvent.click(screen.getByRole('button', { name: P.add }));
    fireEvent.click(screen.getByRole('button', { name: P.remove('Dates stay') }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: P.addPlaceholder }));
  });

  it('виден режим разрешений; неизвестный агент и конфликт двух окон не дают начать', () => {
    render(<Controlled proposal={{ ...proposal, stages: [{ stage: 'develop', agent: 'gone', spares: [], why: '', namedByHuman: false }] }} />);
    expect(screen.getByText(P.needsAgent)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    cleanup();
    render(<Controlled conflict />);
    expect(screen.getByRole('alert').textContent).toBe(P.conflict);
    expect(startButton().disabled).toBe(true);
    expect(document.querySelector('[data-stage="develop"]')?.textContent).toContain(P.permission.ask);
  });

  it('без колбэков правок и кнопок нет', () => {
    render(<Proposal proposal={proposal} agents={agents} />);
    expect(screen.queryByRole('button', { name: P.start })).toBeNull();
    expect(screen.queryByRole('button', { name: P.dismiss })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
