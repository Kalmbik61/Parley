/**
 * Текст ответа модели (план 2026-10-01, решения 3 и 10): Markdown тем же `RoomMarkdown`, что в комнате
 * (правила ссылок и HTML — `lib/markdown-links.ts`), ссылки открываются в браузере человека. Упоминаний
 * сессий в ответе модели нет — `labelOf` пустой. Пока текст пишется (`streaming`), за ним мигает
 * курсор; обрезанный хостом текст — с пометкой. Дописанный кусок — с Copy (исходный Markdown, спека 2026-10-16,
 * 3.1) и Reply (выделенный в нём фрагмент или начало — цитатой над полем ввода, `chat/reply.ts`); пока пишется — без
 * строки действий.
 */

import { useRef } from 'react';
import type { FeedText } from '@parley/core';
import { S } from '../../../shared/strings.js';
import { RoomMarkdown } from '../../components/rooms/RoomMarkdown.js';
import { useChatEnv } from '../chat-env.js';
import { replyQuote, selectedTextIn } from '../reply.js';
import { MessageActions } from './MessageActions.js';

const noLabel = (): null => null;

export function TextItem({ item, archived = false }: { item: FeedText; archived?: boolean }): JSX.Element {
  const { bridge, reply } = useChatEnv();
  const rootRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={rootRef} data-testid="chat-text" className="group min-w-0 text-sm [overflow-wrap:anywhere]">
      <RoomMarkdown text={item.text} labelOf={noLabel} {...(archived ? {} : { onOpenExternal: (url: string) => void bridge.app.openExternal(url) })} />
      {item.streaming && !archived ? (
        <span
          data-testid="chat-streaming"
          role="status"
          aria-label={S.chat.streaming}
          className="inline-block h-4 w-2 animate-pulse bg-foreground/60 align-text-bottom motion-reduce:animate-none"
        />
      ) : null}
      {item.truncated === true ? <p className="m-0 mt-1 text-xs text-[var(--status-warning-text)]">{archived ? S.chat.previous.truncated : S.chat.textTruncated}</p> : null}
      {item.streaming && !archived ? null : (
        <MessageActions
          copyText={item.text}
          align="start"
          {...(archived || reply === undefined ? {} : { onReply: () => reply(replyQuote(item.text, selectedTextIn(rootRef.current))) })}
        />
      )}
    </div>
  );
}
