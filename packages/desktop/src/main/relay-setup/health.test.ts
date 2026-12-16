import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { checkHealth, isPublicIPv4, nodeHealthFetcher } from './health.js';

it('the Node transport keeps guest version headers without relaxing TLS', async () => {
  const discard = vi.fn();
  const get = vi.spyOn(https, 'get').mockImplementation((_url, _options, respond) => {
    respond?.({ statusCode: 200, headers: { 'x-parley-guest-mode': 'hosted', 'x-parley-guest-protocol': '1', 'x-parley-guest-client': '1' }, resume: () => undefined, destroy: discard } as unknown as IncomingMessage);
    return new EventEmitter() as ClientRequest;
  });
  try {
    const result = await checkHealth('relay.example.com', { fetcher: nodeHealthFetcher(), guestMode: 'hosted', attempts: 1 });
    expect(result).toEqual({ ok: true });
    expect(get.mock.calls[0]?.[1]).toEqual({ timeout: 8000 });
    expect(discard).toHaveBeenCalledTimes(2);
  } finally {
    get.mockRestore();
  }
});

describe('guest version checks', () => {
  const check = (guestMode: 'off' | 'hosted' | 'external', headers?: Record<string, string>) =>
    checkHealth('relay.example.com:8443', { guestMode, attempts: 1, fetcher: async (url) => {
      expect(url).toBe(`https://relay.example.com:8443/${url.endsWith('/v1/health') ? 'v1/health' : ''}`);
      if (!url.endsWith('/v1/health')) expect(guestMode).toBe('hosted');
      return { status: 200, ...(headers ? { headers: new Headers(headers) } : {}) };
    } });

  it('accepts old phone-only relays without guest headers when off', async () => {
    expect(await check('off')).toEqual({ ok: true });
    expect(await check('off', { 'X-Parley-Guest-Mode': 'off' })).toEqual({ ok: true });
  });
  it('accepts compatible hosted and external versions', async () => {
    expect(await check('hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '1', 'X-Parley-Guest-Client': '1' })).toEqual({ ok: true });
    expect(await check('external', { 'X-Parley-Guest-Mode': 'external', 'X-Parley-Guest-Protocol': '1' })).toEqual({ ok: true });
  });
  it.each([
    ['hosted', undefined],
    ['external', undefined],
    ['hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '2', 'X-Parley-Guest-Client': '1' }],
    ['hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '1' }],
    ['external', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '1', 'X-Parley-Guest-Client': '1' }],
    ['off', { 'X-Parley-Guest-Mode': 'hosted' }],
    ['off', { 'X-Parley-Guest-Mode': 'future-secret-value' }],
  ] as const)('warns about incompatible %s without breaking phone health', async (mode, headers) => {
    const result = await check(mode, headers);
    expect(result).toMatchObject({ ok: true, warning: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain('future-secret-value');
  });
});

describe('hosted document behind a proxy', () => {
  const headers = new Headers({ 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '1', 'X-Parley-Guest-Client': '1' });
  it.each([
    ['missing root', 404, null],
    ['a foreign HTML page', 200, null],
    ['a redirect', 302, '1'],
    ['a stale client', 200, '2'],
    ['a failed connection', 0, null],
  ] as const)('warns for %s even when health declares a compatible hosted version', async (_reason, status, client) => {
    const requests: string[] = [];
    const result = await checkHealth('relay.example.com:8443', { guestMode: 'hosted', attempts: 1, fetcher: async (url) => {
      requests.push(url);
      if (url.endsWith('/v1/health')) return { status: 200, headers };
      if (status === 0) throw new Error('synthetic-sensitive-error');
      return { status, headers: new Headers(client ? { 'X-Parley-Guest-Client': client } : {}) };
    } });
    expect(result).toMatchObject({ ok: true, warning: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain('synthetic-sensitive-error');
    expect(requests).toEqual(['https://relay.example.com:8443/v1/health', 'https://relay.example.com:8443/']);
  });
  it('checks the hosted root after compatible health and accepts its client marker', async () => {
    const fetcher = vi.fn(async () => ({ status: 200, headers }));
    expect(await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher })).toEqual({ ok: true });
    expect(fetcher.mock.calls).toEqual([['https://relay.example.com/v1/health'], ['https://relay.example.com/', { credentials: 'omit', redirect: 'manual' }]]);
  });
  it.each(['off', 'external'] as const)('does not request a document for %s', async (guestMode) => {
    const fetcher = vi.fn(async () => ({ status: 200, headers: new Headers({ 'X-Parley-Guest-Mode': guestMode, 'X-Parley-Guest-Protocol': '1' }) }));
    expect(await checkHealth('relay.example.com', { guestMode, attempts: 1, fetcher })).toEqual({ ok: true });
    expect(fetcher.mock.calls).toEqual([['https://relay.example.com/v1/health']]);
  });
});

describe('isPublicIPv4', () => {
  it('knows the ranges no certificate can be issued for', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '192.168.0.1', '172.16.0.1', '172.31.255.1', '100.64.0.1', '100.127.1.1', '169.254.9.9', '0.0.0.0', '224.0.0.1', '198.18.0.1']) expect(isPublicIPv4(ip)).toBe(false);
    for (const ip of ['203.0.113.7', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1']) expect(isPublicIPv4(ip)).toBe(true);
  });
});
