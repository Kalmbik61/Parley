/**
 * Стор лент вида «Chat» (план 2026-10-01, Task 3, решение контролёра З) на подставном мосте: порядок
 * subscribe → snapshot, правила `revision`, разрыв, отписка, переподключение и хост без ленты.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem } from '@parley/core';
import { refKey, type FeedConversation, type SessionRef } from '@parley/protocol';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { applyDelta, resetFeedStoreForTests, useFeedStore } from './store.js';
import { cardKey, resetChatUiStoreForTests, useChatUiStore } from './ui-store.js';

const REF: SessionRef = { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-01' };
const KEY = refKey(REF);
const FEED_METHODS = [...REQUIRED_METHODS, 'feed.snapshot', 'feed.subscribe', 'feed.unsubscribe'];

const prompt = (id: string, text = id): FeedItem => ({ id, at: '2026-10-01T00:00:00.000Z', kind: 'prompt', text, images: 0 });

function connect(methods: string[] | null = FEED_METHODS): void {
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.3.0', methods } });
}

type Snap = { conversation?: FeedConversation; items: FeedItem[]; revision: number; mode?: string | null; decisions?: 'window' | 'terminal' | null };

/** Снимок по очереди ответов: каждый вызов `feed.snapshot` берёт следующий. */
function setSnapshots(bridge: FakeBridge, answers: Array<Snap | Promise<Snap>>): void {
  let n = 0;
  bridge.setHandler('feed.snapshot', async () => {
    const answer = await answers[Math.min(n, answers.length - 1)]!;
    n += 1;
    return { mode: null, ...answer, schemaVersion: 1 };
  });
}

