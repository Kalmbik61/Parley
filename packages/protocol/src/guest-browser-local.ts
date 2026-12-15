import { z } from 'zod';
import { guestBrowserGrantSchema } from './guest.js';
import { guestBrowserFrameSchema, guestClientMessageSchema, guestServerMessageSchema } from './remote/guest.js';

const JSON_LIMIT = 60_000;
const FRAME_LIMIT = 512 * 1024;
const QUEUE_LIMIT = 256 * 1024;
const PENDING_GRANTS_LIMIT = 16;
const id = z.string().min(1).max(256);
const packetSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('hello'), token: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('attach'), grant: guestBrowserGrantSchema }),
  z.strictObject({ type: z.literal('command'), id, message: guestClientMessageSchema.refine(m => m.type.startsWith('browser.')) }),
  z.strictObject({ type: z.literal('event'), id, message: guestServerMessageSchema.refine(m => m.type.startsWith('browser.') && m.type !== 'browser.frame') }),
  z.strictObject({ type: z.literal('frame'), id, frame: guestBrowserFrameSchema }),
  z.strictObject({ type: z.literal('close'), id }),
]);
export type GuestBrowserLocalPacket = z.infer<typeof packetSchema>;

/** Shorter than control.sock, including on macOS (sun_path includes the trailing NUL). */
export function guestBrowserLocalPaths(dir: string): { socketPath: string; tokenPath: string } {
  const socketPath = `${dir}/guest.sock`;
  if (Buffer.byteLength(socketPath) > 103) throw new Error('guest browser socket path is longer than 103 bytes');
  return { socketPath, tokenPath: `${dir}/guest.token` };
}

interface LocalSocket {
  write(bytes: Uint8Array): boolean;
  destroy(): unknown;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'close' | 'error' | 'drain', listener: () => void): unknown;
}

/** Length-prefixed JSON plus optional JPEG; no payload is ever logged or broadcast. */
export function createGuestBrowserWire(socket: LocalSocket, receive: (packet: GuestBrowserLocalPacket, payload: Uint8Array) => void) {
  let input = Buffer.alloc(0);
  let closed = false;
  let blocked = false;
  let queuedBytes = 0;
  const control: Array<{ bytes: Buffer; id: string | undefined }> = [];
  const latest = new Map<string, Buffer>();
  const clear = () => { closed = true; input = Buffer.alloc(0); control.length = 0; latest.clear(); queuedBytes = 0; };
  const close = () => { clear(); socket.destroy(); };
  socket.on('close', clear);
  socket.on('error', close);
  const flush = () => {
    while (!closed && !blocked) {
      const next = control.shift();
      const frame = next ? undefined : latest.entries().next().value;
      const bytes = next?.bytes ?? frame?.[1];
      if (!bytes) return;
      if (next) queuedBytes -= next.bytes.length;
      else if (frame) latest.delete(frame[0]);
      blocked = !socket.write(bytes);
    }
  };
  socket.on('drain', () => { blocked = false; flush(); });
  socket.on('data', (chunk: Buffer) => {
    if (closed) return;
    // Node socket chunks are small; refuse an unbounded pre-authentication buffer.
    if (input.length + chunk.length > JSON_LIMIT + FRAME_LIMIT + 8 + 64 * 1024) return close();
    input = Buffer.concat([input, chunk]);
    try {
      while (!closed && input.length >= 8) {
        const jsonSize = input.readUInt32BE(0);
        const payloadSize = input.readUInt32BE(4);
        if (jsonSize === 0 || jsonSize > JSON_LIMIT || payloadSize > FRAME_LIMIT) return close();
        const size = 8 + jsonSize + payloadSize;
        if (input.length < size) return;
        const packet = packetSchema.parse(JSON.parse(input.subarray(8, 8 + jsonSize).toString('utf8')));
        if (packet.type === 'frame' ? packet.frame.byteLength !== payloadSize : payloadSize !== 0) return close();
        const payload = input.subarray(8 + jsonSize, size);
        input = input.subarray(size);
        receive(packet, payload);
      }
    } catch { close(); }
  });
  return {
    close,
    send(packet: GuestBrowserLocalPacket, payload: Uint8Array = new Uint8Array()): void {
      if (closed) return;
      const parsed = packetSchema.safeParse(packet);
      if (!parsed.success) return close();
      const json = Buffer.from(JSON.stringify(parsed.data));
      if (json.length > JSON_LIMIT || payload.length > FRAME_LIMIT ||
          (packet.type === 'frame' ? packet.frame.byteLength !== payload.length : payload.length !== 0)) return close();
      if (packet.type === 'frame' && !latest.has(packet.id) && latest.size >= PENDING_GRANTS_LIMIT) return close();
      const bytes = Buffer.allocUnsafe(8 + json.length + payload.length);
      bytes.writeUInt32BE(json.length, 0);
      bytes.writeUInt32BE(payload.length, 4);
      bytes.set(json, 8);
      bytes.set(payload, 8 + json.length);
      if (packet.type === 'close') {
        for (let i = control.length - 1; i >= 0; i--) {
          if (control[i]!.id === packet.id) { queuedBytes -= control[i]!.bytes.length; control.splice(i, 1); }
        }
        latest.delete(packet.id);
      }
      // Replacement keeps the grant's turn; after sending it rejoins at the tail.
      if (packet.type === 'frame') latest.set(packet.id, bytes);
      else {
        if (control.length >= 128 || queuedBytes + bytes.length > QUEUE_LIMIT) return close();
        control.push({ bytes, id: 'id' in packet ? packet.id : packet.type === 'attach' ? packet.grant.grantId : undefined });
        queuedBytes += bytes.length;
      }
      flush();
    },
  };
}
