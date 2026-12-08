import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchAction, useDispatchStore } from './dispatch-store.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));

afterEach(() => useDispatchStore.setState({ supported: false, rows: new Map() }));

describe('useDispatchStore', () => {
  it('refresh кладёт записи проекта; запоздавший ответ отбрасывается', async () => {
    let first!: (value: unknown[]) => void;
    const call = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
      .mockResolvedValueOnce([{ id: 'new' }]);
    const bridge = { call, on: vi.fn() } as never;
    const old = useDispatchStore.getState().refresh(bridge, '/p');
    await useDispatchStore.getState().refresh(bridge, '/p');
    first([{ id: 'old' }]);
    await old;
    expect(useDispatchStore.getState().rows.get('/p')).toEqual([{ id: 'new' }]);
  });
  it('ошибка чтения оставляет прежние записи', async () => {
    useDispatchStore.setState({ rows: new Map([['/p', [{ id: 'keep' } as never]]]) });
    await useDispatchStore.getState().refresh({ call: vi.fn().mockRejectedValue(new Error('x')), on: vi.fn() } as never, '/p');
    expect(useDispatchStore.getState().rows.get('/p')).toEqual([{ id: 'keep' }]);
  });
  it('строки лежат под путём, которым спросили, а не под cardProjectPath записи', async () => {
    const bridge = { call: vi.fn().mockResolvedValue([{ id: 'bd1', cardProjectPath: '/canonical/main' }]), on: vi.fn() } as never;
    await useDispatchStore.getState().refresh(bridge, '/sidebar/worktree');
    expect([...useDispatchStore.getState().rows.keys()]).toEqual(['/sidebar/worktree']);
  });
  it('dispatchAction перечитывает путь карточки в сайдбаре, а не путь записи', async () => {
    const call = vi.fn().mockImplementation(async (method: string) => (method === 'board.dispatch.list' ? [] : { id: 'bd1' }));
    await dispatchAction({ call, on: vi.fn() } as never, 'board.dispatch.cancel', { id: 'bd1', cardProjectPath: '/canonical/main' } as never, '/sidebar/worktree');
    expect(call).toHaveBeenCalledWith('board.dispatch.cancel', { rowId: 'bd1' });
    expect(call).toHaveBeenCalledWith('board.dispatch.list', { projectPath: '/sidebar/worktree' });
    expect(call).not.toHaveBeenCalledWith('board.dispatch.list', { projectPath: '/canonical/main' });
  });
});