function feedCalls(bridge: FakeBridge): string[] {
  return bridge.calls.filter((call) => call.method.startsWith('feed.')).map((call) => call.method);
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const feed = () => useFeedStore.getState().feeds[KEY];
const show = (ref: SessionRef = REF): void => useUiStore.getState().setSessionVisible(refKey(ref), true);

let bridge: FakeBridge;
let dispose: (() => void) | null = null;

beforeEach(() => {
  resetFeedStoreForTests();
  useUiStore.setState({ visibleSessionRefs: {} });
  connect();
  bridge = createFakeBridge();
  bridge.setHandler('feed.subscribe', () => ({ ok: true }));
  bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
  setSnapshots(bridge, [{ items: [prompt('a'), prompt('b')], revision: 5 }]);
  dispose = useFeedStore.getState().init(bridge);
});

afterEach(() => {
  dispose?.();
  dispose = null;
  resetFeedStoreForTests();
  useUiStore.setState({ visibleSessionRefs: {} });
  useHostStore.setState({ status: { state: 'connecting' } });
});

describe('открытие ленты', () => {
  it('subscribe, затем snapshot; лента ready с revision снимка', async () => {
    useFeedStore.getState().open(REF);
    expect(feed()?.status).toBe('loading');
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(feed()).toEqual({ items: [prompt('a'), prompt('b')], revision: 5, mode: null, decisions: null, status: 'ready' });
  });

  it('carries optional ownership through snapshot, replacement delta and ordinary deltas', async () => {
    const oldOwner = { provider: 'codex', providerSessionId: 'old', agentRevision: null };
    const newOwner = { provider: 'codex', providerSessionId: 'new', agentRevision: null };
    setSnapshots(bridge, [{ items: [prompt('p1')], revision: 1, conversation: oldOwner }]);
    useFeedStore.getState().open(REF);
    await flush();
    expect(feed()?.conversation).toEqual(oldOwner);
    const replacement = { ref: REF, revision: 2, upsert: [], removed: ['p1'], mode: null, conversation: newOwner };
    bridge.emit('feed.changed', replacement);
    expect(feed()?.conversation).toEqual(newOwner);
    expect(feed()?.items).toEqual([]);
    bridge.emit('feed.changed', { ref: REF, revision: 3, upsert: [prompt('p1')], removed: [], mode: null });
    expect(feed()?.conversation).toEqual(newOwner);
  });

  it('две вкладки одной сессии — одна подписка; отписка только при закрытии последней', async () => {
    useFeedStore.getState().open(REF);
    useFeedStore.getState().open(REF);
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot']);
    useFeedStore.getState().close(REF);
    await flush();
    expect(feedCalls(bridge)).not.toContain('feed.unsubscribe');
    expect(feed()?.status).toBe('ready');
    useFeedStore.getState().close(REF);
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot', 'feed.unsubscribe']);
    expect(feed()).toBeUndefined();
  });

  it('отказ хоста — error; закрытие после ошибки тоже отписывается', async () => {
    bridge.setHandler('feed.snapshot', () => {
      throw new Error('boom');
    });
    useFeedStore.getState().open(REF);
    await flush();
    expect(feed()?.status).toBe('error');
    useFeedStore.getState().close(REF);
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot', 'feed.unsubscribe']);
  });

  it('хост без feed.snapshot — ни одного вызова', async () => {
    connect(REQUIRED_METHODS as string[]);
    useFeedStore.getState().open(REF);
    await flush();
    useFeedStore.getState().close(REF);
    await flush();
    expect(feedCalls(bridge)).toEqual([]);
    expect(feed()).toBeUndefined();
  });
});

describe('дельты по revision', () => {
  beforeEach(async () => {
    useFeedStore.getState().open(REF);
    await flush();
  });

  it('r+1 применяется: известный — на месте, новые — в конец по порядку, removed удаляет', () => {
    bridge.emit('feed.changed', { mode: null,
      ref: REF,
      revision: 6,
      upsert: [prompt('c'), prompt('a', 'a2'), prompt('d')],
      removed: ['b'],
    });
    expect(feed()?.revision).toBe(6);
    expect(feed()?.items).toEqual([prompt('a', 'a2'), prompt('c'), prompt('d')]);
  });

  it('дельта ≤ r отбрасывается', () => {
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 5, upsert: [prompt('x')], removed: [] });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 3, upsert: [prompt('y')], removed: ['a'] });
    expect(feed()).toEqual({ items: [prompt('a'), prompt('b')], revision: 5, mode: null, decisions: null, status: 'ready' });
  });

  it('чужая сессия ленту не трогает', () => {
    bridge.emit('feed.changed', { mode: null, ref: { ...REF, sessionId: 's-02' }, revision: 6, upsert: [prompt('x')], removed: [] });
    expect(feed()?.revision).toBe(5);
  });

  it('разрыв > r+1 — снимок заново, дельты не новее его revision отброшены', async () => {
    let answer!: (value: { items: FeedItem[]; revision: number }) => void;
    setSnapshots(bridge, [new Promise((resolve) => (answer = resolve))]);
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 8, upsert: [prompt('gap')], removed: [] });
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot', 'feed.subscribe', 'feed.snapshot']);
    expect(feed()?.status).toBe('loading');
    // Пока снимок в пути — дельты отбрасываются, даже «следующие».
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 6, upsert: [prompt('lost')], removed: [] });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 9, upsert: [prompt('lost2')], removed: [] });
    answer({ items: [prompt('a'), prompt('z')], revision: 10 });
    await flush();
    expect(feed()).toEqual({ items: [prompt('a'), prompt('z')], revision: 10, mode: null, decisions: null, status: 'ready' });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 11, upsert: [prompt('next')], removed: [] });
    expect(feed()?.items.map((item) => item.id)).toEqual(['a', 'z', 'next']);
  });
});

