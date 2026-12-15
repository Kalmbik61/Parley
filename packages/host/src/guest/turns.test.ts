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
