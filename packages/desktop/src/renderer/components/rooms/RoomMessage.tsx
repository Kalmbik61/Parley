/**
 * Одно сообщение ленты комнаты (спека окна 2026-09-29, 1.3): аватар 18, мета — отправитель (600), `★`
 * у ведущего, `→ all` или `→ S02 бэкенд, S03 ревью`, тег вида, время, точка «непрочитано»; текст
 * 14px/1.55 — Markdown (GFM) с чипами (`RoomMarkdown.tsx`); под ним строка доставки
 * `✓ Picked up by S03 · Delivering to S01 (resuming)… · ▤ Not picked up yet by S02`. Системная строка — аватар системы без
 * адресата и без точки (решение контролёра 4 куска 6).
 *
 * Точка — токен `--state-done`, а не `accent-2-500` handoff: тот к листу светлой темы 2.6:1, ниже порога
 * 3:1 для признака состояния (решение 11 спеки — те же токены у значков состояний).
 *
 * Строка доставки (`message.delivery`) одна, когда у сообщения есть хотя бы один не закрытый адресат-агент: «забрали»
 * (`data-message-picked`, время каждого — в подсказке, а не в строке), «доставляется» (`data-message-delivering`, со
 * спиннером: письмо Parley доводит сам, `DELIVERING`) и «ещё нет» (`data-message-waiting`) через « · »; после тега в
 * скобках причина от хоста, `S01 (busy)`. Текст идёт обычным потоком и переносится по словам, а
 * неразрывный (чужой id сессии) — по знакам: длинный список не раздвигает колонку и не даёт горизонтальной прокрутки.
 *
 * За «прочитано» (`observeRef`, `attention/use-mark-read.ts`) наблюдается строка меты, а не всё
 * сообщение: наблюдатель ждёт половину площади цели, а сообщение в 2000 знаков в невысоком окне выше
 * самого окна — половина его не видна никогда, и прочтение не наступило бы.
 *
 * Сообщение-ответ (`message.reply`, Parley 0.3.0) несёт цитату между метой и текстом: одна строка
 * `↩ S02 бэкенд: начало вопроса…` с акцентной чертой слева. Оригинал в этой комнате — кнопка, клик по ней зовёт
 * `onJumpTo(id)`; оригинала нет — тот же блок без кнопки. Имя кнопки — её видимый текст (подпись и выдержка), а
 * `title` показывает выдержку целиком, когда строка обрезана. Строка сообщения принимает фокус программно
 * (`tabIndex={-1}`): переход по цитате переносит его на оригинал, и читающий с клавиатуры продолжает оттуда.
 * Текст ответа — Markdown, как у любого сообщения.
 *
 * Свой `@human` человека (Parley 0.3.0) — текст, а не чип «@you»: себя человек не упоминает (`humanChips`); у сообщений
 * агентов чип остаётся — по нему агент зовёт человека.
 *
 * Сообщение человека стоит справа и текстом лежит на пузыре `bg-secondary`, как промпт в Chat
 * (`chat/items/PromptItem.tsx`); сообщения агентов и системы — слева, без пузыря. Его вложения (хвост «Attachments:»
 * от `composeRoomMessage`) — чипами в пузыре под текстом, картинки миниатюрами, как в Chat.
 *
 * У сообщения агента в строке меты — Reply (виден при наведении и фокусе): выделенный в нём фрагмент или начало текста
 * уходит цитатой над полем ввода комнаты (`chat/reply.ts`). `replyTo` письма человека протокол окна не несёт
 * (`rooms.send`), поэтому ответ — только цитатой `> …` в тексте.
 */

import { useContext, useRef } from 'react';
import type { SessionNeed } from '@parley/core';
import type { MailWait } from '@parley/protocol';
import { LoaderCircle, Reply } from 'lucide-react';
import { S } from '../../../shared/strings.js';
import { mailWaitText } from '../../attention/derive.js';
import { AttachmentChip } from '../../chat/AttachmentChip.js';
import { pairContextAttachments } from '../../chat/context-attachments.js';
import { useOpenAttachmentImage } from '../../chat/open-attachment.js';
import { replyQuote, selectedTextIn } from '../../chat/reply.js';
import { cn } from '../../lib/cn.js';
import { isoMs } from '../../lib/iso-time.js';
import { relativeTime } from '../../lib/relative-time.js';
import { Badge } from '../../ui/badge.js';
import { splitRoomAttachments } from './attachments.js';
import type { MessageModel, ReplyModel } from './feed-model.js';
import { FilePathLinksContext } from './FilePathText.js';
import { HUMAN_MENTION_CHIP_CLASS } from './mention.js';
import { planLetterMarkdown } from './plan-letter.js';
import { RoomMarkdown } from './RoomMarkdown.js';
import { SenderAvatar } from './SenderAvatar.js';

/**
 * Вид сообщения → вид тега: вопрос — accent, решение — accent-2, заметка — neutral (1.3). Лента стоит на
 * листе, где `neutral-100` светлой темы — сам лист, а `accent-100` и `accent-2-100` от него неотличимы, поэтому
 * все три — виды `*-sheet` (в светлой заливка 200, в тёмной прежняя 100).
 */