describe('дельты, пришедшие во время снимка', () => {
  // main пересылает событие хоста сразу, а ответ `host:call` — через промис: дельта r+1 из той же порции
  // байтов приходит в окно раньше снимка r. Выброшенная, она оставляла чат на «Working…» (2026-10-15).
  let answer!: (value: Snap) => void;
  let refuse!: (error: Error) => void;

  beforeEach(() => {
    setSnapshots(bridge, [
      new Promise<Snap>((resolve, reject) => {
        answer = resolve;
        refuse = reject;
      }),
    ]);
    useFeedStore.getState().open(REF);
  });

  it('дельты r+1, r+2, обогнавшие снимок r, применяются после него по порядку', async () => {
    await flush();
    expect(feed()?.status).toBe('loading');
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 6, upsert: [prompt('c')], removed: [] });
    bridge.emit('feed.changed', { mode: 'plan', ref: REF, revision: 7, upsert: [prompt('d')], removed: ['a'] });
    answer({ items: [prompt('a'), prompt('b')], revision: 5 });
    await flush();
    expect(feed()).toEqual({ items: [prompt('b'), prompt('c'), prompt('d')], revision: 7, mode: 'plan', decisions: null, status: 'ready' });
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot']);
    // Дальше лента идёт обычным порядком.
    bridge.emit('feed.changed', { mode: 'plan', ref: REF, revision: 8, upsert: [prompt('e')], removed: [] });
    expect(feed()?.items.map((item) => item.id)).toEqual(['b', 'c', 'd', 'e']);
  });

  it('пришедшие во время снимка дельты ≤ его revision отбрасываются, следующие применяются', async () => {
    await flush();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 4, upsert: [prompt('old')], removed: [] });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 5, upsert: [prompt('dup')], removed: [] });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 6, upsert: [prompt('c')], removed: [] });
    answer({ items: [prompt('a'), prompt('b')], revision: 5 });
    await flush();
    expect(feed()?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(feed()?.revision).toBe(6);
  });

  it('разрыв после снимка среди сохранённых дельт — снимок заново', async () => {
    await flush();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 7, upsert: [prompt('late')], removed: [] });
    // Первый снимок уже в пути; следующий вызов `feed.snapshot` — повтор после разрыва.
    setSnapshots(bridge, [{ items: [prompt('a'), prompt('late')], revision: 7 }]);
    answer({ items: [prompt('a'), prompt('b')], revision: 5 });
    // Первый снимок и второй круг subscribe → snapshot.
    await flush();
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot', 'feed.subscribe', 'feed.snapshot']);
    expect(feed()).toEqual({ items: [prompt('a'), prompt('late')], revision: 7, mode: null, decisions: null, status: 'ready' });
  });

  it('дельты, сохранённые до переподключения, на снимок нового моста не ложатся', async () => {
    await flush();
    show();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 2, upsert: [prompt('stale')], removed: [] });
    dispose?.();
    const next = createFakeBridge();
    next.setHandler('feed.subscribe', () => ({ ok: true }));
    setSnapshots(next, [{ items: [prompt('fresh')], revision: 1 }]);
    dispose = useFeedStore.getState().init(next);
    await flush();
    answer({ items: [prompt('a')], revision: 5 });
    await flush();
    expect(feed()).toEqual({ items: [prompt('fresh')], revision: 1, mode: null, decisions: null, status: 'ready' });
  });

  it('снимок отказал — сохранённые дельты не применяются ни сейчас, ни после Retry', async () => {
    await flush();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 6, upsert: [prompt('c')], removed: [] });
    // Повтор отдаст снимок с той же revision 5: дельта 6, если бы осталась, легла бы на него.
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 5 }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    refuse(new Error('boom'));
    await flush();
    expect(feed()?.status).toBe('error');
    useFeedStore.getState().retry(REF);
    await flush();
    expect(feed()).toEqual({ items: [prompt('a')], revision: 5, mode: null, decisions: null, status: 'ready' });
    warn.mockRestore();
  });
});

describe('переподключение', () => {
  it('открытые ленты подписываются и берут снимок заново на новом мосте', async () => {
    show();
    useFeedStore.getState().open(REF);
    await flush();
    dispose?.();
    const next = createFakeBridge();
    next.setHandler('feed.subscribe', () => ({ ok: true }));
    setSnapshots(next, [{ items: [prompt('fresh')], revision: 1 }]);
    dispose = useFeedStore.getState().init(next);
    await flush();
    expect(feedCalls(next)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(feed()).toEqual({ items: [prompt('fresh')], revision: 1, mode: null, decisions: null, status: 'ready' });
    // Старый мост ленту больше не двигает.
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 2, upsert: [prompt('old')], removed: [] });
    expect(feed()?.revision).toBe(1);
  });

  it('после переподключения снимок берёт только видимая лента, скрытая — когда её покажут', async () => {
    const other: SessionRef = { ...REF, sessionId: 's-02' };
    show();
    useFeedStore.getState().open(REF);
    useFeedStore.getState().open(other);
    await flush();
    dispose?.();
    const next = createFakeBridge();
    next.setHandler('feed.subscribe', () => ({ ok: true }));
    setSnapshots(next, [{ items: [prompt('fresh')], revision: 1 }]);
    dispose = useFeedStore.getState().init(next);
    await flush();
    expect(next.calls.filter((call) => call.method.startsWith('feed.')).map((call) => [call.method, (call.params as { ref: SessionRef }).ref.sessionId])).toEqual([
      ['feed.subscribe', 's-01'],
      ['feed.snapshot', 's-01'],
    ]);
    // Скрытая лента держит прежние элементы и дельт не применяет.
    const hidden = (): FeedEntryLike | undefined => useFeedStore.getState().feeds[refKey(other)];
    expect(hidden()).toEqual({ items: [prompt('a'), prompt('b')], revision: 5, mode: null, decisions: null, status: 'loading' });
    next.emit('feed.changed', { mode: null, ref: other, revision: 6, upsert: [prompt('late')], removed: [] });
    expect(hidden()?.items).toEqual([prompt('a'), prompt('b')]);
    show(other);
    await flush();
    expect(next.calls.filter((call) => call.method === 'feed.snapshot')).toHaveLength(2);
    expect(hidden()).toEqual({ items: [prompt('fresh')], revision: 1, mode: null, decisions: null, status: 'ready' });
  });
});

