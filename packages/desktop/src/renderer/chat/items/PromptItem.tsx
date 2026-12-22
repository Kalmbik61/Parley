/**
 * Промпт человека в ленте (план 2026-10-01, решение 3): справа, на подложке. Число картинок — из
 * журнала (хуки картинок не отдают). Серый вариант (`queued` / `submitted`) — сообщение передано в CLI,
 * но ещё не подтверждено лентой.
 *
 * Хвостовые упоминания `@"путь"` — вложения, которые окно дописало при отправке (`attachments.ts`): в
 * пузыре они над текстом чипами (картинка — миниатюрой, клик открывает её: `open-attachment.ts`), самих путей в
 * тексте нет. У Codex вложения уходят списком «Attachments:» (`components/rooms/attachments.ts`) — он разбирается
 * так же. Снимок файла-контекста браузера с тем же именем, что у его `.md`, отдельным чипом не показывается: его
 * миниатюра — в чипе `.md`. Цитата Reply (`> …` в начале, `chat/reply.ts`) — над текстом, свёрнутая до трёх строк.
 *
 * Очередь окна (спека 2026-10-16, 4.3): серый элемент — `queued` (в очереди CLI), `submitted` (передан в CLI),
 * `waiting` (ждёт отправки окном: пока не ушло, у него «Send now» и ×; в полёте — «Sending…»; с `retrying` — хост отклонил
 * попытку, пока агент занят или показывает диалог: «Waiting for the agent» и ×) и `failed` («Not sent» с Retry и ×). У всех `data-testid="chat-queued"` и `data-state`.
 *
 * Под настоящим промптом — Copy и Send again (`MessageActions`, спека 2026-10-16, 3.1): Copy кладёт текст как
 * ушёл, с упоминаниями `@"путь"`, без пустых краёв; Send again ставит его как есть в очередь отправки.
 */

import { useContext, type ReactNode } from 'react';
import { ImageIcon, Lock, UserRound, X } from 'lucide-react';
import { parseGuestTurn, type GuestTurnPrompt } from '@parley/protocol/remote';
import { S } from '../../../shared/strings.js';
import { cn } from '../../lib/cn.js';
import { Button } from '../../ui/button.js';
import { AssistantMark } from '../../components/AssistantMark.js';
import { AttachmentChip } from '../AttachmentChip.js';
import { splitRoomAttachments } from '../../components/rooms/attachments.js';
import { splitAttachments, splitKimiAttachments } from '../attachments.js';
import { ChatEnvContext } from '../chat-env.js';
import { pairContextAttachments } from '../context-attachments.js';
import { useOpenAttachmentImage } from '../open-attachment.js';
import { guestAuthorLabel } from '../guest-owner.js';
import { splitQuote } from '../reply.js';
import { MessageActions } from './MessageActions.js';

/** Что у промпта гостевой сессии сверх обычного (`guest-chat.tsx`). */
export interface PromptGuest {
  /** Текст — из гостевого журнала: пути в нём не вложения (их мог прислать гость). */
  turn?: boolean;
  author?: string;
  /** Чьё сообщение по роли журнала, не по подписи: гость может назваться «Владелец». Гостя видно цветом и значком. */
  authorKind?: 'owner' | 'guest' | 'agent' | 'system';
  /** Только владельцу и агенту. */
  private?: boolean;
  /** Исход раунда, показанного из журнала: прерван, отклонён, отменён. */
  status?: string;
  attachments?: ReactNode;
  /** Send again через гостевой журнал; нет — кнопки нет. */
  onSendAgain?: () => void;
}

export interface PromptItemProps {
  text: string;
  images?: number;
  archived?: boolean;
  /** Серый элемент: `queued` / `submitted` — передан в CLI, `waiting` — ждёт отправки окном, `failed` — не ушло. */
  nativeKimi?: boolean;
  state?: 'queued' | 'submitted' | 'awaiting-kimi' | 'waiting' | 'failed';
  /** `failed`: Retry. */
  onRetry?: () => void;
  /** `waiting`: «Send now» — отдать в CLI, не дожидаясь конца хода. */
  onSendNow?: () => void;
  /** `waiting` (не в полёте или `retrying`) и `failed`: × — убрать не ушедшее. */
  onRemove?: () => void;
  /** `waiting`: хост отклоняет попытку, окно повторяет — вместо «Sending…» «Waiting for the agent». */
  retrying?: boolean;
  /** Сообщение отправил помощник (спека 2026-10-14, 7.4): над пузырём «via assistant». */
  via?: boolean;
  guest?: PromptGuest;
  /** Серый элемент: своя подпись вместо «Queued» и «Submitted». */
  status?: string;
  /** `failed`: почему не ушло; с причиной нет Retry, есть Copy. */
  reason?: string;
}

