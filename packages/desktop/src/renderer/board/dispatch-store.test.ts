import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDispatchStore } from './dispatch-store.js';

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
});
