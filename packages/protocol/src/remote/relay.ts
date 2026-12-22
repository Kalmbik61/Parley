// Схема адреса relay (спека 6.6) и управляющие кадры relay (6.3).
import { z } from 'zod';
import { b64urlDecode, b64urlLength } from './b64url.js';
import { isValidRelayHost } from './qr.js';
import { guestExpirySchema, guestOpaqueIdSchema, guestWebOriginSchema } from './guest.js';

function privateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m === null) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some(x => Number(x) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Частный адрес: IPv4 из 10/8, 172.16/12, 192.168/16, link-local и имена `*.local`. */
export function isPrivateRelayHost(r: string): boolean {
  const host = r.replace(/:\d+$/, '').toLowerCase();
  return privateIPv4(host) || host.endsWith('.local');
}

/** `ws://` для частного адреса и только при `allowLocal`; остальные — `wss://`. */
export function relayUrlFor(r: string, opts: { allowLocal: boolean }): string {
  if (!isValidRelayHost(r)) throw new Error('relay: invalid address');
  if (!isPrivateRelayHost(r)) return `wss://${r}`;
  if (!opts.allowLocal) throw new Error('relay: private address is not allowed in this build');
  return `ws://${r}`;
}

/** Длина, алфавит и канонический вид (нулевые хвостовые биты): две строки не дают один и тот же id или токен. */
const canonicalB64 = (text: string): boolean => {
  try {
    b64urlDecode(text);
    return true;
  } catch {
    return false;
  }
};
const b64 = (bytes: number) =>
  z.string().length(b64urlLength(bytes)).regex(/^[A-Za-z0-9_-]+$/).refine(canonicalB64, 'non-canonical base64url');

export const routeIdSchema = b64(16);
export const deviceIdSchema = b64(16);
export const lookupSchema = b64(16);
export const routeSecretSchema = b64(32);
export const relayTokenSchema = b64(32);
/** sha256 токена или секрета. */
export const hashSchema = b64(32);
const streamSchema = z.string().min(1).max(64);

export const RELAY_ERROR_CODES = [
  'host_offline',
  'unknown_route',
  'unknown_device',
  'offer_closed',
  'rate_limited',
  'bad_request',
] as const;
export const relayErrorCodeSchema = z.enum(RELAY_ERROR_CODES);

// Мост → /v1/host
export const hostHelloFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('hello'),
  route: routeIdSchema,
  secret: routeSecretSchema,
});
export const hostDevicesFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('devices'),
  list: z.array(z.strictObject({ device: deviceIdSchema, tokenHash: hashSchema })).max(64),
});
export const hostOfferFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('offer'),
  lookup: lookupSchema.nullable(),
  /** Конец жизни оффера, мс эпохи. Нужен, пока `lookup` не `null`. */
  exp: z.number().int().positive().optional(),
});
export const hostFrame = z.union([hostHelloFrame, hostDevicesFrame, hostOfferFrame]);

// Relay → мост (/v1/host)
export const relayOkFrame = z.strictObject({ v: z.literal(1), t: z.literal('ok') });
/** `connect` несёт `device` обязательно (проверка «устройство relay = ключ из msg1», 7.5), `pair` — без него. */
export const relayIncomingFrame = z.discriminatedUnion('kind', [
  z.strictObject({ v: z.literal(1), t: z.literal('incoming'), stream: streamSchema, kind: z.literal('connect'), device: deviceIdSchema }),
  z.strictObject({ v: z.literal(1), t: z.literal('incoming'), stream: streamSchema, kind: z.literal('pair') }),
]);

// Мост → /v1/accept
export const acceptFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('accept'),
  route: routeIdSchema,
  secret: routeSecretSchema,
  stream: streamSchema,
});

// Телефон → /v1/connect
export const connectFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('connect'),
  route: routeIdSchema,
  device: deviceIdSchema,
  token: relayTokenSchema,
});
export const pairFrame = z.strictObject({ v: z.literal(1), t: z.literal('pair'), lookup: lookupSchema });
export const phoneFrame = z.union([connectFrame, pairFrame]);

// Relay → телефон
export const relayReadyFrame = z.strictObject({ v: z.literal(1), t: z.literal('ready') });
export const relayErrorFrame = z.strictObject({
  v: z.literal(1),
  t: z.literal('error'),
  code: relayErrorCodeSchema,
});

/** Advertised on the /v1/host Upgrade response; absence means guest routing is unsupported. */
export const GUEST_RELAY_PROTOCOL_HEADER = 'X-Parley-Guest-Protocol';
export const GUEST_RELAY_PROTOCOL_VERSION = '2';

/**
 * A guest route is the first 16 bytes of the SHA-256 of this text. Relay computes it again from the route of the Bridge
 * that asks, so another Bridge cannot take the route while its owner is offline, though every guest knows it.
 */
export const guestRouteSeed = (hostRoute: string, salt: string): string => JSON.stringify(['parley-guest-route/1', hostRoute, salt]);

// Separate from hostFrame/relayIncomingFrame: existing phone consumers keep their closed unions.
export const guestRegisterFrame = z.strictObject({
  v: z.literal(1), t: z.literal('guest.register'), requestId: guestOpaqueIdSchema,
  route: routeIdSchema, salt: routeIdSchema, expiresAt: guestExpirySchema, webOrigin: guestWebOriginSchema,
});
export const guestUnregisterFrame = z.strictObject({
  v: z.literal(1), t: z.literal('guest.unregister'), requestId: guestOpaqueIdSchema, route: routeIdSchema,
});
export const guestHostFrame = z.union([guestRegisterFrame, guestUnregisterFrame]);
/** The Bridge does not take this `incoming` guest: its place at Relay is free at once, not after the wait for `accept`. */
export const guestRefuseFrame = z.strictObject({ v: z.literal(1), t: z.literal('guest.refuse'), stream: streamSchema });
export const guestRegisteredFrame = z.strictObject({
  v: z.literal(1), t: z.literal('guest.registered'), requestId: guestOpaqueIdSchema, route: routeIdSchema,
});
export const guestUnregisteredFrame = z.strictObject({
  v: z.literal(1), t: z.literal('guest.unregistered'), requestId: guestOpaqueIdSchema, route: routeIdSchema,
});
export const guestRegistrationErrorFrame = z.strictObject({
  v: z.literal(1), t: z.literal('guest.registration_error'), requestId: guestOpaqueIdSchema,
  route: routeIdSchema, code: z.enum(['unsupported_version', 'bad_request', 'capacity', 'expired', 'origin_not_allowed', 'conflict']),
});
export const guestIncomingFrame = z.strictObject({
  v: z.literal(1), t: z.literal('incoming'), stream: streamSchema, kind: z.literal('guest'), route: routeIdSchema,
});
export const guestRelayFrame = z.union([guestRegisteredFrame, guestUnregisteredFrame, guestRegistrationErrorFrame, guestIncomingFrame]);
/** Browser → /v1/guest only. No PSK, key, session ref or invitation URL reaches Relay. */
export const guestConnectFrame = z.strictObject({ v: z.literal(1), t: z.literal('guest.connect'), route: routeIdSchema });
export type GuestHostFrame = z.infer<typeof guestHostFrame>;
export type GuestRelayFrame = z.infer<typeof guestRelayFrame>;
export type GuestConnectFrame = z.infer<typeof guestConnectFrame>;
