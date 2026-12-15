import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GUEST_ATTACHMENT_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema,
  type GuestChatMessage, type GuestClientMessage, type GuestServerMessage,
} from '@parley/protocol/remote';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { PortableMarkdown } from '../components/rooms/PortableMarkdown.js';
import { replyQuote, selectedTextIn, withQuote } from './reply.js';

export interface GuestDraftAttachment {
  name: string;
  mime: string;
  data: Uint8Array;
  screenshotId?: string;
  attachmentId?: string;
  isCurrent?: () => boolean;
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
}
type Draft = GuestDraftAttachment & { attachmentId: string };
type Send = Extract<GuestClientMessage, { type: 'chat.send' }>;
type Upload = Parameters<ReturnType<typeof createGuestAttachments>['upload']>[0];
type Outgoing = { message: Send; attachments: Draft[]; state: 'waiting' | 'sending' | 'failed' | 'stale' | 'accepted'; serverId?: string; delivery?: GuestChatMessage['delivery'] };
const COPY = {
  en: { started: 'Shared conversation started', resumed: 'Private conversation resumed', private: 'Private conversation', search: 'Search loaded messages', closeSearch: 'Close search', again: 'Send again', code: 'Copy code', invalidMessage: 'The message is too long or invalid (up to 16 KiB of UTF-8 text).', title: 'Shared conversation', message: 'Message', send: 'Send', files: 'Attach files', reply: 'Reply', copy: 'Copy message', copied: 'Copied',
    clearQuote: 'Remove quote', preview: 'Preview', remove: 'Remove', retry: 'Retry', refresh: 'Refresh history', more: 'Load more',
    error: 'Could not complete the request. Check the connection and retry.', stale: 'Browser material is out of date. Remove it or select it again.', invalid: 'Use PNG, JPEG, plain text or JSON files, up to 8 MiB each and 16 attachments per message.',
    queued: 'Waiting to send', sending: 'Sending', failed: 'Send not confirmed', accepted: 'Accepted', removeQueued: 'Remove queued message',
    owner: 'Owner', guest: 'Guest', agent: 'Agent', system: 'System', close: 'Close preview', attachment: 'Attachment', loading: 'Loading history',
    delivery: { queued: 'Queued', sending: 'Sending to agent', submitted: 'Submitted', done: 'Done', cancelled: 'Cancelled', interrupted: 'Interrupted', unknown: 'Delivery unknown', refused: 'Refused' } },
  ru: { started: 'Началась общая переписка', resumed: 'Продолжение приватной переписки', private: 'Приватная переписка', search: 'Поиск по загруженным сообщениям', closeSearch: 'Закрыть поиск', again: 'Отправить снова', code: 'Копировать код', invalidMessage: 'Сообщение слишком длинное или некорректно (до 16 КиБ текста UTF-8).', title: 'Общая переписка', message: 'Сообщение', send: 'Отправить', files: 'Прикрепить файлы', reply: 'Ответить', copy: 'Копировать сообщение', copied: 'Скопировано',
    clearQuote: 'Убрать цитату', preview: 'Предпросмотр', remove: 'Убрать', retry: 'Повторить', refresh: 'Обновить историю', more: 'Загрузить ещё',
    error: 'Не удалось выполнить запрос. Проверьте связь и повторите.', stale: 'Материал браузера устарел. Уберите его или выберите повторно.', invalid: 'Допустимы PNG, JPEG, обычный текст и JSON: до 8 МиБ на файл и 16 вложений на сообщение.',
    queued: 'Ожидает отправки', sending: 'Отправка', failed: 'Отправка не подтверждена', accepted: 'Принято', removeQueued: 'Убрать из очереди',
    owner: 'Владелец', guest: 'Гость', agent: 'Агент', system: 'Система', close: 'Закрыть предпросмотр', attachment: 'Вложение', loading: 'Загрузка истории',
    delivery: { queued: 'В очереди', sending: 'Передаётся агенту', submitted: 'Передано', done: 'Завершено', cancelled: 'Отменено', interrupted: 'Прервано', unknown: 'Доставка неизвестна', refused: 'Отклонено' } },
} as const;
type Labels = (typeof COPY)[keyof typeof COPY];
const BUTTON = 'rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';
const PILL = 'inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs';
const MIME = new Set(['image/png', 'image/jpeg', 'text/plain', 'application/json']);
const NO_DRAFTS: readonly GuestDraftAttachment[] = [];
const pendingDelivery = (value: GuestChatMessage['delivery']): boolean => value !== undefined && ['queued', 'sending', 'submitted', 'unknown'].includes(value);
class StaleBrowserMaterial extends Error {}
function checkCurrent(attachments: readonly GuestDraftAttachment[]): void {
  for (const attachment of attachments) {
    if (!attachment.isCurrent) continue;
    try { if (attachment.isCurrent()) continue; } catch { /* A disposed source is stale. */ }
    throw new StaleBrowserMaterial();
  }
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
    <div className="flex items-center justify-between gap-2"><span className="truncate text-sm">{value.name}</span><button autoFocus type="button" className={BUTTON} onClick={onClose}>{labels.close}</button></div>
    {value.mime.startsWith('image/') ? <PreviewImage value={value} />
      : <pre className="whitespace-pre-wrap break-words text-xs">{new TextDecoder().decode(value.data.subarray(0, 16384))}{value.data.length > 16384 ? '…' : ''}</pre>}
    {value.screenshot && <PreviewImage value={value.screenshot} />}
  </div>;
}