/** A message of a session link, read from the frame the agent gets. No paths, no Send again: the text is the guest's. */
function frameGuest({ author, attachmentIds }: GuestTurnPrompt): PromptGuest {
  return {
    turn: true,
    authorKind: author.kind,
    ...(author.kind === 'guest' ? { author: guestAuthorLabel(author) } : {}),
    ...(attachmentIds.length === 0 ? {} : { attachments: <span data-find-label="" className="text-xs text-muted-foreground">{S.chat.guestFiles(attachmentIds.length)}</span> }),
  };
}

export function PromptItem({ text: raw, images = 0, archived = false, nativeKimi, state, onRetry, onSendNow, onRemove, retrying = false, via, guest: given, status, reason }: PromptItemProps): JSX.Element {
  // A guest session passes its own marks with the text already read; every other chat meets the frame here.
  const frame = given === undefined ? parseGuestTurn(raw) : null;
  const text = frame?.text ?? raw;
  const guest = frame === null ? given : frameGuest(frame);
  // Мост — только для миниатюр: `useChatEnv()` вне окружения бросает, а промпт без него рисуется (чипы без картинок).
  const env = useContext(ChatEnvContext);
  const bridge = env?.bridge ?? null;
  const resend = env?.resend;
  const openImage = useOpenAttachmentImage();
  // Вставка в CLI оставляет в промпте пустые строки по краям — в пузыре они только место.
  // Вложения Claude — хвостовые `@"путь"`; у Codex окно шлёт их списком «Attachments:» (`composeRoomMessage`).
  const mentions = guest?.turn === true ? { text, attachments: [] } : nativeKimi ? splitKimiAttachments(text) : splitAttachments(text);
  const { text: rest, attachments } = mentions.attachments.length > 0 || guest?.turn === true ? mentions : splitRoomAttachments(mentions.text);
  // Цитата Reply (`reply.ts`) — в начале текста блоком `> …`: в пузыре она свёрнута до трёх строк.
  const { quote, text: body } = splitQuote(rest);
  const shown = pairContextAttachments(attachments);
  const grey = state !== undefined;
  const fromGuest = guest?.authorKind === 'guest';
  const caption = status ?? guest?.status;
  return (
    <div
      data-testid={grey ? 'chat-queued' : 'chat-prompt'}
      {...(grey ? { 'data-state': state } : {})}
      {...(fromGuest ? { 'data-guest-author': '' } : {})}
      className={cn('flex min-w-0 flex-col items-end', (!grey || reason !== undefined) && 'group gap-0.5')}
    >
      {via === true ? (
        <div className="flex items-center justify-end gap-1 text-[12px] text-muted-foreground">
          <AssistantMark size={12} />
          {S.chat.viaAssistant}
        </div>
      ) : null}
      {guest?.author === undefined && guest?.private !== true && !fromGuest ? null : (
        <div data-find-label="" className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 text-[12px] text-muted-foreground">
          {/* Тот же знак гостя, что в боковой панели. Цвет имени смешан с цветом текста: чистый акцент не даёт 4.5:1. */}
          <span className={cn('inline-flex min-w-0 items-center gap-1', fromGuest && 'font-medium text-[color-mix(in_srgb,var(--ai-action-accent)_60%,var(--color-text))]')}>
            {fromGuest ? <UserRound className="size-3 shrink-0" fill="currentColor" role="img" aria-label={S.chat.guestJournal.author.guest} /> : null}
            {guest.author === undefined ? null : <span className="min-w-0 [overflow-wrap:anywhere]">{guest.author}</span>}
          </span>
          {guest.private === true ? <span className="inline-flex items-center gap-1"><Lock className="size-3" aria-hidden="true" />{S.chat.guestJournal.privateOnly}</span> : null}
        </div>
      )}
      <div
        className={cn(
          'flex min-w-0 max-w-[85%] flex-col gap-1 rounded-md px-3 py-2 text-sm',
          grey ? 'border border-dashed border-border text-muted-foreground' : 'bg-secondary text-secondary-foreground',
          // Серое остаётся серым по пунктиру и подписи доставки; текст на заливке — обычным цветом, иначе ниже 4.5:1.
          fromGuest && 'relative border border-ai-action-accent bg-ai-action-accent/10 pl-4 text-foreground',
        )}
      >
        {fromGuest ? <span aria-hidden="true" className="pointer-events-none absolute inset-y-1.5 left-1 w-0.5 rounded-full bg-ai-action-accent" /> : null}
        {shown.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {shown.map((path, index) => (
              <AttachmentChip
                key={`${index}:${path}`}
                path={path}
                bridge={bridge}
                size="feed"
                {...(openImage === null ? {} : { onOpen: openImage })}
              />
            ))}
          </div>
        ) : null}
        {quote === null ? null : (
          <span
            data-testid="chat-prompt-quote"
            title={quote}
            className="line-clamp-3 whitespace-pre-wrap border-l-[3px] border-muted-foreground/50 pl-2 text-xs opacity-75 [overflow-wrap:anywhere]"
          >
            {quote}
          </span>
        )}
        {guest?.attachments}
        {body === '' ? null : <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{body}</span>}
        {images > 0 ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <ImageIcon className="size-3.5" aria-hidden="true" />
            {S.chat.images(images)}
          </span>
        ) : null}
        {caption === undefined ? null : <span role="status" className="text-xs">{caption}</span>}
        {state === 'queued' && status === undefined ? <span className="text-xs">{S.chat.queued}</span> : null}
        {state === 'awaiting-kimi' ? <span className="text-xs">{S.chat.awaitingKimi}</span> : null}
        {state === 'submitted' && status === undefined ? <span className="text-xs">{env?.provider === 'grok' ? S.chat.grok.submitted : S.chat.submitted}</span> : null}
        {state === 'waiting' && !retrying && onSendNow === undefined && onRemove === undefined ? <span className="text-xs">{S.outbox.sending}</span> : null}
        {state === 'waiting' && !retrying && (onSendNow !== undefined || onRemove !== undefined) ? (
          <span className="flex items-center gap-2 text-xs">
            <span>{S.chat.queued}</span>
            {onSendNow === undefined ? null : (
              <Button type="button" size="xs" variant="outline" onClick={onSendNow}>
                {S.outbox.sendNow}
              </Button>
            )}
            <Button type="button" size="icon-xs" variant="ghost" aria-label={S.outbox.remove} title={S.outbox.remove} onClick={onRemove}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </span>
        ) : null}
        {state === 'waiting' && retrying ? (
          <span className="flex items-center gap-2 text-xs">
            <span>{S.outbox.waitingAgent}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={S.outbox.remove} title={S.outbox.remove} onClick={onRemove}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </span>
        ) : null}
        {state === 'failed' && reason !== undefined ? (
          <span className="flex items-center gap-2 text-xs">
            <span role="status" className="text-[var(--status-warning-text)]">{reason}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={S.outbox.remove} title={S.outbox.remove} onClick={onRemove}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </span>
        ) : null}
        {state === 'failed' && reason === undefined ? (
          <span className="flex items-center gap-2 text-xs">
            <span className="text-[var(--status-warning-text)]">{S.outbox.notSent}</span>
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              {S.common.retry}
            </Button>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={S.outbox.remove} title={S.outbox.remove} onClick={onRemove}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </span>
        ) : null}
      </div>
      {grey && reason === undefined ? null : (
        <MessageActions copyText={text.trim()} align="end" {...(guest !== undefined
          ? guest.onSendAgain === undefined ? {} : { onSendAgain: guest.onSendAgain }
          : archived || resend === undefined || grey ? {} : { onSendAgain: () => resend(text) })} />
      )}
    </div>
  );
}
