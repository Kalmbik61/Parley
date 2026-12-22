import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuestBrowserCommand, GuestBrowserEvent, GuestBrowserFrame } from '@parley/protocol/remote';
import type { GuestPanel, GuestPanelListener, GuestPanelPage } from './guest-panel.js';
import type { GuestScreencast } from './guest-screencast.js';
import { createGuestContext } from './guest-context.js';
import { createGuestPresenter, type GuestContextHandler } from './guest-presenter.js';

vi.mock('./guest-context.js', () => ({ createGuestContext: vi.fn() }));
const BROWSER = { startUrl: 'https://site.example/', allowedOrigins: ['https://site.example'] };
const live: Array<Awaited<ReturnType<typeof createGuestPresenter>>> = [];
const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

async function setup(signal?: AbortSignal, initial: string[] = [BROWSER.startUrl]) {
  const infos = new Map<string, GuestPanelPage>();
  const contents = new Map<string, ReturnType<typeof makeContents>>();
  const released: string[] = [];
  let listener: GuestPanelListener | undefined;
  let nextPage = 0;
  let nextContents = 0;
  function makeContents(url: string) {
    let zoom = 1;
    return Object.assign(new EventEmitter(), {
      id: ++nextContents, isDestroyed: () => false, getZoomFactor: () => zoom,
      setZoomFactor: vi.fn((factor: number) => { zoom = factor; }),
      findInPage: vi.fn(), stopFindInPage: vi.fn(),
      getURL: () => url, isWaitingForResponse: () => false,
      navigationHistory: { getActiveIndex: () => 1, getEntryAtIndex: (): { url: string } => ({ url }) },
    });
  }
  function add(url = BROWSER.startUrl, extra: Partial<GuestPanelPage> = {}, loaded = true) {
    const id = `page-${++nextPage}`;
    infos.set(id, { pageId: id, url, title: 'Synthetic', error: null, size: { width: 1280, height: 800 }, mobile: false, shown: false, ...extra });
    if (loaded) contents.set(id, makeContents(url));
    return id;
  }
  for (const url of initial) add(url);
  const changed = () => listener?.changed();
  const close = (id: string) => {
    const c = contents.get(id); infos.delete(id); contents.delete(id); changed(); c?.emit('destroyed');
  };
  // Переход страницы панели: как настоящая, сообщает о нём событиями своего гостя.
  const travel = (id: string, url = infos.get(id)!.url) => {
    const c = contents.get(id)!;
    c.emit('did-start-navigation', { isMainFrame: true }); c.emit('did-navigate', {}, url); c.emit('dom-ready');
  };
  const panel = {
    current: vi.fn(() => true),
    allows: vi.fn(() => false),
    pages: vi.fn(() => [...infos.values()].map(info => ({ ...info }))),
    contents: vi.fn((id: string) => (contents.get(id) ?? null) as unknown as WebContents | null),
    revive: vi.fn(async (id: string) => { contents.set(id, makeContents(infos.get(id)!.url)); changed(); }),
    open: vi.fn((url: string) => { const id = add(url, {}, false); changed(); return { ok: true as const, pageId: id }; }),
    close: vi.fn(close),
    command: vi.fn<GuestPanel['command']>(async (id, command) => { travel(id, command.kind === 'navigate' ? command.url : undefined); return { ok: true }; }),
    resize: vi.fn<GuestPanel['resize']>(async (id, { width, height, mobile }) => {
      infos.set(id, { ...infos.get(id)!, size: { width, height }, mobile }); changed(); return { ok: true };
    }),
    hold: vi.fn((id: string) => () => { released.push(id); }),
    subscribe: vi.fn((next: GuestPanelListener) => { listener = next; return () => { listener = undefined; }; }),
  };
  const inspector = {
    send: vi.fn<(id: number, method: string, params?: unknown) => Promise<unknown>>(async (_id, method) => method === 'Page.getLayoutMetrics'
      ? { cssLayoutViewport: { clientWidth: 390, clientHeight: 844 } } : {}),
    startCapture: vi.fn(async () => {}), snapshot: vi.fn(() => null), responseBody: vi.fn(async () => null), onBatch: vi.fn(() => () => {}),
  };
  const sinks: Array<(bytes: Buffer) => void> = [];
  const mirror = {
    start: vi.fn<GuestScreencast['start']>(async (_id, _size, sink) => { sinks.push(sink); }),
    stop: vi.fn<GuestScreencast['stop']>(async () => {}), refresh: vi.fn<GuestScreencast['refresh']>(async () => {}),
  };
  const events: GuestBrowserEvent[] = [];
  const frames: Array<{ frame: GuestBrowserFrame; payload: Uint8Array }> = [];
  const verify = vi.fn<(pageId?: string) => Promise<boolean>>(async () => true);
  const context = { command: vi.fn<GuestContextHandler['command']>(async () => {}), invalidate: vi.fn(), dispose: vi.fn() };
  vi.mocked(createGuestContext).mockReturnValueOnce(context);
  const presenter = await createGuestPresenter({ browser: BROWSER, ...(signal ? { signal } : {}), verify, emit: m => events.push(m),
    frame: (frame, payload) => frames.push({ frame, payload }), panel: panel as unknown as GuestPanel, mirror, inspector: inspector as never });
  live.push(presenter); await tick();
  const state = () => events.filter((m): m is Extract<GuestBrowserEvent, { type: 'browser.state' }> => m.type === 'browser.state').at(-1)!;
  const first = 'page-1';
  const geometry = (id = first) => { const p = state().pages.find(p => p.pageId === id)!; return { pageId: id, geometryId: p.geometryId }; };
  return { presenter, context, panel, first, infos, contents, released, inspector, mirror, sinks, verify, events, frames, state, geometry, add, changed, close, travel,
    frame: (value: string) => { sinks.at(-1)!(Buffer.from(value)); },
    command: (m: GuestBrowserCommand) => presenter.command(m), popup: (url: string) => listener?.popup(url) };
}

