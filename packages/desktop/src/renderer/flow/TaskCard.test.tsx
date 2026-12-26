/** Карточка задачи (этап 6, 6.2в): по проверке на каждое состояние; правила — общие с прежней доской. */
import { dayText } from './day-text.js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { localDay } from '../../shared/local-day.js';
import { activityMap, makeActivity } from '../test-utils/work-fixtures.js';
import { useWorksStore } from '../store/works.js';
import { useActivityStore } from '../store/activity.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { FLOW_PROJECT, makeDispatch, makeFlowFixture, makeTask } from '../../../test/fixtures/flow-tasks.js';
import type { FlowTask } from './task-model.js';
import { TaskCard, type TaskCardActions } from './TaskCard.js';
import { LabelsContext } from './task-extras.js';

const bridge = { call: vi.fn(async (): Promise<unknown> => []), on: vi.fn(() => () => {}) };
const TODAY = '2026-12-25';
const actions = { onAccept: vi.fn(), onReturn: vi.fn(), onMove: vi.fn(), onStartRule: vi.fn() } satisfies TaskCardActions;
const run = (task: FlowTask, patch: Partial<DispatchView> = {}): DispatchView => makeDispatch(task, patch);
const own = { stem: 'developer', name: 'Developer', color: 'slate', mode: 'own' } as const;

function show(task: FlowTask, rows: DispatchView[] = [], extra: { rule?: string; actions?: TaskCardActions } = {}) {
  useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, rows]]) });
  return render(<TaskCard bridge={bridge as never} projectPath={FLOW_PROJECT} task={task} today={TODAY}
    actions={extra.actions ?? actions} rule={extra.rule} />);
}
const text = (): string => document.querySelector('article')!.textContent ?? '';
const button = (id: string): HTMLElement | null => document.querySelector(`[data-card-action="${id}"]`);
const menu = (): string[] => {
  const trigger = document.querySelector<HTMLElement>(`[title="${S.board.cardMenu}"]`);
  if (trigger === null) return [];
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return [...document.querySelectorAll('[role="menuitem"]')].map(item => item.getAttribute('data-card-action') ?? '');
};

beforeEach(() => {
  useWorksStore.setState({ entries: makeFlowFixture(14).entries });
  useActivityStore.setState({ byRef: {} });
  bridge.call.mockClear();
  for (const action of Object.values(actions)) action.mockClear();
});
afterEach(cleanup);