/** Только общий журнал G10. Приватные фазы и разрешения остаются в обвязке владельца. */
export function GuestConversation({ exchange, recoverTransport, language, author, disabled = false, visible = true, draftAttachments = NO_DRAFTS, onDraftConsumed, sharedSeq, closedSeq }: GuestConversationProps): JSX.Element {
  const labels = COPY[language];
  const [messages, setMessages] = useState<GuestChatMessage[]>([]);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Draft[]>([]);
  const [existingIds, setExistingIds] = useState<string[]>([]);
  const [quote, setQuote] = useState<{ id: string; text: string }>();
  const [preview, setPreview] = useState<GuestDraftAttachment & { screenshot?: GuestDraftAttachment }>();
  const [error, setError] = useState<'request' | 'attachment' | 'message' | 'stale' | null>(null);
  const [search, setSearch] = useState<string>();
  const searchInput = useRef<HTMLInputElement>(null);
  const [historyAt, setHistoryAt] = useState<number>();
  const savedDraft = useRef<{ text: string; attachments: Draft[]; existingIds: string[]; quote: typeof quote }>({ text: '', attachments: [], existingIds: [], quote: undefined });
  const [copied, setCopied] = useState<string>();
  const [historyBusy, setHistoryBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const history = useRef({ rows: new Map<string, GuestChatMessage>(), pendingPages: new Set<number>(), nextSeq: 0, initialized: false });
  const input = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const alive = useRef(true);
  const enabled = useRef(!disabled);
  enabled.current = !disabled;
  const consumed = useRef(new WeakSet<readonly GuestDraftAttachment[]>());
  const onConsumed = useRef(onDraftConsumed);
  onConsumed.current = onDraftConsumed;
  const historyRunning = useRef<{ transport: object; token: symbol }>();
  const working = useRef<symbol>();
  const retrying = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const exchangeRef = useRef(exchange);
  exchangeRef.current = exchange;
  const transport = useMemo(() => {
    // Один порядок для истории, сообщений и чанков: exchange может читать один Noise-канал.
    let queue = Promise.resolve();
    const request = (message: GuestClientMessage, beforeWrite?: () => void): Promise<GuestServerMessage> => {
      const result = queue.then(async () => {
        const readOnly = message.type === 'chat.history' || message.type === 'attachment.get';
        if (!alive.current || exchangeRef.current !== exchange || (!enabled.current && !readOnly)) throw new Error('inactive conversation');
        if (!readOnly) beforeWrite?.();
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
    historyRunning.current = { transport, token };
    setHistoryBusy(true);
    try {
      const cached = history.current;
      const rows = new Map(cached.rows);
      const pendingPages = new Set(cached.pendingPages);
      const readPage = async (afterSeq: number) => {
        const response = await transport.request({ type: 'chat.history', afterSeq, limit: 100 });
        if (!alive.current || transportRef.current !== transport) throw new Error('inactive history');
        if (response.type !== 'chat.history' || response.nextSeq < afterSeq || (response.hasMore && response.nextSeq === afterSeq)) throw new Error('history response mismatch');
        for (const item of response.messages) rows.set(item.id, item);
        // Delivery can change without a new seq; revisit only pages still awaiting its final state.
        if (response.messages.some(item => pendingDelivery(item.delivery))) pendingPages.add(afterSeq);
        else pendingPages.delete(afterSeq);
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
      history.current = { rows, pendingPages, nextSeq: afterSeq, initialized: true };
      setMessages([...rows.values()].sort((left, right) => left.seq - right.seq));
      setHasMore(more);
      setOutbox(current => current.filter(item => item.serverId === undefined || !rows.has(item.serverId)));
      setError(current => current === 'request' ? null : current);
    } catch {
      if (alive.current && transportRef.current === transport) setError('request');
    } finally {
      if (historyRunning.current?.token === token) {
        historyRunning.current = undefined;
        if (alive.current) setHistoryBusy(false);
      }
    }
  }, [transport]);
  refreshRef.current = refresh;
  useEffect(() => { void refresh(); }, [refresh, disabled]);
  const awaitingReply = messages.some(item => pendingDelivery(item.delivery))
    || outbox.some(item => item.state === 'waiting' || item.state === 'sending' || (item.state === 'accepted' && pendingDelivery(item.delivery)));
  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!cancelled) timer = window.setTimeout(() => { void refresh().finally(schedule); }, visible && !document.hidden && awaitingReply ? 750 : 2000);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', schedule); };
  }, [refresh, disabled, visible, awaitingReply]);
  useEffect(() => {
    if (atBottom.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [messages, outbox]);
  useEffect(() => {
    working.current = undefined;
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
        const check = () => checkCurrent(item.attachments);
        let files = transport.uploads.get(item.message.clientMsgId);
        if (!files) { files = createGuestAttachments(message => transport.request(message, check)); transport.uploads.set(item.message.clientMsgId, files); }
        const uploads = [...item.attachments].sort((left, right) => Number(left.screenshotId !== undefined) - Number(right.screenshotId !== undefined));
        for (const attachment of uploads) await files.upload(attachment as Upload);
        const response = await transport.request(item.message, check);
        if (response.type !== 'chat.ack' || response.clientMsgId !== item.message.clientMsgId) throw new Error('send response mismatch');
        transport.uploads.delete(item.message.clientMsgId);
        update({ state: 'accepted', serverId: response.id, ...(response.delivery === undefined ? {} : { delivery: response.delivery }) });
        void refreshRef.current();
      } catch (error) {
        const stale = error instanceof StaleBrowserMaterial;
        if (stale && alive.current && transportRef.current === transport) setError('stale');
        update({ state: stale ? 'stale' : 'failed' });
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
      checkCurrent(attachments);
      const message = guestClientMessageSchema.parse({ type: 'chat.send', clientMsgId: crypto.randomUUID(),
        text: quote ? withQuote(quote.text, text) : text, attachmentIds: [...existingIds, ...attachments.map(item => item.attachmentId)], ...(quote ? { replyTo: quote.id } : {}) }) as Send;
      setOutbox(current => [...current, { message, attachments, state: 'waiting' }]);
      setText(''); setHistoryAt(undefined); setAttachments([]); setExistingIds([]); setQuote(undefined); setPreview(undefined); setError(null);
      atBottom.current = true;
      input.current?.focus();
    } catch (error) { setError(error instanceof StaleBrowserMaterial ? 'stale' : 'message'); }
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
  const ownHistory = [...messages].reverse().filter(message => message.author.kind === author);
  const title = author === 'owner' && (sharedSeq == null || closedSeq != null) ? labels.private : labels.title;
  return <section onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault(); setSearch(current => current ?? ''); window.setTimeout(() => searchInput.current?.focus(), 0);
    }
  }} onDragOver={event => { if (!disabled && event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (disabled || !event.dataTransfer.files.length) return; event.preventDefault(); void pickFiles([...event.dataTransfer.files]);
  }} aria-label={title} className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
      <span>{title}</span><button type="button" className={BUTTON} disabled={historyBusy} onClick={() => void refresh()}>{labels.refresh}</button>
    </div>
    {search !== undefined && <div className="flex items-center gap-2 px-3 py-1">
      <input autoFocus ref={searchInput} type="search" aria-label={labels.search} value={search} className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm" onChange={event => setSearch(event.target.value)} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); setSearch(undefined); input.current?.focus(); }
      }} />
      <button type="button" className={BUTTON} onClick={() => { setSearch(undefined); input.current?.focus(); }}>{labels.closeSearch}</button>
    </div>}
    <div ref={feed} role="log" aria-label={title} aria-live="polite" aria-busy={historyBusy} className="min-h-0 flex-1 overflow-y-auto px-3 py-2" onScroll={() => {
      const node = feed.current; if (node) atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    }}>
      {messages.filter(message => matches(message.text)).map(message => <Fragment key={message.id}>
        {author === 'owner' && sharedSeq != null && message.seq >= sharedSeq && !messages.some(previous => previous.seq >= sharedSeq && previous.seq < message.seq) && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.started}</div>}
        {author === 'owner' && closedSeq != null && message.seq >= closedSeq && !messages.some(previous => previous.seq >= closedSeq && previous.seq < message.seq) && <div role="separator" className="my-3 border-y border-border py-2 text-center text-xs text-muted-foreground">{labels.resumed}</div>}
        <article data-author={message.author.kind} data-message-id={message.id} className={`group mb-3 min-w-0 rounded-md p-2 ${['owner', 'guest'].includes(message.author.kind) ? 'border border-border bg-muted/40' : ''}`}>
        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{labels[message.author.kind]}</span><span className="max-w-full truncate">{message.author.name}</span>{message.delivery && <span role="status">{labels.delivery[message.delivery]}</span>}</div>
        <PortableMarkdown text={message.text} copyLabel={labels.code} onCopy={value => void copy(value)} />
        <div className="flex flex-wrap gap-1">{message.attachmentIds.map(id => <button type="button" key={id} className={PILL} onClick={event => void openAttachment(id, event.currentTarget)}>{labels.attachment} {id}</button>)}</div>
        <div className="mt-1 flex gap-1">
          <button type="button" className={BUTTON} onClick={() => {
            void copy(message.text, message.id);
          }}>{copied === message.id ? labels.copied : labels.copy}</button>
          <button type="button" className={BUTTON} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={event => {
            setQuote({ id: message.id, text: replyQuote(message.text, selectedTextIn(event.currentTarget.closest('article'))) }); input.current?.focus();
          }}>{labels.reply}</button>
          {message.author.kind === author && <button type="button" className={BUTTON} disabled={disabled} onClick={() => {
            setOutbox(current => [...current, { message: { type: 'chat.send', clientMsgId: crypto.randomUUID(), text: message.text, attachmentIds: [...message.attachmentIds], ...(message.replyTo ? { replyTo: message.replyTo } : {}) }, attachments: [], state: 'waiting' }]);
          }}>{labels.again}</button>}
        </div>
      </article></Fragment>)}
      {outbox.filter(item => matches(item.message.text) && !messages.some(message => message.id === item.serverId)).map(item => <div key={item.message.clientMsgId} className="mb-3 rounded-md border border-border bg-muted/40 p-2">
        <span className="text-xs text-muted-foreground">{labels[author]}</span><PortableMarkdown text={item.message.text} />
        <div className="flex flex-wrap gap-1">{item.attachments.map(value => <button type="button" className={PILL} key={value.attachmentId} onClick={() => { const screenshot = item.attachments.find(candidate => candidate.attachmentId === value.screenshotId); setPreview({ ...value, ...(screenshot ? { screenshot } : {}) }); }}>{value.name}</button>)}</div>
        <span role="status" className="text-xs text-muted-foreground">{item.state === 'accepted' ? item.delivery ? labels.delivery[item.delivery] : labels.accepted : item.state === 'waiting' ? labels.queued : item.state === 'sending' ? labels.sending : labels.failed}</span>
        {item.state === 'failed' && <button type="button" className={BUTTON} disabled={disabled} onClick={() => void retry(item)}>{labels.retry}</button>}
        {(item.state === 'waiting' || item.state === 'stale') && <button type="button" className={BUTTON} onClick={() => { transport.uploads.delete(item.message.clientMsgId); setOutbox(current => current.filter(value => value !== item)); }}>{labels.removeQueued}</button>}
      </div>)}
      {hasMore && <button type="button" className={BUTTON} disabled={historyBusy} onClick={() => void refresh(true)}>{labels.more}</button>}
      {historyBusy && messages.length === 0 && <span role="status" className="text-xs text-muted-foreground">{labels.loading}</span>}
    </div>
    <div className="border-t border-border p-3">
      {error && <div role="alert" className="mb-2 text-sm text-destructive">{error === 'attachment' ? labels.invalid : error === 'message' ? labels.invalidMessage : error === 'stale' ? labels.stale : labels.error}</div>}
      {quote && <div className="mb-2 flex items-start gap-2 border-l-[3px] border-border pl-2 text-xs text-muted-foreground"><span className="line-clamp-3 flex-1 whitespace-pre-wrap">{quote.text}</span><button type="button" className={BUTTON} onClick={() => { setQuote(undefined); input.current?.focus(); }}>{labels.clearQuote}</button></div>}
      {preview && <AttachmentPreview value={preview} labels={labels} onClose={() => { setPreview(undefined); input.current?.focus(); }} />}
      <div className="mb-2 flex flex-wrap gap-2">{existingIds.map(id => <div key={id} className={PILL}>
        <button type="button" onClick={event => void openAttachment(id, event.currentTarget)}>{labels.attachment} {id}</button>
        <button type="button" className={BUTTON} aria-label={`${labels.remove} ${labels.attachment} ${id}`} onClick={() => setExistingIds(current => current.filter(value => value !== id))}>×</button>
      </div>)}{attachments.map(value => <div key={value.attachmentId} className={PILL}>
        <button type="button" className="min-w-0 truncate" aria-label={`${labels.preview} ${value.name}`} onClick={() => { const screenshot = attachments.find(candidate => candidate.attachmentId === value.screenshotId); setPreview({ ...value, ...(screenshot ? { screenshot } : {}) }); }}>{value.name}</button>
        <button type="button" className={BUTTON} aria-label={`${labels.remove} ${value.name}`} onClick={() => removeAttachment(value.attachmentId)}>×</button>
      </div>)}</div>
      <textarea ref={input} aria-label={labels.message} disabled={disabled} value={text} rows={3} className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" onChange={event => { setText(event.target.value); setHistoryAt(undefined); }} onKeyDown={event => {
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
      <div className="mt-2 flex items-center justify-between gap-2">
        <label className={BUTTON}>{labels.files}<input type="file" multiple aria-label={labels.files} accept="image/png,image/jpeg,text/plain,application/json,.md,.txt" className="sr-only" disabled={disabled} onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ''; void pickFiles(files); }} /></label>
        <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50" disabled={disabled || (text.trim() === '' && attachments.length === 0 && existingIds.length === 0)} onClick={submit}>{labels.send}</button>
      </div>
    </div>
  </section>;
}
