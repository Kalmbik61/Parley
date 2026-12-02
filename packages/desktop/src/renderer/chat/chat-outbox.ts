/**
 * Очередь отправки Chat (спека 2026-10-16, 4.3) поверх `lib/outbox.ts`: ключ — `refKey` сессии, элемент — уже
 * собранный текст промпта. Попытка — `pty.send` с Enter (`sendToAgent`).
 *
 * Пока у живой сессии идёт ход, сообщение держит окно (затвор `ready`), а не очередь CLI: из очереди CLI его не
 * забрать (нет ×), а после Stop (Esc) Claude Code не отправляет её, а перекладывает в поле ввода — промпт не приходит,
 * серый «Queued» висел бы вечно. Окно отдаёт сообщение, когда ход закрылся (сам или по Stop). «Send now»
 * (`payload.now`) отдаёт сразу, как раньше: агент может подобрать его посреди хода, и отменить его уже нельзя.
 * После успешной отправки серый элемент ждёт промпта или завершения хода (`ui-store.ts`, тот же `id`).
 * Лента приходит хуком, независимо от ответа на отправку, поэтому сразу
 * после отправки без хода затвор ждёт промпт отправленного (не дольше `CHAT_AWAIT_PROMPT_MS`) — иначе следующее
 * сообщение прыгнуло бы в очередь CLI: слэш-команда, у которой промпта не будет, задерживает следующее не более чем
 * на эту паузу. Пока ленты нет или она ещё не готова (вкладку Chat закрыли, снимок грузится), о ходе судим по
 * активности сессии (`working` без `heldByBackground`).
 *
 * Так же затвор держит сообщение, пока сжатие контекста ждёт или идёт (`metrics.compaction`, спека 2026-10-15, 5.4):
 * слэш-команда `/compact` хода в ленте не открывает, а хост держит сессию замком, и `pty.send` отказал бы `blocked` —
 * сообщение висело бы «Sending…» без «Send now» и ×. Сжатие кончилось — сообщение уходит само.
 *
 * Сама очередь повторяет только `busy` (через `CHAT_RETRY_MS`) и `blocked` (не раньше чем через `CHAT_RETRY_MS` и когда
 * сессия выйдет из `blocked`). Это сознательное исключение из правила «никаких автоповторов» `terminal/send.ts`:
 * повторяется только то, что человек уже отправил. Пауза у `blocked` нужна и тогда, когда окно `blocked` не видит:
 * хост отказывает так и до первого хука сессии. Тостов у повторов нет — состояние видно на сером элементе; на
 * окончательных исходах тост прежний (`showSendToast`).
 */

import type { FeedItem, WorkSession } from '@parley/core';
import { KIMI_SHARED_TERMINAL_FEATURE, type FeedConversation, type SessionRef } from '@parley/protocol';
import { hostFeatures } from '../lib/capabilities.js';
import { createOutbox, type AttemptResult, type OutboxItem } from '../lib/outbox.js';
import { activityFor, useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useWorksStore } from '../store/works.js';
import { sendToAgent, showSendToast, type SendWithToastDeps } from '../terminal/send.js';
import { turnActive } from './feed-model.js';
import { useFeedStore, type FeedEntry } from './store.js';
import { useChatUiStore, type ChatPromptEcho } from './ui-store.js';

export interface ChatOutboxPayload {
  ref: SessionRef;
  /** Собранный текст: с упоминаниями вложений (`composePrompt`) или списком путей у Codex (`composeRoomMessage`). */
  text: string;
  deps: SendWithToastDeps;
  /** Момент нажатия Send (мс эпохи): ставится при постановке в очередь, автоповтор его не меняет, ручной Retry ставит заново; хост считает по нему `queueMs`. */
  requestedAt: number;
  /** «Send now»: уходит в CLI, даже пока идёт ход (затвор не держит). */
  now?: boolean;
}

/** Пауза перед повтором `busy` и наименьшая пауза перед повтором `blocked`. */
export const CHAT_RETRY_MS = 1000;

/** Сколько после отправки без хода затвор ждёт промпт отправленного, прежде чем пустить следующее сообщение. */
export const CHAT_AWAIT_PROMPT_MS = 5000;

