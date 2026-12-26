/** Записи доски Flow: вопрос перед переносом, отказ и конфликт версий, двойное нажатие. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { TaskMethodParams } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { FLOW_PROJECT, createFlowFixtureBridge, makeTask } from '../../../test/fixtures/flow-tasks.js';
import { createTaskActions, type AskMove } from './task-actions.js';
import { createTaskStore, type FlowBridge } from './task-store.js';
import type { FlowTask } from './task-model.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));
beforeEach(() => vi.mocked(toast).mockClear());

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
const submitted = makeTask(1, { column: 'review', execution: { owner: null, submitted: true, unaccepted: true, analysis: false } });

async function setup(task: FlowTask, move: () => Promise<unknown> = async () => ({}), ask: AskMove = async () => ({ note: 'redo' })) {
  const fixture = createFlowFixtureBridge([task]);
  const sent = vi.fn(move);
  const undone = vi.fn(async () => ({}));
  const flowed = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async () => ({}));
  const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: never) =>
    (method === 'tasks.move' ? sent(...[params] as unknown as [])
      : method === 'tasks.undoMove' ? undone(...[params] as unknown as [])
        : String(method).startsWith('tasks.flow.') ? flowed(method, params) : fixture.call(method, params))) as FlowBridge['call'] };
  const store = createTaskStore(bridge, FLOW_PROJECT);
  await settle();
  const asked = vi.fn(ask);
  return { store, sent, undone, flowed, asked, actions: createTaskActions(bridge, store, { ask: asked, ruleAgent: () => undefined }) };
}

describe('createTaskActions', () => {
  it('возврат без исполнителя говорит, что замечание никому не уйдёт, и шлёт его вместе с requires', async () => {
    const { actions, sent, asked } = await setup(submitted);
    expect(await actions.move(submitted, 'in-progress')).toBe(true);
    expect(asked.mock.calls[0]![0].text).toContain(S.flow.noRecipient);
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ toColumn: 'in-progress', requires: ['return-note'], note: 'redo' }));
  });

  it('перенос называет назначение, которое было на карточке', async () => {
    const taken = makeTask(1, { column: 'in-progress', execution: { owner: { runId: 'run-1', ref: 'w-01/s-01', exclusive: true }, submitted: false, unaccepted: false, analysis: false } });
    const { actions, sent } = await setup(taken);
    expect(await actions.move(taken, 'backlog')).toBe(true);
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ run: { id: 'run-1', owner: 'w-01/s-01' } }));
  });

  it('после переноса предлагает отмену и зовёт tasks.undoMove с ключом переноса; после приёмки — тоже, а после возврата отмены нет', async () => {
    const task = makeTask(1);
    const { actions, sent, undone } = await setup(task);
    await actions.move(task, 'done');
    const [message, options] = vi.mocked(toast).mock.lastCall as unknown as [string, { action: { label: string; onClick(): void } }];
    expect([message, options.action.label]).toEqual([S.flow.movedTo(S.board.columns.done), S.flow.undo]);
    options.action.onClick();
    await settle();
    const move = sent.mock.lastCall as unknown as [{ commandId: string }];
    expect(undone).toHaveBeenCalledWith(expect.objectContaining({ moveCommandId: move[0].commandId }));
    vi.mocked(toast).mockClear();
    const accept = await setup(submitted);
    await accept.actions.move(submitted, 'done', { confirmed: true });
    (vi.mocked(toast).mock.lastCall as unknown as [string, typeof options])[1].action.onClick();
    await settle();
    expect(accept.undone).toHaveBeenCalledWith(expect.objectContaining({ moveCommandId: (accept.sent.mock.lastCall as unknown as [{ commandId: string }])[0].commandId }));
    vi.mocked(toast).mockClear();
    await (await setup(submitted)).actions.move(submitted, 'in-progress');
    expect(toast).not.toHaveBeenCalled();
  });

  it('отказ в вопросе ничего не пишет; Accept на карточке не переспрашивает', async () => {
    const { actions, sent, asked } = await setup(submitted, undefined, async () => null);
    expect(await actions.move(submitted, 'done')).toBe(false);
    expect(sent).not.toHaveBeenCalled();
    expect(await actions.move(submitted, 'done', { confirmed: true })).toBe(true);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ requires: ['accept'] }));
  });

  it('переносы подряд: второй уходит после первого и уже с новой версией порядка', async () => {
    const [a, b] = [makeTask(1), makeTask(2)];
    const fixture = createFlowFixtureBridge([a, b]);
    let version = 0;
    const sent: number[] = [];
    const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: { orderVersion?: number }) => {
      if (method === 'tasks.move') { sent.push(params.orderVersion!); version += 1; return Promise.resolve({}); }
      return fixture.call(method, params as never).then(result => (method === 'tasks.list'
        ? { ...result, orderVersions: { backlog: 0, 'in-progress': 0, review: 0, done: version } } : result));
    }) as unknown as FlowBridge['call'] };
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    const actions = createTaskActions(bridge, store, { ask: async () => null, ruleAgent: () => undefined });
    expect(await Promise.all([actions.move(a, 'done'), actions.move(b, 'done')])).toEqual([true, true]);
    expect(sent).toEqual([0, 1]);
  });

  it('конфликт версий: причина показана, список перечитан, повтора нет; второе нажатие не уходит', async () => {
    const task = makeTask(1);
    const { actions, sent, store } = await setup(task, async () => { throw { code: 'conflict', message: 'x', data: { code: 'task-conflict' } }; });
    const [first, second] = await Promise.all([actions.move(task, 'done'), actions.move(task, 'done')]);
    expect([first, second]).toEqual([false, false]);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(S.flow.panel.conflict);
    await settle();
    expect(store.getState().tasks[0]!.column).toBe('backlog');
  });
});

describe('действия с набором', () => {
  const submitted2 = makeTask(2, { column: 'review', execution: { owner: null, submitted: true, unaccepted: true, analysis: false } });
  const many = Array.from({ length: 200 }, (_, index) => makeTask(index + 1));

  async function bulkSetup(tasks: FlowTask[], answer: (params: TaskMethodParams<'tasks.bulk'>) => Promise<unknown>, ask: AskMove = async () => ({ note: '' })) {
    const fixture = createFlowFixtureBridge(tasks);
    const sent = vi.fn(answer);
    const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: never) =>
      (method === 'tasks.bulk' || method === 'tasks.undoBulk' ? sent(params) : fixture.call(method, params))) as FlowBridge['call'] };
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await vi.waitFor(() => expect(store.getState().tasks).toHaveLength(tasks.length));
    const asked = vi.fn(ask);
    return { sent, asked, actions: createTaskActions(bridge, store, { ask: asked, ruleAgent: () => undefined }) };
  }

  it('200 задач уходят одной командой; конфликт у одной называет её, и ничего не повторяется само', async () => {
    const { actions, sent } = await bulkSetup(many, async () => { throw { code: 'conflict', message: 'x', data: { code: 'task-conflict', number: 'b-137' } }; });
    expect(await actions.bulkPatch(many.map(task => task.id), { priority: 'high' })).toBe(false);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0].tasks).toHaveLength(200);
    expect(toast).toHaveBeenCalledWith(S.flow.bulk.refused('b-137'));
  });

  it('отмене некуда вернуть удалённое: причину называет хост', async () => {
    const { actions } = await bulkSetup(many.slice(0, 1), async () => { throw { code: 'conflict', message: 'the goal was deleted', data: { code: 'task-conflict', number: 'b-001', gone: 'goal' } }; });
    await actions.bulkPatch([many[0]!.id], { priority: 'high' });
    expect(toast).toHaveBeenLastCalledWith('the goal was deleted');
  });

  it('потерянный ответ: повтор по кнопке уходит с тем же ключом', async () => {
    let calls = 0;
    const { actions, sent } = await bulkSetup(many.slice(0, 2), async () => { if (++calls === 1) throw new Error('socket closed'); return {}; });
    await actions.bulkPatch(many.slice(0, 2).map(task => task.id), { dueDate: null });
    const [message, options] = vi.mocked(toast).mock.lastCall as unknown as [string, { action: { onClick(): void } }];
    expect(message).toBe(S.flow.bulk.lost);
    options.action.onClick();
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    expect(sent.mock.calls[1]![0]).toBe(sent.mock.calls[0]![0]);
  });

  it('правка меток предлагает отмену тем же ключом команды, правка приоритета — нет', async () => {
    const { actions, sent } = await bulkSetup(many.slice(0, 2), async () => ({}));
    const ids = many.slice(0, 2).map(task => task.id);
    vi.mocked(toast).mockClear();
    await actions.bulkPatch(ids, { priority: 'high' });
    expect(toast).not.toHaveBeenCalled();
    await actions.bulkPatch(ids, { addLabelIds: ['l1'] });
    const [message, options] = vi.mocked(toast).mock.lastCall as unknown as [string, { action: { onClick(): void } }];
    expect(message).toBe(S.flow.bulk.relabelled);
    options.action.onClick();
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(3));
    expect(sent.mock.calls[2]![0]).toMatchObject({ moveCommandId: (sent.mock.calls[1]![0] as { commandId: string }).commandId });
  });

  it('задача, о которой надо спросить, отменяет перенос набора и предлагает снять с неё выбор', async () => {
    const { actions, sent, asked } = await bulkSetup([many[0]!, submitted2], async () => ({}));
    expect(await actions.bulkMove([many[0]!.id, submitted2.id], 'done')).toEqual([submitted2.id]);
    expect(asked.mock.calls[0]![0].text).toBe(S.flow.bulk.single(submitted2.number));
    expect(sent).not.toHaveBeenCalled();
  });

  it('перенос с правилом называет число запусков; отказ ничего не шлёт', async () => {
    const fixture = createFlowFixtureBridge(many.slice(0, 3));
    const sent = vi.fn();
    const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: never) =>
      (method === 'tasks.bulk' || method === 'tasks.undoBulk' ? sent(params) : fixture.call(method, params))) as FlowBridge['call'] };
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    const asked = vi.fn<AskMove>(async () => null);
    const actions = createTaskActions(bridge, store, { ask: asked, ruleAgent: () => 'Developer' });
    await actions.bulkMove(many.slice(0, 3).map(task => task.id), 'in-progress');
    expect(asked.mock.calls[0]![0].text).toBe(S.flow.bulk.runs(3));
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('перенос задачи, у которой назначен запуск', () => {
  it('спрашивает об отмене запуска: отказ ничего не меняет, согласие отправляет отмену той же командой, что и перенос', async () => {
    const task = makeTask(1);
    const fixture = createFlowFixtureBridge([task]);
    const moves: unknown[] = [];
    const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: never) =>
      (method === 'tasks.move' ? Promise.resolve(moves.push(params)) : fixture.call(method, params))) as FlowBridge['call'] };
    const store = createTaskStore(bridge, FLOW_PROJECT);
    await settle();
    let agree = false;
    const asked = vi.fn<AskMove>(async () => (agree ? { note: '' } : null));
    const actions = createTaskActions(bridge, store, { ask: asked, ruleAgent: () => undefined, scheduled: () => 'bd7' });
    expect(await actions.move(task, 'done')).toBe(false);
    expect(asked.mock.calls[0]![0].text).toContain(S.flow.cancelStart);
    expect(moves).toEqual([]);
    agree = true;
    expect(await actions.move(task, 'done')).toBe(true);
    expect(moves).toEqual([expect.objectContaining({ toColumn: 'done', cancelStart: 'bd7' })]);
    expect(await actions.bulkMove([task.id], 'done')).toEqual([task.id]);
  });
});

describe('карточка команды (7.10а): строки таблицы §8.3', () => {
  const flow = { runId: 'run-1', state: 'working' as const, round: 1, stage: 'develop' as const, waitReason: null, queue: null, branchSha: null };
  const working = makeTask(1, { column: 'in-progress', execution: {
    owner: { runId: 'run-1', ref: null, exclusive: true }, submitted: false, unaccepted: true, analysis: false, flow } });
  const inReview = makeTask(1, { column: 'review', execution: {
    owner: { runId: 'run-1', ref: null, exclusive: true }, submitted: true, unaccepted: true, analysis: false, flow: { ...flow, state: 'review', branchSha: 'abc' } } });
  const accepted = makeTask(1, { column: 'done', execution: {
    owner: null, submitted: true, unaccepted: false, analysis: false, flow: { ...flow, state: 'released', branchSha: 'abc' } } });
  const ready = makeTask(1, { execution: { owner: null, submitted: false, unaccepted: false, analysis: false, proposal: { state: 'ready', version: 3 } } });
  const seen = { runId: 'run-1', codeSha: 'abc', criteriaVersion: inReview.criteriaVersion };

  it('после Stop перенос в In progress спрашивает, начинать ли без сделанного; отказ ничего не шлёт', async () => {
    const stopped = { ...ready, execution: { ...ready.execution, stopped: { runId: 'run-1' } } };
    const { actions, flowed, asked } = await setup(stopped, undefined, async () => null);
    expect(await actions.move(stopped, 'in-progress', { confirmed: true })).toBe(false);
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ text: S.flow.proposal.startOverAsk }));
    expect(flowed).not.toHaveBeenCalled();
  });

  it.each([
    ['Backlog → In progress, ждёт Start', ready, 'in-progress', 'tasks.flow.start', { version: ready.version, proposalVersion: 3 }],
    ['из работы в Backlog', working, 'backlog', 'tasks.flow.stop', { runId: 'run-1', to: 'backlog' }],
    ['из работы в Done', working, 'done', 'tasks.flow.stop', { runId: 'run-1', to: 'done' }],
    ['из Review в Done', inReview, 'done', 'tasks.flow.accept', seen],
    ['из Review в Backlog', inReview, 'backlog', 'tasks.flow.stop', { runId: 'run-1', to: 'backlog' }],
    ['из Review в In progress', inReview, 'in-progress', 'tasks.flow.return', { ...seen, column: 'review', remark: 'redo' }],
    ['из Done в In progress', accepted, 'in-progress', 'tasks.flow.return', { ...seen, column: 'done', remark: 'redo' }],
  ] as const)('%s', async (_row, task, to, method, params) => {
    const { actions, flowed, sent, asked } = await setup(task);
    expect(await actions.move(task, to)).toBe(true);
    expect(flowed).toHaveBeenCalledWith(method, expect.objectContaining({ taskId: task.id, ...params }));
    expect(sent).not.toHaveBeenCalled();
    // О непринятом и потерянном человека спрашивают до записи.
    if (method !== 'tasks.flow.start') expect(asked).toHaveBeenCalled();
    // Отменить можно только приёмку.
    expect(toast).toHaveBeenCalledTimes(method === 'tasks.flow.accept' ? 1 : 0);
  });

  describe('анализ (7.9б)', () => {
    const execution = { submitted: true, analysis: true, route: 'analysis' as const };
    const found = makeTask(1, { column: 'review', execution: { ...execution, unaccepted: true, owner: { runId: 'run-1', ref: null, exclusive: true }, flow: { ...flow, state: 'review', stage: null } } });
    const read = makeTask(1, { column: 'done', execution: { ...execution, unaccepted: false, owner: null, flow: { ...flow, state: 'released', stage: null } } });
    const findings = { attemptId: 'attempt-5', answer: 'A', options: [{ title: 'One', text: 'x' }, { title: 'Two', text: 'y' }], disagreements: [], unknown: [] };

    it('«Close as read» идёт своей командой и без вопроса, в Backlog — остановкой с вопросом; набором анализ не переносят', async () => {
      const { actions, flowed, asked } = await setup(found);
      expect(await actions.move(found, 'done')).toBe(true);
      expect(asked).not.toHaveBeenCalled();
      expect(flowed).toHaveBeenLastCalledWith('tasks.flow.closeFindings', expect.objectContaining({ taskId: found.id, version: found.version, runId: 'run-1' }));
      expect(await actions.bulkMove([found.id], 'done')).toEqual([found.id]);
      expect(await actions.move(found, 'backlog')).toBe(true);
      expect(flowed).toHaveBeenLastCalledWith('tasks.flow.stop', expect.objectContaining({ to: 'backlog' }));
    });

    it.each([[found, 'review'], [read, 'done']] as const)('перенос в In progress спрашивает вариант и отдаёт его команде: %#', async (task, column) => {
      const { actions, flowed, asked, sent } = await setup(task, undefined, async () => ({ note: 'Today', option: 1 }));
      flowed.mockResolvedValueOnce({ discussion: { runId: 'run-1', findings } });
      expect(await actions.move(task, 'in-progress')).toBe(true);
      expect(asked.mock.calls[0]![0]).toMatchObject({ options: findings.options, note: false });
      expect(flowed).toHaveBeenLastCalledWith('tasks.flow.implement', expect.objectContaining({ runId: 'run-1', column, attemptId: 'attempt-5', option: 1, note: 'Today' }));
      expect(sent).not.toHaveBeenCalled();
    });

    it('передумал или выводы уже другие — ничего не отправлено', async () => {
      const { actions, flowed } = await setup(found, undefined, async () => null);
      flowed.mockResolvedValueOnce({ discussion: { runId: 'run-1', findings } });
      expect(await actions.move(found, 'in-progress')).toBe(false);
      flowed.mockResolvedValueOnce({ discussion: { runId: 'run-2', findings } });
      expect(await actions.move(found, 'in-progress')).toBe(false);
      expect(flowed.mock.calls.map(([method]) => method)).toEqual(['tasks.flow.get', 'tasks.flow.get']);
    });
  });

  it('из Done в Backlog — обычный перенос; вручную в Review нельзя; отказ хоста показан его словами', async () => {
    const done = await setup(accepted);
    expect(await done.actions.move(accepted, 'backlog')).toBe(true);
    expect(done.sent).toHaveBeenCalled();
    expect(done.flowed).not.toHaveBeenCalled();
    const work = await setup(working);
    expect(await work.actions.move(working, 'review')).toBe(false);
    expect(work.flowed).not.toHaveBeenCalled();
    work.flowed.mockRejectedValueOnce(encodeIpcError({ code: 'conflict', message: 'No engine', data: { code: 'flow-unavailable' } }));
    expect(await work.actions.move(working, 'backlog')).toBe(false);
    expect(vi.mocked(toast).mock.lastCall![0]).toBe('No engine');
  });
});
