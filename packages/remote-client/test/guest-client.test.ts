import { describe, expect, it } from 'vitest';
import { b64urlEncode } from '@parley/protocol/remote';
import { consumeGuestInvitation } from '../src/guest-client.js';

const origin = 'https://guest.example';
const fields = {
  v: 1,
  relay: 'relay.example',
  routeId: b64urlEncode(new Uint8Array(16)),
  admissionId: 'admission',
  generation: 1,
  expiresAt: Date.now() + 60000,
  webOrigin: origin,
  bridgeKey: b64urlEncode(new Uint8Array(32).fill(1)),
  psk: b64urlEncode(new Uint8Array(32).fill(2)),
};
const url = (value = fields) =>
  `${origin}/#${b64urlEncode(new TextEncoder().encode(JSON.stringify(value)))}`;
function consume(href: string, trusted = origin) {
  const replaced: string[] = [];
  const location = { href, origin, replaceUrl: (value: string) => replaced.push(value) };
  return { run: () => consumeGuestInvitation(location, trusted, Date.now()), replaced };
}
describe('guest invitation', () => {
  it('removes the fragment before returning credentials', () => {
    const c = consume(url());
    expect(c.run()).toEqual(fields);
    expect(c.replaced).toEqual([`${origin}/`]);
  });
  it.each([
    { ...fields, v: 2 },
    { ...fields, expiresAt: 1 },
    { ...fields, routeId: '../route' },
    { ...fields, bridgeKey: 'invalid' },
    { ...fields, webOrigin: 'https://other.example' },
    { ...fields, relay: 'https://relay.example/path' },
    { ...fields, extra: 'no' },
  ])('rejects malformed or untrusted invitation and still clears it', (value) => {
    const c = consume(url(value));
    expect(c.run).toThrow('guest');
    expect(c.replaced).toEqual([`${origin}/`]);
  });
  it('rejects nonexact page address and trusted origin', () => {
    expect(consume(url().replace('/#', '/path#')).run).toThrow('guest');
    expect(consume(url(), `${origin}/`).run).toThrow('guest');
  });
});

import { generateKeyPair, responder, type TransportCiphers } from '@parley/noise';
import { b64urlDecode } from '@parley/protocol/remote';
import { connectGuest, type GuestKeyStore, type GuestRecord } from '../src/guest-client.js';
import { FakeSocket, makePlatform } from './fakes.js';

function clientFixture(boundPatch: Record<string, unknown> = {}, reply?: (bytes: Uint8Array) => Uint8Array) {
  const hs = generateKeyPair();
  const invitation = { ...fields, bridgeKey: b64urlEncode(hs.publicKey) };
  const records = new Map<string, GuestRecord>();
  const store: GuestKeyStore = {
    get: async (route) => records.get(route) ?? null,
    put: async (record) => {
      records.set(record.routeId, record);
    },
    remove: async (route) => {
      records.delete(route);
    },
  };
  const opened: FakeSocket[] = [];
  const modes: string[] = [];
  const platform = makePlatform();
  platform.openSocket = (address) => {
    const socket = new FakeSocket(address);
    opened.push(socket);
    let stage = 0;
    let ciphers: TransportCiphers;
    socket.onClientData = (data) => {
      if (stage === 0) {
        expect(JSON.parse(data as string)).toEqual({
          v: 1,
          t: 'guest.connect',
          route: invitation.routeId,
        });
        socket.push('{"v":1,"t":"ready"}');
      } else if (stage === 1) {
        const bytes = data as Uint8Array;
        const mode = bytes[0] === 0 ? 'IKpsk0' : 'IK';
        modes.push(mode);
        const handshake = responder({
          pattern: mode,
          s: hs,
          prologue: new TextEncoder().encode(
            JSON.stringify([
              'parley-guest/1',
              mode,
              invitation.routeId,
              invitation.admissionId,
              invitation.generation,
            ]),
          ),
          ...(mode === 'IKpsk0' ? { psk: b64urlDecode(invitation.psk) } : {}),
        });
        expect(new TextDecoder().decode(handshake.readMessage(bytes.subarray(1)))).toBe(
          '{"type":"guest.hello","protocol":1}',
        );
        expect(records.size).toBe(mode === 'IKpsk0' ? 0 : 1);
        socket.push(
          handshake.writeMessage(
            new TextEncoder().encode('{"type":"guest.challenge","protocol":1}'),
          ),
        );
        ciphers = handshake.split();
      } else if (stage === 2) {
        expect(records.size).toBe(1);
        expect(
          new TextDecoder().decode(
            ciphers.receive.decryptWithAd(new Uint8Array(), data as Uint8Array),
          ),
        ).toBe('{"type":"guest.confirm","protocol":1}');
        const bound = {
          type: 'guest.bound',
          admissionId: invitation.admissionId,
          generation: invitation.generation,
          state: 'pending',
          ...boundPatch,
        };
        socket.push(
          ciphers.send.encryptWithAd(
            new Uint8Array(),
            new TextEncoder().encode(JSON.stringify(bound)),
          ),
        );
      } else {
        const bytes = ciphers.receive.decryptWithAd(new Uint8Array(), data as Uint8Array);
        socket.push(ciphers.send.encryptWithAd(new Uint8Array(), reply ? reply(bytes) : bytes));
      }
      stage++;
    };
    return socket;
  };
  return { platform, store, invitation, opened, modes, records };
}
it('exposes strict typed chat messages without changing retry identifiers', async () => {
  const message = { type: 'chat.send' as const, clientMsgId: 'stable1', text: 'Synthetic', attachmentIds: [] };
  const acknowledgement = { type: 'chat.ack', clientMsgId: 'stable1', id: 'm1', seq: 1 };
  const f = clientFixture({}, bytes => {
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(message);
    return new TextEncoder().encode(JSON.stringify(acknowledgement));
  });
  const channel = await connectGuest(f.platform, f.store, f.invitation, origin);
  expect(channel.sendMessage).toBeTypeOf('function');
  channel.sendMessage(message);
  expect(await channel.receiveMessage()).toEqual(acknowledgement);
  expect(() => channel.sendMessage({ ...message, author: 'owner' } as never)).toThrow('guest');
  channel.close();
});

