import { createHash, randomBytes } from 'node:crypto';
import { hkdf, responder, type TransportCiphers } from '@parley/noise';
import { linkBridgeEventSchemas, linkBridgeResultSchemas, type GuestBrowserGrant, type LinkBridgeEvents } from '@parley/protocol';
import { guestPerf, guestPerfNow } from '@parley/protocol/guest-perf';
import {
  b64urlEncode, encodeGuestFrame, guestBrowserFramePayloadSchema, guestClientMessageSchema, guestContinuousInput, guestServerMessageSchema,
  guestRouteSeed, linkConfirmSchema, linkPrologue, GUEST_PAYLOAD_MAX_BYTES, LINK_PROTOCOL, type GuestBrowserCommand, type GuestBrowserFrame,
} from '@parley/protocol/remote';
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
type Route = Omit<LinkBridgeEvents['link.route.open'], 'requestId'> & { salt: string; psk: Uint8Array };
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
  | 'refuseGuest'
>;
export interface SessionLinkBridgeOptions {
  retryMs?: number;
  browser?: GuestBrowserBus;
  host: Host;
  access: Access;
}
/** The secret of a link is made anew from the Bridge key each time: a link outlives a restart, and no file holds it. */
export const linkSecret = (bridgeKey: Uint8Array, linkId: string): Uint8Array => hkdf(bridgeKey, `parley-session-link/1:${linkId}`, 32);
/** Why Host ended a connection: the whole link is over, or this person was removed. */
type Ended = 'expired' | 'revoked';

/** The route Relay lets this Bridge alone take; Host knows only its salt. */
export const guestRoute = (hostRoute: string, salt: string): string =>
  b64urlEncode(createHash('sha256').update(guestRouteSeed(hostRoute, salt)).digest().subarray(0, 16));
/** Connections of one link that have not said who they are yet: the others must keep a way in. */
const MAX_ENTERING = 8;

