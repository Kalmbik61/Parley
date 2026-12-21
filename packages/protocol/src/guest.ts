import { z } from 'zod';
import type { SessionRef } from './types.js';
import {
  GUEST_FEATURE, guestAgentStateSchema, guestErrorCodeSchema, guestExpirySchema, guestGenerationSchema,
  guestOpaqueIdSchema, guestStateSchema, guestWebOriginSchema, isPrivateIpv4,
  guestClientMessageSchema, guestServerMessageSchema,
} from './remote/guest.js';
import { routeIdSchema, routeSecretSchema } from './remote/relay.js';

export { GUEST_FEATURE, isPrivateIpv4 } from './remote/guest.js';
const ref: z.ZodType<SessionRef> = z.strictObject({
  projectPath: z.string().min(1).max(4096), workId: guestOpaqueIdSchema, sessionId: guestOpaqueIdSchema,
});
const admission = { admissionId: guestOpaqueIdSchema, generation: guestGenerationSchema };
const route = { ...admission, routeId: routeIdSchema, expiresAt: guestExpirySchema, webOrigin: guestWebOriginSchema };
// Same canonical 32-byte encoding as route secrets, but this value is the public Noise static key.
export const guestPublicKeySchema = routeSecretSchema;
const key = { ...admission, guestKey: guestPublicKeySchema };
const requestId = guestOpaqueIdSchema;
const guestName = z.string().min(1).max(128);
const inviteUrl = z.string().max(8192).refine(value => {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.hash.length > 1 && !url.search; }
  catch { return false; }
}, 'invitation credentials belong in the HTTPS URL fragment');
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Loopback spellings accepted in guest site addresses: names and IP forms in URL hostname encoding. */
export function isGuestLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** Публичное DNS-имя для режима «любые публичные сайты»: не адрес, не локальное имя и не суффикс `.localhost`. */
export function isGuestPublicName(host: string): boolean {
  if (isGuestLocalHost(host) || IPV4.exec(host) !== null || host.includes(':') || host.length > 253) return false;
  if (host.endsWith('.localhost')) return false;
  return host.split('.').every(label => DNS_LABEL.test(label));
}

export interface GuestSiteAddress {
  secure: boolean;
  host: string;
  port: number;
}

/** Точный разбор разрешённой записи `scheme://host[:port]`: петля, частный IPv4 владельца или явный обычный сайт. */
export function parseGuestSiteAddress(value: string): GuestSiteAddress | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
    if (url.origin !== value) return null;
    const port = Number(url.port || (url.protocol === 'https:' ? '443' : '80'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const secure = url.protocol === 'https:';
    const host = url.hostname;
    if (isGuestLocalHost(host)) return { secure, host, port };
    if (IPV4.exec(host) !== null) return isPrivateIpv4(host) ? { secure, host, port } : null;
    if (host.startsWith('[') || host.includes(':') || !isGuestPublicName(host)) return null;
    return { secure, host, port };
  } catch {
    return null;
  }
}

export const guestBrowserOriginSchema = z.string().max(2048).refine(value => parseGuestSiteAddress(value) !== null,
  'expected an exact http(s) site address with an allowed host and port');

/** Вход политики без ссылки на выводимый тип схемы: схема сама использует эту проверку. */
export interface GuestBrowserPolicyInput {
  allowedOrigins: readonly string[];
  allowPublicSites?: boolean | undefined;
}

/** Одна чистая проверка для main-фильтра, навигации профиля и клиентской адресной строки.
 *  Записи разрешают свой транспортный пару: http — ещё и ws, https — ещё и wss на том же порту.
 *  Режим allowPublicSites разрешает только обычные порты 80/443; локальные и частные адреса требуют явной записи. */
export function guestBrowserAllowsUrl(policy: GuestBrowserPolicyInput, raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192 || raw !== raw.trim()) return false;
  for (const character of raw) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || character === '\\') return false;
  }
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const insecure = url.protocol === 'http:' || url.protocol === 'ws:';
  if ((!secure && !insecure) || url.username !== '' || url.password !== '') return false;
  const host = url.hostname;
  if (host.length > 253) return false;
  const port = url.port === '' ? (secure ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1) return false;
  // Сначала строгая проверка всех записей: одна невалидная закрывает всю политику.
  const sites = policy.allowedOrigins.map(entry => parseGuestSiteAddress(entry));
  if (sites.some(site => site === null)) return false;
  for (const site of sites) {
    if (site!.host !== host || site!.port !== port) continue;
    if ((secure && site!.secure) || (insecure && !site!.secure)) return true;
  }
  return policy.allowPublicSites === true && port === (secure ? 443 : 80) && isGuestPublicName(host);
}