type FeedEntryLike = NonNullable<ReturnType<typeof feed>>;

describe('feed.resync', () => {
  it('видимая лента берёт снимок сразу, скрытая — при показе; чужая лента событие не двигает', async () => {
    const other: SessionRef = { ...REF, sessionId: 's-02' };
    show();
    useFeedStore.getState().open(REF);
    useFeedStore.getState().open(other);
    await flush();
    expect(feedCalls(bridge)).toHaveLength(4);
    setSnapshots(bridge, [{ items: [prompt('fresh')], revision: 9 }]);
    bridge.emit('feed.resync', { ref: REF });
    bridge.emit('feed.resync', { ref: { ...REF, sessionId: 's-99' } });
    await flush();
    // Снимок видимой ленты: subscribe и snapshot; скрытая и неизвестная — ни одного вызова.
    expect(feedCalls(bridge).slice(4)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(feed()).toEqual({ items: [prompt('fresh')], revision: 9, mode: null, decisions: null, status: 'ready' });
    bridge.emit('feed.resync', { ref: other });
    await flush();
    expect(feedCalls(bridge)).toHaveLength(6);
    expect(useFeedStore.getState().feeds[refKey(other)]).toMatchObject({ items: [prompt('a'), prompt('b')], status: 'loading' });
    show(other);
    await flush();
    expect(feedCalls(bridge).slice(6)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(useFeedStore.getState().feeds[refKey(other)]?.revision).toBe(9);
  });

  it('дельты, пришедшие, пока снимок после resync в пути, ложатся на него по порядку, старый снимок отброшен', async () => {
    show();
    useFeedStore.getState().open(REF);
    await flush();
    let answer!: (value: Snap) => void;
    setSnapshots(bridge, [new Promise<Snap>((resolve) => (answer = resolve))]);
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 8, upsert: [prompt('late')], removed: [] });
    answer({ items: [prompt('fresh')], revision: 7 });
    await flush();
    expect(feed()).toEqual({ items: [prompt('fresh'), prompt('late')], revision: 8, mode: null, decisions: null, status: 'ready' });
  });

  it('open второго потребителя у ленты, ждущей показа, грузит её', async () => {
    useFeedStore.getState().open(REF);
    await flush();
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot']);
    useFeedStore.getState().open(REF);
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot', 'feed.subscribe', 'feed.snapshot']);
  });
});

