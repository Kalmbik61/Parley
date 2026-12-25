/** Записи доски Flow: вопрос перед переносом, отказ и конфликт версий, двойное нажатие. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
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
  const bridge = { on: fixture.on.bind(fixture), call: ((method: never, params: never) =>
    (method === 'tasks.move' ? sent(...[params] as unknown as [])
      : method === 'tasks.undoMove' ? undone(...[params] as unknown as []) : fixture.call(method, params))) as FlowBridge['call'] };
  const store = createTaskStore(bridge, FLOW_PROJECT);
  await settle();
  const asked = vi.fn(ask);
  return { store, sent, undone, asked, actions: createTaskActions(bridge, store, { ask: asked, ruleAgent: () => undefined }) };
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

  it('после переноса предлагает отмену и зовёт tasks.undoMove с ключом переноса; после приёмки отмены нет', async () => {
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
