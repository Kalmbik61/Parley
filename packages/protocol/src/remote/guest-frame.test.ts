import { expect, it } from 'vitest';
import { createGuestFrameReceiver, encodeGuestFrame } from './guest-frame.js';
import { GUEST_FRAME_MAX_BYTES, GUEST_PAYLOAD_MAX_BYTES } from './guest.js';

const frame = { type: 'browser.frame' as const, pageId: 'page', geometryId: 'geometry', seq: 1, width: 640, height: 480, mime: 'image/jpeg' as const, byteLength: 130000 };
it('reassembles a large frame from bounded chunks without exposing partial JPEG', () => {
  const payload = new Uint8Array(frame.byteLength).map((_, i) => i % 251);
  const packets = [...encodeGuestFrame(frame, payload)];
  expect(packets.length).toBeGreaterThan(2);
  const receive = createGuestFrameReceiver();
  for (const packet of packets.slice(0, -1)) {
    expect(packet.byteLength).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
    expect(receive(packet)).toBeNull();
  }
  expect(receive(packets.at(-1)!)).toEqual({ frame, payload });
});
it('rejects gaps, mismatched lengths and oversized metadata before allocation', () => {
  const packets = [...encodeGuestFrame(frame, new Uint8Array(frame.byteLength))];
  expect(() => createGuestFrameReceiver()(packets[1]!)).toThrow();
  expect(() => [...encodeGuestFrame(frame, new Uint8Array(2))]).toThrow();
  expect(() => [...encodeGuestFrame({ ...frame, byteLength: GUEST_FRAME_MAX_BYTES + 1 }, new Uint8Array(1))]).toThrow();
  expect(() => createGuestFrameReceiver()(new Uint8Array([0, 255, 255]))).toThrow();
});
