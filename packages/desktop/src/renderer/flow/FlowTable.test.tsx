/** Таблица Flow (этап 6, 6.5б): разметка, только видимые строки, правка из строки. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { FLOW_PROJECT, makeFlowFixture, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { FlowBoard } from './FlowBoard.js';
import { FlowTable, type FlowTableProps } from './FlowTable.js';

const bridge = { call: vi.fn(async (): Promise<unknown> => []), on: vi.fn(() => () => {}) };
const fixture = makeFlowFixture(500);

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true,
    get(this: HTMLElement) { return this.dataset['flowTable'] === undefined ? 40 : 600; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
});
beforeEach(() => {
  useWorksStore.setState({ entries: fixture.entries });
  useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, fixture.rows]]) });
});
afterEach(cleanup);

const table = (patch: Partial<FlowTableProps> = {}): void => {
  render(<FlowTable bridge={bridge as never} projectPath={FLOW_PROJECT} tasks={fixture.tasks} today="2026-12-25" empty="none" {...patch} />);
};

describe('FlowTable', () => {
  it('на 500 задачах в разметке меньше 100 строк, а таблица называет все', () => {
    table();
    expect(document.querySelectorAll('[data-task-row]').length).toBeGreaterThan(8);
    expect(document.querySelectorAll('[data-task-row]').length).toBeLessThan(100);
    expect(screen.getByRole('table').getAttribute('aria-rowcount')).toBe('501');
    expect(screen.getAllByRole('columnheader')).toHaveLength(8);
  });

  it('значение меняется из строки тем же меню, что на карточке', () => {
    const task = makeTask(1, { priority: 'low' });
    const onPriority = vi.fn();
    table({ tasks: [task], actions: { onPriority } });
    fireEvent.keyDown(screen.getByLabelText(S.flow.cardMenu('b-001')), { key: 'Enter' });
    fireEvent.keyDown(screen.getByText(S.flow.panel.priority, { selector: '[role="menuitem"]' }), { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: S.flow.priority.urgent }));
    expect(onPriority).toHaveBeenCalledWith(task, 'urgent');
  });

  it('время в статусе есть только там, где хост его отдаёт', () => {
    table({ tasks: [makeTask(1, { column: 'review', submittedAt: '2026-12-20T09:00:00.000Z' }), makeTask(2, { column: 'in-progress' })] });
    const last = (number: string): string => document.querySelector(`[data-task-row="${number}"]`)!.children[6]!.textContent!;
    expect(last('b-001')).not.toBe('');
    expect(last('b-002')).toBe('');
  });

  it('Display переключает доску в таблицу, фильтр остаётся в силе', () => {
    render(<FlowBoard bridge={bridge as never} projectPath={FLOW_PROJECT} tasks={[makeTask(1), makeTask(2)]} status="ready" today="2026-12-25" onRefresh={() => {}} />);
    fireEvent.change(screen.getByLabelText(S.flow.view.search), { target: { value: 'task 2' } });
    fireEvent.keyDown(screen.getByText(S.flow.view.display), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: S.flow.view.layouts.table }));
    expect([...document.querySelectorAll('[data-task-row]')].map(row => row.getAttribute('data-task-row'))).toEqual(['b-002']);
    expect(document.querySelector('[data-flow-board]')).toBeNull();
  });
});