/** Число отдельных вхождений: граница строки или конец склеенного CLI промпта. */
function promptMatchCount(receivedText: string, sentText: string): number {
  const received = receivedText.trim().replace(/\r\n/g, '\n');
  const wanted = sentText.trim().replace(/\r\n/g, '\n');
  if (received === '' || wanted === '') return 0;
  let count = 0;
  for (let from = 0; from < received.length;) {
    const start = received.indexOf(wanted, from);
    if (start < 0) break;
    const end = start + wanted.length;
    const anchored = end === received.length ||
      (start === 0 ? received[end] === '\n' : received[start - 1] === '\n');
    if (anchored) count++;
    from = anchored ? end : start + 1;
  }
  return count;
}

export function promptMatches(receivedText: string, sentText: string): boolean {
  return promptMatchCount(receivedText, sentText) > 0;
}

type WorksEntries = ReturnType<typeof useWorksStore.getState>['entries'];

function sessionFor(entries: WorksEntries, ref: SessionRef): WorkSession | undefined {
  return entries.find(entry => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)
    ?.map.sessions.find(session => session.id === ref.sessionId);
}

function sessionOwner(session: WorkSession | undefined): FeedConversation | null {
  return session === undefined ? null : {
    provider: session.provider, providerSessionId: session.providerSessionId, agentRevision: session.agentRevision ?? null,
  };
}

function sameAgent(before: FeedConversation, next: FeedConversation): boolean {
  return before.provider === next.provider && before.agentRevision === next.agentRevision;
}

function sameConversation(before: FeedConversation | null, next: FeedConversation | null): boolean {
  return before === null || next === null ? before === next :
    sameAgent(before, next) && before.providerSessionId === next.providerSessionId;
}

interface ChatConversation {
  ref: SessionRef;
  owner: FeedConversation | null;
  generation: number;
  /** Старый владелец ленты, если новые данные карты уже пришли, а ленты ещё нет. */
  staleOwner?: FeedConversation;
  /** Для хоста без маркировки владельца не используем строки старого снимка как якорь. */
  staleItems?: readonly FeedItem[];
}
const conversations = new Map<string, ChatConversation>();

function trackConversation(key: string, ref: SessionRef): ChatConversation {
  let conversation = conversations.get(key);
  if (conversation === undefined) {
    const feed = useFeedStore.getState().feeds[key];
    const owner = feed?.conversation ?? sessionOwner(sessionFor(useWorksStore.getState().entries, ref));
    conversation = { ref, owner, generation: 0 };
    conversations.set(key, conversation);
  }
  return conversation;
}

// A marked open feed must be tracked even before its first local send.
function trackFeedConversation(key: string, feed: FeedEntry): ChatConversation | undefined {
  const known = conversations.get(key);
  if (known !== undefined || feed.conversation === undefined) return known;
  // refKey joins these three NUL-free fields.
  const [projectPath, workId, sessionId] = key.split('\u0000');
  if (projectPath === undefined || workId === undefined || sessionId === undefined) return undefined;
  return trackConversation(key, { projectPath, workId, sessionId });
}

function currentFeed(key: string): FeedEntry | undefined {
  const feed = useFeedStore.getState().feeds[key];
  const conversation = conversations.get(key);
  if (feed === undefined || conversation === undefined) return feed;
  if (feed.items === conversation.staleItems ||
      (feed.conversation !== undefined && sameConversation(conversation.staleOwner ?? null, feed.conversation))) return undefined;
  return feed;
}

const NO_ITEMS: readonly FeedItem[] = [];

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Ждать, пока сессия не `blocked`; уже не `blocked` (или активности нет) — сразу. */
function untilNotBlocked(ref: SessionRef): Promise<void> {
  const blocked = (): boolean => activityFor(useActivityStore.getState().byRef, ref)?.activity.activity === 'blocked';
  if (!blocked()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = useActivityStore.subscribe(() => {
      if (blocked()) return;
      off();
      resolve();
    });
  });
}

/** Отправленное без хода, чей промпт ещё не пришёл в ленту: пока ждём, ключ считается занятым. */
const awaiting = new Map<string, { id: string; until: number }>();

function awaitPrompt(key: string, id: string): void {
  awaiting.set(key, { id, until: Date.now() + CHAT_AWAIT_PROMPT_MS });
  setTimeout(() => baseOutbox.kick(key), CHAT_AWAIT_PROMPT_MS);
}

/** Сессия работает сама (не держат её одни фоновые субагенты) — по активности, без ленты. */
function workingNow(ref: SessionRef): boolean {
  const activity = activityFor(useActivityStore.getState().byRef, ref)?.activity;
  return activity?.activity === 'working' && !activity.heldByBackground;
}

