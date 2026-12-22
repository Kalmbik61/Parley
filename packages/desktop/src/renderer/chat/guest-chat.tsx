/**
 * Обычный чат у владельца гостевой сессии с терминалом (`SessionChatView`, параметр `guest`). Отличие от обычной
 * сессии: всё набранное уходит только в гостевой журнал (`bridge.guest.request`, `chat.send` с `expectedPhase`), а не в
 * PTY — так у сообщения есть автор и гость его видит. Журнал и лента связаны по `id` раунда (`parseGuestTurn`).
 *
 * Очередь живёт вне вида и переживает смену вкладки. Отправка по одной; Retry идёт с прежним `clientMsgId`. Часть
 * переписки (`expectedPhase`) запоминается при Send: не подтверждённое до её смены само не уходит.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { create } from 'zustand';
import type { FeedItem } from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import {
  GUEST_ATTACHMENT_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema, parseGuestTurn,
  type GuestChatMessage, type GuestClientMessage, type GuestServerMessage,
} from '@parley/protocol/remote';
import { createGuestAttachments } from '@parley/remote-client/guest';
import { FileText } from 'lucide-react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../lib/tree-order.js';
import type { SwitchDivider } from './feed-model.js';
import type { OutboxPrompt, QueuedPrompt } from './FeedList.js';
import type { ArchivedPrompt } from './HistoryRows.js';
import type { GuestDraftAttachment } from './GuestConversation.js';
import { contextDrafts, GuestHeader, guestAuthorLabel, guestWritable, phaseOf, useGuestStatus, type GuestPhase } from './guest-owner.js';
import type { PromptGuest } from './items/PromptItem.js';
import { useChatUiStore } from './ui-store.js';
import { useFeed } from './use-feed.js';

type Draft = GuestDraftAttachment & { attachmentId: string };
interface GuestItem {
  /** `clientMsgId`: один на все попытки. */
  id: string;
  text: string;
  phase: GuestPhase;
  paths: readonly string[];
  /** Вложения, уже лежащие у Host (Send again). */
  attachmentIds: readonly string[];
  drafts?: Draft[];
  state: 'queued' | 'sending' | 'failed' | 'stale' | 'accepted';
  serverId?: string;
}
interface Context { bridge: ParleyBridge; ref: SessionRef; phase: GuestPhase | null; writable: boolean }

const NO_QUEUE: readonly GuestItem[] = [];
const NO_ROWS: readonly GuestChatMessage[] = [];
const NO_ITEMS: readonly FeedItem[] = [];
const useQueue = create<{ byKey: Record<string, readonly GuestItem[]> }>(() => ({ byKey: {} }));
const contexts = new Map<string, Context>();
const running = new Set<string>();
const uploads = new Map<string, ReturnType<typeof createGuestAttachments>>();

export function resetGuestChatForTests(): void {
  useQueue.setState({ byKey: {} });
  contexts.clear();
  running.clear();
  uploads.clear();
}

const queueOf = (key: string): readonly GuestItem[] => useQueue.getState().byKey[key] ?? NO_QUEUE;
function update(key: string, next: (items: readonly GuestItem[]) => readonly GuestItem[]): void {
  useQueue.setState(state => ({ byKey: { ...state.byKey, [key]: next(state.byKey[key] ?? NO_QUEUE) } }));
}
const patch = (key: string, id: string, value: Partial<GuestItem>): void =>
  update(key, items => items.map(item => item.id === id ? { ...item, ...value } : item));
