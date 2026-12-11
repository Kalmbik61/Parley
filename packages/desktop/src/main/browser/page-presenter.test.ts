// packages/desktop/src/main/browser/page-presenter.test.ts
import { describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import type { PageFrame, PageInputEvent } from '../../shared/browser-types.js';
import { createPagePresenter, FRAME_ACK_MS, type PresentedPage } from './page-presenter.js';

const WORK = 'w-1';
const PAGE = 'p-1';

type Sink = (jpeg: Buffer) => void;

const guestOf = (id: number): WebContents => ({ id }) as unknown as WebContents;

/** Подставные источник кадров, ввод и часы; `pages` — «хранилище»: страница на сейчас по ключу `работа/страница`. */
function setup(initial: Record<string, PresentedPage | null> = {}) {
  let t = 5_000;
  const pages = new Map<string, PresentedPage | null>(Object.entries(initial));
  const sinks: Array<{ id: number; sink: Sink }> = [];
  const mirror = {
    start: vi.fn(async (id: number, _size: unknown, sink: Sink) => {
      sinks.push({ id, sink });
    }),
    stop: vi.fn(async () => undefined),
    running: vi.fn(() => false),
  };
  const input = { send: vi.fn(async () => undefined) };
  const sent: PageFrame[] = [];
  const unpresent = vi.fn();
  const presenter = createPagePresenter({
    mirror,
    input,
    page: (workKey, pageId) => pages.get(`${workKey}/${pageId}`) ?? null,
    scaleFactor: () => 2,
    send: (frame) => sent.push(frame),
    unpresent,
    now: () => t,
  });
  return {
    presenter,
    mirror,
    input,
    sent,
    unpresent,
    sinks,
    pages,
    advance: (ms: number) => {
      t += ms;
    },
    set: (key: string, page: PresentedPage | null) => pages.set(key, page),
    /** Последний получатель кадров, который источник получил для гостя. */
    sinkOf: (id: number) => [...sinks].reverse().find((s) => s.id === id)!.sink,
  };
}

const page = (guestId: number | null, size = { width: 400, height: 900 }, area = { width: 400, height: 900 }): PresentedPage => ({
  guest: guestId === null ? null : guestOf(guestId),
  size,
  area,
});

const frame = (text: string): Buffer => Buffer.from(text);
const text = (f: PageFrame | undefined): string => Buffer.from(f?.jpeg ?? []).toString();

describe('page-presenter: показ и размер потока', () => {
  it('shown: гость 7, размер и область 400 × 900, плотность 2 — поток в размер области', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    expect(s.mirror.start).toHaveBeenCalledTimes(1);
    expect(s.mirror.start).toHaveBeenCalledWith(7, { width: 400, height: 900, dpr: 2 }, expect.any(Function));
  });

  it('shown: страница 1280 × 800 в области 400 × 900 идёт кадрами 400 × 250', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7, { width: 1280, height: 800 }) });
    s.presenter.shown(WORK, PAGE);
    expect(s.mirror.start).toHaveBeenCalledWith(7, { width: 400, height: 250, dpr: 2 }, expect.any(Function));
  });

  it('shown: страница меньше области не растягивается', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7, { width: 200, height: 300 }) });
    s.presenter.shown(WORK, PAGE);
    expect(s.mirror.start).toHaveBeenCalledWith(7, { width: 200, height: 300, dpr: 2 }, expect.any(Function));
  });

  it('shown: гостя нет — потока нет, страница ждёт следующего sync', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(null) });
    s.presenter.shown(WORK, PAGE);
    expect(s.mirror.start).not.toHaveBeenCalled();
    s.set(`${WORK}/${PAGE}`, page(7));
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.start).toHaveBeenCalledWith(7, { width: 400, height: 900, dpr: 2 }, expect.any(Function));
  });

  it('shown: страницы нет в хранилище — страница не показана, поток не идёт', () => {
    const s = setup();
    s.presenter.shown(WORK, PAGE);
    expect(s.mirror.start).not.toHaveBeenCalled();
    expect(s.presenter.input(WORK, PAGE, [])).toBe(false);
  });
});

