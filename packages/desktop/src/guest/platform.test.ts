import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLinkStore, GuestError, linkStoreId, type connectLink, type LinkInvitation, type LinkRecord } from '@parley/remote-client/guest';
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
  store.put({ ...record, ...invitation, privateKey: record.privateKey, name: store.get(linkStoreId(invitation))?.name ?? name } as LinkRecord);
  return channel.channel;
});
function door(href: string, values = memory(), connect = entering(), locks = webLocks()) {
  const replaced: string[] = [];
  const found = readGuestDoor({ location: { href, origin, replaceUrl: value => { replaced.push(value); } }, storage: () => values.storage, platform: createBrowserPlatform(), connect, locks });
  return { found, replaced, values, connect };
}
const open: GuestAdapter[] = [];
const keep = (adapter: GuestAdapter) => { open.push(adapter); return adapter; };
afterEach(() => { for (const adapter of open.splice(0)) adapter.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });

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
    await vi.waitFor(() => expect(finish).toBeDefined());
    const forgetting = d.found.forget();
    finish();
    await expect(d.connect.mock.results[0]!.value).rejects.toThrow('guest');
    await forgetting;
    expect(values.data.size).toBe(0);
  });

  it('erases a key saved before the person asked to be forgotten, and the entry writes nothing back', async () => {
    let finish!: () => void;
    const values = memory();
    const channel = fakeChannel();
    const d = door(url(), values, vi.fn<typeof connectLink>(async (_platform, store) => {
      store.put(record);
      await new Promise<void>(resolve => { finish = resolve; });
      return channel.channel;
    }));
    void keep(d.found.open('Alex')).connect();
    await vi.waitFor(() => expect(finish).toBeDefined());
    const forgetting = d.found.forget();
    finish();
    await vi.waitFor(() => expect(channel.closed()).toBe(true));
    await forgetting;
    expect(values.data.size).toBe(0);
  });
});

/** Web Locks of one browser: one holder of a name at a time. */
function webLocks(): LockManager {
  let tail: Promise<unknown> = Promise.resolve();
  return { request: (_name: string, run: () => Promise<unknown>) => { const result = tail.then(run); tail = result.catch(() => {}); return result; } } as unknown as LockManager;
}

