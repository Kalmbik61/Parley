/** Циклы (8.3г): числа страницы равны фикстуре, просроченный цикл сам не закрывается, у завершённого — только снимок. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeCycles } from '../../../test/fixtures/flow-tasks.js';
import { CycleDialog } from './CycleDialog.js';
import { CyclePage, type CyclePageActions } from './CyclePage.js';
import { Cycles } from './Cycles.js';

afterEach(cleanup);
const today = '2026-12-25';
const [running, next, finished] = makeCycles() as [ReturnType<typeof makeCycles>[0], ReturnType<typeof makeCycles>[0], ReturnType<typeof makeCycles>[0]];
const actions = (): CyclePageActions => ({ back: vi.fn(), showOnBoard: vi.fn(), start: vi.fn(), finish: vi.fn(), addTask: vi.fn(), openTask: vi.fn() });
const number = (key: string): string => document.querySelector(`[data-cycle-number="${key}"]`)!.textContent!;
const all = (selector: string) => document.querySelectorAll(selector);

describe('циклы', () => {
  it('список по группам; у завершённого числа из снимка', () => {
    const onOpen = vi.fn();
    render(<Cycles cycles={[finished, next, running]} onOpen={onOpen} onNew={vi.fn()} />);
    expect([...all('[data-cycle-group]')].map(node => node.getAttribute('data-cycle-group'))).toEqual(['active', 'planned', 'finished']);
    expect(document.querySelector('[data-cycle="cycle-1"]')!.textContent).toContain(S.flow.goals.of(3, 5));
    fireEvent.click(document.querySelector('[data-cycle="cycle-2"]')!);
    expect(onOpen).toHaveBeenCalledWith('cycle-2');
  });

  it('идущий: числа равны фикстуре, график с таблицей и подписью', () => {
    const act = actions();
    render(<CyclePage cycle={running} today={today} now={new Date('2026-12-25T12:00:00.000Z')} actions={act} />);
    expect(number('done')).toContain(S.flow.goals.of(6, 14));
    expect(number('done')).toContain(S.flow.cycles.unaccepted(1));
    // 14 × 4 / 7 = 8 к утру 25-го, сделано 6.
    expect(number('pace')).toContain(S.flow.cycles.behind(2));
    expect(number('pace')).toContain(S.flow.cycles.paceHint(8));
    expect(number('progress')).toContain('3');
    expect(number('progress')).toContain(S.flow.cycles.inReview(2));
    expect(number('added')).toContain('2');
    expect(all('[data-cycle-task]')).toHaveLength(14);
    expect(all('[data-added]')).toHaveLength(2);
    expect([...all('[data-cycle-waiting]')].map(node => node.getAttribute('data-cycle-waiting'))).toEqual([running.tasks[10]!.number, running.tasks[9]!.number, running.tasks[8]!.number]);
    expect(screen.getByRole('img', { name: S.flow.cycles.chartLabel(6, 14) })).toBeTruthy();
    expect(all('[data-cycle-chart] tbody tr')).toHaveLength(running.points.length);
    fireEvent.click(screen.getByRole('button', { name: S.flow.cycles.finish }));
    expect(act.finish).toHaveBeenCalledWith(running);
  });

  it('просроченный сам не закрывается; второй не стартует, пока идёт первый', () => {
    const view = render(<CyclePage cycle={running} today="2027-01-04" actions={actions()} />);
    expect(document.querySelector('[data-cycle-state]')!.textContent).toBe(S.flow.cycles.timeUp);
    expect(screen.getByRole('button', { name: S.flow.cycles.finish })).toBeTruthy();
    view.rerender(<CyclePage cycle={next} running={running} today={today} actions={actions()} />);
    expect(screen.getByRole('button', { name: S.flow.cycles.start })).toHaveProperty('disabled', true);
    expect(screen.getByText(S.flow.cycles.stillGoing('Week 52'))).toBeTruthy();
    view.rerender(<CyclePage cycle={next} today={today} actions={actions()} />);
    expect(screen.getByRole('button', { name: S.flow.cycles.start })).toHaveProperty('disabled', false);
  });

  it('завершённый показывает только снимок', () => {
    render(<CyclePage cycle={{ ...finished, tasks: running.tasks }} today={today} actions={actions()} />);
    expect(number('done')).toContain(S.flow.goals.of(3, 5));
    expect(number('open')).toContain('2');
    expect(number('length')).toContain(S.flow.cycles.early(7));
    expect(all('[data-cycle-item]')).toHaveLength(5);
    expect(all('[data-cycle-task]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: S.flow.goals.onBoard })).toBeNull();
    expect(screen.getByText(S.flow.cycles.movedTo('Week 52'))).toBeTruthy();
  });

  it('форма не принимает конец раньше начала', async () => {
    const onSave = vi.fn(async () => true);
    render(<CycleDialog today={today} onSave={onSave} onClose={vi.fn()} />);
    const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const create = () => fireEvent.click(screen.getByRole('button', { name: S.flow.cycles.create }));
    fill(S.flow.goals.name, 'Week 2');
    fill(S.flow.cycles.endDate, '2026-12-24');
    create();
    expect(screen.getByRole('alert')).toBeTruthy();
    fill(S.flow.cycles.endDate, today);
    create();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'Week 2', purpose: '', startDate: today, endDate: today }));
  });
});
