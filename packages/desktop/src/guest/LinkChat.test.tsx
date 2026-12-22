// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LinkFeedItem, LinkWaiting } from '@parley/protocol/remote';
import type { GuestClientMessage, GuestServerMessage } from '@parley/remote-client/guest';
import { LinkChat, type LinkChatProps } from './LinkChat.js';
import { feed, quiet, type FakeFeed } from './fake-channel.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const at = '2026-01-01T00:00:00Z';
const message = (n: number, kind: 'owner' | 'guest' | 'agent', name: string, text: string, extra: object = {}): LinkFeedItem =>
  ({ kind: 'message', n, at, author: { kind, name }, text, files: 0, ...extra });
const tool = (n: number, name: string, status: 'running' | 'done' | 'failed' = 'done'): LinkFeedItem => ({ kind: 'tool', n, at, name, status });
const held = (state: LinkWaiting['state'], text: string, self?: true): LinkWaiting => ({ id: `w-${state}`, at, name: 'Sam', text, state, ...(self ? { self } : {}) });

/** `replies` are given to the feed requests in turn; the last one stays. Other requests get the quiet answer. */
function setup(replies: FakeFeed[], props: Partial<LinkChatProps> = {}, other: (request: GuestClientMessage) => Promise<GuestServerMessage> = async request => quiet(request)!) {
  const sent: GuestClientMessage[] = [];
  const exchange = vi.fn(async (request: GuestClientMessage) => {
    sent.push(request);
    if (request.type !== 'link.feed') return other(request);
    return replies.length > 1 ? replies.shift()! : replies[0]!;
  });
  let current: LinkChatProps = { exchange, language: 'en', rights: 'write', connected: true, connectionId: 1, ...props };
  const view = render(<LinkChat {...current} />);
  const update = (patch: Partial<LinkChatProps>) => { current = { ...current, ...patch }; view.rerender(<LinkChat {...current} />); };
  return { ...view, sent, exchange, update, feeds: () => sent.filter(request => request.type === 'link.feed') };
}
const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));

it('shows two people, the owner and the agent apart by more than colour', async () => {
  const { container } = setup([feed({ rev: 4, items: [
    message(1, 'owner', 'Robin', 'Owner line'),
    message(2, 'guest', 'Alex', 'My line', { author: { kind: 'guest', name: 'Alex', self: true } }),
    message(3, 'guest', 'Sam', 'Their line', { files: 2 }),
    message(4, 'agent', 'Claude', '**Answer** of the agent', { cut: true }),
  ] })]);
  await wait();
  const bubbles = [...container.querySelectorAll('article')];
  expect(bubbles.map(bubble => [bubble.dataset.author, bubble.firstElementChild!.textContent, bubble.className.includes('ml-auto')])).toEqual([
    ['owner', 'Robin· owner', false], ['guest', 'You', true], ['guest', 'Sam', false], ['agent', 'Claude· agent', false],
  ]);
  // Each role has its own icon.
  expect(new Set(bubbles.map(bubble => bubble.querySelector('svg')!.getAttribute('class'))).size).toBe(3);
  expect(container.querySelector('strong')?.textContent).toBe('Answer');
  expect(screen.getByText('Files: 2')).toBeTruthy();
  expect(screen.getByText('Text shortened')).toBeTruthy();
});

it('packs tools that follow each other into one line and marks the one that runs', async () => {
  const { container } = setup([feed({ rev: 7, agent: 'working', items: [
    message(1, 'owner', 'Robin', 'Go'), tool(2, 'Bash'), tool(3, 'Bash'), tool(4, 'Edit', 'failed'), tool(5, 'Parley'), tool(6, 'Bash', 'running'), tool(7, 'Read'),
  ] })]);
  await wait();
  const rows = container.querySelectorAll('[aria-label="Agent activity"]');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toBe('Bash ×3, running·Edit, failed·Parley·Read');
  expect(rows[0]!.querySelectorAll('[data-step="running"]')).toHaveLength(1);
  // The running tool says what the agent does: no "Thinking" beside it.
  expect(screen.queryByText('Thinking')).toBeNull();
});

it('stops saying that something runs once the connection is gone', async () => {
  const chat = setup([feed({ rev: 2, agent: 'working', items: [message(1, 'owner', 'Robin', 'Go'), tool(2, 'Bash', 'running')] })]);
  await wait();
  chat.update({ connected: false });
  expect(chat.container.querySelector('[data-step="running"]')).toBeNull();
  expect(screen.queryByText('Thinking')).toBeNull();
});

