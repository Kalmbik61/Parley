/**
 * Тело вкладки сессии и вид «Chat» (план 2026-10-01, Task 3): какой вид рисует `TerminalBody`, сегмент
 * «Chat | Terminal» (3a); лента с автопрокруткой и «Jump to latest», поле ввода (Enter, Shift+Enter,
 * Queue и серый элемент очереди), модель и Stop в тулбаре (3b). Правки по ревью куска 3: версия `claude`
 * неизвестна — терминал, до ответа `providers.list` — вид не выбран; черновик, очередь и фокус поля
 * переживают смену вида; ход только у живой сессии; Retry после ошибки ленты; без тоста успеха.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FeedItem, FeedQuestionCard, ParleyConfig, WorkSession } from '@parley/core';
import { KIMI_NATIVE_TERMINAL_FEATURE, KIMI_PTY_GENERATION_FEATURE, refKey, type Capabilities, type ConsentCard, type FeedHistorySegment, type KimiConfigOption, type PendingLetter, type SendResult, type SessionRef } from '@parley/protocol';
import type { GuestOwnerResults } from '@parley/protocol';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import type { DirEntry } from '../../shared/files-types.js';
import { S } from '../../shared/strings.js';
import { setAppLocale } from '../../shared/app-locale.js';
import type { TerminalView } from '../../shared/layout-types.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { TerminalBody } from '../layout/bodies/TerminalBody.js';
import { setVisibilityCheck } from '../keys/type-to-focus.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, findTab, openTab } from '../layout/tree.js';
import { workKey } from '../lib/tree-order.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useActivityStore } from '../store/activity.js';
import { useHostConfigStore } from '../store/config.js';
import { useConsentsStore } from '../store/consents.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useSwitchAgentStore } from '../store/switch-agent.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { closeShare, useShareStore } from '../store/share.js';
import { composeRoomMessage } from '../components/rooms/attachments.js';
import { fakeDictationDeps } from '../test-utils/dictation.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import type { SendWithToastDeps } from '../terminal/send.js';
import { useDictationStore } from '../voice/dictation-store.js';
import { resetCapabilitiesStoreForTests } from './capabilities-store.js';
import { ChatView } from './ChatView.js';
import { CHAT_RETRY_MS, chatOutbox } from './chat-outbox.js';
import { resetGuestChatForTests } from './guest-chat.js';
import { replyQuote, withQuote } from './reply.js';
import { resetFeedStoreForTests, useFeedStore } from './store.js';
import { resetChatUiStoreForTests, useChatUiStore } from './ui-store.js';
import { resetThumbnailCacheForTests } from './use-thumbnail.js';

vi.mock('sonner', () => {
  const fn = Object.assign(vi.fn(), { error: vi.fn() });
  return { toast: fn };
});

/** Есть ли место под правый сайдбар: по умолчанию нет — «N agents running» ведёт к карточке в ленте, как раньше. */
const sidebarRoom = vi.hoisted(() => ({ value: false }));
vi.mock('../shell/RightSidebar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shell/RightSidebar.js')>()),
  rightSidebarHasRoom: () => sidebarRoom.value,
}));

/** Claude Code с лентой: версия не ниже порога, ответ `providers.list` пришёл. */
const CLAUDE_OK = { id: 'claude', label: 'Claude Code', available: true, version: '2.1.286', limits: null };

const REF: SessionRef = { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-01' };
const FEED_METHODS = [...REQUIRED_METHODS, 'feed.snapshot', 'feed.subscribe', 'feed.unsubscribe'];

function hostWith(methods: string[]): void {
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.3.0', methods } });
}

let bridge: FakeBridge;
let sendDeps: SendWithToastDeps;

function body(session: WorkSession, view?: TerminalView): JSX.Element {
  const sessionId = session.id;
  const tab = view === undefined
    ? { kind: 'terminal' as const, id: `terminal:${sessionId}`, sessionId }
    : { kind: 'terminal' as const, id: `terminal:${sessionId}`, sessionId, view };
  return <TerminalBody workKey="/tmp/p w-01" tab={tab} session={session} sessionRef={{ ...REF, sessionId }} active bridge={bridge} sendDeps={sendDeps} />;
}

function renderBody(session: WorkSession, view?: TerminalView): ReturnType<typeof render> {
  return render(body(session, view));
}

const segment = (name: string): HTMLElement => screen.getByRole('radio', { name });

const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

beforeEach(() => {
  // virtual-core мерит прокрутчик ленты `offsetHeight` (в jsdom — 0, и список был бы пуст).
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-testid') === 'chat-feed' ? 600 : 0;
    },
  });
  bridge = createFakeBridge();
  sendDeps = { bridge, session: () => null, openSession: () => undefined };
  resetFeedStoreForTests();
  resetChatUiStoreForTests();
  chatOutbox.resetForTests();
  resetCapabilitiesStoreForTests();
  resetThumbnailCacheForTests();
  hostWith(FEED_METHODS);
  useProvidersStore.setState({ providers: [CLAUDE_OK], loaded: true });
  useUiStore.setState({ visibleSessionRefs: {} });
  // Сессия стартовала (есть событие журнала): вид без явного выбора — чат (кусок 4a, решение М).
  useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true });
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  if (originalOffsetHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  resetFeedStoreForTests();
  resetChatUiStoreForTests();
  chatOutbox.resetForTests();
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [], loaded: false });
  useActivityStore.setState({ byRef: {}, loaded: false });
  useWorksStore.setState(useWorksStore.getInitialState(), true);
  useHostConfigStore.setState({ config: null });
  useConsentsStore.setState({ cards: [], asking: null });
});

describe('Grok Chat session configuration', () => {
  const setup = () => {
    const state = {
      generation: 12, sessionId: 'grok-native', owner: 'chat' as const, busy: false, currentModeId: null,
      modes: ['default', 'plan'] as Array<'default' | 'plan'>,
      configOptions: [{ id: 'model', name: 'Model', type: 'select' as const, currentValue: 'a',
        options: [{ value: 'a', name: 'Grok A' }, { value: 'b', name: 'Grok B' }] }],
    };
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', features: ['grok-chat'],
      methods: [...FEED_METHODS, 'grok.getState', 'grok.setConfigOption', 'grok.setMode', 'grok.interrupt'] } });
    bridge.setHandler('grok.getState', () => state);
    renderBody(makeSession('s-01', 'S01', { provider: 'grok' }));
    return state;
  };

  it('opens a started session in Chat and switches to Terminal without a handoff', async () => {
    const state = setup();
    expect(await screen.findByTestId('grok-config')).toBeTruthy();
    const composer = await screen.findByRole('textbox', { name: 'Message to Grok' });
    expect(composer.getAttribute('placeholder')).toBe('Message Grok — Enter to send');
    expect((screen.getByRole('radio', { name: 'Terminal' }) as HTMLButtonElement).disabled).toBe(false);
    expect(bridge.calls.map(call => call.method)).not.toContain('grok.setOwner');
    act(() => bridge.emit('grok.stateChanged', { ref: REF, state: { ...state, owner: 'terminal' } }));
    expect(screen.getByRole('textbox', { name: 'Message to Grok' })).toBeTruthy();
    expect(screen.queryByText('Terminal has control of this Grok session.')).toBeNull();
    const key = '/tmp/p w-01';
    const tab = { kind: 'terminal' as const, id: 'terminal:s-01', sessionId: 's-01' };
    useLayoutStore.getState().drop(key);
    useLayoutStore.getState().hydrate(key, openTab(emptyLayout(), tab));
    fireEvent.click(screen.getByRole('radio', { name: 'Terminal' }));
    const result = findTab(useLayoutStore.getState().layouts[key]!, tab.id);
    expect(result?.group.tabs[result.index]).toMatchObject({ view: 'terminal' });
    expect(bridge.calls.map(call => call.method)).not.toContain('grok.setOwner');
    expect(bridge.calls.map(call => call.method)).not.toContain('pty.attach');
    bridge.setHandler('grok.interrupt', () => ({ ok: true }));
    act(() => bridge.emit('grok.stateChanged', { ref: REF, state: { ...state, busy: true } }));
    fireEvent.click(screen.getByTestId('chat-stop'));
    expect(bridge.calls).toContainEqual({ method: 'grok.interrupt', params: { ref: REF, generation: 12 } });
    expect(bridge.notified.some(call => call.method === 'pty.input')).toBe(false);
  });

  it('sends confirmed settings with a generation and ignores stale replies after a restart', async () => {
    const state = setup();
    let returnOldMode = () => { throw new Error('No pending Grok change'); };
    bridge.setHandler('grok.setMode', () => new Promise(resolve => {
      returnOldMode = () => resolve({ ...state, currentModeId: 'plan' });
    }));
    const trigger = await screen.findByTestId('grok-config');
    expect(trigger.textContent).toBe('Grok A');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('menuitemradio', { name: 'Default' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('menuitemradio', { name: 'Plan' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Plan' }));
    expect(bridge.calls).toContainEqual({ method: 'grok.setMode', params: { ref: REF, generation: 12, modeId: 'plan' } });
    expect(trigger.textContent).toBe('Grok A');
    act(() => bridge.emit('grok.stateChanged', { ref: { ...REF, sessionId: 'another-session' }, state: { ...state, generation: 90 } }));
    act(() => bridge.emit('grok.stateChanged', { ref: REF, state: { ...state, generation: 13, currentModeId: 'default' } }));
    await act(async () => returnOldMode());
    expect(trigger.textContent).toBe('Default · Grok A');
    bridge.setHandler('grok.setConfigOption', () => { throw new Error('Action declined'); });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Grok B' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Could not change Grok settings')));
    expect(trigger.textContent).toBe('Default · Grok A');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    bridge.setHandler('grok.setConfigOption', () => ({
      ...state, generation: 13, currentModeId: 'default',
      configOptions: state.configOptions.map(option => ({ ...option, currentValue: 'b' })),
    }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Grok B' }));
    await waitFor(() => expect(trigger.textContent).toBe('Default · Grok B'));
    expect(bridge.calls).toContainEqual({ method: 'grok.setConfigOption', params: { ref: REF, generation: 13, configId: 'model', value: 'b' } });
  });
});

describe('Kimi Code session configuration', () => {
  const model = (currentValue: string): KimiConfigOption => ({
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue,
    options: [{ group: 'available', name: 'Available models', options: [
      { value: 'a', name: 'Kimi A' }, { value: 'b', name: 'Kimi B' },
    ] }],
  });
  const thinking: KimiConfigOption = { id: 'thinking', name: 'Thinking', type: 'boolean', currentValue: true };
  const mode: KimiConfigOption = {
    id: 'permission', name: 'Permissions', category: 'mode', type: 'select', currentValue: 'ask',
    options: [{ value: 'ask', name: 'Ask first' }],
  };

  beforeEach(() => {
    hostWith([...FEED_METHODS, 'kimi.getState', 'kimi.setConfig', 'sessions.setMode']);
    // A native ACP session does not require a reported CLI version to display Chat.
    useProvidersStore.setState({ providers: [{ id: 'kimi', label: 'Kimi Code', available: true, version: null, limits: null }], loaded: true });
  });

  it('shows each session’s confirmed model and uses the restored snapshot when the chat reopens', async () => {
    const first = makeSession('s-01', 'S01', { provider: 'kimi', model: 'old-map-value' });
    const second = makeSession('s-02', 'S02', { provider: 'kimi' });
    const secondRef = { ...REF, sessionId: second.id };
    bridge.setHandler('kimi.getState', ({ ref }) => ({ requests: [], config: [model(ref.sessionId === first.id ? 'a' : 'b')] }));
    const left = renderBody(first);
    const right = renderBody(second, 'chat');
    await waitFor(() => {
      expect(within(left.container).getByRole('button', { name: /Kimi A/ })).toBeDefined();
      expect(within(right.container).getByRole('button', { name: /Kimi B/ })).toBeDefined();
    });

    act(() => bridge.emit('kimi.configChanged', { ref: secondRef, config: [model('a')] }));
    expect(within(left.container).getByRole('button', { name: /Kimi A/ })).toBeDefined();
    expect(within(right.container).getByRole('button', { name: /Kimi A/ })).toBeDefined();
    act(() => bridge.emit('kimi.configChanged', { ref: REF, config: [model('b')] }));
    expect(within(left.container).getByRole('button', { name: /Kimi B/ })).toBeDefined();
    expect(within(right.container).getByRole('button', { name: /Kimi A/ })).toBeDefined();

    left.unmount();
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [model('b')] }));
    const resumed = renderBody(first);
    expect(await within(resumed.container).findByRole('button', { name: /Kimi B/ })).toBeDefined();
  });

  it('displays only supported controls and applies a choice only after the CLI confirms it', async () => {
    const extra: KimiConfigOption = { ...mode, id: 'speed', name: 'Speed', category: 'model_config' };
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [model('a'), thinking, mode, extra] }));
    let confirm: (config: KimiConfigOption[]) => void = () => { throw new Error('No pending request'); };
    bridge.setHandler('kimi.setConfig', () => new Promise((resolve) => {
      confirm = (config) => resolve({ config });
    }));
    renderBody(makeSession('s-01', 'S01', { provider: 'kimi' }));
    const trigger = await screen.findByRole('button', { name: /Kimi A/ });
    expect(trigger.textContent).not.toContain('Ask first');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('menuitemcheckbox', { name: 'Thinking' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Ask first' }).getAttribute('aria-checked')).toBeNull();
    expect(screen.queryByText('Speed')).toBeNull();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Kimi B' }));
    expect(bridge.calls).toContainEqual({ method: 'kimi.setConfig', params: { ref: REF, configId: 'model', value: 'b' } });
    expect(trigger.textContent).toContain('Kimi A');

    await act(async () => confirm([model('b')]));
    expect(trigger.textContent).toContain('Kimi B');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('menuitemradio', { name: 'Kimi B' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Ask first' })).toBeNull();
  });

  it('uses the verified permission labels, keeps Plan, and sends Always Ask even when the snapshot says default', async () => {
    const reported: KimiConfigOption = {
      id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' },
        { group: 'permissions', name: 'Permissions', options: [
          { value: 'yolo', name: 'YOLO' }, { value: 'auto', name: 'Auto' },
        ] },
      ],
    };
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [reported] }));
    bridge.setHandler('kimi.setConfig', () => ({ config: [reported] }));
    renderBody(makeSession('s-01', 'S01', { provider: 'kimi' }));
    const trigger = await screen.findByRole('button', { name: /Kimi Code settings/ });
    expect(trigger.textContent).not.toMatch(/Default|Always Ask/);
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Plan' })).toBeDefined();
    expect(screen.getByRole('menuitem', { name: 'Automatic / Ask When Needed' }).title).toMatch(/sensitive/);
    expect(screen.getByRole('menuitem', { name: 'Full access / Never Ask' }).title).toMatch(/sandbox/);
    const manual = screen.getByRole('menuitem', { name: 'Always Ask' });
    expect(manual.getAttribute('aria-checked')).toBeNull();
    fireEvent.click(manual);
    await waitFor(() => expect(bridge.calls).toContainEqual({
      method: 'kimi.setConfig', params: { ref: REF, configId: 'mode', value: 'default' },
    }));
  });

  it('shows the CLI refusal and keeps the last confirmed value', async () => {
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [model('a')] }));
    bridge.setHandler('kimi.setConfig', () => { throw new Error('Model unavailable for this account'); });
    renderBody(makeSession('s-01', 'S01', { provider: 'kimi' }));
    const trigger = await screen.findByRole('button', { name: /Kimi A/ });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Kimi B' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Model unavailable for this account')));
    expect(trigger.textContent).toContain('Kimi A');
    expect(screen.queryByTestId('chat-mode')).toBeNull();
  });

  it('uses the pushed config when a snapshot or a change reply arrives late', async () => {
    let snapshot: (config: KimiConfigOption[]) => void = () => { throw new Error('No pending snapshot'); };
    bridge.setHandler('kimi.getState', () => new Promise((resolve) => {
      snapshot = (config) => resolve({ requests: [], config });
    }));
    let confirm: (config: KimiConfigOption[]) => void = () => { throw new Error('No pending request'); };
    bridge.setHandler('kimi.setConfig', () => new Promise((resolve) => {
      confirm = (config) => resolve({ config });
    }));
    renderBody(makeSession('s-01', 'S01', { provider: 'kimi' }));
    act(() => bridge.emit('kimi.configChanged', { ref: REF, config: [model('a')] }));
    await act(async () => snapshot([model('b')]));
    const trigger = screen.getByRole('button', { name: /Kimi A/ });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Kimi B' }));
    act(() => bridge.emit('kimi.configChanged', { ref: REF, config: [model('a'), mode] }));
    await act(async () => confirm([model('b')]));
    expect(trigger.textContent).toContain('Kimi A');
    expect(trigger.textContent).not.toContain('Ask first');
  });
});

describe('TerminalBody — вид вкладки', () => {
  it('Claude без поля view — ChatView с тулбаром, выбран Chat; сессия видима', () => {
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
    expect(screen.queryByTestId('terminal-body')).toBeNull();
    expect(segment('Chat').getAttribute('aria-checked')).toBe('true');
    expect(segment('Terminal').getAttribute('aria-checked')).toBe('false');
    expect(useUiStore.getState().visibleSessionRefs[refKey(REF)]).toBe(true);
  });

  it('view terminal — заглушка под поверхность с тулбаром, выбран Terminal', () => {
    renderBody(makeSession('s-01', 'S01'), 'terminal');
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getByTestId('terminal-body').querySelector('[data-testid="chat-toolbar"]')).not.toBeNull();
    expect(segment('Terminal').getAttribute('aria-checked')).toBe('true');
    // Видимость сессии в терминале ставит поверхность, не тело.
    expect(useUiStore.getState().visibleSessionRefs[refKey(REF)]).toBeUndefined();
  });

  it('codex — терминал, сегмент выключен с подсказкой', () => {
    renderBody(makeSession('s-01', 'S01', { provider: 'codex' }), 'chat');
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getAllByTestId('terminal-body')).toHaveLength(1);
    expect((segment('Chat') as HTMLButtonElement).disabled).toBe(true);
    expect((segment('Terminal') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTitle(S.chat.hostFeedUnsupported).contains(segment('Chat'))).toBe(true);
  });

  it('версия claude неизвестна (null) — терминал, сегмент выключен с подсказкой', () => {
    useProvidersStore.setState({ providers: [{ ...CLAUDE_OK, version: null }], loaded: true });
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getAllByTestId('terminal-body')).toHaveLength(1);
    expect((segment('Chat') as HTMLButtonElement).disabled).toBe(true);
    expect(segment('Terminal').getAttribute('aria-checked')).toBe('true');
    expect(S.chat.terminalOnlyFor('claude')).toBe('Chat needs Claude Code 2.1.286 or newer');
    expect(screen.getByTitle(S.chat.versionUnknown).contains(segment('Chat'))).toBe(true);
  });

  it('providers.list ещё не ответил — пустая заглушка: ни чата, ни терминала, ни тулбара; ответ пришёл — чат', () => {
    useProvidersStore.setState({ providers: [], loaded: false });
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.getByTestId('tab-view-pending').childElementCount).toBe(0);
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByTestId('terminal-body')).toBeNull();
    expect(screen.queryByTestId('chat-toolbar')).toBeNull();
    act(() => useProvidersStore.setState({ providers: [CLAUDE_OK], loaded: true }));
    expect(screen.queryByTestId('tab-view-pending')).toBeNull();
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
  });

  it('старый claude (2.1.280) — терминал с выключенным сегментом', () => {
    useProvidersStore.setState({ providers: [{ ...CLAUDE_OK, version: '2.1.280' }], loaded: true });
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getAllByTestId('terminal-body')).toHaveLength(1);
    expect((segment('Chat') as HTMLButtonElement).disabled).toBe(true);
  });

  it('хост без feed.snapshot — заглушка без тулбара и сегмента, ответа providers.list не ждёт', () => {
    hostWith([...REQUIRED_METHODS]);
    useProvidersStore.setState({ providers: [], loaded: false });
    renderBody(makeSession('s-01', 'S01'), 'chat');
    expect(screen.getByTestId('terminal-body').childElementCount).toBe(0);
    expect(screen.queryByTestId('chat-toolbar')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});


const AT = '2026-10-01T00:00:00.000Z';
const prompt = (id: string, text: string): FeedItem => ({ id, at: AT, kind: 'prompt', text, images: 0 });
const turn = (id: string): FeedItem => ({ id, at: AT, kind: 'turn', durationMs: 1000 });
const text = (id: string, body: string): FeedItem => ({ id, at: AT, kind: 'text', messageId: id, text: body, streaming: false });

function setFeed(items: FeedItem[], revision = 1): void {
  act(() => {
    useFeedStore.setState({ feeds: { [refKey(REF)]: { items, revision, mode: null, decisions: null, status: 'ready' } } });
  });
}

describe('Chat shared by link', () => {
  const put = (patch: Partial<WorkSession>, methods: string[] = [...FEED_METHODS, 'link.create']): WorkSession => {
    hostWith(methods);
    const session = makeSession(REF.sessionId, 'S01', patch);
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [session] })] });
    useLayoutStore.setState({ layouts: { [workKey(REF.projectPath, REF.workId)]: openTab(emptyLayout(), { kind: 'terminal', id: `terminal:${REF.sessionId}`, sessionId: REF.sessionId }) } });
    setFeed([]);
    return session;
  };

  it('says above the composer that a guest sees the conversation, and both ways open the share window', () => {
    renderBody(put({ shared: true }));
    fireEvent.click(screen.getByRole('button', { name: 'A guest can see this conversation' }));
    expect(useShareStore.getState().ref).toEqual(REF);
    closeShare();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(useShareStore.getState().ref).toEqual(REF);
    closeShare();
  });

  it('has no line without a link and no button without link support', () => {
    renderBody(put({}, FEED_METHODS));
    expect(screen.queryByTestId('chat-shared-note')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
  });
});

