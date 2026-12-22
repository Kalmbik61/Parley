import { useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { GuestChatMessage, GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import { GuestConversation, type GuestDraftAttachment } from './GuestConversation.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const row = (seq: number, text: string, kind: GuestChatMessage['author']['kind'] = 'agent'): GuestChatMessage => ({
  type: 'chat.message', seq, id: `server_${seq}`, author: { kind, name: kind }, text, attachmentIds: [],
});
function server(initial: GuestChatMessage[] = []) {
  const rows = [...initial];
  const calls: GuestClientMessage[] = [];
  const indices = new Map<string, number>();
  const uploads = new Map<string, Extract<GuestClientMessage, { type: 'attachment.start' }>>();
  const bytes = new Map<string, string>();
  const accepted = new Map<string, GuestChatMessage>();
  const state = { preview: undefined as { replyTo: string; text: string } | undefined, agent: undefined as 'ready' | 'working' | 'stopped' | undefined, legacy: false, others: new Set<string>() };
  const exchange = vi.fn(async (message: GuestClientMessage): Promise<GuestServerMessage> => {
    calls.push(message);
    if (message.type === 'chat.history') {
      // Старый Host: строгая схема не знает includeParticipant.
      if (state.legacy && message.includeParticipant) return { type: 'guest.error', code: 'bad_request' } as GuestServerMessage;
      const messages = rows.filter(item => item.seq > message.afterSeq).slice(0, message.limit)
        .map(item => message.includeParticipant && item.author.kind === 'guest' && !state.others.has(item.id) ? { ...item, author: { ...item.author, self: true as const } } : item);
      const nextSeq = messages.at(-1)?.seq ?? message.afterSeq;
      const hasMore = rows.some(item => item.seq > nextSeq);
      return { type: 'chat.history', messages, nextSeq, hasMore,
        ...(message.includePreview && state.preview && !hasMore ? { preview: state.preview } : {}),
        ...(message.includeAgent && state.agent ? { agent: state.agent } : {}) };
    }
    if (message.type === 'chat.send') {
      let item = accepted.get(message.clientMsgId);
      if (!item) {
        item = { ...row(rows.length + 1, message.text, 'guest'), attachmentIds: message.attachmentIds, delivery: 'queued' };
        rows.push(item); accepted.set(message.clientMsgId, item);
      }
      return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: item.id, seq: item.seq, delivery: item.delivery };
    }
    if (message.type === 'attachment.start') { uploads.set(message.attachmentId, message); indices.set(message.attachmentId, 0); }
    else if (message.type === 'attachment.chunk') {
      bytes.set(message.attachmentId, (bytes.get(message.attachmentId) ?? '') + atob(message.data));
      indices.set(message.attachmentId, message.index + 1);
    } else if (message.type === 'attachment.get') {
      const upload = uploads.get(message.attachmentId)!;
      return { type: 'attachment.chunk', attachmentId: message.attachmentId, index: 0, mime: upload.mime,
        size: upload.size, data: btoa(bytes.get(message.attachmentId)!), ...(upload.screenshotId ? { screenshotId: upload.screenshotId } : {}) };
    }
    if ('attachmentId' in message) return { type: 'attachment.ack', attachmentId: message.attachmentId, index: indices.get(message.attachmentId) ?? 0 };
    throw new Error('unexpected request');
  });
  return { exchange, rows, calls, uploads, state };
}
function send(text: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
}
const sends = (calls: GuestClientMessage[]) => calls.filter((item): item is Extract<GuestClientMessage, { type: 'chat.send' }> => item.type === 'chat.send');

