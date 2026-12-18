import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { refKey, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { setAppLocale } from '../../shared/app-locale.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { useFeedStore, resetFeedStoreForTests } from './store.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { GuestOwnerConversation } from './GuestOwnerConversation.js';
import { addContext, resetDeliveryForTests } from '../browser/context/deliver.js';
import type { WindowWorkEntry } from '@parley/core';
import { useChatUiStore } from './ui-store.js';

const conversation = vi.hoisted(() => ({ real: false, props: null as null | {
  exchange: (message: GuestClientMessage) => Promise<GuestServerMessage>;
  disabled: boolean; sharedSeq: number | null; closedSeq: number | null; recoverTransport: () => Promise<void>;
} }));
const accessBar = vi.hoisted(() => ({ props: null as null | {
  ownerStatus: Awaited<ReturnType<ParleyBridge['guest']['status']>> | null;
  onStatusChange: (status: Awaited<ReturnType<ParleyBridge['guest']['status']>>) => void;
} }));
vi.mock('./GuestConversation.js', async () => {
  const actual = await vi.importActual<typeof import('./GuestConversation.js')>('./GuestConversation.js');
  return {
    GuestConversation: (props: NonNullable<typeof conversation.props>) => {
      conversation.props = props;
      if (conversation.real) return <actual.GuestConversation {...props} language="en" author="owner" />;
      return <div data-testid="owner-conversation" data-disabled={String(props.disabled)} />;
    },
  };
});
vi.mock('../components/dialogs/GuestAccess.js', () => ({ GuestAccessBar: (props: NonNullable<typeof accessBar.props>) => { accessBar.props = props; return <div data-testid="guest-access-bar" />; } }));

const REF: SessionRef = { projectPath: '/tmp/synthetic', workId: 'w-test', sessionId: 's-test' };
const row = (seq: number, text: string): GuestChatMessage => ({ type: 'chat.message', id: `row_${seq}`, seq, text, author: { kind: 'agent', name: 'Agent' }, attachmentIds: [] });
let bridge: ReturnType<typeof createFakeBridge>;
let status: Awaited<ReturnType<ParleyBridge['guest']['status']>>;
let request: ReturnType<typeof vi.fn>;
const view = () => <GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="claude" />;
const structuredView = () => <GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="codex" />;

beforeEach(() => {
  conversation.props = null;
  accessBar.props = null;
  conversation.real = false;
  resetFeedStoreForTests();
  setAppLocale('en');
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () { return this.getAttribute('data-testid') === 'chat-feed' ? 600 : 0; });
  bridge = createFakeBridge();
  status = { state: 'prepared', sharedSeq: null, closedSeq: null, result: { state: 'none' }, continuation: { available: true } };
  request = vi.fn(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
    if (message.type === 'chat.history') return { type: 'chat.history', messages: [row(1, 'private'), row(2, 'joined'), row(3, 'shared'), row(4, 'ended'), row(5, 'continuation')], nextSeq: 5, hasMore: false };
    return { type: 'chat.ack', clientMsgId: 'client', id: 'accepted', seq: 6 };
  });
  Object.assign(bridge, { guest: { status: vi.fn(async () => status), request } });
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['feed.decide'] } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); resetFeedStoreForTests(); });

