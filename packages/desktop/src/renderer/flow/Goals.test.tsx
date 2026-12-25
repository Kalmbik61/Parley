/** Цели (8.2в): каждое состояние, нет задач, нет файла, форма и удаление. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeGoal, makeGoals } from '../../../test/fixtures/flow-tasks.js';
import { DeleteGoalDialog, GoalDialog } from './GoalDialog.js';
import { GoalPage, type GoalPageActions } from './GoalPage.js';
import { Goals } from './Goals.js';

afterEach(cleanup);
const today = '2026-12-26';
const goals = makeGoals();
const actions = (): GoalPageActions => ({ back: vi.fn(), showOnBoard: vi.fn(), edit: vi.fn(), remove: vi.fn(), assess: vi.fn(), openTask: vi.fn(), addTask: vi.fn(), linkDocument: vi.fn(), findDocument: vi.fn(), moveDocument: vi.fn(), removeDocument: vi.fn() });
const states = () => [...document.querySelectorAll('[data-goal-state]')].map(node => node.getAttribute('data-goal-state'));

describe('цели', () => {
  it('в списке — состояние и число сделанных; пустой список объяснён', () => {
    const onOpen = vi.fn();
    const view = render(<Goals goals={[...goals, makeGoal({ id: 'g5', assessment: 'reached' }), makeGoal({ id: 'g6', assessment: 'not-reached' })]} today={today} onOpen={onOpen} onNew={vi.fn()} />);
    expect(states()).toEqual(['at-risk', 'behind', 'check', 'empty', 'reached', 'not-reached']);
    fireEvent.click(document.querySelector('[data-goal="goal-2"]')!);
    expect(onOpen).toHaveBeenCalledWith('goal-2');
    view.rerender(<Goals goals={[]} today={today} onOpen={onOpen} onNew={vi.fn()} />);
    expect(screen.getByText(S.flow.goals.none)).toBeTruthy();
  });

  it('страница: обе доли и правило, закрытые без приёмки отдельно, столько же задач, пропавший файл', () => {
    const act = actions();
    render(<GoalPage goal={goals[0]!} today={today} actions={act} />);
    // 25 из 40 дней — 63 %, две из четырёх задач — 50 %.
    expect(document.querySelector('[data-goal-why]')!.textContent).toBe(S.flow.goals.rule(50, 63, 13));
    expect(document.querySelector('[data-goal-count]')!.textContent).toBe(`${S.flow.goals.done(2, 4)}, ${S.flow.goals.unaccepted(1)}`);
    expect(document.querySelectorAll('[data-goal-task]')).toHaveLength(goals[0]!.tasks.length);
    fireEvent.click(screen.getByRole('button', { name: S.flow.extras.find }));
    expect(act.findDocument).toHaveBeenCalledWith(goals[0], goals[0]!.documents[1]);
    fireEvent.click(screen.getByRole('button', { name: S.flow.goals.state.reached }));
    expect(act.assess).toHaveBeenCalledWith(goals[0], 'reached');
    fireEvent.click(screen.getByRole('button', { name: S.flow.goals.onBoard }));
    expect(act.showOnBoard).toHaveBeenCalledWith(goals[0]);
  });

  it('без задач и без файла страница говорит, что делать', () => {
    render(<GoalPage goal={goals[3]!} today={today} actions={actions()} />);
    expect(screen.getByText(S.flow.goals.addToSee)).toBeTruthy();
    expect(screen.getByText(S.flow.goals.noTasks)).toBeTruthy();
    expect(screen.getByText(S.flow.goals.documentsHint)).toBeTruthy();
  });

  it('форма требует названия, результата и будущего срока; отказ записи оставляет набранное', async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const onClose = vi.fn();
    render(<GoalDialog today={today} onSave={onSave} onClose={onClose} />);
    const create = () => fireEvent.click(screen.getByRole('button', { name: S.flow.goals.create }));
    const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fill(S.flow.goals.name, ' Faster pages ');
    fill(S.flow.goals.how, 'Under a second');
    fill(S.flow.goals.byWhen, today);
    create();
    expect(screen.getByRole('alert').textContent).toBe(S.flow.goals.needs);
    expect(onSave).not.toHaveBeenCalled();
    fill(S.flow.goals.byWhen, '2027-01-31');
    create();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'Faster pages', result: 'Under a second', dueDate: '2027-01-31' }));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: S.flow.goals.create })).toHaveProperty('disabled', false));
    create();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('удаление называет, сколько задач останется на доске', () => {
    render(<DeleteGoalDialog goal={goals[0]!} onDelete={vi.fn(async () => true)} onClose={vi.fn()} />);
    expect(screen.getByText(S.flow.goals.removeHint(4))).toBeTruthy();
  });
});
