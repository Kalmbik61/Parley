import { describe, expect, it } from 'vitest';
import { generateKeyPair, responder, type TransportCiphers } from '@parley/noise';
import { b64urlDecode, b64urlEncode, linkPrologue } from '@parley/protocol/remote';
import { connectLink, consumeLink, createLinkStore, linkStoreId, type LinkRecord } from '../src/session-link.js';
import { FakeSocket, flush, makePlatform } from './fakes.js';

const origin = 'https://guest.example';
const bridgeKeys = generateKeyPair();
const link = {
  v: 2 as const,
  relay: 'relay.example',
  routeId: b64urlEncode(new Uint8Array(16)),
  linkId: 'link',
  webOrigin: origin,
  bridgeKey: b64urlEncode(bridgeKeys.publicKey),
  psk: b64urlEncode(new Uint8Array(32).fill(2)),
};
const url = (value: object = link) => `${origin}/#${b64urlEncode(new TextEncoder().encode(JSON.stringify(value)))}`;
function consume(href: string, trusted = origin) {
  const replaced: string[] = [];
  return { run: () => consumeLink({ href, origin, replaceUrl: value => { replaced.push(value); } }, trusted), replaced };
}
describe('the address of a link', () => {
  it('leaves the address bar before anything is returned', () => {
    const c = consume(url());
    expect(c.run()).toEqual(link);
    expect(c.replaced).toEqual([`${origin}/`]);
  });
  it.each([
    { ...link, v: 1 },
    { ...link, routeId: '../route' },
    { ...link, bridgeKey: 'invalid' },
    { ...link, webOrigin: 'https://other.example' },
    { ...link, relay: 'https://relay.example/path' },
    { ...link, extra: 'no' },
  ])('is refused when malformed or for another page, and still leaves the address bar', (value) => {
    const c = consume(url(value));
    expect(c.run).toThrow('guest');
    expect(c.replaced).toEqual([`${origin}/`]);
  });
  it('is read only on the exact page', () => {
    expect(consume(url().replace('/#', '/path#')).run).toThrow('guest');
    expect(consume(url(), `${origin}/`).run).toThrow('guest');
  });
});

