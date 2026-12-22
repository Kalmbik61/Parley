import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  GUEST_ATTACHMENT_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema,
  type GuestActivity, type GuestAgentState, type GuestChatMessage, type GuestClientMessage, type GuestServerMessage,
} from '@parley/protocol/remote';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { ArrowUp, Ban, Bot, Check, CheckCheck, CircleHelp, CircleStop, Clock, Copy, Crown, FileText, Hourglass, Info, LoaderCircle, LockKeyhole, Paperclip, RefreshCw, Reply, RotateCcw, Search, UserRound, X } from 'lucide-react';
import { Button } from '../ui/button.js';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover.js';
import { PortableMarkdown } from '../components/rooms/PortableMarkdown.js';
import { replyQuote, selectedTextIn, splitQuote, withQuote } from './reply.js';
import { GuestActivityRow, TypingDots } from './GuestActivityRow.js';

export interface GuestDraftAttachment {
  name: string;
  mime: string;
  data: Uint8Array;
  screenshotId?: string;
  attachmentId?: string;
}
export interface GuestConversationProps {
  exchange: (message: GuestClientMessage) => Promise<GuestServerMessage>;
  recoverTransport?: () => Promise<void>;
  language: 'ru' | 'en';
  author: 'owner' | 'guest';
  disabled?: boolean;
  visible?: boolean;
  draftAttachments?: readonly GuestDraftAttachment[];
  onDraftConsumed?: () => void;
  sharedSeq?: number | null;
  closedSeq?: number | null;
  /** Владелец (G32b): уже загруженные строки журнала и признак чтения истории — второй запрос не нужен. */
  onHistory?: (messages: readonly GuestChatMessage[], busy: boolean) => void;
}
type Draft = GuestDraftAttachment & { attachmentId: string };
type Send = Extract<GuestClientMessage, { type: 'chat.send' }>;
type Upload = Parameters<ReturnType<typeof createGuestAttachments>['upload']>[0];
type Outgoing = { message: Send; attachments: Draft[]; state: 'waiting' | 'sending' | 'failed' | 'accepted'; serverId?: string; delivery?: GuestChatMessage['delivery'] };
type ReplyPreview = { replyTo: string; text: string };
const COPY = {
  en: { joined: (name: string) => `${name} joined the conversation`, ended: 'Guest access ended', started: 'Shared conversation started', resumed: 'Private conversation resumed', private: 'Private conversation', privateMessage: 'Only you and the agent', search: 'Search loaded messages', closeSearch: 'Close search', again: 'Send again', code: 'Copy code', invalidMessage: 'The message is too long or invalid (up to 16 KiB of UTF-8 text).', title: 'Shared conversation', message: 'Message', send: 'Send', files: 'Attach files', reply: 'Reply', copy: 'Copy message', copied: 'Copied',
    clearQuote: 'Remove quote', preview: 'Preview', remove: 'Remove', retry: 'Retry', refresh: 'Refresh history', more: 'Load more',
    error: 'Could not complete the request. Check the connection and retry.', invalid: 'Use PNG, JPEG, plain text or JSON files, up to 8 MiB each and 16 attachments per message.',
    queued: 'Waiting to send', sending: 'Sending', failed: 'Send not confirmed', accepted: 'Accepted', removeQueued: 'Remove queued message',
    owner: 'Owner', guest: 'Guest', agent: 'Agent', system: 'System', close: 'Close preview', attachment: 'Attachment', loading: 'Loading history', working: 'Agent is responding',
    outgoing: 'Sending', sent: 'Sent', withAgent: 'With the agent', answered: 'Reply ready', agentWorking: 'Agent is working…', unavailable: 'The agent is unavailable right now',
    delivery: { queued: 'Queued', sending: 'Sending to agent', submitted: 'Submitted', done: 'Done', cancelled: 'Cancelled', interrupted: 'Interrupted', unknown: 'Delivery unknown', refused: 'Refused' } },
  ru: { joined: (name: string) => `${name} присоединился к переписке`, ended: 'Гостевой доступ завершён', started: 'Началась общая переписка', resumed: 'Продолжение приватной переписки', private: 'Приватная переписка', privateMessage: 'Только вам и агенту', search: 'Поиск по загруженным сообщениям', closeSearch: 'Закрыть поиск', again: 'Отправить снова', code: 'Копировать код', invalidMessage: 'Сообщение слишком длинное или некорректно (до 16 КиБ текста UTF-8).', title: 'Общая переписка', message: 'Сообщение', send: 'Отправить', files: 'Прикрепить файлы', reply: 'Ответить', copy: 'Копировать сообщение', copied: 'Скопировано',
    clearQuote: 'Убрать цитату', preview: 'Предпросмотр', remove: 'Убрать', retry: 'Повторить', refresh: 'Обновить историю', more: 'Загрузить ещё',
    error: 'Не удалось выполнить запрос. Проверьте связь и повторите.', invalid: 'Допустимы PNG, JPEG, обычный текст и JSON: до 8 МиБ на файл и 16 вложений на сообщение.',
    queued: 'Ожидает отправки', sending: 'Отправка', failed: 'Отправка не подтверждена', accepted: 'Принято', removeQueued: 'Убрать из очереди',
    owner: 'Владелец', guest: 'Гость', agent: 'Агент', system: 'Система', close: 'Закрыть предпросмотр', attachment: 'Вложение', loading: 'Загрузка истории', working: 'Агент отвечает',
    outgoing: 'Отправляется', sent: 'Отправлено', withAgent: 'У агента', answered: 'Ответ готов', agentWorking: 'Агент работает…', unavailable: 'Агент сейчас недоступен',
    delivery: { queued: 'В очереди', sending: 'Передаётся агенту', submitted: 'Передано', done: 'Завершено', cancelled: 'Отменено', interrupted: 'Прервано', unknown: 'Доставка неизвестна', refused: 'Отклонено' } },
} as const;
type Labels = (typeof COPY)[keyof typeof COPY];
const PILL = 'inline-flex min-w-0 max-w-[min(16rem,100%)] items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground';
const MIME = new Set(['image/png', 'image/jpeg', 'text/plain', 'application/json']);
const NO_DRAFTS: readonly GuestDraftAttachment[] = [];
// A closed round with a step still running is read this many more times: the feed may lag behind the delivery.
const SETTLE_READS = 5;
const pendingDelivery = (value: GuestChatMessage['delivery']): boolean => value !== undefined && ['queued', 'sending', 'submitted', 'unknown'].includes(value);
const withAgent = (value: GuestChatMessage['delivery']): value is 'sending' | 'submitted' => value === 'sending' || value === 'submitted';
function sameMessage(left: GuestChatMessage, right: GuestChatMessage): boolean {
  return left.id === right.id && left.seq === right.seq && left.text === right.text && left.delivery === right.delivery
    && left.replyTo === right.replyTo && left.author.kind === right.author.kind && left.author.name === right.author.name
    && left.attachmentIds.length === right.attachmentIds.length && left.attachmentIds.every((id, index) => id === right.attachmentIds[index]);
}
function resolvePreview(candidate: ReplyPreview | undefined, rows: ReadonlyMap<string, GuestChatMessage>, author: 'owner' | 'guest', sharedSeq: number | null | undefined): ReplyPreview | undefined {
  if (!candidate) return undefined;
  const target = rows.get(candidate.replyTo);
  if (!target || (target.author.kind !== 'owner' && target.author.kind !== 'guest') || target.delivery !== 'submitted') return undefined;
  if (author === 'owner' && (sharedSeq == null || target.seq < sharedSeq)) return undefined;
  for (const item of rows.values()) {
    if (item.author.kind === 'agent' && (item.replyTo === target.id || (item.replyTo === undefined && item.seq > target.seq))) return undefined;
  }
  return candidate;
}
function draft(value: GuestDraftAttachment): Draft {
  if (!MIME.has(value.mime) || value.data.byteLength === 0 || value.data.byteLength > GUEST_ATTACHMENT_MAX_BYTES) throw new Error('invalid attachment');
  const result = { ...value, attachmentId: value.attachmentId ?? crypto.randomUUID(), data: value.data.slice() };
  guestClientMessageSchema.parse({ type: 'attachment.start', attachmentId: result.attachmentId, mime: result.mime, size: result.data.byteLength,
    ...(result.screenshotId === undefined ? {} : { screenshotId: result.screenshotId }) });
  return result;
}
function PreviewImage({ value }: { value: GuestDraftAttachment }): JSX.Element {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(new Blob([value.data.slice().buffer], { type: value.mime }));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [value]);
  return <>{url && <img src={url} alt={value.name} className="max-h-64 max-w-full object-contain" />}</>;
}
function AttachmentPreview({ value, labels, onClose }: { value: GuestDraftAttachment & { screenshot?: GuestDraftAttachment }; labels: Labels; onClose: () => void }): JSX.Element {
  return <div role="dialog" aria-label={`${labels.preview} ${value.name}`} className="max-h-80 overflow-auto rounded-md border border-border bg-background p-3" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
  }}>
    <div className="flex items-center justify-between gap-2"><span className="truncate text-sm">{value.name}</span><Button autoFocus type="button" size="icon-xs" variant="ghost" aria-label={labels.close} title={labels.close} onClick={onClose}><X className="size-3.5" aria-hidden="true" /></Button></div>
    {value.mime.startsWith('image/') ? <PreviewImage value={value} />
      : <pre className="whitespace-pre-wrap break-words text-xs">{new TextDecoder().decode(value.data.subarray(0, 16384))}{value.data.length > 16384 ? '…' : ''}</pre>}
    {value.screenshot && <PreviewImage value={value.screenshot} />}
  </div>;
}

