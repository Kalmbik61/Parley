import {
  b64urlDecode, b64urlEncode, GUEST_CHUNK_MAX_BYTES,
  guestClientMessageSchema, guestServerMessageSchema,
  type GuestClientMessage, type GuestServerMessage,
} from '@parley/protocol/remote';

/** The exchange owns GuestChannel reads and must reject when no response arrives. */
export type GuestAttachmentExchange = (message: GuestClientMessage) => Promise<GuestServerMessage>;
type AttachmentStart = Extract<GuestClientMessage, { type: 'attachment.start' }>;
export interface GuestAttachment {
  attachmentId: string;
  mime: AttachmentStart['mime'];
  data: Uint8Array;
  screenshotId?: string;
}
export type GuestAttachmentUpload = GuestAttachment;

/** Use one helper per exchange. After an uncertain response, reconnect and replay the same id and bytes. */
export function createGuestAttachments(exchange: GuestAttachmentExchange) {
  let queue = Promise.resolve();
  let uncertain = false;
  function sequential<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(() => {
      if (uncertain) throw new Error('guest attachment exchange requires reconnect');
      return operation();
    });
    queue = result.then(() => {}, () => {});
    return result;
  }
  async function request(message: GuestClientMessage): Promise<GuestServerMessage> {
    const parsed = guestClientMessageSchema.parse(message);
    try {
      const response = guestServerMessageSchema.parse(await exchange(parsed));
      if (response.type === 'guest.error') throw new Error(`guest attachment: ${response.code}`);
      return response;
    } catch (error) {
      uncertain = true;
      throw error;
    }
  }
  function mismatch(): never {
    uncertain = true;
    throw new Error('guest attachment response mismatch');
  }
  async function expectAck(message: GuestClientMessage & { attachmentId: string }, index: number) {
    const response = await request(message);
    if (response.type !== 'attachment.ack' || response.attachmentId !== message.attachmentId || response.index !== index) mismatch();
  }
  return {
    upload(value: GuestAttachmentUpload): Promise<string> {
      return sequential(async () => {
        const { attachmentId, mime, screenshotId } = value;
        const start: AttachmentStart = { type: 'attachment.start', attachmentId, mime, size: value.data.byteLength,
          ...(screenshotId === undefined ? {} : { screenshotId }) };
        guestClientMessageSchema.parse(start);
        // Snapshot once so callers cannot change later chunks while an ACK is pending.
        const data = value.data.slice();
        if (screenshotId !== undefined && !new TextDecoder('utf-8', { fatal: true }).decode(data).includes('{{parley:screenshot}}')) {
          throw new Error('guest attachment screenshot slot missing');
        }
        await expectAck(start, 0);
        let index = 0;
        for (let offset = 0; offset < data.length; offset += GUEST_CHUNK_MAX_BYTES) {
          const encoded = b64urlEncode(data.subarray(offset, offset + GUEST_CHUNK_MAX_BYTES)).replace(/-/g, '+').replace(/_/g, '/');
          const part = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
          await expectAck({ type: 'attachment.chunk', attachmentId, index, data: part }, index + 1);
          index++;
        }
        await expectAck({ type: 'attachment.complete', attachmentId }, index);
        return attachmentId;
      });
    },
    cancel(attachmentId: string): Promise<void> {
      return sequential(() => expectAck({ type: 'attachment.cancel', attachmentId }, 0));
    },
    get(attachmentId: string): Promise<GuestAttachment> {
      return sequential(async () => {
        let output: GuestAttachment | undefined;
        let offset = 0;
        for (let index = 0; ; index++) {
          const response = await request({ type: 'attachment.get', attachmentId, index });
          if (response.type !== 'attachment.chunk' || response.attachmentId !== attachmentId || response.index !== index) mismatch();
          if (!output) output = { attachmentId, mime: response.mime, data: new Uint8Array(response.size),
            ...(response.screenshotId === undefined ? {} : { screenshotId: response.screenshotId }) };
          if (response.mime !== output.mime || response.size !== output.data.length || response.screenshotId !== output.screenshotId) mismatch();
          const part = b64urlDecode(response.data.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'));
          if (offset + part.length > output.data.length) mismatch();
          output.data.set(part, offset);
          offset += part.length;
          if (offset === output.data.length) return output;
        }
      });
    },
  };
}