const TAG_VARIANT = { question: 'accent-sheet', decision: 'accent-2-sheet', note: 'neutral-sheet' } as const;

export interface RoomMessageProps {
  message: MessageModel;
  now: Date;
  labelOf: (sessionId: string) => string | null;
  onOpenExternal: (url: string) => void;
  /** Клик по цитате ответа: показать сообщение с этим id (прокрутить ленту и подсветить его). */
  onJumpTo: (messageId: string) => void;
  observeRef?: (el: HTMLElement | null) => void;
  /** Reply у сообщения агента: цитата — над полем ввода комнаты (`chat/reply.ts`). Нет — кнопки нет. */
  onReply?: (target: ReplyTarget) => void;
}

/** К кому и на что Reply: сообщение, его автор, начало текста и выделенный фрагмент (пусто, если не выделяли). */
export interface ReplyTarget {
  messageId: string;
  authorId: string;
  label: string;
  excerpt: string;
  selected: string;
}

/**
 * `20:30:11` — время отметки «забрал» для подсказки: точное, в поясе окна (относительное «2m» ленты здесь ничего бы не
 * сказало — забирают за секунды). Не ISO-время — пусто, а не «Invalid Date».
 */
function clockTime(iso: string): string {
  const ms = isoMs(iso);
  return ms === null ? '' : new Date(ms).toTimeString().slice(0, 8);
}

/**
 * Причины, при которых письмо Parley доводит сам: поднимает спящую, напечатал указатель. Их ждущие идут в строке со
 * спиннером, `Delivering to …` (разбор 2026-10-14: после Accept подъём шёл десятки секунд, а строка стояла
 * неподвижной). `busy` сюда не входит: по протоколу (`MailWait`) это и «занята ходом», и «ждёт ответа человека».
 * Остальные ждут человека (черновик, лимит, пауза) или без него письма не заберут.
 */
const DELIVERING: ReadonlySet<MailWait> = new Set<MailWait>(['resuming', 'in-flight', 'pointed']);

/**
 * `S01 (busy), S03` — теги ждущих, после тега в скобках причина от хоста. У `stuck` текст берётся из `need` ждущей
 * сессии: `S03 (usage limit until 19:27)` (спека застрявших 7.3).
 */
function waitingTags(waiting: ReadonlyArray<{ tag: string; reason: MailWait | null; need?: SessionNeed }>, now: Date): string {
  return waiting
    .map(({ tag, reason, need }) => {
      const text = mailWaitText(reason, need ?? null, now.getTime());
      return text === null ? tag : `${tag} (${text})`;
    })
    .join(', ');
}

/** Цитата — одна строка с обрезкой и акцентной чертой слева; у кнопки и у заглушки «оригинала нет» вид общий. */
const REPLY_QUOTE_CLASS =
  'block max-w-full self-start truncate border-l-2 border-(--color-accent) pl-2 text-left text-xs text-muted-foreground';

interface ReplyQuoteProps {
  reply: ReplyModel;
  onJumpTo: (messageId: string) => void;
  /** Сообщение человека стоит справа — цитата прижата к правому краю. */
  right: boolean;
}

