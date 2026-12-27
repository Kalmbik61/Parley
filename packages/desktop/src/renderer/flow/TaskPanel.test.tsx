/** Панель задачи (этап 6, 6.4а): правка на месте, чужая правка, Esc и фокус, приёмка, удаление, перенос, история. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { FLOW_PROJECT, FLOW_PROJECT_ID, createFlowFixtureBridge, makeFlowFixture, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { TaskPanel, type TaskPanelProps } from './TaskPanel.js';
import { LabelsContext } from './task-extras.js';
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

describe('блоки панели (6.4б)', () => {
  const T = S.flow.extras;
  const details = {
    projectId: FLOW_PROJECT_ID, seq: 1,
    items: [{ id: 'i1', text: 'one', done: true }, { id: 'i2', text: 'two', done: false }],
    links: [{ taskId: 'task-00002', number: 'b-002', title: 'Fixture task 2', column: 'backlog' as const, kind: 'blocked-by' as const }],
    documents: [{ id: 'd1', kind: 'project' as const, path: 'docs/spec.md', label: null, missing: true }],
  };
  function open(patch: Partial<TaskPanelProps> = {}) {
    const task = makeTask(1, { labelIds: ['l1'] });
    const bridge = createFlowFixtureBridge([task]);
    const real = bridge.call.bind(bridge);
    const sent: [string, Record<string, unknown>][] = [];
    bridge.call = (async (method: string, params: Record<string, unknown>) => {
      if (method === 'tasks.details') return details;
      if (method === 'tasks.history') return real(method as never, params as never);
      sent.push([method, params]);
      return { projectId: FLOW_PROJECT_ID, seq: 2, task: { ...task, version: task.version + 1 } };
    }) as typeof bridge.call;
    render(
      <LabelsContext.Provider value={[{ id: 'l1', name: 'Bug', color: 'teal', version: 1 }]}>
        <TaskPanel bridge={bridge} board={board as never} projectId={FLOW_PROJECT_ID} projectPath={FLOW_PROJECT} task={task}
          tasks={[task, makeTask(2), makeTask(3)]} onClose={vi.fn()} {...patch} />
      </LabelsContext.Provider>,
    );
    return { sent };
  }

  it('метки: снятие шлёт оставшийся набор с версией задачи', async () => {
    const { sent } = open();
    await settle();
    fireEvent.click(screen.getByLabelText(T.unset('Bug')));
    await settle();
    expect(sent).toMatchObject([['tasks.labels.set', { labelIds: [], version: 1, taskId: 'task-00001' }]]);
  });

  it('подзадачи: прогресс, отметка, порядок и новый пункт', async () => {
    const { sent } = open();
    await settle();
    expect(document.querySelector('[data-items-progress]')?.textContent?.trim()).toBe(T.progress(1, 2));
    fireEvent.click(screen.getByLabelText(T.done('two')));
    fireEvent.click(screen.getByLabelText(T.up('two')));
    fireEvent.change(screen.getByLabelText(T.newItem), { target: { value: ' three ' } });
    fireEvent.submit(screen.getByLabelText(T.newItem).closest('form')!);
    await settle();
    expect(sent).toMatchObject([
      ['tasks.item.update', { itemId: 'i2', done: true }], ['tasks.item.move', { itemId: 'i2', afterItemId: null }], ['tasks.item.add', { text: 'three' }],
    ]);
  });

  it('связи: добавить и убрать; саму себя выбрать нельзя', async () => {
    const { sent } = open();
    await settle();
    const task = screen.getByLabelText(T.linkTask) as HTMLSelectElement;
    expect([...task.options].map(option => option.value)).toEqual(['', 'task-00002', 'task-00003']);
    fireEvent.change(task, { target: { value: 'task-00003' } });
    fireEvent.submit(task.closest('form')!);
    fireEvent.click(screen.getByLabelText(T.unlink('b-002')));
    await settle();
    expect(sent).toMatchObject([['tasks.link.add', { otherTaskId: 'task-00003', kind: 'blocked-by' }], ['tasks.link.remove', { otherTaskId: 'task-00002', kind: 'blocked-by' }]]);
  });

  it('документы: пропавший помечен; выбранные файлы добавляются по очереди с новой версией; перенос спрашивает о том, что останется', async () => {
    const { sent } = open({ files: { chooseFiles: async () => ['/a', '/b'] }, transferTargets: [{ projectId: 'other', title: 'Other' }] });
    await settle();
    expect(document.querySelector('[data-document="spec.md"]')?.textContent).toContain(T.missing);
    fireEvent.click(screen.getByText(T.addProjectFile));
    await settle();
    expect(sent).toMatchObject([['tasks.document.add', { path: '/a', version: 1 }], ['tasks.document.add', { path: '/b', version: 2 }]]);
    menu();
    fireEvent.click(document.querySelector('[data-panel-action="transfer"]')!);
    await settle();
    expect(document.querySelector('[data-transfer-confirm]')?.textContent).toContain('docs/spec.md');
    expect(sent.some(([method]) => method === 'tasks.transfer')).toBe(false);
  });
});

describe('полный вид задачи команды (7.7б)', () => {
  const team = (): FlowTask => makeTask(1, { execution: {
    owner: null, submitted: false, unaccepted: false, analysis: false,
    flow: { runId: 'run-1', state: 'working', round: 1, stage: 'develop', waitReason: null, queue: null, branchSha: null },
  } });
  const panel = (): HTMLElement => document.querySelector<HTMLElement>('[data-task-panel]')!;

  it('без команды кнопки «раскрыть» нет', () => {
    setup(makeTask(1));
    expect(screen.queryByRole('button', { name: S.flow.team.full.open })).toBeNull();
  });

  it('после Stop задачу всё равно можно раскрыть, а «← Board» возвращает', () => {
    setup(makeTask(1, { execution: { owner: null, submitted: false, unaccepted: false, analysis: false, stopped: { runId: 'run-1' } } }), { backLabel: 'Board', team: wide => <p>{wide ? 'wide' : 'narrow'}</p> });
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.full.open }));
    fireEvent.click(screen.getByRole('button', { name: '← Board' }));
    expect(screen.getByText('narrow')).toBeTruthy();
  });

  it('после «← Board» фокус на карточке, и Esc с неё закрывает панель', async () => {
    const card = document.body.appendChild(document.createElement('button'));
    card.dataset['task'] = 'b-001';
    const { onClose } = setup(team(), { backLabel: 'Board', team: () => <p /> });
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.full.open }));
    fireEvent.click(screen.getByRole('button', { name: '← Board' }));
    await waitFor(() => expect(document.activeElement).toBe(card));
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
    card.remove();
  });

  it('Esc сначала возвращает узкую панель, второй закрывает', () => {
    const { onClose } = setup(team(), { team: wide => <p>{wide ? 'wide' : 'narrow'}</p> });
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.full.open }));
    expect(screen.getByText('wide')).toBeTruthy();
    fireEvent.keyDown(panel(), { key: 'Escape' });
    expect(screen.getByText('narrow')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(panel(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
