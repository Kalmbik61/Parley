// packages/desktop/src/main/browser/page-mirror.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPageMirror, MIRROR } from './page-mirror.js';

const ID = 5;
const SIZE = { width: 400, height: 900, dpr: 2 };

type Listener = (params: unknown) => void;

/** Подставной инспектор: команды пишутся в `calls`, ответы задаёт `reply`, события шлёт `emit`. */
function setup(reply: (method: string) => Promise<unknown> = async () => ({}), profile?: (contentsId: number) => Uint8Array | null) {
  let t = 1000;
  const listeners = new Map<string, Set<Listener>>();
  const destroyed = new Set<(id: number) => void>();
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const inspector = {
    send: vi.fn(async (_id: number, method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return reply(method);
    }),
    onEvent: vi.fn((id: number, method: string, listener: Listener) => {
      const key = `${id}:${method}`;
      const set = listeners.get(key) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(key, set);
      return () => set.delete(listener);
    }),
    onDestroyed: vi.fn((listener: (id: number) => void) => {
      destroyed.add(listener);
      return () => destroyed.delete(listener);
    }),
  };
  const mirror = createPageMirror({ inspector, now: () => t, ...(profile === undefined ? {} : { profile }) });
  const sink = vi.fn();
  return {
    mirror,
    inspector,
    calls,
    sink,
    /** Кадр screencast: base64 от строки. */
    frame(text: string, sessionId: number) {
      this.rawFrame(Buffer.from(text), sessionId);
    },
    /** Кадр screencast с этими байтами. */
    rawFrame(bytes: Buffer, sessionId: number) {
      for (const l of [...(listeners.get(`${ID}:Page.screencastFrame`) ?? [])]) l({ data: bytes.toString('base64'), sessionId });
    },
    listenerCount: () => listeners.get(`${ID}:Page.screencastFrame`)?.size ?? 0,
    destroy: (id: number) => destroyed.forEach((l) => l(id)),
    /** Время идёт и для `now`, и для таймеров. */
    async advance(ms: number) {
      t += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
    methods: (name: string) => calls.filter((c) => c.method === name),
  };
}

const b64 = (text: string) => Buffer.from(text).toString('base64');

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('поток кадров страницы: старт и подтверждения', () => {
  it('start шлёт startScreencast с размерами round(сторона × dpr); кадр уходит в sink байтами; первое подтверждение сразу', async () => {
    const h = setup();
    await h.mirror.start(ID, { width: 401, height: 900, dpr: 1.25 }, h.sink);
    expect(h.calls).toEqual([
      {
        method: 'Page.startScreencast',
        params: { format: 'jpeg', quality: MIRROR.quality, maxWidth: 501, maxHeight: 1125, everyNthFrame: 1 },
      },
    ]);
    expect(h.mirror.running(ID)).toBe(true);
    h.frame('one', 11);
    expect(h.sink).toHaveBeenCalledTimes(1);
    expect(h.sink.mock.calls[0]![0]).toEqual(Buffer.from('one'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.methods('Page.screencastFrameAck')).toEqual([{ method: 'Page.screencastFrameAck', params: { sessionId: 11 } }]);
  });

  it('второй кадр через 10 мс: в sink сразу, подтверждение — через 33 мс после первого; третий — ещё через 33 мс', async () => {
    const h = setup();
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    expect(h.sink).toHaveBeenCalledTimes(2);
    await h.advance(0);
    expect(h.methods('Page.screencastFrameAck').map((c) => c.params)).toEqual([{ sessionId: 1 }]);
    await h.advance(22);
    expect(h.methods('Page.screencastFrameAck').map((c) => c.params)).toEqual([{ sessionId: 1 }]);
    await h.advance(1);
    expect(h.methods('Page.screencastFrameAck').map((c) => c.params)).toEqual([{ sessionId: 1 }, { sessionId: 2 }]);
    h.frame('c', 3);
    await h.advance(32);
    expect(h.methods('Page.screencastFrameAck')).toHaveLength(2);
    await h.advance(1);
    expect(h.methods('Page.screencastFrameAck').map((c) => c.params)).toEqual([{ sessionId: 1 }, { sessionId: 2 }, { sessionId: 3 }]);
  });
});

describe('добирающий снимок', () => {
  const shots = (texts: string[]) => {
    let i = 0;
    return async (method: string) => (method === 'Page.captureScreenshot' ? { data: b64(texts[Math.min(i++, texts.length - 1)]!) } : {});
  };

  it('после отложенного подтверждения через 150 мс тишины снят один снимок и отдан в sink', async () => {
    const h = setup(shots(['shot']));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    h.sink.mockClear();
    await h.advance(MIRROR.catchUpMs - 1);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(0);
    await h.advance(1);
    expect(h.methods('Page.captureScreenshot')).toEqual([
      { method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: MIRROR.quality, optimizeForSpeed: true } },
    ]);
    expect(h.sink).toHaveBeenCalledTimes(1);
    expect(h.sink.mock.calls[0]![0]).toEqual(Buffer.from('shot'));
    await h.advance(1000);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
  });

  it('новый кадр до срока сдвигает таймер снимка', async () => {
    const h = setup(shots(['shot']));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    // Кадр, чьё подтверждение тоже отложено, сдвигает срок с 160 мс на 165 мс от первого кадра.
    await h.advance(5);
    h.frame('c', 3);
    await h.advance(149);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(0);
    await h.advance(1);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
  });

  it('кадр с немедленным подтверждением снимок не ставит', async () => {
    const h = setup(shots(['shot']));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(500);
    h.frame('b', 2);
    await h.advance(1000);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(0);
  });

  it('снимок, равный предыдущему, в sink не идёт и включает тихий интервал; кадр в нём снимок не ставит, после — ставит', async () => {
    const h = setup(shots(['same', 'same', 'other']));
    await h.mirror.start(ID, SIZE, h.sink);
    const burst = async () => {
      h.frame('x', 1);
      await h.advance(10);
      h.frame('y', 2);
    };
    await burst();
    await h.advance(MIRROR.catchUpMs);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
    // Первый снимок отличается от «ничего» — ушёл в sink.
    expect(h.sink.mock.calls.filter((c) => (c[0] as Buffer).toString() === 'same')).toHaveLength(1);
    await h.advance(100);
    await burst();
    await h.advance(MIRROR.catchUpMs);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(2);
    // Второй снимок равен первому: в sink второй копии нет.
    expect(h.sink.mock.calls.filter((c) => (c[0] as Buffer).toString() === 'same')).toHaveLength(1);
    // Тихий интервал: кадр с отложенным подтверждением снимок не ставит.
    await burst();
    await h.advance(1000);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(2);
    // После интервала — ставит.
    await h.advance(MIRROR.quietMs);
    await burst();
    await h.advance(MIRROR.catchUpMs);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(3);
    expect(h.sink.mock.calls.some((c) => (c[0] as Buffer).toString() === 'other')).toBe(true);
  });
});

describe('остановка', () => {
  it('stop шлёт stopScreencast, снимает подписку; отложенное подтверждение и снимок после остановки не шлются', async () => {
    const h = setup(async (m) => (m === 'Page.captureScreenshot' ? { data: b64('shot') } : {}));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    await h.mirror.stop(ID);
    expect(h.methods('Page.stopScreencast')).toHaveLength(1);
    expect(h.mirror.running(ID)).toBe(false);
    expect(h.listenerCount()).toBe(0);
    await h.advance(2000);
    expect(h.methods('Page.screencastFrameAck').map((c) => c.params)).toEqual([{ sessionId: 1 }]);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(0);
  });

  it('ответ снимка, пришедший после остановки, в sink не идёт', async () => {
    let release!: (value: unknown) => void;
    const h = setup((m) => (m === 'Page.captureScreenshot' ? new Promise((r) => (release = r)) : Promise.resolve({})));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    await h.advance(MIRROR.catchUpMs);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
    h.sink.mockClear();
    await h.mirror.stop(ID);
    release({ data: b64('late') });
    await h.advance(0);
    expect(h.sink).not.toHaveBeenCalled();
  });

  it('stop без потока ничего не шлёт и не бросает', async () => {
    const h = setup();
    await expect(h.mirror.stop(ID)).resolves.toBeUndefined();
    expect(h.calls).toEqual([]);
  });

  it('отказ stopScreencast глотается', async () => {
    const h = setup(async (m) => {
      if (m === 'Page.stopScreencast') throw new Error('gone');
      return {};
    });
    await h.mirror.start(ID, SIZE, h.sink);
    await expect(h.mirror.stop(ID)).resolves.toBeUndefined();
    expect(h.mirror.running(ID)).toBe(false);
  });

  it('гость уничтожен: таймеры сняты, ни одной команды не послано', async () => {
    const h = setup(async (m) => (m === 'Page.captureScreenshot' ? { data: b64('shot') } : {}));
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    const before = h.calls.length;
    h.destroy(ID);
    expect(h.mirror.running(ID)).toBe(false);
    expect(h.listenerCount()).toBe(0);
    await h.advance(2000);
    expect(h.calls).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('уничтожен другой гость: поток идёт', async () => {
    const h = setup();
    await h.mirror.start(ID, SIZE, h.sink);
    h.destroy(ID + 1);
    expect(h.mirror.running(ID)).toBe(true);
  });
});

describe('повторный start', () => {
  it('того же размера не шлёт команд и меняет получателя', async () => {
    const h = setup();
    await h.mirror.start(ID, SIZE, h.sink);
    const next = vi.fn();
    await h.mirror.start(ID, { ...SIZE }, next);
    expect(h.calls).toHaveLength(1);
    h.frame('a', 1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(h.sink).not.toHaveBeenCalled();
    expect(h.listenerCount()).toBe(1);
  });

  it('другого размера: stopScreencast, затем startScreencast с новыми числами; кадры прежней подписки в новый sink не идут', async () => {
    const h = setup();
    await h.mirror.start(ID, SIZE, h.sink);
    const next = vi.fn();
    await h.mirror.start(ID, { width: 300, height: 600, dpr: 1 }, next);
    expect(h.calls.map((c) => c.method)).toEqual(['Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast']);
    expect(h.calls[2]!.params).toMatchObject({ maxWidth: 300, maxHeight: 600 });
    expect(h.listenerCount()).toBe(1);
    h.frame('a', 1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(h.sink).not.toHaveBeenCalled();
    expect(h.mirror.running(ID)).toBe(true);
  });
});

describe('несколько получателей потока', () => {
  it('кадр уходит всем; новый получатель того же размера получает один снимок, прежние — нет', async () => {
    const h = setup(async (method) => (method === 'Page.captureScreenshot' ? { data: b64('shot') } : {}));
    const guest = vi.fn();
    await h.mirror.start(ID, SIZE, h.sink);
    await h.mirror.start(ID, SIZE, guest, 'guest');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.methods('Page.startScreencast')).toHaveLength(1);
    expect(guest.mock.calls).toEqual([[Buffer.from('shot')]]);
    expect(h.sink).not.toHaveBeenCalled();
    h.frame('both', 1);
    expect(h.sink).toHaveBeenLastCalledWith(Buffer.from('both'));
    expect(guest).toHaveBeenLastCalledWith(Buffer.from('both'));
    // Повторный start того же получателя снимка не просит.
    await h.mirror.start(ID, SIZE, guest, 'guest');
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
  });

  it('снимок новому получателю идёт в его нынешний sink, а ушедшему не идёт', async () => {
    let answer!: (value: unknown) => void;
    const h = setup((method) => (method === 'Page.captureScreenshot' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({})));
    await h.mirror.start(ID, SIZE, vi.fn(), 'guest');
    const [first, second] = [vi.fn(), vi.fn()];
    await h.mirror.start(ID, SIZE, first);
    await h.mirror.start(ID, SIZE, second);
    answer({ data: b64('shot') });
    await vi.advanceTimersByTimeAsync(0);
    expect(first).not.toHaveBeenCalled();
    expect(second.mock.calls).toEqual([[Buffer.from('shot')]]);
    await h.mirror.start(ID, SIZE, vi.fn(), 'late');
    await h.mirror.stop(ID, 'late');
    const gone = answer;
    gone({ data: b64('late') });
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('поток берёт наибольший размер; уход одного не останавливает другого, уход последнего останавливает', async () => {
    const h = setup();
    const guest = vi.fn();
    await h.mirror.start(ID, { width: 800, height: 600, dpr: 1 }, guest, 'guest');
    await h.mirror.start(ID, { width: 400, height: 900, dpr: 1 }, h.sink);
    expect(h.methods('Page.startScreencast').at(-1)?.params).toMatchObject({ maxWidth: 800, maxHeight: 900 });
    h.frame('both', 1);
    expect(guest).toHaveBeenCalledTimes(1);
    expect(h.sink).toHaveBeenCalledTimes(1);
    const stops = h.methods('Page.stopScreencast').length;
    await h.mirror.stop(ID);
    expect(h.methods('Page.stopScreencast')).toHaveLength(stops);
    expect(h.mirror.running(ID)).toBe(true);
    h.frame('guest only', 2);
    expect(h.sink).toHaveBeenCalledTimes(1);
    expect(guest).toHaveBeenCalledTimes(2);
    await h.mirror.stop(ID, 'guest');
    expect(h.methods('Page.stopScreencast')).toHaveLength(stops + 1);
    expect(h.mirror.running(ID)).toBe(false);
  });
});

describe('отказы', () => {
  it('отказ startScreencast — отказ start; running false; подписки нет', async () => {
    const h = setup(async (m) => {
      if (m === 'Page.startScreencast') throw new Error('no page');
      return {};
    });
    await expect(h.mirror.start(ID, SIZE, h.sink)).rejects.toThrow('no page');
    expect(h.mirror.running(ID)).toBe(false);
    expect(h.listenerCount()).toBe(0);
    expect(h.methods('Page.stopScreencast')).toHaveLength(0);
  });

  it('отказ подтверждения и снимка наружу не выходит; поток живёт', async () => {
    const h = setup(async (m) => {
      if (m === 'Page.screencastFrameAck' || m === 'Page.captureScreenshot') throw new Error('boom');
      return {};
    });
    await h.mirror.start(ID, SIZE, h.sink);
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    await h.advance(MIRROR.catchUpMs + 100);
    expect(h.methods('Page.captureScreenshot')).toHaveLength(1);
    expect(h.mirror.running(ID)).toBe(true);
    h.frame('c', 3);
    expect(h.sink).toHaveBeenCalledTimes(3);
  });

  it('исключение sink поток не ломает: подтверждение уходит, предупреждение записано', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = setup();
    const bad = vi.fn(() => {
      throw new Error('sink');
    });
    await h.mirror.start(ID, SIZE, bad);
    h.frame('a', 1);
    await h.advance(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.methods('Page.screencastFrameAck')).toHaveLength(1);
    expect(h.mirror.running(ID)).toBe(true);
  });
});

describe('вызовы одного гостя идут по очереди (доработка Д1)', () => {
  it('два start других размеров подряд без await: команды по порядку, один поток, одно подтверждение на кадр', async () => {
    const h = setup();
    await h.mirror.start(ID, SIZE, h.sink);
    h.calls.length = 0;
    const sinkB = vi.fn();
    const sinkC = vi.fn();
    const b = h.mirror.start(ID, { width: 300, height: 600, dpr: 1 }, sinkB);
    const c = h.mirror.start(ID, { width: 200, height: 500, dpr: 1 }, sinkC);
    await Promise.all([b, c]);
    expect(h.calls.map((x) => [x.method, x.params?.maxWidth])).toEqual([
      ['Page.stopScreencast', undefined],
      ['Page.startScreencast', 300],
      ['Page.stopScreencast', undefined],
      ['Page.startScreencast', 200],
    ]);
    expect(h.listenerCount()).toBe(1);
    h.frame('a', 1);
    await h.advance(0);
    expect(sinkC).toHaveBeenCalledTimes(1);
    expect(sinkB).not.toHaveBeenCalled();
    expect(h.sink).not.toHaveBeenCalled();
    expect(h.methods('Page.screencastFrameAck')).toHaveLength(1);
    await h.mirror.stop(ID);
    expect(h.listenerCount()).toBe(0);
    h.frame('b', 2);
    expect(sinkC).toHaveBeenCalledTimes(1);
  });

  it('stop при start, ждущем ответ startScreencast: stopScreencast уходит после ответа старта, потока нет', async () => {
    let release!: (value: unknown) => void;
    const h = setup((m) => (m === 'Page.startScreencast' ? new Promise((r) => (release = r)) : Promise.resolve({})));
    const started = h.mirror.start(ID, SIZE, h.sink);
    const stopped = h.mirror.stop(ID);
    await h.advance(0);
    expect(h.calls.map((x) => x.method)).toEqual(['Page.startScreencast']);
    release({});
    await Promise.all([started, stopped]);
    expect(h.calls.map((x) => x.method)).toEqual(['Page.startScreencast', 'Page.stopScreencast']);
    expect(h.mirror.running(ID)).toBe(false);
    expect(h.listenerCount()).toBe(0);
  });

  it('отказ первого start не мешает следующему start того же размера: он запускает поток сам', async () => {
    let first = true;
    const h = setup(async (m) => {
      if (m === 'Page.startScreencast' && first) {
        first = false;
        throw new Error('no page');
      }
      return {};
    });
    const a = h.mirror.start(ID, SIZE, h.sink);
    const next = vi.fn();
    const b = h.mirror.start(ID, SIZE, next);
    await expect(a).rejects.toThrow('no page');
    await b;
    expect(h.methods('Page.startScreencast')).toHaveLength(2);
    expect(h.mirror.running(ID)).toBe(true);
    h.frame('a', 1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(h.sink).not.toHaveBeenCalled();
  });

  it('вызовы двух разных гостей идут одновременно', async () => {
    const releases: Array<(value: unknown) => void> = [];
    const h = setup((m) => (m === 'Page.startScreencast' ? new Promise((r) => releases.push(r)) : Promise.resolve({})));
    const a = h.mirror.start(ID, SIZE, h.sink);
    const b = h.mirror.start(ID + 1, SIZE, vi.fn());
    await h.advance(0);
    expect(h.methods('Page.startScreencast')).toHaveLength(2);
    releases.forEach((r) => r({}));
    await Promise.all([a, b]);
    expect(h.mirror.running(ID)).toBe(true);
    expect(h.mirror.running(ID + 1)).toBe(true);
  });
});

describe('совпавший снимок снимает ожидающий таймер снимка (доработка Д2)', () => {
  it('кадры за время съёмки ставят таймер; ответ, равный предыдущему снимку, его снимает: больше снимков нет, получателю ничего', async () => {
    let shots = 0;
    let release!: (value: unknown) => void;
    const h = setup((m) => {
      if (m !== 'Page.captureScreenshot') return Promise.resolve({});
      shots += 1;
      return shots === 1 ? Promise.resolve({ data: b64('same') }) : new Promise((r) => (release = r));
    });
    await h.mirror.start(ID, SIZE, h.sink);
    // Первая пачка: добирающий снимок отдан получателю.
    h.frame('a', 1);
    await h.advance(10);
    h.frame('b', 2);
    await h.advance(MIRROR.catchUpMs);
    expect(shots).toBe(1);
    expect(h.sink.mock.calls.filter((c) => (c[0] as Buffer).toString() === 'same')).toHaveLength(1);
    // Вторая пачка: снимок запрошен, ответа нет, приходит ещё кадр с отложенным подтверждением — таймер поставлен.
    await h.advance(100);
    h.frame('c', 3);
    await h.advance(10);
    h.frame('d', 4);
    await h.advance(MIRROR.catchUpMs);
    expect(shots).toBe(2);
    h.frame('e', 5);
    await h.advance(5);
    h.frame('f', 6);
    h.sink.mockClear();
    release({ data: b64('same') });
    await h.advance(MIRROR.catchUpMs * 3);
    expect(shots).toBe(2);
    expect(h.sink).not.toHaveBeenCalled();
  });
});

describe('метка цветового профиля (задача 2.10)', () => {
  const ICC = Buffer.from('p3-profile');
  const jpeg = (name: string) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(name)]);
  /** Кадр с меткой: SOI, сегмент профиля, исходные байты. */
  const tagged = (name: string) =>
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe2, 0x00, 16 + ICC.length]), Buffer.from('ICC_PROFILE\u0000\u0001\u0001', 'latin1'), ICC, Buffer.from(name)]);

  /** Два кадра (второй с отложенным подтверждением) и добирающий снимок. */
  async function burst(profile?: (contentsId: number) => Uint8Array | null) {
    const h = setup(async (m) => (m === 'Page.captureScreenshot' ? { data: jpeg('shot').toString('base64') } : {}), profile);
    await h.mirror.start(ID, SIZE, h.sink);
    const emit = (name: string, sessionId: number) => h.rawFrame(jpeg(name), sessionId);
    emit('one', 1);
    await h.advance(10);
    emit('two', 2);
    await h.advance(MIRROR.catchUpMs);
    return h;
  }

  it('с профилем получатель получает и кадр screencast, и добирающий снимок с меткой; profile спрошен один раз за запуск потока', async () => {
    const profile = vi.fn(() => ICC);
    const h = await burst(profile);
    expect(h.sink.mock.calls.map((c) => c[0])).toEqual([tagged('one'), tagged('two'), tagged('shot')]);
    expect(profile.mock.calls).toEqual([[ID]]);
    // Повторный start того же размера — тот же поток.
    await h.mirror.start(ID, { ...SIZE }, h.sink);
    expect(profile).toHaveBeenCalledTimes(1);
    // Новый поток спрашивает заново.
    await h.mirror.start(ID, { width: 300, height: 600, dpr: 1 }, h.sink);
    expect(profile).toHaveBeenCalledTimes(2);
  });

  it('без зависимости profile и при null кадры равны раскодированным байтам', async () => {
    for (const profile of [undefined, () => null]) {
      const h = await burst(profile);
      expect(h.sink.mock.calls.map((c) => c[0])).toEqual([jpeg('one'), jpeg('two'), jpeg('shot')]);
    }
  });

  it('отказ profile поток не ломает: кадры идут без метки, предупреждение записано', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await burst(() => {
      throw new Error('no window');
    });
    expect(h.sink.mock.calls.map((c) => c[0])).toEqual([jpeg('one'), jpeg('two'), jpeg('shot')]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