function remove(key: string, id: string): void {
  uploads.delete(id);
  update(key, items => items.filter(item => item.id !== id));
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain', md: 'text/plain', json: 'application/json' };

/** Пути поля ввода → байты: файл-контекст браузера вместе со снимком, прочие файлы — как есть. */
async function loadDrafts(bridge: ParleyBridge, ref: SessionRef, paths: readonly string[]): Promise<Draft[]> {
  const drafts: Draft[] = [];
  for (const path of paths) {
    const name = path.slice(path.search(/[^\\/]*$/));
    const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
    if (extension === 'md') {
      const context = await contextDrafts(bridge, path).catch(() => null);
      if (context !== null) {
        drafts.push(...context as Draft[]);
        continue;
      }
    }
    const mime = MIME[extension];
    if (mime === undefined) throw new Error('unsupported attachment');
    const [located] = await bridge.files.locate(workKey(ref.projectPath, ref.workId), [path], { external: true });
    if (!located) throw new Error('attachment is gone');
    const data = await bridge.files.readBytes(located.root, located.relPath, GUEST_ATTACHMENT_MAX_BYTES);
    if (data.byteLength === 0) throw new Error('empty attachment');
    drafts.push({ name, mime, data, attachmentId: crypto.randomUUID() });
  }
  // PNG должен уже существовать к моменту проверки Markdown со screenshotId.
  return drafts.sort((left, right) => Number(left.screenshotId !== undefined) - Number(right.screenshotId !== undefined));
}

async function exchange(bridge: ParleyBridge, ref: SessionRef, message: GuestClientMessage, expectedPhase?: GuestPhase): Promise<GuestServerMessage> {
  return guestServerMessageSchema.parse(await bridge.guest.request({ ref, message: guestClientMessageSchema.parse(message),
    ...(expectedPhase === undefined ? {} : { expectedPhase }) }));
}

async function send(key: string, item: GuestItem, { bridge, ref }: Context): Promise<void> {
  const check = (): void => {
    const now = contexts.get(key);
    if (now?.writable !== true || now.phase !== item.phase) throw new Error('conversation changed');
  };
  try {
    let drafts = item.drafts;
    if (drafts === undefined) {
      try {
        drafts = await loadDrafts(bridge, ref, item.paths);
      } catch (error) {
        console.warn('[parley] guest attachment', error);
        // Ничего не ушло: набранное возвращается в поле.
        const ui = useChatUiStore.getState();
        ui.setDraft(key, [item.text, ui.drafts[key] ?? ''].filter(Boolean).join('\n'));
        ui.setAttachments(key, [...new Set([...item.paths, ...(ui.attachments[key] ?? [])])]);
        remove(key, item.id);
        toast.error(S.chat.guestJournal.badAttachment);
        return;
      }
      patch(key, item.id, { drafts });
    }
    let files = uploads.get(item.id);
    if (files === undefined) {
      files = createGuestAttachments(message => exchange(bridge, ref, message));
      uploads.set(item.id, files);
    }
    for (const draft of drafts) {
      check();
      await files.upload(draft as Parameters<typeof files.upload>[0]);
    }
    check();
    const response = await exchange(bridge, ref, { type: 'chat.send', clientMsgId: item.id, text: item.text,
      attachmentIds: [...item.attachmentIds, ...drafts.map(draft => draft.attachmentId)] }, item.phase);
    if (response.type !== 'chat.ack' || response.clientMsgId !== item.id) throw new Error('send response mismatch');
    uploads.delete(item.id);
    patch(key, item.id, { state: 'accepted', serverId: response.id });
  } catch (error) {
    console.warn('[parley] guest chat.send', error);
    const phase = contexts.get(key)?.phase;
    patch(key, item.id, { state: phase != null && phase !== item.phase ? 'stale' : 'failed' });
  }
}

/** Следующее сообщение очереди; не ушедшее держит следующие за ним, чужой фазы — нет. */
function pump(key: string): void {
  const context = contexts.get(key);
  if (running.has(key) || context?.writable !== true) return;
  const item = queueOf(key).find(entry => entry.state !== 'accepted' && entry.state !== 'stale');
  if (item?.state !== 'queued') return;
  running.add(key);
  patch(key, item.id, { state: 'sending' });
  void send(key, item, context).finally(() => {
    running.delete(key);
    pump(key);
  });
}

const pendingDelivery = (value: GuestChatMessage['delivery']): boolean => value === 'queued' || value === 'sending' || value === 'submitted' || value === 'unknown';

/** Гостевой журнал опросом: новые строки и те, чья доставка ещё не окончательна. */
function useJournal(bridge: ParleyBridge, ref: SessionRef, visible: boolean): readonly GuestChatMessage[] {
  const key = refKey(ref);
  const cache = useMemo(() => ({ rows: new Map<string, GuestChatMessage>(), nextSeq: 0 }), [bridge, key]);
  const [rows, setRows] = useState(NO_ROWS);
  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      try {
        const pending = [...cache.rows.values()].filter(row => pendingDelivery(row.delivery)).map(row => row.seq - 1);
        let afterSeq = Math.min(cache.nextSeq, ...pending);
        let changed = false;
        for (;;) {
          const page = await exchange(bridge, ref, { type: 'chat.history', afterSeq, limit: 100 });
          if (cancelled || page.type !== 'chat.history') break;
          for (const row of page.messages) {
            if (JSON.stringify(cache.rows.get(row.id)) !== JSON.stringify(row)) changed = true;
            cache.rows.set(row.id, row);
          }
          cache.nextSeq = Math.max(cache.nextSeq, page.nextSeq);
          if (!page.hasMore || page.nextSeq <= afterSeq) break;
          afterSeq = page.nextSeq;
        }
        if (!cancelled && changed) setRows([...cache.rows.values()].sort((left, right) => left.seq - right.seq));
        // Принятое, уже попавшее в журнал, дальше показывает журнал.
        if (queueOf(key).some(item => item.serverId !== undefined && cache.rows.has(item.serverId))) {
          update(key, items => items.filter(item => item.serverId === undefined || !cache.rows.has(item.serverId)));
        }
      } catch (error) {
        console.warn('[parley] guest chat.history', error);
      }
      if (cancelled) return;
      const busy = queueOf(key).length > 0 || [...cache.rows.values()].some(row => pendingDelivery(row.delivery));
      timer = setTimeout(() => { void load(); }, busy ? 750 : 2000);
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [bridge, cache, key, visible]);
  return rows;
}

