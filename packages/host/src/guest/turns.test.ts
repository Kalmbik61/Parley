import { expect, it } from 'vitest';
import { guestTurnText, guestTurnId } from './turns.js';

it('encodes one data envelope without terminal controls, slash commands or mentions', () => {
  const input = { id: 'host-id', author: { kind: 'guest' as const, name: 'Guest' }, text: '/exit\n@file\u001b[200~\u007f\u0085', attachmentIds: [] };
  const encoded = guestTurnText(input);
  // eslint-disable-next-line no-control-regex -- Verify terminal input escapes every control character.
  expect(encoded).not.toMatch(/[\x00-\x1f\x7f-\x9f/@]/);
  expect(JSON.parse(encoded)).toEqual({ type: 'parley.guest.turn', ...input });
  expect(guestTurnId(encoded)).toBe(input.id);
  expect(guestTurnId(JSON.stringify({ type: 'other', text: encoded }))).toBeNull();
  expect(guestTurnId('prefix ' + encoded)).toBeNull();
});

it('keeps Host material locators in the data envelope without serializing journal internals', () => {
  const input = { id: 'host-material', author: { kind: 'guest' as const, name: 'Guest' }, text: '![screen]({{parley:screenshot}})\n/exit @file', attachmentIds: ['context', 'screen'],
    materials: [{ attachmentId: 'context', mime: 'text/plain', size: 32, path: '/synthetic/guest-input/context.txt', screenshotPath: '/synthetic/guest-input/screen.png' }],
    queueState: 'running', privateValue: 'private journal data' };
  const encoded = guestTurnText(input);
  // eslint-disable-next-line no-control-regex -- Verify terminal input escapes every control character.
  expect(encoded).not.toMatch(/[\x00-\x1f\x7f-\x9f/@]/);
  expect(JSON.parse(encoded)).toEqual({ type: 'parley.guest.turn', id: input.id, author: input.author, text: input.text, attachmentIds: input.attachmentIds, materials: input.materials });
  expect(encoded).not.toContain('private journal data');
});

it('preserves repeated spaces through a native composer that collapses literal spaces', () => {
  const input = { id: 'host-spaces', author: { kind: 'guest' as const, name: 'Synthetic guest' }, text: 'quoted  spaces\n    indented line', attachmentIds: [] };
  const prompt = guestTurnText(input).replace(/ {2,}/g, ' ');
  expect(JSON.parse(prompt)).toEqual({ type: 'parley.guest.turn', ...input });
});
