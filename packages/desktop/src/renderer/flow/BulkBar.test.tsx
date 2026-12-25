import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { BulkBar } from './BulkBar.js';
import { LabelsContext } from './task-extras.js';

afterEach(cleanup);

it('метки: добавить предлагает то, чего не хватает хоть одной, снять — то, что хоть у одной есть', () => {
  const patch = vi.fn();
  const tasks = [makeTask(1, { labelIds: ['all', 'some'] }), makeTask(2, { labelIds: ['all'] })];
  const labels = ['all', 'some', 'none'].map(id => ({ id, name: id, color: 'teal', version: 1 }));
  render(
    <LabelsContext.Provider value={labels}>
      <BulkBar ids={tasks.map(task => task.id)} tasks={tasks} control={{ patch, move: async () => [] }} onDeselect={vi.fn()} onClear={vi.fn()} />
    </LabelsContext.Provider>,
  );
  const open = (): string[] => {
    fireEvent.pointerDown(document.querySelector('[data-bulk="labels"]')!, { button: 0, pointerType: 'mouse' });
    return [...document.querySelectorAll('[data-bulk-value]')].map(item => item.getAttribute('data-bulk-value')!);
  };
  expect(open()).toEqual(['+some', '+none', '-all', '-some']);
  fireEvent.click(document.querySelector('[data-bulk-value="-some"]')!);
  expect(patch).toHaveBeenCalledWith(['task-00001', 'task-00002'], { removeLabelIds: ['some'] });
});
