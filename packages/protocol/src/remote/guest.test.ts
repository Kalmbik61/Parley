import { describe, expect, it } from 'vitest';
import * as remote from './index.js';

const send = { type: 'chat.send', clientMsgId: 'm1', text: 'При самовывозе ошибка', attachmentIds: ['a1'] };
const message = { type: 'chat.message', seq: 3, id: 'msg3', author: { kind: 'guest', name: 'Александр' }, text: send.text, attachmentIds: ['a1'] };

it('defines cancellation, indexed retrieval and the Markdown screenshot reference', () => {
  for (const value of [
    { type: 'attachment.cancel', attachmentId: 'a1' },
    { type: 'attachment.get', attachmentId: 'a1', index: 2 },
    { type: 'attachment.start', attachmentId: 'md1', mime: 'text/plain', size: 32, screenshotId: 'png1' },
  ]) expect(remote.guestClientMessageSchema.safeParse(value).success).toBe(true);
  expect(remote.guestServerMessageSchema.safeParse({ type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: 'AQID', mime: 'image/png', size: 3 }).success).toBe(true);
});

it('rejects attachment authority, invalid metadata and noncanonical base64', () => {
  for (const value of [
    { type: 'attachment.start', attachmentId: 'md1', mime: 'image/png', size: 3, screenshotId: 'png1' },
    { type: 'attachment.start', attachmentId: 'md1', mime: 'text/plain', size: 3, screenshotId: 'md1' },
    { type: 'attachment.start', attachmentId: 'a1', mime: 'text/plain', size: 3, storageKey: 'other' },
    { type: 'attachment.get', attachmentId: 'a1', index: -1 },
    { type: 'attachment.cancel', attachmentId: 'a1', path: '/synthetic/file' },
    { type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: 'YR==' },
  ]) expect(remote.guestClientMessageSchema.safeParse(value).success).toBe(false);
  for (const patch of [{ size: 0 }, { size: remote.GUEST_ATTACHMENT_MAX_BYTES + 1 }, { mime: 'image/gif' }, { data: 'YR==' }, { path: '/synthetic/file' }]) {
    expect(remote.guestServerMessageSchema.safeParse({ type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: 'YQ==', mime: 'text/plain', size: 1, ...patch }).success).toBe(false);
  }
});

it('preserves an opaque screenshot reference on a Markdown download chunk', () => {
  const chunk = { type: 'attachment.chunk', attachmentId: 'md1', index: 0, data: 'YQ==', mime: 'text/plain', size: 1, screenshotId: 'png_1-opaque' };
  expect(remote.guestServerMessageSchema.parse(chunk)).toEqual(chunk);
});

it.each([
  { screenshotId: '' }, { screenshotId: '../png1' }, { screenshotId: 'a'.repeat(129) },
  { screenshotId: 1 }, { screenshotId: null }, { screenshotId: {} }, { screenshotId: 'md1' },
  { mime: 'image/png' }, { mime: 'image/jpeg' }, { mime: 'application/json' },
])('rejects invalid screenshot references on download chunks', patch => {
  expect(remote.guestServerMessageSchema.safeParse({ type: 'attachment.chunk', attachmentId: 'md1', index: 0, data: 'YQ==', mime: 'text/plain', size: 1, screenshotId: 'png1', ...patch }).success).toBe(false);
});

it('bounds actual JSON bytes including escaping for requests and history pages', () => {
  expect(remote.guestClientMessageSchema.safeParse({ ...send, text: '\u0000'.repeat(10000) }).success).toBe(false);
  const large = { ...message, text: '\u0000'.repeat(8000) };
  const page = { type: 'chat.history', messages: [large], nextSeq: 3, hasMore: true };
  expect(remote.guestServerMessageSchema.safeParse(page).success).toBe(true);
  expect(remote.guestServerMessageSchema.safeParse({ ...page, messages: [large, large] }).success).toBe(false);
});

describe('guest external contract', () => {
  it('exports strict, separate client and server schemas for the agreed examples', () => {
    expect(remote).toHaveProperty('guestClientMessageSchema');
    expect(remote).toHaveProperty('guestServerMessageSchema');
    expect(remote.guestClientMessageSchema.parse(send)).toEqual(send);
    expect(remote.guestServerMessageSchema.parse(message)).toEqual(message);
  });
});

it.each(['role', 'author', 'ref', 'path', 'sessionId', 'target', 'method', 'params'])('rejects client authority or routing field %s', field => {
  expect(remote.guestClientMessageSchema.safeParse({ ...send, [field]: 'other' }).success).toBe(false);
});