describe('GuestConversation — portable common journal', () => {
  it.each(['owner', 'guest'] as const)('gives all three confirmed roles distinct compact bubbles, aligned for %s', async author => {
    const data = server([
      { ...row(1, 'Short', 'owner'), author: { kind: 'owner', name: 'Synthetic owner' }, delivery: 'done' },
      { ...row(2, 'Other', 'guest'), author: { kind: 'guest', name: 'Synthetic visitor' } },
      { ...row(3, '```ts\nconst value = 1;\n```'), author: { kind: 'agent', name: 'Synthetic bot' } },
    ]);
    render(<GuestConversation exchange={data.exchange} language="en" author={author} sharedSeq={1} />);
    await screen.findByText('Short');
    const articles = screen.getAllByRole('article');
    for (const [index, kind, name, icon] of [
      [0, 'owner', 'Owner · Synthetic owner', 'crown'],
      [1, 'guest', 'Guest · Synthetic visitor', 'user-round'],
      [2, 'agent', 'Agent · Synthetic bot', 'bot'],
    ] as const) {
      const article = articles[index]!;
      expect(article.className).toContain('w-fit');
      expect(article.className).toContain('rounded-2xl');
      expect(article.className).toContain(kind === author ? 'ml-auto' : 'mr-auto');
      expect(article.className).not.toContain('border-dashed');
      const badge = within(article).getByRole('button', { name });
      expect(badge.title).toBe(name);
      expect(badge.querySelector(`svg.lucide-${icon}`)).not.toBeNull();
      expect(within(article).queryByText(name)).toBeNull();
      fireEvent.mouseEnter(badge);
      expect(screen.getByRole('tooltip').textContent).toBe(name);
      fireEvent.mouseLeave(badge);
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.focus(badge);
      expect(screen.getByRole('tooltip').textContent).toBe(name);
      fireEvent.keyDown(badge, { key: 'Escape' });
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.click(badge);
      expect(screen.getByRole('tooltip').textContent).toBe(name);
      fireEvent.blur(badge);
    }
    expect(articles[0]!.className).toContain('bg-accent-100');
    expect(articles[1]!.className).toContain('bg-accent-2-100');
    expect(articles[2]!.className).toContain('bg-card');
    const done = within(articles[0]!).getByRole('status');
    expect(done.textContent).toBe('');
    expect(within(done).getByRole('button', { name: 'Done' }).querySelector('svg.lucide-check')).not.toBeNull();
    expect(screen.queryByText('Owner')).toBeNull();
    expect(screen.queryByText('Guest')).toBeNull();
    expect(screen.queryByText('Agent')).toBeNull();
  });

  it('keeps pending delivery and unsuccessful outcomes visible alongside the role icons', async () => {
    const states = ['queued', 'sending', 'submitted', 'cancelled', 'interrupted', 'unknown', 'refused'] as const;
    const labels = ['Queued', 'Sending to agent', 'Submitted', 'Cancelled', 'Interrupted', 'Delivery unknown', 'Refused'];
    const data = server(states.map((delivery, index) => ({ ...row(index + 1, `Synthetic outcome ${index}`), delivery })));
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Synthetic outcome 6');
    expect(screen.getAllByRole('status').map(item => item.textContent)).toEqual(labels);
  });

  it.each(['owner', 'guest'] as const)('keeps a shared %s outbox solid, attributed and actionable with attachments', async author => {
    const data = server();
    const exchange = async (message: GuestClientMessage) => {
      if (message.type === 'chat.send') throw new Error('synthetic offline');
      return data.exchange(message);
    };
    render(<GuestConversation exchange={exchange} language="en" author={author} sharedSeq={1} draftAttachments={[
      { attachmentId: 'synthetic_file', name: 'Synthetic.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ]} />);
    send('Queued shared');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const queued = retry.parentElement!;
    expect(queued.className).not.toContain('border-dashed');
    expect(queued.className).toContain('ml-auto');
    expect(within(queued).getByRole('button', { name: author === 'owner' ? 'Owner' : 'Guest' })).toBeTruthy();
    expect(within(queued).getByRole('button', { name: 'Synthetic.txt' })).toBeTruthy();
    expect(within(queued).getByRole('status').textContent).toBe('Send not confirmed');
    expect(within(queued).queryByLabelText('Only you and the agent')).toBeNull();
  });

  it.each(['en', 'ru'] as const)('marks every private reply, including agent files, at the exact Core boundaries (%s)', async language => {
    const data = server([
      row(1, 'Preparation', 'owner'), { ...row(2, 'Private answer'), attachmentIds: ['synthetic_file'] },
      row(3, 'Joined', 'system'), row(4, 'Common owner', 'owner'), row(5, 'Common guest', 'guest'),
      row(6, 'Access ended', 'system'), row(7, 'Continuation', 'owner'), row(8, 'Private follow-up'),
    ]);
    const view = render(<GuestConversation exchange={data.exchange} language={language} author="owner" sharedSeq={3} closedSeq={7} />);
    await screen.findByText('Private follow-up');
    const privateLabel = language === 'ru' ? 'Только вам и агенту' : 'Only you and the agent';
    for (const [index, article] of screen.getAllByRole('article').entries()) {
      const privateMessage = index < 2 || index >= 6;
      expect(article.className.includes('border-dashed')).toBe(privateMessage);
      expect(within(article).queryByLabelText(privateLabel) !== null).toBe(privateMessage);
      if (privateMessage) {
        expect(article.className).toContain(article.dataset.author === 'owner' ? 'bg-accent-100' : 'bg-card');
        expect(within(article).getByLabelText(privateLabel).querySelector('svg.lucide-lock-keyhole')).not.toBeNull();
        expect(within(article).queryByText(privateLabel)).toBeNull();
        expect(article.querySelector('div.border-dashed')).toBeNull();
      }
    }
    expect(screen.getAllByRole('separator')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: language === 'ru' ? 'Обновить историю' : 'Refresh history' }));
    await waitFor(() => expect(data.calls.filter(item => item.type === 'chat.history').length).toBeGreaterThan(1));
    view.unmount();
    render(<GuestConversation exchange={data.exchange} language={language} author="owner" sharedSeq={3} closedSeq={7} />);
    await screen.findByText('Private follow-up');
    expect(screen.getAllByLabelText(privateLabel)).toHaveLength(4);
  });

  it('keeps phase separators when search hides the boundary rows and when continuation is empty', async () => {
    const data = server([row(1, 'Preparation'), row(2, 'Joined', 'system'), row(3, 'Matching shared reply'), row(4, 'Access ended', 'system')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={2} closedSeq={5} />);
    await screen.findByText('Matching shared reply');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'f', ctrlKey: true });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Matching' } });
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getAllByRole('separator').map(item => item.textContent)).toEqual(['Shared conversation started', 'Private conversation resumed']);
    expect(screen.queryByLabelText('Only you and the agent')).toBeNull();
  });

  it.each([null, 2] as const)('marks the private preparation queue before any history exists (sharedSeq %s)', async sharedSeq => {
    const data = server();
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      if (message.type === 'chat.send') throw new Error('synthetic offline');
      return data.exchange(message);
    });
    render(<GuestConversation exchange={exchange} language="en" author="owner" sharedSeq={sharedSeq} closedSeq={sharedSeq === 2 ? 3 : null} draftAttachments={[
      { attachmentId: 'private_file', name: 'Private.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ]} />);
    expect(screen.queryByRole('article')).toBeNull();
    send('Pending private prompt');
    await screen.findByRole('button', { name: 'Retry' });
    const queued = screen.getByRole('button', { name: 'Retry' }).parentElement!;
    expect(queued.className).toContain('border-dashed');
    expect(within(queued as HTMLElement).getByLabelText('Only you and the agent')).toBeTruthy();
    expect(within(queued).queryByText('Only you and the agent')).toBeNull();
    expect(within(queued).getByRole('button', { name: 'Private.txt' })).toBeTruthy();
    expect(queued.querySelector('div.border-dashed')).toBeNull();
  });

  it('keeps guest shared history unmarked while the browser panel hides the conversation', async () => {
    const data = server([row(3, 'Joined', 'system'), row(4, 'Common reply'), row(5, 'Common file', 'guest')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" sharedSeq={3} closedSeq={6} visible={false} />);
    await screen.findByText('Common reply');
    expect(screen.queryByLabelText('Only you and the agent')).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.getAllByRole('article').every(item => !item.className.includes('border-dashed'))).toBe(true);
  });

  it('uses compact attributed prompts, icon actions and the native composer arrangement', async () => {
    const data = server([{ ...row(1, 'Owner prompt', 'owner'), author: { kind: 'owner', name: 'Owner' } }, row(2, 'Answer')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Answer');
    const prompt = screen.getByText('Owner prompt').closest('article')!;
    expect(within(prompt).queryByText('Owner')).toBeNull();
    expect(within(prompt).getByRole('button', { name: 'Owner' }).querySelector('svg.lucide-crown')).not.toBeNull();
    for (const label of ['Copy message', 'Reply', 'Refresh history', 'Send']) {
      const button = screen.getAllByRole('button', { name: label })[0]!;
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.title).toBe(label);
    }
    const actions = screen.getAllByRole('button', { name: 'Reply' })[0]!.parentElement!;
    expect(actions.className).toContain('group-focus-within:opacity-100');
    expect(actions.className).toContain('[@media(hover:none)]:opacity-100');
    const field = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    expect(field.rows).toBe(1);
    expect(screen.getByRole('button', { name: 'Attach files' }).parentElement).toBe(field.parentElement);
    expect(screen.queryByText('Shared conversation')).toBeNull();
  });

  it('keeps private reply actions in metadata with one visible contour and no empty action row', async () => {
    const data = server([row(1, 'Private prompt', 'owner'), row(2, 'Private answer')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={null} closedSeq={null} />);
    await screen.findByText('Private answer');
    for (const article of screen.getAllByRole('article')) {
      const actions = within(article).getByRole('button', { name: 'Copy message' }).parentElement!;
      expect(article.children).toHaveLength(1);
      expect(actions.parentElement?.parentElement).toBe(article.firstElementChild);
      expect(actions.parentElement?.contains(within(article).getByLabelText('Only you and the agent'))).toBe(true);
      expect(article.className).toContain('border-muted-foreground/60');
      expect(article.querySelector('.bg-secondary')).toBeNull();
      expect(article.firstElementChild?.className).not.toContain('border');
    }
  });

  it.each([
    ['ru', 'Visitor присоединился к переписке', 'Гостевой доступ завершён'],
    ['en', 'Visitor joined the conversation', 'Guest access ended'],
  ] as const)('renders authoritative G10 events compactly in %s without changing ids or source text', async (language, joined, ended) => {
    const data = server([row(1, 'Private preparation', 'owner'),
      { ...row(2, 'Visitor joined', 'system'), author: { kind: 'system', name: 'Parley' } },
      row(3, 'Public answer'), { ...row(4, 'Guest access ended', 'system'), author: { kind: 'system', name: 'Parley' } },
      row(5, 'Private continuation', 'owner')]);
    const view = render(<GuestConversation exchange={data.exchange} language={language} author="owner" sharedSeq={2} closedSeq={5} />);
    await screen.findByText('Private continuation');
    for (const [seq, text] of [[2, joined], [4, ended]] as const) {
      const event = view.container.querySelector(`article[data-message-id="server_${seq}"]`)!;
      expect(event.textContent).toBe(text);
      expect(event.getAttribute('data-author')).toBe('system');
      expect(within(event as HTMLElement).queryByRole('button')).toBeNull();
      expect(event.className).toContain('text-xs');
    }
    expect(screen.getAllByRole('separator')).toHaveLength(2);
    expect(data.rows[1]?.text).toBe('Visitor joined');
    expect(data.rows[3]?.text).toBe('Guest access ended');
    fireEvent.keyDown(screen.getByRole('textbox', { name: language === 'ru' ? 'Сообщение' : 'Message' }), { key: 'f', ctrlKey: true });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: joined } });
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByRole('article').getAttribute('data-message-id')).toBe('server_2');
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: language === 'ru' ? 'Обновить историю' : 'Refresh history' }));
    await waitFor(() => expect(data.calls.filter(item => item.type === 'chat.history').length).toBeGreaterThan(1));
    expect(screen.getAllByRole('article')).toHaveLength(5);
    expect(screen.getByText(joined)).toBeTruthy();
  });

  it.each(['owner', 'guest', 'agent'] as const)('does not localize lookalike G10 text from %s', async kind => {
    const data = server([row(1, 'Visitor joined', kind), row(2, 'Guest access ended', kind)]);
    render(<GuestConversation exchange={data.exchange} language="ru" author="owner" sharedSeq={1} closedSeq={null} />);
    await screen.findByText('Guest access ended');
    expect(screen.getByText('Visitor joined')).toBeTruthy();
    expect(screen.queryByText('Visitor присоединился к переписке')).toBeNull();
    expect(screen.queryByText('Гостевой доступ завершён')).toBeNull();
    for (const article of screen.getAllByRole('article')) {
      expect(within(article).getByRole('button', { name: 'Копировать сообщение' })).toBeTruthy();
    }
  });

  it('keeps private preparation copyable but excludes Reply and Send again during shared exchange', async () => {
    const data = server([
      { ...row(1, 'Private owner prompt', 'owner'), attachmentIds: ['private_file'] },
      row(2, 'Private agent answer'), row(3, 'Joined', 'system'),
      { ...row(4, 'Shared owner prompt', 'owner'), attachmentIds: ['shared_file'] }, row(5, 'Shared agent answer'),
    ]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={3} closedSeq={null} />);
    await screen.findByText('Shared agent answer');
    for (const text of ['Private owner prompt', 'Private agent answer']) {
      const privateMessage = within(screen.getByText(text).closest('article')!);
      expect(privateMessage.queryByRole('button', { name: 'Reply' })).toBeNull();
      expect(privateMessage.queryByRole('button', { name: 'Send again' })).toBeNull();
      fireEvent.click(privateMessage.getByRole('button', { name: 'Copy message' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
    }
    const publicOwner = within(screen.getByText('Shared owner prompt').closest('article')!);
    expect(publicOwner.getByRole('button', { name: 'Reply' })).toBeTruthy();
    fireEvent.click(publicOwner.getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).toMatchObject({ text: 'Shared owner prompt', attachmentIds: ['shared_file'] });
    const publicAgent = within(screen.getByText('Shared agent answer').closest('article')!);
    fireEvent.click(publicAgent.getByRole('button', { name: 'Reply' }));
    send('Public reply');
    await waitFor(() => expect(sends(data.calls)).toHaveLength(2));
    expect(sends(data.calls)[1]).toMatchObject({ replyTo: 'server_5', text: '> Shared agent answer\n\nPublic reply', attachmentIds: [] });
  });

  it('stops ArrowUp at the shared boundary without recalling private preparation files', async () => {
    const data = server([{ ...row(1, 'Private preparation', 'owner'), attachmentIds: ['private_file'] }, row(2, 'Joined', 'system'), row(3, 'Shared prompt', 'owner')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={2} closedSeq={null} />);
    await screen.findByText('Shared prompt');
    const field = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(field.value).toBe('Shared prompt');
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(field.value).toBe('Shared prompt');
    expect(screen.queryByRole('button', { name: 'Remove Attachment private_file' })).toBeNull();
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).toMatchObject({ text: 'Shared prompt', attachmentIds: [] });
  });

  it('leaves shared input empty when ArrowUp has only private owner history', async () => {
    const data = server([{ ...row(1, 'Private preparation', 'owner'), attachmentIds: ['private_file'] }, row(2, 'Joined', 'system')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={2} closedSeq={null} />);
    await screen.findByText('Joined');
    const field = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(field.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Remove Attachment private_file' })).toBeNull();
    send('New shared prompt');
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).toMatchObject({ text: 'New shared prompt', attachmentIds: [] });
  });

  it.each([[null, null], [3, 5]] as const)('preserves private reuse in its own phase at boundaries %s/%s', async (sharedSeq, closedSeq) => {
    const data = server([{ ...row(1, 'Private prompt', 'owner'), attachmentIds: ['private_file'] }, row(2, 'Private answer')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={sharedSeq} closedSeq={closedSeq} />);
    await screen.findByText('Private answer');
    const prompt = within(screen.getByText('Private prompt').closest('article')!);
    expect(prompt.getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(prompt.getByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(within(screen.getByText('Private answer').closest('article')!).getByRole('button', { name: 'Reply' })).toBeTruthy();
    const field = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(field.value).toBe('Private prompt');
    expect(screen.getByRole('button', { name: 'Remove Attachment private_file' })).toBeTruthy();
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    fireEvent.click(prompt.getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).toMatchObject({ text: 'Private prompt', attachmentIds: ['private_file'] });
  });

  it.each(['owner', 'guest'] as const)('uses the same server order and trusted authors for %s', async author => {
    const data = server([row(1, 'Shared boundary', 'system'), row(2, 'Owner text', 'owner'), row(3, 'Guest text', 'guest'), row(4, 'Confirmed answer')]);
    render(<GuestConversation exchange={data.exchange} language="en" author={author} />);
    await screen.findByText('Confirmed answer');
    expect(screen.getAllByRole('article').map(item => item.getAttribute('data-author'))).toEqual(['system', 'owner', 'guest', 'agent']);
    expect(screen.queryByText('private preparation')).toBeNull();
    send('Common message');
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).not.toHaveProperty('author');
    await waitFor(() => expect(screen.getAllByText('Common message')).toHaveLength(1));
  });

  it('paginates and refreshes delivery on old rows without duplicating them', async () => {
    const data = server(Array.from({ length: 101 }, (_, index) => row(index + 1, `Text ${index + 1}`)));
    data.rows[0] = { ...data.rows[0]!, delivery: 'queued' };
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Text 100');
    expect(screen.queryByText('Text 101')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('Text 101');
    data.rows[0] = { ...data.rows[0]!, delivery: 'done' };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await screen.findByRole('button', { name: 'Done' });
    expect(screen.getAllByRole('article')).toHaveLength(101);
    expect(data.calls.some(item => item.type === 'chat.history' && item.afterSeq === 100)).toBe(true);
  });

  it('keeps an uncertain send in the queue and retries with the same id, reconciling its ack', async () => {
    const data = server();
    let loseAck = true;
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      const result = await data.exchange(message);
      if (message.type === 'chat.send' && loseAck) { loseAck = false; throw new Error('synthetic disconnect'); }
      return result;
    });
    render(<GuestConversation exchange={exchange} language="en" author="guest" />);
    send('Only once');
    await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(2));
    expect(sends(data.calls)[1]).toEqual(sends(data.calls)[0]);
    await waitFor(() => expect(screen.getAllByText('Only once')).toHaveLength(1));
  });

  it('serializes requests, shows queued text and allows removing an unsent item', async () => {
    const data = server();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      if (message.type === 'chat.send' && message.text === 'First') await gate;
      return data.exchange(message);
    });
    render(<GuestConversation exchange={exchange} language="en" author="guest" />);
    send('First'); send('Second');
    await screen.findByText('Second');
    expect(screen.getByText('Waiting to send')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove queued message' }));
    await act(async () => release());
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(screen.queryByText('Second')).toBeNull();
  });

  it('renders safe Markdown, copies source and quotes via keyboard without Desktop', async () => {
    const text = '**Answer** [file](/tmp/secret) [web](https://example.test/) ![remote](https://example.test/pixel.png) <script>bad()</script>';
    const data = server([row(1, text)]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="owner" />);
    await screen.findByText('Answer');
    expect(view.container.querySelector('strong')?.textContent).toBe('Answer');
    expect(view.container.querySelector('img,script')).toBeNull();
    expect(screen.queryByRole('link', { name: 'file' })).toBeNull();
    expect(screen.getByRole('link', { name: 'web' }).getAttribute('rel')).toContain('noopener');
    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Reply text' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(sends(data.calls)).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]).toMatchObject({ replyTo: 'server_1', text: expect.stringContaining('> **Answer**') });
  });

  it('consumes drafts once, previews bytes and uploads screenshot before its report', async () => {
    const data = server();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:synthetic-image'), revokeObjectURL: vi.fn() }));
    const onDraftConsumed = vi.fn();
    const attachments: GuestDraftAttachment[] = [
      { attachmentId: 'report', name: 'Report.md', mime: 'text/plain', data: new TextEncoder().encode('Context {{parley:screenshot}}'), screenshotId: 'shot' },
      { attachmentId: 'shot', name: 'Screenshot.png', mime: 'image/png', data: new Uint8Array([1, 2, 3]) },
    ];
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={attachments} onDraftConsumed={onDraftConsumed} />);
    await waitFor(() => expect(onDraftConsumed).toHaveBeenCalledTimes(1));
    expect(data.uploads.size).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Preview Report.md' }));
    await screen.findByText('Context {{parley:screenshot}}');
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={attachments} onDraftConsumed={onDraftConsumed} />);
    expect(screen.getAllByRole('button', { name: 'Preview Report.md' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect([...data.uploads.keys()]).toEqual(['shot', 'report']);
    expect(data.uploads.get('report')?.screenshotId).toBe('shot');
    expect(sends(data.calls)[0]?.attachmentIds).toEqual(['report', 'shot']);
  });

  it('removes a screenshot and its reference without sending or uploading the removed bytes', async () => {
    const data = server();
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={[
      { attachmentId: 'report', name: 'Report.md', mime: 'text/plain', data: new TextEncoder().encode('Context {{parley:screenshot}}'), screenshotId: 'shot' },
      { attachmentId: 'shot', name: 'Screenshot.png', mime: 'image/png', data: new Uint8Array([1]) },
    ]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Screenshot.png' }));
    expect(screen.queryByText('Screenshot.png')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect([...data.uploads.keys()]).toEqual(['report']);
    expect(data.uploads.get('report')).not.toHaveProperty('screenshotId');
    expect(sends(data.calls)[0]?.attachmentIds).toEqual(['report']);
  });

  it('polls for confirmed replies and stops polling and sends while disabled', async () => {
    const data = server();
    vi.useFakeTimers();
    const view = render(<GuestConversation exchange={data.exchange} language="ru" author="guest" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    data.rows.push(row(1, 'Confirmed later'));
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(screen.getByText('Confirmed later')).toBeTruthy();
    view.rerender(<GuestConversation exchange={data.exchange} language="ru" author="guest" disabled />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const count = data.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(data.calls).toHaveLength(count);
    expect((screen.getByRole('textbox', { name: 'Сообщение' }) as HTMLTextAreaElement).disabled).toBe(true);
  });
  it('shows owner phase boundaries without filtering or duplicating the owner journal', async () => {
    const data = server([row(1, 'Private prep', 'owner'), row(2, 'Joined', 'system'), row(3, 'Shared'), row(4, 'Closed', 'system'), row(5, 'Private continuation', 'owner')]);
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={2} closedSeq={5} />);
    await screen.findByText('Private continuation');
    expect(screen.getByText('Shared conversation started')).toBeTruthy();
    expect(screen.getByText('Private conversation resumed')).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(5);
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" sharedSeq={2} closedSeq={5} />);
    expect(screen.queryByText('Private conversation resumed')).toBeNull();
  });

  it('recalls own prompts with arrow keys, restores draft and sends again with a new id', async () => {
    const data = server([row(1, 'Old guest text', 'guest'), row(2, 'Other author', 'owner')]);
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Old guest text');
    const input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('Old guest text');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]?.text).toBe('Old guest text');
    expect(sends(data.calls)[0]?.clientMsgId).not.toBe('server_1');
  });

  it('searches loaded history by keyboard and copies fenced code', async () => {
    const data = server([row(1, 'First'), row(2, '```js\nconst answer = 42;\n```')]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('First');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('const answer = 42;'));
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'f', ctrlKey: true });
    const find = screen.getByRole('searchbox', { name: 'Search loaded messages' });
    expect(document.activeElement).toBe(find);
    fireEvent.change(find, { target: { value: 'answer' } });
    expect(screen.queryByText('First')).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(1);
    fireEvent.keyDown(find, { key: 'Escape' });
    expect(screen.getByText('First')).toBeTruthy();
  });

  it('replays attachment bytes with their original ids after uncertain upload and reconnect', async () => {
    const data = server();
    const failed = vi.fn(async (message: GuestClientMessage) => {
      if (message.type === 'attachment.start') throw new Error('synthetic disconnect');
      return data.exchange(message);
    });
    const view = render(<GuestConversation exchange={failed} language="en" author="guest" draftAttachments={[
      { name: 'Context.txt', mime: 'text/plain', data: new TextEncoder().encode('synthetic bytes') },
    ]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    await screen.findByRole('button', { name: 'Retry' });
    const first = failed.mock.calls.map(([message]) => message).find(message => message.type === 'attachment.start');
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(data.calls.find(message => message.type === 'attachment.start')).toEqual(first);
    expect(sends(data.calls)[0]?.attachmentIds).toEqual([first && 'attachmentId' in first ? first.attachmentId : 'missing']);
  });

  it('rejects queue overload without losing the original retry id', async () => {
    const data = server();
    let reject = true;
    const exchange = async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (message.type === 'chat.send' && reject) {
        reject = false; data.calls.push(message);
        return { type: 'chat.rejected', clientMsgId: message.clientMsgId, code: 'queue_full', accepted: false, retry: 'same_clientMsgId' };
      }
      return data.exchange(message);
    };
    render(<GuestConversation exchange={exchange} language="en" author="guest" />);
    send('Queue full');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(2));
    expect(sends(data.calls)[1]).toEqual(sends(data.calls)[0]);
  });

  it('loads an owner archive while disabled and permits explicit attachment reads only', async () => {
    const data = server([{ ...row(1, 'Archive', 'owner'), attachmentIds: ['saved'] }]);
    await data.exchange({ type: 'attachment.start', attachmentId: 'saved', mime: 'text/plain', size: 3 });
    await data.exchange({ type: 'attachment.chunk', attachmentId: 'saved', index: 0, data: 'YWJj' });
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" disabled />);
    await screen.findByText('Archive');
    fireEvent.click(screen.getByRole('button', { name: 'Attachment saved' }));
    await screen.findByText('abc');
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    expect(sends(data.calls)).toHaveLength(0);
  });

  it('treats other guests as foreign: only own messages are recalled and sent again', async () => {
    const data = server([row(1, 'My text', 'guest'), { ...row(2, 'Their text', 'guest'), author: { kind: 'guest', name: 'Second guest' } }]);
    data.state.others.add('server_2');
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Their text');
    expect(data.calls.some(item => item.type === 'chat.history' && item.includeParticipant === true)).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Send again' })).toHaveLength(1);
    expect(screen.getByText('Their text').closest('article')?.className).toContain('mr-auto');
    expect(screen.getByText('My text').closest('article')?.className).toContain('ml-auto');
    const input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('My text');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('My text');
  });

  it('keeps the old behaviour when the Host rejects includeParticipant', async () => {
    const data = server([row(1, 'Old guest text', 'guest')]);
    data.state.legacy = true;
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Old guest text');
    // Only the unknown field is dropped: the agent state is still asked for.
    expect(data.calls.some(item => item.type === 'chat.history' && item.includeAgent === true && item.includeParticipant === undefined)).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Send again' })).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'ArrowUp' });
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('Old guest text');
  });

  it('recalls attachment references with a prompt and restores unsent draft attachments', async () => {
    const data = server([{ ...row(1, 'Saved files', 'guest'), attachmentIds: ['saved'] }]);
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={[
      { attachmentId: 'draft_file', name: 'Unsent.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ]} />);
    await screen.findByText('Saved files');
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.queryByText('Unsent.txt')).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove Attachment saved' })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByText('Unsent.txt')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]?.attachmentIds).toEqual(['saved']);
    expect(data.uploads.size).toBe(0);
  });

  it.each(['picker', 'paste', 'drop'])('attaches browser bytes from %s only after explicit Send', async source => {
    const data = server();
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    const file = new File(['abc'], 'Synthetic.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([97, 98, 99]).buffer });
    if (source === 'picker') fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    else if (source === 'paste') fireEvent.paste(screen.getByRole('textbox', { name: 'Message' }), { clipboardData: { files: [file] } });
    else fireEvent.drop(view.container.querySelector('section')!, { dataTransfer: { files: [file] } });
    await screen.findByRole('button', { name: 'Preview Synthetic.txt' });
    expect(data.uploads.size).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(data.uploads.size).toBe(1);
  });

  it('rejects unsupported files before reading bytes and preserves oversized text for editing', async () => {
    const data = server();
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    const file = new File(['abc'], 'Untrusted.html', { type: 'text/html' });
    const read = vi.fn();
    Object.defineProperty(file, 'arrayBuffer', { value: read });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    await screen.findByRole('alert');
    expect(read).not.toHaveBeenCalled();
    const text = '🙂'.repeat(5000);
    send(text);
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe(text);
    expect(sends(data.calls)).toHaveLength(0);
    expect(data.uploads.size).toBe(0);
  });

  it('loads the report screenshot by opaque id, uses a blob preview and revokes it on close', async () => {
    const createObjectURL = vi.fn(() => 'blob:synthetic-preview');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    const data = server([{ ...row(1, 'Report', 'guest'), attachmentIds: ['report', 'shot'] }]);
    await data.exchange({ type: 'attachment.start', attachmentId: 'shot', mime: 'image/png', size: 3 });
    await data.exchange({ type: 'attachment.chunk', attachmentId: 'shot', index: 0, data: 'YWJj' });
    const text = 'Context {{parley:screenshot}}';
    await data.exchange({ type: 'attachment.start', attachmentId: 'report', mime: 'text/plain', size: text.length, screenshotId: 'shot' });
    await data.exchange({ type: 'attachment.chunk', attachmentId: 'report', index: 0, data: btoa(text) });
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attachment report' }));
    const image = await screen.findByRole('img', { name: 'Attachment shot' });
    expect(image.getAttribute('src')).toBe('blob:synthetic-preview');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-preview');
  });

  it('does not continue writes on the old exchange when a connection changes mid upload', async () => {
    const data = server();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const old = vi.fn(async (message: GuestClientMessage) => {
      if (message.type === 'attachment.start') await gate;
      return data.exchange(message);
    });
    const view = render(<GuestConversation exchange={old} language="en" author="guest" draftAttachments={[
      { attachmentId: 'context', name: 'Context.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(old.mock.calls.some(([message]) => message.type === 'attachment.start')).toBe(true));
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await act(async () => release());
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(old.mock.calls.filter(([message]) => ['attachment.chunk', 'attachment.complete', 'chat.send'].includes(message.type))).toHaveLength(0);
  });

  it('quotes the selected fragment and removes the quote with Escape', async () => {
    const data = server([row(1, 'Quoted fragment and the rest')]);
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('Quoted fragment and the rest');
    const node = view.container.querySelector('article p')!.firstChild!;
    const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 6);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Reply' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.getByText('Quoted')).toBeTruthy();
    const input = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Remove quote' })).toBeNull();
    window.getSelection()!.removeAllRanges();
  });

  it('rejects more than sixteen draft attachments before uploading', async () => {
    const data = server();
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={Array.from({ length: 17 }, (_, index) => ({
      name: `Synthetic-${index}.txt`, mime: 'text/plain', data: new Uint8Array([65]),
    }))} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    expect(data.uploads.size).toBe(0);
    expect(sends(data.calls)).toHaveLength(0);
  });

});

describe('GuestConversation — recovery and live tail', () => {
  it('automatically catches up beyond the first page and polls only the tail and mutable pages', async () => {
    vi.useFakeTimers();
    const data = server(Array.from({ length: 250 }, (_, index) => row(index + 1, `History ${index + 1}`)));
    data.rows[100] = { ...data.rows[100]!, delivery: 'queued' };
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByText('History 250')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('History 250')).toBeTruthy();
    data.rows[100] = { ...data.rows[100]!, delivery: 'done' };
    data.rows.push(row(251, 'Live tail'));
    const before = data.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(screen.getByText('Live tail')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Done' }).querySelector('svg.lucide-check')).not.toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(251);
    expect(data.calls.slice(before).filter(item => item.type === 'chat.history').map(item => item.afterSeq)).toEqual([100, 250]);
    const settled = data.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(data.calls.slice(settled).filter(item => item.type === 'chat.history').map(item => item.afterSeq)).toEqual([251]);
  });

  it('refreshes the 101st message without Load more', async () => {
    const data = server(Array.from({ length: 100 }, (_, index) => row(index + 1, `History ${index + 1}`)));
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await screen.findByText('History 100');
    data.rows.push(row(101, 'New reply'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await screen.findByText('New reply');
    expect(screen.getAllByRole('article')).toHaveLength(101);
  });

  it('replays identical attachment ids and bytes only after confirmed owner recovery', async () => {
    const data = server();
    let loseAck = true;
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      const response = await data.exchange(message);
      if (message.type === 'attachment.chunk' && loseAck) { loseAck = false; throw new Error('synthetic lost ACK'); }
      return response;
    });
    const recoverTransport = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('still disconnected')).mockResolvedValue(undefined);
    // The owner replaces its exchange only after rechecking availability and phase.
    function Owner() {
      const [generation, setGeneration] = useState(0);
      const stableExchange = useMemo(() => (message: GuestClientMessage) => { void generation; return exchange(message); }, [generation]);
      return <GuestConversation exchange={stableExchange} language="en" author="owner" recoverTransport={async () => { await recoverTransport(); setGeneration(value => value + 1); }} draftAttachments={[
        { attachmentId: 'retry_file', name: 'Synthetic.txt', mime: 'text/plain', data: new Uint8Array([65, 66, 67]) },
      ]} />;
    }
    render(<Owner />);
    send('Recover once');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(recoverTransport).toHaveBeenCalledTimes(1));
    expect(data.calls.filter(item => item.type === 'attachment.start')).toHaveLength(1);
    expect(sends(data.calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    const starts = data.calls.filter(item => item.type === 'attachment.start');
    const chunks = data.calls.filter(item => item.type === 'attachment.chunk');
    expect(starts).toHaveLength(2); expect(starts[1]).toEqual(starts[0]);
    expect(chunks).toHaveLength(2); expect(chunks[1]).toEqual(chunks[0]);
    expect(sends(data.calls)[0]?.attachmentIds).toEqual(['retry_file']);
  });

  it.each([
    ['owner', null, null, 'Private conversation'],
    ['owner', 2, null, 'Shared conversation'],
    ['owner', 2, 5, 'Private conversation'],
    ['guest', undefined, undefined, 'Shared conversation'],
  ] as const)('labels the log for %s at boundaries %s/%s', async (author, sharedSeq, closedSeq, title) => {
    render(<GuestConversation exchange={server().exchange} language="en" author={author} sharedSeq={sharedSeq} closedSeq={closedSeq} />);
    expect(screen.getByRole('log', { name: title })).toBeTruthy();
  });
  it('keeps the uncertain upload guard until the exchange actually changes', async () => {
    const data = server();
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      const response = await data.exchange(message);
      if (message.type === 'attachment.start') throw new Error('synthetic lost ACK');
      return response;
    });
    render(<GuestConversation exchange={exchange} language="en" author="guest" draftAttachments={[
      { attachmentId: 'guarded', name: 'Guarded.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ]} />);
    send('Guarded retry');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Retry' });
    expect(data.calls.filter(item => item.type === 'attachment.start')).toHaveLength(1);
    expect(sends(data.calls)).toHaveLength(0);
  });

  it('ignores late history from the previous exchange without blocking the new exchange', async () => {
    let release!: (response: GuestServerMessage) => void;
    const oldExchange = vi.fn(() => new Promise<GuestServerMessage>(resolve => { release = resolve; }));
    const view = render(<GuestConversation exchange={oldExchange} language="en" author="guest" />);
    await waitFor(() => expect(oldExchange).toHaveBeenCalledTimes(1));
    const current = server([row(1, 'Current reply')]);
    view.rerender(<GuestConversation exchange={current.exchange} language="en" author="guest" />);
    await screen.findByText('Current reply');
    await act(async () => release({ type: 'chat.history', messages: [row(1, 'Obsolete reply')], nextSeq: 1, hasMore: false }));
    expect(screen.queryByText('Obsolete reply')).toBeNull();
    current.rows.push(row(2, 'Still current'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await screen.findByText('Still current');
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });

  it('polls visible pending delivery every 750ms and keeps idle and background at 2000ms', async () => {
    vi.useFakeTimers();
    const data = server([{ ...row(1, 'Pending reply'), delivery: 'queued' }]);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="guest" visible />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const histories = () => data.calls.filter(message => message.type === 'chat.history').length;
    expect(histories()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(749); });
    expect(histories()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(histories()).toBe(2); // The mutable page already includes the live tail.
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(histories()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(histories()).toBe(3);
    hidden.mockReturnValue(false);
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" visible={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(histories()).toBe(3);
    data.rows[0] = { ...data.rows[0]!, delivery: 'done' };
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(histories()).toBe(4);
    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="guest" visible />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(histories()).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(histories()).toBe(5);
  });

});

describe('GuestConversation — live reply preview', () => {
  const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  it.each(['owner', 'guest'] as const)('grows one agent bubble for %s and yields to the single edited final without actions or search hits', async author => {
    vi.useFakeTimers();
    const data = server([{ ...row(1, 'Shared question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'First part' };
    const view = render(<GuestConversation exchange={data.exchange} language="en" author={author} sharedSeq={1} />);
    await tick();
    const preview = view.container.querySelector('article[data-preview="true"]')!;
    expect(preview).toBeTruthy();
    expect(preview.getAttribute('data-author')).toBe('agent');
    expect(preview.textContent).toContain('First part');
    expect(preview.querySelector('svg.lucide-bot')).not.toBeNull();
    // Гость видит подпись и точки, окно владельца — прежний значок.
    expect(preview.querySelector('svg.lucide-loader-circle') !== null).toBe(author === 'owner');
    expect(preview.querySelector('[data-typing]') !== null).toBe(author === 'guest');
    expect(preview.textContent!.includes('Agent is working…')).toBe(author === 'guest');
    expect(within(preview as HTMLElement).queryByRole('button')).toBeNull();
    expect(data.calls.some(message => message.type === 'chat.history' && message.includePreview === true)).toBe(true);

    data.state.preview = { replyTo: 'server_1', text: 'First part\n\nSecond **part**' };
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Unsent draft' } });
    await tick(350);
    const grown = view.container.querySelector('article[data-preview="true"]')!;
    expect(grown).toBe(preview);
    expect(grown.textContent).toContain('Second part');
    expect(grown.querySelector('strong')?.textContent).toBe('part');
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('Unsent draft');

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'f', ctrlKey: true });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Second' } });
    expect(screen.queryByRole('article')).toBeNull();
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });

    data.state.preview = undefined;
    data.rows[0] = { ...data.rows[0]!, delivery: 'done' };
    data.rows.push({ ...row(2, 'First part\n\nSecond edited part', 'agent'), replyTo: 'server_1' });
    await tick(350);
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByText('Second edited part')).toBeTruthy();
    expect(screen.queryByText('Second part')).toBeNull();
  });

  it.each([
    ['unbound replyTo', { replyTo: 'missing', text: 'Partial' }, 'submitted', false],
    ['queued delivery', { replyTo: 'server_1', text: 'Partial' }, 'queued', false],
    ['sending delivery', { replyTo: 'server_1', text: 'Partial' }, 'sending', false],
    ['completed delivery', { replyTo: 'server_1', text: 'Partial' }, 'done', false],
    ['cancelled delivery', { replyTo: 'server_1', text: 'Partial' }, 'cancelled', false],
    ['refused delivery', { replyTo: 'server_1', text: 'Partial' }, 'refused', false],
    ['final already present', { replyTo: 'server_1', text: 'Partial' }, 'submitted', true],
  ] as const)('hides a preview with %s', async (_name, preview, delivery, withFinal) => {
    const data = server([{ ...row(1, 'Question', 'guest'), delivery }, ...(withFinal ? [row(2, 'Confirmed', 'agent')] : [])]);
    data.state.preview = preview;
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} />);
    await screen.findByText('Question');
    await waitFor(() => expect(data.calls.some(message => message.type === 'chat.history' && message.includePreview === true)).toBe(true));
    expect(document.querySelector('article[data-preview="true"]')).toBeNull();
    expect(screen.queryByText('Partial')).toBeNull();
  });

  it('keeps the queued second turn B preview when the final for A arrives with replyTo A after B', async () => {
    const data = server([
      { ...row(1, 'Turn A', 'owner'), delivery: 'done' },
      { ...row(2, 'Turn B', 'guest'), delivery: 'submitted' },
      { ...row(3, 'Final A', 'agent'), replyTo: 'server_1' },
    ]);
    data.state.preview = { replyTo: 'server_2', text: 'Streaming B' };
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} />);
    await screen.findByText('Streaming B');
    expect(view.container.querySelector('article[data-preview="true"]')).toBeTruthy();

    data.rows[2] = { ...row(3, 'Legacy final A', 'agent') };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await waitFor(() => expect(view.container.querySelector('article[data-preview="true"]')).toBeNull());
  });

  it('hides an owner preview bound to a preparation message before sharedSeq', async () => {
    const data = server([{ ...row(1, 'Preparation', 'owner'), delivery: 'submitted' }, row(2, 'Joined', 'system')]);
    data.state.preview = { replyTo: 'server_1', text: 'Must stay hidden' };
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={2} />);
    await screen.findByText('Preparation');
    await waitFor(() => expect(data.calls.some(message => message.type === 'chat.history' && message.includePreview === true)).toBe(true));
    expect(screen.queryByText('Must stay hidden')).toBeNull();
  });

  it('hides preview in private owner phases and while older pages remain', async () => {
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'Private or paged' };
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={null} closedSeq={null} />);
    await screen.findByText('Question');
    expect(data.calls.every(message => message.type !== 'chat.history' || message.includePreview === undefined)).toBe(true);
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();

    const paged = server(Array.from({ length: 101 }, (_, index) => index === 99 ? { ...row(index + 1, 'Page question', 'guest'), delivery: 'submitted' } : row(index + 1, `Old ${index + 1}`)));
    paged.state.preview = { replyTo: 'server_100', text: 'Should wait for tail' };
    const pagedView = render(<GuestConversation exchange={paged.exchange} language="en" author="owner" sharedSeq={1} />);
    await screen.findAllByText('Old 1');
    await waitFor(() => expect(paged.calls.filter(message => message.type === 'chat.history').length).toBeGreaterThan(1));
    expect(pagedView.container.querySelector('article[data-preview="true"]')).toBeNull();
  });

  it('clears preview on poll error, disable, and exchange replacement', async () => {
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'Working on it' };
    let offline = false;
    const flaky = vi.fn(async (message: GuestClientMessage) => {
      if (offline && message.type === 'chat.history') throw new Error('synthetic disconnect');
      return data.exchange(message);
    });
    const view = render(<GuestConversation exchange={flaky} language="en" author="guest" />);
    await screen.findByText('Working on it');
    offline = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await screen.findByRole('alert');
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();

    offline = false;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await screen.findByText('Working on it');
    view.rerender(<GuestConversation exchange={flaky} language="en" author="guest" disabled />);
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();

    view.rerender(<GuestConversation exchange={flaky} language="en" author="guest" />);
    await screen.findByText('Working on it');
    const replacement = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    view.rerender(<GuestConversation exchange={replacement.exchange} language="en" author="guest" />);
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();
  });

  it.each(['bad_request', 'unsupported_version'] as const)('falls back to legacy history when the server rejects includePreview with %s', async code => {
    const data = server([{ ...row(1, 'Legacy question', 'owner'), delivery: 'submitted' }]);
    let rejected = 0;
    const legacyExchange = vi.fn(async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history' && message.includePreview) { rejected++; return { type: 'guest.error', code }; }
      return data.exchange(message);
    });
    vi.useFakeTimers();
    render(<GuestConversation exchange={legacyExchange} language="en" author="guest" />);
    await tick();
    expect(screen.getByText('Legacy question')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    // Fallback goes step by step: without includeActivity, then includeParticipant, then every extra; then never again.
    expect(rejected).toBe(3);
    await tick(2100);
    expect(rejected).toBe(3);
    const polls = legacyExchange.mock.calls.map(([message]) => message).filter(message => message.type === 'chat.history');
    expect(polls.slice(4).every(message => message.includePreview === undefined)).toBe(true);
  });

  it.each(['revoked', 'expired', 'unavailable'] as const)('does not retry or hide %s from the server behind a legacy fallback', async code => {
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    const rejected = vi.fn(async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') return { type: 'guest.error', code };
      return data.exchange(message);
    });
    render(<GuestConversation exchange={rejected} language="en" author="guest" />);
    await screen.findByRole('alert');
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Could not complete the request. Check the connection and retry.')).toBeTruthy();
  });

  it.each(['disabled', 'phase', 'exchange'] as const)('ignores a deferred preview from before %s changed mid-flight', async change => {
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'Stale in-flight preview' };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let hold = true;
    const gated = vi.fn(async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history' && hold) await gate;
      return data.exchange(message);
    });
    const view = render(<GuestConversation exchange={gated} language="en" author="owner" sharedSeq={1} />);
    await waitFor(() => expect(gated).toHaveBeenCalledTimes(1));
    hold = false;
    const replacement = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    if (change === 'disabled') view.rerender(<GuestConversation exchange={gated} language="en" author="owner" sharedSeq={1} disabled />);
    else if (change === 'phase') view.rerender(<GuestConversation exchange={gated} language="en" author="owner" sharedSeq={null} closedSeq={null} />);
    else view.rerender(<GuestConversation exchange={replacement.exchange} language="en" author="owner" sharedSeq={1} />);
    await act(async () => { release(); await gate; });
    await screen.findByText('Question');
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();
    if (change !== 'exchange') {
      data.state.preview = undefined;
      view.rerender(<GuestConversation exchange={gated} language="en" author="owner" sharedSeq={1} />);
      fireEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
      await waitFor(() => expect(gated.mock.calls.length).toBeGreaterThan(2));
    }
    expect(view.container.querySelector('article[data-preview="true"]')).toBeNull();
    expect(screen.queryByText('Stale in-flight preview')).toBeNull();
  });

  it('polls an active visible preview at 350ms without speeding up background or hidden panels', async () => {
    vi.useFakeTimers();
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'Streaming' };
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const view = render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} visible />);
    await tick();
    const histories = () => data.calls.filter(message => message.type === 'chat.history').length;
    expect(histories()).toBe(1);
    await tick(349);
    expect(histories()).toBe(1);
    await tick(1);
    expect(histories()).toBe(2);

    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    await tick(349);
    expect(histories()).toBe(2);
    await tick(2000);
    expect(histories()).toBe(3);
    hidden.mockReturnValue(false);

    view.rerender(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} visible={false} />);
    await tick(1999);
    expect(histories()).toBe(3);
    await tick(1);
    expect(histories()).toBe(4);
  });

  it('scrolls only when content actually changes for a reader at the bottom', async () => {
    vi.useFakeTimers();
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.preview = { replyTo: 'server_1', text: 'Chunk 1' };
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await tick();
    const feed = screen.getByRole('log');
    let scrollWrites = 0;
    let top = 0;
    Object.defineProperty(feed, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(feed, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(feed, 'scrollTop', { configurable: true, get: () => top, set: value => { top = value; scrollWrites++; } });
    data.state.preview = { replyTo: 'server_1', text: 'Chunk 1 and 2' };
    await tick(350);
    expect(scrollWrites).toBe(1);
    await tick(350);
    expect(scrollWrites).toBe(1);

    top = 100;
    fireEvent.scroll(feed);
    data.state.preview = { replyTo: 'server_1', text: 'Chunk 1, 2 and 3' };
    await tick(350);
    expect(screen.getByText(/Chunk 1, 2 and 3/)).toBeTruthy();
    expect(scrollWrites).toBe(1);
    expect(top).toBe(100);
  });
});

