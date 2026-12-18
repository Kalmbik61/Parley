import { describe, expect, it } from 'vitest';
import { isValidDomain, isValidHost, shQuote, validateInput } from './input.js';
import { RELAY_SETUP_CALL_NAMES } from '../../shared/relay-setup-types.js';

const base = { host: '203.0.113.7', port: 22, user: 'root', auth: { kind: 'agent' }, secrets: {}, intent: 'install' };

describe('validateInput', () => {
  it('exposes the local info call', () => {
    expect(RELAY_SETUP_CALL_NAMES).toContain('info');
  });

  it.each(['link', 'update'])('keeps the exact existing address for %s and strips extra fields', (action) => {
    const existing = { action, address: 'relay.example.com:8443', password: 'never return' };
    expect(validateInput({ ...base, existing })).toEqual({
      ok: true, value: { ...base, domain: null, existing: { action, address: existing.address } },
    });
  });

  it.each([null, [], {}, 'update', { action: 'remove', address: 'relay.example.com' },
    ...['', 'https://relay.example.com', 'relay.example.com/path', 'relay.example.com:0', 'relay.example.com:65536',
      'relay.example.com\n', 'user@relay.example.com', 'relay.example.com;id'].map((address) => ({ action: 'update', address }))])('refuses invalid existing input %j', (existing) => {
    expect(validateInput({ ...base, existing })).toMatchObject({ ok: false, errors: { existing: expect.any(String) } });
  });

  it('restricts existing actions to install without a domain and link without guest fields', () => {
    const existing = { action: 'link', address: 'relay.example.com' };
    for (const intent of ['rollback', 'remove']) expect(validateInput({ ...base, existing, intent }).ok).toBe(false);
    for (const domain of ['', null, 'relay.example.com']) expect(validateInput({ ...base, existing, domain }).ok).toBe(false);
    for (const guestMode of ['off', 'hosted', 'external']) expect(validateInput({ ...base, existing, guestMode }).ok).toBe(false);
    expect(validateInput({ ...base, existing, guestOrigin: 'https://guest.example.com' }).ok).toBe(false);
    expect(validateInput({ ...base, existing: { ...existing, action: 'update' }, guestMode: 'external', guestOrigin: 'https://guest.example.com' })).toMatchObject({ ok: true });
  });

  it('keeps an omitted guest choice distinct from an explicit off', () => {
    const absent = validateInput(base);
    expect(absent.ok && absent.value).not.toHaveProperty('guestMode');
    expect(validateInput({ ...base, guestMode: 'off' })).toMatchObject({ ok: true, value: { guestMode: 'off' } });
    expect(validateInput({ ...base, guestMode: 'hosted' })).toMatchObject({ ok: true, value: { guestMode: 'hosted' } });
    expect(validateInput({ ...base, guestMode: 'external', guestOrigin: 'https://guest.example.com:8443' })).toMatchObject({
      ok: true, value: { guestMode: 'external', guestOrigin: 'https://guest.example.com:8443' },
    });
  });

  it.each(['http://guest.example.com', 'https://guest.example.com/', 'https://guest.example.com/path', 'https://user:pw@guest.example.com',
    'https://*.example.com', 'https://guest.example.com?x=1', 'https://guest.example.com#x', 'https://guest.example.com\n',
    'https://$(id).example.com', 'https://guest.example.com,https://other.example.com', 'https://GUEST.example.com', 'https://guest.example.com:443', '', null])('refuses unsafe or non-canonical guest origin %j', (guestOrigin) => {
    expect(validateInput({ ...base, guestMode: 'external', guestOrigin })).toMatchObject({ ok: false, errors: { guestOrigin: expect.any(String) } });
  });

  it('refuses unknown modes, missing external origins and foreign-mode fields', () => {
    for (const guestMode of ['auto', '', null, 1]) expect(validateInput({ ...base, guestMode }).ok).toBe(false);
    expect(validateInput({ ...base, guestMode: 'external' }).ok).toBe(false);
    for (const guestMode of [undefined, 'off', 'hosted']) expect(validateInput({ ...base, guestMode, guestOrigin: 'https://guest.example.com' }).ok).toBe(false);
    for (const intent of ['rollback', 'remove']) expect(validateInput({ ...base, intent, guestMode: 'hosted' }).ok).toBe(false);
  });

  it('accepts a normal request and normalises case', () => {
    const result = validateInput({ ...base, host: 'Server.Example.COM', domain: 'Relay.Example.com', port: '2222' });
    expect(result).toEqual({
      ok: true,
      value: { host: 'server.example.com', port: 2222, user: 'root', auth: { kind: 'agent' }, secrets: {}, domain: 'relay.example.com', intent: 'install' },
    });
  });

  it.each([
    ['semicolon', '1.2.3.4; rm -rf /'],
    ['command substitution', '$(reboot).example.com'],
    ['backticks', '`id`.example.com'],
    ['newline', 'example.com\nrm -rf /'],
    ['trailing newline', 'example.com\n'],
    ['space', 'my server.example.com'],
    ['quote', "a'b.example.com"],
    ['pipe', 'a|b'],
    ['empty', ''],
    ['zone id', 'fe80::1%eth0'],
    ['leading dash', '-oProxyCommand=x'],
  ])('refuses a host with %s', (_name, host) => {
    const result = validateInput({ ...base, host });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.host).toBeDefined();
  });

  it.each([
    ['semicolon', 'a.com; rm -rf /'],
    ['command substitution', '$(id).example.com'],
    ['newline', 'relay.example.com\nevil'],
    ['space', 'relay example.com'],
    ['no dot', 'localhost'],
    ['an IP', '203.0.113.7'],
    ['a path', 'relay.example.com/x'],
    ['a port', 'relay.example.com:8443'],
  ])('refuses a domain with %s', (_name, domain) => {
    const result = validateInput({ ...base, domain });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.domain).toBeDefined();
  });

  it.each(['root; id', 'a b', 'Root', '$(id)', 'a\nb', '', '-x'])('refuses the user %j', (user) => {
    expect(validateInput({ ...base, user }).ok).toBe(false);
  });

  it.each([0, 65536, -1, 1.5, 'x', '22; id', '', null])('refuses the port %j', (port) => {
    expect(validateInput({ ...base, port }).ok).toBe(false);
  });

  it('refuses a key path that is not a plain file name in ~/.ssh', () => {
    for (const file of ['../../etc/passwd', '/etc/passwd', 'id_rsa.pub', 'a b', '.hidden', 'x;y']) {
      expect(validateInput({ ...base, auth: { kind: 'key', file } }).ok).toBe(false);
    }
    expect(validateInput({ ...base, auth: { kind: 'key', file: 'id_ed25519' } }).ok).toBe(true);
  });

  it('refuses multi-line or oversized secrets and requires a password for password login', () => {
    expect(validateInput({ ...base, auth: { kind: 'password' }, secrets: { password: 'a\nb' } }).ok).toBe(false);
    expect(validateInput({ ...base, secrets: { sudoPassword: 'x'.repeat(513) } }).ok).toBe(false);
    expect(validateInput({ ...base, auth: { kind: 'password' } }).ok).toBe(false);
    expect(validateInput({ ...base, auth: { kind: 'password' }, secrets: { password: 'pw' } }).ok).toBe(true);
  });

  it('refuses garbage shapes without throwing', () => {
    for (const raw of [null, undefined, 5, 'x', [], { intent: 'install' }]) expect(validateInput(raw).ok).toBe(false);
    expect(validateInput({ ...base, intent: 'format' }).ok).toBe(false);
  });
});

describe('host and domain checks', () => {
  it('knows IPv4, IPv6 and DNS names', () => {
    expect(isValidHost('2001:db8::1')).toBe(true);
    expect(isValidHost('a-b.example.com')).toBe(true);
    expect(isValidDomain('relay.example.com')).toBe(true);
    expect(isValidDomain('1.2.3.4')).toBe(false);
  });
});

describe('shQuote', () => {
  it('wraps in single quotes and closes them around a quote', () => {
    expect(shQuote('plain')).toBe("'plain'");
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(shQuote('$(id) `id`; rm')).toBe("'$(id) `id`; rm'");
  });
  it('refuses NUL', () => {
    expect(() => shQuote('a\0b')).toThrow();
  });
});
