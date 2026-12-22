import {
  connectGuest, consumeGuestInvitation,
  type AppState, type GuestBrowserFrame, type GuestChannel, type GuestClientMessage, type GuestInvitation,
  type GuestKeyStore, type GuestLocation, type GuestRecord, type GuestServerMessage,
  type GuestStorage, type NetworkState, type Platform, type Subscribable, type WebSocketLike,
} from '@parley/remote-client/guest';
import { b64urlDecode, guestExpirySchema, guestBrowserFramePayloadSchema, guestClientMessageSchema, guestServerMessageSchema } from '@parley/protocol/remote';

export type GuestStatus = 'ready' | 'connecting' | 'preparing' | 'connected' | 'reconnecting' | 'revoked' | 'expired' | 'unavailable' | 'left';
export interface GuestConnectionState {
  status: GuestStatus;
  browser: boolean;
  connectionId?: number;
  extendedInput?: boolean;
}
export interface GuestFramePayload { frame: GuestBrowserFrame; payload: Uint8Array; }
export interface GuestAdapter {
  exchange(message: GuestClientMessage): Promise<GuestServerMessage>;
  send(message: GuestClientMessage): void;
  subscribe(listener: (message: GuestServerMessage) => void): () => void;
  subscribeFrame(listener: (frame: GuestFramePayload) => void): () => void;
  getState(): GuestConnectionState;
  subscribeState(listener: () => void): () => void;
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
    // Guest credentials use GuestKeyStore. Phone storage is deliberately unavailable.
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
export class GuestEntryError extends Error {
  constructor(readonly status: 'expired' | 'unavailable') { super('guest invitation unavailable'); }
}
export const guestReturnKey = (origin: string) => `parley-guest/return:${origin}`;
/** Consume the fragment before the first await and retain only an opaque return pointer. */
export async function readGuestEntry(location: GuestLocation, storage: GuestStorage, store: GuestKeyStore, now: number): Promise<GuestInvitation | GuestRecord | null> {
  const fragment = new URL(location.href).hash;
  if (fragment) {
    let invitation: GuestInvitation;
    try { invitation = consumeGuestInvitation(location, location.origin, now); }
    catch {
      // Display only: failed admission never returns credentials or opens the network.
      let expired = false;
      try {
        if (fragment.length <= 8192) {
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(fragment.slice(1)))) as { expiresAt?: unknown } | null;
          const expiry = guestExpirySchema.safeParse(value?.expiresAt);
          expired = expiry.success && expiry.data <= now;
        }
      } catch { /* Malformed invitations use the generic unavailable state. */ }
      throw new GuestEntryError(expired ? 'expired' : 'unavailable');
    }
    storage.setItem(guestReturnKey(location.origin), invitation.routeId);
    return invitation;
  }
  if (location.href !== `${location.origin}/` || !location.origin.startsWith('https://')) return null;
  const route = storage.getItem(guestReturnKey(location.origin));
  return route === null ? null : store.get(route);
}

function matches(request: GuestClientMessage, response: GuestServerMessage): boolean {
  if (response.type === 'guest.error') return true;
  switch (request.type) {
    case 'guest.hello': return response.type === 'guest.capabilities';
    case 'guest.enter': return response.type === 'guest.bound';
    case 'guest.resume': case 'chat.history': return response.type === 'chat.history';
    case 'chat.send': return (response.type === 'chat.ack' || response.type === 'chat.rejected') && response.clientMsgId === request.clientMsgId;
    case 'attachment.get': return response.type === 'attachment.chunk' && response.attachmentId === request.attachmentId && response.index === (request.index ?? 0);
    case 'attachment.start': case 'attachment.chunk': case 'attachment.complete': case 'attachment.cancel':
      return response.type === 'attachment.ack' && response.attachmentId === request.attachmentId
        && (request.type !== 'attachment.chunk' || response.index === request.index + 1);
    default: return false;
  }
}

function isExtendedHistory(request: GuestClientMessage): request is Extract<GuestClientMessage, { type: 'chat.history' }> {
  return request.type === 'chat.history' && (request.includePreview === true || request.includeAgent === true || request.includeParticipant === true);
}

function asksActivity(request: GuestClientMessage): boolean {
  return request.type === 'chat.history' && request.includeActivity === true;
}