export const guestBrowserPolicySchema = z.strictObject({
  startUrl: z.string().min(1).max(8192).optional(),
  // Пустой список — адресов из приглашения нет: участник видит вкладки, открытые владельцем (G49).
  allowedOrigins: z.array(guestBrowserOriginSchema).max(32),
  allowPublicSites: z.boolean().optional(),
}).refine(({ startUrl, allowedOrigins, allowPublicSites }) => {
  if (startUrl === undefined) return true;
  // Стартовый адрес — страница, а не сокет: ws/wss разрешены записи только для внутристраничных соединений.
  try { if (startUrl !== startUrl.trim() || !['http:', 'https:'].includes(new URL(startUrl).protocol)) return false; }
  catch { return false; }
  return guestBrowserAllowsUrl({ allowedOrigins, allowPublicSites }, startUrl);
}, 'start URL must be an allowed guest site address');
export type GuestBrowserPolicy = z.infer<typeof guestBrowserPolicySchema>;
export const guestBrowserGrantSchema = z.strictObject({
  ...admission, channelId: guestOpaqueIdSchema, grantId: guestOpaqueIdSchema, expiresAt: guestExpirySchema,
});
export type GuestBrowserGrant = z.infer<typeof guestBrowserGrantSchema>;
const peer = { ...key, channelId: guestOpaqueIdSchema };
const prepare = z.strictObject({ ref, guestName, expiresAt: guestExpirySchema, webOrigin: guestWebOriginSchema, browser: guestBrowserPolicySchema.optional() });
/** `admissionId` names the unused link to swap; absent means the newest link of the session. */
const replace = z.strictObject({ ...prepare.shape, admissionId: guestOpaqueIdSchema.optional() });
const issued = z.strictObject({ ...admission, expiresAt: guestExpirySchema, url: inviteUrl });
const acknowledgement = z.strictObject({ ok: z.literal(true) });
const failure = z.strictObject({ ok: z.literal(false), code: guestErrorCodeSchema });
const binding = z.union([
  z.strictObject({ ok: z.literal(true), ...key, state: z.enum(['pending', 'active']), firstBinding: z.boolean() }),
  failure,
]);

const sessionChoice = {
  projectPath: z.string().min(1).max(4096), workId: guestOpaqueIdSchema,
  provider: z.string().min(1).max(128),
  role: z.strictObject({ source: z.enum(['builtin', 'claude', 'codex', 'parley']), name: z.string().min(1).max(4096) }).nullable().optional(),
  agent: z.string().min(1).max(4096).optional(),
  model: z.string().max(256).regex(/^(?!-)[^\s]*$/).nullable().optional(),
  effort: z.string().max(128).regex(/^[a-zA-Z0-9_-]*$/).nullable().optional(),
  /** `here` — the agent works in the project folder without a copy; absent means a copy. */
  mode: z.enum(['copy', 'here']).optional(),
  /** The guest agent runs with the owner's own permissions instead of the guest sandbox. */
  trusted: z.literal(true).optional(),
};
export const guestSessionChoiceSchema = z.strictObject(sessionChoice);
export const guestSessionCreateSchema = z.strictObject({ ...sessionChoice, label: z.string().max(256), prompt: z.string().max(16384).refine(value => new TextEncoder().encode(value).length <= 16384, 'The preparation prompt exceeds 16 KiB') });
export const guestSessionAvailabilitySchema = z.union([
  z.strictObject({ available: z.literal(true), baseCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional() }),
  z.strictObject({ available: z.literal(false), reason: z.string().min(1).max(4096) }),
]);
export type GuestSessionChoice = z.infer<typeof guestSessionChoiceSchema>;
export type GuestSessionCreate = z.infer<typeof guestSessionCreateSchema>;
export type GuestSessionAvailability = z.infer<typeof guestSessionAvailabilitySchema>;

const guestResultViewSchema = z.strictObject({ state: z.enum(['none', 'capturing', 'recoverable', 'published', 'empty', 'in-place']),
  branch: z.string().min(1).max(256).optional(), error: z.string().min(1).max(256).optional(), cleanup: z.enum(['pending', 'done']).optional() });
