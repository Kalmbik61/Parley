import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import {
  relayErrorFrame, relayIncomingFrame, relayOkFrame, guestRelayFrame, guestHostFrame,
  GUEST_RELAY_PROTOCOL_HEADER, GUEST_RELAY_PROTOCOL_VERSION,
} from '@parley/protocol/remote';
import type { BridgeLog } from './log.js';

export type RelayState = 'connecting' | 'connected' | 'error' | 'stopped';

export interface RelayIncoming {
  stream: string;
  kind: 'connect' | 'pair';
  device?: string;
}

export interface RelayRoute {
  routeId: string;
  routeSecret: string;
}

export interface RelayGuestRoute {
  route: string;
  /** What `route` was made from, together with the route of this Bridge (`guestRouteSeed`). */
  salt: string;
  expiresAt: number;
  webOrigin: string;
}
export type RelayGuestSupport = 'unknown' | 'supported' | 'unsupported';

export interface RelayLinkOptions {
  /** `ws://` or `wss://` base from `relayUrlFor(r, {allowLocal: true})`. */
  relayUrl: string;
  /** Current route; read on every (re)connect, so a reset takes effect with `reconnect()`. */
  route(): RelayRoute;
  /** Full device list, sent after every `ok` (spec §6.3). */
  devices(): { device: string; tokenHash: string }[];
  onIncoming(incoming: RelayIncoming): void;
  onGuestIncoming?(incoming: { stream: string; route: string }): void;
  onState?(state: RelayState): void;
  log: BridgeLog;
  backoff?: { initialMs: number; maxMs: number };
  /** No `ok` within this time → reconnect. */
  helloTimeoutMs?: number;
  /** WS ping on the authenticated control socket (spec §6.4); default 25 s. */
  pingIntervalMs?: number;
  /** No pong within this time → the socket is cut and the link reconnects; default 60 s. */
  pongTimeoutMs?: number;
}

export interface RelayLink {
  start(): void;
  stop(): Promise<void>;
  readonly state: RelayState;
  readonly guestSupport: RelayGuestSupport;
  /** True only after Relay's matching ACK; never replayed after loss of control. */
  registerGuest(route: RelayGuestRoute): Promise<boolean>;
  unregisterGuest(route: string): Promise<boolean>;
  /**
   * Sends the device list (default: `devices()`); resolves `true` once written to an authenticated control socket,
   * `false` when not connected — the list then goes out after the next `ok` anyway. The relay does not acknowledge.
   */
  sendDevices(list?: { device: string; tokenHash: string }[]): Promise<boolean>;
  /** Opens or closes the pairing offer; remembered and re-sent after every `ok` while it has not expired. */
  setOffer(offer: { lookup: string; exp: number } | null): void;
  /** Drops the control socket and connects again with the current `route()`. */
  reconnect(): void;
  /** Opens `/v1/accept` for a stream and sends `accept`; the relay splices it with the phone. */
  accept(stream: string): WebSocket;
  /** Turns away a guest that waits for `accept`. */
  refuseGuest(stream: string): void;
}

const parse = (data: RawData, isBinary: boolean): unknown => {
  if (isBinary) return undefined;
  try {
    return JSON.parse(
      Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Buffer.from(data as ArrayBuffer).toString('utf8'),
    );
  } catch {
    return undefined;
  }
};

