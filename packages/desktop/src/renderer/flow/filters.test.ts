/** Фильтр, порядок и соседи переноса (этап 6, 6.5а). */
import { describe, expect, it } from 'vitest';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { NO_FILTERS, filterTasks, moveNeighbours, sortColumn, type FlowFilters, type TaskWho } from './filters.js';

const tasks = [
  makeTask(1, { priority: 'low', title: 'Parser' }),
  makeTask(2, { priority: 'urgent', dueDate: '2026-12-30' }),
  makeTask(3, { priority: 'urgent', dueDate: '2026-12-01' }),
  makeTask(4),
];
const who: Record<string, TaskWho> = { 'b-001': { agent: 'developer', owner: 'w-01/s-01' }, 'b-002': { owner: 'w-01/r-01' } };
const run = (patch: Partial<FlowFilters>): string[] => filterTasks(tasks, { ...NO_FILTERS, ...patch }, task => who[task.number] ?? {}).map(task => task.number);

describe('filterTasks', () => {
  it('приоритет, поиск по номеру и названию, кто делает', () => {
    expect(run({})).toHaveLength(4);
    expect(run({ priorities: ['urgent'] })).toEqual(['b-002', 'b-003']);
    expect(run({ query: 'pars' })).toEqual(['b-001']);
    expect(run({ query: 'B-004' })).toEqual(['b-004']);
    expect(run({ who: 'nobody' })).toEqual(['b-003', 'b-004']);
    expect(run({ who: 'agent:developer' })).toEqual(['b-001']);
    expect(run({ who: 'owner:w-01/r-01' })).toEqual(['b-002']);
    expect(run({ who: 'nobody', priorities: ['urgent'] })).toEqual(['b-003']);
  });
});

describe('sortColumn', () => {
  const order = (sort: 'manual' | 'priority' | 'due'): string[] => sortColumn(tasks, sort).map(task => task.number);

  it('ручной порядок не трогает; приоритет и срок сортируют, без срока — в конце', () => {
    expect(order('manual')).toEqual(['b-001', 'b-002', 'b-003', 'b-004']);
    expect(order('priority')).toEqual(['b-002', 'b-003', 'b-001', 'b-004']);
    expect(order('due')).toEqual(['b-003', 'b-002', 'b-001', 'b-004']);
  });
});

describe('moveNeighbours', () => {
  it('перенос при включённом фильтре: соседи из полного порядка, скрытые карточки не перескакивают', () => {
    // Видны только urgent (2 и 3): задачу 4 ставят перед 2 — между скрытой 1 и видимой 2.
    expect(moveNeighbours(tasks, 'task-00004', 'task-00002')).toEqual({ previousTaskId: 'task-00001', nextTaskId: 'task-00002' });
    expect(moveNeighbours(tasks, 'task-00002', null)).toEqual({ previousTaskId: 'task-00004' });
    expect(moveNeighbours(tasks, 'task-00004', 'task-00001')).toEqual({ nextTaskId: 'task-00001' });
    expect(moveNeighbours([], 'task-00001', null)).toEqual({});
  });
});
