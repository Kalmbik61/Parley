import {
  connectLink, consumeLink, createLinkStore, GuestError, linkStoreId,
  type AppState, type GuestBrowserFrame, type GuestChannel, type GuestClientMessage, type GuestLocation, type GuestServerMessage,
  type GuestStorage, type LinkInvitation, type LinkRecord, type LinkStore, type NetworkState, type Platform, type Subscribable, type WebSocketLike,
} from '@parley/remote-client/guest';
import { guestBrowserFramePayloadSchema, guestClientMessageSchema, guestServerMessageSchema } from '@parley/protocol/remote';

export type GuestStatus = 'connecting' | 'connected' | 'reconnecting' | 'full' | 'expired' | 'revoked' | 'left' | 'elsewhere' | 'storage' | 'forgotten';
export interface GuestConnectionState {
  status: GuestStatus;
  browser: boolean;
  connectionId?: number;
  extendedInput?: boolean;
  rights?: 'write' | 'view';
  /** As the owner sees this person. */
  name?: string;
}
export interface GuestFramePayload { frame: GuestBrowserFrame; payload: Uint8Array; }
export interface GuestAdapter {
  exchange(message: GuestClientMessage): Promise<GuestServerMessage>;
  send(message: GuestClientMessage): void;
  subscribe(listener: (message: GuestServerMessage) => void): () => void;
  subscribeFrame(listener: (frame: GuestFramePayload) => void): () => void;
  getState(): GuestConnectionState;
  subscribeState(listener: () => void): () => void;
  /** The person asks: the conversation also moves here from another tab of this browser. */
  connect(): Promise<void>;
  dispose(): void;
  leave(): void;
}

function browserValue<T>(get: () => T, target: EventTarget, events: readonly string[]): Subscribable<T> {
  return {
    get,
    subscribe(listener) {
      const update = () => listener(get());
      for (const event of events) target.addEventListener(event, update);
      return () => { for (const event of events) target.removeEventListener(event, update); };
    },
  };
}
export function createBrowserPlatform(): Platform {
  return {
    // Guest credentials use the link store. Phone storage is deliberately unavailable.
    keyStore: { list: async () => [], put: async () => { throw new Error('guest only'); }, remove: async () => { throw new Error('guest only'); } },
    openSocket: url => {
      if (new URL(url).protocol !== 'wss:') throw new Error('secure guest transport required');
      return new WebSocket(url) as unknown as WebSocketLike;
    },
    random: n => crypto.getRandomValues(new Uint8Array(n)),
    appState: browserValue<AppState>(() => typeof document === 'undefined' || !document.hidden ? 'active' : 'background', typeof document === 'undefined' ? new EventTarget() : document, ['visibilitychange']),
    network: browserValue<NetworkState>(() => ({ online: typeof navigator === 'undefined' || navigator.onLine, kind: 'browser' }), globalThis, ['online', 'offline']),
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    allowLocalRelay: false,
  };
}

function matches(request: GuestClientMessage, response: GuestServerMessage): boolean {
  if (response.type === 'guest.error') return true;
  switch (request.type) {
    case 'guest.hello': return response.type === 'guest.capabilities';
    case 'link.feed': return response.type === 'link.feed';
    case 'chat.send': return (response.type === 'chat.ack' || response.type === 'chat.rejected') && response.clientMsgId === request.clientMsgId;
    case 'attachment.start': case 'attachment.chunk': case 'attachment.complete': case 'attachment.cancel':
      return response.type === 'attachment.ack' && response.attachmentId === request.attachmentId
        && (request.type !== 'attachment.chunk' || response.index === request.index + 1);
    default: return false;
  }
}

/** What one tab tells the others of the same link: it takes the conversation, or the browser has forgotten the link. */
interface TabWord { at: number; forgotten?: boolean }
/** One clock for the tabs of a browser. */
const now = () => performance.timeOrigin + performance.now();