describe('Guest owner phases', () => {
  it('shares each verified phase with the access bar immediately', async () => {
    render(view());
    await screen.findByTestId('owner-conversation');
    expect(accessBar.props?.ownerStatus).toBe(status);
    status = { ...status, state: 'shared', sharedSeq: 2 };
    fireEvent.focus(window);
    await waitFor(() => expect(conversation.props?.sharedSeq).toBe(2));
    expect(accessBar.props?.ownerStatus).toBe(status);
  });

  it.each(['resolve', 'reject'])('keeps a result returned by the bar when an older status read completes late (%s)', async outcome => {
    render(view());
    await screen.findByTestId('owner-conversation');
    let complete!: (value: typeof status) => void;
    let fail!: (error: Error) => void;
    vi.mocked(bridge.guest.status).mockImplementationOnce(() => new Promise((resolve, reject) => { complete = resolve; fail = reject; }));
    fireEvent.focus(window);
    const finished: typeof status = { ...status, state: 'closed', result: { state: 'published', branch: 'guest/synthetic-result' }, continuation: { available: false } };
    act(() => accessBar.props!.onStatusChange(finished));
    await act(async () => { if (outcome === 'resolve') complete(status); else fail(new Error('synthetic stale read')); });
    expect(accessBar.props?.ownerStatus).toBe(finished);
    expect(conversation.props?.disabled).toBe(true);
  });

  it('keeps the latest bar result when an older transport recovery returns', async () => {
    render(view());
    await screen.findByTestId('owner-conversation');
    let complete!: (value: typeof status) => void;
    vi.mocked(bridge.guest.status).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = conversation.props!.recoverTransport();
    const finished: typeof status = { ...status, state: 'closed', result: { state: 'empty' } };
    act(() => accessBar.props!.onStatusChange(finished));
    await act(async () => {
      complete(status);
      await expect(recovery).rejects.toThrow('superseded');
    });
    expect(accessBar.props?.ownerStatus).toBe(finished);
    expect(conversation.props?.disabled).toBe(true);
  });

  it('marks the local feed visible for resynchronization and releases visibility on unmount', () => {
    const rendered = render(view());
    expect(useUiStore.getState().visibleSessionRefs[refKey(REF)]).toBe(true);
    rendered.unmount();
    expect(useUiStore.getState().visibleSessionRefs[refKey(REF)]).toBeUndefined();
  });

  it('passes the full owner journal and exact sequence boundaries to the one shared renderer', async () => {
    status = { ...status, state: 'revoked', sharedSeq: 2, closedSeq: 5 };
    render(view());
    await screen.findByTestId('owner-conversation');
    const history = { type: 'chat.history', afterSeq: 0, limit: 100 } as const;
    const response = await conversation.props!.exchange(history);
    expect(response).toMatchObject({ messages: [row(1, 'private'), row(2, 'joined'), row(3, 'shared'), row(4, 'ended'), row(5, 'continuation')], nextSeq: 5, hasMore: false });
    expect(conversation.props).toMatchObject({ sharedSeq: 2, closedSeq: 5, disabled: true });
    expect(screen.getAllByTestId('owner-conversation')).toHaveLength(1);
    expect(screen.getByTestId('guest-access-bar')).toBeTruthy();
  });

  it('keeps exchange stable within a phase and binds sends to the phase where the draft began', async () => {
    const rendered = render(view());
    await screen.findByTestId('owner-conversation');
    const exchange = conversation.props!.exchange;
    const message: GuestClientMessage = { type: 'chat.send', clientMsgId: 'client', text: '/exit @/tmp/synthetic', attachmentIds: [] };
    await exchange(message);
    expect(request).toHaveBeenCalledWith({ ref: REF, message, expectedPhase: 'preparation' });
    expect(bridge.calls.some(call => call.method === 'pty.send')).toBe(false);
    rendered.rerender(view());
    expect(conversation.props!.exchange).toBe(exchange);
    status = { ...status, state: 'shared', sharedSeq: 2 };
    fireEvent.focus(window);
    await waitFor(() => expect(conversation.props!.sharedSeq).toBe(2));
    expect(conversation.props!.exchange).not.toBe(exchange);
    const sharedExchange = conversation.props!.exchange;
    const beforeOldSend = request.mock.calls.length;
    expect(await exchange(message)).toEqual({ type: 'guest.error', code: 'unavailable' });
    expect(request).toHaveBeenCalledTimes(beforeOldSend);
    await sharedExchange(message);
    expect(request).toHaveBeenLastCalledWith({ ref: REF, message, expectedPhase: 'shared' });
    expect(conversation.props!.disabled).toBe(false);
    status = { ...status, state: 'closed', closedSeq: 5, continuation: { available: false } };
    fireEvent.focus(window);
    await waitFor(() => expect(conversation.props!.disabled).toBe(true));
    const count = request.mock.calls.length;
    expect(await exchange(message)).toEqual({ type: 'guest.error', code: 'unavailable' });
    expect(request).toHaveBeenCalledTimes(count);
    expect(conversation.props!.exchange).not.toBe(sharedExchange);
  });

  it('fails closed when status is unavailable, without a PTY fallback', async () => {
    vi.mocked(bridge.guest.status).mockRejectedValue(new Error('synthetic failure'));
    render(view());
    await screen.findByRole('alert');
    expect(screen.queryByTestId('owner-conversation')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['en', 'ru'] as const)('keeps %s permission decisions visibly private and out of the shared transport', async locale => {
    setAppLocale(locale);
    status = { ...status, state: 'shared', sharedSeq: 2 };
    const decide = vi.spyOn(useFeedStore.getState(), 'decide').mockResolvedValue();
    act(() => useFeedStore.setState({ feeds: { [refKey(REF)]: { revision: 1, mode: null, decisions: 'window', status: 'ready', items: [{
      id: 'permission', cardId: 'permission', at: '2026-01-01T00:00:00Z', kind: 'permission', state: 'pending', toolUseId: null,
      toolName: 'Bash', toolInput: { command: 'synthetic local command' }, suggestions: [], notified: false,
    }] } } }));
    render(view());
    await screen.findByTestId('owner-conversation');
    const local = screen.getByTestId('guest-owner-local-feed');
    expect(local).toHaveProperty('open', true);
    expect(local.querySelector('summary')?.textContent).toContain(locale === 'ru' ? 'только владелец' : 'owner only');
    expect(local.querySelector('summary svg.lucide-lock')).not.toBeNull();
    expect(local.classList.contains('border-dashed')).toBe(true);
    fireEvent.click(within(local).getByRole('button', { name: locale === 'ru' ? 'Разрешить' : 'Allow' }));
    expect(decide).toHaveBeenCalledWith(REF, 'permission', { kind: 'permission', behavior: 'allow' }, undefined);
    expect(request).not.toHaveBeenCalled();
  });
  it('rechecks status before replacing the transport and preserves its phase', async () => {
    render(view());
    await screen.findByTestId('owner-conversation');
    const original = conversation.props!.exchange;
    await act(async () => { await conversation.props!.recoverTransport(); });
    expect(conversation.props!.exchange).not.toBe(original);
    const send: GuestClientMessage = { type: 'chat.send', clientMsgId: 'retry', text: 'Synthetic retry', attachmentIds: [] };
    expect(await original(send)).toEqual({ type: 'guest.error', code: 'unavailable' });
    await conversation.props!.exchange(send);
    expect(request).toHaveBeenLastCalledWith({ ref: REF, message: send, expectedPhase: 'preparation' });
    const recovered = conversation.props!.exchange;
    vi.mocked(bridge.guest.status).mockRejectedValueOnce(new Error('synthetic offline'));
    await act(async () => { await expect(conversation.props!.recoverTransport()).rejects.toThrow(); });
    expect(conversation.props!.exchange).toBe(recovered);
    expect(conversation.props!.disabled).toBe(true);
  });

  it('refuses recovery when the owner phase changed during the failed upload', async () => {
    render(view());
    await screen.findByTestId('owner-conversation');
    const original = conversation.props!.exchange;
    status = { ...status, state: 'shared', sharedSeq: 2 };
    await act(async () => { await expect(conversation.props!.recoverTransport()).rejects.toThrow(); });
    expect(await original({ type: 'attachment.start', attachmentId: 'synthetic', mime: 'text/plain', size: 1 })).toEqual({ type: 'guest.error', code: 'unavailable' });
    expect(request).not.toHaveBeenCalled();
  });

  it('retries a lost upload ACK through the real conversation and the same owner bridge', async () => {
    conversation.real = true;
    let loseAck = true;
    request.mockImplementation(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') return { type: 'chat.history', messages: [], nextSeq: message.afterSeq, hasMore: false };
      if (message.type === 'chat.send') return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'accepted', seq: 1 };
      if ('attachmentId' in message) {
        if (message.type === 'attachment.chunk' && loseAck) { loseAck = false; throw new Error('synthetic lost ACK'); }
        return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.type === 'attachment.start' ? 0 : 1 };
      }
      throw new Error('unexpected request');
    });
    render(view());
    await screen.findByRole('textbox', { name: 'Message' });
    const file = new File(['ABC'], 'Synthetic.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([65, 66, 67]).buffer });
    fireEvent.change(screen.getByLabelText('Attach files', { selector: 'input[type="file"]' }), { target: { files: [file] } });
    await screen.findByRole('button', { name: 'Preview Synthetic.txt' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Synthetic owner retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(request.mock.calls.filter(([input]) => input.message.type === 'chat.send')).toHaveLength(1));
    const starts = request.mock.calls.filter(([input]) => input.message.type === 'attachment.start').map(([input]) => input.message);
    const chunks = request.mock.calls.filter(([input]) => input.message.type === 'attachment.chunk').map(([input]) => input.message);
    expect(starts).toHaveLength(2); expect(starts[1]).toEqual(starts[0]);
    expect(chunks).toHaveLength(2); expect(chunks[1]).toEqual(chunks[0]);
    expect(bridge.guest.status).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.find(([input]) => input.message.type === 'chat.send')?.[0]).toMatchObject({ expectedPhase: 'preparation', message: { attachmentIds: [starts[0].attachmentId] } });
  });

});

