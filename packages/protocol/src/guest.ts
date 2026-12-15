import { z } from 'zod';
import type { SessionRef } from './types.js';
import {
  GUEST_FEATURE, guestErrorCodeSchema, guestExpirySchema, guestGenerationSchema,
  guestOpaqueIdSchema, guestStateSchema, guestWebOriginSchema,
  guestClientMessageSchema, guestServerMessageSchema,
} from './remote/guest.js';
import { routeIdSchema, routeSecretSchema } from './remote/relay.js';

export { GUEST_FEATURE } from './remote/guest.js';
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
export const guestBrowserPolicySchema = z.strictObject({
  startUrl: z.string().min(1).max(8192),
  allowedOrigins: z.array(guestWebOriginSchema.refine(value => { try { return new URL(value).port === ''; } catch { return false; } }, 'expected HTTPS port 443')).min(1).max(32),
}).refine(({ startUrl, allowedOrigins }) => {
  try {
    const url = new URL(startUrl);
    return startUrl === startUrl.trim() && url.protocol === 'https:' && !url.username && !url.password && !url.port && allowedOrigins.includes(url.origin);
  } catch { return false; }
}, 'start URL must belong to an allowed HTTPS origin');
export type GuestBrowserPolicy = z.infer<typeof guestBrowserPolicySchema>;
export const guestBrowserGrantSchema = z.strictObject({
  ...admission, channelId: guestOpaqueIdSchema, grantId: guestOpaqueIdSchema, expiresAt: guestExpirySchema,
});
export type GuestBrowserGrant = z.infer<typeof guestBrowserGrantSchema>;
const peer = { ...key, channelId: guestOpaqueIdSchema };
const prepare = z.strictObject({ ref, guestName, expiresAt: guestExpirySchema, webOrigin: guestWebOriginSchema, browser: guestBrowserPolicySchema.optional() });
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

export const guestSessionStatusSchema = z.strictObject({
  state: z.enum(['prepared', 'issued', 'pending', 'shared', 'revoked', 'closed']),
  sharedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  closedSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  presence: z.enum(['connected', 'disconnected']).optional(),
  result: z.strictObject({ state: z.enum(['none', 'capturing', 'recoverable', 'published', 'empty']),
    branch: z.string().min(1).max(256).optional(), error: z.string().min(1).max(256).optional(), cleanup: z.enum(['pending', 'done']).optional() }),
  continuation: z.strictObject({ available: z.boolean(), reason: z.string().min(1).max(4096).optional() }),
  interruption: z.strictObject({ turnId: guestOpaqueIdSchema, outcome: z.enum(['sending', 'submitted', 'refused', 'unknown', 'done', 'interrupted', 'requested', 'not-active']) }).optional(),
});

/** Owner only. A prepared local guest record must exist; create/replace await the matching registration ack.
 * The returned URL is ephemeral and must not be broadcast, logged or persisted. Replace is pre-bind only. */
export const guestOwnerMethodSchemas = {
  'guest.browser.verify': z.strictObject({ grant: guestBrowserGrantSchema, pageId: guestOpaqueIdSchema.optional() }),
  'guest.chat.request': z.strictObject({ ref, message: guestClientMessageSchema, expectedPhase: z.enum(['preparation', 'shared', 'continuation']).optional() }),
  'guest.sessions.availability': guestSessionChoiceSchema,
  'guest.sessions.create': guestSessionCreateSchema,
  'guest.sessions.status': z.strictObject({ ref }),
  'guest.sessions.finish': z.strictObject({ ref }),
  'guest.invite.create': prepare,
  'guest.invite.replace': prepare,
  'guest.invite.status': z.strictObject({ ref }),
  'guest.invite.revoke': z.strictObject({ ref }),
} as const;
export const guestOwnerResultSchemas = {
  'guest.browser.verify': z.union([z.strictObject({ ok: z.literal(true), browser: guestBrowserPolicySchema }), failure]),
  'guest.chat.request': guestServerMessageSchema,
  'guest.sessions.availability': guestSessionAvailabilitySchema,
  'guest.sessions.create': z.strictObject({ ref }),
  'guest.sessions.status': guestSessionStatusSchema,
  'guest.sessions.finish': guestSessionStatusSchema,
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