/** The browser refused to write the key: not the network, and no retry helps. Carries no address and no key. */
export class KeyNotSaved extends Error {
  constructor() { super('guest storage unavailable'); this.name = 'KeyNotSaved'; }
}
/** Another tab made this browser forget the link: entering on would silently take one more place. */
export class KeyForgotten extends Error {
  constructor() { super('guest key forgotten'); this.name = 'KeyForgotten'; }
}

/** One transport reader; uncorrelated guest.error requires serial request/response operations. */
export function createGuestAdapter(options: {
  platform: Platform;
  /** One connection by the link: the first entry and every return are the same. `wanted` turns false once this attempt is given up. */
  open: (wanted: () => boolean) => Promise<GuestChannel>;
  /** The same channel name in every tab of this link; the tab that asked last has the conversation. */
  tabs?: BroadcastChannel;
}): GuestAdapter {
  const { platform, open, tabs } = options;
  let state: GuestConnectionState = { status: 'connecting', browser: false, connectionId: 0 };
  const events = new Set<(message: GuestServerMessage) => void>();
  const states = new Set<() => void>();
  const frames = new Set<(frame: GuestFramePayload) => void>();
  let channel: GuestChannel | undefined;
  let disposed = false;
  let epoch = 0;
  let opening: number | undefined;
  let retry: unknown;
  let watch: unknown;
  /** When Host first said the browser is unavailable: a later hello tells whether there is one still. */
  let doubtAt: number | undefined;
  let retryMs = 1000;
  let queue = Promise.resolve();
  let pending: { request: GuestClientMessage; resolve: (message: GuestServerMessage) => void; reject: (error: Error) => void; timer: unknown } | undefined;
  const set = (patch: Partial<GuestConnectionState>) => {
    state = { ...state, ...patch };
    for (const listener of states) listener();
  };
  const rejectPending = () => {
    const request = pending; pending = undefined;
    if (request) { platform.clearTimeout(request.timer); request.reject(new Error('guest connection unavailable')); }
  };
  function stop() {
    epoch++;
    platform.clearTimeout(retry);
    platform.clearTimeout(watch);
    doubtAt = undefined;
    channel?.close(); channel = undefined;
    rejectPending();
  }
  /** Ends without coming back by itself. */
  function end(status: Exclude<GuestStatus, 'connecting' | 'connected' | 'reconnecting'>) {
    stop();
    set({ status, browser: false });
  }
  function lost() {
    if (disposed) return;
    stop();
    set({ status: 'reconnecting', browser: false });
    retry = platform.setTimeout(() => { void start(); }, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }
  function request(message: GuestClientMessage): Promise<GuestServerMessage> {
    const parsed = guestClientMessageSchema.parse(message);
    const gen = epoch;
    const result = queue.then(() => new Promise<GuestServerMessage>((resolve, reject) => {
      if (disposed || !channel || gen !== epoch) { reject(new Error('guest connection unavailable')); return; }
      pending = { request: parsed, resolve, reject, timer: platform.setTimeout(lost, 15000) };
      try { channel.sendMessage(parsed); } catch { lost(); }
    }));
    queue = result.then(() => {}, () => {});
    return result;
  }
  const hello = () => request({ type: 'guest.hello', protocol: 1 });
  /** The owner may switch the browser on after the entry, and only a hello asks for it. One timer: the next waits for the answer. */
  function watchBrowser(gen: number) {
    watch = platform.setTimeout(() => {
      // The confirming answer takes the message off the screen: the person gets 5 s to read it first.
      const doubted = doubtAt !== undefined && platform.now() - doubtAt >= 5000;
      const ask = state.rights === 'write' && (!state.browser || doubted) && platform.appState.get() === 'active';
      void (ask ? hello() : Promise.resolve()).then(() => { if (gen === epoch) watchBrowser(gen); }, () => {});
    }, 5000);
  }
  async function read(current: GuestChannel, gen: number) {
    try {
      while (!disposed && gen === epoch) {
        const bytes = await current.receive(2147483647);
        if (disposed || gen !== epoch) return;
        if (bytes[0] === 0) {
          if (!current.receiveFrame) throw new Error('guest binary transport unavailable');
          const frame = current.receiveFrame(bytes);
          if (frame) {
            const validated = guestBrowserFramePayloadSchema.parse(frame);
            for (const listener of frames) listener(validated);
          }
          continue;
        }
        const message = guestServerMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        if (message.type === 'guest.error' && (message.code === 'revoked' || message.code === 'expired')) { end(message.code); return; }
        if (message.type === 'guest.capabilities') { doubtAt = undefined; set({ browser: message.features.includes('browser') }); }
        if (message.type === 'browser.error' && message.code === 'unavailable') doubtAt ??= platform.now();
        if (message.type === 'link.feed' && message.rights !== state.rights) {
          set({ rights: message.rights });
          // The browser is given by rights, and only a hello asks for it.
          void hello().catch(() => {});
        }
        const waiting = pending;
        if (waiting && matches(waiting.request, message)) {
          pending = undefined; platform.clearTimeout(waiting.timer);
          waiting.resolve(message);
        }
        for (const listener of events) listener(message);
      }
    } catch { if (gen === epoch) lost(); }
  }
  async function start(): Promise<void> {
    if (disposed || channel || opening === epoch) return;
    platform.clearTimeout(retry);
    const gen = ++epoch;
    opening = gen;
    if (state.status !== 'reconnecting') set({ status: 'connecting' });
    try {
      const opened = await open(() => !disposed && gen === epoch);
      if (disposed || gen !== epoch) { opened.close(); return; }
      channel = opened;
      set({ connectionId: (state.connectionId ?? 0) + 1, rights: opened.rights, name: opened.name });
      void read(opened, gen);
      const capabilities = await hello();
      if (capabilities.type !== 'guest.capabilities' || !capabilities.features.includes('chat')) throw new Error('guest unavailable');
      retryMs = 1000;
      set({ status: 'connected', extendedInput: true });
      watchBrowser(gen);
    } catch (error) {
      if (gen !== epoch) return;
      const refused = error instanceof GuestError ? error.refused : undefined;
      if (error instanceof KeyNotSaved) end('storage');
      else if (error instanceof KeyForgotten) end('forgotten');
      else if (refused === 'full' || refused === 'expired' || refused === 'revoked') end(refused);
      else lost();
    }
  }
  /** When this tab asked last; a claim made before that, still on its way, takes nothing away. */
  let claimed = 0;
  if (tabs) tabs.onmessage = event => {
    const { at, forgotten } = event.data as TabWord;
    if (claimed === 0 || at <= claimed) return;
    if (forgotten) end('forgotten');
    else if (state.status === 'connecting' || state.status === 'connected' || state.status === 'reconnecting') end('elsewhere');
  };
  return {
    exchange: request,
    send(message) {
      if (!channel || state.status !== 'connected' || disposed) throw new Error('guest connection unavailable');
      try { channel.sendMessage(guestClientMessageSchema.parse(message)); } catch (error) { lost(); throw error; }
    },
    subscribe(listener) { events.add(listener); return () => { events.delete(listener); }; },
    subscribeFrame(listener) { frames.add(listener); return () => { frames.delete(listener); }; },
    getState: () => state,
    subscribeState(listener) { states.add(listener); return () => { states.delete(listener); }; },
    connect() {
      if (disposed) return Promise.resolve();
      claimed = now();
      tabs?.postMessage({ at: claimed } satisfies TabWord);
      retryMs = 1000;
      return start();
    },
    leave() { if (!disposed) end('left'); },
    dispose() {
      disposed = true; stop();
      if (tabs) { tabs.onmessage = null; tabs.close(); }
      events.clear(); frames.clear(); states.clear();
    },
  };
}

export interface GuestDoor {
  /** `none` — no usable link here; `storage` — this browser does not keep data. */
  kind: 'link' | 'none' | 'storage';
  /** The name this browser entered this link with: the page goes in without asking. */
  name: string | null;
  open(name: string): GuestAdapter;
  /** Erases the key of this browser: a new entry is a new person and needs a free place. Rejects if the key stayed. */
  forget(): Promise<void>;
  close(): void;
}

const closedDoor = (kind: 'none' | 'storage'): GuestDoor => ({ kind, name: null, open: () => { throw new Error('no link'); }, forget: async () => {}, close() {} });

/** The secret leaves the address bar before anything else; without it the last link of this browser is opened. */
export function readGuestDoor({ location, storage, platform, connect = connectLink, locks = globalThis.navigator?.locks }: {
  location: GuestLocation;
  /** A function: a browser that forbids storage throws already on access. */
  storage: () => GuestStorage;
  platform: Platform;
  connect?: typeof connectLink;
  /** Web Locks: the tabs of one browser enter a link one at a time. */
  locks?: LockManager;
}): GuestDoor {
  const { origin } = location;
  let invitation: LinkInvitation | undefined;
  if (new URL(location.href).hash) {
    try { invitation = consumeLink(location, origin); } catch { return closedDoor('none'); }
  } else if (location.href !== `${origin}/`) return closedDoor('none');
  let values: GuestStorage;
  let store: LinkStore;
  let record: LinkRecord | null = null;
  const lastKey = `parley-link/last:${origin}`;
  try {
    values = storage();
    values.setItem('parley-link/probe', '1');
    values.removeItem('parley-link/probe');
    store = createLinkStore(values, origin);
  } catch { return closedDoor('storage'); }
  try {
    const known = invitation ? linkStoreId(invitation) : values.getItem(lastKey);
    if (known) record = store.get(known);
  } catch { record = null; }
  const target = invitation ?? record;
  if (!target) return closedDoor('none');
  const id = linkStoreId(target);
  const channel = () => typeof BroadcastChannel === 'function' ? new BroadcastChannel(`parley-link:${id}`) : undefined;
  const inTurn = <T,>(run: () => Promise<T>): Promise<T> => locks ? locks.request(`parley-link:${id}`, run) as Promise<T> : run();
  let adapter: GuestAdapter | undefined;
  /** This tab has seen the key: if it is gone, the browser was told to forget the link. */
  let known = record !== null;
  /** One entry: from reading the key to Host's answer. The live connection holds no lock. */
  const enter = async (name: string, wanted: () => boolean): Promise<GuestChannel> => {
    // A tab pushed out while it waited for its turn, or in the middle of the entry, takes no place and writes nothing.
    if (!wanted()) throw new GuestError();
    if (known && !store.get(id)) throw new KeyForgotten();
    let unsaved = false;
    const guarded: LinkStore = {
      get: name => store.get(name),
      remove: name => store.remove(name),
      put(value) {
        if (!wanted()) throw new GuestError();
        try { store.put(value); } catch (error) { unsaved = true; throw error; }
      },
    };
    try { return await connect(platform, guarded, target, name, origin); }
    catch (error) { throw unsaved ? new KeyNotSaved() : error; }
    finally {
      try { if (store.get(id)) { known = true; values.setItem(lastKey, id); } } catch { /* The next visit needs the full link. */ }
    }
  };
  return {
    kind: 'link',
    name: record?.name ?? null,
    open(name) {
      adapter?.dispose();
      const tabs = channel();
      adapter = createGuestAdapter({
        platform,
        ...(tabs ? { tabs } : {}),
        open: async wanted => {
          known ||= store.get(id) !== null;
          return inTurn(() => enter(name, wanted));
        },
      });
      return adapter;
    },
    async forget() {
      adapter?.dispose();
      const tabs = channel();
      try {
        // The other tabs give up first; one in the middle of an entry finishes writing before the key goes.
        tabs?.postMessage({ at: now() } satisfies TabWord);
        await inTurn(async () => {
          store.remove(id);
          if (values.getItem(lastKey) === id) values.removeItem(lastKey);
        });
        tabs?.postMessage({ at: now(), forgotten: true } satisfies TabWord);
      } finally { tabs?.close(); }
    },
    close() { adapter?.dispose(); },
  };
}
