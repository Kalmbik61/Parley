import { describe, expect, it } from 'vitest';
import { newTask } from './task-model.js';

const input = { id: 't-1', projectId: 'p-1', number: 'b-001', title: 'Title', position: 1024, now: '2026-12-25T10:00:00.000Z' };

describe('newTask', () => {
  it('новая ручная задача — в Backlog, без приоритета, цели, цикла и закрытия', () => {
    const task = newTask(input);
    expect(task).toMatchObject({
      column: 'backlog', priority: 'none', goalId: null, cycleId: null, closed: null, version: 1,
      createdAt: input.now, updatedAt: input.now, description: '',
    });
    expect(task).not.toHaveProperty('now');
  });

  it('берёт заданные свойства', () => {
    expect(newTask({ ...input, priority: 'high', dueDate: '2026-12-31', description: 'D' }))
      .toMatchObject({ priority: 'high', dueDate: '2026-12-31', description: 'D' });
  });
});
