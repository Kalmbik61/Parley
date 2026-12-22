/** Обычный чат у владельца гостевой сессии с терминалом (`guest-chat.tsx`). Все данные выдуманные. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FeedItem } from '@parley/core';
import { refKey, type GuestOwnerResults, type SessionRef } from '@parley/protocol';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { setAppLocale } from '../../shared/app-locale.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useWorksStore } from '../store/works.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { ChatView } from './ChatView.js';
import { chatOutbox } from './chat-outbox.js';
import { resetCapabilitiesStoreForTests } from './capabilities-store.js';
import { compositeOver, contrastRatio } from '../test-utils/contrast.js';
import { parseTokens, resolveColor } from '../test-utils/css-tokens.js';
import { resetGuestChatForTests } from './guest-chat.js';
import { guestAuthorLabel } from './guest-owner.js';
import { resetFeedStoreForTests, useFeedStore } from './store.js';
import { resetChatUiStoreForTests, useChatUiStore } from './ui-store.js';

/** Пропсы каждого рендера `FeedList`. */
const feedProps = vi.hoisted(() => [] as object[]);
vi.mock('./FeedList.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FeedList.js')>();
  return { ...actual, FeedList: (props: Parameters<typeof actual.FeedList>[0]) => { feedProps.push(props); return <actual.FeedList {...props} />; } };
});
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('../components/dialogs/GuestAccess.js', () => ({ GuestAccessBar: () => <div data-testid="guest-access-bar" /> }));

type Status = GuestOwnerResults['guest.sessions.status'];
const REF: SessionRef = { projectPath: '/tmp/synthetic', workId: 'w-01', sessionId: 's-01' };
const KEY = refKey(REF);
const at = (minute: number): string => `2026-10-01T10:0${minute}:00.000Z`;
const row = (seq: number, id: string, kind: 'owner' | 'guest' | 'system', text: string, extra: Partial<GuestChatMessage> = {}): GuestChatMessage => ({
  type: 'chat.message', seq, id, author: { kind, name: kind === 'guest' ? 'Visitor' : kind === 'owner' ? 'Owner' : 'Parley' }, text, attachmentIds: [], ...extra,
});
const round = (id: string, text: string, minute: number): FeedItem => ({ id: `feed_${id}`, at: at(minute), kind: 'prompt', images: 0,
  text: JSON.stringify({ type: 'parley.guest.turn', id, author: { kind: 'owner', name: 'Spoofed' }, text, attachmentIds: [] }) });

let bridge: FakeBridge;
let status: Status;
let rows: GuestChatMessage[];
let request: ReturnType<typeof vi.fn<(params: { ref: SessionRef; message: GuestClientMessage; expectedPhase?: string }) => Promise<GuestServerMessage>>>;
let failSends = 0;
let dispose: (() => void) | undefined;
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.getAttribute('data-testid') === 'chat-feed' ? 600 : 0; },
  });
  setAppLocale('en');
  resetFeedStoreForTests();
  resetChatUiStoreForTests();
  resetGuestChatForTests();
  chatOutbox.resetForTests();
  resetCapabilitiesStoreForTests();
  failSends = 0;
  rows = [];
  status = { state: 'shared', sharedSeq: 2, closedSeq: null, result: { state: 'none' }, continuation: { available: true } };
  bridge = createFakeBridge();
  request = vi.fn(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
    switch (message.type) {
      case 'chat.history': {
        const messages = rows.filter(item => item.seq > message.afterSeq);
        return { type: 'chat.history', messages, nextSeq: messages.at(-1)?.seq ?? message.afterSeq, hasMore: false };
      }
      case 'chat.send':
        if (failSends > 0) { failSends--; throw new Error('synthetic disconnect'); }
        return { type: 'chat.ack', id: 'accepted', seq: 90, clientMsgId: message.clientMsgId, delivery: 'queued' };
      case 'attachment.start': return { type: 'attachment.ack', attachmentId: message.attachmentId, index: 0 };
      case 'attachment.chunk': return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.index + 1 };
      case 'attachment.complete': return { type: 'attachment.ack', attachmentId: message.attachmentId, index: 1 };
      default: throw new Error('unexpected synthetic request');
    }
  });
  Object.assign(bridge, { guest: { status: vi.fn(async () => ({ ...status })), request } });
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...REQUIRED_METHODS, 'feed.snapshot', 'feed.subscribe',
    'feed.unsubscribe', 'feed.decide', 'feed.interrupt', 'sessions.setMode', 'sessions.setModel', 'sessions.setEffort', 'sessions.switchAgent', 'capabilities.list'] } });
  useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude Code', available: true, version: '2.1.286', limits: null,
    models: [{ id: 'model-a', label: 'Model A' }] }], loaded: true });
  useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
  useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath,
    sessions: [makeSession(REF.sessionId, 'Guest copy', { guest: { state: 'shared' } })] })] });
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  dispose?.();
  if (originalOffsetHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  resetFeedStoreForTests();
  resetChatUiStoreForTests();
  resetGuestChatForTests();
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [], loaded: false });
  useActivityStore.setState({ byRef: {}, loaded: false });
  useWorksStore.setState(useWorksStore.getInitialState(), true);
});

