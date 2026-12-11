/**
 * Компонент зеркала страницы сервиса: показ, кадры, мышь, клавиатура, отправка и ручка.
 * В jsdom нет ни `createImageBitmap`, ни рисования, ни `ResizeObserver`, ни кадров анимации: тест подставляет их
 * и двигает руками (размер корня, кадр окна), как их двигал бы браузер.
 */
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { ActionId } from '../../shared/keybindings.js';
import type { PageFrame } from '../../shared/browser-types.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { MirrorPage, type MirrorPageProps, type PageView } from './MirrorPage.js';

const WORK = '/tmp/p w';
const PAGE = 'page-1';

/** Подставной `ResizeObserver`: тест сам сообщает размер корня. */
interface FakeObserver {
  callback: ResizeObserverCallback;
  targets: Element[];
  disconnected: boolean;
}
let observers: FakeObserver[] = [];

class ResizeObserverStub {
  private readonly state: FakeObserver;
  constructor(callback: ResizeObserverCallback) {
    this.state = { callback, targets: [], disconnected: false };
    observers.push(this.state);
  }
  observe(target: Element): void {
    this.state.targets.push(target);
  }
  unobserve(): void {}
  disconnect(): void {
    this.state.disconnected = true;
  }
}

/** Размер корня изменился: оповещаются только живые наблюдатели. */
function resize(width: number, height: number): void {
  act(() => {
    for (const observer of observers) {
      if (observer.disconnected) continue;
      const target = observer.targets[0];
      if (target === undefined) continue;
      observer.callback([{ target, contentRect: { width, height } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
}

/** Кадры окна: ждут, пока тест не позовёт `flushFrames`. */
let rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
let rafId = 0;
function flushFrames(): void {
  const queue = rafQueue;
  rafQueue = [];
  act(() => {
    for (const item of queue) item.callback(0);
  });
}

interface FakeBitmap {
  width: number;
  height: number;
  close: ReturnType<typeof vi.fn>;
}
let bitmaps: FakeBitmap[] = [];
let drawImage: ReturnType<typeof vi.fn>;
let decode: ReturnType<typeof vi.fn>;

let bridge: FakeBridge;
let warn: ReturnType<typeof vi.spyOn>;

const callsOf = (method: string) => bridge.browserCalls.filter((call) => call.method === method);
const inputsOf = (): unknown[][] => callsOf('pageInput').map((call) => call.args[2] as unknown[]);

function frame(seq: number, overrides: Partial<PageFrame> = {}): PageFrame {
  return { workKey: WORK, pageId: PAGE, seq, jpeg: new Uint8Array([1, 2, 3]), ...overrides };
}

function setup(overrides: Partial<MirrorPageProps> = {}, wrap = false) {
  const onAction = vi.fn<(id: ActionId, repeat: boolean) => void>();
  const onFocus = vi.fn();
  const ref = createRef<PageView>();
  const parentKeyDown = vi.fn();
  const props: MirrorPageProps = { bridge, workKey: WORK, pageId: PAGE, visible: true, stage: null, onAction, onFocus, ...overrides };
  const element = (next: MirrorPageProps) =>
    wrap ? (
      <div onKeyDown={parentKeyDown}>
        <MirrorPage ref={ref} {...next} />
      </div>
    ) : (
      <MirrorPage ref={ref} {...next} />
    );
  const view = render(element(props));
  const canvas = view.getByTestId('mirror-canvas') as HTMLCanvasElement;
  const keys = view.getByTestId('mirror-keys') as HTMLTextAreaElement;
  // Рамка канваса: 400 × 300 со сдвигом (100, 50).
  canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 300, right: 500, bottom: 350, x: 100, y: 50, toJSON: () => ({}) });
  return {
    ...view,
    canvas,
    keys,
    ref,
    onAction,
    onFocus,
    parentKeyDown,
    rerenderWith: (next: Partial<MirrorPageProps>) => view.rerender(element({ ...props, ...next })),
  };
}

/** Готовая видимая страница: размер сообщён, `pagePresent` ушёл. */
function shownSetup(overrides: Partial<MirrorPageProps> = {}, wrap = false) {
  const result = setup(overrides, wrap);
  resize(400, 600);
  return result;
}

beforeEach(() => {
  bridge = createFakeBridge();
  observers = [];
  rafQueue = [];
  rafId = 0;
  bitmaps = [];
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    rafId += 1;
    rafQueue.push({ id: rafId, callback });
    return rafId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue = rafQueue.filter((item) => item.id !== id);
  });
  decode = vi.fn(async () => {
    const bitmap: FakeBitmap = { width: 800, height: 600, close: vi.fn() };
    bitmaps.push(bitmap);
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', decode);
  drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage })) as never);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MirrorPage: показ', () => {
  it('видимая страница 400 × 600 — один pagePresent с этим размером, подписка на кадры раньше него', () => {
    const subscribe = vi.spyOn(bridge.browser, 'onPageFrame');
    const present = vi.spyOn(bridge.browser, 'pagePresent');
    setup();
    resize(400.4, 599.6);
    expect(callsOf('pagePresent')).toEqual([{ method: 'pagePresent', args: [WORK, PAGE, { width: 400, height: 600 }] }]);
    expect(subscribe.mock.invocationCallOrder[0]).toBeLessThan(present.mock.invocationCallOrder[0] as number);
  });

  it('смена размера — второй pagePresent после 100 мс тишины, а не на каждое изменение', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setup();
    resize(400, 600);
    resize(410, 600);
    resize(420, 600);
    resize(430, 600);
    expect(callsOf('pagePresent')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(99);
    });
    expect(callsOf('pagePresent')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(callsOf('pagePresent')).toHaveLength(2);
    expect(callsOf('pagePresent')[1]?.args[2]).toEqual({ width: 430, height: 600 });
  });

  it('размер меньше 1 × 1 страницу не показывает', () => {
    setup();
    resize(0, 600);
    resize(400, 0);
    expect(callsOf('pagePresent')).toHaveLength(0);
  });

  it('visible: false — pageUnpresent, новых pagePresent нет', () => {
    const { rerenderWith } = shownSetup();
    expect(callsOf('pagePresent')).toHaveLength(1);
    rerenderWith({ visible: false });
    expect(callsOf('pageUnpresent')).toEqual([{ method: 'pageUnpresent', args: [WORK, PAGE] }]);
    resize(500, 700);
    expect(callsOf('pagePresent')).toHaveLength(1);
  });

  it('размонтирование показанной страницы — pageUnpresent', () => {
    const { unmount } = shownSetup();
    unmount();
    expect(callsOf('pageUnpresent')).toEqual([{ method: 'pageUnpresent', args: [WORK, PAGE] }]);
  });

  it('невидимая с начала — ни одного вызова показа', () => {
    const { unmount } = setup({ visible: false });
    resize(400, 600);
    unmount();
    expect(callsOf('pagePresent')).toHaveLength(0);
    expect(callsOf('pageUnpresent')).toHaveLength(0);
  });

  it('смена страницы убирает показ прежней и просит новую', () => {
    const { rerenderWith } = shownSetup();
    rerenderWith({ pageId: 'page-2' });
    expect(callsOf('pageUnpresent')).toEqual([{ method: 'pageUnpresent', args: [WORK, PAGE] }]);
    resize(400, 600);
    expect(callsOf('pagePresent')[1]?.args.slice(0, 2)).toEqual([WORK, 'page-2']);
  });

  it('отказ pagePresent и pageUnpresent — console.warn', async () => {
    bridge.browser.pagePresent = async () => {
      throw new Error('present failed');
    };
    bridge.browser.pageUnpresent = async () => {
      throw new Error('unpresent failed');
    };
    const { unmount } = shownSetup();
    unmount();
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
  });
});

