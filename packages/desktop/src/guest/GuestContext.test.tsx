// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guestClientMessageSchema, type GuestClientMessage, type GuestServerMessage } from '@parley/protocol/remote';
import type { GuestAdapter, GuestConnectionState, GuestFramePayload } from './platform.js';
import { GuestContext, type GuestContextProps } from './GuestContext.js';
import { useAnnotateStore } from '../renderer/browser/annotate/store.js';
import { useDevtoolsStore } from '../renderer/browser/devtools/store.js';
import { GuestConversation, type GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';

const page = { pageId: 'page_one', geometryId: 'geometry_one' };
const image: GuestFramePayload = { frame: { type: 'browser.frame', ...page, seq: 1, width: 800, height: 600, mime: 'image/jpeg', byteLength: 3 }, payload: new Uint8Array([1, 2, 3]) };
const viewport = { width: 800, height: 600, dpr: 2 };
const data = { selector: 'main > button.save', text: 'Save', html: '<button class="save">Save</button>', styles: { color: 'red' } };
const marked = (key: string, seq = 1): GuestServerMessage => ({ type: 'browser.marked', ...page, seq, target: { kind: 'element', key, ...data, anchor: { fx: .1, fy: .2 }, viewport } });
const element: GuestServerMessage = { type: 'browser.marked', ...page, seq: 1, target: { kind: 'select', ...data, rect: { x: .1, y: .2, width: .25, height: .1 }, viewport } };
const request = {
  id: 'request_one', epoch: 1, ts: 1, method: 'POST', url: 'https://example.test/save', kind: 'fetch' as const, status: 500, statusText: 'Synthetic failure', failure: null,
  mimeType: 'application/json', encodedBytes: 40, durationMs: 12, fromCache: false, remoteAddress: null, requestHeaders: [['Content-Type', 'application/json']] as Array<[string, string]>,
  responseHeaders: [] as Array<[string, string]>, hasPostData: true, postData: '{\n  "password": "<redacted>",\n  "name": "demo"\n}', masked: true as const,
};
const line = { id: 1, epoch: 1, ts: 2, level: 'error' as const, origin: 'console' as const, text: 'Console failure', location: null, stack: [], count: 1 };
let draw: ReturnType<typeof vi.fn>;
let text: ReturnType<typeof vi.fn>;
beforeEach(() => {
  draw = vi.fn(); text = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw, strokeRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillText: text } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn(() => 'blob:synthetic'); static revokeObjectURL = vi.fn(); });
  // virtual-core мерит прокрутчик Network `offsetHeight` (в jsdom — 0, и список был бы пуст).
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('data-testid') === 'network-scroll' ? 600 : 0; });
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async () => new Uint8Array([137, 80, 78, 71]).buffer);
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; useAnnotateStore.setState({ tabs: {} }); useDevtoolsStore.setState({ tabs: {} }); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function fixture(language: 'en' | 'ru' = 'en', chrome: Pick<GuestContextProps, 'renderChrome'> = {}) {
  let state: GuestConnectionState = { status: 'connected', browser: true, connectionId: 1 };
  const events = new Set<(message: GuestServerMessage) => void>();
  const states = new Set<() => void>();
  const frames = new Set<(frame: GuestFramePayload) => void>();
  const adapter: GuestAdapter = { send: vi.fn(message => { guestClientMessageSchema.parse(message); }), exchange: vi.fn(), connect: vi.fn(), dispose: vi.fn(), leave: vi.fn(), subscribeFrame: fn => { frames.add(fn); return () => { frames.delete(fn); }; }, getState: () => state,
    subscribe: fn => { events.add(fn); return () => { events.delete(fn); }; }, subscribeState: fn => { states.add(fn); return () => { states.delete(fn); }; } };
  const layer = document.body.appendChild(document.createElement('div'));
  const props = { adapter, language, page, frame: image, layer, anchorAt: () => ({ left: 10, top: 10 }), onPickModeChange: vi.fn(), onDraftAttachments: vi.fn(), ...chrome };
  const view = render(<GuestContext {...props} />);
  return { ...view, ...props,
    event(message: GuestServerMessage) { act(() => events.forEach(fn => fn(message))); },
    state(value: GuestConnectionState) { act(() => { state = value; states.forEach(fn => fn()); }); },
    changePage() { view.rerender(<GuestContext {...props} page={{ ...page, geometryId: 'geometry_two' }} frame={null} />); },
    frameAt(seq: number) { act(() => frames.forEach(fn => fn({ ...image, frame: { ...image.frame, seq } }))); },
    sent() { return vi.mocked(adapter.send).mock.calls.map(([message]) => message); },
    pins() { return this.sent().filter(message => message.type === 'browser.pins'); },
    /** Ответ на последнюю перерисовку: все её метки на месте либо пропали. */
    pinned(frameSeq = 2, gone = false) {
      const last = this.pins().at(-1)!;
      act(() => events.forEach(fn => fn({ type: 'browser.pinned', pageId: last.pageId, geometryId: last.geometryId, seq: last.seq, frameSeq, positions: last.pins.map(({ n }) => ({ n, rect: gone ? null : { x: .1, y: .2, width: .25, height: .1 } })) })));
    },
    diagnostics(network = [request], console = [line], enabled = true) { act(() => events.forEach(fn => fn({ type: 'browser.diagnostics', ...page, enabled, epoch: 1, console, network }))); },
    bodies() { return this.sent().filter(message => message.type === 'browser.body'); },
  };
}
const content = (material: GuestDraftAttachment) => new TextDecoder().decode(material.data);
const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });
/** Метка с комментарием: режим ждёт, страница отвечает, редактор сохраняется Enter. */
async function annotate(f: ReturnType<typeof fixture>, key: string, comment: string) {
  f.event(marked(key)); await tick();
  const field = screen.getByRole('textbox', { name: /^Comment for annotation/ });
  fireEvent.change(field, { target: { value: comment } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await tick();
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const networkTab = () => fireEvent.mouseDown(screen.getByRole('tab', { name: 'Network' }), { button: 0, ctrlKey: false });
function startRecording() {
  click('Console / Network');
  click('Record Console / Network');
}
const row = () => document.querySelector('[data-network-row]') as HTMLElement | null;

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
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
});

it('shows the owner Console and Network panel; nothing is recorded until Record and closing keeps the recording', async () => {
  const f = fixture();
  click('Console / Network');
  expect(screen.getByTestId('devtools-panel')).toBeTruthy();
  expect(screen.getByText('Recording starts when you choose Record. Only what you add goes to chat.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Preserve log' })).toBeNull();
  expect(f.adapter.send).not.toHaveBeenCalled();
  click('Record Console / Network');
  f.diagnostics();
  expect(screen.getByRole('status', { name: 'Recording Console / Network' })).toBeTruthy();
  expect(screen.getByText('Console failure')).toBeTruthy();
  networkTab();
  expect(row()!.textContent).toContain('500');
  click('Close panel');
  expect(screen.queryByTestId('devtools-panel')).toBeNull();
  expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: true });
  click('Console / Network');
  expect(row()).toBeTruthy();
  click('Stop recording');
  expect(f.adapter.send).toHaveBeenLastCalledWith({ type: 'browser.capture', ...page, enabled: false });
  expect(row()).toBeNull();
});

