/** Колонки доски Flow (этап 6, 6.2г): видимая часть, перерисовка, фокус, пустые колонки, правило, «+». */
import { DndContext } from '@dnd-kit/core';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { FLOW_PROJECT, makeFlowFixture, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { FlowBoard, type FlowBoardProps } from './FlowBoard.js';
import { mergeTasks, type FlowTask } from './task-model.js';

const renders = vi.hoisted(() => [] as string[]);
vi.mock('./task-activity.js', async importOriginal => {
  const real = await importOriginal<typeof import('./task-activity.js')>();
  return { taskCard: (task: FlowTask, path: string) => { renders.push(task.id); return real.taskCard(task, path); } };
});

const bridge = { call: vi.fn(async (): Promise<unknown> => []), on: vi.fn(() => () => {}) };
const fixture = makeFlowFixture(500);

// jsdom не считает размеры: список колонки высотой 600, строка — 100.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true,
    get(this: HTMLElement) { return this.dataset['flowScroll'] === undefined ? 100 : 600; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 264 });
});
beforeEach(() => {
  useWorksStore.setState({ entries: fixture.entries });
  useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, fixture.rows]]) });
  renders.length = 0;
});
afterEach(cleanup);

const board = (patch: Partial<FlowBoardProps> = {}): JSX.Element => (
  <FlowBoard bridge={bridge as never} projectPath={FLOW_PROJECT} tasks={fixture.tasks} status="ready" today="2026-12-25"
    onRefresh={() => {}} {...patch} />
);
const cards = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('article[data-task]')];

