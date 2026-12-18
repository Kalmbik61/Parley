import { isIP } from 'node:net';
import { guestWebOriginSchema } from '@parley/protocol/remote';

export type GuestConfig =
  | { mode: 'external'; origins: readonly string[] }
  | { mode: 'hosted'; origins: readonly string[]; root: string };

function validOrigin(origin: string): boolean {
  if (!guestWebOriginSchema.safeParse(origin).success) return false;
  const { hostname } = new URL(origin);
  if (isIP(hostname.replace(/^\[|\]$/g, ''))) return true;
  return hostname.length <= 253 && hostname.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** Проверяется и для env, и для программного запуска: ошибка не раскрывает значения. */
export function validateGuestConfig(guest: GuestConfig): void {
  if (!guest || (guest.mode !== 'external' && guest.mode !== 'hosted'))
    throw new Error('RELAY_GUEST_MODE is invalid');
  if (!Array.isArray(guest.origins) || guest.origins.length === 0
    || !guest.origins.every(validOrigin))
    throw new Error('RELAY_GUEST_ORIGINS is invalid');
  if (guest.mode === 'hosted' && (typeof guest.root !== 'string' || !guest.root.trim()))
    throw new Error('RELAY_GUEST_ROOT is invalid');
}

export function loadGuestConfig(env: NodeJS.ProcessEnv, defaultRoot: string): GuestConfig | undefined {
  const mode = env.RELAY_GUEST_MODE ?? 'off';
  if (mode === 'off') return undefined;
  if (mode !== 'external' && mode !== 'hosted') throw new Error('RELAY_GUEST_MODE is invalid');
  const origins = (env.RELAY_GUEST_ORIGINS ?? '').split(',');
  const guest: GuestConfig = mode === 'hosted'
    ? { mode, origins, root: env.RELAY_GUEST_ROOT ?? defaultRoot }
    : { mode, origins };
  validateGuestConfig(guest);
  return guest;
}
