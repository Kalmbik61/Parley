import { describe, expect, it } from 'vitest';
import { promptView } from './guest';

const frame = (kind: 'owner' | 'guest', name = 'Ann'): string =>
  JSON.stringify({ type: 'parley.guest.turn', id: 'message-1', author: { kind, name }, text: 'Synthetic question', attachmentIds: ['a'] });

describe('promptView', () => {
  it("a guest's frame: who, the text and the number of files", () => {
    expect(promptView(frame('guest'))).toEqual({ text: 'Synthetic question', guest: 'Guest · Ann', files: 1 });
    expect(promptView(frame('guest', ' ')).guest).toBe('Guest');
  });
  it("the owner's frame reads as their own message", () => {
    expect(promptView(frame('owner'))).toEqual({ text: 'Synthetic question', guest: null, files: 1 });
  });
  it('anything else, JSON too, stays as it is', () => {
    expect(promptView('{"type":"other"}')).toEqual({ text: '{"type":"other"}', guest: null, files: 0 });
  });
});
