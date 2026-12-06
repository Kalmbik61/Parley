/**
 * Попытка очереди Chat (спека 2026-10-16, 4.3): исход `pty.send` → ушло / повторить / не ушло; тосты — только на
 * окончательных исходах; после Enter сообщение ждёт записи в ленте.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { FeedItem } from '@parley/core';
import { refKey, type CompactionPhase, type FeedConversation, type LiveMetrics, type SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { OutboxItem } from '../lib/outbox.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity } from '../test-utils/work-fixtures.js';
import { useWorksStore } from '../store/works.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { attemptChatSend, CHAT_AWAIT_PROMPT_MS, CHAT_RETRY_MS, chatOutbox, promptMatches, type ChatOutboxPayload } from './chat-outbox.js';
import { resetFeedStoreForTests, useFeedStore } from './store.js';
import { resetChatUiStoreForTests, useChatUiStore } from './ui-store.js';

vi.mock('sonner', () => {
  const fn = Object.assign(vi.fn(), { error: vi.fn() });
  return { toast: fn };
});

const REF: SessionRef = { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-01' };
const KEY = refKey(REF);
const AT = '2026-10-16T10:00:00.000Z';

let bridge: FakeBridge;
let deps: SendWithToastDeps;

const prompt = (id: string, text: string): FeedItem => ({ id, at: AT, kind: 'prompt', text, images: 0 });
const turn = (id: string): FeedItem => ({ id, at: AT, kind: 'turn', durationMs: 1000 });

function setFeed(items: FeedItem[], conversation?: FeedConversation): void {
  useFeedStore.setState({ feeds: { [KEY]: { items, revision: 1, mode: null, decisions: null, status: 'ready',
    ...(conversation === undefined ? {} : { conversation }),
  } } });
}

const REQUESTED_AT = 1_760_000_000_000;

const item = (text: string): OutboxItem<ChatOutboxPayload> => ({
  id: 'o1',
  status: 'pending',
  payload: { ref: REF, text, deps, requestedAt: REQUESTED_AT },
});

beforeEach(() => {
  bridge = createFakeBridge();
  deps = { bridge, session: () => null, openSession: () => undefined };
  resetFeedStoreForTests();
  resetChatUiStoreForTests();
  chatOutbox.resetForTests();
  useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  chatOutbox.resetForTests();
  useHostStore.setState(useHostStore.getInitialState(), true);
  useWorksStore.setState(useWorksStore.getInitialState(), true);
  useActivityStore.setState({ byRef: {}, loaded: false });
});

describe('promptMatches — подтверждение принятого CLI сообщения', () => {
  const pointer = 'New messages (1). Call check_inbox.';

  it('Codex объединяет старые указатели и сообщение человека в один промпт', () => {
    const text = 'Замеры:\n\n| CPU | Time |\n| --- | --- |\n| 12 | 30 |\n\nвот что еще нашли';
    expect(promptMatches(`${pointer}\n${pointer}\n${text}\n${pointer}`, text)).toBe(true);
    expect(promptMatches(`${pointer}\n${text}`, text)).toBe(true);
    expect(promptMatches(text, text)).toBe(true);
    expect(promptMatches(`New messages (2) in r-01 "Review". Call check_inbox.\n\n${text}\n\n${pointer}`, text)).toBe(true);
  });

  it('подтверждает склейку по якорям, но не вхождение внутри чужой строки', () => {
    expect(promptMatches(`${pointer}\nquoted: next\n${pointer}`, 'next')).toBe(false);
    expect(promptMatches(`${pointer}\nnext\nsomething else\n${pointer}`, 'next')).toBe(true);
    expect(promptMatches(pointer, 'next')).toBe(false);
    expect(promptMatches(pointer, pointer)).toBe(true);
    expect(promptMatches('quoted next suffix', 'next')).toBe(false);
    expect(promptMatches('Call check_inbox.next', 'next')).toBe(true);
    expect(promptMatches('  next\r\nsuffix  ', ' next ')).toBe(true);
    expect(promptMatches('', '')).toBe(false);
    expect(promptMatches('other', '  ')).toBe(false);
  });
});

describe('attemptChatSend', () => {
  it('pty.send уходит с requestedAt из payload (метка нажатия Send, а не момента вызова)', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    await attemptChatSend(KEY, item('next'));
    expect(bridge.calls).toEqual([{ method: 'pty.send', params: { ref: REF, text: 'next', submit: true, requestedAt: REQUESTED_AT } }]);
  });

  it('ушло без хода — sent, сообщение ждёт своего промпта без тоста', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([prompt('p1', 'go'), turn('u1')]);
    expect(await attemptChatSend(KEY, item('next'))).toEqual({ kind: 'sent' });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id: 'o1', state: 'submitted', text: 'next' }]);
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('ушло во время хода — sent и серый «Queued» с тем же id', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([prompt('p0', 'next'), turn('u0'), prompt('p1', 'go')]);
    expect(await attemptChatSend(KEY, item('next'))).toEqual({ kind: 'sent' });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id: 'o1', state: 'queued', text: 'next' }]);
  });

  it('склеенный текст подтверждает по одной отправке, пустые промпты не мешают', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([]);
    await attemptChatSend(KEY, item('  next  '));
    await attemptChatSend(KEY, { ...item('next'), id: 'o2' });
    setFeed([prompt('empty', '  '), prompt('p1', 'Call check_inbox.next')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([
      { id: 'o1', state: 'confirmed', promptId: 'p1' }, { id: 'o2', state: 'submitted' },
    ]);
    setFeed([prompt('empty', ''), prompt('p1', 'Call check_inbox.next'), prompt('p2', ' next\nsuffix ')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([
      { id: 'o1', state: 'confirmed', promptId: 'p1' }, { id: 'o2', state: 'confirmed', promptId: 'p2' },
    ]);
  });

  it('пустая отправка не подтверждается даже непустым промптом', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([]);
    await attemptChatSend(KEY, item('  '));
    setFeed([prompt('empty', ''), prompt('p1', 'other')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted' }]);
  });

  it.each(['idle', 'unseen'] as const)('после working → %s сохраняет local и связывает поздний промпт', async (activity) => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([]);
    await attemptChatSend(KEY, item('next'));
    const update = (value: 'working' | 'idle' | 'unseen'): void => {
      useActivityStore.setState({ byRef: activityMap([makeActivity(REF, value)]), loaded: true });
    };
    update(activity);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted' }]);
    update('working');
    // Событие другой сессии и повтор стора не завершают ход этой сессии.
    useActivityStore.setState((state) => ({ byRef: { ...state.byRef, ...activityMap([makeActivity({ ...REF, sessionId: 's-other' }, 'idle')]) } }));
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted' }]);
    update(activity);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id: 'o1', state: 'local', text: 'next' }]);
    setFeed([prompt('p1', 'prefix next')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id: 'o1', state: 'confirmed', promptId: 'p1' }]);
    setFeed([prompt('p2', 'next')]);
    expect(useChatUiStore.getState().promptEchoes[KEY] ?? []).toEqual([]);
  });

  it('queued после активного хода становится local на первом idle', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([prompt('p0', 'go')]);
    await attemptChatSend(KEY, item('next'));
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'local' }]);
  });

  it('базис берётся при успешном исходе: working начался пока pty.send отвечал', async () => {
    let answer!: (value: { inserted: boolean; submitted: boolean; reason: null }) => void;
    bridge.setHandler('pty.send', () => new Promise((resolve) => { answer = resolve; }));
    setFeed([]);
    const sending = attemptChatSend(KEY, item('next'));
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    answer({ inserted: true, submitted: true, reason: null });
    await sending;
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'local' }]);
  });

  it('sending не использует события активности до успешного исхода', async () => {
    let answer!: (value: { inserted: boolean; submitted: boolean; reason: null }) => void;
    bridge.setHandler('pty.send', () => new Promise((resolve) => { answer = resolve; }));
    setFeed([]);
    const sending = attemptChatSend(KEY, item('next'));
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'sending' }]);
    answer({ inserted: true, submitted: true, reason: null });
    await sending;
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted' }]);
  });

  it('background-only working does not arm the idle fallback', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([]);
    await attemptChatSend(KEY, item('next'));
    const activity = makeActivity(REF, 'working');
    activity.activity.heldByBackground = true;
    useActivityStore.setState({ byRef: activityMap([activity]), loaded: true });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted' }]);
  });

  it('local slash-command echoes survive the unconfirmed cleanup', async () => {
    vi.useFakeTimers();
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    setFeed([]);
    await attemptChatSend(KEY, item('/clear'));
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    await vi.advanceTimersByTimeAsync(CHAT_AWAIT_PROMPT_MS);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'local', text: '/clear' }]);
  });

  it('busy — retry без тоста; wait — ровно CHAT_RETRY_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'busy' }));
    const result = await attemptChatSend(KEY, item('later'));
    expect(result.kind).toBe('retry');
    expect(toast.error).not.toHaveBeenCalled();
    let done = false;
    if (result.kind === 'retry') void result.wait().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('blocked — retry без тоста; wait не раньше CHAT_RETRY_MS и пока сессия blocked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'blocked')]), loaded: true });
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'blocked' }));
    const result = await attemptChatSend(KEY, item('later'));
    expect(result.kind).toBe('retry');
    expect(toast.error).not.toHaveBeenCalled();
    let done = false;
    if (result.kind === 'retry') void result.wait().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS * 5);
    expect(done).toBe(false);
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it('blocked, а окно ещё не видит blocked — всё равно не чаще раза в CHAT_RETRY_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'blocked' }));
    const result = await attemptChatSend(KEY, item('later'));
    let done = false;
    if (result.kind === 'retry') void result.wait().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('вставлено без Enter (draft) — sent и прежний тост', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: false, reason: 'draft' }));
    expect(await attemptChatSend(KEY, item('later'))).toEqual({ kind: 'sent' });
    expect(vi.mocked(toast).mock.calls.map((call) => call[0])).toEqual([S.send.insertedDraft('S01')]);
  });

  it('сессии нет (not_found) — failed и тост «не запущена»', async () => {
    bridge.setHandler('pty.send', () => {
      throw Object.assign(new Error('нет'), { code: 'not_found', message: 'нет' });
    });
    expect(await attemptChatSend(KEY, item('later'))).toEqual({ kind: 'failed' });
    expect(vi.mocked(toast.error).mock.calls.map((call) => call[0])).toEqual([S.send.notRunning('S01')]);
  });

  it('no-paste-mode — failed и прежний тост', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'no-paste-mode' }));
    expect(await attemptChatSend(KEY, item('later'))).toEqual({ kind: 'failed' });
    expect(vi.mocked(toast.error).mock.calls.map((call) => call[0])).toEqual([S.send.noPasteMode('S01')]);
  });
});

describe('chatOutbox — затвор на время хода', () => {
  const sentTexts = (): string[] => bridge.calls.filter((call) => call.method === 'pty.send').map((call) => (call.params as { text: string }).text);
  const payload = (text: string, now?: boolean): ChatOutboxPayload => ({
    ref: REF,
    text,
    deps,
    requestedAt: REQUESTED_AT,
    ...(now === undefined ? {} : { now }),
  });
  const live = (): void => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-01', 'S01')] })] });
  };
  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
  });

  const bind = (provider: 'codex' | 'claude', providerSessionId: string | null, replaced = false): void => {
    const session = makeSession('s-01', 'S01', {
      provider, providerSessionId,
      ...(replaced ? { agentRevision: 'replacement-agent' } : {}),
    });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })] });
  };

  it.each([
    { provider: 'claude' as const, thread: 'thread-a', replaced: false },
    { provider: 'codex' as const, thread: 'thread-b', replaced: false },
    { provider: 'codex' as const, thread: 'thread-a', replaced: true },
  ])('clears old receipts and unsent deliveries on $provider/$thread (agent replaced=$replaced)', async ({ provider, thread, replaced }) => {
    bind('codex', 'thread-a');
    setFeed([]);
    useChatUiStore.getState().setDraft(KEY, 'unsent draft');
    chatOutbox.enqueue(KEY, payload('confirmed'));
    await flush();
    setFeed([prompt('p1', 'confirmed')]);
    chatOutbox.enqueue(KEY, payload('old queued prompt'));
    expect(chatOutbox.items(KEY)).toHaveLength(1);

    bind(provider, thread, replaced);
    setFeed([prompt('p1', 'new conversation'), turn('done')]);
    await flush();
    expect(useChatUiStore.getState().promptEchoes[KEY] ?? []).toEqual([]);
    expect(chatOutbox.items(KEY)).toEqual([]);
    expect(sentTexts()).toEqual(['confirmed']);
    expect(useChatUiStore.getState().drafts[KEY]).toBe('unsent draft');
  });

  it('drops a receipt on a reused feed ID even before the map catches up', async () => {
    bind('codex', 'thread-a');
    vi.setSystemTime(Date.parse(AT) + 60_000);
    setFeed([]);
    const id = chatOutbox.enqueue(KEY, payload('old prompt'));
    await flush();
    setFeed([{ ...prompt('p1', 'old prompt'), at: new Date(Date.now() + 1).toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);
    setFeed([{ ...prompt('p1', 'new prompt'), at: new Date(Date.now() + 2).toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY] ?? []).toEqual([]);
  });

  it('does not transfer a confirmed old receipt to identical text with a reused ID', async () => {
    bind('codex', 'thread-a');
    vi.setSystemTime(Date.parse(AT) + 60_000);
    setFeed([]);
    const id = chatOutbox.enqueue(KEY, payload('repeat'));
    await flush();
    setFeed([{ ...prompt('p1', 'repeat'), at: new Date(Date.now() + 1).toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);

    bind('codex', 'thread-b');
    setFeed([{ ...prompt('p1', 'repeat'), at: new Date(Date.now() + 2).toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY] ?? []).toEqual([]);
  });

  it('does not give an old unconfirmed send a receipt in the replacement root', async () => {
    bind('codex', 'thread-a');
    vi.setSystemTime(Date.parse(AT) + 60_000);
    setFeed([prompt('p0', 'old conversation'), turn('done')]);
    chatOutbox.enqueue(KEY, payload('repeat'));
    await flush();
    bind('codex', 'thread-b');
    setFeed([{ ...prompt('p0', 'repeat'), at: new Date(Date.now() + 1).toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY] ?? []).toEqual([]);
  });

  it.each(['feed first', 'map first'] as const)('fences stale deliveries and preserves current ones with %s', async (order) => {
    const owner = (providerSessionId: string): FeedConversation => ({ provider: 'codex', providerSessionId, agentRevision: null });
    bind('codex', 'thread-a');
    setFeed([prompt('p1', 'old running turn')], owner('thread-a'));
    chatOutbox.enqueue(KEY, payload('old queued prompt'));
    expect(sentTexts()).toEqual([]);

    if (order === 'feed first') setFeed([], owner('thread-b'));
    else bind('codex', 'thread-b');

    expect(chatOutbox.items(KEY)).toEqual([]);
    const id = chatOutbox.enqueue(KEY, payload('current prompt'));
    await flush();
    expect(sentTexts()).toEqual(['current prompt']);

    if (order === 'feed first') bind('codex', 'thread-b');
    else {
      setFeed([prompt('p1', 'another delayed old row')], owner('thread-a'));
      expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'submitted' }]);
    }
    setFeed([{ ...prompt('p1', 'current prompt'), at: new Date().toISOString() }], owner('thread-b'));
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);
    expect(sentTexts()).toEqual(['current prompt']);
  });

  it('preserves the first Chat delivery made after a map-first rotation', async () => {
    bind('codex', 'thread-a');
    setFeed([prompt('p1', 'old running turn')], { provider: 'codex', providerSessionId: 'thread-a', agentRevision: null });
    bind('codex', 'thread-b');
    const id = chatOutbox.enqueue(KEY, payload('first after map'));
    await flush();
    expect(sentTexts()).toEqual(['first after map']);

    setFeed([{ ...prompt('p1', 'first after map'), at: new Date().toISOString() }],
      { provider: 'codex', providerSessionId: 'thread-b', agentRevision: null });
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);
  });

  it('does not retry a send already confirmed by the feed when a late busy reply arrives', async () => {
    bind('codex', 'thread-a');
    setFeed([]);
    let reply!: () => void;
    bridge.setHandler('pty.send', () => new Promise(resolve => {
      reply = () => resolve({ inserted: false, submitted: false, reason: 'busy' });
    }));
    const id = chatOutbox.enqueue(KEY, payload('accepted'));
    setFeed([prompt('p1', 'accepted')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed' }]);
    reply();
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS);
    expect(sentTexts()).toEqual(['accepted']);
    expect(chatOutbox.items(KEY)).toEqual([]);
  });

  it('does not retry an old in-flight send or block current outbox work after takeover', async () => {
    bind('codex', 'thread-a');
    setFeed([]);
    let reply!: () => void;
    bridge.setHandler('pty.send', (params) => params.text !== 'old'
      ? { inserted: true, submitted: true, reason: null }
      : new Promise(resolve => { reply = () => resolve({ inserted: false, submitted: false, reason: 'busy' }); }));
    chatOutbox.enqueue(KEY, payload('old'));
    bind('claude', 'thread-b');
    setFeed([]);
    chatOutbox.enqueue(KEY, payload('current'));
    reply();
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS);
    expect(sentTexts()).toEqual(['old', 'current']);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted', text: 'current' }]);
  });

  it('does not clear deliveries when a new session receives its first provider conversation ID', async () => {
    bind('codex', null);
    setFeed([]);
    const id = chatOutbox.enqueue(KEY, payload('opening prompt'));
    await flush();
    bind('codex', 'first-thread');
    setFeed([prompt('first-prompt', 'opening prompt')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'first-prompt' }]);
  });

  it('blocked-цикл: отметка retrying ставится, × убирает сообщение, повторы прекращаются, следующее уходит', async () => {
    let reason: 'blocked' | null = 'blocked';
    bridge.setHandler('pty.send', () =>
      reason === null ? { inserted: true, submitted: true, reason: null } : { inserted: false, submitted: false, reason },
    );
    const id = chatOutbox.enqueue(KEY, payload('stuck'));
    chatOutbox.enqueue(KEY, payload('next'));
    await flush();
    expect(chatOutbox.store.getState().retrying[KEY]).toBe(id);
    expect(sentTexts()).toEqual(['stuck']);
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS);
    expect(sentTexts()).toEqual(['stuck', 'stuck']);
    reason = null;
    chatOutbox.remove(KEY, id);
    await flush();
    expect(chatOutbox.items(KEY).map((entry) => entry.payload.text)).not.toContain('stuck');
    await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS * 3);
    expect(sentTexts()).toEqual(['stuck', 'stuck', 'next']);
  });

  it('живая сессия с идущим ходом: сообщение не уходит; ход закрылся — уходит', async () => {
    live();
    setFeed([prompt('p1', 'go')]);
    chatOutbox.enqueue(KEY, payload('later'));
    await flush();
    expect(sentTexts()).toEqual([]);
    expect(chatOutbox.items(KEY)).toHaveLength(1);
    setFeed([prompt('p1', 'go'), turn('u1')]);
    await flush();
    expect(sentTexts()).toEqual(['later']);
  });

  it('now: уходит несмотря на ход и становится серым «Queued» CLI', async () => {
    live();
    setFeed([prompt('p1', 'go')]);
    const id = chatOutbox.enqueue(KEY, payload('urgent', true));
    await flush();
    expect(sentTexts()).toEqual(['urgent']);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'queued', text: 'urgent' }]);
  });

  it('сессия не живая: ход в ленте очередь не держит', async () => {
    setFeed([prompt('p1', 'go')]);
    chatOutbox.enqueue(KEY, payload('now'));
    await flush();
    expect(sentTexts()).toEqual(['now']);
  });

  it('после отправки без хода следующее ждёт промпт и закрытие его хода', async () => {
    live();
    setFeed([]);
    chatOutbox.enqueue(KEY, payload('one'));
    await flush();
    chatOutbox.enqueue(KEY, payload('two'));
    await flush();
    expect(sentTexts()).toEqual(['one']);
    setFeed([prompt('p1', 'one')]);
    await flush();
    expect(sentTexts()).toEqual(['one']);
    setFeed([prompt('p1', 'one'), turn('u1')]);
    await flush();
    expect(sentTexts()).toEqual(['one', 'two']);
  });

  it('слэш-команда без записи снимается через CHAT_AWAIT_PROMPT_MS, следующее сообщение уходит', async () => {
    live();
    setFeed([]);
    chatOutbox.enqueue(KEY, payload('/clear'));
    await flush();
    chatOutbox.enqueue(KEY, payload('two'));
    await vi.advanceTimersByTimeAsync(CHAT_AWAIT_PROMPT_MS - 1);
    expect(sentTexts()).toEqual(['/clear']);
    await vi.advanceTimersByTimeAsync(1);
    expect(sentTexts()).toEqual(['/clear', 'two']);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted', text: 'two' }]);
  });

  it('промпт может прийти позже паузы затвора: обычное сообщение ещё ждёт записи', async () => {
    live();
    setFeed([]);
    const id = chatOutbox.enqueue(KEY, payload('slow'));
    await vi.advanceTimersByTimeAsync(2 * CHAT_AWAIT_PROMPT_MS);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'submitted', text: 'slow' }]);
    setFeed([prompt('p1', 'slow')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);
  });

  it.each(['codex', 'kimi'] as const)('a batched %s receipt releases the next send immediately, even before the PTY reply', async provider => {
    live();
    deps.session = () => makeSession('s-01', provider, { provider });
    useHostStore.setState({ status: { state: 'connected', methods: [], features: ['kimi-shared-terminal'], hostVersion: 'test' } });
    const batchId = provider === 'kimi' ? 'kimi-native:session_test:prompt:receipt' : 'prompt:batch';
    const earlier = prompt('old', 'Earlier turn');
    setFeed([earlier]);
    const first = chatOutbox.enqueue(KEY, payload('first', true));
    await flush();
    setFeed([earlier, turn('end')]);
    let acknowledge!: () => void;
    bridge.setHandler('pty.send', params => params.text === 'second'
      ? new Promise(resolve => { acknowledge = () => resolve({ inserted: true, submitted: true, reason: null }); })
      : { inserted: true, submitted: true, reason: null });
    const second = chatOutbox.enqueue(KEY, payload('second'));
    chatOutbox.enqueue(KEY, payload('third'));
    await flush();
    expect(sentTexts()).toEqual(['first', 'second']);
    setFeed([earlier, turn('end'), prompt(batchId, 'second\nNew messages (1). Call check_inbox.\nfirst'), turn('done')]);
    acknowledge();
    await flush();
    expect(sentTexts()).toEqual(['first', 'second', 'third']);
    expect(useChatUiStore.getState().promptEchoes[KEY]?.slice(0, 2)).toMatchObject([
      { id: first, state: 'confirmed', promptId: batchId },
      { id: second, state: 'confirmed', promptId: batchId },
    ]);
  });

  it.each(['codex', 'claude', 'kimi'] as const)('batch receipts consume one identical send per occurrence (%s)', async provider => {
    deps.session = () => makeSession('s-01', provider, { provider });
    const old = prompt('old', 'again\nagain\nlast');
    setFeed([old]);
    for (const [id, value] of ['again', 'again', 'again', 'last'].entries()) {
      await attemptChatSend(KEY, { ...item(value), id: String(id) });
    }
    const states = () => useChatUiStore.getState().promptEchoes[KEY]?.map(entry => entry.state);
    const batch = prompt('new', 'again\r\nagain\r\nlast');
    setFeed([old, batch]);
    setFeed([old, batch, turn('done')]);
    expect(states()).toEqual(['confirmed', 'confirmed', 'queued', 'confirmed']);
    setFeed([old, batch, turn('done'), prompt('separate', 'again')]);
    expect(states()).toEqual(Array(4).fill('confirmed'));
    expect(sentTexts()).toEqual(['again', 'again', 'again', 'last']);
  });

  it.each([true, false])('batch receipts match distinct sends without a provider gate (shared=%s)', async shared => {
    useHostStore.setState({ status: { state: 'connected', methods: [], features: shared ? ['kimi-shared-terminal'] : [], hostVersion: 'test' } });
    deps.session = () => makeSession('s-01', 'Kimi', { provider: 'kimi' });
    const batch = 'attachment\n\nfeedback';
    const old = prompt('kimi-native:session_test:prompt:old', batch);
    setFeed([old]);
    await attemptChatSend(KEY, { ...item('attachment'), id: 'a' });
    await attemptChatSend(KEY, { ...item('feedback'), id: 'b' });
    const accepted = prompt('prompt:other-provider', batch);
    setFeed([old, accepted]);
    setFeed([old, accepted, turn('done')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([
      { id: 'a', state: 'confirmed', promptId: accepted.id },
      { id: 'b', state: 'confirmed', promptId: accepted.id },
    ]);
    expect(sentTexts()).toEqual(['attachment', 'feedback']);
  });

  it('после отправки без открытой ленты повтор из старого снимка не считается новым промптом', async () => {
    vi.setSystemTime(Date.parse(AT) + 60_000);
    const id = chatOutbox.enqueue(KEY, payload('repeat'));
    await flush();
    setFeed([prompt('p0', 'repeat'), turn('u0')]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'submitted' }]);
    setFeed([prompt('p0', 'repeat'), turn('u0'), { ...prompt('p1', 'repeat'), at: new Date().toISOString() }]);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ id, state: 'confirmed', promptId: 'p1' }]);
  });

  it('ленты нет, активность working: сообщение не уходит; activity стала idle — уходит', async () => {
    live();
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    chatOutbox.enqueue(KEY, payload('later'));
    await flush();
    expect(sentTexts()).toEqual([]);
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
    await flush();
    expect(sentTexts()).toEqual(['later']);
  });

  it('ход идёт, ленту убрали из стора (закрыли вкладку), активность working: всё ещё не уходит', async () => {
    live();
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    setFeed([prompt('p1', 'go')]);
    chatOutbox.enqueue(KEY, payload('later'));
    await flush();
    useFeedStore.setState({ feeds: {} });
    await flush();
    expect(sentTexts()).toEqual([]);
  });

  describe('сжатие контекста (metrics.compaction)', () => {
    const compactNotice = (id: string, phase: 'pre' | 'post'): FeedItem => ({ id, at: AT, kind: 'notice', notice: { type: 'compact', phase, trigger: 'manual' } });
    // Хост напечатал `/compact`: в ленте слэш-команда и заметка сжатия, хода по ней нет (`turnActive` — false).
    const compactFeed = [prompt('p0', 'go'), turn('u0'), prompt('p1', '/compact'), compactNotice('n1', 'pre')];
    const compaction = (phase: CompactionPhase | null): void => {
      const metrics: LiveMetrics = { tokensIn: null, tokensOut: null, durationMs: null, unread: 0, subagents: 0, model: null, compaction: phase };
      useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle', { metrics })]), loaded: true });
    };

    it.each([
      { phase: 'pending' as const, feed: [prompt('p0', 'go'), turn('u0')] },
      { phase: 'running' as const, feed: compactFeed },
    ])('сжатие $phase: сообщение ждёт окном, а не в полёте, — pty.send не зовётся', async ({ phase, feed }) => {
      live();
      setFeed(feed);
      compaction(phase);
      chatOutbox.enqueue(KEY, payload('later'));
      await vi.advanceTimersByTimeAsync(CHAT_RETRY_MS * 3);
      expect(sentTexts()).toEqual([]);
      expect(chatOutbox.items(KEY).map((entry) => entry.status)).toEqual(['pending']);
      expect(chatOutbox.store.getState().flying[KEY]).toBeUndefined();
    });

    it('сжатие кончилось — ждавшее сообщение уходит ровно один раз', async () => {
      live();
      // Пока сжатие держит сессию (`sessions.exclusive`), хост отказывает `blocked`.
      let held = true;
      bridge.setHandler('pty.send', () => (held ? { inserted: false, submitted: false, reason: 'blocked' } : { inserted: true, submitted: true, reason: null }));
      setFeed(compactFeed);
      compaction('running');
      chatOutbox.enqueue(KEY, payload('later'));
      await flush();
      expect(sentTexts()).toEqual([]);
      held = false;
      setFeed([...compactFeed, compactNotice('n2', 'post')]);
      compaction('compacted');
      await flush();
      expect(sentTexts()).toEqual(['later']);
      expect(chatOutbox.items(KEY)).toEqual([]);
      setFeed([...compactFeed, compactNotice('n2', 'post'), prompt('p2', 'later'), turn('u2')]);
      compaction(null);
      await vi.advanceTimersByTimeAsync(CHAT_AWAIT_PROMPT_MS + CHAT_RETRY_MS);
      expect(sentTexts()).toEqual(['later']);
    });
  });

  it('скрытая лента ждёт показа (loading, элементы заморожены с идущим ходом), активность idle: сообщение уходит', async () => {
    live();
    useFeedStore.setState({ feeds: { [KEY]: { items: [prompt('p1', 'go')], revision: 3, mode: null, decisions: null, status: 'loading' } } });
    chatOutbox.enqueue(KEY, payload('later'));
    await flush();
    expect(sentTexts()).toEqual(['later']);
  });

  it('скрытая лента (loading, заморожен идущий ход), активность idle: отправка не пишет серый «Queued» и ждёт промпт', async () => {
    live();
    useFeedStore.setState({ feeds: { [KEY]: { items: [prompt('p1', 'go')], revision: 3, mode: null, decisions: null, status: 'loading' } } });
    chatOutbox.enqueue(KEY, payload('one'));
    await flush();
    expect(sentTexts()).toEqual(['one']);
    expect(useChatUiStore.getState().promptEchoes[KEY]).toMatchObject([{ state: 'submitted', text: 'one' }]);
    // awaitPrompt сработал: следующее сообщение ждёт промпт первого и не уходит.
    chatOutbox.enqueue(KEY, payload('two'));
    await flush();
    expect(sentTexts()).toEqual(['one']);
  });

  it('лента грузится (loading), активность idle: сообщение уходит', async () => {
    live();
    useFeedStore.setState({ feeds: { [KEY]: { items: [], revision: 0, mode: null, decisions: null, status: 'loading' } } });
    chatOutbox.enqueue(KEY, payload('later'));
    await flush();
    expect(sentTexts()).toEqual(['later']);
  });
});