async function open(items: FeedItem[] = []): Promise<void> {
  bridge.setHandler('feed.subscribe', () => ({ ok: true }));
  bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
  bridge.setHandler('feed.snapshot', () => ({ schemaVersion: 1, mode: 'default', revision: 1, decisions: 'window', items }));
  dispose = useFeedStore.getState().init(bridge);
  useFeedStore.getState().open(REF);
  render(<ChatView workKey={`${REF.projectPath} ${REF.workId}`} tab={{ kind: 'terminal', id: 't', sessionId: REF.sessionId, view: 'chat' }} sessionRef={REF}
    visible live bridge={bridge} sendDeps={{ bridge, session: () => null, openSession: () => undefined }} provider="claude" storedModel={null} storedEffort={null} />);
  await waitFor(() => expect(screen.getByTestId('guest-chat-audience').textContent).not.toBe('Sending is paused'));
  expect(within(screen.getByTestId('chat-composer')).getByTestId('guest-chat-audience')).toBeTruthy();
  await waitFor(() => expect(useFeedStore.getState().feeds[KEY]?.status).toBe('ready'));
}
const field = (): HTMLTextAreaElement => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to Claude' });
function submit(text: string): void {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.keyDown(field(), { key: 'Enter' });
}
const sent = () => request.mock.calls.map(([params]) => params).filter(params => params.message.type === 'chat.send');
const pty = () => [...bridge.calls, ...bridge.notified].filter(call => call.method === 'pty.send' || call.method === 'pty.input');
const bubble = (text: string): HTMLElement => screen.getByText(text).closest<HTMLElement>('[data-testid="chat-prompt"], [data-testid="chat-queued"]')!;

/** `60.6% 0.25 292.717` → `#rrggbb` (матрицы OKLab, CSS Color 4). */
function oklchToHex(value: string): string {
  const [l, c, h] = value.split(/\s+/).map(part => (part.endsWith('%') ? Number.parseFloat(part) / 100 : Number(part))) as [number, number, number];
  const a = c * Math.cos(h * Math.PI / 180), b = c * Math.sin(h * Math.PI / 180);
  const [x, y, z] = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b].map(v => v ** 3) as [number, number, number];
  return `#${[4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z]
    .map(v => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055))).toString(16).padStart(2, '0')).join('')}`;
}

