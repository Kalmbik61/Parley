import { z } from 'zod';
import type { SessionRef } from './types.js';
import {
  guestErrorCodeSchema, guestExpirySchema, guestOpaqueIdSchema, guestWebOriginSchema, guestClientMessageSchema, guestServerMessageSchema, linkRightsSchema,
} from './remote/guest.js';
import { routeIdSchema, routeSecretSchema } from './remote/relay.js';
import { guestBrowserGrantSchema, guestBrowserPolicySchema, type GuestBrowserPolicy } from './guest.js';

/** Access to an ordinary session by a link. The owner's side and the private channel between Host and Bridge. */
const ref: z.ZodType<SessionRef> = z.strictObject({ projectPath: z.string().min(1).max(4096), workId: guestOpaqueIdSchema, sessionId: guestOpaqueIdSchema });
const linkId = guestOpaqueIdSchema;
const personId = guestOpaqueIdSchema;
const requestId = guestOpaqueIdSchema;
const maxPeople = z.number().int().min(1).max(16);
const name = z.string().min(1).max(64);
const url = z.string().max(8192).refine(value => {
  try { const parsed = new URL(value); return parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.hash.length > 1 && !parsed.search; }
  catch { return false; }
}, 'the link secret belongs in the HTTPS URL fragment');
const ok = z.strictObject({ ok: z.literal(true) });
const failure = z.strictObject({ ok: z.literal(false), code: guestErrorCodeSchema });

export const sessionLinkStatusSchema = z.union([
  z.strictObject({ state: z.literal('none') }),
  z.strictObject({
    state: z.literal('on'), linkId, rights: linkRightsSchema, maxPeople, expiresAt: guestExpirySchema, showHistory: z.boolean(), browser: z.boolean(),
    /** `null` — the Relay does not carry the link now; the same link works again once it does. */
    url: url.nullable(),
    people: z.array(z.strictObject({ personId, name, rights: linkRightsSchema, connected: z.boolean(), removed: z.boolean() })).max(16),
  }),
]);
export type SessionLinkStatus = z.infer<typeof sessionLinkStatusSchema>;

/** The rules the owner's window switches the shared browser on with: any public site, and no address of its own. */
export const LINK_BROWSER_POLICY: GuestBrowserPolicy = { allowedOrigins: [], allowPublicSites: true };

/** The desktop owner only: never registered for a phone or a guest. */
export const linkOwnerMethodSchemas = {
  'link.create': z.strictObject({ ref, rights: linkRightsSchema, maxPeople, expiresAt: guestExpirySchema, showHistory: z.boolean(), webOrigin: guestWebOriginSchema,
    /** Absent — the people of the link do not see the browser of the session. */
    browser: guestBrowserPolicySchema.optional() }),
  'link.status': z.strictObject({ ref }),
  'link.update': z.strictObject({ ref, rights: linkRightsSchema.optional(), maxPeople: maxPeople.optional(), expiresAt: guestExpirySchema.optional(),
    /** `null` switches the shared browser off; absent leaves it as it is. */
    browser: guestBrowserPolicySchema.nullable().optional() }),
  'link.close': z.strictObject({ ref }),
  'link.person.rights': z.strictObject({ ref, personId, rights: linkRightsSchema }),
  'link.person.remove': z.strictObject({ ref, personId }),
  'link.browser.verify': z.strictObject({ grant: guestBrowserGrantSchema, pageId: guestOpaqueIdSchema.optional() }),
} as const;
export const linkBrowserVerdictSchema = z.union([z.strictObject({ ok: z.literal(true), ref, browser: guestBrowserPolicySchema }), failure]);

/** Without the term: Host alone knows it and closes the route, so the owner can extend a link without a reconnect. */
const route = { linkId, routeId: routeIdSchema, webOrigin: guestWebOriginSchema };
/** The key the Bridge authenticated by Noise, never a claim of the browser. */
const person = { linkId, guestKey: routeSecretSchema };
const entered = z.union([z.strictObject({ ok: z.literal(true), name, rights: linkRightsSchema }), failure]);
export const linkBridgeMethodSchemas = {
  'link.bridge.status': z.strictObject({ available: z.boolean() }),
  'link.route.opened': z.strictObject({ requestId, linkId, url }),
  'link.route.failed': z.strictObject({ requestId, linkId }),
  /** Safe to repeat: a known key keeps its place and its name. */
  'link.enter': z.strictObject({ ...person, name: z.string().max(256) }),
  'link.check': z.strictObject(person),
  'link.presence': z.strictObject({ ...person, channelId: guestOpaqueIdSchema, connected: z.boolean() }),
  'link.request': z.strictObject({ ...person, message: guestClientMessageSchema }),
  'link.browser.grant': z.strictObject({ ...person, channelId: guestOpaqueIdSchema }),
} as const;
export const linkBridgeResultSchemas = {
  'link.bridge.status': z.strictObject({ routes: z.array(z.strictObject({ ...route, requestId })).max(256) }),
  'link.route.opened': ok,
  'link.route.failed': ok,
  'link.enter': entered,
  'link.check': entered,
  'link.presence': ok,
  'link.request': guestServerMessageSchema,
  'link.browser.grant': z.union([z.strictObject({ ok: z.literal(true), grant: guestBrowserGrantSchema }), failure]),
} as const;
/** Sent by Host to its own Bridge, never broadcast. */
export const linkBridgeEventSchemas = {
  'link.route.open': z.strictObject({ ...route, requestId }),
  'link.route.close': z.strictObject({ linkId }),
  'link.person.drop': z.strictObject(person),
} as const;

export type LinkOwnerMethodName = keyof typeof linkOwnerMethodSchemas;
export type LinkOwnerParams<M extends LinkOwnerMethodName> = z.infer<(typeof linkOwnerMethodSchemas)[M]>;
export type LinkBridgeMethodName = keyof typeof linkBridgeMethodSchemas;
export type LinkBridgeParams<M extends LinkBridgeMethodName> = z.infer<(typeof linkBridgeMethodSchemas)[M]>;
export type LinkBridgeResults = { [M in LinkBridgeMethodName]: z.infer<(typeof linkBridgeResultSchemas)[M]> };
export type LinkBridgeEvents = { [E in keyof typeof linkBridgeEventSchemas]: z.infer<(typeof linkBridgeEventSchemas)[E]> };