function ReplyQuote({ reply, onJumpTo, right }: ReplyQuoteProps): JSX.Element {
  const quoteClass = cn(REPLY_QUOTE_CLASS, right && 'self-end');
  if (!reply.found) {
    return (
      <div data-message-reply-missing="" className={quoteClass}>
        <span aria-hidden="true">↩</span> {S.rooms.replyMissing}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-message-reply={reply.id}
      // Строка обрезается по ширине колонки — выдержка целиком видна подсказкой.
      title={reply.excerpt}
      onClick={() => onJumpTo(reply.id)}
      className={cn(quoteClass, 'cursor-pointer hover:text-foreground')}
    >
      <span aria-hidden="true">↩ </span>
      <span className="font-semibold">{reply.from}</span>
      {reply.excerpt === '' ? null : `: ${reply.excerpt}`}
    </button>
  );
}

export function RoomMessage({
  message,
  now,
  labelOf,
  onOpenExternal,
  onJumpTo,
  observeRef,
  onReply,
}: RoomMessageProps): JSX.Element {
  const textRef = useRef<HTMLDivElement>(null);
  const { picked, waiting } = message.delivery;
  const delivering = waiting.filter(({ reason }) => reason !== null && DELIVERING.has(reason));
  const stalled = waiting.filter(({ reason }) => reason === null || !DELIVERING.has(reason));
  /** Письмо `parley` или системная строка. */
  const system = message.sender.kind === 'system';
  /** Сообщение человека — справа, на пузыре. */
  const human = message.sender.kind === 'human';
  // Вложения человека (`composeRoomMessage`) — чипами под текстом, картинки миниатюрами; у агентов «Attachments:» — текст.
  const { text: body, attachments } = human ? splitRoomAttachments(message.text) : { text: message.text, attachments: [] };
  const shown = pairContextAttachments(attachments);
  return (
    <div
      data-message-id={message.id}
      data-sender={message.sender.kind}
      tabIndex={-1}
      className={cn('group/message flex max-w-[680px] gap-2.5', human && 'flex-row-reverse self-end')}
    >
      <div className="flex w-5 shrink-0 justify-center pt-px">
        <SenderAvatar kind={message.sender.kind} provider={message.sender.provider} via={message.via} sessionId={message.fromId} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div
          ref={observeRef}
          data-message-meta={message.id}
          className={cn(
            'flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground',
            human && 'justify-end',
          )}
        >
          <span className="min-w-0 break-words font-semibold text-foreground">{message.from}</span>
          {message.lead ? (
            <span title={S.rooms.lead} className="text-accent-700">
              ★
            </span>
          ) : null}
          {message.to === null ? null : <span className="min-w-0 break-words">→ {message.to}</span>}
          {message.kind === 'callback' ? (
            <span data-kind="callback" className={HUMAN_MENTION_CHIP_CLASS}>
              {S.rooms.callbackForYou}
            </span>
          ) : (
            <Badge variant={TAG_VARIANT[message.kind]}>{S.mail.kindTag[message.kind]}</Badge>
          )}
          <span>{relativeTime(message.at, now)}</span>
          {onReply === undefined || message.sender.kind !== 'agent' ? null : (
            <button
              type="button"
              aria-label={S.chat.actions.reply}
              title={S.chat.actions.reply}
              // Нажатие не снимает выделение: выделенный в сообщении фрагмент и цитируется.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() =>
                onReply({
                  messageId: message.id,
                  authorId: message.fromId,
                  label: message.from,
                  excerpt: replyQuote(message.text, ''),
                  selected: selectedTextIn(textRef.current).trim(),
                })
              }
              className="flex size-5 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-foreground/12 hover:text-foreground focus-visible:opacity-100 group-hover/message:opacity-100 group-focus-within/message:opacity-100 motion-reduce:transition-none"
            >
              <Reply className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {message.unread ? (
            <span
              role="img"
              aria-label={S.rooms.newMessage}
              title={S.rooms.newMessage}
              className="size-[7px] shrink-0 rounded-full bg-state-done"
            />
          ) : null}
        </div>
        {message.reply === null ? null : <ReplyQuote reply={message.reply} onJumpTo={onJumpTo} right={human} />}
        <div
          ref={textRef}
          className={cn(
            'min-w-0',
            human && 'max-w-full self-end rounded-md bg-secondary px-3 py-2 text-secondary-foreground',
          )}
        >
          <RoomMarkdown
            // Письмо плана от Parley — по разделам (`plan-letter.ts`), пути в письмах системы — кодом.
            text={system ? (planLetterMarkdown(message.text) ?? message.text) : body}
            labelOf={labelOf}
            onOpenExternal={onOpenExternal}
            humanChips={!human}
            codePaths={system}
          />
          {shown.length === 0 ? null : <RoomAttachments paths={shown} />}
        </div>
        {picked.length === 0 && waiting.length === 0 ? null : (
          <div
            data-message-delivery=""
            className={cn('break-words text-xs text-muted-foreground', human && 'text-right')}
          >
            {[
              picked.length === 0 ? null : (
                <span
                  key="picked"
                  data-message-picked=""
                  title={picked.map(({ tag, at }) => `${tag} ${clockTime(at)}`.trim()).join(' · ')}
                >
                  {S.rooms.pickedUp(picked.map(({ tag }) => tag).join(', '))}
                </span>
              ),
              delivering.length === 0 ? null : (
                <span key="delivering" data-message-delivering="">
                  <LoaderCircle
                    data-busy-spinner=""
                    aria-hidden="true"
                    className="mr-1 inline-block size-3 animate-spin align-[-2px] motion-reduce:animate-none"
                  />
                  {S.rooms.delivering(waitingTags(delivering, now))}
                </span>
              ),
              stalled.length === 0 ? null : (
                <span key="waiting" data-message-waiting="">
                  {S.rooms.notPickedUp(waitingTags(stalled, now))}
                </span>
              ),
            ]
              .filter((part) => part !== null)
              .flatMap((part, index) => (index === 0 ? [part] : [' · ', part]))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Вложения сообщения человека: те же чипы, что в пузыре промпта «Chat»; мост и работа — из `FilePathLinksContext`. */
function RoomAttachments({ paths }: { paths: readonly string[] }): JSX.Element {
  const bridge = useContext(FilePathLinksContext)?.bridge ?? null;
  const openImage = useOpenAttachmentImage();
  return (
    <div data-room-message-attachments="" className="mt-1.5 flex flex-wrap items-center justify-end gap-2">
      {paths.map((path, index) => (
        <AttachmentChip
          key={`${index}:${path}`}
          path={path}
          bridge={bridge}
          size="feed"
          {...(openImage === null ? {} : { onOpen: openImage })}
        />
      ))}
    </div>
  );
}
