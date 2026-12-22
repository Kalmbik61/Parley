// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guestClientMessageSchema, type GuestServerMessage } from '@parley/protocol/remote';
import type { GuestAdapter, GuestConnectionState, GuestFramePayload } from './platform.js';
import { GuestBrowser, type GuestBrowserContextSlotProps } from './GuestBrowser.js';

const page = { pageId: 'page_one', geometryId: 'geometry_one', url: 'https://example.test/', title: 'Synthetic page', error: null };
const frame = { type: 'browser.frame' as const, pageId: page.pageId, geometryId: page.geometryId, seq: 1, width: 800, height: 600, mime: 'image/jpeg' as const, byteLength: 3 };
let draws: ReturnType<typeof vi.fn>;
let animation: Map<number, FrameRequestCallback>;
let nextAnimation: number;
let resize: ResizeObserverCallback;
beforeEach(() => {
  draws = vi.fn(); animation = new Map(); nextAnimation = 0;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draws, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })));
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { animation.set(++nextAnimation, fn); return nextAnimation; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => animation.delete(id));
  vi.stubGlobal('ResizeObserver', class { constructor(fn: ResizeObserverCallback) { resize = fn; } observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function paint() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { const callbacks = [...animation.values()]; animation.clear(); callbacks.forEach(fn => fn(0)); });
  // The acknowledgement is a task queued from that animation frame.
  await act(async () => { if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0); else await new Promise(resolve => setTimeout(resolve, 0)); });
}
function fixture(visible = true, context?: (props: GuestBrowserContextSlotProps) => React.ReactNode, extendedInput?: boolean) {
  let state: GuestConnectionState = { status: 'connected', browser: true, connectionId: 1, ...(extendedInput === undefined ? {} : { extendedInput }) };
  const events = new Set<(m: GuestServerMessage) => void>();
  const frames = new Set<(f: GuestFramePayload) => void>();
  const states = new Set<() => void>();
  const adapter: GuestAdapter = {
    exchange: vi.fn(), send: vi.fn(message => { guestClientMessageSchema.parse(message); }), connect: vi.fn(), dispose: vi.fn(), leave: vi.fn(), getState: () => state,
    subscribe: fn => { events.add(fn); return () => { events.delete(fn); }; },
    subscribeFrame: fn => { frames.add(fn); return () => { frames.delete(fn); }; },
    subscribeState: fn => { states.add(fn); return () => { states.delete(fn); }; },
  };
  const props = { adapter, language: 'en' as const, visible, onDraftAttachments: vi.fn(), renderContext: context };
  const view = render(<GuestBrowser {...props} />);
  return {
    ...view, adapter,
    show(value: boolean) { view.rerender(<GuestBrowser {...props} visible={value} />); },
    state(value: GuestConnectionState) { act(() => { state = value; states.forEach(fn => fn()); }); },
    event(message: GuestServerMessage) { act(() => events.forEach(fn => fn(message))); },
    frame(value = frame) { act(() => frames.forEach(fn => fn({ frame: value, payload: new Uint8Array([1, 2, 3]) }))); },
    announceAndFrame(value = frame) { act(() => {
      events.forEach(fn => fn({ type: 'browser.state', pages: [{ ...page, geometryId: value.geometryId }], activePageId: page.pageId }));
      frames.forEach(fn => fn({ frame: value, payload: new Uint8Array([1, 2, 3]) }));
    }); },
    pages(pages = [page], activePageId: string | null = page.pageId) { act(() => events.forEach(fn => fn({ type: 'browser.state', pages, activePageId }))); },
    messages() { return vi.mocked(adapter.send).mock.calls.map(([message]) => message); },
  };
}
async function shown(extendedInput?: boolean) { const f = fixture(true, undefined, extendedInput); f.pages(); f.frame(); await paint(); return f; }

function mouseCanvas() {
  const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 400, height: 300 } as DOMRect);
  return canvas;
}
const hoverRect = { x: 100, y: 100, width: 200, height: 100 };
function moved(f: Awaited<ReturnType<typeof shown>>, seq: number, rect: typeof hoverRect | null = hoverRect) {
  f.event({ type: 'browser.moved', pageId: page.pageId, geometryId: page.geometryId, seq, rect });
}

it('bounds a slow mouse stream to one in flight and the latest pending position without waiting for frames', async () => {
  const f = await shown(), canvas = mouseCanvas();
  for (let x = 21; x <= 220; x++) fireEvent.pointerMove(canvas, { clientX: x, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().filter(m => m.type === 'browser.move')).toEqual([
    { type: 'browser.move', pageId: page.pageId, geometryId: page.geometryId, seq: 1, x: 2, y: 140, inspect: false },
  ]);
  expect(f.messages().filter(m => m.type === 'browser.input')).toEqual([]);
  moved(f, 99, null);
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(1);
  moved(f, 1, null);
  expect(f.messages().at(-1)).toEqual({ type: 'browser.move', pageId: page.pageId, geometryId: page.geometryId, seq: 2, x: 400, y: 140, inspect: false });
  moved(f, 2, null);
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(2);
});

it.each(['down', 'up'] as const)('sends mouse %s immediately and discards queued movement before it', async phase => {
  const f = await shown(), canvas = mouseCanvas();
  const pointer = { clientX: 100, clientY: 100, pointerType: 'mouse', pointerId: 1, button: 0 };
  if (phase === 'up') fireEvent.pointerDown(canvas, pointer);
  fireEvent.pointerMove(canvas, { ...pointer, buttons: phase === 'up' ? 1 : 0 });
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 120, buttons: phase === 'up' ? 1 : 0 });
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(1);
  if (phase === 'down') fireEvent.pointerDown(canvas, pointer); else fireEvent.pointerUp(canvas, pointer);
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.input', action: { kind: 'pointer', phase, x: 160, y: 140 } });
  const count = f.messages().length;
  moved(f, 1, null);
  expect(f.messages()).toHaveLength(count);
});