describe('Chat previous conversations', () => {
  const oldest = { id: 'first', provider: 'codex', model: null, endedAt: '2026-09-30T09:00:00.000Z' };
  const latest = { id: 'second', provider: 'claude', model: 'historical-model', endedAt: '2026-09-30T10:00:00.000Z' };
  const historyCalls = () => bridge.calls.filter(call => call.method === 'feed.historyPage');
  const toggles = () => screen.getAllByTestId('chat-history-toggle');
  const session = () => makeSession(REF.sessionId, 'S01');

  function hostHistory(segments: FeedHistorySegment[] = [oldest, latest]): void {
    hostWith([...FEED_METHODS, 'feed.history', 'feed.historyPage', 'feed.decide']);
    bridge.setHandler('feed.history', () => ({ segments }));
  }

  it('loads only the latest section and orders archived and active rows in the same feed', async () => {
    hostHistory();
    bridge.setHandler('feed.historyPage', () => ({
      items: [prompt('p1', 'Previous prompt'), text('t1', 'Previous answer')], before: null,
    }));
    setFeed([prompt('p1', 'Active prompt'), text('t1', 'Active answer'), turn('end')]);
    renderBody(session());
    const scroller = screen.getByTestId('chat-feed');
    await within(scroller).findByText('Previous answer');
    expect(toggles().map(toggle => [toggle.textContent, toggle.getAttribute('aria-expanded')])).toEqual([
      ['Previous conversation · Codex · Unknown model', 'false'],
      ['Previous conversation · Claude Code · historical-model', 'true'],
    ]);
    expect(historyCalls()).toEqual([{ method: 'feed.historyPage', params: { ref: REF, segmentId: latest.id } }]);
    expect([...scroller.querySelectorAll('[data-testid="chat-prompt"],[data-testid="chat-text"]')].map(item => item.textContent)).toEqual([
      'Previous prompt', 'Previous answer', 'Active prompt', 'Active answer',
    ]);
    expect(scroller.querySelectorAll('[data-feed-id="p1"]')).toHaveLength(1);
  });

  it('marks the live conversation after a native rotation that followed a provider switch', async () => {
    const handoff = { ...oldest, provider: 'claude' };
    const rotation = { ...latest, provider: 'codex' };
    hostHistory([handoff, rotation]);
    useHostStore.setState(state => ({ status: { ...state.status, features: ['feed-codex'] } }));
    useProvidersStore.setState({ providers: [{
      id: 'codex', label: 'Codex', available: true, version: '0.166.0', limits: null,
    }], loaded: true });
    bridge.setHandler('feed.historyPage', () => ({ items: [text('old', 'Answer before rotation')], before: null }));
    const current = makeSession(REF.sessionId, 'S01', {
      provider: 'codex',
      model: 'stored-model',
      previousAgents: [{
        provider: handoff.provider, model: null, providerSessionId: 'original', effort: null, startedAt: null,
        endedAt: handoff.endedAt, reason: 'manual', requestedBy: 'human', carried: 'handover',
      }],
    });
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [current] })] });
    setFeed([
      { id: 'start', at: AT, kind: 'notice', notice: { type: 'session-start', source: 'startup', model: 'reported-model' } },
      text('live', 'Answer after rotation'),
    ]);
    renderBody(current);
    await screen.findByText('Answer before rotation');
    const boundary = screen.getByTestId('chat-current-divider');
    expect(boundary.textContent).toBe('Current conversation · Codex · reported-model');
    const feed = screen.getByTestId('chat-feed').textContent!;
    expect(feed.indexOf('Answer before rotation')).toBeLessThan(feed.indexOf('Current conversation'));
    expect(feed.indexOf('Current conversation')).toBeLessThan(feed.indexOf('Answer after rotation'));
    expect(screen.queryByTestId('chat-switch-divider')).toBeNull();
  });

  it('shows loading and unavailable sections and prepends an older page without repeating overlapping rows', async () => {
    hostHistory();
    let finishPage!: (page: { items: FeedItem[]; before: string }) => void;
    let oldestAttempts = 0;
    let olderAttempts = 0;
    bridge.setHandler('feed.historyPage', ({ segmentId, before }) => {
      if (segmentId === oldest.id) return ++oldestAttempts === 1
        ? { items: [], before: null, unavailable: true }
        : { items: [text('recovered', 'Recovered conversation')], before: null };
      if (before === 'older') return ++olderAttempts === 1
        ? { items: [], before: null, unavailable: true }
        : { items: [prompt('old', 'Older prompt'), prompt('recent', 'Stale overlap')], before: null };
      return new Promise(resolve => { finishPage = resolve; });
    });
    renderBody(session());
    await screen.findByText('Loading previous conversation…');
    await act(async () => finishPage({ items: [prompt('recent', 'Recent prompt'), text('z', 'Recent answer')], before: 'older' }));
    fireEvent.click(screen.getByTestId('chat-history-load-older'));
    await screen.findByText('This conversation history is unavailable.');
    expect(screen.getByText('Recent answer')).toBeTruthy();
    fireEvent.click(screen.getByTestId('chat-history-retry'));
    await screen.findByText('Older prompt');
    expect(screen.getAllByTestId('chat-history-row').map(item => item.textContent)).toEqual(['Older prompt', 'Recent prompt', 'Recent answer']);
    expect(historyCalls().at(-1)).toEqual({ method: 'feed.historyPage', params: { ref: REF, segmentId: latest.id, before: 'older' } });
    expect(screen.queryByTestId('chat-history-load-older')).toBeNull();
    fireEvent.click(toggles()[1]!);
    expect(screen.queryByText('Recent answer')).toBeNull();
    fireEvent.click(toggles()[1]!);
    expect(screen.getByText('Recent answer')).toBeTruthy();
    expect(historyCalls()).toHaveLength(3);
    fireEvent.click(toggles()[0]!);
    await screen.findByText('This conversation history is unavailable.');
    expect(historyCalls().at(-1)).toEqual({ method: 'feed.historyPage', params: { ref: REF, segmentId: oldest.id } });
    fireEvent.click(screen.getByTestId('chat-history-retry'));
    await screen.findByText('Recovered conversation');
    expect(historyCalls().at(-1)).toEqual({ method: 'feed.historyPage', params: { ref: REF, segmentId: oldest.id } });
    expect(screen.queryByTestId('chat-history-retry')).toBeNull();
  });

  it('allows archived Copy and saved prompt thumbnails without live or native tool actions', async () => {
    hostHistory([latest]);
    const question: FeedQuestionCard = {
      id: 'question', at: AT, kind: 'question', cardId: 'archived-card', state: 'pending',
      toolUseId: null, toolName: 'AskUserQuestion', toolInput: {},
      questions: [{ question: 'Historical question?', header: null, options: [], multiSelect: false }],
    };
    const tool: FeedItem = {
      id: 'step', at: AT, kind: 'tool', toolUseId: 'step', name: 'Bash', input: { command: 'ls' }, status: 'done',
      response: { text: 'Archived tool output', size: 20, truncated: false, images: [{ path: '/tmp/archive.png', mime: 'image/png' }] },
    };
    const agent: FeedItem = {
      id: 'agent', at: AT, kind: 'agent', agentId: 'old-agent', toolUseId: 'agent', agentType: 'explore',
      description: 'Archived agent', prompt: null, model: null, background: false, status: 'done',
      toolCount: 0, children: [], result: 'Archived agent result', transcriptPath: '/tmp/archive.jsonl',
    };
    const attachmentPath = '/tmp/saved-history.png';
    const archivedPrompt = `Historic input @"${attachmentPath}"`;
    const archivedAnswer = 'Historic [link](https://example.com)';
    bridge.setThumbnail(attachmentPath, 'data:image/png;base64,AAAA');
    bridge.setHandler('feed.historyPage', () => ({
      items: [prompt('p', archivedPrompt), tool, agent, question, text('t', archivedAnswer), turn('done')],
      before: null,
    }));
    renderBody(session());
    await screen.findByText('Historical question?');
    fireEvent.click(within(screen.getByTestId('chat-process-group')).getByRole('button'));
    expect(screen.getByText('Archived agent result')).toBeTruthy();
    const archive = () => screen.getAllByTestId('chat-history-row');
    const toolRow = archive().find(row => row.querySelector('[data-testid="chat-tool"]'))!;
    fireEvent.click(within(toolRow).getByRole('button'));
    expect(within(toolRow).getByText('Archived tool output')).toBeTruthy();
    const chip = await screen.findByTestId('chat-attachment');
    expect(chip.getAttribute('data-path')).toBe(attachmentPath);
    await waitFor(() => expect(chip.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA'));
    expect(bridge.thumbnailCalls).toEqual([attachmentPath]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      const buttons = archive().flatMap(row => within(row).queryAllByRole('button', { name: 'Copy', exact: true }));
      expect(buttons).toHaveLength(2);
      await act(async () => { for (const button of buttons) fireEvent.click(button); });
      expect(writeText.mock.calls).toEqual([[archivedPrompt], [archivedAnswer]]);
    } finally {
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard');
      else Object.defineProperty(navigator, 'clipboard', clipboard);
    }
    expect(screen.queryByRole('button', { name: /reply|send again|approve|deny|transcript/i })).toBeNull();
    expect(screen.queryByTestId('chat-pending-cards')).toBeNull();
    expect(bridge.calls.some(call => ['feed.snapshot', 'feed.decide', 'pty.send'].includes(call.method))).toBe(false);
  });

  it('refreshes on a confirmed switch and puts exactly one existing switch divider after its archive', async () => {
    hostHistory([]);
    bridge.setHandler('feed.historyPage', () => ({ items: [text('a', 'Retained previous answer')], before: null }));
    const view = renderBody(session());
    const listCalls = () => bridge.calls.filter(call => call.method === 'feed.history');
    await waitFor(() => expect(listCalls()).toHaveLength(1));
    expect(screen.queryByTestId('chat-current-divider')).toBeNull();
    setFeed([text('live', 'Live answer')], 2);
    expect(listCalls()).toHaveLength(1);

    bridge.setHandler('feed.history', () => ({ segments: [oldest] }));
    const switched = makeSession(REF.sessionId, 'S01', {
      previousAgents: [{
        provider: oldest.provider, model: null, providerSessionId: 'old-thread', effort: null, startedAt: null,
        endedAt: oldest.endedAt, reason: 'manual', requestedBy: 'human', carried: 'handover',
      }],
    });
    act(() => {
      useFeedStore.setState(state => ({ feeds: { [refKey(REF)]: {
        ...state.feeds[refKey(REF)]!, conversation: { provider: 'claude', providerSessionId: 'new-thread', agentRevision: 'new-agent' },
      } } }));
      useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [switched] })] });
    });
    await screen.findByText('Retained previous answer');
    expect(listCalls()).toHaveLength(2);
    const divider = screen.getByTestId('chat-switch-divider');
    expect(divider.textContent).toMatch(/^Continued on Claude Code/);
    expect(screen.queryByTestId('chat-current-divider')).toBeNull();
    const feed = screen.getByTestId('chat-feed').textContent!;
    expect(feed.indexOf('Retained previous answer')).toBeLessThan(feed.indexOf('Continued on'));
    expect(feed.indexOf('Continued on')).toBeLessThan(feed.indexOf('Live answer'));

    view.unmount();
    renderBody(switched);
    await screen.findByText('Retained previous answer');
    expect(listCalls()).toHaveLength(3);
  });

  it('checks again when the work map confirms a previously provisional rotation', async () => {
    hostHistory([]);
    bridge.setHandler('feed.historyPage', () => ({ items: [text('a', 'Previous confirmed answer')], before: null }));
    renderBody(session());
    const listCalls = () => bridge.calls.filter(call => call.method === 'feed.history');
    await waitFor(() => expect(listCalls()).toHaveLength(1));
    act(() => {
      useFeedStore.setState({ feeds: { [refKey(REF)]: {
        items: [], status: 'ready', revision: 1, mode: null, decisions: null,
        conversation: { provider: 'claude', providerSessionId: null, agentRevision: 'current' },
      } } });
    });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    bridge.setHandler('feed.history', () => ({ segments: [latest] }));
    const registered = makeSession(REF.sessionId, 'S01', { providerSessionId: 'confirmed-thread' });
    act(() => useWorksStore.setState({
      entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [registered] })],
    }));
    await screen.findByText('Previous confirmed answer');
    expect(listCalls()).toHaveLength(3);
  });

  it('drops late pages after switching to a different session, even for the same segment ID', async () => {
    hostHistory([latest]);
    let finishOld!: (page: { items: FeedItem[]; before: null }) => void;
    bridge.setHandler('feed.historyPage', ({ ref }) => {
      if (ref.sessionId !== REF.sessionId) return { items: [text('same', 'Different session answer')], before: null };
      return new Promise(resolve => { finishOld = resolve; });
    });
    const view = renderBody(session(), 'chat');
    await screen.findByText('Loading previous conversation…');
    view.rerender(body(makeSession('s-02', 'S02'), 'chat'));
    await screen.findByText('Different session answer');
    await act(async () => finishOld({ items: [text('same', 'Stale previous answer')], before: null }));
    expect(screen.queryByText('Stale previous answer')).toBeNull();
    expect(screen.getByText('Different session answer')).toBeTruthy();
  });

  it('leaves old hosts on the live feed if either history RPC is missing', async () => {
    hostWith([...FEED_METHODS, 'feed.history']);
    setFeed([text('live', 'Live answer')]);
    renderBody(session());
    expect(screen.getByText('Live answer')).toBeTruthy();
    expect(screen.queryByTestId('chat-history-section')).toBeNull();
    expect(bridge.calls.some(call => call.method.startsWith('feed.history'))).toBe(false);
  });
});

/**
 * Прокрутчик ленты в jsdom: высоты задаются руками, `scrollTop` запоминается (у jsdom он всегда 0).
 * Событие `scroll` в браузере приходит позже записи `scrollTop`, поэтому запись его не шлёт:
 * `settle` — пришло событие нашей же прокрутки, `scrollTo` — прокрутил человек.
 */
function fakeScroller(): {
  el: HTMLElement;
  top: () => number;
  scrollTo: (value: number) => void;
  settle: () => void;
  setHeight: (value: number) => void;
} {
  const el = screen.getByTestId('chat-feed');
  let top = 0;
  let height = 2000;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
  return {
    el,
    top: () => top,
    scrollTo: (value) => {
      top = value;
      fireEvent.scroll(el);
    },
    settle: () => {
      fireEvent.scroll(el);
    },
    setHeight: (value) => {
      height = value;
    },
  };
}

describe('ChatView — лента', () => {
  it('пока снимка нет — Loading без Retry; ошибка — подсказка открыть терминал и Retry', () => {
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.getByTestId('chat-feed').textContent).toBe(S.chat.loading);
    expect(screen.queryByRole('button', { name: S.common.retry })).toBeNull();
    act(() => {
      useFeedStore.setState({ feeds: { [refKey(REF)]: { items: [], revision: 0, mode: null, decisions: null, status: 'error', error: 'boom' } } });
    });
    expect(screen.getByTestId('chat-feed').textContent).toBe(`${S.chat.feedUnavailable}${S.common.retry}`);
  });

  it('Retry после ошибки ленты — subscribe и snapshot заново, лента готова', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = true;
    bridge.setHandler('feed.subscribe', () => {
      if (fail) throw new Error('boom');
      return { ok: true };
    });
    bridge.setHandler('feed.snapshot', () => ({ items: [prompt('p1', 'back')], revision: 3, schemaVersion: 1, mode: null }));
    const dispose = useFeedStore.getState().init(bridge);
    useFeedStore.getState().open(REF);
    renderBody(makeSession('s-01', 'S01'));
    const retry = await screen.findByRole('button', { name: S.common.retry });
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('chat-prompt').textContent).toContain('back'));
    expect(bridge.calls.filter((call) => call.method === 'feed.subscribe')).toHaveLength(2);
    expect(useFeedStore.getState().feeds[refKey(REF)]).toMatchObject({ status: 'ready', revision: 3 });
    useFeedStore.getState().close(REF);
    dispose();
    vi.restoreAllMocks();
  });

  it('элементы ленты рисуются своими видами', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi'), text('t1', 'hello there'), turn('u1')]);
    expect(screen.getByTestId('chat-prompt').textContent).toContain('hi');
    expect(screen.getByTestId('chat-text').textContent).toContain('hello there');
    // Законченный ход по умолчанию свёрнут: вместо черты «Turn finished» — строка статуса.
    expect(screen.getByTestId('chat-turn').textContent).toBe(S.chat.fold.completed('1s'));
  });

  it('режим «Finished turns» из настроек доходит до ленты: Expanded показывает вызовы и черту, Fold work — свёртку', () => {
    renderBody(makeSession('s-01', 'S01'));
    const call: FeedItem = { id: 'c1', at: AT, kind: 'tool', toolUseId: 'c1', name: 'Read', input: {}, status: 'done' };
    const items = [prompt('p1', 'hi'), call, text('t1', 'hello there'), turn('u1')];
    setFeed(items);
    expect(screen.getByTestId('chat-turn').textContent).toBe(S.chat.fold.completed('1s'));
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
    act(() => useUiStore.setState({ ui: { ...useUiStore.getState().ui, chatFold: 'off' } }));
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(1);
    expect(screen.getByTestId('chat-turn').textContent).toBe(S.chat.turn('1s'));
    act(() => useUiStore.setState({ ui: { ...useUiStore.getState().ui, chatFold: 'replies' } }));
  });

  it('у низа — новое прижимается к низу; прокрутили вверх — не дёргаем, «Jump to latest» возвращает', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one')]);
    const scroller = fakeScroller();

    setFeed([prompt('p1', 'one'), text('t1', 'two')], 2);
    expect(scroller.top()).toBe(2000);
    scroller.settle();
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();

    scroller.scrollTo(100);
    const jump = screen.getByRole('button', { name: S.chat.jumpToLatest });
    setFeed([prompt('p1', 'one'), text('t1', 'two'), turn('u1')], 3);
    expect(scroller.top()).toBe(100);

    fireEvent.click(jump);
    expect(scroller.top()).toBe(2000);
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();
  });

  it('scroll сразу после прокрутки к низу (коррекция замера) прилипание не срывает; следующий — уже человек', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one')]);
    const scroller = fakeScroller();
    // Новое снизу: лента прыгает к низу (2000).
    setFeed([prompt('p1', 'one'), text('t1', 'two')], 2);
    expect(scroller.top()).toBe(2000);
    // До события нашей прокрутки виртуализатор домерил строку: дно ушло на 600 px ниже. Событие
    // «не у низа» — наше, его не считаем: «Jump to latest» нет.
    scroller.setHeight(2600);
    scroller.settle();
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();
    // Следующее событие — человек прокрутил вверх.
    scroller.scrollTo(100);
    expect(screen.getAllByRole('button', { name: S.chat.jumpToLatest })).toHaveLength(1);
  });

  it('прокрутка к низу без сдвига флага не ставит: прокрутка человека сразу после неё учитывается', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one')]);
    const scroller = fakeScroller();
    setFeed([prompt('p1', 'one'), text('t1', 'two')], 2);
    scroller.settle();
    // Уже у самого дна: новый элемент той же высоты дна не сдвигает — события не будет.
    setFeed([prompt('p1', 'one'), text('t1', 'two'), turn('u1')], 3);
    expect(scroller.top()).toBe(2000);
    scroller.scrollTo(100);
    expect(screen.getAllByRole('button', { name: S.chat.jumpToLatest })).toHaveLength(1);
  });
});

describe('ChatView — поле ввода и тулбар', () => {
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const type = (value: string): void => {
    fireEvent.change(field(), { target: { value } });
  };
  const sends = (): unknown[] => bridge.calls.filter((call) => call.method === 'pty.send').map((call) => call.params);

  it('диктовка в поле чата: текст в поле, pty.send не звался', async () => {
    useUiStore.setState({ ui: { ...useUiStore.getState().ui, voice: { enabled: true, model: 'small', language: 'auto' } } });
    const dispose = useDictationStore.getState().configure(fakeDictationDeps('hello from voice'));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    const mic = screen.getByTestId('mic');
    fireEvent.click(within(mic).getByRole('button'));
    await waitFor(() => expect(mic.dataset.state).toBe('recording'));
    fireEvent.click(within(mic).getByRole('button'));
    await waitFor(() => expect(field().value).toBe('hello from voice'));
    expect(sends()).toEqual([]);
    dispose();
  });

  it('Enter — pty.send с submit: true, поле пустеет; Shift+Enter — не отправляет', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('first line');
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(sends()).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toEqual([{ ref: REF, text: 'first line', submit: true, requestedAt: expect.any(Number) }]);
    expect(field().value).toBe('');
    // До ответа хоста — серый «Waiting»; после Enter серый пузырь остаётся до прихода промпта.
    expect(screen.getByTestId('chat-queued').getAttribute('data-state')).toBe('waiting');
    await act(async () => {});
    expect(screen.getByTestId('chat-queued').getAttribute('data-state')).toBe('submitted');
    // Пустое поле Enter не отправляет.
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toHaveLength(1);
    await act(async () => {});
  });

  it('кнопка Send шлёт то же', () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('via button');
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.send }));
    expect(sends()).toEqual([{ ref: REF, text: 'via button', submit: true, requestedAt: expect.any(Number) }]);
  });

  it('пока идёт ход — Queue и серый элемент; уходит, когда пришёл промпт с тем же текстом', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    type('next');
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.queue }));
    expect(screen.getByTestId('chat-queued').textContent).toContain('next');
    await act(async () => {});
    expect(screen.getAllByTestId('chat-queued')).toHaveLength(1);

    setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', 'next')], 2);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(screen.getAllByTestId('chat-prompt')).toHaveLength(2);
  });

  it('промпт с указателями Parley подтверждает тот же серый пузырь', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    type('вот что еще нашли');
    fireEvent.keyDown(field(), { key: 'Enter' });
    const bubble = screen.getByTestId('chat-queued');
    await act(async () => {});
    expect(bubble.getAttribute('data-state')).toBe('queued');
    setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', 'New messages (1). Call check_inbox.\nвот что еще нашли\nNew messages (2). Call check_inbox.')], 2);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(screen.getAllByTestId('chat-prompt').at(-1)).toBe(bubble);
  });

  it('clears both Codex delivery indicators when a single recorded prompt contains both sends', async () => {
    const session = makeSession('s-01', 'Codex', { provider: 'codex' });
    sendDeps.session = () => session;
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: FEED_METHODS, features: ['feed-codex'] } });
    useProvidersStore.setState({ providers: [{ id: 'codex', label: 'Codex', available: true, version: '0.166.0', limits: null }], loaded: true });
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(session, 'chat');
    const composer = within(screen.getByTestId('chat-composer')).getByRole('textbox');
    const send = async (value: string) => {
      fireEvent.change(composer, { target: { value } });
      fireEvent.keyDown(composer, { key: 'Enter' });
      await act(async () => {});
    };
    const first = 'Check this screenshot\n\nAttachments:\n- `/tmp/example.png`';
    const second = 'Why does the agent show idle?';
    const initial = prompt('old', 'Earlier turn');
    setFeed([initial]);
    await send(first);
    setFeed([initial, turn('end')], 2);
    await send(second);
    const pending = screen.getAllByTestId('chat-queued');
    expect(pending.map(el => el.dataset.state)).toEqual(['queued', 'submitted']);
    setFeed([initial, turn('end'), prompt('batch', second + '\n' + first), text('reply', 'Answered both'), turn('complete')], 3);
    expect(screen.queryAllByTestId('chat-queued')).toHaveLength(0);
    expect(screen.getAllByTestId('chat-prompt')).toHaveLength(2);
    expect(screen.getAllByTestId('chat-prompt')[1]).toBe(pending[0]);
    expect(screen.getByText('Answered both')).toBeTruthy();
    expect(sends()).toHaveLength(2);
  });

  it('confirms a delayed native Kimi attachment and feedback from one user-context message', async () => {
    const session = makeSession('s-01', 'Kimi', { provider: 'kimi' });
    sendDeps.session = () => session;
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: FEED_METHODS,
      features: [KIMI_PTY_GENERATION_FEATURE, 'kimi-shared-terminal'] } });
    useProvidersStore.setState({ providers: [{ id: 'kimi', label: 'Kimi Code', available: true, version: '2.8.0', limits: null }], loaded: true });
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(session, 'chat');
    setFeed([]);
    const composer = within(screen.getByTestId('chat-composer')).getByRole('textbox');
    const send = async (value: string) => {
      fireEvent.change(composer, { target: { value } });
      fireEvent.keyDown(composer, { key: 'Enter' });
      await act(async () => {});
    };
    const annotation = '/tmp/drops/context/annotations-example-c15f.md';
    const attachment = `@"${annotation}" @"${annotation.replace('.md', '.png')}"`;
    const feedback = 'The filters and the panel padding differ from the design.';
    await send(attachment + ' ');
    await send(feedback);
    setFeed([text('background', 'Earlier work is still running')], 2);
    const pending = screen.getAllByTestId('chat-queued');
    expect(pending).toHaveLength(2);
    const labels = pending.map(row => row.textContent);
    setFeed([prompt('kimi-native:session_test:prompt:msg_42', attachment + '\n\n' + feedback), text('reply', 'Checking the annotations')], 3);
    expect(screen.queryAllByTestId('chat-queued')).toHaveLength(0);
    expect(labels.every(label => label?.includes('Waiting for Kimi to accept the message'))).toBe(true);
    const recorded = screen.getByTestId('chat-prompt');
    expect(recorded).toBe(pending[0]);
    expect(within(recorded).getByTestId('chat-attachment').dataset.path).toBe(annotation);
    expect(recorded.textContent).toContain(feedback);
    expect(recorded.textContent).not.toContain('/tmp/');
    expect(sends()).toHaveLength(2);
  });

  it('busy — серый «Waiting» остаётся без тоста, через секунду повтор; после удачи ждёт промпт', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let busy = true;
      bridge.setHandler('pty.send', () =>
        busy ? { inserted: false, submitted: false, reason: 'busy' as const } : { inserted: true, submitted: true, reason: null },
      );
      renderBody(makeSession('s-01', 'S01'));
      setFeed([prompt('p1', 'go'), turn('u1')]);
      type('later');
      fireEvent.keyDown(field(), { key: 'Enter' });
      await act(async () => {});
      expect(screen.getByTestId('chat-queued').getAttribute('data-state')).toBe('waiting');
      expect(toast.error).not.toHaveBeenCalled();
      busy = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(sends()).toHaveLength(2);
      expect(screen.getByTestId('chat-queued').getAttribute('data-state')).toBe('submitted');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stop у хоста с feed.interrupt зовёт метод, а не шлёт Esc сам (живая проверка 2026-10-02)', async () => {
    hostWith([...FEED_METHODS, 'feed.interrupt']);
    bridge.setHandler('feed.interrupt', () => ({ ok: true }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    fireEvent.click(screen.getByRole('button', { name: S.chat.stop }));
    await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'feed.interrupt', params: { ref: REF } }));
    expect(bridge.notified.some((note) => note.method === 'pty.input')).toBe(false);
  });

  it('Stop виден только во время хода; хост без feed.interrupt — Esc через pty.input', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), turn('u1')]);
    expect(screen.queryByRole('button', { name: S.chat.stop })).toBeNull();
    setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', 'again')], 2);
    fireEvent.click(screen.getByRole('button', { name: S.chat.stop }));
    expect(bridge.notified).toContainEqual({ method: 'pty.input', params: { ref: REF, data: '\x1b' } });
  });

  it('Stop — в поле ввода, рядом с Queue, и не в тулбаре (живая проверка 2026-10-02)', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    const stop = screen.getByTestId('chat-stop');
    expect(screen.getByTestId('chat-composer').contains(stop)).toBe(true);
    expect(screen.getByTestId('chat-toolbar').contains(stop)).toBe(false);
    expect(screen.getByTestId('chat-toolbar').querySelector('button[title="' + S.chat.stopTitle + '"]')).toBeNull();
  });

  it('модель — из notice старта сессии и смены модели; нет — ничего', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    expect(screen.queryByTestId('chat-model')).toBeNull();
    setFeed([
      { id: 'n1', at: AT, kind: 'notice', notice: { type: 'session-start', source: 'startup', model: 'claude-opus-5-5' } },
      { id: 'n2', at: AT, kind: 'notice', notice: { type: 'model-switch', from: 'claude-opus-5-5', to: 'claude-sonnet-5', source: 'user' } },
    ], 2);
    expect(screen.getByTestId('chat-model').textContent).toBe('claude-sonnet-5');
  });

  it('неживая сессия (уснула) с лентой «в ходе» — Send, а не Queue, и Stop нет', () => {
    renderBody(makeSession('s-01', 'S01', { lifecycle: 'sleeping' }));
    setFeed([prompt('p1', 'go')]);
    type('hello');
    expect(screen.getAllByRole('button', { name: S.chat.composer.send })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: S.chat.composer.queue })).toBeNull();
    expect(screen.queryByRole('button', { name: S.chat.stop })).toBeNull();
  });

  it('лента кончилась /exit без конца хода (как журнал p5b) — Stop и Queue нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', '/exit')]);
    type('hello');
    expect(screen.getAllByRole('button', { name: S.chat.composer.send })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: S.chat.stop })).toBeNull();
  });

  it('набрал → Terminal → Chat: текст на месте, поле в фокусе', () => {
    const view = renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    expect(document.activeElement).toBe(field());
    type('draft text');
    view.rerender(body(makeSession('s-01', 'S01'), 'terminal'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    view.rerender(body(makeSession('s-01', 'S01'), 'chat'));
    expect(field().value).toBe('draft text');
    expect(document.activeElement).toBe(field());
  });

  it('после отправки кнопкой фокус остаётся в поле', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('via button');
    const send = screen.getByRole('button', { name: S.chat.composer.send });
    send.focus();
    fireEvent.click(send);
    expect(document.activeElement).toBe(field());
    await act(async () => {});
  });

  it('серый элемент очереди переживает размонтирование вида', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    const view = renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    type('queued one');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    view.unmount();
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.getByTestId('chat-queued').textContent).toContain('queued one');
  });

  it('успешная отправка — без тоста «Sent to»; окончательный отказ — прежний тост', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('quiet');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'no-paste-mode' }));
    type('loud');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(vi.mocked(toast.error).mock.calls.map((call) => call[0])).toEqual([S.send.noPasteMode('S01')]);
  });
});