it('rejects owner writes after revoke even when continuation is reported available', async () => {
  status = { ...status, state: 'revoked', sharedSeq: 2, closedSeq: 4, continuation: { available: true } };
  render(view());
  await screen.findByTestId('owner-conversation');
  expect(conversation.props?.disabled).toBe(true);
  const response = await conversation.props!.exchange({ type: 'chat.send', clientMsgId: 'blocked', text: 'Synthetic', attachmentIds: [] });
  expect(response).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(request).not.toHaveBeenCalled();
});

describe('структурированный агент без PTY и Codex с PTY (G32, G34)', () => {
  it('показывает работу агента в чате без переключения в журнал', async () => {
    status = { ...status, agent: { state: 'working' } } as typeof status;
    render(view());
    await screen.findByTestId('owner-conversation');
    const banner = screen.getByTestId('guest-agent-status');
    expect(banner.textContent).toContain('Agent is working');
    expect(banner.textContent).not.toContain('Reason');
  });

  it('объясняет остановку агента и предлагает завершить и возобновить сессию', async () => {
    status = { ...status, agent: { state: 'stopped', issue: 'network' } } as typeof status;
    render(structuredView());
    await screen.findByTestId('owner-conversation');
    const banner = screen.getByTestId('guest-agent-status');
    expect(banner.textContent).toContain('Agent stopped');
    expect(banner.textContent).toContain('network failure');
    // Остановленный агент не подаётся как «соединение готово»: нужно завершить и возобновить сессию.
    expect(banner.textContent).toContain('Finish the session and resume it to continue.');
    expect(banner.textContent).not.toContain('ready');
  });

  it('при уже закрытой сессии предлагает только возобновить', async () => {
    status = { ...status, state: 'closed', closedSeq: 4, result: { state: 'published', branch: 'guest/synthetic' }, agent: { state: 'stopped', issue: 'network' } } as typeof status;
    render(structuredView());
    await screen.findByTestId('owner-conversation');
    const banner = screen.getByTestId('guest-agent-status');
    expect(banner.textContent).toContain('Agent stopped');
    expect(banner.textContent).toContain('The session is closed — resume it to continue.');
  });

  it('при подтверждённом сбое готового агента разрешает повторную ручную отправку', async () => {
    status = { ...status, agent: { state: 'ready', issue: 'network' } } as typeof status;
    render(structuredView());
    await screen.findByTestId('owner-conversation');
    const banner = screen.getByTestId('guest-agent-status');
    expect(banner.textContent).toContain('Agent is ready');
    expect(banner.textContent).toContain('network failure');
    expect(banner.textContent).toContain('ready — you can send the next message.');
  });

  it('подсказывает ручную отправку structured-сессии, когда хост не шлёт поле agent (старый хост)', async () => {
    render(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="qwen" />);
    await screen.findByTestId('owner-conversation');
    const banner = screen.getByTestId('guest-agent-status');
    expect(banner.textContent).toContain('The connection is ready — you can send the next message in Chat.');
    expect(banner.textContent).not.toContain('Reason');
  });

  it('не показывает подсказку журнала у Claude с настоящим PTY без поля agent', async () => {
    render(view());
    await screen.findByTestId('owner-conversation');
    expect(screen.queryByTestId('guest-agent-status')).toBeNull();
  });

  it('сохранённая позиция Terminal открывает журнал, а чат остаётся смонтированным с черновиком', async () => {
    conversation.real = true;
    status = { ...status, state: 'shared', sharedSeq: 2 };
    const rendered = render(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="qwen" />);
    const message = await screen.findByRole('textbox', { name: 'Message' });
    fireEvent.change(message, { target: { value: 'Draft kept across the journal' } });
    // Переход в сохранённую терминальную позицию: журнал виден, чат скрыт, но не размонтирован.
    rendered.rerender(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'terminal' }} visible live bridge={bridge} provider="qwen" />);
    expect(screen.getByTestId('guest-owner-journal')).toBeTruthy();
    expect(conversation.props).not.toBeNull();
    expect(conversation.props?.visible).toBe(false);
    expect(rendered.container.querySelector('.hidden')).not.toBeNull();
    expect((rendered.container.querySelector('textarea') as HTMLTextAreaElement | null)?.value).toBe('Draft kept across the journal');
    // Возврат в чат — черновик на месте, журнал убран.
    rendered.rerender(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="qwen" />);
    expect(screen.queryByTestId('guest-owner-journal')).toBeNull();
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('Draft kept across the journal');
  });

  it('гостевой Codex с PTY (G34): позиция Terminal не открывает журнал, чат остаётся видимым с подписью Terminal', async () => {
    const rendered = render(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'terminal' }} visible live bridge={bridge} provider="codex" />);
    await screen.findByTestId('owner-conversation');
    expect(screen.queryByTestId('guest-owner-journal')).toBeNull();
    // Колонка чата не скрыта: возврат в гостевой чат без переключения.
    expect(rendered.container.querySelector('.hidden')).toBeNull();
    const toolbar = within(screen.getByTestId('chat-toolbar'));
    expect(toolbar.getByText('Chat')).toBeTruthy();
    expect(toolbar.getByText('Terminal')).toBeTruthy();
    expect(toolbar.queryByText('Journal')).toBeNull();
  });

  it('держит одну подпись «Journal» в обеих позициях переключателя структурированной сессии', async () => {
    const rendered = render(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="qwen" />);
    await screen.findByTestId('owner-conversation');
    const toolbar = () => within(screen.getByTestId('chat-toolbar'));
    expect(toolbar().getByText('Chat')).toBeTruthy();
    expect(toolbar().getByText('Journal')).toBeTruthy();
    rendered.rerender(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'terminal' }} visible live bridge={bridge} provider="qwen" />);
    expect(screen.getByTestId('guest-owner-journal')).toBeTruthy();
    expect(toolbar().getByText('Chat')).toBeTruthy();
    expect(toolbar().getByText('Journal')).toBeTruthy();
    // Гостевой Claude и гостевой Codex с настоящим PTY (G34) сохраняют прежнюю подпись.
    rendered.rerender(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="claude" />);
    expect(toolbar().getByText('Terminal')).toBeTruthy();
    expect(screen.queryByTestId('guest-owner-journal')).toBeNull();
    rendered.rerender(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'chat' }} visible live bridge={bridge} provider="codex" />);
    expect(toolbar().getByText('Terminal')).toBeTruthy();
    expect(toolbar().queryByText('Journal')).toBeNull();
  });

  it('открытый сразу журнал показывает прерванный ход из истории при пустой ленте и без agent', async () => {
    conversation.real = true;
    status = { ...status, state: 'shared', sharedSeq: 2 };
    request.mockImplementation(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') {
        return { type: 'chat.history', messages: [
          { type: 'chat.message', id: 'ask', seq: 1, text: 'Fix the pickup form', author: { kind: 'owner', name: 'Owner' }, attachmentIds: [], delivery: 'done' },
          { type: 'chat.message', id: 'half', seq: 2, text: 'Changed the form handler', author: { kind: 'agent', name: 'Agent' }, attachmentIds: [], delivery: 'interrupted' },
        ], nextSeq: 2, hasMore: false };
      }
      return { type: 'chat.ack', clientMsgId: 'client', id: 'accepted', seq: 3 };
    });
    render(<GuestOwnerConversation sessionRef={{ ...REF }} workKey="synthetic" tab={{ kind: 'terminal', id: 'test', sessionId: REF.sessionId, view: 'terminal' }} visible live bridge={bridge} provider="qwen" />);
    await waitFor(() => expect(screen.getAllByTestId('guest-journal-row').length).toBe(2));
    // Скрытый чат тоже смонтирован — исход «Interrupted» читаем и в журнале.
    expect(screen.getAllByText('Interrupted').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Changed the form handler').length).toBeGreaterThan(0);
    // Поля agent нет — общий блок подсказывает про ручную отправку; второй запрос истории не делает.
    expect(screen.getByTestId('guest-agent-status').textContent).toContain('ready');
    expect(request.mock.calls.every(([input]) => input.message.type === 'chat.history')).toBe(true);
  });

  it('takes panel "Add to chat" material into the owner draft and sends both files', async () => {
    conversation.real = true;
    resetDeliveryForTests();
    request.mockImplementation(async ({ message }: { message: GuestClientMessage }): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') return { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false };
      if (message.type === 'chat.send') return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'accepted', seq: 1 };
      if (message.type === 'attachment.chunk') return { type: 'attachment.ack', attachmentId: message.attachmentId, index: message.index + 1 };
      return { type: 'attachment.ack', attachmentId: (message as { attachmentId: string }).attachmentId, index: message.type === 'attachment.complete' ? 1 : 0 };
    });
    render(view());
    await screen.findByRole('textbox');
    const entry = { projectPath: REF.projectPath, map: { work: { id: REF.workId }, sessions: [{ id: REF.sessionId, provider: 'grok', guest: {} }] } } as unknown as WindowWorkEntry;
    await act(async () => {
      await expect(addContext({ kind: 'annotations', label: 'page', markdown: '# x', imagePath: '/fake/drops/annotate.png', count: 1 },
        { entry, bridge, target: { kind: 'session', sessionId: REF.sessionId }, sendDeps: {} as never, chatAvailable: () => false })).resolves.toBe('chat');
    });
    await screen.findByRole('button', { name: /^Preview .*\.md$/ });
    expect(screen.getByRole('button', { name: /^Preview .*\.png$/ })).toBeTruthy();
    expect(useChatUiStore.getState().attachments[refKey(REF)] ?? []).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(request.mock.calls.some(([call]) => call.message.type === 'chat.send')).toBe(true));
    const sent = request.mock.calls.map(([call]) => call.message as GuestClientMessage);
    const starts = sent.filter((message) => message.type === 'attachment.start');
    expect(starts.map((message) => message.mime)).toEqual(['image/png', 'text/plain']);
    expect(starts[1]?.screenshotId).toBe(starts[0]?.attachmentId);
    const chunk = sent.find((message) => message.type === 'attachment.chunk' && message.attachmentId === starts[1]?.attachmentId);
    const uploaded = atob((chunk as { data: string }).data);
    expect(uploaded).toContain('Screenshot: {{parley:screenshot}}');
    expect(uploaded).not.toContain('/fake/drops');
    const chat = sent.find((message) => message.type === 'chat.send');
    expect(chat).toMatchObject({ attachmentIds: [starts[1]?.attachmentId, starts[0]?.attachmentId] });
  });
});