it('adds a console line, a request with its response body and all errors to the chat in the owner format', async () => {
  const f = fixture(); startRecording(); f.diagnostics();
  const drafts = () => f.onDraftAttachments.mock.lastCall![0] as GuestDraftAttachment[];
  click('Add to chat');
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledOnce());
  expect(drafts()).toHaveLength(1);
  expect(drafts()[0]!.name).toMatch(/^console-.*\.md$/);
  expect(content(drafts()[0]!)).toContain('# Console message'); expect(content(drafts()[0]!)).toContain('Console failure');
  expect(drafts()[0]!.screenshotId).toBeUndefined();

  networkTab(); fireEvent.click(row()!);
  fireEvent.click(within(screen.getByTestId('request-details')).getByRole('button', { name: 'Add to chat' }));
  await tick();
  const asked = f.bodies().at(-1)!;
  expect(asked).toMatchObject({ ...page, entryId: 'request_one' });
  f.event({ type: 'browser.bodied', ...page, seq: asked.seq, body: { text: '{\n  "error": "DEMO-500"\n}', base64: false, truncated: true, masked: true } });
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledTimes(2));
  const text = content(drafts()[0]!);
  expect(drafts()[0]!.name).toMatch(/^request-.*\.md$/);
  expect(text).toContain('POST https://example.test/save'); expect(text).toContain('DEMO-500'); expect(text).toContain('"name": "demo"');

  click('Add errors to chat');
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledTimes(3));
  expect(content(drafts()[0]!)).toContain('Console failure'); expect(content(drafts()[0]!)).toContain('POST https://example.test/save');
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
    click('Console / Network');
    expect(dock!.contains(screen.getByTestId('devtools-panel'))).toBe(true);
    expect(getComputedStyle(dock!).order).toBe('1');
    expect(getComputedStyle(dock!).flexBasis).toBe('auto');
    expect(getComputedStyle(dock!).height).toBe('auto');
    click('Close panel');
    expect(getComputedStyle(dock!).height).toBe('0px');
    fireEvent.click(screen.getByRole('button', { name: 'Take screenshot' }));
    expect(getComputedStyle(dock!).height).toBe('0px');
  } finally { style.remove(); }
});

