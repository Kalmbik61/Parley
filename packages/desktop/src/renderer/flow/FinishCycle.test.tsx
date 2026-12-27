/** Завершение цикла (8.3д): решения по каждой задаче, новый цикл на месте, конфликт, двойное нажатие и отмена. */
import { dayText } from './day-text.js';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeCycles } from '../../../test/fixtures/flow-tasks.js';
import type { CycleView } from './Cycles.js';
import { FinishCycle, type FinishCommand } from './FinishCycle.js';

afterEach(cleanup);
const today = '2026-12-25';
const [running, next] = makeCycles() as [CycleView, CycleView];
const open = running.tasks.filter(task => task.column !== 'done');
const F = S.flow.finish;
const button = () => document.querySelector<HTMLButtonElement>('[data-finish]')!;
/** Первая с таким именем — общий выбор, дальше строки задач. */
const press = (name: string) => fireEvent.click(screen.getAllByRole('button', { name })[0]!);
const pick = (number: string, name: string) => fireEvent.click(within(screen.getByRole('group', { name: number })).getByRole('button', { name }));
const finishWith = (result: 'done' | 'conflict' = 'done') => vi.fn<(command: FinishCommand) => Promise<'done' | 'conflict'>>(async () => result);

describe('завершение цикла', () => {
  it('кнопка называет, сколько не решено; команда несёт весь состав; старт следующего выключен, новые даты видны', async () => {
    const onFinish = finishWith();
    const onClose = vi.fn();
    render(<FinishCycle cycle={running} next={next} today={today} working={new Map([[open[0]!.id, 'Claude']])} onFinish={onFinish} onClose={onClose} />);
    expect(button().textContent).toBe(F.left(8));
    expect(button().disabled).toBe(true);
    expect(document.querySelector(`[data-finish-task="${open[0]!.number}"]`)!.textContent).toContain(F.willGoOn('Claude'));
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
    expect(document.querySelector('[data-new-dates]')!.textContent).toContain(dayText('2026-12-25'));
    press(F.to('Week 1'));
    pick(open[1]!.number, F.noCycle);
    expect(button().textContent).toBe(F.confirm);
    fireEvent.click(button());
    fireEvent.click(button());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onFinish).toHaveBeenCalledTimes(1);
    const command = onFinish.mock.calls[0]![0];
    expect(command).toMatchObject({ cycleId: 'cycle-2', version: 1, next: { cycleId: 'cycle-3', version: 1 }, startNext: false });
    expect(command.tasks).toHaveLength(14);
    expect(command.tasks.filter(task => task.to === 'next')).toHaveLength(7);
    expect(command.tasks.filter(task => task.to === undefined)).toHaveLength(6);
  });

  it('новый цикл создаётся здесь; набранное не теряется при смене решения', async () => {
    const onFinish = finishWith();
    render(<FinishCycle cycle={running} today={today} onFinish={onFinish} onClose={vi.fn()} />);
    press(F.toNext);
    fireEvent.change(screen.getByLabelText(S.flow.cycles.purpose), { target: { value: 'Ship the export' } });
    press(F.noCycle);
    expect(document.querySelector('[data-new-cycle]')).toBeNull();
    press(F.toNext);
    expect(screen.getByLabelText<HTMLInputElement>(S.flow.cycles.purpose).value).toBe('Ship the export');
    fireEvent.click(button());
    expect(screen.getByRole('alert').textContent).toBe(S.flow.cycles.needs);
    fireEvent.change(screen.getByLabelText(S.flow.goals.name), { target: { value: 'Week 1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button());
    await waitFor(() => expect(onFinish).toHaveBeenCalled());
    expect(onFinish.mock.calls[0]![0]).toMatchObject({ next: { create: { name: 'Week 1', purpose: 'Ship the export', startDate: today, endDate: '2026-12-31' } }, startNext: true });
  });

  it('после конфликта решения по неизменившимся задачам остаются, изменившуюся решают заново', async () => {
    const onFinish = finishWith('conflict');
    const onClose = vi.fn();
    const view = render(<FinishCycle cycle={running} next={next} today={today} onFinish={onFinish} onClose={onClose} />);
    press(F.noCycle);
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(F.conflict));
    const changed = { ...running, tasks: running.tasks.map(task => (task.id === open[2]!.id ? { ...task, version: task.version + 1 } : task)) };
    view.rerender(<FinishCycle cycle={changed} next={next} today={today} onFinish={onFinish} onClose={onClose} />);
    expect(button().textContent).toBe(F.left(1));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('отмена ничего не пишет', () => {
    const onFinish = finishWith();
    const onClose = vi.fn();
    render(<FinishCycle cycle={running} next={next} today={today} onFinish={onFinish} onClose={onClose} />);
    press(F.noCycle);
    press(S.board.cancel);
    expect(onClose).toHaveBeenCalled();
    expect(onFinish).not.toHaveBeenCalled();
  });
});