it('rejects invalid typed server replies and oversized decrypted payloads', async () => {
  for (const reply of [JSON.stringify({ type: 'guest.error', code: 'unavailable', path: '/private' }), 'x'.repeat(60001)]) {
    const f = clientFixture({}, () => new TextEncoder().encode(reply));
    const channel = await connectGuest(f.platform, f.store, f.invitation, origin);
    expect(channel.receiveMessage).toBeTypeOf('function');
    channel.send(new Uint8Array([1]));
    await expect(channel.receiveMessage()).rejects.toThrow('guest');
    expect(f.opened[0]!.closed).toBe(true);
  }
});
it('uses real IKpsk0 then IK with a stored key, an encrypted marker and no credentials in Relay hello', async () => {
  const f = clientFixture();
  const channel = await connectGuest(f.platform, f.store, f.invitation, origin);
  const marker = new TextEncoder().encode('synthetic-private-marker');
  channel.send(marker);
  expect(await channel.receive()).toEqual(marker);
  channel.close();
  expect(f.opened[0]!.url).toBe('wss://relay.example/v1/guest');
  expect(JSON.stringify(f.opened[0]!.fromClient)).not.toContain(f.invitation.psk);
  const record = f.records.get(fields.routeId)!;
  expect(record).not.toHaveProperty('psk');
  const resumed = await connectGuest(f.platform, f.store, record, origin);
  resumed.close();
  expect(f.modes).toEqual(['IKpsk0', 'IK']);
});
it.each([{ generation: 2 }, { admissionId: 'other' }, { state: 'revoked' }, { extra: 'invalid' }])(
  'rejects invalid encrypted guest.bound while preserving the recovery key',
  async (patch) => {
    const f = clientFixture(patch);
    await expect(connectGuest(f.platform, f.store, f.invitation, origin)).rejects.toThrow('guest');
    expect(f.records.size).toBe(1);
    expect(f.opened[0]!.closed).toBe(true);
  },
);
it('expires saved keys and rejects a record returned under a different route or origin before network', async () => {
  for (const patch of [
    { expiresAt: 1 },
    { routeId: b64urlEncode(new Uint8Array(16).fill(3)) },
    { webOrigin: 'https://other.example' },
  ]) {
    const f = clientFixture();
    const { psk: ignored, ...saved } = f.invitation;
    expect(ignored).toBeDefined();
    f.records.set(fields.routeId, {
      ...saved,
      privateKey: b64urlEncode(new Uint8Array(32).fill(4)),
      ...patch,
    });
    await expect(connectGuest(f.platform, f.store, f.invitation, origin)).rejects.toThrow('guest');
    expect(f.opened).toEqual([]);
    if ('expiresAt' in patch || 'webOrigin' in patch) expect(f.records.size).toBe(0);
  }
});

