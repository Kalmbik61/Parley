import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RelayConnection } from '../../shared/relay-setup-types.js';
import { createKnownHosts } from './known-hosts.js';
import { createRunLog } from './log.js';
import { createRelayProfiles } from './profiles.js';

const address = '203-0-113-7.sslip.io:8443';
const connection: RelayConnection = { host: '203.0.113.7', port: 2222, user: 'operator', auth: { kind: 'key', file: 'id_ed25519' } };
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'relay-profiles-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function trust(c = connection, fingerprint = `SHA256:${'A'.repeat(43)}`): Promise<void> {
  await createKnownHosts(path.join(dir, 'known_hosts')).trust(c.host, c.port, { type: 'ssh-ed25519', fingerprint });
}

async function begin(c = connection, ready = true): Promise<void> {
  const log = createRunLog(path.join(dir, 'relay-setup.log'), () => []);
  await log.write(`begin: install on ${c.host}:${c.port} as ${c.user} (${c.auth.kind})`);
  await log.write(ready ? 'plan ready: install, 4 steps' : 'authentication failed');
}

describe('Relay profiles', () => {
  it('reads only the configured address from the local remote.json without changing it', async () => {
    const profiles = createRelayProfiles(dir);
    expect(await profiles.current()).toBeNull();
    for (const raw of ['{', JSON.stringify({ v: 1, relay: 'https://relay.example.com' }), JSON.stringify({ v: 2, relay: address }), JSON.stringify({ v: 1, relay: address, secret: 'not allowed' })]) {
      await writeFile(path.join(dir, 'remote.json'), raw);
      expect(await profiles.current()).toBeNull();
      expect(await readFile(path.join(dir, 'remote.json'), 'utf8')).toBe(raw);
    }
    await writeFile(path.join(dir, 'remote.json'), JSON.stringify({ v: 1, relay: address }));
    expect(await profiles.current()).toBe(address);
  });

  it.each(['key', 'agent', 'password'] as const)('persists explicitly selected %s auth across reopening, without secrets', async (kind) => {
    const selected = { ...connection, auth: kind === 'key' ? connection.auth : { kind } } as RelayConnection;
    const dirty = { ...selected, secrets: { password: 'secret-password' }, domain: 'not saved', auth: { ...selected.auth, passphrase: 'secret-passphrase', sudoPassword: 'secret-sudo', contents: 'private key' } };
    await createRelayProfiles(dir).save(address, dirty, 'external', ['https://guest.example.com:8443']);
    const reopened = createRelayProfiles(dir);
    expect(await reopened.read(address)).toEqual({ connection: selected, guestMode: 'external', guestOrigins: ['https://guest.example.com:8443'] });
    expect(await reopened.read(address.replace(':8443', ''))).toBeNull();
    expect(await reopened.read('other.example.com:8443')).toBeNull();
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const file = path.join(dir, files[0]!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const text = await readFile(file, 'utf8');
    for (const secret of ['secret-password', 'secret-passphrase', 'secret-sudo', 'private key', 'not saved']) expect(text).not.toContain(secret);
    expect(await createRelayProfiles(await mkdtemp(path.join(dir, 'other-'))).read(address)).toBeNull();
  });

  it('serializes concurrent writes and forgets just the exact address', async () => {
    const profiles = createRelayProfiles(dir);
    await Promise.all([profiles.save(address, connection, 'hosted', [`https://${address}`]), profiles.save('other.example.com', connection, 'off', [])]);
    expect(await profiles.read(address)).not.toBeNull();
    expect(await profiles.read('other.example.com')).not.toBeNull();
    await profiles.forget(address.replace(':8443', ''));
    expect(await profiles.read(address)).not.toBeNull();
    await profiles.forget(address);
    expect(await profiles.read(address)).toBeNull();
    expect(await profiles.read('other.example.com')).not.toBeNull();
  });

  it('rejects invalid writes before replacing a working profile', async () => {
    const profiles = createRelayProfiles(dir);
    await profiles.save(address, connection, 'off', []);
    for (const patch of [{ host: 'evil;id' }, { port: 0 }, { port: '22' }, { user: 'root\n' }, { auth: { kind: 'key', file: '' } }, { auth: { kind: 'key', file: '../secret' } }, { auth: { kind: 'unknown' } }]) {
      await expect(profiles.save(address, { ...connection, ...patch } as RelayConnection, 'off', [])).rejects.toThrow();
    }
    await expect(profiles.save('https://relay.example.com', connection, 'off', [])).rejects.toThrow();
    await expect(profiles.save(address, connection, 'external', ['https://guest.example.com/path'])).rejects.toThrow();
    await expect(profiles.save(address, connection, 'external', [])).rejects.toThrow();
    expect(await profiles.read(address)).toEqual({ connection, guestMode: 'off', guestOrigins: [] });
  });

  it('validates untrusted stored data and does not return additional fields', async () => {
    const profiles = createRelayProfiles(dir);
    await profiles.save(address, connection, 'off', []);
    const file = path.join(dir, (await readdir(dir))[0]!);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    raw.profiles[address].connection.secrets = { password: 'not returned' };
    raw.profiles[address].connection.auth.passphrase = 'not returned';
    await writeFile(file, JSON.stringify(raw));
    expect(await profiles.read(address)).toEqual({ connection, guestMode: 'off', guestOrigins: [] });
    raw.profiles[address].connection.auth.file = '../../private';
    await writeFile(file, JSON.stringify(raw));
    expect(await profiles.read(address)).toBeNull();
    await writeFile(file, '{broken');
    expect(await profiles.read(address)).toBeNull();
    await expect(profiles.save('other.example.com', connection, 'off', [])).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('{broken');
  });
});

describe('wizard log suggestions', () => {
  it('requires a validated exact host/sslip match and the recorded SSH host and port', async () => {
    const profiles = createRelayProfiles(dir);
    await begin();
    expect(await profiles.suggest(address)).toBeNull();
    await trust({ ...connection, port: 22 });
    expect(await profiles.suggest(address)).toBeNull();
    await trust();
    expect(await profiles.suggest(address)).toEqual({ ...connection, auth: { kind: 'key', file: '' } });
    expect(await profiles.suggest('relay.example.com')).toBeNull();
    expect(await profiles.suggest('other.sslip.io')).toBeNull();
    expect(await profiles.read(address)).toBeNull();
  });

  it.each(['agent', 'password'] as const)('preserves %s without inferring SSH port from HTTPS', async (kind) => {
    const c = { ...connection, host: 'relay.example.com', auth: { kind } };
    await begin(c);
    await trust(c);
    expect(await createRelayProfiles(dir).suggest('relay.example.com:9443')).toEqual(c);
  });

  it('ignores unrelated runs and refuses ambiguous identities and host keys', async () => {
    await begin();
    await begin();
    await trust();
    await begin({ ...connection, host: 'other.example.com' });
    expect(await createRelayProfiles(dir).suggest(address)).not.toBeNull();
    await begin({ ...connection, user: 'root' });
    expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
    await writeFile(path.join(dir, 'relay-setup.log'), '');
    await begin();
    await writeFile(path.join(dir, 'known_hosts'), `[${connection.host}]:${connection.port} ssh-ed25519 SHA256:${'A'.repeat(43)}\n[${connection.host}]:${connection.port} ssh-ed25519 SHA256:${'B'.repeat(43)}\n`);
    expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
  });

  it('suggests the last successful auth method for one identity after an agent failure', async () => {
    await trust();
    const profiles = createRelayProfiles(dir);
    await begin({ ...connection, auth: { kind: 'agent' } }, false);
    expect(await profiles.suggest(address)).toBeNull();
    await begin();
    expect(await profiles.suggest(address)).toEqual({ ...connection, auth: { kind: 'key', file: '' } });
    await begin({ ...connection, auth: { kind: 'password' } }, false);
    expect(await profiles.suggest(address)).toEqual({ ...connection, auth: { kind: 'key', file: '' } });
    await begin({ ...connection, auth: { kind: 'agent' } });
    expect(await profiles.suggest(address)).toEqual({ ...connection, auth: { kind: 'agent' } });
    await begin({ ...connection, port: 22 });
    expect(await profiles.suggest(address)).toBeNull();
  });

  it('ignores malformed or unsafe log records, keys and out-of-tail entries', async () => {
    await trust();
    const log = path.join(dir, 'relay-setup.log');
    for (const line of ['begin: install on 203.0.113.7:2222 as operator (agent)',
      '2026-12-17T00:00:00.000Z begin: install on 203.0.113.7:2222 as root;id (agent)',
      '2026-12-17T00:00:00.000Z begin: install on 203.0.113.7:0 as operator (agent)',
      '2026-12-17T00:00:00.000Z begin: install on 203.0.113.7:2222 as operator (other)']) {
      await writeFile(log, `${line}\n`);
      expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
    }
    await writeFile(log, '');
    await begin();
    const old = await readFile(log, 'utf8');
    await writeFile(log, old + 'x'.repeat(128 * 1024) + '\n');
    expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
    await begin();
    expect(await createRelayProfiles(dir).suggest(address)).not.toBeNull();
    await writeFile(path.join(dir, 'known_hosts'), `[${connection.host}]:${connection.port} ssh-ed25519 garbage\n`);
    expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
  });

  it('does not follow a substituted log or remote.json symlink', async () => {
    await trust();
    await begin();
    const outside = path.join(dir, 'outside');
    await writeFile(outside, await readFile(path.join(dir, 'relay-setup.log')));
    await rm(path.join(dir, 'relay-setup.log'));
    await symlink(outside, path.join(dir, 'relay-setup.log'));
    expect(await createRelayProfiles(dir).suggest(address)).toBeNull();
    await writeFile(outside, JSON.stringify({ v: 1, relay: address }));
    await symlink(outside, path.join(dir, 'remote.json'));
    expect(await createRelayProfiles(dir).current()).toBeNull();
  });

  it('rejects linked or oversized profile and host-key files', async () => {
    const profiles = createRelayProfiles(dir);
    await profiles.save(address, connection, 'off', []);
    expect(await profiles.read('constructor')).toBeNull();
    const profileFile = path.join(dir, (await readdir(dir))[0]!);
    const outside = path.join(dir, 'outside');
    const data = await readFile(profileFile, 'utf8');
    await writeFile(outside, data);
    await rm(profileFile);
    await symlink(outside, profileFile);
    expect(await profiles.read(address)).toBeNull();
    await expect(profiles.save(address, connection, 'off', [])).rejects.toThrow();
    expect(await readFile(outside, 'utf8')).toBe(data);
    await rm(profileFile);
    await writeFile(profileFile, 'x'.repeat(1024 * 1024 + 1));
    expect(await profiles.read(address)).toBeNull();
    await begin();
    await trust();
    await rm(path.join(dir, 'known_hosts'));
    await symlink(outside, path.join(dir, 'known_hosts'));
    expect(await profiles.suggest(address)).toBeNull();
    await rm(path.join(dir, 'known_hosts'));
    await writeFile(path.join(dir, 'known_hosts'), 'x'.repeat(256 * 1024 + 1));
    expect(await profiles.suggest(address)).toBeNull();
  });
});