describe('MirrorPage: кадры', () => {
  it('кадр своей страницы нарисован, размеры канваса по картинке, подтверждение с номером', async () => {
    const { canvas } = shownSetup();
    act(() => bridge.emitPageFrame(frame(1)));
    await waitFor(() => expect(callsOf('pageFrameAck')).toEqual([{ method: 'pageFrameAck', args: [WORK, PAGE, 1] }]));
    expect(decode).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(bitmaps[0], 0, 0);
    expect(bitmaps[0]?.close).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
  });

  it('кадр чужой страницы и чужой работы — ничего', async () => {
    shownSetup();
    act(() => {
      bridge.emitPageFrame(frame(1, { pageId: 'other' }));
      bridge.emitPageFrame(frame(2, { workKey: '/other' }));
    });
    // Свой кадр следом доказывает, что очередь разобрана.
    act(() => bridge.emitPageFrame(frame(3)));
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(1));
    expect(callsOf('pageFrameAck')[0]?.args[2]).toBe(3);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('кадры 5 и 1 (новый показ после скрытия) оба рисуются по порядку и подтверждаются своими номерами', async () => {
    shownSetup();
    act(() => {
      bridge.emitPageFrame(frame(5));
      bridge.emitPageFrame(frame(1));
    });
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(2));
    expect(callsOf('pageFrameAck').map((call) => call.args[2])).toEqual([5, 1]);
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it('запоздавший кадр после скрытия рисуется и подтверждается и не глушит следующий кадр с меньшим номером', async () => {
    const { rerenderWith } = shownSetup();
    rerenderWith({ visible: false });
    act(() => bridge.emitPageFrame(frame(57)));
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(1));
    expect(drawImage).toHaveBeenCalledTimes(1);
    rerenderWith({ visible: true });
    resize(400, 600);
    act(() => bridge.emitPageFrame(frame(1)));
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(2));
    expect(callsOf('pageFrameAck').map((call) => call.args[2])).toEqual([57, 1]);
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it('кадры рисуются по одному в порядке прихода', async () => {
    shownSetup();
    act(() => {
      bridge.emitPageFrame(frame(1));
      bridge.emitPageFrame(frame(2));
      bridge.emitPageFrame(frame(3));
    });
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(3));
    expect(callsOf('pageFrameAck').map((call) => call.args[2])).toEqual([1, 2, 3]);
    expect(drawImage).toHaveBeenCalledTimes(3);
  });

  it('картинка не разобралась — console.warn, подтверждение всё равно ушло', async () => {
    decode.mockRejectedValueOnce(new Error('bad jpeg'));
    shownSetup();
    act(() => bridge.emitPageFrame(frame(1)));
    await waitFor(() => expect(callsOf('pageFrameAck')).toHaveLength(1));
    expect(warn).toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('после размонтирования ничего не рисуется и не подтверждается', async () => {
    const { unmount } = shownSetup();
    unmount();
    act(() => bridge.emitPageFrame(frame(1)));
    await act(async () => {
      await Promise.resolve();
    });
    expect(decode).not.toHaveBeenCalled();
    expect(callsOf('pageFrameAck')).toHaveLength(0);
  });

  it('кадр, разбираемый в миг размонтирования, не рисуется и не подтверждается', async () => {
    const { unmount } = shownSetup();
    act(() => bridge.emitPageFrame(frame(1)));
    unmount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(drawImage).not.toHaveBeenCalled();
    expect(callsOf('pageFrameAck')).toHaveLength(0);
  });
});

describe('MirrorPage: мышь', () => {
  it('нажатие в центр канваса — down 0,5 × 0,5, фокус на скрытом поле, onFocus', () => {
    const { canvas, keys, onFocus } = shownSetup();
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    expect(inputsOf()).toEqual([[{ kind: 'mouse', type: 'down', fx: 0.5, fy: 0.5, button: 0, buttons: 1, clickCount: 1, modifiers: 0 }]]);
    expect(document.activeElement).toBe(keys);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  it('отпускание вне канваса (на окне) — up; после него протяжка кончилась', () => {
    const { canvas } = shownSetup();
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseUp(document.body, { clientX: 0, clientY: 200, button: 0, buttons: 0, detail: 1 });
    const batches = inputsOf();
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([{ kind: 'mouse', type: 'up', fx: -0.25, fy: 0.5, button: 0, buttons: 0, clickCount: 1, modifiers: 0 }]);
    // Окно больше не слушается: ещё одно отпускание ничего не шлёт.
    fireEvent.mouseUp(document.body, { clientX: 0, clientY: 200, button: 0, buttons: 0 });
    expect(inputsOf()).toHaveLength(2);
  });

  it('протяжка за край: движение с зажатой кнопкой на окне уходит как move (после кадра окна)', () => {
    const { canvas } = shownSetup();
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseMove(document.body, { clientX: 700, clientY: 200, button: 0, buttons: 1 });
    flushFrames();
    const last = inputsOf()[1] as Array<{ kind: string; type: string; fx: number }>;
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({ kind: 'mouse', type: 'move', fx: 1.5, buttons: 1 });
  });

  it('уход указателя с канваса без кнопки — сразу пачка с одним move вне кадра, кадра окна не ждёт', () => {
    const { canvas } = shownSetup();
    fireEvent.mouseLeave(canvas, { clientX: 520, clientY: 200, button: 0, buttons: 0 });
    // Доля по рамке 400 × 300 со сдвигом (100, 50): (520 − 100) / 400 = 1,05 — вне 0…1.
    expect(inputsOf()).toEqual([[{ kind: 'mouse', type: 'move', fx: 1.05, fy: 0.5, button: 0, buttons: 0, clickCount: 0, modifiers: 0 }]]);
    expect(rafQueue).toHaveLength(0);
  });

  it('уход указателя после движения над канвасом — в пачке только move из точки ухода', () => {
    const { canvas } = shownSetup();
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 0 });
    fireEvent.mouseLeave(canvas, { clientX: 90, clientY: 200, button: 0, buttons: 0 });
    expect(inputsOf()).toEqual([[{ kind: 'mouse', type: 'move', fx: -0.025, fy: 0.5, button: 0, buttons: 0, clickCount: 0, modifiers: 0 }]]);
  });

  it('при зажатой кнопке уход с канваса ничего не шлёт: протяжку ведут слушатели окна, отпускание вне канваса — up', () => {
    const { canvas } = shownSetup();
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseLeave(canvas, { clientX: 520, clientY: 200, button: 0, buttons: 1 });
    expect(inputsOf()).toHaveLength(1);
    expect(rafQueue).toHaveLength(0);
    fireEvent.mouseUp(document.body, { clientX: 520, clientY: 200, button: 0, buttons: 0, detail: 1 });
    const batches = inputsOf();
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([{ kind: 'mouse', type: 'up', fx: 1.05, fy: 0.5, button: 0, buttons: 0, clickCount: 1, modifiers: 0 }]);
  });

  it('невидимая страница при уходе указателя ввода не шлёт', () => {
    const { canvas } = setup({ visible: false });
    fireEvent.mouseLeave(canvas, { clientX: 520, clientY: 200, button: 0, buttons: 0 });
    expect(inputsOf()).toEqual([]);
  });

  it('contextmenu погашен и ничего не шлёт', () => {
    const { canvas } = shownSetup();
    expect(fireEvent.contextMenu(canvas, { clientX: 300, clientY: 200, button: 2 })).toBe(false);
    expect(inputsOf()).toEqual([]);
  });

  it('колесо — событие wheel с preventDefault', () => {
    const { canvas } = shownSetup();
    const prevented = !fireEvent.wheel(canvas, { clientX: 300, clientY: 200, deltaX: 0, deltaY: 120 });
    expect(prevented).toBe(true);
    expect(inputsOf()).toEqual([[{ kind: 'wheel', fx: 0.5, fy: 0.5, dx: 0, dy: 120, modifiers: 0 }]]);
  });

  it('пять движений до кадра окна — одна пачка с одним последним move', () => {
    const { canvas } = shownSetup();
    for (let index = 1; index <= 5; index += 1) {
      fireEvent.mouseMove(canvas, { clientX: 100 + index * 40, clientY: 200, button: 0, buttons: 0 });
    }
    expect(inputsOf()).toEqual([]);
    flushFrames();
    expect(inputsOf()).toEqual([[{ kind: 'mouse', type: 'move', fx: 0.5, fy: 0.5, button: 0, buttons: 0, clickCount: 0, modifiers: 0 }]]);
  });

  it('движение и следом нажатие клавиши — одна пачка: move, затем key', () => {
    const { canvas, keys } = shownSetup();
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 0 });
    fireEvent.keyDown(keys, { key: 'a', code: 'KeyA', keyCode: 65 });
    const batches = inputsOf() as Array<Array<{ kind: string }>>;
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((event) => event.kind)).toEqual(['mouse', 'key']);
    // Кадр окна после этого пустую очередь не шлёт.
    flushFrames();
    expect(inputsOf()).toHaveLength(1);
  });

  it('невидимая страница ввода не шлёт', () => {
    const { canvas, keys, rerenderWith } = shownSetup();
    rerenderWith({ visible: false });
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 0 });
    fireEvent.wheel(canvas, { clientX: 300, clientY: 200, deltaY: 10 });
    fireEvent.keyDown(keys, { key: 'a', code: 'KeyA', keyCode: 65 });
    flushFrames();
    expect(inputsOf()).toEqual([]);
  });

  it('движение, ждавшее кадра окна, при уходе страницы из показа не уходит', () => {
    const { canvas, rerenderWith } = shownSetup();
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 0 });
    rerenderWith({ visible: false });
    flushFrames();
    expect(inputsOf()).toEqual([]);
  });

  it('после размонтирования слушатели окна сняты и кадр окна не ждётся', () => {
    const { canvas, unmount } = shownSetup();
    fireEvent.mouseDown(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 200, button: 0, buttons: 1 });
    const before = inputsOf().length;
    unmount();
    expect(rafQueue).toHaveLength(0);
    fireEvent.mouseMove(document.body, { clientX: 300, clientY: 200, button: 0, buttons: 1 });
    fireEvent.mouseUp(document.body, { clientX: 300, clientY: 200, button: 0, buttons: 0 });
    flushFrames();
    expect(inputsOf()).toHaveLength(before);
  });
});