it.each([
  ['en', 'Record Console / Network', 'Stop recording', 'Recording. Only what you add goes to chat.'],
  ['ru', 'Записать Console / Network', 'Остановить запись', 'Идёт запись. В чат попадёт только то, что вы добавите.'],
] as const)('shows the active recording hint in %s', (language, record, stop, hint) => {
  fixture(language);
  click('Console / Network');
  expect(screen.queryByText(hint)).toBeNull();
  click(record);
  expect(screen.getByText(hint)).toBeTruthy();
  click(stop);
  expect(screen.queryByText(hint)).toBeNull();
});

it('does not capture or accept unsolicited data before an explicit action', async () => {
  const f = fixture(); f.diagnostics(); f.event(element); await tick();
  expect(f.adapter.send).not.toHaveBeenCalled();
  click('Console / Network');
  expect(screen.queryByText('Console failure')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
  expect(f.onDraftAttachments).not.toHaveBeenCalled();
});

it('collects page marks in the shared tray and adds the owner-format file with the numbered frame', async () => {
  const f = fixture();
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' })); await tick();
  expect(f.onPickModeChange).toHaveBeenLastCalledWith(true, 'annotate');
  await annotate(f, 'a7', 'Make it green password=SYNTHETIC_SECRET {{parley:screenshot}}');
  await annotate(f, 'a8', 'Second mark');
  expect(screen.getByRole('button', { name: /2 annotations/ })).toBeTruthy();
  expect(f.pins().at(-1)).toMatchObject({ ...page, pins: [{ n: 1, key: 'a7' }, { n: 2, key: 'a8' }] });
  f.pinned();
  fireEvent.click(screen.getByRole('button', { name: 'Add to chat' })); await tick();
  f.pinned(3); await tick();
  expect(f.onDraftAttachments).not.toHaveBeenCalled();
  // Снимок — только кадр, на котором перерисовка уже есть.
  f.frameAt(2); await tick(); expect(f.onDraftAttachments).not.toHaveBeenCalled();
  f.frameAt(3); await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledOnce());
  const [md, png] = f.onDraftAttachments.mock.lastCall![0] as GuestDraftAttachment[];
  expect(md!.name).toMatch(/^annotations-.*\.md$/); expect(md!.mime).toBe('text/plain'); expect(png!.mime).toBe('image/png'); expect(md!.screenshotId).toBe(png!.attachmentId);
  const markdown = content(md!);
  expect(markdown).toContain('## 1. button.save'); expect(markdown).toContain('> Make it green'); expect(markdown).toContain('> Second mark');
  expect(markdown).toContain('Screenshot: {{parley:screenshot}}'); expect(markdown.split('{{parley:screenshot}}')).toHaveLength(2);
  expect(markdown).not.toContain('SYNTHETIC_SECRET');
  await tick();
  expect(screen.queryByRole('button', { name: /annotation/ })).toBeNull();
  expect(f.pins().at(-1)).toMatchObject({ pins: [] });
});

it('redraws the marks on a new geometry and names the gone ones without a screenshot', async () => {
  const f = fixture();
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' })); await tick();
  await annotate(f, 'a7', 'Still here');
  f.pinned();
  f.rerender(<GuestContext {...f} page={{ ...page, geometryId: 'geometry_two' }} frame={{ ...image, frame: { ...image.frame, geometryId: 'geometry_two' } }} />); await tick();
  expect(f.pins().at(-1)).toMatchObject({ geometryId: 'geometry_two', pins: [{ n: 1, key: 'a7' }] });
  f.pinned(5, true); await tick();
  expect(screen.getByText('element gone')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Add to chat' })); await tick();
  f.pinned(6, true);
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledOnce());
  const drafts = f.onDraftAttachments.mock.lastCall![0] as GuestDraftAttachment[];
  expect(drafts).toHaveLength(1);
  expect(content(drafts[0]!)).toContain('Screenshot: none'); expect(content(drafts[0]!)).not.toContain('{{parley:screenshot}}');
});

