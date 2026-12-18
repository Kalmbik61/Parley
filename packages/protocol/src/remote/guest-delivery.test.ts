import { expect, it } from 'vitest';
import { guestClientMessageSchema, guestServerMessageSchema } from './guest.js';

const message = { type: 'chat.message', seq: 1, id: 'm1', author: { kind: 'guest', name: 'Guest' }, text: 'Synthetic', attachmentIds: [] };
const ack = { type: 'chat.ack', clientMsgId: 'c1', id: 'm1', seq: 1 };
const send = { type: 'chat.send', clientMsgId: 'c1', text: 'Synthetic', attachmentIds: [] };

it.each(['queued', 'sending', 'submitted', 'done', 'cancelled', 'interrupted', 'unknown', 'refused'])('accepts the optional shared delivery state %s', delivery => {
  expect(guestServerMessageSchema.parse({ ...message, delivery })).toEqual({ ...message, delivery });
  expect(guestServerMessageSchema.parse({ ...ack, delivery })).toEqual({ ...ack, delivery });
});

it('keeps delivery optional, rejects unknown states and client-assigned delivery', () => {
  expect(guestServerMessageSchema.safeParse(message).success).toBe(true);
  expect(guestServerMessageSchema.safeParse(ack).success).toBe(true);
  expect(guestServerMessageSchema.safeParse({ ...message, delivery: 'invented' }).success).toBe(false);
  expect(guestServerMessageSchema.safeParse({ ...ack, delivery: 'invented' }).success).toBe(false);
  expect(guestClientMessageSchema.safeParse({ ...send, delivery: 'done' }).success).toBe(false);
});

it.each(['\ud800', '\udfff', 'before\ud800after', '\ud800\ud800', '\udfff\ud800', '\ud800\udfff\udfff'])('rejects an unpaired UTF-16 surrogate in chat text %j', text => {
  expect(guestClientMessageSchema.safeParse({ ...send, text }).success).toBe(false);
  expect(guestServerMessageSchema.safeParse({ ...message, text }).success).toBe(false);
  expect(guestServerMessageSchema.safeParse({ type: 'chat.history', messages: [{ ...message, text }], nextSeq: 1, hasMore: false }).success).toBe(false);
});

it.each(['', 'Plain text', 'Valid \ud800\udc00 pair', '\ud83d\ude00', '\udbff\udfff'])('preserves valid UTF-16 chat text %j', text => {
  expect(guestClientMessageSchema.safeParse({ ...send, text, attachmentIds: ['a1'] }).success).toBe(true);
  expect(guestServerMessageSchema.safeParse({ ...message, text }).success).toBe(true);
});
