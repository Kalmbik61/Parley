import { expect, expectTypeOf, it } from 'vitest';
import * as remote from './index.js';
import type { GuestBrowserCommand, GuestBrowserEvent, GuestBrowserFrame, GuestClientMessage, GuestServerMessage } from './index.js';

const geometry = { pageId: 'p1', geometryId: 'g1' };
const commands = [
  ...['select', 'back', 'forward', 'reload', 'close'].map(name => ({ type: `browser.${name}`, ...geometry })),
  { type: 'browser.navigate', ...geometry, url: 'https://example.test/' },
  { type: 'browser.resize', ...geometry, width: 800, height: 600 },
  { type: 'browser.find', ...geometry, text: 'кнопка', forward: true },
  { type: 'browser.zoom', ...geometry, factor: 1.25 },
  { type: 'browser.emulate', ...geometry, mobile: true, width: 390, height: 844 },
  { type: 'browser.input', ...geometry, action: { kind: 'touch', phase: 'start', points: [{ id: 0, x: 12, y: 20 }] } },
  { type: 'browser.capture', ...geometry, enabled: true },
  { type: 'browser.body', ...geometry, seq: 3, entryId: '1000.1' },
  { type: 'browser.unhover', ...geometry },
  { type: 'browser.mark', ...geometry, seq: 1, mode: 'annotate', x: 12, y: 20, toX: 40, toY: 60 },
  { type: 'browser.pins', ...geometry, seq: 2, pins: [{ n: 1, key: 'a7' }] },
  { type: 'browser.ack', ...geometry, seq: 1 },
];
const page = { ...geometry, url: 'https://example.test/', title: 'Demo', error: null };
const entry = {
  id: '1000.1', epoch: 1, ts: 1, method: 'POST', url: 'https://example.test/api', kind: 'fetch', status: 400, statusText: 'Bad Request', failure: null,
  mimeType: 'application/json', encodedBytes: 20, durationMs: 1.5, fromCache: false, remoteAddress: null,
  requestHeaders: [['Content-Type', 'application/json']], responseHeaders: [], hasPostData: true, postData: '{"synthetic":true}', masked: true,
};
const line = { id: 2, epoch: 1, ts: 1, level: 'error', origin: 'console', text: 'Synthetic error', location: { url: 'https://example.test/app.js', line: 3, column: 4 }, stack: [{ fn: 'save', url: 'https://example.test/app.js', line: 3, column: 4 }], count: 1 };
const diagnostics = { type: 'browser.diagnostics', ...geometry, enabled: true, epoch: 1, console: [line], network: [entry] };
const bodied = { type: 'browser.bodied', ...geometry, seq: 3, body: { text: '{}', base64: false, truncated: false, masked: true } };
const viewport = { width: 800, height: 600, dpr: 2 };
const data = { selector: '#submit', text: 'Submit', html: '<button id="submit">Submit</button>', styles: { color: 'rgb(0, 0, 0)' }, role: 'button', name: 'Submit', react: [{ name: 'SubmitButton', source: null, approx: false }] };
const marked = { type: 'browser.marked', ...geometry, seq: 1, target: { kind: 'element', key: 'a7', ...data, anchor: { fx: 0.1, fy: 0.2 }, viewport } };
const targets = [
  { kind: 'region', key: 'a8', rect: { x: -5, y: 4800, width: 300, height: 20 }, elements: [{ selector: 'main', text: 'Synthetic' }], anchor: { fx: 0, fy: 1 }, viewport },
  { kind: 'edit', n: 20 },
  { kind: 'select', ...data, rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 }, viewport },
  null,
].map(target => ({ ...marked, target }));
const pinned = { type: 'browser.pinned', ...geometry, seq: 2, frameSeq: 9, positions: [{ n: 1, rect: { x: 0.1, y: -2, width: 0.2, height: 0.1 } }, { n: 2, rect: null }] };

