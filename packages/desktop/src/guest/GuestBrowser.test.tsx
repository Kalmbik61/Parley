// @vitest-environment jsdom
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
  for (let i = 0; i < 2; i++) await act(async () => { const callbacks = [...animation.values()]; animation.clear(); callbacks.forEach(fn => fn(0)); });
}
function fixture(visible = true, context?: (props: GuestBrowserContextSlotProps) => React.ReactNode) {
  let state: GuestConnectionState = { status: 'connected', browser: true, connectionId: 1 };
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
async function shown() { const f = fixture(); f.pages(); f.frame(); await paint(); return f; }

it('acknowledges only after decoding and painting the current frame', async () => {
  const f = fixture(); f.pages(); f.frame();
  expect(f.messages().filter(m => m.type === 'browser.ack')).toEqual([]);
  await paint();
  expect(draws).toHaveBeenCalledOnce();
  expect(f.messages()).toContainEqual({ type: 'browser.ack', pageId: page.pageId, geometryId: page.geometryId, seq: 1 });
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
  expect(f.messages()).toContainEqual({ type: 'browser.pick', pageId: page.pageId, geometryId: page.geometryId, x: 200, y: 300 });
  expect(f.messages().filter(m => m.type === 'browser.input')).toHaveLength(before);
  expect(context.mock.lastCall?.[0].selecting).toBe(true);
  f.show(false); expect(context.mock.lastCall?.[0].frame).toBeNull();
  expect(context.mock.lastCall?.[0].page).toEqual({ pageId: page.pageId, geometryId: page.geometryId }); expect(context.mock.lastCall?.[0].visible).toBe(false);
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
  fireEvent.wheel(canvas, { clientX: 1, clientY: 1, deltaY: 100 });
  fireEvent.input(screen.getByRole('textbox', { name: 'Page keyboard' }), { target: { value: 'no input' } });
  expect(f.messages()).toHaveLength(before);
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