it('closes a guest relay pipe whose consumer stops draining binary frames', async () => {
  const { RelayLink } = await import('../src/relay-client.js');
  const platform = makePlatform();
  let socket!: FakeSocket;
  platform.openSocket = (address) => {
    socket = new FakeSocket(address);
    socket.onClientData = () => socket.push('{"v":1,"t":"ready"}');
    return socket;
  };
  const pipe = RelayLink.open(platform, 'wss://relay.example', {
    v: 1,
    t: 'guest.connect',
    route: fields.routeId,
  });
  await pipe.ready;
  for (let i = 0; i < 17; i++) socket.push(new Uint8Array(32));
  const { flush } = await import('./fakes.js');
  await flush();
  expect(pipe.closed).toBe(true);
});

import { vi } from 'vitest';
import { createGuestKeyStore } from '../src/guest-client.js';
it('stores a browser key per exact trusted origin and removes it at expiry', async () => {
  vi.useFakeTimers();
  try {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    };
    const platform = makePlatform();
    const { psk: ignored, ...fieldsWithoutSecret } = fields;
    expect(ignored).toBeDefined();
    const record = {
      ...fieldsWithoutSecret,
      expiresAt: Date.now() + 1000,
      privateKey: b64urlEncode(new Uint8Array(32).fill(4)),
    };
    const first = createGuestKeyStore(storage, origin, platform);
    await first.put(record);
    const restored = createGuestKeyStore(storage, origin, platform);
    expect(await restored.get(fields.routeId)).toEqual(record);
    expect(
      await createGuestKeyStore(storage, 'https://other.example', platform).get(fields.routeId),
    ).toBeNull();
    await expect(first.put({ ...record, webOrigin: 'https://other.example' })).rejects.toThrow(
      'guest',
    );
    await expect(first.put({ ...record, psk: ignored } as GuestRecord)).rejects.toThrow('guest');
    await vi.advanceTimersByTimeAsync(1000);
    expect(data.size).toBe(0);
    expect(await restored.get(fields.routeId)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
it('removes expired browser records on read and redacts storage errors', async () => {
  const platform = makePlatform();
  const expired = { ...fields, privateKey: b64urlEncode(new Uint8Array(32).fill(4)), expiresAt: 1 };
  delete (expired as Partial<typeof expired>).psk;
  let removed = false;
  const store = createGuestKeyStore(
    {
      getItem: () => JSON.stringify(expired),
      setItem() {},
      removeItem() {
        removed = true;
      },
    },
    origin,
    platform,
  );
  expect(await store.get(fields.routeId)).toBeNull();
  expect(removed).toBe(true);
  const bad = createGuestKeyStore(
    {
      getItem() {
        throw new Error('sensitive-storage-value');
      },
      setItem() {},
      removeItem() {},
    },
    origin,
    platform,
  );
  await expect(bad.get(fields.routeId)).rejects.toThrow('guest connection unavailable');
});

it('decodes browser chunks in the same reader as JSON and closes on malformed binary', async () => {
  const { encodeGuestFrame } = await import('@parley/protocol/remote');
  const descriptor = { type: 'browser.frame' as const, pageId: 'page', geometryId: 'geometry', seq: 1, width: 1, height: 1, mime: 'image/jpeg' as const, byteLength: 130000 };
  const payload = new Uint8Array(descriptor.byteLength).fill(37);
  const packets = [...encodeGuestFrame(descriptor, payload)];
  const f = clientFixture();
  const channel = await connectGuest(f.platform, f.store, f.invitation, origin);
  for (const packet of packets.slice(0, -1)) {
    channel.send(packet);
    expect(channel.receiveFrame!(await channel.receive())).toBeNull();
  }
  const message = new TextEncoder().encode('{"type":"guest.error","code":"unavailable"}');
  channel.send(message);
  expect(await channel.receiveMessage()).toEqual({ type: 'guest.error', code: 'unavailable' });
  channel.send(packets.at(-1)!);
  expect(channel.receiveFrame!(await channel.receive())).toEqual({ frame: descriptor, payload });
  channel.send(new Uint8Array([0, 255, 255]));
  expect(() => channel.receiveFrame!(new Uint8Array([0, 255, 255]))).toThrow('guest');
  expect(f.opened[0]!.closed).toBe(true);
});
