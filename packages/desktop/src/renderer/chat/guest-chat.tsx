/**
 * Обычный чат у владельца гостевой сессии с терминалом (`SessionChatView`, параметр `guest`). Отличие от обычной
 * сессии: всё набранное уходит только в гостевой журнал (`bridge.guest.request`, `chat.send` с `expectedPhase`), а не в
 * PTY — так у сообщения есть автор и гость его видит. Журнал и лента связаны по `id` раунда (`parseGuestTurn`).
 *
 * Очередь живёт вне вида и переживает смену вкладки. Отправка по одной; Retry идёт с прежним `clientMsgId`. Часть
 * переписки (`expectedPhase`) и границы раунда запоминаются при Send: не подтверждённое до их смены само не уходит.
 *
 * Host не восстанавливает ленту гостя в песочнице после перезапуска: законченный раунд, которого нет ни в ленте, ни в
 * архиве прежних разговоров, показывается строками из журнала (без инструментов — их взять неоткуда).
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
  /** Часть переписки и границы раунда на момент Send. */
  mark: string;
  /** Последняя строка журнала на тот момент: «доступ закрыт» после неё — сообщение чужое. */
  after: number;
  paths: readonly string[];
  /** Вложения, уже лежащие у Host (Send again). */
  attachmentIds: readonly string[];
  drafts?: Draft[];
  state: 'queued' | 'sending' | 'failed' | 'stale' | 'accepted';
  serverId?: string;
}
interface Context { bridge: ParleyBridge; ref: SessionRef; phase: GuestPhase | null; mark: string | null; after: number; writable: boolean }