function IconHint({ label, icon: Icon }: { label: string; icon: typeof Check }): JSX.Element {
  const [open, setOpen] = useState(false);
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><button type="button" aria-label={label} aria-describedby={open ? id : undefined} title={label} className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onMouseEnter={() => setOpen(true)} onMouseLeave={event => { if (document.activeElement !== event.currentTarget && !(event.relatedTarget instanceof Node && content.current?.contains(event.relatedTarget))) setOpen(false); }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}><Icon className="size-3.5" aria-hidden="true" /></button></PopoverAnchor>
    <PopoverContent ref={content} id={id} role="tooltip" side="top" sideOffset={0} onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()} onMouseLeave={() => setOpen(false)} className="w-max max-w-[min(16rem,calc(100vw-2rem))] rounded-md px-2 py-1 text-xs [overflow-wrap:anywhere]">{label}</PopoverContent>
  </Popover>;
}
const ROLE_ICON = { owner: Crown, guest: UserRound, agent: Bot, system: Info };
const ROLE_BUBBLE = {
  owner: 'bg-accent-100 text-foreground', guest: 'bg-accent-2-100 text-foreground',
  agent: 'bg-card text-card-foreground', system: 'bg-muted text-muted-foreground',
};
function bubbleClass(role: GuestChatMessage['author']['kind'], own: boolean, privateMessage: boolean): string {
  return `group relative mb-3 w-fit min-w-0 max-w-[90%] rounded-2xl border px-3 py-2 text-sm [overflow-wrap:anywhere] ${own ? 'ml-auto rounded-br-sm' : 'mr-auto rounded-bl-sm'} ${ROLE_BUBBLE[role]} ${privateMessage ? 'border-dashed border-muted-foreground/60' : 'border-border'}`;
}
function DeliveryLabel({ value, labels }: { value: NonNullable<GuestChatMessage['delivery']>; labels: Labels }): JSX.Element {
  return <span role="status" className="inline-flex items-center text-xs text-muted-foreground">{value === 'done' ? <IconHint label={labels.delivery.done} icon={Check} /> : labels.delivery[value]}</span>;
}