describe('автопоказ терминала до SessionStart (кусок 4a, решение М)', () => {
  it('без явного view и без событий журнала — терминал; первое событие переключает на чат', () => {
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle', { lastEventAt: null })]) });
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.getAllByTestId('terminal-body')).toHaveLength(1);
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]) }));
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
  });

  it('снимок активности ещё не пришёл (loaded ложно) — вид не выбран, заглушка; явный view побеждает', () => {
    useActivityStore.setState({ byRef: {}, loaded: false });
    const view = renderBody(makeSession('s-01', 'S01'));
    expect(screen.getAllByTestId('tab-view-pending')).toHaveLength(1);
    expect(screen.queryByTestId('terminal-body')).toBeNull();
    expect(screen.queryByTestId('chat-view')).toBeNull();
    view.unmount();
    renderBody(makeSession('s-01', 'S01'), 'chat');
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
  });

  it('записи активности нет вовсе — терминал', () => {
    useActivityStore.setState({ byRef: {} });
    renderBody(makeSession('s-01', 'S01'));
    expect(screen.getAllByTestId('terminal-body')).toHaveLength(1);
  });

  it('явный view побеждает: chat до старта остаётся чатом, terminal после старта — терминалом', () => {
    useActivityStore.setState({ byRef: {} });
    const view = renderBody(makeSession('s-01', 'S01'), 'chat');
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
    view.unmount();
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]) });
    renderBody(makeSession('s-01', 'S01'), 'terminal');
    expect(screen.queryByTestId('chat-view')).toBeNull();
  });
});

describe('ChatView — баннер ожидания в терминале (кусок 4a, решение Н)', () => {
  const WORK_KEY = '/tmp/p w-01';
  const card = (state: 'pending' | 'allowed'): FeedItem => ({
    id: 'card-1',
    at: AT,
    kind: 'permission',
    cardId: 'card-1',
    state,
    toolUseId: null,
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    suggestions: [],
    notified: false,
  });
  const activity = (value: 'blocked' | 'idle'): void =>
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, value)]) });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const settle = (ms = 300): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  it('a Qwen Code session blocked without a card shows "Waiting for approval in the terminal"', () => {
    useLayoutStore.setState({
      activeWorkKey: WORK_KEY,
      layouts: {
        [WORK_KEY]: {
          root: { type: 'group', id: 'g1', tabs: [{ kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }], activeTabId: 'terminal:s-01' },
          activeGroupId: 'g1',
          closedTabs: [],
        },
      },
      hydrated: { [WORK_KEY]: true },
      pending: {},
      history: EMPTY_HISTORY,
      mru: {},
      navigating: false,
    });
    useProvidersStore.setState({ providers: [{ id: 'qwen', label: 'Qwen Code', available: true, family: 'qwen', version: '0.27.2', limits: null } as never], loaded: true });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.4.0', methods: FEED_METHODS, features: ['feed-qwen'] } as never });
    activity('blocked');
    renderBody({ ...makeSession('s-01', 'S01'), provider: 'qwen' });
    setFeed([prompt('p1', 'hi')]);
    settle();
    expect(screen.getByTestId('chat-waiting-banner').textContent).toContain('Waiting for approval in the terminal');
  });

  it('an OpenCode session blocked without a card shows "Waiting for approval in the terminal"', () => {
    useLayoutStore.setState({
      activeWorkKey: WORK_KEY,
      layouts: {
        [WORK_KEY]: {
          root: { type: 'group', id: 'g1', tabs: [{ kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }], activeTabId: 'terminal:s-01' },
          activeGroupId: 'g1',
          closedTabs: [],
        },
      },
      hydrated: { [WORK_KEY]: true },
      pending: {},
      history: EMPTY_HISTORY,
      mru: {},
      navigating: false,
    });
    useProvidersStore.setState({ providers: [{ id: 'opencode', label: 'OpenCode', available: true, family: 'opencode', version: '2.2.7', limits: null } as never], loaded: true });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.4.0', methods: FEED_METHODS, features: ['feed-opencode'] } as never });
    activity('blocked');
    renderBody({ ...makeSession('s-01', 'S01'), provider: 'opencode' });
    setFeed([prompt('p1', 'hi')]);
    settle();
    expect(screen.getByTestId('chat-waiting-banner').textContent).toContain(S.chat.waitingBanner.opencodeApproval);
  });

  it('blocked без pending-карточки — баннер есть через 300 мс; клик уводит вкладку в терминал', () => {
    useLayoutStore.setState({
      activeWorkKey: WORK_KEY,
      layouts: {
        [WORK_KEY]: {
          root: { type: 'group', id: 'g1', tabs: [{ kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }], activeTabId: 'terminal:s-01' },
          activeGroupId: 'g1',
          closedTabs: [],
        },
      },
      hydrated: { [WORK_KEY]: true },
      pending: {},
      history: EMPTY_HISTORY,
      mru: {},
      navigating: false,
    });
    activity('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    settle();
    expect(screen.getByTestId('chat-waiting-banner').textContent).toContain(S.chat.waitingBanner.text);
    fireEvent.click(screen.getByTestId('chat-waiting-open'));
    const layout = useLayoutStore.getState().layouts[WORK_KEY]!;
    const root = layout.root;
    expect(root.type === 'group' ? root.tabs[0] : null).toMatchObject({ id: 'terminal:s-01', view: 'terminal' });
  });

  it('условие держится 100 мс — баннера нет; 300 мс — есть; пропало — баннера нет сразу', () => {
    activity('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    settle(100);
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
    settle(200);
    expect(screen.getByTestId('chat-waiting-banner')).not.toBeNull();
    // Пропажа условия снимает баннер без ожидания.
    act(() => activity('idle'));
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });

  it('карточка PermissionRequest пришла раньше 300 мс — баннер не мелькнул', () => {
    activity('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    settle(150);
    setFeed([prompt('p1', 'hi'), card('pending')], 2);
    settle(1000);
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });

  it('blocked с pending-карточкой — баннера нет; карточка улажена — баннер появляется через 300 мс', () => {
    activity('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([card('pending')]);
    settle(1000);
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
    setFeed([card('allowed')], 2);
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
    settle();
    expect(screen.getByTestId('chat-waiting-banner')).not.toBeNull();
  });

  it('idle — баннера нет', () => {
    activity('idle');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    settle(1000);
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });
});

describe('ChatView — панель вопроса терминала (план 2026-11-18, задача 2)', () => {
  const card = (): Extract<FeedItem, { kind: 'permission' }> => ({
    id: 'card-1',
    at: AT,
    kind: 'permission',
    cardId: 'card-1',
    state: 'pending',
    toolUseId: null,
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    suggestions: [],
    notified: false,
  });
  const need = (kind: 'approval' | 'startup') => ({ kind, since: AT, detail: null, resetsAt: null, window: null, account: null }) as const;
  const wait = (value: 'blocked' | 'idle', withNeed?: 'approval' | 'startup'): void =>
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, value, withNeed === undefined ? {} : { need: need(withNeed) })]) });
  const settle = async (ms = 300): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  let disposeFeed: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    bridge.setHandler('pty.screenText', () => ({ lines: ['', 'Trust this folder?', ''] }));
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [] }));
  });
  afterEach(() => {
    disposeFeed?.();
    disposeFeed = undefined;
    vi.useRealTimers();
  });

  it.each(['qwen', 'custom-qwen-test'])('never mounts raw PTY or waiting banners across delayed %s questions and review', async provider => {
    disposeFeed = useFeedStore.getState().init(bridge);
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: [...FEED_METHODS, 'pty.screenText', 'feed.decide'], features: ['feed-qwen'] } });
    useProvidersStore.setState({ providers: [], loaded: false });
    const mounted: string[] = [];
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        for (const el of [node, ...node.querySelectorAll('[data-testid]')]) {
          const id = el.getAttribute('data-testid');
          if (id === 'chat-terminal-prompt' || id === 'terminal-body' || id === 'chat-waiting-banner') mounted.push(id);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      // Generic blocked activity can be published before Qwen's question classification.
      wait('blocked', 'approval');
      renderBody(makeSession('s-01', provider, { provider }), 'chat');
      await settle(1500);
      expect(screen.getByTestId('tab-view-pending')).toBeDefined();
      expect(mounted).toEqual([]);
      act(() => useProvidersStore.setState({ providers: [{ id: provider, label: provider, available: true,
        family: 'qwen', version: '0.27.2', limits: null }], loaded: true }));
      await settle(1500);
      expect(mounted).toEqual([]);
      expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
      act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'blocked', {
        need: { ...need('approval'), kind: 'question' },
      })]) }));
      await settle(1500);
      const question: FeedQuestionCard = { id: 'q1', cardId: 'q1', at: AT, state: 'pending', kind: 'question',
        toolName: 'AskUserQuestion', toolUseId: null, toolInput: {}, questions: [{ question: 'Which colour?', header: null,
          options: [{ label: 'Blue', description: null }, { label: 'Green', description: null }], multiSelect: false }] };
      setFeed([question]);
      await settle(0);
      expect(within(screen.getByTestId('chat-pending-cards')).getByTestId('chat-card').textContent).toContain('Which colour?');
      expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
      bridge.setHandler('feed.decide', () => {
        setFeed([{ ...question, state: 'answered', answers: { 'Which colour?': 'Green' } }], 2);
        return { applied: true, state: 'answered' };
      });
      fireEvent.click(screen.getByRole('radio', { name: 'Green' }));
      fireEvent.click(screen.getByTestId('card-submit'));
      await settle(1500);
      expect(screen.queryByTestId('chat-pending-cards')).toBeNull();
      expect(bridge.calls.find(call => call.method === 'feed.decide')?.params).toMatchObject({
        cardId: 'q1', decision: { kind: 'question', answers: { 'Which colour?': 'Green' } },
      });
      const second = { ...question, id: 'q2', cardId: 'q2', questions: [{ ...question.questions[0]!, question: 'Which shape?' }] };
      setFeed([{ ...question, state: 'answered' }, second], 3);
      await settle(1500);
      expect(within(screen.getByTestId('chat-pending-cards')).getByTestId('chat-card').textContent).toContain('Which shape?');
      setFeed([{ ...question, state: 'answered' }, { ...second, state: 'answered' }], 4);
      await settle(1500);
      const review = { ...question, id: 'review', cardId: 'review', questions: [{ ...question.questions[0]!,
        question: 'Ready to submit your answers?', options: [{ label: 'Submit answers', description: null }, { label: 'Cancel', description: null }] }] };
      setFeed([{ ...question, state: 'answered' }, { ...second, state: 'answered' }, review], 5);
      await settle(1500);
      expect(within(screen.getByTestId('chat-pending-cards')).getByTestId('chat-card').textContent).toContain('Ready to submit your answers?');
      expect(mounted).toEqual([]);
      expect(bridge.calls.filter(call => call.method === 'pty.screenText')).toEqual([]);
      expect(bridge.notified.filter(call => call.method === 'pty.input')).toEqual([]);
    } finally {
      observer.disconnect();
    }
  });

  it.each(['qwen', 'custom-qwen-test'])('keeps %s question waits safe while provider family hydrates', async provider => {
    hostWith([...FEED_METHODS, 'pty.screenText']);
    useProvidersStore.setState({ providers: [], loaded: false });
    wait('blocked');
    // Exercise ChatView itself while metadata for an already open Chat is refreshed.
    render(<ChatView workKey="/tmp/p w-01" tab={{ kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01', view: 'chat' }}
      sessionRef={REF} visible live bridge={bridge} sendDeps={sendDeps} provider={provider} storedModel={null} storedEffort={null} />);
    await settle(1500);
    act(() => useProvidersStore.setState({ providers: [{ id: provider, label: provider, available: true, version: '0.27.2', limits: null }], loaded: true }));
    await settle(1500);
    act(() => useProvidersStore.setState({ providers: [{ id: provider, label: provider, available: true, family: 'qwen', version: '0.27.2', limits: null }] }));
    await settle(1500);
    expect(bridge.calls.filter(call => call.method === 'pty.screenText')).toEqual([]);
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });

  it('keeps manual Terminal navigation available for an unrecognised Qwen question', async () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: [...FEED_METHODS, 'pty.screenText'], features: ['feed-qwen'] } });
    useProvidersStore.setState({ providers: [{ id: 'qwen', label: 'Qwen', available: true, family: 'qwen', version: '0.27.2', limits: null }], loaded: true });
    const key = '/tmp/p w-01';
    const tab = { kind: 'terminal' as const, id: 'terminal:s-01', sessionId: 's-01', view: 'chat' as const };
    const originalLayout = useLayoutStore.getState();
    try {
      originalLayout.drop(key);
      originalLayout.hydrate(key, openTab(emptyLayout(), tab));
      wait('blocked');
      const session = makeSession('s-01', 'Qwen', { provider: 'qwen' });
      const view = renderBody(session, 'chat');
      await settle(1500);
      expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
      fireEvent.click(segment('Terminal'));
      const result = findTab(useLayoutStore.getState().layouts[key]!, tab.id);
      expect(result?.group.tabs[result.index]).toMatchObject({ view: 'terminal' });
      view.rerender(body(session, 'terminal'));
      expect(segment('Terminal').getAttribute('aria-checked')).toBe('true');
      expect(screen.getByTestId('terminal-body')).toBeDefined();
      expect(screen.queryByTestId('chat-view')).toBeNull();
    } finally {
      useLayoutStore.setState(originalLayout);
    }
  });

  it.each(['startup', 'sign-in'] as const)('retains Qwen %s terminal fallback', async kind => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: [...FEED_METHODS, 'pty.screenText'], features: ['feed-qwen'] } });
    useProvidersStore.setState({ providers: [{ id: 'qwen', label: 'Qwen', available: true, family: 'qwen', version: '0.27.2', limits: null }], loaded: true });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'blocked', { need: { ...need('startup'), kind } })]) });
    renderBody(makeSession('s-01', 'Qwen', { provider: 'qwen' }), 'chat');
    await settle(300);
    expect(screen.getByTestId('chat-terminal-prompt')).toBeDefined();
  });

  it.each([false, true])('keeps the Kimi draft and uses provider options without raw answer controls (shared=%s)', async (shared) => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: [...FEED_METHODS, 'pty.screenText', 'kimi.getState', 'feed.decide', 'feed.interrupt'],
      features: [KIMI_PTY_GENERATION_FEATURE, ...(shared ? ['kimi-shared-terminal'] : [])] } });
    useProvidersStore.setState({ providers: [{ id: 'kimi', label: 'Kimi Code', available: true, version: null, limits: null }], loaded: true });
    const earlier = prompt('p1', 'review notes');
    bridge.setHandler('feed.subscribe', () => ({ ok: true }));
    bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
    bridge.setHandler('kimi.getState', () => ({ requests: [], config: [{
      id: 'model', name: 'ACP model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'Kimi A' }],
    }] }));
    bridge.setHandler('feed.snapshot', () => ({ schemaVersion: 1, mode: null, revision: 1, items: [earlier] }));
    bridge.setHandler('feed.decide', () => ({ applied: true, state: 'allowed' }));
    disposeFeed = useFeedStore.getState().init(bridge);
    useFeedStore.getState().open(REF);
    renderBody(makeSession('s-01', 'Kimi', { provider: 'kimi' }), 'chat');
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: S.chat.composer.kimiLabel });
    fireEvent.change(field, { target: { value: 'my unsent follow-up' } });
    act(() => wait('blocked', 'approval'));
    await settle(1000);

    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    if (shared) {
      const key = '/tmp/p w-01';
      const tab = { id: 'terminal:s-01', kind: 'terminal' as const, sessionId: REF.sessionId, view: 'chat' as const };
      const originalLayout = useLayoutStore.getState();
      try {
        originalLayout.drop(key);
        originalLayout.hydrate(key, openTab(emptyLayout(), tab));
        fireEvent.click(screen.getByRole('button', { name: S.chat.waitingBanner.open }));
        const result = findTab(useLayoutStore.getState().layouts[key]!, tab.id);
        expect(result?.group.tabs[result.index]).toMatchObject({ view: 'terminal' });
      } finally {
        useLayoutStore.setState(originalLayout);
      }
      expect(screen.queryByRole('button', { name: /Kimi A/ })).toBeNull();
      expect(bridge.calls.some(({ method }) => method === 'kimi.getState')).toBe(false);
    } else {
      expect(screen.getByTestId('chat-waiting-banner').textContent).toBe(S.chat.kimi.waitingForRequest);
      expect(screen.queryByTestId('chat-waiting-open')).toBeNull();
    }
    expect(bridge.calls.some(({ method }) => method === 'pty.screenText')).toBe(false);
    expect(field.value).toBe('my unsent follow-up');

    act(() => bridge.emit('feed.changed', { ref: REF, mode: null, revision: 2, decisions: 'window', removed: [],
      upsert: [{ ...card(), id: 'kimi:request', cardId: 'kimi:request', permissionOptions: [
        { name: 'Approve Kimi request', optionId: 'once', kind: 'allow_once' },
        { name: 'Reject this tool', optionId: 'reject-this-tool', kind: 'reject_once' },
      ] }],
    }));
    await settle();
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reject this tool' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Approve Kimi request' }));
    await settle(0);
    expect(bridge.calls).toContainEqual({ method: 'feed.decide', params: {
      ref: REF, cardId: 'kimi:request', decision: { kind: 'permission', behavior: 'allow', optionId: 'once' },
    } });
    expect(bridge.notified.some(({ method }) => method === 'pty.input')).toBe(false);
    expect(field.value).toBe('my unsent follow-up');
  });

  it.each(['kimi', 'claude'] as const)('keeps the raw prompt for compatible %s hosts', async (provider) => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: [...FEED_METHODS, 'pty.screenText', 'kimi.getState'], features: [provider === 'kimi' ? KIMI_NATIVE_TERMINAL_FEATURE : KIMI_PTY_GENERATION_FEATURE] } });
    if (provider === 'kimi') {
      useProvidersStore.setState({ providers: [{ id: 'kimi', label: 'Kimi Code', available: true, version: null, limits: null }], loaded: true });
    }
    wait('blocked');
    renderBody(makeSession('s-01', 'S01', { provider }), 'chat');
    setFeed([prompt('p1', 'hi')]);
    await settle();
    fireEvent.click(screen.getByTestId('chat-terminal-prompt-escape'));
    expect(bridge.notified).toContainEqual({ method: 'pty.input', params: { ref: REF, data: '\x1b' } });
  });

  it('хост знает pty.screenText: при ожидании — панель с текстом экрана, прежнего баннера нет', async () => {
    hostWith([...FEED_METHODS, 'pty.screenText']);
    wait('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    await settle();
    expect(screen.getByTestId('chat-terminal-prompt')).not.toBeNull();
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
    expect(screen.getByTestId('chat-terminal-prompt-screen').textContent).toBe('Trust this folder?');
    expect(screen.getByTestId('chat-terminal-prompt-title').textContent).toBe(S.chat.waitingBanner.text);
  });

  it('заголовок — причина ожидания из needReason, когда нужда известна', async () => {
    hostWith([...FEED_METHODS, 'pty.screenText']);
    wait('blocked', 'approval');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    await settle();
    expect(screen.getByTestId('chat-terminal-prompt-title').textContent).toBe('Waiting for your approval in its terminal');
  });

  it('хост без pty.screenText: прежний баннер, панели нет, запросов экрана нет', async () => {
    hostWith(FEED_METHODS);
    wait('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    await settle(1000);
    expect(screen.getByTestId('chat-waiting-banner').textContent).toContain(S.chat.waitingBanner.text);
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect(bridge.calls.filter((c) => c.method === 'pty.screenText')).toHaveLength(0);
  });

  it('ждущая карточка в ленте — нет ни панели, ни баннера', async () => {
    hostWith([...FEED_METHODS, 'pty.screenText']);
    wait('blocked');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([card()]);
    await settle(1000);
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });

  it('renders the Codex hook warning and three explicit choices in Chat before the first turn', async () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...FEED_METHODS, 'pty.screenText', 'feed.decide'], features: ['feed-codex'] } });
    useProvidersStore.setState({ providers: [{ id: 'codex', label: 'Codex', available: true, version: '0.166.0', limits: null }], loaded: true });
    wait('blocked', 'startup');
    const answer = "Continue without trusting (hooks won't run)";
    const card: FeedQuestionCard = {
      id: 'codex-startup:test', cardId: 'codex-startup:test', kind: 'question', at: AT, state: 'pending',
      via: 'terminal', toolName: 'codex_startup', toolUseId: null, toolInput: {},
      questions: [{ header: 'Hooks need review', question: '1 hook is new or changed. Hooks can run outside the sandbox after you trust them.',
        multiSelect: false, field: { id: 'answer', type: 'choice', required: true },
        options: ['Review hooks', 'Trust all and continue', answer].map(label => ({ label, description: null })) }],
    };
    bridge.setHandler('feed.subscribe', () => ({ ok: true }));
    bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
    bridge.setHandler('feed.snapshot', () => ({ schemaVersion: 1, mode: null, revision: 1, decisions: 'window', items: [card] }));
    bridge.setHandler('feed.decide', () => ({ applied: true, state: 'answered' }));
    disposeFeed = useFeedStore.getState().init(bridge);
    useFeedStore.getState().open(REF);
    renderBody(makeSession('s-01', 'Codex', { provider: 'codex' }), 'chat');
    await settle();
    const dock = screen.getByTestId('chat-pending-cards');
    expect(dock.nextElementSibling).toBe(screen.getByTestId('chat-composer'));
    expect(within(dock).getByTestId('chat-card')).toBeTruthy();
    expect(screen.getByText('Hooks need review')).toBeTruthy();
    expect(screen.getByTestId('chat-card').textContent).toContain('Hooks can run outside the sandbox');
    expect(screen.getAllByTestId('card-option')).toHaveLength(3);
    expect(screen.queryByTestId('card-other')).toBeNull();
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect((screen.getByTestId('card-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: answer }));
    fireEvent.click(screen.getByTestId('card-submit'));
    expect(bridge.calls.find(call => call.method === 'feed.decide')?.params).toMatchObject({
      cardId: card.id, decision: { kind: 'question', answers: {}, values: { answer } },
    });
  });

  it.each(['qwen', 'kimi'] as const)('keeps active %s requests above the composer and restores answered cards to history', async provider => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...FEED_METHODS, 'feed.decide', 'kimi.getState'],
      features: provider === 'qwen' ? ['feed-qwen'] : [KIMI_PTY_GENERATION_FEATURE, 'kimi-shared-terminal'] } });
    useProvidersStore.setState({ providers: [{ id: provider, label: provider, available: true, family: provider,
      version: provider === 'qwen' ? '0.27.2' : '2.7.3', limits: null }], loaded: true });
    renderBody(makeSession('s-01', provider, { provider }), 'chat');
    const question: FeedQuestionCard = { id: 'question', cardId: 'question', at: AT, state: 'pending', kind: 'question',
      toolName: 'AskUserQuestion', toolUseId: null, toolInput: {}, questions: [{ question: 'Which file?', header: null,
        options: [{ label: 'README.md', description: null }, { label: 'CHANGELOG.md', description: null }], multiSelect: false }] };
    const history = Array.from({length: 100}, (_, i) => text('message-' + i, 'Message ' + i));
    setFeed([...history, question, card()]);
    await settle();
    const dock = screen.getByTestId('chat-pending-cards');
    expect(dock.nextElementSibling).toBe(screen.getByTestId('chat-composer'));
    expect(within(dock).getAllByTestId('chat-card')).toHaveLength(2);
    expect(within(screen.getByTestId('chat-feed')).queryByTestId('chat-card')).toBeNull();
    const field = within(screen.getByTestId('chat-composer')).getByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(field, { target: { value: 'my draft' } });
    setFeed([...history, { ...question, state: 'answered', answers: { 'Which file?': 'README.md' } }, card()], 2);
    await settle();
    expect(within(dock).getAllByTestId('chat-card')).toHaveLength(1);
    expect(within(screen.getByTestId('chat-feed')).getByTestId('chat-card').dataset.cardState).toBe('answered');
    expect(field.value).toBe('my draft');
  });

  it('нужда вида startup показывает панель, даже если активность не blocked', async () => {
    hostWith([...FEED_METHODS, 'pty.screenText']);
    wait('idle', 'startup');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    await settle();
    expect(screen.getByTestId('chat-terminal-prompt-title').textContent).toBe('Waiting in its terminal since launch (sign-in, folder trust or another startup screen)');
  });

  it('нужда startup без pty.screenText баннера не добавляет', async () => {
    hostWith(FEED_METHODS);
    wait('idle', 'startup');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    await settle(1000);
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect(screen.queryByTestId('chat-waiting-banner')).toBeNull();
  });
});