describe('MirrorPage: клавиатура', () => {
  it('клавиша a — key down и погашено', () => {
    const { keys } = shownSetup();
    expect(fireEvent.keyDown(keys, { key: 'a', code: 'KeyA', keyCode: 65 })).toBe(false);
    expect(inputsOf()).toEqual([[{ kind: 'key', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 }]]);
  });

  it('отпускание клавиши — key up', () => {
    const { keys } = shownSetup();
    fireEvent.keyUp(keys, { key: 'a', code: 'KeyA', keyCode: 65 });
    expect(inputsOf()).toEqual([[{ kind: 'key', type: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 }]]);
  });

  it('⌘V — не погашено и не отправлено', () => {
    const { keys, onAction } = shownSetup();
    expect(fireEvent.keyDown(keys, { key: 'v', code: 'KeyV', keyCode: 86, metaKey: true })).toBe(true);
    expect(inputsOf()).toEqual([]);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('событие paste с текстом — text, поле не получает вставку', () => {
    const { keys } = shownSetup();
    const prevented = !fireEvent.paste(keys, { clipboardData: { getData: () => 'привет' } });
    expect(prevented).toBe(true);
    expect(inputsOf()).toEqual([[{ kind: 'text', text: 'привет' }]]);
  });

  it('⌘F — onAction(browser.find, false) и в страницу ничего', () => {
    const { keys, onAction } = shownSetup();
    expect(fireEvent.keyDown(keys, { key: 'f', code: 'KeyF', keyCode: 70, metaKey: true })).toBe(false);
    expect(onAction).toHaveBeenCalledWith('browser.find', false);
    expect(inputsOf()).toEqual([]);
  });

  it('повтор клавиши действия отдаёт repeat: true', () => {
    const { keys, onAction } = shownSetup();
    fireEvent.keyDown(keys, { key: 'c', code: 'KeyC', keyCode: 67, metaKey: true, shiftKey: true, repeat: true });
    expect(onAction).toHaveBeenCalledWith('browser.select', true);
  });

  it('родительский onKeyDown не зван для a и ⌘⇧C, зван для ⌘S', () => {
    const { keys, parentKeyDown } = shownSetup({}, true);
    fireEvent.keyDown(keys, { key: 'a', code: 'KeyA', keyCode: 65 });
    fireEvent.keyDown(keys, { key: 'c', code: 'KeyC', keyCode: 67, metaKey: true, shiftKey: true });
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(keys, { key: 's', code: 'KeyS', keyCode: 83, metaKey: true })).toBe(true);
    expect(parentKeyDown).toHaveBeenCalledTimes(1);
    expect(inputsOf()).toHaveLength(1);
  });

  it('compositionend со значением поля «日本» — text «日本», поле пусто', () => {
    const { keys } = shownSetup();
    keys.value = '日本';
    fireEvent.compositionEnd(keys);
    expect(inputsOf()).toEqual([[{ kind: 'text', text: '日本' }]]);
    expect(keys.value).toBe('');
  });

  it('input вне составного ввода — text, поле пусто; внутри составного ввода — ничего', () => {
    const { keys } = shownSetup();
    fireEvent.compositionStart(keys);
    keys.value = 'に';
    fireEvent.input(keys);
    expect(inputsOf()).toEqual([]);
    fireEvent.compositionEnd(keys);
    expect(inputsOf()).toEqual([[{ kind: 'text', text: 'に' }]]);
    keys.value = 'x';
    fireEvent.input(keys);
    expect(inputsOf()[1]).toEqual([{ kind: 'text', text: 'x' }]);
    expect(keys.value).toBe('');
  });

  it('скрытое поле: не получает фокус табом и скрыто от читалок', () => {
    const { keys } = setup();
    expect(keys.tabIndex).toBe(-1);
    expect(keys.getAttribute('aria-hidden')).toBe('true');
    expect(keys.getAttribute('spellcheck')).toBe('false');
  });
});

describe('MirrorPage: ручка', () => {
  it('loadURL — команда navigate; отказ ответа — console.warn, обещание исполняется', async () => {
    const { ref } = shownSetup();
    await expect(ref.current?.loadURL('https://example.com/')).resolves.toBeUndefined();
    expect(callsOf('pageCommand')).toEqual([{ method: 'pageCommand', args: [WORK, PAGE, { kind: 'navigate', url: 'https://example.com/' }] }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('loadURL при отказе вызова тоже исполняется', async () => {
    bridge.browser.pageCommand = async () => {
      throw new Error('ipc down');
    };
    const { ref } = shownSetup();
    await expect(ref.current?.loadURL('https://example.com/')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('reload, stop, goBack, goForward — свои команды', async () => {
    const { ref } = shownSetup();
    act(() => {
      ref.current?.reload();
      ref.current?.stop();
      ref.current?.goBack();
      ref.current?.goForward();
    });
    await waitFor(() => expect(callsOf('pageCommand')).toHaveLength(4));
    expect(callsOf('pageCommand').map((call) => (call.args[2] as { kind: string }).kind)).toEqual(['reload', 'stop', 'back', 'forward']);
  });

  it('focus() — фокус на скрытом поле', () => {
    const { ref, keys } = shownSetup();
    act(() => ref.current?.focus());
    expect(document.activeElement).toBe(keys);
  });

  it('getBoundingClientRect — рамка канваса', () => {
    const { ref } = shownSetup();
    expect(ref.current?.getBoundingClientRect()).toMatchObject({ left: 100, top: 50, width: 400, height: 300 });
  });
});

describe('MirrorPage: рамка', () => {
  it('stage задан — корень стоит по рамке', () => {
    const { getByTestId } = setup({ stage: { left: 10, top: 20, width: 300, height: 200 } });
    const root = getByTestId('mirror-page');
    expect(root.className).toContain('absolute');
    expect(root.style.left).toBe('10px');
    expect(root.style.top).toBe('20px');
    expect(root.style.width).toBe('300px');
    expect(root.style.height).toBe('200px');
  });

  it('stage: null — во всё поле', () => {
    const { getByTestId } = setup();
    const root = getByTestId('mirror-page');
    expect(root.className).toContain('h-full');
    expect(root.className).toContain('w-full');
    expect(root.style.width).toBe('');
  });
});
