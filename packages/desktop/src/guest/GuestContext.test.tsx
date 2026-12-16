// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guestClientMessageSchema, type GuestServerMessage } from '@parley/protocol/remote';
import type { GuestAdapter, GuestConnectionState, GuestFramePayload } from './platform.js';
import { GuestContext, type GuestContextProps } from './GuestContext.js';

const page = { pageId: 'page_one', geometryId: 'geometry_one' };
const image: GuestFramePayload = { frame: { type: 'browser.frame', ...page, seq: 1, width: 800, height: 600, mime: 'image/jpeg', byteLength: 3 }, payload: new Uint8Array([1, 2, 3]) };
const element: GuestServerMessage = { type: 'browser.element', ...page, x: 30, y: 40, selector: 'button:nth-of-type(1)', text: 'Save', rect: { x: 20, y: 30, width: 100, height: 40 } };
const entry = { id: 'request_one', kind: 'network' as const, method: 'POST', url: 'https://example.test/save', status: 500, durationMs: 12, text: 'Synthetic failure', body: '{"password":"SYNTHETIC_SECRET","name":"demo"}' };
let draw: ReturnType<typeof vi.fn>;
let text: ReturnType<typeof vi.fn>;
beforeEach(() => {
  draw = vi.fn(); text = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw, strokeRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillText: text } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
  vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn(() => 'blob:synthetic'); static revokeObjectURL = vi.fn(); });
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async () => new Uint8Array([137, 80, 78, 71]).buffer);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function fixture(language: 'en' | 'ru' = 'en', chrome: Pick<GuestContextProps, 'renderChrome'> = {}) {
  let state: GuestConnectionState = { status: 'connected', browser: true, connectionId: 1 };
  const events = new Set<(message: GuestServerMessage) => void>();
  const states = new Set<() => void>();
  const adapter: GuestAdapter = { send: vi.fn(message => { guestClientMessageSchema.parse(message); }), exchange: vi.fn(), connect: vi.fn(), dispose: vi.fn(), leave: vi.fn(), subscribeFrame: () => () => {}, getState: () => state,
    subscribe: fn => { events.add(fn); return () => { events.delete(fn); }; }, subscribeState: fn => { states.add(fn); return () => { states.delete(fn); }; } };
  const props = { adapter, language, page, frame: image, onPickModeChange: vi.fn(), onDraftAttachments: vi.fn(), ...chrome };
  const view = render(<GuestContext {...props} />);
  return { ...view, ...props,
    event(message: GuestServerMessage) { act(() => events.forEach(fn => fn(message))); },
    state(value: GuestConnectionState) { act(() => { state = value; states.forEach(fn => fn()); }); },
    changePage() { view.rerender(<GuestContext {...props} page={{ ...page, geometryId: 'geometry_two' }} frame={null} />); },
    diagnostics(entries = [entry], enabled = true) { act(() => events.forEach(fn => fn({ type: 'browser.diagnostics', ...page, enabled, entries }))); },
  };
}
async function preview() { fireEvent.click(screen.getByRole('button', { name: 'Preview material' })); await screen.findByRole('dialog', { name: 'Browser material preview' }); }

function startRecording() {
  fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
  fireEvent.click(screen.getByRole('button', { name: 'Record Console / Network' }));
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Network (0)' }), { button: 0, ctrlKey: false });
}

it('places icon tools in the browser chrome and keeps empty panels out of the page', () => {
  fixture('en', { renderChrome: tools => <nav aria-label="Browser chrome">{tools}</nav> });
  const chrome = screen.getByRole('navigation', { name: 'Browser chrome' });
  for (const label of ['Select', 'Annotate', 'Take screenshot', 'Console / Network']) {
    const tool = screen.getByRole('button', { name: label });
    expect(chrome.contains(tool)).toBe(true);
    expect(tool.querySelector('svg')).toBeTruthy();
    expect(tool.textContent).toBe('');
    expect(tool.title).not.toBe('');
  }
  expect(screen.queryByRole('button', { name: 'Preview material' })).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
});

it('opens diagnostics without capture and preserves recording and selected material when closed', async () => {
  const f = fixture();
  fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
  expect(f.adapter.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Record Console / Network' }));
  f.diagnostics([entry, { ...entry, id: 'console_one', kind: 'console', text: 'Console failure' }]);
  expect(screen.getByRole('status', { name: 'Recording Console / Network' })).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Network (1)' }), { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole('checkbox', { name: /POST.*500.*Synthetic failure/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Close diagnostics' }));
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: true });
  fireEvent.click(screen.getByRole('button', { name: 'Browser materials (1)' }));
  await preview();
  expect(screen.getByRole('dialog').textContent).toContain('Synthetic failure');
});