describe('two tabs entering at once', () => {
  /** Host with one place; the client reads the key, shakes hands, saves the key, and only then asks to be let in. */
  function host() {
    const places = new Set<string>();
    const tabs: { handshake: () => void; answer: () => void }[] = [];
    let made = 0;
    const connector = () => {
      let handshake!: () => void;
      let answer!: () => void;
      const shaken = new Promise<void>(resolve => { handshake = resolve; });
      const answered = new Promise<void>(resolve => { answer = resolve; });
      tabs.push({ handshake, answer });
      return vi.fn<typeof connectLink>(async (_platform, store, invitation, name) => {
        const privateKey = store.get(linkStoreId(invitation))?.privateKey ?? key(10 + ++made);
        await shaken;
        store.put({ ...record, ...invitation, privateKey, name } as LinkRecord);
        const full = !places.has(privateKey) && places.size === 1;
        if (!full) places.add(privateKey);
        await answered;
        if (full) throw new GuestError('full');
        return fakeChannel().channel;
      });
    };
    return { places, tabs, connector };
  }

  it.each([
    ['the first tab before it saved its key', false, [0, 1]],
    ['the first tab before it saved its key, the second answered first', false, [1, 0]],
    ['the first tab after it saved its key', true, [0, 1]],
    ['the first tab after it saved its key, the second answered first', true, [1, 0]],
  ] as const)('leaves one place and its key: pushes out %s', async (_name, saved, order) => {
    const values = memory();
    const locks = webLocks();
    const h = host();
    const tab = () => {
      const found = readGuestDoor({ location: { href: url(), origin, replaceUrl: () => {} }, storage: () => values.storage, platform: createBrowserPlatform(), connect: h.connector(), locks });
      return keep(found.open('Alex'));
    };
    const first = tab();
    const second = tab();
    void first.connect();
    await new Promise(resolve => setTimeout(resolve, 0));
    if (saved) {
      h.tabs[0]!.handshake();
      await vi.waitFor(() => expect(h.places.size).toBe(1));
    }
    const entering = second.connect();
    await vi.waitFor(() => expect(first.getState().status).toBe('elsewhere'));
    for (const index of order) { h.tabs[index]!.handshake(); h.tabs[index]!.answer(); }
    await entering;
    expect(second.getState().status).toBe('connected');
    expect(h.places.size).toBe(1);
    expect(h.places.has(createLinkStore(values.storage, origin).get(linkStoreId(link))!.privateKey)).toBe(true);
  });

  // The word of the newer tab has not arrived yet: nothing but the lock keeps the second from making its own key.
  it.each([['first', [0, 1]], ['second', [1, 0]]] as const)('enters the second tab with the key of the first, the %s answered first', async (_name, order) => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const values = memory();
    const locks = webLocks();
    const h = host();
    const connectors = [h.connector(), h.connector()];
    const tabs = connectors.map(connect => keep(readGuestDoor({ location: { href: url(), origin, replaceUrl: () => {} }, storage: () => values.storage, platform: createBrowserPlatform(), connect, locks }).open('Alex')));
    const entries = tabs.map(tab => tab.connect());
    for (const index of order) { h.tabs[index]!.handshake(); h.tabs[index]!.answer(); }
    await Promise.all(entries);
    expect(tabs.map(tab => tab.getState().status)).toEqual(['connected', 'connected']);
    expect(h.places.size).toBe(1);
    expect(h.places.has(createLinkStore(values.storage, origin).get(linkStoreId(link))!.privateKey)).toBe(true);
  });

  it('does not let a tab pushed out while it waited for its turn knock at all', async () => {
    const locks = webLocks();
    let release!: () => void;
    void locks.request('held', () => new Promise<void>(resolve => { release = resolve; }));
    const connect = entering();
    const found = readGuestDoor({ location: { href: url(), origin, replaceUrl: () => {} }, storage: () => memory().storage, platform: createBrowserPlatform(), connect, locks });
    const adapter = keep(found.open('Alex'));
    const done = adapter.connect();
    adapter.leave();
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await done;
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('forgetting with another tab open', () => {
  const tab = (values: ReturnType<typeof memory>, connect: typeof connectLink, locks: LockManager) => readGuestDoor({
    location: { href: url(), origin, replaceUrl: () => {} }, storage: () => values.storage, platform: createBrowserPlatform(), connect, locks,
  });

  it.each([['heard', true], ['not heard yet', false]] as const)('erases what a tab in the middle of its entry writes, its word %s', async (_name, heard) => {
    if (!heard) vi.stubGlobal('BroadcastChannel', undefined);
    const values = memory();
    const locks = webLocks();
    createLinkStore(values.storage, origin).put(record);
    let finish!: () => void;
    const other = keep(tab(values, vi.fn<typeof connectLink>(async (_platform, store) => {
      await new Promise<void>(resolve => { finish = resolve; });
      store.put(record);
      return fakeChannel().channel;
    }), locks).open('Alex'));
    void other.connect();
    await vi.waitFor(() => expect(finish).toBeDefined());
    let done = false;
    const forgetting = tab(values, entering(), locks).forget().then(() => { done = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(done).toBe(false);
    finish();
    await forgetting;
    expect(values.data.size).toBe(0);
    if (heard) await vi.waitFor(() => expect(other.getState().status).toBe('forgotten'));
  });

  it('does not make a new person of a tab whose turn comes after the key is gone', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const values = memory();
    const locks = webLocks();
    const connect = entering();
    // Opened before anyone entered: this tab knows of the key only from the moment it asks for its turn.
    const other = keep(tab(values, connect, locks).open('Alex'));
    createLinkStore(values.storage, origin).put(record);
    const forgetting = tab(values, entering(), locks).forget();
    await Promise.all([forgetting, other.connect()]);
    expect(other.getState().status).toBe('forgotten');
    expect(connect).not.toHaveBeenCalled();
    expect(values.data.size).toBe(0);
  });

  it('ends a connected tab, and leaves it alone when the key stayed', async () => {
    const values = memory();
    const locks = webLocks();
    const channel = fakeChannel();
    const other = keep(tab(values, entering(channel), locks).open('Alex'));
    await other.connect();
    const door = tab(values, entering(), locks);
    const remove = values.storage.removeItem;
    values.storage.removeItem = () => { throw new Error('denied'); };
    await expect(door.forget()).rejects.toThrow('denied');
    await vi.waitFor(() => expect(other.getState().status).toBe('elsewhere'));
    await other.connect();
    values.storage.removeItem = remove;
    await door.forget();
    await vi.waitFor(() => expect(other.getState().status).toBe('forgotten'));
    expect(channel.closed()).toBe(true);
    expect(values.data.size).toBe(0);
  });
});

describe('a browser that stops keeping the key', () => {
  it('says that the key stayed when the browser does not let it be erased', async () => {
    const values = memory();
    const d = door(url(), values);
    await keep(d.found.open('Alex')).connect();
    const remove = values.storage.removeItem;
    values.storage.removeItem = () => { throw new Error('denied'); };
    await expect(d.found.forget()).rejects.toThrow('denied');
    values.storage.removeItem = remove;
    expect(door(`${origin}/`, values).found.name).toBe('Alex');
    await d.found.forget();
    expect(values.data.size).toBe(0);
  });

  it('stops at a key it cannot save, without calling the owner offline or knocking again', async () => {
    vi.useFakeTimers();
    const values = memory();
    const write = values.storage.setItem;
    values.storage.setItem = (name, value) => { if (value.length > 1) throw new Error(`quota ${value}`); write(name, value); };
    // As the real client: whatever failed, the error says nothing.
    const connect = vi.fn<typeof connectLink>(async (_platform, store) => {
      try { store.put(record); } catch { throw new GuestError(); }
      return fakeChannel().channel;
    });
    const d = door(url(), values, connect);
    expect(d.found.kind).toBe('link');
    const adapter = keep(d.found.open('Alex'));
    await adapter.connect();
    expect(adapter.getState().status).toBe('storage');
    await vi.advanceTimersByTimeAsync(60000);
    expect(connect).toHaveBeenCalledTimes(1);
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

  /** Host of one link whose owner switches the browser on and off. */
  function owner(rights: 'write' | 'view' = 'write') {
    const host = { browser: false, silent: false, hellos: () => f.sent.filter(message => message.type === 'guest.hello').length };
    const f = fakeChannel(message => message.type !== 'guest.hello' ? quiet(message) : host.silent ? undefined
      : { type: 'guest.capabilities', protocol: 1, features: host.browser ? ['chat', 'browser'] : ['chat'] }, { rights });
    return Object.assign(host, f);
  }

  it('finds a browser switched on after the entry, and lets it go once Host calls it unavailable', async () => {
    vi.useFakeTimers();
    const f = owner();
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    f.browser = true;
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.hellos()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(adapter.getState().browser).toBe(true);
    // A browser that is there is not asked about.
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.hellos()).toBe(2);
    // Still there: one hello clears the doubt.
    f.push({ type: 'browser.error', code: 'unavailable' });
    await vi.advanceTimersByTimeAsync(30000);
    expect([f.hellos(), adapter.getState().browser]).toEqual([3, true]);
    f.browser = false;
    f.push({ type: 'browser.error', code: 'unavailable' });
    await vi.advanceTimersByTimeAsync(5000);
    expect([f.hellos(), adapter.getState().browser]).toEqual([4, false]);
    f.browser = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect([f.hellos(), adapter.getState().browser]).toEqual([5, true]);
  });

  it('leaves a refusal on the screen for five seconds before asking whether there is a browser', async () => {
    vi.useFakeTimers();
    const f = owner();
    f.browser = true;
    await adapterWith(async () => f.channel).connect();
    await vi.advanceTimersByTimeAsync(4000);
    f.push({ type: 'browser.error', code: 'unavailable' });
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.hellos()).toBe(1);
    await vi.advanceTimersByTimeAsync(1001);
    expect(f.hellos()).toBe(2);
  });

  it('does not ask for a browser for a person who only watches', async () => {
    vi.useFakeTimers();
    const f = owner('view');
    await adapterWith(async () => f.channel).connect();
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.hellos()).toBe(1);
  });

  it('does not ask from a hidden page, and asks again once it is shown', async () => {
    vi.useFakeTimers();
    const page = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal('document', page);
    const f = owner();
    await adapterWith(async () => f.channel).connect();
    page.hidden = true;
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.hellos()).toBe(1);
    page.hidden = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.hellos()).toBe(2);
  });

  it('does not pile hellos up behind an unanswered one, and stops asking with the connection', async () => {
    vi.useFakeTimers();
    const f = owner();
    const adapter = adapterWith(async () => f.channel);
    await adapter.connect();
    f.silent = true;
    await vi.advanceTimersByTimeAsync(19000);
    expect(f.hellos()).toBe(2);
    adapter.leave();
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.hellos()).toBe(2);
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