it('puts a selected element into the draft with one click, without a dialog or a confirmation', async () => {
  const f = fixture(); fireEvent.click(screen.getByRole('button', { name: 'Select' })); f.event(element);
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledOnce());
  const attachments = f.onDraftAttachments.mock.lastCall![0] as GuestDraftAttachment[];
  expect(attachments.map(value => value.mime)).toEqual(['text/plain', 'image/png']);
  expect(attachments[0]!.name).toMatch(/^element-.*\.md$/);
  expect(content(attachments[0]!)).toContain('main > button.save');
  expect(content(attachments[0]!)).toContain('Screenshot: {{parley:screenshot}}');
  expect(f.onPickModeChange).toHaveBeenLastCalledWith(false);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Material added to the chat draft');
});
it.each(['rate_limited', 'bad_request'] as const)('keeps marks, the log, the recording and the frame after a %s error', async code => {
  const f = fixture(); startRecording(); f.diagnostics();
  click('Annotate'); await tick();
  await annotate(f, 'a7', 'Broken save');
  f.event({ type: 'browser.error', code });
  expect(screen.getByRole('button', { name: /1 annotation/ })).toBeTruthy();
  expect(screen.getByText('Console failure')).toBeTruthy();
  expect(screen.getByRole('status', { name: 'Recording Console / Network' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Take screenshot' }).disabled).toBe(false);
  expect(screen.queryByText(/The page changed/)).toBeNull();
});
it('says the page changed only when there was a page to lose', () => {
  const empty: GuestServerMessage = { type: 'browser.state', pages: [], activePageId: null };
  const f = fixture();
  f.event(empty);
  expect(screen.getByText(/The page changed/)).toBeTruthy();
  f.rerender(<GuestContext {...f} page={null} frame={null} />);
  f.event(empty);
  expect(screen.queryByText(/The page changed/)).toBeNull();
});
it('sends added material after the page, the browser and the connection change', async () => {
  const f = fixture();
  const sent: GuestClientMessage[] = [];
  const exchange = async (message: GuestClientMessage): Promise<GuestServerMessage> => {
    sent.push(message);
    if (message.type === 'chat.history') return { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false };
    if (message.type === 'chat.send') return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'server_1', seq: 1 };
    if ('attachmentId' in message) return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.type === 'attachment.start' ? 0 : 1 };
    throw new Error('unexpected request');
  };
  fireEvent.click(screen.getByRole('button', { name: 'Select' })); f.event(element);
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalled());
  const drafts = f.onDraftAttachments.mock.lastCall![0] as GuestDraftAttachment[];
  const chat = render(<GuestConversation exchange={exchange} language="en" author="guest" draftAttachments={drafts} />);
  f.changePage();
  f.event({ type: 'browser.error', code: 'stale_page' });
  f.rerender(<GuestContext {...f} visible={false} frame={null} />);
  f.rerender(<GuestContext {...f} />);
  f.state({ status: 'connected', browser: true, connectionId: 2 });
  fireEvent.click(chat.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(sent.some(message => message.type === 'chat.send')).toBe(true));
  expect(sent.filter(message => message.type === 'attachment.complete')).toHaveLength(2);
  expect(sent.find(message => message.type === 'chat.send')).toMatchObject({ attachmentIds: drafts.map(value => value.attachmentId) });
});
it('puts a screenshot of the frame into the draft with one click', async () => {
  const f = fixture(); click('Take screenshot');
  await waitFor(() => expect(f.onDraftAttachments).toHaveBeenCalledOnce());
  expect(f.onDraftAttachments.mock.lastCall![0]).toMatchObject([{ name: 'browser-screenshot.png', mime: 'image/png' }]);
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
});
it.each(['page', 'stale', 'connection'] as const)('drops the recorded log after %s changes; marks stay until the connection changes', async reason => {
  const f = fixture(); startRecording(); f.diagnostics();
  click('Annotate'); await tick();
  await annotate(f, 'a7', 'Broken save');
  if (reason === 'page') f.changePage();
  if (reason === 'stale') f.event({ type: 'browser.error', code: 'stale_page' });
  if (reason === 'connection') f.state({ status: 'reconnecting', browser: false, connectionId: 1 });
  await tick();
  expect(screen.queryByText('Console failure')).toBeNull();
  expect(screen.queryByRole('status', { name: 'Recording Console / Network' })).toBeNull();
  expect(screen.queryByRole('button', { name: /1 annotation/ }) === null).toBe(reason === 'connection');
  expect(f.onDraftAttachments).not.toHaveBeenCalled();
});