describe('page-presenter: кадры окну', () => {
  it('первый кадр уходит с seq 1; второй и третий до подтверждения не уходят; ack шлёт третий с seq 2', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    sink(frame('one'));
    sink(frame('two'));
    sink(frame('three'));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ workKey: WORK, pageId: PAGE, seq: 1 });
    expect(text(s.sent[0])).toBe('one');
    s.presenter.ack(WORK, PAGE, 1);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.seq).toBe(2);
    expect(text(s.sent[1])).toBe('three');
    // второй кадр не уходит никогда
    s.presenter.ack(WORK, PAGE, 2);
    expect(s.sent).toHaveLength(2);
    expect(s.sent.map(text)).not.toContain('two');
  });

  it('ack без запомненного кадра ничего не шлёт, следующий кадр уходит сразу', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    sink(frame('one'));
    s.presenter.ack(WORK, PAGE, 1);
    expect(s.sent).toHaveLength(1);
    sink(frame('two'));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.seq).toBe(2);
  });

  it('ack с чужим номером и для непоказанной страницы ничего не шлёт', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7), [`${WORK}/p-2`]: page(8) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    sink(frame('one'));
    sink(frame('two'));
    s.presenter.ack(WORK, PAGE, 5);
    s.presenter.ack(WORK, PAGE, 0);
    s.presenter.ack(WORK, 'p-2', 1);
    expect(s.sent).toHaveLength(1);
    // неподтверждённый кадр остался: настоящий ack всё ещё работает
    s.presenter.ack(WORK, PAGE, 1);
    expect(s.sent).toHaveLength(2);
  });

  it('неподтверждённый кадр старше FRAME_ACK_MS следующий кадр не держит', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    sink(frame('one'));
    s.advance(FRAME_ACK_MS - 1);
    sink(frame('two'));
    expect(s.sent).toHaveLength(1);
    s.advance(FRAME_ACK_MS + 1);
    sink(frame('three'));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.seq).toBe(2);
    expect(text(s.sent[1])).toBe('three');
    // запомненный 'two' прежнего кадра отброшен, старый ack — чужой номер
    s.presenter.ack(WORK, PAGE, 1);
    expect(s.sent).toHaveLength(2);
  });

  it('повторный shown: следующий кадр уходит, хотя прежний не подтверждён; номер больше прежнего', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    s.sinkOf(7)(frame('one'));
    s.presenter.shown(WORK, PAGE);
    s.sinkOf(7)(frame('two'));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[0]?.seq).toBe(1);
    expect(s.sent[1]?.seq).toBe(2);
  });

  it('повторный shown забывает запомненный кадр', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    sink(frame('one'));
    sink(frame('two'));
    s.presenter.shown(WORK, PAGE);
    s.presenter.ack(WORK, PAGE, 1);
    expect(s.sent).toHaveLength(1);
  });

  it('кадр прежнего получателя после смены гостя окну не идёт', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const old = s.sinkOf(7);
    s.set(`${WORK}/${PAGE}`, page(9));
    s.presenter.sync(WORK, PAGE);
    old(frame('late'));
    expect(s.sent).toHaveLength(0);
    s.sinkOf(9)(frame('fresh'));
    expect(s.sent).toHaveLength(1);
    expect(text(s.sent[0])).toBe('fresh');
  });
});

