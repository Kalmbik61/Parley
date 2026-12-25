/** Панель задачи (этап 6, 6.4а): правка на месте, чужая правка, Esc и фокус, приёмка, удаление, перенос, история. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { FLOW_PROJECT, FLOW_PROJECT_ID, createFlowFixtureBridge, makeFlowFixture, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { TaskPanel, type TaskPanelProps } from './TaskPanel.js';
import type { FlowTask } from './task-model.js';

const board = { call: vi.fn(async (): Promise<unknown> => []), on: vi.fn(() => () => {}) };
const fixture = makeFlowFixture(14);
const settle = async (): Promise<void> => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

beforeEach(() => {
  useWorksStore.setState({ entries: fixture.entries });
  useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, []]]) });
});
afterEach(cleanup);

function setup(task: FlowTask, patch: Partial<TaskPanelProps> = {}) {
  const bridge = createFlowFixtureBridge([task]);
  const call = vi.spyOn(bridge, 'call');
  const onClose = vi.fn();
  const panel = (next: FlowTask): JSX.Element => (
    <TaskPanel bridge={bridge} board={board as never} projectId={FLOW_PROJECT_ID} projectPath={FLOW_PROJECT} task={next} onClose={onClose} {...patch} />
  );
  const view = render(panel(task));
  return { call, onClose, update: (next: FlowTask) => view.rerender(panel(next)) };
}
const title = (): HTMLInputElement => screen.getByLabelText(S.board.taskField) as HTMLInputElement;
const updates = (call: ReturnType<typeof setup>['call']): unknown[] =>
  call.mock.calls.filter(([method]) => method === 'tasks.update').map(([, params]) => (params as { patch: unknown }).patch);
const menu = (): void => { fireEvent.keyDown(screen.getByLabelText(S.flow.cardMenu('b-001')), { key: 'Enter' }); };

describe('TaskPanel', () => {
  it('название сохраняется при выходе из поля с версией задачи; пустое и неизменённое не пишутся', async () => {
    const { call } = setup(makeTask(1, { version: 4 }));
    await settle();
    fireEvent.focus(title());
    fireEvent.blur(title());
    fireEvent.focus(title());
    fireEvent.change(title(), { target: { value: '  ' } });
    fireEvent.blur(title());
    fireEvent.focus(title());
    fireEvent.change(title(), { target: { value: 'New name' } });
    fireEvent.blur(title());
    await settle();
    expect(updates(call)).toEqual([{ title: 'New name' }]);
    expect(call).toHaveBeenCalledWith('tasks.update', expect.objectContaining({ version: 4, taskId: 'task-00001' }));
  });

  it('Esc отменяет правку, следующий Esc закрывает панель', async () => {
    const { call, onClose } = setup(makeTask(1));
    await settle();
    act(() => { title().focus(); });
    fireEvent.change(title(), { target: { value: 'Draft' } });
    await act(async () => { fireEvent.keyDown(title(), { key: 'Escape' }); });
    expect(title().value).toBe('Fixture task 1');
    expect(updates(call)).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.querySelector('[data-task-panel]')!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('задачу изменили в другом месте: обе версии видны, выбирает человек', async () => {
    const task = makeTask(1);
    const { call, update } = setup(task);
    await settle();
    fireEvent.focus(title());
    fireEvent.change(title(), { target: { value: 'Mine' } });
    update({ ...task, title: 'Theirs', version: 2 });
    fireEvent.blur(title());
    expect(updates(call)).toEqual([]);
    expect(title().value).toBe('Mine');
    expect(screen.getByRole('alert').textContent).toContain('Theirs');
    fireEvent.click(screen.getByText(S.flow.panel.takeTheirs));
    expect(title().value).toBe('Theirs');
    expect(document.activeElement).toBe(document.querySelector('[data-task-panel]'));
  });

  it('после «Keep mine» фокус в панели, и Esc её закрывает', async () => {
    const task = makeTask(1);
    const { update, onClose } = setup(task);
    await settle();
    fireEvent.focus(title());
    fireEvent.change(title(), { target: { value: 'Mine' } });
    update({ ...task, title: 'Theirs', version: 2 });
    fireEvent.blur(title());
    await act(async () => { fireEvent.click(screen.getByText(S.flow.panel.keepMine)); });
    expect(document.activeElement).toBe(document.querySelector('[data-task-panel]'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('отказ записи оставляет текст и объясняет причину', async () => {
    const task = makeTask(1);
    const { update } = setup(task);
    update({ ...task, version: 7 });
    await settle();
    fireEvent.focus(title());
    fireEvent.change(title(), { target: { value: 'Mine' } });
    fireEvent.blur(title());
    await settle();
    expect(screen.getByRole('status').textContent).toBe(S.flow.panel.conflict);
    expect(title().value).toBe('Mine');
  });

  it('приоритет и срок пишутся сразу', async () => {
    const { call } = setup(makeTask(1));
    await settle();
    fireEvent.change(document.querySelector('[data-task-field="priority"]')!, { target: { value: 'high' } });
    await settle();
    expect(updates(call)).toEqual([{ priority: 'high' }]);
    fireEvent.change(document.querySelector('[data-task-field="due"]')!, { target: { value: '2027-01-02' } });
    expect(updates(call).at(-1)).toEqual({ dueDate: '2027-01-02' });
  });

  it('удаление — из меню после подтверждения; перенос — только закрытой для запусков и не в Done', async () => {
    const { call, onClose } = setup(makeTask(1), { transferTargets: [{ projectId: 'p-other', title: 'docs' }] });
    await settle();
    menu();
    expect(screen.getByText(S.flow.panel.transferTo('docs'))).toBeTruthy();
    fireEvent.click(screen.getByText(S.board.delete));
    fireEvent.click(document.querySelector('[data-panel-action="delete-confirm"]')!);
    await settle();
    expect(call).toHaveBeenCalledWith('tasks.remove', expect.objectContaining({ taskId: 'task-00001', version: 1 }));
    expect(onClose).toHaveBeenCalled();
    cleanup();
    setup(makeTask(1, { column: 'done' }), { transferTargets: [{ projectId: 'p-other', title: 'docs' }] });
    menu();
    expect(screen.queryByText(S.flow.panel.transferTo('docs'))).toBeNull();
  });

  it('идёт запуск — меню без удаления и переноса не рисуется', async () => {
    const task = fixture.tasks.find(row => row.column === 'in-progress')!;
    const rows = fixture.rows.filter(row => row.cardId === task.number && row.state === 'running');
    const running = fixture.rows.find(row => row.state === 'running')!;
    const target = rows.length > 0 ? task : fixture.tasks.find(row => row.number === running.cardId)!;
    useDispatchStore.setState({ rows: new Map([[FLOW_PROJECT, fixture.rows]]) });
    setup(target);
    await settle();
    expect(screen.queryByLabelText(S.flow.cardMenu(target.number))).toBeNull();
  });

  it('история читается страницами и обычными фразами', async () => {
    setup(makeTask(1));
    await settle();
    expect(screen.getByText(S.flow.history.created, { exact: false })).toBeTruthy();
    expect(screen.queryByText(S.flow.history.submitted, { exact: false })).toBeNull();
    fireEvent.click(screen.getByText(S.flow.panel.more));
    await settle();
    expect(screen.getByText(S.flow.history.submitted, { exact: false })).toBeTruthy();
    expect(screen.getByText(S.flow.history.changed(S.flow.history.fields.priority), { exact: false })).toBeTruthy();
    expect(screen.queryByText(S.flow.panel.more)).toBeNull();
  });

  it('Review: Accept и Return; отказ возврата оставляет замечание', async () => {
    const task = fixture.tasks.find(row => row.column === 'review')!;
    const actions = { onAccept: vi.fn(), onReturn: vi.fn(async () => false) };
    setup(task, { actions });
    await settle();
    fireEvent.click(screen.getByText(S.board.accept));
    expect(actions.onAccept).toHaveBeenCalledWith(task);
    fireEvent.click(screen.getByText(S.board.return));
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: 'redo' } });
    await act(async () => { fireEvent.click(screen.getByText(S.board.returnSend)); });
    expect((screen.getByLabelText(S.board.returnNote) as HTMLTextAreaElement).value).toBe('redo');
  });
});