const NO_QUEUE: readonly GuestItem[] = [];
const NO_ROWS: readonly GuestChatMessage[] = [];
const NO_ITEMS: readonly FeedItem[] = [];
/** Что держат загруженные прежние разговоры: раунды и самый старый из них там, где есть ещё не загруженное раньше. */
interface Archive { key: string; ids: ReadonlySet<string>; partial: readonly string[] }
const NO_ARCHIVE: Archive = { key: '[[],[]]', ids: new Set(), partial: [] };
/** Системная строка журнала, которой Host заканчивает общую часть. */
const ACCESS_ENDED = 'Guest access ended';
const accessEnded = (row: GuestChatMessage): boolean => row.author.kind === 'system' && row.text === ACCESS_ENDED;
const joinedName = (row: GuestChatMessage): string | null =>
  row.author.kind === 'system' && row.text.endsWith(' joined') && row.text.length > 7 ? row.text.slice(0, -7) : null;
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
    if (now?.writable !== true || now.mark !== item.mark) throw new Error('conversation changed');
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
    // Повторное открытие оставляет те же границы, а вкладка могла быть закрыта: закрытие видно только по журналу.
    for (let afterSeq = item.after; ;) {
      const page = await exchange(bridge, ref, { type: 'chat.history', afterSeq, limit: 100 });
      if (page.type !== 'chat.history') throw new Error('history response mismatch');
      if (page.messages.some(accessEnded)) {
        patch(key, item.id, { state: 'stale' });
        return;
      }
      if (!page.hasMore || page.nextSeq <= afterSeq) break;
      afterSeq = page.nextSeq;
    }
    check();
    const response = await exchange(bridge, ref, { type: 'chat.send', clientMsgId: item.id, text: item.text,
      attachmentIds: [...item.attachmentIds, ...drafts.map(draft => draft.attachmentId)] }, item.phase);
    if (response.type !== 'chat.ack' || response.clientMsgId !== item.id) throw new Error('send response mismatch');
    uploads.delete(item.id);
    patch(key, item.id, { state: 'accepted', serverId: response.id });
  } catch (error) {
    console.warn('[parley] guest chat.send', error);
    const mark = contexts.get(key)?.mark;
    patch(key, item.id, { state: mark != null && mark !== item.mark ? 'stale' : 'failed' });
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
function useJournal(bridge: ParleyBridge, ref: SessionRef, visible: boolean): { rows: readonly GuestChatMessage[]; loaded: boolean } {
  const key = refKey(ref);
  const cache = useMemo(() => ({ rows: new Map<string, GuestChatMessage>(), nextSeq: 0 }), [bridge, key]);
  const [snapshot, setSnapshot] = useState<{ cache: typeof cache; rows: readonly GuestChatMessage[] }>();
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
        if (!cancelled) {
          setSnapshot(previous => !changed && previous?.cache === cache ? previous
            : { cache, rows: [...cache.rows.values()].sort((left, right) => left.seq - right.seq) });
        }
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
  const loaded = snapshot?.cache === cache;
  return { rows: loaded ? snapshot.rows : NO_ROWS, loaded };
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

type ArchivePage = { items: readonly FeedItem[]; before: string | null; unavailable?: true; error?: true };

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
  /** Загруженные страницы прежних разговоров: их раунды из журнала не повторяются. */
  noteArchive(pages: readonly ArchivePage[]): void;
  retry(id: string): void;
  remove(id: string): void;
}

export function useGuestChat({ bridge, sessionRef, visible, live }: { bridge: ParleyBridge; sessionRef: SessionRef; visible: boolean; live: boolean }): GuestChat {
  const key = refKey(sessionRef);
  const { status, failed, acceptStatus } = useGuestStatus(bridge, sessionRef, visible, live);
  const sharedSeq = status?.sharedSeq;
  const closedSeq = status?.closedSeq;
  const phase = sharedSeq === undefined || closedSeq === undefined ? null : phaseOf(status);
  const mark = phase === null ? null : `${phase}:${sharedSeq}:${closedSeq}`;
  const feed = useFeed(sessionRef);
  const feedItems = feed?.items ?? NO_ITEMS;
  // Пока лента грузится, раунды из журнала не добавляются: иначе они мелькали бы и тут же заменялись.
  const feedLoaded = feed != null && feed.status !== 'loading';
  const { rows, loaded } = useJournal(bridge, sessionRef, visible);
  // Без журнала не с чем сверить «доступ закрыт»: до первой загрузки отправка ждёт.
  const writable = phase !== null && loaded && guestWritable(status, failed, live);
  const after = rows.at(-1)?.seq ?? 0;
  const [archived, setArchived] = useState(NO_ARCHIVE);
  const noteArchive = useCallback((pages: readonly ArchivePage[]): void => {
    const rounds = pages.map(page => page.items.flatMap(item => {
      const turn = item.kind === 'prompt' ? parseGuestTurn(item.text) : null;
      return turn === null ? [] : [turn.id];
    }));
    const ids = rounds.flat();
    const partial = pages.flatMap((page, index) => page.before === null || page.unavailable || page.error ? [] : rounds[index]!.slice(0, 1));
    const next = JSON.stringify([ids, partial]);
    setArchived(previous => previous.key === next ? previous : { key: next, ids: new Set(ids), partial });
  }, []);
  const queue = useQueue(state => state.byKey[key] ?? NO_QUEUE);

  useEffect(() => {
    contexts.set(key, { bridge, ref: sessionRef, phase, mark, after, writable });
    const outdated = (item: GuestItem): boolean => mark !== null && item.mark !== mark && (item.state === 'queued' || item.state === 'failed');
    if (queueOf(key).some(outdated)) update(key, items => items.map(item => outdated(item) ? { ...item, state: 'stale' } : item));
    pump(key);
  }, [key, bridge, phase, mark, after, writable, queue]);

  const enqueue = useCallback((text: string, paths: readonly string[], attachmentIds: readonly string[]): boolean => {
    const context = contexts.get(key);
    if (context?.writable !== true || context.phase === null || context.mark === null) {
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
    update(key, items => [...items, { id, text, phase: context.phase!, mark: context.mark!, after: context.after, paths, attachmentIds, state: 'queued' }]);
    return true;
  }, [key]);

  // Статус опрашивается каждые 1,5 с новым объектом: лента пересобирается только по настоящим входам, иначе каждый опрос
  // заново разбирал бы все промпты и строки FeedList.
  const view = useMemo(() => {
    // status знает границы только текущей общей части, прошлые видны по журналу: первый «joined» и последний «доступ
    // закрыт» перед ней. Замок — только там, где он наверняка верен: между этими краями могли писать после повторного
    // открытия, ещё до входа гостя, а ложное «только вам» хуже отсутствия пометки.
    const firstJoin = rows.find(row => joinedName(row) !== null)?.seq ?? Infinity;
    const lastEnd = Math.max(0, ...rows.filter(row => accessEnded(row) && (sharedSeq == null || row.seq < sharedSeq)).map(row => row.seq));
    const isPrivate = (seq: number): boolean => {
      if (sharedSeq != null && seq >= sharedSeq) return closedSeq != null && seq >= closedSeq;
      return seq < firstJoin || seq > lastEnd;
    };
    // Повтор подготовки в общей части опубликовал бы её текст и вложения.
    const canReuse = (seq: number): boolean => sharedSeq == null || closedSeq != null || seq >= sharedSeq;
    const attachmentsOf = (ids: readonly string[]): Pick<PromptGuest, 'attachments'> =>
      ids.length === 0 ? {} : { attachments: <JournalAttachments bridge={bridge} sessionRef={sessionRef} ids={ids} /> };

    const rowsById = new Map(rows.map(row => [row.id, row]));
    const human = rows.filter(row => row.author.kind === 'owner' || row.author.kind === 'guest');
    const turns = new Map(feedItems.flatMap(item => item.kind === 'prompt' ? [[item.id, parseGuestTurn(item.text)] as const] : []));
    const inFeed = new Set([...turns.values()].flatMap(turn => turn === null ? [] : [turn.id]));
    const elsewhere = (id: string): boolean => inFeed.has(id) || archived.ids.has(id);
    // Старше загруженной части прежнего разговора — значит, в ещё не загруженной: внизу такой раунд встал бы после новых.
    const horizon = Math.max(0, ...archived.partial.map(id => rowsById.get(id)?.seq ?? 0));

    // Законченные раунды, которых нет в ленте, встают из журнала на своё место по seq. Времени у строк журнала нет:
    // оно берётся у соседнего элемента ленты. Идёт ли ход, окно решает только по настоящей ленте (`ChatView`).
    const missing = feedLoaded ? human.filter(row => row.seq > horizon && !elsewhere(row.id) && !pendingDelivery(row.delivery)) : [];
    const repliesTo = (id: string): GuestChatMessage[] => rows.filter(reply => reply.author.kind === 'agent' && reply.replyTo === id);
    // Лента, обрезанная внутри раунда: промпт ушёл, ответ остался в её начале — из журнала нужен только вопрос над ним.
    const prompted = feedItems.findIndex(item => item.kind === 'prompt');
    const orphans = new Set(feedItems.slice(0, prompted < 0 ? undefined : prompted)
      .flatMap(item => item.kind === 'text' ? [item.text.trim()] : []));
    const firstInFeed = Math.min(...human.filter(row => inFeed.has(row.id)).map(row => row.seq));
    const cut = missing.findLast(row => row.seq < firstInFeed && repliesTo(row.id).some(reply => orphans.has(reply.text.trim())));
    const journal = new Map<string, GuestChatMessage>();
    const roundAt = new Map<string, number>();
    const merged: FeedItem[] = [];
    let taken = 0;
    let last = 0;
    const takeBefore = (seq: number, end?: number): void => {
      let count = 0;
      while (missing[taken + count] !== undefined && missing[taken + count]!.seq < seq) count++;
      for (let index = 0; index < count; index++) {
        const row = missing[taken++]!;
        last = end === undefined ? last + 2 : end - 2 * (count - index);
        const time = new Date(last).toISOString();
        const id = `guest-journal:${row.id}`;
        journal.set(id, row);
        roundAt.set(row.id, last);
        // Отменённое и отклонённое хода не открывало: `steered` — промпт без своего хода, свёртку соседних он не трогает.
        const unstarted = row.delivery === 'cancelled' || row.delivery === 'refused';
        merged.push({ id, at: time, kind: 'prompt', images: 0, text: row.text, ...(unstarted ? { steered: true as const } : {}) });
        if (row === cut || unstarted) continue;
        merged.push(...repliesTo(row.id).map((reply): FeedItem => ({ id: `guest-journal:${reply.id}`, at: time, kind: 'text', messageId: null, text: reply.text, streaming: false })),
          { id: `${id}:end`, at: time, kind: 'turn', durationMs: null, ...(row.delivery === 'interrupted' ? { interrupted: true } : {}) });
      }
    };
    if (cut !== undefined) takeBefore(cut.seq + 1, Date.parse(feedItems[0]!.at));
    for (const item of feedItems) {
      const turn = turns.get(item.id);
      const seq = turn == null ? undefined : rowsById.get(turn.id)?.seq;
      if (seq !== undefined) {
        takeBefore(seq, Date.parse(item.at));
        roundAt.set(turn!.id, Date.parse(item.at));
      }
      merged.push(item);
      last = Date.parse(item.at);
    }
    takeBefore(Infinity);

    const promptGuests = new Map<string, PromptGuest>();
    const historyItems: FeedItem[] = [];
    const items = merged.map((item): FeedItem => {
      if (item.kind !== 'prompt') return item;
      const fromJournal = journal.get(item.id);
      const turn = fromJournal ?? turns.get(item.id);
      if (turn == null) {
        // Набрано в терминале: гость этого не видит.
        promptGuests.set(item.id, { ...(phase === null ? {} : { private: true }),
          ...(writable && phase !== 'shared' ? { onSendAgain: () => { enqueue(item.text.trim(), [], []); } } : {}) });
        historyItems.push(item);
        return item;
      }
      const row = rowsById.get(turn.id);
      const own = row !== undefined && row.author.kind === 'owner' && canReuse(row.seq);
      const shown = { ...item, text: turn.text };
      // Имя автора — из журнала: его проверил Host. Роль известна и из самого раунда, пока строка журнала не пришла.
      promptGuests.set(item.id, { turn: true, authorKind: row?.author.kind ?? turn.author.kind,
        ...(row === undefined ? {} : { author: guestAuthorLabel(row.author), ...(phase === null ? {} : { private: isPrivate(row.seq) }) }),
        ...(fromJournal?.delivery === undefined || fromJournal.delivery === 'done' ? {} : { status: S.chat.guestJournal.delivery[fromJournal.delivery] }),
        ...attachmentsOf(row?.attachmentIds ?? turn.attachmentIds),
        ...(own && writable ? { onSendAgain: () => { enqueue(row.text, [], row.attachmentIds); } } : {}) });
      if (own) historyItems.push(shown);
      return shown;
    });

    const queued: QueuedPrompt[] = human
      .filter(row => !elsewhere(row.id) && pendingDelivery(row.delivery))
      .map(row => ({ id: row.id, text: row.text, state: 'queued',
        ...(row.delivery === undefined ? {} : { status: S.chat.guestJournal.delivery[row.delivery] }),
        guest: { turn: true, authorKind: row.author.kind, author: guestAuthorLabel(row.author), ...(phase === null ? {} : { private: isPrivate(row.seq) }), ...attachmentsOf(row.attachmentIds) } }));
    const outbox: OutboxPrompt[] = queue.filter(item => item.serverId === undefined || !rowsById.has(item.serverId)).map(item => ({
      id: item.id, text: item.text, failed: item.state === 'failed' || item.state === 'stale', flying: item.state === 'sending' || item.state === 'accepted', retrying: false,
      ...(item.state === 'stale' ? { reason: S.chat.guestJournal.stale } : {}),
      guest: { turn: true, ...(item.phase === 'shared' ? {} : { private: true }) },
    }));

    // Разделитель встаёт перед ближайшим следующим раундом, а если его нет — в конец.
    const rounds = human.filter(row => roundAt.has(row.id));
    const before = (seq: number): string => {
      const next = rounds.find(row => row.seq >= seq);
      return next === undefined ? '9999-12-31T00:00:00.000Z' : new Date(roundAt.get(next.id)! - 1).toISOString();
    };
    const events = rows.flatMap(row => {
      if (row.author.kind !== 'system') return [];
      const name = joinedName(row);
      const text = row.text === ACCESS_ENDED ? S.chat.guestJournal.ended : name === null ? null : S.chat.guestJournal.joined(name);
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
  }, [bridge, key, feedItems, feedLoaded, archived, rows, queue, sharedSeq, closedSeq, phase, writable, enqueue]);

  return {
    header: <GuestHeader sessionRef={sessionRef} status={status} failed={failed} writable={writable} structured={false} onStatusChange={acceptStatus} />,
    audience: !writable ? S.chat.guestJournal.paused : phase === 'shared' ? S.chat.guestJournal.visibleToGuest : S.chat.guestJournal.privateOnly,
    ...view,
    busy: queue.some(item => item.state === 'queued' || item.state === 'sending'),
    submit: (text, paths) => enqueue(text, paths, []),
    noteArchive,
    retry: id => { patch(key, id, { state: 'queued' }); },
    remove: id => remove(key, id),
  };
}