describe('eager-потребитель и скрытая лента', () => {
  const reconnect = (): FakeBridge => {
    dispose?.();
    const next = createFakeBridge();
    next.setHandler('feed.subscribe', () => ({ ok: true }));
    setSnapshots(next, [{ items: [prompt('fresh')], revision: 9 }]);
    dispose = useFeedStore.getState().init(next);
    return next;
  };

  it('скрытая лента после переподключения — loading с прежними элементами, ревизией, режимом и решениями', async () => {
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 5, mode: 'plan', decisions: 'terminal' }]);
    useFeedStore.getState().open(REF);
    await flush();
    const next = reconnect();
    await flush();
    expect(feedCalls(next)).toEqual([]);
    expect(feed()).toEqual({ items: [prompt('a')], revision: 5, mode: 'plan', decisions: 'terminal', status: 'loading' });
  });

  it('записи, которой нет, resync не создаёт', async () => {
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    expect(feed()).toBeUndefined();
  });

  it('eager-потребитель скрытой ленты грузит её сразу после переподключения', async () => {
    useFeedStore.getState().open(REF);
    useFeedStore.getState().open(REF, true);
    await flush();
    const next = reconnect();
    await flush();
    expect(feedCalls(next)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(feed()).toEqual({ items: [prompt('fresh')], revision: 9, mode: null, decisions: null, status: 'ready' });
  });

  it('eager-потребитель скрытой ленты грузит её сразу после feed.resync; без него — нет', async () => {
    useFeedStore.getState().open(REF);
    await flush();
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    expect(feedCalls(bridge)).toEqual(['feed.subscribe', 'feed.snapshot']);
    expect(feed()?.status).toBe('loading');
    useFeedStore.getState().open(REF, true);
    await flush();
    expect(feedCalls(bridge)).toHaveLength(4);
    expect(feed()?.status).toBe('ready');
    setSnapshots(bridge, [{ items: [prompt('fresh')], revision: 9 }]);
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    expect(feedCalls(bridge)).toHaveLength(6);
  });

  it('счётчики сходятся: пока есть eager, лента живая; последний close отписывает и забывает её', async () => {
    useFeedStore.getState().open(REF);
    useFeedStore.getState().open(REF, true);
    await flush();
    useFeedStore.getState().close(REF, true);
    // Eager ушёл: скрытая лента снова ждёт показа.
    bridge.emit('feed.resync', { ref: REF });
    await flush();
    expect(feedCalls(bridge)).toHaveLength(2);
    expect(feed()?.status).toBe('loading');
    useFeedStore.getState().close(REF);
    expect(feed()).toBeUndefined();
    expect(feedCalls(bridge).at(-1)).toBe('feed.unsubscribe');
  });
});

describe('решения по карточкам (decide)', () => {
  const CARD = 'card-1';
  const DECISION = { kind: 'permission', behavior: 'allow' } as const;
  const card = (state: 'pending' | 'allowed'): FeedItem => ({
    id: CARD,
    at: '2026-10-01T00:00:00.000Z',
    kind: 'permission',
    cardId: CARD,
    state,
    toolUseId: null,
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    suggestions: [],
    notified: false,
  });
  const deciding = () => useFeedStore.getState().deciding[cardKey(KEY, CARD)];
  const note = () => useFeedStore.getState().notes[cardKey(KEY, CARD)];
  const decideCalls = () => bridge.calls.filter((call) => call.method === 'feed.decide');

  beforeEach(async () => {
    resetChatUiStoreForTests();
    connect([...FEED_METHODS, 'feed.decide']);
    setSnapshots(bridge, [{ items: [card('pending')], revision: 1 }]);
    useFeedStore.getState().open(REF);
    await flush();
  });

  it('второй клик, пока запрос в пути, второго вызова не шлёт', async () => {
    let answer: (value: { applied: boolean; state: 'allowed' }) => void = () => undefined;
    bridge.setHandler('feed.decide', () => new Promise((resolve) => (answer = resolve)));
    const first = useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(deciding()).toBe(true);
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(decideCalls()).toHaveLength(1);
    answer({ applied: true, state: 'allowed' });
    await first;
    // Применено — ждём дельту: решение в пути до неё, а дельта со сменой состояния его снимает.
    expect(deciding()).toBe(true);
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 2, upsert: [card('allowed')], removed: [] });
    expect(deciding()).toBeUndefined();
  });

  it('applied false при pending — пометка not-applied, кнопки снова доступны', async () => {
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'pending' as const }));
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBe('not-applied');
    expect(deciding()).toBeUndefined();
  });

  it('applied false при уже улаженной карточке — без пометки', async () => {
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'allowed' as const }));
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBeUndefined();
    expect(deciding()).toBeUndefined();
  });

  it('ошибка моста — пометка failed и предупреждение в консоли', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    bridge.setHandler('feed.decide', () => {
      throw new Error('boom');
    });
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBe('failed');
    expect(deciding()).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('новый клик стирает прежнюю пометку', async () => {
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'pending' as const }));
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBe('not-applied');
    bridge.setHandler('feed.decide', () => new Promise(() => undefined));
    void useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBeUndefined();
  });

  it('хост без feed.decide — вызова нет', async () => {
    connect(FEED_METHODS);
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(decideCalls()).toHaveLength(0);
  });

  it('снимок во время decide в пути не возвращает кнопки; снимок с уложенной карточкой — снимает', async () => {
    bridge.setHandler('feed.decide', () => new Promise(() => undefined));
    void useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(deciding()).toBe(true);
    // Повторная загрузка (Retry): карточка в снимке всё ещё pending — решение в пути остаётся.
    setSnapshots(bridge, [{ items: [card('pending')], revision: 3 }]);
    useFeedStore.getState().retry(REF);
    await flush();
    expect(feed()?.revision).toBe(3);
    expect(deciding()).toBe(true);
    // В снимке карточка уже уложена — решение, пометка и черновик забываются.
    useChatUiStore.getState().setCardDraft(cardKey(KEY, CARD), { message: 'no' });
    setSnapshots(bridge, [{ items: [card('allowed')], revision: 4 }]);
    useFeedStore.getState().retry(REF);
    await flush();
    expect(deciding()).toBeUndefined();
    expect(useChatUiStore.getState().cardDrafts[cardKey(KEY, CARD)]).toBeUndefined();
  });

  it('снимок без карточки вовсе — решение и пометка забываются', async () => {
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'pending' as const }));
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    expect(note()).toBe('not-applied');
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 2 }]);
    useFeedStore.getState().retry(REF);
    await flush();
    expect(note()).toBeUndefined();
  });

  it('черновик карточки забывается, когда она перестала быть pending: дельта и снимок; у pending — остаётся', () => {
    const draftOf = () => useChatUiStore.getState().cardDrafts[cardKey(KEY, CARD)];
    useChatUiStore.getState().setCardDraft(cardKey(KEY, CARD), { message: 'wait' });
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 2, upsert: [card('pending')], removed: [] });
    expect(draftOf()?.message).toBe('wait');
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 3, upsert: [card('allowed')], removed: [] });
    expect(draftOf()).toBeUndefined();
  });

  it('закрытие ленты забывает пометки, решения в пути и черновики карточек', async () => {
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'pending' as const }));
    await useFeedStore.getState().decide(REF, CARD, DECISION);
    useChatUiStore.getState().setCardDraft(cardKey(KEY, CARD), { message: 'no' });
    useFeedStore.getState().close(REF);
    expect(note()).toBeUndefined();
    expect(useChatUiStore.getState().cardDrafts).toEqual({});
  });
});

