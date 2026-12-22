import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { checkHealth, isPublicIPv4, nodeHealthFetcher, verifyGuestHealth } from './health.js';

it('the Node transport keeps guest version headers without relaxing TLS', async () => {
  const discard = vi.fn();
  const get = vi.spyOn(https, 'get').mockImplementation((_url, _options, respond) => {
    respond?.({ statusCode: 200, headers: { 'x-parley-guest-mode': 'hosted', 'x-parley-guest-protocol': '2', 'x-parley-guest-client': '1' }, resume: () => undefined, destroy: discard } as unknown as IncomingMessage);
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
    expect(await check('hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '2', 'X-Parley-Guest-Client': '1' })).toEqual({ ok: true });
    expect(await check('external', { 'X-Parley-Guest-Mode': 'external', 'X-Parley-Guest-Protocol': '2' })).toEqual({ ok: true });
  });
  it.each([
    ['hosted', undefined],
    ['external', undefined],
    ['hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '3', 'X-Parley-Guest-Client': '1' }],
    ['hosted', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '2' }],
    ['external', { 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '2', 'X-Parley-Guest-Client': '1' }],
    ['off', { 'X-Parley-Guest-Mode': 'hosted' }],
    ['off', { 'X-Parley-Guest-Mode': 'future-secret-value' }],
  ] as const)('warns about incompatible %s without breaking phone health', async (mode, headers) => {
    const result = await check(mode, headers);
    expect(result).toMatchObject({ ok: true, warning: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain('future-secret-value');
  });
});

describe('hosted document behind a proxy', () => {
  const headers = new Headers({ 'X-Parley-Guest-Mode': 'hosted', 'X-Parley-Guest-Protocol': '2', 'X-Parley-Guest-Client': '1' });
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
    expect(fetcher.mock.calls).toEqual([['https://relay.example.com/v1/health', { credentials: 'omit', redirect: 'manual' }], ['https://relay.example.com/', { credentials: 'omit', redirect: 'manual' }]]);
  });
  it.each(['off', 'external'] as const)('does not request a document for %s', async (guestMode) => {
    const fetcher = vi.fn(async () => ({ status: 200, headers: new Headers({ 'X-Parley-Guest-Mode': guestMode, 'X-Parley-Guest-Protocol': '2' }) }));
    expect(await checkHealth('relay.example.com', { guestMode, attempts: 1, fetcher })).toEqual({ ok: true });
    expect(fetcher.mock.calls).toEqual([['https://relay.example.com/v1/health', { credentials: 'omit', redirect: 'manual' }]]);
  });

  describe('hosted entry module check', () => {
    const entry = '/assets/index-AbCd1234.js';
    const documentHeaders = (value?: string) => new Headers({
      'X-Parley-Guest-Client': '1',
      ...(value !== undefined ? { 'X-Parley-Guest-Entry': value } : {}),
    });

    it('keeps accepting an older compatible Relay without an entry header', async () => {
      const fetcher = vi.fn(async (url: string) => url.endsWith('/v1/health') ? { status: 200, headers } : { status: 200, headers: documentHeaders() });
      expect(await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher })).toEqual({ ok: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it.each(['text/javascript; charset=utf-8', 'Application/JavaScript', 'TEXT/JAVASCRIPT'])(
      'fetches the declared entry on the same origin without redirects and accepts %s', async (contentType) => {
        const fetcher = vi.fn(async (url: string) => {
          if (url.endsWith('/v1/health')) return { status: 200, headers };
          if (url.endsWith('/')) return { status: 200, headers: documentHeaders(entry) };
          return { status: 200, headers: new Headers({ 'Content-Type': contentType }) };
        });
        expect(await checkHealth('relay.example.com:8443', { guestMode: 'hosted', attempts: 1, fetcher })).toEqual({ ok: true });
        expect(fetcher.mock.calls).toEqual([
          ['https://relay.example.com:8443/v1/health', { credentials: 'omit', redirect: 'manual' }],
          ['https://relay.example.com:8443/', { credentials: 'omit', redirect: 'manual' }],
          [`https://relay.example.com:8443${entry}`, { credentials: 'omit', redirect: 'manual' }],
        ]);
      },
    );

    it.each([
      ['a missing script', 404, 'text/html; charset=utf-8', null],
      ['a proxy fallback HTML page', 200, 'text/html; charset=utf-8', null],
      ['a redirect', 302, 'text/javascript', null],
      ['a server error', 500, 'text/javascript', null],
      ['a non-script MIME', 200, 'application/octet-stream', null],
      ['a missing content type', 200, null, null],
      ['a network failure', 0, null, new Error('synthetic-secret-entry-failure')],
    ] as const)('warns about /assets/ without echoing details for %s', async (_reason, status, contentType, failure) => {
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/v1/health')) return { status: 200, headers };
        if (url.endsWith('/')) return { status: 200, headers: documentHeaders(entry) };
        if (failure) throw failure;
        return { status, headers: new Headers(contentType ? { 'Content-Type': contentType } : {}) };
      });
      const result = await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher });
      expect(result).toMatchObject({ ok: true, warning: expect.stringContaining('/assets/') });
      expect(JSON.stringify(result)).not.toContain('synthetic-secret-entry-failure');
      expect(JSON.stringify(result)).not.toContain(entry);
      expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it.each([
      '',
      'https://other.example/assets/index-AbCd1234.js',
      '//other.example/assets/index-AbCd1234.js',
      '/assets/../private-AbCd1234.js',
      '/assets/%2e%2e/private-AbCd1234.js',
      '/assets/index-AbCd1234.js?token=synthetic',
      '/assets/index-AbCd1234.js#fragment',
      '/assets/index.js',
      '/assets/index-short.js',
      `/assets/index-${'A'.repeat(260)}.js`,
      `https://user:secret@relay.example.com${entry}`,
    ])('rejects an unsafe entry header without a third request: %s', async (unsafe) => {
      const fetcher = vi.fn(async (url: string) => url.endsWith('/v1/health') ? { status: 200, headers } : { status: 200, headers: documentHeaders(unsafe) });
      const result = await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher });
      expect(result).toMatchObject({ ok: true, warning: expect.stringContaining('/assets/') });
      if (unsafe) expect(JSON.stringify(result)).not.toContain(unsafe);
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('stops before fetching the entry when cancelled after the document', async () => {
      const fetcher = vi.fn(async (url: string) => url.endsWith('/v1/health') ? { status: 200, headers } : { status: 200, headers: documentHeaders(entry) });
      const cancelled = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
      expect(await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher, cancelled })).toEqual({ ok: false, detail: 'no answer', cancelled: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('stops after the entry fetch when cancelled in flight', async () => {
      let cancelled = false;
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/v1/health')) return { status: 200, headers };
        if (url.endsWith('/')) return { status: 200, headers: documentHeaders(entry) };
        cancelled = true;
        return { status: 200, headers: new Headers({ 'Content-Type': 'text/javascript' }) };
      });
      expect(await checkHealth('relay.example.com', { guestMode: 'hosted', attempts: 1, fetcher, cancelled: () => cancelled })).toEqual({ ok: false, detail: 'no answer', cancelled: true });
      expect(fetcher).toHaveBeenCalledTimes(3);
    });
  });
});

describe('verifyGuestHealth', () => {
  const init = { credentials: 'omit', redirect: 'manual' };
  const healthHeaders = (mode: string, extra: Record<string, string> = {}) => new Headers({
    'X-Parley-Guest-Mode': mode,
    ...(mode !== 'off' ? { 'X-Parley-Guest-Protocol': '2' } : {}),
    ...(mode === 'hosted' ? { 'X-Parley-Guest-Client': '1' } : {}),
    ...extra,
  });
  const entry = '/assets/index-AbCd1234.js';

  it('confirms hosted health, client and JS entry without cookies or redirects and keeps known extra origins', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/health')) return { status: 200, headers: healthHeaders('hosted') };
      if (url.endsWith('/')) return { status: 200, headers: healthHeaders('hosted', { 'X-Parley-Guest-Entry': entry }) };
      return { status: 200, headers: new Headers({ 'Content-Type': 'text/javascript' }) };
    });
    expect(await verifyGuestHealth('relay.example.com:8443', fetcher, ['https://relay.example.com:8443', 'https://extra.example.com', 'http://bad.example.com'])).toEqual({
      guestMode: 'hosted',
      guestOrigins: ['https://relay.example.com:8443', 'https://extra.example.com'],
    });
    expect(fetcher.mock.calls).toEqual([
      ['https://relay.example.com:8443/v1/health', init],
      ['https://relay.example.com:8443/', init],
      [`https://relay.example.com:8443${entry}`, init],
    ]);
  });

  it.each([
    ['old health without guest headers', 200, new Headers()],
    ['a newer protocol', 200, healthHeaders('hosted', { 'X-Parley-Guest-Protocol': '3' })],
    ['an unexpected guest mode', 200, healthHeaders('future-mode')],
    ['a non-200 health', 503, new Headers()],
  ] as const)('reports unknown for %s', async (_reason, status, headers) => {
    const fetcher = vi.fn(async () => ({ status, headers }));
    expect(await verifyGuestHealth('relay.example.com', fetcher)).toEqual({ guestMode: 'unknown', guestOrigins: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing client header', 200, new Headers()],
    ['redirected page', 302, new Headers({ 'X-Parley-Guest-Client': '1' })],
  ] as const)('reports unknown for hosted with %s', async (_reason, status, headers) => {
    const fetcher = vi.fn(async (url: string) => url.endsWith('/v1/health') ? { status: 200, headers: healthHeaders('hosted') } : { status, headers });
    expect(await verifyGuestHealth('relay.example.com', fetcher)).toEqual({ guestMode: 'unknown', guestOrigins: [] });
  });

  it('reports unknown when the hosted JS entry fails and never echoes the failure', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/v1/health')) return { status: 200, headers: healthHeaders('hosted') };
      if (url.endsWith('/')) return { status: 200, headers: healthHeaders('hosted', { 'X-Parley-Guest-Entry': entry }) };
      throw new Error('synthetic-secret-verify');
    });
    const result = await verifyGuestHealth('relay.example.com', fetcher);
    expect(result).toEqual({ guestMode: 'unknown', guestOrigins: [] });
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-verify');
  });

  it('cannot confirm hosted without a JS entry header', async () => {
    const fetcher = vi.fn(async () => ({ status: 200, headers: healthHeaders('hosted') }));
    expect(await verifyGuestHealth('relay.example.com', fetcher)).toEqual({ guestMode: 'unknown', guestOrigins: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('takes only valid saved origins for external and does not request them', async () => {
    const fetcher = vi.fn(async () => ({ status: 200, headers: healthHeaders('external') }));
    expect(await verifyGuestHealth('relay.example.com', fetcher, ['https://guest.example.com:8443', 'https://guest.example.com/path', 'not-a-url'])).toEqual({
      guestMode: 'external',
      guestOrigins: ['https://guest.example.com:8443'],
    });
    expect(fetcher.mock.calls).toEqual([['https://relay.example.com/v1/health', init]]);
  });

  it('accepts only an explicit off and treats a network failure as unknown', async () => {
    const off = vi.fn(async () => ({ status: 200, headers: healthHeaders('off') }));
    expect(await verifyGuestHealth('relay.example.com', off, ['https://stale.example.com'])).toEqual({ guestMode: 'off', guestOrigins: [] });
    const down = vi.fn(async () => { throw new Error('synthetic-down'); });
    expect(await verifyGuestHealth('relay.example.com', down)).toEqual({ guestMode: 'unknown', guestOrigins: [] });
  });
});

describe('isPublicIPv4', () => {
  it('knows the ranges no certificate can be issued for', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '192.168.0.1', '172.16.0.1', '172.31.255.1', '100.64.0.1', '100.127.1.1', '169.254.9.9', '0.0.0.0', '224.0.0.1', '198.18.0.1']) expect(isPublicIPv4(ip)).toBe(false);
    for (const ip of ['203.0.113.7', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1']) expect(isPublicIPv4(ip)).toBe(true);
  });
});