it('says what the agent does: thinks, waits for the owner, sleeps, was stopped', async () => {
  const chat = setup([
    feed({ rev: 1, agent: 'working', items: [message(1, 'owner', 'Robin', 'Go')] }),
    feed({ rev: 2, agent: 'working', items: [message(2, 'agent', 'Claude', 'Writing', { streaming: true })] }),
    feed({ rev: 3, agent: 'waiting', items: [message(2, 'agent', 'Claude', 'Writing')] }),
    feed({ rev: 4, agent: 'stopped', items: [{ kind: 'end', n: 3, at, outcome: 'interrupted' }, { kind: 'end', n: 4, at, outcome: 'failed' }] }),
  ]);
  await wait();
  expect(screen.getByText('Thinking')).toBeTruthy();
  await wait(1000);
  expect(screen.queryByText('Thinking')).toBeNull();
  await wait(1000);
  expect(screen.getByText('The agent is waiting for the owner to decide')).toBeTruthy();
  await wait(3000);
  expect(screen.getByText('The agent is asleep, a message will wake it up')).toBeTruthy();
  expect(screen.getByText('The turn was stopped')).toBeTruthy();
  expect(screen.getByText('Agent error')).toBeTruthy();
  chat.update({ rights: 'view' });
  expect(screen.queryByText('The agent is asleep, a message will wake it up')).toBeNull();
});

it('shows messages that wait at the bottom with their state', async () => {
  const states = ['queued', 'sending', 'unknown', 'refused', 'cancelled'] as const;
  const { container } = setup([feed({ waiting: states.map(state => held(state, `Text ${state}`, state === 'queued' ? true : undefined)) })]);
  await wait();
  expect([...container.querySelectorAll('[data-waiting]')].map(bubble => bubble.lastElementChild!.textContent)).toEqual(['Queued', 'Being delivered', 'Delivery unknown', 'Refused', 'Cancelled']);
});

it('asks every second while the agent works, every 3 seconds at rest, every 15 in a hidden tab', async () => {
  const chat = setup([feed({ agent: 'working' }), feed({ agent: 'ready' })]);
  await wait();
  await wait(999);
  expect(chat.feeds()).toHaveLength(1);
  await wait(1);
  expect(chat.feeds()).toHaveLength(2);
  await wait(2999);
  expect(chat.feeds()).toHaveLength(2);
  await wait(1);
  expect(chat.feeds()).toHaveLength(3);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
  expect(chat.feeds()).toHaveLength(4);
  await wait(14999);
  expect(chat.feeds()).toHaveLength(4);
  await wait(1);
  expect(chat.feeds()).toHaveLength(5);
  hidden.mockRestore();
});

it('reads a long conversation in several answers without waiting, merges by n and removes what is gone', async () => {
  const chat = setup([
    feed({ rev: 2, more: true, items: [message(1, 'owner', 'Robin', 'First'), message(2, 'agent', 'Claude', 'Draft', { streaming: true })] }),
    feed({ rev: 4, more: true, items: [message(3, 'guest', 'Sam', 'Third'), message(4, 'guest', 'Sam', 'Fourth')] }),
    feed({ rev: 6, items: [message(2, 'agent', 'Claude', 'Second'), { kind: 'gone', n: 4 }] }),
  ]);
  await wait();
  expect(chat.feeds()).toEqual([
    { type: 'link.feed', after: 0 }, { type: 'link.feed', epoch: 'epoch-1', after: 2 }, { type: 'link.feed', epoch: 'epoch-1', after: 4 },
  ]);
  expect([...chat.container.querySelectorAll('article')].map(bubble => bubble.textContent)).toEqual([
    expect.stringContaining('First'), expect.stringContaining('Second'), expect.stringContaining('Third'),
  ]);
});

