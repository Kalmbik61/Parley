import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  closeSessionLink, createSessionLink, endStaleSessionLinks, enterSessionLink, findSessionLink, linkPeople, linkPerson, listSessionLinks, liveSessionLink,
  parleyHome, removeLinkPerson, SessionLinkError, setLinkPersonRights, updateSessionLink,
} from '@parley/core';
import type { LinkErrorCode, LinkPerson, ShareLink } from '@parley/core';
import { desktopUiPath } from '@parley/core/desktop-locale';
import { guestBrowserPolicySchema, linkBridgeMethodSchemas, linkOwnerMethodSchemas } from '@parley/protocol';
import type {
  GuestBrowserGrant, LinkBridgeEvents, LinkBridgeMethodName, LinkBridgeParams, LinkBridgeResults, LinkOwnerMethodName, LinkOwnerParams, SessionLinkStatus, SessionRef,
} from '@parley/protocol';
import { guestServerMessageSchema, type GuestClientMessage, type GuestErrorCode, type GuestServerMessage } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';

/** The conversation of a session as the people of its link see it. Access is checked before and after each call. */
export interface LinkConversation {
  request(link: ShareLink, person: LinkPerson, message: GuestClientMessage): Promise<GuestServerMessage>;
  /** A link appeared, or what its people may do changed. */
  changed?(link: ShareLink): void;
  /** The link is over: closed, replaced, out of its term, or its session is closed. */
  ended?(link: ShareLink): void;
}
export interface LinkAccessOptions {
  home?: string;
  /** How long the owner waits for the address of a new link. */
  timeoutMs?: number;
  conversation?: LinkConversation;
  audit?: (outcome: string, linkId: string) => void;
}

/** Relay keeps at most this many guest routes per Host. */
const RELAY_ROUTES = 16;
const SWEEP_MS = 250;
const WRITES: ReadonlySet<GuestClientMessage['type']> = new Set(['chat.send', 'attachment.start', 'attachment.chunk', 'attachment.complete', 'attachment.cancel']);
const refusal: Partial<Record<LinkErrorCode, GuestErrorCode>> = { closed: 'expired', full: 'full', removed: 'revoked', 'view-only': 'view_only', invalid: 'bad_request' };
const conflict = (reason: string) => new HostError('conflict', 'Session link unavailable', { reason });

/** Turning remote access off gives it a new epoch: `null` — it is off now, `undefined` — the settings cannot be read at the moment. */
export function remoteAccessEpoch(home: string): string | null | undefined {
  let raw: string;
  try { raw = readFileSync(desktopUiPath(home), 'utf8'); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined; }
  try {
    const state = JSON.parse(raw) as { remoteAccess?: unknown; remoteAccessEpoch?: unknown } | null;
    if (state?.remoteAccess !== true) return null;
    const epoch = state.remoteAccessEpoch ?? '';
    return typeof epoch === 'string' && epoch.length <= 128 ? epoch : null;
  } catch { return undefined; }
}