/** Сжатие контекста сессии ждёт или идёт — то, о котором знает хост. */
function compacting(ref: SessionRef): boolean {
  const phase = activityFor(useActivityStore.getState().byRef, ref)?.metrics?.compaction;
  return phase === 'pending' || phase === 'running';
}

/** Ход у живой сессии идёт, сжатие ждёт или идёт, или она ещё ждёт промпт только что отправленного сообщения. */
function sessionBusy(key: string, ref: SessionRef): boolean {
  if (sessionFor(useWorksStore.getState().entries, ref)?.lifecycle !== 'active') return false;
  if (compacting(ref)) return true;
  const feed = currentFeed(key);
  const feedItems = feed?.items ?? NO_ITEMS;
  // Ленты нет или она не готова (вкладку Chat закрыли и стор её забыл, либо снимок ещё грузится) — судим по активности сессии.
  const running = feed?.status === 'ready' ? turnActive(feedItems) : workingNow(ref);
  if (running) return true;
  const wait = awaiting.get(key);
  if (wait === undefined) return false;
  const echo = useChatUiStore.getState().promptEchoes[key]?.find(entry => entry.id === wait.id);
  if (echo === undefined || echo.state === 'confirmed' || echo.state === 'evicted' || Date.now() >= wait.until) {
    awaiting.delete(key);
    return false;
  }
  return true;
}

function confirmPrompts(key: string, items: readonly FeedItem[]): void {
  const flying = baseOutbox.store.getState().flying[key];
  useChatUiStore.getState().updatePromptEchoes(key, was => {
    if (was.length === 0) return was;
    const indices = new Map(items.map((item, index) => [item.id, index]));
    const used = new Set<string>();
    const pending = was.flatMap<ChatPromptEcho>(entry => {
      if (entry.state !== 'confirmed') return [entry];
      const index = indices.get(entry.promptId);
      const prompt = index === undefined ? undefined : items[index];
      // Shared Kimi can move the same steered prompt to a later turn.
      if (prompt?.kind === 'prompt' && (prompt.at === entry.promptAt || entry.batchProvider === 'kimi') &&
          promptMatches(prompt.text, entry.text)) {
        used.add(entry.promptId);
        return [entry];
      }
      return entry.id === flying ? [{ ...entry, state: 'evicted' }] : [];
    });
    const receipts = new Map<string, { promptId: string; promptAt: string }>();
    for (const [index, item] of items.entries()) {
      if (item.kind !== 'prompt' || used.has(item.id)) continue;
      // Разные отправки могут прийти одной записью; одинаковые требуют отдельных вхождений.
      const remaining = new Map<string, number>();
      const at = Date.parse(item.at);
      for (const entry of pending) {
        if (entry.state === 'confirmed' || entry.state === 'evicted' || receipts.has(entry.id)) continue;
        const after = entry.afterId === null ? undefined : indices.get(entry.afterId);
        const anchored = after !== undefined && Date.parse(items[after]!.at) === entry.since;
        if (!(anchored ? index > after : at >= entry.since)) continue;
        const wanted = entry.text.trim().replace(/\r\n/g, '\n');
        const count = remaining.get(wanted) ?? promptMatchCount(item.text, wanted);
        remaining.set(wanted, Math.max(0, count - 1));
        if (count > 0) receipts.set(entry.id, { promptId: item.id, promptAt: item.at });
      }
    }
    const next = pending.map<ChatPromptEcho>(entry => {
      const receipt = receipts.get(entry.id);
      return receipt === undefined ? entry : { ...entry, ...receipt, state: 'confirmed' };
    });
    return next.length === was.length && next.every((entry, index) => entry === was[index]) ? was : next;
  });
}

function forgetEcho(key: string, id: string, onlyUnconfirmed = false): void {
  useChatUiStore.getState().updatePromptEchoes(key, (was) => {
    const next = was.filter((entry) => entry.id !== id || (onlyUnconfirmed && (entry.state === 'confirmed' || entry.state === 'local')));
    return next.length === was.length ? was : next;
  });
}

