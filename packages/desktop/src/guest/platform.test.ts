import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLinkStore, GuestError, type connectLink, type LinkInvitation, type LinkRecord } from '@parley/remote-client/guest';
import { createBrowserPlatform, createGuestAdapter, readGuestDoor, type GuestAdapter } from './platform.js';
import { fakeChannel, feed, quiet } from './fake-channel.js';

const origin = 'https://guest.example';
const key = (byte: number) => Buffer.from(new Uint8Array(32).fill(byte)).toString('base64url');
const link: LinkInvitation = {
  v: 2, relay: 'relay.example', routeId: 'AAAAAAAAAAAAAAAAAAAAAA', linkId: 'link', webOrigin: origin, bridgeKey: key(1), psk: key(2),
};
const url = (value: object = link) => `${origin}/#${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
const record: LinkRecord = { ...link, privateKey: key(3), name: 'Alex' };

function memory() {
  const data = new Map<string, string>();
  return { data, storage: { getItem: (name: string) => data.get(name) ?? null, setItem: (name: string, value: string) => { data.set(name, value); }, removeItem: (name: string) => { data.delete(name); } } };
}
/** What the real client does: the key is kept before Host answers. */
const entering = (channel = fakeChannel()) => vi.fn<typeof connectLink>(async (_platform, store, invitation, name) => {
  store.put({ ...record, ...invitation, privateKey: record.privateKey, name: store.get(invitation.routeId)?.name ?? name } as LinkRecord);
  return channel.channel;
});
function door(href: string, values = memory(), connect = entering()) {
  const replaced: string[] = [];
  const found = readGuestDoor({ location: { href, origin, replaceUrl: value => { replaced.push(value); } }, storage: () => values.storage, platform: createBrowserPlatform(), connect });
  return { found, replaced, values, connect };
}
const open: GuestAdapter[] = [];
const keep = (adapter: GuestAdapter) => { open.push(adapter); return adapter; };
afterEach(() => { for (const adapter of open.splice(0)) adapter.dispose(); vi.useRealTimers(); });

describe('the way in', () => {
  it('takes the link out of the address bar and asks a new person for a name', () => {
    const d = door(url());
    expect(d.replaced).toEqual([`${origin}/`]);
    expect([d.found.kind, d.found.name]).toEqual(['link', null]);
    expect(d.values.data.size).toBe(0);
    expect(d.connect).not.toHaveBeenCalled();
  });

  it('knows the person who returns, by the link and by the bare page, without a name', async () => {
    const first = door(url());
    await keep(first.found.open('Alex')).connect();
    for (const href of [url(), `${origin}/`]) {
      const again = door(href, first.values);
      expect([again.found.kind, again.found.name]).toEqual(['link', 'Alex']);
      await keep(again.found.open(again.found.name!)).connect();
      expect(again.connect.mock.lastCall?.[2]).toMatchObject({ routeId: link.routeId, linkId: link.linkId });
    }
  });

  it('treats a replaced link on the same route as new', () => {
    const values = memory();
    createLinkStore(values.storage, origin).put(record);
    expect(door(url({ ...link, linkId: 'other' }), values).found.name).toBeNull();
  });

  it.each([
    ['nothing and no memory', `${origin}/`],
    ['a damaged link', `${origin}/#broken`],
    ['a link of the former guest sessions', url({ v: 1, relay: link.relay, routeId: link.routeId, admissionId: 'a', generation: 1, expiresAt: 1, webOrigin: origin, bridgeKey: link.bridgeKey, psk: link.psk })],
    ['another address', `${origin}/page`],
  ])('asks for the full link for %s', (_name, href) => {
    const d = door(href);
    expect(d.found.kind).toBe('none');
    if (href.includes('#')) expect(d.replaced).toEqual([href.split('#')[0]]);
  });

  it('says that the browser keeps nothing, after taking the link out of the address bar', () => {
    const replaced: string[] = [];
    const found = readGuestDoor({
      location: { href: url(), origin, replaceUrl: value => { replaced.push(value); } },
      storage: () => { throw new Error('denied'); }, platform: createBrowserPlatform(),
    });
    expect(found.kind).toBe('storage');
    expect(replaced).toEqual([`${origin}/`]);
    const full = readGuestDoor({
      location: { href: `${origin}/`, origin, replaceUrl: () => {} },
      storage: () => ({ getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} }), platform: createBrowserPlatform(),
    });
    expect(full.kind).toBe('storage');
  });

  it('erases the key and the memory of the link when asked to forget, also amid an entry', async () => {
    let finish!: () => void;
    const values = memory();
    const channel = fakeChannel();
    const d = door(url(), values, vi.fn<typeof connectLink>(async (_platform, store) => {
      await new Promise<void>(resolve => { finish = resolve; });
      store.put(record);
      return channel.channel;
    }));
    const adapter = keep(d.found.open('Alex'));
    void adapter.connect();
    d.found.forget();
    finish();
    await vi.waitFor(() => expect(channel.closed()).toBe(true));
    expect(values.data.size).toBe(0);
  });
});