describe('ChatView — меню режима (кусок 4a, решения К и Л)', () => {
  const MODE_METHODS = [...FEED_METHODS, 'sessions.setMode'];
  const trigger = (): HTMLElement => screen.getByTestId('chat-mode');
  const openMenu = (): void => {
    fireEvent.keyDown(trigger(), { key: 'Enter' });
  };
  const options = (): HTMLElement[] => screen.getAllByTestId('chat-mode-option');

  function setMode(mode: string | null): void {
    act(() => {
      useFeedStore.setState({ feeds: { [refKey(REF)]: { items: [], revision: 1, mode, decisions: null, status: 'ready' } } });
    });
  }

  it('хост без sessions.setMode — меню нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setMode('default');
    expect(screen.queryByTestId('chat-mode')).toBeNull();
  });

  it('подпись — текущий режим ленты: Manual, Accept edits, Plan, сырая строка, Mode без режима', () => {
    hostWith(MODE_METHODS);
    renderBody(makeSession('s-01', 'S01'));
    setMode(null);
    expect(trigger().textContent).toBe(S.chat.mode.unknown);
    setMode('default');
    expect(trigger().textContent).toBe('Manual');
    setMode('acceptEdits');
    expect(trigger().textContent).toBe('Accept edits');
    setMode('plan');
    expect(trigger().textContent).toBe('Plan');
    setMode('auto');
    expect(trigger().textContent).toBe('Auto');
    setMode('bypassPermissions');
    expect(trigger().textContent).toBe('bypassPermissions');
  });

  it('пункты Manual, Accept edits, Plan, Auto; текущий отмечен; выбор зовёт sessions.setMode', async () => {
    hostWith(MODE_METHODS);
    bridge.setHandler('sessions.setMode', () => ({ mode: 'plan', verified: true }));
    renderBody(makeSession('s-01', 'S01'));
    setMode('default');
    openMenu();
    expect(options().map((option) => option.dataset.mode)).toEqual(['default', 'acceptEdits', 'plan', 'auto']);
    expect(options()[0]!.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(options()[2]!);
    await act(async () => {});
    expect(bridge.calls.filter((call) => call.method === 'sessions.setMode').map((call) => call.params)).toEqual([
      { ref: REF, mode: 'plan' },
    ]);
    expect(toast).not.toHaveBeenCalled();
  });

  it('verified false — тост «откройте терминал»; ошибка моста — тост с отказом', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hostWith(MODE_METHODS);
    bridge.setHandler('sessions.setMode', () => ({ mode: null, verified: false }));
    renderBody(makeSession('s-01', 'S01'));
    setMode('default');
    openMenu();
    fireEvent.click(options()[1]!);
    await act(async () => {});
    expect(vi.mocked(toast).mock.calls.map((call) => call[0])).toEqual([S.chat.mode.openTerminal]);

    bridge.setHandler('sessions.setMode', () => {
      throw new Error('boom');
    });
    openMenu();
    fireEvent.click(options()[1]!);
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('сессия не живая (спит) — меню выключено, sessions.setMode не зовётся', () => {
    hostWith(MODE_METHODS);
    renderBody(makeSession('s-01', 'S01', { lifecycle: 'sleeping' }));
    setMode('default');
    expect((trigger() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(trigger(), { key: 'Enter' });
    expect(screen.queryAllByTestId('chat-mode-option')).toHaveLength(0);
    expect(bridge.calls.some((call) => call.method === 'sessions.setMode')).toBe(false);
  });

  it('пока запрос в пути — меню выключено', async () => {
    hostWith(MODE_METHODS);
    let answer!: (value: { mode: string; verified: boolean }) => void;
    bridge.setHandler('sessions.setMode', () => new Promise((resolve) => (answer = resolve)));
    renderBody(makeSession('s-01', 'S01'));
    setMode('default');
    openMenu();
    fireEvent.click(options()[1]!);
    await act(async () => {});
    expect((trigger() as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer({ mode: 'acceptEdits', verified: true }));
    expect((trigger() as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('ChatView — индикатор работы и Resume (живая проверка 2026-10-02)', () => {
  it('shows a shared Kimi turn before the Chat feed catches up and stops labeling it working on block or end', () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
      methods: FEED_METHODS, features: ['kimi-shared-terminal'] } });
    renderBody(makeSession('s-01', 'Kimi', { provider: 'kimi' }), 'chat');
    setFeed([prompt('old', 'Previous turn'), turn('old-end')]);
    const setActivity = (value: 'working' | 'blocked' | 'unseen', turnEndedAt?: string) =>
      act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, value, { turnEndedAt })]) }));
    setActivity('working');
    expect(screen.getByTestId('chat-working').textContent).toContain(S.chat.working);

    setFeed([prompt('new', 'Think')], 2);
    setActivity('blocked');
    expect(screen.queryByTestId('chat-working')).toBeNull();
    setActivity('working');
    expect(screen.getByTestId('chat-working')).toBeTruthy();
    setActivity('unseen', AT);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    expect(screen.queryByTestId('chat-stop')).toBeNull();
  });

  it('shows retry attempts with Stop available, then clears the countdown on recovery or failure', () => {
    renderBody(makeSession('s-01', 'S01'));
    const retry: FeedItem = {
      id: 'retry:6', at: new Date().toISOString(), kind: 'error', error: '429',
      message: 'Usage limit reached for 5 hour.',
      retry: { delayMs: 8000, attempt: 6, maxAttempts: 10 },
    };
    setFeed([prompt('p1', 'go'), retry]);
    expect(screen.getByTestId('chat-working').textContent).toContain('attempt 6/10');
    expect(screen.getByRole('button', { name: S.chat.stop })).toBeTruthy();
    setFeed([prompt('p1', 'go'), retry, { ...text('answer', 'Recovered'), streaming: true }], 2);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    setFeed([prompt('p1', 'go'), retry, {
      id: 'failed', at: retry.at, kind: 'error', error: '429', message: 'Usage limit reached',
    }], 3);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    expect(screen.queryByRole('button', { name: S.chat.stop })).toBeNull();
    expect(screen.getByText(S.chat.error)).toBeTruthy();
  });

  it('ход идёт, текста нет — «Working…» со временем от последнего промпта; пишущийся текст или карточка — строки нет; конец хода — нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    expect(screen.getByTestId('chat-working').textContent).toContain(S.chat.working);
    setFeed([prompt('p1', 'go'), { ...text('t1', 'typing'), streaming: true }], 2);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    setFeed([prompt('p1', 'go'), turn('u1')], 3);
    expect(screen.queryByTestId('chat-working')).toBeNull();
    setFeed(
      [
        prompt('p1', 'go'),
        { id: 'c1', at: AT, kind: 'permission', cardId: 'c1', state: 'pending', toolUseId: null, toolName: 'Bash', toolInput: {}, suggestions: [], notified: false },
      ],
      4,
    );
    expect(screen.queryByTestId('chat-working')).toBeNull();
  });

  it('уснувшая сессия — карточка с Resume между лентой и полем; клик зовёт sessions.resume', async () => {
    useWorksStore.setState({
      entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-01', 'S01', { lifecycle: 'sleeping' })] })],
      branches: {},
      loading: false,
      error: null,
    });
    const resumes: unknown[] = [];
    bridge.setHandler('sessions.resume', (params) => {
      resumes.push(params);
      return undefined;
    });
    renderBody(makeSession('s-01', 'S01', { lifecycle: 'sleeping' }));
    setFeed([]);
    expect(screen.getByTestId('terminal-not-running')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.sidebar.sessionMenu.resume }));
    await act(async () => {});
    expect(resumes).toEqual([{ ref: REF }]);
    // Поле ввода остаётся.
    expect(screen.getByRole('textbox', { name: S.chat.composer.label })).not.toBeNull();
  });

  it('живая сессия — карточки нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    expect(screen.queryByTestId('terminal-not-running')).toBeNull();
  });
});

describe('ChatView — меню «модель · effort» (нормалайзер модели и effort 2026-10-06, 5.9)', () => {
  const CHOICE_METHODS = [...FEED_METHODS, 'sessions.setModel', 'sessions.setEffort'];
  const LEVELS = [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra high' },
    { id: 'max', label: 'Max' },
  ];
  const CLAUDE_LEVELS = {
    ...CLAUDE_OK,
    effort: true,
    models: [
      { id: 'opus', label: 'Opus', efforts: LEVELS },
      { id: 'haiku', label: 'Haiku', efforts: null },
      { id: 'opusplan[1m]', label: 'Opus Plan (1M context)', efforts: LEVELS },
    ],
  };
  const trigger = (): HTMLElement => screen.getByTestId('chat-model');
  const openMenu = (): void => {
    fireEvent.keyDown(trigger(), { key: 'Enter' });
  };
  const modelItems = (): HTMLElement[] => screen.queryAllByTestId('chat-model-option');
  const effortItems = (): HTMLElement[] => screen.queryAllByTestId('chat-effort-option');
  const paramsOf = (method: string): unknown[] => bridge.calls.filter((call) => call.method === method).map((call) => call.params);
  const started = (model: string): FeedItem => ({ id: 'n1', at: AT, kind: 'notice', notice: { type: 'session-start', source: 'startup', model } });
  const disabled = (items: HTMLElement[]): boolean[] => items.map((item) => item.hasAttribute('data-disabled'));

  beforeEach(() => {
    hostWith(CHOICE_METHODS);
    useProvidersStore.setState({ providers: [CLAUDE_LEVELS], loaded: true });
  });

  it('кнопка «модель · effort»: модель из ленты, иначе из карты подписью каталога; effort из карты; нет выбора — Default', () => {
    const view = renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'xhigh' }));
    setFeed([]);
    expect(trigger().getAttribute('title')).toBe('Opus · Extra high');
    setFeed([started('claude-opus-5-5')], 2);
    expect(trigger().getAttribute('title')).toBe('claude-opus-5-5 · Extra high');
    view.unmount();
    renderBody(makeSession('s-01', 'S01'));
    setFeed([], 3);
    expect(trigger().getAttribute('title')).toBe('Default · Default');
  });

  it('разделы — модели провайдера и уровни модели из карты, без пункта Default; отмечен выбор карты', () => {
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([]);
    openMenu();
    expect(modelItems().map((item) => [item.dataset.model, item.textContent])).toEqual([
      ['opus', 'Opus'],
      ['haiku', 'Haiku'],
      ['opusplan[1m]', 'Opus Plan (1M context)'],
    ]);
    expect(modelItems().map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(effortItems().map((item) => item.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max']);
    expect(effortItems().map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true', 'false', 'false']);
    expect(screen.queryByRole('menuitemradio', { name: 'Default' })).toBeNull();
  });

  it('модели в карте нет — уровни Default (общие для моделей провайдера); Haiku в карте — раздела effort нет, на кнопке одна модель', () => {
    const view = renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    openMenu();
    expect(effortItems().map((item) => item.dataset.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    view.unmount();
    renderBody(makeSession('s-01', 'S01', { model: 'haiku' }));
    expect(trigger().getAttribute('title')).toBe('Haiku');
    openMenu();
    expect(modelItems()).toHaveLength(3);
    expect(effortItems()).toEqual([]);
  });

  it('выбор модели — sessions.setModel, текста /model нет; уровня из карты у новой модели нет — тост о сбросе', async () => {
    bridge.setHandler('sessions.setModel', () => ({ model: 'haiku', effort: null, restarted: true }));
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([]);
    openMenu();
    fireEvent.click(modelItems()[1]!);
    await act(async () => {});
    expect(paramsOf('sessions.setModel')).toEqual([{ ref: REF, model: 'haiku' }]);
    expect(paramsOf('pty.send')).toEqual([]);
    expect(vi.mocked(toast).mock.calls.map((call) => call[0])).toEqual([S.chat.choice.effortReset('Haiku', 'High')]);
  });

  it('уровень есть и у новой модели — тоста нет; та же модель — запроса нет', async () => {
    bridge.setHandler('sessions.setModel', () => ({ model: 'opusplan[1m]', effort: 'high', restarted: true }));
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([]);
    openMenu();
    fireEvent.click(modelItems()[0]!);
    openMenu();
    fireEvent.click(modelItems()[2]!);
    await act(async () => {});
    expect(paramsOf('sessions.setModel')).toEqual([{ ref: REF, model: 'opusplan[1m]' }]);
    expect(toast).not.toHaveBeenCalled();
  });

  it('выбор уровня — sessions.setEffort; verified: false — тост «откройте терминал»; текста в терминал нет', async () => {
    bridge.setHandler('sessions.setEffort', () => ({ effort: 'medium', verified: false }));
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'medium' }));
    setFeed([]);
    openMenu();
    fireEvent.click(effortItems()[4]!);
    await act(async () => {});
    expect(paramsOf('sessions.setEffort')).toEqual([{ ref: REF, effort: 'max' }]);
    expect(vi.mocked(toast).mock.calls.map((call) => call[0])).toEqual([S.chat.choice.openTerminal]);
    expect(paramsOf('pty.send')).toEqual([]);
  });

  it('клик по отмеченному уровню — ни одного вызова sessions.setEffort', async () => {
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([]);
    openMenu();
    expect(effortItems()[2]!.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(effortItems()[2]!);
    await act(async () => {});
    expect(paramsOf('sessions.setEffort')).toEqual([]);
    expect(paramsOf('pty.send')).toEqual([]);
  });

  it('повторный выбор (другая модель или другой уровень), пока первая смена в пути, — второго вызова нет', async () => {
    let finish: (value: { model: string; effort: string | null; restarted: boolean }) => void = () => {};
    bridge.setHandler('sessions.setModel', () => new Promise((resolve) => {
      finish = resolve;
    }));
    bridge.setHandler('sessions.setEffort', () => ({ effort: 'low', verified: true }));
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([]);
    openMenu();
    fireEvent.click(modelItems()[1]!);
    await act(async () => {});
    expect(paramsOf('sessions.setModel')).toEqual([{ ref: REF, model: 'haiku' }]);

    // Смена в пути: кнопка меню заблокирована (`busy`), меню не открывается, выбрать нечего; обработчики
    // ChatView отдельно отказывают, пока `choiceBusy` взят.
    expect(trigger().hasAttribute('disabled')).toBe(true);
    openMenu();
    expect(modelItems()).toEqual([]);
    expect(effortItems()).toEqual([]);
    expect(paramsOf('sessions.setModel')).toEqual([{ ref: REF, model: 'haiku' }]);
    expect(paramsOf('sessions.setEffort')).toEqual([]);

    // Первая смена кончилась — меню снова принимает выбор.
    await act(async () => finish({ model: 'haiku', effort: null, restarted: true }));
    expect(trigger().hasAttribute('disabled')).toBe(false);
    openMenu();
    expect(modelItems()).toHaveLength(3);
  });

  it('отказ хоста: conflict с причиной busy — «сессия занята», прочее — текст по коду', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    bridge.setHandler('sessions.setEffort', () => {
      throw { code: 'conflict', message: 'Wait until the agent is idle', data: { reason: 'busy' } };
    });
    bridge.setHandler('sessions.setModel', () => {
      throw { code: 'bad_request', message: 'not in the list' };
    });
    renderBody(makeSession('s-01', 'S01', { model: 'opus' }));
    setFeed([]);
    openMenu();
    fireEvent.click(effortItems()[0]!);
    await act(async () => {});
    openMenu();
    fireEvent.click(modelItems()[2]!);
    await act(async () => {});
    expect(vi.mocked(toast.error).mock.calls.map((call) => call[0])).toEqual([
      S.chat.choice.sessionBusy,
      "Couldn't switch the model: invalid request.",
    ]);
    vi.restoreAllMocks();
  });

  it('агент работает — неактивны оба раздела с причиной; держат фоновые задачи — тоже; неживая сессия — только уровни', () => {
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    const working = renderBody(makeSession('s-01', 'S01', { model: 'opus' }));
    setFeed([]);
    openMenu();
    expect(disabled(modelItems())).toEqual([true, true, true]);
    expect(disabled(effortItems())).toEqual([true, true, true, true, true]);
    expect(screen.getByTestId('chat-model-reason').textContent).toBe(S.chat.choice.agentWorking);
    expect(screen.getByTestId('chat-effort-reason').textContent).toBe(S.chat.choice.agentWorking);
    fireEvent.click(modelItems()[1]!);
    fireEvent.click(effortItems()[0]!);
    expect(paramsOf('sessions.setModel')).toEqual([]);
    expect(paramsOf('sessions.setEffort')).toEqual([]);
    working.unmount();

    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working', { heldByBackground: true })]) }));
    const held = renderBody(makeSession('s-01', 'S01', { model: 'opus' }));
    openMenu();
    expect(disabled(modelItems())).toEqual([true, true, true]);
    expect(screen.getByTestId('chat-model-reason').textContent).toBe(S.chat.choice.backgroundTasks);
    expect(screen.getByTestId('chat-effort-reason').textContent).toBe(S.chat.choice.backgroundTasks);
    held.unmount();

    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]) }));
    renderBody(makeSession('s-01', 'S01', { model: 'opus', lifecycle: 'sleeping' }));
    openMenu();
    expect(disabled(modelItems())).toEqual([false, false, false]);
    expect(screen.queryByTestId('chat-model-reason')).toBeNull();
    expect(disabled(effortItems())).toEqual([true, true, true, true, true]);
    expect(screen.getByTestId('chat-effort-reason').textContent).toBe(S.chat.choice.notLive);
  });

  it('старый хост без sessions.setModel/setEffort — меню нет, подпись текстом; /model не отправляется', async () => {
    hostWith(FEED_METHODS);
    renderBody(makeSession('s-01', 'S01', { model: 'opus', effort: 'high' }));
    setFeed([started('claude-opus-5-5')]);
    expect(trigger().tagName).toBe('SPAN');
    expect(trigger().textContent).toBe('claude-opus-5-5');
    fireEvent.keyDown(trigger(), { key: 'Enter' });
    expect(modelItems()).toEqual([]);
    await act(async () => {});
    expect(paramsOf('pty.send')).toEqual([]);
  });

  it('хост знает только один из двух методов — меню тоже нет; подпись — модель карты', () => {
    hostWith([...FEED_METHODS, 'sessions.setModel']);
    renderBody(makeSession('s-01', 'S01', { model: 'opus' }));
    setFeed([]);
    expect(trigger().tagName).toBe('SPAN');
    expect(trigger().textContent).toBe('Opus');
  });

  it('у провайдера ни моделей, ни effort — меню нет, подпись из ленты', () => {
    useProvidersStore.setState({ providers: [CLAUDE_OK], loaded: true });
    renderBody(makeSession('s-01', 'S01'));
    setFeed([started('opus')]);
    expect(trigger().tagName).toBe('SPAN');
    expect(trigger().textContent).toBe('opus');
  });

  it('GLM — меню есть (хотфикс 0.5.3 снят): модели Z.ai и пять уровней; выбор — sessions.setModel', async () => {
    const GLM_LEVELS = {
      id: 'glm',
      label: 'GLM',
      available: true,
      version: '2.1.287',
      family: 'claude' as const,
      limits: null,
      effort: true,
      models: [
        { id: 'glm-5.3[1m]', label: 'GLM-5.3 (1M context)', efforts: LEVELS },
        { id: 'glm-5.3-flash[1m]', label: 'GLM-5.3 Flash (1M context)', efforts: LEVELS },
      ],
    };
    bridge.setHandler('sessions.setModel', () => ({ model: 'glm-5.3-flash[1m]', effort: null, restarted: true }));
    useProvidersStore.setState({ providers: [CLAUDE_OK, GLM_LEVELS], loaded: true });
    renderBody(makeSession('s-01', 'S01', { provider: 'glm', model: 'glm-5.3[1m]' }));
    setFeed([]);
    expect(trigger().getAttribute('title')).toBe('GLM-5.3 (1M context) · Default');
    openMenu();
    expect(modelItems().map((item) => item.dataset.model)).toEqual(['glm-5.3[1m]', 'glm-5.3-flash[1m]']);
    expect(effortItems()).toHaveLength(5);
    fireEvent.click(modelItems()[1]!);
    await act(async () => {});
    expect(paramsOf('sessions.setModel')).toEqual([{ ref: REF, model: 'glm-5.3-flash[1m]' }]);
    expect(paramsOf('pty.send')).toEqual([]);
    expect(toast).not.toHaveBeenCalled();
  });

  it('уровню место первым и с многоточием, модель — не уже 12ch или целиком на скрытой строке: правило вёрстки кнопки', () => {
    renderBody(makeSession('s-01', 'S01', { model: 'opusplan[1m]', effort: 'xhigh' }));
    setFeed([]);
    const label = screen.getByTestId('chat-model-label');
    const level = screen.getByTestId('chat-effort-label');
    expect(label.textContent).toBe('Opus Plan (1M context)');
    expect(level.textContent).toBe('· Extra high');
    // Переносится модель, а не уровень: в `order` уровень первый, строка одна по высоте, вторая обрезана.
    expect(label.className.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'truncate', 'order-2', 'basis-[12ch]', 'max-w-max']));
    expect(level.className.split(' ')).toEqual(expect.arrayContaining(['order-1', 'min-w-0', 'truncate']));
    expect(label.parentElement!.className.split(' ')).toEqual(expect.arrayContaining(['flex-wrap', 'h-4', 'overflow-hidden']));
    expect(trigger().className.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'max-w-[40cqw]']));
  });
});