it.each(['geometry', 'page', 'hide'])('resumes movement after %s even if the invalidated target never acknowledges', async boundary => {
  const f = await shown(), canvas = mouseCanvas();
  fireEvent.pointerMove(canvas, { clientX: 100, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(1);
  if (boundary === 'hide') { f.show(false); f.show(true); }
  const fresh = { ...frame, geometryId: boundary === 'geometry' ? 'geometry_fresh' : frame.geometryId, pageId: boundary === 'page' ? 'page_two' : frame.pageId };
  f.pages([{ ...page, pageId: fresh.pageId, geometryId: fresh.geometryId }], fresh.pageId);
  f.frame(fresh); await paint();
  fireEvent.pointerMove(canvas, { clientX: 120, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.move', geometryId: fresh.geometryId, seq: 2, x: 200 });
  fireEvent.pointerMove(canvas, { clientX: 130, clientY: 100, pointerType: 'mouse' });
  const count = f.messages().length; moved(f, 1);
  fireEvent.pointerMove(canvas, { clientX: 140, clientY: 100, pointerType: 'mouse' });
  expect(f.messages()).toHaveLength(count);
  f.event({ type: 'browser.moved', pageId: fresh.pageId, geometryId: fresh.geometryId, seq: 2, rect: null });
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.move', pageId: fresh.pageId, geometryId: fresh.geometryId, seq: 3, x: 240 });
});

it('leaves Escape in the chat field available while browser selection is active', async () => {
  const f = await shown();
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' }));
  render(<textarea aria-label="Chat message" />);
  const chat = screen.getByRole('textbox', { name: 'Chat message' });
  chat.focus();
  const count = f.messages().length;
  expect(fireEvent.keyDown(chat, { key: 'Escape' })).toBe(true);
  expect(document.activeElement).toBe(chat);
  expect(screen.getByRole('button', { name: 'Annotate' }).getAttribute('aria-pressed')).toBe('true');
  expect(f.messages()).toHaveLength(count);
});

it('keeps dragging through acknowledged moves and does not send its queued tail after release', async () => {
  const f = await shown(), canvas = mouseCanvas();
  const pointer = { clientX: 100, clientY: 100, pointerType: 'mouse', pointerId: 1, button: 0 };
  fireEvent.pointerDown(canvas, pointer);
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 110, buttons: 1 });
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 120, buttons: 1 });
  moved(f, 1, null);
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.move', x: 200, seq: 2, inspect: false });
  fireEvent.pointerMove(canvas, { ...pointer, clientX: 130, buttons: 1 });
  fireEvent.pointerUp(canvas, { ...pointer, clientX: 140 });
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.input', action: { kind: 'pointer', phase: 'up', x: 240 } });
  const count = f.messages().length; moved(f, 2, null);
  expect(f.messages()).toHaveLength(count);
});

const modeMessages = (f: Awaited<ReturnType<typeof shown>>) => f.messages().filter(m => ['browser.move', 'browser.unhover', 'browser.mark', 'browser.input'].includes(m.type));
const press = { clientX: 100, clientY: 100, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true };

it.each([['Select', 'select'], ['Annotate', 'annotate']] as const)('asks the page to highlight and pick in %s mode instead of sending it input', async (tool, mode) => {
  const f = await shown(), canvas = mouseCanvas();
  fireEvent.click(screen.getByRole('button', { name: tool }));
  const before = modeMessages(f).length;
  fireEvent.pointerMove(canvas, { ...press, pointerId: 7 });
  fireEvent.pointerDown(canvas, press);
  fireEvent.pointerUp(canvas, press);
  const geometry = { pageId: page.pageId, geometryId: page.geometryId };
  expect(modeMessages(f).slice(before)).toEqual([
    { type: 'browser.move', ...geometry, seq: 1, x: 160, y: 140, inspect: mode },
    { type: 'browser.unhover', ...geometry },
    { type: 'browser.mark', ...geometry, seq: 1, mode, x: 160, y: 140, toX: 160, toY: 140 },
  ]);
});

it('shows the region while it is dragged and sends one mark with both corners', async () => {
  const f = await shown(), canvas = mouseCanvas();
  const style = document.createElement('style'); style.textContent = readFileSync('src/guest/GuestBrowser.css', 'utf8'); document.head.append(style);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Annotate' }));
    fireEvent.pointerDown(canvas, press);
    fireEvent.pointerMove(canvas, { ...press, clientX: 140, clientY: 130, buttons: 1 });
    const box = document.querySelector('.guest-browser-drag') as HTMLElement;
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(['80px', '70px', '40px', '30px']);
    expect(getComputedStyle(box).pointerEvents).toBe('none');
    fireEvent.pointerUp(canvas, { ...press, clientX: 140, clientY: 130 });
    expect(document.querySelector('.guest-browser-drag')).toBeNull();
    expect(f.messages().filter(m => m.type === 'browser.mark')).toEqual([expect.objectContaining({ x: 160, y: 140, toX: 240, toY: 200 })]);
    expect(f.messages().filter(m => m.type === 'browser.input' && m.action.kind !== 'reset')).toEqual([]);
  } finally { style.remove(); }
});

it.each(['leave', 'disable', 'escape'] as const)('removes the highlight from the page on %s', async action => {
  const f = await shown(), canvas = mouseCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' }));
  fireEvent.pointerMove(canvas, press);
  if (action === 'leave') fireEvent.pointerLeave(canvas);
  if (action === 'disable') fireEvent.click(screen.getByRole('button', { name: 'Annotate' }));
  if (action === 'escape') fireEvent.keyDown(screen.getByRole('button', { name: 'Annotate' }), { key: 'Escape' });
  expect(f.messages().filter(m => m.type === 'browser.unhover')).toEqual([{ type: 'browser.unhover', pageId: page.pageId, geometryId: page.geometryId }]);
  if (action === 'escape') expect(screen.getByRole('button', { name: 'Annotate' }).getAttribute('aria-pressed')).toBe('false');
});

it.each(['geometry', 'page', 'cancel', 'error'] as const)('drops a held mode gesture on %s and sends no command for the old geometry', async action => {
  const f = await shown(), canvas = mouseCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' }));
  fireEvent.pointerDown(canvas, press);
  fireEvent.pointerMove(canvas, { ...press, clientX: 140, buttons: 1 });
  const before = f.messages().length;
  if (action === 'geometry') f.pages([{ ...page, geometryId: 'geometry_two' }]);
  if (action === 'page') f.pages([{ ...page, pageId: 'page_two' }], 'page_two');
  if (action === 'cancel') fireEvent.pointerCancel(canvas, press);
  if (action === 'error') f.event({ type: 'browser.error', code: 'stale_page' });
  fireEvent.pointerUp(canvas, press);
  expect(document.querySelector('.guest-browser-drag')).toBeNull();
  expect(f.messages().slice(before).filter(m => m.type === 'browser.mark' || m.type === 'browser.unhover')).toEqual([]);
});

