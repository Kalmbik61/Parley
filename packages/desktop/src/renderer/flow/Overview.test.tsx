/** Overview (8.4в): число равно списку за ним, доля открывается с обеих сторон, пустые и неполные состояния. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskMetrics } from '@parley/core/task-metrics';
import { S } from '../../shared/strings.js';
import { makeOverview } from '../../../test/fixtures/flow-tasks.js';
import { NeedsYou } from './NeedsYou.js';
import { NeedsYou } from './NeedsYou.js';
import { metricTasks, Overview, type MetricKey } from './Overview.js';
import { resultReport } from './result-reports.js';
import { continuesInRow, stopText } from './stop-text.js';
import { resultReport } from './result-reports.js';
import { continuesInRow, stopText } from './stop-text.js';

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

describe('остановка в «Ждёт вас»', () => {
  const stop = { cause: 'team:r:limit:t', kind: 'stop' as const, taskId: 't', number: 'P-1', title: 'Stopped', team: true };
  const actions = () => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, { get: (seen, name: string) => (seen[name] ??= vi.fn(async () => true)) });

  it('«Продолжить» — только где это безопасно, иначе открыть панель; команду другому не отдают', () => {
    const act = actions();
    const view = render(<NeedsYou items={[{ ...stop, resumable: true }]} actions={act as never} />);
    fireEvent.click(screen.getByText(S.flow.needs.resume));
    expect(act['resume']).toHaveBeenCalled();
    expect(screen.queryByText(S.flow.needs.reassign)).toBeNull();
    // Пока запись идёт, строка занята: второй случай — отдельная отрисовка.
    view.unmount();
    render(<NeedsYou items={[stop]} actions={act as never} />);
    expect(screen.queryByText(S.flow.needs.resume)).toBeNull();
    fireEvent.click(screen.getByText(S.flow.needs.open));
    expect(act['open']).toHaveBeenCalled();
  });

  it('причины названы теми же фразами, что в панели', () => {
    expect(stopText('limit')).toBe(S.flow.team.reason.limit);
    expect(stopText('new-code')).toBe('new-code');
    expect([continuesInRow('limit'), continuesInRow('capture'), continuesInRow('interrupted')]).toEqual([true, false, false]);
  });
});

describe('остановка в «Ждёт вас»', () => {
  const stop = { cause: 'team:r:limit:t', kind: 'stop' as const, taskId: 't', number: 'P-1', title: 'Stopped', team: true };
  const actions = () => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, { get: (seen, name: string) => (seen[name] ??= vi.fn(async () => true)) });

  it('«Продолжить» — только где это безопасно, иначе открыть панель; команду другому не отдают', () => {
    const act = actions();
    const view = render(<NeedsYou items={[{ ...stop, resumable: true }]} actions={act as never} />);
    fireEvent.click(screen.getByText(S.flow.needs.resume));
    expect(act['resume']).toHaveBeenCalled();
    expect(screen.queryByText(S.flow.needs.reassign)).toBeNull();
    // Пока запись идёт, строка занята: второй случай — отдельная отрисовка.
    view.unmount();
    render(<NeedsYou items={[stop]} actions={act as never} />);
    expect(screen.queryByText(S.flow.needs.resume)).toBeNull();
    fireEvent.click(screen.getByText(S.flow.needs.open));
    expect(act['open']).toHaveBeenCalled();
  });

  it('причины названы теми же фразами, что в панели', () => {
    expect(stopText('limit')).toBe(S.flow.team.reason.limit);
    expect(stopText('new-code')).toBe('new-code');
    expect([continuesInRow('limit'), continuesInRow('capture'), continuesInRow('interrupted')]).toEqual([true, false, false]);
  });
});

describe('результат команды в «Ждёт вас»', () => {
  const row = { cause: 'result:t', kind: 'result' as const, taskId: 't', number: 'P-1', title: 'Done work', team: true };
  const actions = () => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, { get: (seen, name: string) => (seen[name] ??= vi.fn(async () => true)) });

  it('без отчёта из строки не принимают, с отчётом видны условия и ветка', () => {
    const view = render(<NeedsYou items={[row]} actions={actions() as never} />);
    expect(screen.queryByText(S.flow.team.accept)).toBeNull();
    view.unmount();
    render(<NeedsYou items={[{ ...row, report: { text: 'Added the export', met: 1, total: 2, branch: 'parley/p-1' } }]} actions={actions() as never} />);
    screen.getByText('Added the export');
    screen.getByText('parley/p-1');
    screen.getByText(S.flow.team.accept);
  });

  it('выполненным считается условие, прошедшее проверку этого кода', () => {
    const view = {
      run: { headSha: 'b', branch: 'x' }, criteriaVersion: 1, result: 'r',
      criteria: [{ id: '1', removedAt: null }, { id: '2', removedAt: null }, { id: '3', removedAt: 'then' }],
      checks: [{ criterionId: '1', codeSha: 'b', criteriaVersion: 1, verdict: 'pass' }, { criterionId: '2', codeSha: 'a', criteriaVersion: 1, verdict: 'pass' }],
    };
    expect(resultReport(view as never)).toEqual({ text: 'r', met: 1, total: 2, branch: 'x' });
  });
});
