/**
 * Позиция «Terminal» гостевой сессии без PTY (G32b): один журнал вместо пустого xterm — реальные реплики
 * общего журнала (номера, авторы, исходы доставки, включая «Прервано» при пустой локальной ленте) и
 * локальные карточки владельца. Строки журнала родитель берёт из уже загруженных данных
 * GuestConversation — второй запрос истории не делается. Состояние агента и подсказка о следующем шаге
 * показываются общим блоком родителя над обеими вкладками (G32b).
 */

import { useMemo } from 'react';
import { Lock } from 'lucide-react';
import { refKey, type SessionRef } from '@parley/protocol';
import type { GuestChatMessage } from '@parley/protocol/remote';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { ChatEnvContext, type ChatEnv } from './chat-env.js';
import { FeedList } from './FeedList.js';
import { ImagePreviewHost } from './ImagePreview.js';
import type { FeedEntry } from './store.js';

export interface GuestOwnerJournalProps {
  bridge: ParleyBridge;
  sessionRef: SessionRef;
  /** Вкладка на экране и её позиция «Terminal» открыта — журнал показывают. */
  visible: boolean;
  /** Среда чата родителя (карточки ленты действуют от имени владельца и только локально). */
  env: ChatEnv;
  /** Локальная лента сессии (`useFeed` родителя); `null` — ещё не загружена. */
  feed: FeedEntry | null;
  /** Уже загруженные строки общего журнала (GuestConversation); пустой массив — истории нет. */
  messages: readonly GuestChatMessage[];
  /** История ещё читается — честная заметка ожидания вместо пустого журнала. */
  historyBusy: boolean;
}

const NO_ITEMS: readonly never[] = [];
/** Карточки владельца (разрешения, вопросы, планы) — локальная активность; переписка — общий журнал. */
const CARD_KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'plan']);

/** Одна реплика журнала: номер, автор, исход доставки и текст без сырых данных CLI. */
function JournalRow({ message }: { message: GuestChatMessage }): JSX.Element {
  const labels = S.chat.guestJournal;
  const kind = message.author.kind;
  const name = message.author.name.trim();
  const systemEvent = kind !== 'system' ? null : message.text === 'Guest access ended' ? labels.ended
    : message.text.endsWith(' joined') && message.text.length > 7 ? labels.joined(message.text.slice(0, -7)) : null;
  return (
    <li data-testid="guest-journal-row" data-author={kind} data-message-id={message.id} className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span aria-hidden="true">#{message.seq}</span>
        <span>{name === '' || name.toLocaleLowerCase() === kind ? labels.author[kind] : `${labels.author[kind]} · ${name}`}</span>
        {message.delivery === undefined ? null : <span role="status">{labels.delivery[message.delivery]}</span>}
      </div>
      <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{systemEvent ?? message.text}</p>
    </li>
  );
}

export function GuestOwnerJournal({ bridge, sessionRef, visible, env, feed, messages, historyBusy }: GuestOwnerJournalProps): JSX.Element {
  const key = refKey(sessionRef);
  const items = feed?.items ?? NO_ITEMS;
  // Локальная активность владельца — карточки ленты; переписка и работа агента живут в общем журнале.
  const localItems = useMemo(() => items.filter((item) => CARD_KINDS.has(item.kind)), [items]);
  return (
    <ChatEnvContext.Provider value={env}>
      <div data-testid="guest-owner-journal" className="flex min-h-0 flex-1 flex-col">
        <div role="log" aria-label={S.chat.guestJournal.segment.journal} className="min-h-0 flex-1 overflow-y-auto">
          <ol className="flex flex-col gap-2 px-3 py-2">
            {messages.map(message => <JournalRow key={message.id} message={message} />)}
          </ol>
          {messages.length === 0 ? (
            <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{historyBusy ? S.chat.loading : S.chat.empty}</p>
          ) : null}
        </div>
        <div data-testid="guest-journal-local-activity" className="flex max-h-[45%] min-h-0 shrink-0 flex-col border-t border-dashed border-border">
          <p className="flex items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground">
            <Lock className="size-3.5 shrink-0" aria-hidden="true" />
            {S.chat.guestJournal.localActivity}
          </p>
          <div className="min-h-0 flex-1">
            <ImagePreviewHost bridge={bridge} sessionKey={key} visible={visible}>
              <FeedList
                items={localItems}
                queued={[]}
                note={localItems.length === 0 && (feed === null || feed.status === 'loading') ? S.chat.loading : null}
              />
            </ImagePreviewHost>
          </div>
        </div>
      </div>
    </ChatEnvContext.Provider>
  );
}
