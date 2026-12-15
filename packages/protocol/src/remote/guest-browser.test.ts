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
  { type: 'browser.pick', ...geometry, x: 12, y: 20 },
  { type: 'browser.ack', ...geometry, seq: 1 },
];
const page = { ...geometry, url: 'https://example.test/', title: 'Demo', error: null };
const entry = { id: 'e1', kind: 'network', method: 'POST', url: 'https://example.test/api', status: 400, durationMs: 1.5, text: 'Failure', body: '{"synthetic":true}' };
const diagnostics = { type: 'browser.diagnostics', ...geometry, entries: [entry], enabled: true };
const element = { type: 'browser.element', ...geometry, x: 12, y: 20, selector: '#submit', text: 'Submit', rect: { x: 10, y: 15, width: 80, height: 30 } };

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

it('bounds navigation, zoom, search, emulation and pick fields', () => {
  for (const command of [
    { type: 'browser.zoom', factor: 0 }, { type: 'browser.zoom', factor: 5.01 },
    { type: 'browser.find', text: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES), forward: true },
    { type: 'browser.find', text: 'query', forward: 'true' },
    { type: 'browser.emulate', mobile: true, width: 4097, height: 800 },
    { type: 'browser.navigate', url: 'https://user:secret@example.test/' },
    { type: 'browser.pick', x: Infinity, y: 0 }, { type: 'browser.pick', x: 0, y: -1 },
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

it('keeps diagnostics and element replies separate from capture and pick commands', () => {
  for (const event of [diagnostics, { ...diagnostics, entries: [{ id: 'e2', kind: 'console', text: 'Synthetic error' }] }, element]) {
    expect(remote.guestServerMessageSchema.parse(event)).toEqual(event);
    expect(remote.guestClientMessageSchema.safeParse(event).success).toBe(false);
    for (const field of ['pageId', 'geometryId']) {
      const legacy = { ...event } as Record<string, unknown>;
      delete legacy[field];
      expect(remote.guestServerMessageSchema.safeParse(legacy).success).toBe(false);
    }
  }
  for (const event of [
    { ...diagnostics, entries: [{ ...entry, headers: { cookie: 'synthetic' } }] },
    { ...diagnostics, entries: [{ ...entry, kind: 'cdp' }] },
    { ...diagnostics, entries: [{ ...entry, status: 600 }] },
    { ...diagnostics, entries: [{ ...entry, durationMs: -1 }] },
    { ...diagnostics, entries: [{ ...entry, body: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES) }] },
    { ...diagnostics, entries: Array(101).fill(entry) },
    { ...element, rect: { ...element.rect, width: -1 } },
    { ...element, rect: { ...element.rect, path: '/synthetic/file' } },
    { ...element, selector: 'x'.repeat(4097) },
    { type: 'browser.capture', ...geometry, enabled: true },
    { type: 'browser.pick', ...geometry, x: 1, y: 2 },
  ]) expect(remote.guestServerMessageSchema.safeParse(event).success).toBe(false);
});

it('applies the JSON byte limit to diagnostics after escaping', () => {
  const small = { ...diagnostics, entries: [{ id: 'e1', kind: 'console', text: '\u0000'.repeat(9000) }] };
  expect(remote.guestServerMessageSchema.safeParse(small).success).toBe(true);
  expect(remote.guestServerMessageSchema.safeParse({ ...small, entries: [...small.entries, ...small.entries] }).success).toBe(false);
});

it('exports browser-only command and non-frame event unions from the remote entry', () => {
  expectTypeOf<GuestBrowserCommand>().toEqualTypeOf<Extract<GuestClientMessage, { type: `browser.${string}` }>>();
  expectTypeOf<GuestBrowserEvent>().toEqualTypeOf<Exclude<Extract<GuestServerMessage, { type: `browser.${string}` }>, GuestBrowserFrame>>();
});
