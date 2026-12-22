import { useEffect, useRef, useState } from 'react';
import { GUEST_ATTACHMENT_MAX_BYTES, guestClientMessageSchema, type LinkAgentState, type LinkFeedItem, type LinkWaiting } from '@parley/protocol/remote';
import { createGuestAttachments, type GuestClientMessage, type GuestServerMessage } from '@parley/remote-client/guest';
import { ArrowUp, Ban, Bot, CircleHelp, CircleStop, Clock, Crown, Eye, FileText, Hourglass, LoaderCircle, Paperclip, UserRound, X } from 'lucide-react';
import { Button } from '../renderer/ui/button.js';
import { PortableMarkdown } from '../renderer/components/rooms/PortableMarkdown.js';
import type { GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import { TypingDots } from '../renderer/chat/GuestActivityRow.js';

type Item = Exclude<LinkFeedItem, { kind: 'gone' }>;
type Message = Extract<Item, { kind: 'message' }>;
interface Step { name: string; count: number; running: boolean; failed: boolean }
type Row = Message | Extract<Item, { kind: 'end' }> | { kind: 'tools'; n: number; steps: Step[] };
type Draft = GuestDraftAttachment & { attachmentId: string };
type Upload = Parameters<ReturnType<typeof createGuestAttachments>['upload']>[0];
interface Outgoing { message: Extract<GuestClientMessage, { type: 'chat.send' }>; files: Draft[] }

const COPY = {
  en: {
    conversation: 'Conversation', empty: 'No messages yet', you: 'You', owner: 'owner', agent: 'agent', thinking: 'Thinking', asks: 'The agent is waiting for the owner to decide', asleep: 'The agent is asleep, a message will wake it up',
    interrupted: 'The turn was stopped', failed: 'Agent error', cut: 'Text shortened', files: 'Files', tools: 'Agent activity', running: 'running', stepFailed: 'failed', copyCode: 'Copy code',
    queued: 'Queued', sending: 'Being delivered', unknown: 'Delivery unknown', refused: 'Refused', cancelled: 'Cancelled',
    feedFailed: 'Could not load the conversation, trying again', viewOnly: 'You can only watch', message: 'Message', send: 'Send', attach: 'Attach files', remove: 'Remove',
    outgoing: 'Sending…', offline: 'Will be sent when the connection is back', full: 'The queue is full, try again later', long: 'The message is too long (up to 16 KB)',
    file: 'You can attach PNG, JPEG, text or JSON files: up to 8 MB each, 16 at most', unsent: 'Could not send. Try again.',
  },
  ru: {
    conversation: 'Разговор', empty: 'Сообщений пока нет', you: 'Вы', owner: 'владелец', agent: 'агент', thinking: 'Думает', asks: 'Агент ждёт решения владельца', asleep: 'Агент спит, сообщение его разбудит',
    interrupted: 'Ход прерван', failed: 'Ошибка агента', cut: 'Текст сокращён', files: 'Файлов', tools: 'Действия агента', running: 'выполняется', stepFailed: 'ошибка', copyCode: 'Копировать код',
    queued: 'В очереди', sending: 'Передаётся', unknown: 'Доставка неизвестна', refused: 'Отклонено', cancelled: 'Отменено',
    feedFailed: 'Не получается загрузить разговор, пробуем снова', viewOnly: 'Вы можете только смотреть', message: 'Сообщение', send: 'Отправить', attach: 'Прикрепить файлы', remove: 'Убрать',
    outgoing: 'Отправляется…', offline: 'Отправим, когда связь вернётся', full: 'Очередь полна, попробуйте позже', long: 'Сообщение слишком длинное (до 16 КБ)',
    file: 'Можно приложить PNG, JPEG, текст или JSON: до 8 МБ каждый, не больше 16', unsent: 'Не получилось отправить. Попробуйте ещё раз.',
  },
} as const;
type Labels = (typeof COPY)[keyof typeof COPY];
const MIME = new Set(['image/png', 'image/jpeg', 'text/plain', 'application/json']);
const NO_DRAFTS: readonly GuestDraftAttachment[] = [];
const WAITING_ICON = { queued: Hourglass, sending: Clock, unknown: CircleHelp, refused: Ban, cancelled: Ban };
const ROLE_ICON = { owner: Crown, guest: UserRound, agent: Bot };
const BUBBLE = 'mb-3 flex w-fit min-w-0 max-w-[90%] flex-col gap-1 rounded-2xl border border-border px-3 py-2 text-sm [overflow-wrap:anywhere]';
const ROLE_BUBBLE = { owner: 'bg-accent-100', guest: 'bg-accent-2-100', agent: 'bg-card text-card-foreground' };
const NOTE = 'mb-3 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground';

function draft(value: GuestDraftAttachment): Draft {
  if (!MIME.has(value.mime) || value.data.byteLength === 0 || value.data.byteLength > GUEST_ATTACHMENT_MAX_BYTES) throw new Error('invalid attachment');
  return { ...value, attachmentId: value.attachmentId ?? crypto.randomUUID(), data: value.data.slice() };
}

/** Tools that follow each other make one line: a name once, with how many times it ran. */
function toRows(items: readonly Item[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (item.kind !== 'tool') { rows.push(item); continue; }
    let row = rows.at(-1);
    if (row?.kind !== 'tools') { row = { kind: 'tools', n: item.n, steps: [] }; rows.push(row); }
    let step = row.steps.find(value => value.name === item.name);
    if (!step) { step = { name: item.name, count: 0, running: false, failed: false }; row.steps.push(step); }
    step.count++;
    step.running ||= item.status === 'running';
    step.failed ||= item.status === 'failed';
  }
  return rows;
}

function ToolRow({ steps, live, labels }: { steps: Step[]; live: boolean; labels: Labels }): JSX.Element {
  return <div role="group" aria-label={labels.tools} aria-live="off" className="mb-3 flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
    {steps.map((step, index) => {
      const running = live && step.running;
      return <span key={step.name} data-step={running ? 'running' : step.failed ? 'failed' : 'done'} className={`inline-flex min-w-0 items-center gap-1 ${running ? 'font-medium text-foreground' : ''}`}>
        {index > 0 && <span aria-hidden="true">·</span>}
        {running && <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">{step.name}{step.count > 1 ? ` ×${step.count}` : ''}</span>
        {step.failed && !running && <X className="size-3 shrink-0 text-destructive" aria-hidden="true" />}
        {(running || step.failed) && <span className="sr-only">, {running ? labels.running : labels.stepFailed}</span>}
      </span>;
    })}
  </div>;
}

function MessageBubble({ message, labels }: { message: Message; labels: Labels }): JSX.Element {
  const { kind, name, self } = message.author;
  const Icon = ROLE_ICON[kind];
  const role = kind === 'owner' ? labels.owner : kind === 'agent' ? labels.agent : null;
  return <article data-author={kind} data-self={self} className={`${BUBBLE} ${ROLE_BUBBLE[kind]} ${self ? 'ml-auto rounded-br-sm' : 'mr-auto rounded-bl-sm'}`}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="font-medium">{self ? labels.you : name}</span>
      {role !== null && name.toLocaleLowerCase() !== role && name.toLocaleLowerCase() !== kind && <span>· {role}</span>}
      {message.streaming && <TypingDots />}
    </div>
    {kind === 'agent' ? <PortableMarkdown text={message.text} copyLabel={labels.copyCode} onCopy={value => { void navigator.clipboard?.writeText(value).catch(() => {}); }} />
      : <span className="whitespace-pre-wrap">{message.text}</span>}
    {message.cut && <span className="text-xs text-muted-foreground">{labels.cut}</span>}
    {message.files > 0 && <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><FileText className="size-3.5" aria-hidden="true" />{labels.files}: {message.files}</span>}
  </article>;
}

function WaitingBubble({ value, labels }: { value: LinkWaiting; labels: Labels }): JSX.Element {
  const Icon = WAITING_ICON[value.state];
  return <article data-waiting={value.state} data-self={value.self} className={`${BUBBLE} border-dashed border-muted-foreground/60 ${value.self ? 'ml-auto rounded-br-sm' : 'mr-auto rounded-bl-sm'}`}>
    <span className="text-xs font-medium text-muted-foreground">{value.self ? labels.you : value.name}</span>
    <span className="whitespace-pre-wrap">{value.text}</span>
    {value.cut && <span className="text-xs text-muted-foreground">{labels.cut}</span>}
    <span className="inline-flex items-center gap-1 self-end text-xs text-muted-foreground"><Icon className="size-3.5" aria-hidden="true" />{labels[value.state]}</span>
  </article>;
}

export interface LinkChatProps {
  exchange: (message: GuestClientMessage) => Promise<GuestServerMessage>;
  language: 'ru' | 'en';
  rights: 'write' | 'view';
  connected: boolean;
  /** Grows with each connection. */
  connectionId: number;
  visible?: boolean;
  draftAttachments?: readonly GuestDraftAttachment[];
  onDraftConsumed?: () => void;
}

export function LinkChat({ exchange, language, rights, connected, connectionId, visible = true, draftAttachments = NO_DRAFTS, onDraftConsumed }: LinkChatProps): JSX.Element {
  const labels = COPY[language];
  const [view, setView] = useState<{ items: Item[]; agent?: LinkAgentState; waiting: LinkWaiting[]; loaded: boolean }>({ items: [], waiting: [], loaded: false });
  const [feedFailed, setFeedFailed] = useState(false);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Draft[]>([]);
  const [sending, setSending] = useState<Outgoing | null>(null);
  const [error, setError] = useState<'full' | 'long' | 'file' | 'unsent' | null>(null);
  /** `rebuilding` — a new `epoch` is being read while the old conversation stays on the screen. */
  const cursor = useRef<{ epoch?: string; rev: number; items: Map<number, Item>; rebuilding: boolean }>({ rev: 0, items: new Map(), rebuilding: false });
  const busy = useRef(false);
  const wake = useRef<() => void>(() => {});
  const inFlight = useRef(false);
  /** One id for one draft until Host takes it, so a repeat cannot make a second message. */
  const draftId = useRef<string>();
  const consumed = useRef(new WeakSet<readonly GuestDraftAttachment[]>());
  const feed = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);

  /** One request of the feed; `true` — Host has more to give right away. */
  async function pull(): Promise<boolean> {
    const { epoch, rev } = cursor.current;
    const reply = await exchange({ type: 'link.feed', ...(epoch === undefined ? {} : { epoch }), after: rev });
    if (reply.type !== 'link.feed') { setFeedFailed(true); return false; }
    let current = cursor.current;
    if (reply.epoch !== current.epoch) current = cursor.current = { epoch: reply.epoch, rev: 0, items: new Map(), rebuilding: current.rebuilding || current.items.size > 0 };
    for (const item of reply.items) {
      if (item.kind === 'gone') current.items.delete(item.n);
      else current.items.set(item.n, item);
    }
    const advanced = reply.rev > current.rev;
    current.rev = reply.rev;
    if (!reply.more) current.rebuilding = false;
    const items = current.rebuilding ? null : [...current.items.values()].sort((left, right) => left.n - right.n);
    busy.current = reply.agent === 'working' || reply.waiting.some(value => value.state === 'queued' || value.state === 'sending');
    setView(previous => ({ items: items ?? previous.items, agent: reply.agent, waiting: reply.waiting, loaded: true }));
    setFeedFailed(false);
    return reply.more && advanced;
  }

  useEffect(() => {
    if (!connected) return;
    let stopped = false;
    let running = false;
    let again = false;
    let timer: number | undefined;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (running) { again = true; return; }
      running = true;
      window.clearTimeout(timer);
      // A broken connection ends this loop: the adapter reconnects and the effect starts it again.
      try { while (await pull() && !stopped); } catch { running = false; return; }
      running = false;
      if (stopped) return;
      timer = window.setTimeout(() => void tick(), again ? 0 : document.hidden ? 15000 : busy.current ? 1000 : 3000);
      again = false;
    };
    wake.current = () => void tick();
    const onVisibility = () => void tick();
    document.addEventListener('visibilitychange', onVisibility);
    void tick();
    return () => { stopped = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); wake.current = () => {}; };
  }, [exchange, connected, connectionId]);

  useEffect(() => {
    if (!sending) return;
    // The text stays in the field: it can be sent when the rights come back.
    if (rights !== 'write') { setSending(null); return; }
    if (!connected || inFlight.current) return;
    inFlight.current = true;
    let broken = false;
    const request = (message: GuestClientMessage) => exchange(message).catch(reason => { broken = true; throw reason; });
    void (async () => {
      try {
        const files = createGuestAttachments(request);
        // A picture has to be there before the text that refers to it.
        for (const file of [...sending.files].sort((left, right) => Number(left.screenshotId !== undefined) - Number(right.screenshotId !== undefined))) await files.upload(file as Upload);
        const reply = await request(sending.message);
        if (reply.type === 'chat.ack') {
          draftId.current = undefined;
          setText('');
          setAttachments(current => current.filter(value => !sending.files.includes(value)));
          wake.current();
        } else if (reply.type === 'chat.rejected') setError('full');
        else if (reply.type !== 'guest.error' || reply.code !== 'view_only') setError('unsent');
        setSending(null);
      } catch {
        // A broken connection keeps the message: it goes again with the same id once the link is back.
        if (!broken) { setError('unsent'); setSending(null); }
      } finally { inFlight.current = false; }
    })();
  }, [exchange, sending, connected, connectionId, rights]);

  const changeDraft = (): void => { draftId.current = undefined; setError(null); };
  const addAttachments = (incoming: Draft[]): void => {
    changeDraft();
    setAttachments(current => [...current, ...incoming]);
  };
  useEffect(() => {
    if (draftAttachments.length === 0 || consumed.current.has(draftAttachments)) return;
    consumed.current.add(draftAttachments);
    try { addAttachments(draftAttachments.map(draft)); }
    catch { setError('file'); }
    onDraftConsumed?.();
  }, [draftAttachments]);

  const pickFiles = async (files: File[]): Promise<void> => {
    if (sending || rights !== 'write') return;
    try {
      addAttachments(await Promise.all(files.map(async file => {
        const mime = file.type || (/\.(md|txt)$/i.test(file.name) ? 'text/plain' : /\.json$/i.test(file.name) ? 'application/json' : '');
        return draft({ name: file.name, mime, data: new Uint8Array(await file.arrayBuffer()) });
      })));
    } catch { setError('file'); }
  };
  const removeAttachment = (value: Draft): void => {
    changeDraft();
    // A screenshot and the note about it go together.
    setAttachments(current => current.filter(item => item !== value && item.attachmentId !== value.screenshotId && item.screenshotId !== value.attachmentId));
  };
  const empty = text.trim() === '' && attachments.length === 0;
  const submit = (): void => {
    if (!connected || sending || empty) return;
    if (attachments.length > 16) { setError('file'); return; }
    const message = guestClientMessageSchema.safeParse({ type: 'chat.send', clientMsgId: draftId.current ??= crypto.randomUUID(), text, attachmentIds: attachments.map(value => value.attachmentId) });
    if (!message.success || message.data.type !== 'chat.send') { setError('long'); return; }
    setError(null);
    atBottom.current = true;
    setSending({ message: message.data, files: attachments });
  };

  useEffect(() => {
    if (visible && atBottom.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [view, visible]);

  const rows = toRows(view.items);
  // Without a connection nothing on the screen may claim that it goes on right now.
  const live = connected && (view.agent === 'working' || view.agent === 'waiting');
  const acting = view.items.some(item => (item.kind === 'message' && item.streaming) || (item.kind === 'tool' && item.status === 'running'));

  return <section aria-label={labels.conversation} className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground" onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    void pickFiles([...event.dataTransfer.files]);
  }}>
    <div ref={feed} role="log" aria-label={labels.conversation} aria-live="polite" className="min-h-0 flex-1 overflow-y-auto px-3 py-3" onScroll={() => {
      const node = feed.current;
      if (node) atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    }}>
      {view.loaded && rows.length === 0 && view.waiting.length === 0 && <p className={NOTE}>{labels.empty}</p>}
      {rows.map(row => row.kind === 'message' ? <MessageBubble key={row.n} message={row} labels={labels} />
        : row.kind === 'tools' ? <ToolRow key={row.n} steps={row.steps} live={live} labels={labels} />
          : <p key={row.n} data-end={row.outcome} className={NOTE}><CircleStop className="size-3.5" aria-hidden="true" />{row.outcome === 'interrupted' ? labels.interrupted : labels.failed}</p>)}
      {live && view.agent === 'working' && !acting && <p className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground"><Bot className="size-3.5" aria-hidden="true" />{labels.thinking}<TypingDots /></p>}
      {view.waiting.map(value => <WaitingBubble key={value.id} value={value} labels={labels} />)}
      {view.agent === 'waiting' && <p role="status" className={`${NOTE} rounded-md border border-border bg-muted px-3 py-2`}><Hourglass className="size-3.5 shrink-0" aria-hidden="true" />{labels.asks}</p>}
      {view.agent === 'stopped' && rights === 'write' && <p role="status" className={NOTE}>{labels.asleep}</p>}
      {feedFailed && <p role="status" className={NOTE}>{labels.feedFailed}</p>}
    </div>
    {rights === 'view' ? <p role="status" className="flex shrink-0 items-center justify-center gap-1.5 border-t border-border p-4 text-sm text-muted-foreground"><Eye className="size-4" aria-hidden="true" />{labels.viewOnly}</p>
      : <div className="shrink-0 border-t border-border p-3">
        {error && <p role="alert" className="mb-2 text-sm text-destructive">{labels[error]}</p>}
        {sending && <p role="status" className="mb-2 text-xs text-muted-foreground">{connected ? labels.outgoing : labels.offline}</p>}
        {attachments.length > 0 && <div className="mb-2 flex max-h-24 flex-wrap gap-2 overflow-y-auto">{attachments.map(value => <span key={value.attachmentId} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
          <FileText className="size-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 truncate">{value.name}</span>
          <Button type="button" size="icon-xs" variant="ghost" aria-label={`${labels.remove} ${value.name}`} title={`${labels.remove} ${value.name}`} disabled={sending !== null} onClick={() => removeAttachment(value)}><X className="size-3" aria-hidden="true" /></Button>
        </span>)}</div>}
        <div className="flex items-end gap-2">
          <Button type="button" variant="outline" aria-label={labels.attach} title={labels.attach} disabled={sending !== null} className="size-[38px] shrink-0 rounded-full px-0" onClick={() => fileInput.current?.click()}><Paperclip className="size-4" aria-hidden="true" /></Button>
          <input ref={fileInput} type="file" multiple data-testid="link-files" accept="image/png,image/jpeg,text/plain,application/json,.md,.txt" hidden tabIndex={-1} onChange={event => {
            const files = [...(event.target.files ?? [])];
            event.target.value = '';
            void pickFiles(files);
          }} />
          {/* 16px on a phone: a smaller field makes iOS zoom the page on focus. */}
          <textarea aria-label={labels.message} placeholder={labels.message} value={text} rows={1} readOnly={sending !== null} className="box-border max-h-[180px] min-h-[38px] min-w-0 flex-1 resize-none overflow-y-auto rounded-[19px] border border-input bg-transparent px-4 py-2 text-base leading-5 caret-ring [field-sizing:content] [overflow-wrap:anywhere] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-offset-0 read-only:opacity-60 min-[800px]:text-sm"
            onChange={event => { changeDraft(); setText(event.target.value); }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); }
            }}
            onPaste={event => {
              const files = [...event.clipboardData.files];
              if (files.length) { event.preventDefault(); void pickFiles(files); }
            }} />
          <Button type="button" aria-label={labels.send} title={labels.send} className="size-[38px] shrink-0 rounded-full px-0" disabled={!connected || sending !== null || empty} onClick={submit}><ArrowUp className="size-4" aria-hidden="true" /></Button>
        </div>
      </div>}
  </section>;
}