describe('page-presenter: sync', () => {
  it('гость сменился (7 → 9): mirror.stop(7), mirror.start(9, …)', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    s.set(`${WORK}/${PAGE}`, page(9));
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.stop).toHaveBeenCalledWith(7);
    expect(s.mirror.start).toHaveBeenLastCalledWith(9, { width: 400, height: 900, dpr: 2 }, expect.any(Function));
  });

  it('гостя не стало: mirror.stop(7), страница показана; появился гость — mirror.start', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    s.set(`${WORK}/${PAGE}`, page(null));
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.stop).toHaveBeenCalledWith(7);
    s.sinkOf(7)(frame('late'));
    expect(s.sent).toHaveLength(0);
    s.set(`${WORK}/${PAGE}`, page(11));
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.start).toHaveBeenLastCalledWith(11, { width: 400, height: 900, dpr: 2 }, expect.any(Function));
    s.sinkOf(11)(frame('new'));
    expect(s.sent).toHaveLength(1);
  });

  it('размер страницы сменился: mirror.start тому же гостю с новым размером', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    s.set(`${WORK}/${PAGE}`, page(7, { width: 1280, height: 800 }));
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.stop).not.toHaveBeenCalled();
    expect(s.mirror.start).toHaveBeenLastCalledWith(7, { width: 400, height: 250, dpr: 2 }, expect.any(Function));
  });

  it('страницы не стало: mirror.stop, кадры получателя не уходят, input — false', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    s.set(`${WORK}/${PAGE}`, null);
    s.presenter.sync(WORK, PAGE);
    expect(s.mirror.stop).toHaveBeenCalledWith(7);
    sink(frame('late'));
    expect(s.sent).toHaveLength(0);
    s.set(`${WORK}/${PAGE}`, page(7));
    expect(s.presenter.input(WORK, PAGE, [])).toBe(false);
    // забытая страница не оживает от sync
    s.presenter.sync(WORK);
    expect(s.mirror.start).toHaveBeenCalledTimes(1);
  });

  it('sync(workKey) сверяет все показанные страницы работы и не трогает другую', () => {
    const s = setup({
      [`${WORK}/a`]: page(1),
      [`${WORK}/b`]: page(2),
      ['w-2/c']: page(3),
    });
    s.presenter.shown(WORK, 'a');
    s.presenter.shown(WORK, 'b');
    s.presenter.shown('w-2', 'c');
    s.mirror.start.mockClear();
    s.mirror.stop.mockClear();
    s.set(`${WORK}/a`, page(4));
    s.set(`${WORK}/b`, page(5));
    s.set('w-2/c', page(6));
    s.presenter.sync(WORK);
    expect(s.mirror.stop).toHaveBeenCalledWith(1);
    expect(s.mirror.stop).toHaveBeenCalledWith(2);
    expect(s.mirror.stop).not.toHaveBeenCalledWith(3);
    expect(s.mirror.start.mock.calls.map((c) => c[0]).sort()).toEqual([4, 5]);
  });

  it('sync непоказанной страницы ничего не делает', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.sync(WORK, PAGE);
    s.presenter.sync(WORK);
    expect(s.mirror.start).not.toHaveBeenCalled();
    expect(s.mirror.stop).not.toHaveBeenCalled();
  });

  it('отказ mirror.start не даёт необработанного отказа; следующий sync зовёт start снова', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
      s.mirror.start.mockRejectedValueOnce(new Error('no screencast'));
      s.presenter.shown(WORK, PAGE);
      await new Promise((resolve) => setTimeout(resolve, 10));
      s.presenter.sync(WORK, PAGE);
      expect(s.mirror.start).toHaveBeenCalledTimes(2);
      expect(s.presenter.input(WORK, PAGE, [])).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('отказ mirror.stop не даёт необработанного отказа', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
      s.mirror.stop.mockRejectedValue(new Error('gone'));
      s.presenter.shown(WORK, PAGE);
      s.presenter.hidden(WORK, PAGE);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(s.mirror.stop).toHaveBeenCalledWith(7);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('page-presenter: hidden, input, reset', () => {
  it('hidden: mirror.stop, кадры не уходят, input — false', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const sink = s.sinkOf(7);
    s.presenter.hidden(WORK, PAGE);
    expect(s.mirror.stop).toHaveBeenCalledWith(7);
    sink(frame('late'));
    expect(s.sent).toHaveLength(0);
    expect(s.presenter.input(WORK, PAGE, [])).toBe(false);
  });

  it('hidden непоказанной страницы ничего не делает', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.hidden(WORK, PAGE);
    expect(s.mirror.stop).not.toHaveBeenCalled();
  });

  it('input: показана и гость есть — input.send(guest, events) и true', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    s.presenter.shown(WORK, PAGE);
    const events: PageInputEvent[] = [{ kind: 'text', text: 'a' }];
    expect(s.presenter.input(WORK, PAGE, events)).toBe(true);
    expect(s.input.send).toHaveBeenCalledTimes(1);
    expect(s.input.send).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), events);
  });

  it('input: гостя нет — false, input.send не зван', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(null) });
    s.presenter.shown(WORK, PAGE);
    expect(s.presenter.input(WORK, PAGE, [{ kind: 'text', text: 'a' }])).toBe(false);
    expect(s.input.send).not.toHaveBeenCalled();
  });

  it('input: страница не показана — false, input.send не зван', () => {
    const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
    expect(s.presenter.input(WORK, PAGE, [{ kind: 'text', text: 'a' }])).toBe(false);
    expect(s.input.send).not.toHaveBeenCalled();
  });

  it('input: отказ input.send не даёт необработанного отказа', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const s = setup({ [`${WORK}/${PAGE}`]: page(7) });
      s.input.send.mockRejectedValueOnce(new Error('boom'));
      s.presenter.shown(WORK, PAGE);
      expect(s.presenter.input(WORK, PAGE, [{ kind: 'text', text: 'a' }])).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reset: у каждой показанной — mirror.stop и unpresent; после — input false, кадры не уходят', () => {
    const s = setup({ [`${WORK}/a`]: page(1), ['w-2/b']: page(2), [`${WORK}/c`]: page(null) });
    s.presenter.shown(WORK, 'a');
    s.presenter.shown('w-2', 'b');
    s.presenter.shown(WORK, 'c');
    const sinkA = s.sinkOf(1);
    s.presenter.reset();
    expect(s.mirror.stop).toHaveBeenCalledWith(1);
    expect(s.mirror.stop).toHaveBeenCalledWith(2);
    expect(s.unpresent).toHaveBeenCalledTimes(3);
    expect(s.unpresent).toHaveBeenCalledWith(WORK, 'a');
    expect(s.unpresent).toHaveBeenCalledWith('w-2', 'b');
    expect(s.unpresent).toHaveBeenCalledWith(WORK, 'c');
    sinkA(frame('late'));
    expect(s.sent).toHaveLength(0);
    expect(s.presenter.input(WORK, 'a', [])).toBe(false);
    s.presenter.sync(WORK);
    expect(s.mirror.start).toHaveBeenCalledTimes(2);
  });

  it('reset без показанных страниц ничего не делает', () => {
    const s = setup();
    s.presenter.reset();
    expect(s.unpresent).not.toHaveBeenCalled();
    expect(s.mirror.stop).not.toHaveBeenCalled();
  });
});
