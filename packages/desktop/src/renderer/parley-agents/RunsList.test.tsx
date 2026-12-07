import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { BLOCK_BODY } from './block-style.js';
import { makeRun } from './fixtures.js';
import { RunsList } from './RunsList.js';
import { runStateText } from './run-text.js';

const R = S.parleyAgents.runs;
afterEach(cleanup);
const names = (stem: string): string => `Name ${stem}`;

it('пусто — подсказка', () => {
  render(<RunsList runs={[]} agentName={names} onOpen={() => {}} />);
  expect(screen.getByText(R.empty)).toBeTruthy();
});

it('идущий — вращающийся значок, остальные — точка состояния и слово из runStateText', () => {
  const runs = [
    makeRun('r1', { state: 'running' }),
    makeRun('r2', { state: 'failed', reason: 'no-result' }),
    makeRun('r3', { state: 'skipped', reason: 'previous-run-alive' }),
    makeRun('r4', { state: 'queued' }),
  ];
  const { container } = render(<RunsList runs={runs} agentName={names} onOpen={() => {}} />);
  const item = (id: string): HTMLElement => container.querySelector(`[data-run="${id}"]`) as HTMLElement;
  expect(within(item('r1')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('working');
  expect(item('r1').querySelector('.agent-working-spinner')).not.toBeNull();
  expect(item('r2').querySelector('.agent-working-spinner')).toBeNull();
  expect(within(item('r2')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('failed');
  expect(within(item('r2')).getByText(runStateText(runs[1]!))).toBeTruthy();
  expect(within(item('r3')).getByText(runStateText(runs[2]!))).toBeTruthy();
  expect(within(item('r4')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('pending');
});

it('время относительное, имя агента — по файлу, проект и задача в одной строке', () => {
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const { container } = render(<RunsList runs={[makeRun('r1', { createdAt: recent })]} agentName={names} onOpen={() => {}} />);
  expect(screen.getByText('Name a')).toBeTruthy();
  expect(container.textContent).toContain(S.time.minutes(5));
  expect(screen.getByText('proj · Look around')).toBeTruthy();
});

it('длинные итог, задача и имя режутся одной строкой, полный текст — в title', () => {
  const summary = 'S'.repeat(500);
  const task = 'T'.repeat(300);
  const { container } = render(<RunsList runs={[makeRun('r1', { summary, task, projectPath: `/${'p'.repeat(200)}/proj` })]} agentName={names} onOpen={() => {}} />);
  const sum = container.querySelector('[data-run-summary]') as HTMLElement;
  expect(sum.className).toContain('truncate');
  expect(sum.getAttribute('title')).toBe(summary);
  const line = screen.getByText(`proj · ${task}`);
  expect(line.className).toContain('truncate');
  expect(line.getAttribute('title')).toContain(task);
});

it('клик по строке открывает подробности этого запуска', () => {
  const onOpen = vi.fn();
  render(<RunsList runs={[makeRun('r1'), makeRun('r2')]} agentName={names} onOpen={onOpen} />);
  fireEvent.click(screen.getAllByRole('button')[1]!);
  expect(onOpen).toHaveBeenCalledWith('r2');
});

it('чтение запусков не удалось: одна строка, список остаётся', () => {
  render(<RunsList runs={[makeRun('r1')]} agentName={names} onOpen={() => {}} readFailed />);
  expect(screen.getByRole('alert').textContent).toBe(R.readFailed);
  expect(screen.getByRole('button', { name: new RegExp(`^${R.open}`) })).toBeTruthy();
});

it('без сбоя строки нет', () => {
  render(<RunsList runs={[]} agentName={names} onOpen={() => {}} />);
  expect(screen.queryByText(R.readFailed)).toBeNull();
});

it('блок «Runs»: заголовок без линии слева, содержимое на линии', () => {
  render(<RunsList runs={[makeRun('r1')]} agentName={names} onOpen={() => {}} />);
  const section = screen.getByRole('region', { name: S.parleyAgents.runs.title });
  const heading = within(section).getByRole('heading', { name: S.parleyAgents.runs.title });
  expect(heading.className).not.toContain('border-l');
  const body = section.querySelector('ul')!.parentElement!;
  expect(BLOCK_BODY.split(' ').every(c => body.classList.contains(c))).toBe(true);
  expect(body.contains(heading)).toBe(false);
});