it('rejects owner RPC, server messages, unknown operations and foreign browser targets', () => {
  for (const value of [message, { method: 'sessions.list', params: {} }, { type: 'guest.invite.revoke' },
    { type: 'browser.input', pageId: 'p1', geometryId: 'g1', action: { kind: 'click', x: 0, y: 0, target: 'other' } },
    { type: 'browser.open', url: 'file:///tmp/test' }]) {
    expect(remote.guestClientMessageSchema.safeParse(value).success).toBe(false);
  }
});

it('bounds UTF-8 text, history, attachment chunks and browser geometry', () => {
  expect(remote.guestClientMessageSchema.safeParse({ ...send, text: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES / 2) }).success).toBe(true);
  for (const value of [{ ...send, text: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES / 2 + 1) },
    { ...send, attachmentIds: Array(17).fill('a1') },
    { type: 'chat.history', afterSeq: -1, limit: 1 }, { type: 'chat.history', afterSeq: 0, limit: 101 },
    { type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: 'A'.repeat(remote.GUEST_CHUNK_MAX_BYTES * 2) },
    { type: 'browser.input', pageId: 'p1', geometryId: 'g1', action: { kind: 'pointer', phase: 'down', x: -1, y: 0, button: 0 } }]) {
    expect(remote.guestClientMessageSchema.safeParse(value).success).toBe(false);
  }
});