describe('guest session in the ordinary chat', () => {
  it('sends through the guest journal only and offers none of the menus the host refuses', async () => {
    await open([{ id: 'p', at: at(1), kind: 'prompt', text: 'typed in terminal', images: 0 }]);
    expect(screen.queryByTestId('chat-mode')).toBeNull();
    expect(screen.queryByTestId('chat-model')).toBeNull();
    expect(screen.getByTestId('chat-stop')).toBeTruthy();
    submit('to the journal');
    expect(field().value).toBe('');
    expect(chatOutbox.items(KEY)).toEqual([]);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ expectedPhase: 'shared', message: { text: 'to the journal', attachmentIds: [] } });
    expect(pty()).toEqual([]);
    fireEvent.click(screen.getByTestId('chat-stop'));
    expect(bridge.calls).toContainEqual({ method: 'feed.interrupt', params: { ref: REF } });
  });

  it('offers no slash commands, because a guest round reaches the agent as JSON', async () => {
    bridge.setHandler('capabilities.list', () => ({ commands: [{ name: 'compact', description: '', terminal: false }], skills: [], agents: [] }));
    await open();
    await waitFor(() => expect(bridge.calls.some(call => call.method === 'capabilities.list')).toBe(true));
    fireEvent.change(field(), { target: { value: '/' } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('shows a round as its text with the journal author, marks private ones and puts dividers before the next round', async () => {
    rows = [row(1, 'm1', 'owner', 'preparing', { delivery: 'done' }), row(2, 'sys', 'system', 'Visitor joined'),
      row(3, 'm3', 'guest', 'hello from visitor', { delivery: 'done' }), row(4, 'end', 'system', 'Guest access ended')];
    await open([round('m1', 'preparing', 1), round('m3', 'hello from visitor', 2)]);
    await screen.findByText('Guest · Visitor');
    expect(screen.queryByText(/parley\.guest\.turn/)).toBeNull();
    expect(screen.queryByText(/Spoofed/)).toBeNull();
    expect(within(bubble('preparing')).getByText('Only you and the agent')).toBeTruthy();
    expect(within(bubble('hello from visitor')).queryByText('Only you and the agent')).toBeNull();
    const text = screen.getByTestId('chat-feed').textContent!;
    const order = ['preparing', 'Shared conversation started', 'Visitor joined the conversation', 'hello from visitor', 'Guest access ended']
      .map(part => text.indexOf(part));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('shows journal messages that are not in the feed yet with the author and delivery', async () => {
    rows = [row(3, 'm3', 'guest', 'waiting its turn', { delivery: 'queued' })];
    await open();
    const queued = await waitFor(() => bubble('waiting its turn'));
    expect(within(queued).getByText('Guest · Visitor')).toBeTruthy();
    expect(within(queued).getByText('Queued')).toBeTruthy();
  });

  it('answers a permission card from the feed', async () => {
    await open([{ id: 'card', at: at(1), kind: 'permission', cardId: 'card', toolName: 'Bash', toolInput: { command: 'ls' }, toolUseId: null, suggestions: [], notified: false, state: 'pending' }]);
    const cards = await screen.findByTestId('chat-pending-cards');
    bridge.setHandler('feed.decide', () => ({ ok: true }));
    fireEvent.click(within(cards).getByRole('button', { name: /^Allow once|^Allow$|^Yes/ }));
    expect(bridge.calls.some(call => call.method === 'feed.decide')).toBe(true);
  });

  it('retries with the same client message id', async () => {
    failSends = 1;
    await open();
    submit('try me');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect((sent()[1]!.message as { clientMsgId: string }).clientMsgId).toBe((sent()[0]!.message as { clientMsgId: string }).clientMsgId);
  });

  it('does not carry an unconfirmed message into another part of the conversation', async () => {
    status = { ...status, state: 'prepared', sharedSeq: null };
    failSends = 1;
    await open();
    submit('private words');
    await screen.findByRole('button', { name: 'Retry' });
    status = { ...status, state: 'shared', sharedSeq: 2 };
    fireEvent.focus(window);
    await screen.findByText('Not sent: another part of the conversation has started');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    const stale = bubble('private words');
    expect(within(stale).getByRole('button', { name: /copy/i })).toBeTruthy();
    submit('public words');
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toMatchObject({ expectedPhase: 'shared', message: { text: 'public words' } });
    fireEvent.click(within(stale).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('private words')).toBeNull();
  });

  it('uploads an attached file before the message instead of naming its path', async () => {
    const root = { workKey: `${REF.projectPath} ${REF.workId}`, spec: { kind: 'external' as const } };
    await open();
    const key = bridge.files.locate;
    bridge.files.locate = async (...args) => { await key(...args); return [{ root, relPath: '/tmp/synthetic-note.txt', stat: { kind: 'file', size: 2, mtimeMs: 0 } as never }]; };
    bridge.setBytes(root, '/tmp/synthetic-note.txt', new Uint8Array([104, 105]));
    useChatUiStore.getState().setAttachments(KEY, ['/tmp/synthetic-note.txt']);
    await screen.findByTestId('chat-attachments');
    submit('see file');
    await waitFor(() => expect(sent()).toHaveLength(1));
    const types = request.mock.calls.map(([params]) => params.message.type).filter(type => type !== 'chat.history');
    expect(types).toEqual(['attachment.start', 'attachment.chunk', 'attachment.complete', 'chat.send']);
    const message = sent()[0]!.message as { text: string; attachmentIds: string[] };
    expect(message.text).toBe('see file');
    expect(message.attachmentIds).toHaveLength(1);
  });

  it('returns an unsupported attachment and its text to the composer without sending', async () => {
    await open();
    useChatUiStore.getState().setAttachments(KEY, ['/tmp/synthetic.bin']);
    await screen.findByTestId('chat-attachments');
    submit('binary');
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(field().value).toBe('binary');
    expect(useChatUiStore.getState().attachments[KEY]).toEqual(['/tmp/synthetic.bin']);
    expect(sent()).toEqual([]);
  });

  it('sends a shared message again through the journal and never republishes a preparation one', async () => {
    rows = [row(1, 'm1', 'owner', 'private round', { delivery: 'done' }), row(3, 'm3', 'owner', 'shared round', { delivery: 'done', attachmentIds: ['att_1'] })];
    await open([round('m1', 'private round', 1), round('m3', 'shared round', 2), { id: 'p', at: at(3), kind: 'prompt', text: 'from terminal', images: 0 }]);
    await screen.findAllByText('Owner');
    expect(within(bubble('private round')).queryByRole('button', { name: /send again/i })).toBeNull();
    expect(within(bubble('from terminal')).queryByRole('button', { name: /send again/i })).toBeNull();
    fireEvent.click(within(bubble('shared round')).getByRole('button', { name: /send again/i }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ expectedPhase: 'shared', message: { text: 'shared round', attachmentIds: ['att_1'] } });
    expect(pty()).toEqual([]);
  });

  it('shows no journal hint above a terminal agent whose host reports no agent state', async () => {
    await open();
    expect(screen.getByTestId('guest-access-bar')).toBeTruthy();
    expect(screen.queryByTestId('guest-agent-status')).toBeNull();
  });

  it('does not rebuild the feed when a status poll brings the same status', async () => {
    rows = [row(2, 'sys', 'system', 'Visitor joined'), row(3, 'm3', 'guest', 'a round', { delivery: 'done' }), row(4, 'm4', 'guest', 'next one', { delivery: 'queued' })];
    await open([round('m3', 'a round', 1)]);
    await screen.findByText('next one');
    const inputs = ['items', 'queued', 'outbox', 'dividers', 'promptGuests'] as const;
    const before = feedProps.at(-1) as Record<string, unknown>;
    const renders = feedProps.length;
    for (let poll = 0; poll < 2; poll++) {
      const calls = vi.mocked(bridge.guest.status).mock.calls.length;
      fireEvent.focus(window);
      await waitFor(() => expect(vi.mocked(bridge.guest.status).mock.calls.length).toBeGreaterThan(calls));
    }
    await waitFor(() => expect(feedProps.length).toBeGreaterThan(renders));
    const after = feedProps.at(-1) as Record<string, unknown>;
    for (const input of inputs) expect(after[input], input).toBe(before[input]);
  });

  it('shows a round of a previous conversation as its text, not as JSON', async () => {
    rows = [row(3, 'm3', 'guest', 'from the old conversation', { delivery: 'done' })];
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...REQUIRED_METHODS, 'feed.snapshot', 'feed.history', 'feed.historyPage'] } });
    bridge.setHandler('feed.history', () => ({ segments: [{ id: 'old', provider: 'claude', model: null, providerSessionId: 'synthetic', endedAt: at(0) }] }) as never);
    bridge.setHandler('feed.historyPage', () => ({ items: [round('m3', 'from the old conversation', 0)], before: null }) as never);
    await open();
    const archived = await screen.findByTestId('chat-history-row');
    await waitFor(() => expect(within(archived).getByRole('img', { name: 'Guest' })).toBeTruthy());
    await waitFor(() => expect(within(archived).getByText('Guest · Visitor')).toBeTruthy());
    expect(within(archived).getByText('from the old conversation')).toBeTruthy();
    expect(screen.queryByText(/parley\.guest\.turn/)).toBeNull();
  });

  it('shows finished rounds the feed no longer has from the journal, in seq order, until they arrive', async () => {
    const reply = (seq: number, to: string, text: string): GuestChatMessage => ({ ...row(seq, `r${seq}`, 'system', text), author: { kind: 'agent', name: 'Agent' }, replyTo: to });
    rows = [row(1, 'm1', 'owner', 'preparing', { delivery: 'done' }), reply(2, 'm1', 'prepared answer'),
      row(3, 'sys', 'system', 'Visitor joined'), row(4, 'm4', 'guest', 'lost round', { delivery: 'done' }), reply(5, 'm4', 'lost answer'),
      row(6, 'm6', 'guest', 'kept round', { delivery: 'done' }), reply(7, 'm6', 'journal copy of kept answer'),
      row(8, 'm8', 'owner', 'broken round', { delivery: 'interrupted' }), row(9, 'm9', 'guest', 'declined round', { delivery: 'refused' })];
    status = { ...status, sharedSeq: 3 };
    await open([round('m6', 'kept round', 5), { id: 'kept-end', at: at(5), kind: 'turn', durationMs: 1000 }]);
    await screen.findByText('lost round');
    const text = (): string => screen.getByTestId('chat-feed').textContent!;
    const order = ['preparing', 'prepared answer', 'Shared conversation started', 'Visitor joined the conversation', 'lost round', 'lost answer', 'kept round', 'broken round', 'declined round']
      .map(part => text().indexOf(part));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text()).not.toContain('journal copy of kept answer');
    expect(screen.getAllByText('kept round')).toHaveLength(1);
    expect(within(bubble('preparing')).getByText('Only you and the agent')).toBeTruthy();
    expect(within(bubble('lost round')).getByRole('img', { name: 'Guest' })).toBeTruthy();
    expect(within(bubble('broken round')).getByRole('status').textContent).toBe('Interrupted');
    expect(within(bubble('declined round')).getByRole('status').textContent).toBe('Refused');
    expect(screen.queryByTestId('chat-stop')).toBeNull();
    act(() => useChatUiStore.getState().openFind(KEY));
    fireEvent.change(within(screen.getByTestId('chat-find')).getByRole('textbox'), { target: { value: 'lost answer' } });
    expect(screen.getByTestId('chat-find-count').textContent).toBe('1/1');
    act(() => useFeedStore.setState(state => ({ feeds: { ...state.feeds, [KEY]: { ...state.feeds[KEY]!, items: [round('m4', 'lost round', 4), ...state.feeds[KEY]!.items] } } })));
    await waitFor(() => expect(text()).not.toContain('lost answer'));
    expect(screen.getAllByText('lost round')).toHaveLength(1);
  });

  it.each(['guest round', 'terminal'])('keeps the running turn of the feed (%s) when the journal ends with rounds that did not finish', async (kind) => {
    rows = [row(2, 'j1', 'system', 'Visitor joined'), row(3, 'm3', 'owner', 'running now', { delivery: 'submitted' }),
      row(4, 'm4', 'guest', 'called off', { delivery: 'cancelled' }), row(5, 'm5', 'guest', 'declined', { delivery: 'refused' }),
      row(6, 'm6', 'guest', 'broken off', { delivery: 'interrupted' })];
    await open([kind === 'terminal' ? { id: 'typed', at: at(1), kind: 'prompt', text: 'running now', images: 0 } : round('m3', 'running now', 1)]);
    await screen.findByText('broken off');
    act(() => useFeedStore.setState(state => ({ feeds: { ...state.feeds, [KEY]: { ...state.feeds[KEY]!,
      items: [...state.feeds[KEY]!.items, { id: 'retry', at: at(2), kind: 'error', error: 'overloaded', message: null, retry: { delayMs: 60_000, attempt: 2, maxAttempts: 10 } }] } } })));
    expect(screen.getByTestId('chat-working').textContent).toContain('attempt 2/10');
    expect(screen.getByTestId('chat-stop')).toBeTruthy();
    expect(screen.getByTestId('chat-working')).toBeTruthy();
    for (const [text, outcome] of [['called off', 'Cancelled'], ['declined', 'Refused'], ['broken off', 'Interrupted']] as const) {
      expect(within(bubble(text)).getByRole('status').textContent).toBe(outcome);
    }
    // Только у прерванного был ход: у отменённого и отклонённого подписи исхода достаточно.
    expect(screen.getAllByText('Stopped')).toHaveLength(1);
    expect(screen.queryByText(/^Completed/)).toBeNull();
    // Пока ответ пишется, «Working…» не нужен — и строки журнала после него этого не меняют.
    act(() => useFeedStore.setState(state => ({ feeds: { ...state.feeds, [KEY]: { ...state.feeds[KEY]!,
      items: [...state.feeds[KEY]!.items, { id: 'now', at: at(3), kind: 'text', messageId: null, text: 'typing', streaming: true }] } } })));
    expect(screen.queryByTestId('chat-working')).toBeNull();
  });

  it('shows a round the feed was cut inside only once, the question above its answer', async () => {
    const reply = (seq: number, to: string, text: string): GuestChatMessage => ({ ...row(seq, `r${seq}`, 'system', text), author: { kind: 'agent', name: 'Agent' }, replyTo: to });
    rows = [row(1, 'm1', 'owner', 'cut question', { delivery: 'done' }), reply(2, 'm1', 'cut answer'), row(3, 'm3', 'owner', 'whole question', { delivery: 'done' })];
    await open([{ id: 'left', at: at(1), kind: 'text', messageId: null, text: 'cut answer', streaming: false },
      { id: 'left-end', at: at(1), kind: 'turn', durationMs: 1000 }, round('m3', 'whole question', 2)]);
    await screen.findByText('cut question');
    expect(screen.getAllByText('cut answer')).toHaveLength(1);
    const text = screen.getByTestId('chat-feed').textContent!;
    expect(text.indexOf('cut question')).toBeLessThan(text.indexOf('cut answer'));
  });

  it('leaves a round older than the loaded part of a previous conversation to its next page', async () => {
    rows = [row(1, 'm1', 'owner', 'older round', { delivery: 'done' }), row(3, 'm3', 'owner', 'loaded round', { delivery: 'done' }),
      row(5, 'm5', 'owner', 'newer round', { delivery: 'done' })];
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...REQUIRED_METHODS, 'feed.snapshot', 'feed.history', 'feed.historyPage'] } });
    bridge.setHandler('feed.history', () => ({ segments: [{ id: 'old', provider: 'claude', model: null, providerSessionId: 'synthetic', endedAt: at(0) }] }) as never);
    bridge.setHandler('feed.historyPage', () => ({ items: [round('m3', 'loaded round', 0)], before: 'earlier' }) as never);
    await open();
    await screen.findByTestId('chat-history-row');
    await screen.findByText('newer round');
    await waitFor(() => expect(screen.queryByText('older round')).toBeNull());
  });

  it('does not repeat from the journal a round that a previous conversation holds', async () => {
    rows = [row(3, 'm3', 'guest', 'from the old conversation', { delivery: 'done' })];
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...REQUIRED_METHODS, 'feed.snapshot', 'feed.history', 'feed.historyPage'] } });
    bridge.setHandler('feed.history', () => ({ segments: [{ id: 'old', provider: 'claude', model: null, providerSessionId: 'synthetic', endedAt: at(0) }] }) as never);
    bridge.setHandler('feed.historyPage', () => ({ items: [round('m3', 'from the old conversation', 0)], before: null }) as never);
    await open();
    await screen.findByTestId('chat-history-row');
    await waitFor(() => expect(screen.getAllByText('from the old conversation')).toHaveLength(1));
    expect(screen.getByText('from the old conversation').closest('[data-testid="chat-history-row"]')).not.toBeNull();
  });

  it('labels a round of an earlier access as private only when it certainly was', async () => {
    rows = [row(1, 'm1', 'owner', 'first preparation', { delivery: 'done' }), row(2, 'j1', 'system', 'Visitor joined'),
      row(3, 'm3', 'owner', 'first shared', { delivery: 'done' }), row(4, 'e1', 'system', 'Guest access ended'),
      row(5, 'm5', 'owner', 'between rounds', { delivery: 'done' }), row(6, 'j2', 'system', 'Visitor joined'),
      row(7, 'm7', 'owner', 'second shared', { delivery: 'done' }), row(8, 'e2', 'system', 'Guest access ended'),
      row(9, 'm9', 'owner', 'current preparation', { delivery: 'done' }), row(10, 'j3', 'system', 'Visitor joined')];
    status = { ...status, sharedSeq: 10 };
    await open();
    // Лента виртуальная, и все пять раундов сразу в DOM не попадают: пометки читаются из пропсов `FeedList`.
    const locked = (): boolean[] => {
      const props = feedProps.at(-1) as { items: readonly FeedItem[]; promptGuests: ReadonlyMap<string, { private?: boolean }> };
      return props.items.filter(item => item.kind === 'prompt').map(item => props.promptGuests.get(item.id)!.private === true);
    };
    await waitFor(() => expect(locked()).toEqual([true, false, false, false, true]));
  });

  it('does not send a queued message into a later access opened while the tab was closed', async () => {
    failSends = 1;
    rows = [row(2, 'j1', 'system', 'Visitor joined')];
    await open();
    submit('for the first guest');
    await screen.findByRole('button', { name: 'Retry' });
    cleanup();
    dispose?.();
    // Доступ закрыт и открыт снова: границы те же, остаётся только след в журнале.
    rows = [...rows, row(3, 'e1', 'system', 'Guest access ended')];
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText('Not sent: another part of the conversation has started');
    expect(sent()).toHaveLength(1);
  });

  it('marks a queued message stale when the next round has other boundaries', async () => {
    failSends = 1;
    await open();
    submit('for the first round');
    await screen.findByRole('button', { name: 'Retry' });
    cleanup();
    dispose?.();
    status = { ...status, sharedSeq: 7 };
    await open();
    await screen.findByText('Not sent: another part of the conversation has started');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(sent()).toHaveLength(1);
  });

  it('does not repeat the role when the guest is named after it in the window language', () => {
    setAppLocale('ru');
    expect(guestAuthorLabel({ kind: 'guest', name: 'Гость' })).toBe('Гость');
    expect(guestAuthorLabel({ kind: 'guest', name: 'Visitor' })).toBe('Гость · Visitor');
    setAppLocale('en');
  });

  it('marks guest messages by the journal role in the feed and the queue, and leaves the owner plain', async () => {
    rows = [row(3, 'm3', 'owner', 'owner round', { delivery: 'done', author: { kind: 'owner', name: 'Owner' } }),
      row(4, 'm4', 'guest', 'guest round', { delivery: 'done', author: { kind: 'guest', name: 'Owner' } }),
      row(5, 'm5', 'guest', 'waiting guest', { delivery: 'queued' })];
    await open([round('m3', 'owner round', 1), round('m4', 'guest round', 2)]);
    const bubble = (text: string): HTMLElement => screen.getByText(text).closest<HTMLElement>('[data-testid="chat-prompt"], [data-testid="chat-queued"]')!;
    await screen.findByText('waiting guest');
    await waitFor(() => expect(bubble('guest round').hasAttribute('data-guest-author')).toBe(true));
    for (const text of ['guest round', 'waiting guest']) {
      expect(bubble(text).hasAttribute('data-guest-author'), text).toBe(true);
      expect(within(bubble(text)).getByRole('img', { name: 'Guest' })).toBeTruthy();
    }
    expect(bubble('waiting guest').getAttribute('data-testid')).toBe('chat-queued');
    expect(bubble('owner round').hasAttribute('data-guest-author')).toBe(false);
    expect(within(bubble('owner round')).queryByRole('img', { name: 'Guest' })).toBeNull();
  });

  it('keeps the guest text and name readable in both themes', () => {
    const source = readFileSync('src/renderer/chat/items/PromptItem.tsx', 'utf8');
    const tint = Number(/bg-ai-action-accent\/(\d+)/.exec(source)![1]) / 100;
    const mix = Number(/var\(--ai-action-accent\)_(\d+)%,var\(--color-text\)/.exec(source)![1]) / 100;
    const tokens = parseTokens(readFileSync('src/renderer/styles/tokens.css', 'utf8'));
    // Фиолетовые ступени `--ai-action-accent` берутся из палитры Tailwind (oklch) — в tokens.css их нет.
    const palette = readFileSync(createRequire(resolve('package.json')).resolve('tailwindcss/theme.css'), 'utf8');
    for (const step of ['400', '500']) {
      (tokens.light as Map<string, string>).set(`--color-violet-${step}`, oklchToHex(new RegExp(`--color-violet-${step}: oklch\\(([^)]+)\\)`).exec(palette)![1]!));
    }
    for (const theme of ['light', 'dark'] as const) {
      const rgb = (name: string) => resolveColor(tokens, theme, name).rgb;
      const accent = rgb('--ai-action-accent');
      const name = compositeOver(accent, mix, rgb('--color-text'));
      for (const surface of ['--background', '--editor-surface']) {
        expect(contrastRatio(rgb('--foreground'), compositeOver(accent, tint, rgb(surface))), `${theme} text`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(name, rgb(surface)), `${theme} name`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

