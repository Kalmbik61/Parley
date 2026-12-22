/** История поля Chat (спека 2026-10-16, 3.2): новые первыми, одинаковые подряд — одно, края обрезаны, пустых нет. */

import { describe, expect, it } from 'vitest';
import type { FeedItem } from '@parley/core';
import { promptHistory } from './history.js';

const AT = '2026-10-16T10:00:00.000Z';
const prompt = (id: string, text: string): FeedItem => ({ id, at: AT, kind: 'prompt', text, images: 0 });
const turn = (id: string): FeedItem => ({ id, at: AT, kind: 'turn', durationMs: 1 });

describe('promptHistory', () => {
  it('промпты ленты и ждущие — новые первыми, ждущие новее ленты', () => {
    expect(promptHistory([prompt('a', 'one'), turn('t'), prompt('b', 'two')], ['three'])).toEqual(['three', 'two', 'one']);
  });

  it('одинаковые подряд схлопываются, не подряд — остаются', () => {
    expect(promptHistory([prompt('a', 'x'), prompt('b', 'x'), prompt('c', 'y'), prompt('d', 'x')], [])).toEqual(['x', 'y', 'x']);
  });

  it('сообщение гостя по ссылке не предлагается; кадр владельца — своим текстом, чужой JSON — как есть', () => {
    const frame = (kind: 'owner' | 'guest', text: string): string =>
      JSON.stringify({ type: 'parley.guest.turn', id: text, author: { kind, name: 'Ann' }, text, attachmentIds: [] });
    expect(promptHistory([prompt('a', frame('owner', 'mine')), prompt('b', frame('guest', 'theirs')), prompt('c', '{"type":"other"}')], []))
      .toEqual(['{"type":"other"}', 'mine']);
  });

  it('края обрезаны, пустые пропущены', () => {
    expect(promptHistory([prompt('a', '\n  hi \n'), prompt('b', '   ')], [''])).toEqual(['hi']);
  });
});