/** One transport reader; uncorrelated guest.error requires serial request/response operations. */
export function createGuestAdapter(options: {
  platform: Platform; store: GuestKeyStore; entry: GuestInvitation | GuestRecord; origin: string;
  connect?: typeof connectGuest;
  onForget?: () => void;
}): GuestAdapter {
  const { platform, store, origin } = options;
  const { routeId, admissionId, generation, expiresAt } = options.entry;
  let entry: GuestInvitation | GuestRecord | undefined = options.entry;
  const connectClient = options.connect ?? connectGuest;
  const onForget = options.onForget;
  let extended: 'unknown' | 'supported' | 'unsupported' = 'unknown';
  // The newest field has its own step: a Host from before it closes the channel on it and keeps the other extensions.
  let activityUnsupported = false;
  let activitySupported = false;
  let state: GuestConnectionState = { status: 'ready', browser: false, extendedInput: false };
  const events = new Set<(message: GuestServerMessage) => void>();
  const states = new Set<() => void>();
  const frames = new Set<(frame: GuestFramePayload) => void>();
  let channel: GuestChannel | undefined;
  let disposed = false;
  let terminal = false;
  let epoch = 0;
  let retry: unknown;
  let preparation: unknown;
  let expiry: unknown;
  let retryMs = 1000;
  let connectionId = 0;
  let queue = Promise.resolve();
  let connecting: Promise<void> | undefined;
  let pending: { request: GuestClientMessage; resolve: (message: GuestServerMessage) => void; reject: (error: Error) => void; timer: unknown } | undefined;
  const setState = (status: GuestStatus, browser = state.browser) => {
    state = { status, browser, connectionId, extendedInput: extended === 'supported' };
    for (const listener of states) listener();
  };
  const rejectPending = () => {
    const request = pending; pending = undefined;
    if (request) { platform.clearTimeout(request.timer); request.reject(new Error('guest connection unavailable')); }
  };
  function stop() {
    epoch++;
    platform.clearTimeout(retry); platform.clearTimeout(preparation);
    channel?.close(); channel = undefined;
    rejectPending();
  }
  function finish(status: 'revoked' | 'expired' | 'unavailable' | 'left') {
    if (terminal || disposed) return;
    terminal = true; stop(); platform.clearTimeout(expiry);
    void store.remove(routeId).catch(() => {});
    try { onForget?.(); } catch { /* Storage may already be unavailable. */ }
    entry = undefined;
    events.clear(); frames.clear();
    setState(status, false);
    states.clear();
  }
  function lost() {
    if (disposed || terminal) return;
    if (pending && asksActivity(pending.request) && !activitySupported) activityUnsupported = true;
    else if (extended === 'unknown' && pending && isExtendedHistory(pending.request)) extended = 'unsupported';
    stop();
    if (expiresAt <= platform.now()) { finish('expired'); return; }
    setState('reconnecting', false);
    retry = platform.setTimeout(() => { void connect(); }, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }
  function request(message: GuestClientMessage): Promise<GuestServerMessage> {
    const parsed = guestClientMessageSchema.parse(message);
    const gen = epoch;
    const result = queue.then(() => new Promise<GuestServerMessage>((resolve, reject) => {
      if (disposed || terminal || !channel || gen !== epoch) { reject(new Error('guest connection unavailable')); return; }
      let outgoing: GuestClientMessage = parsed;
      if (extended === 'unsupported' && parsed.type === 'chat.history' && isExtendedHistory(parsed)) {
        outgoing = { type: 'chat.history', afterSeq: parsed.afterSeq, limit: parsed.limit };
      } else if (activityUnsupported && parsed.type === 'chat.history') {
        outgoing = { ...parsed };
        delete outgoing.includeActivity;
      }
      pending = { request: outgoing, resolve, reject, timer: platform.setTimeout(lost, 15000) };
      try { channel.sendMessage(outgoing); } catch { lost(); }
    }));
    queue = result.then(() => {}, () => {});
    return result;
  }
  async function read(current: GuestChannel, gen: number) {
    try {
      while (!disposed && !terminal && gen === epoch) {
        const bytes = await current.receive(2147483647);
        if (disposed || terminal || gen !== epoch) return;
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
        if (message.type === 'guest.capabilities') setState(state.status, message.features.includes('browser'));
        if (message.type === 'guest.state') {
          if (message.admissionId !== admissionId || message.generation !== generation) throw new Error('guest generation mismatch');
          if (message.state === 'revoked' || message.state === 'expired') { finish(message.state); return; }
          if (message.state === 'replacement_required') { finish('unavailable'); return; }
        }
        if (message.type === 'guest.error' && (message.code === 'revoked' || message.code === 'expired')) { finish(message.code); return; }
        const waiting = pending;
        if (waiting && matches(waiting.request, message)) {
          pending = undefined; platform.clearTimeout(waiting.timer);
          const refused = message.type === 'guest.error' && (message.code === 'bad_request' || message.code === 'unsupported_version');
          const activity = asksActivity(waiting.request);
          if (activity && message.type === 'chat.history') activitySupported = true;
          if (activity && refused && !activitySupported) activityUnsupported = true;
          else if (extended === 'unknown' && isExtendedHistory(waiting.request)) {
            if (message.type === 'chat.history') { extended = 'supported'; setState(state.status); }
            else if (refused) extended = 'unsupported';
          }
          waiting.resolve(message);
        }
        for (const listener of events) listener(message);
      }
    } catch { if (gen === epoch) lost(); }
  }
  async function enter() {
    const bound = await request({ type: 'guest.enter' });
    if (bound.type !== 'guest.bound' || bound.admissionId !== admissionId || bound.generation !== generation) throw new Error('guest unavailable');
    if (bound.state === 'active') {
      if (state.status === 'preparing') {
        const capabilities = await request({ type: 'guest.hello', protocol: 1 });
        if (capabilities.type !== 'guest.capabilities' || !capabilities.features.includes('chat')) throw new Error('guest unavailable');
      }
      retryMs = 1000; setState('connected');
    }
    else {
      setState('preparing');
      preparation = platform.setTimeout(() => {
        const gen = epoch;
        void enter().catch(() => { if (gen === epoch) lost(); });
      }, 1000);
    }
  }
  function connect(): Promise<void> {
    if (disposed || terminal) return Promise.resolve();
    if (connecting) return connecting;
    if (channel) return Promise.resolve();
    platform.clearTimeout(retry);
    if (expiresAt <= platform.now()) { finish('expired'); return Promise.resolve(); }
    const gen = ++epoch;
    if (state.status !== 'reconnecting') setState('connecting');
    connecting = (async () => {
      try {
        const saved = await store.get(routeId);
        if (disposed || terminal || gen !== epoch) return;
        if (saved) entry = saved;
        const candidate = entry;
        if (!candidate) return;
        const opened = await connectClient(platform, store, candidate, origin);
        if (disposed || terminal || gen !== epoch) {
          opened.close();
          if (terminal) await store.remove(routeId).catch(() => {});
          return;
        }
        channel = opened;
        connectionId++;
        // The saved record replaces the one-use secret as soon as binding succeeds.
        const record = await store.get(routeId);
        if (disposed || terminal || gen !== epoch) { if (terminal) await store.remove(routeId).catch(() => {}); return; }
        if (!record) throw new Error('guest binding not saved');
        entry = record;
        void read(opened, gen);
        const capabilities = await request({ type: 'guest.hello', protocol: 1 });
        if (capabilities.type !== 'guest.capabilities' || !capabilities.features.includes('chat')) throw new Error('guest unavailable');
        setState(state.status, capabilities.features.includes('browser'));
        await enter();
      } catch {
        if (terminal) await store.remove(routeId).catch(() => {});
        if (gen === epoch) lost();
      }
      finally { connecting = undefined; }
    })();
    return connecting;
  }
  const armExpiry = () => {
    const remaining = expiresAt - platform.now();
    if (remaining <= 0) finish('expired');
    else expiry = platform.setTimeout(armExpiry, Math.min(remaining, 2147483647));
  };
  armExpiry();
  return {
    exchange: request,
    send(message) {
      if (!channel || state.status !== 'connected' || disposed || terminal) throw new Error('guest connection unavailable');
      try { channel.sendMessage(guestClientMessageSchema.parse(message)); } catch (error) { lost(); throw error; }
    },
    subscribe(listener) { events.add(listener); return () => { events.delete(listener); }; },
    subscribeFrame(listener) { frames.add(listener); return () => { frames.delete(listener); }; },
    getState: () => state,
    subscribeState(listener) { states.add(listener); return () => { states.delete(listener); }; },
    connect,
    leave() { finish('left'); },
    dispose() { disposed = true; stop(); entry = undefined; platform.clearTimeout(expiry); events.clear(); frames.clear(); states.clear(); },
  };
}
