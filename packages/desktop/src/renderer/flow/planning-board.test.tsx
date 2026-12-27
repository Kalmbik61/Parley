/** Цель и цикл на доске (8.2г): таблица, полосы, меню карточки и «Current cycle». */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { S } from '../../shared/strings.js';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { FlowLanes } from './FlowLanes.js';
import { FlowTable } from './FlowTable.js';
import { laneOf } from './filters.js';
import { PlanningContext, type Planning } from './planning.js';
import { tasksByColumn } from './task-model.js';

afterEach(cleanup);
// Без высот виртуализатор таблицы в jsdom не рисует ни одной строки.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true,
    get(this: HTMLElement) { return this.dataset['flowTable'] === undefined ? 40 : 600; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
});
const planning = {
  goals: [{ id: 'g-1', name: 'Ship it' }], cycles: [{ id: 'c-1', name: 'Week 52', state: 'active' }],
} as unknown as Planning;
const [first, second] = [makeTask(1), makeTask(2)].map((task, at) => ({ ...task, column: 'backlog' as const, goalId: at === 0 ? 'g-1' : null, cycleId: at === 0 ? 'c-1' : null }));
const tasks = [first!, second!];
const lanes = [{ key: 'g-1', name: 'Ship it' }, { key: '', name: S.flow.view.noGoal }];

describe('цель и цикл на доске', () => {
  it('таблица показывает их колонками, а без поддержки хоста колонок нет', () => {
    const table = <FlowTable bridge={{} as never} projectPath="/p" tasks={tasks} today="2026-12-25" empty="" />;
    render(<PlanningContext.Provider value={planning}>{table}</PlanningContext.Provider>);
    expect(screen.getByRole('columnheader', { name: S.flow.view.goal })).toBeTruthy();
    expect(screen.getByText('Ship it')).toBeTruthy();
    expect(screen.getByText('Week 52')).toBeTruthy();
    cleanup();
    render(table);
    expect(screen.queryByRole('columnheader', { name: S.flow.view.goal })).toBeNull();
  });

  it('полосы по цели: задача с удалённой или пустой целью — в «без цели»', () => {
    expect(tasks.map(task => laneOf(task, 'goal', lanes))).toEqual(['g-1', '']);
    expect(laneOf({ ...first!, goalId: 'gone' }, 'goal', lanes)).toBe('');
    render(<FlowLanes lanes={lanes} laneOf={task => laneOf(task, 'goal', lanes)} byPriority={false} columns={tasksByColumn(tasks)}
      renderCard={task => <span>{task.number}</span>} empty="" />);
    expect([...document.querySelectorAll('[data-lane]')].map(node => [node.getAttribute('data-lane'), node.querySelector('[data-lane-count]')!.textContent]))
      .toEqual([['g-1', '1'], ['', '1']]);
    expect(document.querySelector('[data-lane-priority]')).toBeNull();
  });
});