export async function attemptChatSend(key: string, item: OutboxItem<ChatOutboxPayload>): Promise<AttemptResult> {
  const { ref, text, deps, requestedAt } = item.payload;
  const conversation = trackConversation(key, ref);
  const generation = conversation.generation;
  const feed = currentFeed(key);
  const before = feed?.items ?? NO_ITEMS;
  // Ход идёт — по тому же правилу, что в sessionBusy: замороженные элементы нечитаемой ленты не в счёт.
  const active = feed?.status === 'ready' ? turnActive(before) : workingNow(ref);
  const provider = sessionFor(useWorksStore.getState().entries, ref)?.provider ?? deps.session(ref)?.provider;
  const nativeKimi = provider === 'kimi' && hostFeatures(useHostStore.getState().status).has(KIMI_SHARED_TERMINAL_FEATURE);
  const last = before.at(-1);
  // Пока есть якорь, важен порядок строк. При переснимке без якоря сверяем время, не забирая старый промпт.
  const attemptedAt = Date.now();
  const since = last !== undefined ? Date.parse(last.at) : (conversation.staleOwner !== undefined || conversation.staleItems !== undefined)
    ? attemptedAt : feed?.status === 'ready' ? -Infinity : attemptedAt - CHAT_AWAIT_PROMPT_MS;
  useChatUiStore.getState().updatePromptEchoes(key, (was) => [
    ...was, { id: item.id, state: 'sending', text, afterId: last?.id ?? null, since, attemptedAt,
      ...(provider === 'codex' || nativeKimi ? { batchProvider: provider } : {}) },
  ]);
  const outcome = await sendToAgent(deps.bridge, ref, text, true, requestedAt, item.payload.now === true ? 'steer' : undefined);
  if (conversations.get(key) !== conversation || generation !== conversation.generation) return { kind: 'sent' };
  deps.onOutcome?.(outcome);
  const echo = useChatUiStore.getState().promptEchoes[key]?.find(entry => entry.id === item.id);
  // A feed receipt already proves delivery, even if the transport replies late.
  if (echo?.state === 'confirmed' || echo?.state === 'evicted') return { kind: 'sent' };
  if (!('error' in outcome) && outcome.submitted) {
    if (!active && item.payload.now !== true && echo?.state === 'sending') awaitPrompt(key, item.id);
    useChatUiStore.getState().updatePromptEchoes(key, (was) =>
      was.map((entry) => entry.id === item.id && entry.state === 'sending' ? {
        ...entry,
        state: active && outcome.steered !== true ? 'queued' : 'submitted',
        workingSeen: turnActive(currentFeed(key)?.items ?? NO_ITEMS) || workingNow(ref),
      } : entry),
    );
    // Локальные команды (например /clear) могут не оставить промпт вообще.
    if (/^\/[a-z][\w:-]*(?:\s|$)/i.test(text.trimStart())) {
      setTimeout(() => forgetEcho(key, item.id, true), CHAT_AWAIT_PROMPT_MS);
    }
    return { kind: 'sent' };
  }
  forgetEcho(key, item.id);
  if (!('error' in outcome)) {
    if (outcome.reason === 'busy') return { kind: 'retry', wait: () => delay(CHAT_RETRY_MS) };
    if (outcome.reason === 'blocked') {
      return {
        kind: 'retry',
        wait: async () => {
          await delay(CHAT_RETRY_MS);
          await untilNotBlocked(ref);
        },
      };
    }
    // Вставлено без Enter (`draft`, `input`, `restarted`, `blocked-before-enter`): текст уже в поле терминала.
    if (outcome.inserted) {
      showSendToast(deps, ref, text, true, outcome);
      return { kind: 'sent' };
    }
  }
  showSendToast(deps, ref, text, true, outcome);
  return { kind: 'failed' };
}

const baseOutbox = createOutbox<ChatOutboxPayload>(attemptChatSend, {
  ready: (key, item) => {
    const ref = item.payload.ref;
    const session = sessionFor(useWorksStore.getState().entries, ref);
    const shared = session?.provider === 'kimi' && hostFeatures(useHostStore.getState().status).has(KIMI_SHARED_TERMINAL_FEATURE);
    return (session?.kimiTerminal === undefined || shared) && (item.payload.now === true || !sessionBusy(key, ref));
  },
});

/** Тестам нужна и очистка ожидания промптов. */
export const chatOutbox = {
  ...baseOutbox,
  enqueue(key: string, payload: ChatOutboxPayload): string {
    trackConversation(key, payload.ref);
    return baseOutbox.enqueue(key, payload);
  },
  resetForTests(): void {
    conversations.clear();
    awaiting.clear();
    baseOutbox.resetForTests();
  },
};

