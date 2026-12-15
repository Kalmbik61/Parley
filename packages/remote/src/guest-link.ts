import { randomBytes } from 'node:crypto';
import { responder, type TransportCiphers } from '@parley/noise';
import {
  guestBridgeEventSchemas,
  guestBridgeResultSchemas,
  type GuestBridgeEvents,
} from '@parley/protocol';
import { b64urlEncode, b64urlDecode, GUEST_PAYLOAD_MAX_BYTES, guestClientMessageSchema, guestServerMessageSchema } from '@parley/protocol/remote';
import type { WebSocket, RawData } from 'ws';
import { MAX_IN_FLIGHT, MAX_QUEUE_BYTES } from './limits.js';
import { HostCallError, type HostLink } from './host-link.js';
import type { RemoteAccess } from './access.js';

const enc = new TextEncoder();
const empty = new Uint8Array();
type Route = GuestBridgeEvents['guest.route.register'] & {
  psk?: Uint8Array;
  guestKey?: string;
  uncertain?: boolean;
  candidates?: Set<string>;
  registered?: boolean;
};
type Host = Pick<HostLink, 'status' | 'call' | 'subscribe'>;
type Access = Pick<
  RemoteAccess,
  | 'keys'
  | 'relay'
  | 'relayState'
  | 'guestSupport'
  | 'registerGuest'
  | 'unregisterGuest'
  | 'acceptGuest'