describe('режим разрешений в ленте (кусок 4a, решение К)', () => {
  it('режим снимка попадает в запись ленты, дельта без элементов его меняет', async () => {
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 2, mode: 'default' }]);
    useFeedStore.getState().open(REF);
    await flush();
    expect(feed()?.mode).toBe('default');
    bridge.emit('feed.changed', { ref: REF, revision: 3, upsert: [], removed: [], mode: 'plan' });
    expect(feed()).toMatchObject({ revision: 3, mode: 'plan' });
    expect(feed()?.items.map((item) => item.id)).toEqual(['a']);
  });
});

describe('decisions ленты (Codex)', () => {
  it('снимок с decisions terminal — в записи ленты', async () => {
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 1, decisions: 'terminal' }]);
    useFeedStore.getState().open(REF);
    await flush();
    expect(feed()?.decisions).toBe('terminal');
  });

  it('снимок без поля (старый хост) — null', async () => {
    useFeedStore.getState().open(REF);
    await flush();
    expect(feed()?.decisions).toBeNull();
  });

  it('дельта с decisions window меняет значение, дельта без поля его не трогает', async () => {
    setSnapshots(bridge, [{ items: [prompt('a')], revision: 1, decisions: 'terminal' }]);
    useFeedStore.getState().open(REF);
    await flush();
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 2, upsert: [], removed: [] });
    expect(feed()?.decisions).toBe('terminal');
    bridge.emit('feed.changed', { mode: null, ref: REF, revision: 3, upsert: [], removed: [], decisions: 'window' });
    expect(feed()?.decisions).toBe('window');
  });
});

it('merges a Kimi steer handoff without duplicating the prompt or losing the new turn boundary', () => {
  const initial = prompt('initial');
  const steer = { ...prompt('steer'), steered: true } as const;
  const materialized = prompt('steer');
  const turn: FeedItem = { kind: 'turn', id: 'turn', at: initial.at, durationMs: 400 };
  const answer: FeedItem = { kind: 'text', id: 'answer', at: initial.at, messageId: null, text: 'reply', streaming: false };
  expect(applyDelta([initial, steer], [turn, materialized, answer], [])).toEqual([initial, turn, materialized, answer]);
});