describe('ChatView — подсказки поля ввода (живая проверка 2026-10-02)', () => {
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const type = (value: string): void => {
    fireEvent.change(field(), { target: { value } });
  };
  const sends = (): unknown[] => bridge.calls.filter((call) => call.method === 'pty.send').map((call) => call.params);
  const values = (): Array<string | undefined> => screen.queryAllByTestId('chat-suggestion').map((row) => row.dataset.value);
  const entry = (name: string, kind: 'file' | 'dir' = 'file'): DirEntry => ({ name, kind, size: 0, mtimeMs: 0, ignored: false, target: null });
  const root = { workKey: '/tmp/p w-01', spec: { kind: 'project' as const } };
  const CAPS: Capabilities = {
    commands: [
      { name: 'clear', description: 'Clear the conversation', terminal: false },
      { name: 'config', description: 'Open settings', terminal: true },
    ],
    skills: [{ name: 'demo-skill', description: 'Demo skill', source: 'project', path: '/tmp/p/.claude/skills/demo-skill' }],
    agents: [{ name: 'reviewer', description: 'Reviews code', source: 'user', path: '/h/.claude/agents/reviewer.md' }],
  };

  /** Хост с `capabilities.list`: мост отдаёт CAPS; сессия и работа в сторе — корень файлов считается из них. */
  async function renderWithCapabilities(): Promise<void> {
    hostWith([...FEED_METHODS, 'capabilities.list']);
    bridge.setHandler('capabilities.list', () => CAPS);
    useProvidersStore.setState({
      providers: [{ ...CLAUDE_OK, models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] }],
      loaded: true,
    });
    const session = makeSession('s-01', 'S01');
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })], branches: {}, loading: false, error: null });
    renderBody(session);
    setFeed([]);
    await act(async () => {});
  }

  it('«/» — команды и скиллы с описанием; terminal — с меткой; фильтр по подстроке, точные начала первыми', async () => {
    await renderWithCapabilities();
    type('/');
    expect(values()).toEqual(['/clear ', '/config ', '/demo-skill ']);
    const rows = screen.getAllByTestId('chat-suggestion');
    expect(rows[1]!.textContent).toContain(S.chat.suggestions.terminal);
    expect(rows[2]!.textContent).toContain('Demo skill');
    expect(rows[2]!.textContent).toContain(S.chat.suggestions.source.project);
    type('/o');
    expect(values()).toEqual(['/config ', '/demo-skill ']);
    type('/cl');
    expect(values()).toEqual(['/clear ']);
    type('/zzz');
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
  });

  it('Enter при открытом попапе вставляет «/clear » и не отправляет; фокус и каретка в поле', async () => {
    await renderWithCapabilities();
    type('/cl');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(field().value).toBe('/clear ');
    expect(field().selectionStart).toBe(7);
    expect(sends()).toEqual([]);
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it('вложения подсказкам не мешают: Enter при открытом попапе принимает подсказку, без попапа — отправляет с вложением', async () => {
    await renderWithCapabilities();
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    bridge.setChosenFiles(['/a/notes.txt']);
    fireEvent.click(screen.getByTestId('chat-attach'));
    await act(async () => {});
    type('/cl');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(field().value).toBe('/clear ');
    expect(sends()).toEqual([]);
    expect(screen.getAllByTestId('chat-attachment')).toHaveLength(1);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toEqual([{ ref: REF, text: '/clear @"/a/notes.txt" ', submit: true, requestedAt: expect.any(Number) }]);
    await act(async () => {});
  });

  it('↑/↓ двигают выбор, Tab и клик принимают, Esc закрывает до следующей буквы', async () => {
    await renderWithCapabilities();
    type('/');
    const selected = (): string | undefined => screen.getAllByTestId('chat-suggestion').find((row) => row.getAttribute('aria-selected') === 'true')?.dataset.value;
    expect(selected()).toBe('/clear ');
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(selected()).toBe('/config ');
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(selected()).toBe('/demo-skill ');
    fireEvent.keyDown(field(), { key: 'Tab' });
    expect(field().value).toBe('/demo-skill ');

    type('/c');
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    // Закрытые подсказки не перехватывают Enter: он отправляет.
    type('/cl');
    expect(screen.getByTestId('chat-suggestions')).toBeTruthy();
    fireEvent.click(screen.getAllByTestId('chat-suggestion')[0]!);
    expect(field().value).toBe('/clear ');
  });

  it('«/model » — подсказок моделей нет (нормалайзер 2026-10-06): модель меняет меню тулбара, без записи в настройки CLI', async () => {
    await renderWithCapabilities();
    type('/model ');
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    type('/model op');
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    expect(sends()).toEqual([]);
  });

  it('«@» — субагенты и файлы корня; каталог продолжает подсказки, файл вставляется с пробелом', async () => {
    await renderWithCapabilities();
    bridge.setDir(root, '', [entry('src', 'dir'), entry('notes.txt'), entry('.git', 'dir'), entry('my file.txt')]);
    bridge.setDir(root, 'src', [entry('components', 'dir'), entry('index.ts')]);
    type('@');
    await act(async () => {});
    expect(values()).toEqual(['@reviewer ', '@src/', '@notes.txt ']);
    type('@s');
    await act(async () => {});
    expect(values()).toEqual(['@src/']);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(field().value).toBe('@src/');
    await act(async () => {});
    expect(values()).toEqual(['@src/components/', '@src/index.ts ']);
    type('@src/in');
    expect(values()).toEqual(['@src/index.ts ']);
    fireEvent.keyDown(field(), { key: 'Tab' });
    expect(field().value).toBe('@src/index.ts ');
  });

  it('Esc закрывает попап «@»', async () => {
    await renderWithCapabilities();
    bridge.setDir(root, '', [entry('notes.txt')]);
    type('@no');
    await act(async () => {});
    expect(values()).toEqual(['@notes.txt ']);
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
  });

  it('хост без capabilities.list — метод не зовётся, команд нет', async () => {
    useProvidersStore.setState({ providers: [{ ...CLAUDE_OK, models: [{ id: 'opus', label: 'Opus' }] }], loaded: true });
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await act(async () => {});
    type('/');
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    type('/model ');
    expect(screen.queryByTestId('chat-suggestions')).toBeNull();
    expect(bridge.calls.filter((call) => call.method === 'capabilities.list')).toEqual([]);
  });

  it('capabilities.list не чаще раза в 60 с на проект: повторное монтирование берёт готовое', async () => {
    await renderWithCapabilities();
    cleanup();
    renderBody(makeSession('s-01', 'S01'));
    await act(async () => {});
    expect(bridge.calls.filter((call) => call.method === 'capabilities.list')).toEqual([
      { method: 'capabilities.list', params: { projectPath: '/tmp/p', provider: 'claude' } },
    ]);
  });
});

describe('ChatView — вложения в поле ввода (живая проверка 2026-10-02)', () => {
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const type = (value: string): void => {
    fireEvent.change(field(), { target: { value } });
  };
  const sends = (): unknown[] => bridge.calls.filter((call) => call.method === 'pty.send').map((call) => call.params);
  const imageData = { items: [{ kind: 'file', type: 'image/png' }], getData: () => '' };
  // Только чипы над полем ввода: серый элемент очереди в ленте тоже рисует упоминания чипами.
  const chips = (): HTMLElement[] => within(screen.getByTestId('chat-composer')).queryAllByTestId('chat-attachment');
  const chipPaths = (): Array<string | null> => chips().map((chip) => chip.getAttribute('data-path'));
  const chip = (path: string): HTMLElement => {
    const found = chips().find((item) => item.getAttribute('data-path') === path);
    if (found === undefined) throw new Error(`нет чипа ${path}`);
    return found;
  };
  const sendButton = (): HTMLButtonElement => screen.getByRole('button', { name: S.chat.composer.send }) as HTMLButtonElement;
  /** Скрепка: диалог отвечает `paths`, чипы встают после ответа. */
  async function attach(...paths: string[]): Promise<void> {
    bridge.setChosenFiles(paths);
    fireEvent.click(screen.getByTestId('chat-attach'));
    await act(async () => {});
  }

  it('длинный текст в поле: каретка в конце — поле докручено до дна вместе с нижним отступом', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    // Раскладки в jsdom нет: поле «переполнено» (600 при видимых 180), прокручено выше дна на 10px.
    Object.defineProperty(field(), 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(field(), 'clientHeight', { configurable: true, value: 180 });
    field().scrollTop = 410;
    type('строка\n'.repeat(30));
    expect(field().scrollTop).toBe(420);
  });

  it('вставка картинки без текста — saveDropImage, чип над полем, текст поля не меняется, браузерная вставка отменена', async () => {
    bridge.setSaveDropImage('/h/drops/a b.png');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('ab');
    const notCancelled = fireEvent.paste(field(), { clipboardData: imageData });
    expect(notCancelled).toBe(false);
    await act(async () => {});
    expect(bridge.saveDropImageCalls).toEqual(['clipboard']);
    expect(field().value).toBe('ab');
    expect(chipPaths()).toEqual(['/h/drops/a b.png']);
    // Чип стоит над полем, внутри блока поля ввода.
    expect(within(screen.getByTestId('chat-attachments')).getByTestId('chat-attachment')).toBe(chips()[0]);
    expect(screen.getByTestId('chat-composer').contains(screen.getByTestId('chat-attachments'))).toBe(true);
  });

  it('вставка с текстом в буфере — saveDropImage не зовётся, вставка не отменяется, чипов нет', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    const notCancelled = fireEvent.paste(field(), {
      clipboardData: { items: [{ kind: 'string', type: 'text/plain' }, { kind: 'file', type: 'image/png' }], getData: () => 'text' },
    });
    expect(notCancelled).toBe(true);
    await act(async () => {});
    expect(bridge.saveDropImageCalls).toEqual([]);
    expect(chips()).toEqual([]);
  });

  it('отказ saveDropImage — тост: слишком большая картинка отдельным текстом; поле и чипы пусты', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    bridge.setSaveDropImage({ code: 'drops:too-large', message: 'big' });
    fireEvent.paste(field(), { clipboardData: imageData });
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith(S.terminal.imageTooLarge);
    expect(field().value).toBe('');
    expect(chips()).toEqual([]);
  });

  it('saveDropImage вернул null (main не прочитал картинку) — тост, поле и чипы пусты', async () => {
    bridge.setSaveDropImage(null);
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    fireEvent.paste(field(), { clipboardData: imageData });
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith(S.terminal.imageUnreadable);
    expect(field().value).toBe('');
    expect(chips()).toEqual([]);
  });

  it('бросок файлов на вид: подсветка data-dropping, чипы без дублей, текст поля не меняется; бросок без файлов не принимается', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('draft');
    const view = screen.getByTestId('chat-view');
    fireEvent.dragOver(view, { dataTransfer: { types: ['Files'] } });
    expect(view.hasAttribute('data-dropping')).toBe(true);
    fireEvent.drop(view, { dataTransfer: { types: ['Files'], files: [new File([], 'one.png'), new File([], 'two words.txt')] } });
    expect(view.hasAttribute('data-dropping')).toBe(false);
    expect(chipPaths()).toEqual(['/fake/one.png', '/fake/two words.txt']);
    expect(field().value).toBe('draft');
    // Поле снова в фокусе: вопрос дописывают сразу.
    expect(document.activeElement).toBe(field());

    // Тот же файл ещё раз — без дубля; файл без пути на диске (синтетический) пропускается.
    fireEvent.drop(view, { dataTransfer: { types: ['Files'], files: [new File([], 'one.png'), new File([], ''), new File([], 'three.txt')] } });
    expect(chipPaths()).toEqual(['/fake/one.png', '/fake/two words.txt', '/fake/three.txt']);

    fireEvent.dragOver(view, { dataTransfer: { types: ['text/plain'] } });
    expect(view.hasAttribute('data-dropping')).toBe(false);
    fireEvent.drop(view, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(chipPaths()).toHaveLength(3);
  });

  it('скрепка — chooseFiles, чипы без дублей, текст поля не меняется; отмена диалога ничего не добавляет', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    const attachButton = screen.getByTestId('chat-attach');
    expect(attachButton.getAttribute('title')).toBe(S.chat.composer.attach);
    fireEvent.click(attachButton);
    await act(async () => {});
    expect(field().value).toBe('');
    expect(chips()).toEqual([]);
    expect(screen.queryByTestId('chat-attachments')).toBeNull();

    await attach('/a/notes.txt');
    expect(chipPaths()).toEqual(['/a/notes.txt']);
    expect(field().value).toBe('');
    expect(document.activeElement).toBe(field());
    await attach('/a/notes.txt', '/a/more.txt');
    expect(chipPaths()).toEqual(['/a/notes.txt', '/a/more.txt']);
  });

  it('чип картинки — миниатюра из app.imageThumbnail, файла — значок и имя; миниатюру просят только у картинок', async () => {
    bridge.setThumbnail('/h/drops/shot.png', 'data:image/png;base64,AAAA');
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await attach('/h/drops/shot.png', '/a/notes.txt', '/h/drops/gone.png');
    await waitFor(() => expect(chip('/h/drops/shot.png').hasAttribute('data-thumbnail')).toBe(true));

    const image = within(chip('/h/drops/shot.png')).getByRole('img', { name: 'shot.png' });
    expect(image.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(image.getAttribute('title')).toBe('/h/drops/shot.png');
    // Файл — чип с именем и полным путём в title, без картинки.
    expect(chip('/a/notes.txt').textContent).toBe('notes.txt');
    expect(chip('/a/notes.txt').getAttribute('title')).toBe('/a/notes.txt');
    expect(chip('/a/notes.txt').querySelector('img')).toBeNull();
    // Картинка без миниатюры (файла уже нет) — тоже чип с именем.
    expect(chip('/h/drops/gone.png').textContent).toBe('gone.png');
    expect(chip('/h/drops/gone.png').hasAttribute('data-thumbnail')).toBe(false);
    expect([...bridge.thumbnailCalls].sort()).toEqual(['/h/drops/gone.png', '/h/drops/shot.png']);
  });

  it('крестик убирает чип и возвращает фокус в поле; без текста и без чипов Send снова выключена', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    expect(sendButton().disabled).toBe(true);
    await attach('/a/one.txt', '/a/two.txt');
    expect(sendButton().disabled).toBe(false);
    screen.getByTestId('chat-attach').focus();

    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.removeAttachment('one.txt') }));
    expect(chipPaths()).toEqual(['/a/two.txt']);
    expect(document.activeElement).toBe(field());
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.removeAttachment('two.txt') }));
    expect(chips()).toEqual([]);
    expect(screen.queryByTestId('chat-attachments')).toBeNull();
    expect(sendButton().disabled).toBe(true);
    expect(useChatUiStore.getState().attachments[refKey(REF)]).toEqual([]);
  });

  it('Enter с текстом и вложениями — pty.send «текст @"путь" … » с submit: true; поле и чипы очищаются', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await attach('/a/b c.png', '/a/notes.txt');
    type('what is this?');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toEqual([{ ref: REF, text: 'what is this? @"/a/b c.png" @"/a/notes.txt" ', submit: true, requestedAt: expect.any(Number) }]);
    expect(field().value).toBe('');
    expect(chips()).toEqual([]);
    expect(document.activeElement).toBe(field());
    await act(async () => {});
    expect(within(screen.getByTestId('chat-queued')).getAllByTestId('chat-attachment')).toHaveLength(2);
  });

  it('одни вложения без текста отправляются: Send доступна, уходят только упоминания, Enter в пустом поле — то же', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await attach('/a/b c.png');
    fireEvent.click(sendButton());
    expect(sends()).toEqual([{ ref: REF, text: '@"/a/b c.png" ', submit: true, requestedAt: expect.any(Number) }]);
    expect(chips()).toEqual([]);
    await act(async () => {});
    expect(sendButton().disabled).toBe(true);

    await attach('/a/d.txt');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toEqual({ ref: REF, text: '@"/a/d.txt" ', submit: true, requestedAt: expect.any(Number) });
    await act(async () => {});
  });

  it('путь, который нельзя упомянуть (#), уходит в shell-кавычках', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await attach('/a/Shot #1.png');
    type('look');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sends()).toEqual([{ ref: REF, text: "look '/a/Shot #1.png' ", submit: true, requestedAt: expect.any(Number) }]);
    await act(async () => {});
  });

  it('во время хода: Queue — серый элемент с чипом и текстом без пути; настоящий промпт его заменяет, тоже чипом', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    await attach('/a/notes.txt');
    type('next');
    fireEvent.click(screen.getByRole('button', { name: S.chat.composer.queue }));
    const grey = screen.getByTestId('chat-queued');
    expect(within(grey).getByTestId('chat-attachment').getAttribute('data-path')).toBe('/a/notes.txt');
    expect(grey.textContent).toContain('next');
    expect(grey.textContent).not.toContain('/a/notes.txt');
    await act(async () => {});
    expect(sends()).toEqual([{ ref: REF, text: 'next @"/a/notes.txt" ', submit: true, requestedAt: expect.any(Number) }]);

    // Хук отдаёт промпт как набран — с упоминанием; серый уходит, чип остаётся уже в настоящем.
    setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', 'next @"/a/notes.txt" ')], 2);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    const real = screen.getAllByTestId('chat-prompt')[1]!;
    expect(within(real).getByTestId('chat-attachment').getAttribute('data-path')).toBe('/a/notes.txt');
    expect(real.textContent).toContain('next');
    expect(real.textContent).not.toContain('/a/notes.txt');
  });

  it('вложения живут в сторе по сессии: переживают Chat → Terminal → Chat и размонтирование вида', async () => {
    const view = renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    await attach('/a/notes.txt');
    view.rerender(body(makeSession('s-01', 'S01'), 'terminal'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(useChatUiStore.getState().attachments[refKey(REF)]).toEqual(['/a/notes.txt']);
    view.rerender(body(makeSession('s-01', 'S01'), 'chat'));
    expect(chipPaths()).toEqual(['/a/notes.txt']);

    view.unmount();
    renderBody(makeSession('s-01', 'S01'));
    expect(chipPaths()).toEqual(['/a/notes.txt']);
  });
});