function memory() {
  const data = new Map<string, string>();
  return { data, storage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } } };
}
/** The Bridge end of the handshake; `reply` answers whatever comes after the entry. */
function fixture({ entered = { type: 'link.entered', name: 'Alex', rights: 'write' } as object, reply }: { entered?: object; reply?: (bytes: Uint8Array) => Uint8Array } = {}) {
  const { data, storage } = memory();
  const store = createLinkStore(storage, origin);
  const opened: FakeSocket[] = [];
  const guests: { key: string; name: string }[] = [];
  const platform = makePlatform();
  const empty = new Uint8Array();
  platform.openSocket = (address) => {
    const socket = new FakeSocket(address);
    opened.push(socket);
    let stage = 0;
    let key = '';
    let ciphers: TransportCiphers;
    socket.onClientData = (raw) => {
      stage += 1;
      if (stage === 1) {
        expect(JSON.parse(raw as string)).toEqual({ v: 1, t: 'guest.connect', route: link.routeId });
        socket.push('{"v":1,"t":"ready"}');
        return;
      }
      const bytes = raw as Uint8Array;
      if (stage === 2) {
        const hs = responder({ pattern: 'IKpsk0', s: bridgeKeys, prologue: new TextEncoder().encode(linkPrologue(link.routeId, link.linkId)), psk: b64urlDecode(link.psk) });
        hs.readMessage(bytes);
        key = b64urlEncode(hs.remoteStatic()!);
        socket.push(hs.writeMessage(empty));
        ciphers = hs.split();
        return;
      }
      const plain = ciphers.receive.decryptWithAd(empty, bytes);
      if (stage === 3) {
        // The key is saved before Host may give it a place.
        expect(data.size).toBe(1);
        const confirm = JSON.parse(new TextDecoder().decode(plain)) as { name: string };
        expect(confirm).toEqual({ type: 'link.confirm', protocol: 2, name: confirm.name });
        guests.push({ key, name: confirm.name });
      }
      socket.push(ciphers.send.encryptWithAd(empty, stage === 3 ? new TextEncoder().encode(JSON.stringify(entered)) : reply ? reply(plain) : plain));
    };
    return socket;
  };
  return { platform, store, data, opened, guests, enter: (name = 'Alex') => connectLink(platform, store, link, name, origin) };
}
it('enters by name and comes back with the key of this browser', async () => {
  const f = fixture();
  const channel = await f.enter();
  expect([channel.name, channel.rights]).toEqual(['Alex', 'write']);
  const marker = new TextEncoder().encode('synthetic-private-marker');
  channel.send(marker);
  expect(await channel.receive()).toEqual(marker);
  channel.close();
  (await f.enter('Another name')).close();
  expect(f.guests).toEqual([{ key: f.guests[0]!.key, name: 'Alex' }, { key: f.guests[0]!.key, name: 'Alex' }]);
  expect(f.opened[0]!.url).toBe('wss://relay.example/v1/guest');
  expect(JSON.stringify(f.opened[0]!.fromClient)).not.toContain(link.psk);
});
it('tells a refusal with its reason from a connection that did not work', async () => {
  const full = fixture({ entered: { type: 'guest.error', code: 'full' } });
  await expect(full.enter()).rejects.toMatchObject({ refused: 'full' });
  expect(full.opened[0]!.closed).toBe(true);
  for (const entered of [{ type: 'link.entered', name: 'Alex', rights: 'admin' }, { type: 'link.entered', name: 'Alex', rights: 'write', extra: 1 }, { type: 'guest.bound' }]) {
    await expect(fixture({ entered }).enter()).rejects.toMatchObject({ refused: undefined });
  }
});
it('exposes strict typed chat messages without changing retry identifiers', async () => {
  const message = { type: 'chat.send' as const, clientMsgId: 'stable1', text: 'Synthetic', attachmentIds: [] };
  const acknowledgement = { type: 'chat.ack', clientMsgId: 'stable1', id: 'm1', seq: 1 };
  const f = fixture({ reply: bytes => {
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(message);
    return new TextEncoder().encode(JSON.stringify(acknowledgement));
  } });
  const channel = await f.enter();
  channel.sendMessage(message);
  expect(await channel.receiveMessage()).toEqual(acknowledgement);
  expect(() => channel.sendMessage({ ...message, author: 'owner' } as never)).toThrow('guest');
  channel.close();
});
it('rejects invalid typed server replies and oversized decrypted payloads', async () => {
  for (const reply of [JSON.stringify({ type: 'guest.error', code: 'unavailable', path: '/private' }), 'x'.repeat(60001)]) {
    const f = fixture({ reply: () => new TextEncoder().encode(reply) });
    const channel = await f.enter();
    channel.send(new Uint8Array([1]));
    await expect(channel.receiveMessage()).rejects.toThrow('guest');
    expect(f.opened[0]!.closed).toBe(true);
  }
});
it('keeps a record per page and link, and drops a damaged one', async () => {
  const { data, storage } = memory();
  const store = createLinkStore(storage, origin);
  const record: LinkRecord = { ...link, privateKey: b64urlEncode(new Uint8Array(32).fill(4)), name: 'Alex' };
  store.put(record);
  expect(createLinkStore(storage, origin).get(linkStoreId(link))).toEqual(record);
  expect(createLinkStore(storage, 'https://other.example').get(linkStoreId(link))).toBeNull();
  // Somebody who knows the route makes a link of their own for it.
  const foreign = { ...record, bridgeKey: b64urlEncode(new Uint8Array(32).fill(9)), privateKey: b64urlEncode(new Uint8Array(32).fill(5)) };
  store.put(foreign);
  expect(store.get(linkStoreId(link))).toEqual(record);
  store.remove(linkStoreId(foreign));
  data.set([...data.keys()][0]!, JSON.stringify({ ...record, privateKey: 'broken' }));
  expect(store.get(linkStoreId(link))).toBeNull();
  expect(data.size).toBe(0);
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
    route: link.routeId,
  });
  await pipe.ready;
  for (let i = 0; i < 17; i++) socket.push(new Uint8Array(32));
  await flush();
  expect(pipe.closed).toBe(true);
});

it('decodes browser chunks in the same reader as JSON and closes on malformed binary', async () => {
  const { encodeGuestFrame } = await import('@parley/protocol/remote');
  const descriptor = { type: 'browser.frame' as const, pageId: 'page', geometryId: 'geometry', seq: 1, width: 1, height: 1, mime: 'image/jpeg' as const, byteLength: 130000 };
  const payload = new Uint8Array(descriptor.byteLength).fill(37);
  const packets = [...encodeGuestFrame(descriptor, payload)];
  const f = fixture();
  const channel = await f.enter();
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
