import { useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  const exchange = vi.fn(async (message: GuestClientMessage): Promise<GuestServerMessage> => {
    calls.push(message);
    if (message.type === 'chat.history') {
      const messages = rows.filter(item => item.seq > message.afterSeq).slice(0, message.limit);
      const nextSeq = messages.at(-1)?.seq ?? message.afterSeq;
      return { type: 'chat.history', messages, nextSeq, hasMore: rows.some(item => item.seq > nextSeq) };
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
  return { exchange, rows, calls, uploads };
}
function send(text: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
}
const sends = (calls: GuestClientMessage[]) => calls.filter((item): item is Extract<GuestClientMessage, { type: 'chat.send' }> => item.type === 'chat.send');

describe('GuestConversation — portable common journal', () => {
  it('rejects a browser draft that became stale before submit and keeps ordinary files', async () => {
    const data = server(); let current = true;
    const attachments = [
      { attachmentId: 'browser_report', name: 'Browser.md', mime: 'text/plain', data: new TextEncoder().encode('Synthetic context'), isCurrent: () => current },
      { attachmentId: 'ordinary_file', name: 'Notes.txt', mime: 'text/plain', data: new Uint8Array([65]) },
    ];
    render(<GuestConversation exchange={data.exchange} language="en" author="guest" draftAttachments={attachments} />);
    await screen.findByRole('button', { name: 'Remove Browser.md' }); current = false;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Browser material is out of date. Remove it or select it again.');
    expect(data.uploads.size).toBe(0); expect(sends(data.calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Browser.md' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]?.attachmentIds).toEqual(['ordinary_file']);
  });
  it('rechecks browser validity before each chunk and chat publication', async () => {
    const data = server(); let current = true;
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      const response = await data.exchange(message);
      if (message.type === 'attachment.start') current = false;
      return response;
    });
    render(<GuestConversation exchange={exchange} language="en" author="guest" draftAttachments={[
      { attachmentId: 'browser_report', name: 'Browser.md', mime: 'text/plain', data: new Uint8Array([65]), isCurrent: () => current },
    ]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    await screen.findByText('Browser material is out of date. Remove it or select it again.');
    expect(data.calls.filter(message => ['attachment.chunk', 'attachment.complete', 'chat.send'].includes(message.type))).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove queued message' }));
    send('Ordinary message after stale material');
    await waitFor(() => expect(sends(data.calls)).toHaveLength(1));
    expect(sends(data.calls)[0]?.attachmentIds).toEqual([]);
    expect(data.calls.filter(message => message.type === 'attachment.start')).toHaveLength(1);
  });
  it('blocks publication when browser material expires after its upload completed', async () => {
    const data = server(); let current = true;
    const exchange = vi.fn(async (message: GuestClientMessage) => {
      const response = await data.exchange(message);
      if (message.type === 'attachment.complete') current = false;
      return response;
    });
    render(<GuestConversation exchange={exchange} language="en" author="guest" draftAttachments={[
      { attachmentId: 'browser_report', name: 'Browser.md', mime: 'text/plain', data: new Uint8Array([65]), isCurrent: () => current },
    ]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    await screen.findByRole('button', { name: 'Remove queued message' });
    expect(data.calls.some(message => message.type === 'attachment.complete')).toBe(true);
    expect(sends(data.calls)).toHaveLength(0);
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
    await screen.findByText('Done');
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
    expect(screen.getByText('Done')).toBeTruthy();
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