describe('ChatView — очередь отправки', () => {
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const type = (value: string): void => {
    fireEvent.change(field(), { target: { value } });
  };
  const sentTexts = (): string[] =>
    bridge.calls.filter((call) => call.method === 'pty.send').map((call) => (call.params as { text: string }).text);
  const states = (): Array<string | null> => screen.queryAllByTestId('chat-queued').map((node) => node.getAttribute('data-state'));

  it('сообщение сразу в ленте и остаётся тем же пузырём от отправки до промпта', async () => {
    let answer!: (result: SendResult) => void;
    bridge.setHandler('pty.send', () => new Promise<SendResult>((resolve) => (answer = resolve)));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('hello');
    fireEvent.keyDown(field(), { key: 'Enter' });
    const bubble = screen.getByTestId('chat-queued');
    expect(bubble.textContent).toContain('hello');
    expect(field().value).toBe('');

    await act(async () => answer({ inserted: true, submitted: true, reason: null }));
    expect(screen.getByTestId('chat-queued')).toBe(bubble);
    expect(bubble.textContent).toContain(S.chat.submitted);
    expect(screen.queryByTestId('chat-prompt')).toBeNull();

    setFeed([prompt('p1', 'hello')], 2);
    expect(screen.getByTestId('chat-prompt')).toBe(bubble);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
  });

  it('Qwen: терминал уже занят, лента ещё нет — принятый в очередь текст не пропадает', async () => {
    const session = makeSession('s-01', 'Qwen Code', { provider: 'qwen' });
    useProvidersStore.setState({
      providers: [{ id: 'qwen', label: 'Qwen Code', available: true, family: 'qwen', version: '0.27.2', limits: null }],
    });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.4.0', methods: FEED_METHODS, features: ['feed-qwen'] } });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })] });
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    const view = renderBody(session);
    const before = [prompt('p0', 'previous'), turn('u0')];
    setFeed(before);

    const composer = screen.getByRole('textbox', { name: S.chat.composer.qwenLabel });
    fireEvent.change(composer, { target: { value: 'follow-up' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    const bubble = screen.getByTestId('chat-queued');
    await act(async () => {});
    expect(sentTexts()).toEqual(['follow-up']);
    expect(screen.getByTestId('chat-queued')).toBe(bubble);
    expect(bubble.getAttribute('data-state')).toBe('submitted');

    const running: FeedItem[] = [
      ...before,
      prompt('p1', 'run a command'),
      { id: 'bash', at: AT, kind: 'tool', name: 'Bash', toolUseId: 'bash', input: { command: 'git commit' }, status: 'running' },
    ];
    setFeed(running, 2);
    view.rerender(body(session, 'terminal'));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    view.rerender(body(session, 'chat'));
    setFeed(running, 3);
    const restored = screen.getByTestId('chat-queued');
    expect(restored.textContent).toContain('follow-up');

    setFeed([...running, turn('u1'), prompt('p2', 'follow-up')], 4);
    expect(screen.getAllByTestId('chat-prompt').at(-1)).toBe(restored);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(sentTexts()).toEqual(['follow-up']);
  });

  it('local — обычный пузырь с действиями, переживает размонтирование и позднее подтверждение', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    const session = makeSession('s-01', 'S01');
    const view = renderBody(session);
    setFeed([]);
    type('follow-up');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const bubble = screen.getByTestId('chat-queued');
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true }));
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true }));
    expect(screen.getByTestId('chat-prompt')).toBe(bubble);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(within(bubble).getByRole('button', { name: S.chat.actions.copy })).not.toBeNull();
    expect(within(bubble).getByRole('button', { name: S.chat.actions.sendAgain })).not.toBeNull();
    view.rerender(body(session, 'terminal'));
    view.rerender(body(session, 'chat'));
    setFeed([]);
    const restored = screen.getByTestId('chat-prompt');
    expect(restored.textContent).toContain('follow-up');
    setFeed([prompt('p1', 'Call check_inbox.follow-up')], 2);
    expect(screen.getAllByTestId('chat-prompt')).toEqual([restored]);
    setFeed([], 3);
    expect(screen.queryByTestId('chat-prompt')).toBeNull();
    expect(sentTexts()).toEqual(['follow-up']);
  });

  it('keeps an unconfirmed local prompt in its turn before subsequent feed rows', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    const previous = [prompt('p0', 'previous turn'), turn('u0')];
    setFeed(previous);
    type('local prompt');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const bubble = screen.getByTestId('chat-queued');
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true }));
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]), loaded: true }));
    setFeed([...previous, prompt('p1', 'next native turn')], 2);
    const rows = screen.getAllByTestId('chat-prompt');
    expect(rows.map((row) => row.textContent)).toEqual(['previous turn', 'local prompt', 'next native turn']);
    expect(rows[1]).toBe(bubble);
  });

  it('промпт до ответа на pty.send сменяет серое состояние без дубля', async () => {
    let answer!: (result: SendResult) => void;
    bridge.setHandler('pty.send', () => new Promise<SendResult>((resolve) => (answer = resolve)));
    renderBody(makeSession('s-01', 'S01'));
    const previous = [prompt('p0', 'repeat'), turn('u0')];
    setFeed(previous);
    type('repeat');
    fireEvent.keyDown(field(), { key: 'Enter' });
    const bubble = screen.getByTestId('chat-queued');
    expect(screen.getByTestId('chat-prompt')).not.toBe(bubble);

    setFeed([...previous, prompt('p1', 'repeat')], 2);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(screen.getAllByTestId('chat-prompt')[1]).toBe(bubble);
    await act(async () => answer({ inserted: true, submitted: true, reason: null }));
    expect(screen.getAllByTestId('chat-prompt')[1]).toBe(bubble);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
  });

  it('does not resurrect an evicted receipt while pty.send is still in flight', async () => {
    let answer!: (result: SendResult) => void;
    bridge.setHandler('pty.send', () => new Promise<SendResult>((resolve) => (answer = resolve)));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('early receipt');
    fireEvent.keyDown(field(), { key: 'Enter' });
    setFeed([prompt('p1', 'early receipt')], 2);
    expect(screen.getByTestId('chat-prompt')).not.toBeNull();
    setFeed([prompt('p2', 'later prompt')], 3);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(screen.getAllByTestId('chat-prompt').map((row) => row.textContent)).toEqual(['later prompt']);
    await act(async () => answer({ inserted: true, submitted: true, reason: null }));
    expect(screen.getAllByTestId('chat-prompt').map((row) => row.textContent)).toEqual(['later prompt']);
  });

  it('два одинаковых сообщения подтверждаются по одному и в порядке отправки', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    for (let index = 0; index < 2; index += 1) {
      type('repeat');
      fireEvent.keyDown(field(), { key: 'Enter' });
      await act(async () => {});
    }
    const bubbles = screen.getAllByTestId('chat-queued');
    expect(bubbles).toHaveLength(2);
    setFeed([prompt('p1', 'repeat')], 2);
    expect(screen.getByTestId('chat-prompt')).toBe(bubbles[0]);
    expect(screen.getByTestId('chat-queued')).toBe(bubbles[1]);

    setFeed([prompt('p1', 'repeat'), turn('u1'), prompt('p2', 'repeat')], 3);
    const confirmed = screen.getAllByTestId('chat-prompt');
    expect(confirmed[0]).toBe(bubbles[0]);
    expect(confirmed[1]).toBe(bubbles[1]);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
  });

  it('окончательный отказ — поле пустое, серый «Not sent» с Retry и ×; Retry шлёт снова', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'no-paste-mode' }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('важное');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(field().value).toBe('');
    const grey = screen.getByTestId('chat-queued');
    expect(grey.getAttribute('data-state')).toBe('failed');
    expect(grey.textContent).toContain(S.outbox.notSent);
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    fireEvent.click(within(grey).getByRole('button', { name: S.common.retry }));
    await act(async () => {});
    expect(sentTexts()).toEqual(['важное', 'важное']);
    expect(screen.getByTestId('chat-queued')).toBe(grey);
    setFeed([prompt('p1', 'важное')], 2);
    expect(screen.getByTestId('chat-prompt')).toBe(grey);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
  });

  it('пока «Not sent» стоит, новые ждут за ним; × убирает его, и очередь идёт дальше', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: false, submitted: false, reason: 'no-paste-mode' }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('first');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    type('second');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(sentTexts()).toEqual(['first']);
    expect(states()).toEqual(['failed', 'waiting']);
    fireEvent.click(within(screen.getAllByTestId('chat-queued')[0]!).getByRole('button', { name: S.outbox.remove }));
    await act(async () => {});
    expect(sentTexts()).toEqual(['first', 'second']);
    expect(states()).toEqual(['submitted']);
  });

  it('три сообщения подряд — pty.send строго по одному и по порядку; кнопка — Queue, пока очередь не пуста', async () => {
    const answers: Array<(result: SendResult) => void> = [];
    bridge.setHandler('pty.send', () => new Promise<SendResult>((resolve) => answers.push(resolve)));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    for (const text of ['one', 'two', 'three']) {
      type(text);
      fireEvent.keyDown(field(), { key: 'Enter' });
    }
    expect(sentTexts()).toEqual(['one']);
    expect(screen.getAllByRole('button', { name: S.chat.composer.queue })).toHaveLength(1);
    for (let index = 0; index < 3; index += 1) {
      await act(async () => answers[index]?.({ inserted: true, submitted: true, reason: null }));
    }
    expect(sentTexts()).toEqual(['one', 'two', 'three']);
    expect(screen.getAllByRole('button', { name: S.chat.composer.send })).toHaveLength(1);
  });

  it('вид размонтирован до ответа хоста — очередь всё равно доходит', async () => {
    let answer: (result: SendResult) => void = () => undefined;
    bridge.setHandler('pty.send', () => new Promise<SendResult>((resolve) => (answer = resolve)));
    const view = renderBody(makeSession('s-01', 'S01'));
    setFeed([]);
    type('one');
    fireEvent.keyDown(field(), { key: 'Enter' });
    type('two');
    fireEvent.keyDown(field(), { key: 'Enter' });
    view.unmount();
    await act(async () => answer({ inserted: true, submitted: true, reason: null }));
    expect(sentTexts()).toEqual(['one', 'two']);
    await act(async () => answer({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    expect(states()).toEqual(['submitted', 'submitted']);
    setFeed([prompt('p1', 'one'), turn('u1'), prompt('p2', 'two')], 2);
    expect(states()).toEqual([]);
  });

  it('requestedAt — момент нажатия Send: автоповтор busy его не меняет, ручной Retry ставит заново', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const requestedAts = (): number[] =>
        bridge.calls.filter((call) => call.method === 'pty.send').map((call) => (call.params as { requestedAt: number }).requestedAt);
      let attempts = 0;
      // Две попытки busy (повторы через CHAT_RETRY_MS), на третьей окончательный отказ — «Not sent» с Retry.
      bridge.setHandler('pty.send', () => {
        attempts += 1;
        return { inserted: false, submitted: false, reason: attempts <= 2 ? ('busy' as const) : ('no-paste-mode' as const) };
      });
      renderBody(makeSession('s-01', 'S01'));
      setFeed([]);
      const sentAt = 1_760_000_000_000;
      vi.setSystemTime(sentAt);
      type('важное');
      fireEvent.keyDown(field(), { key: 'Enter' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * CHAT_RETRY_MS);
      });
      expect(Date.now()).toBe(sentAt + 3 * CHAT_RETRY_MS);
      expect(states()).toEqual(['failed']);
      // Все три попытки несут метку нажатия Send, а не момента повтора.
      expect(requestedAts()).toEqual([sentAt, sentAt, sentAt]);

      const retriedAt = sentAt + 60_000;
      vi.setSystemTime(retriedAt);
      bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
      fireEvent.click(within(screen.getByTestId('chat-queued')).getByRole('button', { name: S.common.retry }));
      await act(async () => {});
      expect(requestedAts()).toEqual([sentAt, sentAt, sentAt, retriedAt]);
      expect(states()).toEqual(['submitted']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Reply у ответа модели: цитата — плашкой над полем, уходит блоком «> …» перед текстом, в пузыре — свёрнутой; × убирает', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    const answer = `${'длинный ответ '.repeat(30)}конец`;
    setFeed([prompt('p1', 'вопрос'), text('t1', answer), turn('u1')]);
    const reply = (): void => {
      fireEvent.click(within(screen.getByTestId('chat-text')).getByRole('button', { name: S.chat.actions.reply }));
    };
    reply();
    const quote = replyQuote(answer, '');
    expect(quote.endsWith('…')).toBe(true);
    expect(screen.getByTestId('reply-plate').textContent).toBe(quote);
    fireEvent.click(screen.getByRole('button', { name: S.chat.reply.remove }));
    expect(screen.queryByTestId('reply-plate')).toBeNull();

    reply();
    // Слэш-команда уходит без цитаты, плашка остаётся до следующего сообщения.
    type('/compact');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(sentTexts()).toEqual(['/compact']);
    expect(screen.getByTestId('reply-plate').textContent).toBe(quote);
    type('уточни');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(sentTexts()).toEqual(['/compact', withQuote(quote, 'уточни')]);
    expect(screen.queryByTestId('reply-plate')).toBeNull();

    setFeed([prompt('p1', 'вопрос'), text('t1', answer), turn('u1'), prompt('p2', withQuote(quote, 'уточни'))], 2);
    const bubble = screen.getAllByTestId('chat-prompt').at(-1) as HTMLElement;
    expect(within(bubble).getByTestId('chat-prompt-quote').textContent).toBe(quote);
    expect(within(bubble).getByTestId('chat-prompt-quote').className).toContain('line-clamp-3');
  });

  it('Send again под своим сообщением — тот же текст уходит через очередь', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'again @"/a/b.txt" '), turn('u1')]);
    fireEvent.click(within(screen.getByTestId('chat-prompt')).getByRole('button', { name: S.chat.actions.sendAgain }));
    await act(async () => {});
    expect(sentTexts()).toEqual(['again @"/a/b.txt" ']);
  });

  /** Живая сессия (lifecycle `active`) в сторе работ: только у неё ход держит очередь. */
  const goLive = (): void => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-01', 'S01')] })] });
  };

  it('во время хода сообщение держит окно: серое с «Send now» и ×, pty.send не уходит; × снимает без отправки', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    goLive();
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    type('later');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const grey = screen.getByTestId('chat-queued');
    expect(grey.getAttribute('data-state')).toBe('waiting');
    expect(within(grey).getByRole('button', { name: S.outbox.sendNow })).not.toBeNull();
    expect(sentTexts()).toEqual([]);
    fireEvent.click(within(grey).getByRole('button', { name: S.outbox.remove }));
    await act(async () => {});
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    setFeed([prompt('p1', 'go'), turn('u1')], 2);
    await act(async () => {});
    expect(sentTexts()).toEqual([]);
  });

  it('во время сжатия сообщение держит окно: серое с «Send now» и ×; сжатие кончилось — уходит один раз', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    const compaction = (phase: 'running' | 'compacted'): void => {
      const metrics = { tokensIn: null, tokensOut: null, durationMs: null, unread: 0, subagents: 0, model: null, compaction: phase };
      useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle', { metrics })]), loaded: true });
    };
    goLive();
    compaction('running');
    renderBody(makeSession('s-01', 'S01'));
    // Хост напечатал `/compact`: слэш-команда и заметка сжатия хода не открывают.
    setFeed([prompt('p0', 'go'), turn('u0'), prompt('p1', '/compact'), { id: 'n1', at: AT, kind: 'notice', notice: { type: 'compact', phase: 'pre', trigger: 'manual' } }]);
    type('later');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const grey = screen.getByTestId('chat-queued');
    expect(grey.getAttribute('data-state')).toBe('waiting');
    expect(within(grey).getByRole('button', { name: S.outbox.sendNow })).not.toBeNull();
    expect(within(grey).getByRole('button', { name: S.outbox.remove })).not.toBeNull();
    expect(sentTexts()).toEqual([]);
    act(() => compaction('compacted'));
    await act(async () => {});
    expect(sentTexts()).toEqual(['later']);
  });

  it('письма, которые сессия ещё не забрала, — серыми в очереди без кнопок, с отправителем, комнатой и причиной; забрала — уходят', async () => {
    const pending = (pendingLetters: PendingLetter[], compaction: 'running' | null = 'running'): void => {
      const metrics = { tokensIn: null, tokensOut: null, durationMs: null, unread: pendingLetters.length, subagents: 0, model: null, mailWaiting: 'busy' as const, compaction, pendingLetters };
      useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle', { metrics })]), loaded: true });
    };
    useWorksStore.setState({
      entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-01', 'S01'), makeSession('s-02', 'reviewer')], rooms: [makeRoom('r-01', 'Review room')] })],
    });
    const letters: PendingLetter[] = [
      { id: 'm-1', from: 's-02', roomId: 'r-01', text: 'please review' },
      { id: 'm-2', from: 'human', roomId: null, text: 'and mine' },
    ];
    pending(letters);
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p0', 'go'), turn('u0')]);
    const rows = screen.getAllByTestId('chat-letter');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain(S.chat.letter.from('S02 reviewer', 'Review room'));
    expect(rows[0]!.textContent).toContain('please review');
    expect(rows[0]!.textContent).toContain(S.chat.letter.waiting(S.chat.letter.compacting));
    expect(rows[1]!.textContent).toContain(S.chat.letter.from(S.chat.letter.you, null));
    for (const row of rows) expect(within(row).queryAllByRole('button')).toEqual([]);
    // Сжатия нет — причина та же, что в строке доставки комнаты.
    act(() => pending(letters, null));
    expect(screen.getAllByTestId('chat-letter')[0]!.textContent).toContain(S.chat.letter.waiting(S.rooms.mailWait.busy));
    act(() => pending([]));
    expect(screen.queryAllByTestId('chat-letter')).toEqual([]);
  });

  it.each([false, true])('«Send now» отправляет только выбранное сообщение и подтверждает его в ленте (steered=%s)', async (steered) => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null, ...(steered ? { steered: true } : {}) }));
    goLive();
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go')]);
    type('first');
    fireEvent.keyDown(field(), { key: 'Enter' });
    type('second');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(sentTexts()).toEqual([]);
    const second = screen.getAllByTestId('chat-queued')[1]!;
    fireEvent.click(within(second).getByRole('button', { name: S.outbox.sendNow }));
    await act(async () => {});
    expect(sentTexts()).toEqual(['second']);
    expect(bridge.calls.filter(c => c.method === 'pty.send').map(c => c.params)).toEqual([
      expect.objectContaining({ text: 'second', intent: 'steer' }),
    ]);
    expect(states()).toEqual([steered ? 'submitted' : 'queued', 'waiting']);
    expect(screen.getAllByTestId('chat-queued')[0]).toBe(second);
    if (steered) {
      const echoed = { ...prompt('p2', 'second'), steered: true } as const;
      setFeed([prompt('p1', 'go'), echoed], 2);
      expect(screen.getAllByTestId('chat-prompt')[1]).toBe(second);
      expect(sentTexts()).toEqual(['second']);
      setFeed([prompt('p1', 'go'), echoed, turn('u1')], 3);
    } else {
      setFeed([prompt('p1', 'go'), turn('u1'), prompt('p2', 'second'), turn('u2')], 2);
    }
    expect(screen.getAllByTestId('chat-prompt')[1]).toBe(second);
    await act(async () => {});
    expect(sentTexts()).toEqual(['second', 'first']);
    expect(bridge.calls.filter(c => c.method === 'pty.send')[1]?.params).not.toHaveProperty('intent');
  });
});

describe('ChatView — агенты: тулбар, прокрутка к карточке, heldByBackground (кусок 4b)', () => {
  const KEY = refKey(REF);
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const agent = (id: string, agentId: string | null, status: 'running' | 'done' | 'failed' = 'running'): FeedItem => ({
    id,
    at: AT,
    kind: 'agent',
    toolUseId: `tu-${id}`,
    agentId,
    agentType: 'Explore',
    description: `Agent ${id}`,
    prompt: null,
    model: null,
    background: true,
    status,
    toolCount: 0,
    children: [],
  });
  const running = (): HTMLElement | null => screen.queryByTestId('chat-agents-running');

  /** Строки ленты по 100px: с ними видно, к какой именно карточке прокрутили (`offsetHeight` — так мерит virtual-core). */
  function rowHeights(): void {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('data-testid') === 'chat-feed' ? 600 : this.hasAttribute('data-index') ? 100 : 0;
      },
    });
  }
  /** Прокрутчик: `scrollTo` запоминает смещение; событие `scroll` — отдельной задачей, как в браузере. */
  function scroller(): { scrollTo: ReturnType<typeof vi.fn>; top: () => number } {
    const el = screen.getByTestId('chat-feed');
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    const scrollTo = vi.fn((options: { top: number }) => {
      top = options.top;
      queueMicrotask(() => el.dispatchEvent(new Event('scroll')));
    });
    (el as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
    return { scrollTo, top: () => top };
  }
  const feedWithAgents = (): FeedItem[] => [
    prompt('p1', 'go'),
    text('t1', 'one'),
    agent('a0', 'g0', 'done'),
    agent('a1', 'g1'),
    text('t2', 'two'),
    agent('a2', 'g2'),
    turn('u1'),
  ];

  it('«N agents running» — по карточкам со статусом running: «1 agent running», «2 agents running»; готовые не в счёт; нет работающих — кнопки нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), agent('a0', 'g0', 'done'), agent('a9', 'g9', 'failed'), turn('u1')]);
    expect(running()).toBeNull();
    setFeed([prompt('p1', 'go'), agent('a1', 'g1'), turn('u1')], 2);
    expect(running()?.textContent).toBe('1 agent running');
    setFeed(feedWithAgents(), 3);
    expect(running()?.textContent).toBe('2 agents running');
    expect(screen.getByTestId('chat-toolbar').contains(running())).toBe(true);
    setFeed([...feedWithAgents().slice(0, 3), agent('a1', 'g1', 'done'), agent('a2', 'g2', 'done'), turn('u1')], 4);
    expect(running()).toBeNull();
  });

  it('клик по «N agents running» ставит просьбу про первую работающую карточку, и лента прокручивает к ней, погасив просьбу', async () => {
    rowHeights();
    renderBody(makeSession('s-01', 'S01'));
    setFeed(feedWithAgents());
    const feed = scroller();
    const request = vi.spyOn(useChatUiStore.getState(), 'requestReveal');
    fireEvent.click(running()!);
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(KEY, 'g1');
    // Ход законченный, карточка в свёрнутой группе: лента раскрывает группу и едет к шестой строке (prompt, статус, текст,
    // заголовок группы, a0, a1). Над ней четыре замеренные строки по 100px и a0, которую только что показали и ещё
    // не измерили, — она в оценке 56px.
    expect(feed.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 456 }));
    expect(useChatUiStore.getState().reveal).toBeNull();
    // Прилипание к низу снято: человек читает выше.
    expect(screen.getByRole('button', { name: S.chat.jumpToLatest })).toBeTruthy();
  });

  it('есть место под правый сайдбар — клик по «N agents running» открывает вкладку Agents, ленту не трогает', () => {
    sidebarRoom.value = true;
    try {
      renderBody(makeSession('s-01', 'S01'));
      setFeed(feedWithAgents());
      fireEvent.click(running()!);
      expect(useUiStore.getState().ui.rightSidebar).toMatchObject({ open: true, tab: 'agents' });
      expect(useChatUiStore.getState().reveal).toBeNull();
    } finally {
      sidebarRoom.value = false;
    }
  });

  it('у первой работающей карточки agentId ещё нет (SubagentStart не пришёл) — берётся следующая; ни у одной нет — просьбы нет', async () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), agent('a1', null), agent('a2', 'g2'), turn('u1')]);
    const request = vi.spyOn(useChatUiStore.getState(), 'requestReveal');
    fireEvent.click(running()!);
    expect(request).toHaveBeenCalledWith(KEY, 'g2');
    setFeed([prompt('p1', 'go'), agent('a1', null), turn('u1')], 2);
    request.mockClear();
    fireEvent.click(running()!);
    expect(request).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it('просьба, поставленная до монтирования вида (вкладку только что открыли), исполняется, когда лента готова', async () => {
    rowHeights();
    useChatUiStore.getState().requestReveal(KEY, 'g2');
    renderBody(makeSession('s-01', 'S01'));
    const feed = scroller();
    // Снимок ещё не пришёл — просьба ждёт.
    expect(useChatUiStore.getState().reveal).toMatchObject({ sessionKey: KEY, agentId: 'g2' });
    expect(feed.scrollTo).not.toHaveBeenCalled();
    act(() => {
      useFeedStore.setState({ feeds: { [KEY]: { items: feedWithAgents(), revision: 1, mode: null, decisions: null, status: 'ready' } } });
    });
    await act(async () => {});
    // Строки только что появились и не измерены — точное смещение виртуализатор доведёт сам, здесь важно, что прокрутка была.
    expect(feed.scrollTo).toHaveBeenCalledTimes(1);
    expect(useChatUiStore.getState().reveal).toBeNull();
    expect(screen.getByRole('button', { name: S.chat.jumpToLatest })).toBeTruthy();
  });

  it('просьба про другую сессию лентой этой сессии не исполняется и не гасится', async () => {
    rowHeights();
    useChatUiStore.getState().requestReveal(refKey({ ...REF, sessionId: 's-99' }), 'g1');
    renderBody(makeSession('s-01', 'S01'));
    setFeed(feedWithAgents());
    const feed = scroller();
    await act(async () => {});
    expect(feed.scrollTo).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();
    expect(useChatUiStore.getState().reveal).toMatchObject({ sessionKey: refKey({ ...REF, sessionId: 's-99' }), agentId: 'g1' });
  });

  it('просьба про карточку, которой в этой ленте нет, ждёт: ни прокрутки, ни «Jump to latest»; карточка появилась — прокрутка', async () => {
    rowHeights();
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), turn('u1')]);
    const feed = scroller();
    act(() => useChatUiStore.getState().requestReveal(KEY, 'g1'));
    await act(async () => {});
    expect(feed.scrollTo).not.toHaveBeenCalled();
    expect(useChatUiStore.getState().reveal).toMatchObject({ agentId: 'g1' });
    setFeed([prompt('p1', 'go'), agent('a1', 'g1'), turn('u1')], 2);
    await act(async () => {});
    // prompt, статус хода и заголовок раскрытой группы — три строки над карточкой.
    expect(feed.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 300 }));
    expect(useChatUiStore.getState().reveal).toBeNull();
  });

  it('heldByBackground: лента кончилась turn, сессию держат фоновые субагенты — Stop нет, «Send» а не «Queue», поле открыто и отправляет', async () => {
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working', { heldByBackground: true })]), loaded: true });
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'explore'), agent('a1', 'g1'), agent('a2', 'g2'), turn('u1')]);
    expect(running()?.textContent).toBe('2 agents running');
    expect(screen.queryByTestId('chat-stop')).toBeNull();
    expect(screen.queryByTestId('chat-working')).toBeNull();
    expect(field().disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: S.chat.composer.send })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: S.chat.composer.queue })).toBeNull();

    fireEvent.change(field(), { target: { value: 'meanwhile, a question' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    expect(bridge.calls.filter((call) => call.method === 'pty.send').map((call) => call.params)).toEqual([
      { ref: REF, text: 'meanwhile, a question', submit: true, requestedAt: expect.any(Number) },
    ]);
    expect(screen.getByTestId('chat-queued').getAttribute('data-state')).toBe('submitted');
  });

  it('родитель проснулся по <task-notification> и работает сам (идущий вызов) — Stop на месте, как у любого хода', () => {
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'working')]), loaded: true });
    renderBody(makeSession('s-01', 'S01'));
    setFeed([
      prompt('p1', 'explore'),
      agent('a1', 'g1', 'done'),
      turn('u1'),
      { id: 'tool1', at: AT, kind: 'tool', toolUseId: 'tu1', name: 'Bash', input: {}, status: 'running' },
    ]);
    expect(screen.getByTestId('chat-stop')).toBeTruthy();
    expect(running()).toBeNull();
  });
});

