import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isValidRelayHost } from '@parley/protocol/remote';
import { remoteConfigSchema } from '@parley/remote/config';
import type { RelayConnection } from '../../shared/relay-setup-types.js';
import { createFileQueue, writeAtomic } from '../atomic-file.js';
import { isGuestOrigin, validateInput } from './input.js';
import { sslipName } from './plan.js';

type Profile = { connection: RelayConnection; guestMode: 'off' | 'hosted' | 'external'; guestOrigins: string[] };
export interface RelayProfiles {
  current(): Promise<string | null>;
  read(address: string): Promise<Profile | null>;
  suggest(address: string): Promise<RelayConnection | null>;
  save(address: string, connection: RelayConnection, guestMode: Profile['guestMode'], guestOrigins: string[]): Promise<void>;
  forget(address: string): Promise<void>;
}

const isAddress = (value: unknown): value is string => typeof value === 'string' && !/\s/.test(value) && isValidRelayHost(value);
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Bound local reads and reject substituted links, directories and devices. Only the log may be read from its tail. */
async function readLocal(file: string, limit: number, tail = false): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (!tail && info.size > limit)) throw new Error('Invalid Relay setup file');
    const start = tail ? Math.max(0, info.size - limit) : 0;
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const text = buffer.subarray(0, offset).toString('utf8');
    return start === 0 ? text : text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
  } finally {
    await handle.close();
  }
}

function connectionFrom(raw: unknown): RelayConnection | null {
  if (!object(raw) || typeof raw.port !== 'number') return null;
  // Validate the password method without requiring or reading a secret from a saved profile.
  const checked = validateInput({ host: raw.host, port: raw.port, user: raw.user, auth: raw.auth,
    intent: 'install', secrets: { password: 'not stored' } });
  if (!checked.ok) return null;
  const { host, port, user, auth } = checked.value;
  return { host, port, user, auth };
}

function profileFrom(raw: unknown): Profile | null {
  if (!object(raw)) return null;
  const connection = connectionFrom(raw.connection);
  const { guestMode, guestOrigins } = raw;
  if (connection === null || (guestMode !== 'off' && guestMode !== 'hosted' && guestMode !== 'external')
    || !Array.isArray(guestOrigins) || !guestOrigins.every(isGuestOrigin)
    || (guestMode === 'off' ? guestOrigins.length !== 0 : guestOrigins.length === 0)) return null;
  return { connection, guestMode, guestOrigins: [...guestOrigins] };
}

/** Separate from remote.json: exact address keys, explicit fields only, no credentials or environment file. */
export function createRelayProfiles(remoteDir: string): RelayProfiles {
  const file = path.join(remoteDir, 'relay-profiles.json');
  const queue = createFileQueue();
  const load = async (): Promise<Record<string, Profile>> => {
    let text: string;
    try {
      text = await readLocal(file, 1024 * 1024);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null) as Record<string, Profile>;
      throw error;
    }
    const raw: unknown = JSON.parse(text);
    if (!object(raw) || raw.v !== 1 || !object(raw.profiles)) throw new Error('Invalid Relay profiles');
    const profiles: Record<string, Profile> = Object.create(null) as Record<string, Profile>;
    for (const [address, value] of Object.entries(raw.profiles)) {
      const profile = profileFrom(value);
      if (isAddress(address) && profile !== null) profiles[address] = profile;
    }
    return profiles;
  };
  return {
    async current() {
      try {
        const parsed = remoteConfigSchema.safeParse(JSON.parse(await readLocal(path.join(remoteDir, 'remote.json'), 64 * 1024)));
        return parsed.success && isAddress(parsed.data.relay) ? parsed.data.relay : null;
      } catch {
        return null;
      }
    },
    async read(address) {
      if (!isAddress(address)) return null;
      try {
        return (await load())[address] ?? null;
      } catch {
        return null;
      }
    },
    async save(address, connection, guestMode, guestOrigins) {
      const profile = profileFrom({ connection, guestMode, guestOrigins });
      if (!isAddress(address) || profile === null) throw new Error('Invalid Relay profile');
      await queue(async () => {
        const profiles = await load();
        profiles[address] = profile;
        await writeAtomic(file, JSON.stringify({ v: 1, profiles }));
      });
    },
    async forget(address) {
      if (!isAddress(address)) return;
      await queue(async () => {
        const profiles = await load();
        if (!Object.hasOwn(profiles, address)) return;
        delete profiles[address];
        await writeAtomic(file, JSON.stringify({ v: 1, profiles }));
      });
    },
    async suggest(address) {
      if (!isAddress(address)) return null;
      try {
        const [log, known] = await Promise.all([
          readLocal(path.join(remoteDir, 'relay-setup.log'), 64 * 1024, true),
          readLocal(path.join(remoteDir, 'known_hosts'), 256 * 1024),
        ]);
        const host = address.split(':')[0]!;
        let identity: string | null = null;
        let pending: RelayConnection | null = null;
        let suggestion: RelayConnection | null = null;
        for (const line of log.split('\n')) {
          const record = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (.*)$/.exec(line)?.[1];
          if (record === undefined) continue;
          if (/^plan ready: install, \d+ steps(?:, blocked)?$/.test(record)) suggestion = pending ?? suggestion;
          if (record === 'authentication failed' || record.startsWith('failed:')) pending = null;
          if (!record.startsWith('begin:')) continue;
          pending = null;
          const match = /^begin: install on (.+):(\d{1,5}) as (\S+) \((key|agent|password)\)$/.exec(record);
          if (match === null) continue;
          const candidate = connectionFrom({ host: match[1], port: Number(match[2]), user: match[3],
            auth: match[4] === 'key' ? { kind: 'key', file: 'id_placeholder' } : { kind: match[4] } });
          if (candidate === null || (candidate.host !== host && !(net.isIPv4(candidate.host) && sslipName(candidate.host) === host))) continue;
          const next = JSON.stringify([candidate.host, candidate.port, candidate.user]);
          if (identity !== null && identity !== next) return null;
          identity = next;
          if (candidate.auth.kind === 'key') candidate.auth.file = '';
          pending = candidate;
        }
        if (suggestion === null) return null;
        const keys = new Set<string>();
        for (const entry of known.split('\n')) {
          const key = /^(\[[^\]]+\]:\d{1,5}) ([a-z0-9@.-]+) (SHA256:[A-Za-z0-9+/]{43})$/.exec(entry);
          if (key?.[1] === `[${suggestion.host}]:${suggestion.port}`) keys.add(key[3]!);
        }
        return keys.size === 1 ? suggestion : null;
      } catch {
        return null;
      }
    },
  };
}