it('acknowledges only after decoding and painting the current frame', async () => {
  const f = fixture(); f.pages(); f.frame();
  expect(f.messages().filter(m => m.type === 'browser.ack')).toEqual([]);
  await paint();
  expect(draws).toHaveBeenCalledOnce();
  expect(f.messages()).toContainEqual({ type: 'browser.ack', pageId: page.pageId, geometryId: page.geometryId, seq: 1 });
});
it('paints and acknowledges every frame of a burst, but never one older than the painted frame', async () => {
  const decodes: Array<(bitmap: ImageBitmap) => void> = [];
  vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise<ImageBitmap>(resolve => { decodes.push(resolve); })));
  const f = fixture(); f.pages();
  const acked = () => f.messages().flatMap(m => m.type === 'browser.ack' ? [m.seq] : []);
  const decode = async (index: number) => { await act(async () => decodes[index]!({ width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap)); };
  f.frame({ ...frame, seq: 1 }); f.frame({ ...frame, seq: 2 });
  await decode(0); await paint();
  await decode(1); await paint();
  expect(acked()).toEqual([1, 2]);
  f.frame({ ...frame, seq: 3 }); f.frame({ ...frame, seq: 4 });
  await decode(3); await paint();
  await decode(2); await paint();
  expect(acked()).toEqual([1, 2, 4]); expect(draws).toHaveBeenCalledTimes(3);
});
it('stops the stream while hidden and drops a decode from the old geometry', async () => {
  let decode!: (bitmap: ImageBitmap) => void;
  vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise<ImageBitmap>(resolve => { decode = resolve; })));
  const f = fixture(); f.pages(); f.frame();
  f.pages([{ ...page, geometryId: 'geometry_two' }]);
  const close = vi.fn(); await act(async () => decode({ width: 800, height: 600, close } as unknown as ImageBitmap));
  await paint();
  expect(draws).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
  expect(f.messages().filter(m => m.type === 'browser.ack')).toEqual([]);
  f.show(false);
  expect(f.messages().at(-1)).toEqual({ type: 'browser.visibility', visible: false });
  f.frame({ ...frame, geometryId: 'geometry_two' }); await paint();
  expect(draws).not.toHaveBeenCalled();
  f.show(true); expect(f.messages().at(-1)).toEqual({ type: 'browser.visibility', visible: true });
});
it('maps pointer and wheel coordinates to CSS pixels, independent of canvas density', async () => {
  const f = await shown(); const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 400, height: 300 } as DOMRect);
  fireEvent.pointerDown(canvas, { clientX: 220, clientY: 180, button: 0, pointerId: 1, pointerType: 'mouse' });
  fireEvent.wheel(canvas, { clientX: 220, clientY: 180, deltaY: 20 });
  expect(f.messages()).toContainEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'pointer', phase: 'down', x: 400, y: 300, button: 0 } });
  expect(f.messages()).toContainEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'wheel', x: 400, y: 300, deltaX: 0, deltaY: 20 } });
});
it('sends Cyrillic, IME and paste once and keeps Mac window shortcuts local', async () => {
  const f = await shown(); const input = screen.getByRole('textbox', { name: 'Page keyboard' });
  fireEvent.input(input, { target: { value: 'Привет' } });
  fireEvent.compositionStart(input); fireEvent.input(input, { target: { value: '日本' }, isComposing: true });
  fireEvent.compositionEnd(input, { data: '日本' }); fireEvent.input(input, { target: { value: '日本' }, inputType: 'insertFromComposition' });
  fireEvent.paste(input, { clipboardData: { getData: () => 'Вставка 🙂' } });
  fireEvent.keyDown(input, { key: 'r', metaKey: true }); fireEvent.keyUp(input, { key: 'r', metaKey: true });
  fireEvent.keyDown(input, { key: 'Tab' }); fireEvent.keyUp(input, { key: 'Tab' });
  const actions = f.messages().filter(m => m.type === 'browser.input').map(m => m.action);
  expect(actions.filter(a => a.kind === 'text')).toEqual([{ kind: 'text', text: 'Привет' }, { kind: 'text', text: '日本' }, { kind: 'text', text: 'Вставка 🙂' }]);
  expect(actions.filter(a => a.kind === 'key')).toEqual([{ kind: 'key', phase: 'down', key: 'Tab' }, { kind: 'key', phase: 'up', key: 'Tab' }]);
});
it('sends touch points and releases input on lost focus', async () => {
  const f = await shown(); const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  fireEvent.pointerDown(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 45, pointerType: 'touch' });
  fireEvent.pointerUp(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 45, pointerType: 'touch' });
  fireEvent.blur(screen.getByRole('textbox', { name: 'Page keyboard' }));
  expect(f.messages()).toContainEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'touch', phase: 'start', points: [{ id: 0, x: 20, y: 40 }] } });
  expect(f.messages()).toContainEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'touch', phase: 'end', points: [] } });
  expect(f.messages()).toContainEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'reset' } });
});
it('offers explicit navigation, tabs, find, zoom, viewport and emulation controls', async () => {
  const f = await shown();
  let revision = 0;
  const settle = async (width = 800, height = 600) => {
    const geometryId = `geometry_${++revision}`;
    f.pages([{ ...page, geometryId }]); f.frame({ ...frame, geometryId, width, height }); await paint();
  };
  fireEvent.change(screen.getByRole('textbox', { name: 'Address' }), { target: { value: 'https://example.test/next' } });
  fireEvent.submit(screen.getByRole('textbox', { name: 'Address' }).closest('form')!);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Back' })); await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Forward' })); await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Reload' })); await settle();
  fireEvent.click(screen.getByRole('button', { name: 'More browser actions' }));
  expect(document.activeElement).toBe(screen.getByLabelText('Zoom'));
  fireEvent.change(screen.getByLabelText('Zoom'), { target: { value: '1.25' } });
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'More browser actions' }), { key: 'Escape' });
  await settle();
  fireEvent.change(screen.getByLabelText('Viewport'), { target: { value: 'mobile' } });
  await settle(390, 844);
  fireEvent.click(screen.getByRole('button', { name: 'Find on page' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Find on page' }), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
  fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
  const commands = f.messages();
  for (const type of ['browser.navigate', 'browser.back', 'browser.forward', 'browser.reload', 'browser.zoom', 'browser.emulate', 'browser.find', 'browser.open']) expect(commands.some(m => m.type === type)).toBe(true);
  expect(commands).toContainEqual({ type: 'browser.emulate', pageId: page.pageId, geometryId: 'geometry_5', mobile: true, width: 390, height: 844 });
  await settle();
  f.pages([page, { ...page, pageId: 'page_two', title: 'Second' }]);
  fireEvent.click(screen.getByRole('tab', { name: 'Second' }));
  expect(f.messages()).toContainEqual({ type: 'browser.select', pageId: 'page_two', geometryId: page.geometryId });
});
it('guesses http for bare local and LAN addresses and https for public names', async () => {
  const f = await shown();
  let revision = 0;
  const settle = async (width = 800, height = 600) => {
    const geometryId = `geometry_${++revision}`;
    f.pages([{ ...page, geometryId }]); f.frame({ ...frame, geometryId, width, height }); await paint();
  };
  const address = screen.getByRole('textbox', { name: 'Address' });
  const navigations = () => f.messages().filter(m => m.type === 'browser.navigate');
  for (const [typed, expected] of [
    ['localhost:3000/cart', 'http://localhost:3000/cart'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    ['192.168.1.5:8080', 'http://192.168.1.5:8080/'],
    ['example.test/page', 'https://example.test/page'],
  ]) {
    fireEvent.change(address, { target: { value: typed } });
    fireEvent.submit(address.closest('form')!);
    await settle();
    expect(navigations().at(-1), typed).toMatchObject({ url: expected });
  }
  fireEvent.change(address, { target: { value: 'ftp://example.test/' } });
  fireEvent.submit(address.closest('form')!);
  expect(navigations().at(-1)?.url).not.toBe('ftp://example.test/');
  expect((await screen.findByRole('alert')).textContent).toContain('Enter an HTTP or HTTPS address');
  await settle();
});
it('resizes the fitted page without DPR multiplication and disables stale input', async () => {
  vi.useFakeTimers();
  try {
    const f = await shown();
    act(() => resize([{ contentRect: { width: 631, height: 417 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => vi.advanceTimersByTime(150));
    expect(f.messages()).toContainEqual({ type: 'browser.resize', pageId: page.pageId, geometryId: page.geometryId, width: 631, height: 417 });
    f.pages([{ ...page, geometryId: 'geometry_two' }]);
    fireEvent.input(screen.getByRole('textbox', { name: 'Page keyboard' }), { target: { value: 'stale' } });
    expect(f.messages().filter(m => m.type === 'browser.input' && m.action.kind === 'text')).toEqual([]);
  } finally { vi.useRealTimers(); }
});
it('clears the page on disconnect and explains missing access and server errors', async () => {
  const f = await shown();
  f.event({ type: 'browser.error', code: 'stale_page' }); expect(screen.getByRole('alert').textContent).toContain('changed');
  f.state({ status: 'reconnecting', browser: false, connectionId: 1 });
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.getByText(/Browser access is unavailable/)).toBeTruthy();
});
it('drops «unavailable» once a hello confirms the browser again, not on a state, and keeps other errors', () => {
  const f = fixture(); f.pages([], null);
  const state: GuestServerMessage = { type: 'browser.state', pages: [], activePageId: null };
  const confirmed: GuestServerMessage = { type: 'guest.capabilities', protocol: 1, features: ['chat', 'browser'] };
  f.event({ type: 'browser.error', code: 'unavailable' });
  // A state may follow a refused command at once.
  f.event(state);
  expect(screen.getByRole('alert').textContent).toContain('Browser access is unavailable');
  f.event(confirmed);
  expect(screen.queryByRole('alert')).toBeNull();
  f.event({ type: 'browser.error', code: 'rate_limited' });
  f.event(confirmed);
  expect(screen.getByRole('alert').textContent).toContain('Too many requests');
});
it.each([
  ['en', 'This is not available here. An address on the owner\u2019s computer has to be opened by the owner or the agent first.'],
  ['ru', '\u0417\u0434\u0435\u0441\u044c \u044d\u0442\u043e \u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u043d\u043e.'],
] as const)('explains a refused address (%s)', (language, text) => {
  const f = fixture();
  f.rerender(<GuestBrowser adapter={f.adapter} language={language} visible onDraftAttachments={vi.fn()} />);
  f.event({ type: 'browser.error', code: 'bad_request' });
  expect(screen.getByRole('alert').textContent).toContain(text);
  expect(screen.getByRole('alert').textContent).not.toContain('bad_request');
});
it('keeps viewport and zoom preferences with each tab', async () => {
  const f = await shown();
  fireEvent.change(screen.getByLabelText('Viewport'), { target: { value: 'mobile' } });
  f.pages([{ ...page, geometryId: 'geometry_mobile' }]); f.frame({ ...frame, geometryId: 'geometry_mobile', width: 390, height: 844 }); await paint();
  fireEvent.click(screen.getByRole('button', { name: 'More browser actions' }));
  expect(document.activeElement).toBe(screen.getByLabelText('Zoom'));
  fireEvent.change(screen.getByLabelText('Zoom'), { target: { value: '1.25' } });
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'More browser actions' }), { key: 'Escape' });
  const first = { ...page, geometryId: 'geometry_zoomed' };
  f.pages([first]); f.frame({ ...frame, geometryId: first.geometryId, width: 390, height: 844 }); await paint();
  const second = { ...page, pageId: 'page_two', geometryId: 'geometry_two' };
  f.pages([first, second], second.pageId);
  expect((screen.getByLabelText('Viewport') as HTMLSelectElement).value).toBe('fit');
  f.pages([first, second]);
  expect((screen.getByLabelText('Viewport') as HTMLSelectElement).value).toBe('mobile');
  fireEvent.click(screen.getByRole('button', { name: 'More browser actions' }));
  expect((screen.getByLabelText('Zoom') as HTMLSelectElement).value).toBe('1.25');
});
it('releases a decoded bitmap when hidden before paint and never acknowledges it', async () => {
  const close = vi.fn(); vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600, close })));
  const f = fixture(); f.pages(); f.frame();
  await act(async () => { await Promise.resolve(); }); f.show(false); await paint();
  expect(close).toHaveBeenCalledOnce(); expect(draws).not.toHaveBeenCalled();
  expect(f.messages().filter(m => m.type === 'browser.ack')).toEqual([]);
});
it('shows decode errors without an ACK and lets Reload restart visibility', async () => {
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('synthetic invalid JPEG'); }));
  const f = fixture(); f.pages(); f.frame(); await paint();
  expect(screen.getByRole('alert').textContent).toContain('could not be displayed');
  expect(f.messages().filter(m => m.type === 'browser.ack')).toEqual([]);
  expect(f.messages().at(-1)).toEqual({ type: 'browser.visibility', visible: false });
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(f.messages().at(-1)).toEqual({ type: 'browser.visibility', visible: true });
});
it('provides an escape from remote Tab navigation and sends repeated IME text as new input', async () => {
  const f = await shown(); const input = screen.getByRole('textbox', { name: 'Page keyboard' });
  fireEvent.click(screen.getByRole('button', { name: 'Control page' })); expect(document.activeElement).toBe(input);
  fireEvent.compositionStart(input); fireEvent.compositionEnd(input, { data: 'я' });
  fireEvent.input(input, { target: { value: 'я' }, inputType: 'insertText' });
  expect(f.messages().filter(m => m.type === 'browser.input' && m.action.kind === 'text')).toHaveLength(2);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Control page' }));
});
it('chunks a large Unicode paste into valid protocol messages without splitting emoji', async () => {
  const f = await shown(); const value = '🙂К'.repeat(5000);
  fireEvent.paste(screen.getByRole('textbox', { name: 'Page keyboard' }), { clipboardData: { getData: () => value } });
  const actions = f.messages().filter(m => m.type === 'browser.input' && m.action.kind === 'text').map(m => m.action);
  expect(actions.length).toBeGreaterThan(1);
  expect(actions.map(action => action.kind === 'text' ? action.text : '').join('')).toBe(value);
});
it('exposes only the displayed frame to G18 and routes Select without remote clicks', async () => {
  const context = vi.fn((props: GuestBrowserContextSlotProps) => <button onClick={() => props.onSelectingChange(!props.selecting)}>Select element</button>);
  const f = fixture(true, context); f.pages();
  expect(context.mock.lastCall?.[0].frame).toBeNull();
  f.frame(); await paint(); expect(context.mock.lastCall?.[0].frame?.frame).toEqual(frame);
  fireEvent.click(screen.getByRole('button', { name: 'Select element' }));
  const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 400, height: 300 } as DOMRect);
  const before = f.messages().filter(m => m.type === 'browser.input').length;
  fireEvent.pointerDown(canvas, { clientX: 100, clientY: 150, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true });
  fireEvent.pointerUp(canvas, { clientX: 100, clientY: 150, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true });
  expect(f.messages()).toContainEqual({ type: 'browser.mark', pageId: page.pageId, geometryId: page.geometryId, seq: 1, mode: 'select', x: 200, y: 300, toX: 200, toY: 300 });
  expect(f.messages().filter(m => m.type === 'browser.input')).toHaveLength(before);
  expect(context.mock.lastCall?.[0].selecting).toBe(true);
  f.show(false); expect(context.mock.lastCall?.[0].frame).toBeNull();
  expect(context.mock.lastCall?.[0].page).toEqual({ pageId: page.pageId, geometryId: page.geometryId, url: page.url }); expect(context.mock.lastCall?.[0].visible).toBe(false);
});
it('accepts virtual keyboard deletion and Enter through beforeinput without text duplication', async () => {
  const f = await shown(); const input = screen.getByRole('textbox', { name: 'Page keyboard' });
  for (const inputType of ['deleteContentBackward', 'insertLineBreak']) fireEvent(input, new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }));
  expect(f.messages().filter(m => m.type === 'browser.input').map(m => m.action)).toEqual([
    { kind: 'key', phase: 'down', key: 'Backspace' }, { kind: 'key', phase: 'up', key: 'Backspace' },
    { kind: 'key', phase: 'down', key: 'Enter' }, { kind: 'key', phase: 'up', key: 'Enter' },
  ]);
});
it('supports arrow-key browser tab navigation and blocks page input while selecting', async () => {
  const context = (props: GuestBrowserContextSlotProps) => <button onClick={() => props.onSelectingChange(true)}>Select element</button>;
  const f = fixture(true, context); f.pages([page, { ...page, pageId: 'page_two', title: 'Second' }]); f.frame(); await paint();
  fireEvent.keyDown(screen.getByRole('tab', { name: page.title }), { key: 'ArrowRight' });
  expect(f.messages()).toContainEqual({ type: 'browser.select', pageId: 'page_two', geometryId: page.geometryId });
  f.pages([{ ...page, pageId: 'page_two', geometryId: 'geometry_two', title: 'Second' }], 'page_two');
  f.frame({ ...frame, pageId: 'page_two', geometryId: 'geometry_two' }); await paint();
  fireEvent.click(screen.getByRole('button', { name: 'Select element' }));
  const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  const before = f.messages().length;
  fireEvent.input(screen.getByRole('textbox', { name: 'Page keyboard' }), { target: { value: 'no input' } });
  expect(f.messages()).toHaveLength(before);
  // Прокрутка в режиме идёт на страницу: метки ставят и ниже первого экрана.
  fireEvent.wheel(canvas, { clientX: 1, clientY: 1, deltaY: 100 });
  expect(f.messages().slice(before)).toEqual([expect.objectContaining({ type: 'browser.input', action: expect.objectContaining({ kind: 'wheel', deltaY: 100 }) })]);
  f.event({ type: 'browser.error', code: 'stale_page' });
  expect((screen.getByRole('textbox', { name: 'Page keyboard' }) as HTMLTextAreaElement).disabled).toBe(false);
});
it.each(['mouse', 'touch'])('drops the end of an old %s gesture after new geometry is displayed', async pointerType => {
  const f = await shown(); const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  fireEvent.pointerDown(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 1, pointerType });
  f.pages([{ ...page, geometryId: 'geometry_two' }]); f.frame({ ...frame, geometryId: 'geometry_two' }); await paint();
  const before = f.messages().length;
  fireEvent.pointerUp(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 1, pointerType });
  expect(f.messages()).toHaveLength(before);
});
it('does not commit an IME composition started on an old geometry', async () => {
  const f = await shown(); const input = screen.getByRole('textbox', { name: 'Page keyboard' });
  fireEvent.compositionStart(input);
  f.pages([{ ...page, geometryId: 'geometry_two' }]); f.frame({ ...frame, geometryId: 'geometry_two' }); await paint();
  const before = f.messages().length;
  fireEvent.compositionEnd(input, { data: 'старый ввод' });
  expect(f.messages()).toHaveLength(before);
});
it('keeps the remaining finger active when an ended touch loses pointer capture', async () => {
  const f = await shown(); const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  for (const pointerId of [45, 46]) fireEvent.pointerDown(canvas, { clientX: 20, clientY: 40, button: 0, pointerId, pointerType: 'touch' });
  fireEvent.pointerUp(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 45, pointerType: 'touch' });
  fireEvent.lostPointerCapture(canvas, { pointerId: 45, pointerType: 'touch' });
  fireEvent.pointerMove(canvas, { clientX: 30, clientY: 50, buttons: 1, pointerId: 46, pointerType: 'touch' });
  expect(f.messages().at(-1)).toEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'touch', phase: 'move', points: [{ id: 1, x: 30, y: 50 }] } });
});
it('passes only page geometry to default GuestContext capture commands', async () => {
  const f = await shown();
  fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
  fireEvent.click(screen.getByRole('button', { name: 'Record Console / Network' }));
  expect(f.messages().at(-1)).toEqual({ type: 'browser.capture', pageId: page.pageId, geometryId: page.geometryId, enabled: true });
});
it('retains the first JPEG arriving immediately after state, including after show', async () => {
  const f = fixture(); f.announceAndFrame(); await paint();
  expect(draws).toHaveBeenCalledOnce();
  f.show(false); f.show(true);
  f.announceAndFrame({ ...frame, geometryId: 'geometry_two', seq: 2 }); await paint();
  expect(draws).toHaveBeenCalledTimes(2);
  expect(f.messages()).toContainEqual({ type: 'browser.ack', pageId: page.pageId, geometryId: 'geometry_two', seq: 2 });
  expect(screen.queryByText('Waiting for the remote page…')).toBeNull();
});
it('waits for a fresh frame after fit resize before enabling an explicit viewport change', async () => {
  vi.useFakeTimers();
  try {
    const f = await shown();
    act(() => resize([{ contentRect: { width: 685, height: 143 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByLabelText('Viewport')).toHaveProperty('disabled', true);
    f.pages([{ ...page, geometryId: 'geometry_fit' }]);
    f.frame({ ...frame, geometryId: 'geometry_fit', width: 685, height: 143 }); await paint();
    expect(screen.getByLabelText('Viewport')).toHaveProperty('disabled', false);
    fireEvent.change(screen.getByLabelText('Viewport'), { target: { value: 'desktop' } });
    expect(f.messages().at(-1)).toEqual({ type: 'browser.emulate', pageId: page.pageId, geometryId: 'geometry_fit', mobile: false, width: 1280, height: 800 });
  } finally { vi.useRealTimers(); }
});
it('keeps Reload available if the frame completing a geometry change cannot decode', async () => {
  const f = await shown(); fireEvent.change(screen.getByLabelText('Viewport'), { target: { value: 'desktop' } });
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('synthetic invalid frame'); }));
  f.pages([{ ...page, geometryId: 'geometry_desktop' }]); f.frame({ ...frame, geometryId: 'geometry_desktop' }); await paint();
  expect(screen.getByRole('button', { name: 'Reload' })).toHaveProperty('disabled', false);
  f.pages([{ ...page, geometryId: 'geometry_desktop' }]);
  expect(screen.getByRole('alert').textContent).toContain('could not be displayed');
});


it('uses the compact Desktop chrome and opens page search only on request', async () => {
  const f = await shown();
  const chrome = screen.getByTestId('browser-chrome');
  expect(chrome.querySelector('input[aria-label="Address"]')).not.toBeNull();
  expect(chrome.querySelector('button[aria-label="Back"] svg')).not.toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Find on page' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Find on page' }));
  const query = screen.getByRole('textbox', { name: 'Find on page' });
  expect(document.activeElement).toBe(query);
  fireEvent.keyDown(query, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: 'Find on page' })).toBeNull();
  expect(f.messages().at(-1)).toEqual({ type: 'browser.find', pageId: page.pageId, geometryId: page.geometryId, text: '', forward: true });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Find on page' }));
  fireEvent.click(screen.getByRole('button', { name: 'Find on page' }));
  fireEvent.click(screen.getByRole('button', { name: 'Find on page' }));
  expect(screen.queryByRole('textbox', { name: 'Find on page' })).toBeNull();
  expect(f.messages().at(-1)).toEqual({ type: 'browser.find', pageId: page.pageId, geometryId: page.geometryId, text: '', forward: true });
});