describe('ChatView — Qwen Code', () => {
  it('поле ввода подписано Qwen Code, а не Claude', () => {
    useProvidersStore.setState({ providers: [{ id: 'qwen', label: 'Qwen Code', available: true, family: 'qwen', version: '0.27.2', limits: null } as never], loaded: true });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.4.0', methods: FEED_METHODS, features: ['feed-qwen'] } as never });
    renderBody({ ...makeSession('s-01', 'S01'), provider: 'qwen' });
    setFeed([prompt('p1', 'hi')]);
    const field = screen.getByRole('textbox', { name: S.chat.composer.qwenLabel }) as HTMLTextAreaElement;
    expect(field.placeholder).toBe(S.chat.composer.qwenPlaceholder);
    expect(field.placeholder).toBe('Message Qwen Code — Enter to send');
  });
});

describe('ChatView — OpenCode', () => {
  const OC = [{ id: 'opencode', label: 'OpenCode', available: true, family: 'opencode', version: '2.2.7', limits: null } as never];
  const connect = (): void => {
    useProvidersStore.setState({ providers: OC, loaded: true });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.4.0', methods: FEED_METHODS, features: ['feed-opencode'] } as never });
  };

  it('the field is labelled OpenCode, not Claude', () => {
    connect();
    renderBody({ ...makeSession('s-01', 'S01'), provider: 'opencode' });
    setFeed([prompt('p1', 'hi')]);
    const field = screen.getByRole('textbox', { name: S.chat.composer.opencodeLabel }) as HTMLTextAreaElement;
    expect(field.placeholder).toBe(S.chat.composer.opencodePlaceholder);
    expect(field.placeholder).toBe('Message OpenCode — Enter to send');
  });
});

describe('ChatView — readable Codex compaction status', () => {
  const KEY = '/tmp/p w-01';

  function show(result: WorkSession['result'] = null): ReturnType<typeof render> {
    const session = makeSession('s-01', 'Codex', { provider: 'codex', result });
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [session] })] });
    const tab = { kind: 'terminal' as const, id: 'terminal:s-01', sessionId: 's-01' };
    useLayoutStore.setState({ layouts: { [KEY]: openTab(emptyLayout(), tab, 'active') } });
    return render(<ChatView workKey={KEY} tab={tab} sessionRef={REF} visible live bridge={bridge} sendDeps={sendDeps} provider="codex" storedModel={null} storedEffort={null} />);
  }

  afterEach(() => setAppLocale('en'));

  it.each([
    ['en', null], ['ru', 'done'], ['en', 'failed'],
  ] as const)('shows one localized status above the composer in %s after result %s, reopens and clears', (locale, result) => {
    setAppLocale(locale);
    const entry = { ...makeActivity(REF, 'working'), terminalStatus: { state: 'compacting' as const } };
    useActivityStore.setState({ byRef: { [refKey(REF)]: entry } });
    const view = show(result);
    setFeed([]);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe(S.cliStatus.compacting);
    expect(screen.getAllByText(S.cliStatus.compacting)).toHaveLength(1);
    expect(status.nextElementSibling).toBe(screen.getByTestId('chat-composer'));
    expect(screen.getByTestId('chat-feed').contains(status)).toBe(false);
    expect(within(screen.getByTestId('chat-toolbar')).queryByText(S.cliStatus.compacting)).toBeNull();
    expect(status.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect((screen.getByRole('textbox', { name: S.chat.composer.codexLabel }) as HTMLTextAreaElement).disabled).toBe(false);
    view.unmount();
    show(result);
    expect(screen.getByRole('status').textContent).toBe(S.cliStatus.compacting);
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle')]) }));
    expect(screen.queryByText(S.cliStatus.compacting)).toBeNull();
  });

  it('ignores another session compaction and ordinary transcript text', () => {
    const other = { ...REF, sessionId: 's-02' };
    useActivityStore.setState({ byRef: { [refKey(other)]: { ...makeActivity(other, 'working'), terminalStatus: { state: 'compacting' } } } });
    show();
    setFeed([text('quote', 'Compacting context')]);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('chat-composer')).toBeTruthy();
  });

  it('removes the row when the session becomes blocked', () => {
    useActivityStore.setState({ byRef: { [refKey(REF)]: { ...makeActivity(REF, 'working'), terminalStatus: { state: 'compacting' } } } });
    show();
    expect(screen.getByRole('status').textContent).toBe(S.cliStatus.compacting);
    act(() => useActivityStore.setState({ byRef: { [refKey(REF)]: { ...makeActivity(REF, 'blocked'), terminalStatus: { state: 'compacting' } } } }));
    expect(screen.queryByText(S.cliStatus.compacting)).toBeNull();
  });
});

describe('ChatView — Codex', () => {
  const CODEX_OK = { id: 'codex', label: 'Codex', available: true, version: '0.160.0', limits: null };
  const started = (model: string): FeedItem => ({ id: 'n1', at: AT, kind: 'notice', notice: { type: 'session-start', source: 'startup', model } });
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.codexLabel }) as HTMLTextAreaElement;

  beforeEach(() => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.8.0', methods: [...FEED_METHODS, 'sessions.setMode', 'sessions.setModel', 'sessions.setEffort'], features: ['feed-codex'] } });
    useProvidersStore.setState({ providers: [CLAUDE_OK, CODEX_OK], loaded: true });
    renderBody(makeSession('s-01', 'S01', { provider: 'codex' }));
    setFeed([started('gpt-6-astra'), prompt('p1', 'hi')]);
  });

  it.each(['before map', 'after map'] as const)('renders the native /new prompt once when its feed arrives %s', async (order) => {
    const bind = (providerSessionId: string): void => {
      const session = makeSession('s-01', 'S01', { provider: 'codex', providerSessionId });
      act(() => useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })] }));
    };
    bind('old-thread');
    setFeed([prompt('p1', 'old thread'), turn('done')]);
    let reply!: (result: SendResult) => void;
    bridge.setHandler('pty.send', () => new Promise(resolve => { reply = resolve; }));
    fireEvent.change(field(), { target: { value: 'first new prompt' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.getByTestId('chat-queued').textContent).toContain('first new prompt');
    const newFeed = [prompt('p1', 'first new prompt')];
    if (order === 'before map') setFeed(newFeed, 2);
    bind('new-thread');
    if (order === 'after map') setFeed(newFeed, 2);
    await act(async () => reply({ inserted: true, submitted: true, reason: null }));
    expect(screen.getAllByTestId('chat-prompt').map(row => row.textContent)).toEqual(['first new prompt']);
    expect(screen.queryByTestId('chat-queued')).toBeNull();
    expect(useChatUiStore.getState().promptEchoes[refKey(REF)] ?? []).toEqual([]);
    expect(bridge.calls.filter(call => call.method === 'pty.send')).toHaveLength(1);
  });

  it('поле ввода подписано Codex, а не Claude', () => {
    expect(field().placeholder).toBe(S.chat.composer.codexPlaceholder);
    expect(screen.queryByRole('textbox', { name: S.chat.composer.label })).toBeNull();
  });

  it('вид Chat доступен; модель — подпись текстом, меню модели и режима нет', () => {
    expect(screen.getAllByTestId('chat-view')).toHaveLength(1);
    expect(screen.getByTestId('chat-model').textContent).toBe('gpt-6-astra');
    expect(screen.queryByTestId('chat-mode')).toBeNull();
    expect(document.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it('ввод «/» не открывает подсказки команд', () => {
    fireEvent.change(field(), { target: { value: '/' } });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('отправка с вложением — пути списком, как в комнате', async () => {
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    act(() => useChatUiStore.getState().setAttachments(refKey(REF), ['/tmp/a b.png']));
    fireEvent.change(field(), { target: { value: 'hi' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const sent = bridge.calls.filter((call) => call.method === 'pty.send').map((call) => call.params);
    expect(sent).toEqual([{ ref: REF, text: composeRoomMessage('hi', ['/tmp/a b.png']), submit: true, requestedAt: expect.any(Number) }]);
  });

  it.each(['pick', 'drop'])('Codex: %s отправляет копию изображения вместо исходного пути', async (via) => {
    const source = via === 'pick' ? '/Library/Containers/Telegram/IMAGE 11:39.jpg' : '/fake/IMAGE 11:39.jpg';
    const saved = '/h/drops/attachment.jpg';
    const imported = vi.spyOn(bridge.app, 'importDropImage').mockResolvedValue(saved);
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    if (via === 'pick') {
      bridge.setChosenFiles([source, '/tmp/notes.txt']);
      fireEvent.click(screen.getByTestId('chat-attach'));
    } else {
      fireEvent.drop(screen.getByTestId('chat-view'), { dataTransfer: { types: ['Files'], files: [new File([], 'IMAGE 11:39.jpg')] } });
    }
    await act(async () => {});
    expect(imported).toHaveBeenCalledTimes(1);
    expect(imported).toHaveBeenCalledWith(source);
    fireEvent.change(field(), { target: { value: 'look' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {});
    const sent = bridge.calls.find((call) => call.method === 'pty.send')?.params;
    expect(sent).toMatchObject({ text: composeRoomMessage('look', via === 'pick' ? [saved, '/tmp/notes.txt'] : [saved]) });
  });

  it('Codex: отказ копирования виден сразу, исходный путь не становится вложением', async () => {
    vi.spyOn(bridge.app, 'importDropImage').mockRejectedValue(new Error('Operation not permitted'));
    bridge.setChosenFiles(['/Library/Containers/Telegram/photo.jpg']);
    fireEvent.change(field(), { target: { value: 'draft' } });
    fireEvent.click(screen.getByTestId('chat-attach'));
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledWith(S.terminal.imageImportFailed);
    expect(useChatUiStore.getState().attachments[refKey(REF)] ?? []).toEqual([]);
    expect(field().value).toBe('draft');
    expect(bridge.calls.some((call) => call.method === 'pty.send')).toBe(false);
  });

  describe('подсказка про хуки', () => {
    const setDecisions = (decisions: 'window' | 'terminal' | null): void => {
      act(() => {
        useFeedStore.setState({ feeds: { [refKey(REF)]: { items: [started('gpt-6-astra'), prompt('p1', 'hi')], revision: 2, mode: null, decisions, status: 'ready' } } });
      });
    };

    /** Режим одобрений из настроек хоста: подсказка про хуки Parley есть только при `parley`. */
    const setMode = (mode: ParleyConfig['codexWriteApprovals'] | null): void => {
      act(() => useHostConfigStore.setState({ config: mode === null ? null : ({ codexWriteApprovals: mode } as ParleyConfig) }));
    };

    it('decisions terminal при codexWriteApprovals parley — строка с кнопками; «Got it» прячет её', () => {
      setMode('parley');
      setDecisions('terminal');
      const hint = screen.getByTestId('codex-hooks-hint');
      expect(hint.textContent).toContain(S.chat.codexHooksHint);
      expect(screen.getByRole('button', { name: S.chat.openTerminal })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: S.chat.gotIt }));
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
      expect(useChatUiStore.getState().hooksHintDismissed[refKey(REF)]).toBe(true);
    });

    it('decisions window и null — строки нет', () => {
      setMode('parley');
      setDecisions('window');
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
      setDecisions(null);
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
    });

    it('auto, terminal и настройки ещё нет — строки нет, даже когда Codex хуки не одобрил', () => {
      setDecisions('terminal');
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
      setMode('auto');
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
      setMode('terminal');
      expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
      setMode('parley');
      expect(screen.getByTestId('codex-hooks-hint')).toBeTruthy();
    });
  });
});

describe('ChatView — Codex ждёт согласия на папку (спека 2026-10-21, 4.2 п. 2)', () => {
  const CODEX_OK = { id: 'codex', label: 'Codex', available: true, version: '0.162.0', limits: null };
  const CARD: ConsentCard = {
    id: 'c-01',
    kind: 'folder-trust',
    folder: '/tmp/p',
    projectPath: '/tmp/p',
    requestedBy: { source: 'agent', sessionId: 's-03', workId: 'w-01', label: 'S01' },
    at: '2026-10-21T10:00:00.000Z',
    state: 'pending',
  };
  const waitingLine = (): HTMLElement | null => screen.queryByTestId('chat-waiting-for-trust');

  function mount(patch: Partial<WorkSession>): void {
    const session = makeSession('s-01', 'S01', { provider: 'codex', ...patch });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })], branches: {}, loading: false, error: null });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.8.0', methods: FEED_METHODS, features: ['feed-codex'] } });
    useProvidersStore.setState({ providers: [CLAUDE_OK, CODEX_OK], loaded: true });
    renderBody(session, 'chat');
    setFeed([]);
    // Без вида Chat строка не проверялась бы вовсе.
    expect(screen.getByTestId('chat-view')).toBeTruthy();
  }

  const withCard = (card: ConsentCard = CARD): void => {
    act(() => useConsentsStore.setState({ cards: [card] }));
  };

  it('ждущая карточка проекта у pending-сессии — строка и кнопка «Trust folder», открывающая диалог по карточке', () => {
    mount({ lifecycle: 'pending' });
    expect(waitingLine()).toBeNull();
    withCard();
    expect(waitingLine()?.textContent).toContain(S.chat.waitingForTrust);
    fireEvent.click(within(waitingLine() as HTMLElement).getByRole('button', { name: S.chat.trustFolder }));
    expect(useConsentsStore.getState().asking).toBe('c-01');
  });

  it('у спящей сессии — тоже; карточка просившей сессии (requestedBy.sessionId) связи не задаёт, значим проект', () => {
    mount({ lifecycle: 'sleeping' });
    withCard({ ...CARD, requestedBy: { source: 'agent', sessionId: 's-09' } });
    expect(waitingLine()).not.toBeNull();
  });

  it('живая сессия, карточка другого проекта, сессия не Codex, карточку решили — строки нет', () => {
    mount({ lifecycle: 'active' });
    withCard();
    expect(waitingLine()).toBeNull();
    cleanup();

    mount({ lifecycle: 'pending' });
    withCard({ ...CARD, projectPath: '/tmp/other', folder: '/tmp/other' });
    expect(waitingLine()).toBeNull();
    withCard();
    expect(waitingLine()).not.toBeNull();
    act(() => useConsentsStore.setState({ cards: [] }));
    expect(waitingLine()).toBeNull();
    cleanup();

    mount({ lifecycle: 'pending', provider: 'claude' });
    withCard();
    expect(waitingLine()).toBeNull();
  });
});

describe('ChatView — Claude без подсказки про хуки Codex', () => {
  it('decisions terminal у Claude — строки нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    act(() => {
      useFeedStore.setState({ feeds: { [refKey(REF)]: { items: [prompt('p1', 'hi')], revision: 1, mode: null, decisions: 'terminal', status: 'ready' } } });
    });
    expect(screen.queryByTestId('codex-hooks-hint')).toBeNull();
  });
});

describe('ChatView — просмотр картинки из результата инструмента', () => {
  const SHOT = '/h/feed-images/a.png';
  const SMALL = 'data:image/png;base64,SMALL';
  const BIG = 'data:image/png;base64,BIG';
  const REF_B: SessionRef = { ...REF, sessionId: 's-02' };

  const shotTool = (): FeedItem => ({
    id: 't1',
    at: AT,
    kind: 'tool',
    toolUseId: 'tu1',
    name: 'mcp__chrome-devtools__take_screenshot',
    input: {},
    status: 'done',
    response: { text: '[image png, 1 KB]', size: 18, truncated: false, images: [{ path: SHOT, mime: 'image/png' }] },
  });

  /** Вкладка сессии; `rerender` с другим `ref` — как переключение на соседнюю вкладку, но без размонтирования вида. */
  function bodyOf(ref: SessionRef, patch: { active?: boolean; view?: TerminalView } = {}): JSX.Element {
    const tab = { kind: 'terminal' as const, id: `terminal:${ref.sessionId}`, sessionId: ref.sessionId, ...(patch.view === undefined ? {} : { view: patch.view }) };
    return (
      <TerminalBody
        workKey="/tmp/p w-01"
        tab={tab}
        session={makeSession(ref.sessionId, ref.sessionId.toUpperCase())}
        sessionRef={ref}
        active={patch.active ?? true}
        bridge={bridge}
        sendDeps={sendDeps}
      />
    );
  }

  function feedOf(ref: SessionRef, items: FeedItem[]): void {
    act(() => {
      useFeedStore.setState((state) => ({
        feeds: { ...state.feeds, [refKey(ref)]: { items, revision: 1, mode: null, decisions: null, status: 'ready' } },
      }));
    });
  }

  /** Вид сессии s-01 с одним скриншотом в ленте и открытым просмотром. */
  async function withPreviewOpen(): Promise<ReturnType<typeof render>> {
    bridge.setThumbnail(SHOT, SMALL);
    bridge.setThumbnail(SHOT, BIG, 1600);
    useActivityStore.setState({ byRef: activityMap([makeActivity(REF, 'idle'), makeActivity(REF_B, 'idle')]), loaded: true });
    const view = render(bodyOf(REF));
    feedOf(REF, [shotTool()]);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Image 1 of 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Image 1 of 1' });
    await waitFor(() => expect(within(dialog).getByTestId('chat-tool-image-view').getAttribute('src')).toBe(BIG));
    return view;
  }

  it('просмотр открыт, а вызов со скриншотом ушёл из ленты (виртуальный список убирает строки) — диалог остаётся и закрывается только человеком', async () => {
    await withPreviewOpen();
    const dialog = screen.getByRole('dialog');
    feedOf(REF, []);
    expect(screen.queryByRole('button', { name: 'Image 1 of 1' })).toBeNull();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByTestId('chat-tool-image-view').getAttribute('src')).toBe(BIG);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Строки, открывшей просмотр, больше нет: фокус возвращается на ленту, а не пропадает в body.
    expect(document.activeElement).toBe(screen.getByTestId('chat-feed'));
  });

  it('другая сессия: на соседней вкладке (s-02) просмотра из s-01 нет, и при возврате он сам не открывается', async () => {
    const view = await withPreviewOpen();
    // В s-02 тот же скриншот: просмотр не должен «прийти» вместе с картинкой.
    feedOf(REF_B, [shotTool()]);
    view.rerender(bodyOf(REF_B));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Image 1 of 1' })).toBeTruthy();

    view.rerender(bodyOf(REF));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('работа ушла из видимых (контейнеры работ LRU остаются смонтированными, но скрыты) — просмотр закрыт и сам не возвращается', async () => {
    const view = await withPreviewOpen();
    view.rerender(bodyOf(REF, { active: false }));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(bodyOf(REF, { active: true }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('вкладку переключили в Terminal — вид размонтирован, просмотр закрыт', async () => {
    const view = await withPreviewOpen();
    view.rerender(bodyOf(REF, { view: 'terminal' }));
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ChatView — история ↑/↓ (спека 2026-10-16, 3.2)', () => {
  const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.chat.composer.label }) as HTMLTextAreaElement;
  const type = (value: string): void => {
    fireEvent.change(field(), { target: { value } });
  };
  const key = (name: 'ArrowUp' | 'ArrowDown'): void => {
    fireEvent.keyDown(field(), { key: name });
  };
  const chips = (): string[] =>
    within(screen.getByTestId('chat-composer')).queryAllByTestId('chat-attachment').map((chip) => chip.getAttribute('data-path') ?? '');

  /** Подсказки команд — как в блоке «подсказки поля ввода»: хост с `capabilities.list`, мост отдаёт команды. */
  function withCommands(names: string[]): void {
    hostWith([...FEED_METHODS, 'capabilities.list']);
    bridge.setHandler('capabilities.list', () => ({
      commands: names.map((name) => ({ name, description: name, terminal: false })),
      skills: [],
      agents: [],
    }));
    useProvidersStore.setState({
      providers: [{ ...CLAUDE_OK, models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] }],
      loaded: true,
    });
    const session = makeSession('s-01', 'S01');
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })], branches: {}, loading: false, error: null });
  }

  it('↑ в пустом поле — прошлые сообщения от новых к старым, ↓ — обратно, после самого нового — пусто', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one'), turn('u1'), prompt('p2', 'two'), turn('u2')]);
    key('ArrowUp');
    expect(field().value).toBe('two');
    key('ArrowUp');
    expect(field().value).toBe('one');
    key('ArrowUp');
    expect(field().value).toBe('one');
    key('ArrowDown');
    expect(field().value).toBe('two');
    key('ArrowDown');
    expect(field().value).toBe('');
  });

  it('при любой длине истории n раз ↑ проходят её всю по порядку, n+1-й остаётся на самом старом', () => {
    for (let count = 1; count <= 6; count += 1) {
      const view = renderBody(makeSession('s-01', 'S01'));
      const texts = Array.from({ length: count }, (_, index) => `m${index}`);
      setFeed(texts.flatMap((text, index) => [prompt(`p${index}`, text), turn(`u${index}`)]));
      const seen: string[] = [];
      for (let index = 0; index <= count; index += 1) {
        key('ArrowUp');
        seen.push(field().value);
      }
      expect(seen).toEqual([...[...texts].reverse(), texts[0]]);
      view.unmount();
      useChatUiStore.getState().setDraft(refKey(REF), '');
    }
  });

  it('вызванное начали править — ↑ больше не листает историю', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one'), turn('u1'), prompt('p2', 'two'), turn('u2')]);
    key('ArrowUp');
    type('two!');
    key('ArrowUp');
    expect(field().value).toBe('two!');
  });

  it('непустой черновик — ↑ его не трогает', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one'), turn('u1')]);
    type('draft');
    key('ArrowUp');
    expect(field().value).toBe('draft');
  });

  it('открытые подсказки — ↑ их, а не история', async () => {
    withCommands(['clear', 'compact']);
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one'), turn('u1')]);
    type('/');
    await screen.findByRole('listbox');
    key('ArrowUp');
    expect(field().value).toBe('/');
  });

  it('вызванная команда «/compact» не открывает подсказки: следующее ↑ идёт дальше по истории', async () => {
    withCommands(['clear', 'compact']);
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'one'), turn('u1'), prompt('p2', '/compact'), turn('u2')]);
    // Подсказки команд на деле приходят: без них проверка «попап не открылся» прошла бы впустую.
    type('/comp');
    await screen.findByRole('listbox');
    type('');
    key('ArrowUp');
    expect(field().value).toBe('/compact');
    expect(screen.queryByRole('listbox')).toBeNull();
    key('ArrowUp');
    expect(field().value).toBe('one');
  });

  it('вложения вызванного сообщения встают чипами, текст — без путей', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'see @"/a/b.txt" '), turn('u1')]);
    key('ArrowUp');
    expect(field().value).toBe('see');
    expect(chips()).toEqual(['/a/b.txt']);
    key('ArrowDown');
    expect(field().value).toBe('');
    expect(chips()).toEqual([]);
  });
});