describe('TaskCard', () => {
  it('пустые поля не занимают места; приоритет и срок видны, просрочка названа словами', () => {
    show(makeTask(1));
    expect(document.querySelector('[data-task-priority]')).toBeNull();
    expect(document.querySelector('[data-task-due]')).toBeNull();
    cleanup();
    show(makeTask(1, { priority: 'high', dueDate: '2026-12-01' }));
    expect(text()).toContain(S.flow.priority.high);
    expect(text()).toContain(S.flow.overdue(dayText('2026-12-01')));
    cleanup();
    show(makeTask(1, { dueDate: '2026-12-30' }));
    expect(text()).toContain(S.flow.due(dayText('2026-12-30')));
  });

  it('отсчёт до старта: полоса и «Start now»/«Cancel» в меню', () => {
    const task = makeTask(1);
    show(task, [run(task, { state: 'waiting', startAt: '2099-01-01T00:00:00.000Z', attempts: 0, runRef: null })]);
    expect(document.querySelector('[data-task-run="waiting"]')).not.toBeNull();
    expect(menu()).toEqual(['status', 'dispatch-start-now', 'dispatch-cancel']);
  });

  it('ошибка с повтором; «Start again» зовёт хост, попытки кончились — кнопки нет', () => {
    const task = makeTask(1);
    const failed = run(task, { state: 'failed', reason: 'start-failed', detail: 'Model not found' });
    show(task, [failed]);
    expect(text()).toContain('Model not found');
    fireEvent.click(button('dispatch-start-again')!);
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.retry', { rowId: failed.id });
    cleanup();
    show(task, [run(task, { state: 'failed', reason: 'attempts-used', attempts: 3 })]);
    expect(button('dispatch-start-again')).toBeNull();
    expect(text()).toContain(S.board.dispatch.attemptsUsed(3));
  });

  it('сессия закрыта — так и сказано, в меню колонки с причинами', () => {
    show(makeTask(1, { column: 'in-progress', taken: 'w-01/s-02', execution: { owner: { runId: 'r', ref: 'w-01/s-02', exclusive: true }, submitted: false, unaccepted: false, analysis: false } }));
    expect(text()).toContain(S.board.targetGone);
    expect(menu()).toEqual(['status']);
    fireEvent.keyDown(document.querySelector('[data-card-action="status"]')!, { key: 'ArrowRight' });
    const review = document.querySelector('[data-status="review"]')!;
    expect(review.getAttribute('data-disabled')).not.toBeNull();
    expect(review.textContent).toContain(S.flow.move.submitRequired);
    expect(document.querySelector('[data-status="in-progress"]')!.getAttribute('aria-current')).toBe('true');
  });

  it('возврат не доставлен', () => {
    const task = makeTask(1, { column: 'in-progress' });
    show(task, [run(task, { state: 'failed', reason: 'return-failed' })]);
    expect(document.querySelector('[data-task-run="return-failed"]')).not.toBeNull();
  });

  it('агент работает: имя, поставщик и строка состояния', () => {
    const task = makeTask(1, { column: 'in-progress', taken: 'w-01/s-01' });
    show(task, [run(task, { agent: { stem: 'developer', name: 'Developer', color: 'slate', mode: 'session' } })]);
    expect(text()).toContain('Developer · Claude');
    expect(document.querySelector('[data-task-run="running"]')).not.toBeNull();
  });

  it('запуск идёт, а сессия простаивает — одна строка; долгий запуск — в днях и часах', () => {
    const task = makeTask(1, { column: 'in-progress', taken: 'w-01/s-01' });
    const agent = { stem: 'developer', name: 'Developer', color: 'slate', mode: 'session' } as const;
    useActivityStore.setState({ byRef: activityMap([makeActivity({ projectPath: FLOW_PROJECT, workId: 'w-01', sessionId: 's-01' }, 'idle')]) });
    show(task, [run(task, { agent })]);
    expect(text()).toContain(S.flow.idleRun);
    expect(text()).not.toContain('S01 Executor');
    cleanup();
    useActivityStore.setState({ byRef: {} });
    show(task, [run(task, { agent, startAt: new Date(Date.now() - (5 * 86_400 + 10 * 3600 + 60) * 1000).toISOString() })]);
    expect(text()).toContain(S.board.dispatch.agentElapsed(5 * 86_400 + 10 * 3600));
    expect(text(), text()).toContain('5 d 10 h');
  });

  it('Review: отчёт, Accept и Return с замечанием; черновик переживает уход из разметки', async () => {
    const fixture = makeFlowFixture(14);
    const task = fixture.tasks.find(row => row.column === 'review')!;
    const first = show(task);
    expect(text()).toContain('Fixture result');
    fireEvent.click(button('accept')!);
    expect(actions.onAccept).toHaveBeenCalledWith(task);
    fireEvent.click(button('return')!);
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: ' fix it ' } });
    first.unmount();
    show(task);
    expect((screen.getByLabelText(S.board.returnNote) as HTMLTextAreaElement).value).toBe(' fix it ');
    await act(async () => { fireEvent.click(button('return-send')!); });
    expect(actions.onReturn).toHaveBeenCalledWith(task, 'fix it');
    expect(screen.queryByLabelText(S.board.returnNote)).toBeNull();
  });

  it('сбор изменений у own — без кнопок приёмки; после него только Accept', () => {
    const task = makeTask(1, { column: 'review', taken: 'w-01/s-01', execution: { ...makeTask(1).execution, submitted: true } });
    show(task, [run(task, { state: 'capturing', agent: own })]);
    expect(button('accept')).toBeNull();
    expect(button('return')).toBeNull();
    cleanup();
    show(task, [run(task, { state: 'done', agent: own, branch: 'agent/fixture-1', filesChanged: 3 })]);
    expect(button('accept')).not.toBeNull();
    expect(button('return')).toBeNull();
    expect(text()).toContain('agent/fixture-1');
  });

  it('правило Review не сработало', () => {
    const task = makeTask(1, { column: 'review', taken: 'w-01/s-01' });
    show(task, [run(task, { trigger: 'rule:review', state: 'failed', reason: 'start-failed', detail: 'Reviewer did not start', createdAt: '2026-12-21T00:00:00.000Z' })]);
    expect(document.querySelector('[data-task-review-failed]')!.textContent).toContain('Reviewer did not start');
  });

  it('правка названия при открытом замечании не стирает ни замечание, ни отчёт', () => {
    const task = makeFlowFixture(14).tasks.find(row => row.column === 'review')!;
    const view = show(task);
    fireEvent.click(button('return')!);
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: 'half written' } });
    view.rerender(<TaskCard bridge={bridge as never} projectPath={FLOW_PROJECT} today={TODAY} actions={actions}
      task={{ ...task, title: 'Renamed', version: 2, updatedAt: '2026-12-25T12:00:00.000Z' }} />);
    expect((screen.getByLabelText(S.board.returnNote) as HTMLTextAreaElement).value).toBe('half written');
    expect(text()).toContain('Fixture result');
    fireEvent.click(button('return-cancel')!);
    expect(document.activeElement).toBe(button('return'));
  });

  it('без времени сдачи нет ни даты, ни отчёта: updatedAt её не заменяет', () => {
    const task = makeTask(1, { column: 'review', taken: 'w-01/s-01' });
    show(task);
    expect(text()).not.toContain(S.board.reported('').trim());
    expect(text()).not.toContain(S.board.reviewResult.noReport);
    expect(button('accept')).not.toBeNull();
  });

  it('отказ возврата оставляет замечание; Esc закрывает его и возвращает фокус на Return', async () => {
    const task = makeFlowFixture(14).tasks.find(row => row.column === 'review')!;
    const onReturn = vi.fn(async () => false);
    show(task, [], { actions: { onReturn } });
    fireEvent.click(button('return')!);
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: 'keep me' } });
    await act(async () => { fireEvent.click(button('return-send')!); });
    expect(onReturn).toHaveBeenCalledWith(task, 'keep me');
    expect((screen.getByLabelText(S.board.returnNote) as HTMLTextAreaElement).value).toBe('keep me');
    fireEvent.keyDown(screen.getByLabelText(S.board.returnNote), { key: 'Escape' });
    expect(screen.queryByLabelText(S.board.returnNote)).toBeNull();
    expect(document.activeElement).toBe(button('return'));
  });

  it('Done: дата закрытия; правило колонки — в меню backlog', () => {
    show(makeTask(1, { column: 'done', closed: { at: '2026-12-22T10:00:00.000Z', kind: 'manual' } }));
    expect(text()).toContain(S.board.doneOn(dayText('2026-12-22')));
    cleanup();
    show(makeTask(1), [], { rule: 'Developer' });
    expect(menu()).toEqual(['status', 'start-rule']);
  });

  it('правая кнопка открывает то же меню; срок, отправка, назначение и удаление — в нём', () => {
    const onDue = vi.fn();
    const onDelete = vi.fn();
    show(makeTask(1), [], { actions: { onDue, onDelete, onSend: vi.fn(), onAssign: vi.fn() } });
    fireEvent.contextMenu(document.querySelector('[data-task]')!);
    const ids = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.getAttribute('data-card-action'));
    expect(ids).toEqual(['due', 'send', 'assign', 'delete']);
    fireEvent.keyDown(document.querySelector('[data-card-action="due"]')!, { key: 'ArrowRight' });
    fireEvent.click(document.querySelector('[data-due="today"]')!);
    expect(onDue).toHaveBeenCalledWith(expect.objectContaining({ number: 'b-001' }), localDay());
  });

  it('в Review без исполнителя так и сказано; Return возвращает в Backlog, отчёта «от сейчас» нет', () => {
    show(makeTask(1, { column: 'review' }));
    expect(text()).toContain(S.flow.movedByHand);
    expect(text()).not.toContain(S.board.reviewResult.noTarget);
    fireEvent.click(button('return')!);
    expect(actions.onMove).toHaveBeenCalledWith(expect.objectContaining({ number: 'b-001' }), 'backlog');
    expect(button('accept')).not.toBeNull();
  });

  it('сданная задача ждёт человека, даже пока запуск ещё числится идущим; в Done слова о работе нет', () => {
    const task = makeTask(1, { column: 'review', taken: 'w-01/s-01', submittedAt: '2026-12-26T09:00:00.000Z', execution: { ...makeTask(1).execution, submitted: true } });
    show(task, [run(task, { agent: { stem: 'developer', name: 'Developer', color: 'slate', mode: 'session' } })]);
    expect(document.querySelector('[data-task-run]')!.textContent).toBe(S.flow.handedIn);
    cleanup();
    const done = makeTask(1, { column: 'done', closed: { at: '2026-12-26T09:00:00.000Z', kind: 'manual' } });
    show(done, [run(done, { agent: { stem: 'developer', name: 'Developer', color: 'slate', mode: 'session' } })]);
    expect(document.querySelector('[data-task-run]')).toBeNull();
  });

  it('раздел Markdown на карточке не показан', () => {
    show(makeTask(1, { section: 'Backlog' }));
    expect(text()).not.toContain('Backlog');
  });

  it('отказ поставщика: фраза, его текст целиком и «Try again»', () => {
    const task = makeTask(1, { column: 'in-progress', taken: 'w-01/s-01' });
    const refused = run(task, { state: 'needs-you', reason: 'vendor-error', detail: 'API Error 529\nOverloaded' });
    show(task, [refused]);
    expect(text()).toContain(S.flow.vendorError);
    // Первая строка — в заголовке раскрытия, ниже только остальное: дважды она не показывается.
    expect(document.querySelector('[data-task-run="vendor-error"] details summary')!.textContent).toBe('API Error 529');
    expect(document.querySelector('[data-task-run="vendor-error"] details p')!.textContent).toBe('Overloaded');
    fireEvent.click(button('dispatch-try-again')!);
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.retry', { rowId: refused.id });
  });

  it('щелчок в любом месте карточки открывает задачу; свои кнопки и выделение — нет', () => {
    const onOpen = vi.fn();
    const task = makeTask(1, { column: 'review' });
    show(task, [], { actions: { ...actions, onOpen } });
    const article = document.querySelector<HTMLElement>('article[data-task]')!;
    fireEvent.click(button('accept')!);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(article);
    expect(onOpen).toHaveBeenCalledTimes(1);
    const range = document.createRange();
    range.selectNodeContents(article);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.getSelection()!.isCollapsed).toBe(false);
    fireEvent.click(article);
    window.getSelection()!.removeAllRanges();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(article.getAttribute('role')).toBeNull();
  });

  it('без действий вызывающего нет ни кнопок, ни меню', () => {
    show(makeTask(1, { column: 'review', taken: 'w-01/s-01' }), [], { actions: {} });
    expect(button('accept')).toBeNull();
    expect(button('return')).toBeNull();
    expect(document.querySelector(`[title="${S.board.cardMenu}"]`)).toBeNull();
  });
});