it('defines capability negotiation, entry, recovery and pre-acceptance overload', () => {
  for (const value of [{ type: 'guest.hello', protocol: 1 }, { type: 'guest.enter' }, { type: 'guest.resume', afterSeq: 3 },
    { type: 'chat.history', afterSeq: 0, limit: 100 },
    { type: 'attachment.start', attachmentId: 'a1', mime: 'image/png', size: 32 },
    { type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: 'AQID' },
    { type: 'attachment.complete', attachmentId: 'a1' }, { type: 'attachment.get', attachmentId: 'a1' },
    { type: 'browser.open', url: 'https://example.test/' },
    { type: 'browser.navigate', pageId: 'p1', geometryId: 'g1', url: 'https://example.test/' },
    { type: 'browser.close', pageId: 'p1', geometryId: 'g1' }, { type: 'browser.resize', pageId: 'p1', geometryId: 'g1', width: 800, height: 600 },
    { type: 'browser.input', pageId: 'p1', geometryId: 'g1', action: { kind: 'key', phase: 'up', key: 'Enter' } },
    { type: 'browser.visibility', visible: false }]) {
    expect(remote.guestClientMessageSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
  }
  expect(remote.guestClientMessageSchema.safeParse({ type: 'guest.hello', protocol: 2 }).success).toBe(false);
  for (const value of [
    { type: 'guest.capabilities', protocol: 1, features: ['chat', 'attachments', 'browser'] },
    { type: 'guest.bound', admissionId: 'a1', generation: 1, state: 'pending' },
    { type: 'guest.state', admissionId: 'a1', generation: 1, state: 'active', guestName: 'Guest', expiresAt: 1000 },
    { type: 'chat.history', messages: [message], nextSeq: 3, hasMore: false },
    { type: 'chat.ack', clientMsgId: 'm1', id: 'msg3', seq: 3 },
    { type: 'chat.rejected', clientMsgId: 'm1', code: 'queue_full', accepted: false, retry: 'same_clientMsgId' },
    { type: 'attachment.ack', attachmentId: 'a1', index: 0 },
    { type: 'browser.frame', pageId: 'p1', geometryId: 'g1', seq: 1, width: 800, height: 600, mime: 'image/jpeg', byteLength: 3 },
  ]) expect(remote.guestServerMessageSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
  for (const code of ['unsupported_version', 'unavailable', 'revoked', 'expired', 'stale_page', 'binding_uncertain']) {
    expect(remote.guestServerMessageSchema.safeParse({ type: 'guest.error', code }).success).toBe(true);
  }
  expect(remote.guestServerMessageSchema.safeParse({ type: 'chat.rejected', clientMsgId: 'm1', code: 'queue_full', accepted: true, retry: 'same_clientMsgId' }).success).toBe(false);
});

it('exports a separate relay guest lifecycle without widening phone frames', () => {
  expect(remote).toHaveProperty('guestHostFrame');
  expect(remote).toHaveProperty('guestRelayFrame');
  const route = remote.b64urlEncode(new Uint8Array(16).fill(1));
  const registration = { v: 1, t: 'guest.register', requestId: 'r1', route, salt: route, expiresAt: 1000, webOrigin: 'https://guest.example.test' };
  expect(remote.guestHostFrame.parse(registration)).toEqual(registration);
  expect(remote.hostFrame.safeParse(registration).success).toBe(false);
  expect(remote.guestRelayFrame.parse({ v: 1, t: 'guest.registered', requestId: 'r1', route })).toBeTruthy();
  expect(remote.guestHostFrame.parse({ v: 1, t: 'guest.unregister', requestId: 'r1', route })).toBeTruthy();
  expect(remote.guestRelayFrame.parse({ v: 1, t: 'guest.unregistered', requestId: 'r1', route })).toBeTruthy();
  expect(remote.guestRelayFrame.parse({ v: 1, t: 'guest.registration_error', requestId: 'r1', route, code: 'capacity' })).toBeTruthy();
  const incoming = { v: 1, t: 'incoming', stream: 'st1', kind: 'guest', route };
  expect(remote.guestRelayFrame.parse(incoming)).toEqual(incoming);
  expect(remote.relayIncomingFrame.safeParse(incoming).success).toBe(false);
  expect(remote.relayOkFrame.safeParse({ v: 1, t: 'ok', guest: 1 }).success).toBe(false);
  expect(remote.guestConnectFrame.parse({ v: 1, t: 'guest.connect', route })).toBeTruthy();
  expect(remote.phoneFrame.safeParse({ v: 1, t: 'guest.connect', route }).success).toBe(false);
  for (const webOrigin of ['http://guest.example.test', 'https://guest.example.test/', 'https://guest.example.test/path', 'https://user@guest.example.test', 'null', '*']) {
    expect(remote.guestHostFrame.safeParse({ ...registration, webOrigin }).success).toBe(false);
  }
  for (const field of ['secret', 'psk', 'ref', 'url', 'guestKey']) {
    expect(remote.guestHostFrame.safeParse({ ...registration, [field]: 'private' }).success).toBe(false);
    expect(remote.guestConnectFrame.safeParse({ v: 1, t: 'guest.connect', route, [field]: 'private' }).success).toBe(false);
  }
  expect(remote.GUEST_RELAY_PROTOCOL_HEADER).toBe('X-Parley-Guest-Protocol');
});

it('accepts attachment-only chat and opaque visible reply references', () => {
  const reply = { ...send, text: '', replyTo: 'msg2' };
  expect(remote.guestClientMessageSchema.parse(reply)).toEqual(reply);
  expect(remote.guestClientMessageSchema.safeParse({ ...reply, attachmentIds: [] }).success).toBe(false);
  expect(remote.guestClientMessageSchema.safeParse({ ...reply, replyTo: { ref: 'foreign' } }).success).toBe(false);
  expect(remote.guestServerMessageSchema.parse({ ...message, replyTo: 'msg2' })).toHaveProperty('replyTo', 'msg2');
});

it('describes binary JPEGs and validates their exact bounded payload separately', () => {
  expect(remote).toHaveProperty('guestBrowserFramePayloadSchema');
  const frame = { type: 'browser.frame', pageId: 'p1', geometryId: 'g1', seq: 1, width: 800, height: 600, mime: 'image/jpeg', byteLength: 3 };
  expect(remote.guestServerMessageSchema.parse(frame)).toEqual(frame);
  expect(remote.guestServerMessageSchema.safeParse({ ...frame, data: 'AQID' }).success).toBe(false);
  expect(remote.guestBrowserFramePayloadSchema.parse({ frame, payload: new Uint8Array([1, 2, 3]) })).toBeTruthy();
  for (const payload of [new Uint8Array(2), new Uint8Array(4), 'AQID', [1, 2, 3], new ArrayBuffer(3)]) {
    expect(remote.guestBrowserFramePayloadSchema.safeParse({ frame, payload }).success).toBe(false);
  }
  expect(remote.guestBrowserFramePayloadSchema.safeParse({ frame: { ...frame, byteLength: remote.GUEST_FRAME_MAX_BYTES + 1 }, payload: new Uint8Array(remote.GUEST_FRAME_MAX_BYTES + 1) }).success).toBe(false);
  const ack = { type: 'browser.ack', pageId: 'p1', geometryId: 'g1', seq: 1 };
  expect(remote.guestClientMessageSchema.parse(ack)).toEqual(ack);
  expect(remote.guestClientMessageSchema.safeParse({ ...ack, seq: -1 }).success).toBe(false);
  expect(remote.guestServerMessageSchema.safeParse(ack).success).toBe(false);
});

it('rejects wildcard HTTPS origins and accepts one exact origin with an explicit port', () => {
  for (const origin of ['https://*.example.test', 'https://guest*.example.test', 'https://*', 'https://%2A.example.test']) {
    expect(remote.guestWebOriginSchema.safeParse(origin).success, origin).toBe(false);
  }
  expect(remote.guestWebOriginSchema.parse('https://guest.example.test:8443')).toBe('https://guest.example.test:8443');
});
it('carries only the agent state in chat.history, never its stop reason', () => {
  const request = { type: 'chat.history', afterSeq: 0, limit: 100, includeAgent: true };
  expect(remote.guestClientMessageSchema.parse(request)).toEqual(request);
  expect(remote.guestClientMessageSchema.safeParse({ ...request, includeAgent: false }).success).toBe(false);
  const page = { type: 'chat.history', messages: [message], nextSeq: 3, hasMore: false };
  for (const agent of ['ready', 'working', 'stopped']) expect(remote.guestServerMessageSchema.parse({ ...page, agent })).toEqual({ ...page, agent });
  for (const extra of [{ agent: { state: 'stopped', issue: 'authentication' } }, { agent: 'stopped', issue: 'authentication' }, { agent: 'busy' }]) {
    expect(remote.guestServerMessageSchema.safeParse({ ...page, ...extra }).success).toBe(false);
  }
});
it('validates the optional chat.history preview contract without breaking legacy frames', () => {
  const legacyRequest = { type: 'chat.history', afterSeq: 0, limit: 100 };
  const request = { ...legacyRequest, includePreview: true };
  const preview = { replyTo: 'msg3', text: 'Partial answer' };
  const legacyPage = { type: 'chat.history', messages: [message], nextSeq: 3, hasMore: false };
  const page = { ...legacyPage, preview };
  expect(remote.guestClientMessageSchema.parse(legacyRequest)).toEqual(legacyRequest);
  expect(remote.guestClientMessageSchema.parse(request)).toEqual(request);
  expect(remote.guestServerMessageSchema.parse(legacyPage)).toEqual(legacyPage);
  expect(remote.guestServerMessageSchema.parse(page)).toEqual(page);

  for (const includePreview of [false, 'true', 1, null]) {
    expect(remote.guestClientMessageSchema.safeParse({ ...legacyRequest, includePreview }).success).toBe(false);
  }
  for (const invalid of [
    { replyTo: 'msg3', text: '' },
    { replyTo: 'msg3', text: 'я'.repeat(remote.GUEST_TEXT_MAX_BYTES / 2 + 1) },
    { replyTo: 'msg3', text: '\uD800' },
    { replyTo: '', text: 'Partial' },
    { replyTo: '../msg3', text: 'Partial' },
    { replyTo: 'msg3', text: 'Partial', seq: 4 },
    { replyTo: 'msg3', text: 'Partial', author: { kind: 'agent', name: 'Agent' } },
    { replyTo: 'msg3', text: 'Partial', attachmentIds: ['a1'] },
  ]) {
    expect(remote.guestServerMessageSchema.safeParse({ ...legacyPage, preview: invalid }).success).toBe(false);
  }
  for (const extra of ['seq', 'author', 'id', 'delivery']) {
    expect(remote.guestServerMessageSchema.safeParse({ ...page, [extra]: 1 }).success).toBe(false);
  }
  expect(remote.guestServerMessageSchema.safeParse({ ...page, preview: { replyTo: 'msg3' } }).success).toBe(false);
  expect(remote.guestServerMessageSchema.safeParse({ ...page, preview: { text: 'Partial' } }).success).toBe(false);
  const full = { ...legacyPage, messages: [{ ...message, text: '\u0000'.repeat(9960) }] };
  expect(remote.guestServerMessageSchema.safeParse(full).success).toBe(true);
  expect(remote.guestServerMessageSchema.safeParse({ ...full, preview }).success).toBe(false);
});

it('validates strict movement commands and geometry-only acknowledgements', () => {
  const geometry = { pageId: 'p1', geometryId: 'g1', seq: 23 };
  const move = { type: 'browser.move', ...geometry, x: 12, y: 34, inspect: 'annotate' };
  const moved = { type: 'browser.moved', ...geometry, rect: { x: 1, y: 2, width: 30, height: 40 } };
  for (const inspect of ['select', 'annotate', false]) expect(remote.guestClientMessageSchema.parse({ ...move, inspect })).toEqual({ ...move, inspect });
  for (const rect of [moved.rect, null]) expect(remote.guestServerMessageSchema.parse({ ...moved, rect })).toEqual({ ...moved, rect });
  for (const key of Object.keys(move)) {
    const invalid = { ...move } as Record<string, unknown>; delete invalid[key];
    expect(remote.guestClientMessageSchema.safeParse(invalid).success, key).toBe(false);
  }
  for (const invalid of [{ seq: -1 }, { seq: 1.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { x: -1 }, { y: 4097 }, { x: Infinity }, { inspect: true }, { inspect: 'true' }, { selector: 'button' }]) {
    expect(remote.guestClientMessageSchema.safeParse({ ...move, ...invalid }).success).toBe(false);
  }
  for (const invalid of [{ seq: -1 }, { seq: 0.5 }, { rect: undefined }, { text: 'unexpected' },
    ...[{ x: -1 }, { width: -1 }, { height: 4097 }, { width: Infinity }, { selector: 'button' }].map(rect => ({ rect: { ...moved.rect, ...rect } }))]) {
    expect(remote.guestServerMessageSchema.safeParse({ ...moved, ...invalid }).success).toBe(false);
  }
  expect(remote.guestClientMessageSchema.safeParse(moved).success).toBe(false);
  expect(remote.guestServerMessageSchema.safeParse(move).success).toBe(false);
});
it('parses a guest round prompt and nothing else', () => {
  const round = { type: 'parley.guest.turn', id: 'msg3', author: { kind: 'guest', name: 'Guest' }, text: 'two\nlines', attachmentIds: ['a1'] };
  const parsed = { id: round.id, author: round.author, text: round.text, attachmentIds: round.attachmentIds };
  const prompt = JSON.stringify(round);
  expect(remote.parseGuestTurn(prompt)).toEqual(parsed);
  expect(remote.parseGuestTurn(`\n\n<pasted_content id="d3c1">\n${prompt}\n</pasted_content id="d3c1">\n`)).toEqual(parsed);
  expect(remote.parseGuestTurn(`\n\n<pasted_content id="d3c1">\n${prompt}\n</pasted_content id="abcd">\n`)).toBeNull();
  for (const invalid of [
    'plain owner prompt', 'null', '[1]', `prefix ${prompt}`,
    JSON.stringify({ ...round, type: 'other' }), JSON.stringify({ ...round, id: '../x' }), JSON.stringify({ ...round, id: 1 }),
    JSON.stringify({ ...round, author: null }), JSON.stringify({ ...round, author: { kind: 'agent', name: 'A' } }),
    JSON.stringify({ ...round, author: { kind: 'guest' } }), JSON.stringify({ ...round, text: 1 }),
    JSON.stringify({ ...round, attachmentIds: 'a1' }), JSON.stringify({ ...round, attachmentIds: [1] }),
  ]) expect(remote.parseGuestTurn(invalid), invalid).toBeNull();
});
it('carries only tool names and step states in chat.history activity', () => {
  const request = { type: 'chat.history', afterSeq: 0, limit: 100, includeActivity: true };
  expect(remote.guestClientMessageSchema.parse(request)).toEqual(request);
  expect(remote.guestClientMessageSchema.safeParse({ ...request, includeActivity: false }).success).toBe(false);
  const page = { type: 'chat.history', messages: [message], nextSeq: 3, hasMore: false };
  const step = { name: 'Bash', status: 'done' };
  const round = { replyTo: 'msg3', working: true, skipped: 2, steps: [step, { name: 'Parley', status: 'failed' }] };
  expect(remote.guestServerMessageSchema.parse({ ...page, activity: [round] })).toEqual({ ...page, activity: [round] });
  for (const bad of [
    { ...round, id: 'tool:1' }, { ...round, skipped: 0 }, { ...round, steps: Array.from({ length: 61 }, () => step) },
    { ...round, steps: [{ ...step, input: {} }] }, { ...round, steps: [{ ...step, status: 'rejected' }] },
    { ...round, steps: [{ ...step, name: '' }] }, { ...round, steps: [{ ...step, name: 'x'.repeat(65) }] },
  ]) expect(remote.guestServerMessageSchema.safeParse({ ...page, activity: [bad] }).success).toBe(false);
});
