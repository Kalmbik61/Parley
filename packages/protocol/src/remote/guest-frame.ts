import { z } from 'zod';
import { GUEST_PAYLOAD_MAX_BYTES, guestBrowserFramePayloadSchema, guestBrowserFrameSchema, type GuestBrowserFrame } from './guest.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const headerSchema = z.strictObject({ frame: guestBrowserFrameSchema, offset: z.number().int().nonnegative() });
const HEADER_MAX_BYTES = 2048;
const CHUNK_BYTES = GUEST_PAYLOAD_MAX_BYTES - HEADER_MAX_BYTES - 3;
export type GuestReceivedFrame = { frame: GuestBrowserFrame; payload: Uint8Array };

/** Marker 0, uint16 big-endian JSON header length, header, JPEG chunk. Each part fits Noise. */
export function* encodeGuestFrame(frame: GuestBrowserFrame, payload: Uint8Array): Generator<Uint8Array> {
  guestBrowserFramePayloadSchema.parse({ frame, payload });
  for (let offset = 0; offset < payload.byteLength; offset += CHUNK_BYTES) {
    const header = encoder.encode(JSON.stringify({ frame, offset }));
    if (header.byteLength > HEADER_MAX_BYTES) throw new Error('guest frame header too large');
    const chunk = payload.subarray(offset, offset + CHUNK_BYTES);
    const packet = new Uint8Array(3 + header.byteLength + chunk.byteLength);
    new DataView(packet.buffer).setUint16(1, header.byteLength);
    packet.set(header, 3);
    packet.set(chunk, 3 + header.byteLength);
    yield packet;
  }
}

/** One bounded assembly per authenticated transport; JSON may be interleaved by its sole reader. */
export function createGuestFrameReceiver(): (packet: Uint8Array) => GuestReceivedFrame | null {
  let pending: (GuestReceivedFrame & { received: number; descriptor: string }) | undefined;
  return packet => {
    if (packet[0] !== 0) return null;
    try {
      if (packet.byteLength < 4 || packet.byteLength > GUEST_PAYLOAD_MAX_BYTES) throw new Error('guest frame size');
      const headerLength = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint16(1);
      if (headerLength > HEADER_MAX_BYTES || headerLength + 3 >= packet.byteLength) throw new Error('guest frame header');
      const { frame, offset } = headerSchema.parse(JSON.parse(decoder.decode(packet.subarray(3, 3 + headerLength))));
      const chunk = packet.subarray(3 + headerLength);
      if (offset + chunk.byteLength > frame.byteLength) throw new Error('guest frame overflow');
      const descriptor = JSON.stringify(frame);
      if (offset === 0) {
        // A cancelled frame may be replaced after Desktop reconnects; partial bytes are never displayed.
        pending = { frame, payload: new Uint8Array(frame.byteLength), received: 0, descriptor };
      }
      if (!pending || pending.descriptor !== descriptor || pending.received !== offset) throw new Error('guest frame order');
      pending.payload.set(chunk, offset);
      pending.received += chunk.byteLength;
      if (pending.received !== frame.byteLength) return null;
      const result = { frame: pending.frame, payload: pending.payload };
      pending = undefined;
      return result;
    } catch (error) {
      pending = undefined;
      throw error;
    }
  };
}