describe('ChatView — замена агента (баннер и разделители)', () => {
  const need = (kind: 'limit' | 'sign-in', resetsAt: string | null = null) =>
    ({ kind, since: '2026-10-30T10:00:00.000Z', detail: null, resetsAt, window: null, account: null }) as never;
  const seed = (session: WorkSession): WorkSession => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [session] })], branches: {}, loading: false, error: null });
    renderBody(session);
    setFeed([prompt('p1', 'hi')]);
    return session;
  };
  const prompt = (id: string, text: string, at = '2026-10-30T09:00:00.000Z'): FeedItem => ({ id, at, kind: 'prompt', text, images: 0 }) as FeedItem;
  const banner = (): string | null => screen.queryByTestId('chat-switch-banner')?.textContent ?? null;

  afterEach(() => useSwitchAgentStore.setState({ ref: null }));

  it('limit и sign-in — limit и sign-in; кнопка открывает диалог для сессии', () => {
    hostWith([...FEED_METHODS, 'sessions.switchAgent']);
    seed(makeSession('s-01', 'S01', { stuck: need('sign-in') }));
    expect(banner()).toBe(`Claude Code needs a sign-in${S.chat.switchBanner.action}`);
    cleanup();
    seed(makeSession('s-01', 'S01', { stuck: need('limit') }));
    expect(banner()).toBe(`Out of Claude Code usage${S.chat.switchBanner.action}`);
    cleanup();
    seed(makeSession('s-01', 'S01', { stuck: need('limit') }));
    fireEvent.click(screen.getByTestId('chat-switch-open'));
    expect(useSwitchAgentStore.getState().ref).toEqual(REF);
  });

  it('limit с часом сброса называет время', () => {
    hostWith([...FEED_METHODS, 'sessions.switchAgent']);
    const resetsAt = new Date(2026, 9, 30, 16, 27).toISOString();
    seed(makeSession('s-01', 'S01', { stuck: need('limit', resetsAt) }));
    expect(banner()).toContain('usage until');
  });

  it('идёт замена — «Switching to …» без кнопки; без sessions.switchAgent, у закрытой и autonomous баннера нет', () => {
    hostWith([...FEED_METHODS, 'sessions.switchAgent']);
    seed(makeSession('s-01', 'S01', { switching: { id: 'x', to: 'codex', since: '2026-10-30T10:00:00.000Z' } }));
    expect(banner()).toBe('Switching to Codex…');
    expect(screen.queryByTestId('chat-switch-open')).toBeNull();
    cleanup();
    seed(makeSession('s-01', 'S01', { stuck: need('limit'), lifecycle: 'closed' }));
    expect(banner()).toBeNull();
    cleanup();
    seed(makeSession('s-01', 'S01', { stuck: need('limit'), workspace: { kind: 'clone', path: '/tmp/ws' } } as never));
    expect(banner()).toBeNull();
    cleanup();
    hostWith(FEED_METHODS);
    seed(makeSession('s-01', 'S01', { stuck: need('limit') }));
    expect(banner()).toBeNull();
  });

  it('две замены — два разделителя с текстами по записям previousAgents', () => {
    const binding = (provider: string, endedAt: string, reason: 'limit' | 'manual', requestedBy: string) => ({
      provider, model: null, effort: null, providerSessionId: null, startedAt: null, endedAt, reason, requestedBy, carried: 'handover' as const,
    });
    seed(makeSession('s-01', 'S01', {
      provider: 'claude',
      model: 'opus',
      previousAgents: [
        binding('codex', new Date(2026, 9, 30, 10, 5).toISOString(), 'limit', 'human'),
        binding('claude', new Date(2026, 9, 30, 11, 40).toISOString(), 'manual', 's-02'),
      ],
    }));
    const texts = screen.getAllByTestId('chat-switch-divider').map((item) => item.textContent);
    expect(texts).toEqual([
      'Continued on Claude Code (codex: usage limit)'.replace('Claude Code', 'Claude Code · 10:05').replace('codex', 'Codex'),
      'Continued on Claude Code · opus · 11:40 (Claude Code: switched by @s02)',
    ]);
  });
});

describe('ChatView — поиск ⌘F по ленте (план 2026-11-01, задача 9)', () => {
  const tool = (id: string, output: string): FeedItem =>
    ({ id, at: AT, kind: 'tool', toolUseId: id, name: 'Bash', input: { command: 'ls' }, status: 'done', response: { text: output, size: output.length, truncated: false } }) as FeedItem;

  beforeEach(() => setVisibilityCheck(() => true));
  afterEach(() => setVisibilityCheck());

  it('просьба открыть поиск рисует полосу над лентой и ставит фокус в её поле; без просьбы полосы нет', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi'), text('t1', 'hello')]);
    expect(screen.queryByTestId('chat-find')).toBeNull();
    act(() => useChatUiStore.getState().openFind(refKey(REF)));
    const bar = screen.getByTestId('chat-find');
    expect(bar.parentElement).toBe(screen.getByTestId('chat-feed').parentElement);
    expect(document.activeElement).toBe(within(bar).getByRole('textbox'));
  });

  it('набранное находит слово в выводе вызова из свёрнутого хода: 1/1, группа раскрыта, вывод на экране', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'go'), tool('c1', 'result with needle inside'), text('t1', 'done'), turn('u1')]);
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
    act(() => useChatUiStore.getState().openFind(refKey(REF)));
    fireEvent.change(within(screen.getByTestId('chat-find')).getByRole('textbox'), { target: { value: 'needle' } });
    expect(screen.getByTestId('chat-find-count').textContent).toBe('1/1');
    expect(screen.getByTestId('chat-tool-result').textContent).toBe('result with needle inside');
  });

  it('Esc закрывает полосу и возвращает фокус в поле сообщения; повторное открытие — пустая полоса', () => {
    renderBody(makeSession('s-01', 'S01'));
    setFeed([prompt('p1', 'hi')]);
    act(() => useChatUiStore.getState().openFind(refKey(REF)));
    const field = within(screen.getByTestId('chat-find')).getByRole('textbox');
    fireEvent.change(field, { target: { value: 'hi' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByTestId('chat-find')).toBeNull();
    expect(useChatUiStore.getState().find[refKey(REF)]?.open).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message to Claude' }));
    act(() => useChatUiStore.getState().openFind(refKey(REF)));
    expect((within(screen.getByTestId('chat-find')).getByRole('textbox') as HTMLInputElement).value).toBe('');
  });

  it('перемонтирование ChatView возвращает открытую полосу с набранным запросом; закрытая открывается пустой', () => {
    const session = makeSession('s-01', 'S01');
    const view = renderBody(session);
    setFeed([prompt('p1', 'hi'), text('t1', 'hello there')]);
    act(() => useChatUiStore.getState().openFind(refKey(REF)));
    fireEvent.change(within(screen.getByTestId('chat-find')).getByRole('textbox'), { target: { value: 'hello' } });
    view.unmount();
    renderBody(session);
    setFeed([prompt('p1', 'hi'), text('t1', 'hello there')]);
    const field = within(screen.getByTestId('chat-find')).getByRole('textbox') as HTMLInputElement;
    expect(field.value).toBe('hello');
    expect(screen.getByTestId('chat-find-count').textContent).toBe('1/1');
  });

  describe('подсветка в окне с несколькими вкладками Chat', () => {
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    const g = globalThis as unknown as { CSS?: unknown; Highlight?: unknown };
    const original = { css: g.CSS, highlight: g.Highlight };
    let registry: Map<string, unknown>;
    beforeEach(() => {
      registry = new Map();
      g.CSS = { highlights: registry };
      g.Highlight = FakeHighlight;
    });
    afterEach(() => {
      g.CSS = original.css;
      g.Highlight = original.highlight;
    });

    const tabBody = (session: WorkSession, active: boolean): JSX.Element => (
      <TerminalBody workKey="/tmp/p w-01" tab={{ kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }} session={session} sessionRef={REF} active={active} bridge={bridge} sendDeps={sendDeps} />
    );
    const type = (value: string): void => {
      fireEvent.change(within(screen.getByTestId('chat-find')).getByRole('textbox'), { target: { value } });
    };

    it('скрытая вкладка с открытой полосой общую подсветку окна не трогает', () => {
      const session = makeSession('s-01', 'S01');
      const view = render(tabBody(session, false));
      setFeed([prompt('p1', 'hi'), text('t1', 'hello there')]);
      const foreign = new FakeHighlight();
      registry.set('chat-find', foreign);
      act(() => useChatUiStore.getState().openFind(refKey(REF)));
      type('hello');
      // Ещё одна отрисовка скрытой вкладки (так её перерисовывает стрим).
      setFeed([prompt('p1', 'hi'), text('t1', 'hello there, and more')], 2);
      expect(registry.get('chat-find')).toBe(foreign);
      expect(registry.has('chat-find-active')).toBe(false);
      view.unmount();
    });

    it('вкладка, что красила подсветку, при скрытии её снимает; при возврате красит снова', () => {
      const session = makeSession('s-01', 'S01');
      const view = render(tabBody(session, true));
      setFeed([prompt('p1', 'hi'), text('t1', 'hello there')]);
      act(() => useChatUiStore.getState().openFind(refKey(REF)));
      type('hello');
      expect(registry.has('chat-find')).toBe(true);
      view.rerender(tabBody(session, false));
      expect(registry.has('chat-find')).toBe(false);
      expect(registry.has('chat-find-active')).toBe(false);
      view.rerender(tabBody(session, true));
      expect(registry.has('chat-find')).toBe(true);
    });
  });
});

it('makes Kimi Chat read-only until ownership returns, without acting on a tab change', async () => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test',
    methods: [...FEED_METHODS, 'kimi.getState', 'kimi.getControl', 'kimi.setControl'], features: ['kimi-native-terminal'] } });
  useProvidersStore.setState({ providers: [{ id: 'kimi', label: 'Kimi Code', available: true, version: null, limits: null }], loaded: true });
  bridge.setHandler('kimi.getControl', () => ({ owner: 'terminal' }));
  bridge.setHandler('kimi.getState', () => ({ requests: [], config: [] }));
  renderBody(makeSession('s-01', 'Kimi', { provider: 'kimi' }), 'chat');
  await screen.findByRole('button', { name: /open terminal/i });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(bridge.calls.some(({ method }) => method === 'kimi.setControl')).toBe(false);
  act(() => bridge.emit('kimi.control', { ref: REF, control: { owner: 'chat', canTakeover: true } }));
  expect(await screen.findByRole('textbox')).toBeDefined();
});

describe('Chat of a native Grok TUI (shared terminal)', () => {
  const settle = async (ms = 300): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const session = (): WorkSession => makeSession('s-01', 'Grok', { provider: 'grok' });
  const activity = (value: 'idle' | 'working' | 'blocked', patch: Parameters<typeof makeActivity>[2] = {}): void =>
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(REF, value, patch)]), loaded: true }));
  const question: FeedQuestionCard = { id: 'grok:journal:card:call-1', cardId: 'grok:journal:card:call-1', at: AT, state: 'pending',
    kind: 'question', toolName: 'ask_user_question', toolUseId: null, toolInput: {},
    questions: [{ question: 'Which colour?', header: null, options: [{ label: 'Red', description: null }, { label: 'Blue', description: null }], multiSelect: false }] };
  let dispose: (() => void) | undefined;

  const open = async (items: FeedItem[], decisions: 'window' | 'terminal' | null = null): Promise<void> => {
    bridge.setHandler('feed.subscribe', () => ({ ok: true }));
    bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
    bridge.setHandler('feed.snapshot', () => ({ schemaVersion: 1, mode: null, revision: 1, items, ...(decisions === null ? {} : { decisions }) }));
    dispose = useFeedStore.getState().init(bridge);
    useFeedStore.getState().open(REF);
    renderBody(session(), 'chat');
    await settle();
  };
  const change = async (revision: number, upsert: FeedItem[], decisions?: 'window' | 'terminal'): Promise<void> => {
    act(() => bridge.emit('feed.changed', { ref: REF, mode: null, revision, upsert, removed: [], ...(decisions === undefined ? {} : { decisions }) }));
    await settle();
  };
  const calls = (method: string) => bridge.calls.filter(call => call.method === method);

  beforeEach(() => {
    vi.useFakeTimers();
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', features: ['grok-shared-terminal'],
      methods: [...FEED_METHODS, 'feed.decide', 'feed.interrupt', 'pty.screenText'] } });
    useProvidersStore.setState({ providers: [{ id: 'grok', label: 'Grok Build', available: true, version: '1.0.97', limits: null }], loaded: true });
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [session()] })] });
    bridge.setHandler('pty.screenText', () => ({ lines: ['', 'Do you trust the contents of this directory?', ''] }));
    bridge.setHandler('pty.send', () => ({ inserted: true, submitted: true, reason: null }));
    bridge.setHandler('feed.interrupt', () => ({ ok: true }));
    activity('idle');
  });
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  });

  it('types into the TUI without an ACP state and asks the host for none', async () => {
    await open([prompt('p1', 'hi'), turn('t1')]);
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: S.chat.composer.grokLabel });
    expect(field.disabled).toBe(false);
    expect(screen.queryByText(S.chat.grok.starting)).toBeNull();
    expect(screen.queryByTestId('grok-config')).toBeNull();
    expect(screen.queryByTestId('chat-stop')).toBeNull();
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    fireEvent.change(field, { target: { value: 'next step' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await settle();
    expect(calls('pty.send')).toEqual([{ method: 'pty.send', params: expect.objectContaining({ ref: REF, text: 'next step', submit: true }) }]);
    expect(bridge.calls.some(call => call.method.startsWith('grok.'))).toBe(false);
  });

  it('holds a message until the running turn ends, offers no Send now and stops the turn through the feed', async () => {
    activity('working');
    await open([prompt('p1', 'long task')]);
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: S.chat.composer.grokLabel });
    fireEvent.change(field, { target: { value: 'after that' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await settle(3000);
    expect(calls('pty.send')).toEqual([]);
    expect(screen.getByText('after that')).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.outbox.sendNow })).toBeNull();
    fireEvent.click(screen.getByTestId('chat-stop'));
    await settle(0);
    expect(calls('feed.interrupt')).toEqual([{ method: 'feed.interrupt', params: { ref: REF } }]);
    expect(bridge.notified.filter(call => call.method === 'pty.input')).toEqual([]);
    activity('idle', { turnEndedAt: AT });
    await change(2, [turn('t1')]);
    await settle(1500);
    expect(calls('pty.send')).toHaveLength(1);
    expect(bridge.calls.some(call => call.method.startsWith('grok.'))).toBe(false);
  });

  it('invites to Terminal while the live TUI has written no journal', async () => {
    activity('idle', { lastEventAt: null });
    await open([]);
    expect(screen.getByTestId('chat-terminal-prompt-title').textContent).toBe(S.chat.grok.waiting);
    expect(screen.getByTestId('chat-terminal-prompt-screen').textContent).toBe('Do you trust the contents of this directory?');
    activity('idle');
    await settle();
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
  });

  it('answers a card only while the host confirms its menu, once, and waits for the journal', async () => {
    activity('blocked');
    await open([prompt('p1', 'ask me'), question], 'terminal');
    const option = () => screen.getByRole<HTMLInputElement>('radio', { name: 'Blue' });
    expect(option().disabled).toBe(true);
    expect(screen.queryByTestId('card-other')).toBeNull();
    expect(screen.getByTestId('chat-terminal-prompt')).toBeTruthy();

    await change(2, [], 'window');
    expect(screen.queryByTestId('chat-terminal-prompt')).toBeNull();
    expect(option().disabled).toBe(false);
    bridge.setHandler('feed.decide', () => ({ applied: false, state: 'pending', awaitingConfirmation: true }));
    fireEvent.click(option());
    fireEvent.click(screen.getByTestId('card-submit'));
    await settle();
    expect(calls('feed.decide')).toEqual([{ method: 'feed.decide', params: { ref: REF, cardId: question.cardId,
      decision: { kind: 'question', answers: { 'Which colour?': 'Blue' } } } }]);
    expect(screen.getByTestId<HTMLButtonElement>('card-submit').disabled).toBe(true);
    expect(screen.queryByTestId('card-note')).toBeNull();
    fireEvent.click(screen.getByTestId('card-submit'));
    await settle();
    // No confirmation in time: the host hands the card to Terminal and nothing is sent again.
    await change(3, [], 'terminal');
    expect(screen.getByTestId('chat-terminal-prompt')).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>('card-submit').disabled).toBe(true);
    expect(calls('feed.decide')).toHaveLength(1);
    await change(4, [{ ...question, state: 'answered', answers: { 'Which colour?': 'Blue' } }]);
    expect(screen.queryByTestId('chat-pending-cards')).toBeNull();
  });

  it('offers a plan only for approval: changes go through Terminal', async () => {
    const plan: FeedItem = { id: 'grok:journal:card:call-2', cardId: 'grok:journal:card:call-2', at: AT, state: 'pending', kind: 'plan',
      toolName: 'exit_plan_mode', toolUseId: null, toolInput: {}, plan: '# Plan', planFilePath: null, review: { revision: 1 } };
    activity('blocked');
    await open([prompt('p1', 'plan it'), plan], 'window');
    expect(screen.getByTestId<HTMLButtonElement>('card-plan-approve').disabled).toBe(false);
    expect(screen.queryByTestId('card-plan-return')).toBeNull();
    expect(screen.queryByTestId('card-plan-feedback')).toBeNull();
    expect(screen.getByTestId('card-open-terminal').textContent).toBe(S.chat.card.openTerminal);
  });
});


describe('ChatView — guest owner boundary', () => {
  beforeEach(() => {
    resetGuestChatForTests();
    bridge.setRemoteHandler('state', () => ({ enabled: false, process: 'off', error: null, status: null }));
    vi.stubGlobal('parley', bridge);
  });
  let disposeGuestFeed: (() => void) | undefined;
  afterEach(() => { vi.unstubAllGlobals(); disposeGuestFeed?.(); });

  function owner(state: GuestOwnerResults['guest.sessions.status'], rows: GuestChatMessage[]) {
    setAppLocale('en');
    const session = makeSession(REF.sessionId, 'Guest copy', { guest: { state: state.state } });
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [session] })] });
    const request = vi.fn(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') {
        const messages = rows.filter(row => row.seq > message.afterSeq).slice(0, message.limit);
        return { type: 'chat.history', messages, nextSeq: messages.at(-1)?.seq ?? message.afterSeq, hasMore: false };
      }
      if (message.type === 'chat.send') return { type: 'chat.ack', id: 'accepted', seq: rows.length + 1, clientMsgId: message.clientMsgId, delivery: 'queued' };
      throw new Error('unexpected synthetic request');
    });
    Object.assign(bridge, { guest: { status: vi.fn(async () => ({ ...state })), inviteStatus: vi.fn(async () => ({ state: 'none' })), request } });
    return { request, session };
  }

  const AT_ROUND = '2026-10-01T10:00:00.000Z';
  const round = (id: string, text: string): FeedItem => ({ id: `feed_${id}`, at: AT_ROUND, kind: 'prompt', images: 0,
    text: JSON.stringify({ type: 'parley.guest.turn', id, author: { kind: 'owner', name: 'Owner' }, text, attachmentIds: [] }) });
  const feedOf = (items: FeedItem[]): void => {
    bridge.setHandler('feed.subscribe', () => ({ ok: true }));
    bridge.setHandler('feed.unsubscribe', () => ({ ok: true }));
    bridge.setHandler('feed.snapshot', () => ({ schemaVersion: 1, mode: null, revision: 1, items }));
    disposeGuestFeed = useFeedStore.getState().init(bridge);
    useFeedStore.getState().open(REF);
  };
  const type = (value: string): void => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message to Claude' }), { target: { value } });
  };
  const enter = (): void => { fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message to Claude' }), { key: 'Enter' }); };

  it('keeps the draft across a phase change, says who will read it and binds each send to its displayed phase', async () => {
    const state: GuestOwnerResults['guest.sessions.status'] = { state: 'prepared', sharedSeq: null, closedSeq: null,
      result: { state: 'none' }, continuation: { available: true } };
    const rows: GuestChatMessage[] = [{ type: 'chat.message', seq: 1, id: 'private_1', author: { kind: 'owner', name: 'Owner' }, text: 'PRIVATE_PREPARATION', attachmentIds: [] }];
    const { request, session } = owner(state, rows);
    renderBody(session, 'chat');
    await waitFor(() => expect(screen.getByTestId('guest-chat-audience').textContent).toBe('Only you and the agent'));
    type('PRIVATE_DRAFT');
    state.state = 'shared'; state.sharedSeq = 2;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByTestId('guest-chat-audience').textContent).toBe('Visible to the guest'));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to Claude' }).value).toBe('PRIVATE_DRAFT');
    expect(JSON.stringify(request.mock.calls)).not.toContain('PRIVATE_DRAFT');
    type('SHARED_SEND');
    enter();
    await waitFor(() => expect(request.mock.calls.some(([params]) => params.message.type === 'chat.send')).toBe(true));
    expect(request).toHaveBeenCalledWith({ ref: REF, expectedPhase: 'shared', message: expect.objectContaining({ type: 'chat.send', text: 'SHARED_SEND' }) });
    expect(bridge.calls.some(call => call.method === 'pty.send')).toBe(false);
  });

  it('shows the rounds of a completed session from the feed and sends nothing', async () => {
    const state: GuestOwnerResults['guest.sessions.status'] = { state: 'closed', sharedSeq: 2, closedSeq: 4,
      result: { state: 'empty' }, continuation: { available: false } };
    const { request, session } = owner(state, []);
    feedOf([round('private_1', 'SAVED_PRIVATE_HISTORY')]);
    renderBody(session, 'chat');
    expect(await screen.findByText('SAVED_PRIVATE_HISTORY')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('guest-chat-audience').textContent).toBe('Sending is paused'));
    type('TOO_LATE');
    enter();
    expect(toast.error).toHaveBeenCalledWith('Sending is paused');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to Claude' }).value).toBe('TOO_LATE');
    expect(request.mock.calls.some(([params]) => params.message.type === 'chat.send')).toBe(false);
  });

  it('keeps the guest journal view for a guest session without a terminal', () => {
    const { session } = owner({ state: 'prepared', sharedSeq: null, closedSeq: null, result: { state: 'none' }, continuation: { available: true } }, []);
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [{ ...session, provider: 'qwen' }] })] });
    renderBody({ ...session, provider: 'qwen' }, 'chat');
    expect(screen.getByTestId('guest-owner-chat')).toBeTruthy();
    expect(screen.queryByTestId('chat-view')).toBeNull();
  });

  it('keeps the ordinary composer for a session whose label only mentions guest', () => {
    const session = makeSession(REF.sessionId, 'Guest copy');
    useWorksStore.setState({ entries: [makeWork(REF.workId, { projectPath: REF.projectPath, sessions: [session] })] });
    renderBody(session, 'chat');
    expect(screen.queryByTestId('guest-owner-chat')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message to Claude' })).toBeTruthy();
  });
});