/** Who may reach a session by its link. Decided here from the stored link each time; the Bridge and the page only ask. */
export function createLinkAccess(options: LinkAccessOptions = {}) {
  const home = options.home ?? parleyHome();
  let bridge: Client | undefined;
  /** `unsupported` — the Relay is too old to carry links. */
  let relay: 'unknown' | 'ready' | 'unsupported' = 'unknown';
  /** Addresses the Bridge reported on this connection; they hold the link secret and stay in memory. */
  const addresses = new Map<string, string>();
  /** The address each link was first given in this run of Host; a reconnect of the Bridge keeps it. */
  const given = new Map<string, string>();
  const asked = new Map<string, string>();
  const waiting = new Map<string, (url: string | null) => void>();
  const peers = new Map<string, { linkId: string; guestKey: string; channelId: string; grant?: GuestBrowserGrant }>();

  const send = <E extends keyof LinkBridgeEvents>(event: E, data: LinkBridgeEvents[E]) => bridge?.send({ event, data } as never);
  const reset = () => {
    relay = 'unknown';
    addresses.clear();
    asked.clear();
    peers.clear();
    for (const settle of [...waiting.values()]) settle(null);
  };
  /** The link as it is now, not as it was when a call began. */
  const current = (linkId: string): ShareLink | null => {
    const link = liveSessionLink(linkId);
    return link !== null && link.accessEpoch === remoteAccessEpoch(home) ? link : null;
  };
  const end = (link: ShareLink, outcome: string) => {
    const { linkId } = link;
    addresses.delete(linkId);
    given.delete(linkId);
    for (const [requestId, id] of asked) if (id === linkId) asked.delete(requestId);
    for (const [personId, peer] of peers) if (peer.linkId === linkId) peers.delete(personId);
    waiting.get(linkId)?.(null);
    send('link.route.close', { linkId });
    options.audit?.(outcome, linkId);
    options.conversation?.ended?.(link);
  };
  let sweepFailed = false;
  const sweep = () => {
    // Only the connections wait for this: every request below checks the link itself.
    try {
      for (const link of endStaleSessionLinks(() => remoteAccessEpoch(home))) end(link, 'ended');
      sweepFailed = false;
    } catch {
      if (!sweepFailed) options.audit?.('sweep-failed', '');
      sweepFailed = true;
    }
  };
  sweep();
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();

  const route = ({ linkId, routeId, webOrigin }: ShareLink) => {
    const requestId = randomUUID();
    asked.set(requestId, linkId);
    return { requestId, linkId, routeId, webOrigin };
  };
  const status = (ref: SessionRef): SessionLinkStatus => {
    const link = findSessionLink(ref);
    if (link === null || current(link.linkId) === null) return { state: 'none' };
    return {
      state: 'on', linkId: link.linkId, rights: link.rights, maxPeople: link.maxPeople, expiresAt: link.expiresAt, showHistory: link.visibleFrom === null,
      browser: link.browser !== null, url: addresses.get(link.linkId) ?? null,
      people: linkPeople(link.linkId).map(({ personId, name, rights, removed }) => ({ personId, name, rights, removed, connected: !removed && peers.has(personId) })),
    };
  };
  const own = (ref: SessionRef): ShareLink => {
    const link = findSessionLink(ref);
    if (link === null) throw new HostError('not_found', 'This session has no link');
    return link;
  };
  const create = async ({ ref, browser, ...input }: LinkOwnerParams<'link.create'>) => {
    const accessEpoch = remoteAccessEpoch(home);
    if (bridge === undefined || relay !== 'ready' || typeof accessEpoch !== 'string') throw conflict(relay === 'unsupported' ? 'unsupported_version' : 'unavailable');
    const previous = findSessionLink(ref);
    // A replaced link gives its place back.
    if (listSessionLinks().length - (previous === null ? 0 : 1) >= RELAY_ROUTES) throw conflict('link_limit');
    const link = createSessionLink(ref, { ...input, accessEpoch, browser: browser === undefined ? null : JSON.stringify(browser) });
    options.conversation?.changed?.(link);
    if (previous !== null) end(previous, 'replaced');
    const url = await new Promise<string | null>(resolve => {
      const settle = (value: string | null) => { clearTimeout(limit); waiting.delete(link.linkId); resolve(value); };
      const limit = setTimeout(() => settle(null), options.timeoutMs ?? 10_000);
      waiting.set(link.linkId, settle);
      send('link.route.open', route(link));
    });
    if (url === null) {
      // Nobody has seen the address: a link that only looks created would be worse than an error.
      closeSessionLink(link.linkId);
      end(link, 'failed');
      throw conflict('unavailable');
    }
    options.audit?.('created', link.linkId);
    return status(ref);
  };

  /** A person of a live link, or the reason they are not let in. */
  const person = (linkId: string, guestKey: string): { link: ShareLink; person: LinkPerson } => {
    if (current(linkId) === null) throw new SessionLinkError('closed');
    return linkPerson(linkId, guestKey);
  };
  const answer = <T>(body: () => T): T | { ok: false; code: GuestErrorCode } => {
    try { return body(); }
    catch (error) { return { ok: false, code: error instanceof SessionLinkError ? refusal[error.code] ?? 'unavailable' : 'unavailable' }; }
  };
  const browserPeer = (linkId: string, guestKey: string, channelId: string) => {
    const found = person(linkId, guestKey);
    const peer = peers.get(found.person.personId);
    // The browser is an input to the owner's sites: looking on is not enough for it.
    if (found.person.rights !== 'write' || found.link.browser === null || peer?.channelId !== channelId) throw new SessionLinkError('closed');
    return { ...found, peer, browser: guestBrowserPolicySchema.parse(JSON.parse(found.link.browser)) };
  };
  const handlers: { [M in LinkBridgeMethodName]: (params: LinkBridgeParams<M>) => LinkBridgeResults[M] | Promise<LinkBridgeResults[M]> } = {
    'link.bridge.status': ({ available }) => {
      reset();
      relay = available ? 'ready' : 'unsupported';
      sweep();
      return { routes: available ? listSessionLinks().filter(link => current(link.linkId) !== null).map(route) : [] };
    },
    'link.route.opened': ({ requestId, linkId, url }) => {
      if (asked.get(requestId) !== linkId || new URL(url).origin !== current(linkId)?.webOrigin) throw conflict('unavailable');
      // The keys of remote access were reset, or it moved to another Relay: the address people hold is dead, and so are their places.
      if ((given.get(linkId) ?? url) !== url) {
        const link = current(linkId)!;
        closeSessionLink(linkId);
        end(link, 'address-changed');
        return { ok: true };
      }
      given.set(linkId, url);
      addresses.set(linkId, url);
      waiting.get(linkId)?.(url);
      return { ok: true };
    },
    'link.route.failed': ({ requestId, linkId }) => {
      if (asked.get(requestId) !== linkId) throw conflict('unavailable');
      addresses.delete(linkId);
      waiting.get(linkId)?.(null);
      return { ok: true };
    },
    'link.enter': ({ linkId, guestKey, name }) => answer(() => {
      if (current(linkId) === null) throw new SessionLinkError('closed');
      const entered = enterSessionLink(linkId, guestKey, name);
      if (entered.first) options.audit?.('entered', linkId);
      return { ok: true as const, name: entered.person.name, rights: entered.person.rights };
    }),
    'link.check': ({ linkId, guestKey }) => answer(() => {
      const { name, rights } = person(linkId, guestKey).person;
      return { ok: true as const, name, rights };
    }),
    'link.presence': ({ linkId, guestKey, channelId, connected }) => {
      // A connection left behind may report its end after the one that replaced it.
      if (!connected) { for (const [id, peer] of peers) if (peer.channelId === channelId && peer.guestKey === guestKey) peers.delete(id); }
      else peers.set(person(linkId, guestKey).person.personId, { linkId, guestKey, channelId });
      return { ok: true };
    },
    'link.request': async ({ linkId, guestKey, message }) => {
      const found = person(linkId, guestKey);
      if (message.type === 'guest.hello') return { type: 'guest.capabilities', protocol: 1, features: options.conversation ? found.person.rights === 'write' ? ['chat', 'attachments'] : ['chat'] : [] };
      if (WRITES.has(message.type) && found.person.rights !== 'write') return { type: 'guest.error', code: 'view_only' };
      const reply = guestServerMessageSchema.safeParse(await options.conversation?.request(found.link, found.person, message));
      person(linkId, guestKey);
      return reply.success ? reply.data : { type: 'guest.error', code: 'unavailable' };
    },
    'link.browser.grant': ({ linkId, guestKey, channelId }) => answer(() => {
      const { link, person: { personId }, peer } = browserPeer(linkId, guestKey, channelId);
      // The Desktop side knows a guest by `admissionId`: here it is the person.
      if (peer.grant === undefined || peer.grant.expiresAt <= Date.now()) peer.grant = { admissionId: personId, generation: 1, channelId, grantId: randomUUID(), expiresAt: link.expiresAt };
      return { ok: true as const, grant: { ...peer.grant } };
    }),
  };

  return {
    attach(next: Client) {
      const previous = bridge;
      reset();
      bridge = next;
      if (previous !== undefined && previous !== next) previous.close();
    },
    detach(previous: Client) {
      if (bridge !== previous) return;
      bridge = undefined;
      reset();
    },
    stop() {
      clearInterval(timer);
      const previous = bridge;
      bridge = undefined;
      reset();
      previous?.close();
    },
    async owner<M extends LinkOwnerMethodName>(method: M, raw: unknown): Promise<unknown> {
      const parsed = linkOwnerMethodSchemas[method].safeParse(raw);
      if (!parsed.success) throw new HostError('bad_request', 'Invalid link request');
      if (method === 'link.browser.verify') {
        const { grant } = parsed.data as LinkOwnerParams<'link.browser.verify'>;
        return answer(() => {
          const known = peers.get(grant.admissionId);
          if (known?.grant?.grantId !== grant.grantId || known.grant.expiresAt !== grant.expiresAt || grant.expiresAt <= Date.now()) throw new SessionLinkError('closed');
          const { link: { projectPath, workId, sessionId }, browser } = browserPeer(known.linkId, known.guestKey, grant.channelId);
          return { ok: true as const, ref: { projectPath, workId, sessionId }, browser };
        });
      }
      try {
        const { ref } = parsed.data as { ref: SessionRef };
        if (method === 'link.create') return await create(parsed.data as LinkOwnerParams<'link.create'>);
        if (method === 'link.update') {
          const { rights, maxPeople, expiresAt } = parsed.data as LinkOwnerParams<'link.update'>;
          const link = updateSessionLink(own(ref).linkId, { rights, maxPeople, expiresAt });
          options.conversation?.changed?.(link);
        } else if (method === 'link.close') {
          const link = findSessionLink(ref);
          if (link !== null) { closeSessionLink(link.linkId); end(link, 'closed'); }
        } else if (method === 'link.person.rights') {
          const { personId, rights } = parsed.data as LinkOwnerParams<'link.person.rights'>;
          const link = own(ref);
          setLinkPersonRights(link.linkId, personId, rights);
          options.conversation?.changed?.(link);
        } else if (method === 'link.person.remove') {
          const { personId } = parsed.data as LinkOwnerParams<'link.person.remove'>;
          const link = own(ref);
          const { linkId } = link;
          removeLinkPerson(linkId, personId);
          options.conversation?.changed?.(link);
          peers.delete(personId);
          send('link.person.drop', { linkId, guestKey: linkPeople(linkId).find(item => item.personId === personId)!.guestKey });
        }
        return status(ref);
      } catch (error) { throw error instanceof SessionLinkError ? conflict(error.code) : error; }
    },
    async bridge<M extends LinkBridgeMethodName>(method: M, raw: unknown, sender: Client): Promise<LinkBridgeResults[M]> {
      if (sender !== bridge || method !== 'link.bridge.status' && relay !== 'ready') throw conflict('unavailable');
      const parsed = linkBridgeMethodSchemas[method].safeParse(raw);
      if (!parsed.success) throw new HostError('bad_request', 'Invalid link request');
      const result = await handlers[method](parsed.data as LinkBridgeParams<M>);
      if (sender !== bridge) throw conflict('unavailable');
      return result;
    },
  };
}
export type LinkAccess = ReturnType<typeof createLinkAccess>;
