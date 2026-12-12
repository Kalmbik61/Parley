// packages/desktop/src/main/browser/agent-input.test.ts
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { AgentOpError } from './agent-errors.js';
import { createAgentInput, createHumanInput, humanEditCommand, inputPoint, keySpec, modifierMask, viewPoint, type MouseStep } from './agent-input.js';
import type { PageInputEvent } from '../../shared/browser-types.js';
import type { Inspector } from './inspector.js';

describe('точка ввода и клавиши (этап 0, 0.4; спайк D, В6)', () => {
  it('inputPoint: без эмуляции — как есть; эмуляция — × scale; мобильная — × scale ÷ zoom', () => {
    expect(inputPoint({ x: 200, y: 230 }, null, 2)).toEqual({ x: 200, y: 230 });
    expect(inputPoint({ x: 200, y: 230 }, { scale: 0.6, mobile: false }, 2)).toEqual({ x: 120, y: 138 });
    const mobile = inputPoint({ x: 200, y: 230 }, { scale: 0.6, mobile: true }, 2);
    expect(mobile.x).toBeCloseTo(60);
    expect(mobile.y).toBeCloseTo(69);
  });

  it('keySpec: имена клавиш и символы; незнакомое — null; modifierMask', () => {
    expect(keySpec('Enter')).toEqual({ key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
    expect(keySpec('ArrowDown')).toEqual({ key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 });
    expect(keySpec('b')).toEqual({ key: 'b', code: 'KeyB', keyCode: 66, text: 'b' });
    expect(keySpec('7')).toEqual({ key: '7', code: 'Digit7', keyCode: 55, text: '7' });
    expect(keySpec('Hyper')).toBeNull();
    expect(modifierMask(['Alt', 'Shift'])).toBe(9);
    expect(modifierMask(['Meta'])).toBe(4);
  });
});

describe('AgentInput (Фокус ревью 1)', () => {
  function setup(borrow = true) {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const order: string[] = [];
    const inspector = {
      send: vi.fn(async (_id: number, method: string, params?: Record<string, unknown>) => {
        calls.push([method, params]);
        order.push(method);
        return {};
      }),
    };
    const borrowFocus = vi.fn(async () => {
      order.push('borrow');
    });
    const input = createAgentInput({ inspector, ...(borrow ? { borrowFocus } : {}) });
    const guard = { signal: new AbortController().signal, check: vi.fn() };
    const contents = { id: 7 } as unknown as WebContents;
    return { calls, order, input, guard, contents, borrowFocus };
  }

  // Путь А (решение владельца 7): 'borrow' первым; спайк В4 (3): без эмуляции фокуса страница видит blur после возврата фокуса.
  it('фокус одалживается один раз за операцию и до первой клавиши; check — перед каждым шагом', async () => {
    const { order, input, guard, contents, borrowFocus } = setup();
    await input.text(contents, 'Ann', guard);
    await input.key(contents, keySpec('Enter')!, 0, guard);
    expect(order).toEqual(['borrow', 'Emulation.setFocusEmulationEnabled', 'Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    expect(borrowFocus).toHaveBeenCalledTimes(1);
    // Одалживанию нужен guard операции: с просьбы о фокусе оно гасит нажатия человека и обрывает операцию (D1).
    expect(borrowFocus).toHaveBeenCalledWith(contents, guard);
    // Перед каждым из трёх шагов и ещё раз после одалживания фокуса.
    expect(guard.check).toHaveBeenCalledTimes(4);
  });

  it('check бросил (Stop) — ни одной команды Input после', async () => {
    const { calls, input, guard, contents } = setup();
    guard.check.mockImplementationOnce(() => {
      throw new AgentOpError('access_denied', 'paused by the human');
    });
    await expect(input.text(contents, 'Ann', guard)).rejects.toMatchObject({ code: 'access_denied' });
    expect(calls.filter(([method]) => method.startsWith('Input.'))).toEqual([]);
  });

  it('press Meta+A — selectAll; иные сочетания — без commands (буфер обмена агенту недоступен)', async () => {
    const { calls, input, guard, contents } = setup();
    await input.key(contents, keySpec('a')!, modifierMask(['Meta']), guard);
    await input.key(contents, keySpec('v')!, modifierMask(['Meta']), guard);
    const downs = calls.filter(([method, params]) => method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown').map(([, params]) => params);
    expect(downs[0]).toEqual({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4, commands: ['selectAll'] });
    expect(downs[1]).not.toHaveProperty('commands');
    expect(downs[1]).not.toHaveProperty('text');
  });

  it('мышь тоже одалживает фокус до первого шага (спайк В3: клик уводит фокус окна на <webview>)', async () => {
    const { order, input, guard, contents, borrowFocus } = setup();
    await input.mouse(contents, [{ type: 'mouseMoved', x: 1, y: 2 }], 0, guard);
    expect(order).toEqual(['borrow', 'Emulation.setFocusEmulationEnabled', 'Input.dispatchMouseEvent']);
    expect(borrowFocus).toHaveBeenCalledTimes(1);
  });

  it('mouse — шаги по порядку с модификаторами; отмена signal между шагами — остальные не уходят', async () => {
    const { calls, input, contents } = setup(false);
    const controller = new AbortController();
    const guard = {
      signal: controller.signal,
      check: vi.fn(() => {
        if (calls.length === 1) controller.abort();
        controller.signal.throwIfAborted();
      }),
    };
    await expect(
      input.mouse(contents, [{ type: 'mouseMoved', x: 1, y: 2 }, { type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1 }], 0, guard),
    ).rejects.toThrow();
    expect(calls.map(([, params]) => params?.type)).toEqual(['mouseMoved']);
  });

  it('обрыв после mousePressed — один mouseReleased мимо guard; после keyDown — один keyUp (рецензия m6, Фокус ревью 8)', async () => {
    const { calls, input, contents } = setup(false);
    const controller = new AbortController();
    const guard = {
      signal: controller.signal,
      check: vi.fn(() => {
        if (calls.some(([, p]) => p?.type === 'mousePressed')) controller.abort();
        controller.signal.throwIfAborted();
      }),
    };
    const steps: MouseStep[] = [
      { type: 'mouseMoved', x: 1, y: 2 },
      { type: 'mousePressed', x: 1, y: 2, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseMoved', x: 50, y: 2, buttons: 1 },
      { type: 'mouseReleased', x: 99, y: 2, button: 'left', clickCount: 1 },
    ];
    await expect(input.mouse(contents, steps, 0, guard)).rejects.toThrow();
    expect(calls.map(([, p]) => [p?.type, p?.x])).toEqual([['mouseMoved', 1], ['mousePressed', 1], ['mouseReleased', 1]]);
  });

  it('обрыв между keyDown и keyUp — один keyUp мимо guard', async () => {
    const { calls, input, contents } = setup(false);
    const controller = new AbortController();
    const guard = {
      signal: controller.signal,
      check: vi.fn(() => {
        if (calls.some(([, p]) => p?.type === 'keyDown')) controller.abort();
        controller.signal.throwIfAborted();
      }),
    };
    await expect(input.key(contents, keySpec('b')!, 0, guard)).rejects.toThrow();
    expect(calls.map(([, p]) => p?.type)).toEqual(['keyDown', 'keyUp']);
  });

  it('тишина клавиатуры — после одалживания фокуса и перед каждой командой Input; человек печатает при одолженном фокусе — ни одной команды (рецензия пачки 3)', async () => {
    const { calls, order, input, contents } = setup();
    const keyboardQuiet = vi.fn(() => {
      order.push('quiet');
      if (calls.some(([method]) => method === 'Input.insertText')) throw new AgentOpError('human_busy', 'The human is typing: retry in a moment.');
    });
    const guard = { signal: new AbortController().signal, check: vi.fn(), keyboardQuiet };
    await input.text(contents, 'Ann', guard);
    expect(order).toEqual(['borrow', 'Emulation.setFocusEmulationEnabled', 'quiet', 'Input.insertText']);
    await expect(input.key(contents, keySpec('Enter')!, 0, guard)).rejects.toMatchObject({ code: 'human_busy' });
    expect(calls.filter(([method]) => method === 'Input.dispatchKeyEvent')).toEqual([]);
  });

  it('Stop пришёл, пока окно одалживало фокус, — ни одной команды Input (рецензия пачки 2)', async () => {
    const { calls, input, contents, borrowFocus } = setup();
    const controller = new AbortController();
    const guard = { signal: controller.signal, check: vi.fn(() => controller.signal.throwIfAborted()) };
    borrowFocus.mockImplementationOnce(async () => {
      controller.abort(new AgentOpError('access_denied', 'Stopped by the human (paused by the human).'));
    });
    await expect(input.text(contents, 'Ann', guard)).rejects.toMatchObject({ code: 'access_denied' });
    expect(calls.filter(([method]) => method.startsWith('Input.'))).toEqual([]);
  });

  it('borrowFocus бросил tab_hidden (окно не поставило фокус) или human_busy (человек печатает) — ни одной команды Input (Фокус ревью 1, 2)', async () => {
    const { calls, input, guard, contents, borrowFocus } = setup();
    borrowFocus.mockRejectedValueOnce(new AgentOpError('tab_hidden', 'Page t1 could not take keyboard focus: ask the human to show the page.'));
    await expect(input.text(contents, 'Ann', guard)).rejects.toMatchObject({ code: 'tab_hidden' });
    expect(calls.filter(([method]) => method.startsWith('Input.'))).toEqual([]);
  });

  it('viewPoint — точка для окна в пикселях элемента <webview> (рецензия m8, спайк В6): × zoom без эмуляции; × scale × zoom при эмуляции; мобильная — × scale', () => {
    expect(viewPoint({ x: 200, y: 230 }, null, 2)).toEqual({ x: 400, y: 460 });
    expect(viewPoint({ x: 200, y: 230 }, { scale: 0.6, mobile: false }, 1)).toEqual({ x: 120, y: 138 });
    const zoomed = viewPoint({ x: 200, y: 230 }, { scale: 0.6, mobile: false }, 2); // масштаб страницы 2 при эмуляции — × scale × zoom (спайк: 0,864 = 0,6 × 1,44)
    expect(zoomed.x).toBeCloseTo(240);
    expect(zoomed.y).toBeCloseTo(276);
    expect(viewPoint({ x: 200, y: 230 }, { scale: 0.6, mobile: true }, 2)).toEqual({ x: 120, y: 138 }); // мобильная: масштаб страницы на раскладку не влияет
  });
});

describe('AgentInput с ready: документ страницы сервиса рисует кадр до ввода (задача 1.6b)', () => {
  function setup() {
    const order: string[] = [];
    const inspector = {
      send: vi.fn(async (_id: number, method: string, params?: Record<string, unknown>) => {
        order.push(typeof params?.type === 'string' ? params.type : method);
        return {};
      }),
    };
    const ready = vi.fn<(contents: WebContents) => Promise<void>>(async () => {
      order.push('ready');
    });
    const input = createAgentInput({
      inspector: inspector as unknown as Pick<Inspector, 'send'>,
      borrowFocus: async () => {
        order.push('borrow');
      },
      ready,
    });
    const controller = new AbortController();
    const guard = {
      signal: controller.signal,
      check: vi.fn(() => controller.signal.throwIfAborted()),
      keyboardQuiet: vi.fn(() => {
        order.push('quiet');
      }),
    };
    const contents = { id: 7 } as unknown as WebContents;
    return { order, ready, input, controller, guard, contents };
  }

  it('зовётся после шага фокуса и перед каждой командой Input, раньше проверки тишины', async () => {
    const { order, input, guard, contents, ready } = setup();
    await input.text(contents, 'Ann', guard);
    await input.key(contents, keySpec('Enter')!, 0, guard);
    await input.mouse(contents, [{ type: 'mouseMoved', x: 1, y: 2 }], 0, guard);
    expect(order).toEqual([
      'borrow', 'Emulation.setFocusEmulationEnabled',
      'ready', 'quiet', 'Input.insertText',
      'ready', 'quiet', 'keyDown',
      'ready', 'quiet', 'keyUp',
      'ready', 'quiet', 'mouseMoved',
    ]);
    expect(ready).toHaveBeenCalledWith(contents);
  });

  it('Stop пришёл, пока страница рисовала кадр, — guard.check после ожидания обрывает ввод', async () => {
    const { order, input, controller, guard, contents, ready } = setup();
    ready.mockImplementationOnce(async () => {
      controller.abort(new AgentOpError('access_denied', 'Stopped by the human (paused by the human).'));
    });
    await expect(input.text(contents, 'Ann', guard)).rejects.toMatchObject({ code: 'access_denied' });
    expect(order).toEqual(['borrow', 'Emulation.setFocusEmulationEnabled']);
  });

  it.each([
    ['кнопки', 'mousePressed', 'mouseReleased'],
    ['клавиши', 'keyDown', 'keyUp'],
  ])('отпускание %s мимо guard кадра не ждёт', async (name, down, up) => {
    const { order, input, controller, guard, contents, ready } = setup();
    ready.mockImplementation(async () => {
      if (order.includes(down)) controller.abort(new AgentOpError('access_denied', 'Stopped by the human.'));
    });
    const gesture =
      name === 'клавиши'
        ? input.key(contents, keySpec('b')!, 0, guard)
        : input.mouse(contents, [{ type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1 }, { type: 'mouseReleased', x: 1, y: 2, button: 'left', clickCount: 1 }], 0, guard);
    await expect(gesture).rejects.toMatchObject({ code: 'access_denied' });
    expect(order.filter((step) => step === up)).toHaveLength(1);
    // Два вызова — перед нажатием и перед отпусканием по guard; третьего, ради отпускания мимо него, нет.
    expect(ready).toHaveBeenCalledTimes(2);
  });
});

describe('humanEditCommand: закрытая таблица команд правки', () => {
  const META = 4;
  const ALT = 1;
  const SHIFT = 8;
  const CONTROL = 2;

  it('Meta: движение, выделение и удаление; Shift добавляет суффикс выделения', () => {
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', META)).toBe('moveToLeftEndOfLine');
    expect(humanEditCommand('ArrowRight', 'ArrowRight', META)).toBe('moveToRightEndOfLine');
    expect(humanEditCommand('ArrowUp', 'ArrowUp', META)).toBe('moveToBeginningOfDocument');
    expect(humanEditCommand('ArrowDown', 'ArrowDown', META)).toBe('moveToEndOfDocument');
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', META | SHIFT)).toBe('moveToLeftEndOfLine' + 'AndModifySelection');
    expect(humanEditCommand('ArrowRight', 'ArrowRight', META | SHIFT)).toBe('moveToRightEndOfLine' + 'AndModifySelection');
    expect(humanEditCommand('ArrowUp', 'ArrowUp', META | SHIFT)).toBe('moveToBeginningOfDocument' + 'AndModifySelection');
    expect(humanEditCommand('ArrowDown', 'ArrowDown', META | SHIFT)).toBe('moveToEndOfDocument' + 'AndModifySelection');
    expect(humanEditCommand('Backspace', 'Backspace', META)).toBe('deleteToBeginningOfLine');
  });

  it('Meta + буква: a, c, x, z, ⇧z; v и прочие — null; русская раскладка — по code', () => {
    expect(humanEditCommand('a', 'KeyA', META)).toBe('selectAll');
    expect(humanEditCommand('A', 'KeyA', META)).toBe('selectAll');
    expect(humanEditCommand('c', 'KeyC', META)).toBe('copy');
    expect(humanEditCommand('x', 'KeyX', META)).toBe('cut');
    expect(humanEditCommand('z', 'KeyZ', META)).toBe('undo');
    expect(humanEditCommand('z', 'KeyZ', META | SHIFT)).toBe('redo');
    expect(humanEditCommand('ф', 'KeyA', META)).toBe('selectAll');
    expect(humanEditCommand('я', 'KeyZ', META | SHIFT)).toBe('redo');
    expect(humanEditCommand('v', 'KeyV', META)).toBeNull();
    expect(humanEditCommand('b', 'KeyB', META)).toBeNull();
    // Без латинской буквы и без `code` вида KeyX команды нет.
    expect(humanEditCommand('ф', 'Digit1', META)).toBeNull();
    // ⌘⇧A, ⌘⇧C, ⌘⇧X — другие сочетания: команд нет.
    expect(humanEditCommand('a', 'KeyA', META | SHIFT)).toBeNull();
  });

  it('Alt: слова и удаление слова; с Meta или Control — null', () => {
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', ALT)).toBe('moveWordLeft');
    expect(humanEditCommand('ArrowRight', 'ArrowRight', ALT)).toBe('moveWordRight');
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', ALT | SHIFT)).toBe('moveWordLeft' + 'AndModifySelection');
    expect(humanEditCommand('ArrowRight', 'ArrowRight', ALT | SHIFT)).toBe('moveWordRight' + 'AndModifySelection');
    expect(humanEditCommand('Backspace', 'Backspace', ALT)).toBe('deleteWordBackward');
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', META | ALT)).toBeNull();
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', ALT | CONTROL)).toBeNull();
  });

  it('всё остальное — null: без модификаторов, Control, Shift, чужие клавиши', () => {
    expect(humanEditCommand('a', 'KeyA', 0)).toBeNull();
    expect(humanEditCommand('a', 'KeyA', CONTROL)).toBeNull();
    expect(humanEditCommand('ArrowLeft', 'ArrowLeft', SHIFT)).toBeNull();
    expect(humanEditCommand('Enter', 'Enter', META)).toBeNull();
    expect(humanEditCommand('Delete', 'Delete', ALT)).toBeNull();
    expect(humanEditCommand('a', 'KeyA', META | CONTROL)).toBeNull();
  });
});

describe('createHumanInput: ввод человека в страницу сервиса', () => {
  type Sent = { id: number; method: string; params?: Record<string, unknown> };

  function guest(id: number, zoom = 1) {
    return { id, destroyed: false, isDestroyed() { return this.destroyed; }, getZoomFactor: () => zoom } as unknown as WebContents & { destroyed: boolean };
  }

  function setup(options: { view?: { width: number; height: number } | null; fit?: { scale: number; mobile: boolean } | null; platform?: NodeJS.Platform; layout?: { clientWidth: number; clientHeight: number } | 'reject'; reject?: (method: string) => boolean } = {}) {
    const sent: Sent[] = [];
    const acted = vi.fn();
    const gates: Array<() => void> = [];
    const inspector = {
      send: vi.fn(async (id: number, method: string, params?: Record<string, unknown>): Promise<unknown> => {
        sent.push({ id, method, ...(params === undefined ? {} : { params }) });
        if (method === 'Page.getLayoutMetrics') {
          if (options.layout === 'reject') throw new Error('no metrics');
          return { cssLayoutViewport: options.layout ?? { clientWidth: 980, clientHeight: 2122 } };
        }
        if (options.reject?.(method) === true) throw new Error('refused');
        return {};
      }),
    };
    const human = createHumanInput({
      inspector: inspector as never,
      viewSize: () => (options.view === undefined ? { width: 400, height: 900 } : options.view),
      fitOf: () => options.fit ?? null,
      acted,
      ...(options.platform === undefined ? { platform: 'darwin' as const } : { platform: options.platform }),
    });
    return { human, sent, acted, inspector, gates };
  }

  const mouse = (type: 'move' | 'down' | 'up', patch: Partial<Extract<PageInputEvent, { kind: 'mouse' }>> = {}): PageInputEvent => ({ kind: 'mouse', type, fx: 0.5, fy: 0.5, button: 0, buttons: 0, clickCount: 1, modifiers: 0, ...patch });
  const key = (type: 'down' | 'up', k: string, patch: Partial<Extract<PageInputEvent, { kind: 'key' }>> = {}): PageInputEvent => ({ kind: 'key', type, key: k, code: patch.code ?? '', keyCode: 0, modifiers: 0, ...patch });
  const paramsOf = (sent: Sent[], method: string): Array<Record<string, unknown> | undefined> => sent.filter((item) => item.method === method).map((item) => item.params);

  it('мышь: представление 400 × 900, масштаб 1,25 — без эмуляции и с fit не мобильной (160; 360), button left', async () => {
    for (const fit of [null, { scale: 1, mobile: false }]) {
      const { human, sent } = setup({ fit });
      await human.send(guest(7, 1.25), [mouse('down')]);
      expect(sent).toEqual([{ id: 7, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 160, y: 360, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 } }]);
    }
  });

  it('мобильная fit: точка от области вёрстки (392; 848,8); getLayoutMetrics один на пачку с мышью и ни одного без неё', async () => {
    const { human, sent } = setup({ fit: { scale: 1, mobile: true } });
    await human.send(guest(7, 1.25), [mouse('move'), mouse('down'), mouse('up')]);
    expect(sent.filter((item) => item.method === 'Page.getLayoutMetrics')).toHaveLength(1);
    const points = paramsOf(sent, 'Input.dispatchMouseEvent').map((params) => [params?.x, params?.y]);
    expect(points).toHaveLength(3);
    for (const [x, y] of points) {
      expect(x).toBeCloseTo(392);
      expect(y).toBeCloseTo(848.8);
    }
    sent.length = 0;
    await human.send(guest(7, 1.25), [key('down', 'a')]);
    expect(sent.map((item) => item.method)).toEqual(['Input.dispatchKeyEvent']);
  });

  it('мобильная fit: отказ getLayoutMetrics — мышь и колесо пропущены, клавиша той же пачки ушла', async () => {
    const { human, sent } = setup({ fit: { scale: 1, mobile: true }, layout: 'reject' });
    await human.send(guest(7), [mouse('down'), { kind: 'wheel', fx: 0.5, fy: 0.5, dx: 0, dy: 10, modifiers: 0 }, key('down', 'a')]);
    expect(sent.map((item) => item.method)).toEqual(['Page.getLayoutMetrics', 'Input.dispatchKeyEvent']);
  });

  it('viewSize дал null — мышь и колесо пропущены, клавиша и текст той же пачки ушли', async () => {
    const { human, sent } = setup({ view: null });
    await human.send(guest(7), [mouse('down'), { kind: 'wheel', fx: 0.5, fy: 0.5, dx: 0, dy: 10, modifiers: 0 }, key('down', 'a'), { kind: 'text', text: 'Я' }]);
    expect(sent.map((item) => item.method)).toEqual(['Input.dispatchKeyEvent', 'Input.insertText']);
  });

  it('move: button по buttons (1 — left, 2 — right, 4 — middle, 0 — none)', async () => {
    const { human, sent } = setup();
    await human.send(guest(7), [1, 2, 4, 0].map((buttons) => mouse('move', { buttons })));
    expect(paramsOf(sent, 'Input.dispatchMouseEvent').map((params) => [params?.type, params?.buttons, params?.button])).toEqual([
      ['mouseMoved', 1, 'left'],
      ['mouseMoved', 2, 'right'],
      ['mouseMoved', 4, 'middle'],
      ['mouseMoved', 0, 'none'],
    ]);
  });

  it('down и up: кнопки 0, 1, 2 — left, middle, right; clickCount 0 → 1, 2 → 2', async () => {
    const { human, sent } = setup();
    await human.send(guest(7), [
      mouse('down', { button: 0, clickCount: 0 }),
      mouse('up', { button: 1, clickCount: 1 }),
      mouse('down', { button: 2, clickCount: 2, buttons: 2 }),
    ]);
    expect(paramsOf(sent, 'Input.dispatchMouseEvent').map((params) => [params?.type, params?.button, params?.buttons, params?.clickCount])).toEqual([
      ['mousePressed', 'left', 0, 1],
      ['mouseReleased', 'middle', 0, 1],
      ['mousePressed', 'right', 2, 2],
    ]);
  });

  it('wheel при масштабе 1,25: точка делится на масштаб, дельты — как пришли', async () => {
    const { human, sent } = setup();
    await human.send(guest(7, 1.25), [{ kind: 'wheel', fx: 0.5, fy: 0.5, dx: 5, dy: -120, modifiers: 2 }]);
    expect(sent).toEqual([{ id: 7, method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 160, y: 360, modifiers: 2, deltaX: 5, deltaY: -120 } }]);
  });

  it('клавиша: символ — text; Enter — «\\r»; ArrowLeft и Tab — без text; Control + a — без text и commands; up — без text и commands', async () => {
    const { human, sent } = setup();
    await human.send(guest(7), [
      key('down', 'a', { code: 'KeyA', keyCode: 65 }),
      key('down', 'Я', { code: 'KeyZ', keyCode: 90 }),
      key('down', 'Enter', { code: 'Enter', keyCode: 13 }),
      key('down', 'ArrowLeft', { code: 'ArrowLeft', keyCode: 37 }),
      key('down', 'Tab', { code: 'Tab', keyCode: 9 }),
      key('down', 'a', { code: 'KeyA', keyCode: 65, modifiers: 2 }),
      key('up', 'a', { code: 'KeyA', keyCode: 65 }),
    ]);
    const all = paramsOf(sent, 'Input.dispatchKeyEvent');
    expect(all[0]).toEqual({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a' });
    expect(all[1]).toMatchObject({ key: 'Я', text: 'Я' });
    expect(all[2]).toMatchObject({ key: 'Enter', text: '\r' });
    expect(all[3]).toEqual({ type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 0 });
    expect(all[4]).toEqual({ type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 0 });
    expect(all[5]).toEqual({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    expect(all[6]).toEqual({ type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0 });
  });

  it('macOS: ⌘A уходит commands без text, ⌘V — без commands и без text; win32 commands не шлёт никогда', async () => {
    const mac = setup();
    await mac.human.send(guest(7), [key('down', 'a', { code: 'KeyA', keyCode: 65, modifiers: 4 }), key('down', 'v', { code: 'KeyV', keyCode: 86, modifiers: 4 }), key('up', 'a', { code: 'KeyA', keyCode: 65, modifiers: 4 })]);
    const macParams = paramsOf(mac.sent, 'Input.dispatchKeyEvent');
    expect(macParams[0]).toEqual({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4, commands: ['selectAll'] });
    expect(macParams[1]).toEqual({ type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 4 });
    expect(macParams[2]).not.toHaveProperty('commands');
    const win = setup({ platform: 'win32' });
    await win.human.send(guest(7), [key('down', 'a', { code: 'KeyA', keyCode: 65, modifiers: 4 }), key('down', 'ArrowLeft', { code: 'ArrowLeft', keyCode: 37, modifiers: 4 }), key('down', 'a', { code: 'KeyA', keyCode: 65, modifiers: 1 })]);
    for (const params of paramsOf(win.sent, 'Input.dispatchKeyEvent')) expect(params).not.toHaveProperty('commands');
  });

  it('text — Input.insertText', async () => {
    const { human, sent } = setup();
    await human.send(guest(7), [{ kind: 'text', text: 'привет' }]);
    expect(sent).toEqual([{ id: 7, method: 'Input.insertText', params: { text: 'привет' } }]);
  });

  it('порядок: две пачки подряд без await идут по порядку, вторая — после ответа последней команды первой; два гостя идут одновременно', async () => {
    const log: string[] = [];
    const pending = new Map<string, () => void>();
    const inspector = {
      send: vi.fn((id: number, method: string, params?: Record<string, unknown>): Promise<unknown> => {
        const name = `${id}:${String(params?.text ?? params?.key ?? method)}`;
        log.push(`start ${name}`);
        return new Promise((resolve) => {
          pending.set(name, () => {
            log.push(`end ${name}`);
            resolve({});
          });
        });
      }),
    };
    const human = createHumanInput({ inspector: inspector as never, viewSize: () => null, fitOf: () => null, acted: () => undefined, platform: 'darwin' });
    const a = guest(1);
    const b = guest(2);
    const first = human.send(a, [{ kind: 'text', text: 'a1' }, { kind: 'text', text: 'a2' }]);
    const second = human.send(a, [{ kind: 'text', text: 'a3' }]);
    const other = human.send(b, [{ kind: 'text', text: 'b1' }]);
    await vi.waitFor(() => expect(log).toEqual(['start 1:a1', 'start 2:b1']));
    pending.get('2:b1')?.();
    await other;
    pending.get('1:a1')?.();
    await vi.waitFor(() => expect(log).toContain('start 1:a2'));
    expect(log).not.toContain('start 1:a3');
    pending.get('1:a2')?.();
    await first;
    await vi.waitFor(() => expect(log).toContain('start 1:a3'));
    pending.get('1:a3')?.();
    await second;
    expect(log).toEqual(['start 1:a1', 'start 2:b1', 'end 2:b1', 'end 1:a1', 'start 1:a2', 'end 1:a2', 'start 1:a3', 'end 1:a3']);
  });

  it('acted: один раз на пачку с down, up, wheel, key или text — до первой команды; пачка из одних move — ни разу', async () => {
    const wheel: PageInputEvent = { kind: 'wheel', fx: 0.5, fy: 0.5, dx: 0, dy: 1, modifiers: 0 };
    const batches: PageInputEvent[][] = [[mouse('down')], [mouse('up')], [wheel], [key('down', 'a')], [key('up', 'a')], [{ kind: 'text', text: 'x' }], [mouse('move'), mouse('down'), key('down', 'a')]];
    for (const events of batches) {
      const { human, sent, acted } = setup();
      const order: string[] = [];
      acted.mockImplementation(() => order.push(`acted after ${sent.length} commands`));
      const contents = guest(7);
      const done = human.send(contents, events);
      expect(acted).toHaveBeenCalledTimes(1);
      expect(acted).toHaveBeenCalledWith(contents);
      await done;
      expect(order).toEqual(['acted after 0 commands']);
    }
    const quiet = setup();
    await quiet.human.send(guest(7), [mouse('move'), mouse('move', { fx: 0.1 })]);
    expect(quiet.acted).not.toHaveBeenCalled();
    expect(quiet.sent).toHaveLength(2);
  });

  it('отказ команды не выходит из send, следующие события пачки уходят; сбой acted ввод не теряет', async () => {
    const { human, sent } = setup({ reject: (method) => method === 'Input.dispatchMouseEvent' });
    await expect(human.send(guest(7), [mouse('down'), key('down', 'a'), { kind: 'text', text: 'b' }])).resolves.toBeUndefined();
    expect(sent.map((item) => item.method)).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText']);
    const failing = createHumanInput({ inspector: { send: vi.fn(async () => ({})) } as never, viewSize: () => null, fitOf: () => null, acted: () => { throw new Error('boom'); } });
    await expect(failing.send(guest(7), [{ kind: 'text', text: 'x' }])).resolves.toBeUndefined();
  });

  it('уничтоженный гость — ни одной команды; уничтожен посреди пачки — остаток не уходит', async () => {
    const dead = guest(7);
    dead.destroyed = true;
    const first = setup();
    await first.human.send(dead, [mouse('down'), key('down', 'a'), { kind: 'text', text: 'x' }]);
    expect(first.sent).toEqual([]);
    const live = guest(8);
    const second = setup();
    second.inspector.send.mockImplementationOnce(async () => {
      live.destroyed = true;
      return {};
    });
    await second.human.send(live, [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }]);
    expect(second.inspector.send).toHaveBeenCalledTimes(1);
  });
});