describe('GuestConversation — журнал владельца (G32b)', () => {
  it('отдаёт уже загруженные строки и завершение чтения через onHistory без второго запроса', async () => {
    const data = server([
      { ...row(1, 'Short', 'owner'), author: { kind: 'owner', name: 'Synthetic owner' }, delivery: 'done' },
      { ...row(2, 'Half answer'), delivery: 'interrupted' },
    ]);
    const onHistory = vi.fn();
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} onHistory={onHistory} />);
    await screen.findByText('Short');
    await waitFor(() => expect(onHistory).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'server_1' }), expect.objectContaining({ id: 'server_2', delivery: 'interrupted' })], false));
    expect(data.calls.filter(item => item.type === 'chat.history')).toHaveLength(1);
  });
});

describe('GuestConversation — guest feedback (G55)', () => {
  const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const bubble = () => document.querySelector('article[data-preview="true"]');
  const own = (delivery: NonNullable<GuestChatMessage['delivery']>) => ({ ...row(1, 'Question', 'guest'), delivery });

  it.each([
    ['queued', 'ready', 'Отправлено', 'Sent'],
    ['queued', 'working', 'В очереди', 'Queued'],
    ['sending', 'working', 'У агента', 'With the agent'],
    ['submitted', 'working', 'У агента', 'With the agent'],
    ['done', 'ready', 'Ответ готов', 'Reply ready'],
    ['cancelled', 'ready', 'Отменено', 'Cancelled'],
    ['interrupted', 'ready', 'Прервано', 'Interrupted'],
    ['unknown', 'ready', 'Доставка неизвестна', 'Delivery unknown'],
    ['refused', 'ready', 'Отклонено', 'Refused'],
  ] as const)('labels the guest own %s message while the agent is %s', async (delivery, agent, ru, en) => {
    for (const [language, label] of [['ru', ru], ['en', en]] as const) {
      const data = server([own(delivery)]);
      data.state.agent = agent;
      render(<GuestConversation exchange={data.exchange} language={language} author="guest" />);
      const status = await within(await screen.findByRole('article', { busy: false })).findByRole('status');
      expect(status.textContent).toBe(label);
      expect(status.querySelector('svg')).not.toBeNull();
      cleanup();
    }
  });

  it('keeps one agent bubble from the first wait to the reply and drops it after done', async () => {
    vi.useFakeTimers();
    const data = server([own('submitted')]);
    data.state.agent = 'working';
    render(<GuestConversation exchange={data.exchange} language="ru" author="guest" />);
    await tick();
    const waiting = bubble()!;
    expect(waiting.textContent).toBe('Агент работает…');
    expect(waiting.querySelectorAll('[data-typing] > span.motion-reduce\\:animate-none')).toHaveLength(3);

    data.state.preview = { replyTo: 'server_1', text: 'Partial' };
    await tick(750);
    expect(bubble()).toBe(waiting);
    expect(waiting.textContent).toContain('Partial');

    data.state.preview = undefined;
    data.state.agent = 'ready';
    data.rows[0] = own('done');
    data.rows.push({ ...row(2, 'Final answer'), replyTo: 'server_1' });
    await tick(350);
    expect(bubble()).toBeNull();
    expect(screen.getByText('Ответ готов')).toBeTruthy();
  });

  it('shows the bubble for another turn of the agent and polls it quickly', async () => {
    vi.useFakeTimers();
    const data = server([own('done')]);
    data.state.agent = 'working';
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" />);
    await tick();
    expect(bubble()?.textContent).toBe('Agent is working…');
    const calls = data.calls.length;
    data.state.agent = 'ready';
    await tick(750);
    expect(data.calls.length).toBe(calls + 1);
    expect(bubble()).toBeNull();
  });

  it('goes from sending to sent and waits for the agent before the message reaches history', async () => {
    const data = server();
    let release = (): void => {};
    let accepted = false;
    const exchange = async (message: GuestClientMessage): Promise<GuestServerMessage> => {
      if (message.type === 'chat.history') return { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false };
      if (message.type !== 'chat.send') return data.exchange(message);
      await new Promise<void>(resolve => { release = resolve; });
      accepted = true;
      return { type: 'chat.ack', clientMsgId: message.clientMsgId, id: 'accepted_1', seq: 1, delivery: 'queued' };
    };
    render(<GuestConversation exchange={exchange} language="en" author="guest" />);
    send('Question');
    expect((await screen.findByRole('status')).textContent).toBe('Sending');
    expect(bubble()).toBeNull();
    await act(async () => { release(); });
    expect(accepted).toBe(true);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Sent'));
    expect(bubble()?.textContent).toBe('Agent is working…');
  });

  it('says only that a stopped agent is unavailable', async () => {
    const data = server([own('queued')]);
    data.state.agent = 'stopped';
    render(<GuestConversation exchange={data.exchange} language="ru" author="guest" />);
    await screen.findByText('Агент сейчас недоступен');
    expect(screen.getByText('Отправлено')).toBeTruthy();
    expect(bubble()).toBeNull();
  });

  it('leaves the owner window as before and does not ask for the agent state', async () => {
    const data = server([{ ...row(1, 'Question', 'owner'), delivery: 'submitted' }]);
    data.state.agent = 'working';
    render(<GuestConversation exchange={data.exchange} language="en" author="owner" sharedSeq={1} />);
    await screen.findByText('Question');
    expect(screen.getByRole('status').textContent).toBe('Submitted');
    expect(bubble()).toBeNull();
    expect(data.calls.some(message => message.type === 'chat.history' && message.includeAgent === true)).toBe(false);
  });
});