/** Вложения сообщения журнала: по клику — картинка или начало текста, байты берутся у Host. */
function JournalAttachments({ bridge, sessionRef, ids }: { bridge: ParleyBridge; sessionRef: SessionRef; ids: readonly string[] }): JSX.Element {
  const [open, setOpen] = useState<{ id: string; node: ReactNode }>();
  const show = async (id: string): Promise<void> => {
    if (open?.id === id) return setOpen(undefined);
    try {
      const value = await createGuestAttachments(message => exchange(bridge, sessionRef, message)).get(id);
      const data = value.data.slice();
      setOpen({ id, node: value.mime.startsWith('image/')
        ? <img src={URL.createObjectURL(new Blob([data.buffer], { type: value.mime }))} alt={S.chat.guestJournal.attachment} onLoad={event => URL.revokeObjectURL(event.currentTarget.src)} className="max-h-64 max-w-full object-contain" />
        : <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{new TextDecoder().decode(data.subarray(0, 16384))}</pre> });
    } catch (error) {
      console.warn('[parley] guest attachment.get', error);
      toast.error(S.chat.guestJournal.attachmentFailed);
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap gap-1">
        {ids.map((id, index) => (
          <button type="button" key={id} aria-expanded={open?.id === id} onClick={() => void show(id)} className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground">
            <FileText className="size-3.5 shrink-0" aria-hidden="true" />{`${S.chat.guestJournal.attachment} ${index + 1}`}
          </button>
        ))}
      </div>
      {open?.node}
    </div>
  );
}

export interface GuestChat {
  header: ReactNode;
  /** Кому уйдёт набранное — видно у поля ввода всегда. */
  audience: string;
  /** Лента: у раунда гостевого чата вместо JSON — его текст. */
  items: readonly FeedItem[];
  promptGuests: ReadonlyMap<string, PromptGuest>;
  /** Сообщения журнала, которых ещё нет в ленте. */
  queued: readonly QueuedPrompt[];
  /** Ещё не принятые Host. */
  outbox: readonly OutboxPrompt[];
  dividers: readonly SwitchDivider[];
  /** Раунд в прежнем разговоре (архив): текст и подписи вместо JSON; `null` — обычный промпт. */
  archivedPrompt: ArchivedPrompt;
  /** Свои прошлые сообщения для ↑ в поле ввода. */
  historyItems: readonly FeedItem[];
  historyPending: readonly string[];
  busy: boolean;
  /** `false` — не принято: поле и вложения остаются как есть. */
  submit(text: string, paths: readonly string[]): boolean;
  retry(id: string): void;
  remove(id: string): void;
}

export function useGuestChat({ bridge, sessionRef, visible, live }: { bridge: ParleyBridge; sessionRef: SessionRef; visible: boolean; live: boolean }): GuestChat {
  const key = refKey(sessionRef);
  const { status, failed, acceptStatus } = useGuestStatus(bridge, sessionRef, visible, live);
  const sharedSeq = status?.sharedSeq;
  const closedSeq = status?.closedSeq;
  const phase = sharedSeq === undefined || closedSeq === undefined ? null : phaseOf(status);
  const writable = phase !== null && guestWritable(status, failed, live);
  const feed = useFeed(sessionRef);
  const feedItems = feed?.items ?? NO_ITEMS;
  const rows = useJournal(bridge, sessionRef, visible);
  const queue = useQueue(state => state.byKey[key] ?? NO_QUEUE);

  useEffect(() => {
    contexts.set(key, { bridge, ref: sessionRef, phase, writable });
    if (phase !== null && queueOf(key).some(item => item.phase !== phase && (item.state === 'queued' || item.state === 'failed'))) {
      update(key, items => items.map(item => item.phase !== phase && (item.state === 'queued' || item.state === 'failed') ? { ...item, state: 'stale' } : item));
    }
    pump(key);
  }, [key, bridge, phase, writable, queue]);

  const enqueue = useCallback((text: string, paths: readonly string[], attachmentIds: readonly string[]): boolean => {
    const context = contexts.get(key);
    if (context?.writable !== true || context.phase === null) {
      toast.error(S.chat.guestJournal.paused);
      return false;
    }
    const id = crypto.randomUUID();
    const count = attachmentIds.length + paths.length;
    if (!guestClientMessageSchema.safeParse({ type: 'chat.send', clientMsgId: id, text,
      attachmentIds: Array.from({ length: count }, () => crypto.randomUUID()) }).success) {
      toast.error(S.chat.guestJournal.invalidMessage);
      return false;
    }
    update(key, items => [...items, { id, text, phase: context.phase!, paths, attachmentIds, state: 'queued' }]);
    return true;
  }, [key]);

  // Статус опрашивается каждые 1,5 с новым объектом: лента пересобирается только по настоящим входам, иначе каждый опрос
  // заново разбирал бы все промпты и строки FeedList.
  const view = useMemo(() => {
    // Общая часть — [sharedSeq, closedSeq); без номера в журнале сообщение видит только владелец.
    const isPrivate = (seq: number | undefined): boolean =>
      seq === undefined || sharedSeq == null || seq < sharedSeq || (closedSeq != null && seq >= closedSeq);
    // Повтор подготовки в общей части опубликовал бы её текст и вложения.
    const canReuse = (seq: number): boolean => sharedSeq == null || closedSeq != null || seq >= sharedSeq;
    const attachmentsOf = (ids: readonly string[]): Pick<PromptGuest, 'attachments'> =>
      ids.length === 0 ? {} : { attachments: <JournalAttachments bridge={bridge} sessionRef={sessionRef} ids={ids} /> };

    const rowsById = new Map(rows.map(row => [row.id, row]));
    const promptGuests = new Map<string, PromptGuest>();
    const inFeed = new Map<string, string>();
    const historyItems: FeedItem[] = [];
    const items = feedItems.map((item): FeedItem => {
      if (item.kind !== 'prompt') return item;
      const turn = parseGuestTurn(item.text);
      if (turn === null) {
        // Набрано в терминале: гость этого не видит.
        promptGuests.set(item.id, { ...(phase === null ? {} : { private: true }),
          ...(writable && phase !== 'shared' ? { onSendAgain: () => { enqueue(item.text.trim(), [], []); } } : {}) });
        historyItems.push(item);
        return item;
      }
      inFeed.set(turn.id, item.at);
      const row = rowsById.get(turn.id);
      const own = row !== undefined && row.author.kind === 'owner' && canReuse(row.seq);
      const shown = { ...item, text: turn.text };
      // Имя автора — из журнала: его проверил Host. Роль известна и из самого раунда, пока строка журнала не пришла.
      promptGuests.set(item.id, { turn: true, authorKind: row?.author.kind ?? turn.author.kind,
        ...(row === undefined ? {} : { author: guestAuthorLabel(row.author), ...(phase === null ? {} : { private: isPrivate(row.seq) }) }),
        ...attachmentsOf(row?.attachmentIds ?? turn.attachmentIds),
        ...(own && writable ? { onSendAgain: () => { enqueue(row.text, [], row.attachmentIds); } } : {}) });
      if (own) historyItems.push(shown);
      return shown;
    });

    const human = rows.filter(row => row.author.kind === 'owner' || row.author.kind === 'guest');
    const lastInFeed = Math.max(0, ...human.filter(row => inFeed.has(row.id)).map(row => row.seq));
    const queued: QueuedPrompt[] = human
      .filter(row => !inFeed.has(row.id) && (pendingDelivery(row.delivery) || (row.seq > lastInFeed && row.delivery !== undefined && row.delivery !== 'done')))
      .map(row => ({ id: row.id, text: row.text, state: 'queued',
        ...(row.delivery === undefined ? {} : { status: S.chat.guestJournal.delivery[row.delivery] }),
        guest: { turn: true, authorKind: row.author.kind, author: guestAuthorLabel(row.author), ...(phase === null ? {} : { private: isPrivate(row.seq) }), ...attachmentsOf(row.attachmentIds) } }));
    const outbox: OutboxPrompt[] = queue.filter(item => item.serverId === undefined || !rowsById.has(item.serverId)).map(item => ({
      id: item.id, text: item.text, failed: item.state === 'failed' || item.state === 'stale', flying: item.state === 'sending' || item.state === 'accepted', retrying: false,
      ...(item.state === 'stale' ? { reason: S.chat.guestJournal.stale } : {}),
      guest: { turn: true, ...(item.phase === 'shared' ? {} : { private: true }) },
    }));

    // Времени у строк журнала нет: разделитель встаёт перед ближайшим следующим раундом, а если его нет — в конец.
    const rounds = rows.filter(row => inFeed.has(row.id));
    const before = (seq: number): string => {
      const next = rounds.find(row => row.seq >= seq);
      return next === undefined ? '9999-12-31T00:00:00.000Z' : new Date(Date.parse(inFeed.get(next.id)!) - 1).toISOString();
    };
    const events = rows.flatMap(row => {
      if (row.author.kind !== 'system') return [];
      const text = row.text === 'Guest access ended' ? S.chat.guestJournal.ended
        : row.text.endsWith(' joined') && row.text.length > 7 ? S.chat.guestJournal.joined(row.text.slice(0, -7)) : null;
      return text === null ? [] : [{ seq: row.seq, id: row.id, text }];
    });
    if (sharedSeq != null) events.push({ seq: sharedSeq - 0.5, id: 'shared-start', text: S.chat.guestJournal.started });
    const dividers = events.sort((left, right) => left.seq - right.seq).map(event => ({ id: `guest:${event.id}`, at: before(event.seq), text: event.text }));

    const archivedPrompt = (text: string): { text: string; guest: PromptGuest } | null => {
      const turn = parseGuestTurn(text);
      if (turn === null) return null;
      const row = rowsById.get(turn.id);
      return { text: turn.text, guest: { turn: true, authorKind: row?.author.kind ?? turn.author.kind,
        ...(row === undefined ? {} : { author: guestAuthorLabel(row.author), ...(phase === null ? {} : { private: isPrivate(row.seq) }) }),
        ...attachmentsOf(row?.attachmentIds ?? turn.attachmentIds) } };
    };
    return { items, promptGuests, queued, outbox, dividers, historyItems, historyPending: queue.map(item => item.text), archivedPrompt };
  }, [bridge, key, feedItems, rows, queue, sharedSeq, closedSeq, phase, writable, enqueue]);

  return {
    header: <GuestHeader sessionRef={sessionRef} status={status} failed={failed} writable={writable} structured={false} onStatusChange={acceptStatus} />,
    audience: !writable ? S.chat.guestJournal.paused : phase === 'shared' ? S.chat.guestJournal.visibleToGuest : S.chat.guestJournal.privateOnly,
    ...view,
    busy: queue.some(item => item.state === 'queued' || item.state === 'sending'),
    submit: (text, paths) => enqueue(text, paths, []),
    retry: id => { patch(key, id, { state: 'queued' }); },
    remove: id => remove(key, id),
  };
}