export const guestAgentStatusSchema = z.strictObject({
  state: guestAgentStateSchema,
  issue: z.enum(['network', 'authentication', 'rate_limit', 'model', 'provider', 'interrupted', 'disconnected']).optional(),
});
export type GuestAgentStatus = z.infer<typeof guestAgentStatusSchema>;
export type GuestAgentIssue = NonNullable<GuestAgentStatus['issue']>;
/** One live link of a session: each guest has their own link, name and presence. */
export const guestLinkSchema = z.strictObject({
  admissionId: guestOpaqueIdSchema, guestName,
  state: z.enum(['invited', 'pending', 'active', 'replacement_required']),
  presence: z.enum(['connected', 'disconnected']),
  expiresAt: guestExpirySchema,
});
export type GuestLink = z.infer<typeof guestLinkSchema>;
export const guestSessionStatusSchema = z.strictObject({
  state: z.enum(['prepared', 'issued', 'pending', 'shared', 'revoked', 'closed']),
  sharedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  closedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  presence: z.enum(['connected', 'disconnected']).optional(),
  /** Live links, oldest first. A round stays open when it has none. */
  guests: z.array(guestLinkSchema).max(16).optional(),
  trusted: z.literal(true).optional(),
  agent: guestAgentStatusSchema.optional(),
  result: guestResultViewSchema,
  /** The last preserved result of a finished round before the owner resumed the card (G26). */
  previousResult: guestResultViewSchema.optional(),
  continuation: z.strictObject({ available: z.boolean(), reason: z.string().min(1).max(4096).optional() }),
  interruption: z.strictObject({ turnId: guestOpaqueIdSchema, outcome: z.enum(['sending', 'submitted', 'refused', 'unknown', 'done', 'interrupted', 'requested', 'not-active']) }).optional(),
  /** The latest delivery of any author whose outcome is unknown: the one the owner may dismiss. */
  uncertainTurnId: guestOpaqueIdSchema.optional(),
});

export const guestPreviewStatusSchema = z.strictObject({
  state: z.enum(['stopped', 'starting', 'running', 'stopping', 'failed']),
  detail: z.enum(['external_link', 'hard_link', 'secret_configuration', 'size_limit', 'changed', 'unreadable', 'source_missing']).optional(),
  url: z.string().max(128).regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/).optional(),
  reason: z.enum(['unavailable', 'invalid_project', 'no_dev_script', 'dependencies_missing', 'dependencies_unsafe', 'port_in_use', 'startup_failed', 'cleanup_incomplete']).optional(),
});
export type GuestPreviewStatus = z.infer<typeof guestPreviewStatusSchema>;

/** Owner only. A prepared local guest record must exist; create/replace await the matching registration ack.
 * The returned URL is ephemeral and must not be broadcast, logged or persisted. Replace is pre-bind only. */
export const guestOwnerMethodSchemas = {
  'guest.preview.status': z.strictObject({ ref }),
  'guest.preview.start': z.strictObject({ ref, port: z.number().int().min(1024).max(65535), copyDependencies: z.boolean().optional() }),
  'guest.preview.stop': z.strictObject({ ref }),
  'guest.browser.verify': z.strictObject({ grant: guestBrowserGrantSchema, pageId: guestOpaqueIdSchema.optional() }),
  'guest.chat.request': z.strictObject({ ref, message: guestClientMessageSchema, expectedPhase: z.enum(['preparation', 'shared', 'continuation']).optional() }),
  'guest.sessions.availability': guestSessionChoiceSchema,
  'guest.sessions.create': guestSessionCreateSchema,
  'guest.sessions.status': z.strictObject({ ref }),
  'guest.sessions.finish': z.strictObject({ ref }),
  'guest.sessions.resume': z.strictObject({ ref }),
  /** Trusted guest in an open round without an agent process: starts it again with `--resume`. */
  'guest.sessions.restart': z.strictObject({ ref }),
  /** A round closed for everyone opens again with the same agent; new links are issued separately. */
  'guest.sessions.reopen': z.strictObject({ ref }),
  /** Settles a delivery a Host restart left `unknown` as interrupted, so the queue moves on. */
  'guest.turns.dismiss': z.strictObject({ ref, turnId: guestOpaqueIdSchema }),
  'guest.invite.create': prepare,
  'guest.invite.replace': replace,
  'guest.invite.status': z.strictObject({ ref }),
  /** With `admissionId` one guest leaves; without it access closes for everyone (the round stays until Finish). */
  'guest.invite.revoke': z.strictObject({ ref, admissionId: guestOpaqueIdSchema.optional() }),
} as const;
export const guestOwnerResultSchemas = {
  'guest.preview.status': guestPreviewStatusSchema,
  'guest.preview.start': guestPreviewStatusSchema,
  'guest.preview.stop': guestPreviewStatusSchema,
  'guest.browser.verify': z.union([z.strictObject({ ok: z.literal(true), ref, browser: guestBrowserPolicySchema }), failure]),
  'guest.chat.request': guestServerMessageSchema,
  'guest.sessions.availability': guestSessionAvailabilitySchema,
  'guest.sessions.create': z.strictObject({ ref }),
  'guest.sessions.status': guestSessionStatusSchema,
  'guest.sessions.finish': guestSessionStatusSchema,
  'guest.sessions.resume': z.strictObject({ ref }),
  'guest.sessions.restart': guestSessionStatusSchema,
  'guest.sessions.reopen': guestSessionStatusSchema,
  'guest.turns.dismiss': guestSessionStatusSchema,
  'guest.invite.create': issued,
  'guest.invite.replace': issued,
  'guest.invite.status': z.union([
    z.strictObject({ state: z.literal('none') }),
    z.strictObject({ ...route, state: guestStateSchema, guestName }),
  ]),
  'guest.invite.revoke': acknowledgement,
} as const;

