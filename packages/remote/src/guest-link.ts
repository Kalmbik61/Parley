import { randomBytes } from 'node:crypto';
import { responder, type TransportCiphers } from '@parley/noise';
import {
  guestBridgeEventSchemas,
  guestBridgeResultSchemas,
  type GuestBridgeEvents,
  type GuestBrowserGrant,
} from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import { encodeGuestFrame, guestBrowserFramePayloadSchema, type GuestBrowserCommand, type GuestBrowserFrame, b64urlEncode, b64urlDecode, GUEST_PAYLOAD_MAX_BYTES, guestClientMessageSchema, guestContinuousInput, guestServerMessageSchema } from '@parley/protocol/remote';
import type { WebSocket, RawData } from 'ws';
import { MAX_IN_FLIGHT, MAX_QUEUE_BYTES } from './limits.js';
import { HostCallError, type HostLink } from './host-link.js';
import type { RemoteAccess } from './access.js';
import type { GuestBrowserBus } from './guest-browser.js';

const enc = new TextEncoder();
const empty = new Uint8Array();
/** Отбрасывается под нагрузкой только непрерывный ввод не крупнее этого и не больше стольких кадров подряд. */
const DROPPABLE_BYTES = 2048;
const MAX_DROPPED_RUN = 512;
/** Кадры, `browser.ack` и непрерывный ввод идут по разрешению, спрошенному не раньше этого срока назад (G53b). */
const VERDICT_MS = 250;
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
  browser?: GuestBrowserBus;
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
export function createGuestBridge({ host, access, browser, onFrame, retryMs = 500 }: GuestBridgeOptions) {
  const routes = new Map<string, Route>();
  const sockets = new Map<WebSocket, string>();
  const disconnects = new Map<WebSocket, (revoked?: boolean) => void>();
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
  const closeRoute = (id: string, revoked = false) => {
    const route = routes.get(id);
    route?.psk?.fill(0);
    routes.delete(id);
    clearTimeout(expiries.get(id));
    expiries.delete(id);
    for (const [socket, routeId] of sockets) if (routeId === id) disconnects.get(socket)?.(revoked);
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
        closeRoute(value.routeId, true);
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
    let sealedFrames = 0;
    let droppedRun = 0;
    const channelId = b64urlEncode(randomBytes(24));
    let disconnected = false;
    let presence = false;
    let browserGrant: GuestBrowserGrant | undefined;
    let browserPeer: ReturnType<GuestBrowserBus['attach']> | undefined;
    let browserTimer: NodeJS.Timeout | undefined;
    let browserEpoch = 0;
    type Output = { bytes: Uint8Array; browserEpoch: number | undefined; cached?: boolean; resolve: () => void; reject: (error: unknown) => void };
    const priority: Output[] = [];
    const events: Output[] = [];
    let outputBytes = 0;
    let writing = false;
    let frame: Generator<Uint8Array> | undefined;
    let latest: { frame: GuestBrowserFrame; payload: Uint8Array } | undefined;
    /** Только замер: приход кадра и накопленные по его кускам времена. */
    const arrived = new WeakMap<object, number>();
    let perf: { at: 'bridge.frame'; pageId: string; seq: number; arrived: number | undefined; start: number; sent: number; chunks: number; bytes: number; checkMs: number; sealMs: number; writeMs: number } | undefined;
    /** Последнее разрешение: когда спрошено и для какого показа. Отказ и закрытие показа его сбрасывают. */
    let verdict: { at: number; version: number } | undefined;
    let asking: { at: number; version: number; result: Promise<boolean> } | undefined;
    const closeBrowser = () => {
      browserEpoch++;
      browserGrant = undefined;
      verdict = undefined;
      asking = undefined;
      const peer = browserPeer;
      browserPeer = undefined;
      clearInterval(browserTimer);
      browserTimer = undefined;
      frame = undefined;
      latest = undefined;
      for (const job of events.splice(0)) { outputBytes -= job.bytes.byteLength; job.resolve(); }
      peer?.close();
    };
    const peerState = (connected: boolean) => host.call('guest.peer.state', {
      ...proof(route, guestKey), channelId, connected,
    });
    const stop = (revoked = false) => {
      if (disconnected) return;
      disconnected = true;
      closeBrowser();
      for (const job of priority.splice(0)) job.reject(new Error('guest unavailable'));
      outputBytes = 0;
      // Explicit Host removal is authenticated separately from an ordinary transport failure.
      if (revoked && stage === 'bound' && socket.readyState === 1)
        socket.send(ciphers.send.encryptWithAd(empty, enc.encode('{"type":"guest.error","code":"revoked"}')));
      socket.close();
    };
    disconnects.set(socket, stop);
    const timeout = setTimeout(() => stop(), 10000);
    timeout.unref();
    socket.on('error', () => stop());
    socket.once('close', () => {
      stop();
      sockets.delete(socket);
      disconnects.delete(socket);
      clearTimeout(timeout);
      if (presence) void peerState(false).catch(() => {});
    });
    const browserCurrent = (version: number) => !disconnected && socket.readyState === 1 && current(route) && browserEpoch === version &&
      browserGrant !== undefined && browserGrant.expiresAt > Date.now() && browser?.available();
    const browserAllowed = async (version: number) => {
      if (!browserCurrent(version)) return false;
      try {
        const result = guestBridgeResultSchemas['guest.browser.grant'].parse(await host.call('guest.browser.grant', {
          ...proof(route, guestKey), channelId,
        }));
        return browserCurrent(version) && result.ok && result.grant.grantId === browserGrant!.grantId &&
          result.grant.channelId === channelId && result.grant.admissionId === route.admissionId &&
          result.grant.generation === route.generation && result.grant.expiresAt > Date.now();
      } catch { return false; }
    };
    /** `cached` — годится свежее разрешение или уже идущая проверка; иначе Host спрашивается заново. */
    const browserGranted = async (version: number, cached: boolean): Promise<boolean> => {
      const at = Date.now();
      if (cached) {
        if (verdict?.version === version && at - verdict.at < VERDICT_MS) return browserCurrent(version) === true;
        if (asking?.version === version && at - asking.at < VERDICT_MS) return asking.result;
      }
      const result = (async () => {
        const active = await check(route, guestKey, 'guest.admission.check');
        const allowed = active.state === 'active' && await browserAllowed(version) === true;
        if (!allowed) verdict = undefined;
        else if (verdict?.version !== version || verdict.at < at) verdict = { at, version };
        return allowed;
      })();
      asking = { at, version, result };
      return result;
    };
    const unavailableBrowser = () => {
      closeBrowser();
      if (!disconnected) void send(enc.encode('{"type":"browser.error","code":"unavailable"}')).catch(() => stop());
    };
    /** Общий `resolve` кусков кадра: по нему замер отличает их от событий и ответов. */
    const chunkDone = () => {};
    const drain = async () => {
      if (writing || disconnected) return;
      writing = true;
      let job: Output | undefined;
      try {
        while (!disconnected) {
          job = priority.shift() ?? events.shift();
          if (job) outputBytes -= job.bytes.byteLength;
          else {
            if (!frame && latest) {
              if (guestPerf) perf = { at: 'bridge.frame', pageId: latest.frame.pageId, seq: latest.frame.seq, arrived: arrived.get(latest), start: guestPerfNow(), sent: 0, chunks: 0, bytes: latest.payload.byteLength, checkMs: 0, sealMs: 0, writeMs: 0 };
              frame = encodeGuestFrame(latest.frame, latest.payload);
              latest = undefined;
            }
            const part = frame?.next();
            if (!part || part.done) {
              if (part?.done && perf) { guestPerf?.(perf); perf = undefined; }
              frame = undefined; if (latest) continue; break;
            }
            job = { bytes: part.value, browserEpoch, resolve: chunkDone, reject() {} };
          }
          // Куски кадра и эхо движения проверяются по свежему разрешению; остальные события и ответы — каждый.
          const chunk = job.resolve === chunkDone;
          const measured = chunk ? perf : undefined;
          const checkAt = measured ? guestPerfNow() : 0;
          let allowed = true;
          if (job.browserEpoch === undefined) await check(route, guestKey, 'guest.admission.check');
          else allowed = await browserGranted(job.browserEpoch, chunk || job.cached === true);
          if (measured) measured.checkMs += guestPerfNow() - checkAt;
          if (disconnected || socket.readyState !== 1) throw new Error('guest unavailable');
          if (job.browserEpoch !== undefined) {
            const version = job.browserEpoch;
            if (disconnected || !current(route) || socket.readyState !== 1) throw new Error('guest unavailable');
            if (!allowed) {
              if (version === browserEpoch) unavailableBrowser();
              job.resolve();
              continue;
            }
          }
          if (socket.bufferedAmount + job.bytes.byteLength > MAX_QUEUE_BYTES || job.bytes.byteLength > GUEST_PAYLOAD_MAX_BYTES)
            throw new Error('guest unavailable');
          const sealAt = measured ? guestPerfNow() : 0;
          const sealed = ciphers.send.encryptWithAd(empty, job.bytes);
          const writeAt = measured ? guestPerfNow() : 0;
          await new Promise<void>((resolve, reject) => socket.send(sealed, error => error ? reject(error) : resolve()));
          if (measured) {
            measured.sent = guestPerfNow();
            measured.sealMs += writeAt - sealAt;
            measured.writeMs += measured.sent - writeAt;
            measured.chunks++;
          }
          job.resolve();
          job = undefined;
          // Give incoming chat/input a turn between JPEG fragments, while preserving Noise nonce order.
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      } catch (error) { job?.reject(error); stop(); }
      finally { writing = false; }
    };
    /** `cached` — событие идёт по свежему разрешению: эхо движения участника. */
    const send = (bytes: Uint8Array, version?: number, cached = false): Promise<void> => {
      if (disconnected || bytes.byteLength > GUEST_PAYLOAD_MAX_BYTES ||
          priority.length + events.length >= MAX_IN_FLIGHT || outputBytes + bytes.byteLength > MAX_QUEUE_BYTES)
        return Promise.reject(new Error('guest unavailable'));
      return new Promise<void>((resolve, reject) => {
        (version === undefined ? priority : events).push({ bytes, browserEpoch: version, cached, resolve, reject });
        outputBytes += bytes.byteLength;
        void drain();
      });
    };
    const openBrowser = async () => {
      if (browserPeer) {
        if (await browserAllowed(browserEpoch)) return true;
        closeBrowser();
      }
      if (!browser?.available()) return false;
      try {
        const active = await check(route, guestKey, 'guest.admission.check');
        if (active.state !== 'active' || disconnected) return false;
        const result = guestBridgeResultSchemas['guest.browser.grant'].parse(await host.call('guest.browser.grant', { ...proof(route, guestKey), channelId }));
        if (!result.ok || disconnected || !current(route) || !browser.available()) return false;
        const grant = result.grant;
        if (grant.admissionId !== route.admissionId || grant.generation !== route.generation ||
            grant.channelId !== channelId || grant.expiresAt <= Date.now()) return false;
        browserGrant = grant;
        const version = ++browserEpoch;
        const attached = browser.attach(grant, {
          event(message) {
            if (!browserCurrent(version)) return;
            const parsed = guestServerMessageSchema.safeParse(message);
            if (!parsed.success || !parsed.data.type.startsWith('browser.') || parsed.data.type === 'browser.frame') { closeBrowser(); return; }
            void send(enc.encode(JSON.stringify(parsed.data)), version, parsed.data.type === 'browser.moved').catch(closeBrowser);
          },
          frame(descriptor, payload) {
            if (!browserCurrent(version)) return;
            if (!guestBrowserFramePayloadSchema.safeParse({ frame: descriptor, payload }).success) { closeBrowser(); return; }
            latest = { frame: { ...descriptor }, payload: payload.slice() };
            if (guestPerf) arrived.set(latest, guestPerfNow());
            void drain();
          },
          closed() { if (browserEpoch === version) unavailableBrowser(); },
        });
        if (!browserCurrent(version)) { attached.close(); return false; }
        browserPeer = attached;
        let probing = false;
        browserTimer = setInterval(() => {
          if (probing) return;
          if (!browserCurrent(version)) { unavailableBrowser(); return; }
          probing = true;
          void check(route, guestKey, 'guest.admission.check').then(async result => {
            const allowed = result.state === 'active' && await browserAllowed(version);
            if (browserEpoch === version && !allowed) unavailableBrowser();
          }).catch(() => stop()).finally(() => { probing = false; });
        }, 1000);
        browserTimer.unref();
        return true;
      } catch { closeBrowser(); return false; }
    };
    const toBytes = (data: RawData) => new Uint8Array(
      Buffer.isBuffer(data)
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.concat(data),
    );
    // Under backlog continuous input is lost rather than the connection. Nothing is performed, so nothing is checked.
    const discard = (plaintext: Uint8Array): boolean => {
      let message;
      try { message = guestClientMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext))); }
      catch { return false; }
      if (message.type === 'browser.move') {
        // The guest waits for this answer before sending the next movement.
        if (browserPeer && priority.length + events.length < MAX_IN_FLIGHT / 2)
          void send(enc.encode(JSON.stringify({ type: 'browser.moved', pageId: message.pageId, geometryId: message.geometryId, seq: message.seq, rect: null })), browserEpoch, true).catch(() => {});
        return true;
      }
      return guestContinuousInput(message);
    };
    const receive = async (data: RawData, binary: boolean, opened: Uint8Array | undefined, arrivedAt: number | undefined) => {
      const receiveAt = guestPerf && guestPerfNow();
      if (disconnected || !current(route) || socket.readyState !== 1) throw new Error('guest unavailable');
      const bytes = toBytes(data);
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
      const plaintext = opened ?? ciphers.receive.decryptWithAd(empty, bytes);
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
        if (disconnected || socket.readyState !== 1 || !current(route)) throw new Error('guest unavailable');
        route.uncertain = false;
        route.psk?.fill(0);
        delete route.psk;
        delete route.candidates;
        // An old concurrent transport cannot continue with the new transport's admission.
        for (const [other, id] of sockets) if (other !== socket && id === routeId) disconnects.get(other)?.();
        stage = 'bound';
        presence = true;
        // Older synthetic fixtures need no presence support; production Host validates this proof.
        const connected = guestBridgeResultSchemas['guest.peer.state'].parse(await peerState(true));
        if (!connected.ok) throw new Error('guest unavailable');
        if (disconnected || !current(route)) throw new Error('guest unavailable');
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
        const message = onFrame ? undefined : guestClientMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)));
        // Ack и непрерывный ввод идут по свежему разрешению; остальные сообщения проверяются каждое.
        const cached = message !== undefined && (message.type === 'browser.ack' || guestContinuousInput(message));
        if (!cached) await check(route, guestKey, 'guest.admission.check');
        if (onFrame) await onFrame(routeId, plaintext, send);
        else if (message) {
          if (message.type.startsWith('browser.')) {
            const peer = browserPeer;
            const version = browserEpoch;
            if (peer && await browserGranted(version, cached) && browserPeer === peer &&
                browserCurrent(version) && current(route)) {
              guestPerf?.({ at: 'bridge.command', type: message.type, seq: 'seq' in message ? message.seq : undefined, arrived: arrivedAt, start: receiveAt, out: guestPerfNow() });
              peer.command(message as GuestBrowserCommand);
            }
            else { closeBrowser(); await send(enc.encode('{"type":"browser.error","code":"unavailable"}')); }
            return;
          }
          let response = guestServerMessageSchema.parse(await host.call('guest.chat.request', { ...proof(route, guestKey), message }));
          if (message.type === 'guest.hello' && response.type === 'guest.capabilities') {
            const enabled = await openBrowser();
            response = { ...response, features: [...response.features.filter(feature => feature !== 'browser'), ...(enabled ? ['browser' as const] : [])] };
          }
          await send(enc.encode(JSON.stringify(response)));
        }
      }
    };
    socket.on('message', (data, binary) => {
      if (socket.readyState !== 1) return;
      const size = Array.isArray(data)
        ? data.reduce((total, chunk) => total + chunk.length, 0)
        : data.byteLength;
      if (!binary || size > 65535) {
        socket.close();
        return;
      }
      // Noise nonces follow arrival order: open on arrival only when no sealed frame waits ahead.
      let opened: Uint8Array | undefined;
      if (stage === 'bound' && !sealedFrames && !onFrame) {
        try { opened = ciphers.receive.decryptWithAd(empty, toBytes(data)); }
        catch { stop(); return; }
        if (queuedFrames >= MAX_IN_FLIGHT / 2 && opened.length <= DROPPABLE_BYTES && discard(opened)) {
          if (++droppedRun > MAX_DROPPED_RUN) socket.close();
          return;
        }
      }
      if (queuedFrames >= MAX_IN_FLIGHT || queuedBytes + size > MAX_QUEUE_BYTES) {
        socket.close();
        return;
      }
      droppedRun = 0;
      const arrivedAt = guestPerf && guestPerfNow();
      if (!opened) sealedFrames++;
      queuedFrames++;
      queuedBytes += size;
      chain = chain
        .then(() => receive(data, binary, opened, arrivedAt))
        .catch(() => {
          stop();
        })
        .finally(() => {
          if (!opened) sealedFrames--;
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
