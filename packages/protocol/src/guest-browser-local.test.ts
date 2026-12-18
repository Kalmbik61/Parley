import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { createGuestBrowserWire, guestBrowserLocalPaths } from './guest-browser-local.js';

class Socket extends EventEmitter {
  writes: Buffer[] = [];
  destroyed = false;
  write(bytes: Uint8Array) { this.writes.push(Buffer.from(bytes)); return false; }
  destroy() { this.destroyed = true; this.emit('close'); return this; }
}

it('keeps only the latest pending frame and gives control priority under backpressure', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  const frame = (seq: number) => ({ type: 'frame' as const, id: 'grant-1', frame: {
    type: 'browser.frame' as const, pageId: 'page-1', geometryId: 'geo-1', seq,
    width: 1, height: 1, mime: 'image/jpeg' as const, byteLength: 1,
  } });
  wire.send(frame(1), new Uint8Array([1]));
  wire.send(frame(2), new Uint8Array([2]));
  wire.send(frame(3), new Uint8Array([3]));
  wire.send({ type: 'command', id: 'grant-1', message: { type: 'browser.visibility', visible: true } });
  expect(socket.writes).toHaveLength(1);
  socket.emit('drain');
  expect(socket.writes).toHaveLength(2);
  const received: unknown[] = [];
  const reader = new Socket();
  createGuestBrowserWire(reader, (msg, payload) => received.push([msg.type, Array.from(payload)]));
  reader.emit('data', socket.writes[1]);
  expect(received).toEqual([['command', []]]);
  socket.emit('drain');
  reader.emit('data', socket.writes[2]);
  expect(received).toEqual([['command', []], ['frame', [3]]]);
  wire.close();
  socket.emit('drain');
  expect(socket.writes).toHaveLength(3);
});

it('fails closed on oversized packets and control queue overflow', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  for (let i = 0; i < 130; i++) wire.send({ type: 'command', id: 'grant-1', message: { type: 'browser.visibility', visible: true } });
  expect(socket.destroyed).toBe(true);
  const reader = new Socket();
  createGuestBrowserWire(reader, () => { throw new Error('must not deliver'); });
  const header = Buffer.alloc(8);
  header.writeUInt32BE(60_001);
  reader.emit('data', header);
  expect(reader.destroyed).toBe(true);
});

it('uses a socket path no longer than the existing control socket on macOS', () => {
  const dir = '/' + 'a'.repeat(89);
  expect(Buffer.byteLength(guestBrowserLocalPaths(dir).socketPath)).toBeLessThanOrEqual(103);
  expect(() => guestBrowserLocalPaths(dir + 'longer')).toThrow(/103/);
});

it('removes queued input and pixels for a closed grant under backpressure', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  wire.send({ type: 'ready' });
  wire.send({ type: 'command', id: 'grant-1', message: { type: 'browser.visibility', visible: true } });
  wire.send({ type: 'frame', id: 'grant-1', frame: {
    type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 1,
    width: 1, height: 1, mime: 'image/jpeg', byteLength: 1,
  } }, new Uint8Array([1]));
  wire.send({ type: 'close', id: 'grant-1' });
  socket.emit('drain');
  socket.emit('drain');
  expect(socket.writes).toHaveLength(2);
  const received: string[] = [];
  const reader = new Socket();
  createGuestBrowserWire(reader, packet => received.push(packet.type));
  reader.emit('data', socket.writes[1]);
  expect(received).toEqual(['close']);
});

it('accepts split binary frames and rejects mismatched payload lengths', () => {
  const socket = new Socket();
  const writer = createGuestBrowserWire(socket, () => {});
  writer.send({ type: 'frame', id: 'grant-1', frame: {
    type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 1,
    width: 1, height: 1, mime: 'image/jpeg', byteLength: 2,
  } }, new Uint8Array([1, 2]));
  const bytes = socket.writes[0]!;
  const received: number[][] = [];
  const reader = new Socket();
  createGuestBrowserWire(reader, (_, payload) => received.push(Array.from(payload)));
  reader.emit('data', bytes.subarray(0, 5));
  reader.emit('data', bytes.subarray(5, bytes.length - 1));
  expect(received).toEqual([]);
  reader.emit('data', bytes.subarray(bytes.length - 1));
  expect(received).toEqual([[1, 2]]);
  const invalid = Buffer.from(bytes);
  invalid.writeUInt32BE(1, 4);
  reader.emit('data', invalid);
  expect(reader.destroyed).toBe(true);
  expect(received).toHaveLength(1);
});

it('refuses public RPC and non-browser traffic in the local channel', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  wire.send({ type: 'command', id: 'grant-1', message: { type: 'chat.history' } } as never);
  expect(socket.destroyed).toBe(true);
  expect(socket.writes).toEqual([]);
});

it('coalesces frames per grant and drains grants fairly under backpressure', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  const sendFrame = (id: string, seq: number) => wire.send({ type: 'frame', id, frame: {
    type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq,
    width: 1, height: 1, mime: 'image/jpeg', byteLength: 1,
  } }, new Uint8Array([seq]));
  wire.send({ type: 'ready' });
  sendFrame('grant-A', 1);
  sendFrame('grant-B', 1);
  sendFrame('grant-A', 2);
  socket.emit('drain');
  sendFrame('grant-A', 3);
  socket.emit('drain');
  socket.emit('drain');
  const received: unknown[] = [];
  const reader = new Socket();
  createGuestBrowserWire(reader, packet => {
    if (packet.type === 'frame') received.push([packet.id, packet.frame.seq]);
  });
  for (const bytes of socket.writes.slice(1)) reader.emit('data', bytes);
  expect(received).toEqual([['grant-A', 2], ['grant-B', 1], ['grant-A', 3]]);
});

it('closing one grant preserves another grant pending frame and control priority', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  const sendFrame = (id: string, seq: number) => wire.send({ type: 'frame', id, frame: {
    type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq,
    width: 1, height: 1, mime: 'image/jpeg', byteLength: 1,
  } }, new Uint8Array([seq]));
  wire.send({ type: 'ready' });
  sendFrame('grant-A', 1);
  sendFrame('grant-B', 1);
  sendFrame('grant-A', 2);
  wire.send({ type: 'close', id: 'grant-A' });
  socket.emit('drain');
  socket.emit('drain');
  const received: unknown[] = [];
  const reader = new Socket();
  createGuestBrowserWire(reader, packet => {
    if (packet.type === 'close' || packet.type === 'frame') received.push([packet.type, packet.id]);
  });
  for (const bytes of socket.writes.slice(1)) reader.emit('data', bytes);
  expect(received).toEqual([['close', 'grant-A'], ['frame', 'grant-B']]);
});

it('bounds pending frame memory to sixteen grants and allows replacement within that budget', () => {
  const socket = new Socket();
  const wire = createGuestBrowserWire(socket, () => {});
  const payload = new Uint8Array(512 * 1024);
  const sendFrame = (id: string, seq: number) => wire.send({ type: 'frame', id, frame: {
    type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq,
    width: 1, height: 1, mime: 'image/jpeg', byteLength: payload.byteLength,
  } }, payload);
  wire.send({ type: 'ready' });
  for (let i = 0; i < 16; i++) sendFrame(`grant-${i}`, 1);
  expect(socket.destroyed).toBe(false);
  sendFrame('grant-0', 2);
  expect(socket.destroyed).toBe(false);
  sendFrame('grant-16', 1);
  expect(socket.destroyed).toBe(true);
});
