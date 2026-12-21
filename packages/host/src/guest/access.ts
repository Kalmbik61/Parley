import { readFileSync } from 'node:fs';
import { desktopUiPath } from '@parley/core/desktop-locale';
import { parleyHome } from '@parley/core';
import { randomUUID } from 'node:crypto';
import {
  createGuestStore, findGuestAdmission, findGuestSession, listBoundGuestRoutes,
} from '@parley/core';
import type { GuestAdmission, GuestAdmissionProof, GuestSessionRef } from '@parley/core';
import {
  guestOwnerMethodSchemas, guestBridgeMethodSchemas,
} from '@parley/protocol';
import type { GuestAgentStatus, GuestBridgeMethodName, GuestBrowserGrant, GuestBrowserPolicy, GuestOwnerMethodName, SessionRef } from '@parley/protocol';
import { guestServerMessageSchema, type GuestClientMessage, type GuestServerMessage } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';
import type { GuestPreview } from './preview.js';

import type { SessionsService } from '../sessions/sessions-service.js';
import type { GuestLifecycle } from './lifecycle.js';
type Store = ReturnType<typeof createGuestStore>;
type Route = { registration?: { requestId: string; client: Client; epoch: number }; confirmed?: boolean; ref: GuestSessionRef; admission: GuestAdmission; store: Store };
type Pending = { route: Route; epoch: number; client: Client; resolve: (url: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
const unavailable = () => new HostError('conflict', 'Guest access unavailable', { reason: 'unavailable' });
/** Relay keeps at most this many guest routes per Host; Bridge reports its refusal only as `unavailable`. */
const RELAY_GUEST_ROUTES = 16;
const routeFields = (a: GuestAdmission) => ({ admissionId: a.admissionId, generation: a.generation, routeId: a.routeId, expiresAt: a.expiresAt, webOrigin: a.webOrigin });

export interface GuestConversation {
  onBound(ref: GuestSessionRef, proof: GuestAdmissionProof, guestKey: string): void;
  request(ref: GuestSessionRef, message: GuestClientMessage, guest?: { proof: GuestAdmissionProof; guestKey: string }, expectedPhase?: 'preparation' | 'shared' | 'continuation'): Promise<GuestServerMessage>;
}

const fixtureReply = (message: GuestClientMessage): GuestServerMessage => message.type === 'guest.hello'
  ? { type: 'guest.capabilities', protocol: 1, features: [] }
  : { type: 'guest.error', code: 'unavailable' };
const conversationReply = (raw: unknown): GuestServerMessage => {
  const result = guestServerMessageSchema.safeParse(raw);
  return result.success ? result.data : { type: 'guest.error', code: 'unavailable' };
};

/** Host authority; neither invitation URLs nor PSKs are retained here. */
export function createGuestAccess(options: { preview?: Pick<GuestPreview, 'start' | 'stop' | 'status'>; home?: string; timeoutMs?: number; sessions?: Pick<SessionsService, 'guestAvailability' | 'createGuest' | 'verifyGuest' | 'resumeGuest' | 'restartGuest'>; conversation?: GuestConversation; lifecycle?: Pick<GuestLifecycle, 'revoke' | 'revokeGuest' | 'status' | 'finish' | 'reopen' | 'dismissTurn'>; agent?: (ref: SessionRef) => GuestAgentStatus | undefined; recoveryReady?: () => boolean; recoveryPending?: () => boolean; verifyPreparedFixture?: (ref: SessionRef) => void | Promise<void>; audit?: (outcome: string, admissionId: string) => void } = {}) {
  const verify = (ref: SessionRef) => {
    if (options.recoveryReady?.() === false) throw unavailable();
    if (options.verifyPreparedFixture) return options.verifyPreparedFixture(ref);
    if (!options.sessions) throw unavailable();
    return options.sessions.verifyGuest(ref);
  };
  const settings = (): string | null => {
    try {
      const value: unknown = JSON.parse(readFileSync(desktopUiPath(options.home ?? parleyHome()), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const state = value as { remoteAccess?: unknown; remoteAccessEpoch?: unknown };
      if (state.remoteAccess !== true) return null;
      if (state.remoteAccessEpoch === undefined) return '';
      return typeof state.remoteAccessEpoch === 'string' && state.remoteAccessEpoch.length <= 128 ? state.remoteAccessEpoch : null;
    } catch { return null; }
  };
  let client: Client | undefined;
  let ready = false;
  let unsupported = false;
  let epoch = 0;
  const routes = new Map<string, Route>();
  const tracked = new Map<string, Route>();
  const browsers = new Map<string, GuestBrowserPolicy>();
  const peers = new Map<string, { generation: number; guestKey: string; channelId: string; connected: boolean; grant?: GuestBrowserGrant }>();
  const removals = new Map<string, { client: Client; epoch: number }>();
  const pending = new Map<string, Pending>();
  const expiries = new Map<string, NodeJS.Timeout>();
  const audit = (outcome: string, id: string) => options.audit?.(outcome, id);
  const settle = (id: string, error?: Error, url?: string) => {
    const p = pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(id);
    if (error) p.reject(error); else p.resolve(url!);
  };
  const invalidate = () => {
    ready = false;
    epoch++;
    for (const id of pending.keys()) settle(id, unavailable());
    peers.clear();
    routes.clear();
    removals.clear();
  };
  const remove = (route: Route) => {
    browsers.delete(route.admission.admissionId);
    peers.delete(route.admission.admissionId);
    routes.delete(route.admission.admissionId);
    tracked.delete(route.admission.admissionId);
    const timer = expiries.get(route.admission.admissionId);
    if (timer) clearTimeout(timer);
    expiries.delete(route.admission.admissionId);
    for (const [id, p] of pending) if (p.route.admission.admissionId === route.admission.admissionId) settle(id, unavailable());
    if (client) {
      const requestId = randomUUID();
      if (removals.size >= 256) removals.delete(removals.keys().next().value!);
      removals.set(requestId, { client, epoch });
      client.send({ event: 'guest.route.remove', data: { requestId, admissionId: route.admission.admissionId, generation: route.admission.generation, routeId: route.admission.routeId } } as never);
    }
  };
  const revoke = (target: { ref: GuestSessionRef; store: Store }) => {
    try {
      if (options.lifecycle) options.lifecycle.revoke(target.ref);
      else target.store.revoke();
    } finally {
      for (const route of [...tracked.values()]) if (route.ref.instanceId === target.ref.instanceId) remove(route);
    }
  };
  /** One link ends; the round, its agent and the other guests stay. */
  const revokeLink = (route: Route) => {
    try {
      if (options.lifecycle) options.lifecycle.revokeGuest(route.ref, route.admission.admissionId);
      else route.store.revokeAdmission(route.admission.admissionId);
    } finally { remove(route); }
  };
  /** Proof that the link is still this session's live, unreplaced admission. */
  const ownAdmission = (route: Route, states: GuestAdmission['state'][] = ['issued', 'bound']) => {
    const found = findGuestAdmission(route.admission.admissionId, route.admission.generation);
    return found?.ref.instanceId === route.ref.instanceId && states.includes(found.admission.state) ? found.admission : null;
  };
  const track = (route: Route, authorized = true) => {
    const oldTimer = expiries.get(route.admission.admissionId);
    if (oldTimer) clearTimeout(oldTimer);
    tracked.set(route.admission.admissionId, route);
    if (authorized) routes.set(route.admission.admissionId, route);
    const expire = () => {
      const remaining = route.admission.expiresAt - Date.now();
      if (remaining > 0) { expiries.set(route.admission.admissionId, setTimeout(expire, Math.min(remaining, 2147483647))); return; }
      // Expiry ends only this link and does not interrupt a running turn.
      try { route.store.expire(); audit('expired', route.admission.admissionId); } catch { audit('cleanup-incomplete', route.admission.admissionId); } finally { remove(route); }
    };
    const timer = setTimeout(expire, Math.min(Math.max(1, route.admission.expiresAt - Date.now()), 2147483647));
    timer.unref();
    expiries.set(route.admission.admissionId, timer);
  };
  const requireBridge = (sender: Client, status = true) => {
    if (sender !== client || (status && (!ready || settings() === null))) throw unavailable();
  };
  const resolve = (ref: SessionRef): { ref: GuestSessionRef; store: Store } => {
    const prepared = findGuestSession(ref);
    if (!prepared) throw new HostError('not_found', 'Guest session not found');
    return { ref: prepared, store: createGuestStore(prepared) };
  };
  const revokeAll = () => {
    const all = new Map([...tracked].map(([id, r]) => [id, r]));
    invalidate();
    for (const item of listBoundGuestRoutes(0)) all.set(item.admission.admissionId, { ...item, store: createGuestStore(item.ref) });
    for (const route of all.values()) { try { revokeLink(route); } catch { audit('cleanup-incomplete', route.admission.admissionId); } finally { remove(route); } audit('revoked', route.admission.admissionId); }
  };
  const checkSettings = () => {
    if (tracked.size === 0 && pending.size === 0) return;
    const current = settings();
    for (const route of tracked.values()) {
      if (current !== null && route.admission.accessEpoch === current) continue;
      try { revokeLink(route); audit('revoked', route.admission.admissionId); } catch { audit('cleanup-incomplete', route.admission.admissionId); }
      remove(route);
    }
    if (current === null && ready) invalidate();
  };
  for (const item of listBoundGuestRoutes(0)) track({ ...item, store: createGuestStore(item.ref), confirmed: true }, false);
  checkSettings();
  const watch = setInterval(checkSettings, 250);
  watch.unref();
  const peerRoute = (proof: { admissionId: string; generation: number; guestKey: string }) => {
    const route = routes.get(proof.admissionId);
    if (!ready || !route?.confirmed || route.admission.generation !== proof.generation || settings() !== route.admission.accessEpoch) throw unavailable();
    const current = findGuestAdmission(proof.admissionId, proof.generation);
    if (current?.ref.instanceId !== route.ref.instanceId) throw unavailable();
    route.store.resume(route.admission, proof.guestKey);
    return route;
  };
  const browserGrant = (grant: GuestBrowserGrant) => {
    const peer = peers.get(grant.admissionId);
    if (!peer?.connected || !peer.grant || peer.generation !== grant.generation || peer.channelId !== grant.channelId || peer.grant.grantId !== grant.grantId || peer.grant.expiresAt !== grant.expiresAt || grant.expiresAt <= Date.now()) throw unavailable();
    const route = peerRoute({ ...grant, guestKey: peer.guestKey });
    const browser = browsers.get(grant.admissionId);
    if (!browser || route.store.state().state !== 'shared') throw unavailable();
    const { projectPath, workId, sessionId } = route.ref;
    return { route, browser, ref: { projectPath, workId, sessionId } };
  };
  const connected = (admissionId: string, instanceId: string | undefined): boolean => {
    const peer = peers.get(admissionId);
    const route = routes.get(admissionId);
    if (!peer?.connected || !route || route.ref.instanceId !== instanceId) return false;
    try { peerRoute({ admissionId, ...peer }); return true; }
    catch { peers.delete(admissionId); return false; }
  };
  const presence = (ref: SessionRef): 'connected' | 'disconnected' => {
    const instanceId = findGuestSession(ref)?.instanceId;
    return [...peers.keys()].some(admissionId => connected(admissionId, instanceId)) ? 'connected' : 'disconnected';
  };
  const linkState = (a: GuestAdmission, shared: boolean) => a.guestKey ? shared ? 'active' as const : 'pending' as const
    : routes.get(a.admissionId)?.confirmed ? 'invited' as const : 'replacement_required' as const;
  const guests = (ref: SessionRef) => {
    const prepared = findGuestSession(ref);
    if (!prepared) return [];
    const store = createGuestStore(prepared);
    const shared = store.state().state === 'shared';
    return store.admissions().map(a => ({ admissionId: a.admissionId, guestName: a.guestName, state: linkState(a, shared),
      presence: connected(a.admissionId, prepared.instanceId) ? 'connected' as const : 'disconnected' as const, expiresAt: a.expiresAt }));
  };
  const validateDeliveryNow = (method: string, raw: unknown, value: unknown, sender: Client) => {
    if (sender.role === 'guest' && sender !== client) throw unavailable();
    const result = value as { ok?: boolean; admissionId?: string; generation?: number; routes?: Array<{ admissionId: string; generation: number; guestKey: string }> };
    const validate = (id: string, generation: number, guestKey?: string) => {
      const route = routes.get(id);
      if (!ready || !route?.confirmed || route.admission.generation !== generation || route.admission.expiresAt <= Date.now() || settings() !== route.admission.accessEpoch) throw unavailable();
      if (!ownAdmission(route)) throw unavailable();
      if (guestKey) route.store.resume(route.admission, guestKey);
      if (settings() !== route.admission.accessEpoch || route.admission.expiresAt <= Date.now()) throw unavailable();
    };
    if ((method === 'guest.browser.grant' || method === 'guest.browser.verify') && result.ok) browserGrant(((method === 'guest.browser.grant' ? value : raw) as { grant: GuestBrowserGrant }).grant);
    if (method === 'guest.peer.state' && result.ok) {
      const proof = guestBridgeMethodSchemas['guest.peer.state'].parse(raw);
      peerRoute(proof);
      if (proof.connected && (peers.get(proof.admissionId)?.channelId !== proof.channelId || !peers.get(proof.admissionId)?.connected)) throw unavailable();
    }
    if (method === 'guest.invite.create' || method === 'guest.invite.replace') validate(result.admissionId!, result.generation!);
    if ((method === 'guest.admission.bind' || method === 'guest.admission.check') && result.ok || method === 'guest.chat.request' && sender.role === 'guest') {
      const proof = raw as { admissionId: string; generation: number; guestKey: string };
      validate(proof.admissionId, proof.generation, proof.guestKey);
    }
    if (method === 'guest.route.registered') {
      const proof = raw as { admissionId: string; generation: number };
      validate(proof.admissionId, proof.generation);
    }
    if (method === 'guest.bridge.status') for (const route of result.routes ?? []) validate(route.admissionId, route.generation, route.guestKey);
  };
  return {
    validateDeliveryNow,
    refresh: checkSettings,
    closeRoutes(ref: GuestSessionRef) { for (const route of [...tracked.values()]) if (route.ref.instanceId === ref.instanceId) remove(route); },
    attach(next: Client) {
      if (client && client !== next) { const previous = client; invalidate(); previous.close(); }
      client = next;
      ready = false;
      unsupported = false;
    },
    detach(previous: Client) { if (client === previous) { invalidate(); client = undefined; } },
    stop() { clearInterval(watch); invalidate(); browsers.clear(); for (const timer of expiries.values()) clearTimeout(timer); expiries.clear(); client?.close(); client = undefined; },
    /** Promise settlement is not delivery: a later frame in the same chunk may already have revoked it. */
    async validateDelivery(method: string, raw: unknown, value: unknown, sender: Client) {
      if (sender.role === 'guest' && sender !== client) throw unavailable();
      const result = value as { ok?: boolean; admissionId?: string; generation?: number; routes?: Array<{ admissionId: string; generation: number; guestKey: string }> };
      if ((method === 'guest.browser.grant' || method === 'guest.browser.verify') && result.ok) {
        const { grant } = (method === 'guest.browser.grant' ? value : raw) as { grant: GuestBrowserGrant };
        const { route } = browserGrant(grant);
        const checked = verify(route.ref); if (checked) await checked;
      }
      const ids = method === 'guest.bridge.status' ? (result.routes ?? []).map(route => route.admissionId)
        : method === 'guest.invite.create' || method === 'guest.invite.replace' ? [result.admissionId!]
        : method === 'guest.route.registered' || ['guest.admission.bind', 'guest.admission.check'].includes(method) && result.ok
          || method === 'guest.chat.request' && sender.role === 'guest' ? [(raw as { admissionId: string }).admissionId] : [];
      for (const id of ids) {
        const route = routes.get(id);
        if (!route) throw unavailable();
        const checked = verify(route.ref); if (checked) await checked;
      }
      validateDeliveryNow(method, raw, value, sender);
    },
    async owner(method: GuestOwnerMethodName, raw: unknown): Promise<unknown> {
      checkSettings();
      const schema = guestOwnerMethodSchemas[method];
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new HostError('bad_request', 'Invalid guest request');
      if (method === 'guest.preview.status' || method === 'guest.preview.stop' || method === 'guest.preview.start') {
        if (!options.preview) throw unavailable();
        if (method === 'guest.preview.start') {
          if (options.recoveryReady?.() === false) throw unavailable();
          const input = guestOwnerMethodSchemas[method].parse(raw);
          return options.preview.start(input.ref, input.port, input.copyDependencies);
        }
        const { ref } = guestOwnerMethodSchemas[method].parse(raw);
        return method === 'guest.preview.stop' ? options.preview.stop(ref) : options.preview.status(ref);
      }
      if (method === 'guest.browser.verify') {
        const { grant } = guestOwnerMethodSchemas[method].parse(raw);
        try {
          const { route } = browserGrant(grant);
          const checked = verify(route.ref); if (checked) await checked;
          const { browser, ref } = browserGrant(grant);
          return { ok: true, ref, browser: { ...browser, allowedOrigins: [...browser.allowedOrigins] } };
        } catch { return { ok: false, code: 'unavailable' }; }
      }
      if (method === 'guest.sessions.availability') {
        if (options.recoveryReady?.() === false) return { available: false, reason: 'Guest lifecycle recovery is still pending' };
        if (!options.sessions) return { available: false, reason: 'The isolated interactive guest adapter is not ready' };
        return options.sessions.guestAvailability(guestOwnerMethodSchemas[method].parse(raw));
      }
      if (method === 'guest.sessions.create') {
        if (options.recoveryReady?.() === false) throw unavailable();
        if (!options.sessions) throw unavailable();
        return { ref: await options.sessions.createGuest(guestOwnerMethodSchemas[method].parse(raw)) };
      }
      if (method === 'guest.sessions.status' || method === 'guest.sessions.finish' || method === 'guest.sessions.reopen' || method === 'guest.turns.dismiss') {
        if (!options.lifecycle) throw unavailable();
        if (method !== 'guest.sessions.status' && options.recoveryPending?.() === true) throw new HostError('conflict', 'Guest lifecycle recovery is still pending');
        const { ref } = guestOwnerMethodSchemas[method].parse(raw);
        const status = method === 'guest.sessions.status' ? options.lifecycle.status(ref)
          : method === 'guest.sessions.finish' ? await options.lifecycle.finish(ref)
          : method === 'guest.sessions.reopen' ? options.lifecycle.reopen(ref)
          : options.lifecycle.dismissTurn(ref, guestOwnerMethodSchemas['guest.turns.dismiss'].parse(raw).turnId);
        const agent = options.agent?.(ref);
        return { ...status, presence: presence(ref), guests: guests(ref), ...(agent === undefined ? {} : { agent }) };
      }
      if (method === 'guest.sessions.restart') {
        if (options.recoveryReady?.() === false) throw unavailable();
        if (!options.sessions?.restartGuest || !options.lifecycle) throw unavailable();
        const { ref } = guestOwnerMethodSchemas[method].parse(raw);
        await options.sessions.restartGuest(ref);
        const agent = options.agent?.(ref);
        return { ...options.lifecycle.status(ref), presence: presence(ref), guests: guests(ref), ...(agent === undefined ? {} : { agent }) };
      }
      if (method === 'guest.sessions.resume') {
        if (options.recoveryReady?.() === false) throw unavailable();
        if (!options.sessions) throw unavailable();
        const { ref } = guestOwnerMethodSchemas[method].parse(raw);
        return { ref: await options.sessions.resumeGuest(ref) };
      }
      if (method === 'guest.chat.request') {
        const { ref, message, expectedPhase } = guestOwnerMethodSchemas[method].parse(raw);
        const target = resolve(ref);
        const history = message.type === 'chat.history' || message.type === 'guest.resume' || message.type === 'attachment.get';
        if (!history && ['revoked', 'closed'].includes(target.store.state().state)) throw new HostError('conflict', 'Guest access has ended; finish the session before resuming it');
        if (!history) { const checked = verify(ref); if (checked) await checked; }
        const result = options.conversation ? await options.conversation.request(target.ref, message, undefined, expectedPhase) : fixtureReply(message);
        if (!history) { const deliveryCheck = verify(ref); if (deliveryCheck) await deliveryCheck; }
        if (findGuestSession(ref)?.instanceId !== target.ref.instanceId) throw unavailable();
        return conversationReply(result);
      }
      const params = parsed.data as { ref: SessionRef };
      const prepared = findGuestSession(params.ref);
      if (method === 'guest.invite.status') {
        if (!prepared) return { state: 'none' };
        const store = createGuestStore(prepared);
        const round = store.state().state;
        // The newest live link; an open round without one has no invitation to show.
        const a = round === 'revoked' || round === 'closed' ? store.currentAdmission() : store.admissions().at(-1);
        if (!a) return { state: 'none' };
        const state = a.expiresAt <= Date.now() ? 'expired' : a.state === 'revoked' ? 'revoked' : linkState(a, round === 'shared');
        return { ...routeFields(a), state, guestName: a.guestName };
      }
      const target = resolve(params.ref);
      if (method === 'guest.invite.revoke') {
        const { admissionId } = guestOwnerMethodSchemas[method].parse(raw);
        if (admissionId !== undefined) {
          const a = target.store.admission(admissionId);
          if (!a) throw new HostError('not_found', 'Guest link not found');
          // One guest leaves: the preview and the other guests stay.
          revokeLink({ ...target, admission: a });
          audit('revoked', a.admissionId);
          return { ok: true };
        }
        const live = target.store.admissions();
        revoke(target);
        await options.preview?.stop(target.ref);
        for (const a of live) { remove({ ...target, admission: a }); audit('revoked', a.admissionId); }
        return { ok: true };
      }
      const checked = verify(params.ref); if (checked) await checked;
      const accessEpoch = settings();
      if (unsupported) throw new HostError('conflict', 'Guest Relay unsupported', { reason: 'unsupported_version' });
      if (!client || !ready || accessEpoch === null) throw unavailable();
      const sender = client;
      const currentEpoch = epoch;
      const replacing = method === 'guest.invite.replace';
      if (tracked.size >= 256 && !replacing) throw unavailable();
      const { guestName, expiresAt, webOrigin, browser, admissionId: replaced } = guestOwnerMethodSchemas['guest.invite.replace'].parse(raw);
      if (!replacing && replaced !== undefined) throw new HostError('bad_request', 'Invalid guest request');
      const before = replacing ? replaced === undefined ? target.store.admissions().at(-1) ?? null : target.store.admission(replaced) : null;
      let admission: GuestAdmission;
      try { admission = target.store.issue({ guestName, expiresAt, webOrigin, accessEpoch }, replacing ? 'replace' : 'create', replaced); }
      catch (error) {
        if (error instanceof Error && error.message === 'guest-name-taken') throw new HostError('conflict', 'Another guest of this session already has this name', { reason: 'name_taken' });
        if (error instanceof Error && error.message === 'guest-admission-limit') throw new HostError('conflict', 'This session already has the maximum number of guest links', { reason: 'guest_limit' });
        throw error;
      }
      // Only a replaced link loses its route; the other guests keep theirs.
      if (before) remove({ ...target, admission: before });
      if (browser) browsers.set(admission.admissionId, browser);
      const requestId = randomUUID();
      const route = { ...target, admission, registration: { requestId, client: sender, epoch: currentEpoch } };
      track(route);
      const url = await new Promise<string>((resolveUrl, reject) => {
        const timer = setTimeout(() => { remove(route); settle(requestId, unavailable()); }, options.timeoutMs ?? 10000);
        pending.set(requestId, { route, epoch: currentEpoch, client: sender, resolve: resolveUrl, reject, timer });
        if (!sender.send({ event: 'guest.route.register', data: { requestId, ...routeFields(admission) } } as never)) { remove(route); settle(requestId, unavailable()); }
      });
      const deliveryCheck = verify(params.ref); if (deliveryCheck) await deliveryCheck;
      const current = ownAdmission(route, ['issued']);
      if (currentEpoch !== epoch || client !== sender || !ready || !routes.has(admission.admissionId) || !current || current.expiresAt <= Date.now() || settings() !== admission.accessEpoch) throw unavailable();
      audit('issued', admission.admissionId);
      return { admissionId: admission.admissionId, generation: admission.generation, expiresAt: admission.expiresAt, url };
    },
    async bridge(method: GuestBridgeMethodName, raw: unknown, sender: Client): Promise<unknown> {
      requireBridge(sender, method !== 'guest.bridge.status' && method !== 'guest.route.removed');
      const parsed = guestBridgeMethodSchemas[method].safeParse(raw);
      if (!parsed.success) throw new HostError('bad_request', 'Invalid guest request');
      if (method === 'guest.bridge.status') {
        const status = parsed.data as { available: boolean; relaySupported: boolean };
        unsupported = status.available && !status.relaySupported;
        if (!status.available && !status.relaySupported) { revokeAll(); return { routes: [] }; }
        invalidate();
        if (options.recoveryReady?.() === false) return { routes: [] };
        if (!status.available || !status.relaySupported) return { routes: [] };
        if (settings() === null) return { routes: [] };
        ready = true;
        const restored = [];
        for (const item of listBoundGuestRoutes()) {
          const store = createGuestStore(item.ref);
          try { const checked = verify(item.ref); if (checked) await checked; if (item.admission.accessEpoch !== settings()) { revokeLink({ ...item, store }); continue; } store.resume(item.admission, item.admission.guestKey!); track({ ...item, store, confirmed: true }); restored.push({ ...routeFields(item.admission), guestKey: item.admission.guestKey! }); } catch { /* A candidate is not authority. */ }
        }
        return { routes: restored };
      }
      if (method === 'guest.route.registered') {
        const ack = parsed.data as { requestId: string; admissionId: string; generation: number; routeId: string; url: string };
        const p = pending.get(ack.requestId);
        const a = p?.route.admission;
        if (p) { try { const checked = verify(p.route.ref); if (checked) await checked; } catch { settle(ack.requestId, unavailable()); remove(p.route); throw unavailable(); } }
        if (!p || !a || p.client !== sender || p.epoch !== epoch || ack.admissionId !== a.admissionId || ack.generation !== a.generation || ack.routeId !== a.routeId || new URL(ack.url).origin !== a.webOrigin || a.expiresAt <= Date.now() || settings() !== a.accessEpoch || !ownAdmission(p.route, ['issued'])) {
          if (p) { settle(ack.requestId, unavailable()); remove(p.route); }
          throw unavailable();
        }
        p.route.confirmed = true;
        settle(ack.requestId, undefined, ack.url);
        return { ok: true };
      }
      if (method === 'guest.route.failed') {
        const { requestId } = parsed.data as { requestId: string };
        const p = pending.get(requestId);
        if (p) {
          if (p.client !== sender || p.epoch !== epoch) throw unavailable();
          // A refusal while every Relay slot of this Host is taken is the route limit, not an outage.
          const live = [...tracked.values()].filter(r => r.admission.admissionId !== p.route.admission.admissionId && r.admission.expiresAt > Date.now()).length;
          settle(requestId, live >= RELAY_GUEST_ROUTES ? new HostError('conflict', 'This Mac already has the maximum number of guest links', { reason: 'guest_limit' }) : unavailable());
          remove(p.route);
          return { ok: true };
        }
        const route = [...routes.values()].find(route => route.confirmed && route.registration?.requestId === requestId && route.registration.client === sender && route.registration.epoch === epoch);
        const current = route ? ownAdmission(route, ['issued']) : null;
        if (!route || !current || current.guestKey !== null || current.expiresAt <= Date.now() || settings() !== current.accessEpoch) throw unavailable();
        remove(route);
        audit('route-failed', current.admissionId);
        return { ok: true };
      }
      if (method === 'guest.route.removed') {
        const { requestId } = parsed.data as { requestId: string };
        const removal = removals.get(requestId);
        if (!removal || removal.client !== sender || removal.epoch !== epoch) throw unavailable();
        removals.delete(requestId);
        return { ok: true };
      }
      if (method === 'guest.peer.state' || method === 'guest.browser.grant') {
        const proof = guestBridgeMethodSchemas[method].parse(raw);
        try {
          const route = peerRoute(proof);
          let peer = peers.get(proof.admissionId);
          if (method === 'guest.peer.state') {
            const { connected } = guestBridgeMethodSchemas[method].parse(raw);
            if (!connected) {
              if (peer?.channelId === proof.channelId) peers.delete(proof.admissionId);
              return { ok: true };
            }
            if (peer?.channelId !== proof.channelId) {
              peer = { generation: proof.generation, guestKey: proof.guestKey, channelId: proof.channelId, connected: false };
              peers.set(proof.admissionId, peer);
            }
          } else if (!peer?.connected || peer.channelId !== proof.channelId || route.store.state().state !== 'shared' || !browsers.has(proof.admissionId)) throw unavailable();
          const currentEpoch = epoch;
          const checked = verify(route.ref); if (checked) await checked;
          requireBridge(sender);
          if (epoch !== currentEpoch || peerRoute(proof) !== route || peers.get(proof.admissionId) !== peer) throw unavailable();
          if (method === 'guest.peer.state') {
            peer!.connected = true;
            return { ok: true };
          }
          if (!peer?.connected) throw unavailable();
          peer.grant ??= { admissionId: proof.admissionId, generation: proof.generation, channelId: proof.channelId, grantId: randomUUID(), expiresAt: route.admission.expiresAt };
          browserGrant(peer.grant);
          return { ok: true, grant: { ...peer.grant } };
        } catch { return { ok: false, code: 'unavailable' }; }
      }
      if (method === 'guest.chat.request') {
        const { admissionId, generation, guestKey, message } = guestBridgeMethodSchemas[method].parse(raw);
        const route = routes.get(admissionId);
        if (!route) throw unavailable();
        const currentEpoch = epoch;
        const authorize = () => {
          requireBridge(sender);
          if (!route.confirmed || routes.get(admissionId) !== route || epoch !== currentEpoch || route.admission.generation !== generation || settings() !== route.admission.accessEpoch) throw unavailable();
          const current = findGuestAdmission(admissionId, generation);
          if (current?.ref.instanceId !== route.ref.instanceId) throw unavailable();
          route.store.resume(route.admission, guestKey);
        };
        authorize();
        const checked = verify(route.ref); if (checked) await checked;
        authorize();
        const result = options.conversation
          ? await options.conversation.request(route.ref, message, { proof: routeFields(route.admission), guestKey })
          : fixtureReply(message);
        const deliveryCheck = verify(route.ref); if (deliveryCheck) await deliveryCheck;
        const reply = conversationReply(result);
        authorize();
        return reply;
      }
      const proof = parsed.data as { admissionId: string; generation: number; guestKey: string };
      const route = routes.get(proof.admissionId);
      if (!route || !route.confirmed || route.admission.generation !== proof.generation || settings() !== route.admission.accessEpoch) return { ok: false, code: 'unavailable' };
      const current = findGuestAdmission(proof.admissionId, proof.generation);
      if (!current || current.ref.instanceId !== route.ref.instanceId) return { ok: false, code: 'unavailable' };
      try {
        const checked = verify(route.ref); if (checked) await checked;
        if (!ready || routes.get(proof.admissionId) !== route) throw unavailable();
        route.store.gate(route.admission, proof.guestKey);
        const a = method === 'guest.admission.bind' ? route.store.bind(route.admission, proof.guestKey) : { ...route.store.resume(route.admission, proof.guestKey), firstBinding: false };
        options.conversation?.onBound(route.ref, routeFields(route.admission), proof.guestKey);
        if (settings() !== route.admission.accessEpoch) { revokeLink(route); return { ok: false, code: 'unavailable' }; }
        requireBridge(sender);
        if (routes.get(proof.admissionId) !== route) throw unavailable();
        route.store.resume(route.admission, proof.guestKey);
        audit(method === 'guest.admission.bind' ? 'bound' : 'resumed', proof.admissionId);
        return { ok: true, ...proof, state: route.store.state().state === 'shared' ? 'active' : 'pending', firstBinding: a.firstBinding };
      } catch { audit('denied', proof.admissionId); return { ok: false, code: 'unavailable' }; }
    },
  };
}
export type GuestAccess = ReturnType<typeof createGuestAccess>;