function adapterWith(open: () => Promise<ReturnType<typeof fakeChannel>['channel']>, tabs?: BroadcastChannel) {
  return keep(createGuestAdapter({ platform: createBrowserPlatform(), open, ...(tabs ? { tabs } : {}) }));
}

describe('one connection', () => {
  it('connects, says hello and reports the name and rights Host gave', async () => {
    const f = fakeChannel(quiet, { name: 'Alex 2', rights: 'view' });
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    expect(adapter.getState()).toMatchObject({ status: 'connected', name: 'Alex 2', rights: 'view', browser: false, connectionId: 1 });
    expect(f.sent).toEqual([{ type: 'guest.hello', protocol: 1 }]);
    await expect(adapter.exchange({ type: 'link.feed', after: 0 })).resolves.toMatchObject({ type: 'link.feed' });
  });

  it.each(['full', 'expired', 'revoked'] as const)('stops at the refusal %s and does not knock again', async code => {
    vi.useFakeTimers();
    const open = vi.fn(async () => { throw new GuestError(code); });
    const adapter = adapterWith(open);
    await adapter.connect();
    expect(adapter.getState().status).toBe(code);
    await vi.advanceTimersByTimeAsync(60000);
    expect(open).toHaveBeenCalledTimes(1);
    await adapter.connect();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('tries again after a failed connection, waiting from 1 to 15 seconds', async () => {
    vi.useFakeTimers();
    const open = vi.fn(async () => { throw new GuestError(); });
    const adapter = adapterWith(open);
    await adapter.connect();
    expect(adapter.getState().status).toBe('reconnecting');
    let calls = 1;
    for (const wait of [1000, 2000, 4000, 8000, 15000, 15000]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(open).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(open).toHaveBeenCalledTimes(++calls);
    }
  });

  it('comes back after a break and counts the new connection', async () => {
    vi.useFakeTimers();
    const channels = [fakeChannel(), fakeChannel()];
    let next = 0;
    const adapter = adapterWith(async () => channels[next++]!.channel);
    await adapter.connect();
    channels[0]!.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.getState().status).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.getState()).toMatchObject({ status: 'connected', connectionId: 2 });
  });

  it('gives up on a request with no answer and reconnects', async () => {
    vi.useFakeTimers();
    const f = fakeChannel(message => message.type === 'link.feed' ? undefined : quiet(message));
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    const lost = expect(adapter.exchange({ type: 'link.feed', after: 0 })).rejects.toThrow('guest');
    await vi.advanceTimersByTimeAsync(15000);
    await lost;
    expect(adapter.getState().status).toBe('reconnecting');
  });

  it.each(['revoked', 'expired'] as const)('ends when Host says %s on a live connection', async code => {
    const f = fakeChannel();
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    f.push({ type: 'guest.error', code });
    await vi.waitFor(() => expect(adapter.getState().status).toBe(code));
    expect(f.closed()).toBe(true);
    expect(() => adapter.send({ type: 'browser.visibility', visible: true })).toThrow('guest');
  });

  it('asks for the browser again when the rights change', async () => {
    let browser = false;
    let rights: 'write' | 'view' = 'view';
    const f = fakeChannel(message => message.type === 'guest.hello' ? { type: 'guest.capabilities', protocol: 1, features: browser ? ['chat', 'browser'] : ['chat'] }
      : message.type === 'link.feed' ? feed({ rights }) : quiet(message), { rights: 'view' });
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    browser = true;
    rights = 'write';
    await adapter.exchange({ type: 'link.feed', after: 0 });
    await vi.waitFor(() => expect(adapter.getState()).toMatchObject({ rights: 'write', browser: true }));
    expect(f.sent.filter(message => message.type === 'guest.hello')).toHaveLength(2);
  });

  it('leaves without forgetting and comes back on request', async () => {
    vi.useFakeTimers();
    const channels = [fakeChannel(), fakeChannel()];
    let next = 0;
    const adapter = adapterWith(async () => channels[next++]!.channel);
    await adapter.connect();
    adapter.leave();
    expect(adapter.getState().status).toBe('left');
    expect(channels[0]!.closed()).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(next).toBe(1);
    await adapter.connect();
    expect(adapter.getState().status).toBe('connected');
  });

  it('hands the conversation to the tab that asked last, instead of the two pushing each other out', async () => {
    const tab = () => adapterWith(async () => fakeChannel().channel, new BroadcastChannel('parley-link:test'));
    const first = tab();
    const second = tab();
    await first.connect();
    await second.connect();
    await vi.waitFor(() => expect(first.getState().status).toBe('elsewhere'));
    expect(second.getState().status).toBe('connected');
    await first.connect();
    await vi.waitFor(() => expect(second.getState().status).toBe('elsewhere'));
    expect(first.getState().status).toBe('connected');
  });
});