/** Control connection of the bridge to `/v1/host` (spec §6.3), reconnecting with jittered backoff. */
export function createRelayLink(options: RelayLinkOptions): RelayLink {
  const { log } = options;
  const backoff = options.backoff ?? { initialMs: 1_000, maxMs: 30_000 };
  const helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
  const pingIntervalMs = options.pingIntervalMs ?? 25_000;
  const pongTimeoutMs = options.pongTimeoutMs ?? 60_000;
  const base = options.relayUrl.replace(/\/+$/, '');
  let ws: WebSocket | null = null;
  let state: RelayState = 'stopped';
  let authed = false;
  let attempt = 0;
  let retry: NodeJS.Timeout | null = null;
  let offer: { lookup: string; exp: number } | null = null;
  let running = false;
  let guestSupport: RelayGuestSupport = 'unknown';
  const guestRoutes = new Map<string, number>();
  const guestRequests = new Map<string, {
    route: string; ack: 'guest.registered' | 'guest.unregistered';
    finish: (accepted: boolean) => void;
  }>();
  const clearGuests = (): void => {
    guestSupport = 'unknown';
    guestRoutes.clear();
    for (const request of guestRequests.values()) request.finish(false);
    guestRequests.clear();
  };

  const setState = (next: RelayState): void => {
    if (state === next) return;
    state = next;
    options.onState?.(next);
  };

  const sendJson = (body: object): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = ws;
      if (!socket || !authed || socket.readyState !== WebSocket.OPEN) return resolve(false);
      socket.send(JSON.stringify(body), (error) => resolve(!error));
    });

  const guestRequest = (route: string, body: object, ack: 'guest.registered' | 'guest.unregistered'): Promise<boolean> => {
    for (const [route, expiresAt] of guestRoutes) if (expiresAt <= Date.now()) guestRoutes.delete(route);
    if (!authed || guestSupport !== 'supported' || guestRequests.size >= 16) return Promise.resolve(false);
    // The Relay takes the frames in order: a route being removed has already given its place back.
    const registering = [...guestRequests.values()].filter(request => request.ack === 'guest.registered').length;
    if (ack === 'guest.registered' && guestRoutes.size + registering >= 16) return Promise.resolve(false);
    if ([...guestRequests.values()].some(request => request.route === route)) return Promise.resolve(false);
    const requestId = randomUUID();
    const frame = { v: 1, ...body, requestId, route };
    const parsed = guestHostFrame.safeParse(frame);
    if (!parsed.success) return Promise.resolve(false);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        // A lost ACK leaves remote state uncertain. Drop control so no unconfirmed route survives.
        const socket = ws;
        clearGuests();
        if (socket) drop(socket);
      }, helloTimeoutMs);
      timer.unref();
      guestRequests.set(requestId, { route, ack, finish: accepted => {
        clearTimeout(timer);
        guestRequests.delete(requestId);
        if (parsed.data.t === 'guest.register' && parsed.data.expiresAt <= Date.now()) accepted = false;
        if (accepted && parsed.data.t === 'guest.register') guestRoutes.set(route, parsed.data.expiresAt);
        resolve(accepted);
      } });
      void sendJson(frame).then(sent => {
        if (!sent) guestRequests.get(requestId)?.finish(false);
      });
    });
  };

  const sendOffer = (): void => {
    if (offer && offer.exp > Date.now())
      void sendJson({ v: 1, t: 'offer', lookup: offer.lookup, exp: offer.exp });
  };

  function schedule(delayMs?: number): void {
    if (!running || retry) return;
    const cap = Math.min(backoff.maxMs, backoff.initialMs * 2 ** attempt);
    attempt += 1;
    const delay = delayMs ?? Math.round(cap / 2 + (Math.random() * cap) / 2);
    retry = setTimeout(() => {
      retry = null;
      connect();
    }, delay);
    retry.unref();
  }

  function drop(socket: WebSocket): void {
    socket.removeAllListeners('message');
    socket.on('error', () => {});
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
      socket.terminate();
  }

  function connect(): void {
    if (!running) return;
    setState('connecting');
    authed = false;
    clearGuests();
    const { routeId, routeSecret } = options.route();
    const socket = new WebSocket(`${base}/v1/host`, { perMessageDeflate: false,
      headers: { [GUEST_RELAY_PROTOCOL_HEADER]: GUEST_RELAY_PROTOCOL_VERSION } });
    ws = socket;
    // Timers belong to this socket (critic m6): a late `close` of an older socket cannot clear a newer one's.
    let helloTimer: NodeJS.Timeout | null = null;
    let pingTimer: NodeJS.Timeout | null = null;
    let pongDeadline: NodeJS.Timeout | null = null;
    const clearTimers = (): void => {
      if (helloTimer) clearTimeout(helloTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (pongDeadline) clearTimeout(pongDeadline);
      helloTimer = pingTimer = pongDeadline = null;
    };
    // Liveness (critic M1): after a sleep or a network change the relay's FIN may never arrive, and a bridge that
    // only writes on changes would think itself connected forever. No pong for `pongTimeoutMs` → cut and reconnect.
    const armPongDeadline = (): void => {
      if (pongDeadline) clearTimeout(pongDeadline);
      pongDeadline = setTimeout(() => {
        log.warn('relay.pong-timeout');
        socket.terminate();
      }, pongTimeoutMs);
      pongDeadline.unref();
    };
    socket.on('error', () => {});
    let supportsGuest = false;
    socket.on('upgrade', (response) => {
      supportsGuest = response.headers[GUEST_RELAY_PROTOCOL_HEADER.toLowerCase()] === GUEST_RELAY_PROTOCOL_VERSION;
      response.socket.setKeepAlive(true, 30_000);
    });
    socket.on('pong', () => {
      if (pongDeadline) armPongDeadline();
    });
    socket.on('open', () => {
      socket.send(JSON.stringify({ v: 1, t: 'hello', route: routeId, secret: routeSecret }));
      helloTimer = setTimeout(() => {
        log.warn('relay.hello-timeout');
        drop(socket);
      }, helloTimeoutMs);
      helloTimer.unref();
    });
    socket.on('message', (data, isBinary) => {
      if (ws !== socket) return;
      const json = parse(data, isBinary);
      if (!authed) {
        if (relayOkFrame.safeParse(json).success) {
          if (helloTimer) clearTimeout(helloTimer);
          helloTimer = null;
          armPongDeadline();
          pingTimer = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.ping();
          }, pingIntervalMs);
          pingTimer.unref();
          authed = true;
          guestSupport = supportsGuest ? 'supported' : 'unsupported';
          attempt = 0;
          setState('connected');
          log.info('relay.connected');
          void sendJson({ v: 1, t: 'devices', list: options.devices() });
          sendOffer();
          return;
        }
        const error = relayErrorFrame.safeParse(json);
        log.warn('relay.refused', { code: error.success ? error.data.code : 'malformed' });
        setState('error');
        drop(socket);
        return;
      }
      const guest = guestRelayFrame.safeParse(json);
      if (guest.success) {
        const frame = guest.data;
        if (frame.t === 'incoming') {
          if ((guestRoutes.get(frame.route) ?? 0) > Date.now()) options.onGuestIncoming?.({ stream: frame.stream, route: frame.route });
        } else {
          const request = guestRequests.get(frame.requestId);
          if (request?.route === frame.route && (frame.t === request.ack || frame.t === 'guest.registration_error'))
            request.finish(frame.t === request.ack);
        }
        return;
      }
      const incoming = relayIncomingFrame.safeParse(json);
      if (incoming.success) {
        const frame = incoming.data;
        options.onIncoming(
          frame.kind === 'connect'
            ? { stream: frame.stream, kind: 'connect', device: frame.device }
            : { stream: frame.stream, kind: 'pair' },
        );
        return;
      }
      const error = relayErrorFrame.safeParse(json);
      log.warn('relay.error', { code: error.success ? error.data.code : 'malformed' });
    });
    socket.on('close', (code) => {
      clearTimers();
      if (ws !== socket) return;
      ws = null;
      authed = false;
      clearGuests();
      if (!running) return;
      // 4000: a newer bridge took the route over (spec §6.3); try again only after the longest pause.
      if (code === 4000) log.warn('relay.evicted');
      if (state !== 'error') setState('connecting');
      schedule(code === 4000 ? backoff.maxMs : undefined);
    });
  }

  return {
    get guestSupport() { return guestSupport; },
    registerGuest(route) {
      return guestRequest(route.route, { t: 'guest.register', salt: route.salt, expiresAt: route.expiresAt, webOrigin: route.webOrigin }, 'guest.registered');
    },
    unregisterGuest(route) {
      guestRoutes.delete(route);
      for (const request of guestRequests.values()) if (request.route === route) request.finish(false);
      return guestRequest(route, { t: 'guest.unregister' }, 'guest.unregistered');
    },
    refuseGuest(stream) { void sendJson({ v: 1, t: 'guest.refuse', stream }); },
    get state() {
      return state;
    },
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      connect();
    },
    async stop() {
      running = false;
      if (retry) clearTimeout(retry);
      retry = null;
      const socket = ws;
      ws = null;
      authed = false;
      clearGuests();
      setState('stopped');
      if (socket) {
        await new Promise<void>((resolve) => {
          if (socket.readyState === WebSocket.CLOSED) return resolve();
          socket.once('close', () => resolve());
          socket.close(1000);
          setTimeout(() => {
            socket.terminate();
            resolve();
          }, 1000).unref();
        });
      }
    },
    sendDevices(list) {
      return sendJson({ v: 1, t: 'devices', list: list ?? options.devices() });
    },
    setOffer(next) {
      offer = next;
      if (next) sendOffer();
      else void sendJson({ v: 1, t: 'offer', lookup: null });
    },
    reconnect() {
      if (!running) return;
      const socket = ws;
      ws = null;
      authed = false;
      clearGuests();
      if (socket) drop(socket);
      if (retry) clearTimeout(retry);
      retry = null;
      attempt = 0;
      connect();
    },
    accept(stream) {
      const { routeId, routeSecret } = options.route();
      const socket = new WebSocket(`${base}/v1/accept`, { perMessageDeflate: false });
      socket.on('error', () => {});
      socket.once('open', () => {
        socket.send(
          JSON.stringify({ v: 1, t: 'accept', route: routeId, secret: routeSecret, stream }),
        );
      });
      return socket;
    },
  };
}