afterEach(async () => { await Promise.all(live.splice(0).map(p => p.dispose())); vi.clearAllMocks(); vi.useRealTimers(); });

describe('guest presenter', () => {
  it('acknowledges ordinary pointer movement only after input and independently of frame seq', async () => {
    const t = await setup(); const geometry = t.geometry();
    t.frame('synthetic frame'); await tick();
    let finish!: (value: unknown) => void;
    const send = t.inspector.send.getMockImplementation()!;
    t.inspector.send.mockImplementation((id, method, params) => method === 'Input.dispatchMouseEvent'
      ? new Promise(resolve => { finish = resolve; }) : send(id, method, params));
    const move = t.command({ type: 'browser.move', ...geometry, seq: 37, x: 100, y: 80, inspect: false });
    await tick();
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseMoved', x: 100, y: 80, button: 'none', buttons: 0 }));
    expect(t.events.some(e => e.type === 'browser.moved')).toBe(false);
    finish({}); await move;
    expect(t.events.at(-1)).toEqual({ type: 'browser.moved', ...geometry, seq: 37, rect: null });
    expect(t.context.command).not.toHaveBeenCalled();
    expect(t.frames[0]!.frame.seq).toBe(1);
  });

  it.each([false, 'annotate'] as const)('rejects stale, hidden, foreign and out-of-frame movement, inspect=%s', async inspect => {
    const t = await setup(); const geometry = t.geometry(); t.inspector.send.mockClear(); t.verify.mockClear();
    for (const change of [{ geometryId: 'stale' }, { pageId: 'foreign-page' }, { x: 1280 }, { y: 800 }]) {
      await t.command({ type: 'browser.move', ...geometry, seq: 1, x: 10, y: 10, inspect, ...change });
    }
    await t.command({ type: 'browser.visibility', visible: false });
    await t.command({ type: 'browser.move', ...geometry, seq: 2, x: 10, y: 10, inspect });
    expect(t.context.command).not.toHaveBeenCalled();
    expect(t.inspector.send).not.toHaveBeenCalled(); expect(t.events.some(e => e.type === 'browser.moved')).toBe(false);
  });

  it('rejects mark commands with foreign geometry or a point outside the frame', async () => {
    const t = await setup(); const geometry = t.geometry();
    const mark = { type: 'browser.mark', ...geometry, seq: 1, mode: 'annotate', x: 10, y: 10, toX: 20, toY: 20 } as const;
    for (const change of [{ geometryId: 'stale' }, { pageId: 'foreign-page' }, { x: 1280 }, { toY: 800 }]) await t.command({ ...mark, ...change });
    for (const change of [{ geometryId: 'stale' }, { pageId: 'foreign-page' }]) {
      await t.command({ type: 'browser.pins', ...geometry, seq: 2, pins: [], ...change });
      await t.command({ type: 'browser.unhover', ...geometry, ...change });
    }
    expect(t.context.command).not.toHaveBeenCalled();
    await t.command(mark);
    expect(t.context.command).toHaveBeenCalledOnce();
  });

  it('refresh after a redraw captures the page and names the frame that carries it', async () => {
    const t = await setup(); const geometry = t.geometry();
    t.frame('before redraw'); await tick();
    t.mirror.refresh.mockImplementation(async () => { t.frame('after redraw'); });
    await t.command({ type: 'browser.pins', ...geometry, seq: 2, pins: [] });
    const target = t.context.command.mock.calls[0]![1];
    const frameSeq = await target.refresh();
    expect(frameSeq).toBe(t.frames.at(-1)!.frame.seq + 1);
    await t.command({ type: 'browser.ack', ...geometry, seq: t.frames.at(-1)!.frame.seq }); await tick();
    expect(t.frames.at(-1)!.frame.seq).toBe(frameSeq);
    expect(Buffer.from(t.frames.at(-1)!.payload).toString()).toContain('after redraw');
  });

  it('routes inspection through current authorization without sending pointer input', async () => {
    const t = await setup(); const geometry = t.geometry(); t.inspector.send.mockClear();
    const message = { type: 'browser.move', ...geometry, seq: 5, x: 40, y: 50, inspect: 'annotate' } as const;
    await t.command(message);
    expect(t.context.command).toHaveBeenCalledOnce();
    const [received, target] = t.context.command.mock.calls[0]!;
    expect(received).toEqual(message); expect(await target.verify()).toBe(true);
    expect(t.inspector.send).not.toHaveBeenCalled();
    await t.command({ type: 'browser.visibility', visible: false }); expect(await target.verify()).toBe(false);
    const before = t.events.length;
    vi.mocked(createGuestContext).mock.calls.at(-1)![0].emit({ type: 'browser.moved', ...geometry, seq: 5, rect: null });
    expect(t.events).toHaveLength(before);
  });

  it.each(['navigate', 'hide', 'revoke'] as const)('drops a movement acknowledgement if authorization changes during input: %s', async mode => {
    const t = await setup(); const geometry = t.geometry();
    let finish!: (value: unknown) => void;
    const send = t.inspector.send.getMockImplementation()!;
    t.inspector.send.mockImplementation((id, method, params) => method === 'Input.dispatchMouseEvent'
      ? new Promise(resolve => { finish = resolve; }) : send(id, method, params));
    const move = t.command({ type: 'browser.move', ...geometry, seq: 1, x: 10, y: 10, inspect: false });
    await tick(); expect(finish).toBeTypeOf('function');
    if (mode === 'navigate') t.contents.get(t.first)!.emit('did-start-navigation', { isMainFrame: true });
    if (mode === 'hide') await t.command({ type: 'browser.visibility', visible: false });
    if (mode === 'revoke') t.verify.mockResolvedValue(false);
    finish({}); await move;
    expect(t.events.some(e => e.type === 'browser.moved')).toBe(false);
  });

  it('tells whether its panel is still current', async () => {
    const t = await setup();
    expect(t.presenter.current()).toBe(true);
    t.panel.current.mockReturnValue(false);
    expect(t.presenter.current()).toBe(false);
  });

  it('rejects stale geometry and foreign pages before Host or CDP', async () => {
    const t = await setup(); const old = t.geometry();
    await t.command({ type: 'browser.resize', ...old, width: 390, height: 844 });
    expect(t.geometry().geometryId).not.toBe(old.geometryId);
    await tick();
    t.inspector.send.mockClear(); t.verify.mockClear();
    await t.command({ type: 'browser.input', ...old, action: { kind: 'text', text: 'устаревший' } });
    await t.command({ type: 'browser.reload', pageId: 'owner-page', geometryId: 'unknown' });
    expect(t.inspector.send).not.toHaveBeenCalled(); expect(t.verify).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toEqual({ type: 'browser.error', code: 'stale_page' });
  });

  it('sends one frame until it is acknowledged, then only the newest waiting one; the window grows with ACKs', async () => {
    vi.useFakeTimers(); const t = await setup();
    const name = (index: number) => Buffer.from(t.frames[index]!.payload).toString().trim();
    const send = async (value: string) => { t.frame(value.padEnd(1000)); await tick(); };
    const ack = async (seq: number) => { await vi.advanceTimersByTimeAsync(100); await t.command({ type: 'browser.ack', ...t.geometry(), seq }); await tick(); };
    await send('first');
    for (let i = 0; i < 500; i++) t.frame(`frame-${i}`.padEnd(1000));
    await tick(); expect(t.frames).toHaveLength(1);
    await ack(999); expect(t.frames).toHaveLength(1);
    await ack(1); expect(t.frames).toHaveLength(2); expect(name(1)).toBe('frame-499');
    // Без очереди окно выросло до двух кадров; ack второго из них освобождает и первый.
    await ack(2);
    await send('a'); await send('b'); await send('c');
    expect(t.frames).toHaveLength(4);
    await ack(4); expect(t.frames.map((_, index) => name(index)).slice(2)).toEqual(['a', 'b', 'c']);
  });

  it('drops deferred input and frames when verification loses the grant', async () => {
    const t = await setup(); let finish!: (value: boolean) => void;
    t.verify.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const action = t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'text', text: 'не выдавать' } });
    await tick(); t.frame('late'); finish(false); await action; await tick();
    expect(t.inspector.send).not.toHaveBeenCalledWith(expect.anything(), 'Input.insertText', expect.anything());
    expect(t.frames).toHaveLength(0); expect(t.released).toEqual([t.first]);
  });

  it('times out an ACK without growing the frame queue, and clears it on close', async () => {
    vi.useFakeTimers(); const t = await setup();
    t.frame('first'); await tick();
    for (let i = 0; i < 1000; i++) t.frame(`pending-${i}`);
    await tick(); await vi.advanceTimersByTimeAsync(1000);
    expect(t.frames.map(f => Buffer.from(f.payload).toString())).toEqual(['first', 'pending-999']);
    t.frame('never'); await tick(); const old = t.geometry();
    await t.command({ type: 'browser.close', ...old }); await tick();
    await t.command({ type: 'browser.ack', ...old, seq: 2 });
    await vi.advanceTimersByTimeAsync(2000); expect(t.frames).toHaveLength(2);
    expect(t.state().pages).toEqual([]); expect(t.state().activePageId).toBeNull();
  });

  it('navigation invalidates old input, old sinks and a delayed frame verification', async () => {
    const t = await setup(); const old = t.geometry(); const sink = t.sinks.at(-1)!;
    let finish!: (value: boolean) => void;
    t.verify.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    t.frame('old'); await tick();
    t.contents.get(t.first)!.emit('did-start-navigation', { url: 'https://site.example/next', isMainFrame: true });
    finish(true); await tick(); expect(t.frames).toHaveLength(0);
    t.contents.get(t.first)!.emit('did-navigate', {}, 'https://site.example/next'); await tick();
    sink(Buffer.from('stale')); await tick(); expect(t.frames).toHaveLength(0);
    expect(t.geometry().geometryId).not.toBe(old.geometryId);
    await t.command({ type: 'browser.input', ...old, action: { kind: 'text', text: 'old' } });
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
  });

  it('visibility stops delivery and returning requests a fresh frame with new geometry', async () => {
    const t = await setup(); const old = t.geometry(); const sink = t.sinks.at(-1)!;
    t.frame('first'); await tick();
    await t.command({ type: 'browser.visibility', visible: false }); await tick();
    sink(Buffer.from('hidden')); await tick(); expect(t.frames).toHaveLength(1);
    expect(t.mirror.stop).toHaveBeenCalledWith(1);
    const shots = t.mirror.refresh.mock.calls.length;
    await t.command({ type: 'browser.visibility', visible: true }); await tick();
    expect(t.geometry().geometryId).not.toBe(old.geometryId);
    expect(t.mirror.refresh.mock.calls.length).toBeGreaterThan(shots);
    t.frame('fresh'); await tick(); expect(t.frames.map(f => Buffer.from(f.payload).toString())).toEqual(['first', 'fresh']);
  });

  it('uses page-local text, Cyrillic, pointer, wheel and restricted keys', async () => {
    const t = await setup();
    await t.command({ type: 'browser.zoom', ...t.geometry(), factor: 2 }); await tick();
    for (const text of ['Вставленный текст', 'я']) await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'text', text } });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key: 'я' } });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'pointer', phase: 'down', x: 100, y: 80, button: 0 } });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'wheel', x: 100, y: 80, deltaX: 2, deltaY: 120 } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.insertText', { text: 'Вставленный текст' });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchKeyEvent', expect.objectContaining({ key: 'я', text: 'я', type: 'keyDown', modifiers: 0 }));
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ x: 50, y: 40, button: 'left', buttons: 1 }));
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseWheel', x: 50, y: 40, deltaY: 120 }));
    t.inspector.send.mockClear();
    for (const key of ['Meta', 'Control', 'Alt', 'F12', 'Paste', 'PrintScreen']) await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key } });
    expect(t.inspector.send.mock.calls.filter(c => c[1].startsWith('Input.'))).toEqual([]);
    await t.command({ type: 'browser.visibility', visible: false }); await tick();
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchKeyEvent', expect.objectContaining({ key: 'я', type: 'keyUp' }));
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ button: 'left', type: 'mouseReleased', buttons: 0 }));
  });

  it('sets the shared size through the panel at DPR 1 and maps bounded touches to its layout', async () => {
    const t = await setup(); const old = t.geometry();
    await t.command({ type: 'browser.emulate', ...old, mobile: true, width: 390, height: 844 }); await tick();
    expect(t.panel.resize).toHaveBeenCalledWith(t.first, { width: 390, height: 844, mobile: true });
    expect(t.mirror.start).toHaveBeenLastCalledWith(1, { width: 390, height: 844 }, expect.any(Function));
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'touch', phase: 'start', points: [{ id: 0, x: 195, y: 422 }] } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 0, x: 195, y: 422 }], modifiers: 0 });
    const before = t.inspector.send.mock.calls.length;
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'touch', phase: 'move', points: [{ id: 0, x: 400, y: 500 }] } });
    expect(t.inspector.send).toHaveBeenCalledTimes(before);
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'reset' } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await t.command({ type: 'browser.resize', ...t.geometry(), width: 390, height: 844 }); await tick();
    expect(t.panel.resize).toHaveBeenCalledOnce();
  });

  it('opens popups through the policy, switches tabs, navigates history and finds locally', async () => {
    const t = await setup(); const old = t.geometry();
    t.popup('https://other.example/popup'); await tick(); expect(t.panel.open).not.toHaveBeenCalled();
    t.popup('https://site.example/popup'); await tick();
    expect(t.panel.open).toHaveBeenCalledWith('https://site.example/popup');
    expect(t.state().activePageId).toBe('page-2');
    await t.command({ type: 'browser.select', ...t.geometry(t.first) }); await tick();
    expect(t.state().activePageId).toBe(t.first); expect(t.geometry().geometryId).not.toBe(old.geometryId);
    for (const type of ['browser.back', 'browser.forward', 'browser.reload'] as const) {
      const before = t.geometry().geometryId; await t.command({ type, ...t.geometry() }); await tick();
      expect(t.geometry().geometryId).not.toBe(before);
    }
    expect(t.panel.command.mock.calls.map(c => c[1].kind)).toEqual(['back', 'forward', 'reload']);
    await t.command({ type: 'browser.find', ...t.geometry(), text: 'строка', forward: false });
    expect(t.contents.get(t.first)!.findInPage).toHaveBeenCalledWith('строка', { forward: false });
  });

  it('revocation stops the stream and ignores late frame, ACK and queued navigation; the pages stay', async () => {
    const t = await setup(); const geometry = t.geometry(); const sink = t.sinks.at(-1)!;
    let finish!: (value: boolean) => void;
    t.verify.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const action = t.command({ type: 'browser.input', ...geometry, action: { kind: 'text', text: 'late' } }); await tick();
    const queued = t.command({ type: 'browser.reload', ...geometry });
    await t.presenter.dispose(); finish(true); await Promise.all([action, queued]);
    sink(Buffer.from('late')); await t.command({ type: 'browser.ack', ...geometry, seq: 1 }); await tick();
    expect(t.frames).toHaveLength(0); expect(t.panel.command).not.toHaveBeenCalled(); expect(t.panel.close).not.toHaveBeenCalled();
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
    // Снимается только сессия участника: поток окна владельца — отдельный и живёт.
    expect(t.mirror.stop).toHaveBeenCalledWith(1);
    expect(t.released).toEqual([t.first]);
  });

  it('bounds queued commands and closes a stalled operation without replay after timeout', async () => {
    vi.useFakeTimers(); const t = await setup(); const geometry = t.geometry();
    t.panel.resize.mockImplementationOnce(() => new Promise(() => {}));
    const pending = [t.command({ type: 'browser.resize', ...geometry, width: 390, height: 844 })]; await tick();
    for (let i = 0; i < 200; i++) pending.push(t.command({ type: 'browser.open', url: 'https://site.example/queued' }));
    expect(t.events.some(e => e.type === 'browser.error' && e.code === 'rate_limited')).toBe(true);
    await vi.advanceTimersByTimeAsync(10001); await Promise.all(pending);
    expect(t.released).toEqual([t.first]); expect(t.panel.open).not.toHaveBeenCalled();
  });

  it('rechecks idle grants and fails closed when Host never answers', async () => {
    vi.useFakeTimers(); const t = await setup();
    t.verify.mockImplementation(() => new Promise<boolean>(() => {}));
    await vi.advanceTimersByTimeAsync(3100);
    expect(t.released).toEqual([t.first]);
    const calls = t.verify.mock.calls.length; await vi.advanceTimersByTimeAsync(10000);
    expect(t.verify).toHaveBeenCalledTimes(calls);
  });

  it('refuses a destination outside the invitation and stays usable', async () => {
    const t = await setup();
    for (const message of [{ type: 'browser.navigate', ...t.geometry(), url: 'https://other.example/' }, { type: 'browser.open', url: 'https://other.example/' }] as const) await t.command(message);
    await tick(); expect(t.panel.command).not.toHaveBeenCalled(); expect(t.panel.open).not.toHaveBeenCalled();
    // Отказ по одному адресу, а не по всему браузеру: `unavailable` страница гостя читает как «браузера нет».
    expect(t.events.filter(e => e.type === 'browser.error').map(e => (e as { code: string }).code)).toEqual(['bad_request', 'bad_request']);
    await t.command({ type: 'browser.reload', ...t.geometry() }); expect(t.panel.command).toHaveBeenCalledWith(t.first, { kind: 'reload' });
  });

  it('refuses back, forward and reload into a page the invitation does not allow', async () => {
    const t = await setup(undefined, ['http://localhost:5173/', BROWSER.startUrl]);
    for (const type of ['browser.back', 'browser.forward', 'browser.reload'] as const) await t.command({ type, ...t.geometry() });
    expect(t.panel.command).not.toHaveBeenCalled();
    expect(t.events.filter(e => e.type === 'browser.error').map(e => (e as { code: string }).code)).toEqual(['bad_request', 'bad_request', 'bad_request']);
    expect(t.state().pages.map(p => p.url)).toEqual(['http://localhost:5173/', BROWSER.startUrl]);
  });


  it('does not touch the panel for a rejected initial grant', async () => {
    const panel = { pages: vi.fn(() => []), subscribe: vi.fn(), open: vi.fn() };
    await expect(createGuestPresenter({ browser: BROWSER, verify: async () => false, emit: vi.fn(), frame: vi.fn(), panel: panel as unknown as GuestPanel, mirror: {} as never, inspector: {} as never })).rejects.toThrow('stale_page');
    expect(panel.subscribe).not.toHaveBeenCalled(); expect(panel.open).not.toHaveBeenCalled();
  });

  it('sends the captured bytes as they are and refuses a JPEG beyond the wire limit', async () => {
    const t = await setup();
    t.frame('CSS1'); await tick();
    expect(t.frames[0]!.frame).toMatchObject({ width: 1280, height: 800, byteLength: 4 });
    expect(Buffer.from(t.frames[0]!.payload).toString()).toBe('CSS1');
    await t.command({ type: 'browser.ack', ...t.geometry(), seq: t.frames[0]!.frame.seq });
    t.sinks.at(-1)!(Buffer.alloc(512 * 1024 + 1)); await tick();
    expect(t.frames).toHaveLength(1);
    t.sinks.at(-1)!(Buffer.alloc(9 * 1024 * 1024)); await tick(); expect(t.frames).toHaveLength(1);
  });

  it('invalidates a deferred input when geometry changes during Host verification', async () => {
    const t = await setup(); const old = t.geometry(); let finish!: (value: boolean) => void;
    t.verify.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const action = t.command({ type: 'browser.input', ...old, action: { kind: 'text', text: 'stale' } }); await tick();
    await t.command({ type: 'browser.visibility', visible: false }); finish(true); await action; await tick();
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
  });

  it('opens the invitation address as the active tab unless the panel already has that site', async () => {
    const empty = await setup(undefined, []);
    expect(empty.panel.open).toHaveBeenCalledWith(BROWSER.startUrl); expect(empty.state().activePageId).toBe('page-1');
    const other = await setup(undefined, ['https://old.example/', '']);
    expect(other.panel.open).toHaveBeenCalledWith(BROWSER.startUrl); expect(other.state().activePageId).toBe('page-3');
    const same = await setup(undefined, ['https://site.example/owner']);
    expect(same.panel.open).not.toHaveBeenCalled(); expect(same.state().pages.map(p => p.url)).toEqual(['https://site.example/owner']);
  });

  it('follows the owner: the shown page is selected first, a new tab becomes active, size and address changes arrive', async () => {
    const t = await setup(undefined, []); t.close('page-1'); t.panel.revive.mockClear();
    const hidden = t.add('https://site.example/hidden'); const shown = t.add('https://site.example/shown', { shown: true }); t.changed(); await tick();
    expect(t.state().pages.map(p => p.pageId)).toEqual([hidden, shown]);
    const created = t.add(''); t.contents.delete(created); t.changed(); await tick();
    expect(t.state().activePageId).toBe(created); expect(t.panel.revive).not.toHaveBeenCalled();
    t.infos.set(created, { ...t.infos.get(created)!, url: 'https://site.example/typed' }); t.changed(); await tick();
    expect(t.panel.revive).toHaveBeenCalledWith(created);
    const before = t.geometry(created);
    t.infos.set(created, { ...t.infos.get(created)!, size: { width: 800, height: 600 } }); t.changed(); await tick();
    expect(t.geometry(created).geometryId).not.toBe(before.geometryId);
    expect(t.mirror.start).toHaveBeenLastCalledWith(expect.any(Number), { width: 800, height: 600 }, expect.any(Function));
    t.close(created); await tick();
    // Закрытая вкладка участника сменяется той, что показывает владелец.
    expect(t.state().activePageId).toBe(shown);
  });

  it('revives an unloaded page only when the guest looks at it and holds only that page', async () => {
    const t = await setup(); const second = t.add('https://site.example/second'); t.contents.delete(second); t.changed(); await tick();
    expect(t.panel.revive).toHaveBeenCalledWith(second); expect(t.panel.hold.mock.calls.map(c => c[0])).toEqual([t.first, second]);
    expect(t.released).toEqual([t.first]);
    await t.command({ type: 'browser.visibility', visible: false }); await tick(); expect(t.released).toEqual([t.first, second]);
    await t.command({ type: 'browser.visibility', visible: true }); await tick(); expect(t.panel.hold).toHaveBeenCalledTimes(3);
  });

  it('releases a held button when the grant is found revoked during that release', async () => {
    const t = await setup();
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'pointer', phase: 'down', x: 10, y: 10, button: 0 } });
    t.verify.mockResolvedValue(false);
    await t.command({ type: 'browser.visibility', visible: false }); await tick();
    expect(t.released).toContain(t.first);
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseReleased', buttons: 0 }));
  });

  it('releases held keys and buttons on the owner page when the grant ends', async () => {
    const t = await setup();
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'pointer', phase: 'down', x: 10, y: 10, button: 0 } });
    t.verify.mockResolvedValue(false); await t.presenter.dispose(); await tick();
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseReleased', buttons: 0 }));
  });



  it('coalesces repeated visibility updates while a stream start is stalled', async () => {
    const t = await setup(); let finish!: () => void;
    t.mirror.start.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
    await t.command({ type: 'browser.visibility', visible: true }); await tick();
    t.mirror.stop.mockClear(); const before = t.mirror.start.mock.calls.length;
    for (let i = 0; i < 1000; i++) await t.command({ type: 'browser.visibility', visible: true });
    await tick(); expect(t.mirror.start.mock.calls.length).toBe(before);
    expect(t.mirror.stop.mock.calls.length).toBeLessThanOrEqual(1);
    finish(); await tick(); expect(t.mirror.start.mock.calls.length).toBeLessThanOrEqual(before + 1);
  });


  it('supports Shift for selection but blocks clipboard shortcuts with held Shift', async () => {
    const t = await setup();
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key: 'Shift' } });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key: 'ArrowLeft' } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchKeyEvent', expect.objectContaining({ key: 'Shift', modifiers: 8, type: 'keyDown' }));
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchKeyEvent', expect.objectContaining({ key: 'ArrowLeft', modifiers: 8 }));
    t.inspector.send.mockClear();
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key: 'Delete' } });
    expect(t.inspector.send.mock.calls.filter(c => c[1].startsWith('Input.'))).toEqual([]);
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'up', key: 'Shift' } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.dispatchKeyEvent', expect.objectContaining({ key: 'Shift', modifiers: 0, type: 'keyUp' }));
  });


  it('disposes a presenter on abort', async () => {
    const active = new AbortController(); const t = await setup(active.signal); active.abort(); await tick();
    expect(t.released).toEqual([t.first]); expect(t.context.dispose).toHaveBeenCalledOnce();
  });


  it('routes context only to the verified selected geometry and invalidates delayed replies', async () => {
    const t = await setup(); const geometry = t.geometry();
    await t.command({ type: 'browser.capture', ...geometry, enabled: true });
    expect(t.context.command).toHaveBeenCalledOnce();
    const [message, target] = t.context.command.mock.calls[0]!;
    expect(message).toEqual({ type: 'browser.capture', ...geometry, enabled: true });
    expect(target.page.id).toBe(t.first); expect(await target.verify()).toBe(true);
    await t.command({ type: 'browser.visibility', visible: false }); await tick();
    expect(t.context.invalidate).toHaveBeenCalledWith(t.first); expect(await target.verify()).toBe(false);
    const before = t.events.length;
    vi.mocked(createGuestContext).mock.calls.at(-1)![0].emit({ type: 'browser.diagnostics', ...geometry, enabled: true, entries: [] });
    expect(t.events).toHaveLength(before);
    await t.command({ type: 'browser.mark', ...geometry, seq: 1, mode: 'annotate', x: 10, y: 10, toX: 10, toY: 10 });
    expect(t.context.command).toHaveBeenCalledOnce();
    await t.presenter.dispose(); expect(t.context.dispose).toHaveBeenCalledOnce();
  });

  it('closes an inactive tab of the panel without changing the selected tab', async () => {
    const t = await setup(); await t.command({ type: 'browser.open', url: 'https://site.example/second' }); await tick();
    expect(t.state().activePageId).toBe('page-2');
    await t.command({ type: 'browser.close', ...t.geometry(t.first) }); await tick();
    expect(t.panel.close).toHaveBeenCalledWith(t.first); expect(t.state().activePageId).toBe('page-2');
    expect(t.state().pages.map(p => p.pageId)).toEqual(['page-2']);
  });


  it('keeps remaining fingers active on a partial touch end', async () => {
    const t = await setup();
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'touch', phase: 'start', points: [{ id: 0, x: 50, y: 50 }, { id: 1, x: 100, y: 100 }] } });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'touch', phase: 'end', points: [{ id: 1, x: 100, y: 100 }] } });
    expect(t.inspector.send).toHaveBeenLastCalledWith(1, 'Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: 100, y: 100 }], modifiers: 0 });
    await t.command({ type: 'browser.input', ...t.geometry(), action: { kind: 'reset' } });
    expect(t.inspector.send).toHaveBeenLastCalledWith(1, 'Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  });


  it('hides without expiring an already prepared draft, blocks input, and rotates on return', async () => {
    const t = await setup(); const geometry = t.geometry();
    await t.command({ type: 'browser.visibility', visible: false }); await tick();
    expect(t.geometry()).toEqual(geometry);
    await t.command({ type: 'browser.input', ...geometry, action: { kind: 'text', text: 'hidden' } });
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
    await t.command({ type: 'browser.visibility', visible: true }); await tick();
    expect(t.geometry().geometryId).not.toBe(geometry.geometryId);
  });

  it('rejects arbitrary CDP, script and global input commands before the main guard', async () => {
    const t = await setup(); t.verify.mockClear(); t.inspector.send.mockClear();
    for (const bad of [
      { type: 'browser.cdp', ...t.geometry(), method: 'Runtime.evaluate', params: { expression: '1' } },
      { type: 'browser.input', ...t.geometry(), action: { kind: 'cdp', method: 'Input.dispatchKeyEvent' } },
      { type: 'browser.input', ...t.geometry(), action: { kind: 'key', phase: 'down', key: 'v', modifiers: 4 } },
    ]) await t.command(bad as unknown as GuestBrowserCommand);
    expect(t.verify).not.toHaveBeenCalled(); expect(t.inspector.send).not.toHaveBeenCalled();
    expect(t.events.filter(e => e.type === 'browser.error' && e.code === 'bad_request')).toHaveLength(3);
  });


  it('waits for the address of a page that has no document yet', async () => {
    const t = await setup(undefined, []); t.close('page-1');
    const id = t.add('https://site.example/next', {}, false);
    t.panel.revive.mockImplementationOnce(async () => {});
    t.changed(); await tick();
    const before = t.mirror.start.mock.calls.length;
    // Гость создан на about:blank: кадров пустой страницы участник не получает.
    const blank = Object.assign(new EventEmitter(), { id: 99, isDestroyed: () => false, getURL: () => 'about:blank', isWaitingForResponse: () => false });
    t.panel.contents.mockImplementation((page: string) => (page === id ? blank : null) as unknown as WebContents | null);
    t.changed(); await tick(); expect(t.mirror.start).toHaveBeenCalledTimes(before);
    blank.emit('dom-ready'); await tick(); expect(t.mirror.start).toHaveBeenCalledTimes(before + 1);
  });

  it('streams on dom-ready, preserves the stream on load stop and rejects old document input', async () => {
    const t = await setup(); const c = t.contents.get(t.first)!;
    const old = t.geometry(); const sink = t.sinks.at(-1)!; const before = t.mirror.start.mock.calls.length;
    c.emit('did-start-navigation', { isMainFrame: true }); c.emit('did-navigate', {}, 'https://site.example/new');
    await tick(); expect(t.mirror.start).toHaveBeenCalledTimes(before);
    c.emit('dom-ready'); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before + 1);
    const geometry = t.geometry();
    sink(Buffer.from('old document')); await tick(); expect(t.frames).toHaveLength(0);
    t.frame('ready document'); await tick(); expect(t.frames).toHaveLength(1);
    c.emit('did-stop-loading'); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before + 1); expect(t.geometry()).toEqual(geometry);
    await t.command({ type: 'browser.input', ...old, action: { kind: 'text', text: 'stale' } });
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
    await t.command({ type: 'browser.input', ...geometry, action: { kind: 'text', text: 'current' } });
    expect(t.inspector.send).toHaveBeenCalledWith(1, 'Input.insertText', { text: 'current' });
  });

  it('starts once when opening the first tab after all tabs were closed', async () => {
    const t = await setup(); await t.command({ type: 'browser.close', ...t.geometry() });
    const before = t.mirror.start.mock.calls.length;
    await t.command({ type: 'browser.open', url: BROWSER.startUrl }); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before + 1);
    t.frame('reopened document'); await tick(); expect(t.frames).toHaveLength(1);
  });

  it('starts once for a navigation command and keeps a newer document blocked after its late completion', async () => {
    const t = await setup(); const c = t.contents.get(t.first)!; const before = t.mirror.start.mock.calls.length;
    let finish!: (value: { ok: true }) => void;
    t.panel.command.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const navigation = t.command({ type: 'browser.navigate', ...t.geometry(), url: 'https://site.example/next' });
    await tick(); c.emit('did-start-navigation', { isMainFrame: true }); c.emit('did-navigate', {}, 'https://site.example/next');
    c.emit('dom-ready'); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before + 1);
    const ready = t.geometry();
    c.emit('did-start-navigation', { isMainFrame: true }); await tick(); const newer = t.geometry();
    finish({ ok: true }); await navigation; await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before + 1);
    await t.command({ type: 'browser.input', ...newer, action: { kind: 'text', text: 'loading' } });
    await t.command({ type: 'browser.input', ...ready, action: { kind: 'text', text: 'old' } });
    expect(t.inspector.send).not.toHaveBeenCalledWith(1, 'Input.insertText', expect.anything());
    c.emit('dom-ready'); await tick(); expect(t.mirror.start).toHaveBeenCalledTimes(before + 2);
  });

  it.each(['destroyed', 'revoked'])('does not restart a ready document after %s', async mode => {
    const t = await setup(); const c = t.contents.get(t.first)!;
    const before = t.mirror.start.mock.calls.length;
    c.emit('did-start-navigation', { isMainFrame: true });
    if (mode === 'destroyed') t.close(t.first);
    else { t.verify.mockResolvedValue(false); }
    c.emit('dom-ready'); await tick(); c.emit('did-stop-loading'); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before); expect(t.frames).toHaveLength(0);
    expect(c.listenerCount('dom-ready')).toBe(0);
  });

  it('waits for the new document to load before requesting frames after a page-initiated navigation', async () => {
    const t = await setup(); const before = t.mirror.start.mock.calls.length;
    const c = t.contents.get(t.first)!;
    c.emit('did-start-navigation', { url: 'https://site.example/next', isMainFrame: true });
    c.emit('did-navigate', {}, 'https://site.example/next'); await tick();
    expect(t.mirror.start).toHaveBeenCalledTimes(before);
    c.emit('did-stop-loading'); await tick(); expect(t.mirror.start.mock.calls.length).toBeGreaterThan(before);
  });

});