describe('GuestConversation — agent activity', () => {
  type Round = NonNullable<Extract<GuestServerMessage, { type: 'chat.history' }>['activity']>[number];
  const ask: GuestChatMessage = { ...row(1, 'Question', 'guest'), author: { kind: 'guest', name: 'Visitor' }, delivery: 'done' };
  const round = (working: boolean, ...steps: [string, Round['steps'][number]['status']][]): Round =>
    ({ replyTo: ask.id, working, steps: steps.map(([name, status]) => ({ name, status })) });
  /** A Host that tells the activity of the messages of each page, or refuses the field like an older one. */
  function host(messages: GuestChatMessage[] = [ask]) {
    const data = server(messages);
    const told = { round: undefined as Round | undefined, legacy: false };
    const base = data.exchange.getMockImplementation()!;
    data.exchange.mockImplementation(async message => {
      if (message.type === 'chat.history' && told.legacy && message.includeActivity) { data.calls.push(message); return { type: 'guest.error', code: 'bad_request' }; }
      const response = await base(message);
      if (response.type !== 'chat.history' || message.type !== 'chat.history' || !message.includeActivity) return response;
      return { ...response, activity: told.round && response.messages.some(item => item.id === told.round!.replyTo) ? [told.round] : [] };
    });
    return { ...data, told };
  }
  const mount = (data: ReturnType<typeof host>, language: 'ru' | 'en' = 'en', author: 'owner' | 'guest' = 'guest') =>
    render(<GuestConversation exchange={data.exchange} language={language} author={author} />);
  const activityRow = () => screen.findByRole('group', { name: 'Agent activity' });
  const steps = (group: HTMLElement) => [...group.querySelectorAll('[data-step]')].map(node => `${node.textContent} ${node.getAttribute('data-step')}`);
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const reads = (data: ReturnType<typeof host>) => data.calls.filter(item => item.type === 'chat.history' && item.afterSeq === 0).length;

  it('shows the steps between the question and the reply, in order and unmerged, as plain text', async () => {
    const data = host([ask, row(2, 'Answer')]);
    data.told.round = { ...round(false, ['Bash', 'done'], ['Bash', 'done'], ['**Parley**', 'failed'], ['Read', 'running']), skipped: 3 };
    mount(data);
    const group = await activityRow();
    expect(steps(group)).toEqual(['Bash done', 'Bash done', '**Parley**, failed failed', 'Read, no result noResult']);
    expect(group.textContent).toMatch(/^3 more/);
    expect(group.getAttribute('aria-live')).toBe('off');
    expect(group.textContent).not.toContain('Thinking');
    expect(screen.getByText('Question').closest('article')!.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group.compareDocumentPosition(screen.getByText('Answer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says Thinking while a live round has no running step, and drops the older waiting line', async () => {
    vi.useFakeTimers();
    const data = host([{ ...ask, delivery: 'submitted' }]);
    data.state.agent = 'working';
    data.told.round = round(true, ['Bash', 'done']);
    mount(data, 'ru');
    await tick(0);
    const group = screen.getByRole('group', { name: 'Действия агента' });
    expect(group.textContent).toBe('BashДумает');
    expect(screen.queryByText('Агент работает…')).toBeNull();
    data.told.round = round(true, ['Bash', 'done'], ['Read', 'running']);
    await tick(750);
    expect(steps(group)).toEqual(['Bash done', 'Read, выполняется running']);
    expect(group.textContent).not.toContain('Думает');
    // The preview of the reply keeps its text without repeating that the agent works.
    data.state.preview = { replyTo: ask.id, text: 'Partial' };
    await tick(750);
    expect(screen.getByText('Partial')).toBeTruthy();
    expect(screen.queryByText('Агент работает…')).toBeNull();
    // A stopped agent works on nothing.
    data.state.agent = 'stopped';
    await tick(750);
    expect(steps(group)).toEqual(['Bash done', 'Read, без результата noResult']);
  });

  it('gives up only includeActivity on an older Host and keeps the waiting line', async () => {
    const data = host([{ ...ask, delivery: 'submitted' }]);
    data.told.legacy = true;
    mount(data);
    expect(await screen.findByText('Agent is working…')).toBeTruthy();
    expect(data.calls.at(-1)).toMatchObject({ includeAgent: true, includeParticipant: true });
    expect(data.calls.at(-1)).not.toHaveProperty('includeActivity');
    expect(screen.queryByRole('group', { name: 'Agent activity' })).toBeNull();
  });

  it('keeps reading a done message until its last step settles', async () => {
    vi.useFakeTimers();
    const data = host();
    data.told.round = round(false, ['Bash', 'running']);
    mount(data);
    await tick(2000);
    data.told.round = round(false, ['Bash', 'done']);
    await tick(2000);
    expect(steps(screen.getByRole('group', { name: 'Agent activity' }))).toEqual(['Bash done']);
    const settled = reads(data);
    await tick(10_000);
    expect(reads(data)).toBe(settled);
  });

  it('stops reading a closed round whose step never ends', async () => {
    vi.useFakeTimers();
    const data = host();
    data.told.round = round(false, ['Bash', 'running']);
    mount(data);
    await tick(30_000);
    const after = reads(data);
    expect(after).toBeGreaterThan(1);
    expect(after).toBeLessThanOrEqual(6);
    expect(steps(screen.getByRole('group', { name: 'Agent activity' }))).toEqual(['Bash, no result noResult']);
  });

  it('keeps reading a live round after delivery is done, and settles it when the Host stops telling it', async () => {
    vi.useFakeTimers();
    const data = host();
    data.told.round = round(true, ['Bash', 'done']);
    mount(data);
    await tick(20_000);
    expect(reads(data)).toBeGreaterThan(7);
    data.told.round = undefined;
    await tick(2000);
    expect(steps(screen.getByRole('group', { name: 'Agent activity' }))).toEqual(['Bash done']);
    expect(screen.queryByText('Thinking')).toBeNull();
    const settled = reads(data);
    await tick(10_000);
    expect(reads(data)).toBe(settled);
  });

  it('shows a finished round after a reload, and the owner window asks for none', async () => {
    const data = host([ask, row(2, 'Answer')]);
    data.told.round = round(false, ['Bash', 'done']);
    mount(data);
    expect(steps(await activityRow())).toEqual(['Bash done']);
    cleanup();
    mount(data);
    expect(steps(await activityRow())).toEqual(['Bash done']);
    cleanup(); data.calls.length = 0;
    mount(data, 'en', 'owner');
    await screen.findByText('Answer');
    expect(screen.queryByRole('group', { name: 'Agent activity' })).toBeNull();
    expect(data.calls.some(item => item.type === 'chat.history' && item.includeActivity)).toBe(false);
  });
});