/** Links to ordinary sessions: one route, several people. Never enters the phone dispatch or devices store. */
export function createSessionLinkBridge({ host, access, browser, retryMs = 500 }: SessionLinkBridgeOptions) {
  const routes = new Map<string, Route>();
  const sockets = new Map<WebSocket, { routeId: string; guestKey?: string; drop(ended?: Ended): void }>();
  const registrations = new Map<string, Promise<boolean>>();
  let epoch = 0;
  let retiring = Promise.resolve();
  const retries = new Set<NodeJS.Timeout>();
  const available = () =>
    host.status === 'online' &&
    access.relayState === 'connected' &&
    access.guestSupport === 'supported';
  const current = (route: Route) => available() && routes.get(route.routeId) === route;
  const register = async (route: Route): Promise<boolean> => {
    // The Relay keeps the route until this Bridge leaves or removes it: Host ends the term.
    const pending = access.registerGuest({ route: route.routeId, salt: route.salt, expiresAt: Number.MAX_SAFE_INTEGER, webOrigin: route.webOrigin });
    registrations.set(route.routeId, pending);
    try {
      return await pending;
    } finally {
      if (registrations.get(route.routeId) === pending) registrations.delete(route.routeId);
    }
  };
  /** Without a registration under way the Relay is asked at once, so that a route opened next finds the place free. */
  const unregister = (id: string): Promise<boolean> => {
    const pending = registrations.get(id);
    return pending === undefined ? access.unregisterGuest(id) : pending.catch(() => false).then(() => access.unregisterGuest(id));
  };
  const closeRoute = (id: string, ended?: Ended) => {
    const route = routes.get(id);
    route?.psk.fill(0);
    routes.delete(id);
    for (const socket of [...sockets.values()]) if (socket.routeId === id) socket.drop(ended);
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
  const check = async (route: Route, guestKey: string) => {
    if (!current(route)) throw new Error('link unavailable');
    const result = linkBridgeResultSchemas['link.check'].parse(await host.call('link.check', { linkId: route.linkId, guestKey }));
    if (!current(route) || !result.ok) throw new Error('link unavailable');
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
  const later = (delay: number) => Math.min(delay * 2, 15000);
  /** Tells Host until it answers: a lost reply would leave the owner without the address of a working link. */
  const report = async (method: 'link.route.opened' | 'link.route.failed', params: unknown, gen: number, delay = retryMs): Promise<void> => {
    if (gen !== epoch || host.status !== 'online') return;
    try { await host.call(method, params); }
    catch (error) { if (transient(error)) retry(gen, delay, () => report(method, params, gen, later(delay))); }
  };
  const openRoute = async ({ requestId, routeId: salt, linkId, webOrigin }: LinkBridgeEvents['link.route.open']) => {
    const gen = epoch;
    const failed = () => report('link.route.failed', { requestId, linkId }, gen);
    if (!available()) { await failed(); return; }
    const { routeId: hostRoute, hsPriv, hsPub } = access.keys();
    const routeId = guestRoute(hostRoute, salt);
    let route = routes.get(routeId);
    if (route === undefined) {
      route = { routeId, salt, linkId, webOrigin, psk: linkSecret(hsPriv, linkId) };
      routes.set(routeId, route);
      const registered = await register(route).catch(() => false);
      if (gen !== epoch || routes.get(route.routeId) !== route) return;
      if (!registered) {
        closeRoute(route.routeId);
        await unregister(route.routeId).catch(() => false);
        await failed();
        return;
      }
    }
    const link = { v: LINK_PROTOCOL, relay: access.relay, routeId, linkId, webOrigin, bridgeKey: b64urlEncode(hsPub), psk: b64urlEncode(route.psk) };
    await report('link.route.opened', { requestId, linkId, url: `${webOrigin}/#${b64urlEncode(enc.encode(JSON.stringify(link)))}` }, gen);
  };
  const sync = async (delay = retryMs): Promise<void> => {
    invalidate();
    const gen = epoch;
    await retiring;
    if (gen !== epoch || host.status !== 'online' || access.relayState !== 'connected' || access.guestSupport === 'unknown') return;
    let result;
    try {
      result = linkBridgeResultSchemas['link.bridge.status'].parse(await host.call('link.bridge.status', { available: access.guestSupport === 'supported' }));
    } catch (error) {
      if (transient(error) && gen === epoch) retry(gen, delay, () => sync(later(delay)));
      return;
    }
    for (const route of result.routes) {
      if (gen !== epoch) return;
      await openRoute(route);
    }
  };
  const handleEvent = async (event: string, data: unknown) => {
    if (event === 'link.route.open') await openRoute(linkBridgeEventSchemas[event].parse(data));
    else if (event === 'link.route.close') {
      const { linkId } = linkBridgeEventSchemas[event].parse(data);
      for (const route of [...routes.values()]) if (route.linkId === linkId) {
        closeRoute(route.routeId, 'expired');
        await unregister(route.routeId);
      }
    } else if (event === 'link.person.drop') {
      const { linkId, guestKey } = linkBridgeEventSchemas[event].parse(data);
      for (const socket of [...sockets.values()]) if (socket.guestKey === guestKey && routes.get(socket.routeId)?.linkId === linkId) socket.drop('revoked');
    }
  };
  const handleIncoming = ({ stream, route: routeId }: { stream: string; route: string }) => {
    const route = routes.get(routeId);
    if (!route || !current(route) || sockets.size >= MAX_IN_FLIGHT
      || [...sockets.values()].filter(socket => socket.routeId === routeId && socket.guestKey === undefined).length >= MAX_ENTERING) { access.refuseGuest(stream); return; }
    let socket: WebSocket;
    try {
      socket = access.acceptGuest(stream);
    } catch {
      access.refuseGuest(stream);
      return;
    }
    const entry: { routeId: string; guestKey?: string; drop(ended?: Ended): void } = { routeId, drop: ended => stop(ended) };
    sockets.set(socket, entry);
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
    const person = () => ({ linkId: route.linkId, guestKey });
    const reportPresence = (connected: boolean) => host.call('link.presence', { ...person(), channelId, connected });
    const stop = (ended?: Ended) => {
      if (disconnected) return;
      disconnected = true;
      closeBrowser();
      for (const job of priority.splice(0)) job.reject(new Error('link unavailable'));
      outputBytes = 0;
      // Explicit Host removal is authenticated separately from an ordinary transport failure.
      if (ended && stage === 'bound' && socket.readyState === 1)
        socket.send(ciphers.send.encryptWithAd(empty, enc.encode(JSON.stringify({ type: 'guest.error', code: ended }))));
      socket.close();
    };
    const timeout = setTimeout(() => stop(), 10000);
    timeout.unref();
    socket.on('error', () => stop());
    socket.once('close', () => {
      stop();
      sockets.delete(socket);
      clearTimeout(timeout);
      if (presence) void reportPresence(false).catch(() => {});
    });
    const browserCurrent = (version: number) => !disconnected && socket.readyState === 1 && current(route) && browserEpoch === version &&
      browserGrant !== undefined && browserGrant.expiresAt > Date.now() && browser?.available();
    const browserAllowed = async (version: number) => {
      if (!browserCurrent(version)) return false;
      try {
        const result = linkBridgeResultSchemas['link.browser.grant'].parse(await host.call('link.browser.grant', { ...person(), channelId }));
        return browserCurrent(version) && result.ok && result.grant.grantId === browserGrant!.grantId &&
          result.grant.channelId === channelId && result.grant.expiresAt > Date.now();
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
        await check(route, guestKey);
        const allowed = await browserAllowed(version) === true;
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
          if (job.browserEpoch === undefined) await check(route, guestKey);
          else allowed = await browserGranted(job.browserEpoch, chunk || job.cached === true);
          if (measured) measured.checkMs += guestPerfNow() - checkAt;
          if (disconnected || socket.readyState !== 1) throw new Error('link unavailable');
          if (job.browserEpoch !== undefined) {
            const version = job.browserEpoch;
            if (disconnected || !current(route) || socket.readyState !== 1) throw new Error('link unavailable');
            if (!allowed) {
              if (version === browserEpoch) unavailableBrowser();
              job.resolve();
              continue;
            }
          }
          if (socket.bufferedAmount + job.bytes.byteLength > MAX_QUEUE_BYTES || job.bytes.byteLength > GUEST_PAYLOAD_MAX_BYTES)
            throw new Error('link unavailable');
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
        return Promise.reject(new Error('link unavailable'));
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
        await check(route, guestKey);
        if (disconnected) return false;
        const result = linkBridgeResultSchemas['link.browser.grant'].parse(await host.call('link.browser.grant', { ...person(), channelId }));
        if (!result.ok || disconnected || !current(route) || !browser.available()) return false;
        const grant = result.grant;
        if (grant.channelId !== channelId || grant.expiresAt <= Date.now()) return false;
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
          void check(route, guestKey).then(async () => {
            const allowed = await browserAllowed(version);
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
      if (disconnected || !current(route) || socket.readyState !== 1) throw new Error('link unavailable');
      const bytes = toBytes(data);
      if (!binary || bytes.length > 65535) throw new Error('link unavailable');
      if (stage === 'msg1') {
        const keys = access.keys();
        const hs = responder({
          pattern: 'IKpsk0',
          prologue: enc.encode(linkPrologue(route.routeId, route.linkId)),
          s: { privateKey: keys.hsPriv, publicKey: keys.hsPub },
          psk: route.psk,
        });
        hs.readMessage(bytes);
        guestKey = b64urlEncode(hs.remoteStatic()!);
        socket.send(hs.writeMessage(empty));
        ciphers = hs.split();
        stage = 'confirm';
        return;
      }
      const plaintext = opened ?? ciphers.receive.decryptWithAd(empty, bytes);
      if (plaintext.length > GUEST_PAYLOAD_MAX_BYTES) throw new Error('link unavailable');
      if (stage === 'confirm') {
        // Host sees the key only after this frame: a replayed first message cannot take a place.
        const { name } = linkConfirmSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)));
        const result = linkBridgeResultSchemas['link.enter'].parse(await host.call('link.enter', { ...person(), name }));
        if (disconnected || !current(route) || socket.readyState !== 1) throw new Error('link unavailable');
        if (!result.ok) {
          socket.send(ciphers.send.encryptWithAd(empty, enc.encode(JSON.stringify({ type: 'guest.error', code: result.code }))));
          throw new Error('link refused');
        }
        // The same person on a new connection: the old one cannot go on beside it.
        for (const [other, value] of [...sockets]) if (other !== socket && value.routeId === routeId && value.guestKey === guestKey) value.drop();
        entry.guestKey = guestKey;
        stage = 'bound';
        presence = true;
        linkBridgeResultSchemas['link.presence'].parse(await reportPresence(true));
        if (disconnected || !current(route)) throw new Error('link unavailable');
        clearTimeout(timeout);
        await send(enc.encode(JSON.stringify({ type: 'link.entered', name: result.name, rights: result.rights })));
      } else {
        const message = guestClientMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)));
        // Ack и непрерывный ввод идут по свежему разрешению; остальные сообщения проверяются каждое.
        const cached = message.type === 'browser.ack' || guestContinuousInput(message);
        if (!cached) await check(route, guestKey);
        {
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
          let response = linkBridgeResultSchemas['link.request'].parse(await host.call('link.request', { ...person(), message }));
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
      if (stage === 'bound' && !sealedFrames) {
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
        await host.call('link.bridge.status', { available: false }).catch(() => {});
    },
    close() {
      unsubscribe();
      invalidate();
    },
  };
}