function OwnStatus({ icon: Icon, label }: { icon: typeof Check; label: string }): JSX.Element {
  return <span role="status" className="inline-flex items-center gap-1 self-end text-xs text-muted-foreground"><Icon className="size-3.5 shrink-0" aria-hidden="true" />{label}</span>;
}
const OUTCOME_ICON = { queued: Hourglass, cancelled: Ban, interrupted: CircleStop, refused: Ban, unknown: CircleHelp };
/** Статус своего сообщения у гостя, как в мессенджере; `busy` — агент занят другим. */
function GuestStatus({ value, busy, labels }: { value: GuestChatMessage['delivery']; busy: boolean; labels: Labels }): JSX.Element {
  if (value === undefined || (value === 'queued' && !busy)) return <OwnStatus icon={Check} label={labels.sent} />;
  if (withAgent(value)) return <OwnStatus icon={Bot} label={labels.withAgent} />;
  if (value === 'done') return <OwnStatus icon={CheckCheck} label={labels.answered} />;
  return <OwnStatus icon={OUTCOME_ICON[value]} label={labels.delivery[value]} />;
}
/** Журнал G10; сервер ограничивает гостевую выдачу, обвязка владельца задаёт фазу. */
export function GuestConversation({ exchange, recoverTransport, language, author, disabled = false, visible = true, draftAttachments = NO_DRAFTS, onDraftConsumed, sharedSeq, closedSeq, onHistory }: GuestConversationProps): JSX.Element {
  const labels = COPY[language];
  const [messages, setMessages] = useState<GuestChatMessage[]>([]);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Draft[]>([]);
  const [existingIds, setExistingIds] = useState<string[]>([]);
  const [quote, setQuote] = useState<{ id: string; text: string }>();
  const [preview, setPreview] = useState<GuestDraftAttachment & { screenshot?: GuestDraftAttachment }>();
  const [error, setError] = useState<'request' | 'attachment' | 'message' | null>(null);
  const [search, setSearch] = useState<string>();
  const searchInput = useRef<HTMLInputElement>(null);
  const [historyAt, setHistoryAt] = useState<number>();
  const savedDraft = useRef<{ text: string; attachments: Draft[]; existingIds: string[]; quote: typeof quote }>({ text: '', attachments: [], existingIds: [], quote: undefined });
  const [copied, setCopied] = useState<string>();
  const [historyBusy, setHistoryBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [replyPreview, setReplyPreview] = useState<ReplyPreview>();
  const [agent, setAgent] = useState<GuestAgentState>();
  const [activity, setActivity] = useState<ReadonlyMap<string, GuestActivity>>(new Map());
  const history = useRef({ rows: new Map<string, GuestChatMessage>(), activity: new Map<string, GuestActivity>(), unsettled: new Map<string, number>(), pendingPages: new Set<number>(), nextSeq: 0, initialized: false });
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const alive = useRef(true);
  const enabled = useRef(!disabled);
  enabled.current = !disabled;
  const canPreview = !disabled && (author === 'guest' || (sharedSeq != null && closedSeq == null));
  const canPreviewRef = useRef(canPreview);
  canPreviewRef.current = canPreview;
  const extrasUnsupported = useRef(false);
  // A Host from before `includeParticipant` refuses only that field: the agent state and preview stay with it.
  const participantUnsupported = useRef(false);
  // The newest field, so the first one given up when a Host refuses the request.
  const activityUnsupported = useRef(false);
  const previewEpoch = useRef(0);
  const previewScope = useRef(`${canPreview}:${sharedSeq}:${closedSeq}`);
  if (previewScope.current !== `${canPreview}:${sharedSeq}:${closedSeq}`) {
    previewScope.current = `${canPreview}:${sharedSeq}:${closedSeq}`;
    previewEpoch.current++;
  }
  const consumed = useRef(new WeakSet<readonly GuestDraftAttachment[]>());
  const onConsumed = useRef(onDraftConsumed);
  onConsumed.current = onDraftConsumed;
  const onHistoryRef = useRef(onHistory);
  onHistoryRef.current = onHistory;
  const latestHistory = useRef<readonly GuestChatMessage[]>([]);
  const historyRunning = useRef<{ transport: object; token: symbol }>();
  const working = useRef<symbol>();
  const retrying = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const exchangeRef = useRef(exchange);
  exchangeRef.current = exchange;
  const transport = useMemo(() => {
    // Один порядок для истории, сообщений и чанков: exchange может читать один Noise-канал.
    let queue = Promise.resolve();
    const request = (message: GuestClientMessage): Promise<GuestServerMessage> => {
      const result = queue.then(async () => {
        const readOnly = message.type === 'chat.history' || message.type === 'attachment.get';
        if (!alive.current || exchangeRef.current !== exchange || (!enabled.current && !readOnly)) throw new Error('inactive conversation');
        return guestServerMessageSchema.parse(await exchange(guestClientMessageSchema.parse(message)));
      });
      queue = result.then(() => {}, () => {});
      return result;
    };
    return { request, files: createGuestAttachments(request), uploads: new Map<string, ReturnType<typeof createGuestAttachments>>() };
  }, [exchange]);
  const transportRef = useRef(transport);
  transportRef.current = transport;

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (draftAttachments.length === 0 || consumed.current.has(draftAttachments)) return;
    try {
      const incoming = draftAttachments.map(draft);
      setAttachments(current => [...current.filter(item => !incoming.some(next => next.attachmentId === item.attachmentId)), ...incoming]);
      consumed.current.add(draftAttachments);
      onConsumed.current?.();
    } catch { setError('attachment'); }
  }, [draftAttachments]);

  const refresh = useCallback(async (onePage = false): Promise<void> => {
    if (historyRunning.current?.transport === transport) return;
    const token = Symbol();
    const epoch = previewEpoch.current;
    historyRunning.current = { transport, token };
    setHistoryBusy(true);
    try {
      const cached = history.current;
      const rows = new Map(cached.rows);
      const pendingPages = new Set(cached.pendingPages);
      const rounds = new Map(cached.activity);
      const unsettled = new Map(cached.unsettled);
      let tailPreview: ReplyPreview | undefined;
      let tailAgent: GuestAgentState | undefined;
      const readPage = async (afterSeq: number) => {
        const withPreview = canPreviewRef.current && epoch === previewEpoch.current && !extrasUnsupported.current;
        // Состояние агента нужно только гостю: окно владельца видит его в своей сессии.
        const withStatus = author === 'guest' && !extrasUnsupported.current;
        const withParticipant = withStatus && !participantUnsupported.current;
        const withActivity = withStatus && !activityUnsupported.current;
        const page = (participant: boolean, steps: boolean) => transport.request({ type: 'chat.history', afterSeq, limit: 100, ...(withPreview ? { includePreview: true } : {}), ...(withStatus ? { includeAgent: true } : {}), ...(participant ? { includeParticipant: true } : {}), ...(steps ? { includeActivity: true } : {}) });
        const refused = (reply: GuestServerMessage) => reply.type === 'guest.error' && (reply.code === 'bad_request' || reply.code === 'unsupported_version');
        let response = await page(withParticipant, withActivity);
        if (withActivity && refused(response)) {
          activityUnsupported.current = true;
          response = await page(withParticipant, false);
        }
        if (withParticipant && refused(response)) {
          participantUnsupported.current = true;
          response = await page(false, false);
        }
        if ((withPreview || withStatus) && refused(response)) {
          extrasUnsupported.current = true;
          response = await transport.request({ type: 'chat.history', afterSeq, limit: 100 });
        }
        if (!alive.current || transportRef.current !== transport) throw new Error('inactive history');
        if (response.type !== 'chat.history' || response.nextSeq < afterSeq || (response.hasMore && response.nextSeq === afterSeq)) throw new Error('history response mismatch');
        let live = false;
        for (const item of response.messages) {
          rows.set(item.id, item);
          const next = response.activity?.find(round => round.replyTo === item.id);
          const known = rounds.get(item.id);
          // A round the Host no longer tells is over; what was already shown stays.
          if (next) rounds.set(item.id, next);
          else if (known && known.steps.length > 0) rounds.set(item.id, { ...known, working: false });
          else rounds.delete(item.id);
          const running = next?.steps.some(step => step.status === 'running') === true;
          const reads = running && !next.working ? (unsettled.get(item.id) ?? 0) + 1 : 0;
          unsettled.set(item.id, reads);
          if (next?.working || (running && reads <= SETTLE_READS)) live = true;
        }
        // Delivery and the agent's steps change without a new seq; revisit only pages still awaiting their final state.
        if (live || response.messages.some(item => pendingDelivery(item.delivery))) pendingPages.add(afterSeq);
        else pendingPages.delete(afterSeq);
        tailPreview = response.hasMore ? undefined : response.preview;
        tailAgent = response.agent;
        return response;
      };
      let latest: Extract<GuestServerMessage, { type: 'chat.history' }> | undefined;
      for (const afterSeq of cached.pendingPages) {
        const response = await readPage(afterSeq);
        if (response.nextSeq >= cached.nextSeq) latest = response;
      }
      let afterSeq = latest?.nextSeq ?? cached.nextSeq;
      let more = latest?.hasMore ?? true;
      if (more) do {
        const response = await readPage(afterSeq);
        afterSeq = response.nextSeq;
        more = response.hasMore;
      } while (more && cached.initialized && !onePage);
      history.current = { rows, activity: rounds, unsettled, pendingPages, nextSeq: afterSeq, initialized: true };
      setActivity(current => JSON.stringify([...current]) === JSON.stringify([...rounds]) ? current : rounds);
      const nextPreview = more || epoch !== previewEpoch.current || !canPreviewRef.current ? undefined : resolvePreview(tailPreview, rows, author, sharedSeq);
      setReplyPreview(current => current?.replyTo === nextPreview?.replyTo && current?.text === nextPreview?.text ? current : nextPreview);
      const nextMessages = [...rows.values()].sort((left, right) => left.seq - right.seq);
      setMessages(current => current.length === nextMessages.length && nextMessages.every((item, index) => sameMessage(item, current[index]!)) ? current : nextMessages);
      latestHistory.current = nextMessages;
      onHistoryRef.current?.(nextMessages, true);
      setHasMore(more);
      setAgent(tailAgent);
      setOutbox(current => {
        const next = current.filter(item => item.serverId === undefined || !rows.has(item.serverId));
        return next.length === current.length ? current : next;
      });
      setError(current => current === 'request' ? null : current);
    } catch {
      if (alive.current && transportRef.current === transport) {
        setReplyPreview(undefined);
        setAgent(undefined);
        setError('request');
      }
    } finally {
      if (historyRunning.current?.token === token) {
        historyRunning.current = undefined;
        if (alive.current) {
          setHistoryBusy(false);
          onHistoryRef.current?.(latestHistory.current, false);
        }
      }
    }
  }, [transport]);
  refreshRef.current = refresh;
  useEffect(() => { void refresh(); }, [refresh, disabled]);
  const awaitingReply = messages.some(item => pendingDelivery(item.delivery))
    || outbox.some(item => item.state === 'waiting' || item.state === 'sending' || (item.state === 'accepted' && pendingDelivery(item.delivery)));
  const activePreview = canPreview ? replyPreview : undefined;
  const guest = author === 'guest';
  // Старый Host `self` не присылает (extrasUnsupported): тогда любой гостевой автор считается своим, как раньше.
  const isOwn = (message: GuestChatMessage): boolean => message.author.kind === author && (author !== 'guest' || message.author.self === true || extrasUnsupported.current || participantUnsupported.current);
  // Принятое Host, но ещё не дошедшее до истории, новее любой её строки.
  const lastOwn = [...messages.filter(isOwn), ...outbox.filter(item => item.state === 'accepted')].at(-1);
  // A round shown as live says itself that the agent is at work: the waiting bubble would repeat it.
  const current = guest && !disabled && error !== 'request' && agent !== 'stopped';
  const stepping = current && messages.some(item => activity.get(item.id)?.working === true);
  const agentBusy = current && !stepping
    && (agent === 'working' || lastOwn?.delivery === 'queued' || withAgent(lastOwn?.delivery));
  const busyElsewhere = agent === 'working' || messages.some(item => withAgent(item.delivery));
  // Первое непринятое уйдёт следующим: для гостя оно уже «Отправляется», без мига «Ожидает отправки».
  const nextToSend = disabled ? undefined : outbox.find(item => item.state !== 'accepted');
  useEffect(() => { if (!canPreview) setReplyPreview(undefined); }, [canPreview]);
  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!cancelled) timer = window.setTimeout(() => { void refresh().finally(schedule); }, visible && !document.hidden && (awaitingReply || activePreview || agent === 'working') ? (activePreview ? 350 : 750) : 2000);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', schedule); };
  }, [refresh, disabled, visible, awaitingReply, activePreview, agent]);
  useEffect(() => {
    if (atBottom.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [messages, outbox, activity, activePreview, agentBusy]);
  useEffect(() => {
    working.current = undefined;
    extrasUnsupported.current = false;
    participantUnsupported.current = false;
    activityUnsupported.current = false;
    setReplyPreview(undefined);
    setAgent(undefined);
    setOutbox(current => current.map(item => item.state === 'sending' ? { ...item, state: 'waiting' } : item));
  }, [transport]);

  useEffect(() => {
    if (disabled || working.current) return;
    const item = outbox.find(candidate => candidate.state !== 'accepted');
    if (!item || item.state !== 'waiting') return;
    const token = Symbol();
    working.current = token;
    const update = (patch: Partial<Outgoing>) => {
      if (alive.current && working.current === token) setOutbox(current => current.map(candidate => candidate.message.clientMsgId === item.message.clientMsgId ? { ...candidate, ...patch } : candidate));
    };
    update({ state: 'sending' });
    void (async () => {
      try {
        // PNG должен уже существовать к моменту проверки Markdown со screenshotId.
        let files = transport.uploads.get(item.message.clientMsgId);
        if (!files) { files = createGuestAttachments(transport.request); transport.uploads.set(item.message.clientMsgId, files); }
        const uploads = [...item.attachments].sort((left, right) => Number(left.screenshotId !== undefined) - Number(right.screenshotId !== undefined));
        for (const attachment of uploads) await files.upload(attachment as Upload);
        const response = await transport.request(item.message);
        if (response.type !== 'chat.ack' || response.clientMsgId !== item.message.clientMsgId) throw new Error('send response mismatch');
        transport.uploads.delete(item.message.clientMsgId);
        update({ state: 'accepted', serverId: response.id, ...(response.delivery === undefined ? {} : { delivery: response.delivery }) });
        void refreshRef.current();
      } catch {
        update({ state: 'failed' });
      }
      finally {
        if (working.current === token) { working.current = undefined; if (alive.current) setOutbox(current => [...current]); }
      }
    })();
  }, [outbox, disabled, transport]);

  const retry = async (item: Outgoing): Promise<void> => {
    if (disabled || retrying.current) return;
    retrying.current = true;
    try {
      if (recoverTransport) await recoverTransport();
      if (!alive.current || !enabled.current) return;
      setOutbox(current => current.map(value => value.message.clientMsgId === item.message.clientMsgId && value.state === 'failed' ? { ...value, state: 'waiting' } : value));
    } catch { if (alive.current) setError('request'); }
    finally { retrying.current = false; }
  };

  const copy = async (value: string, id?: string): Promise<void> => {
    try { await navigator.clipboard.writeText(value); if (alive.current) setCopied(id); }
    catch { if (alive.current) setError('request'); }
  };
  const submit = (): void => {
    if (disabled || (text.trim() === '' && attachments.length === 0 && existingIds.length === 0)) return;
    if (existingIds.length + attachments.length > 16) { setError('attachment'); return; }
    try {
      const message = guestClientMessageSchema.parse({ type: 'chat.send', clientMsgId: crypto.randomUUID(),
        text: quote ? withQuote(quote.text, text) : text, attachmentIds: [...existingIds, ...attachments.map(item => item.attachmentId)], ...(quote ? { replyTo: quote.id } : {}) }) as Send;
      setOutbox(current => [...current, { message, attachments, state: 'waiting' }]);
      setText(''); setHistoryAt(undefined); setAttachments([]); setExistingIds([]); setQuote(undefined); setPreview(undefined); setError(null);
      atBottom.current = true;
      input.current?.focus();
    } catch { setError('message'); }
  };
  const removeAttachment = (id: string): void => {
    setAttachments(current => {
      const removed = current.find(item => item.attachmentId === id);
      const removeIds = new Set([id]);
      if (removed?.screenshotId && !current.some(item => item.attachmentId !== id && item.screenshotId === removed.screenshotId)) removeIds.add(removed.screenshotId);
      return current.filter(item => !removeIds.has(item.attachmentId)).map(item => {
        const { screenshotId, ...rest } = item;
        if (!screenshotId || !removeIds.has(screenshotId)) return item;
        return { ...rest, data: new TextEncoder().encode(new TextDecoder().decode(item.data).replaceAll('{{parley:screenshot}}', '')) };
      });
    });
    setPreview(undefined);
  };
  const pickFiles = async (files: File[]): Promise<void> => {
    try {
      const incoming = await Promise.all(files.map(async file => {
        const mime = file.type || (/\.(md|txt)$/i.test(file.name) ? 'text/plain' : /\.json$/i.test(file.name) ? 'application/json' : '');
        if (!MIME.has(mime) || file.size === 0 || file.size > GUEST_ATTACHMENT_MAX_BYTES) throw new Error('invalid attachment');
        return draft({ name: file.name, mime, data: new Uint8Array(await file.arrayBuffer()) });
      }));
      if (!alive.current || !enabled.current) return;
      setAttachments(current => [...current, ...incoming]);
      setError(null);
    } catch { if (alive.current) setError('attachment'); }
  };
  const openAttachment = async (id: string, opener: HTMLElement): Promise<void> => {
    try {
      const value = await transport.files.get(id);
      const screenshot = value.screenshotId ? await transport.files.get(value.screenshotId) : undefined;
      if (alive.current) setPreview({ ...value, name: `${labels.attachment} ${id}`, ...(screenshot ? { screenshot: { ...screenshot, name: `${labels.attachment} ${screenshot.attachmentId}` } } : {}) });
    } catch { if (alive.current) setError('request'); }
    opener.focus();
  };

  const matches = (value: string): boolean => !search || value.toLocaleLowerCase(language).includes(search.toLocaleLowerCase(language));
  // Reusing preparation in the shared phase would publish its text and attachments.
  const canReuse = (message: GuestChatMessage): boolean => author !== 'owner' || sharedSeq == null || closedSeq != null || message.seq >= sharedSeq;
  const ownHistory = [...messages].reverse().filter(message => isOwn(message) && canReuse(message));
  const privatePhase = author === 'owner' && (sharedSeq == null || closedSeq != null);
  const title = privatePhase ? labels.private : labels.title;
  const sharedStart = sharedSeq == null ? undefined : messages.find(message => message.seq >= sharedSeq)?.id;
  const privateStart = closedSeq == null ? undefined : messages.find(message => message.seq >= closedSeq)?.id;
  return <section onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault(); setSearch(current => current ?? ''); window.setTimeout(() => searchInput.current?.focus(), 0);
    }
  }} onDragOver={event => { if (!disabled && event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (disabled || !event.dataTransfer.files.length) return; event.preventDefault(); void pickFiles([...event.dataTransfer.files]);
  }} aria-label={title} className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
    <div className="flex shrink-0 items-center justify-end gap-1 px-3 pt-1">
      <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.search} title={labels.search} onClick={() => { setSearch(current => current ?? ''); window.setTimeout(() => searchInput.current?.focus(), 0); }}><Search className="size-3.5" aria-hidden="true" /></Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.refresh} title={labels.refresh} disabled={historyBusy} onClick={() => void refresh()}><RefreshCw className="size-3.5" aria-hidden="true" /></Button>
    </div>
    {search !== undefined && <div className="flex items-center gap-2 px-3 py-1">
      <input autoFocus ref={searchInput} type="search" aria-label={labels.search} value={search} className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm" onChange={event => setSearch(event.target.value)} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); setSearch(undefined); input.current?.focus(); }
      }} />
      <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.closeSearch} title={labels.closeSearch} onClick={() => { setSearch(undefined); input.current?.focus(); }}><X className="size-3.5" aria-hidden="true" /></Button>
    </div>}
    <div ref={feed} role="log" aria-label={title} aria-live="polite" aria-busy={historyBusy} className="min-h-0 flex-1 overflow-y-auto px-3 py-2" onScroll={() => {
      const node = feed.current; if (node) atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    }}>
      {messages.map(message => {
        const human = message.author.kind === 'owner' || message.author.kind === 'guest';
        // Core's shared interval is [sharedSeq, closedSeq); the closing notice is still shared.
        const privateMessage = author === 'owner' && (sharedSeq == null || message.seq < sharedSeq || (closedSeq != null && message.seq >= closedSeq));
        const prompt = human ? splitQuote(message.text) : undefined;
        const ownGuest = guest && isOwn(message);
        const name = message.author.name.trim();
        const showRole = name !== '' && name.toLocaleLowerCase(language) !== message.author.kind && name.toLocaleLowerCase(language) !== labels[message.author.kind].toLocaleLowerCase(language);
        const systemEvent = message.author.kind !== 'system' ? null : message.text === 'Guest access ended' ? labels.ended
          : message.text.endsWith(' joined') && message.text.length > 7 ? labels.joined(message.text.slice(0, -7)) : null;
        return <Fragment key={message.id}>
          {author === 'owner' && message.id === sharedStart && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.started}</div>}
          {author === 'owner' && message.id === privateStart && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.resumed}</div>}
          {(matches(message.text) || (systemEvent !== null && matches(systemEvent))) && <article data-author={message.author.kind} data-message-id={message.id} className={systemEvent === null ? bubbleClass(message.author.kind, isOwn(message), privateMessage) : `my-1 flex min-w-0 flex-wrap items-center justify-center gap-2 py-1 text-center text-xs text-muted-foreground [overflow-wrap:anywhere] ${privateMessage ? 'rounded-md border border-dashed border-muted-foreground/60' : ''}`}>
            {systemEvent !== null ? <>{privateMessage && <IconHint label={labels.privateMessage} icon={LockKeyhole} />}<span>{systemEvent}</span></> : <div className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-start gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className={message.author.kind === 'owner' ? 'text-accent-800' : message.author.kind === 'guest' ? 'text-accent-2-800' : 'text-muted-foreground'}><IconHint label={showRole ? `${labels[message.author.kind]} · ${name}` : labels[message.author.kind]} icon={ROLE_ICON[message.author.kind]} /></span>
                  {privateMessage && <IconHint label={labels.privateMessage} icon={LockKeyhole} />}
                  {message.delivery && !ownGuest && <DeliveryLabel value={message.delivery} labels={labels} />}
                </div>
                <div className="absolute right-0 top-full z-10 flex items-center gap-0.5 rounded-md border border-border bg-background p-0.5 text-foreground opacity-0 pointer-events-none transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:ml-auto [@media(hover:none)]:border-0 [@media(hover:none)]:bg-transparent [@media(hover:none)]:p-0 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 motion-reduce:transition-none">
                  <Button type="button" size="icon-xs" variant="ghost" aria-label={copied === message.id ? labels.copied : labels.copy} title={copied === message.id ? labels.copied : labels.copy} onClick={() => void copy(message.text, message.id)}>
                    {copied === message.id ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                  </Button>
                  {canReuse(message) && <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.reply} title={labels.reply} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={event => {
                    setQuote({ id: message.id, text: replyQuote(message.text, selectedTextIn(event.currentTarget.closest('article'))) }); input.current?.focus();
                  }}><Reply className="size-3.5" aria-hidden="true" /></Button>}
                  {isOwn(message) && canReuse(message) && <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.again} title={labels.again} disabled={disabled} onClick={() => {
                    setOutbox(current => [...current, { message: { type: 'chat.send', clientMsgId: crypto.randomUUID(), text: message.text, attachmentIds: [...message.attachmentIds], ...(message.replyTo ? { replyTo: message.replyTo } : {}) }, attachments: [], state: 'waiting' }]);
                  }}><RotateCcw className="size-3.5" aria-hidden="true" /></Button>}
                </div>
              </div>
              {message.attachmentIds.length > 0 && <div className="flex flex-wrap gap-1">{message.attachmentIds.map(id => <button type="button" key={id} className={PILL} title={`${labels.attachment} ${id}`} onClick={event => void openAttachment(id, event.currentTarget)}><FileText className="size-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 truncate">{labels.attachment} {id}</span></button>)}</div>}
              {prompt ? <>
                {prompt.quote !== null && <span title={prompt.quote} className="line-clamp-3 whitespace-pre-wrap border-l-[3px] border-muted-foreground/50 pl-2 text-xs opacity-75 [overflow-wrap:anywhere]">{prompt.quote}</span>}
                {prompt.text !== '' && <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{prompt.text}</span>}
              </> : <PortableMarkdown text={message.text} copyLabel={labels.code} onCopy={value => void copy(value)} />}
              {ownGuest && message.delivery && <GuestStatus value={message.delivery} busy={busyElsewhere} labels={labels} />}
            </div>}
          </article>}
          {matches(message.text) && activity.has(message.id) && <GuestActivityRow activity={activity.get(message.id)!} live={current && activity.get(message.id)!.working} language={language} />}
      </Fragment>;
      })}
      {author === 'owner' && sharedSeq != null && sharedStart === undefined && !hasMore && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.started}</div>}
      {author === 'owner' && closedSeq != null && privateStart === undefined && !hasMore && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.resumed}</div>}
      {outbox.filter(item => matches(item.message.text) && !messages.some(message => message.id === item.serverId)).map(item => <div key={item.message.clientMsgId} data-author={author} data-state={item.state} className={bubbleClass(author, true, privatePhase)}>
        <div className="mb-1 flex flex-wrap items-center gap-1 text-xs"><span className={author === 'owner' ? 'text-accent-800' : 'text-accent-2-800'}><IconHint label={labels[author]} icon={ROLE_ICON[author]} /></span>{privatePhase && <IconHint label={labels.privateMessage} icon={LockKeyhole} />}</div><span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.message.text}</span>
        <div className="flex flex-wrap gap-1">{item.attachments.map(value => <button type="button" className={PILL} key={value.attachmentId} onClick={() => { const screenshot = item.attachments.find(candidate => candidate.attachmentId === value.screenshotId); setPreview({ ...value, ...(screenshot ? { screenshot } : {}) }); }}>{value.name}</button>)}</div>
        {guest && item.state !== 'failed' ? <div className="flex justify-end">{item.state === 'accepted' ? <GuestStatus value={item.delivery} busy={busyElsewhere} labels={labels} />
          : <OwnStatus icon={Clock} label={item.state === 'sending' || item === nextToSend ? labels.outgoing : labels.queued} />}</div>
        : item.state === 'accepted' && item.delivery ? <DeliveryLabel value={item.delivery} labels={labels} /> : <span role="status" className="text-xs text-muted-foreground">{item.state === 'accepted' ? <IconHint label={labels.accepted} icon={Check} /> : item.state === 'waiting' ? labels.queued : item.state === 'sending' ? labels.sending : labels.failed}</span>}
        {item.state === 'failed' && <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => void retry(item)}>{labels.retry}</Button>}
        {item.state === 'waiting' && <Button type="button" size="icon-xs" variant="ghost" aria-label={labels.removeQueued} title={labels.removeQueued} onClick={() => { transport.uploads.delete(item.message.clientMsgId); setOutbox(current => current.filter(value => value !== item)); }}><X className="size-3.5" aria-hidden="true" /></Button>}
      </div>)}
      {(activePreview || agentBusy) && !search && <article data-author="agent" data-preview="true" aria-busy="true" className={bubbleClass('agent', false, false)}>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <Bot className="size-3.5 shrink-0" role="img" aria-label={labels.agent} />
            {guest ? !stepping && <><span>{labels.agentWorking}</span><TypingDots /></>
              : <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" role="img" aria-label={labels.working} />}
          </div>
          {activePreview && <PortableMarkdown text={activePreview.text} />}
        </div>
      </article>}
      {guest && !disabled && agent === 'stopped' && <p role="status" className="mb-3 text-center text-xs text-muted-foreground">{labels.unavailable}</p>}
      {hasMore && <Button type="button" size="xs" variant="outline" disabled={historyBusy} onClick={() => void refresh(true)}>{labels.more}</Button>}
      {historyBusy && messages.length === 0 && <span role="status" className="text-xs text-muted-foreground">{labels.loading}</span>}
    </div>
    <div className="border-t border-border p-3">
      {error && <div role="alert" className="mb-2 text-sm text-destructive">{error === 'attachment' ? labels.invalid : error === 'message' ? labels.invalidMessage : labels.error}</div>}
      {quote && <div className="mb-2 flex items-start gap-2 border-l-[3px] border-border pl-2 text-xs text-muted-foreground"><span className="line-clamp-3 flex-1 whitespace-pre-wrap">{quote.text}</span><Button type="button" size="icon-xs" variant="ghost" aria-label={labels.clearQuote} title={labels.clearQuote} onClick={() => { setQuote(undefined); input.current?.focus(); }}><X className="size-3.5" aria-hidden="true" /></Button></div>}
      {preview && <AttachmentPreview value={preview} labels={labels} onClose={() => { setPreview(undefined); input.current?.focus(); }} />}
      <div className="mb-2 flex flex-wrap gap-2">{existingIds.map(id => <div key={id} className={PILL}>
        <FileText className="size-3.5 shrink-0" aria-hidden="true" /><button type="button" className="min-w-0 truncate" onClick={event => void openAttachment(id, event.currentTarget)}>{labels.attachment} {id}</button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={`${labels.remove} ${labels.attachment} ${id}`} title={`${labels.remove} ${labels.attachment} ${id}`} onClick={() => setExistingIds(current => current.filter(value => value !== id))}><X className="size-3" aria-hidden="true" /></Button>
      </div>)}{attachments.map(value => <div key={value.attachmentId} className={PILL}>
        <FileText className="size-3.5 shrink-0" aria-hidden="true" /><button type="button" className="min-w-0 truncate" aria-label={`${labels.preview} ${value.name}`} onClick={() => { const screenshot = attachments.find(candidate => candidate.attachmentId === value.screenshotId); setPreview({ ...value, ...(screenshot ? { screenshot } : {}) }); }}>{value.name}</button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={`${labels.remove} ${value.name}`} title={`${labels.remove} ${value.name}`} onClick={() => removeAttachment(value.attachmentId)}><X className="size-3" aria-hidden="true" /></Button>
      </div>)}</div>
      <div className="flex items-end gap-2">
        <Button type="button" variant="outline" title={labels.files} disabled={disabled} className="size-[38px] shrink-0 rounded-full px-0" onClick={() => fileInput.current?.click()}><Paperclip className="size-4" aria-hidden="true" /><span className="sr-only">{labels.files}</span></Button>
        <input ref={fileInput} type="file" multiple aria-label={labels.files} accept="image/png,image/jpeg,text/plain,application/json,.md,.txt" hidden tabIndex={-1} disabled={disabled} onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ''; void pickFiles(files); }} />
        <textarea ref={input} aria-label={labels.message} placeholder={labels.message} disabled={disabled} value={text} rows={1} className="box-border max-h-[180px] min-h-[38px] min-w-0 flex-1 resize-none overflow-y-auto rounded-[19px] border border-input bg-transparent px-4 py-2 text-sm leading-5 caret-ring [field-sizing:content] [overflow-wrap:anywhere] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-offset-0 disabled:opacity-50" onChange={event => { setText(event.target.value); setHistoryAt(undefined); }} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          const plainArrow = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
          if (plainArrow && event.key === 'ArrowUp' && (text === '' || historyAt !== undefined)) {
            const next = historyAt === undefined ? 0 : historyAt + 1;
            if (historyAt === undefined) savedDraft.current = { text, attachments, existingIds, quote };
            if (ownHistory[next]) { event.preventDefault(); setHistoryAt(next); setText(ownHistory[next].text); setAttachments([]); setExistingIds(ownHistory[next].attachmentIds); setQuote(undefined); }
            return;
          }
          if (plainArrow && event.key === 'ArrowDown' && historyAt !== undefined) {
            event.preventDefault(); const next = historyAt - 1; setHistoryAt(next < 0 ? undefined : next);
            setText(next < 0 ? savedDraft.current.text : ownHistory[next]?.text ?? '');
            setAttachments(next < 0 ? savedDraft.current.attachments : []);
            setExistingIds(next < 0 ? savedDraft.current.existingIds : ownHistory[next]?.attachmentIds ?? []);
            setQuote(next < 0 ? savedDraft.current.quote : undefined); return;
          }
          if (event.key === 'Escape' && preview) { event.preventDefault(); setPreview(undefined); }
          else if (event.key === 'Escape' && quote) { event.preventDefault(); setQuote(undefined); }
          else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); }
        }} onPaste={event => {
          const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); void pickFiles(files); }
        }} />
        <Button type="button" aria-label={labels.send} title={labels.send} className="size-[38px] shrink-0 rounded-full px-0" disabled={disabled || (text.trim() === '' && attachments.length === 0 && existingIds.length === 0)} onClick={submit}><ArrowUp className="size-4" aria-hidden="true" /></Button>
      </div>
    </div>
  </section>;
}
