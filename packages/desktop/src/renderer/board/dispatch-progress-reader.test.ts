// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProgressResult, SessionRef } from '@parley/protocol';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { createDispatchProgressReader } from './dispatch-progress-reader.js';

const ref = (n: number): SessionRef => ({ projectPath: '/p', workId: 'w-01', sessionId: `s-${n}` });
const current = { id: '1', at: '2026-12-08T10:00:00.000Z', category: 'read', status: 'running' } as const;
const result: ProgressResult = { revision: 1, availability: 'available', current, recent: [current], truncated: false };
const advance = (ms: number): Promise<void> => vi.advanceTimersByTimeAsync(ms);
function setup() {
  const call = vi.fn<(ref: SessionRef) => Promise<unknown>>().mockResolvedValue(result);
  const reader = createDispatchProgressReader(call);
  const watch = (n: number, stamp: string | null = 'a', priority = 'card' as 'card' | 'panel', generation = 1) => {
    const change = vi.fn();
    const subscription = reader.watch(ref(n), generation, change, priority);
    subscription.update(stamp);
    return { ...subscription, change };
  };
  return { call, watch };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(current.at)); });
afterEach(() => { vi.useRealTimers(); });

describe('читатель feed.progress окна', () => {
  it('видимость и running/активность задают допуск; часы сами не запускают запрос', async () => {
    const { call, watch } = setup();
    const first = watch(1, null);
    const second = watch(2, null);
    await advance(20_000);
    expect(call).not.toHaveBeenCalled();
    first.update('a');
    await advance(0);
    expect(call.mock.calls).toEqual([[ref(1)]]);
    expect(first.change).toHaveBeenLastCalledWith(result);
    first.update('a');
    await advance(20_000);
    expect(call).toHaveBeenCalledTimes(1);
    first.update(null);
    first.update('b');
    second.update('a');
    await advance(250);
    expect(call.mock.calls).toEqual([[ref(1)], [ref(1)], [ref(2)]]);
  });

  it('держит один запрос в полёте даже после скрытия и отбрасывает его ответ', async () => {
    const { call, watch } = setup();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = watch(1);
    const second = watch(2);
    await advance(0);
    first.update(null);
    await advance(15_000);
    expect(call.mock.calls).toEqual([[ref(1)]]);
    finish(result);
    await advance(1);
    expect(first.change).not.toHaveBeenCalledWith(result);
    expect(second.change).toHaveBeenLastCalledWith(result);
  });

  it('читает не больше шести, ставит панель первой и не дублирует сессию', async () => {
    const { call, watch } = setup();
    const cards = Array.from({ length: 7 }, (_, i) => watch(i + 1));
    const panel = watch(7, 'a', 'panel');
    await advance(2000);
    expect(call.mock.calls.map(([target]) => target.sessionId)).toEqual(['s-7', 's-1', 's-2', 's-3', 's-4', 's-5']);
    expect(panel.change).toHaveBeenLastCalledWith(result);
    expect(cards[6]?.change).toHaveBeenLastCalledWith(result);
    expect(cards[5]?.change).not.toHaveBeenCalledWith(result);
    panel.dispose();
    await advance(1000);
    expect(call.mock.calls.at(-1)).toEqual([ref(6)]);
  });

  it('объединяет события сессии до 10 секунд и не начинает больше четырёх чтений в секунду', async () => {
    const { call, watch } = setup();
    const first = watch(1);
    for (let n = 2; n <= 6; n++) watch(n);
    await advance(999);
    expect(call).toHaveBeenCalledTimes(4);
    await advance(1);
    expect(call).toHaveBeenCalledTimes(5);
    first.update('b');
    first.update('c');
    await advance(8999);
    expect(call).toHaveBeenCalledTimes(6);
    await advance(1);
    expect(call.mock.calls.at(-1)).toEqual([ref(1)]);
    await advance(10_000);
    expect(call).toHaveBeenCalledTimes(7);
  });

  it('при отказе по квоте убирает старый шаг, выдерживает retryAfterMs для окна и повторяет чтение', async () => {
    const { call, watch } = setup();
    const first = watch(1);
    const second = watch(2, null);
    await advance(0);
    expect(first.change).toHaveBeenLastCalledWith(result);
    await advance(10_000);
    let reject!: (reason: unknown) => void;
    call.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    first.update('b');
    await advance(0);
    await advance(200);
    second.update('a');
    reject(encodeIpcError({ code: 'conflict', message: 'Delayed', data: { reason: 'island-progress-rate-limit', retryAfterMs: 250 } }));
    await advance(249);
    expect(first.change).toHaveBeenLastCalledWith(null);
    expect(call).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(call.mock.calls.at(-1)).toEqual([ref(2)]);
    await advance(9550);
    expect(call.mock.calls.at(-1)).toEqual([ref(1)]);
    expect(first.change).toHaveBeenLastCalledWith(result);
  });

  it('не показывает шаг при пустом current, недоступном или некорректном ответе', async () => {
    const { call, watch } = setup();
    const first = watch(1);
    await advance(0);
    expect(first.change).toHaveBeenLastCalledWith(result);
    for (const response of [
      { ...result, revision: 2, current: null, recent: [] },
      { ...result, revision: 3, availability: 'unavailable', current: null, recent: [] },
      { ...result, revision: 4, current: { ...current, command: 'private' } },
    ]) {
      call.mockResolvedValueOnce(response);
      first.update(String(response.revision));
      await advance(10_000);
      expect(first.change).toHaveBeenLastCalledWith(response.revision === 4 ? null : response);
    }
  });

  it('переподключение не доставляет старый ответ и не снимает ограничение на сессию', async () => {
    const { call, watch } = setup();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = watch(1);
    await advance(0);
    first.dispose();
    const second = watch(1, 'a', 'card', 2);
    finish(result);
    await advance(9999);
    expect(second.change).not.toHaveBeenCalledWith(result);
    expect(call).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(call).toHaveBeenCalledTimes(2);
    expect(second.change).toHaveBeenLastCalledWith(result);
  });
});
