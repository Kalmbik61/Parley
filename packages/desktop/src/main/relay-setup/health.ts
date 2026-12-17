import https from 'node:https';
import { GUEST_RELAY_PROTOCOL_HEADER, GUEST_RELAY_PROTOCOL_VERSION } from '@parley/protocol/remote';
import { isGuestOrigin } from './input.js';
import { isIPv4 } from './plan.js';

/** The relay health check from the Mac over TLS with the system's certificate check (spec 6.7 step 6). */
export type HealthFetcher = (url: string, init?: { credentials: 'omit'; redirect: 'manual' }) => Promise<{ status: number; headers?: { get(name: string): string | null } }>;

/** Node's own `https`; `ca` lets the test stand trust the Pebble root. The app passes Electron's `net.fetch` instead. */
export function nodeHealthFetcher(options: { ca?: string } = {}): HealthFetcher {
  return (url) =>
    new Promise((resolve, reject) => {
      const request = https.get(url, { timeout: 8000, ...(options.ca !== undefined ? { ca: options.ca } : {}) }, (response) => {
        response.destroy();
        resolve({ status: response.statusCode ?? 0, headers: { get: (name) => {
          const value = response.headers[name.toLowerCase()];
          return typeof value === 'string' ? value : null;
        } } });
      });
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.on('error', reject);
    });
}

export interface HealthOptions {
  fetcher: HealthFetcher;
  /** Includes an unknown setting restored from a previous version. */
  guestMode?: string | undefined;
  /** Certificate issuance takes a while after the first start. */
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The person cancelled: the waiting stops. */
  cancelled?: () => boolean;
}

export type HealthResult = { ok: true; warning?: string } | { ok: false; detail: string; cancelled?: true };

async function checkGuestEntry(address: string, entry: string, fetcher: HealthFetcher): Promise<boolean> {
  if (entry.length > 256 || !/^\/assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,}\.js$/.test(entry)) return false;
  try {
    const response = await fetcher(`https://${address}${entry}`, { credentials: 'omit', redirect: 'manual' });
    const mime = response.headers?.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    return response.status === 200 && (mime === 'text/javascript' || mime === 'application/javascript');
  } catch {
    return false;
  }
}

export async function checkHealth(address: string, options: HealthOptions): Promise<HealthResult> {
  const attempts = options.attempts ?? 18;
  const delay = options.delayMs ?? 5000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let detail = 'no answer';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.cancelled?.() === true) return { ok: false, detail, cancelled: true };
    try {
      const { status, headers } = await options.fetcher(`https://${address}/v1/health`, { credentials: 'omit', redirect: 'manual' });
      if (status === 200) {
        const expected = options.guestMode ?? 'off';
        const mode = headers?.get('X-Parley-Guest-Mode') ?? 'off';
        let compatible = (expected === 'off' || expected === 'hosted' || expected === 'external') && mode === expected && (expected === 'off' || (
          headers?.get(GUEST_RELAY_PROTOCOL_HEADER) === GUEST_RELAY_PROTOCOL_VERSION && (expected !== 'hosted' || headers?.get('X-Parley-Guest-Client') === '1')
        ));
        // A proxy can forward /v1/health while leaving the hosted page or its assets on another handler.
        if (compatible && expected === 'hosted') {
          try {
            const document = await options.fetcher(`https://${address}/`, { credentials: 'omit', redirect: 'manual' });
            compatible = document.status === 200 && document.headers?.get('X-Parley-Guest-Client') === '1';
            const entry = document.headers?.get('X-Parley-Guest-Entry') ?? null;
            if (compatible && entry !== null) {
              if (options.cancelled?.() === true) return { ok: false, detail, cancelled: true };
              const served = await checkGuestEntry(address, entry, options.fetcher);
              if (options.cancelled?.() === true) return { ok: false, detail, cancelled: true };
              if (!served) return { ok: true, warning: 'The relay serves the guest page, but its JavaScript entry under /assets/ is missing or has the wrong content type. Check the relay image and proxy for /assets/, then use Check again in the wizard.' };
            }
          } catch {
            compatible = false;
          }
        }
        if (options.cancelled?.() === true) return { ok: false, detail, cancelled: true };
        return compatible ? { ok: true } : { ok: true, warning: 'The relay answers for phones, but its guest mode or version does not match this setup. Check the relay image and proxy, then use Check again, or roll back to the previous configuration.' };
      }
      detail = `HTTP ${status}`;
    } catch (error) {
      detail = error instanceof Error ? error.message.slice(0, 120) : 'no answer';
    }
    if (attempt + 1 < attempts) await sleep(delay);
  }
  if (options.cancelled?.() === true) return { ok: false, detail, cancelled: true };
  return { ok: false, detail };
}

export interface VerifiedGuest {
  guestMode: 'off' | 'hosted' | 'external' | 'unknown';
  guestOrigins: string[];
}

/** One unauthenticated public check of the configured relay; external origins come only from the saved profile. */
export async function verifyGuestHealth(address: string, fetcher: HealthFetcher, knownOrigins: readonly string[] = []): Promise<VerifiedGuest> {
  const unknown: VerifiedGuest = { guestMode: 'unknown', guestOrigins: [] };
  const init = { credentials: 'omit' as const, redirect: 'manual' as const };
  try {
    const { status, headers } = await fetcher(`https://${address}/v1/health`, init);
    if (status !== 200) return unknown;
    const mode = headers?.get('X-Parley-Guest-Mode');
    if (mode === 'off') return { guestMode: 'off', guestOrigins: [] };
    if ((mode !== 'hosted' && mode !== 'external') || headers?.get(GUEST_RELAY_PROTOCOL_HEADER) !== GUEST_RELAY_PROTOCOL_VERSION) return unknown;
    if (mode === 'external') return { guestMode: 'external', guestOrigins: knownOrigins.filter(isGuestOrigin) };
    if (headers.get('X-Parley-Guest-Client') !== '1') return unknown;
    const document = await fetcher(`https://${address}/`, init);
    if (document.status !== 200 || document.headers?.get('X-Parley-Guest-Client') !== '1') return unknown;
    const entry = document.headers?.get('X-Parley-Guest-Entry') ?? null;
    if (entry === null || !(await checkGuestEntry(address, entry, fetcher))) return unknown;
    const self = `https://${address}`;
    return { guestMode: 'hosted', guestOrigins: [self, ...knownOrigins.filter((origin) => origin !== self && isGuestOrigin(origin))] };
  } catch {
    return unknown;
  }
}

export interface Resolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

const safe = (task: Promise<string[]>): Promise<string[]> => task.catch(() => []);

export async function addressesOf(host: string, resolver: Resolver): Promise<string[]> {
  const [a, aaaa] = await Promise.all([safe(resolver.resolve4(host)), safe(resolver.resolve6(host))]);
  return [...a, ...aaaa].map((ip) => ip.toLowerCase());
}

/** Spec 6.7: an own domain must have A/AAAA records pointing to the server. */
export async function domainPointsTo(domain: string, serverIps: readonly string[], resolver: Resolver): Promise<boolean> {
  const records = await addressesOf(domain, resolver);
  const wanted = new Set(serverIps.map((ip) => ip.toLowerCase()));
  return records.some((ip) => wanted.has(ip));
}

export const firstIPv4 = (ips: readonly string[]): string | null => ips.find(isIPv4) ?? null;

/** Private, loopback, link-local, CGNAT and other non-routable IPv4 ranges: no certificate can be issued for them. */
export function isPublicIPv4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}
