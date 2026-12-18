import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuestScreencast, GUEST_CAST } from './guest-screencast.js';

const size = { width: 1280, height: 800 };
const jpeg = (bytes: number, fill: number) => Buffer.alloc(bytes, fill).toString('base64');

/** Две сессии страницы: первая — движения, вторая — чёткого кадра. */
function setup(still = jpeg(1000, 9)) {
  const sessions: Array<{ send: ReturnType<typeof vi.fn>; frame(data: string): void; close: ReturnType<typeof vi.fn> }> = [];
  const openSession = vi.fn(async () => {
    let listener: (params: unknown) => void = () => {};
    const index = sessions.length;
    const frame = (data: string) => listener({ data, sessionId: 1 });
    const send = vi.fn(async (method: string) => {
      // Неподвижная страница: заново запущенный screencast сразу отдаёт кадр.
      if (index % 2 === 1 && method === 'Page.startScreencast') queueMicrotask(() => frame(still));
      return {};
    });
    const close = vi.fn();
    sessions.push({ send, frame, close });
    return { send, onFrame: (next: (params: unknown) => void) => { listener = next; }, close };
  });
  const frames: Buffer[] = [];
  const cast = createGuestScreencast({ inspector: { openSession } });
  const qualities = (index: number) => sessions[index]!.send.mock.calls.filter(c => c[0] === 'Page.startScreencast').map(c => (c[1] as { quality: number }).quality);
  return { cast, sessions, frames, qualities, start: () => cast.start(1, size, bytes => frames.push(bytes)) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('guest screencast', () => {
  it('casts at the guest size and sends a sharp frame after the page rests', async () => {
    const t = setup(); await t.start();
    expect(t.sessions[0]!.send).toHaveBeenCalledWith('Page.startScreencast', { format: 'jpeg', quality: GUEST_CAST.motionQuality, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
    t.sessions[0]!.frame(jpeg(60_000, 1));
    await vi.advanceTimersByTimeAsync(GUEST_CAST.restMs - 1);
    expect(t.frames.map(f => f[0])).toEqual([1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.frames.map(f => f[0])).toEqual([1, 9]);
    expect(t.qualities(1)).toEqual([GUEST_CAST.sharpQuality]);
    expect(t.sessions[1]!.send).toHaveBeenLastCalledWith('Page.stopScreencast');
    await vi.advanceTimersByTimeAsync(GUEST_CAST.ackMs);
    expect(t.sessions[0]!.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 1 });
  });

  it('lowers the quality until a moving frame fits and raises it again for a light page', async () => {
    const t = setup(); await t.start();
    for (let i = 1; i <= 5; i++) { t.sessions[0]!.frame(jpeg(150_000, i)); await vi.advanceTimersByTimeAsync(40); }
    expect(t.qualities(0)).toEqual([50, 40, 30, 20]);
    // Ниже порога качества кадр уходит как есть.
    expect(t.frames.map(f => f[0])).toEqual([4, 5]);
    t.sessions[0]!.frame(jpeg(10_000, 6)); await vi.advanceTimersByTimeAsync(40);
    expect(t.qualities(0).at(-1)).toBe(30);
    expect(t.frames.at(-1)![0]).toBe(6);
  });

  it('skips a sharp frame that a newer motion frame overtook, and refresh takes one at once', async () => {
    const t = setup(); await t.start();
    const taken = t.cast.refresh(1);
    await vi.advanceTimersByTimeAsync(0); await taken;
    expect(t.frames.map(f => f[0])).toEqual([9]);
    t.sessions[0]!.frame(jpeg(60_000, 1));
    const late = t.cast.refresh(1);
    // Снимок уже запущен, а его кадр ещё не пришёл.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    t.sessions[0]!.frame(jpeg(60_000, 2));
    await vi.advanceTimersByTimeAsync(0); await late;
    expect(t.frames.map(f => f[0])).toEqual([9, 1, 2]);
  });

  it('closes both sessions on stop, also when stop arrives while the stream starts', async () => {
    const t = setup();
    const starting = t.start(); const stopping = t.cast.stop(1);
    await Promise.all([starting, stopping]);
    expect(t.sessions.map(s => s.close.mock.calls.length)).toEqual([1, 1]);
    t.sessions[0]!.frame(jpeg(10, 1)); await vi.advanceTimersByTimeAsync(1000);
    expect(t.frames).toEqual([]);
  });
});