it.each(commands)('accepts the geometry-bound command $type', command => {
  expect(remote.guestClientMessageSchema.parse(command)).toEqual(command);
});

it.each(commands)('rejects missing geometry and authority on $type', command => {
  for (const field of ['pageId', 'geometryId']) {
    const legacy = { ...command } as Record<string, unknown>;
    delete legacy[field];
    expect(remote.guestClientMessageSchema.safeParse(legacy).success).toBe(false);
  }
  expect(remote.guestClientMessageSchema.safeParse({ ...command, method: 'Runtime.evaluate' }).success).toBe(false);
});

it('accepts bounded touch phases and rejects malformed or arbitrary input', () => {
  for (const phase of ['start', 'move', 'end', 'cancel']) {
    const action = { kind: 'touch', phase, points: phase === 'start' || phase === 'move' ? [{ id: 0, x: 0, y: 4096 }] : [] };
    expect(remote.guestClientMessageSchema.safeParse({ type: 'browser.input', ...geometry, action }).success).toBe(true);
  }
  for (const action of [
    { kind: 'touch', phase: 'start', points: [] },
    { kind: 'touch', phase: 'move', points: [] },
    { kind: 'touch', phase: 'down', points: [{ id: 0, x: 0, y: 0 }] },
    ...[{ id: 10, x: 0, y: 0 }, { id: 0.5, x: 0, y: 0 }, { id: 0, x: -1, y: 0 }, { id: 0, x: 0, y: 4097 }, { id: 0, x: 0, y: 0, target: 'other' }]
      .map(point => ({ kind: 'touch', phase: 'start', points: [point] })),
    { kind: 'touch', phase: 'move', points: Array(11).fill({ id: 0, x: 0, y: 0 }) },
    { kind: 'touch', phase: 'move', points: Array(2).fill({ id: 0, x: 0, y: 0 }) },
    { kind: 'script', text: 'void 0' },
  ]) expect(remote.guestClientMessageSchema.safeParse({ type: 'browser.input', ...geometry, action }).success).toBe(false);
});

it('bounds navigation, zoom, search, emulation and mark fields', () => {
  for (const command of [
    { type: 'browser.zoom', factor: 0 }, { type: 'browser.zoom', factor: 5.01 },
    { type: 'browser.find', text: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES), forward: true },
    { type: 'browser.find', text: 'query', forward: 'true' },
    { type: 'browser.emulate', mobile: true, width: 4097, height: 800 },
    { type: 'browser.navigate', url: 'https://user:secret@example.test/' },
    { type: 'browser.mark', seq: 1, mode: 'annotate', x: Infinity, y: 0, toX: 0, toY: 0 },
    { type: 'browser.mark', seq: 1, mode: 'annotate', x: 0, y: 0, toX: 0, toY: -1 },
    { type: 'browser.mark', seq: 1, mode: 'script', x: 0, y: 0, toX: 0, toY: 0 },
    { type: 'browser.pins', seq: 1, pins: [{ n: 21, key: 'a1' }] },
    { type: 'browser.pins', seq: 1, pins: [{ n: 1, key: '"); alert(1); ("' }] },
    { type: 'browser.pins', seq: 1, pins: Array(21).fill({ n: 1, key: 'a1' }) },
    { type: 'browser.pick', x: 0, y: 0 },
    { type: 'browser.capture', enabled: 'true' }, { type: 'browser.cdp', method: 'Page.navigate' },
  ]) expect(remote.guestClientMessageSchema.safeParse({ ...geometry, ...command }).success).toBe(false);
});

