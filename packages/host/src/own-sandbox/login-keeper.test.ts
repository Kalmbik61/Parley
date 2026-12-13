/** Хранитель короткого входа (задача 12.8): одно обновление на вход, пауза после неудачи, раздача всем запускам. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OwnLoginError } from '@parley/core';
import { createLoginKeeper, type HeldLogin, type LoginKeeper, type LoginSource } from './login-keeper.js';

const THRESHOLD = 450_000;

/** Подставной вход: `renew` меняет токен, если `works`. */
function fakeSource(options: { left: number; works?: boolean; delayMs?: number; key?: string }) {
  let n = 1;
  let expiresAt = Date.now() + options.left;
  const state = { works: options.works ?? true, empty: false, renewals: 0, running: 0, most: 0, reads: 0 };
  const source: LoginSource = {
    key: options.key ?? 'stub',
    async read(): Promise<HeldLogin> {
      state.reads += 1;
      if (state.empty) throw new OwnLoginError('missing', 'signed out');
      return { text: `token-${n}`, expiresAt, renewAt: expiresAt - THRESHOLD, secrets: [] };
    },
    async renew() {
      state.renewals += 1;
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 1_000));
      state.running -= 1;
      if (!state.works) return;
      n += 1;
      expiresAt = Date.now() + 900_000;
    },
  };
  return { source, state };
}
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('короткий вход держит хост', () => {
  let keeper: LoginKeeper;
  afterEach(() => { keeper.stop(); vi.useRealTimers(); vi.clearAllMocks(); });
  const make = () => { vi.useFakeTimers(); keeper = createLoginKeeper({ log, pollMs: 1_000, backoffMs: [30_000, 120_000], waitMs: 60_000 }); };

  it('свежий вход — без обновления; без живых запусков — ни чтения, ни обновлений', async () => {
    make();
    const { source, state } = fakeSource({ left: 900_000 });
    expect((await keeper.ensure(source)).text).toBe('token-1');
    const reads = state.reads;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state).toMatchObject({ renewals: 0, reads });
  });

  it('двадцать запусков разом на истёкшем входе — одно обновление, токен у всех новый', async () => {
    make();
    const { source, state } = fakeSource({ left: 0 });
    const all = Promise.all(Array.from({ length: 20 }, () => keeper.hold(source, async () => {})));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await all).map(held => held.login.text)).toEqual(Array.from({ length: 20 }, () => 'token-2'));
    expect(state).toMatchObject({ renewals: 1, most: 1 });
  });

  it('по ходу запусков: обновление одно, новый токен получает каждый; после release — тишина', async () => {
    make();
    const { source, state } = fakeSource({ left: THRESHOLD + 5_000 });
    const got: string[][] = [[], []];
    const held = await Promise.all(got.map(list => keeper.hold(source, async login => { list.push(login.text); })));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual([['token-2'], ['token-2']]);
    expect(state).toMatchObject({ renewals: 1, most: 1 });
    held[0]!.release();
    await vi.advanceTimersByTimeAsync(THRESHOLD + 10_000);
    expect(got).toEqual([['token-2'], ['token-2', 'token-3']]);
    held[1]!.release();
    const { reads, renewals } = { ...state };
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state).toMatchObject({ reads, renewals });
  });

  it('неудача: запуск доживает, попытки реже и реже, а не циклом; новый запуск в паузе — отказ без вызова CLI', async () => {
    make();
    const { source, state } = fakeSource({ left: THRESHOLD + 5_000, works: false });
    const { release } = await keeper.hold(source, async () => {});
    const counts: number[] = [];
    for (const step of [10_000, 30_000, 60_000, 120_000, 120_000]) { await vi.advanceTimersByTimeAsync(step); counts.push(state.renewals); }
    expect(counts).toEqual([1, 2, 3, 4, 5]);
    const { renewals } = { ...state };
    await expect(keeper.ensure(source)).rejects.toMatchObject({ problem: 'expired' });
    expect(state.renewals).toBe(renewals);
    release();
  });

  it('пустой вход — отказ сразу, CLI не зовётся; посреди запуска — одна строка в журнале', async () => {
    make();
    const { source, state } = fakeSource({ left: THRESHOLD + 60_000 });
    await keeper.hold(source, async () => {});
    state.empty = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    await expect(keeper.ensure(source)).rejects.toMatchObject({ problem: 'missing' });
    expect(state.renewals).toBe(0);
  });

  it('обновление зависло: запуск получает отказ по сроку, второе обновление рядом не начинается', async () => {
    make();
    const { source, state } = fakeSource({ left: 0, delayMs: 3_600_000 });
    const waits = expect(keeper.ensure(source)).rejects.toMatchObject({ problem: 'expired' });
    await vi.advanceTimersByTimeAsync(60_000);
    await waits;
    const again = expect(keeper.ensure(source)).rejects.toMatchObject({ problem: 'expired' });
    await vi.advanceTimersByTimeAsync(60_000);
    await again;
    expect(state).toMatchObject({ renewals: 1, most: 1 });
  });

  describe('остановка хоста', () => {
    it('hold ждал чтения входа: отказ, дальше ни чтений, ни раздач, ни обновлений', async () => {
      make();
      const { source, state } = fakeSource({ left: THRESHOLD + 5_000 });
      let open = (): void => {};
      const gate = new Promise<void>(resolve => { open = resolve; });
      const deliver = vi.fn(async () => {});
      const held = keeper.hold({ ...source, read: async () => { await gate; return source.read(); } }, deliver);
      const refused = expect(held).rejects.toThrow('shutting down');
      keeper.stop();
      open();
      await refused;
      const { reads } = { ...state };
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(state).toMatchObject({ reads, renewals: 0 });
      expect(deliver).not.toHaveBeenCalled();
      await expect(keeper.hold(source, deliver)).rejects.toThrow('shutting down');
      await expect(keeper.ensure(source)).rejects.toThrow('shutting down');
      expect(state).toMatchObject({ reads, renewals: 0 });
    });

    it('идущее обновление доходит до конца, а ждавший его запуск получает отказ сразу; нового обновления нет', async () => {
      make();
      const { source, state } = fakeSource({ left: 0, delayMs: 30_000 });
      const refused = expect(keeper.hold(source, async () => {})).rejects.toThrow('shutting down');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state).toMatchObject({ renewals: 1, running: 1 });
      keeper.stop();
      await refused;
      expect(state.running).toBe(1);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(state).toMatchObject({ renewals: 1, running: 0 });
      expect((await source.read()).text).toBe('token-2');
    });

    it('раздача шла в миг остановки: следующему запуску вход уже не отдаётся', async () => {
      make();
      const { source } = fakeSource({ left: THRESHOLD + 2_000 });
      const second = vi.fn(async () => {});
      await keeper.hold(source, async () => { keeper.stop(); });
      await keeper.hold(source, second);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(second).not.toHaveBeenCalled();
    });
  });

  it('токен не дошёл до одного запуска — остальные получили, этому отдаётся снова', async () => {
    make();
    const { source } = fakeSource({ left: THRESHOLD + 2_000 });
    const good: string[] = [];
    let tries = 0;
    await keeper.hold(source, async () => { tries += 1; if (tries === 1) throw new Error('disk'); });
    await keeper.hold(source, async login => { good.push(login.text); });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(good).toEqual(['token-2']);
    expect(tries).toBe(2);
  });
});