describe('дополнения карточки (6.4б)', () => {
  it('метки по именам, прогресс подзадач и «Blocked by», пока задача не закрыта', () => {
    useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, []]]) });
    const task = makeTask(1, { labelIds: ['l1'], items: { done: 2, total: 5 }, blockedBy: ['b-002'] });
    const card = (next: FlowTask): JSX.Element => (
      <LabelsContext.Provider value={[{ id: 'l1', name: 'Bug', color: 'teal', version: 1 }]}>
        <TaskCard bridge={bridge as never} projectPath={FLOW_PROJECT} task={next} today={TODAY} />
      </LabelsContext.Provider>
    );
    const view = render(card(task));
    expect(document.querySelector('[data-label="Bug"]')).not.toBeNull();
    expect(document.querySelector('[data-task-progress]')?.textContent).toBe(S.flow.extras.progress(2, 5));
    expect(document.querySelector('[data-task-blocked]')?.textContent).toBe(S.flow.extras.blockedBy('b-002'));
    view.rerender(card({ ...task, column: 'done' }));
    expect(document.querySelector('[data-task-blocked]')).toBeNull();
  });
});

describe('карточка команды (7.10а)', () => {
  const flow = { runId: 'run-1', state: 'waiting' as const, round: 2, stage: 'test' as const, waitReason: 'question' as const, queue: null, branchSha: null };
  const execution = { owner: { runId: 'run-1', ref: null, exclusive: true }, submitted: false, unaccepted: true, analysis: false as const };
  const line = (): string => document.querySelector('[data-task-flow]')!.textContent!;

  it('этап, круг и причина ожидания одной строкой; место в очереди; предложение до Start', () => {
    show(makeTask(1, { column: 'in-progress', execution: { ...execution, flow } }));
    expect(line()).toBe(`${S.flow.team.stageName.test} · ${S.flow.team.round(2)} · ${S.flow.team.waitsYou(S.flow.team.reason.question)}`);
    cleanup();
    show(makeTask(1, { column: 'in-progress', execution: { ...execution, flow: { ...flow, state: 'working', stage: 'develop', waitReason: null, queue: 2 } } }));
    expect(line()).toBe(`${S.flow.team.stageName.develop} · ${S.flow.team.round(2)} · ${S.flow.team.place(2)}`);
    cleanup();
    show(makeTask(1, { execution: { ...execution, owner: null, proposal: { state: 'ready', version: 1 } } }));
    expect(line()).toBe(S.flow.team.ready);
    cleanup();
    // Разбор стоит на экране запуска или на лимите: карточка не пишет, что команда читает задачу.
    show(makeTask(1, { execution: { ...execution, owner: null, proposal: { state: 'parsing', version: 1, reason: 'permission' } } }));
    expect(line()).toBe(S.flow.team.waitsYou(S.flow.team.reason.permission));
    cleanup();
    show(makeTask(1, { column: 'in-progress', execution: { ...execution, flow: { ...flow, waitReason: 'limit' } } }));
    expect(line()).toContain(S.flow.team.waitsLimit);
    cleanup();
    // Принятый запуск оставляет предложение у хоста: готовая карточка про него молчит.
    show(makeTask(1, { column: 'done', execution: { ...execution, owner: null, unaccepted: false, flow: { ...flow, state: 'released', waitReason: null }, proposal: { state: 'ready', version: 1 } } }));
    expect(document.querySelector('[data-task-flow]')).toBeNull();
  });

  it('выводы анализа на карточке читают и закрывают: Accept и Return нет', () => {
    show(makeTask(1, { column: 'review', execution: { ...execution, analysis: true, submitted: true, flow: { ...flow, state: 'review', stage: null, waitReason: null } } }), [], { actions: { ...actions, onOpen: vi.fn() } });
    expect(line()).toContain(S.flow.team.findings.ready);
    const shown = [...document.querySelectorAll('[data-card-action]')].map(item => item.getAttribute('data-card-action'));
    expect(shown).toEqual(['read', 'close']);
  });

  it('в Review у карточки команды есть Accept и Return, хотя сессии-получателя нет', () => {
    show(makeTask(1, { column: 'review', execution: { ...execution, submitted: true, flow: { ...flow, state: 'review', waitReason: null, branchSha: 'abc' } } }));
    expect(button('accept')).not.toBeNull();
    fireEvent.click(button('return')!);
    expect(document.querySelector('textarea')).not.toBeNull();
  });
});