>;
export interface GuestBridgeOptions {
  retryMs?: number;
  host: Host;
  access: Access;
  /** Synthetic G07 transport fixture only; production always uses the strict Host dispatcher. */
  onFrame?(
    routeId: string,
    bytes: Uint8Array,
    send: (bytes: Uint8Array) => Promise<void>,
  ): void | Promise<void>;
}
/** Separate admission and Noise state. Never enters the phone dispatch or devices store. */
export function createGuestBridge({ host, access, onFrame, retryMs = 500 }: GuestBridgeOptions) {
  const routes = new Map<string, Route>();
  const sockets = new Map<WebSocket, string>();
  const registrations = new Map<string, Promise<boolean>>();
  const expiries = new Map<string, NodeJS.Timeout>();
  let epoch = 0;
  let retiring = Promise.resolve();
  const retries = new Set<NodeJS.Timeout>();
  const available = () =>
    host.status === 'online' &&
    access.relayState === 'connected' &&
    access.guestSupport === 'supported';
  const current = (route: Route) =>
    available() && routes.get(route.routeId) === route && route.expiresAt > Date.now();
  const register = async (route: Route): Promise<boolean> => {
    const pending = access.registerGuest({
      route: route.routeId,
      expiresAt: route.expiresAt,
      webOrigin: route.webOrigin,
    });
    registrations.set(route.routeId, pending);
    try {
      return await pending;
    } finally {
      if (registrations.get(route.routeId) === pending) registrations.delete(route.routeId);
    }
  };
  const unregister = async (id: string): Promise<boolean> => {
    await registrations.get(id)?.catch(() => false);
    return access.unregisterGuest(id);
  };
  const closeRoute = (id: string) => {
    const route = routes.get(id);
    route?.psk?.fill(0);
    routes.delete(id);
    clearTimeout(expiries.get(id));
    expiries.delete(id);
    for (const [socket, routeId] of sockets) if (routeId === id) socket.close();
  };
  const track = (route: Route) => {
    closeRoute(route.routeId);
    routes.set(route.routeId, route);
    const expire = () => {
      if (routes.get(route.routeId) !== route) return;
      const remaining = route.expiresAt - Date.now();
      if (remaining > 0) {
        const timer = setTimeout(expire, Math.min(remaining, 2147483647));
        timer.unref();
        expiries.set(route.routeId, timer);
      } else {
        closeRoute(route.routeId);
        void unregister(route.routeId);
      }
    };
    expire();
  };
  const invalidate = () => {
    epoch++;
    for (const timer of retries) clearTimeout(timer);
    retries.clear();
    const removing = [...routes.keys()];
    for (const id of removing) closeRoute(id);
    const pending = removing.map((id) => unregister(id).catch(() => false));
    retiring = Promise.all([retiring, ...pending]).then(() => {});
    for (const socket of sockets.keys()) socket.close();
  };
  const proof = (route: Route, guestKey: string) => ({
    admissionId: route.admissionId,
    generation: route.generation,
    guestKey,
  });
  const check = async (
    route: Route,
    guestKey: string,
    method: 'guest.admission.bind' | 'guest.admission.check',
  ) => {
    if (!current(route)) throw new Error('guest unavailable');
    const result = guestBridgeResultSchemas[method].parse(
      await host.call(method, proof(route, guestKey)),
    );
    if (
      !current(route) ||
      !result.ok ||
      result.guestKey !== guestKey ||
      result.admissionId !== route.admissionId ||
      result.generation !== route.generation
    )
      throw new Error('guest unavailable');
    return result;
  };
  const retry = (gen: number, delay: number, task: () => Promise<void>) => {
    const timer = setTimeout(() => {
      retries.delete(timer);
      if (gen === epoch && available()) void task().catch(() => {});
    }, delay);
    timer.unref();
    retries.add(timer);
  };
  const transient = (error: unknown) => error instanceof HostCallError && error.code === 'timeout';
  const restore = async (route: Route, gen: number, delay = retryMs): Promise<void> => {
    if (gen !== epoch || !current(route)) return;
    try {
      await check(route, route.guestKey!, 'guest.admission.check');
      if (!route.registered) {
        const registered = await register(route);
        if (!registered || !current(route) || gen !== epoch) throw new Error('guest unavailable');
        route.registered = true;
      }
      await check(route, route.guestKey!, 'guest.admission.check');
    } catch (error) {
      if (gen !== epoch || routes.get(route.routeId) !== route) return;
      if (transient(error) && current(route))
        retry(gen, delay, () => restore(route, gen, Math.min(delay * 2, 15000)));
      else {
        closeRoute(route.routeId);
        void unregister(route.routeId);
      }
    }
  };
  const sync = async (delay = retryMs): Promise<void> => {
    invalidate();
    const gen = epoch;
    await retiring;
    if (
      gen !== epoch ||
      host.status !== 'online' ||
      access.relayState !== 'connected' ||
      access.guestSupport === 'unknown'
    )
      return;
    let result;
    try {
      result = guestBridgeResultSchemas['guest.bridge.status'].parse(
        await host.call('guest.bridge.status', {
          available: true,
          relaySupported: access.guestSupport === 'supported',
        }),
      );
    } catch (error) {
      if (transient(error) && gen === epoch && available())
        retry(gen, delay, () => sync(Math.min(delay * 2, 15000)));
      return;
    }
    if (gen !== epoch || !available()) return;
    for (const restored of result.routes) {
      if (gen !== epoch) return;
      if (restored.expiresAt <= Date.now()) continue;
      const route: Route = { ...restored, requestId: 'restore' };
      track(route);
      await restore(route, gen);
    }
  };
  const failed = async (requestId: string, gen: number, delay = retryMs): Promise<void> => {
    if (gen !== epoch || host.status !== 'online') return;
    try {
      await host.call('guest.route.failed', { requestId, code: 'unavailable' });
    } catch (error) {
      if (transient(error) && gen === epoch)
        retry(gen, delay, () => failed(requestId, gen, Math.min(delay * 2, 15000)));
    }
  };
  const recoverIssue = async (route: Route, gen: number, delay = retryMs): Promise<void> => {
    if (gen !== epoch || !current(route)) return;
    if (route.guestKey) {
      try {
        await check(route, route.guestKey, 'guest.admission.check');
        route.uncertain = false;
        route.psk?.fill(0);
        delete route.psk;
        delete route.candidates;
        return;
      } catch (error) {
        if (gen !== epoch || routes.get(route.routeId) !== route) return;
        if (transient(error) && current(route)) {
          retry(gen, delay, () => recoverIssue(route, gen, Math.min(delay * 2, 15000)));
          return;
        }
      }
    }
    closeRoute(route.routeId);
    await unregister(route.routeId);
    await failed(route.requestId, gen);
  };
  const handleEvent = async (event: string, data: unknown) => {
    if (event === 'guest.route.remove') {
      const value = guestBridgeEventSchemas[event].parse(data);
      const route = routes.get(value.routeId);
      if (!route || (route.admissionId === value.admissionId && route.generation === value.generation)) {
        closeRoute(value.routeId);
        await unregister(value.routeId);
      }
      if (host.status === 'online')
        await host.call('guest.route.removed', { requestId: value.requestId });
    } else if (event === 'guest.route.register') {
      const value = guestBridgeEventSchemas[event].parse(data);
      const gen = epoch;
      if (!available() || value.expiresAt <= Date.now()) {
        await host.call('guest.route.failed', { requestId: value.requestId, code: 'unavailable' });
        return;
      }
      const route: Route = { ...value, psk: new Uint8Array(randomBytes(32)) };
      track(route);
      try {
        if (!(await register(route)) || gen !== epoch || !current(route))
          throw new Error('guest unavailable');
        const invitation = {
          v: 1,
          relay: access.relay,
          routeId: value.routeId,
          admissionId: value.admissionId,
          generation: value.generation,
          expiresAt: value.expiresAt,
          webOrigin: value.webOrigin,
          bridgeKey: b64urlEncode(access.keys().hsPub),
          psk: b64urlEncode(route.psk!),
        };
        const url = `${value.webOrigin}/#${b64urlEncode(enc.encode(JSON.stringify(invitation)))}`;
        await host.call('guest.route.registered', {
          requestId: value.requestId,
          admissionId: value.admissionId,
          generation: value.generation,
          routeId: value.routeId,
          url,
        });
        if (!current(route)) throw new Error('guest unavailable');
      } catch {
        await recoverIssue(route, gen);
      }
    }
  };
  const handleIncoming = ({ stream, route: routeId }: { stream: string; route: string }) => {
    const route = routes.get(routeId);
    if (!route || !current(route) || sockets.size >= MAX_IN_FLIGHT) return;
    let socket: WebSocket;
    try {
      socket = access.acceptGuest(stream);
    } catch {
      return;
    }
    sockets.set(socket, routeId);
    let stage: 'msg1' | 'confirm' | 'bound' = 'msg1';
    let ciphers: TransportCiphers;
    let guestKey: string;
    let chain = Promise.resolve();
    let queuedFrames = 0;
    let queuedBytes = 0;
    const timeout = setTimeout(() => socket.close(), 10000);
    timeout.unref();
    socket.on('error', () => {});
    socket.once('close', () => {
      sockets.delete(socket);
      clearTimeout(timeout);
    });
    const send = async (bytes: Uint8Array) => {
      await check(route, guestKey, 'guest.admission.check');
      if (
        socket.readyState !== 1 ||
        socket.bufferedAmount > MAX_QUEUE_BYTES ||
        bytes.length > GUEST_PAYLOAD_MAX_BYTES
      )
        throw new Error('guest unavailable');
      socket.send(ciphers.send.encryptWithAd(empty, bytes));
    };
    const receive = async (data: RawData, binary: boolean) => {
      if (!current(route) || socket.readyState !== 1) throw new Error('guest unavailable');
      const bytes = new Uint8Array(
        Buffer.isBuffer(data)
          ? data
          : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : Buffer.concat(data),
      );
      if (!binary || bytes.length > 65535) throw new Error('guest unavailable');
      if (stage === 'msg1') {
        const mode = bytes[0] === 0 ? 'IKpsk0' : bytes[0] === 1 ? 'IK' : null;
        if (!mode || (mode === 'IKpsk0' && (!route.psk || route.guestKey)))
          throw new Error('guest unavailable');
        const keys = access.keys();
        const hs = responder({
          pattern: mode,
          prologue: enc.encode(
            JSON.stringify([
              'parley-guest/1',
              mode,
              route.routeId,
              route.admissionId,
              route.generation,
            ]),
          ),
          s: { privateKey: keys.hsPriv, publicKey: keys.hsPub },
          ...(mode === 'IKpsk0'
            ? { psk: route.psk! }
            : route.guestKey
              ? { rs: b64urlDecode(route.guestKey) }
              : {}),
        });
        const hello = hs.readMessage(bytes.subarray(1));
        if (Buffer.from(hello).toString() !== '{"type":"guest.hello","protocol":1}')
          throw new Error('guest unavailable');
        guestKey = b64urlEncode(hs.remoteStatic()!);
        if (mode === 'IK') {
          // A lost bind response may resume only the freshly confirmed candidate key.
          if (
            (route.uncertain && route.guestKey === guestKey) ||
            (!route.guestKey && route.candidates?.has(guestKey))
          ) {
            /* confirm again before retrying bind */
          } else await check(route, guestKey, 'guest.admission.check');
        }
        if (mode === 'IKpsk0') {
          route.candidates ??= new Set();
          if (route.candidates.size >= MAX_IN_FLIGHT && !route.candidates.has(guestKey))
            throw new Error('guest unavailable');
          route.candidates.add(guestKey);
        }
        if (!current(route)) throw new Error('guest unavailable');
        socket.send(hs.writeMessage(enc.encode('{"type":"guest.challenge","protocol":1}')));
        ciphers = hs.split();
        stage = 'confirm';
        return;
      }
      const plaintext = ciphers.receive.decryptWithAd(empty, bytes);
      if (plaintext.length > GUEST_PAYLOAD_MAX_BYTES) throw new Error('guest unavailable');
      if (stage === 'confirm') {
        if (
          Buffer.from(plaintext).toString() !== '{"type":"guest.confirm","protocol":1}' ||
          (route.guestKey && route.guestKey !== guestKey)
        )
          throw new Error('guest unavailable');
        route.guestKey = guestKey;
        route.uncertain = true;
        const result = await check(route, guestKey, 'guest.admission.bind');
        route.uncertain = false;
        route.psk?.fill(0);
        delete route.psk;
        delete route.candidates;
        // An old concurrent transport cannot continue with the new transport's admission.
        for (const [other, id] of sockets) if (other !== socket && id === routeId) other.close();
        stage = 'bound';
        clearTimeout(timeout);
        await send(
          enc.encode(
            JSON.stringify({
              type: 'guest.bound',
              admissionId: route.admissionId,
              generation: route.generation,
              state: result.state,
            }),
          ),
        );
      } else {
        await check(route, guestKey, 'guest.admission.check');
        if (onFrame) await onFrame(routeId, plaintext, send);
        else {
          const message = guestClientMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)));
          const response = guestServerMessageSchema.parse(await host.call('guest.chat.request', { ...proof(route, guestKey), message }));
          await send(enc.encode(JSON.stringify(response)));
        }
      }
    };
    socket.on('message', (data, binary) => {
      if (socket.readyState !== 1) return;
      const size = Array.isArray(data)
        ? data.reduce((total, chunk) => total + chunk.length, 0)
        : data.byteLength;
      if (
        !binary ||
        size > 65535 ||
        queuedFrames >= MAX_IN_FLIGHT ||
        queuedBytes + size > MAX_QUEUE_BYTES
      ) {
        socket.close();
        return;
      }
      queuedFrames++;
      queuedBytes += size;
      chain = chain
        .then(() => receive(data, binary))
        .catch(() => {
          socket.close();
        })
        .finally(() => {
          queuedFrames--;
          queuedBytes -= size;
        });
    });
  };
  const unsubscribe = host.subscribe((event) => {
    if (event.type === 'status') {
      if (event.status === 'online') void sync().catch(invalidate);
      else invalidate();
    } else void handleEvent(event.event, event.data).catch(invalidate);
  });
  return {
    handleEvent,
    handleIncoming,
    invalidate,
    sync,
    async disable() {
      invalidate();
      if (host.status === 'online')
        await host
          .call('guest.bridge.status', { available: false, relaySupported: false })
          .catch(() => {});
    },
    close() {
      unsubscribe();
      invalidate();
    },
  };
}