/** First negotiate GUEST_FEATURE on the ordinary authenticated connection, then open this private role. */
export const guestBridgeHelloSchema = z.strictObject({
  token: z.string().min(1).max(4096), protocol: z.number().int().positive(), client: z.literal('guest'),
  features: z.tuple([z.literal(GUEST_FEATURE)]),
});

/** These methods are never registered in the ordinary/phone RPC dictionary. */
export const guestBridgeMethodSchemas = {
  'guest.peer.state': z.strictObject({ ...peer, connected: z.boolean() }),
  'guest.browser.grant': z.strictObject(peer),
  'guest.chat.request': z.strictObject({ ...key, message: guestClientMessageSchema }),
  'guest.bridge.status': z.strictObject({ available: z.boolean(), relaySupported: z.boolean() }),
  'guest.route.registered': z.strictObject({ requestId, ...admission, routeId: routeIdSchema, url: inviteUrl }),
  'guest.route.failed': z.strictObject({ requestId, code: guestErrorCodeSchema }),
  'guest.route.removed': z.strictObject({ requestId }),
  // Bridge supplies the key authenticated by Noise, never an unverified browser claim.
  'guest.admission.bind': z.strictObject(key),
  'guest.admission.check': z.strictObject(key),
} as const;
export const guestBridgeResultSchemas = {
  'guest.peer.state': z.union([acknowledgement, failure]),
  'guest.browser.grant': z.union([z.strictObject({ ok: z.literal(true), grant: guestBrowserGrantSchema }), failure]),
  'guest.chat.request': guestServerMessageSchema,
  // Only bound routes survive restart. A lost unbound PSK requires replacement, never reconstruction.
  'guest.bridge.status': z.strictObject({ routes: z.array(z.strictObject({ ...route, guestKey: guestPublicKeySchema })).max(256) }),
  'guest.route.registered': acknowledgement,
  'guest.route.failed': acknowledgement,
  'guest.route.removed': acknowledgement,
  // A timeout is binding_uncertain, never proof of failure: retry/check the same authenticated key.
  'guest.admission.bind': binding,
  'guest.admission.check': binding,
} as const;

/** Host targets only its authenticated guest Bridge. Never send these through broadcast Events. */
export const guestBridgeEventSchemas = {
  'guest.route.register': z.strictObject({ requestId, ...route }),
  'guest.route.remove': z.strictObject({ requestId, ...admission, routeId: routeIdSchema }),
} as const;
export type GuestOwnerMethodName = keyof typeof guestOwnerMethodSchemas;
export type GuestOwnerParams<M extends GuestOwnerMethodName> = z.infer<(typeof guestOwnerMethodSchemas)[M]>;
export type GuestOwnerResults = { [M in GuestOwnerMethodName]: z.infer<(typeof guestOwnerResultSchemas)[M]> };
export type GuestBridgeMethodName = keyof typeof guestBridgeMethodSchemas;
export type GuestBridgeParams<M extends GuestBridgeMethodName> = z.infer<(typeof guestBridgeMethodSchemas)[M]>;
export type GuestBridgeResults = { [M in GuestBridgeMethodName]: z.infer<(typeof guestBridgeResultSchemas)[M]> };
export type GuestBridgeEvents = { [E in keyof typeof guestBridgeEventSchemas]: z.infer<(typeof guestBridgeEventSchemas)[E]> };
