import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuestFrameWindow, GUEST_WINDOW, type GuestFrameWindow } from './guest-window.js';

const KB = 1024;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Отдаёт кадры, пока окно берёт; возвращает их номера. */
function fill(window: GuestFrameWindow, from: number, bytes: number): number[] {
  const sent: number[] = [];
  for (let seq = from; seq < from + 20 && window.fits(bytes); seq++) {
    window.add(seq, bytes, 60_000, () => {});
    sent.push(seq);
  }
  return sent;
}
/** Круг: всё отданное подтверждается через `rtt` мс. */
async function round(window: GuestFrameWindow, from: number, rtt: number, bytes = 90 * KB): Promise<number[]> {
  const sent = fill(window, from, bytes);
  await vi.advanceTimersByTimeAsync(rtt);
  for (const seq of sent) window.ack(seq);
  return sent;
}
/** Круги подряд; сколько кадров окно взяло в каждом. */
async function rounds(window: GuestFrameWindow, count: number, rtt: number, bytes = 90 * KB): Promise<number[]> {
  const sizes: number[] = [];
  for (let i = 0; i < count; i++) sizes.push((await round(window, next(), rtt, bytes)).length);
  return sizes;
}
let seq = 0;
const next = () => (seq += 100);

describe('guest frame window', () => {
  it('starts with one frame and grows by one a round while nothing queues, up to six', async () => {
    const window = createGuestFrameWindow();
    expect(await rounds(window, 9, 150)).toEqual([1, 1, 2, 3, 4, 5, 6, 6, 6]);
  });

  it('keeps its size on a small queue and shrinks by one a round on a large one', async () => {
    const window = createGuestFrameWindow();
    await rounds(window, 8, 150);
    // 30 мс сверх дороги — ни расти, ни сжиматься.
    expect(await rounds(window, 3, 180)).toEqual([6, 6, 6]);
    expect(await rounds(window, 4, 200)).toEqual([6, 6, 5, 4]);
  });

  it('keeps the bytes in flight within 2 × BDP and within 1 MB, and always allows one frame', async () => {
    const window = createGuestFrameWindow();
    await rounds(window, 8, 100, 10 * KB);
    // BDP — 60 КБ: третий кадр по 50 КБ превысил бы 2 × BDP.
    expect(fill(window, next(), 50 * KB)).toHaveLength(2);
    window.clear();
    expect(fill(window, next(), 2 * GUEST_WINDOW.bytes)).toHaveLength(1);
    window.clear();
    // Широкая дорога: четвёртый кадр по 300 КБ превысил бы 1 МБ.
    await rounds(window, 8, 100);
    expect(fill(window, next(), 300 * KB)).toHaveLength(3);
  });

  it('sends nothing new while the oldest frame is 100 ms past the shortest time to ack', async () => {
    const window = createGuestFrameWindow();
    await rounds(window, 5, 200);
    const first = next();
    window.add(first, 10 * KB, 60_000, () => {});
    await vi.advanceTimersByTimeAsync(300);
    expect(window.fits(10 * KB)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(window.fits(10 * KB)).toBe(false);
    window.ack(first);
    expect(window.fits(10 * KB)).toBe(true);
  });

  it('empties before measuring the path again after two seconds without an unqueued ack', async () => {
    const window = createGuestFrameWindow();
    await rounds(window, 5, 150);
    const sent = fill(window, next(), 90 * KB);
    // Дорога удлинилась: короткий замер устаревает, и новые кадры ждут пустого окна.
    await vi.advanceTimersByTimeAsync(GUEST_WINDOW.sampleMs + 1);
    window.ack(sent[1]!);
    expect(window.fits(90 * KB)).toBe(false);
    window.ack(sent.at(-1)!);
    expect(await rounds(window, 1, 600)).toEqual([1]);
    // Одиночный кадр дал новую длину дороги: 600 мс больше не считаются очередью.
    window.add(next(), 10 * KB, 60_000, () => {});
    await vi.advanceTimersByTimeAsync(650);
    expect(window.fits(10 * KB)).toBe(true);
  });

  it('keeps only the rate samples of the last two seconds while one frame at a time is in flight', () => {
    const window = createGuestFrameWindow();
    for (let frame = 1; frame <= 10_000; frame++) {
      window.add(frame, KB, 60_000, () => {});
      vi.advanceTimersByTime(100);
      window.ack(frame);
    }
    expect(window.samples).toBe(GUEST_WINDOW.sampleMs / 100 + 1);
  });

  it('frees the place of a frame whose ack never came, and forgets an unknown ack', () => {
    const window = createGuestFrameWindow();
    const lost = vi.fn();
    window.add(1, KB, 1000, lost);
    expect(window.fits(KB)).toBe(false);
    expect(window.ack(9)).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(lost).toHaveBeenCalledOnce();
    expect(window.fits(KB)).toBe(true);
    expect(window.ack(1)).toBe(false);
  });
});
