/** Сообщение гостя ссылки на сессию: в чате владельца — текст и имя, а не кадр, который читает агент. */

import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { HistoryRowView, type HistoryRow } from '../HistoryRows.js';
import { PromptItem } from './PromptItem.js';

afterEach(cleanup);

const frame = (kind: 'owner' | 'guest', attachmentIds: string[] = []): string =>
  JSON.stringify({ type: 'parley.guest.turn', id: 'message-1', author: { kind, name: 'Ann' }, text: 'Synthetic question', attachmentIds });

it('shows the guest, the text and the number of files instead of the frame', () => {
  const view = render(<PromptItem text={frame('guest', ['a', 'b'])} />);
  const bubble = screen.getByTestId('chat-prompt');
  expect(bubble.hasAttribute('data-guest-author')).toBe(true);
  expect(bubble.textContent).toContain('Guest · Ann');
  expect(screen.getByText('Synthetic question')).toBeTruthy();
  expect(screen.getByText('2 files')).toBeTruthy();
  expect(view.container.textContent).not.toContain('parley.guest.turn');
});

it('shows a frame of the owner as an ordinary message of theirs', () => {
  render(<PromptItem text={frame('owner')} />);
  expect(screen.getByTestId('chat-prompt').hasAttribute('data-guest-author')).toBe(false);
  expect(screen.getByText('Synthetic question')).toBeTruthy();
});

it('leaves JSON that is not a frame as it is', () => {
  render(<PromptItem text={'{"type":"parley.guest.turn","text":"no author"}'} />);
  expect(screen.getByText('{"type":"parley.guest.turn","text":"no author"}')).toBeTruthy();
});

it('reads the frame in an earlier conversation too', () => {
  const row: HistoryRow = { key: 'row', segmentId: 'segment', history: { kind: 'item', item: { id: 'p', at: '2026-01-01T00:00:00.000Z', kind: 'prompt', text: frame('guest'), images: 0 } } };
  const view = render(<HistoryRowView row={row} controls={{} as never} providerLabel={id => id} expanded={false} toggle={() => {}} keepScroll={() => {}} />);
  expect(view.container.textContent).toContain('Guest · Ann');
  expect(view.container.textContent).not.toContain('parley.guest.turn');
});