it('reserves a bottom dock only while diagnostics is open', () => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/guest/GuestContext.css', 'utf8');
  document.head.append(style);
  try {
    const f = fixture();
    const dock = f.container.querySelector('[data-guest-browser-dock]');
    expect(dock).not.toBeNull();
    expect(getComputedStyle(dock!).height).toBe('0px');
    fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
    const panel = screen.getByRole('tablist').parentElement!.parentElement!;
    expect(dock!.contains(panel)).toBe(true);
    expect(getComputedStyle(dock!).order).toBe('1');
    expect(getComputedStyle(dock!).flexBasis).toBe('auto');
    expect(getComputedStyle(dock!).boxSizing).toBe('border-box');
    expect(getComputedStyle(dock!).borderTopWidth).toBe('1px');
    expect(getComputedStyle(panel).position).toBe('static');
    expect(getComputedStyle(panel).boxShadow).toBe('none');
    fireEvent.click(screen.getByRole('button', { name: 'Close diagnostics' }));
    expect(getComputedStyle(dock!).height).toBe('0px');
    fireEvent.click(screen.getByRole('button', { name: 'Take screenshot' }));
    expect(getComputedStyle(dock!).height).toBe('0px');
  } finally { style.remove(); }
});

it.each([
  ['en', 'Record Console / Network', 'Stop recording', 'Recording. Only selected events will be added to chat.'],
  ['ru', 'Записать Console / Network', 'Остановить запись', 'Идёт запись. В чат попадут только выбранные события.'],
] as const)('shows the active recording hint in %s', (language, record, stop, hint) => {
  fixture(language);
  fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
  fireEvent.click(screen.getByRole('button', { name: record }));
  expect(screen.getByText(hint)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: stop }));
  expect(screen.queryByText(hint)).toBeNull();
});

