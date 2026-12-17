/**
 * Позиция «Terminal» гостевой сессии без PTY (G32b): журнал показывает реальные реплики общего журнала
 * (номера, авторы, исходы доставки) и при пустой локальной ленте, а также локальные карточки владельца;
 * вложенных вкладок нет, состояние агента и подсказку показывает общий блок родителя.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { FeedItem } from '@parley/core';
import type { GuestChatMessage } from '@parley/protocol/remote';
import type { SessionRef } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { GuestOwnerJournal } from './GuestOwnerJournal.js';
import type { FeedEntry } from './store.js';

const REF: SessionRef = { projectPath: '/tmp/synthetic', workId: 'w-test', sessionId: 's-test' };
const AT = '2026-01-01T00:00:00.00Z';

const permission = (id: string): FeedItem => ({
  id, cardId: id, at: AT, kind: 'permission', state: 'answered', toolUseId: null,
  toolName: 'Bash', toolInput: { command: 'synthetic local command' }, suggestions: [], notified: false,
});
const message = (seq: number, text: string, kind: GuestChatMessage['author']['kind'] = 'agent', delivery?: GuestChatMessage['delivery'], name = 'Synthetic'): GuestChatMessage =>
  ({ type: 'chat.message', id: `row_${seq}`, seq, text, author: { kind, name }, attachmentIds: [], ...(delivery === undefined ? {} : { delivery }) });

function feed(status: FeedEntry['status'], items: readonly FeedItem[]): FeedEntry {
  return { revision: 1, mode: null, decisions: 'window', status, items: [...items] };
}

function renderJournal(patch: Partial<Parameters<typeof GuestOwnerJournal>[0]> = {}): ReturnType<typeof render> {
  const bridge = createFakeBridge();
  const env = { bridge, sessionRef: REF, provider: 'codex', workKey: 'work', tabId: 'tab', readOnly: true };
  return render(<GuestOwnerJournal bridge={bridge} sessionRef={REF} visible env={env} feed={null}
    messages={[]} historyBusy={false} {...patch} />);
}

beforeEach(() => {
  setAppLocale('en');
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () { return this.getAttribute('data-testid') === 'chat-feed' ? 600 : 0; });
});
afterEach(() => {
  cleanup();
  setAppLocale('en');
  vi.restoreAllMocks();
});

describe('GuestOwnerJournal — журнал без PTY после перезапуска (G32b)', () => {
  it('при пустой ленте показывает прерванный ход из уже загруженных строк', () => {
    renderJournal({
      feed: feed('ready', []),
      messages: [message(1, 'Fix the pickup form', 'owner', 'done'), message(2, 'Changed the form handler', 'agent', 'interrupted')],
    });
    const rows = screen.getAllByTestId('guest-journal-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('#1')).toBeTruthy();
    expect(within(rows[0]!).getByText('Owner · Synthetic')).toBeTruthy();
    expect(within(rows[1]!).getByText('Interrupted')).toBeTruthy();
    expect(within(rows[1]!).getByText('Changed the form handler')).toBeTruthy();
    // Номера, авторы и исходы — из общего журнала, локальная лента пуста и ничего не выдумывает.
    expect(screen.queryByText('Loading the conversation…')).toBeNull();
  });

  it('в успешной истории видны отправка и ответ', () => {
    renderJournal({
      feed: feed('ready', []),
      messages: [message(1, 'Where is the report?', 'guest', 'submitted', 'Visitor'), message(2, 'Here is the report', 'agent', 'done')],
    });
    const rows = screen.getAllByTestId('guest-journal-row');
    expect(within(rows[0]!).getByText('Guest · Visitor')).toBeTruthy();
    expect(within(rows[0]!).getByText('Submitted')).toBeTruthy();
    expect(within(rows[1]!).getByText('Done')).toBeTruthy();
    expect(within(rows[1]!).getByText('Here is the report')).toBeTruthy();
  });

  it('показывает системные события читаемыми строками', () => {
    renderJournal({
      messages: [
        message(1, 'Synthetic visitor joined', 'system'),
        message(2, 'Guest access ended', 'system'),
      ],
    });
    const rows = screen.getAllByTestId('guest-journal-row');
    expect(within(rows[0]!).getByText('Synthetic visitor joined the conversation')).toBeTruthy();
    expect(within(rows[1]!).getByText('Guest access ended')).toBeTruthy();
  });

  it('честно ждёт историю и показывает пустоту без имитации событий', () => {
    const { rerender } = renderJournal({ feed: null, messages: [], historyBusy: true });
    // Заметка ожидания есть и в журнале, и в локальной активности.
    expect(screen.getAllByText('Loading the conversation…').length).toBeGreaterThan(0);
    const bridge = createFakeBridge();
    rerender(<GuestOwnerJournal bridge={bridge} sessionRef={REF} visible
      env={{ bridge, sessionRef: REF, provider: 'codex', workKey: 'work', tabId: 'tab', readOnly: true }}
      feed={null} messages={[]} historyBusy={false} />);
    expect(screen.getByText('Nothing here yet')).toBeTruthy();
  });

  it('показывает локальные карточки владельца рядом с журналом', () => {
    renderJournal({ feed: feed('ready', [permission('c1')]), messages: [message(1, 'Fix the pickup form', 'owner', 'done')] });
    const local = screen.getByTestId('guest-journal-local-activity');
    expect(local.textContent).toContain('owner only');
    expect(local.textContent).toContain('Bash');
    // Переписка не дублируется в локальной активности.
    expect(within(local).queryByText('Fix the pickup form')).toBeNull();
  });

  it('не дублирует состояние агента — его показывает общий блок родителя', () => {
    renderJournal({ feed: feed('ready', [permission('c1')]) });
    expect(screen.queryByTestId('guest-journal-agent')).toBeNull();
    expect(screen.queryByTestId('guest-journal-hint')).toBeNull();
    expect(screen.getByTestId('guest-owner-journal')).toBeTruthy();
  });

  it('читает журнал по-русски, включая прерванный ход', () => {
    setAppLocale('ru');
    renderJournal({ messages: [message(1, 'Почините форму', 'agent', 'interrupted')] });
    expect(screen.getByText('Прервано')).toBeTruthy();
    expect(screen.getByText('Почините форму')).toBeTruthy();
  });
});
