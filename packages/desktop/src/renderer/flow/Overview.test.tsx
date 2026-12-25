/** Overview (8.4в): число равно списку за ним, доля открывается с обеих сторон, пустые и неполные состояния. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskMetrics } from '@parley/core/task-metrics';
import { S } from '../../shared/strings.js';
import { makeOverview } from '../../../test/fixtures/flow-tasks.js';
import { metricTasks, Overview, type MetricKey } from './Overview.js';

afterEach(cleanup);
const props = () => ({ ...makeOverview(), needs: null, changed: null, onMetric: vi.fn(), onCycle: vi.fn(), onNewTask: vi.fn(), onNewGoal: vi.fn() });
const tile = (key: MetricKey): HTMLElement => document.querySelector(`[data-metric="${key}"]`)!;

describe('overview', () => {
  it('число на плитке равно длине списка, по которому фильтруется доска', () => {
    const data = props();
    render(<Overview {...data} />);
    const metrics = taskMetrics(data.tasks, data);
    for (const key of ['in-progress', 'stalled', 'review', 'done-week'] as const) {
      expect(tile(key).querySelector('b')!.textContent).toBe(String(metricTasks(metrics, key).length));
      fireEvent.click(tile(key));
      expect(data.onMetric).toHaveBeenLastCalledWith(key);
    }
    fireEvent.click(document.querySelector('[data-share="first"]')!);
    fireEvent.click(document.querySelector('[data-share="accepted"]')!);
    expect(data.onMetric.mock.calls.slice(-2)).toEqual([['first'], ['accepted']]);
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText(S.flow.overview.acceptedFirst(1))).toBeTruthy();
    expect(screen.getByText(S.flow.overview.ofResults(2))).toBeTruthy();
  });

  it('цикл, недели таблицей, неизвестный расход не нулём', () => {
    const data = props();
    render(<Overview {...data} />);
    fireEvent.click(screen.getByText(data.cycle!.name));
    expect(data.onCycle).toHaveBeenCalledWith(data.cycle!.id);
    expect(document.querySelectorAll('[data-weeks-chart] tbody tr')).toHaveLength(data.weeks.length);
    expect(screen.getByText(S.flow.overview.unknown)).toBeTruthy();
    expect(screen.getByText(S.flow.overview.uncounted)).toBeTruthy();
  });

  it('нет цикла, короткая история, нет расхода и результатов', () => {
    render(<Overview {...props()} tasks={[props().tasks[0]!]} cycle={null} weeks={[]} usage={[]} />);
    expect(screen.queryByRole('region', { name: S.flow.overview.cycle })).toBeNull();
    expect(screen.getByText(S.flow.overview.shortHistory)).toBeTruthy();
    expect(screen.getByText(S.flow.overview.noSpend)).toBeTruthy();
    expect(screen.getByText(S.flow.overview.noResults)).toBeTruthy();
  });

  it('без задач — только приглашение', () => {
    const data = props();
    render(<Overview {...data} tasks={[]} />);
    fireEvent.click(screen.getByText(S.flow.overview.newTask));
    expect(data.onNewTask).toHaveBeenCalled();
    expect(document.querySelector('[data-metric]')).toBeNull();
  });
});
