import { describe, expect, it } from 'vitest';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, GUEST_PAYLOAD_MAX_BYTES, type GuestClientMessage, type GuestServerMessage } from '@parley/protocol/remote';
import { createGuestAttachments, type GuestAttachmentExchange } from '../src/guest-attachments.js';

const ack = (attachmentId: string, index: number): GuestServerMessage => ({ type: 'attachment.ack', attachmentId, index });
const upload = { attachmentId: 'opaque1', mime: 'image/png' as const, data: new Uint8Array(GUEST_CHUNK_MAX_BYTES + 1).fill(7) };

function receiver() {
  const messages: GuestClientMessage[] = [];
  const exchange: GuestAttachmentExchange = async message => {
    messages.push(message);
    if (message.type === 'attachment.chunk') return ack(message.attachmentId, message.index + 1);
    if (message.type === 'attachment.complete') return ack(message.attachmentId, Math.ceil(upload.data.length / GUEST_CHUNK_MAX_BYTES));
    return ack('attachmentId' in message ? message.attachmentId : '', 0);
  };
  return { messages, exchange };
}

describe('guest attachment client', () => {
  it('uploads more than one frame with bounded parts and a confirmed completion', async () => {
    const server = receiver();
    await expect(createGuestAttachments(server.exchange).upload(upload)).resolves.toBe(upload.attachmentId);
    expect(server.messages.map(message => message.type)).toEqual(['attachment.start', 'attachment.chunk', 'attachment.chunk', 'attachment.complete']);
    expect(server.messages[0]).toEqual({ type: 'attachment.start', attachmentId: 'opaque1', mime: 'image/png', size: upload.data.length });
    for (const message of server.messages) expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
    expect(server.messages[2]).toMatchObject({ index: 1, data: 'Bw==' });
  });

  it('serializes whole operations through the injected exchange', async () => {
    const server = receiver();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const client = createGuestAttachments(async message => { await gate; return server.exchange(message); });
    const first = client.upload(upload);
    const second = client.cancel('opaque2');
    release();
    await Promise.all([first, second]);
    expect(server.messages.at(-1)).toEqual({ type: 'attachment.cancel', attachmentId: 'opaque2' });
  });

  it.each([0, 1, 2, 3])('stops on a foreign or incorrect acknowledgement at step %s', async step => {
    const server = receiver();
    let count = 0;
    const client = createGuestAttachments(async message => count++ === step ? ack('foreign', 99) : server.exchange(message));
    await expect(client.upload(upload)).rejects.toThrow();
    expect(count).toBe(step + 1);
  });

  it.each([0, 1, 2, 3])('rejects the wrong next index at step %s', async step => {
    const server = receiver();
    let count = 0;
    const client = createGuestAttachments(async message => count++ === step ? ack(upload.attachmentId, 99) : server.exchange(message));
    await expect(client.upload(upload)).rejects.toThrow();
    expect(count).toBe(step + 1);
  });

  it('does not retry a lost ACK or reuse an uncertain exchange; reconnect can replay the same id', async () => {
    const server = receiver();
    let calls = 0;
    const client = createGuestAttachments(async message => {
      await server.exchange(message);
      if (++calls === 2) throw new Error('lost ACK');
      return ack(upload.attachmentId, 0);
    });
    await expect(client.upload(upload)).rejects.toThrow('lost ACK');
    await expect(client.cancel(upload.attachmentId)).rejects.toThrow();
    expect(calls).toBe(2);
    await expect(createGuestAttachments(server.exchange).upload(upload)).resolves.toBe(upload.attachmentId);
    expect(server.messages.filter(message => message.type === 'attachment.start')).toHaveLength(2);
  });

  it('propagates content conflicts and server errors without completing', async () => {
    const messages: GuestClientMessage[] = [];
    const client = createGuestAttachments(async message => {
      messages.push(message);
      return message.type === 'attachment.chunk' ? { type: 'guest.error', code: 'bad_request' } : ack(upload.attachmentId, 0);
    });
    await expect(client.upload(upload)).rejects.toThrow('bad_request');
    expect(messages.map(message => message.type)).toEqual(['attachment.start', 'attachment.chunk']);
  });

  it('replays the same id and bytes, and refuses a conflicting replay before completion', async () => {
    const parts = new Map<number, string>();
    let completions = 0;
    const exchange: GuestAttachmentExchange = async message => {
      if (message.type === 'attachment.start') return ack(message.attachmentId, 0);
      if (message.type === 'attachment.chunk') {
        const previous = parts.get(message.index);
        if (previous !== undefined && previous !== message.data) return { type: 'guest.error', code: 'bad_request' };
        parts.set(message.index, message.data);
        return ack(message.attachmentId, message.index + 1);
      }
      if (message.type === 'attachment.complete') { completions++; return ack(message.attachmentId, parts.size); }
      throw new Error('unexpected request');
    };
    const client = createGuestAttachments(exchange);
    await client.upload(upload);
    await client.upload(upload);
    expect(parts.size).toBe(2);
    expect(completions).toBe(2);
    await expect(client.upload({ ...upload, data: new Uint8Array(upload.data.length).fill(8) })).rejects.toThrow('bad_request');
    expect(completions).toBe(2);
  });

  it('snapshots bytes before waiting for upload acknowledgements', async () => {
    const original = new Uint8Array(upload.data);
    const server = receiver();
    const client = createGuestAttachments(async message => {
      if (message.type === 'attachment.start') original.fill(9);
      return server.exchange(message);
    });
    await client.upload({ ...upload, data: original });
    expect(server.messages[2]).toMatchObject({ data: 'Bw==' });
  });

  it.each([
    { ...upload, attachmentId: '../path' },
    { ...upload, mime: 'application/octet-stream' },
    { ...upload, data: new Uint8Array() },
    { ...upload, data: new Uint8Array(GUEST_ATTACHMENT_MAX_BYTES + 1) },
    { ...upload, screenshotId: 'png1' },
    { attachmentId: 'md1', mime: 'text/plain', data: new TextEncoder().encode('No slot'), screenshotId: 'png1' },
  ])('rejects invalid upload metadata before sending', async value => {
    const server = receiver();
    await expect(createGuestAttachments(server.exchange).upload(value as never)).rejects.toThrow();
    expect(server.messages).toEqual([]);
  });

  it('uploads Markdown using an opaque PNG reference and the screenshot slot', async () => {
    const server = receiver();
    const data = new TextEncoder().encode('Context {{parley:screenshot}}');
    const client = createGuestAttachments(async message => message.type === 'attachment.complete' ? ack('md1', 1) : server.exchange(message));
    await client.upload({ attachmentId: 'md1', mime: 'text/plain', data, screenshotId: 'png1' });
    expect(server.messages[0]).toEqual({ type: 'attachment.start', attachmentId: 'md1', mime: 'text/plain', size: data.length, screenshotId: 'png1' });
  });

  it('requires a matching cancellation ACK at index zero', async () => {
    await expect(createGuestAttachments(async () => ack('opaque1', 0)).cancel('opaque1')).resolves.toBeUndefined();
    await expect(createGuestAttachments(async () => ack('opaque1', 1)).cancel('opaque1')).rejects.toThrow();
  });

  it('retrieves successive bounded chunks until the declared size is reached', async () => {
    const requests: GuestClientMessage[] = [];
    const client = createGuestAttachments(async message => {
      requests.push(message);
      const index = 'index' in message ? message.index : 0;
      return { type: 'attachment.chunk', attachmentId: 'opaque1', index, mime: 'text/plain', size: 4, data: index === 0 ? 'YWJj' : 'ZA==' };
    });
    expect(await client.get('opaque1')).toEqual({ attachmentId: 'opaque1', mime: 'text/plain', data: new TextEncoder().encode('abcd') });
    expect(requests).toEqual([0, 1].map(index => ({ type: 'attachment.get', attachmentId: 'opaque1', index })));
  });

  it('preserves independent screenshot references for two downloaded PNG and Markdown pairs', async () => {
    const files = new Map<string, { mime: 'image/png' | 'text/plain'; data: Uint8Array; screenshotId?: string }>();
    for (const suffix of ['1', '2']) {
      files.set(`png${suffix}`, { mime: 'image/png', data: new Uint8Array([137, 80, 78, 71, Number(suffix)]) });
      files.set(`md${suffix}`, { mime: 'text/plain', data: new TextEncoder().encode(`Context ${suffix} {{parley:screenshot}}`), screenshotId: `png${suffix}` });
    }
    const client = createGuestAttachments(async message => {
      if (message.type !== 'attachment.get') throw new Error('unexpected request');
      const file = files.get(message.attachmentId)!;
      const index = message.index ?? 0;
      return { type: 'attachment.chunk', attachmentId: message.attachmentId, index, mime: file.mime, size: file.data.length,
        data: Buffer.from(file.data.subarray(index * 3, index * 3 + 3)).toString('base64'),
        ...(file.screenshotId === undefined ? {} : { screenshotId: file.screenshotId }) };
    });
    for (const [attachmentId, file] of files) {
      expect(await client.get(attachmentId)).toEqual({ attachmentId, ...file });
    }
  });

  it.each([
    ['png1', 'png2'], ['png1', undefined], [undefined, 'png1'],
  ])('rejects a screenshot reference changing from %s to %s mid-download', async (first, second) => {
    let count = 0;
    const client = createGuestAttachments(async () => {
      const index = count++;
      const screenshotId = index === 0 ? first : second;
      return { type: 'attachment.chunk', attachmentId: 'md1', index, mime: 'text/plain', size: 5, data: index < 2 ? 'YWI=' : 'Yw==',
        ...(screenshotId === undefined ? {} : { screenshotId }) };
    });
    await expect(client.get('md1')).rejects.toThrow('guest attachment response mismatch');
    await expect(client.cancel('md1')).rejects.toThrow('requires reconnect');
    expect(count).toBe(2);
  });

  it.each([
    { attachmentId: 'foreign' }, { index: 1 }, { mime: 'image/gif' }, { size: 0 },
    { size: GUEST_ATTACHMENT_MAX_BYTES + 1 }, { data: '' }, { data: 'YQ=' }, { data: 'YR==' }, { size: 1 },
    { path: '/synthetic/private' }, { type: 'attachment.ack' },
  ])('rejects invalid or unrelated retrieval responses', async patch => {
    const client = createGuestAttachments(async () => ({ type: 'attachment.chunk', attachmentId: 'opaque1', index: 0, mime: 'text/plain', size: 3, data: 'YWJj', ...patch }) as never);
    await expect(client.get('opaque1')).rejects.toThrow();
  });

  it.each([{ mime: 'image/png' }, { size: 5 }, { index: 0 }, { data: 'YWJj' }])('rejects changed metadata or overflow mid-retrieval', async patch => {
    let count = 0;
    const client = createGuestAttachments(async () => ({ type: 'attachment.chunk', attachmentId: 'opaque1', index: count++, mime: 'text/plain', size: 4, data: 'YWJj', ...(count > 1 ? patch : {}) }) as never);
    await expect(client.get('opaque1')).rejects.toThrow();
    expect(count).toBe(2);
  });
});