it('describes only pages in a bounded state and uses guest error codes', () => {
  for (const state of [
    { type: 'browser.state', pages: [page], activePageId: page.pageId },
    { type: 'browser.state', pages: [], activePageId: null },
    { type: 'browser.state', pages: [{ ...page, url: 'about:blank', error: 'Unavailable' }], activePageId: null },
  ]) expect(remote.guestServerMessageSchema.parse(state)).toEqual(state);
  for (const code of remote.GUEST_ERROR_CODES) {
    expect(remote.guestServerMessageSchema.parse({ type: 'browser.error', code })).toEqual({ type: 'browser.error', code });
  }
  for (const value of [
    { type: 'browser.state', pages: [{ ...page, geometryId: undefined }], activePageId: 'p1' },
    { type: 'browser.state', pages: [{ ...page, error: undefined }], activePageId: 'p1' },
    { type: 'browser.state', pages: Array(33).fill(page), activePageId: 'p1' },
    { type: 'browser.error', code: 'arbitrary' },
    { type: 'browser.error', code: 'bad_request', message: 'private details' },
  ]) expect(remote.guestServerMessageSchema.safeParse(value).success).toBe(false);
});

it('keeps diagnostics and mark replies separate from capture and mark commands', () => {
  for (const event of [diagnostics, { ...diagnostics, console: [], network: [] }, bodied, { ...bodied, body: null }, marked, ...targets, pinned]) {
    expect(remote.guestServerMessageSchema.parse(event)).toEqual(event);
    expect(remote.guestClientMessageSchema.safeParse(event).success).toBe(false);
    for (const field of ['pageId', 'geometryId']) {
      const legacy = { ...event } as Record<string, unknown>;
      delete legacy[field];
      expect(remote.guestServerMessageSchema.safeParse(legacy).success).toBe(false);
    }
  }
  for (const event of [
    { ...diagnostics, network: [{ ...entry, cookies: 'synthetic' }] },
    { ...diagnostics, network: [{ ...entry, masked: undefined }] },
    { ...diagnostics, network: [{ ...entry, remoteAddress: '192.0.2.1' }] },
    { ...diagnostics, network: [{ ...entry, kind: 'cdp' }] },
    { ...diagnostics, network: [{ ...entry, status: 600 }] },
    { ...diagnostics, network: [{ ...entry, durationMs: -1 }] },
    { ...diagnostics, network: [{ ...entry, url: 'file:///synthetic' }] },
    { ...diagnostics, network: [{ ...entry, postData: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES) }] },
    { ...diagnostics, network: Array(101).fill(entry) },
    { ...diagnostics, console: [{ ...line, location: { ...line.location, url: 'file:///synthetic' } }] },
    { ...bodied, body: { ...bodied.body, masked: false } },
    { ...marked, target: { ...marked.target, key: 'b1' } },
    { ...marked, target: { ...marked.target, point: { x: 1, y: 1 } } },
    { ...marked, target: { ...marked.target, react: [{ name: 'A', source: '/synthetic/file.tsx', approx: false }] } },
    { ...marked, target: { ...marked.target, anchor: { fx: 2, fy: 0 } } },
    { ...pinned, positions: [{ n: 1, rect: { x: 0, y: 0, width: -1, height: 1 } }] },
    { type: 'browser.capture', ...geometry, enabled: true },
    { type: 'browser.mark', ...geometry, seq: 1, mode: 'select', x: 1, y: 2, toX: 1, toY: 2 },
  ]) expect(remote.guestServerMessageSchema.safeParse(event).success).toBe(false);
});

it('applies the JSON byte limit to diagnostics after escaping', () => {
  const small = { ...diagnostics, network: [], console: [{ ...line, text: '\u0000'.repeat(9000) }] };
  expect(remote.guestServerMessageSchema.safeParse(small).success).toBe(true);
  expect(remote.guestServerMessageSchema.safeParse({ ...small, console: [...small.console, ...small.console] }).success).toBe(false);
});

it('exports browser-only command and non-frame event unions from the remote entry', () => {
  expectTypeOf<GuestBrowserCommand>().toEqualTypeOf<Extract<GuestClientMessage, { type: `browser.${string}` }>>();
  expectTypeOf<GuestBrowserEvent>().toEqualTypeOf<Exclude<Extract<GuestServerMessage, { type: `browser.${string}` }>, GuestBrowserFrame>>();
});
