/** «Ждёт вас» и «Изменилось» (8.1б): по тесту на вид строки, черновик ответа и отметка прочтения. */
import { dayText } from './day-text.js';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeChanged, makeNeedsYou } from '../../../test/fixtures/flow-tasks.js';
import { Changed } from './Changed.js';
import { NeedsYou, type NeedsYouActions } from './NeedsYou.js';

afterEach(cleanup);
const items = makeNeedsYou();
const now = new Date('2026-12-26T12:00:00.000Z');
const actions = (patch: Partial<NeedsYouActions> = {}): NeedsYouActions => {
  const yes = () => vi.fn(async () => true);
  return { open: vi.fn(), openSession: vi.fn(), answer: yes(), start: yes(), resume: yes(), reassign: vi.fn(), accept: yes(),
    returnWith: yes(), closeFindings: yes(), setDue: yes(), snooze: vi.fn(), unsnooze: vi.fn(), ...patch };
};
const row = (kind: string): HTMLElement => document.querySelector(`[data-needs="${kind}"]`)!;
const press = (kind: string, name: string) => fireEvent.click(within(row(kind)).getByRole('button', { name }));

describe('Ждёт вас', () => {
  it('остановленная команда зовёт продолжить, а не начать', () => {
    const act = actions();
    const item = { ...items[1]!, stopped: true };
    render(<NeedsYou items={[item]} actions={act} now={now} />);
    expect(row('proposal').textContent).toContain(S.flow.needs.stopped);
    expect(within(row('proposal')).queryByRole('button', { name: S.flow.needs.start })).toBeNull();
    press('proposal', S.flow.needs.open);
    // Пока команда идёт, строка занята: «Открыть» нажимаем раньше.
    press('proposal', S.flow.needs.resume);
    expect(act.resume).toHaveBeenCalledWith(item);
    expect(act.open).toHaveBeenCalledWith(item);
  });

  it('строки идут в порядке хоста и несут своё действие', async () => {
    const act = actions();
    render(<NeedsYou items={items} actions={act} now={now} />);
    expect([...document.querySelectorAll('[data-needs]')].map(node => node.getAttribute('data-needs'))).toEqual(['question', 'proposal', 'stop', 'result', 'findings', 'due']);
    press('question', S.flow.needs.openSession);
    press('question', 'Keep it');
    press('proposal', S.flow.needs.start);
    // Пока команда идёт, строка занята: переназначение нажимаем раньше.
    press('stop', S.flow.needs.reassign);
    press('stop', S.flow.needs.resume);
    press('result', S.flow.team.accept);
    press('findings', S.flow.needs.close);
    fireEvent.change(row('due').querySelector('input')!, { target: { value: '2027-01-08' } });
    fireEvent.click(screen.getByRole('button', { name: S.flow.needs.snooze('P-4') }));
    await waitFor(() => expect(act.setDue).toHaveBeenCalledWith(items[5], '2027-01-08'));
    expect(act.answer).toHaveBeenCalledWith(items[0], 'Keep it');
    for (const [spy, item] of [[act.start, 1], [act.resume, 2], [act.reassign, 2], [act.accept, 3], [act.closeFindings, 4], [act.openSession, 0], [act.snooze, 3]] as const) {
      expect(spy).toHaveBeenCalledWith(items[item]);
    }
    expect(row('due').textContent).toContain(S.flow.needs.wasDue(dayText('2026-12-22')));
  });

  it('набранный ответ переживает обновление списка и ошибку отправки; после записи поле пустеет', async () => {
    const answer = vi.fn<NeedsYouActions['answer']>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const act = actions({ answer });
    const view = render(<NeedsYou items={items} actions={act} now={now} />);
    const input = () => screen.getByRole<HTMLInputElement>('textbox', { name: S.flow.needs.answerTo('P-1') });
    fireEvent.change(input(), { target: { value: 'Keep it for a week' } });
    view.rerender(<NeedsYou items={[items[2]!, ...items.filter(item => item !== items[2])]} actions={act} now={now} />);
    expect(input().value).toBe('Keep it for a week');
    press('question', S.flow.needs.send);
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(input().value).toBe('Keep it for a week');
    await waitFor(() => expect(within(row('question')).getByRole('button', { name: S.flow.needs.send })).toHaveProperty('disabled', false));
    press('question', S.flow.needs.send);
    await waitFor(() => expect(input().value).toBe(''));
  });

  it('утверждение плана: свои кнопки на языке окна, «Переделать» без замечания не уходит', async () => {
    const act = actions();
    const item = { ...items[0]!, options: ['Approve', 'Rework'], approval: true };
    render(<NeedsYou items={[item]} actions={act} now={now} />);
    expect(within(row('question')).getByRole('button', { name: S.flow.team.rework })).toHaveProperty('disabled', true);
    press('question', S.flow.team.approve);
    await waitFor(() => expect(act.answer).toHaveBeenLastCalledWith(item, 'Approve'));
    fireEvent.change(screen.getByRole('textbox', { name: S.flow.needs.answerTo(item.number) }), { target: { value: 'Use the theme' } });
    await waitFor(() => expect(within(row('question')).getByRole('button', { name: S.flow.team.rework })).toHaveProperty('disabled', false));
    press('question', S.flow.team.rework);
    await waitFor(() => expect(act.answer).toHaveBeenLastCalledWith(item, 'Rework: Use the theme'));
  });

  it('Return требует замечания; отложенные показаны с временем возврата; пустой список', async () => {
    const act = actions();
    const view = render(<NeedsYou items={[items[3]!, { ...items[0]!, snoozedUntil: '2026-12-27T09:00:00.000Z' }]} actions={act} now={now} />);
    press('result', S.flow.needs.return);
    const note = screen.getByRole('textbox', { name: S.flow.needs.note('P-4') });
    expect(within(row('result')).getByRole('button', { name: S.flow.needs.sendBack })).toHaveProperty('disabled', true);
    fireEvent.change(note, { target: { value: ' Show the date for pickup too ' } });
    press('result', S.flow.needs.sendBack);
    await waitFor(() => expect(act.returnWith).toHaveBeenCalledWith(items[3], 'Show the date for pickup too'));
    expect(document.querySelectorAll('[data-needs]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: S.flow.needs.wake }));
    expect(act.unsnooze).toHaveBeenCalled();
    view.rerender(<NeedsYou items={[]} actions={act} now={now} />);
    expect(screen.getByText(S.flow.needs.empty)).toBeTruthy();
  });
});

describe('Изменилось', () => {
  it('раскрытие отмечает прочитанным до последнего показанного события', () => {
    const onRead = vi.fn();
    const onHide = vi.fn();
    render(<Changed rows={makeChanged()} onRead={onRead} onOpen={vi.fn()} onHide={onHide} now={now} />);
    const details = document.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(onRead).toHaveBeenCalledWith('task-7', 12);
    fireEvent.click(screen.getByRole('button', { name: S.flow.needs.hide }));
    expect(onHide).toHaveBeenCalledWith('task-7', 12);
  });
});