/** Затвор мог открыться (ход закрылся, сессия ожила): будим каждый ключ, где есть очередь. */
function kickAll(): void {
  for (const key of Object.keys(baseOutbox.store.getState().byKey)) baseOutbox.kick(key);
}
/** Нативный промпт, принятый до смены владельца, уже появится в его ленте.
 * Старую локальную запись и очередь не переносим, даже если текст совпал. */
function observeOwner(key: string, conversation: ChatConversation, owner: FeedConversation | null): boolean {
  const previous = conversation.owner;
  conversation.owner = owner;
  if (previous === null || (owner !== null && sameAgent(previous, owner) &&
    (previous.providerSessionId === null || previous.providerSessionId === owner.providerSessionId))) return false;
  conversation.generation++;
  useChatUiStore.getState().updatePromptEchoes(key, was => was.length === 0 ? was : []);
  awaiting.delete(key);
  baseOutbox.clear(key);
  return true;
}

useFeedStore.subscribe((state, previous) => {
  if (state.feeds === previous.feeds) return;
  for (const [key, feed] of Object.entries(state.feeds)) {
    if (feed.status !== 'ready' || feed === previous.feeds[key]) continue;
    const conversation = trackFeedConversation(key, feed);
    if (conversation === undefined || currentFeed(key) === undefined) continue;
    if (feed.conversation !== undefined) observeOwner(key, conversation, feed.conversation);
    delete conversation.staleItems;
    delete conversation.staleOwner;
    confirmPrompts(key, feed.items);
  }
  for (const key of Object.keys(previous.feeds)) {
    if (state.feeds[key] !== undefined) continue;
    const conversation = conversations.get(key);
    if (conversation === undefined) continue;
    delete conversation.staleItems;
    if (baseOutbox.items(key).length === 0 && !useChatUiStore.getState().promptEchoes[key]?.length) {
      conversations.delete(key);
      awaiting.delete(key);
    }
  }
  kickAll();
});
baseOutbox.store.subscribe((state, previous) => {
  if (state.flying === previous.flying) return;
  for (const [key, id] of Object.entries(previous.flying)) {
    if (state.flying[key] !== id) {
      useChatUiStore.getState().updatePromptEchoes(key, was =>
        was.some(entry => entry.id === id && entry.state === 'evicted')
          ? was.filter(entry => entry.id !== id) : was);
    }
  }
});
useWorksStore.subscribe((state, previous) => {
  if (state.entries === previous.entries) return;
  for (const [key, conversation] of conversations) {
    const before = sessionOwner(sessionFor(previous.entries, conversation.ref));
    const next = sessionOwner(sessionFor(state.entries, conversation.ref));
    if (sameConversation(before, next) || sameConversation(conversation.owner, next)) continue;
    // Запоздавшая карта не возвращает владельца старой ленты.
    if (before === null && conversation.owner !== null) continue;
    const reset = observeOwner(key, conversation, next);
    if (next === null) {
      conversations.delete(key);
      continue;
    }
    const feed = useFeedStore.getState().feeds[key];
    if (before !== null && (reset || feed?.conversation !== undefined)) conversation.staleOwner = before;
    if (reset && feed?.conversation === undefined && feed !== undefined) conversation.staleItems = feed.items;
  }
  kickAll();
});
useActivityStore.subscribe((state, previous) => {
  for (const [key, activity] of Object.entries(state.byRef)) {
    if (activity === previous.byRef[key]) continue;
    const value = activity.activity.activity;
    useChatUiStore.getState().updatePromptEchoes(key, (was) => {
      let changed = false;
      const next = was.map<ChatPromptEcho>((entry) => {
        if (entry.state !== 'submitted' && entry.state !== 'queued') return entry;
        if (value === 'working' && !activity.activity.heldByBackground && !entry.workingSeen) {
          changed = true;
          return { ...entry, workingSeen: true };
        }
        if ((value === 'idle' || value === 'unseen') && entry.workingSeen) {
          changed = true;
          return { ...entry, state: 'local' };
        }
        return entry;
      });
      return changed ? next : was;
    });
  }
  kickAll();
});
useHostStore.subscribe(({ status }, previous) => {
  if (hostFeatures(status).has(KIMI_SHARED_TERMINAL_FEATURE) !== hostFeatures(previous.status).has(KIMI_SHARED_TERMINAL_FEATURE)) kickAll();
});
