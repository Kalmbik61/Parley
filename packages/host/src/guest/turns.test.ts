import { expect, it } from 'vitest';
import { parseGuestTurn } from '@parley/protocol/remote';
import { guestTurnText } from './turns.js';
import { hasUnpairedSurrogate, protectedSuffixLength } from './redact.js';

it('encodes one data envelope without terminal controls, slash commands or mentions', () => {
  const input = { id: 'host-id', author: { kind: 'guest' as const, name: 'Guest' }, text: '/exit\n@file\u001b[200~\u007f\u0085', attachmentIds: [] };
  const encoded = guestTurnText(input);
  // eslint-disable-next-line no-control-regex -- Verify terminal input escapes every control character.
  expect(encoded).not.toMatch(/[\x00-\x1f\x7f-\x9f/@]/);
  expect(JSON.parse(encoded)).toEqual({ type: 'parley.guest.turn', ...input });
  expect(parseGuestTurn(encoded)?.id).toBe(input.id);
  expect(parseGuestTurn(JSON.stringify({ type: 'other', text: encoded }))).toBeNull();
  expect(parseGuestTurn('prefix ' + encoded)).toBeNull();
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

it('recognizes a long material turn inside the Claude Code pasted-content wrapper', () => {
  const input = { id: 'host-material', author: { kind: 'guest' as const, name: 'Guest' }, text: 'Synthetic browser report', attachmentIds: ['context', 'screen'],
    materials: [{ attachmentId: 'context', mime: 'text/plain', size: 32, path: '/synthetic/guest-input/context.txt', screenshotPath: '/synthetic/guest-input/screen.png' },
      { attachmentId: 'screen', mime: 'image/png', size: 8, path: '/synthetic/guest-input/screen.png' }] };
  const prompt = `\n\n<pasted_content id="d3c1">\n${guestTurnText(input)}\n</pasted_content id="d3c1">\n`;
  expect(parseGuestTurn(prompt)?.id).toBe(input.id);
});

it('rejects ambiguous pasted content and still validates the turn type and id', () => {
  const envelope = guestTurnText({ id: 'host-id', author: { kind: 'guest', name: 'Guest' }, text: 'Synthetic report', attachmentIds: [] });
  const wrap = (text: string) => `\n\n<pasted_content id="d3c1">\n${text}\n</pasted_content id="d3c1">\n`;
  for (const prompt of [
    'prefix ' + wrap(envelope), wrap(envelope) + 'suffix', wrap(envelope) + wrap(envelope),
    wrap(envelope).replace('</pasted_content id="d3c1">', '</pasted_content id="abcd">'),
    wrap('prefix ' + envelope), wrap(wrap(envelope)),
    wrap(envelope.replace('parley.guest.turn', 'other')), wrap(envelope.replace('host-id', '../invalid')),
  ]) expect(parseGuestTurn(prompt)).toBeNull();
});

it('finds a long irregular protected prefix beyond 4096 bytes without leaking its tail', () => {
  const prefix = `A${'B'.repeat(4998)}C`;
  expect(prefix.length).toBe(5000);
  expect(protectedSuffixLength([`${prefix}END`], Buffer.from(`answer ${prefix}`))).toBe(5000);
  expect(protectedSuffixLength([`${prefix}END`], Buffer.from(`answer ${prefix.slice(0, -1)}X`))).toBe(0);
});

it('detects unpaired UTF-16 surrogates across fragments', () => {
  expect(hasUnpairedSurrogate('safe \uD83D')).toBe(true);
  expect(hasUnpairedSurrogate('\uDE00 tail')).toBe(true);
  expect(hasUnpairedSurrogate('safe \uD83D\uDE00')).toBe(false);
});