it('keeps the default context tools in the single chrome and chrome before a custom context slot', async () => {
  const f = await shown();
  expect(screen.getAllByTestId('browser-chrome')).toHaveLength(1);
  expect(screen.getByTestId('browser-chrome').contains(screen.getByRole('button', { name: 'Select' }))).toBe(true);
  f.unmount();
  fixture(true, () => <div data-testid="context-slot" />);
  expect(screen.getAllByTestId('browser-chrome')).toHaveLength(1);
  expect(screen.getByTestId('browser-chrome').compareDocumentPosition(screen.getByTestId('context-slot')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('opens custom viewport dimensions from the chrome and preserves resize commands', async () => {
  const f = await shown();
  fireEvent.change(screen.getByLabelText('Viewport'), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('Width'), { target: { value: '960' } });
  fireEvent.change(screen.getByLabelText('Height'), { target: { value: '720' } });
  fireEvent.submit(screen.getByLabelText('Width').closest('form')!);
  expect(f.messages()).toContainEqual({ type: 'browser.resize', pageId: page.pageId, geometryId: page.geometryId, width: 960, height: 720 });
  expect(screen.queryByLabelText('Width')).toBeNull();
});

it('opens the browser for the first time after a hidden mobile chat and fits the first fresh image', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(false);
    f.pages(); f.frame(); await paint();
    expect(draws).not.toHaveBeenCalled();
    f.show(true); f.announceAndFrame({ ...frame, geometryId: 'geometry_first_show' }); await paint();
    expect(draws).toHaveBeenCalledOnce();
    expect(f.messages()).toContainEqual({ type: 'browser.ack', pageId: page.pageId, geometryId: 'geometry_first_show', seq: 1 });
    act(() => resize([{ contentRect: { width: 862, height: 610 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => vi.advanceTimersByTime(100));
    f.announceAndFrame({ ...frame, geometryId: 'geometry_first_fit', width: 862, height: 610 }); await paint();
    expect(draws).toHaveBeenCalledTimes(2);
    expect(f.messages()).toContainEqual({ type: 'browser.resize', pageId: page.pageId, geometryId: 'geometry_first_show', width: 862, height: 610 });
    expect(f.messages()).toContainEqual({ type: 'browser.ack', pageId: page.pageId, geometryId: 'geometry_first_fit', seq: 1 });
    expect(screen.getByRole('button', { name: 'Control page' })).toHaveProperty('disabled', false);
    expect(screen.queryByText('Waiting for the remote page…')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('does not resize the stale hidden geometry while waiting for the first visible frame', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(false); f.pages();
    f.show(true);
    act(() => resize([{ contentRect: { width: 862, height: 610 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => vi.advanceTimersByTime(100));
    expect(f.messages().filter(message => message.type === 'browser.resize')).toEqual([]);
    f.announceAndFrame({ ...frame, geometryId: 'geometry_first_visible' }); await paint();
    act(() => resize([{ contentRect: { width: 862, height: 610 } } as ResizeObserverEntry], {} as ResizeObserver));
    act(() => vi.advanceTimersByTime(100));
    expect(f.messages().filter(message => message.type === 'browser.resize')).toEqual([
      { type: 'browser.resize', pageId: page.pageId, geometryId: 'geometry_first_visible', width: 862, height: 610 },
    ]);
  } finally { vi.useRealTimers(); }
});

it('keeps the Fit geometry while a context dock takes space from the displayed stage', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(true, () => <section data-guest-browser-dock="" data-testid="test-context-dock" />);
    f.pages(); f.frame(); await paint();
    let dockHeight = 0;
    vi.spyOn(screen.getByTestId('test-context-dock'), 'getBoundingClientRect').mockImplementation(() => ({ height: dockHeight } as DOMRect));
    const measure = (width: number, height: number) => {
      act(() => resize([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver));
      act(() => vi.advanceTimersByTime(100));
    };
    measure(862, 610);
    f.announceAndFrame({ ...frame, geometryId: 'geometry_dock_fit', width: 862, height: 610 }); await paint();
    const before = f.messages().filter(message => message.type === 'browser.resize');
    dockHeight = 180; measure(862, 430);
    expect(f.messages().filter(message => message.type === 'browser.resize')).toEqual(before);
    expect(screen.getByRole('img', { name: 'Remote page' }).style.height).toBe('430px');
    expect(screen.getByRole('button', { name: 'Control page' })).toHaveProperty('disabled', false);
    dockHeight = 0; measure(862, 610);
    expect(f.messages().filter(message => message.type === 'browser.resize')).toEqual(before);
    dockHeight = 180; measure(900, 500);
    expect(f.messages().at(-1)).toEqual({ type: 'browser.resize', pageId: page.pageId, geometryId: 'geometry_dock_fit', width: 900, height: 680 });
  } finally { vi.useRealTimers(); }
});

const basicMoves = (f: Awaited<ReturnType<typeof shown>>) => f.messages().filter(m => m.type === 'browser.input' && m.action.kind === 'pointer' && m.action.phase === 'move');

it('bounds basic mouse moves to one browser.input per 100ms with only the latest position', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1000);
    const f = await shown(false), canvas = mouseCanvas();
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 100, pointerType: 'mouse' });
    expect(basicMoves(f)).toEqual([
      { type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'pointer', phase: 'move', x: 0, y: 140, button: 0 } },
    ]);
    for (let x = 21; x <= 220; x++) fireEvent.pointerMove(canvas, { clientX: x, clientY: 100, pointerType: 'mouse' });
    expect(basicMoves(f)).toHaveLength(1);
    act(() => vi.advanceTimersByTime(99));
    expect(basicMoves(f)).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(basicMoves(f).map(m => m.action)).toEqual([
      { kind: 'pointer', phase: 'move', x: 0, y: 140, button: 0 },
      { kind: 'pointer', phase: 'move', x: 400, y: 140, button: 0 },
    ]);
    act(() => vi.advanceTimersByTime(500));
    expect(basicMoves(f)).toHaveLength(2);
    expect(f.messages().filter(m => m.type === 'browser.move')).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it.each(['down', 'up', 'wheel'] as const)('drops a queued basic move before %s', async action => {
  vi.useFakeTimers();
  try {
    const f = await shown(false), canvas = mouseCanvas();
    const pointer = { clientX: 100, clientY: 100, pointerType: 'mouse', pointerId: 1, button: 0 };
    fireEvent.pointerMove(canvas, { ...pointer, clientX: 80 });
    fireEvent.pointerMove(canvas, { ...pointer, clientX: 120 });
    if (action === 'down') fireEvent.pointerDown(canvas, pointer);
    if (action === 'up') { fireEvent.pointerDown(canvas, pointer); fireEvent.pointerUp(canvas, pointer); }
    if (action === 'wheel') fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: 20 });
    const count = f.messages().length;
    act(() => vi.advanceTimersByTime(300));
    expect(f.messages().slice(count)).toEqual([]);
    expect(f.messages().some(m => m.type === 'browser.move')).toBe(false);
  } finally { vi.useRealTimers(); }
});

it.each(['leave', 'hide', 'page', 'geometry', 'disconnect', 'reconnect', 'blur', 'unmount', 'select'])('cancels a queued basic move on %s', async boundary => {
  vi.useFakeTimers();
  try {
    const f = await shown(false), canvas = mouseCanvas();
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 100, pointerType: 'mouse' });
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 100, pointerType: 'mouse' });
    if (boundary === 'leave') fireEvent.pointerLeave(canvas);
    if (boundary === 'hide') f.show(false);
    if (boundary === 'page') f.pages([{ ...page, pageId: 'page_two' }], 'page_two');
    if (boundary === 'geometry') f.pages([{ ...page, geometryId: 'geometry_two' }]);
    if (boundary === 'disconnect') f.state({ status: 'reconnecting', browser: true, connectionId: 1, extendedInput: false });
    if (boundary === 'reconnect') f.state({ status: 'connected', browser: true, connectionId: 2, extendedInput: false });
    if (boundary === 'blur') fireEvent.blur(window);
    if (boundary === 'unmount') f.unmount();
    if (boundary === 'select') fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    const count = f.messages().length;
    act(() => vi.advanceTimersByTime(300));
    expect(f.messages().slice(count)).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it.each(['Select', 'Annotate'] as const)('sends no hover input in basic %s mode and still marks on click', async tool => {
  const f = await shown(false), canvas = mouseCanvas();
  fireEvent.click(screen.getByRole('button', { name: tool }));
  const before = f.messages().length;
  fireEvent.pointerMove(canvas, { clientX: 100, clientY: 100, pointerType: 'mouse' });
  fireEvent.pointerMove(canvas, { clientX: 120, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().slice(before)).toEqual([]);
  fireEvent.pointerDown(canvas, press);
  fireEvent.pointerUp(canvas, press);
  expect(f.messages().at(-1)).toMatchObject({ type: 'browser.mark', x: 160, y: 140 });
  expect(f.messages().some(m => m.type === 'browser.move')).toBe(false);
});

it('switches from basic to extended input without re-entering and drops stale basic moves', async () => {
  vi.useFakeTimers();
  try {
    const f = await shown(false), canvas = mouseCanvas();
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 100, pointerType: 'mouse' });
    fireEvent.pointerMove(canvas, { clientX: 120, clientY: 100, pointerType: 'mouse' });
    const beforeConfirm = f.messages().length;
    const sentBasicBefore = basicMoves(f).length;
    f.state({ status: 'connected', browser: true, connectionId: 1, extendedInput: true });
    expect(f.messages().slice(beforeConfirm)).toEqual([]);
    fireEvent.pointerMove(canvas, { clientX: 100, clientY: 100, pointerType: 'mouse' });
    expect(f.messages().at(-1)).toEqual({ type: 'browser.move', pageId: page.pageId, geometryId: page.geometryId, seq: 1, x: 160, y: 140, inspect: false });
    act(() => vi.advanceTimersByTime(300));
    expect(basicMoves(f)).toHaveLength(sentBasicBefore);
    expect(f.messages().filter(m => m.type === 'browser.visibility')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('drops queued extended movement when support is not confirmed', async () => {
  const f = await shown(), canvas = mouseCanvas();
  fireEvent.pointerMove(canvas, { clientX: 80, clientY: 100, pointerType: 'mouse' });
  fireEvent.pointerMove(canvas, { clientX: 120, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(1);
  f.state({ status: 'connected', browser: true, connectionId: 1, extendedInput: false });
  moved(f, 1, null);
  fireEvent.pointerMove(canvas, { clientX: 140, clientY: 100, pointerType: 'mouse' });
  expect(f.messages().filter(m => m.type === 'browser.move')).toHaveLength(1);
  expect(basicMoves(f)).toHaveLength(1);
});

it('keeps touch input unchanged in basic mode', async () => {
  const f = await shown(false); const canvas = screen.getByRole('img', { name: 'Remote page' });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  fireEvent.pointerDown(canvas, { clientX: 20, clientY: 40, button: 0, pointerId: 45, pointerType: 'touch' });
  fireEvent.pointerMove(canvas, { clientX: 30, clientY: 50, buttons: 1, pointerId: 45, pointerType: 'touch' });
  expect(f.messages().at(-1)).toEqual({ type: 'browser.input', pageId: page.pageId, geometryId: page.geometryId, action: { kind: 'touch', phase: 'move', points: [{ id: 0, x: 30, y: 50 }] } });
});

const wheels = (f: Awaited<ReturnType<typeof shown>>) => f.messages().flatMap(m => m.type === 'browser.input' && m.action.kind === 'wheel' ? [m.action] : []);

it('coalesces a wheel stream to one command per 33 ms, keeping the whole distance at the last point', async () => {
  vi.useFakeTimers();
  try {
    const f = await shown(), canvas = mouseCanvas();
    for (let i = 0; i < 200; i++) {
      fireEvent.wheel(canvas, { clientX: 100 + (i === 199 ? 10 : 0), clientY: 100, deltaX: 1, deltaY: 3 });
      act(() => vi.advanceTimersByTime(5));
    }
    act(() => vi.advanceTimersByTime(100));
    expect(wheels(f).length).toBeLessThanOrEqual(32);
    expect(wheels(f).reduce((sum, a) => sum + a.deltaX, 0)).toBe(200);
    expect(wheels(f).reduce((sum, a) => sum + a.deltaY, 0)).toBe(600);
    expect(wheels(f).at(-1)).toMatchObject({ x: 180 });
  } finally { vi.useRealTimers(); }
});

it('limits one wheel command to 4096 per axis and sends the rest later', async () => {
  vi.useFakeTimers();
  try {
    const f = await shown(), canvas = mouseCanvas();
    for (let i = 0; i < 4; i++) fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: -3000 });
    act(() => vi.advanceTimersByTime(500));
    expect(wheels(f).map(a => a.deltaY)).toEqual([-3000, -4096, -4096, -808]);
  } finally { vi.useRealTimers(); }
});

it.each(['blur', 'geometry', 'page', 'hide', 'select', 'unmount'])('discards the accumulated wheel distance on %s', async boundary => {
  vi.useFakeTimers();
  try {
    const f = await shown(), canvas = mouseCanvas();
    fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: 10 });
    fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: 20 });
    if (boundary === 'blur') fireEvent.blur(window);
    if (boundary === 'geometry') f.pages([{ ...page, geometryId: 'geometry_two' }]);
    if (boundary === 'page') f.pages([{ ...page, pageId: 'page_two' }], 'page_two');
    if (boundary === 'hide') f.show(false);
    if (boundary === 'select') fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    if (boundary === 'unmount') f.unmount();
    act(() => vi.advanceTimersByTime(500));
    expect(wheels(f).map(a => a.deltaY)).toEqual([10]);
  } finally { vi.useRealTimers(); }
});

it.each(['click', 'key'] as const)('sends the whole accumulated wheel distance before a %s', async action => {
  vi.useFakeTimers();
  try {
    const f = await shown(), canvas = mouseCanvas();
    fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: 10 });
    for (let i = 0; i < 2; i++) fireEvent.wheel(canvas, { clientX: 100, clientY: 100, deltaY: 3000 });
    if (action === 'click') fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100, pointerType: 'mouse', pointerId: 1, button: 0 });
    else fireEvent.keyDown(screen.getByRole('textbox', { name: 'Page keyboard' }), { key: 'Enter' });
    const actions = f.messages().flatMap(m => m.type === 'browser.input' ? [m.action] : []);
    expect(actions.map(a => a.kind === 'wheel' ? a.deltaY : a.kind)).toEqual([10, 4096, 1904, action === 'click' ? 'pointer' : 'key']);
    act(() => vi.advanceTimersByTime(500));
    expect(wheels(f)).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});