it('keeps the old conversation on the screen until a new epoch is read whole', async () => {
  let release!: (value: FakeFeed) => void;
  const replies: (FakeFeed | Promise<FakeFeed>)[] = [
    feed({ rev: 5, items: [message(1, 'owner', 'Robin', 'Before')] }),
    feed({ epoch: 'epoch-2', rev: 1, more: true, items: [message(1, 'owner', 'Robin', 'After, part one')] }),
    new Promise<FakeFeed>(resolve => { release = resolve; }),
  ];
  const exchange = vi.fn(async () => replies.shift() ?? feed({ epoch: 'epoch-2', rev: 2 }));
  render(<LinkChat exchange={exchange} language="en" rights="write" connected connectionId={1} />);
  await wait();
  await wait(3000);
  expect(screen.getByText('Before')).toBeTruthy();
  expect(screen.queryByText('After, part one')).toBeNull();
  await act(async () => { release(feed({ epoch: 'epoch-2', rev: 2, items: [message(2, 'agent', 'Claude', 'After, part two')] })); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByText('Before')).toBeNull();
  expect(screen.getByText('After, part one')).toBeTruthy();
  expect(screen.getByText('After, part two')).toBeTruthy();
});

it('sends by Enter, empties the field on the answer and asks the feed at once', async () => {
  const chat = setup([feed()]);
  await wait();
  type('Hello');
  fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
  expect(chat.sent).toHaveLength(1);
  fireEvent.keyDown(field(), { key: 'Enter' });
  await wait();
  expect(chat.sent.map(request => request.type)).toEqual(['link.feed', 'chat.send', 'link.feed']);
  expect(field().value).toBe('');
});

it('repeats a message with one id after a break, so there is no second message', async () => {
  let online = false;
  const chat = setup([feed()], {}, async request => {
    if (!online) throw new Error('lost');
    return quiet(request)!;
  });
  await wait();
  type('Once');
  press();
  await wait();
  expect(field().value).toBe('Once');
  chat.update({ connected: false });
  expect(screen.getByText('Will be sent when the connection is back')).toBeTruthy();
  online = true;
  chat.update({ connected: true, connectionId: 2 });
  await wait();
  const sends = chat.sent.filter(request => request.type === 'chat.send');
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual(sends[0]);
  expect(field().value).toBe('');
  chat.update({ connected: true, connectionId: 3 });
  await wait();
  expect(chat.sent.filter(request => request.type === 'chat.send')).toHaveLength(2);
});

it('keeps the text when the queue is full', async () => {
  const chat = setup([feed()], {}, async request => request.type === 'chat.send'
    ? { type: 'chat.rejected', clientMsgId: request.clientMsgId, code: 'queue_full', accepted: false, retry: 'same_clientMsgId' } : quiet(request)!);
  await wait();
  type('Later');
  press();
  await wait();
  expect(screen.getByRole('alert').textContent).toBe('The queue is full, try again later');
  expect(field().value).toBe('Later');
  expect(field().readOnly).toBe(false);
  press();
  await wait();
  const sends = chat.sent.filter(request => request.type === 'chat.send');
  expect(sends[1]).toEqual(sends[0]);
});

it('uploads files before the message that names them and sends each id once', async () => {
  const chat = setup([feed()]);
  await wait();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('notes').buffer });
  await act(async () => { fireEvent.change(screen.getByTestId('link-files'), { target: { files: [file] } }); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('notes.txt')).toBeTruthy();
  press();
  await wait();
  expect(chat.sent.map(request => request.type)).toEqual(['link.feed', 'attachment.start', 'attachment.chunk', 'attachment.complete', 'chat.send', 'link.feed']);
  const [start, , , send] = chat.sent.slice(1) as [Extract<GuestClientMessage, { type: 'attachment.start' }>, unknown, unknown, Extract<GuestClientMessage, { type: 'chat.send' }>];
  expect(send.attachmentIds).toEqual([start.attachmentId]);
  expect(screen.queryByText('notes.txt')).toBeNull();
});

it('refuses a file of another kind', async () => {
  setup([feed()]);
  await wait();
  const file = new File(['x'], 'run.exe', { type: 'application/x-msdownload' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(1) });
  await act(async () => { fireEvent.change(screen.getByTestId('link-files'), { target: { files: [file] } }); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByRole('alert').textContent).toContain('PNG, JPEG, text or JSON');
});

it('takes the material of the browser into the draft once', async () => {
  const consumed = vi.fn();
  const drafts = [{ name: 'page.md', mime: 'text/plain', data: new Uint8Array([65]) }];
  const chat = setup([feed()], { draftAttachments: drafts, onDraftConsumed: consumed });
  await wait();
  chat.update({ draftAttachments: drafts });
  expect(screen.getAllByText('page.md')).toHaveLength(1);
  expect(consumed).toHaveBeenCalledOnce();
});

it('turns the field into a line for a person who may only watch, and back, keeping the draft', async () => {
  const chat = setup([feed()]);
  await wait();
  type('Draft');
  chat.update({ rights: 'view' });
  expect(screen.getByText('You can only watch')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  chat.update({ rights: 'write' });
  expect(field().value).toBe('Draft');
});

it('speaks Russian', async () => {
  setup([feed({ agent: 'stopped' })], { language: 'ru' });
  await wait();
  expect(screen.getByText('Агент спит, сообщение его разбудит')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Отправить' })).toBeTruthy();
});