describe('FlowBoard', () => {
  it.each(['backlog', 'in-progress', 'review', 'done'] as const)('два нажатия Alt+стрелки подряд в колонке %s: двигается только карточка в фокусе, один раз', async column => {
    let finish = (): void => {};
    const drop = vi.fn<(task: FlowTask) => Promise<void>>(() => new Promise(resolve => { finish = resolve; }));
    const drag = { projectPath: FLOW_PROJECT, plan: () => ({ allowed: true, placed: true, text: 'ok' }), drop };
    const tasks = [makeTask(1, { column, position: 1 }), makeTask(2, { column, position: 2 }), makeTask(3, { column, position: 3 })];
    render(<DndContext>{board({ tasks, drag, actions: { onOpen: vi.fn() } })}</DndContext>);
    const key = column === 'done' ? 'ArrowLeft' : 'ArrowRight';
    fireEvent.keyDown(screen.getByRole('button', { name: tasks[1]!.title }), { key, altKey: true });
    // Фокус ушёл на соседнюю, пока первая переезжает.
    fireEvent.keyDown(screen.getByRole('button', { name: tasks[2]!.title }), { key, altKey: true });
    expect(drop).toHaveBeenCalledTimes(1);
    expect(drop.mock.calls[0]![0].id).toBe(tasks[1]!.id);
    await act(async () => { finish(); });
    fireEvent.keyDown(screen.getByRole('button', { name: tasks[1]!.title }), { key, altKey: true });
    expect(drop).toHaveBeenCalledTimes(2);
    expect(drop.mock.calls[1]![0].id).toBe(tasks[1]!.id);
  });

  it('метка из вида, которой больше нет, задач не прячет: фильтр показан недоступным', () => {
    const views = {
      views: [{ id: 'v-1', name: 'Gone', version: 1, settings: { layout: 'board' as const, rows: 'none' as const, sort: 'manual' as const, fields: {},
        filters: { priorities: [], labelIds: ['removed'], who: null, query: '' } } }],
      limits: { backlog: 1, 'in-progress': null, review: null, done: null },
      create: vi.fn(), update: vi.fn(), remove: vi.fn(), setLimit: vi.fn(),
    };
    render(board({ tasks: [makeTask(1), makeTask(2)], views }));
    fireEvent.keyDown(document.querySelector('[data-views]')!, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Gone' }));
    expect(cards()).toHaveLength(2);
    expect(document.querySelector('[data-unavailable]')!.textContent).toContain(S.flow.view.labelGone);
    expect(document.querySelector('[data-flow-count][data-over]')!.textContent).toBe('2 / 1');
  });

  it('на 500 задачах в разметке меньше 100 карточек, счётчики колонок — полные', () => {
    render(board());
    expect(cards().length).toBeGreaterThan(8);
    expect(cards().length).toBeLessThan(100);
    const counts = [...document.querySelectorAll('[data-flow-count]')].map(node => Number(node.textContent));
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(500);
  });

  it('обновление одной задачи перерисовывает одну карточку', () => {
    const view = render(board());
    renders.length = 0;
    const changed = fixture.tasks.map((task, i) => (i === 0 ? { ...task, title: 'Renamed', version: 2 } : { ...task }));
    view.rerender(board({ tasks: mergeTasks(fixture.tasks, changed) }));
    expect(screen.getByText('Renamed')).toBeTruthy();
    expect([...new Set(renders)]).toEqual([fixture.tasks[0]!.id]);
  });

  it('карточка с фокусом переживает обновление, унёсшее её за край', () => {
    const tasks = Array.from({ length: 40 }, (_, i) => makeTask(i + 1));
    const actions = { onOpen: vi.fn() };
    const view = render(board({ tasks, actions }));
    const title = screen.getByText('Fixture task 1');
    act(() => { title.focus(); });
    view.rerender(board({ tasks: tasks.map((task, i) => (i === 0 ? { ...task, position: 1_000_000 } : task)), actions }));
    expect(document.activeElement?.textContent).toBe('Fixture task 1');
  });

  it('пустая колонка объясняет себя; правило, предложения и «+» — только когда их дали', () => {
    const open = vi.fn();
    const onAdd = vi.fn();
    render(board({ tasks: [] }));
    expect(screen.getByText(S.flow.emptyColumn.review)).toBeTruthy();
    expect(screen.queryByLabelText(S.flow.add(S.board.columns.backlog))).toBeNull();
    cleanup();
    render(board({ onAdd, suggestions: <div>Suggested strip</div>,
      rules: { review: [{ key: 'p', project: 'shop', agent: 'Reviewer', open }] } }));
    fireEvent.click(screen.getByLabelText(S.flow.add(S.board.columns.backlog)));
    expect(onAdd).toHaveBeenCalledWith('backlog');
    expect(screen.queryByLabelText(S.flow.add(S.board.columns.review))).toBeNull();
    fireEvent.click(screen.getByText(S.board.ruleStartsHere('Reviewer')));
    expect(open).toHaveBeenCalled();
    expect(screen.getByLabelText(S.board.columnActions(S.board.columns.review))).toBeTruthy();
    expect(screen.getByText('Suggested strip')).toBeTruthy();
  });

  it('принятая карточка отдаёт фокус соседней, а не уходит на начало страницы', () => {
    const tasks = Array.from({ length: 3 }, (_, i) => makeTask(i + 1, { column: 'review' }));
    const actions = { onAccept: vi.fn() };
    const view = render(board({ tasks, actions }));
    const accept = document.querySelectorAll<HTMLElement>('[data-card-action="accept"]')[0]!;
    act(() => { accept.focus(); });
    view.rerender(board({ tasks: tasks.slice(1), actions }));
    expect(document.activeElement?.getAttribute('data-task')).toBe('b-002');
  });

  it('без подписки доска говорит об этом; первая неудача чтения не показывает пустые колонки', () => {
    const onRefresh = vi.fn();
    const view = render(board({ offline: true, onRefresh }));
    fireEvent.click(screen.getByText(S.board.refresh));
    expect(screen.getByRole('status').textContent).toContain(S.flow.offline);
    view.rerender(board({ status: 'error', tasks: [], onRefresh }));
    expect(screen.queryByText(S.flow.emptyColumn.backlog)).toBeNull();
  });

  it('фильтр: счётчик «N of M», пустой результат не похож на пустую колонку, фильтр снимается по одному', () => {
    const tasks = [makeTask(1, { priority: 'high' }), makeTask(2), makeTask(3)];
    render(board({ tasks }));
    fireEvent.change(screen.getByLabelText(S.flow.view.search), { target: { value: 'task 1' } });
    expect(cards().map(card => card.dataset['task'])).toEqual(['b-001']);
    expect(document.querySelector('[data-flow-shown]')!.textContent).toBe(S.flow.view.shown(1, 3));
    expect(screen.getAllByText(S.flow.view.noMatch)).toHaveLength(3);
    fireEvent.click(screen.getByLabelText(S.flow.view.remove(S.flow.view.searchFor('task 1'))));
    expect(cards()).toHaveLength(3);
    expect(document.querySelector('[data-flow-shown]')).toBeNull();
    expect(screen.getByText(S.flow.emptyColumn.review)).toBeTruthy();
  });

  it('строки по приоритету: полосы через все колонки со счётчиком, карточек в разметке меньше 100', () => {
    render(board());
    fireEvent.keyDown(screen.getByText(S.flow.view.display), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: S.flow.view.rowKinds.priority }));
    const lanes = [...document.querySelectorAll<HTMLElement>('[data-lane-priority]')];
    const order = ['urgent', 'high', 'medium', 'low', 'none'].filter(value => fixture.tasks.some(task => task.priority === value));
    expect(lanes.map(lane => lane.dataset['lanePriority'])).toEqual(order);
    expect(lanes.map(lane => Number(lane.querySelector('[data-lane-count]')!.textContent)).reduce((a, b) => a + b, 0)).toBe(500);
    expect(lanes[0]!.querySelectorAll('ul')).toHaveLength(4);
    expect(cards().length).toBeGreaterThan(0);
    expect(cards().length).toBeLessThan(100);
    expect(document.querySelectorAll('[data-flow-column]')).toHaveLength(0);
  });

  it('устаревший список оставляет данные и предлагает Refresh', () => {
    const onRefresh = vi.fn();
    render(board({ status: 'stale', onRefresh }));
    expect(cards().length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText(S.board.refresh));
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe('клавиши доски (6.6в)', () => {
  const tasks = [makeTask(1)];
  const press = (code: string, init: KeyboardEventInit = {}): void => {
    act(() => { fireEvent.keyDown(document.activeElement ?? document.body, { code, ...init }); });
  };
  const setup = (patch: Partial<FlowBoardProps> = {}) => {
    const onAdd = vi.fn();
    render(board({ tasks, keys: true, onAdd, ...patch }));
    return onAdd;
  };
  const table = (): Element | null => document.querySelector('[data-task-row]');

  it('N — новая задача, 2 и 1 — таблица и доска, F — меню фильтра; раскладка не важна', () => {
    const onAdd = setup();
    press('KeyN', { key: 'т' });
    expect(onAdd).toHaveBeenCalledWith('backlog');
    press('Digit2');
    expect(table()).not.toBeNull();
    press('Digit1');
    expect(table()).toBeNull();
    press('KeyF', { key: 'а' });
    expect(screen.getByRole('menu')).toBeTruthy();
    // В открытом меню клавиши доски молчат.
    press('KeyN');
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['поле ввода', '<input type="text">'],
    ['текст', '<textarea></textarea>'],
    ['список', '<select></select>'],
    ['диалог', '<div role="dialog"><button></button></div>'],
    ['терминал', '<div class="xterm"><textarea></textarea></div>'],
  ])('фокус — %s: молчат', (_name, html) => {
    const onAdd = setup();
    const host = document.body.appendChild(document.createElement('div'));
    host.innerHTML = html;
    host.querySelector<HTMLElement>('input, textarea, select, button')!.focus();
    press('KeyN');
    press('Digit2');
    expect(onAdd).not.toHaveBeenCalled();
    expect(table()).toBeNull();
    host.remove();
  });

  it('с модификатором и на неактивной вкладке молчат; клавиши подписаны у кнопок', () => {
    const onAdd = setup();
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey']) press('KeyN', { [modifier]: true });
    expect(onAdd).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: S.flow.newTask.title }).getAttribute('aria-keyshortcuts')).toBe('N');
    cleanup();
    const hidden = setup({ keys: false });
    press('KeyN');
    expect(hidden).not.toHaveBeenCalled();
  });
});