it('does not capture or accept unsolicited data before an explicit action', () => {
  const f = fixture(); f.diagnostics(); f.event(element);
  expect(f.adapter.send).not.toHaveBeenCalled();
  expect(screen.queryByText('Synthetic failure')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Preview material' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  expect(f.onPickModeChange).toHaveBeenLastCalledWith(true, 'select');
  f.event(element);
  expect(screen.getByText('1. Save')).toBeTruthy();
  expect(f.onPickModeChange).toHaveBeenLastCalledWith(false);
  expect(f.adapter.send).not.toHaveBeenCalled();
});
it('records only on demand and sends one confirmed linked PNG/Markdown bundle with selected events', async () => {
  const f = fixture();
  startRecording();
  expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: true });
  f.diagnostics([entry, { ...entry, id: 'unselected', text: 'Do not share this' }]);
  fireEvent.click(screen.getByRole('checkbox', { name: /POST.*500.*Synthetic failure/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' })); f.event(element);
  fireEvent.change(screen.getByRole('textbox', { name: 'Comment 1' }), { target: { value: 'Broken save' } });
  f.event({ ...element, x: 150, text: 'Second mark' });
  await preview();
  expect(draw).toHaveBeenCalled(); expect(text.mock.calls.map(call => call[0])).toEqual(['1', '2']);
  expect(f.onDraftAttachments).not.toHaveBeenCalled();
  const add = screen.getByRole('button', { name: 'Add to chat draft' }); expect(add).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the material visible to the owner and agent' }));
  fireEvent.click(add);
  expect(f.onDraftAttachments).toHaveBeenCalledOnce();
  const [md, png] = f.onDraftAttachments.mock.calls[0][0];
  expect(md.mime).toBe('text/plain'); expect(png.mime).toBe('image/png'); expect(md.screenshotId).toBe(png.attachmentId);
  const content = new TextDecoder().decode(md.data);
  expect(content).toContain('{{parley:screenshot}}'); expect(content).toContain('Broken save'); expect(content).toContain('POST');
  expect(content).not.toContain('Do not share this'); expect(content).not.toContain('SYNTHETIC_SECRET');
});
it('can omit body, screenshot and the whole material before transfer', async () => {
  const f = fixture(); startRecording(); f.diagnostics();
  fireEvent.click(screen.getByRole('checkbox', { name: /POST.*500/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include body request_one' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include screenshot' }));
  await preview();
  expect(screen.queryByRole('img', { name: 'Screenshot with numbered marks' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the material visible to the owner and agent' })); fireEvent.click(screen.getByRole('button', { name: 'Add to chat draft' }));
  const [md] = f.onDraftAttachments.mock.calls[0][0];
  expect(f.onDraftAttachments.mock.calls[0][0]).toHaveLength(1);
  expect(md.screenshotId).toBeUndefined(); expect(new TextDecoder().decode(md.data)).not.toContain('{{parley:screenshot}}');
  expect(new TextDecoder().decode(md.data)).not.toContain('demo');
  fireEvent.click(screen.getByRole('button', { name: 'Remove material' }));
  expect(screen.queryByRole('button', { name: 'Preview material' })).toBeNull();
});
it.each(['page', 'stale', 'connection', 'eviction'] as const)('invalidates preview and pending material after %s changes', async reason => {
  const f = fixture(); startRecording(); f.diagnostics();
  fireEvent.click(screen.getByRole('checkbox', { name: /POST.*500/ })); await preview();
  if (reason === 'page') f.changePage();
  if (reason === 'stale') f.event({ type: 'browser.error', code: 'stale_page' });
  if (reason === 'connection') f.state({ status: 'reconnecting', browser: false, connectionId: 1 });
  if (reason === 'eviction') f.diagnostics([]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(f.onDraftAttachments).not.toHaveBeenCalled();
});
it('stops capture and rejects delayed entries after turning recording off', () => {
  const f = fixture(); startRecording(); f.diagnostics();
  fireEvent.click(screen.getByRole('button', { name: 'Stop recording' })); f.diagnostics();
  expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: false });
  expect(screen.queryByText('Synthetic failure')).toBeNull();
});
it('rejects asynchronous PNG completion from a stale target', async () => {
  let finish!: (value: ImageBitmap) => void;
  vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve; })));
  const f = fixture(); fireEvent.click(screen.getByRole('button', { name: 'Select' })); f.event(element);
  fireEvent.click(screen.getByRole('button', { name: 'Preview material' })); f.event({ type: 'browser.error', code: 'stale_page' });
  await act(async () => finish({ close: vi.fn() } as unknown as ImageBitmap));
  expect(screen.queryByRole('dialog')).toBeNull(); expect(f.onDraftAttachments).not.toHaveBeenCalled();
});
it('localizes the explicit tools in Russian', () => {
  fixture('ru'); expect(screen.getByRole('button', { name: 'Выбрать элемент' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Аннотации' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Console / Network' }));
  expect(screen.getByRole('button', { name: 'Записать Console / Network' })).toBeTruthy();
});
it('prepares a standalone screenshot without capturing diagnostics', async () => {
  const f = fixture(); fireEvent.click(screen.getByRole('button', { name: 'Take screenshot' })); await preview();
  expect(screen.getByRole('img', { name: 'Screenshot with numbered marks' })).toBeTruthy();
  expect(f.adapter.send).not.toHaveBeenCalled(); expect(f.onDraftAttachments).not.toHaveBeenCalled();
});
it('keeps a confirmed bundle valid when moving to chat, and revokes it on a real target change', async () => {
  const f = fixture(); startRecording(); f.diagnostics();
  fireEvent.click(screen.getByRole('checkbox', { name: /POST.*500/ })); await preview();
  fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the material visible to the owner and agent' }));
  // Unselected records must not erase the confirmation of an unchanged selection.
  f.diagnostics([entry, { ...entry, id: 'unselected', text: 'New unrelated record' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Add to chat draft' }));
  const [material] = f.onDraftAttachments.mock.calls[0][0]; expect(material.isCurrent()).toBe(true);
  f.rerender(<GuestContext {...f} visible={false} frame={null} />); f.diagnostics([], false);
  expect(material.isCurrent()).toBe(true);
  f.event({ type: 'browser.state', activePageId: page.pageId, pages: [{ ...page, geometryId: 'geometry_two', url: 'https://example.test/next', title: 'Next', error: null }] });
  expect(material.isCurrent()).toBe(false);
});
it('rejects responses for another geometry and clears capture on unmount', () => {
  const f = fixture(); fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  f.event({ ...element, geometryId: 'geometry_two' }); expect(screen.queryByText('1. Save')).toBeNull();
  startRecording();
  f.unmount(); expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: false });
});
