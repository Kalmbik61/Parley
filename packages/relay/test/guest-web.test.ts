import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuestWeb } from '../src/guest-web.js';
import { handleHttp } from '../src/health.js';

const origin = 'https://relay.example:8443';
const script = '/assets/index-AbCd1234.js';
const style = '/assets/index-EfGh5678.css';
const font = '/assets/Example-IjKl9012.ttf';
const html = `<!doctype html><html><head>
<script type="module" crossorigin src="${script}"></script>
<link rel="stylesheet" crossorigin href="${style}">
</head><body><div id="root"></div></body></html>`;

async function request(handler: ReturnType<typeof createGuestWeb>, url: string, method = 'GET') {
  let handled = false;
  let untouched = false;
  const server = http.createServer((req, res) => {
    handled = handler(req, res);
    untouched = !res.headersSent && Object.keys(res.getHeaders()).length === 0;
    if (!handled) res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return await new Promise<{ handled: boolean; untouched: boolean; status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: url, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const headers = { ...res.headers };
          delete headers.date;
          delete headers.connection;
          delete headers['keep-alive'];
          delete headers['transfer-encoding'];
          resolve({ handled, untouched, status: res.statusCode!, headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe('guest web bundle', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'parley-guest-web-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'index.html'), html);
    writeFileSync(join(root, script), 'globalThis.guestClient = true;');
    writeFileSync(join(root, style), `@font-face{font-family:Example;src:url(${font})}`);
    writeFileSync(join(root, font), Buffer.from([0, 1, 2, 255]));
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

  it.each(['GET', 'HEAD'])('%s / advertises the same guest client as hosted health', async (method) => {
    const health = await request((req, res) => {
      handleHttp(req, res, 'hosted');
      return true;
    }, '/v1/health');
    const handler = createGuestWeb(root, origin);
    for (const url of ['/', '/?opaque=synthetic']) {
      const result = await request(handler, url, method);
      expect(result.status).toBe(200);
      expect(result.headers['x-parley-guest-client']).toBe('1');
      expect(result.headers['x-parley-guest-client']).toBe(health.headers['x-parley-guest-client']);
    }
  });

  it('serves only the root document with no-store and the supplied bytes', async () => {
    const result = await request(createGuestWeb(root, origin), '/?opaque=synthetic');
    expect(result.handled).toBe(true);
    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['content-length']).toBe(String(Buffer.byteLength(html)));
    expect(result.headers['x-parley-guest-entry']).toBe(script);
    expect(result.body).toEqual(Buffer.from(html));
  });

  it.each([
    [`<script type='module' src='${script}'></script>`, script],
    [`<script type="module" src=${script}></script>`, script],
    ['<script type="module" src="/assets/other-ZyXw9876.js"></script>', '/assets/other-ZyXw9876.js'],
    [`<script type="module" data-src="/assets/other-ZyXw9876.js" src="${script}"></script>`, script],
  ])('advertises the verified module entry from index.html: %s', async (tag, entry) => {
    if (entry !== script) writeFileSync(join(root, entry), 'export default 1;');
    writeFileSync(join(root, 'index.html'), html.replace(`<script type="module" crossorigin src="${script}"></script>`, tag));
    for (const url of ['/', '/?entry=https://other.example/assets/fake.js']) {
      const result = await request(createGuestWeb(root, origin), url);
      expect(result.headers['x-parley-guest-entry']).toBe(entry);
    }
  });

  it.each([
    [script, 'text/javascript; charset=utf-8'],
    [style, 'text/css; charset=utf-8'],
    [font, 'font/ttf'],
  ])('serves current asset %s with its type and immutable caching', async (url, type) => {
    const result = await request(createGuestWeb(root, origin), url);
    expect(result.handled).toBe(true);
    expect(result.headers['content-type']).toBe(type);
    expect(result.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(result.headers['x-parley-guest-client']).toBeUndefined();
    expect(result.body).toEqual(readFileSync(join(root, url)));
  });

  it.each(['/', script, style, font])('HEAD %s keeps GET headers without a body', async (url) => {
    const handler = createGuestWeb(root, origin);
    const get = await request(handler, url);
    const head = await request(handler, url, 'HEAD');
    expect(head.handled).toBe(true);
    expect(head.headers).toEqual(get.headers);
    expect(head.body).toEqual(Buffer.alloc(0));
  });

  it('restricts code, connections, embedding, forms and referrers', async () => {
    const handler = createGuestWeb(root, origin);
    for (const url of ['/', script, style, font]) {
      const { headers } = await request(handler, url);
      expect(headers['referrer-policy']).toBe('no-referrer');
      expect(headers['x-content-type-options']).toBe('nosniff');
      const csp = String(headers['content-security-policy']);
      const directives = Object.fromEntries(csp.split(';').map((part) => {
        const [key, ...values] = part.trim().split(/\s+/);
        return [key, values.join(' ')];
      }));
      expect(directives['default-src']).toBe("'none'");
      expect(directives['script-src']).toBe("'self'");
      expect(directives['connect-src']).toBe("'self' wss://relay.example:8443");
      expect(directives['style-src']).toBe("'self' 'unsafe-inline'");
      expect(directives['font-src']).toBe("'self'");
      expect(directives['img-src']).toBe("'self' blob: data:");
      for (const key of ['base-uri', 'frame-ancestors', 'form-action', 'object-src']) {
        expect(directives[key]).toBe("'none'");
      }
    }
  });

  it.each([
    '/index.html', '/demo', '/v1/health', '/assets/', '/assets/old-AbCd9999.js',
    '/assets/unhashed.js', '/assets/current-AbCd1234.js.map', '/assets/page-AbCd1234.html',
    '/../index.html', '/assets/../index.html', '/assets/%2e%2e/index.html',
    '/%61ssets/index-AbCd1234.js', '/assets%2findex-AbCd1234.js',
    '/assets/..%5cindex.html', '/assets/index-AbCd1234.js/extra',
    '//assets/index-AbCd1234.js', 'https://relay.example/', '/%00',
  ])('leaves an unrecognised target untouched: %s', async (url) => {
    writeFileSync(join(root, 'assets/old-AbCd9999.js'), 'old client');
    writeFileSync(join(root, 'assets/page-AbCd1234.html'), '<html>unrelated page</html>');
    const result = await request(createGuestWeb(root, origin), url);
    expect(result.handled).toBe(false);
    expect(result.untouched).toBe(true);
    expect(result.status).toBe(404);
  });

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS'])('does not handle %s', async (method) => {
    const result = await request(createGuestWeb(root, origin), '/', method);
    expect(result.handled).toBe(false);
    expect(result.untouched).toBe(true);
  });

  it.each(['index.html', script, style, font])('rejects a missing required file at startup: %s', (file) => {
    rmSync(join(root, file));
    expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
  });

  it.each(['index.html', script, style, font])('rejects an empty required file at startup: %s', (file) => {
    writeFileSync(join(root, file), '');
    expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
  });

  it.each(['index.html', script, font, 'assets'])('rejects symlinks outside the bundle: %s', (file) => {
    const outside = mkdtempSync(join(tmpdir(), 'parley-guest-outside-'));
    try {
      const target = join(outside, 'target');
      if (file === 'assets') mkdirSync(target); else writeFileSync(target, html);
      rmSync(join(root, file), { recursive: true, force: true });
      symlinkSync(target, join(root, file));
      expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it.each([
    '<!doctype html><html><body>unrelated page</body></html>',
    html.replace(script, 'https://other.example/client.js'),
    html.replace(script, '//other.example/client.js'),
    html.replace(script, '/assets/../private-AbCd1234.js'),
    html.replace(script, '/assets/unhashed.js'),
    html.replace(script, '/assets/page-AbCd1234.html'),
    html.replace(`src="${script}"`, `data-src="${script}"`),
    html.replace(/<script[^>]*><\/script>/, `<img src="${script}">`),
    html.replace('</head>', '<script>globalThis.inline = true;</script></head>'),
  ])('rejects an incomplete or foreign document', (document) => {
    writeFileSync(join(root, 'index.html'), document);
    expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
  });

  it('validates and serves transitive JavaScript chunks and CSS resources', async () => {
    const chunk = '/assets/chunk-MnOp3456.js';
    writeFileSync(join(root, script), `import "./chunk-MnOp3456.js";`);
    expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
    writeFileSync(join(root, chunk), 'export const chunk = true;');
    expect((await request(createGuestWeb(root, origin), chunk)).handled).toBe(true);
  });

  it('rejects unsupported extensions even when they name an Object property', () => {
    writeFileSync(join(root, style), '@font-face{src:url(/assets/private-AbCd1234.constructor)}');
    writeFileSync(join(root, 'assets/private-AbCd1234.constructor'), 'private content');
    expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
  });

  it.each(['https://other.example/font.ttf', '//other.example/font.ttf', '../private-AbCd1234.ttf'])(
    'rejects a CSS reference outside the bundle: %s', (url) => {
      writeFileSync(join(root, style), `@font-face{src:url("${url}")}`);
      expect(() => createGuestWeb(root, origin)).toThrow('Invalid guest web bundle');
    },
  );

  it('does not log request targets, queries or rejected origins', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const handler = createGuestWeb(root, origin);
    await request(handler, '/?synthetic=private');
    await request(handler, '/unknown?synthetic=private');
    expect(() => createGuestWeb(root, 'https://user:private@relay.example')).toThrow('Invalid guest web origin');
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('keeps one validated generation after files are replaced or removed', async () => {
    const handler = createGuestWeb(root, origin);
    writeFileSync(join(root, 'index.html'), 'replacement page');
    rmSync(join(root, script));
    expect((await request(handler, '/')).body).toEqual(Buffer.from(html));
    expect((await request(handler, script)).body).toEqual(Buffer.from('globalThis.guestClient = true;'));
  });

  it.each(['http://relay.example', 'https://user:pass@relay.example', 'https://relay.example/path',
    'https://relay.example/#secret', 'https://relay.example?token=synthetic', "https://relay.example; script-src *",
    'https://relay.example;report-to', "https://relay.example'"])(
    'rejects a noncanonical HTTPS origin without echoing it', (value) => {
      expect(() => createGuestWeb(root, value)).toThrow('Invalid guest web origin');
    },
  );
});
